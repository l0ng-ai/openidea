//! JUnit XML test reports (Maven Surefire / Failsafe `TEST-*.xml`, Gradle
//! `build/test-results/**` and Android connected tests): one result per test case, including the passed
//! ones that console output does not list.

use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum TestCaseStatus {
    Passed,
    Failed,
    Skipped,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TestCaseReport {
    /// Fully qualified class (`com.acme.OrderTest`, nested: `com.acme.OrderTest$Nested`).
    pub class_name: String,
    /// Method name without `()`.
    pub name: String,
    pub status: TestCaseStatus,
    pub duration_ms: Option<f64>,
    /// Failure / error / skip message.
    pub message: Option<String>,
    /// Failure / error stack trace.
    pub output: Option<String>,
    /// What the test printed (`<system-out>`, `<system-err>`).
    pub stdout: Option<String>,
}

fn decode(s: &str) -> String {
    if !s.contains('&') {
        return s.to_owned();
    }
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(i) = rest.find('&') {
        out.push_str(&rest[..i]);
        let tail = &rest[i..];
        let Some(end) = tail.find(';').filter(|e| *e <= 10) else {
            out.push('&');
            rest = &tail[1..];
            continue;
        };
        let entity = &tail[1..end];
        let ch = match entity {
            "lt" => Some('<'),
            "gt" => Some('>'),
            "amp" => Some('&'),
            "quot" => Some('"'),
            "apos" => Some('\''),
            e if e.starts_with("#x") => u32::from_str_radix(&e[2..], 16).ok().and_then(char::from_u32),
            e if e.starts_with('#') => e[1..].parse().ok().and_then(char::from_u32),
            _ => None,
        };
        match ch {
            Some(c) => {
                out.push(c);
                rest = &tail[end + 1..];
            }
            None => {
                out.push('&');
                rest = &tail[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

fn attrs(tag: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let mut rest = tag;
    while let Some(eq) = rest.find('=') {
        let name = rest[..eq].trim().rsplit(char::is_whitespace).next().unwrap_or_default().to_owned();
        let after = rest[eq + 1..].trim_start();
        let Some(quote) = after.chars().next().filter(|c| *c == '"' || *c == '\'') else { break };
        let body = &after[1..];
        let Some(close) = body.find(quote) else { break };
        out.push((name, decode(&body[..close])));
        rest = &body[close + 1..];
    }
    out
}

fn attr<'a>(attrs: &'a [(String, String)], name: &str) -> Option<&'a str> {
    attrs.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str())
}

fn push_text(buf: &mut Option<String>, text: &str) {
    if let Some(b) = buf {
        b.push_str(text);
    }
}

/// The method a JUnit test name stands for, as the Run window's test tree names it (`jvmMethodName`): a JUnit
/// display name may carry the parameter types after the method (`shouldX()`, `parse (empty input)()`) and an
/// invocation's indexes (`add(int, int)[1]`). The parentheses of a Kotlin or Spock name such as
/// `parse (empty input)` are part of it.
fn method_name(name: &str) -> &str {
    let mut end = name.len();
    while let Some(open) = name[..end].strip_suffix(']').and_then(|rest| rest.rfind('[')) {
        let index = &name[open + 1..end - 1];
        if index.is_empty() || !index.bytes().all(|b| b.is_ascii_digit()) {
            break;
        }
        end = open;
    }
    let Some((method, types)) = name[..end].strip_suffix(')').and_then(|rest| rest.rsplit_once('(')) else {
        return name;
    };
    let is_type = |t: &str| {
        let t = t.strip_suffix("...").unwrap_or(t).trim_end_matches("[]");
        !t.is_empty() && t.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'$' | b'.'))
    };
    let types_only = types.is_empty()
        || types
            .split(',')
            .enumerate()
            .all(|(i, t)| is_type(if i == 0 { t } else { t.strip_prefix(char::is_whitespace).unwrap_or(t) }));
    let after_method = method.chars().next_back().is_some_and(|c| !c.is_whitespace() && c != '(');
    if types_only && after_method { method } else { name }
}

/// Test cases of one report file.
pub fn parse_report(xml: &str) -> Vec<TestCaseReport> {
    let mut out = Vec::new();
    let mut current: Option<TestCaseReport> = None;
    // Text of the open <failure>/<error>/<skipped>/<system-out>/<system-err> element.
    let mut text: Option<String> = None;
    let mut rest = xml;
    while let Some(lt) = rest.find('<') {
        push_text(&mut text, &decode(&rest[..lt]));
        rest = &rest[lt..];
        if let Some(body) = rest.strip_prefix("<![CDATA[") {
            let end = body.find("]]>").unwrap_or(body.len());
            push_text(&mut text, &body[..end]);
            rest = body.get(end + 3..).unwrap_or_default();
            continue;
        }
        if rest.starts_with("<!--") {
            rest = rest.find("-->").map(|e| &rest[e + 3..]).unwrap_or_default();
            continue;
        }
        let Some(gt) = rest.find('>') else { break };
        let tag = &rest[1..gt];
        rest = &rest[gt + 1..];
        if tag.starts_with('?') || tag.starts_with('!') {
            continue;
        }
        if let Some(name) = tag.strip_prefix('/') {
            match name.trim() {
                "testcase" => out.extend(current.take()),
                name @ ("failure" | "error" | "rerunFailure" | "rerunError" | "skipped" | "system-out"
                | "system-err") => {
                    if let (Some(t), Some(c)) = (text.take(), current.as_mut()) {
                        let t = t.trim_matches('\n');
                        if !t.trim().is_empty() {
                            let field = if name.starts_with("system-") { &mut c.stdout } else { &mut c.output };
                            let o = field.get_or_insert_with(String::new);
                            if !o.is_empty() {
                                o.push('\n');
                            }
                            o.push_str(t);
                        }
                    }
                }
                _ => {}
            }
            continue;
        }
        let self_closing = tag.ends_with('/');
        let tag = tag.trim_end_matches('/');
        let name = tag.split(char::is_whitespace).next().unwrap_or_default();
        let a = attrs(&tag[name.len()..]);
        match name {
            "testcase" => {
                out.extend(current.take());
                let class_name = attr(&a, "classname").unwrap_or_default().to_owned();
                let test = attr(&a, "name").unwrap_or_default();
                let duration_ms =
                    attr(&a, "time").and_then(|t| t.replace(',', "").parse::<f64>().ok()).map(|s| s * 1000.0);
                let case = TestCaseReport {
                    class_name,
                    name: method_name(test).to_owned(),
                    status: TestCaseStatus::Passed,
                    duration_ms,
                    message: None,
                    output: None,
                    stdout: None,
                };
                if self_closing {
                    out.push(case);
                } else {
                    current = Some(case);
                }
            }
            "failure" | "error" | "skipped" => {
                if let Some(c) = current.as_mut() {
                    c.status = if name == "skipped" { TestCaseStatus::Skipped } else { TestCaseStatus::Failed };
                    c.message = attr(&a, "message").map(str::to_owned).or_else(|| c.message.take());
                    if !self_closing {
                        text = Some(String::new());
                    }
                }
            }
            // Flaky reruns: the test eventually passed; output only.
            "rerunFailure" | "rerunError" | "system-out" | "system-err" if !self_closing && current.is_some() => {
                text = Some(String::new());
            }
            _ => {}
        }
    }
    out.extend(current.take());
    out
}

/// Report directories of a module: Surefire, Failsafe and Gradle test results.
pub fn report_dirs(module_dir: &Path) -> Vec<PathBuf> {
    let mut dirs = vec![module_dir.join("target/surefire-reports"), module_dir.join("target/failsafe-reports")];
    if let Ok(rd) = std::fs::read_dir(module_dir.join("build/test-results")) {
        let mut tasks: Vec<PathBuf> = rd.flatten().map(|e| e.path()).filter(|p| p.is_dir()).collect();
        tasks.sort();
        dirs.extend(tasks);
    }
    // AGP writes device results under connected/<build type>[/flavors/<flavor>].
    let connected = module_dir.join("build/outputs/androidTest-results/connected");
    for build_type in child_dirs(&connected) {
        dirs.extend(child_dirs(&build_type.join("flavors")));
        dirs.push(build_type);
    }
    dirs
}

fn child_dirs(parent: &Path) -> impl Iterator<Item = PathBuf> {
    std::fs::read_dir(parent)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|ty| ty.is_dir()))
        .map(|entry| entry.path())
}

fn module_report_dirs(modules: &[PathBuf]) -> Vec<PathBuf> {
    let mut dirs: Vec<_> = modules.iter().flat_map(|module| report_dirs(module)).collect();
    dirs.sort();
    dirs.dedup();
    dirs
}

fn recent_reports(dirs: &[PathBuf], since: SystemTime) -> Vec<(PathBuf, SystemTime)> {
    let mut files = Vec::new();
    for dir in dirs {
        let Ok(entries) = std::fs::read_dir(dir) else { continue };
        for entry in entries.flatten() {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if !(name.starts_with("TEST-") && name.ends_with(".xml")) {
                continue;
            }
            let path = entry.path();
            if let Ok(metadata) = std::fs::metadata(&path)
                && metadata.is_file()
                && let Ok(modified) = metadata.modified()
                && modified >= since
            {
                files.push((path, modified));
            }
        }
    }
    files.sort();
    files
}

fn read_matching_reports(
    dirs: &[PathBuf],
    since: SystemTime,
    include: impl Fn(&Path, SystemTime, &str) -> bool,
) -> Vec<TestCaseReport> {
    recent_reports(dirs, since)
        .into_iter()
        .filter_map(|(path, modified)| {
            let xml = std::fs::read_to_string(&path).ok()?;
            include(&path, modified, &xml).then_some(xml)
        })
        .flat_map(|xml| parse_report(&xml))
        .collect()
}

/// Test cases from every `TEST-*.xml` in `dirs` written at or after `since`.
pub fn read_reports(dirs: &[PathBuf], since: SystemTime) -> Vec<TestCaseReport> {
    read_matching_reports(dirs, since, |_, _, _| true)
}

/// Recent reports already present when a build-tool test process starts.
#[derive(Debug)]
pub struct ReportSnapshot {
    module_dirs: Vec<PathBuf>,
    since: SystemTime,
    existing: BTreeMap<PathBuf, (SystemTime, Option<blake3::Hash>)>,
}

impl ReportSnapshot {
    /// Capture recent XML in the cwd and the selected build's modules, before launch.
    pub fn capture(cwd: &Path, modules: &[PathBuf]) -> Self {
        Self::capture_at(cwd, modules, SystemTime::now())
    }

    fn capture_at(cwd: &Path, modules: &[PathBuf], started: SystemTime) -> Self {
        let mut module_dirs: Vec<_> = std::iter::once(cwd)
            .chain(modules.iter().map(PathBuf::as_path))
            .map(|dir| ide_core::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf()))
            .collect();
        module_dirs.sort();
        module_dirs.dedup();
        // Keep the filesystem tolerance, but distinguish changes to recent files from leftovers.
        let since = started.checked_sub(Duration::from_secs(2)).unwrap_or(SystemTime::UNIX_EPOCH);
        let existing = recent_reports(&module_report_dirs(&module_dirs), since)
            .into_iter()
            .map(|(path, modified)| {
                let digest = (|| {
                    let mut hasher = blake3::Hasher::new();
                    hasher.update_reader(std::fs::File::open(&path)?).map(|h| h.finalize())
                })()
                .ok();
                (path, (modified, digest))
            })
            .collect();
        Self { module_dirs, since, existing }
    }

    pub(crate) fn read(&self) -> Vec<TestCaseReport> {
        // Rediscover directories since the run can create a Gradle task's first report directory.
        read_matching_reports(&module_report_dirs(&self.module_dirs), self.since, |path, modified, xml| {
            match self.existing.get(path) {
                Some((before, digest)) if *before == modified => {
                    digest.is_some_and(|digest| digest != blake3::hash(xml.as_bytes()))
                }
                _ => true,
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SUREFIRE: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<testsuite xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" name="com.example.demo.todo.TodoServiceTests" time="0.05" tests="4" errors="0" skipped="1" failures="1">
  <properties>
    <property name="java.version" value="21"/>
  </properties>
  <testcase name="createsAndCompletesTodos" classname="com.example.demo.todo.TodoServiceTests" time="0.031"/>
  <testcase name="deleteReturnsFalseForUnknownId()" classname="com.example.demo.todo.TodoServiceTests" time="0.002">
    <system-out><![CDATA[hello <world>
]]></system-out>
  </testcase>
  <testcase name="fails" classname="com.example.demo.todo.TodoServiceTests" time="1,234.5">
    <failure message="expected: &lt;1&gt; but was: &lt;2&gt;" type="org.opentest4j.AssertionFailedError"><![CDATA[org.opentest4j.AssertionFailedError: expected: <1> but was: <2>
	at com.example.demo.todo.TodoServiceTests.fails(TodoServiceTests.java:30)
]]></failure>
    <system-out><![CDATA[printed before failing
]]></system-out>
  </testcase>
  <testcase name="later" classname="com.example.demo.todo.TodoServiceTests" time="0">
    <skipped message="not yet"/>
  </testcase>
</testsuite>
"#;

    #[test]
    fn parses_surefire_reports() {
        let cases = parse_report(SUREFIRE);
        assert_eq!(cases.len(), 4);
        assert_eq!(cases[0].name, "createsAndCompletesTodos");
        assert_eq!(cases[0].class_name, "com.example.demo.todo.TodoServiceTests");
        assert_eq!(cases[0].status, TestCaseStatus::Passed);
        assert_eq!(cases[0].duration_ms, Some(31.0));
        assert_eq!(cases[1].name, "deleteReturnsFalseForUnknownId");
        assert_eq!(cases[1].stdout.as_deref(), Some("hello <world>"));
        assert_eq!(cases[1].output, None);
        assert_eq!(cases[2].status, TestCaseStatus::Failed);
        assert_eq!(cases[2].message.as_deref(), Some("expected: <1> but was: <2>"));
        assert!(cases[2].output.as_deref().unwrap().contains("TodoServiceTests.java:30"));
        assert!(!cases[2].output.as_deref().unwrap().contains("printed"));
        assert_eq!(cases[2].stdout.as_deref(), Some("printed before failing"));
        assert_eq!(cases[2].duration_ms, Some(1_234_500.0));
        assert_eq!(cases[3].status, TestCaseStatus::Skipped);
        assert_eq!(cases[3].message.as_deref(), Some("not yet"));
    }

    #[test]
    fn errors_reruns_and_entities() {
        let xml = r#"<testsuite><testcase classname="a.B$Inner" name="x(int)[1]" time="0.1"><error message="boom &amp; bust">trace &#65;&#x42;</error></testcase>
<testcase classname="a.B" name="flaky" time="0.2"><rerunFailure message="first">t1</rerunFailure></testcase>
<!-- <testcase classname="c.D" name="commented"/> --></testsuite>"#;
        let cases = parse_report(xml);
        assert_eq!(cases.len(), 2);
        assert_eq!(cases[0].class_name, "a.B$Inner");
        assert_eq!(cases[0].name, "x");
        assert_eq!(cases[0].status, TestCaseStatus::Failed);
        assert_eq!(cases[0].message.as_deref(), Some("boom & bust"));
        assert_eq!(cases[0].output.as_deref(), Some("trace AB"));
        assert_eq!(cases[1].status, TestCaseStatus::Passed, "passed on rerun");
        assert!(parse_report("not xml").is_empty());
    }

    #[test]
    fn keeps_the_parentheses_of_a_test_name() {
        // Gradle's report of Kotlin tests named in backticks, Surefire's and Spock features keep
        // them; a JUnit signature (and an invocation's index) goes, a JUnit 4 parameter set stays.
        let xml = r#"<testsuite>
<testcase name="parse (empty input)()" classname="a.ParserTest" time="0.012"><failure message="no">trace</failure></testcase>
<testcase name="parse (valid input)()" classname="a.ParserTest" time="0"/>
<testcase name="parse (empty input)" classname="a.SurefireTest" time="0"/>
<testcase name="adds 2 and 2 (unrolled)" classname="a.ParserSpec" time="0"/>
<testcase name="check(String, int[])" classname="a.B" time="0"/>
<testcase name="check(String)[2]" classname="a.B" time="0"/>
<testcase name="check(x y)" classname="a.B" time="0"/>
<testcase name="adds[1 plus 2]" classname="a.B" time="0"/>
</testsuite>"#;
        let names: Vec<_> = parse_report(xml).into_iter().map(|c| c.name).collect();
        assert_eq!(
            names,
            [
                "parse (empty input)",
                "parse (valid input)",
                "parse (empty input)",
                "adds 2 and 2 (unrolled)",
                "check",
                "check",
                "check(x y)",
                "adds[1 plus 2]"
            ]
        );
    }

    #[test]
    fn reads_only_reports_changed_by_the_run() {
        let tmp = tempfile::tempdir().unwrap();
        let module = tmp.path();
        let coarse = SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000);
        let started = coarse + std::time::Duration::from_millis(500);
        let write = |rel: &str, name: &str| {
            let path = module.join(rel);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            let mut file = std::fs::File::create(path).unwrap();
            use std::io::Write;
            write!(file, r#"<testcase classname="a.A" name="{name}"/>"#).unwrap();
            file.set_times(std::fs::FileTimes::new().set_modified(coarse)).unwrap();
        };
        let read = |snapshot: &ReportSnapshot| snapshot.read().into_iter().map(|r| r.name).collect::<Vec<_>>();
        let first = ReportSnapshot::capture_at(module, &[], started);
        let selected = "target/surefire-reports/TEST-a.A.xml";
        write(selected, "old");
        assert_eq!(read(&first), ["old"], "the initial run produced a report");
        write("target/surefire-reports/TEST-other.xml", "neighbor");
        let rerun = ReportSnapshot::capture_at(module, &[], started);
        assert!(read(&rerun).is_empty(), "an early exit without a new report has no results");
        write(selected, "new");
        write("build/test-results/test/TEST-added.xml", "added");
        assert_eq!(read(&rerun), ["added", "new"], "accept a new file and changed XML at the same mtime and size");
    }

    #[test]
    fn reads_new_connected_android_reports_in_the_selected_module() {
        let tmp = tempfile::tempdir().unwrap();
        let app = tmp.path().join("app");
        let connected = app.join("build/outputs/androidTest-results/connected");
        let write = |folder: &str, name: &str| {
            let dir = connected.join(folder);
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(
                dir.join("TEST-Pixel - 15-_app.xml"),
                format!(
                    r#"<testsuite><testcase classname="com.example.notes.MainActivityTest" name="{name}"/></testsuite>"#
                ),
            )
            .unwrap();
        };
        write("debug/flavors/paid", "old");
        let snapshot = ReportSnapshot::capture(tmp.path(), &[app]);
        write("debug/flavors/free", "packageName");
        write("debug", "unflavored");
        let names = snapshot.read().into_iter().map(|r| r.name).collect::<Vec<_>>();
        assert_eq!(names, ["unflavored", "packageName"]);
    }

    #[test]
    fn reads_only_fresh_reports() {
        let tmp = tempfile::tempdir().unwrap();
        let module = tmp.path();
        let dir = module.join("target/surefire-reports");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::create_dir_all(module.join("build/test-results/test")).unwrap();
        std::fs::write(dir.join("TEST-a.B.xml"), SUREFIRE).unwrap();
        std::fs::write(dir.join("a.B.txt"), "ignored").unwrap();
        std::fs::write(module.join("build/test-results/test/TEST-c.D.xml"), r#"<testcase classname="c.D" name="g"/>"#)
            .unwrap();
        let dirs = report_dirs(module);
        assert!(dirs.contains(&module.join("build/test-results/test")));
        let all = read_reports(&dirs, SystemTime::UNIX_EPOCH);
        assert_eq!(all.len(), 5);
        let future = SystemTime::now() + std::time::Duration::from_secs(3600);
        assert!(read_reports(&dirs, future).is_empty());
    }
}
