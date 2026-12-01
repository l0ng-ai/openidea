//! Xcode coverage (`xcodebuild test -enableCodeCoverage YES`), read from the result bundle:
//!
//! - `xcrun xccov view --report --json <bundle>`: the targets and their files. Files that only
//!   test bundles (`*.xctest`) compile are left out.
//! - `xcrun xccov view --archive --json <bundle>`: `{ "<path>": [{ line, isExecutable,
//!   executionCount, subranges? }] }` for every file. A subrange is a region of the line with its
//!   own count; a covered line with a missed region is partial.

use crate::Accumulator;
use serde::Deserialize;
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Component, Path, PathBuf};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Report {
    #[serde(default)]
    targets: Vec<Target>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Target {
    #[serde(default)]
    build_product_path: String,
    #[serde(default)]
    files: Vec<ReportFile>,
}

#[derive(Deserialize)]
struct ReportFile {
    path: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Line {
    line: u32,
    is_executable: bool,
    #[serde(default)]
    execution_count: u64,
    #[serde(default)]
    subranges: Vec<Subrange>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Subrange {
    column: u32,
    #[serde(default)]
    length: u32,
    #[serde(default)]
    execution_count: u64,
}

/// `path` inside the project as the project names it: the project and xccov may name it through
/// different symlinks (`/tmp` and `/private/tmp`). `None` outside the project and for DerivedData.
fn in_project(path: &Path, root: &Path, real_root: &Path) -> Option<PathBuf> {
    let real;
    let rel = match path.strip_prefix(root) {
        Ok(rel) => rel,
        Err(_) => {
            real = path.canonicalize().ok()?;
            real.strip_prefix(real_root).ok()?
        }
    };
    let generated = rel.components().any(|c| matches!(c, Component::Normal(n) if n == "DerivedData" || n == ".build"));
    (!generated).then(|| root.join(rel))
}

pub(crate) fn parse(report: &str, archive: &str, root: &Path) -> Result<Accumulator, serde_json::Error> {
    let report: Report = serde_json::from_str(report)?;
    let archive: BTreeMap<String, Vec<Line>> = serde_json::from_str(archive)?;
    // App and framework sources: a file listed by an app or framework target counts even when a test
    // bundle compiles it too (sources added to the test target's membership instead of `@testable`).
    let is_test_bundle = |t: &Target| {
        Path::new(&t.build_product_path)
            .components()
            .any(|c| matches!(c, Component::Normal(n) if Path::new(n).extension().is_some_and(|e| e == "xctest")))
    };
    let real_root = root.canonicalize().unwrap_or_else(|_| root.to_path_buf());
    // Both views go through `in_project`, so they match however each spells the path.
    let sources: BTreeSet<PathBuf> = report
        .targets
        .iter()
        .filter(|t| !is_test_bundle(t))
        .flat_map(|t| &t.files)
        .filter_map(|f| in_project(Path::new(&f.path), root, &real_root))
        .collect();
    let mut acc = Accumulator::default();
    for (file, lines) in &archive {
        let Some(path) = in_project(Path::new(file), root, &real_root).filter(|p| sources.contains(p)) else {
            continue;
        };
        acc.file(&path);
        for l in lines.iter().filter(|l| l.is_executable && l.line > 0) {
            let n = l.line - 1;
            acc.line(&path, n, l.execution_count);
            if !l.subranges.is_empty() {
                acc.branch(&path, n, "line".into(), l.execution_count > 0);
                for r in &l.subranges {
                    acc.branch(&path, n, format!("{}+{}", r.column, r.length), r.execution_count > 0);
                }
            }
        }
    }
    // Regions are not branches: keep only the partial marks of lines with mixed regions.
    acc.drop_unanimous_branches();
    Ok(acc)
}

#[cfg(test)]
mod tests {
    use super::*;

    // Captured from `xcodebuild test -enableCodeCoverage YES` (Xcode 27.1) on an app with a unit
    // test target; paths rewritten to /Users/me.
    const REPORT: &str = include_str!("../tests/fixtures/xccov-report.json");
    const ARCHIVE: &str = include_str!("../tests/fixtures/xccov-archive.json");

    #[test]
    fn reads_app_sources_and_leaves_out_test_bundles() {
        let suite = parse(REPORT, ARCHIVE, Path::new("/Users/me/CovDemo")).unwrap().finish("xccov");
        assert!(!suite.has_branches);
        let names: Vec<_> = suite.files.iter().map(|f| f.path.as_ref() as &Path).collect();
        assert_eq!(
            names,
            [Path::new("/Users/me/CovDemo/CovDemo/App.swift"), Path::new("/Users/me/CovDemo/CovDemo/Calculator.swift")]
        );
        // xccov's own totals for Calculator.swift: 14 of 17 lines.
        let calc = &suite.files[1];
        assert_eq!((calc.lines_total, calc.lines_covered), (17, 14));
        let at = |n: u32| calc.lines.iter().find(|l| l.line == n).unwrap();
        // `return nil` (line 8) never ran; `if b == 0 {` (line 7) ran with a missed region.
        assert_eq!(at(7).hits, 0);
        assert!(at(6).partial());
        assert!(!at(1).partial());
    }

    #[test]
    fn files_outside_the_project_are_dropped() {
        let suite = parse(REPORT, ARCHIVE, Path::new("/Users/me/Other")).unwrap().finish("xccov");
        assert!(suite.files.is_empty());
        let report = r#"{"targets":[{"buildProductPath":"/d/App.app/App","files":[{"path":"/p/DerivedData/G.swift"},{"path":"/p/A.swift"}]}]}"#;
        let line = r#"[{"line":1,"isExecutable":true,"executionCount":2}]"#;
        let archive = format!(r#"{{"/p/DerivedData/G.swift":{line},"/p/A.swift":{line}}}"#);
        let suite = parse(report, &archive, Path::new("/p")).unwrap().finish("xccov");
        assert_eq!(suite.files.len(), 1);
        assert_eq!(suite.files[0].lines[0].hits, 2);
    }

    #[test]
    fn a_file_of_an_app_and_a_test_bundle_counts() {
        let report = r#"{"targets":[
            {"buildProductPath":"/d/App.app/App","files":[{"path":"/p/A.swift"}]},
            {"buildProductPath":"/d/AppTests.xctest/AppTests","files":[{"path":"/p/A.swift"},{"path":"/p/T.swift"}]}]}"#;
        let line = r#"[{"line":1,"isExecutable":true,"executionCount":1}]"#;
        let archive = format!(r#"{{"/p/A.swift":{line},"/p/T.swift":{line}}}"#);
        let suite = parse(report, &archive, Path::new("/p")).unwrap().finish("xccov");
        let names: Vec<_> = suite.files.iter().map(|f| f.path.as_ref() as &Path).collect();
        assert_eq!(names, [Path::new("/p/A.swift")]);
    }

    #[cfg(unix)]
    #[test]
    fn paths_through_another_symlink_map_to_the_project() {
        let dir = tempfile::tempdir().unwrap();
        let real = dir.path().canonicalize().unwrap().join("real");
        std::fs::create_dir_all(&real).unwrap();
        std::fs::write(real.join("A.swift"), "").unwrap();
        let link = dir.path().join("link");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let file = real.join("A.swift").to_string_lossy().into_owned();
        let report =
            format!(r#"{{"targets":[{{"buildProductPath":"/d/App.app/App","files":[{{"path":"{file}"}}]}}]}}"#);
        let archive = format!(r#"{{"{file}":[{{"line":1,"isExecutable":true,"executionCount":1}}]}}"#);
        let suite = parse(&report, &archive, &link).unwrap().finish("xccov");
        assert_eq!(suite.files.len(), 1);
        assert_eq!(suite.files[0].path.as_ref() as &Path, link.join("A.swift"));

        // The report names the file through the symlink, the archive by its real path.
        let linked = link.join("A.swift").to_string_lossy().into_owned();
        let report = report.replace(&file, &linked);
        let suite = parse(&report, &archive, &link).unwrap().finish("xccov");
        assert_eq!(suite.files.len(), 1);
        assert_eq!(suite.files[0].lines[0].hits, 1);
    }
}
