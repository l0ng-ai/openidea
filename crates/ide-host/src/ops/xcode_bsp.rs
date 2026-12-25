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
use ide_run::xcode_index::{self, XcodeIndexBuild};
use serde::Serialize;
use specta::Type;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{LazyLock, Mutex};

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
pub async fn xcode_bsp_setup(host: &Host, window: &str) -> IdeResult<Option<XcodeBspSetup>> {
    let root = host.project(window)?.root.clone();
    host.blocking(move || {
        let Some(container) = unconfigured_container(&root) else { return Ok(None) };
        let search = ide_core::tool_path::search_path_in(&root);
        let tool = TOOLS
            .iter()
            .find(|t| ide_core::tool_path::find_command(t, &search, &root).is_some())
            .map(|t| t.to_string());
        Ok(Some(XcodeBspSetup { container, tool }))
    })
    .await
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
            .args(tool_args(
                &tool,
                &root.join(&container).to_string_lossy(),
                xcode_index::first_scheme_build_root(&root, &container).as_deref(),
            ))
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

#[derive(Clone)]
struct IndexBuild {
    cancel: CancellationToken,
    finished: CancellationToken,
}

static RUNNING: LazyLock<Mutex<HashMap<PathBuf, IndexBuild>>> = LazyLock::new(Default::default);

/// Lives in the blocking worker until its Xcode processes have exited and been reaped.
struct RunningIndexBuild {
    root: PathBuf,
    build: IndexBuild,
}

impl RunningIndexBuild {
    fn start(root: PathBuf, cancel: CancellationToken) -> Option<Self> {
        let mut running = RUNNING.lock().unwrap_or_else(|e| e.into_inner());
        if running.contains_key(&root) {
            return None;
        }
        let build = IndexBuild { cancel, finished: CancellationToken::new() };
        running.insert(root.clone(), build.clone());
        Some(Self { root, build })
    }
}

impl Drop for RunningIndexBuild {
    fn drop(&mut self) {
        RUNNING.lock().unwrap_or_else(|e| e.into_inner()).remove(&self.root);
        self.build.finished.cancel();
    }
}

/// Stops the project's background build and waits for its processes before Run, Test or Clean.
pub(crate) async fn stop_index_build(root: &Path) {
    let build = RUNNING.lock().unwrap_or_else(|e| e.into_inner()).get(root).cloned();
    if let Some(build) = build {
        build.cancel.cancel();
        build.finished.cancelled().await;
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
    let Some(build_root) = xcode_index::pending_build_root(&root) else { return Ok(XcodeIndexBuild::NotNeeded) };
    if !cfg!(target_os = "macos") {
        return Ok(XcodeIndexBuild::NotNeeded);
    }
    let Some(running) = RunningIndexBuild::start(root, project.closed.child_token()) else {
        return Ok(XcodeIndexBuild::NotNeeded);
    };
    let sink = project.sink.clone();
    let result = super::blocking(move || {
        let result = index_build(&running.root, &build_root, &sink, &running.build.cancel);
        drop(running);
        result
    })
    .await?;
    if matches!(result, XcodeIndexBuild::Built | XcodeIndexBuild::Failed { .. }) {
        for server in project.lsp.servers().into_iter().filter(|s| s.name == "sourcekit-lsp") {
            project.lsp.restart(server.id).await?;
        }
    }
    Ok(result)
}

fn index_build(
    root: &Path,
    build_root: &Path,
    sink: &ide_core::SharedSink,
    cancel: &CancellationToken,
) -> IdeResult<XcodeIndexBuild> {
    // Nothing Run could build either: no build, no warning.
    let Some(params) = ide_run::xcode::first_run_params(root) else { return Ok(XcodeIndexBuild::NotNeeded) };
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
    progress(Some("Resolving package dependencies…".into()), false);
    let result =
        xcode_index::build(root, build_root, &params, &|message| progress(Some(message.to_owned()), false), cancel);
    progress(None, true);
    result
}

ide_command::domain!(xcode_bsp: xcode_bsp_setup, xcode_bsp_generate, xcode_index_build);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_index_build_skips_a_project_without_a_scheme_quietly() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir(tmp.path().join("App.xcodeproj")).unwrap();
        let sink: ide_core::SharedSink = std::sync::Arc::new(ide_core::NullSink);
        let result = index_build(tmp.path(), &tmp.path().join("DerivedData"), &sink, &CancellationToken::new());
        assert_eq!(result.unwrap(), XcodeIndexBuild::NotNeeded);
    }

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

    #[tokio::test]
    async fn a_foreground_run_waits_for_only_its_background_build() {
        let (a, b) = (PathBuf::from("/a11-test/App"), PathBuf::from("/a11-test/Other"));
        let mine = RunningIndexBuild::start(a.clone(), CancellationToken::new()).unwrap();
        let other = RunningIndexBuild::start(b, CancellationToken::new()).unwrap();
        let stop = tokio::spawn(async move { stop_index_build(&a).await });
        mine.build.cancel.cancelled().await;
        assert!(!stop.is_finished(), "foreground waits for the worker to exit");
        assert!(!other.build.cancel.is_cancelled());
        drop(mine);
        stop.await.unwrap();
    }

    #[test]
    fn accepts_only_bundle_names_in_the_root() {
        assert!(is_container_name("App.xcworkspace") && is_container_name("App.xcodeproj"));
        for bad in ["../App.xcodeproj", "sub/App.xcodeproj", "-scheme.xcodeproj", "App.swift", ".hidden.xcodeproj"] {
            assert!(!is_container_name(bad), "{bad}");
        }
    }
}
