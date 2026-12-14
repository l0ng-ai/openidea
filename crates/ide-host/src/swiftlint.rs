//! Swift files below a `.swiftlint.yml` -> `swiftlint lint --reporter json` -> `swiftlint` diagnostics.
//!
//! A file as saved is linted by its path, so the configuration's `excluded` paths and nested
//! configurations apply; an edited buffer is linted through stdin, unless its saved file was excluded.

use ide_core::event::NotifyLevel;
use ide_core::output_encoding::decode_tool_output;
use ide_core::{CancellationToken, Diagnostic, IdeEvent, Pos, Range, Severity, SharedSink};
use ide_text::AppliedChange;
use ide_workspace::SettingsStore;
use ide_workspace::documents::{DocumentInfo, DocumentObserver};
use parking_lot::Mutex;
use serde::Deserialize;
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::{Output, Stdio};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use std::time::Duration;
use tokio::io::AsyncWriteExt;
use tokio::sync::Notify;

const DELAY: Duration = Duration::from_millis(400);
const SOURCE: &str = "swiftlint";
const CONFIG: &str = ".swiftlint.yml";

/// What to lint: the saved file, or the text of its edited buffer.
#[derive(Clone, Debug, PartialEq)]
enum Job {
    Saved,
    Buffer(String),
}

pub(crate) struct SwiftLint {
    root: PathBuf,
    settings: Arc<SettingsStore>,
    sink: SharedSink,
    trusted: Arc<AtomicBool>,
    lifetime: CancellationToken,
    /// The latest job per file; a newer one replaces it, and its result is dropped.
    pending: Mutex<BTreeMap<PathBuf, Job>>,
    changed: Notify,
    /// Files with SwiftLint diagnostics, the only ones a clean result or a close clears.
    shown: Mutex<HashSet<PathBuf>>,
    /// Files the configuration excludes, as found by their last saved-file lint.
    excluded: Mutex<HashSet<PathBuf>>,
    /// Failures already reported (a missing `swiftlint` included), each once until a run succeeds.
    reported: Mutex<Option<String>>,
}

impl SwiftLint {
    pub(crate) fn new(
        root: PathBuf,
        settings: Arc<SettingsStore>,
        sink: SharedSink,
        trusted: Arc<AtomicBool>,
    ) -> Arc<Self> {
        Arc::new(Self {
            root,
            settings,
            sink,
            trusted,
            lifetime: CancellationToken::new(),
            pending: Mutex::new(BTreeMap::new()),
            changed: Notify::new(),
            shown: Mutex::new(HashSet::new()),
            excluded: Mutex::new(HashSet::new()),
            reported: Mutex::new(None),
        })
    }

    pub(crate) fn start(self: &Arc<Self>, runtime: &tokio::runtime::Handle) {
        let linter = self.clone();
        runtime.spawn(async move { linter.run().await });
    }

    pub(crate) fn stop(&self) {
        self.lifetime.cancel();
    }

    /// The executable set in Settings (`[tools.swiftlint] path`), else `swiftlint` from PATH.
    fn program(&self) -> Option<PathBuf> {
        self.settings.read_effective(|s| s.tool_path(SOURCE).and_then(|p| ide_sdk::apply::setting_path(&self.root, p)))
    }

    fn queue(&self, path: &Path, job: Job) {
        if self.lifetime.is_cancelled() || !path.extension().is_some_and(|e| e == "swift") {
            return;
        }
        self.pending.lock().insert(path.to_path_buf(), job);
        self.changed.notify_one();
    }

    /// Trusting the project lints its open files; Restricted Mode drops what was shown.
    pub(crate) fn trust_changed(&self, trusted: bool, open: impl Iterator<Item = DocumentInfo>) {
        if trusted {
            open.for_each(|info| self.opened(&info));
        } else {
            self.pending.lock().clear();
            let shown: Vec<PathBuf> = self.shown.lock().iter().cloned().collect();
            for path in shown {
                self.publish(path, Vec::new());
            }
        }
    }

    /// Deleted files and folders lose their diagnostics.
    pub(crate) fn files_removed<'a>(&self, removed: impl Iterator<Item = &'a PathBuf>) {
        let removed: Vec<&PathBuf> = removed.collect();
        self.excluded.lock().retain(|p| !removed.iter().any(|r| p.starts_with(r)));
        let gone: Vec<PathBuf> =
            self.shown.lock().iter().filter(|p| removed.iter().any(|r| p.starts_with(r))).cloned().collect();
        for path in gone {
            self.publish(path, Vec::new());
        }
    }

    fn publish(&self, path: PathBuf, items: Vec<Diagnostic>) {
        let mut shown = self.shown.lock();
        if items.is_empty() {
            if !shown.remove(&path) {
                return;
            }
        } else {
            shown.insert(path.clone());
        }
        self.sink.emit(IdeEvent::Diagnostics { path: path.into(), source: SOURCE.into(), items });
    }

    async fn run(self: Arc<Self>) {
        loop {
            tokio::select! {
                _ = self.lifetime.cancelled() => return,
                _ = self.changed.notified() => {},
            }
            // Typing keeps replacing the pending job: lint once it pauses.
            tokio::select! {
                _ = self.lifetime.cancelled() => return,
                _ = tokio::time::sleep(DELAY) => {},
            }
            loop {
                let Some((path, job)) = self.pending.lock().pop_first() else { break };
                if !self.trusted.load(Ordering::Acquire) {
                    continue;
                }
                let Some(dir) = config_dir(&self.root, &path) else {
                    self.publish(path, Vec::new());
                    continue;
                };
                if job != Job::Saved && self.excluded.lock().contains(&path) {
                    continue;
                }
                let text = match &job {
                    Job::Saved => None,
                    Job::Buffer(text) => Some(text.as_str()),
                };
                let program = self.program();
                let Some(output) = lint(program.as_deref(), &dir, &path, text, &self.lifetime).await else { return };
                // Edited again meanwhile: the newer job's result replaces this one. Restricted
                // meanwhile: `trust_changed` already cleared the findings.
                if self.pending.lock().contains_key(&path) || !self.trusted.load(Ordering::Acquire) {
                    continue;
                }
                let result = output.map_err(|e| {
                    if let Some(program) = program.as_deref().filter(|_| e.kind() == std::io::ErrorKind::NotFound) {
                        format!("The SwiftLint executable set in Settings was not found: {}", program.display())
                    } else if e.kind() == std::io::ErrorKind::NotFound {
                        "swiftlint was not found on PATH. Install SwiftLint (brew install swiftlint), \
                         or from Settings › Languages & Frameworks › Language Servers."
                            .to_string()
                    } else {
                        format!("Cannot run swiftlint: {e}")
                    }
                });
                let result = result.and_then(|o| parse(&decode_tool_output(&o.stdout), &decode_tool_output(&o.stderr)));
                match result {
                    Ok(Report::Excluded) => {
                        self.excluded.lock().insert(path.clone());
                        self.publish(path, Vec::new());
                        *self.reported.lock() = None;
                    }
                    Ok(Report::Violations(violations)) => {
                        if job == Job::Saved {
                            self.excluded.lock().remove(&path);
                        }
                        let text = match job {
                            Job::Buffer(text) => text,
                            Job::Saved => std::fs::read(&path)
                                .map(|b| String::from_utf8_lossy(&b).into_owned())
                                .unwrap_or_default(),
                        };
                        let items = violations.into_iter().map(|v| diagnostic(v, &text)).collect();
                        self.publish(path, items);
                        *self.reported.lock() = None;
                    }
                    Err(text) => {
                        self.publish(path, Vec::new());
                        self.failure(text);
                    }
                }
            }
        }
    }

    fn failure(&self, text: String) {
        let mut reported = self.reported.lock();
        if reported.as_ref() == Some(&text) {
            return;
        }
        self.sink.emit(IdeEvent::Notify {
            level: NotifyLevel::Error,
            title: "SwiftLint check failed".into(),
            body: Some(text.clone()),
        });
        *reported = Some(text);
    }
}

impl DocumentObserver for SwiftLint {
    fn opened(&self, info: &DocumentInfo) {
        let path = info.path.to_path_buf();
        self.queue(&path, if info.dirty { Job::Buffer(info.text.clone()) } else { Job::Saved });
    }

    fn changed(
        &self,
        _doc: ide_core::DocId,
        path: &Path,
        _version: u32,
        _changes: &[AppliedChange],
        full_text: &dyn Fn() -> String,
    ) {
        if path.extension().is_some_and(|e| e == "swift") {
            self.queue(path, Job::Buffer(full_text()));
        }
    }

    fn saved(&self, _doc: ide_core::DocId, path: &Path, _text: &str, _bytes: &[u8]) {
        self.queue(path, Job::Saved);
    }

    /// A closed buffer's unsaved text is gone, and with it what its diagnostics described.
    fn closed(&self, _doc: ide_core::DocId, path: &Path) {
        self.pending.lock().remove(path);
        self.publish(path.to_path_buf(), Vec::new());
    }
}

/// The folder of the `.swiftlint.yml` nearest to `file` within the project, where SwiftLint
/// runs so it finds that configuration. Files outside the project, or below no configuration,
/// are not linted.
fn config_dir(root: &Path, file: &Path) -> Option<PathBuf> {
    file.ancestors()
        .skip(1)
        .take_while(|d| d.starts_with(root))
        .find(|d| d.join(CONFIG).is_file())
        .map(Path::to_path_buf)
}

/// Runs `swiftlint lint` (`program`, else `swiftlint` from PATH) in `dir` on the saved `file`,
/// or on `text` through stdin; `None` when `cancel` fires first, which kills it.
async fn lint(
    program: Option<&Path>,
    dir: &Path,
    file: &Path,
    text: Option<&str>,
    cancel: &CancellationToken,
) -> Option<std::io::Result<Output>> {
    let mut cmd = std::process::Command::new(program.unwrap_or(Path::new("swiftlint")));
    cmd.args(["lint", "--reporter", "json", "--quiet", "--no-cache"]).current_dir(dir);
    match text {
        Some(_) => cmd.arg("--use-stdin"),
        None => cmd.arg("--force-exclude").arg(file),
    };
    let mut cmd = ide_core::process::prepare_tool_async(cmd, Some(cancel)).await.ok()?;
    #[cfg(target_os = "macos")]
    command_line_tools_sourcekit(&mut cmd);
    cmd.stdin(if text.is_some() { Stdio::piped() } else { Stdio::null() });
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut cmd = tokio::process::Command::from(cmd);
    cmd.kill_on_drop(true);
    let run = async {
        let mut child = cmd.spawn()?;
        if let (Some(text), Some(mut stdin)) = (text, child.stdin.take()) {
            stdin.write_all(text.as_bytes()).await?;
        }
        child.wait_with_output().await
    };
    tokio::select! {
        output = run => Some(output),
        () = cancel.cancelled() => None,
    }
}

/// SwiftLint loads SourceKit from the default toolchain of the selected Xcode. With only the
/// Command Line Tools selected there is none, so it is given the tools' own SourceKit.
#[cfg(target_os = "macos")]
fn command_line_tools_sourcekit(cmd: &mut std::process::Command) {
    let env = |name: &str| {
        match cmd.get_envs().find(|(k, _)| *k == name) {
            Some((_, value)) => value.map(std::ffi::OsStr::to_owned),
            None => std::env::var_os(name),
        }
        .filter(|v| !v.is_empty())
    };
    if env("TOOLCHAIN_DIR").is_some() || env("XCODE_DEFAULT_TOOLCHAIN_OVERRIDE").is_some() {
        return;
    }
    let developer = env("DEVELOPER_DIR").map(PathBuf::from).or_else(|| selected_developer_dir().clone());
    if let Some(dir) = developer.filter(|d| sourcekit_outside_a_toolchain(d)) {
        cmd.env("TOOLCHAIN_DIR", dir);
    }
}

#[cfg(target_os = "macos")]
fn selected_developer_dir() -> &'static Option<PathBuf> {
    static DIR: std::sync::OnceLock<Option<PathBuf>> = std::sync::OnceLock::new();
    DIR.get_or_init(|| {
        let mut cmd = std::process::Command::new("/usr/bin/xcode-select");
        cmd.arg("-p").stdin(Stdio::null()).stderr(Stdio::null());
        let out = cmd.output().ok().filter(|o| o.status.success())?;
        let dir = String::from_utf8_lossy(&out.stdout).trim().to_owned();
        (!dir.is_empty()).then(|| PathBuf::from(dir))
    })
}

#[cfg(any(test, target_os = "macos"))]
/// A developer folder with SourceKit in `usr/lib` but no Xcode default toolchain: the Command Line Tools.
fn sourcekit_outside_a_toolchain(developer: &Path) -> bool {
    !developer.join("Toolchains/XcodeDefault.xctoolchain").is_dir()
        && developer.join("usr/lib/sourcekitdInProc.framework").is_dir()
}

/// One entry of SwiftLint's JSON report; `line` and `character` are 1-based, the
/// character counted in UTF-16 units.
#[derive(Debug, Deserialize, PartialEq)]
struct Violation {
    line: Option<u32>,
    character: Option<u32>,
    reason: String,
    rule_id: String,
    severity: String,
}

#[derive(Debug, PartialEq)]
enum Report {
    Violations(Vec<Violation>),
    /// `--force-exclude` dropped the file: the configuration's `excluded` lists it.
    Excluded,
}

/// The `--reporter json` report (SwiftLint exits with 2 when it has errors), or the text
/// to report when there is none.
fn parse(stdout: &str, stderr: &str) -> Result<Report, String> {
    if let Ok(violations) = serde_json::from_str::<Vec<Violation>>(stdout.trim()) {
        return Ok(Report::Violations(violations));
    }
    if stderr.contains("No lintable files found") {
        return Ok(Report::Excluded);
    }
    let lines: Vec<&str> = stderr.lines().chain(stdout.lines()).map(str::trim).filter(|l| !l.is_empty()).collect();
    if lines.is_empty() {
        return Err("SwiftLint ended with no report".into());
    }
    Err(lines.iter().take(20).copied().collect::<Vec<_>>().join("\n"))
}

fn diagnostic(v: Violation, text: &str) -> Diagnostic {
    Diagnostic {
        range: range(text, v.line, v.character),
        severity: if v.severity.eq_ignore_ascii_case("error") { Severity::Error } else { Severity::Warning },
        message: v.reason,
        source: Some("SwiftLint".into()),
        server: Some(SOURCE.into()),
        code: Some(v.rule_id),
        unnecessary: false,
        deprecated: false,
    }
}

/// The word at the reported position, or the line from its first non-blank character when
/// SwiftLint gives no column (or the column has no word: a semicolon, a brace).
fn range(text: &str, line: Option<u32>, character: Option<u32>) -> Range {
    let line = line.unwrap_or(1).max(1) - 1;
    let content = text.strip_prefix('\u{feff}').unwrap_or(text).split('\n').nth(line as usize).unwrap_or("");
    let content: Vec<u16> = content.trim_end().encode_utf16().collect();
    let len = u32::try_from(content.len()).unwrap_or(u32::MAX);
    let Some(start) = character.map(|c| c.max(1) - 1).filter(|&c| c < len) else {
        let indent = content.iter().take_while(|&&u| u == u16::from(b' ') || u == u16::from(b'\t')).count();
        return Range { start: Pos { line, col: indent as u32 }, end: Pos { line, col: len } };
    };
    let word = |u: &u16| char::from_u32(u32::from(*u)).is_some_and(|c| c.is_alphanumeric() || c == '_');
    let run = content[start as usize..].iter().take_while(|u| word(u)).count() as u32;
    Range { start: Pos { line, col: start }, end: Pos { line, col: start + run.max(1) } }
}

#[cfg(test)]
mod tests {
    use super::*;

    const REPORT: &str = r#"[
      {"character": 5, "file": null, "line": 1, "reason": "Variable name 'a_b' should only contain alphanumeric characters",
       "rule_id": "identifier_name", "severity": "Error", "type": "Identifier Name"},
      {"character": null, "file": "/p/A.swift", "line": 3, "reason": "Line should be 40 characters or less",
       "rule_id": "line_length", "severity": "Warning", "type": "Line Length"},
      {"character": 13, "file": null, "line": 2, "reason": "Lines should not have trailing semicolons",
       "rule_id": "trailing_semicolon", "severity": "Warning", "type": "Trailing Semicolon"}
    ]"#;

    #[test]
    fn violations_map_to_diagnostics() {
        let Ok(Report::Violations(violations)) = parse(REPORT, "") else { panic!() };
        let text = "let a_b = 1\nlet 😀x = 1 ;\n    let long = 2\n";
        let items: Vec<Diagnostic> = violations.into_iter().map(|v| diagnostic(v, text)).collect();
        let summary: Vec<_> = items.iter().map(|d| (d.code.as_deref().unwrap(), d.severity, d.range)).collect();
        let r = |line, a, b| Range { start: Pos { line, col: a }, end: Pos { line, col: b } };
        assert_eq!(
            summary,
            [
                ("identifier_name", Severity::Error, r(0, 4, 7)),
                // No column: the line from its first non-blank character.
                ("line_length", Severity::Warning, r(2, 4, 16)),
                // UTF-16 columns: the emoji takes two, and a semicolon gets one.
                ("trailing_semicolon", Severity::Warning, r(1, 12, 13)),
            ]
        );
        assert_eq!((items[0].source.as_deref(), items[0].server.as_deref()), (Some("SwiftLint"), Some("swiftlint")));
        assert!(items[0].message.starts_with("Variable name 'a_b'"));
    }

    #[test]
    fn excluded_files_and_failures_are_told_apart() {
        assert_eq!(parse("[]\n", ""), Ok(Report::Violations(vec![])));
        let excluded = "Error: No lintable files found at paths: 'Gen/g.swift'\n";
        assert_eq!(parse("", excluded), Ok(Report::Excluded));
        assert_eq!(parse("", "Fatal error: crashed\n\n"), Err("Fatal error: crashed".into()));
        assert_eq!(parse("", ""), Err("SwiftLint ended with no report".into()));
        // A bad column or line stays on the text.
        assert_eq!(
            range("x", Some(9), Some(40)),
            Range { start: Pos { line: 8, col: 0 }, end: Pos { line: 8, col: 0 } }
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn the_executable_set_in_settings_lints() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("p");
        std::fs::create_dir_all(root.join("tools")).unwrap();
        let sink: SharedSink = Arc::new(|_| {});
        let linter = |root: &Path| {
            let settings = Arc::new(SettingsStore::load(&dir.path().join("config"), Some(root)));
            SwiftLint::new(root.to_path_buf(), settings, sink.clone(), Arc::new(AtomicBool::new(true)))
        };
        assert_eq!(linter(&root).program(), None);

        let script = root.join("tools/lint");
        std::fs::write(&script, format!("#!/bin/sh\necho '{}'\n", REPORT.replace('\n', " "))).unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::create_dir_all(root.join(".openidea")).unwrap();
        std::fs::write(root.join(".openidea/settings.toml"), "[tools.swiftlint]\npath = \"tools/lint\"\n").unwrap();
        let program = linter(&root).program();
        assert_eq!(program.as_deref(), Some(script.as_path()), "relative to the project");

        let file = root.join("A.swift");
        let output = lint(program.as_deref(), &root, &file, None, &CancellationToken::new()).await.unwrap().unwrap();
        let Ok(Report::Violations(violations)) = parse(&String::from_utf8_lossy(&output.stdout), "") else { panic!() };
        assert_eq!(violations.len(), 3);
    }

    #[test]
    fn only_the_command_line_tools_need_their_sourcekit_named() {
        let dir = tempfile::tempdir().unwrap();
        let clt = dir.path().join("CommandLineTools");
        std::fs::create_dir_all(clt.join("usr/lib/sourcekitdInProc.framework")).unwrap();
        assert!(sourcekit_outside_a_toolchain(&clt));
        let xcode = dir.path().join("Xcode.app/Contents/Developer");
        std::fs::create_dir_all(xcode.join("Toolchains/XcodeDefault.xctoolchain/usr/lib")).unwrap();
        std::fs::create_dir_all(xcode.join("usr/lib/sourcekitdInProc.framework")).unwrap();
        assert!(!sourcekit_outside_a_toolchain(&xcode));
        assert!(!sourcekit_outside_a_toolchain(dir.path()));
    }

    #[test]
    fn the_nearest_configuration_in_the_project_wins() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("p");
        std::fs::create_dir_all(root.join("Sources/App")).unwrap();
        std::fs::create_dir_all(root.join("Pkg/Sources")).unwrap();
        let file = root.join("Sources/App/A.swift");
        assert_eq!(config_dir(&root, &file), None);
        std::fs::write(dir.path().join(CONFIG), "").unwrap();
        assert_eq!(config_dir(&root, &file), None, "a configuration above the project is not the project's");
        std::fs::write(root.join(CONFIG), "").unwrap();
        std::fs::write(root.join("Pkg").join(CONFIG), "").unwrap();
        assert_eq!(config_dir(&root, &file), Some(root.clone()));
        assert_eq!(config_dir(&root, &root.join("Pkg/Sources/B.swift")), Some(root.join("Pkg")));
    }
}
