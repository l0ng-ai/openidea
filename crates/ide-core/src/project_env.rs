//! Environments of project folders (a project's direnv `.envrc`), for the children started
//! inside them. One process can hold several projects (desktop windows), so unlike the
//! process-wide overlay ([`crate::process::set_env_overlay`]) these are kept per root and
//! found from a child's working directory: see [`crate::process::host_env`] and the `_in`
//! variants next to it.

use crate::CancellationToken;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::Duration;

pub type Changes = Arc<Vec<(OsString, Option<OsString>)>>;

struct Entry {
    root: PathBuf,
    direnv: Vec<(OsString, Option<OsString>)>,
    github_token: Option<OsString>,
    developer_dir: Option<OsString>,
    android_sdk: Option<AndroidSdk>,
    /// The project root whose `.envrc` Android SDK this entry follows (agent worktrees, which
    /// have no `.envrc` of their own), and that `.envrc`'s `ANDROID_HOME` / `ANDROID_SDK_ROOT`.
    android_follows: Option<PathBuf>,
    android_envrc: Vec<(OsString, Option<OsString>)>,
    changes: Changes,
    loading: bool,
}

impl Entry {
    fn new(root: PathBuf) -> Self {
        Self {
            root,
            direnv: Vec::new(),
            github_token: None,
            developer_dir: None,
            android_sdk: None,
            android_follows: None,
            android_envrc: Vec::new(),
            changes: Changes::default(),
            loading: false,
        }
    }

    fn rebuild(&mut self) {
        let mut combined = Vec::with_capacity(self.direnv.len() + usize::from(self.github_token.is_some()));
        if let Some(token) = &self.github_token {
            combined.push(("GH_TOKEN".into(), Some(token.clone())));
        }
        // `.envrc` entries override the project GitHub token when both define `GH_TOKEN`.
        combined.retain(|(k, _)| !self.direnv.iter().any(|(dk, _)| dk == k));
        combined.extend(self.direnv.iter().cloned());
        // The project's chosen Xcode overrides a `DEVELOPER_DIR` from `.envrc`: it is set for this project only.
        if let Some(dir) = &self.developer_dir {
            combined.retain(|(k, _)| k != DEVELOPER_DIR);
            combined.push((DEVELOPER_DIR.into(), Some(dir.clone())));
        }
        combined.retain(|(k, _)| !self.android_envrc.iter().any(|(ak, _)| ak == k));
        combined.extend(self.android_envrc.iter().cloned());
        if let Some(sdk) = &self.android_sdk {
            add_android_sdk(&mut combined, sdk);
        }
        self.changes = Arc::new(combined);
    }

    fn is_idle_empty(&self) -> bool {
        !self.loading
            && self.direnv.is_empty()
            && self.github_token.is_none()
            && self.developer_dir.is_none()
            && self.android_sdk.is_none()
            && self.android_follows.is_none()
    }
}

static ENTRIES: Mutex<Vec<Entry>> = Mutex::new(Vec::new());
static SETTLED: Condvar = Condvar::new();

fn entries() -> MutexGuard<'static, Vec<Entry>> {
    ENTRIES.lock().unwrap_or_else(|e| e.into_inner())
}

/// `root`'s environment is being read: [`wait`] blocks until [`set`] or [`remove`]. Children
/// started meanwhile keep getting the last one read.
pub fn begin_loading(root: &Path) {
    let mut entries = entries();
    match entries.iter_mut().find(|e| e.root == root) {
        Some(entry) => entry.loading = true,
        None => {
            let mut entry = Entry::new(root.to_path_buf());
            entry.loading = true;
            entries.push(entry);
        }
    }
}

/// What children started in `root` (or below it) get from direnv on top of the IDE's own
/// environment (`None`: removed). Ends a [`begin_loading`].
pub fn set(root: &Path, changes: Vec<(OsString, Option<OsString>)>) {
    let mut entries = entries();
    match entries.iter_mut().position(|e| e.root == root) {
        Some(idx) => {
            let entry = &mut entries[idx];
            entry.direnv = changes;
            entry.loading = false;
            entry.rebuild();
            if entry.is_idle_empty() {
                entries.remove(idx);
            }
        }
        None if !changes.is_empty() => {
            let mut entry = Entry::new(root.to_path_buf());
            entry.direnv = changes;
            entry.rebuild();
            entries.push(entry);
        }
        None => {}
    }
    refresh_followers(&mut entries, root);
    SETTLED.notify_all();
}

/// The `.envrc` `ANDROID_HOME` / `ANDROID_SDK_ROOT` of the project at `root`.
fn envrc_android_vars(entries: &[Entry], root: &Path) -> Vec<(OsString, Option<OsString>)> {
    let direnv = entries.iter().find(|e| e.root == root).map(|e| e.direnv.as_slice()).unwrap_or_default();
    direnv.iter().filter(|(k, _)| is_android_var(k)).cloned().collect()
}

/// Entries following `root`'s `.envrc` Android SDK take its current values. Every `PATH` built on
/// the IDE's own is built again: Reload Environment may have changed that one first.
fn refresh_followers(entries: &mut [Entry], root: &Path) {
    let vars = envrc_android_vars(entries, root);
    for entry in entries.iter_mut() {
        let follows = entry.android_follows.as_deref() == Some(root);
        if follows {
            entry.android_envrc = vars.clone();
        }
        if follows || entry.android_sdk.is_some() {
            entry.rebuild();
        }
    }
}

/// The IDE's own environment changed: every `PATH` built on its `PATH` is built again.
pub fn host_changed() {
    for entry in entries().iter_mut().filter(|e| e.android_sdk.is_some()) {
        entry.rebuild();
    }
}

/// `ANDROID_HOME` and `ANDROID_SDK_ROOT` as children started in `dir` get them from their project:
/// for one that runs outside the project folder (a linked Gradle build). It can be given values
/// only: one the `.envrc` unsets takes the other's, or the IDE's own would name another SDK.
pub fn android_vars(dir: &Path) -> Vec<(&'static str, OsString)> {
    let changes = for_dir(dir);
    let named = ANDROID_VARS.into_iter().filter_map(|var| {
        changes.iter().find(|(k, _)| crate::process::same_key(k, var.as_ref())).map(|(_, value)| (var, value.as_ref()))
    });
    let sdk = named.clone().find_map(|(_, value)| value);
    named.filter_map(|(var, value)| Some((var, value.or(sdk)?.clone()))).collect()
}

/// Ends a [`begin_loading`] that read nothing new (an error): the last environment stays.
pub fn settle(root: &Path) {
    let mut entries = entries();
    if let Some(idx) = entries.iter().position(|e| e.root == root) {
        entries[idx].loading = false;
        if entries[idx].is_idle_empty() {
            entries.remove(idx);
        }
    }
    SETTLED.notify_all();
}

/// `root` has no direnv environment of its own any more (no `.envrc`, closed, or not trusted).
/// Preserves any project-scoped GitHub token until [`remove_all`] or [`set_github_token`].
pub fn remove(root: &Path) {
    let mut entries = entries();
    if let Some(idx) = entries.iter().position(|e| e.root == root) {
        let entry = &mut entries[idx];
        entry.direnv.clear();
        entry.loading = false;
        entry.rebuild();
        if entry.is_idle_empty() {
            entries.remove(idx);
        }
    }
    refresh_followers(&mut entries, root);
    SETTLED.notify_all();
}

/// Sets or clears the project-scoped `GH_TOKEN` injected for children started in `root`
/// (unless overridden by `root`'s direnv `.envrc`). Returns whether the effective token changed.
pub fn set_github_token(root: &Path, token: Option<OsString>) -> bool {
    let token = token.filter(|t| !t.is_empty());
    let mut entries = entries();
    match entries.iter().position(|e| e.root == root) {
        Some(idx) => {
            if entries[idx].github_token == token {
                return false;
            }
            let entry = &mut entries[idx];
            entry.github_token = token;
            entry.rebuild();
            if entry.is_idle_empty() {
                entries.remove(idx);
            }
            true
        }
        None => {
            let Some(token) = token else { return false };
            let mut entry = Entry::new(root.to_path_buf());
            entry.github_token = Some(token);
            entry.rebuild();
            entries.push(entry);
            true
        }
    }
}

const DEVELOPER_DIR: &str = "DEVELOPER_DIR";

/// Sets or clears the `DEVELOPER_DIR` (the Xcode `xcrun`, `xcodebuild` and sourcekit-lsp use)
/// injected for children started in `root`. Returns whether it changed.
pub fn set_developer_dir(root: &Path, dir: Option<OsString>) -> bool {
    let dir = dir.filter(|d| !d.is_empty());
    let mut entries = entries();
    let idx = match entries.iter().position(|e| e.root == root) {
        Some(idx) if entries[idx].developer_dir == dir => return false,
        Some(idx) => idx,
        None if dir.is_none() => return false,
        None => {
            entries.push(Entry::new(root.to_path_buf()));
            entries.len() - 1
        }
    };
    let entry = &mut entries[idx];
    entry.developer_dir = dir;
    entry.rebuild();
    if entry.is_idle_empty() {
        entries.remove(idx);
    }
    true
}

/// A project's Android SDK folder; `explicit` when the project's settings name it, which wins
/// over a `.envrc`. A detected one yields to an `.envrc` that sets `ANDROID_HOME` / `ANDROID_SDK_ROOT`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AndroidSdk {
    pub dir: OsString,
    pub explicit: bool,
}

const ANDROID_VARS: [&str; 2] = ["ANDROID_HOME", "ANDROID_SDK_ROOT"];

fn is_android_var(key: &std::ffi::OsStr) -> bool {
    ANDROID_VARS.iter().any(|var| crate::process::same_key(key, var.as_ref()))
}

/// `ANDROID_HOME` and `ANDROID_SDK_ROOT` set to the SDK, its `platform-tools` first on `PATH`
/// (the `.envrc` one, else the IDE's).
fn add_android_sdk(env: &mut Vec<(OsString, Option<OsString>)>, sdk: &AndroidSdk) {
    // Unix tells `path` from `PATH`.
    let is_path = |k: &OsString| crate::process::same_key(k, "PATH".as_ref());
    // An empty value (`export ANDROID_HOME=`) names no SDK: the detected one applies.
    let from_envrc = env.iter().any(|(k, v)| v.as_ref().is_some_and(|v| !v.is_empty()) && is_android_var(k));
    if from_envrc && !sdk.explicit {
        return;
    }
    env.retain(|(k, _)| !is_android_var(k));
    for var in ANDROID_VARS {
        env.push((var.into(), Some(sdk.dir.clone())));
    }
    // A `PATH` the `.envrc` unsets stays without the IDE's folders.
    let base = match env.iter().find(|(k, _)| is_path(k)) {
        Some((_, path)) => path.clone(),
        None => crate::process::host_var_os("PATH"),
    };
    let tools = Path::new(&sdk.dir).join("platform-tools");
    let rest = base.iter().flat_map(std::env::split_paths).filter(|p| *p != tools);
    match std::env::join_paths(std::iter::once(tools.clone()).chain(rest)) {
        Ok(path) => {
            env.retain(|(k, _)| !is_path(k));
            env.push(("PATH".into(), Some(path)));
        }
        Err(e) => tracing::warn!("not adding {} to PATH: {e}", tools.display()),
    }
}

/// Sets or clears the Android SDK of children started in `root`. Returns whether it changed.
pub fn set_android_sdk(root: &Path, sdk: Option<AndroidSdk>) -> bool {
    set_android_sdk_following(root, sdk, None)
}

/// [`set_android_sdk`] for a folder with no `.envrc` of its own (agent worktrees) whose children
/// follow the `.envrc` Android SDK of the project at `follows`, kept current as it changes.
pub fn set_android_sdk_following(root: &Path, sdk: Option<AndroidSdk>, follows: Option<&Path>) -> bool {
    let sdk = sdk.filter(|s| !s.dir.is_empty());
    let follows = follows.map(Path::to_path_buf);
    let mut entries = entries();
    let envrc = follows.as_deref().map(|f| envrc_android_vars(&entries, f)).unwrap_or_default();
    let idx = match entries.iter().position(|e| e.root == root) {
        Some(idx) if entries[idx].android_sdk == sdk && entries[idx].android_follows == follows => return false,
        Some(idx) => idx,
        None if sdk.is_none() && follows.is_none() => return false,
        None => {
            entries.push(Entry::new(root.to_path_buf()));
            entries.len() - 1
        }
    };
    let entry = &mut entries[idx];
    entry.android_sdk = sdk;
    entry.android_follows = follows;
    entry.android_envrc = envrc;
    entry.rebuild();
    if entry.is_idle_empty() {
        entries.remove(idx);
    }
    true
}

/// The project-scoped `GH_TOKEN` configured for the innermost project holding `dir`, if any.
pub fn github_token(dir: &Path) -> Option<OsString> {
    find(&entries(), dir).and_then(|e| e.github_token.clone())
}

/// Removes both direnv and project GitHub token entries for `root` (project closed or untrusted).
pub fn remove_all(root: &Path) {
    let mut entries = entries();
    entries.retain(|e| e.root != root);
    refresh_followers(&mut entries, root);
    SETTLED.notify_all();
}

/// The Android SDK the `.envrc` of the project holding `dir` sets, with the variable naming it.
pub fn direnv_android_sdk(dir: &Path) -> Option<(&'static str, OsString)> {
    let entries = entries();
    let direnv = &find(&entries, dir)?.direnv;
    ANDROID_VARS.into_iter().find_map(|var| {
        let value = direnv.iter().find(|(k, _)| crate::process::same_key(k, var.as_ref()))?.1.clone()?;
        Some((var, value)).filter(|(_, v)| !v.is_empty())
    })
}

/// The innermost root holding `dir`.
fn find<'a>(entries: &'a [Entry], dir: &Path) -> Option<&'a Entry> {
    entries.iter().filter(|e| dir.starts_with(&e.root)).max_by_key(|e| e.root.components().count())
}

/// The environment of the project holding `dir` (empty outside every project, or before it was read).
pub fn for_dir(dir: &Path) -> Changes {
    find(&entries(), dir).map(|e| e.changes.clone()).unwrap_or_default()
}

/// Whether the environment of the project holding `dir` is being read.
pub fn is_loading(dir: &Path) -> bool {
    find(&entries(), dir).is_some_and(|e| e.loading)
}

/// Blocks while the environment of the project holding `dir` is being read, or until `cancel`.
/// For what must not start without it: language servers.
pub fn wait(dir: &Path, cancel: &CancellationToken) {
    let mut entries = entries();
    while !cancel.is_cancelled() && find(&entries, dir).is_some_and(|e| e.loading) {
        entries = SETTLED.wait_timeout(entries, Duration::from_millis(200)).unwrap_or_else(|e| e.into_inner()).0;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn change(k: &str, v: Option<&str>) -> (OsString, Option<OsString>) {
        (k.into(), v.map(Into::into))
    }

    #[test]
    fn the_innermost_project_holding_a_folder_applies() {
        let outer = Path::new("/openidea-test-env/outer");
        let inner = Path::new("/openidea-test-env/outer/inner");
        set(outer, vec![change("A", Some("outer"))]);
        set(inner, vec![change("A", Some("inner")), change("B", None)]);
        assert_eq!(*for_dir(&outer.join("src")), [change("A", Some("outer"))]);
        assert_eq!(*for_dir(&inner.join("src/deep")), [change("A", Some("inner")), change("B", None)]);
        assert!(for_dir(Path::new("/openidea-test-env/outer-sibling")).is_empty(), "whole components only");
        remove(inner);
        assert_eq!(*for_dir(inner), [change("A", Some("outer"))]);
        remove(outer);
        assert!(for_dir(inner).is_empty());
    }

    #[test]
    fn the_android_sdk_sets_home_and_platform_tools_on_path() {
        let root = Path::new("/openidea-test-env/android");
        let sdk = |dir: &str, explicit| Some(AndroidSdk { dir: dir.into(), explicit });
        let get = |k: &str| for_dir(root).iter().find(|(n, _)| n == k).and_then(|(_, v)| v.clone());
        let first_path = || get("PATH").and_then(|p| std::env::split_paths(&p).next());
        assert!(set_android_sdk(root, sdk("/sdk", false)));
        assert!(!set_android_sdk(root, sdk("/sdk", false)));
        assert_eq!(get("ANDROID_HOME"), Some("/sdk".into()));
        assert_eq!(get("ANDROID_SDK_ROOT"), Some("/sdk".into()));
        assert_eq!(first_path(), Some(Path::new("/sdk").join("platform-tools")));
        // An `.envrc` SDK wins over a detected one, not over the project's setting.
        let joined = std::env::join_paths(["/envrc/bin", "/usr/bin"]).unwrap();
        set(root, vec![change("ANDROID_HOME", Some("/envrc-sdk")), (OsString::from("PATH"), Some(joined))]);
        assert_eq!(get("ANDROID_HOME"), Some("/envrc-sdk".into()));
        assert_eq!(get("ANDROID_SDK_ROOT"), None);
        assert!(set_android_sdk(root, sdk("/sdk", true)));
        assert_eq!(get("ANDROID_HOME"), Some("/sdk".into()));
        let path: Vec<_> = std::env::split_paths(&get("PATH").unwrap()).collect();
        assert_eq!(
            path,
            [Path::new("/sdk").join("platform-tools"), "/envrc/bin".into(), "/usr/bin".into()],
            "the .envrc PATH, once"
        );
        assert!(set_android_sdk(root, None));
        assert_eq!(get("ANDROID_HOME"), Some("/envrc-sdk".into()));
        // An empty `.envrc` value names no SDK: the detected one still applies.
        set(root, vec![change("ANDROID_HOME", Some(""))]);
        assert!(set_android_sdk(root, sdk("/sdk", false)));
        assert_eq!(get("ANDROID_HOME"), Some("/sdk".into()));
        assert_eq!(first_path(), Some(Path::new("/sdk").join("platform-tools")));
        // Nor does an unset one.
        set(root, vec![change("ANDROID_HOME", None)]);
        assert_eq!(get("ANDROID_HOME"), Some("/sdk".into()));
        #[cfg(unix)]
        {
            set(root, vec![change("path", Some("/custom"))]);
            assert_eq!(get("path"), Some("/custom".into()), "another variable than PATH");
            assert!(!std::env::split_paths(&get("PATH").unwrap()).any(|p| p == Path::new("/custom")));
        }
        set(root, vec![change("PATH", None)]);
        let path: Vec<_> = std::env::split_paths(&get("PATH").unwrap()).collect();
        assert_eq!(path, [Path::new("/sdk").join("platform-tools")], "the .envrc unsets PATH");
        assert_eq!(android_vars(root), [("ANDROID_HOME", "/sdk".into()), ("ANDROID_SDK_ROOT", "/sdk".into())]);
        set(root, vec![change("ANDROID_HOME", None), change("ANDROID_SDK_ROOT", Some("/b"))]);
        assert_eq!(get("ANDROID_HOME"), None, "inside the project it is unset");
        assert_eq!(android_vars(root), [("ANDROID_HOME", "/b".into()), ("ANDROID_SDK_ROOT", "/b".into())]);
        set(root, vec![change("ANDROID_SDK_ROOT", Some("/b"))]);
        assert_eq!(android_vars(root), [("ANDROID_SDK_ROOT", "/b".into())], "the other one is left alone");
        let before = for_dir(root);
        host_changed();
        assert!(!Arc::ptr_eq(&before, &for_dir(root)), "built again");
        assert!(set_android_sdk(root, None));
        remove(root);
        assert!(for_dir(root).is_empty(), "nothing left: the entry is dropped");
    }

    #[test]
    fn worktrees_follow_the_projects_envrc_sdk_as_it_changes() {
        let root = Path::new("/openidea-test-env/follow/project");
        let worktrees = Path::new("/openidea-test-env/follow/worktrees");
        let get = |k: &str| for_dir(worktrees).iter().find(|(n, _)| n == k).and_then(|(_, v)| v.clone());
        let detected = Some(AndroidSdk { dir: "/detected".into(), explicit: false });
        assert!(set_android_sdk_following(worktrees, detected.clone(), Some(root)));
        assert_eq!(get("ANDROID_HOME"), Some("/detected".into()));
        // The project's `.envrc` sets an SDK: the worktrees follow it…
        set(root, vec![change("ANDROID_HOME", Some("/envrc-sdk"))]);
        assert_eq!(get("ANDROID_HOME"), Some("/envrc-sdk".into()));
        // …and fall back to the detected SDK once it is gone (Reload Environment, no `.envrc`).
        remove(root);
        assert_eq!(get("ANDROID_HOME"), Some("/detected".into()));
        // Their `PATH` holds the IDE's own, which a reload may have changed: built again each time.
        let before = for_dir(worktrees);
        remove(root);
        assert!(!Arc::ptr_eq(&before, &for_dir(worktrees)));
        // Names match as the system's do.
        set(root, vec![change("android_home", Some("/other-sdk"))]);
        let expected = if cfg!(windows) { None } else { Some("/detected".into()) };
        assert_eq!(get("ANDROID_HOME"), expected);
        remove(root);
        // An SDK only the `.envrc` names still reaches the worktrees.
        assert!(set_android_sdk_following(worktrees, None, Some(root)));
        assert_eq!(get("ANDROID_HOME"), None);
        set(root, vec![change("ANDROID_SDK_ROOT", Some("/only-envrc"))]);
        assert_eq!(get("ANDROID_SDK_ROOT"), Some("/only-envrc".into()));
        assert!(set_android_sdk_following(worktrees, None, None));
        remove_all(root);
        assert!(for_dir(worktrees).is_empty());
        assert!(for_dir(root).is_empty(), "nothing left: the entry is dropped");
    }

    #[test]
    fn the_projects_xcode_wins_over_envrc_and_clears() {
        let root = Path::new("/openidea-test-env/xcode");
        set(root, vec![change("DEVELOPER_DIR", Some("/envrc")), change("A", Some("1"))]);
        assert!(set_developer_dir(root, Some("/Applications/Xcode-beta.app/Contents/Developer".into())));
        assert!(!set_developer_dir(root, Some("/Applications/Xcode-beta.app/Contents/Developer".into())));
        assert_eq!(
            *for_dir(&root.join("App")),
            [change("A", Some("1")), change("DEVELOPER_DIR", Some("/Applications/Xcode-beta.app/Contents/Developer"))]
        );
        assert!(set_developer_dir(root, None));
        assert_eq!(*for_dir(root), [change("DEVELOPER_DIR", Some("/envrc")), change("A", Some("1"))]);
        remove(root);
        assert!(for_dir(root).is_empty());
        let alone = Path::new("/openidea-test-env/xcode-alone");
        assert!(!set_developer_dir(alone, Some("".into())), "empty is the system default");
        assert!(set_developer_dir(alone, Some("/X".into())));
        assert_eq!(*for_dir(alone), [change("DEVELOPER_DIR", Some("/X"))]);
        assert!(set_developer_dir(alone, None));
        assert!(entries().iter().all(|e| e.root != alone), "an empty entry is dropped");
    }

    #[test]
    fn waiting_ends_once_the_environment_is_read() {
        let root = Path::new("/openidea-test-env/waiting");
        set(root, vec![change("OLD", Some("1"))]);
        begin_loading(root);
        assert!(is_loading(&root.join("src")));
        assert_eq!(*for_dir(root), [change("OLD", Some("1"))], "the last one read stays until then");
        let reader = std::thread::spawn(|| {
            std::thread::sleep(Duration::from_millis(100));
            set(Path::new("/openidea-test-env/waiting"), vec![change("NEW", Some("2"))]);
        });
        wait(&root.join("src"), &CancellationToken::new());
        assert_eq!(*for_dir(root), [change("NEW", Some("2"))]);
        reader.join().unwrap();

        begin_loading(root);
        let cancel = CancellationToken::new();
        cancel.cancel();
        wait(root, &cancel);
        settle(root);
        assert!(!is_loading(root));
        assert_eq!(*for_dir(root), [change("NEW", Some("2"))]);
        remove(root);
    }

    #[test]
    fn github_token_survives_direnv_absence_and_yields_to_explicit_envrc_override() {
        let root = Path::new("/openidea-test-env/gh-project");
        let worktrees = Path::new("/openidea-test-env/gh-project.worktrees");
        assert!(set_github_token(root, Some("gho_work".into())));
        assert!(!set_github_token(root, Some("gho_work".into())), "idempotent");
        assert!(set_github_token(worktrees, Some("gho_work".into())));
        remove(root); // no `.envrc` in `root`
        assert_eq!(*for_dir(&root.join("src")), [change("GH_TOKEN", Some("gho_work"))]);
        assert_eq!(*for_dir(&worktrees.join("task-1")), [change("GH_TOKEN", Some("gho_work"))]);
        assert_eq!(github_token(&worktrees.join("task-1")), Some("gho_work".into()));

        // An explicit `.envrc` GH_TOKEN overrides the project GitHub account token.
        set(root, vec![change("GH_TOKEN", Some("gho_from_envrc")), change("FOO", Some("bar"))]);
        assert_eq!(*for_dir(root), [change("GH_TOKEN", Some("gho_from_envrc")), change("FOO", Some("bar"))]);

        remove_all(root);
        remove_all(worktrees);
        assert!(for_dir(root).is_empty());
        assert!(for_dir(worktrees).is_empty());
    }
}
