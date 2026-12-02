//! Code insight for Xcode projects: sourcekit-lsp doesn't read `.xcodeproj` / `.xcworkspace`
//! files, it gets their build settings from a Build Server Protocol server named in
//! `.bsp/*.json` or the legacy `buildServer.json`. The IDE neither bundles nor installs a BSP
//! server: when a trusted project has none, it runs the one on `PATH` (xcode-build-server,
//! sourcekit-xcode-bsp) to write the config, keeps the config out of Git through
//! `.git/info/exclude`, then restarts sourcekit-lsp.
//!
//! xcode-build-server reads compiler arguments from the latest build log in DerivedData, so
//! until the project's first build it has none to give. [`xcode_index_build`] runs that build in
//! the background, the way Run would, so cross-file code insight works without pressing Run.
use crate::Host;
use ide_command::command;
use ide_core::{CancellationToken, IdeError, IdeEvent, IdeResult, TaskId};
use serde::Serialize;
use specta::Type;
use std::io::BufRead;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

/// The generators, in order of preference, and their arguments for `container`.
const TOOLS: [&str; 2] = ["xcode-build-server", "sourcekit-xcode-bsp"];

fn tool_args(tool: &str, container: &str, build_root: Option<&Path>) -> Vec<String> {
    if tool == "sourcekit-xcode-bsp" {
        // Detects the workspace or project in the working directory itself.
        return vec!["init".into()];
    }
    let flag = if container.ends_with(".xcworkspace") { "-workspace" } else { "-project" };
    // Without `-scheme` it binds the scheme built last.
    let mut args: Vec<String> = vec!["config".into(), flag.into(), container.into()];
    if let Some(dir) = build_root {
        args.extend(["--build_root".into(), dir.to_string_lossy().into_owned()]);
    }
    args
}

/// The DerivedData folder Xcode (and a run) builds `container` in, read from the build settings of
/// the first scheme in `root`'s projects. Without it xcode-build-server reads the build settings of
/// the workspace's first scheme, which may be a package's with none (an `IndexError` on a Tuist
/// workspace whose first scheme is a Swift package). `None` leaves it to xcode-build-server.
fn build_root(root: &Path, container: &str) -> Option<std::path::PathBuf> {
    let scheme = ide_run::xcode::schemes(root).into_iter().next()?.name;
    let flag = if container.ends_with(".xcworkspace") { "-workspace" } else { "-project" };
    let mut cmd = Command::new("xcodebuild");
    ide_core::process::prepare(&mut cmd)
        .args([flag, container, "-scheme", &scheme, "-showBuildSettings", "-json"])
        .current_dir(root)
        .stdin(Stdio::null())
        .stderr(Stdio::null());
    let out = cmd.output().ok().filter(|o| o.status.success())?;
    ide_run::xcode_clean::derived_data_of(&String::from_utf8_lossy(&out.stdout))
}

/// The config `tool` writes at the project root.
fn config_name(tool: &str) -> &'static str {
    if tool == "sourcekit-xcode-bsp" { ".bsp" } else { "buildServer.json" }
}

fn git(root: &Path, args: &[&str]) -> Option<std::process::Output> {
    let mut cmd = Command::new("git");
    ide_core::process::prepare(&mut cmd).arg("-C").arg(root).args(args).stdin(Stdio::null());
    cmd.output().ok()
}

/// Adds `name` (a file or folder at `root`) to the repository's `info/exclude`, so a generated
/// machine-specific config doesn't show up as a change. Nothing when `root` isn't in a Git
/// repository or `name` is already tracked or ignored. Returns whether it added the line.
fn exclude_from_git(root: &Path, name: &str) -> std::io::Result<bool> {
    let ok = |args: &[&str]| git(root, args).filter(|o| o.status.success());
    let text = |o: std::process::Output| String::from_utf8_lossy(&o.stdout).trim_end_matches('\n').to_owned();
    let Some(exclude) = ok(&["rev-parse", "--git-path", "info/exclude"]).map(text) else { return Ok(false) };
    let prefix = ok(&["rev-parse", "--show-prefix"]).map(text).unwrap_or_default();
    if ok(&["ls-files", "--error-unmatch", "--", name]).is_some() || ok(&["check-ignore", "-q", "--", name]).is_some() {
        return Ok(false);
    }
    let exclude = root.join(exclude);
    if let Some(dir) = exclude.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let before = std::fs::read_to_string(&exclude).unwrap_or_default();
    let sep = if before.is_empty() || before.ends_with('\n') { "" } else { "\n" };
    let mut file = std::fs::OpenOptions::new().create(true).append(true).open(&exclude)?;
    std::io::Write::write_all(&mut file, format!("{sep}/{prefix}{name}\n").as_bytes())?;
    Ok(true)
}

/// An Xcode project without a BSP config, at the project root.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct XcodeBspSetup {
    /// The `.xcworkspace` (preferred) or `.xcodeproj` the config is generated for.
    pub container: String,
    /// The generator found on `PATH`; `None`: neither is installed.
    pub tool: Option<String>,
}

/// `name` is an Xcode bundle directly in the root, not a path or an option.
fn is_container_name(name: &str) -> bool {
    !name.starts_with(['-', '.'])
        && !name.contains(['/', '\\'])
        && (name.ends_with(".xcworkspace") || name.ends_with(".xcodeproj"))
}

/// The `.xcworkspace` (else `.xcodeproj`) at `root` when `root` has no BSP config.
fn unconfigured_container(root: &Path) -> Option<String> {
    if root.join("buildServer.json").exists() || root.join(".bsp").is_dir() {
        return None;
    }
    let mut names: Vec<String> = std::fs::read_dir(root)
        .ok()?
        .flatten()
        .filter(|e| e.path().is_dir())
        .filter_map(|e| e.file_name().into_string().ok())
        .collect();
    names.sort();
    let find = |ext: &str| names.iter().find(|n| n.ends_with(ext)).cloned();
    find(".xcworkspace").or_else(|| find(".xcodeproj"))
}

/// What the project root needs for code insight in its Xcode project; `None` when it has no
/// Xcode project, or already has a BSP config.
#[command(trust = trusted)]
pub fn xcode_bsp_setup(host: &Host, window: &str) -> IdeResult<Option<XcodeBspSetup>> {
    let root = host.project(window)?.root.clone();
    let Some(container) = unconfigured_container(&root) else { return Ok(None) };
    let search = ide_core::tool_path::search_path_in(&root);
    let tool =
        TOOLS.iter().find(|t| ide_core::tool_path::find_command(t, &search, &root).is_some()).map(|t| t.to_string());
    Ok(Some(XcodeBspSetup { container, tool }))
}

/// Writes the BSP config at the project root with `tool`, adds it to `.git/info/exclude`
/// ([`exclude_from_git`]), then restarts the project's sourcekit-lsp so it reads it.
#[command(trust = trusted)]
pub async fn xcode_bsp_generate(host: &Host, window: &str, tool: String, container: String) -> IdeResult<()> {
    if !TOOLS.contains(&tool.as_str()) {
        return Err(IdeError::invalid(format!("not a BSP config generator: {tool}")));
    }
    if !is_container_name(&container) {
        return Err(IdeError::invalid(format!("not an Xcode workspace or project: {container}")));
    }
    let project = host.project(window)?;
    let root = project.root.clone();
    super::blocking(move || {
        let search = ide_core::tool_path::search_path_in(&root);
        let exe = ide_core::tool_path::find_command(&tool, &search, &root)
            .ok_or_else(|| IdeError::unavailable(format!("{tool} is not installed")))?;
        let mut cmd = Command::new(exe);
        ide_core::process::prepare(&mut cmd)
            // An absolute path: with `--build_root` it is written to the config as given.
            .args(tool_args(&tool, &root.join(&container).to_string_lossy(), build_root(&root, &container).as_deref()))
            .current_dir(&root)
            .env("PATH", &search)
            .stdin(Stdio::null());
        let out = cmd.output().map_err(|e| IdeError::unavailable(format!("{tool}: {e}")))?;
        if out.status.success() {
            // Best effort: a config that shows up in `git status` is a nuisance, not a failure.
            if let Err(e) = exclude_from_git(&root, config_name(&tool)) {
                tracing::warn!("could not add {} to .git/info/exclude: {e}", config_name(&tool));
            }
            return Ok(());
        }
        let stderr = String::from_utf8_lossy(&out.stderr);
        let stdout = String::from_utf8_lossy(&out.stdout);
        let message = if stderr.trim().is_empty() { stdout } else { stderr };
        Err(IdeError::unavailable(format!("{tool} failed: {}", message.trim())))
    })
    .await?;
    for server in project.lsp.servers().into_iter().filter(|s| s.name == "sourcekit-lsp") {
        project.lsp.restart(server.id).await?;
    }
    Ok(())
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

/// Project roots with a background build running and the token that stops it: a second check
/// doesn't start another, and Run stops it ([`stop_index_build`]).
static RUNNING: std::sync::Mutex<Vec<(PathBuf, CancellationToken)>> = std::sync::Mutex::new(Vec::new());

/// Stops `root`'s background build, if one runs: an Xcode run, test or clean is about to build
/// in the same DerivedData and would otherwise wait for it at its low priority. The run's build
/// carries on from what it built.
pub(crate) fn stop_index_build(root: &Path) {
    for (_, cancel) in RUNNING.lock().unwrap_or_else(|e| e.into_inner()).iter().filter(|(r, _)| r == root) {
        cancel.cancel();
    }
}

/// Builds what Run builds (its first configuration, for its destination) at low priority
/// (`taskpolicy -c utility`), when the project's xcode-build-server config has no build log to
/// read yet: until then sourcekit-lsp has no compiler arguments, so types from other targets and
/// packages don't resolve. A cancellable background task; it backs off while Xcode uses the build
/// folder. Run later builds incrementally on top of it.
#[command(trust = trusted)]
pub async fn xcode_index_build(host: &Host, window: &str) -> IdeResult<XcodeIndexBuild> {
    let project = host.project(window)?;
    let root = project.root.clone();
    let Some(build_root) = xcode_build_root(&root) else { return Ok(XcodeIndexBuild::NotNeeded) };
    if has_build_log(&build_root) || !cfg!(target_os = "macos") {
        return Ok(XcodeIndexBuild::NotNeeded);
    }
    // Also stopped when the project closes.
    let cancel = project.closed.child_token();
    {
        let mut running = RUNNING.lock().unwrap_or_else(|e| e.into_inner());
        if running.iter().any(|(r, _)| r == &root) {
            return Ok(XcodeIndexBuild::NotNeeded);
        }
        running.push((root.clone(), cancel.clone()));
    }
    let sink = project.sink.clone();
    let dir = root.clone();
    let result = super::blocking(move || index_build(&dir, &build_root, &sink, &cancel)).await;
    RUNNING.lock().unwrap_or_else(|e| e.into_inner()).retain(|(r, _)| r != &root);
    let result = result?;
    if matches!(result, XcodeIndexBuild::Built | XcodeIndexBuild::Failed { .. }) {
        for server in project.lsp.servers().into_iter().filter(|s| s.name == "sourcekit-lsp") {
            project.lsp.restart(server.id).await?;
        }
    }
    Ok(result)
}

/// Error lines of a failed build shown in the notification.
const MAX_ERRORS: usize = 5;

fn index_build(
    root: &Path,
    build_root: &Path,
    sink: &ide_core::SharedSink,
    cancel: &CancellationToken,
) -> IdeResult<XcodeIndexBuild> {
    let params = ide_run::xcode::first_run_params(root)
        .ok_or_else(|| IdeError::unavailable("The Xcode project has no scheme to build"))?;
    let scheme = params.get("scheme").cloned().unwrap_or_default();
    let task = TaskId::next();
    let _cancel_handle = ide_core::task::on_cancel(task, {
        let cancel = cancel.clone();
        move || cancel.cancel()
    });
    let progress = |message: Option<String>, done: bool| {
        sink.emit(IdeEvent::Task {
            id: task,
            title: format!("Building {scheme} for code insight"),
            message,
            fraction: None,
            done,
            cancellable: !done,
        });
    };
    let stopped = || cancel.is_cancelled();
    progress(Some("Reading build settings…".into()), false);
    let result = (|| {
        // The same destination Run picks, so Run reuses what this builds.
        let destination = ide_run::xcode::destination(root, &params)?;
        if stopped() {
            return Ok(XcodeIndexBuild::Cancelled);
        }
        if in_use(&build_db(build_root)) {
            return Ok(XcodeIndexBuild::XcodeBusy);
        }
        let args = ide_run::xcode::build_args(&params, Some(&destination)).map_err(IdeError::invalid)?;
        run_build(root, &args, &|target| progress(Some(target.to_owned()), false), &stopped)
    })();
    progress(None, true);
    result
}

/// Runs `xcodebuild <args> build` in `dir` at utility priority, reporting each target it starts
/// working on to `on_target`; stops it once `stopped` returns true.
fn run_build(
    dir: &Path,
    args: &[String],
    on_target: &dyn Fn(&str),
    stopped: &dyn Fn() -> bool,
) -> IdeResult<XcodeIndexBuild> {
    let mut cmd = Command::new("taskpolicy");
    ide_core::process::prepare(ide_core::process::own_group(&mut cmd));
    let mut child = cmd
        .args(["-c", "utility", "xcodebuild"])
        .args(args)
        .arg("build")
        .current_dir(dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| IdeError::unavailable(format!("cannot start xcodebuild: {e}")))?;
    let (tx, rx) = std::sync::mpsc::channel::<String>();
    for out in [
        child.stdout.take().map(|o| Box::new(o) as Box<dyn std::io::Read + Send>),
        child.stderr.take().map(|e| Box::new(e) as _),
    ]
    .into_iter()
    .flatten()
    {
        let tx = tx.clone();
        std::thread::spawn(move || {
            for line in std::io::BufReader::new(out).split(b'\n').map_while(Result::ok) {
                if tx.send(String::from_utf8_lossy(&line).into_owned()).is_err() {
                    break;
                }
            }
        });
    }
    drop(tx);
    let (mut errors, mut tail, mut target, mut locked) = (Vec::new(), Vec::new(), String::new(), false);
    loop {
        if stopped() {
            ide_core::process::terminate_tree(&mut child, std::time::Duration::from_secs(3));
            return Ok(XcodeIndexBuild::Cancelled);
        }
        let line = match rx.recv_timeout(std::time::Duration::from_millis(100)) {
            Ok(line) => line,
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
        };
        if let Some(t) = step_target(&line).filter(|t| *t != target) {
            target = t.to_owned();
            on_target(&target);
        }
        locked |= line.contains("database is locked");
        if line.contains(" error: ") || line.starts_with("error: ") {
            errors.push(line.trim().to_owned());
        }
        tail.push(line);
        let excess = tail.len().saturating_sub(MAX_ERRORS);
        tail.drain(..excess);
    }
    let status = child.wait().map_err(|e| IdeError::unavailable(e.to_string()))?;
    Ok(if status.success() {
        XcodeIndexBuild::Built
    } else if locked {
        XcodeIndexBuild::XcodeBusy
    } else {
        errors.dedup();
        let lines = if errors.is_empty() { tail } else { errors.into_iter().take(MAX_ERRORS).collect() };
        XcodeIndexBuild::Failed { message: lines.join("\n") }
    })
}

ide_command::domain!(xcode_bsp: xcode_bsp_setup, xcode_bsp_generate, xcode_index_build);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prefers_the_workspace_and_skips_configured_roots() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        assert_eq!(unconfigured_container(root), None);
        std::fs::create_dir(root.join("App.xcodeproj")).unwrap();
        assert_eq!(unconfigured_container(root).as_deref(), Some("App.xcodeproj"));
        std::fs::create_dir(root.join("App.xcworkspace")).unwrap();
        assert_eq!(unconfigured_container(root).as_deref(), Some("App.xcworkspace"));
        std::fs::create_dir(root.join(".bsp")).unwrap();
        assert_eq!(unconfigured_container(root), None);
        std::fs::remove_dir(root.join(".bsp")).unwrap();
        std::fs::write(root.join("buildServer.json"), "{}").unwrap();
        assert_eq!(unconfigured_container(root), None);
    }

    #[test]
    fn passes_the_container_to_xcode_build_server() {
        assert_eq!(tool_args("xcode-build-server", "A.xcworkspace", None), ["config", "-workspace", "A.xcworkspace"]);
        assert_eq!(tool_args("xcode-build-server", "A.xcodeproj", None), ["config", "-project", "A.xcodeproj"]);
        let dd = Path::new("/Users/me/Library/Developer/Xcode/DerivedData/A-abc");
        assert_eq!(
            tool_args("xcode-build-server", "A.xcworkspace", Some(dd)),
            [
                "config",
                "-workspace",
                "A.xcworkspace",
                "--build_root",
                "/Users/me/Library/Developer/Xcode/DerivedData/A-abc"
            ]
        );
        assert_eq!(tool_args("sourcekit-xcode-bsp", "A.xcodeproj", Some(dd)), ["init"]);
    }

    fn git_in(dir: &Path, args: &[&str]) {
        let out = Command::new("git").arg("-C").arg(dir).args(args).output().unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    }

    fn exclude_file(repo: &Path) -> String {
        std::fs::read_to_string(repo.join(".git/info/exclude")).unwrap_or_default()
    }

    #[test]
    fn excludes_the_generated_config_from_git_once() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path();
        git_in(repo, &["init", "-q"]);
        std::fs::write(repo.join("buildServer.json"), "{}").unwrap();
        assert!(exclude_from_git(repo, "buildServer.json").unwrap());
        assert!(exclude_file(repo).ends_with("\n/buildServer.json\n"), "{}", exclude_file(repo));
        // Now ignored: not added twice.
        assert!(!exclude_from_git(repo, "buildServer.json").unwrap());
        assert_eq!(exclude_file(repo).matches("buildServer.json").count(), 1);
        // sourcekit-xcode-bsp's folder.
        std::fs::create_dir(repo.join(".bsp")).unwrap();
        std::fs::write(repo.join(".bsp/x.json"), "{}").unwrap();
        assert!(exclude_from_git(repo, config_name("sourcekit-xcode-bsp")).unwrap());
        assert!(exclude_file(repo).ends_with("/buildServer.json\n/.bsp\n"));
    }

    #[test]
    fn leaves_tracked_and_ignored_configs_and_non_repos_alone() {
        let tmp = tempfile::tempdir().unwrap();
        // Not a Git repository: nothing to do, no `.git` created.
        let plain = tmp.path().join("plain");
        std::fs::create_dir(&plain).unwrap();
        assert!(!exclude_from_git(&plain, "buildServer.json").unwrap());
        assert!(!plain.join(".git").exists());

        let repo = tmp.path().join("repo");
        std::fs::create_dir(&repo).unwrap();
        git_in(&repo, &["init", "-q"]);
        let before = exclude_file(&repo);
        // Tracked: the team shares it.
        std::fs::write(repo.join("buildServer.json"), "{}").unwrap();
        git_in(&repo, &["add", "buildServer.json"]);
        assert!(!exclude_from_git(&repo, "buildServer.json").unwrap());
        // Already in .gitignore.
        git_in(&repo, &["rm", "-q", "--cached", "buildServer.json"]);
        std::fs::write(repo.join(".gitignore"), "buildServer.json\n").unwrap();
        assert!(!exclude_from_git(&repo, "buildServer.json").unwrap());
        assert_eq!(exclude_file(&repo), before);
    }

    #[test]
    fn excludes_the_config_of_a_project_in_a_subfolder_of_the_repository() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path();
        git_in(repo, &["init", "-q"]);
        let ios = repo.join("apps/ios");
        std::fs::create_dir_all(&ios).unwrap();
        assert!(exclude_from_git(&ios, "buildServer.json").unwrap());
        assert!(exclude_file(repo).ends_with("/apps/ios/buildServer.json\n"));
        std::fs::write(ios.join("buildServer.json"), "{}").unwrap();
        // The line matches the file in the subfolder only.
        git_in(&ios, &["check-ignore", "-q", "buildServer.json"]);
        assert!(
            Command::new("git")
                .arg("-C")
                .arg(repo)
                .args(["check-ignore", "-q", "buildServer.json"])
                .status()
                .unwrap()
                .code()
                == Some(1)
        );
    }

    #[test]
    fn builds_only_for_an_xcode_build_server_config_without_a_build_log() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        assert_eq!(xcode_build_root(root), None);
        let dd = root.join("DerivedData/App-abc");
        let config =
            |kind: &str| format!(r#"{{"name":"xcode build server","kind":"{kind}","build_root":"{}"}}"#, dd.display());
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

    #[test]
    fn a_run_stops_the_background_build_of_its_project_only() {
        let (mine, other) = (CancellationToken::new(), CancellationToken::new());
        let (a, b) = (PathBuf::from("/a11-test/App"), PathBuf::from("/a11-test/Other"));
        RUNNING.lock().unwrap().extend([(a.clone(), mine.clone()), (b.clone(), other.clone())]);
        stop_index_build(&a);
        RUNNING.lock().unwrap().retain(|(r, _)| r != &a && r != &b);
        assert!(mine.is_cancelled());
        assert!(!other.is_cancelled());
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
    fn accepts_only_bundle_names_in_the_root() {
        assert!(is_container_name("App.xcworkspace") && is_container_name("App.xcodeproj"));
        for bad in ["../App.xcodeproj", "sub/App.xcodeproj", "-scheme.xcodeproj", "App.swift", ".hidden.xcodeproj"] {
            assert!(!is_container_name(bad), "{bad}");
        }
    }
}
