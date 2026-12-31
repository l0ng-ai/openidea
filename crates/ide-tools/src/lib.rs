//! Language server / debug adapter installer.
//!
//! A registry of installable tools keyed by the server / adapter `name` used
//! in `languages/*.toml`, detection (managed tools dir, then `PATH`), and
//! installers that never need `sudo`: everything goes to
//! `<app-data>/tools/<name>/` (npm packages to `<app-data>/tools/node_modules`),
//! except toolchain-managed components (`rustup component`, `pip --user`).
//!
//! Language servers find managed tools once [`extend_process_path`] has put
//! [`tools_bin_dirs`] on the process `PATH` at startup.
//!
//! GitHub API downloads prefer `GITHUB_TOKEN`, then `GH_TOKEN`, then the active
//! `github.com` account from `gh auth token --hostname github.com`. The CLI is
//! optional; absent credentials retain anonymous downloads. Tokens are passed
//! to curl over stdin, never stored in tool manifests or command arguments, and
//! are not sent to other download origins. CLI lookup is cancellable and bounded.

pub mod archive;
mod bundled;
mod dotnet;
pub mod formatter;
pub mod go_fix;
pub mod jdk;
pub mod mirror;
mod moved_venv;
mod node;
pub use node::{NodeDownload, parse_node_range};
mod partial;
mod pending;
pub mod platform;
#[cfg(any(windows, test))]
pub mod portable_update;
mod process;
pub mod registry;
mod replace;
pub mod server;
pub mod sources;
pub mod vue;

use ide_core::error::ErrorKind;
use ide_core::settings::ToolDownloadSettings;
use ide_core::{CancellationToken, IdeError, IdeResult};
use ide_language::LanguageConfig;
use parking_lot::Mutex;
use platform::{Arch, Os, Platform};
pub use process::progress_event;
pub use process::{
    Emit, Http, PUBLIC_NPM_REGISTRY, is_npm_registry_miss, npm_public_registry_args, run_npm_with_public_fallback,
    run_quiet, run_streamed,
};
use process::{npm_view_version, run_collect, run_streamed_picking};
pub use registry::{Method, ReleaseSource, TOOLS, ToolKind, ToolSpec};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc;
use std::time::{Duration, Instant};

pub use moved_venv::drop_moved_venvs;
pub use replace::recover_interrupted_installs;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum ToolStatus {
    /// Installed by the IDE (managed tools dir or a toolchain component it manages).
    Installed,
    /// Found on the system `PATH`.
    OnPath,
    /// The executable chosen in settings.
    Custom,
    Missing,
}

/// UI-facing state of one tool.
#[derive(Clone, Debug, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ToolInfo {
    /// Server / adapter name from `languages/*.toml`.
    pub name: String,
    pub display_name: String,
    pub kind: ToolKind,
    /// The executable the IDE launches.
    pub command: String,
    /// Names of the languages using this tool.
    pub languages: Vec<String>,
    pub status: ToolStatus,
    pub path: Option<ide_core::IpcPath>,
    pub version: Option<String>,
    /// How it gets installed, e.g. `npm`, `GitHub release`; `None` when not installable.
    pub install_method: Option<String>,
    pub can_install: bool,
    /// Ask before downloading the IDE's Node.js to install this package.
    #[specta(optional)]
    pub node_download: Option<NodeDownload>,
    /// Why install is impossible right now (missing npm, no build for this platform, …).
    pub unavailable_reason: Option<String>,
    pub can_uninstall: bool,
    /// Manual install instructions from the language definition.
    pub install_hint: Option<String>,
    pub homepage: Option<String>,
    /// Why the executable chosen in settings cannot be used (status is then `Missing`).
    pub custom_error: Option<String>,
    /// A language server's arguments from its language definition.
    pub default_args: Vec<String>,
    /// A language server's `initializationOptions` from its language definition, as JSON text.
    pub default_initialization_options: Option<String>,
    /// The interchangeable servers this one belongs to, in preference order: a
    /// server and the `fallback` ones after it. Only itself for a language's main
    /// server without fallbacks; empty for one that only adds to others (ESLint).
    pub alternatives: Vec<String>,
    /// A language server used for part of what its languages need (`features` in its
    /// definition: pylsp-rope's refactorings next to basedpyright). Not offered for install
    /// when missing; the Language Servers page lists it.
    pub companion: bool,
}

/// Identity of one tool for the Language Servers page list, without installation probing.
#[derive(Clone, Debug, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ToolCatalogEntry {
    pub name: String,
    pub display_name: String,
    pub kind: ToolKind,
    pub command: String,
    pub languages: Vec<String>,
    pub alternatives: Vec<String>,
    pub companion: bool,
}

/// Streamed install progress.
#[derive(Clone, Debug, Serialize, Type)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum InstallEvent {
    /// One line of installer output.
    Line { text: String },
    /// Download progress; `fraction` is 0..1 when the size is known.
    Progress { fraction: Option<f64>, message: String },
}

/// A newer version of a tool the IDE installed, as its install source offers it now.
#[derive(Clone, Debug, PartialEq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ToolUpdate {
    pub name: String,
    /// The installed version.
    pub current: String,
    /// The version installing the tool again would get.
    pub latest: String,
}

#[derive(Serialize, Deserialize)]
struct Manifest {
    version: Option<String>,
    source: Option<String>,
}

const MANIFEST: &str = ".openidea-tool.json";

/// `typescript@6` → `typescript`, `@vue/language-server` unchanged.
fn npm_name(spec: &str) -> &str {
    match spec[1..].find('@') {
        Some(i) => &spec[..i + 1],
        None => spec,
    }
}

pub fn tools_dir(app_data: &Path) -> PathBuf {
    app_data.join("tools")
}

/// Where a [`registry::Method::PipTarget`] tool's package lives (`<tools>/<name>/lib`).
pub fn python_lib_dir(tools_root: &Path, name: &str) -> PathBuf {
    tools_root.join(name).join("lib")
}

/// Every directory a managed tool's executables can live in (existing or not,
/// so a `PATH` computed at startup also covers tools installed later).
pub fn tools_bin_dirs(app_data: &Path) -> Vec<PathBuf> {
    bin_dirs_in(&tools_dir(app_data), Platform::current())
}

fn bin_dirs_in(root: &Path, platform: Platform) -> Vec<PathBuf> {
    let mut dirs = vec![root.join("node_modules").join(".bin")];
    for spec in TOOLS {
        // The private Node.js and its npm must never reach shells or project commands.
        if spec.name != node::NAME
            && let Some(d) = managed_bin_dir(root, spec, platform)
            && !dirs.contains(&d)
        {
            dirs.push(d);
        }
    }
    dirs
}

/// The lock shared by every tool in the npm prefix, `<tools>/node_modules`.
const NPM_LOCK: &str = "npm";

/// How many `npm view` runs an update check has going at once: each is a Node process.
const NPM_LOOKUPS: usize = 4;

/// The methods that install into a folder of their own, `<tools>/<name>`.
fn owns_folder(method: Method) -> bool {
    matches!(
        method,
        Method::Go { .. }
            | Method::Gem { .. }
            | Method::DotnetTool { .. }
            | Method::PipVenv { .. }
            | Method::PipTarget { .. }
            | Method::Release { .. }
    )
}

fn not_found_after_install(what: &str) -> IdeError {
    IdeError::new(ErrorKind::Io, format!("installer finished but `{what}` was not found afterwards"))
}

/// How [`Method::DotnetTool`] installs a package.
#[derive(Clone, Copy)]
struct DotnetToolOptions {
    package: &'static str,
    prerelease: bool,
    min_sdk: u32,
}

fn managed_bin_dir(root: &Path, spec: &ToolSpec, platform: Platform) -> Option<PathBuf> {
    if spec.name == node::NAME {
        return Some(node::bin(&root.join(node::NAME), platform.os));
    }
    match spec.fallback.unwrap_or(spec.method) {
        Method::Npm { .. } => Some(root.join("node_modules").join(".bin")),
        Method::Go { .. } | Method::Gem { .. } | Method::DotnetTool { .. } | Method::Release { .. } => {
            Some(root.join(spec.name).join("bin"))
        }
        Method::PipVenv { .. } => {
            Some(root.join(spec.name).join("venv").join(if platform.os == Os::Windows { "Scripts" } else { "bin" }))
        }
        Method::Bundled { .. }
        | Method::Rustup { .. }
        | Method::PipUser { .. }
        | Method::PipTarget { .. }
        | Method::GemActive { .. } => None,
    }
}

/// Prepends [`tools_bin_dirs`] to this process's `PATH` so language servers,
/// debug adapters and terminals find managed tools, and appends the Windows user
/// `PATH` entries a process may not inherit, for agent detection and for what the
/// tools found there run in turn. Call once at startup, before other threads start
/// (it mutates the process environment).
pub fn extend_process_path(app_data: &Path) {
    let current = std::env::var_os("PATH").unwrap_or_default();
    let extended = path_with_tools(app_data, &ide_core::process::with_user_path(&current));
    #[cfg(windows)]
    let extended = {
        ide_core::process::register_managed_bins(tools_bin_dirs(app_data));
        ide_core::process::deduplicate_path(&extended)
    };
    if extended != current {
        // SAFETY: documented to run at startup before any other thread reads the environment.
        unsafe { std::env::set_var("PATH", extended) };
    }
}

/// `path` (a `PATH` value) with [`tools_bin_dirs`] in front, those it lacks, and the
/// mise / asdf shims when their shell hook didn't put them there.
pub fn path_with_tools(app_data: &Path, path: &std::ffi::OsStr) -> OsString {
    let path = &ide_core::version_managers::path_with_shims(&ide_core::version_managers::managers(), path);
    let mut dirs = tools_bin_dirs(app_data);
    let current: Vec<PathBuf> = if path.is_empty() { Vec::new() } else { std::env::split_paths(path).collect() };
    dirs.retain(|d| !current.contains(d));
    if dirs.is_empty() {
        return path.to_owned();
    }
    dirs.extend(current);
    std::env::join_paths(dirs).unwrap_or_else(|_| path.to_owned())
}

/// An in-flight install another request can join: extra callers subscribe to
/// its event stream, share its cancellation (any caller cancels it) and wait
/// for the same result instead of failing with "already being installed".
/// A second Settings window (its own JS state) hits this when it re-installs
/// while a first window's install is still running.
struct InstallSlot {
    cancel: CancellationToken,
    listeners: Mutex<Vec<mpsc::SyncSender<InstallEvent>>>,
    result: std::sync::OnceLock<IdeResult<ToolInfo>>,
}

impl InstallSlot {
    fn broadcast(&self, e: InstallEvent) {
        self.listeners.lock().retain(|tx| match tx.try_send(e.clone()) {
            Ok(()) => true,
            Err(mpsc::TrySendError::Full(_)) => true,
            Err(mpsc::TrySendError::Disconnected(_)) => false,
        });
    }

    fn finish(&self, result: IdeResult<ToolInfo>) {
        let _ = self.result.set(result);
        self.listeners.lock().clear();
    }
}

static INSTALLING: Mutex<Option<HashMap<String, Arc<InstallSlot>>>> = Mutex::new(None);

/// Mutual exclusion for work that cannot be joined (JDK downloads, uninstalls):
/// a second caller while the name is busy fails fast.
static EXCLUSIVE: Mutex<Option<HashSet<String>>> = Mutex::new(None);

pub(crate) struct InstallGuard(String);

impl InstallGuard {
    pub(crate) fn acquire(name: &str) -> IdeResult<Self> {
        let mut set = EXCLUSIVE.lock();
        if !set.get_or_insert_with(HashSet::new).insert(name.to_string()) {
            return Err(IdeError::new(ErrorKind::AlreadyExists, format!("{name} is already being installed")));
        }
        Ok(Self(name.to_string()))
    }
}

impl Drop for InstallGuard {
    fn drop(&mut self) {
        if let Some(set) = EXCLUSIVE.lock().as_mut() {
            set.remove(&self.0);
        }
    }
}

/// Marks `name` as installing (the slot is removed when the owner finishes) or
/// returns the existing slot to join.
fn install_slot(name: &str, cancel: &CancellationToken) -> Result<Arc<InstallSlot>, Arc<InstallSlot>> {
    let mut map = INSTALLING.lock();
    let map = map.get_or_insert_with(HashMap::new);
    match map.get(name) {
        Some(slot) => Err(slot.clone()),
        None => {
            let slot = Arc::new(InstallSlot {
                // The owner's token: its own Cancel and a joined caller's both stop the run.
                cancel: cancel.clone(),
                listeners: Mutex::new(Vec::new()),
                result: std::sync::OnceLock::new(),
            });
            map.insert(name.to_string(), slot.clone());
            Ok(slot)
        }
    }
}

fn release_install_slot(name: &str, slot: &Arc<InstallSlot>) {
    let mut map = INSTALLING.lock();
    // Only the owner removes its slot (a replaced one is not ours).
    if let Some(map) = map.as_mut()
        && map.get(name).is_some_and(|s| Arc::ptr_eq(s, slot))
    {
        map.remove(name);
    }
}

/// Follows a running install: forwards its events to `emit`, lets `cancel`
/// cancel it, and waits for its result.
fn join_install(slot: &Arc<InstallSlot>, cancel: &CancellationToken, emit: Emit) -> IdeResult<ToolInfo> {
    // Fast path: already done.
    if let Some(r) = slot.result.get() {
        return r.clone();
    }
    let (tx, rx) = mpsc::sync_channel::<InstallEvent>(256);
    slot.listeners.lock().push(tx);
    emit(InstallEvent::Line { text: "Joined the install already in progress…".into() });
    // Re-check: the install may have finished between the fast path and subscribing.
    if let Some(r) = slot.result.get() {
        // Drain whatever was queued so the listener vector drops our sender.
        while let Ok(e) = rx.try_recv() {
            emit(e);
        }
        return r.clone();
    }
    loop {
        // Events wake the loop; a timeout wakes it for cancellation/result checks.
        match rx.recv_timeout(Duration::from_millis(100)) {
            Ok(e) => emit(e),
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            // `finish` cleared the listeners: the channel closed, the result is up.
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
        if cancel.is_cancelled() {
            slot.cancel.cancel();
        }
        if let Some(r) = slot.result.get() {
            // Drain events emitted before the result landed so the log stays ordered.
            while let Ok(e) = rx.try_recv() {
                emit(e);
            }
            return r.clone();
        }
    }
    slot.result.get().cloned().unwrap_or_else(|| Err(IdeError::internal("install finished without a result")))
}

/// Which languages use which tool, from the language definitions.
#[derive(Default)]
struct Usage {
    languages: Vec<String>,
    command: Option<String>,
    kind: Option<ToolKind>,
    install_hint: Option<String>,
    args: Vec<String>,
    initialization_options: Option<String>,
    alternatives: Vec<String>,
    companion: bool,
    requires_env: Vec<String>,
    env: BTreeMap<String, String>,
}

fn usages(langs: &[LanguageConfig]) -> BTreeMap<String, Usage> {
    let mut map: BTreeMap<String, Usage> = BTreeMap::new();
    let mut add = |name: &str, command: &str, kind: ToolKind, hint: Option<&String>, lang: &str| {
        let u = map.entry(name.to_string()).or_default();
        if !u.languages.iter().any(|l| l == lang) {
            u.languages.push(lang.to_string());
        }
        u.command.get_or_insert_with(|| command.to_string());
        u.kind.get_or_insert(kind);
        if u.install_hint.is_none() {
            u.install_hint = hint.cloned();
        }
    };
    for l in langs {
        if let Some(f) = &l.formatter {
            add(&f.tool, &f.tool, ToolKind::Formatter, None, &l.name);
        }
        for s in &l.language_servers {
            add(&s.name, &s.command, ToolKind::LanguageServer, s.install_hint.as_ref(), &l.name);
        }
    }
    let servers: HashSet<&str> = langs.iter().flat_map(|l| &l.language_servers).map(|s| s.name.as_str()).collect();
    for l in langs {
        if let Some(d) = &l.debugger {
            // An adapter named like a server but launched differently (ElixirLS's
            // `elixir-ls-debugger`) is a tool of its own, listed by its command.
            let name =
                if servers.contains(d.adapter.as_str()) && d.command != d.adapter { &d.command } else { &d.adapter };
            add(name, &d.command, ToolKind::Debugger, d.install_hint.as_ref(), &l.name);
        }
    }
    for s in langs.iter().flat_map(|l| &l.language_servers).filter(|s| !s.features.is_empty()) {
        if let Some(u) = map.get_mut(&s.name) {
            u.companion = true;
        }
    }
    for (tool, lang) in registry::LANGUAGE_CLIS {
        map.entry(tool.to_string()).or_default().languages.push(lang.to_string());
    }
    for (plugin, host) in registry::PLUGIN_HOSTS {
        let languages = map.get(*host).map(|u| u.languages.clone()).unwrap_or_default();
        map.entry(plugin.to_string()).or_default().languages = languages;
    }
    // A server's defaults come from the first definition using it.
    for s in langs.iter().flat_map(|l| &l.language_servers).rev() {
        if let Some(u) = map.get_mut(&s.name) {
            u.args = s.args.clone();
            u.initialization_options =
                s.initialization_options.as_ref().and_then(|v| serde_json::to_value(v).ok()).map(|v| v.to_string());
            u.requires_env = s.requires_env.clone();
            u.env = s.env.clone();
        }
    }
    for l in langs {
        let servers = &l.language_servers;
        for (i, head) in servers.iter().enumerate().filter(|(_, s)| !s.fallback) {
            let chain: Vec<String> = std::iter::once(head)
                .chain(servers[i + 1..].iter().take_while(|s| s.fallback))
                .map(|s| s.name.clone())
                .collect();
            if chain.len() < 2 {
                continue;
            }
            for name in &chain {
                if let Some(u) = map.get_mut(name).filter(|u| u.alternatives.is_empty()) {
                    u.alternatives = chain.clone();
                }
            }
        }
    }
    // A language's main servers, its first one and the first that serves all its projects (clangd
    // after sourcekit-lsp), are replaced by nothing but their fallbacks. The others only add to them.
    for l in langs {
        let servers = &l.language_servers;
        for main in servers.first().into_iter().chain(servers.iter().find(|s| !s.require_root_marker)) {
            if let Some(u) = map.get_mut(&main.name).filter(|u| u.alternatives.is_empty()) {
                u.alternatives = vec![main.name.clone()];
            }
        }
    }
    map
}

/// Lists each tool's identity and languages without probing installed executables.
pub fn catalog(langs: &[LanguageConfig]) -> Vec<ToolCatalogEntry> {
    let usage = usages(langs);
    let mut names: Vec<String> = TOOLS.iter().map(|t| t.name.to_string()).collect();
    for name in usage.keys() {
        if !names.contains(name) {
            names.push(name.clone());
        }
    }
    let mut out: Vec<ToolCatalogEntry> = names
        .into_iter()
        .filter_map(|name| {
            let used = usage.get(&name);
            match registry::find(&name) {
                Some(spec) => Some(ToolCatalogEntry {
                    name: spec.name.to_string(),
                    display_name: spec.display.to_string(),
                    kind: spec.kind,
                    command: used.and_then(|u| u.command.clone()).unwrap_or_else(|| spec.commands[0].to_string()),
                    languages: used.map(|u| u.languages.clone()).unwrap_or_default(),
                    alternatives: used.map(|u| u.alternatives.clone()).unwrap_or_default(),
                    companion: used.is_some_and(|u| u.companion),
                }),
                None => {
                    let u = used?;
                    let command = u.command.clone()?;
                    Some(ToolCatalogEntry {
                        name: name.clone(),
                        display_name: name,
                        kind: u.kind.unwrap_or(ToolKind::LanguageServer),
                        command,
                        languages: u.languages.clone(),
                        alternatives: u.alternatives.clone(),
                        companion: u.companion,
                    })
                }
            }
        })
        .collect();
    out.sort_by_key(|a| a.display_name.to_lowercase());
    out
}

/// Extracts the first version-looking token (`1.2.3`, `v0.16.1`, `2024-12-18`) from tool output.
pub fn parse_version(text: &str) -> Option<String> {
    for token in text.split(|c: char| c.is_whitespace() || matches!(c, ',' | '(' | ')' | '"' | '\'' | ';')) {
        let t = token.trim_start_matches(['v', 'V']).trim_end_matches(['.', ':']);
        let t = t.strip_prefix("version").unwrap_or(t);
        if t.starts_with(|c: char| c.is_ascii_digit())
            && t.contains(['.', '-'])
            && t.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '+' | '_'))
            && t.chars().filter(|c| c.is_ascii_digit()).count() >= 2
        {
            return Some(t.to_string());
        }
    }
    None
}

/// A Windows App Execution Alias (`%LOCALAPPDATA%\Microsoft\WindowsApps\python.exe`).
fn is_app_execution_alias(path: &Path) -> bool {
    path.parent().and_then(Path::file_name).is_some_and(|d| d.eq_ignore_ascii_case("WindowsApps"))
}

/// A tool whose "command" is a plugin jar (e.g. a jdtls bundle) rather than an executable.
fn is_bundle(command: &str) -> bool {
    command.ends_with(".jar")
}

/// Path of an app-provided or installed plugin jar. Embedded jars are materialized on demand.
pub fn managed_bundle(app_data: &Path, name: &str) -> Option<PathBuf> {
    let spec = registry::find(name)?;
    if matches!(spec.method, Method::Bundled { .. }) {
        return bundled::install(&tools_dir(app_data), spec).ok();
    }
    let jar = spec.commands.first().filter(|c| is_bundle(c))?;
    let path = tools_dir(app_data).join(spec.name).join("bin").join(jar);
    path.is_file().then_some(path)
}

/// The `location` of the npm tsserver plugin `name` (the folder holding its `node_modules`),
/// when the package is installed at the registry's pinned version.
pub fn managed_npm_plugin(app_data: &Path, name: &str) -> Option<PathBuf> {
    let spec = registry::find(name)?;
    let root = tools_dir(app_data);
    npm_plugin_version(&root, spec)?.1.then_some(root)
}

/// The installed version of an npm plugin's package, and whether it is the pinned one
/// (any version when unpinned). `None` for other tools or when it is not installed.
fn npm_plugin_version(root: &Path, spec: &ToolSpec) -> Option<(String, bool)> {
    let (ToolKind::Plugin, Method::Npm { packages }) = (spec.kind, spec.method) else { return None };
    let pkg = npm_name(packages[0]);
    let json: serde_json::Value =
        serde_json::from_slice(&std::fs::read(root.join("node_modules").join(pkg).join("package.json")).ok()?).ok()?;
    let version = json.get("version")?.as_str()?.to_string();
    let pinned = packages[0].get(pkg.len() + 1..).is_none_or(|pin| pin == version);
    Some((version, pinned))
}

type BeforeReplace = std::sync::Arc<dyn Fn(&Path) + Send + Sync>;
/// Looks up a command the search path doesn't have (see [`Tools::with_locator`]).
type Locator = std::sync::Arc<dyn Fn(&str) -> Option<PathBuf> + Send + Sync>;

/// Installer and detector over one tools directory.
#[derive(Clone)]
pub struct Tools {
    root: PathBuf,
    /// Search path for system tools (excludes our own dirs).
    system_path: OsString,
    /// `PATH` handed to installer child processes.
    child_path: OsString,
    platform: Platform,
    /// Executables chosen in settings, by command.
    custom: BTreeMap<String, PathBuf>,
    /// Executables found outside the search path (app bundles), by command.
    found: BTreeMap<String, PathBuf>,
    runtime_commands: BTreeMap<String, PathBuf>,
    runtime_env: BTreeMap<String, String>,
    node_version: Arc<std::sync::OnceLock<Option<semver::Version>>>,
    node_download: Option<NodeDownload>,
    version_timeout: Duration,
    /// How long one `npm view` of an update check may take.
    npm_view_timeout: Duration,
    /// The project the tools are used for: tools that install into "the active runtime" (gems) run here,
    /// so a version manager picks the project's Ruby.
    work_dir: Option<PathBuf>,
    vue_version: Option<String>,
    /// Tools › Download sources: the mirror prefix and its fallback behaviour.
    downloads: ToolDownloadSettings,
    /// Runs just before an install replaces a tool's folder (see [`Self::with_before_replace`]).
    before_replace: Option<BeforeReplace>,
    /// Finds commands the way their users do when they are not on the search path.
    locator: Option<Locator>,
}

impl Tools {
    /// Tools under `<app_data>/tools` using [`ide_core::tool_path::search_path`].
    pub fn new(app_data: &Path) -> Self {
        Self::with_paths(tools_dir(app_data), ide_core::tool_path::search_path(), Platform::current())
    }

    pub fn with_paths(root: PathBuf, search_path: OsString, platform: Platform) -> Self {
        let ours = bin_dirs_in(&root, platform);
        let system: Vec<PathBuf> = std::env::split_paths(&search_path).filter(|d| !ours.contains(d)).collect();
        let system_path = std::env::join_paths(&system).unwrap_or_default();
        let child_path = std::env::join_paths(ours.iter().chain(system.iter())).unwrap_or_default();
        Self {
            root,
            system_path,
            child_path,
            platform,
            custom: BTreeMap::new(),
            found: BTreeMap::new(),
            runtime_commands: BTreeMap::new(),
            runtime_env: BTreeMap::new(),
            node_version: Default::default(),
            node_download: None,
            version_timeout: Duration::from_secs(4),
            npm_view_timeout: Duration::from_secs(60),
            work_dir: None,
            vue_version: None,
            downloads: ToolDownloadSettings::default(),
            before_replace: None,
            locator: None,
        }
    }

    /// [`Self::downloads`] from Tools › Download sources.
    pub fn with_downloads(mut self, downloads: ToolDownloadSettings) -> Self {
        self.downloads = downloads;
        self
    }

    /// Applies the project's SDKs to prerequisite lookup, probes and installer children.
    pub fn with_runtime(mut self, commands: BTreeMap<String, PathBuf>, env: BTreeMap<String, String>) -> Self {
        self.node_version = Default::default();
        self.runtime_commands = commands;
        self.runtime_env = env;
        self
    }

    fn for_method(&self, method: Method, installing: bool) -> Self {
        let commands: &[&str] = match method {
            Method::Go { .. } => &["go"],
            Method::Npm { .. } => &["node"],
            Method::Gem { .. } | Method::GemActive { .. } => &["ruby"],
            Method::PipVenv { .. } | Method::PipUser { .. } | Method::PipTarget { .. } => &["python"],
            _ => &[],
        };
        let mut runtime = self.clone();
        runtime.runtime_commands.retain(|name, _| commands.contains(&name.as_str()));
        runtime.runtime_env.retain(|name, _| name == "GOROOT" && commands.contains(&"go"));
        let dirs: Vec<PathBuf> =
            runtime.runtime_commands.values().filter_map(|p| p.parent().map(Path::to_path_buf)).collect();
        runtime.system_path =
            std::env::join_paths(dirs.iter().cloned().chain(std::env::split_paths(&self.system_path)))
                .unwrap_or_else(|_| self.system_path.clone());
        runtime.child_path = std::env::join_paths(dirs.iter().cloned().chain(std::env::split_paths(&self.child_path)))
            .unwrap_or_else(|_| self.child_path.clone());
        if let Method::Npm { packages } = method {
            runtime.select_npm(installing.then_some(packages[0]));
        }
        runtime
    }

    /// Reports the executables chosen in settings (command → path) as the tools' location.
    pub fn with_custom_paths(mut self, custom: BTreeMap<String, PathBuf>) -> Self {
        self.custom = custom;
        self
    }

    /// Reports executables located outside the search path (command → path) as on the PATH.
    pub fn with_found_paths(mut self, found: BTreeMap<String, PathBuf>) -> Self {
        self.found = found;
        self
    }

    /// Reports what `locator` finds for a command missing from the search path as on the PATH, as
    /// the command's users find it (lldb-dap through Xcode's `xcrun`). It runs while the tools are
    /// listed, off the caller's thread.
    pub fn with_locator(mut self, locator: impl Fn(&str) -> Option<PathBuf> + Send + Sync + 'static) -> Self {
        self.locator = Some(std::sync::Arc::new(locator));
        self
    }

    /// [`Self::which`], then the executables found outside the search path.
    fn which_or_found(&self, cmd: &str) -> Option<PathBuf> {
        self.which(cmd)
            .or_else(|| self.found.get(cmd).cloned())
            .or_else(|| self.locator.as_ref().and_then(|locate| locate(cmd)))
    }

    /// Runs per-project installs (see [`registry::Method::GemActive`]) in `dir`.
    pub fn with_work_dir(mut self, dir: Option<PathBuf>) -> Self {
        self.node_version = Default::default();
        self.work_dir = dir.filter(|d| d.is_dir());
        self
    }

    /// Called with a tool's folder just before an install changes it: after a release
    /// download has finished, or before an installer that writes in place starts. The host
    /// stops the language servers running from it there (Windows keeps their files locked).
    pub fn with_before_replace(mut self, hook: impl Fn(&Path) + Send + Sync + 'static) -> Self {
        self.before_replace = Some(std::sync::Arc::new(hook));
        self
    }

    fn before_replace(&self, dir: &Path) {
        if let Some(hook) = &self.before_replace {
            hook(dir);
        }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub(crate) fn http(&self) -> IdeResult<Http> {
        Ok(Http::new(&self.system_path)?.https_only().with_gh_from(&self.child_path))
    }

    /// [`Tools::command`] in the project directory.
    fn command_in_project(&self, program: impl AsRef<std::ffi::OsStr>) -> Command {
        let mut cmd = self.command(program);
        if let Some(dir) = &self.work_dir {
            cmd.current_dir(dir);
        }
        cmd
    }

    fn which(&self, cmd: &str) -> Option<PathBuf> {
        if let Some(path) = self.runtime_commands.get(cmd) {
            return path.is_file().then(|| path.clone());
        }
        ide_core::tool_path::find_command(cmd, &self.system_path, &self.root)
    }

    fn which_any(&self, cmds: &[&str]) -> Option<PathBuf> {
        cmds.iter().find_map(|c| self.which(c))
    }

    fn command(&self, program: impl AsRef<std::ffi::OsStr>) -> Command {
        let mut cmd = Command::new(program);
        ide_core::process::prepare(&mut cmd).envs(&self.runtime_env).env("PATH", &self.child_path);
        cmd
    }

    /// `python` started in an empty private directory: Python puts the working directory
    /// first on `sys.path` for `-c` / `-m`, and the IDE's own (inherited from wherever it
    /// was launched, e.g. a project) could hold modules that shadow the standard library,
    /// pip or the tool being probed. Not `-I`: that also hides `pip install --user` packages.
    fn python_command(&self, python: impl AsRef<std::ffi::OsStr>) -> Command {
        let mut cmd = self.command(python);
        let dir = self.root.join(".python-cwd");
        if std::fs::create_dir_all(&dir).is_ok() {
            cmd.current_dir(dir);
        }
        cmd
    }

    /// The Python of the pylsp-rope environment (the managed one, or the one beside a `pylsp`
    /// on `PATH`), started to run a script that imports rope.
    pub fn rope_command(&self) -> IdeResult<Command> {
        let managed = registry::find("pylsp")
            .and_then(|spec| managed_bin_dir(&self.root, spec, self.platform))
            .and_then(|dir| self.exe_in(&dir, "python"));
        let beside = || {
            let pylsp = std::fs::canonicalize(self.which("pylsp")?).ok()?;
            self.exe_in(pylsp.parent()?, "python")
        };
        let python = managed.or_else(beside).ok_or_else(|| IdeError::missing_tool("pylsp"))?;
        Ok(self.python_command(python))
    }

    /// The interpreter that installs and probes Python tools. Windows installs `python.exe`
    /// and the `py` launcher, not `python3.exe`; its `WindowsApps` entries are App Execution
    /// Aliases that only open the Store unless the Store's Python is installed, so they count
    /// only when they run.
    fn python(&self) -> Option<PathBuf> {
        if self.runtime_commands.contains_key("python") {
            return self.which("python");
        }
        if self.platform.os != Os::Windows {
            return self.which_any(&["python3", "python"]);
        }
        ["python", "py", "python3"]
            .into_iter()
            .flat_map(|command| {
                std::env::split_paths(&self.system_path).filter_map(move |dir| {
                    if dir.as_os_str().is_empty() {
                        return None;
                    }
                    let search = std::env::join_paths([dir]).ok()?;
                    ide_core::tool_path::find_command(command, &search, &self.root)
                })
            })
            .find(|p| {
                !is_app_execution_alias(p) || {
                    let mut c = self.python_command(p);
                    c.arg("--version");
                    run_quiet(c, Duration::from_secs(5)).is_some_and(|(ok, _)| ok)
                }
            })
    }

    /// Executable `cmd` inside `dir`, honouring Windows suffixes.
    fn exe_in(&self, dir: &Path, cmd: &str) -> Option<PathBuf> {
        let candidates: Vec<String> = if self.platform.os == Os::Windows {
            ["exe", "cmd", "bat"].iter().map(|e| format!("{cmd}.{e}")).chain([cmd.to_string()]).collect()
        } else {
            vec![cmd.to_string()]
        };
        candidates.into_iter().map(|c| dir.join(c)).find(|p| p.is_file())
    }

    fn manifest(&self, name: &str) -> Option<Manifest> {
        let dir = self.root.join(name);
        let bytes = std::fs::read(dir.join(MANIFEST)).ok()?;
        serde_json::from_slice(&bytes).ok()
    }

    fn write_manifest(&self, name: &str, m: &Manifest) -> IdeResult<()> {
        let dir = self.root.join(name);
        std::fs::create_dir_all(&dir)?;
        std::fs::write(dir.join(MANIFEST), serde_json::to_vec_pretty(m).unwrap_or_default())?;
        Ok(())
    }

    fn npm_package_version(&self, pkg: &str) -> Option<String> {
        let json: serde_json::Value =
            serde_json::from_slice(&std::fs::read(self.root.join("node_modules").join(pkg).join("package.json")).ok()?)
                .ok()?;
        json.get("version")?.as_str().map(String::from)
    }

    /// Whether an installed npm tool other than `tool` also installs `package`.
    fn npm_dependency_in_use(&self, tool: &str, package: &str) -> bool {
        TOOLS.iter().any(|t| match t.method {
            Method::Npm { packages } if t.name != tool => {
                packages.iter().skip(1).any(|p| npm_name(p) == package)
                    && self.npm_package_version(npm_name(packages[0])).is_some()
            }
            _ => false,
        })
    }

    fn query_version(&self, spec: &ToolSpec, found: &Path) -> Option<String> {
        let (cmd, args) = spec.version?;
        let sibling = found.parent().and_then(|d| self.exe_in(d, cmd));
        let program = sibling.or_else(|| self.which(cmd))?;
        let mut c = self.command(program);
        c.args(args);
        let (ok, out) = run_quiet(c, self.version_timeout)?;
        if !ok {
            return None;
        }
        parse_version(&out)
    }

    /// The installer that owns this tool: a managed copy is refreshed and removed by the
    /// fallback that made it, even if the primary installer has appeared since.
    fn install_method(&self, spec: &ToolSpec) -> Method {
        let Some(fallback) = spec.fallback else { return spec.method };
        let managed = managed_bin_dir(&self.root, spec, self.platform)
            .and_then(|dir| self.exe_in(&dir, spec.commands[0]))
            .is_some();
        if managed || self.method_missing(spec.method).is_some() { fallback } else { spec.method }
    }

    /// [`Method::label`], naming the installer that will actually run: a virtualenv is
    /// made with uv when it is on `PATH` (see `install_venv`).
    fn method_label(&self, method: Method) -> &'static str {
        match method {
            Method::PipVenv { .. } if self.which("uv").is_some() => "uv (virtualenv)",
            m => m.label(),
        }
    }

    /// Requirement check for installing `spec` right now.
    fn unavailable_reason(&self, spec: &ToolSpec) -> Option<String> {
        // Where netcoredbg has no prebuilt download, say how to get it instead of "no release asset".
        let (os, arch) = (self.platform.os, self.platform.arch);
        if spec.name == "netcoredbg"
            && let Some(why) = ide_core::tool_path::netcoredbg_no_prebuilt(
                os == Os::Mac && arch == Arch::X64,
                os == Os::Windows && arch == Arch::Arm64,
            )
        {
            return Some(why);
        }
        if self.node_download.is_some() || spec.name == node::NAME {
            return node::unsupported(self.platform).or_else(|| {
                self.which("curl").is_none().then(|| "curl is required to download Node.js and npm".into())
            });
        }
        self.method_missing(self.install_method(spec))
            .or_else(|| spec.needs.iter().find(|(cmd, _)| self.which(cmd).is_none()).map(|(_, why)| why.to_string()))
    }

    /// What the install method itself lacks (npm, a build for this platform, …).
    fn method_missing(&self, method: Method) -> Option<String> {
        let need = |ok: bool, msg: &str| (!ok).then(|| msg.to_string());
        match method {
            Method::Bundled { .. } => None,
            Method::Rustup { .. } => need(self.which("rustup").is_some(), "rustup is required (https://rustup.rs)"),
            Method::Npm { .. } => need(
                self.which_any(&["npm", "pnpm"]).is_some(),
                "npm or pnpm is required: install Node.js (https://nodejs.org)",
            ),
            Method::Go { .. } => need(self.which("go").is_some(), "Go is required (https://go.dev/dl)"),
            Method::Gem { .. } | Method::GemActive { .. } => {
                need(self.which("gem").is_some(), "Ruby is required (https://www.ruby-lang.org)")
            }
            Method::DotnetTool { .. } => {
                need(self.which("dotnet").is_some(), ".NET SDK is required (https://dotnet.microsoft.com/download)")
            }
            Method::PipVenv { .. } => need(
                self.which("uv").is_some() || self.python().is_some(),
                "Python 3 or uv is required (https://www.python.org)",
            ),
            Method::PipUser { .. } | Method::PipTarget { .. } => {
                need(self.python().is_some(), "Python 3 is required (https://www.python.org)")
            }
            Method::Release { assets, .. } => {
                let p = self.platform;
                // Apple silicon also runs x64 builds (Rosetta); an Intel Mac runs no arm64 one.
                let rosetta = p.os == Os::Mac && p.arch == Arch::Arm64;
                let has_rule = assets.iter().any(|r| r.os == p.os && (r.arch.is_none_or(|a| a == p.arch) || rosetta));
                if !has_rule {
                    return Some(format!("No prebuilt release for {:?} {:?}", p.os, p.arch));
                }
                need(self.which("curl").is_some(), "curl is required to download tools")
            }
        }
    }

    fn vue_release(&self) -> &str {
        vue::release(self.work_dir.as_deref(), &self.downloads.vue_language_server_version)
    }

    fn for_tool(&self, spec: &ToolSpec) -> Self {
        self.for_operation(spec, true)
    }

    fn for_operation(&self, spec: &ToolSpec, installing: bool) -> Self {
        let mut tools = self.for_method(spec.method, installing);
        if spec.name == vue::SERVER && self.vue_version.is_none() {
            let release = self.vue_release();
            if release != "latest" {
                tools.root = vue::managed_prefix(&tools.root, release);
                tools.vue_version = Some(release.to_owned());
            }
        }
        tools
    }

    fn install_key(&self, name: &str) -> String {
        self.vue_version.as_ref().map_or_else(|| name.to_owned(), |release| format!("{name}@{release}"))
    }

    fn info_for(&self, name: &str, usage: Option<&Usage>) -> Option<ToolInfo> {
        match registry::find(name) {
            Some(spec) => self.for_tool(spec).info_for_runtime(name, usage),
            None => self.info_for_runtime(name, usage),
        }
    }

    fn info_for_runtime(&self, name: &str, usage: Option<&Usage>) -> Option<ToolInfo> {
        let spec = registry::find(name);
        let languages = usage.map(|u| u.languages.clone()).unwrap_or_default();
        let install_hint = usage.and_then(|u| u.install_hint.clone());
        let env_ok = usage.is_none_or(|u| self.required_env_set(u));
        let mut info = if let Some(spec) = spec {
            let (status, path, version) = self.detect(spec);
            let unavailable_reason = self.unavailable_reason(spec);
            let bundled = matches!(spec.method, Method::Bundled { .. });
            let can_uninstall = status == ToolStatus::Installed && !bundled;
            let info = ToolInfo {
                name: spec.name.to_string(),
                display_name: spec.display.to_string(),
                kind: spec.kind,
                command: usage.and_then(|u| u.command.clone()).unwrap_or_else(|| spec.commands[0].to_string()),
                languages,
                status,
                path: path.map(Into::into),
                version,
                install_method: Some(self.method_label(self.install_method(spec)).to_string()),
                node_download: self.node_download.clone(),
                can_install: unavailable_reason.is_none() && !bundled,
                unavailable_reason,
                can_uninstall,
                install_hint,
                homepage: Some(spec.homepage.to_string()),
                custom_error: None,
                default_args: usage.map(|u| u.args.clone()).unwrap_or_default(),
                default_initialization_options: usage.and_then(|u| u.initialization_options.clone()),
                alternatives: usage.map(|u| u.alternatives.clone()).unwrap_or_default(),
                companion: usage.is_some_and(|u| u.companion),
            };
            self.apply_custom(info, Some(spec))
        } else {
            let u = usage?;
            let command = u.command.clone()?;
            let path = self.which_or_found(&command);
            let info = ToolInfo {
                name: name.to_string(),
                display_name: name.to_string(),
                kind: u.kind.unwrap_or(ToolKind::LanguageServer),
                status: if path.is_some() { ToolStatus::OnPath } else { ToolStatus::Missing },
                command,
                languages,
                path: path.map(Into::into),
                version: None,
                install_method: None,
                can_install: false,
                node_download: None,
                unavailable_reason: None,
                can_uninstall: false,
                install_hint,
                homepage: None,
                custom_error: None,
                default_args: u.args.clone(),
                default_initialization_options: u.initialization_options.clone(),
                alternatives: u.alternatives.clone(),
                companion: u.companion,
            };
            self.apply_custom(info, None)
        };
        if !env_ok {
            return Some(ToolInfo { status: ToolStatus::Missing, path: None, version: None, ..info });
        }
        if info.status == ToolStatus::Missing
            && info.custom_error.is_none()
            && let Some(release) = &self.vue_version
        {
            info.install_hint = Some(vue::install_hint(release));
        }
        Some(info)
    }

    fn required_env_set(&self, u: &Usage) -> bool {
        u.requires_env.iter().all(|key| match u.env.get(key) {
            Some(value) => !value.is_empty(),
            None => match &self.work_dir {
                Some(root) => ide_core::process::host_var_os_in(root, key).is_some_and(|v| !v.is_empty()),
                None => ide_core::process::host_var_os(key).is_some_and(|v| !v.is_empty()),
            },
        })
    }

    /// Overrides the detected location with the executable chosen in settings.
    fn apply_custom(&self, mut info: ToolInfo, spec: Option<&ToolSpec>) -> ToolInfo {
        let Some(path) = self.custom.get(&info.command) else { return info };
        if !path.is_file() {
            info.status = ToolStatus::Missing;
            info.custom_error = Some(format!("{} does not exist", path.display()));
            info.path = None;
            info.version = None;
            return info;
        }
        info.version = spec.and_then(|spec| {
            let (cmd, args) = spec.version?;
            // The version command is the tool itself, whatever the chosen file is called.
            let program =
                if cmd == spec.commands[0] { path.clone() } else { path.parent().and_then(|d| self.exe_in(d, cmd))? };
            let mut c = self.command(program);
            c.args(args);
            let (ok, out) = run_quiet(c, self.version_timeout)?;
            if ok { parse_version(&out) } else { None }
        });
        info.status = ToolStatus::Custom;
        info.path = Some(path.clone().into());
        info
    }

    fn detect(&self, spec: &ToolSpec) -> (ToolStatus, Option<PathBuf>, Option<String>) {
        if let Method::Bundled { version, .. } = spec.method {
            return match bundled::install(&self.root, spec) {
                Ok(path) => (ToolStatus::Installed, Some(path), Some(version.to_owned())),
                Err(_) => (ToolStatus::Missing, None, None),
            };
        }
        if let (ToolKind::Plugin, Method::Npm { packages }) = (spec.kind, spec.method) {
            return match npm_plugin_version(&self.root, spec) {
                Some((version, true)) => (
                    ToolStatus::Installed,
                    Some(self.root.join("node_modules").join(npm_name(packages[0]))),
                    Some(version),
                ),
                _ => (ToolStatus::Missing, None, None),
            };
        }
        let main = spec.commands[0];
        let managed = managed_bin_dir(&self.root, spec, self.platform).and_then(|d| self.exe_in(&d, main));
        if let Some(path) = managed {
            let version = match spec.method {
                Method::Npm { packages } => self.npm_package_version(npm_name(packages[0])),
                _ => self.manifest(spec.name).and_then(|m| m.version),
            }
            .or_else(|| self.query_version(spec, &path));
            return (ToolStatus::Installed, Some(path), version);
        }
        if spec.name == node::NAME || self.vue_version.is_some() {
            return (ToolStatus::Missing, None, None);
        }
        match self.install_method(spec) {
            Method::Rustup { .. } => {
                let Some(path) = self.which(main) else { return (ToolStatus::Missing, None, None) };
                // The rustup proxy exists even without the component; it only answers when installed
                // for the toolchain the project selects (`rust-toolchain.toml`).
                let mut c = self.command_in_project(&path);
                c.arg("--version");
                match run_quiet(c, Duration::from_secs(5)) {
                    Some((true, out)) => (ToolStatus::Installed, Some(path), parse_version(&out)),
                    _ => (ToolStatus::Missing, None, None),
                }
            }
            Method::PipTarget { module, .. } => {
                let lib = python_lib_dir(&self.root, spec.name);
                if lib.join(module).join("__init__.py").is_file() {
                    let version = self.manifest(spec.name).and_then(|m| m.version);
                    return (ToolStatus::Installed, Some(lib), version);
                }
                // Importable by the default interpreter (pip install --user / a system package).
                let Some(python) = self.python() else { return (ToolStatus::Missing, None, None) };
                let mut c = self.python_command(&python);
                c.args(["-c", &format!("import {module}; print({module}.__version__)")]);
                match run_quiet(c, Duration::from_secs(5)) {
                    Some((true, out)) => (ToolStatus::OnPath, Some(python), parse_version(&out)),
                    _ => (ToolStatus::Missing, None, None),
                }
            }
            Method::PipUser { module, .. } => {
                let Some(python) = self.python() else { return (ToolStatus::Missing, None, None) };
                let mut c = self.python_command(&python);
                c.args(["-c", &format!("import {module}; print({module}.__version__)")]);
                match run_quiet(c, Duration::from_secs(5)) {
                    Some((true, out)) => (ToolStatus::Installed, Some(python), parse_version(&out)),
                    _ => (ToolStatus::Missing, None, None),
                }
            }
            Method::GemActive { gem } => {
                // Installed for the Ruby active in the project, not merely a shim of some other version's.
                let Some(gem_cmd) = self.which("gem") else { return (ToolStatus::Missing, None, None) };
                let mut c = self.command_in_project(&gem_cmd);
                c.args(["list", "--exact", gem]);
                match run_quiet(c, Duration::from_secs(10)) {
                    Some((true, out)) if out.contains(&format!("{gem} (")) => {
                        // Homebrew's Ruby keeps its gem bindir off PATH: ask the Ruby where it is.
                        match self.gem_executable(main) {
                            Some(path) => (ToolStatus::OnPath, Some(path), parse_version(&out)),
                            None => (ToolStatus::Missing, None, None),
                        }
                    }
                    _ => (ToolStatus::Missing, None, None),
                }
            }
            _ => match self.which_or_found(main) {
                Some(path) => {
                    let version = self.query_version(spec, &path);
                    (ToolStatus::OnPath, Some(path), version)
                }
                None => (ToolStatus::Missing, None, None),
            },
        }
    }

    /// Status of every registry tool plus every other server / adapter the
    /// language definitions mention, sorted by display name.
    pub fn list(&self, langs: &[LanguageConfig]) -> Vec<ToolInfo> {
        let usage = usages(langs);
        let mut names: Vec<String> = TOOLS.iter().map(|t| t.name.to_string()).collect();
        for name in usage.keys() {
            if !names.contains(name) {
                names.push(name.clone());
            }
        }
        self.statuses(&names, &usage)
    }

    /// [`Self::list`] for `names` only, without probing the other tools. Unknown names are left out.
    pub fn list_named(&self, names: &[String], langs: &[LanguageConfig]) -> Vec<ToolInfo> {
        self.statuses(names, &usages(langs))
    }

    fn statuses(&self, names: &[String], usage: &BTreeMap<String, Usage>) -> Vec<ToolInfo> {
        let next = AtomicUsize::new(0);
        let results: Mutex<Vec<ToolInfo>> = Mutex::new(Vec::with_capacity(names.len()));
        std::thread::scope(|s| {
            for _ in 0..names.len().min(8) {
                s.spawn(|| {
                    loop {
                        let i = next.fetch_add(1, Ordering::Relaxed);
                        let Some(name) = names.get(i) else { break };
                        if let Some(info) = self.info_for(name, usage.get(name)) {
                            results.lock().push(info);
                        }
                    }
                });
            }
        });
        let mut out = results.into_inner();
        out.sort_by_key(|a| a.display_name.to_lowercase());
        out
    }

    pub fn info(&self, name: &str, langs: &[LanguageConfig]) -> IdeResult<ToolInfo> {
        let usage = usages(langs);
        self.info_for(name, usage.get(name)).ok_or_else(|| IdeError::not_found(format!("unknown tool `{name}`")))
    }

    /// Installs (or reinstalls / updates) `name`, streaming output to `emit`.
    /// A second call for a name already installing joins that run: it gets the
    /// same live events and result instead of an "already installing" error,
    /// and cancelling either request cancels the shared run.
    pub fn install(
        &self,
        name: &str,
        langs: &[LanguageConfig],
        cancel: &CancellationToken,
        emit: Emit,
    ) -> IdeResult<ToolInfo> {
        match registry::find(name) {
            Some(spec) => self.for_tool(spec).install_for_runtime(name, langs, cancel, emit),
            None => self.install_for_runtime(name, langs, cancel, emit),
        }
    }

    fn install_for_runtime(
        &self,
        name: &str,
        langs: &[LanguageConfig],
        cancel: &CancellationToken,
        emit: Emit,
    ) -> IdeResult<ToolInfo> {
        let spec = registry::find(name).ok_or_else(|| {
            let hint = usages(langs).get(name).and_then(|u| u.install_hint.clone());
            IdeError::unavailable(match hint {
                Some(h) => format!("{name} cannot be installed automatically. {h}"),
                None => format!("{name} cannot be installed automatically"),
            })
        })?;
        if let Some(reason) = self.unavailable_reason(spec) {
            return Err(IdeError::unavailable(reason));
        }
        if matches!(self.node_download, Some(NodeDownload::Missing | NodeDownload::PackageManager)) {
            return Err(IdeError::missing_tool(node::NAME));
        }
        let install_key = self.install_key(name);
        let slot = match install_slot(&install_key, cancel) {
            Ok(slot) => slot,
            Err(slot) => return join_install(&slot, cancel, emit),
        };
        let _guard = match self.update_guard(name) {
            Ok(guard) => guard,
            Err(error) => {
                release_install_slot(&install_key, &slot);
                slot.finish(Err(error.clone()));
                return Err(error);
            }
        };
        // The install uses the slot's token: every caller's cancel reaches it.
        let cancel = &slot.cancel;
        // Fan the events out to joined callers as well as this request's emit.
        let fan = |e: InstallEvent| {
            emit(e.clone());
            slot.broadcast(e);
        };
        let emit = &fan as Emit;
        let method = self.install_method(spec);
        // An update downloaded ahead (Settings › Updates) is installed from what was downloaded.
        let downloaded = self.downloaded_update(spec, method);
        // Declared outside: the lock is held until the previous copy is back or gone.
        let mut lock = None;
        // Held until the result is read: the next npm rearranges the `node_modules` it is read from.
        // No tool takes both locks, so waiting here cannot deadlock.
        let mut npm_lock = None;
        let mut replacement = None;
        let result = (|| {
            std::fs::create_dir_all(&self.root)?;
            emit(InstallEvent::Line {
                text: format!("Installing {} via {}…", spec.display, self.method_label(method)),
            });
            if owns_folder(method) {
                lock = Some(replace::lock_tool(&self.root, spec.name)?);
                replace::recover(&self.root, spec.name)?;
            }
            if matches!(method, Method::Npm { .. }) {
                npm_lock = Some(self.lock_npm(cancel, emit)?);
            }
            // A release download replaces the folder only once it has the new version.
            if !matches!(method, Method::Release { .. }) {
                self.before_replace(&self.root.join(spec.name));
                if owns_folder(method) {
                    replacement = Some(replace::Replacement::begin(&self.root, spec.name, cancel)?);
                }
            }
            match method {
                Method::Bundled { .. } => {
                    bundled::install(&self.root, spec)?;
                }
                Method::Rustup { component } => {
                    // In the project: the component goes to the toolchain it selects.
                    let mut c = self.command_in_project(self.which("rustup").expect("checked"));
                    c.args(["component", "add", component]);
                    run_streamed(c, cancel, emit)?;
                }
                Method::Npm { packages } => {
                    if let Some(release) = &self.vue_version {
                        let primary = format!("{}@{release}", vue::PACKAGE);
                        let mut packages = packages.to_vec();
                        packages[0] = &primary;
                        self.install_npm(&packages, cancel, emit)?;
                    } else {
                        self.install_npm(packages, cancel, emit)?;
                    }
                }
                Method::Go { module } => self.install_go(spec, module, cancel, emit)?,
                Method::Gem { gem } => self.install_gem(spec, gem, cancel, emit)?,
                Method::GemActive { gem } => self.install_gem_active(gem, cancel, emit)?,
                Method::DotnetTool { package, prerelease, min_sdk } => {
                    let options = DotnetToolOptions { package, prerelease, min_sdk };
                    self.install_dotnet_tool(spec, options, langs, cancel, emit)?
                }
                Method::PipVenv { package } => self.install_venv(spec, package, cancel, emit)?,
                Method::PipUser { package, .. } => self.install_pip_user(package, cancel, emit)?,
                Method::PipTarget { package, module } => {
                    self.install_pip_target(spec, package, module, cancel, emit)?
                }
                Method::Release { source, assets, locate } => match &downloaded {
                    Some(update) => self.install_downloaded_release(spec, update, locate, cancel, emit)?,
                    None => self.install_release(spec, source, assets, locate, cancel, emit)?,
                },
            }
            // The IDE's own copy decides whether the new install is kept: `info` also reflects
            // the path chosen in settings and copies on `PATH`.
            if owns_folder(method) {
                if self.detect(spec).0 != ToolStatus::Installed {
                    return Err(not_found_after_install(spec.commands[0]));
                }
                if let Some(replacement) = replacement.take() {
                    replacement.commit();
                }
            }
            let info = self.info(name, langs)?;
            if info.status == ToolStatus::Missing {
                return Err(not_found_after_install(spec.commands[0]));
            }
            emit(InstallEvent::Line {
                text: format!("{} {} installed", spec.display, info.version.as_deref().unwrap_or(""))
                    .replace("  ", " "),
            });
            Ok(info)
        })();
        // Not committed: there is no complete new copy.
        if let Some(replacement) = replacement {
            match replacement.rollback() {
                Ok(true) => {
                    emit(InstallEvent::Line { text: format!("Kept the previously installed {}", spec.display) })
                }
                Ok(false) => {}
                Err(error) => emit(InstallEvent::Line {
                    text: format!(
                        "The previous {} could not be put back ({}); restarting OpenIDEA tries again",
                        spec.display, error.message
                    ),
                }),
            }
        }
        // Another process holds the tool: nothing ran here, and the update it may be installing stays.
        let locked_out = owns_folder(method) && lock.is_none();
        drop(lock);
        drop(npm_lock);
        // Installed now, or failed from it: a failing download is not tried again at every start.
        // Cancelling keeps it for the next start.
        let failed = result.as_ref().is_err_and(|e| e.kind != ErrorKind::Cancelled);
        if result.is_ok() || (failed && downloaded.is_some() && !locked_out) {
            self.drop_downloaded_update(name);
        }
        release_install_slot(&install_key, &slot);
        slot.finish(result.clone());
        result
    }

    fn npm_manager(&self) -> IdeResult<(PathBuf, bool)> {
        let npm = self.which("npm");
        let pnpm = self.which("pnpm");
        let use_pnpm = self.root.join("pnpm-lock.yaml").exists() && pnpm.is_some() || npm.is_none();
        match (use_pnpm, npm, pnpm) {
            (true, _, Some(p)) => Ok((p, true)),
            (false, Some(n), _) => Ok((n, false)),
            _ => Err(IdeError::unavailable("npm or pnpm is required: install Node.js (https://nodejs.org)")),
        }
    }

    fn ensure_package_json(&self) -> IdeResult<()> {
        let pj = self.root.join("package.json");
        if !pj.exists() {
            std::fs::write(pj, "{\n  \"name\": \"openidea-tools\",\n  \"private\": true\n}\n")?;
        }
        Ok(())
    }

    /// Waits for its turn on the npm prefix: every npm tool shares its `package.json`, lock file
    /// and `node_modules`, and npm does not lock them itself.
    fn lock_npm(&self, cancel: &CancellationToken, emit: Emit) -> IdeResult<replace::ToolLock> {
        let mut waiting = false;
        loop {
            if cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            match replace::lock_tool(&self.root, NPM_LOCK) {
                Err(e) if e.kind == ErrorKind::AlreadyExists => {}
                result => return result,
            }
            if !waiting {
                waiting = true;
                emit(InstallEvent::Line { text: "Waiting for another npm install to finish…".into() });
            }
            std::thread::sleep(Duration::from_millis(200));
        }
    }

    fn install_npm(&self, packages: &[&str], cancel: &CancellationToken, emit: Emit) -> IdeResult<()> {
        let (manager, pnpm) = self.npm_manager()?;
        self.ensure_package_json()?;
        let specs: Vec<String> =
            packages.iter().map(|p| if npm_name(p) == *p { format!("{p}@latest") } else { (*p).to_string() }).collect();
        run_npm_with_public_fallback(
            |extra| {
                let mut c = self.command(&manager);
                if pnpm {
                    c.arg("add").arg("--dir").arg(&self.root).args(extra).args(&specs);
                } else {
                    c.args(["install", "--no-fund", "--no-audit", "--loglevel=http", "--prefix"])
                        .arg(&self.root)
                        .args(extra)
                        .args(&specs);
                }
                c.current_dir(&self.root);
                c
            },
            &specs,
            pnpm,
            !self.downloads.configured_registries_only,
            cancel,
            emit,
        )
        .map(drop)
    }

    fn install_go(&self, spec: &ToolSpec, module: &str, cancel: &CancellationToken, emit: Emit) -> IdeResult<()> {
        let dir = self.root.join(spec.name);
        let bin = dir.join("bin");
        std::fs::create_dir_all(&bin)?;
        let mut c = self.command(self.which("go").expect("checked"));
        c.args(["install", "-v", module]).env("GOBIN", &bin).current_dir(&dir);
        run_streamed(c, cancel, emit)?;
        // Checked before the manifest, which marks the install as complete.
        let exe = self.exe_in(&bin, spec.commands[0]).ok_or_else(|| not_found_after_install(spec.commands[0]))?;
        let version = self.which("go").and_then(|go| {
            let mut c = self.command(go);
            c.args(["version", "-m"]).arg(exe);
            let (_, out) = run_quiet(c, Duration::from_secs(10))?;
            out.lines().find_map(|l| {
                let mut parts = l.split_whitespace();
                (parts.next() == Some("mod"))
                    .then(|| parts.nth(1))
                    .flatten()
                    .map(|v| v.trim_start_matches('v').to_string())
            })
        });
        self.write_manifest(spec.name, &Manifest { version, source: Some(module.to_string()) })
    }

    /// Where the project's Ruby installs gem executables (`Gem.bindir`, `Gem.user_dir`'s `bin`).
    fn gem_bin_dirs(&self) -> Vec<PathBuf> {
        let Some(ruby) = self.which("ruby") else { return Vec::new() };
        let mut c = self.command_in_project(ruby);
        c.args(["-e", ide_core::tool_path::RUBY_GEM_BIN_SCRIPT]);
        match run_quiet(c, Duration::from_secs(10)) {
            Some((true, out)) => ide_core::tool_path::gem_bin_dirs(&out),
            _ => Vec::new(),
        }
    }

    /// An installed gem's executable: on the search path, else in one of the Ruby's gem bin directories.
    fn gem_executable(&self, cmd: &str) -> Option<PathBuf> {
        self.which(cmd).or_else(|| self.gem_bin_dirs().iter().find_map(|d| self.exe_in(d, cmd)))
    }

    /// `gem install` into the active Ruby, then makes version-manager shims see the new executable.
    fn install_gem_active(&self, gem: &str, cancel: &CancellationToken, emit: Emit) -> IdeResult<()> {
        let mut c = self.command_in_project(self.which("gem").expect("checked"));
        c.args(["install", "--no-document", gem]);
        run_streamed(c, cancel, emit)?;
        // mise / asdf / rbenv list executables in shims written at install time; a gem installed
        // afterwards has none until they are regenerated. Best effort: the tool may not be installed.
        for (manager, args) in
            [("mise", &["reshim"][..]), ("asdf", &["reshim", "ruby"][..]), ("rbenv", &["rehash"][..])]
        {
            if let Some(path) = self.which(manager) {
                let mut c = self.command_in_project(path);
                c.args(args);
                let _ = run_quiet(c, Duration::from_secs(30));
            }
        }
        Ok(())
    }

    fn install_gem(&self, spec: &ToolSpec, gem: &str, cancel: &CancellationToken, emit: Emit) -> IdeResult<()> {
        let dir = self.root.join(spec.name);
        let home = dir.join("gems");
        std::fs::create_dir_all(&home)?;
        let mut c = self.command(self.which("gem").expect("checked"));
        c.args(["install", "--no-document", "--install-dir"]).arg(&home).arg("--bindir").arg(home.join("bin")).arg(gem);
        run_streamed(c, cancel, emit)?;
        // RubyGems' stubs only find their gems through GEM_HOME / GEM_PATH.
        let env = [("GEM_HOME", home.as_path()), ("GEM_PATH", home.as_path())];
        for cmd in spec.commands {
            let stub = self
                .exe_in(&home.join("bin"), cmd)
                .ok_or_else(|| IdeError::new(ErrorKind::Io, format!("gem {gem} did not install `{cmd}`")))?;
            archive::env_wrapper(&dir.join("bin"), cmd, &stub, &env)?;
        }
        // `gems/gems/<gem>-<version>/`
        let version = std::fs::read_dir(home.join("gems")).ok().and_then(|entries| {
            entries.flatten().find_map(|e| {
                let name = e.file_name().to_string_lossy().into_owned();
                name.strip_prefix(&format!("{gem}-"))
                    .filter(|v| v.starts_with(|c: char| c.is_ascii_digit()))
                    .map(String::from)
            })
        });
        self.write_manifest(spec.name, &Manifest { version, source: Some(format!("rubygems:{gem}")) })
    }

    fn install_dotnet_tool(
        &self,
        spec: &ToolSpec,
        options: DotnetToolOptions,
        langs: &[LanguageConfig],
        cancel: &CancellationToken,
        emit: Emit,
    ) -> IdeResult<()> {
        let DotnetToolOptions { package, prerelease, .. } = options;
        let dir = self.root.join(spec.name);
        let tool = dir.join("tool");
        std::fs::create_dir_all(&tool)?;
        let dotnet = self.which("dotnet").expect("checked");
        let version = self.dotnet_tool_version(spec, options, langs, &dotnet, cancel, emit)?;
        let mut c = self.command(&dotnet);
        c.args(["tool", "install", package, "--tool-path"]).arg(&tool);
        // Machines with only an offline source (Visual Studio's NuGetPackages) have no nuget.org.
        // It is added next to the configured sources, and a machine that can't reach it still
        // installs from them; "configured registries only" leaves the sources alone.
        if !self.downloads.configured_registries_only {
            c.args(["--add-source", dotnet::NUGET_ORG_SOURCE, "--ignore-failed-sources"]);
        }
        c.args(["--verbosity", "normal"]);
        match &version {
            Some(version) => {
                c.args(["--version", version]);
            }
            None if prerelease => {
                c.arg("--prerelease");
            }
            None => {}
        }
        run_streamed_picking(c, cancel, emit, dotnet::nuget_errors)?;
        // `Package Id      Version      Commands` table.
        let mut c = self.command(&dotnet);
        c.args(["tool", "list", "--tool-path"]).arg(&tool);
        let version = run_quiet(c, Duration::from_secs(20)).and_then(|(_, out)| {
            out.lines().find_map(|l| {
                let mut cols = l.split_whitespace();
                cols.next().filter(|id| id.eq_ignore_ascii_case(package))?;
                cols.next().map(String::from)
            })
        });
        // The tool's apphost looks for .NET in the default location only; a
        // Homebrew / user-local SDK must be named through DOTNET_ROOT.
        let root = self.dotnet_root(&dotnet);
        for cmd in spec.commands {
            let exe = self
                .exe_in(&tool, cmd)
                .ok_or_else(|| IdeError::new(ErrorKind::Io, format!("{package} did not install `{cmd}`")))?;
            let short = if self.platform.os == Os::Windows { dotnet::move_out_of_store(&dir, cmd) } else { None };
            let exe = short.unwrap_or(exe);
            match &root {
                Some(root) => archive::env_wrapper(&dir.join("bin"), cmd, &exe, &[("DOTNET_ROOT", root)])?,
                None => archive::link_executable(&dir.join("bin"), cmd, &exe)?,
            };
        }
        self.write_manifest(spec.name, &Manifest { version, source: Some(format!("nuget:{package}")) })
    }

    /// The `--version` to install `package` with: `None` for the latest, or the newest version
    /// the installed SDK supports. Fails when there is no SDK, it is older than `min_sdk`, or no
    /// version runs on it.
    fn dotnet_tool_version(
        &self,
        spec: &ToolSpec,
        options: DotnetToolOptions,
        langs: &[LanguageConfig],
        dotnet: &Path,
        cancel: &CancellationToken,
        emit: Emit,
    ) -> IdeResult<Option<String>> {
        let mut c = self.command(dotnet);
        c.arg("--list-sdks");
        let DotnetToolOptions { package, prerelease, min_sdk } = options;
        let Some((true, out)) = run_quiet(c, Duration::from_secs(20)) else { return Ok(None) };
        let Some(sdk) = dotnet::newest_sdk(&out) else {
            return Err(IdeError::unavailable(format!(
                "{} needs the .NET SDK, but `dotnet --list-sdks` lists none. Install it from {}",
                spec.display,
                dotnet::SDK_DOWNLOAD_URL
            )));
        };
        if sdk.major < min_sdk {
            // An alternative server for the same files that this SDK can install.
            let instead = usages(langs)
                .get(spec.name)
                .into_iter()
                .flat_map(|u| u.alternatives.iter())
                .filter(|name| *name != spec.name)
                .filter_map(|name| registry::find(name))
                .find(|alt| matches!(alt.method, Method::DotnetTool { min_sdk, .. } if min_sdk <= sdk.major))
                .map(|alt| format!(", or install {}, which runs on it", alt.display))
                .unwrap_or_default();
            return Err(IdeError::unavailable(format!(
                "{} needs the .NET {min_sdk} SDK or newer; found {}. Install it from {}{instead}",
                spec.display,
                sdk.version,
                dotnet::SDK_DOWNLOAD_URL
            )));
        }
        // nuget.org's version index used below lists SemVer 1 versions only, which leaves out
        // most prereleases: let `--prerelease` pick the newest one.
        if prerelease {
            return Ok(None);
        }
        let pick = self
            .http()
            .and_then(|http| dotnet::pick_tool_version(package, sdk.major, |url| http.get_text(url, cancel)));
        match pick {
            Ok(dotnet::ToolPick::Latest) => Ok(None),
            Ok(dotnet::ToolPick::Older { version, latest, needs }) => {
                emit(InstallEvent::Line {
                    text: format!(
                        "{package} {latest} needs the .NET {needs} SDK, found {}; installing {version}, the newest version that runs on it",
                        sdk.version
                    ),
                });
                Ok(Some(version))
            }
            Ok(dotnet::ToolPick::Incompatible { latest, needs }) => Err(IdeError::unavailable(format!(
                "{} {latest} requires the .NET {needs} SDK; found {}. Install it from {}",
                spec.display,
                sdk.version,
                dotnet::SDK_DOWNLOAD_URL
            ))),
            Err(e) if e.kind == ErrorKind::Cancelled => Err(e),
            Err(e) => {
                emit(InstallEvent::Line {
                    text: format!(
                        "Could not check which {package} version runs on .NET {}: {}",
                        sdk.version, e.message
                    ),
                });
                Ok(None)
            }
        }
    }

    /// The .NET install `dotnet` runs from: `Microsoft.NETCore.App 9.0.1 [<root>/shared/Microsoft.NETCore.App]`.
    fn dotnet_root(&self, dotnet: &Path) -> Option<PathBuf> {
        let mut c = self.command(dotnet);
        c.arg("--list-runtimes");
        let (_, out) = run_quiet(c, Duration::from_secs(20))?;
        let line = out.lines().find(|l| l.starts_with("Microsoft.NETCore.App "))?;
        let shared = line.rsplit_once('[')?.1.trim_end().strip_suffix(']')?;
        Path::new(shared).parent()?.parent().map(Path::to_path_buf)
    }

    fn install_venv(&self, spec: &ToolSpec, package: &str, cancel: &CancellationToken, emit: Emit) -> IdeResult<()> {
        let dir = self.root.join(spec.name);
        std::fs::create_dir_all(&dir)?;
        let venv = dir.join("venv");
        let python = venv.join(if self.platform.os == Os::Windows { "Scripts/python.exe" } else { "bin/python" });
        if let Some(uv) = self.which("uv") {
            let mut c = self.command(&uv);
            c.arg("venv").arg(&venv);
            if let Some(python) = self.runtime_commands.get("python") {
                c.arg("--python").arg(python);
            }
            run_streamed(c, cancel, emit)?;
            let mut c = self.command(&uv);
            c.args(["pip", "install", "--python"]).arg(&python).arg(package);
            run_streamed(c, cancel, emit)?;
        } else {
            let mut c = self.python_command(self.python().expect("checked"));
            c.args(["-m", "venv"]).arg(&venv);
            run_streamed(c, cancel, emit)?;
            let mut c = self.python_command(&python);
            c.args(["-m", "pip", "install", "--upgrade", "--disable-pip-version-check", package]);
            run_streamed(c, cancel, emit)?;
        }
        let exe = self
            .exe_in(&venv.join(if self.platform.os == Os::Windows { "Scripts" } else { "bin" }), spec.commands[0])
            .ok_or_else(|| not_found_after_install(spec.commands[0]))?;
        let version = self.query_version(spec, &exe);
        self.write_manifest(spec.name, &Manifest { version, source: Some(format!("pypi:{package}")) })
    }

    fn install_pip_user(&self, package: &str, cancel: &CancellationToken, emit: Emit) -> IdeResult<()> {
        let python = self.python().expect("checked");
        let pip = |extra: &[&str]| {
            let mut c = self.python_command(&python);
            c.args(["-m", "pip", "install", "--user", "--upgrade", "--disable-pip-version-check"])
                .args(extra)
                .arg(package);
            run_collect(c, cancel, emit)
        };
        let (ok, out, status) = pip(&[])?;
        if ok {
            return Ok(());
        }
        if out.contains("externally-managed-environment") {
            emit(InstallEvent::Line {
                text: "This Python is externally managed; installing into the user site with --break-system-packages"
                    .into(),
            });
            let (ok, _, status) = pip(&["--break-system-packages"])?;
            if ok {
                return Ok(());
            }
            return Err(IdeError::new(ErrorKind::Io, format!("pip install {package} failed ({status})")));
        }
        Err(IdeError::new(ErrorKind::Io, format!("pip install {package} failed ({status})")))
    }

    /// A command running pip, before its arguments. The interpreter's own pip when it has one;
    /// a virtualenv made by uv has none, so then pip through `uv tool run`, or another Python
    /// on `PATH` that has it.
    fn pip_command(&self, python: PathBuf, emit: Emit) -> Command {
        let has_pip = |python: &Path| {
            let mut c = self.python_command(python);
            c.args(["-m", "pip", "--version"]);
            run_quiet(c, Duration::from_secs(20)).is_some_and(|(ok, _)| ok)
        };
        let module = |python: &Path| {
            let mut c = self.python_command(python);
            c.args(["-m", "pip"]);
            c
        };
        if has_pip(&python) {
            return module(&python);
        }
        let note = format!("{} has no pip", python.display());
        if let Some(uv) = self.which("uv") {
            emit(InstallEvent::Line { text: format!("{note}; running pip with uv") });
            // pip runs in uv's own Python: the same private working directory applies.
            let mut c = self.python_command(uv);
            c.args(["tool", "run", "pip"]);
            return c;
        }
        let other = ["python3", "python"]
            .into_iter()
            .filter_map(|name| ide_core::tool_path::find_command(name, &self.system_path, &self.root))
            .find(|p| *p != python && has_pip(p));
        if let Some(other) = other {
            emit(InstallEvent::Line { text: format!("{note}; using {}", other.display()) });
            return module(&other);
        }
        module(&python)
    }

    /// The universal (`py3-none-any`) wheel, so the copy works with every interpreter
    /// version a project selects, not just the one that installed it.
    fn install_pip_target(
        &self,
        spec: &ToolSpec,
        package: &str,
        module: &str,
        cancel: &CancellationToken,
        emit: Emit,
    ) -> IdeResult<()> {
        let lib = python_lib_dir(&self.root, spec.name);
        std::fs::create_dir_all(&lib)?;
        let mut c = self.pip_command(self.python().expect("checked"), emit);
        c.args(["install", "--disable-pip-version-check", "--no-deps", "--upgrade", "--target"])
            .arg(&lib)
            .args(["--only-binary=:all:", "--platform", "any", "--implementation", "py"])
            .arg(package);
        run_streamed(c, cancel, emit)?;
        if !lib.join(module).join("__init__.py").is_file() {
            return Err(not_found_after_install(module));
        }
        let version = std::fs::read_dir(&lib).ok().and_then(|entries| {
            entries.flatten().find_map(|e| {
                let name = e.file_name().to_string_lossy().into_owned();
                let rest = name.strip_suffix(".dist-info")?.strip_prefix(package)?.strip_prefix('-')?;
                Some(rest.to_owned())
            })
        });
        self.write_manifest(spec.name, &Manifest { version, source: Some(format!("pypi:{package}")) })
    }

    fn resolve_release(
        &self,
        http: &Http,
        source: ReleaseSource,
        assets: &[platform::AssetRule],
        cancel: &CancellationToken,
    ) -> IdeResult<sources::Download> {
        match source {
            ReleaseSource::Node => {
                Ok(node::download(self.platform, std::env::var("NODEJS_ORG_MIRROR").ok().as_deref()))
            }
            ReleaseSource::Fixed { version, url, sha256 } => Ok(sources::Download {
                version: version.into(),
                name: url.rsplit('/').next().unwrap_or("download").into(),
                url: url.into(),
                size: None,
                sha256: Some(sha256.into()),
                checksum_url: None,
            }),
            ReleaseSource::GitHub { repo } => self.resolve_github_release(http, repo, None, assets, cancel),
            ReleaseSource::GitHubTag { repo, tag } => {
                self.resolve_github_release(http, repo, Some(tag), assets, cancel)
            }
            ReleaseSource::HashiCorp { product } => {
                let json = http.get_text(&sources::hashicorp_latest_url(product), cancel)?;
                sources::hashicorp_pick(&json, assets, self.platform)
            }
            ReleaseSource::EclipseJdtls => {
                let index = http.get_text(sources::JDTLS_MILESTONES, cancel)?;
                let version = sources::jdtls_latest_milestone(&index)
                    .ok_or_else(|| IdeError::new(ErrorKind::Protocol, "no JDT LS milestone found"))?;
                let latest = http.get_text(&format!("{}{version}/latest.txt", sources::JDTLS_MILESTONES), cancel)?;
                sources::jdtls_download(&version, &latest)
            }
            ReleaseSource::OpenVsx { namespace, extension } => {
                let json = http.get_text(&sources::openvsx_latest_url(namespace, extension), cancel)?;
                let json = match sources::openvsx_platform_url(&json, assets, self.platform)? {
                    Some(url) => http.get_text(&url, cancel)?,
                    None => json,
                };
                sources::openvsx_pick(&json, assets, self.platform)
            }
            ReleaseSource::MavenCentral { group, artifact } => {
                if self.downloads.configured_registries_only {
                    return Err(IdeError::unavailable(format!(
                        "{group}:{artifact} is downloaded from Maven Central, and Settings › Tools › Download Mirrors \
                         allows only the configured package registries"
                    )));
                }
                let xml = http.get_text(&sources::maven_metadata_url(group, artifact), cancel)?;
                sources::maven_pick(group, artifact, &xml)
            }
        }
    }

    fn resolve_github_release(
        &self,
        http: &Http,
        repo: &str,
        tag: Option<&str>,
        assets: &[platform::AssetRule],
        cancel: &CancellationToken,
    ) -> IdeResult<sources::Download> {
        let api_url = tag.map_or_else(|| sources::github_latest_url(repo), |tag| sources::github_tag_url(repo, tag));
        match http.get_text(&api_url, cancel) {
            Ok(json) => sources::github_pick(&json, assets, self.platform),
            Err(e) if e.kind == ErrorKind::Cancelled => Err(e),
            // Shared IP addresses can run out of unauthenticated API requests (403/429).
            Err(api) => self.resolve_github_web(http, repo, tag, assets, cancel).map_err(|web| {
                if web.kind == ErrorKind::Cancelled {
                    return web;
                }
                let page = tag.map_or_else(|| sources::github_latest_page(repo), |tag| sources::github_tag_page(repo, tag));
                tracing::warn!("GitHub release lookup for {repo} failed: {api}; web pages: {web}");
                IdeError::new(
                    api.kind,
                    format!(
                        "{}\nDownload it from {page} and set its Path in Settings › Languages & Frameworks › Language Servers.",
                        api.message
                    ),
                )
            }),
        }
    }

    /// Resolve a GitHub release from its web pages when the API is unavailable.
    fn resolve_github_web(
        &self,
        http: &Http,
        repo: &str,
        tag: Option<&str>,
        assets: &[platform::AssetRule],
        cancel: &CancellationToken,
    ) -> IdeResult<sources::Download> {
        let tag = match tag {
            Some(tag) => tag.to_owned(),
            None => {
                let page = http.effective_url(&sources::github_latest_page(repo), cancel)?;
                sources::github_tag_from_url(&page)
                    .ok_or_else(|| IdeError::unavailable(format!("{repo} has no published release")))?
            }
        };
        let list = http.get_text(&sources::github_assets_page(repo, &tag), cancel)?;
        match sources::github_pick_web(repo, &tag, &list, None, assets, self.platform) {
            Err(e) if e.kind == ErrorKind::Unavailable => {
                let notes = http.get_text(&sources::github_tag_page(repo, &tag), cancel)?;
                sources::github_pick_web(repo, &tag, &list, Some(&notes), assets, self.platform)
            }
            result => result,
        }
    }

    fn install_release(
        &self,
        spec: &ToolSpec,
        source: ReleaseSource,
        assets: &[platform::AssetRule],
        locate: &[&str],
        cancel: &CancellationToken,
        emit: Emit,
    ) -> IdeResult<()> {
        let http = self.http()?;
        let message = match source {
            ReleaseSource::GitHubTag { tag, .. } => format!("Resolving release {tag}…"),
            _ => "Resolving the latest release…".into(),
        };
        emit(InstallEvent::Line { text: message });
        let dl = self.resolve_release(&http, source, assets, cancel)?;
        emit(InstallEvent::Line { text: format!("Downloading {} ({})", dl.name, dl.url) });
        let staging = self.root.join(format!(".staging-{}", spec.name));
        let _ = std::fs::remove_dir_all(&staging);
        std::fs::create_dir_all(&staging)?;
        let result = self.download_and_unpack(spec, &http, &dl, locate, &staging, cancel, emit);
        let _ = std::fs::remove_dir_all(&staging);
        result
    }

    #[allow(clippy::too_many_arguments)]
    fn download_and_unpack(
        &self,
        spec: &ToolSpec,
        http: &Http,
        dl: &sources::Download,
        locate: &[&str],
        staging: &Path,
        cancel: &CancellationToken,
        emit: Emit,
    ) -> IdeResult<()> {
        let archive = self.fetch_archive(http, dl, staging, cancel, emit)?;
        self.unpack_release(spec, dl, &archive, locate, staging, cancel, emit)
    }

    /// [`fetch_verified`], continuing a download of the same file that the network cut off.
    fn fetch_archive(
        &self,
        http: &Http,
        dl: &sources::Download,
        staging: &Path,
        cancel: &CancellationToken,
        emit: Emit,
    ) -> IdeResult<PathBuf> {
        let partials = partial::dir(&self.root);
        let result = fetch_continuing(Some(&partials), &self.downloads, http, dl, staging, cancel, emit);
        // Done or cancelled: whatever its other sources left is of no more use.
        if result.as_ref().err().is_none_or(|e| e.kind == ErrorKind::Cancelled) {
            for source in mirror::candidates(&dl.url, &self.downloads) {
                partial::forget(&partials, &source.url);
            }
        }
        result
    }

    /// Puts the release `archive` (downloaded into `staging`) in place of the installed tool.
    #[allow(clippy::too_many_arguments)]
    fn unpack_release(
        &self,
        spec: &ToolSpec,
        dl: &sources::Download,
        archive: &Path,
        locate: &[&str],
        staging: &Path,
        cancel: &CancellationToken,
        emit: Emit,
    ) -> IdeResult<()> {
        emit(InstallEvent::Line { text: "Extracting…".into() });
        let pkg = staging.join("pkg");
        let kind = archive::ArchiveKind::from_name(&dl.name);
        let main = spec.commands[0];
        // A PHP archive keeps its name and runs through `php` (Windows can't launch it itself).
        let phar = dl.name.ends_with(".phar");
        let exe_name = if phar { format!("{main}.phar") } else { self.platform.exe(main) };
        match kind {
            archive::ArchiveKind::Gz | archive::ArchiveKind::Raw => {
                archive::extract(archive, kind, &pkg.join("bin"), &exe_name, cancel)?
            }
            _ => archive::extract(archive, kind, &pkg, &exe_name, cancel)?,
        }
        // Keep the full Node distribution together. Its npm uses paths relative to node.
        clear_quarantine(&pkg);
        let pkg = if spec.name == node::NAME { node::staged(&pkg, dl, self.platform)? } else { pkg };
        let names: Vec<String> = locate
            .iter()
            .flat_map(|n| {
                if self.platform.os == Os::Windows && !n.contains('.') {
                    vec![format!("{n}.exe"), format!("{n}.cmd"), format!("{n}.bat")]
                } else {
                    vec![n.to_string()]
                }
            })
            .collect();
        let found = archive::locate(&pkg, &names)
            .ok_or_else(|| IdeError::new(ErrorKind::Io, format!("`{main}` was not found in {}", dl.name)))?;
        let rel = found.strip_prefix(&pkg).expect("inside pkg").to_path_buf();
        let final_dir = self.root.join(spec.name);
        // The previous install is removed in the background once replaced: deleting a large
        // tool takes a while, and there is nothing left to cancel by then.
        let previous = replace::previous_dir(&self.root, spec.name);
        let _ = std::fs::remove_dir_all(&previous);
        self.before_replace(&final_dir);
        put_in_place(&pkg, &final_dir, &previous, cancel)?;
        replace::discard(&self.root, &previous);
        let target = final_dir.join(&rel);
        let bin = managed_bin_dir(&self.root, spec, self.platform).expect("release bin directory");
        if is_bundle(main) {
            // A plugin jar loaded by another tool: a stable name, no launcher script.
            std::fs::create_dir_all(&bin)?;
            if target != bin.join(main) {
                std::fs::copy(&target, bin.join(main))?;
            }
        } else {
            archive::make_executable(&target)?;
            if self.exe_in(&bin, main).as_deref() != Some(target.as_path()) {
                if spec.name == "unity-debug" && cfg!(unix) {
                    archive::link_executable_with_runtime(&bin, main, &target, Some("mono"))?;
                } else if phar {
                    archive::link_executable_with_runtime(&bin, main, &target, Some("php"))?;
                } else {
                    archive::link_executable(&bin, main, &target)?;
                }
            }
        }
        self.write_manifest(spec.name, &Manifest { version: Some(dl.version.clone()), source: Some(dl.url.clone()) })
    }

    /// Newer versions of the tools the IDE installed into its tools folder, for the install
    /// sources that can be asked: release downloads (GitHub, Open VSX, Maven Central, …) and
    /// npm packages. A tool whose lookup fails (offline, rate limited) is left out.
    pub fn updates(&self, cancel: &CancellationToken) -> IdeResult<Vec<ToolUpdate>> {
        let installed: Vec<(&ToolSpec, Method, String)> = TOOLS
            .iter()
            .filter_map(|spec| {
                // Alternate Vue releases are version constraints, like pinned npm packages.
                if spec.name == vue::SERVER && self.vue_release() != "latest" {
                    return None;
                }
                let method = self.install_method(spec);
                Some((spec, method, self.installed_version(spec, method)?))
            })
            .collect();
        let started = Instant::now();
        let npm_slots = [const { Mutex::new(()) }; NPM_LOOKUPS];
        let (npm_turn, npm_answered) = (AtomicUsize::new(0), AtomicBool::new(false));
        let latest_version = |method: Method| {
            let tools = self.for_method(method, false);
            if !matches!(method, Method::Npm { .. }) {
                return tools.latest_version(method, cancel);
            }
            let _slot = npm_slots[npm_turn.fetch_add(1, Ordering::Relaxed) % NPM_LOOKUPS].lock();
            if cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            // Offline, every lookup runs into the timeout: the ones still waiting would add it up.
            if !npm_answered.load(Ordering::Relaxed) && started.elapsed() >= self.npm_view_timeout {
                return Err(IdeError::unavailable("npm answered no lookup in time"));
            }
            let latest = tools.latest_version(method, cancel);
            npm_answered.fetch_or(latest.is_ok(), Ordering::Relaxed);
            latest
        };
        let latest_version = &latest_version;
        let lookups: Vec<IdeResult<Option<ToolUpdate>>> = std::thread::scope(|scope| {
            let lookups: Vec<_> = installed
                .iter()
                .map(|(spec, method, current)| {
                    scope.spawn(move || match latest_version(*method) {
                        Ok(Some(latest)) if ide_core::updates::is_newer(&latest, current) => {
                            Ok(Some(ToolUpdate { name: spec.name.into(), current: current.clone(), latest }))
                        }
                        Ok(_) => Ok(None),
                        Err(e) => {
                            tracing::info!("update check for {}: {}", spec.name, e.message);
                            Err(e)
                        }
                    })
                })
                .collect();
            lookups.into_iter().filter_map(|lookup| lookup.join().ok()).collect()
        });
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        // Not one lookup answered (offline): a failure, so the caller looks again later instead
        // of taking "no updates" for the day.
        if !lookups.is_empty() && lookups.iter().all(Result::is_err) {
            let reason = lookups.into_iter().find_map(Result::err).map(|e| e.message).unwrap_or_default();
            return Err(IdeError::unavailable(format!("no update source could be reached ({reason})")));
        }
        let updates = lookups.into_iter().filter_map(|lookup| lookup.ok().flatten()).collect();
        Ok(updates)
    }

    /// The version of `spec` in the IDE's tools folder, when `method` (how it was installed)
    /// can tell the latest one.
    fn installed_version(&self, spec: &ToolSpec, method: Method) -> Option<String> {
        match method {
            Method::Release { .. } => {
                managed_bin_dir(&self.root, spec, self.platform).and_then(|dir| self.exe_in(&dir, spec.commands[0]))?;
                self.manifest(spec.name)?.version
            }
            // A pinned package (`typescript@6`) stays on its major version.
            Method::Npm { packages } if npm_name(packages[0]) == packages[0] => self.npm_package_version(packages[0]),
            _ => None,
        }
    }

    /// The version installing with `method` would get now.
    fn latest_version(&self, method: Method, cancel: &CancellationToken) -> IdeResult<Option<String>> {
        match method {
            Method::Release { source, assets, .. } => {
                let http = self.http()?;
                Ok(Some(self.resolve_release(&http, source, assets, cancel)?.version))
            }
            Method::Npm { packages } => {
                let (manager, pnpm) = self.npm_manager()?;
                let view = |extra: &[String]| {
                    let mut c = self.command(&manager);
                    c.args(["view", packages[0], "version"]).args(extra).current_dir(&self.root);
                    run_quiet(c, self.npm_view_timeout)
                };
                // The registry the user's npm configuration names (a mirror, a proxy). A cold npm
                // on a slow registry takes several seconds per package, more when run side by side.
                let out = match view(&[]) {
                    Some((true, out)) => Some(out),
                    Some((false, out)) if !self.downloads.configured_registries_only && is_npm_registry_miss(&out) => {
                        let extra = npm_public_registry_args([packages[0]], pnpm);
                        view(&extra).and_then(|(ok, retry)| ok.then_some(retry))
                    }
                    _ => None,
                };
                match out {
                    Some(out) => Ok(npm_view_version(&out)),
                    None => Err(IdeError::unavailable(format!(
                        "cannot look up the latest {} with npm (it uses the registry of the npm configuration: `npm config get registry`)",
                        packages[0]
                    ))),
                }
            }
            _ => Ok(None),
        }
    }

    /// Removes a tool the IDE installed.
    pub fn uninstall(&self, name: &str, langs: &[LanguageConfig]) -> IdeResult<ToolInfo> {
        match registry::find(name) {
            Some(spec) => self.for_operation(spec, false).uninstall_for_runtime(name, langs),
            None => self.uninstall_for_runtime(name, langs),
        }
    }

    fn uninstall_for_runtime(&self, name: &str, langs: &[LanguageConfig]) -> IdeResult<ToolInfo> {
        let spec = registry::find(name).ok_or_else(|| IdeError::not_found(format!("unknown tool `{name}`")))?;
        // Uninstalling mid-install would tear down the directory under the running installer.
        let install_key = self.install_key(name);
        if INSTALLING.lock().as_ref().is_some_and(|m| m.contains_key(&install_key)) {
            return Err(IdeError::new(ErrorKind::AlreadyExists, format!("{name} is already being installed")));
        }
        let _guard = self.update_guard(name)?;
        let method = self.install_method(spec);
        let _lock = if owns_folder(method) {
            let lock = replace::lock_tool(&self.root, spec.name)?;
            // Otherwise the next start would bring back a tool the user removed.
            replace::recover(&self.root, spec.name)?;
            Some(lock)
        } else {
            None
        };
        let cancel = CancellationToken::new();
        let quiet = |_: InstallEvent| {};
        match method {
            // App-owned resources remain available for every project/window.
            Method::Bundled { .. } => {}
            Method::Rustup { component } => {
                let rustup = self.which("rustup").ok_or_else(|| IdeError::unavailable("rustup not found"))?;
                let mut c = self.command_in_project(rustup);
                c.args(["component", "remove", component]);
                run_streamed(c, &cancel, &quiet)?;
            }
            Method::PipUser { package, .. } => {
                let python = self.python().ok_or_else(|| IdeError::unavailable("python3 not found"))?;
                let pip = |extra: &[&str]| {
                    let mut c = self.python_command(&python);
                    c.args(["-m", "pip", "uninstall", "-y", "--disable-pip-version-check"]).args(extra).arg(package);
                    run_collect(c, &cancel, &quiet)
                };
                let (ok, out, status) = pip(&[])?;
                if !ok {
                    let retried =
                        out.contains("externally-managed-environment") && pip(&["--break-system-packages"])?.0;
                    if !retried {
                        return Err(IdeError::new(ErrorKind::Io, format!("pip uninstall {package} failed ({status})")));
                    }
                }
            }
            Method::Npm { packages } => {
                if self.root.join("node_modules").exists() {
                    // No waiting: a removal has neither a Cancel button nor a log to say why it hangs.
                    let _npm = replace::lock_tool(&self.root, NPM_LOCK).map_err(|e| {
                        IdeError::new(
                            e.kind,
                            "another npm tool is being installed or removed; try again when it finishes",
                        )
                    })?;
                    // Shared dependencies (`typescript`) stay while another installed tool needs them.
                    let packages: Vec<&str> = packages
                        .iter()
                        .enumerate()
                        .filter(|(i, p)| *i == 0 || !self.npm_dependency_in_use(spec.name, npm_name(p)))
                        .map(|(_, p)| npm_name(p))
                        .collect();
                    let (manager, pnpm) = self.npm_manager().map_err(|_| {
                        IdeError::unavailable(
                            "To remove this tool, reinstall Node.js (IDE tools) or install npm or pnpm.",
                        )
                    })?;
                    let mut c = self.command(manager);
                    if pnpm {
                        c.arg("remove").arg("--dir").arg(&self.root).args(&packages);
                    } else {
                        c.args(["uninstall", "--no-fund", "--no-audit", "--prefix"]).arg(&self.root).args(&packages);
                    }
                    c.current_dir(&self.root);
                    run_streamed(c, &cancel, &quiet)?;
                }
            }
            Method::GemActive { gem } => {
                if let Some(gem_cmd) = self.which("gem") {
                    let mut c = self.command_in_project(&gem_cmd);
                    c.args(["uninstall", "--all", "--executables", "--ignore-dependencies", gem]);
                    run_streamed(c, &cancel, &quiet)?;
                }
                // A copy an older version installed under the tools directory.
                let dir = self.root.join(spec.name);
                if dir.exists() {
                    std::fs::remove_dir_all(&dir)?;
                }
            }
            Method::Go { .. }
            | Method::Gem { .. }
            | Method::DotnetTool { .. }
            | Method::PipVenv { .. }
            | Method::PipTarget { .. }
            | Method::Release { .. } => {
                let dir = self.root.join(spec.name);
                if dir.exists() {
                    if spec.name == node::NAME {
                        self.before_replace(&dir);
                    }
                    std::fs::remove_dir_all(&dir)?;
                }
                // Still there only when `recover` could not rename it away.
                let previous = replace::previous_dir(&self.root, spec.name);
                if previous.exists() {
                    std::fs::remove_dir_all(&previous)?;
                }
            }
        }
        self.info(name, langs)
    }
}

/// Downloads `dl` from the best source that answers (Tools › Download sources) and checks its
/// SHA-256 when one is published; returns the downloaded file.
///
/// A mirror may only deliver bytes that can be checked: when neither the release nor its
/// checksum file gives a hash, an archive from a mirror is discarded and the official host is
/// tried, because a third party must not be the only word on what gets installed.
pub fn fetch_verified(
    downloads: &ToolDownloadSettings,
    http: &Http,
    dl: &sources::Download,
    staging: &Path,
    cancel: &CancellationToken,
    emit: Emit,
) -> IdeResult<PathBuf> {
    fetch_continuing(None, downloads, http, dl, staging, cancel, emit)
}

/// [`fetch_verified`], keeping in `partials` what each source delivered before the network failed
/// and continuing from it the next time. Only with a published SHA-256: nothing else tells whether
/// the two parts belong together.
fn fetch_continuing(
    partials: Option<&Path>,
    downloads: &ToolDownloadSettings,
    http: &Http,
    dl: &sources::Download,
    staging: &Path,
    cancel: &CancellationToken,
    emit: Emit,
) -> IdeResult<PathBuf> {
    let archive = staging.join("download");
    let candidates = mirror::candidates(&dl.url, downloads);
    let expected = expected_sha256(http, dl, cancel)?;
    let partials = partials.filter(|_| expected.is_some());
    let mut failures: Vec<String> = Vec::new();
    for (index, candidate) in candidates.iter().enumerate() {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        // Bytes a failed source left behind must not be resumed or mistaken for this one's.
        if index > 0 {
            let _ = std::fs::remove_file(&archive);
        }
        // Only worth saying when there is a choice of source: with one candidate the line
        // would just repeat the download message that follows.
        if candidates.len() > 1 {
            emit(InstallEvent::Line {
                text: format!("Trying {} ({} of {})…", candidate.describe(), index + 1, candidates.len()),
            });
        }
        let continued = partials.is_some_and(|dir| partial::take(dir, &candidate.url, &archive));
        let mut attempt = http.download(&candidate.url, &archive, dl.size, cancel, emit);
        // The kept part was damaged, or the file behind the URL changed: once more, from zero.
        if continued && attempt.is_ok() && Some(sources::sha256_file(&archive)?) != expected {
            attempt = http.download(&candidate.url, &archive, dl.size, cancel, emit);
        }
        if let Some(dir) = partials
            && attempt.is_err()
            && !cancel.is_cancelled()
        {
            partial::keep(dir, &candidate.url, &archive);
        }
        if let Some(mirror) = &candidate.mirror
            && attempt.as_ref().err().is_none_or(|e| e.kind != ErrorKind::Cancelled)
        {
            mirror::report(mirror, attempt.is_ok());
        }
        match attempt {
            Ok(()) => match check_sha256(&archive, dl, expected.as_deref(), candidate.mirror.is_some(), emit) {
                Ok(()) => {
                    if cancel.is_cancelled() {
                        return Err(IdeError::cancelled());
                    }
                    return Ok(archive);
                }
                // A mismatch from a mirror is that mirror's failure: the official host below
                // still gets its chance. From the official host it is the download's failure.
                Err(e) if candidate.mirror.is_some() => {
                    failures.push(format!("{}: {}", candidate.describe(), e.message))
                }
                Err(e) => return Err(e),
            },
            // Cancelling stops the install: the remaining sources are not tried.
            Err(e) if e.kind == ErrorKind::Cancelled => return Err(e),
            Err(e) => failures.push(format!("{}: {}", candidate.describe(), e.message)),
        }
    }
    Err(IdeError::new(ErrorKind::Io, format!("could not download {} ({})", dl.name, failures.join("; "))))
}

/// The SHA-256 `dl` must match, when one is published.
///
/// The checksum file is read from its official URL, never through the mirror: otherwise a
/// mirror could vouch for bytes it chose itself.
fn expected_sha256(http: &Http, dl: &sources::Download, cancel: &CancellationToken) -> IdeResult<Option<String>> {
    match (&dl.sha256, &dl.checksum_url) {
        (Some(h), _) => Ok(Some(h.clone())),
        (None, Some(url)) => sources::parse_checksum(&http.get_text(url, cancel)?, &dl.name)
            .map(Some)
            .ok_or_else(|| IdeError::unavailable(format!("no SHA-256 for {} at {url}", dl.name))),
        (None, None) => Ok(None),
    }
}

/// Checks `archive` against `expected`, if any. `via_mirror` refuses an archive nothing can
/// vouch for rather than installing unverifiable bytes from a third party.
fn check_sha256(
    archive: &Path,
    dl: &sources::Download,
    expected: Option<&str>,
    via_mirror: bool,
    emit: Emit,
) -> IdeResult<()> {
    let Some(expected) = expected else {
        if via_mirror {
            return Err(IdeError::new(
                ErrorKind::Io,
                format!("{} has no published checksum, so the mirror's copy is not trusted", dl.name),
            ));
        }
        emit(InstallEvent::Line { text: "No checksum published; skipping verification".into() });
        return Ok(());
    };
    let actual = sources::sha256_file(archive)?;
    if actual != expected {
        return Err(IdeError::new(
            ErrorKind::Io,
            format!("checksum mismatch for {}: expected {expected}, got {actual}", dl.name),
        ));
    }
    emit(InstallEvent::Line { text: "Checksum verified (SHA-256)".into() });
    Ok(())
}

/// Removes the quarantine flag archives may carry, so macOS runs what was unpacked.
/// Moves the unpacked `pkg` to `dest`, moving a previous install aside to `aside`.
/// Cancelling stops it until then: the last point where the previous install is untouched.
fn put_in_place(pkg: &Path, dest: &Path, aside: &Path, cancel: &CancellationToken) -> IdeResult<()> {
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    let replaced = dest.exists();
    if replaced {
        move_aside(dest, aside, cancel)?;
    }
    if let Err(e) = std::fs::rename(pkg, dest) {
        if replaced {
            let _ = std::fs::rename(aside, dest);
        }
        return Err(e.into());
    }
    Ok(())
}

/// Renames an installed tool's folder out of the way.
fn move_aside(dest: &Path, aside: &Path, cancel: &CancellationToken) -> IdeResult<()> {
    match retry_while_locked(cancel, &LOCKED_RETRIES, is_locked, || std::fs::rename(dest, aside)) {
        Ok(()) => Ok(()),
        Err(e) if is_locked(&e) => {
            let name = dest.file_name().unwrap_or_default().to_string_lossy();
            Err(IdeError::new(
                ErrorKind::Io,
                format!(
                    "The installed {name} is still in use by another program (another OpenIDEA window or \
                     instance, a build daemon, or antivirus scanning it). Close it and install again. ({e})"
                ),
            ))
        }
        Err(e) => Err(e.into()),
    }
}

/// Waits between attempts to move a tool's folder that a program that just stopped (a
/// language server, the debug bundle it loaded) still holds: Windows releases a process's
/// files a moment after it exits, and antivirus scans hold new files briefly.
const LOCKED_RETRIES: [std::time::Duration; 8] = [std::time::Duration::from_millis(250); 8];

/// A file another process has open (Windows: access denied, sharing or lock violation).
fn is_locked(e: &std::io::Error) -> bool {
    cfg!(windows) && matches!(e.raw_os_error(), Some(5 | 32 | 33))
}

/// `op`, tried again after each delay while it fails with an error `locked` accepts.
fn retry_while_locked<T>(
    cancel: &CancellationToken,
    delays: &[std::time::Duration],
    locked: impl Fn(&std::io::Error) -> bool,
    mut op: impl FnMut() -> std::io::Result<T>,
) -> std::io::Result<T> {
    let mut delays = delays.iter();
    loop {
        match op() {
            Err(e) if locked(&e) && !cancel.is_cancelled() => match delays.next() {
                Some(delay) => std::thread::sleep(*delay),
                None => return Err(e),
            },
            result => return result,
        }
    }
}

fn clear_quarantine(dir: &Path) {
    #[cfg(target_os = "macos")]
    {
        let _ = Command::new("xattr").args(["-dr", "com.apple.quarantine"]).arg(dir).output();
    }
    #[cfg(not(target_os = "macos"))]
    let _ = dir;
}

#[cfg(test)]
mod tests;
