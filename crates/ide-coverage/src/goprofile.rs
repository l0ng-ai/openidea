//! Go cover profiles (`go test -coverprofile`):
//!
//! ```text
//! mode: set
//! example.com/m/pkg/calc.go:3.24,5.2 1 1
//! ```
//!
//! Each block `file:startLine.startCol,endLine.endCol statements count`
//! covers its lines; a line touched by covered and uncovered blocks is partial.
//! `go tool covdata textfmt` writes the same format from a covered program's data.

use crate::{Accumulator, MAX_BLOCK_LINES, MAX_RANGE_LEN};
use ide_core::IpcPath;
use ide_core::{IdeError, IdeResult};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// File of an import path: below `module` → `module_dir`, absolute paths as they are.
fn resolve(file: &str, module: &str, module_dir: &Path) -> PathBuf {
    let p = Path::new(file);
    if p.is_absolute() {
        return p.to_path_buf();
    }
    if !module.is_empty() {
        if file == module {
            return module_dir.to_path_buf();
        }
        if let Some(rest) = file.strip_prefix(module).and_then(|r| r.strip_prefix('/')) {
            return module_dir.join(rest);
        }
    }
    module_dir.join(file)
}

pub(crate) fn parse(text: &str, module: &str, module_dir: &Path) -> IdeResult<Accumulator> {
    let mut acc = Accumulator::default();
    parse_into(text, module, module_dir, &mut acc)?;
    // Blocks are not branches: keep only the partial marks of lines with mixed blocks.
    acc.drop_unanimous_branches();
    Ok(acc)
}

/// The profile of a whole program, which has the packages of every main module (`go.work`).
/// Files of other modules (`-coverpkg`) are left out.
pub(crate) fn parse_modules(text: &str, modules: &BTreeMap<String, IpcPath>) -> IdeResult<Accumulator> {
    let mut acc = Accumulator::default();
    read_into(text, &|file| resolve_in(file, modules), &mut acc)?;
    acc.drop_unanimous_branches();
    Ok(acc)
}

/// [`resolve`] against the innermost module holding `file`.
fn resolve_in(file: &str, modules: &BTreeMap<String, IpcPath>) -> Option<PathBuf> {
    let p = Path::new(file);
    if p.is_absolute() {
        return Some(p.to_path_buf());
    }
    modules
        .iter()
        .filter_map(|(module, dir)| Some((module.len(), dir.join(file.strip_prefix(module)?.strip_prefix('/')?))))
        .max_by_key(|(len, _)| *len)
        .map(|(_, path)| path)
}

fn parse_into(text: &str, module: &str, module_dir: &Path, acc: &mut Accumulator) -> IdeResult<()> {
    read_into(text, &|file| Some(resolve(file, module, module_dir)), acc)
}

fn read_into(text: &str, resolve: &dyn Fn(&str) -> Option<PathBuf>, acc: &mut Accumulator) -> IdeResult<()> {
    for raw in text.trim_start_matches('\u{feff}').lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with("mode:") {
            continue;
        }
        // `name.go:3.24,5.2 1 1` — the file name may contain ':' only on Windows drives, so split from the right.
        let mut fields = line.rsplitn(3, ' ');
        let invalid = || IdeError::invalid(crate::INCOMPLETE);
        let count = fields.next().and_then(|n| n.parse::<u64>().ok()).ok_or_else(invalid)?;
        let _statements = fields.next().ok_or_else(invalid)?;
        let (file, range) = fields.next().and_then(|loc| loc.rsplit_once(':')).ok_or_else(invalid)?;
        let (start, end) = range.split_once(',').ok_or_else(invalid)?;
        let line_of = |s: &str| s.split_once('.').and_then(|(l, _)| l.parse::<u32>().ok()).ok_or_else(invalid);
        let (first, last) = (line_of(start)?, line_of(end)?);
        if first == 0 || last < first {
            return Err(invalid());
        }
        let span = u64::from(last - first) + 1;
        if span > MAX_BLOCK_LINES || range.len() > MAX_RANGE_LEN {
            return Err(IdeError::invalid(crate::TOO_LARGE));
        }
        acc.charge(2 * span)?;
        let Some(path) = resolve(file) else { continue };
        acc.declare_file(&path)?;
        for n in first..=last {
            acc.line(&path, n - 1, count);
            acc.branch(&path, n - 1, range.to_owned(), count > 0);
        }
    }
    Ok(())
}

impl Accumulator {
    /// Removes the branch data of lines whose branches are all taken or all missed.
    pub(crate) fn drop_unanimous_branches(&mut self) {
        for lines in self.files.values_mut() {
            for acc in lines.values_mut() {
                let taken = acc.branches.values().filter(|t| **t).count();
                if taken == 0 || taken == acc.branches.len() {
                    acc.branches.clear();
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_core::error::ErrorKind;

    #[test]
    fn rejects_blocks_with_oversized_range_text() {
        let text = format!("mode: set\nx.go:1.1,50000.{} 1 1\nx.go:1.1,2.2 1 1\n", "9".repeat(100_000));
        assert!(parse(&text, "", Path::new("/p")).is_err());
    }

    #[test]
    fn reads_large_profile_with_shared_block_boundaries() {
        let text = "mode: count\n\
                    x.go:1.1,50001.2 1 3\n\
                    x.go:50001.3,100001.2 1 0\n\
                    x.go:100001.3,150001.2 1 7\n";
        let acc = parse(text, "", Path::new("/p")).unwrap();
        assert_eq!(acc.spent, 300_009);
        let suite = acc.finish("go");
        assert_eq!(suite.files.len(), 1);
        let file = &suite.files[0];
        assert_eq!((file.lines_total, file.lines_covered), (150_001, 100_002));
        for (n, line) in file.lines.iter().enumerate() {
            assert_eq!(line.line as usize, n);
            let hits = match n {
                0..=50_000 => 3,
                50_001..=99_999 => 0,
                _ => 7,
            };
            assert_eq!(line.hits, hits);
            assert_eq!(line.partial(), matches!(n, 50_000 | 100_000));
        }
    }

    #[test]
    fn rejects_huge_blocks_even_with_valid_neighbors() {
        let text = "mode: set\nx.go:1.1,4000000000.1 1 1\nx.go:7.1,7.5 1 1\n";
        assert!(parse(text, "", Path::new("/p")).is_err());
    }

    #[test]
    fn limits_blocks_by_inclusive_line_count() {
        let text =
            format!("mode: set\nx.go:2.1,{}.1 1 1\ny.go:2.1,{}.1 1 1\n", MAX_BLOCK_LINES + 1, MAX_BLOCK_LINES + 2);
        let mut acc = Accumulator::default();
        assert!(parse_into(&text, "", Path::new("/p"), &mut acc).is_err());
        assert_eq!(acc.spent, 2 * MAX_BLOCK_LINES + 1);
        assert_eq!(acc.files.len(), 1);
        assert_eq!(acc.files[Path::new("/p/x.go")].len() as u64, MAX_BLOCK_LINES);
    }

    #[test]
    fn charges_whole_blocks_before_inserting_lines() {
        let mut acc = Accumulator { limit: 5, ..Default::default() };
        let text = "mode: set\nx.go:1.1,1.5 1 1\nx.go:2.1,3.5 1 1\n";
        let err = parse_into(text, "", Path::new("/p"), &mut acc).unwrap_err();
        assert_eq!(err.kind, ErrorKind::InvalidInput);
        assert_eq!(acc.spent, 3);
        assert_eq!(acc.files[Path::new("/p/x.go")].len(), 1);
    }

    #[test]
    fn maps_import_paths_and_marks_mixed_lines_partial() {
        let text = "mode: count\n\
                    example.com/m/calc/calc.go:3.24,5.2 1 4\n\
                    example.com/m/calc/calc.go:5.2,7.3 2 0\n\
                    example.com/m/calc/calc.go:9.1,9.20 1 0\n\
                    /abs/other.go:1.1,1.5 1 1\n";
        let suite = parse(text, "example.com/m", Path::new("/proj")).unwrap().finish("go");
        assert!(!suite.has_branches);
        assert_eq!(suite.files.len(), 2);
        let other = &suite.files[0];
        assert_eq!(other.path.as_ref() as &Path, Path::new("/abs/other.go"));
        let calc = &suite.files[1];
        assert_eq!(calc.path.as_ref() as &Path, Path::new("/proj/calc/calc.go"));
        let at = |n: u32| calc.lines.iter().find(|l| l.line == n).unwrap();
        assert_eq!(at(2).hits, 4);
        assert!(!at(2).partial());
        assert!(at(4).partial(), "line 5 has a covered and an uncovered block");
        assert_eq!(at(5).hits, 0);
        assert_eq!(at(8).hits, 0);
        assert_eq!((calc.lines_total, calc.lines_covered), (6, 3));
    }

    #[test]
    fn maps_files_of_several_modules() {
        let modules = BTreeMap::from([
            ("example.com/app".to_owned(), IpcPath::from(PathBuf::from("/w/app"))),
            ("example.com/app/tools".to_owned(), PathBuf::from("/w/elsewhere").into()),
            ("example.com/lib".to_owned(), PathBuf::from("/w/lib").into()),
        ]);
        let file = if cfg!(windows) { "C:/w/one file/main.go" } else { "/w/one file/main.go" };
        let text = "mode: set\n\
                    example.com/app/main.go:1.1,1.5 1 1\n\
                    example.com/app/tools/t.go:1.1,1.5 1 0\n\
                    example.com/lib/l.go:1.1,1.5 1 1\n\
                    example.com/library/x.go:1.1,1.5 1 1\n\
                    fmt/print.go:1.1,1.5 1 1\n\
                    FILE:1.1,1.5 1 1\n"
            .replace("FILE", file);
        let suite = parse_modules(&text, &modules).unwrap().finish("go");
        let mut files: Vec<&Path> = suite.files.iter().map(|f| f.path.as_ref()).collect();
        files.sort_by_key(|f| *f == Path::new(file));
        assert_eq!(files, ["/w/app/main.go", "/w/elsewhere/t.go", "/w/lib/l.go", file].map(Path::new));
        assert!(parse_modules("mode: set\nfmt/print.go:x\n", &modules).is_err());
    }

    #[test]
    fn rejects_malformed_lines() {
        assert!(parse("mode: set\nnot a block\nx.go:a.1,2.1 1 1\n", "", Path::new("/p")).is_err());
    }
}
