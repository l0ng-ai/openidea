//! JaCoCo XML reports:
//!
//! ```xml
//! <report name="app">
//!   <package name="com/example">
//!     <sourcefile name="Calc.java">
//!       <line nr="5" mi="0" ci="3" mb="1" cb="1"/>
//! ```
//!
//! Source files are found below the report's module in the conventional
//! source roots (`src/<set>/{java,kotlin,groovy,scala}`), falling back to
//! `src/<set>/java`. Kotlin's conventions leave the folders of the root package out, so a
//! Kotlin file may also be nearer to its source root than its package.

use crate::{Accumulator, MAX_LINE_BRANCHES};
use ide_core::{IdeError, IdeResult};
use quick_xml::Reader;
use quick_xml::events::{BytesStart, Event};
use std::path::{Path, PathBuf};

const LANGS: &[&str] = &["java", "kotlin", "groovy", "scala"];
const MAX_DEPTH: usize = 6;
/// Every suffix of a Kotlin file's package is tried, so an endless one in a report is not.
const MAX_PACKAGE_FOLDERS: usize = 32;

/// The module a report belongs to: `<module>/target/site/jacoco/jacoco.xml` (Maven) or
/// `<module>/build/reports/jacoco/<task>/<task>.xml` (Gradle).
pub(crate) fn module_dir(report: &Path) -> PathBuf {
    for dir in report.ancestors().skip(1) {
        let name = dir.file_name().and_then(|n| n.to_str()).unwrap_or_default();
        if (name == "target" || name == "build")
            && let Some(parent) = dir.parent()
        {
            return parent.to_path_buf();
        }
    }
    report.parent().unwrap_or(report).to_path_buf()
}

/// JaCoCo XML reports below `dir` (skipping VCS / dependency directories).
pub(crate) fn find_reports(dir: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    walk(dir, 0, &mut out);
    out.sort();
    out
}

fn walk(dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for e in entries.flatten() {
        let path = e.path();
        let name = e.file_name().to_string_lossy().into_owned();
        let Ok(ft) = e.file_type() else { continue };
        if ft.is_dir() {
            if name.starts_with('.') || name == "node_modules" || name == "src" {
                continue;
            }
            // `…/target/site/jacoco/` and `…/build/reports/jacoco/<task>/`.
            if name == "jacoco"
                && path.parent().is_some_and(|p| p.ends_with("target/site") || p.ends_with("build/reports"))
            {
                collect_xml(&path, 0, out);
                continue;
            }
            if depth < MAX_DEPTH {
                walk(&path, depth + 1, out);
            }
        }
    }
}

fn collect_xml(dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for e in entries.flatten() {
        let path = e.path();
        if path.is_dir() && depth < 1 {
            collect_xml(&path, depth + 1, out);
        } else if path.extension().is_some_and(|x| x == "xml") {
            out.push(path);
        }
    }
}

fn attr(e: &BytesStart, name: &str) -> Option<String> {
    e.attributes().flatten().find(|a| a.key.as_ref() == name).map(|a| a.value.into_owned())
}

fn num(e: &BytesStart, name: &str) -> IdeResult<u32> {
    attr(e, name).map_or(Ok(0), |v| v.parse().map_err(|_| IdeError::invalid(crate::INCOMPLETE)))
}

/// Source file of `package/name` below `module`.
fn locate(module: &Path, package: &str, name: &str) -> PathBuf {
    let rel = if package.is_empty() { PathBuf::from(name) } else { Path::new(package).join(name) };
    let src = module.join("src");
    if let Ok(sets) = std::fs::read_dir(&src) {
        let mut sets: Vec<PathBuf> = sets.flatten().map(|e| e.path()).filter(|p| p.is_dir()).collect();
        // `main` first, so a class compiled from main sources does not resolve into tests.
        sets.sort_by_key(|p| (!p.ends_with("main"), p.clone()));
        for set in sets {
            let roots = LANGS.iter().map(|lang| set.join(lang));
            if let Some(found) = roots.clone().map(|root| root.join(&rel)).find(|p| p.is_file()) {
                return found;
            }
            if name.ends_with(".kt")
                && let Some(found) = locate_without_root_package(roots, package, name)
            {
                return found;
            }
        }
    }
    src.join("main").join("java").join(rel)
}

/// `com/example/app/ui/Main.kt` kept as `ui/Main.kt` because every file is in `com.example.app`.
/// Another package may have a file at that place, so the file has to declare `package`.
fn locate_without_root_package(
    roots: impl Iterator<Item = PathBuf> + Clone,
    package: &str,
    name: &str,
) -> Option<PathBuf> {
    let folders: Vec<&str> = package.split('/').collect();
    if folders.len() > MAX_PACKAGE_FOLDERS {
        return None;
    }
    let package = folders.join(".");
    (1..=folders.len()).find_map(|omitted| {
        let rel = folders[omitted..].iter().collect::<PathBuf>().join(name);
        roots.clone().map(|root| root.join(&rel)).find(|p| {
            p.is_file() && std::fs::read(p).is_ok_and(|text| kotlin_package(&String::from_utf8_lossy(&text)) == package)
        })
    })
}

/// The package a Kotlin file declares (empty: none): its first `package` line outside comments.
fn kotlin_package(text: &str) -> String {
    let mut rest = text.trim_start_matches('\u{feff}').trim_start();
    while !rest.is_empty() {
        if let Some(name) = rest.strip_prefix("package").filter(|name| name.starts_with(char::is_whitespace)) {
            return name.split(['\n', '/', ';']).next().unwrap_or_default().trim().replace('`', "");
        }
        // Comments and file annotations come before it.
        let end = if rest.starts_with("/*") { "*/" } else { "\n" };
        rest = rest.split_once(end).map_or("", |(_, next)| next.trim_start());
    }
    String::new()
}

/// Parses one report of the module at `module` into `acc`.
pub(crate) fn parse_into(xml: &str, module: &Path, acc: &mut Accumulator) -> IdeResult<()> {
    let mut reader = Reader::from_str(xml);
    let mut package = String::new();
    let mut file: Option<PathBuf> = None;
    let mut depth = 0usize;
    loop {
        match crate::report_event(&mut reader, &mut depth)? {
            Event::Start(e) | Event::Empty(e) => match e.name().as_ref() {
                "package" => package = attr(&e, "name").unwrap_or_default(),
                "sourcefile" => {
                    let name = attr(&e, "name").unwrap_or_default();
                    let path = locate(module, &package, &name);
                    acc.declare_file(&path)?;
                    file = Some(path);
                }
                "line" => {
                    let Some(f) = file.as_deref() else { continue };
                    let nr = num(&e, "nr")?;
                    if nr == 0 {
                        continue;
                    }
                    let (ci, mb, cb) = (num(&e, "ci")?, num(&e, "mb")?, num(&e, "cb")?);
                    let branches = mb
                        .checked_add(cb)
                        .filter(|&n| n <= MAX_LINE_BRANCHES)
                        .ok_or_else(|| IdeError::invalid(crate::TOO_LARGE))?;
                    acc.charge(1 + u64::from(branches))?;
                    acc.line(f, nr - 1, u64::from(ci));
                    for i in 0..branches {
                        acc.branch(f, nr - 1, i.to_string(), i < cb);
                    }
                }
                _ => {}
            },
            Event::End(e) => match e.name().as_ref() {
                "sourcefile" => file = None,
                "package" => package.clear(),
                _ => {}
            },
            Event::Eof => break,
            _ => {}
        }
    }
    Ok(())
}

#[cfg(test)]
/// Parses a single report whose sources live below `module`.
pub(crate) fn parse(xml: &str, module: &Path) -> Result<crate::CoverageSuite, String> {
    let mut acc = Accumulator { has_branches: true, ..Default::default() };
    parse_into(xml, module, &mut acc).map_err(|e| e.message)?;
    Ok(acc.finish("JaCoCo"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_core::error::ErrorKind;

    fn report_with_branches(mb: u32, cb: u32) -> String {
        format!(
            r#"<report name="app"><package name="p"><sourcefile name="Calc.java">
                <line nr="5" mi="0" ci="3" mb="{mb}" cb="{cb}"/>
            </sourcefile></package></report>"#
        )
    }

    #[test]
    fn reads_all_lines_with_hundreds_of_branches() {
        let mut xml = String::from(r#"<report name="app"><package name="p"><sourcefile name="Calc.java">"#);
        for n in 1..=32 {
            xml.push_str(&format!(r#"<line nr="{n}" mi="0" ci="{n}" mb="256" cb="512"/>"#));
        }
        xml.push_str("</sourcefile></package></report>");
        let suite = parse(&xml, Path::new("/m")).unwrap();
        assert!(suite.has_branches);
        assert_eq!(suite.files.len(), 1);
        let file = &suite.files[0];
        assert_eq!((file.lines_total, file.lines_covered), (32, 32));
        assert_eq!((file.branches_total, file.branches_covered), (32 * 768, 32 * 512));
        for (n, line) in (1..).zip(&file.lines) {
            assert_eq!((line.line, line.hits, line.branches_total, line.branches_covered), (n - 1, n, 768, 512));
        }
    }

    #[test]
    fn rejects_excessive_or_overflowing_branches() {
        for (mb, cb) in [(MAX_LINE_BRANCHES, 1), (4_000_000_000, 0), (u32::MAX, 1)] {
            let err = parse(&report_with_branches(mb, cb), Path::new("/m")).unwrap_err();
            assert_eq!(err, crate::TOO_LARGE);
        }
    }

    #[test]
    fn shares_budget_across_reports() {
        let mut acc = Accumulator { limit: 5, ..Default::default() };
        let xml = report_with_branches(1, 1);
        let module = Path::new("/m");
        parse_into(&xml, module, &mut acc).unwrap();
        let err = parse_into(&xml, module, &mut acc).unwrap_err();
        assert_eq!(err.kind, ErrorKind::InvalidInput);
        assert_eq!(acc.spent, 5);
        let suite = acc.finish("JaCoCo");
        let line = &suite.files[0].lines[0];
        assert_eq!((line.hits, line.branches_total, line.branches_covered), (3, 2, 1));
    }

    #[test]
    fn collect_shares_one_budget_between_reports() {
        // Each report alone fits in MAX_WORK; the pair does not.
        let mut xml = String::from(r#"<report name="app"><package name="p"><sourcefile name="Calc.java">"#);
        for n in 1..=2500 {
            xml.push_str(&format!(r#"<line nr="{n}" mi="0" ci="1" mb="512" cb="512"/>"#));
        }
        xml.push_str("</sourcefile></package></report>");
        let tmp = tempfile::tempdir().unwrap();
        for module in ["a", "b"] {
            let dir = tmp.path().join(module).join("target/site/jacoco");
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("jacoco.xml"), &xml).unwrap();
        }
        let one = crate::CoverageReportSpec::Jacoco { dir: tmp.path().join("a").into() };
        assert!(crate::collect(&one).is_ok());
        let both = crate::CoverageReportSpec::Jacoco { dir: tmp.path().to_path_buf().into() };
        let err = crate::collect(&both).unwrap_err();
        assert_eq!(err.kind, ErrorKind::InvalidInput);
        assert!(err.message.ends_with(crate::TOO_LARGE));
    }

    #[test]
    fn charges_file_declarations_by_path_length() {
        let mut xml = String::from(r#"<report name="app"><package name="p">"#);
        for n in 0..2 {
            xml.push_str(&format!(r#"<sourcefile name="{}{n}.java"/>"#, "x".repeat(2000)));
        }
        xml.push_str("</package></report>");
        let mut acc = Accumulator { limit: 200, ..Default::default() };
        let err = parse_into(&xml, Path::new("/m"), &mut acc).unwrap_err();
        assert_eq!(err.kind, ErrorKind::InvalidInput);
    }

    #[test]
    fn collect_and_import_include_the_broken_report_path() {
        let tmp = tempfile::tempdir().unwrap();
        // The message embeds the path as the directory walk yields it; a single join with
        // slashes would give a different string on Windows.
        let dir = tmp.path().join("target").join("site").join("jacoco");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("broken.xml");
        std::fs::write(&path, "<report><package></sourcefile></report>").unwrap();
        let spec = crate::CoverageReportSpec::Jacoco { dir: tmp.path().to_path_buf().into() };
        for err in [crate::collect(&spec).unwrap_err(), crate::import(&path, tmp.path()).unwrap_err()] {
            assert_eq!(err.kind, ErrorKind::InvalidInput);
            assert!(err.message.starts_with(&format!("{}: ", path.display())));
        }
    }

    const REPORT: &str = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><!DOCTYPE report PUBLIC "-//JACOCO//DTD Report 1.1//EN" "report.dtd"><report name="app"><sessioninfo id="x" start="1" dump="2"/><package name="com/example"><class name="com/example/Calc" sourcefilename="Calc.java"><method name="add" desc="(II)I" line="5"><counter type="LINE" missed="0" covered="1"/></method></class><sourcefile name="Calc.java"><line nr="5" mi="0" ci="3" mb="0" cb="0"/><line nr="6" mi="2" ci="2" mb="1" cb="1"/><line nr="9" mi="4" ci="0" mb="0" cb="0"/><counter type="LINE" missed="1" covered="2"/></sourcefile><sourcefile name="Util.kt"><line nr="1" mi="0" ci="1" mb="0" cb="0"/></sourcefile></package></report>"#;

    #[test]
    fn parses_lines_and_branches_and_locates_sources() {
        let dir = tempfile::tempdir().unwrap();
        let kt = dir.path().join("src/main/kotlin/com/example");
        std::fs::create_dir_all(&kt).unwrap();
        std::fs::write(kt.join("Util.kt"), "").unwrap();
        let suite = parse(REPORT, dir.path()).unwrap();
        assert!(suite.has_branches);
        assert_eq!(suite.files.len(), 2);
        let calc = &suite.files[0];
        assert_eq!(calc.path.as_ref() as &Path, dir.path().join("src/main/java/com/example/Calc.java"));
        assert_eq!((calc.lines_total, calc.lines_covered), (3, 2));
        assert_eq!((calc.branches_total, calc.branches_covered), (2, 1));
        assert!(calc.lines[1].partial());
        assert_eq!(calc.lines[2].hits, 0);
        assert_eq!(suite.files[1].path.as_ref() as &Path, kt.join("Util.kt"));
    }

    #[test]
    fn locates_kotlin_sources_without_the_root_package_folders() {
        let dir = tempfile::tempdir().unwrap();
        let write = |path: &str, text: &str| {
            let path = dir.path().join(path);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        };
        write("src/main/kotlin/App.kt", "// package other\npackage com.example\n\nclass App\n");
        write("src/main/kotlin/ui/App.kt", "\u{feff}package com.example.ui; // screens\r\nclass App\r\n");
        write("src/main/kotlin/data/Repo.kt", "@file:JvmName(\"Repos\")\n\npackage com.example.`data` /* db */\n");
        write("src/main/kotlin/Other.kt", "package org.other\n");
        write("src/main/kotlin/Tool.java", "package com.example;\n");
        write("src/main/kotlin/Full.kt", "package com.example\n");
        write("src/main/kotlin/com/example/Full.kt", "package com.example\n");
        write("src/main/kotlin/Spec.kt", "package com.example.unit\n");
        write("src/test/kotlin/Spec.kt", "package com.example\n");
        write("src/main/kotlin/Ext.kt", "package com.example.app\n");
        write("src/test/kotlin/app/Ext.kt", "package com.example.app\n");
        write("src/test/kotlin/com/example/app/Ext.kt", "package com.example.app\n");

        let at = |package: &str, name: &str| locate(dir.path(), package, name);
        let source = |path: &str| dir.path().join(path);
        assert_eq!(at("com/example", "App.kt"), source("src/main/kotlin/App.kt"));
        assert_eq!(at("com/example/ui", "App.kt"), source("src/main/kotlin/ui/App.kt"));
        assert_eq!(at("com/example/data", "Repo.kt"), source("src/main/kotlin/data/Repo.kt"));
        // The folders of the whole package win.
        assert_eq!(at("com/example", "Full.kt"), source("src/main/kotlin/com/example/Full.kt"));
        // `main` comes before the tests, however many folders it leaves out.
        assert_eq!(at("com/example/app", "Ext.kt"), source("src/main/kotlin/Ext.kt"));
        // A file of another package is not taken for the reported one.
        assert_eq!(at("com/example", "Spec.kt"), source("src/test/kotlin/Spec.kt"));
        assert_eq!(at("com/example", "Other.kt"), source("src/main/java/com/example/Other.kt"));
        assert_eq!(at("com/example/data", "App.kt"), source("src/main/java/com/example/data/App.kt"));
        // Java has no such convention.
        assert_eq!(at("com/example", "Tool.java"), source("src/main/java/com/example/Tool.java"));
    }

    #[test]
    fn reads_the_package_a_kotlin_file_declares() {
        for (text, package) in [
            ("package a.b", "a.b"),
            ("#!/usr/bin/env kotlin\npackage a", "a"),
            ("/*\npackage x\n*/ package a.b // c\n", "a.b"),
            ("// package x\npackage a.b;", "a.b"),
            ("@file:Suppress(\n  \"a)\\\"\",\n  \"b\",\n)\n@file:[JvmName(\"N\") Marker]\n\npackage a.b\r\n", "a.b"),
            ("package a\n\nval text = \"\"\"\npackage b\n\"\"\"\n", "a"),
            ("import a.b\n", ""),
            ("packages()", ""),
            ("/* open", ""),
            ("", ""),
        ] {
            assert_eq!(kotlin_package(text), package, "{text}");
        }
    }

    #[test]
    fn gives_up_on_endless_kotlin_packages() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("src/main/kotlin")).unwrap();
        let package = vec!["a"; 500_000].join("/");
        let xml = format!(r#"<report><package name="{package}"><sourcefile name="X.kt"/></package></report>"#);
        assert_eq!(parse(&xml, dir.path()).unwrap_err(), crate::TOO_LARGE);
    }

    #[test]
    fn finds_maven_and_gradle_reports() {
        let dir = tempfile::tempdir().unwrap();
        let maven = dir.path().join("core/target/site/jacoco");
        let gradle = dir.path().join("app/build/reports/jacoco/test");
        std::fs::create_dir_all(&maven).unwrap();
        std::fs::create_dir_all(&gradle).unwrap();
        std::fs::write(maven.join("jacoco.xml"), REPORT).unwrap();
        std::fs::write(gradle.join("jacocoTestReport.xml"), REPORT).unwrap();
        std::fs::write(maven.join("index.html"), "").unwrap();
        let found = find_reports(dir.path());
        assert_eq!(found.len(), 2);
        assert_eq!(module_dir(&found[0]), dir.path().join("app"));
        assert_eq!(module_dir(&found[1]), dir.path().join("core"));
    }

    #[test]
    fn rejects_broken_xml() {
        assert!(parse("<report><package name=\"a\"></sourcefile></report>", Path::new("/m")).is_err());
        let suite = parse("<report></report>", Path::new("/m")).unwrap();
        assert!(suite.files.is_empty());
    }
}
