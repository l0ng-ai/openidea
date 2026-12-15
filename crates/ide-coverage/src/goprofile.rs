//! Go cover profiles (`go test -coverprofile`):
//!
//! ```text
//! mode: set
//! example.com/m/pkg/calc.go:3.24,5.2 1 1
//! ```
//!
//! Each block `file:startLine.startCol,endLine.endCol statements count`
//! covers its lines; a line touched by covered and uncovered blocks is partial.

use crate::{Accumulator, MAX_BLOCK_LINES, MAX_RANGE_LEN};
use ide_core::IdeResult;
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

fn parse_into(text: &str, module: &str, module_dir: &Path, acc: &mut Accumulator) -> IdeResult<()> {
    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with("mode:") {
            continue;
        }
        // `name.go:3.24,5.2 1 1` — the file name may contain ':' only on Windows drives, so split from the right.
        let mut fields = line.rsplitn(3, ' ');
        let (Some(count), Some(_stmts), Some(loc)) = (fields.next(), fields.next(), fields.next()) else { continue };
        let Ok(count) = count.parse::<u64>() else { continue };
        let Some((file, range)) = loc.rsplit_once(':') else { continue };
        let Some((start, end)) = range.split_once(',') else { continue };
        let line_of = |s: &str| s.split('.').next().and_then(|l| l.parse::<u32>().ok());
        let (Some(first), Some(last)) = (line_of(start), line_of(end)) else { continue };
        let Some(delta) = u64::from(last).checked_sub(u64::from(first)) else { continue };
        let span = delta + 1;
        if first == 0 || span > MAX_BLOCK_LINES || range.len() > MAX_RANGE_LEN {
            continue;
        }
        acc.charge(2 * span)?;
        let path = resolve(file, module, module_dir);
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
    fn skips_blocks_with_oversized_range_text() {
        let text = format!("mode: set\nx.go:1.1,50000.{} 1 1\nx.go:1.1,2.2 1 1\n", "9".repeat(100_000));
        let acc = parse(&text, "", Path::new("/p")).unwrap();
        assert_eq!(acc.finish("go").files[0].lines.len(), 2);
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
    fn skips_huge_blocks_and_keeps_valid_neighbors() {
        let text = "mode: set\nx.go:1.1,4000000000.1 1 1\nx.go:7.1,7.5 1 1\n";
        let acc = parse(text, "", Path::new("/p")).unwrap();
        assert_eq!(acc.spent, 3);
        let suite = acc.finish("go");
        assert_eq!(suite.files.len(), 1);
        assert_eq!(suite.files[0].lines_total, 1);
        assert_eq!(suite.files[0].lines[0].line, 6);
    }

    #[test]
    fn limits_blocks_by_inclusive_line_count() {
        let text =
            format!("mode: set\nx.go:2.1,{}.1 1 1\ny.go:2.1,{}.1 1 1\n", MAX_BLOCK_LINES + 1, MAX_BLOCK_LINES + 2);
        let acc = parse(&text, "", Path::new("/p")).unwrap();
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
    fn skips_malformed_lines() {
        let suite = parse("mode: set\nnot a block\nx.go:a.1,2.1 1 1\n", "", Path::new("/p")).unwrap().finish("go");
        assert!(suite.files.is_empty());
    }
}
