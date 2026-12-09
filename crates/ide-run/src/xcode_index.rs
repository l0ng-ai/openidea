//! Low-priority Xcode builds for xcode-build-server's initial compiler arguments.

use ide_core::cli_process::{CliTool, Decoding};
use ide_core::error::ErrorKind;
use ide_core::{CancellationToken, IdeError, IdeResult};
use serde::Serialize;
use specta::Type;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use crate::xcode;

/// The DerivedData directory of the scheme Run builds first ([`xcode::first_run_params`]), using the selected project or workspace.
/// Used when generating the BSP config so a workspace's package schemes can be skipped.
pub fn first_scheme_build_root(root: &Path, container: &str) -> Option<PathBuf> {
    let scheme = xcode::first_run_params(root)?.remove("scheme")?;
    let flag = if container.ends_with(".xcworkspace") { "-workspace" } else { "-project" };
    let args = [flag, container, "-scheme", &scheme, "-showBuildSettings", "-json"].map(String::from);
    let out = xcode::output(root, "xcodebuild", &args, None).ok()?;
    crate::xcode_clean::derived_data_of(&out)
}

/// The DerivedData folder an xcode-build-server `buildServer.json` at `root` reads build logs
/// from (`kind: xcode`, `build_root`); `None` for another server's config, or none.
fn xcode_build_root(root: &Path) -> Option<PathBuf> {
    let text = std::fs::read_to_string(root.join("buildServer.json")).ok()?;
    let config: serde_json::Value = serde_json::from_str(&text).ok()?;
    if config.get("kind").and_then(|k| k.as_str()) != Some("xcode") {
        return None;
    }
    config.get("build_root").and_then(|r| r.as_str()).filter(|r| !r.is_empty()).map(PathBuf::from)
}

/// Whether `build_root` has a build log for xcode-build-server to read: a build by Run or Xcode.
fn has_build_log(build_root: &Path) -> bool {
    std::fs::read_to_string(build_root.join("Logs/Build/LogStoreManifest.plist"))
        .is_ok_and(|manifest| manifest.contains(".xcactivitylog"))
}

/// Xcode's build database in `build_root`. While another process (Xcode's build service) has it
/// open, a second build of the folder fails with "database is locked".
fn build_db(build_root: &Path) -> PathBuf {
    build_root.join("Build/Intermediates.noindex/XCBuildData/build.db")
}

/// Whether a process has `file` open (`lsof`), i.e. Xcode is building or has the project open.
fn in_use(file: &Path) -> bool {
    if !file.exists() {
        return false;
    }
    let mut cmd = Command::new("lsof");
    ide_core::process::prepare(&mut cmd).arg("-t").arg("--").arg(file).stdin(Stdio::null()).stderr(Stdio::null());
    cmd.output().is_ok_and(|o| !o.stdout.iter().all(u8::is_ascii_whitespace))
}

/// The target an `xcodebuild` step line names: `SwiftCompile … (in target 'Kit' from project 'App')`.
fn step_target(line: &str) -> Option<&str> {
    let rest = &line[line.find("(in target '")? + "(in target '".len()..];
    Some(&rest[..rest.find('\'')?])
}

/// What the background build for code insight did.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum XcodeIndexBuild {
    /// Nothing to do: no xcode-build-server config, or DerivedData already has a build log.
    NotNeeded,
    /// Built; sourcekit-lsp restarted to read it.
    Built,
    /// Xcode is using the build folder: the build it makes (or made) serves instead.
    XcodeBusy,
    /// Stopped from the task list, or the project closed.
    Cancelled,
    /// The build failed; what it compiled still serves, sourcekit-lsp restarted.
    Failed { message: String },
}

/// The configured build folder when sourcekit-lsp still needs its first build log.
pub fn pending_build_root(root: &Path) -> Option<PathBuf> {
    xcode_build_root(root).filter(|build_root| !has_build_log(build_root))
}

/// Downloads the scheme's package dependencies before anything else reads the project, reporting
/// each repository `xcodebuild` fetches: `-showBuildSettings -json` downloads them in silence, which
/// on a slow network looks like a hang. A failure is left to the build to report.
fn resolve_packages(cmd: Command, on_fetch: xcode::Progress, cancel: &CancellationToken) -> IdeResult<()> {
    CliTool::new("xcodebuild", Decoding::Utf8Lossy).stream(cmd, cancel, &mut |_, line| {
        if line.starts_with("Fetching from ") || line.starts_with("Updating from ") {
            on_fetch(line.trim());
        }
    })?;
    Ok(())
}

/// Builds the same destination as Run and reports the packages Xcode fetches, then the targets as
/// it starts them.
pub fn build(
    root: &Path,
    build_root: &Path,
    params: &BTreeMap<String, String>,
    on_progress: xcode::Progress,
    cancel: &CancellationToken,
) -> IdeResult<XcodeIndexBuild> {
    let result = (|| {
        let mut resolve = Command::new("xcodebuild");
        resolve
            .args(xcode::build_args(params, None).map_err(IdeError::invalid)?)
            .arg("-resolvePackageDependencies")
            .current_dir(root)
            .env(xcode::XCODEBUILD_ENV.0, xcode::XCODEBUILD_ENV.1);
        resolve_packages(resolve, on_progress, cancel)?;
        on_progress("Reading build settings…");
        let destination = xcode::index_destination(root, params, cancel)?;
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        if in_use(&build_db(build_root)) {
            return Ok(XcodeIndexBuild::XcodeBusy);
        }
        let args = xcode::build_args(params, Some(&destination)).map_err(IdeError::invalid)?;
        run_build(build_command(root, args), on_progress, cancel)
    })();
    match result {
        Err(e) if e.kind == ErrorKind::Cancelled => Ok(XcodeIndexBuild::Cancelled),
        outcome => outcome,
    }
}

/// `xcodebuild build` at utility priority, with the environment a Run builds with, so the Run
/// after it reuses its build description.
fn build_command(root: &Path, args: Vec<String>) -> Command {
    let mut cmd = Command::new("taskpolicy");
    cmd.args(["-c", "utility", "xcodebuild"])
        .args(args)
        .arg("build")
        .current_dir(root)
        .env(xcode::XCODEBUILD_ENV.0, xcode::XCODEBUILD_ENV.1);
    cmd
}

fn run_build(cmd: Command, on_target: xcode::Progress, cancel: &CancellationToken) -> IdeResult<XcodeIndexBuild> {
    const MAX_ERRORS: usize = 5;
    let (mut errors, mut tail, mut target, mut locked) = (Vec::new(), Vec::new(), String::new(), false);
    let (success, _) = CliTool::new("xcodebuild", Decoding::Utf8Lossy).stream(cmd, cancel, &mut |_, line| {
        if let Some(t) = step_target(&line).filter(|t| *t != target) {
            target = t.to_owned();
            on_target(&target);
        }
        locked |= line.contains("database is locked");
        if (line.contains(" error: ") || line.starts_with("error: ")) && errors.len() < MAX_ERRORS {
            let error = line.trim().to_owned();
            if !errors.contains(&error) {
                errors.push(error);
            }
        }
        tail.push(line);
        let excess = tail.len().saturating_sub(MAX_ERRORS);
        tail.drain(..excess);
    })?;
    Ok(if success {
        XcodeIndexBuild::Built
    } else if locked {
        XcodeIndexBuild::XcodeBusy
    } else {
        let lines = if errors.is_empty() { tail } else { errors };
        XcodeIndexBuild::Failed { message: lines.join("\n") }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_only_for_an_xcode_build_server_config_without_a_build_log() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        assert_eq!(xcode_build_root(root), None);
        let dd = root.join("DerivedData/App-abc");
        // Built as JSON, not by formatting: a Windows path's backslashes need escaping.
        let config =
            |kind: &str| serde_json::json!({"name": "xcode build server", "kind": kind, "build_root": dd}).to_string();
        std::fs::write(root.join("buildServer.json"), config("manual")).unwrap();
        assert_eq!(xcode_build_root(root), None, "a hand-written .compile config");
        std::fs::write(root.join("buildServer.json"), r#"{"name":"sourcekit-xcode-bsp","argv":["x"]}"#).unwrap();
        assert_eq!(xcode_build_root(root), None, "another build server prepares targets itself");
        std::fs::write(root.join("buildServer.json"), config("xcode")).unwrap();
        assert_eq!(xcode_build_root(root), Some(dd.clone()));

        assert!(!has_build_log(&dd));
        let logs = dd.join("Logs/Build");
        std::fs::create_dir_all(&logs).unwrap();
        // What a build folder holds after a clean: a manifest without logs.
        let manifest = |logs: &str| {
            format!(
                r#"<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>logFormatVersion</key><integer>11</integer><key>logs</key><dict>{logs}</dict></dict></plist>"#
            )
        };
        std::fs::write(logs.join("LogStoreManifest.plist"), manifest("")).unwrap();
        assert!(!has_build_log(&dd));
        std::fs::write(
            logs.join("LogStoreManifest.plist"),
            manifest("<key>F6</key><dict><key>fileName</key><string>F6.xcactivitylog</string></dict>"),
        )
        .unwrap();
        assert!(has_build_log(&dd));
    }

    #[cfg(unix)]
    #[test]
    fn reports_the_packages_being_fetched() {
        let mut cmd = Command::new("/bin/sh");
        cmd.args([
            "-c",
            "printf 'Resolve Package Graph\\n\\nFetching from https://example.com/A.git (cached)\\nUpdating from https://example.com/B.git\\nCreating working copy of package A\\n'; exit 74",
        ]);
        let seen = std::cell::RefCell::new(Vec::new());
        resolve_packages(cmd, &|line| seen.borrow_mut().push(line.to_owned()), &CancellationToken::new()).unwrap();
        assert_eq!(
            seen.into_inner(),
            ["Fetching from https://example.com/A.git (cached)", "Updating from https://example.com/B.git"]
        );
    }

    #[test]
    fn reads_the_target_of_a_build_step() {
        assert_eq!(
            step_target("SwiftCompile normal arm64 /p/Kit/Greeter.swift (in target 'Kit' from project 'A11Demo')"),
            Some("Kit")
        );
        assert_eq!(step_target("    cd /p"), None);
        assert_eq!(step_target("** BUILD SUCCEEDED **"), None);
        assert_eq!(step_target("(in target 'Unterminated"), None);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn sees_a_build_database_another_process_has_open() {
        let tmp = tempfile::tempdir().unwrap();
        let db = build_db(tmp.path());
        assert!(!in_use(&db), "no build folder yet");
        std::fs::create_dir_all(db.parent().unwrap()).unwrap();
        std::fs::write(&db, "").unwrap();
        assert!(!in_use(&db));
        let open = std::fs::File::open(&db).unwrap();
        assert!(in_use(&db));
        drop(open);
        assert!(!in_use(&db));
    }

    #[test]
    fn the_build_runs_with_the_environment_of_a_run() {
        let cmd = build_command(Path::new("/p"), vec!["-scheme".into(), "App".into()]);
        let env: Vec<_> = cmd.get_envs().collect();
        let (key, value) = xcode::XCODEBUILD_ENV;
        assert_eq!(env, [(std::ffi::OsStr::new(key), Some(std::ffi::OsStr::new(value)))]);
        assert_eq!(cmd.get_args().collect::<Vec<_>>(), ["-c", "utility", "xcodebuild", "-scheme", "App", "build"]);
    }

    #[cfg(unix)]
    #[test]
    fn cancelling_settings_and_build_reaps_the_child() {
        use std::time::{Duration, Instant};

        for reading_settings in [true, false] {
            let tmp = tempfile::tempdir().unwrap();
            let pid_file = tmp.path().join("pid");
            let args = ["-c", "echo $$ > \"$1\"; while :; do sleep 1; done", "xcodebuild", pid_file.to_str().unwrap()]
                .map(String::from);
            let cancel = CancellationToken::new();
            let canceller = std::thread::spawn({
                let cancel = cancel.clone();
                move || {
                    let deadline = Instant::now() + Duration::from_secs(5);
                    loop {
                        if let Some(pid) = std::fs::read_to_string(&pid_file).ok().filter(|s| !s.trim().is_empty()) {
                            cancel.cancel();
                            break pid;
                        }
                        if Instant::now() >= deadline {
                            cancel.cancel();
                            panic!("Xcode child did not start");
                        }
                        std::thread::sleep(Duration::from_millis(10));
                    }
                }
            });
            let result = if reading_settings {
                xcode::output(tmp.path(), "/bin/sh", &args, Some(&cancel)).map(|_| ())
            } else {
                let mut cmd = Command::new("/bin/sh");
                cmd.args(&args).current_dir(tmp.path());
                run_build(cmd, &|_| {}, &cancel).map(|_| ())
            };
            assert_eq!(result.unwrap_err().kind, ErrorKind::Cancelled);
            let pid = canceller.join().unwrap();
            assert!(!Command::new("/bin/kill").args(["-0", pid.trim()]).output().unwrap().status.success());
        }
    }
}
