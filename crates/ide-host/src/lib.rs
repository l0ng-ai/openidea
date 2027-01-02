//! The IDE backend without a UI toolkit: open projects per window, terminals,
//! processes, settings and the remote services. The desktop shell (`src-tauri`)
//! wraps one [`Host`] and adds windows and menus; `openidea-server`
//! runs one on a remote machine and serves it over JSON-RPC ([`rpc`]).

pub mod agent_secrets;
pub mod ai_policy;
pub mod android_env;
pub mod automations;
mod build_problems;
pub mod catalogue;
pub mod client_secrets;
pub mod clients;
pub(crate) mod clone;
pub mod coalesce;
pub mod daemon;
pub mod data_dirs;
pub mod devcontainer;
pub mod devcontainer_built;
pub mod devcontainer_ssh;
pub mod diagnostics_store;
mod direnv;
pub mod environment;
mod formatter;
#[cfg(target_os = "linux")]
pub mod forward_socket;
pub mod git_logins;
pub mod github_auth;
mod go_fix;
mod java_runtime;
mod kotlin_bridge;
pub mod mcp;
pub mod mcp_oauth;
pub mod menu;
mod metals;
pub mod notebook;
pub mod ops;
pub mod phones;
mod phpstan;
pub mod plugins;
mod project;
mod proxy;
mod python_move;
mod python_signature;
pub mod relay;
mod requests;
pub mod rpc;
pub mod settings_webdav;
pub mod shell_env;
pub(crate) mod singleflight;
pub mod svn;
pub mod swarm_machines;
mod swiftlint;
mod sync_output;
pub mod trust;
mod ts_code_style;
mod tsc_watch;
pub mod upgrade;
mod views;
pub mod web_server;
mod xcode_env;

pub use project::{OpenedProject, Project, history_retention};
pub use views::ProjectViews;

use ide_core::{CancellationToken, IdeError, IdeResult, RequestId, SharedSink};
use ide_language::{LanguageRegistry, Syntax};
use ide_run::ProcessManager;
use ide_terminal::TerminalManager;
use ide_workspace::SettingsStore;
use parking_lot::{Mutex, RwLock};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};

/// Event sink for one window (by label).
pub type SinkFactory = Box<dyn Fn(&str) -> SharedSink + Send + Sync>;

pub struct HostConfig {
    pub config_dir: PathBuf,
    /// Persistent user state, including credentials and recovery history.
    pub data_dir: PathBuf,
    /// Machine-local tools and rebuildable caches.
    pub local_data_dir: PathBuf,
    pub languages: Arc<LanguageRegistry>,
    /// Grammars, possibly still being built on another thread.
    pub syntax: Arc<OnceLock<Arc<Syntax>>>,
    pub sink_for: SinkFactory,
    /// The window that owns what `window` starts (e.g. a settings window's parent).
    pub owner: fn(&str) -> &str,
    pub runtime: tokio::runtime::Handle,
    /// Apply the open project's `devcontainer.json` (`remoteEnv`, `postStartCommand`) to
    /// this process's children: the remote server, which has one project.
    pub project_environment: bool,
}

#[cfg(test)]
impl HostConfig {
    /// A host under `base` for unit tests: `config`, `data` and `data` again for the machine-local
    /// directory, built-in languages, no grammars, a sink that drops events, the window as its own
    /// owner, the current tokio runtime and no project environment. Override fields with
    /// `HostConfig { sink_for: .., ..HostConfig::for_test(base) }`. Call it inside a runtime.
    pub(crate) fn for_test(base: &Path) -> Self {
        Self {
            config_dir: base.join("config"),
            data_dir: base.join("data"),
            local_data_dir: base.join("data"),
            languages: Arc::new(LanguageRegistry::load(None).unwrap()),
            syntax: Arc::default(),
            sink_for: Box::new(|_| Arc::new(ide_core::NullSink)),
            owner: |w| w,
            runtime: tokio::runtime::Handle::current(),
            project_environment: false,
        }
    }
}

pub struct Host {
    pub(crate) local_desktop: bool,
    local_database_tunnels: bool,
    /// Finders of non-Git working copies ([`Host::with_vcs_provider`]); Git is built in.
    pub(crate) vcs_providers: Vec<Arc<dyn ide_vcs::BackendProvider>>,
    /// Subversion is on ([`Host::with_subversion`]); `Some(true)` shows svn's prompts in dialogs.
    pub(crate) subversion: Option<bool>,
    pub(crate) mcp_executable: Arc<RwLock<Option<PathBuf>>>,
    pub mcp: mcp::McpService,
    plugin_host: Arc<RwLock<std::sync::Weak<plugins::PluginHost>>>,
    /// This host, when it was made [`shared`](Self::shared): what project watchers reach it through.
    pub(crate) this: std::sync::Weak<Host>,
    /// Every `Diagnostics` event the host ever emitted, per file and producer:
    /// the snapshot plugins read (`problems`), independent of windows and reports.
    pub diagnostics: Arc<diagnostics_store::DiagnosticsStore>,
    pub mcp_reports: mcp::Reports,
    pub mcp_requests: mcp::Requests,
    pub claude_ide: mcp::ClaudeIde,
    /// Commands agents run in the Run tool window (`run_command`).
    pub mcp_agent_runs: mcp::AgentRuns,
    /// Dev containers a window is attached to; the MCP tools leave them alone.
    pub dev_containers_attached: Arc<devcontainer::AttachedContainers>,
    /// Projects the MCP server serves without a window.
    pub mcp_background: mcp::BackgroundProjects,
    /// Host-owned scheduled agent automations and in-session follow-up timers.
    pub automations: Arc<automations::AutomationService>,
    pub(crate) agent_catalogs: Arc<ide_agent::AgentCatalogs>,
    pub trust: std::sync::Arc<trust::TrustStore>,
    pub(crate) mcp_approvals: Arc<trust::McpServerApprovals>,
    pub(crate) plugin_approvals: Arc<trust::PluginCapabilityApprovals>,
    pub config_dir: PathBuf,
    /// Persistent user state, including credentials and recovery history.
    pub data_dir: PathBuf,
    /// Machine-local tools and rebuildable caches.
    pub local_data_dir: PathBuf,
    home_dir: Option<PathBuf>,
    pub languages: Arc<LanguageRegistry>,
    syntax: Arc<OnceLock<Arc<Syntax>>>,
    pub global_settings: SettingsStore,
    warned_settings_files: Mutex<HashSet<ide_core::IpcPath>>,
    pub dependency_versions: Arc<ide_workspace::dependencies::VersionCache>,
    pub pypi_names: Arc<ide_workspace::dependencies::pypi::NameCache>,
    pub terminals: TerminalManager,
    pub processes: Arc<ProcessManager>,
    /// Debug sessions (adapters run on this machine, next to the project).
    pub debugger: Arc<ide_dap::DebugManager>,
    /// Heap snapshots open in any window, captured from a debug session or opened from a file.
    pub heap: Arc<ide_heap::HeapRegistry>,
    /// The window that owns each open heap snapshot; its project's close closes them.
    pub(crate) heap_windows: Mutex<HashMap<ide_heap::HeapSnapshotId, String>>,
    pub(crate) heap_requests: ops::heap::HeapRequests,
    pub(crate) rebase_editors: Arc<ops::vcs::RebaseEditors>,
    /// The IDE's Java build: resident javac processes shared by every window's launches.
    pub(crate) java_build: Arc<ide_build::jbuild::JavaBuildService>,
    pub(crate) java_build_coordinator: Arc<ide_lsp::JavaBuildCoordinator>,
    pub(crate) metrics_sampler: Mutex<ops::host_metrics::HostMetricsSampler>,
    /// SSH connections of Settings › SSH Configurations.
    pub ssh: Arc<ide_ssh::SshManager>,
    /// SFTP deployment, remote file editing and runs on run targets.
    pub remote: Arc<ide_remote::RemoteService>,
    /// Tunnels of Docker connections made through an SSH configuration.
    pub docker_tunnels: ops::docker::DockerTunnels,
    /// What child processes get beyond this process's environment (Reload Environment, `remoteEnv`).
    pub environment: environment::Environment,
    /// The built-in web server (Open In › Browser, the editor's browser bar). On a remote host the
    /// client forwards its ports.
    pub web: ide_web::WebServer,
    /// The HTTP proxy's saved password (see `proxy.rs`).
    proxy_password: ide_ssh::secrets::SecretFile,
    /// Settings Sync's WebDAV password (see `ops::settings_sync`).
    settings_sync_password: ide_ssh::secrets::SecretFile,
    /// The WebDAV password when it could not be saved (no credential store).
    settings_sync_session_password: Mutex<Option<String>>,
    /// Tokens of the Jupyter servers notebooks run on, by server base URL.
    jupyter_tokens: ide_ssh::secrets::SecretFile,
    /// The proxy password when it could not be saved (no credential store).
    proxy_session_password: Mutex<Option<String>>,
    /// Values of agents' and MCP servers' environment variables and headers (see `agent_secrets.rs`).
    pub agent_secrets: Arc<agent_secrets::AgentSecrets>,
    /// Sign-ins to remote MCP servers (see `mcp_oauth.rs`).
    pub mcp_sign_ins: Arc<mcp_oauth::McpSignIns>,
    pub(crate) sink_for: SinkFactory,
    /// A window's own sink, without the diagnostics recording [`Self::sink_for`] adds: a project
    /// records once for all its windows ([`ProjectViews`]).
    window_sink_for: Arc<dyn Fn(&str) -> SharedSink + Send + Sync>,
    owner: fn(&str) -> &str,
    pub runtime: tokio::runtime::Handle,
    /// The project of each window, keyed by window label. Windows that opened the same folder
    /// share one project ([`Project::views`]).
    projects: RwLock<HashMap<String, Arc<Project>>>,
    pub(crate) external_logs: RwLock<HashMap<String, Vec<Arc<ide_vcs::Repo>>>>,
    pub(crate) requests: Arc<requests::Requests>,
    pub(crate) clone_tasks: Arc<clone::CloneTasks>,
    project_requests: RwLock<HashMap<String, Vec<RequestId>>>,
    /// Requests that run until they are cancelled, under the window showing what they stream.
    watch_requests: parking_lot::Mutex<HashMap<String, Vec<RequestId>>>,
    /// Shutdowns of projects closed with [`Host::close_project_detached`].
    closing: parking_lot::Mutex<Vec<DetachedClose>>,
    /// Why this host's agents are shutting down when [`Host::shutdown`] runs.
    agent_shutdown_reason: parking_lot::Mutex<ide_agent::AgentShutdownReason>,
    /// One open at a time per window (see [`Host::opening`]).
    open_locks: parking_lot::Mutex<HashMap<String, Arc<parking_lot::Mutex<()>>>>,
}

struct DetachedClose {
    root: Option<std::path::PathBuf>,
    handle: std::thread::JoinHandle<()>,
}

struct ShutdownWork {
    notebooks: Vec<Arc<notebook::NotebookService>>,
    bridges: Vec<Arc<kotlin_bridge::KotlinBridge>>,
    lsp: Option<Arc<ide_lsp::LspManager>>,
    debug: Option<(Arc<ide_dap::DebugManager>, String, Option<std::path::PathBuf>)>,
    agents: Vec<Arc<ide_agent::AgentManager>>,
    agent_reason: ide_agent::AgentShutdownReason,
    terminals: Option<ide_terminal::DetachedTerminals>,
    processes: Option<ide_run::DetachedProcessKills>,
    retired: Option<Arc<Project>>,
    gradle_daemon_root: Option<std::path::PathBuf>,
}

/// `projects` without the repeats of a project shown in several windows.
pub(crate) fn unique(projects: impl Iterator<Item = Arc<Project>>) -> Vec<Arc<Project>> {
    let mut out: Vec<Arc<Project>> = Vec::new();
    for project in projects {
        if !out.iter().any(|p| Arc::ptr_eq(p, &project)) {
            out.push(project);
        }
    }
    out
}

fn roots_overlap(a: &std::path::Path, b: &std::path::Path) -> bool {
    a == b || a.starts_with(b) || b.starts_with(a)
}

/// How long exit waits for project shutdown before giving up.
const EXIT_SHUTDOWN_WAIT: std::time::Duration = std::time::Duration::from_secs(10);

impl Host {
    const RETAINED_PREFIX: &str = "phone-held-";

    pub fn is_retained(key: &str) -> bool {
        key.starts_with(Self::RETAINED_PREFIX)
    }

    fn is_project_window(key: &str) -> bool {
        !Self::is_retained(key) && !mcp::BackgroundProjects::is_key(key)
    }

    /// Windows whose current project has this root. A project served without a window
    /// has none.
    pub(crate) fn windows_for_root(&self, root: &std::path::Path) -> Vec<String> {
        let mut windows: Vec<_> = self
            .projects
            .read()
            .iter()
            .filter(|(w, p)| p.root == root && Self::is_project_window(w))
            .map(|(w, _)| w.clone())
            .collect();
        windows.sort();
        windows
    }

    /// The host, shared. Its projects apply their settings file when it changes on disk
    /// (`ops::project::apply_project_settings_file`), which needs the host they belong to.
    pub fn shared(mut self) -> Arc<Self> {
        Arc::new_cyclic(|this| {
            self.this = this.clone();
            self
        })
    }

    /// Enables tools that control services on the local desktop.
    pub fn with_local_desktop(mut self) -> Self {
        self.local_desktop = true;
        self
    }

    /// Enables user-approved database helper processes on the local desktop.
    pub fn with_local_database_tunnels(mut self) -> Self {
        self.local_database_tunnels = true;
        self
    }

    /// Adds a version control system besides Git: projects opened afterwards look for its
    /// working copies (when trusted) and route the Changes view, status and log to them.
    pub fn with_vcs_provider(mut self, provider: Arc<dyn ide_vcs::BackendProvider>) -> Self {
        self.vcs_providers.push(provider);
        self
    }

    /// Adds Subversion: every project gets its own svn settings ([`svn`]) and finds its
    /// working copies. `prompts` routes svn's login and certificate prompts to the project's
    /// window (the desktop app, which answers them with `ssh_askpass_answer`).
    pub fn with_subversion(mut self, prompts: bool) -> Self {
        self.subversion = Some(prompts);
        self
    }

    /// Sets the global event sink used for app-wide background task updates.
    pub fn with_global_sink(self, sink: SharedSink) -> Self {
        self.clone_tasks.set_sink(sink);
        self
    }

    /// Snapshot of currently running host-level background tasks (clone / checkout).
    pub fn active_tasks(&self) -> Vec<clone::ActiveTask> {
        self.clone_tasks.active_tasks()
    }

    /// User home directory used by agent memory discovery.
    pub fn home_dir(&self) -> Option<PathBuf> {
        self.home_dir.clone()
    }

    pub fn new(config: HostConfig) -> Self {
        let HostConfig {
            config_dir,
            data_dir,
            local_data_dir,
            languages,
            syntax,
            sink_for,
            owner,
            runtime,
            project_environment,
        } = config;
        // Every sink the host hands out records diagnostics into the shared store first.
        let diagnostics: Arc<diagnostics_store::DiagnosticsStore> = Arc::default();
        let window_sink_for: Arc<dyn Fn(&str) -> SharedSink + Send + Sync> = Arc::from(sink_for);
        let sink_for: SinkFactory = diagnostics_store::recording_sink_factory(diagnostics.clone(), {
            let window_sink_for = window_sink_for.clone();
            Box::new(move |window| window_sink_for(window))
        });
        let global_settings = SettingsStore::load(&config_dir, None);
        // Before anything looks for tools: an install cut short by a crash left its previous copy aside.
        ide_tools::recover_interrupted_installs(&ide_tools::tools_dir(&local_data_dir));
        let ssh = Arc::new(ide_ssh::SshManager::new(data_dir.join("ssh-passwords.json")));
        let migration = ssh.clone();
        runtime.spawn_blocking(move || migration.start_password_migration());
        ssh.set_configs(global_settings.effective().ssh.configs);
        let boot_override = if cfg!(test) { Some(data_dir.join("boot-services-test")) } else { None };
        let automations = automations::AutomationService::new(&data_dir, boot_override);
        let global_sink = (sink_for)("main");
        let agent_secrets = Arc::new(agent_secrets::AgentSecrets::new(&data_dir));
        let host = Self {
            plugin_host: Arc::default(),
            this: std::sync::Weak::new(),
            local_desktop: false,
            local_database_tunnels: false,
            vcs_providers: Vec::new(),
            subversion: None,
            mcp_executable: Arc::default(),
            mcp: Default::default(),
            diagnostics,
            mcp_reports: Default::default(),
            mcp_requests: Default::default(),
            claude_ide: Default::default(),
            mcp_agent_runs: Default::default(),
            dev_containers_attached: Default::default(),
            mcp_background: Default::default(),
            automations,
            agent_catalogs: Arc::default(),
            trust: std::sync::Arc::new(trust::TrustStore::load(&config_dir, &data_dir)),
            mcp_approvals: Arc::new(trust::McpServerApprovals::load(&data_dir)),
            plugin_approvals: Arc::new(trust::PluginCapabilityApprovals::load(&data_dir)),
            proxy_password: ide_ssh::secrets::SecretFile::new(data_dir.join("proxy-password.json")),
            settings_sync_password: ide_ssh::secrets::SecretFile::new(data_dir.join("settings-sync-password.json")),
            settings_sync_session_password: Mutex::default(),
            jupyter_tokens: ide_ssh::secrets::SecretFile::new(data_dir.join("jupyter-tokens.json")),
            proxy_session_password: Mutex::default(),
            mcp_sign_ins: Arc::new(mcp_oauth::McpSignIns::new(agent_secrets.clone())),
            agent_secrets,
            remote: Arc::new(ide_remote::RemoteService::new(ssh.clone(), data_dir.join("remote"))),
            ssh,
            docker_tunnels: Default::default(),
            environment: environment::Environment::new(project_environment, local_data_dir.clone()),
            web: ide_web::WebServer::new(),
            global_settings,
            warned_settings_files: Mutex::default(),
            dependency_versions: Arc::new(ide_workspace::dependencies::VersionCache::new(
                data_dir.join("cache/dependency-versions"),
            )),
            pypi_names: Arc::new(ide_workspace::dependencies::pypi::NameCache::new(data_dir.join("cache"))),
            // Sessions, runs and terminals report to the window that started them (`window_sink`).
            terminals: TerminalManager::new(),
            processes: Arc::new(ProcessManager::new()),
            debugger: {
                // Downloaded .NET symbols and Source Link files; ILSpy for assemblies without.
                ide_dap::set_cache_root(local_data_dir.join("cache"));
                let data = local_data_dir.clone();
                ide_dap::set_decompiler(Box::new(move || ops::assembly::find_ilspycmd(&data)));
                ide_dap::DebugManager::new(languages.clone())
            },
            heap: Arc::new(ide_heap::HeapRegistry::new(ide_heap::snapshots_root(&local_data_dir))),
            heap_windows: Mutex::default(),
            heap_requests: Default::default(),
            rebase_editors: Default::default(),
            java_build: Arc::new(ide_build::jbuild::JavaBuildService::new(|| {
                ide_sdk::java::installed_jdks().iter().map(|jdk| jdk.home.clone()).collect()
            })),
            java_build_coordinator: Arc::default(),
            metrics_sampler: Default::default(),
            languages,
            syntax,
            config_dir,
            data_dir,
            local_data_dir,
            home_dir: dirs::home_dir(),
            sink_for,
            window_sink_for,
            owner,
            runtime,
            projects: RwLock::default(),
            external_logs: RwLock::default(),
            requests: Arc::default(),
            clone_tasks: Arc::new(clone::CloneTasks::new(global_sink)),
            project_requests: RwLock::default(),
            watch_requests: Default::default(),
            closing: Default::default(),
            agent_shutdown_reason: parking_lot::Mutex::new(ide_agent::AgentShutdownReason::Quit),
            open_locks: Default::default(),
        };
        host.apply_proxy();
        // Children can't read a PAC script: they get a local proxy that follows it.
        #[cfg(target_os = "macos")]
        ide_core::process::set_auto_proxy(ide_http::child_proxy_url);
        host.apply_added_jdks();
        host.apply_git_executable();
        ide_docker::start(&host.global_settings.read_effective(|s| s.docker.clone()));
        // Before any project starts jdtls; the deleting itself can take a while.
        let unused = ide_sdk::jdtls_workspaces::take_unused(
            &host.local_data_dir,
            ide_sdk::jdtls_workspaces::UNUSED_FOR,
            ide_sdk::jdtls_workspaces::MAX_KEPT,
        );
        if !unused.is_empty() {
            std::thread::spawn(move || ide_sdk::jdtls_workspaces::remove(unused));
        }
        ops::agent::move_user_mcp_values(&host);
        host
    }

    /// The tree-sitter grammars (blocks only if start-up warm-up is still running).
    pub fn syntax(&self) -> Arc<Syntax> {
        self.syntax.get_or_init(|| Arc::new(Syntax::new())).clone()
    }

    /// Plugin languages or the servers they may start changed (they are part
    /// of [`Self::languages`] and every project's fork): open documents are
    /// detected again and language servers follow their new configuration.
    pub fn plugin_languages_changed(&self) {
        for project in self.projects() {
            project.documents.redetect_languages();
            let lsp = project.lsp.clone();
            self.runtime.spawn(async move { lsp.reconfigure().await });
        }
    }

    /// Publishes the executable of the running built-in MCP service (`None` while it is off).
    pub fn set_mcp_executable(&self, executable: Option<PathBuf>) {
        *self.mcp_executable.write() = executable;
    }

    /// Associates the plugin runtime that executes this host's project operations.
    pub fn set_plugin_host(&self, plugins: &Arc<plugins::PluginHost>) {
        *self.plugin_host.write() = Arc::downgrade(plugins);
    }
    pub(crate) fn plugin_host(&self) -> Option<Arc<plugins::PluginHost>> {
        self.plugin_host.read().upgrade()
    }

    /// Every open project (all windows), once each.
    pub fn projects(&self) -> Vec<Arc<Project>> {
        unique(self.projects.read().values().cloned())
    }

    /// The windows that have a project open.
    pub fn windows(&self) -> Vec<String> {
        self.projects.read().keys().cloned().collect()
    }

    /// Keep the existing project alive without forwarding events to an inactive view.
    /// Like a window, the holder is released with `close_project_detached`.
    pub fn retain_project(&self, project: &Arc<Project>) -> String {
        let holder = format!("{}{}", Self::RETAINED_PREFIX, project.views.key());
        let mut projects = self.projects.write();
        if !projects.contains_key(&holder) && project.views.attach(&holder, Arc::new(ide_core::NullSink)) {
            projects.insert(holder.clone(), project.clone());
        }
        holder
    }

    /// A disconnected phone can leave dirty documents behind without an editor to save them.
    /// Keep the view alive if autosave fails or would overwrite a change on disk.
    pub async fn close_retained_project(&self, holder: &str) -> IdeResult<()> {
        if !Self::is_retained(holder) {
            return Err(IdeError::invalid("expected a retained project"));
        }
        let Ok(project) = self.project(holder) else { return Ok(()) };
        self.blocking(move || {
            for doc in project.documents.open_documents() {
                if project.documents.is_dirty(doc)? {
                    project.documents.autosave(doc)?;
                }
            }
            if project.documents.has_unsaved_changes() {
                return Err(IdeError::unavailable(format!("{} has unsaved changes", project.root.display())));
            }
            Ok(())
        })
        .await?;
        self.close_project_detached(holder);
        Ok(())
    }

    /// The project of `window` (or of the window owning it).
    pub fn project(&self, window: &str) -> IdeResult<Arc<Project>> {
        self.projects
            .read()
            .get((self.owner)(window))
            .cloned()
            .ok_or_else(|| IdeError::not_found("no project is open in this window"))
    }

    pub fn require_trust(&self, window: &str) -> IdeResult<()> {
        self.project(window)?.require_trust()
    }

    /// [`Self::require_trust`] for IDE-wide toolchain work (SDK detection, tool installs) that
    /// also runs from a window without a project, such as Settings opened from the Welcome
    /// screen: there is no project there to trust.
    pub fn require_trust_if_project(&self, window: &str) -> IdeResult<()> {
        match self.project(window) {
            Ok(project) => project.require_trust(),
            Err(_) => Ok(()),
        }
    }

    /// The window that owns what `window` starts.
    pub fn owner_window<'a>(&self, window: &'a str) -> &'a str {
        (self.owner)(window)
    }

    /// What `window`'s terminals are filed under: its project, which its other windows list
    /// too, or the window itself without one.
    pub fn terminal_key(&self, window: &str) -> String {
        match self.project(window) {
            Ok(p) => p.views.key().to_owned(),
            Err(_) => self.owner_window(window).to_owned(),
        }
    }

    /// Event sink for things `window` starts (debug sessions, runs, terminals): its
    /// project's window-scoped sink, or a sink for that window when no project is open.
    pub fn window_sink(&self, window: &str) -> SharedSink {
        match self.project(window) {
            Ok(p) => p.sink.clone(),
            Err(_) => (self.sink_for)((self.owner)(window)),
        }
    }

    /// Records the shutdown reason reported on interrupted agent turns when [`Self::shutdown`] runs.
    pub fn set_agent_shutdown_reason(&self, reason: ide_agent::AgentShutdownReason) {
        *self.agent_shutdown_reason.lock() = reason;
    }

    /// Closes `window`'s project and waits until its language servers, kernels and
    /// debug sessions have shut down. Never call this on the UI event-loop thread:
    /// the shutdown runs on the async runtime, whose workers may themselves be
    /// waiting for the event loop (IPC responses, window queries). Use
    /// [`Self::close_project_detached`] there.
    pub fn close_project(&self, window: &str) {
        if let Some(shutdown) = self.begin_close(window, ide_agent::AgentShutdownReason::WindowClose, None) {
            self.wait_blocking(shutdown.handle);
        }
    }

    /// Like [`Self::close_project`], but returns once the project is detached from
    /// the window; its workers finish shutting down in the background, and
    /// [`Self::shutdown_notebooks_on_exit`] waits for them before the process exits.
    pub fn close_project_detached(&self, window: &str) {
        self.close_project_detached_with(window, ide_agent::AgentShutdownReason::WindowClose);
    }

    /// Like [`Self::close_project_detached`], recording `reason` on any interrupted agent turn.
    pub fn close_project_detached_with(&self, window: &str, reason: ide_agent::AgentShutdownReason) {
        self.close_project_in_background(window, reason, None);
    }

    fn close_project_for_switch(&self, window: &str, carried: &mut project::UntitledBuffers) {
        self.close_project_in_background(window, ide_agent::AgentShutdownReason::WindowClose, Some(carried));
    }

    fn close_project_in_background(
        &self,
        window: &str,
        reason: ide_agent::AgentShutdownReason,
        carried: Option<&mut project::UntitledBuffers>,
    ) {
        if let Some(shutdown) = self.begin_close(window, reason, carried) {
            let mut closing = self.closing.lock();
            closing.retain(|entry| !entry.handle.is_finished());
            closing.push(shutdown);
        }
    }

    /// Detaches the project from `window` synchronously so the caller (including the UI
    /// event-loop thread) never blocks on disk I/O or process shutdown, and returns the
    /// background handle that stops its workers, agents, terminals and processes.
    fn begin_close(
        &self,
        window: &str,
        agent_reason: ide_agent::AgentShutdownReason,
        carried: Option<&mut project::UntitledBuffers>,
    ) -> Option<DetachedClose> {
        self.mcp_reports.forget_window(window);
        self.mcp_requests.forget_window(window);
        self.claude_ide.stop(window);
        self.mcp_agent_runs.forget_window(window);
        self.debugger.forget_breakpoints(self.owner_window(window));
        self.external_logs.write().remove(self.owner_window(window));
        let owner = self.owner_window(window);
        let (project, requests) = {
            // A request registering after the drain must not resolve the old project.
            let mut project_requests = self.project_requests.write();
            let mut projects = self.projects.write();
            (projects.remove(window), project_requests.remove(owner).unwrap_or_default())
        };
        for request in requests {
            self.cancel_request(request);
        }
        // After the cancels: a capture or open still running then discards what it registers.
        ops::heap::close_window_snapshots(self, window);
        let project = project?;
        if project.views.detach(window) {
            self.leave_project(window, &project);
            return None;
        }
        // Only the last view carries drafts out of this registry. Determine that
        // at detach, so simultaneous departures cannot both skip the transfer.
        if let Some(carried) = carried {
            *carried = project.documents.untitled_buffers();
        }
        project.closed.cancel();
        if let Some(plugins) = self.plugin_host() {
            if self.windows_for_root(&project.root).is_empty() {
                plugins.project_closed(&project.root, window);
            } else {
                plugins.forget_client(window);
            }
        }
        project.files_events_active.store(false, std::sync::atomic::Ordering::Release);
        project.plugin_diagnostics.close();
        // A project served without a window shares its files with a window whose root lies
        // around or below its own: their diagnostics stay.
        let background = mcp::BackgroundProjects::is_key(window);
        let shared = background
            && self.projects.read().values().any(|other| {
                !other.light && (other.root.starts_with(&project.root) || project.root.starts_with(&other.root))
            });
        // The producers will re-report when a project reopens; until then the snapshot
        // must not answer for files whose project is gone.
        if !shared {
            self.diagnostics.forget_root(&project.root);
        }
        if let Some(plugins) = plugins::editor_plugin_host() {
            plugins.invalidate_client_navigation(&project.root, Some(window), None);
            plugins.set_active_file(window, None, None);
        }
        let last_for_root = self.windows_for_root(&project.root).is_empty();
        if !project.light {
            self.environment.project_closed();
            if last_for_root {
                self.environment.direnv_closed(&project.root);
                crate::android_env::project_closed(&project);
                crate::github_auth::clear_project_env(&project);
            }
        }
        if let Some(bridge) = &project.kotlin_bridge {
            bridge.stop();
        }
        if let Some(phpstan) = &project.phpstan {
            phpstan.stop();
        }
        if let Some(swiftlint) = &project.swiftlint {
            swiftlint.stop();
        }
        if let Some(watch) = &project.tsc_watch {
            watch.stop();
        }
        project.flutter.stop();
        project.devtools.stop();
        project.widget_preview.stop();
        project.android_preview.stop();
        project.notebooks.stop_admission();
        // Detach runs and terminals synchronously so a new project opened in the same window
        // never collides with them, then terminate them and shut down agents on the background thread.
        let processes = self.processes.detach_project_kills(&project.root);
        let mut terminals = self.terminals.detach_key(project.views.key());
        terminals.extend(self.terminals.detach_key(self.owner_window(window)));
        let root = (!project.light).then(|| project.root.clone());
        let shutdown_agents = if !project.light
            && self.automations.retain_on_window_close(self, &project.root, &project.agents, agent_reason)
        {
            // Keep internal automation watchers/peer bridges subscribed while dropping UI sinks.
            project.agents.detach_ui_sinks();
            Vec::new()
        } else {
            project.agents.detach_sinks();
            vec![project.agents.clone()]
        };
        let handle = self.spawn_project_shutdown(ShutdownWork {
            notebooks: vec![project.notebooks.clone()],
            bridges: project.kotlin_bridge.iter().cloned().collect(),
            lsp: Some(project.lsp.clone()),
            // Debug sessions under the root belong to windows: a project served without one starts none.
            debug: Some((self.debugger.clone(), window.to_owned(), (!background).then(|| project.root.clone()))),
            agents: shutdown_agents,
            agent_reason,
            terminals: Some(terminals),
            processes: Some(processes),
            gradle_daemon_root: last_for_root.then(|| project.root.clone()),
            retired: Some(project),
        });
        Some(DetachedClose { root, handle })
    }

    /// `window` stops showing `project`, which stays open in its other windows: what the window
    /// watched stops reaching it, what it started keeps running.
    fn leave_project(&self, window: &str, project: &Project) {
        if let Some(plugins) = self.plugin_host() {
            plugins.forget_client(window);
        }
        if let Some(plugins) = plugins::editor_plugin_host() {
            plugins.invalidate_client_navigation(&project.root, Some(window), None);
            plugins.set_active_file(window, None, None);
        }
        self.terminals.drop_viewer(window);
        // A disappearing window may not have closed its individual notebook tabs.
        let (notebooks, views, leaving) = (project.notebooks.clone(), project.views.clone(), window.to_owned());
        self.runtime.spawn(async move {
            notebooks.close_window(&leaving, &views).await;
        });
        // What the window started for itself (a plugin's PTYs) ends with its view.
        let own = self.terminals.detach_key(window);
        if !own.is_empty() {
            std::thread::spawn(move || own.terminate());
        }
        self.unsubscribe_window_agents(window, project);
        tracing::info!(window, root = %project.root.display(), "window left a project open elsewhere");
    }

    fn unsubscribe_window_agents(&self, window: &str, project: &Project) {
        // Its agent views (`ops::agent::subscriber_key`).
        for subscriber in project.agents.subscribers() {
            if subscriber == window || subscriber.strip_prefix(window).is_some_and(|rest| rest.starts_with('/')) {
                self.automations.unsubscribe_window_extras(&subscriber);
                project.agents.unsubscribe(&subscriber);
            }
        }
    }

    /// Project/window destruction must finish owned kernel and agent cleanup, not enqueue
    /// work which can be lost as the desktop runtime exits: the returned thread is
    /// joined by the closer or, for a detached close, before exit.
    fn spawn_project_shutdown(&self, work: ShutdownWork) -> std::thread::JoinHandle<()> {
        for bridge in &work.bridges {
            bridge.stop();
        }
        for service in &work.notebooks {
            service.stop_admission();
        }
        let runtime = self.runtime.clone();
        std::thread::spawn(move || {
            if let Some(processes) = work.processes {
                processes.kill();
            }
            if let Some(terminals) = work.terminals {
                terminals.terminate();
            }
            let agents = (!work.agents.is_empty()).then(|| {
                let agents = work.agents;
                let reason = work.agent_reason;
                std::thread::spawn(move || {
                    for manager in agents {
                        manager.shutdown_with(reason);
                    }
                })
            });
            // Dropping the project stops its file watcher and index worker, which first finish the
            // batch they are applying (many file events while a build writes its output), so it
            // isn't done on the closing caller's thread (the UI thread for a window close).
            let retired = work.retired.map(|project| {
                std::thread::spawn(move || {
                    #[cfg(windows)]
                    project.stop_language_server_watches();
                    project.documents.clear_workspace_edit_history();
                    drop(project);
                })
            });
            runtime.block_on(async move {
                for bridge in work.bridges {
                    bridge.shutdown().await;
                }
                for service in work.notebooks {
                    service.shutdown().await;
                }
                if let Some(lsp) = work.lsp {
                    lsp.shutdown_all().await;
                }
                if let Some((debug, key, root)) = work.debug {
                    debug.stop_key(&key).await;
                    if let Some(root) = root {
                        debug.stop_under(&root).await;
                    }
                }
            });
            if let Some(agents) = agents {
                let _ = agents.join();
            }
            if let Some(retired) = retired {
                let _ = retired.join();
            }
            // Retire IDE-owned Gradle daemon registries only after owned build processes and
            // language servers (jdtls, kotlin-lsp, metals) have stopped so none can recreate
            // `registry.bin` during shutdown.
            if let Some(root) = work.gradle_daemon_root {
                ide_core::gradle_daemon::project_closed(&root);
            }
            // The project's buffers, index and caches are dropped: hand their pages back.
            ide_core::memory::release_free_pages_soon();
        })
    }

    /// Waits for every detached close to finish.
    #[cfg(test)]
    pub(crate) fn wait_detached_closes(&self) {
        let pending: Vec<_> = self.closing.lock().drain(..).collect();
        for shutdown in pending {
            self.wait_blocking(shutdown.handle);
        }
    }

    /// Waits only for detached closes whose root overlaps `root`, so opening an unrelated project
    /// never blocks on another project's background shutdown.
    pub(crate) fn wait_detached_closes_for(&self, root: &std::path::Path) {
        let matching = {
            let mut closing = self.closing.lock();
            closing.retain(|entry| !entry.handle.is_finished());
            let mut wait = Vec::new();
            let mut keep = Vec::new();
            for entry in closing.drain(..) {
                if entry.root.as_deref().is_some_and(|other| roots_overlap(other, root)) {
                    wait.push(entry.handle);
                } else {
                    keep.push(entry);
                }
            }
            *closing = keep;
            wait
        };
        for handle in matching {
            self.wait_blocking(handle);
        }
    }

    fn wait_blocking(&self, shutdown: std::thread::JoinHandle<()>) {
        Self::in_place(move || {
            if let Err(error) = shutdown.join() {
                tracing::error!("project shutdown thread failed: {error:?}");
            }
        });
    }

    /// Runs blocking work on this thread. On a worker of a multi-thread runtime the
    /// runtime is told first, so the worker's other tasks move to another thread.
    pub(crate) fn in_place<T>(work: impl FnOnce() -> T) -> T {
        if tokio::runtime::Handle::try_current()
            .is_ok_and(|handle| handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread)
        {
            tokio::task::block_in_place(work)
        } else {
            work()
        }
    }

    /// Called before the desktop runtime exits, including update/restart exits, on
    /// the event-loop thread: waits for detached closes and the open projects'
    /// kernels and agents, but no longer than [`EXIT_SHUTDOWN_WAIT`], so a runtime worker
    /// stuck on the event loop cannot keep the process from exiting.
    pub fn shutdown_notebooks_on_exit(&self) {
        self.shutdown_notebooks_on_exit_with(ide_agent::AgentShutdownReason::Quit);
    }

    pub fn shutdown_notebooks_on_exit_with(&self, agent_reason: ide_agent::AgentShutdownReason) {
        self.automations.stop();
        let projects = self.projects();
        let mut pending: Vec<_> = self.closing.lock().drain(..).map(|entry| entry.handle).collect();
        if !projects.is_empty() {
            pending.push(self.spawn_project_shutdown(ShutdownWork {
                notebooks: projects.iter().map(|project| project.notebooks.clone()).collect(),
                bridges: projects.iter().filter_map(|project| project.kotlin_bridge.clone()).collect(),
                lsp: None,
                debug: None,
                agents: projects.iter().map(|project| project.agents.clone()).collect(),
                agent_reason,
                terminals: None,
                processes: None,
                retired: None,
                gradle_daemon_root: None,
            }));
        }
        let deadline = std::time::Instant::now() + EXIT_SHUTDOWN_WAIT;
        while pending.iter().any(|handle| !handle.is_finished()) {
            if std::time::Instant::now() >= deadline {
                tracing::warn!("project shutdown did not finish within {EXIT_SHUTDOWN_WAIT:?}; exiting anyway");
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        for handle in pending {
            if let Err(error) = handle.join() {
                tracing::error!("project shutdown thread failed: {error:?}");
            }
        }
    }

    /// Called on desktop exit: stops every live debug session, including ones still
    /// starting. A quit from the Dock, the app menu or an update restart exits without
    /// closing the windows, and the sessions' debuggee processes would otherwise survive
    /// the app and keep their ports bound after relaunch.
    pub fn stop_debug_sessions_on_exit(&self) {
        if self.debugger.sessions(None).is_empty() {
            return;
        }
        let debugger = self.debugger.clone();
        let handle = self.runtime.spawn(async move { Self::stop_sessions(&debugger).await });
        // Session shutdown owns its interrupt/termination/reaping deadlines; do not let a
        // stuck adapter keep the process from exiting.
        let deadline = std::time::Instant::now() + EXIT_SHUTDOWN_WAIT;
        while !handle.is_finished() {
            if std::time::Instant::now() >= deadline {
                tracing::warn!("debug sessions did not stop within {EXIT_SHUTDOWN_WAIT:?}; exiting anyway");
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
    }

    /// Stops every live session, of every owner. Tests call this directly; desktop exit
    /// drives it from [`Self::stop_debug_sessions_on_exit`].
    async fn stop_sessions(debugger: &Arc<ide_dap::DebugManager>) {
        for s in debugger.sessions(None) {
            if let Err(e) = debugger.stop(s.id).await {
                tracing::debug!("debug session {:?} did not stop on exit: {e}", s.id);
            }
        }
    }

    /// Called on desktop exit: kills the runs and terminal shells still alive. Closing a
    /// window stops what it started, but a quit from the Dock, the app menu or a logout
    /// exits without closing the windows, and the process trees would outlive the app.
    pub fn stop_processes_on_exit(&self) {
        self.stop_debug_sessions_on_exit();
        self.processes.kill_all();
        self.terminals.kill_all();
        self.java_build.servers.shutdown();
        ide_core::gradle_daemon::shutdown_all();
        for project in self.projects() {
            project.flutter.kill();
            project.devtools.kill();
            project.widget_preview.kill();
        }
    }

    /// Called before desktop exit, which may bypass document destructors.
    pub fn clear_workspace_edit_history_on_exit(&self) {
        for project in self.projects() {
            project.documents.clear_workspace_edit_history();
        }
    }

    /// Clients of a persistent server left: `gone` names their windows, `connected` the windows
    /// of clients still connected, and `last` says no client is left. Their windows stay open
    /// for them to come back to; what they were shown is dropped, and a project no connected
    /// client shows releases its clean documents (unsaved edits stay).
    pub fn clients_left(&self, gone: &dyn Fn(&str) -> bool, connected: &dyn Fn(&str) -> bool, last: bool) {
        let windows: Vec<(String, Arc<Project>)> = self
            .projects
            .read()
            .iter()
            .filter(|(w, _)| gone(w) && !connected(w))
            .map(|(w, p)| (w.clone(), p.clone()))
            .collect();
        // A New Project client owns a running generator before it has any open project.
        for (_, requests) in self.project_requests.write().extract_if(|w, _| gone(w) && !connected(w)) {
            for id in requests {
                self.cancel_request(id);
            }
        }
        for (window, project) in &windows {
            self.mcp_reports.forget_window(window);
            self.mcp_requests.forget_window(window);
            self.claude_ide.stop(window);
            self.terminals.drop_viewer(window);
            self.unsubscribe_window_agents(window, project);
        }
        if last {
            self.terminals.detach_output();
            self.processes.detach_output();
        }
        for project in self.projects() {
            if !project.views.windows().iter().any(|w| connected(w)) {
                project.documents.release_client_refs();
            }
        }
    }

    /// Stops what this host started: heap snapshots, notebook kernels, language servers, agents,
    /// runs and terminals.
    /// For a process that exits without dropping the host (the remote server).
    pub async fn shutdown(&self) {
        // A capture's dump may hold secrets from the debuggee's memory: delete it before exiting.
        ops::heap::shutdown(self).await;
        self.environment.shutdown();
        self.terminals.kill_all();
        self.java_build.servers.shutdown();
        let projects = unique(self.projects.write().drain().map(|(_, p)| p));
        for project in &projects {
            project.closed.cancel();
            project.files_events_active.store(false, std::sync::atomic::Ordering::Release);
            project.flutter.kill();
            project.devtools.kill();
            project.widget_preview.kill();
        }
        for project in &projects {
            project.plugin_diagnostics.close();
            if let Some(bridge) = &project.kotlin_bridge {
                bridge.stop();
            }
            if let Some(phpstan) = &project.phpstan {
                phpstan.stop();
            }
            if let Some(swiftlint) = &project.swiftlint {
                swiftlint.stop();
            }
            if let Some(watch) = &project.tsc_watch {
                watch.stop();
            }
            project.documents.clear_workspace_edit_history();
            project.notebooks.stop_admission();
            let reason = *self.agent_shutdown_reason.lock();
            project.agents.shutdown_with(reason);
        }
        let stop_processes = async {
            for project in &projects {
                self.debugger.stop_under(&project.root).await;
            }
            self.processes.shutdown().await;
        };
        // Kernel cleanup owns its interrupt/termination/reaping deadlines. An
        // outer LSP timeout must never abort it before owned children are reaped.
        let stop_kernels = async {
            for project in &projects {
                if let Some(bridge) = &project.kotlin_bridge {
                    bridge.shutdown().await;
                }
                project.notebooks.shutdown().await;
            }
        };
        let stop_language_servers = async {
            for project in &projects {
                project.lsp.shutdown_all().await;
            }
        };
        let stop_lsp = async {
            if tokio::time::timeout(std::time::Duration::from_secs(10), stop_language_servers).await.is_err() {
                tracing::warn!("language servers did not shut down in time");
                // A hung language server must not keep the process alive: the graceful
                // stop timed out, so force-kill whatever is still running (the daemon
                // never drops the host, so no `Drop` cleanup would run otherwise).
                for project in &projects {
                    project.lsp.kill_all();
                }
            }
        };
        tokio::join!(stop_processes, stop_kernels, stop_lsp);
        ide_core::gradle_daemon::shutdown_all();
    }

    // ---- cancellable requests: the UI allocates ids, `cancel_request` cancels ----

    pub fn begin_request(&self, id: RequestId) -> CancellationToken {
        self.requests.begin(id)
    }

    /// Settings › Tools › Download Mirrors › Use only the configured package registries: nothing
    /// is fetched from public package registries the user's tools weren't pointed at.
    pub fn configured_registries_only(&self) -> bool {
        self.global_settings.effective().tool_downloads.configured_registries_only
    }

    /// System Settings › Block background network requests.
    pub fn background_requests_blocked(&self) -> bool {
        self.global_settings.read_effective(|s| s.general.block_background_requests)
    }

    /// Tools › Download sources.
    pub fn tool_downloads(&self) -> ide_core::settings::ToolDownloadSettings {
        self.global_settings.effective().tool_downloads.clone()
    }

    pub fn begin_project_request(&self, window: &str, id: RequestId) -> CancellationToken {
        let token = self.begin_project_read_request(window, id);
        if self.project(window).is_ok_and(|p| !p.is_trusted()) {
            token.cancel();
        }
        token
    }

    /// Read-only work remains cancellable/disposed with its window in restricted projects.
    pub fn begin_project_read_request(&self, window: &str, id: RequestId) -> CancellationToken {
        self.begin_window_request(window, id)
    }

    /// Tie a request to its window even when no project is open yet.
    fn begin_window_request(&self, window: &str, id: RequestId) -> CancellationToken {
        let token = self.begin_request(id);
        self.project_requests.write().entry(self.owner_window(window).to_owned()).or_default().push(id);
        token
    }

    /// Ends the request `id`, which streams to `window` until it is cancelled, with that window
    /// too: an auxiliary window closes while its project stays open, and the web view of a closed
    /// window is kept for as long as a request of it is unanswered.
    pub fn watch_until_closed(&self, window: &str, id: RequestId) {
        self.watch_requests.lock().entry(window.to_owned()).or_default().push(id);
    }

    /// `window` is gone: stops what only streamed to it. Other work it started goes on.
    pub fn window_closed(&self, window: &str) {
        let requests = self.watch_requests.lock().remove(window).unwrap_or_default();
        for request in requests {
            self.cancel_request(request);
        }
    }

    pub fn end_request(&self, id: RequestId) {
        for ids in self.project_requests.write().values_mut() {
            ids.retain(|entry| *entry != id);
        }
        self.watch_requests.lock().retain(|_, ids| {
            ids.retain(|entry| *entry != id);
            !ids.is_empty()
        });
        self.requests.end(id);
    }

    /// Cancels request `id`, also when it has not begun yet (it then starts out cancelled).
    pub fn cancel_request(&self, id: RequestId) {
        self.requests.cancel(id);
    }

    /// The lock an open of `window` holds from its check for the current project to its
    /// insert: two opens racing (a double click, a launch path and a restore) would each start
    /// an index, language servers and watchers, and the second would replace the first unclosed.
    pub(crate) fn opening(&self, window: &str) -> Arc<parking_lot::Mutex<()>> {
        self.open_locks.lock().entry(window.to_owned()).or_default().clone()
    }

    pub(crate) fn insert_project(&self, window: &str, project: Arc<Project>) {
        self.projects.write().insert(window.to_owned(), project);
    }
}

impl Host {
    /// Lists the JDKs added by hand (global Settings › SDKs) with the detected ones.
    pub fn apply_added_jdks(&self) {
        let homes = self.global_settings.effective().languages.java.added_jdks;
        ide_sdk::java::set_added_jdks(homes.into_iter().map(PathBuf::from));
    }

    /// Global Settings › Version Control › Git › Path to Git executable, for git started outside
    /// a project's repositories (clone, init, agents, gh, plugins). A project's own value stays
    /// with its repositories ([`Project::repos`]).
    pub fn apply_git_executable(&self) {
        let exe = self.global_settings.read_effective(|s| s.vcs.git.executable.trim().to_owned());
        ide_vcs::set_default_git_executable((!exe.is_empty()).then(|| Path::new(&exe)));
    }

    /// Re-applies `agents.idleReleaseMinutes` to every open project and headless automation agent manager.
    pub fn notify_agent_idle_release_changed(&self) {
        for project in self.projects() {
            project.agents.notify_idle_release_changed();
        }
        self.automations.notify_idle_release_changed();
    }

    /// Settings › Version Control › Git › Enable Git integration, as it applies to `window`
    /// (its project's effective value, the global one without a project).
    pub fn git_enabled(&self, window: &str) -> bool {
        match self.project(window) {
            Ok(project) => project.git_enabled(),
            Err(_) => self.global_settings.read_effective(|s| s.vcs.git.enabled),
        }
    }

    /// Fails while Git integration is switched off for `window`: commands that start git
    /// outside the project's repositories (clone, init, an external log) check it first.
    pub fn ensure_git_enabled(&self, window: &str) -> IdeResult<()> {
        if self.git_enabled(window) {
            Ok(())
        } else {
            Err(ide_core::IdeError::unavailable("Git integration is disabled in Settings › Version Control › Git"))
        }
    }
}

/// Where language servers' stderr is saved: `<dir>/<server>.log`.
pub fn set_language_server_log_dir(dir: std::path::PathBuf) {
    ide_lsp::set_server_log_dir(dir);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn detached_close_releases_the_project_before_a_reopen() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("main.rs"), "fn main() {}\n").unwrap();
        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        let project = Arc::downgrade(&host.open_project("main", &root).unwrap());
        host.close_project_detached("main");
        assert!(host.project("main").is_err());
        // The project (its file watcher and index database) is dropped off the closing thread, but
        // before opening a project waits out the close.
        host.wait_detached_closes();
        assert!(project.upgrade().is_none(), "the closed project is dropped");
        host.open_project("main", &root).unwrap();
        host.close_project("main");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_interrupted_tool_install_is_recovered_at_start() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let config = HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) };
        let tools = ide_tools::tools_dir(&config.local_data_dir);
        std::fs::create_dir_all(tools.join(".previous-gopls")).unwrap();
        std::fs::write(tools.join(".previous-gopls/.openidea-tool.json"), "{}").unwrap();
        let _host = Host::new(config);
        assert!(tools.join("gopls/.openidea-tool.json").is_file());
        assert!(!tools.join(".previous-gopls").exists());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_project_is_shared_while_another_window_shows_it() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir(&root).unwrap();
        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        host.open_project("main", &root).unwrap();
        assert!(!ops::project::project_shared(&host, "main"));
        host.open_project("mobile-a-main", &root).unwrap();
        assert!(ops::project::project_shared(&host, "main"));
        assert!(ops::project::project_shared(&host, "mobile-a-main"));
        host.close_project("mobile-a-main");
        assert!(!ops::project::project_shared(&host, "main"));
        host.close_project("main");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn retained_project_survives_switch_and_disconnect_until_explicit_close() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let (a, b) = (base.join("a"), base.join("b"));
        std::fs::create_dir(&a).unwrap();
        std::fs::create_dir(&b).unwrap();
        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        let phone = "mobile-a-main";
        let first = host.open_project(phone, &a).unwrap();
        let held_a = host.retain_project(&first);
        assert!(ops::project::project_shared(&host, phone));
        let second = host.open_project(phone, &b).unwrap();
        let held_b = host.retain_project(&second);
        assert!(Arc::ptr_eq(&host.open_project(phone, &a).unwrap(), &first));
        assert_eq!(host.retain_project(&first), held_a);
        host.close_project(phone);
        assert_eq!(first.views.windows(), [held_a.as_str()]);
        assert_eq!(host.projects().len(), 2);
        let file = a.join("notes.txt");
        std::fs::write(&file, "initial").unwrap();
        let doc = first.documents.open(&file).unwrap().id;
        first.documents.replace_all(doc, "from phone").unwrap();
        host.close_retained_project(&held_a).await.unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "from phone");
        assert!(first.closed.is_cancelled());
        assert!(!second.closed.is_cancelled());
        assert_eq!(host.retain_project(&first), held_a);
        assert!(host.project(&held_a).is_err());
        let file = b.join("notes.txt");
        std::fs::write(&file, "initial").unwrap();
        let doc = second.documents.open(&file).unwrap().id;
        second.documents.replace_all(doc, "from phone").unwrap();
        std::fs::write(&file, "external edit").unwrap();
        assert!(host.close_retained_project(&held_b).await.is_err());
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "external edit");
        assert!(host.project(&held_b).unwrap().documents.is_dirty(doc).unwrap());
        host.close_project(&held_b);
    }

    async fn minimal_debug_adapter<S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static>(
        stream: S,
    ) {
        use ide_jsonrpc::framing;
        use serde_json::{Value, json};
        use tokio::io::BufReader;

        let (r, mut w) = tokio::io::split(stream);
        let mut r = BufReader::new(r);
        let mut seq = 1000;
        while let Ok(Some(body)) = framing::read_message(&mut r).await {
            let msg: Value = serde_json::from_slice(&body).unwrap();
            if msg["type"] != "request" {
                continue;
            }
            let cmd = msg["command"].as_str().unwrap_or_default();
            seq += 1;
            let resp = json!({
                "seq": seq,
                "type": "response",
                "request_seq": msg["seq"],
                "command": cmd,
                "success": true,
                "body": if cmd == "initialize" {
                    json!({"supportsConfigurationDoneRequest": true})
                } else {
                    json!({})
                }
            });
            if framing::write_message(&mut w, &serde_json::to_vec(&resp).unwrap()).await.is_err() {
                break;
            }
            if cmd == "initialize" {
                seq += 1;
                let ev = json!({"seq": seq, "type": "event", "event": "initialized"});
                if framing::write_message(&mut w, &serde_json::to_vec(&ev).unwrap()).await.is_err() {
                    break;
                }
            }
            if cmd == "disconnect" {
                break;
            }
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn closing_project_during_debug_start_cancels_the_launch_and_keeps_other_windows() {
        use ide_dap::adapter::{AdapterIo, AdapterLauncher, AdapterSpec, LaunchFuture};

        struct BlockingLauncher {
            blocked_cwd: PathBuf,
            entered: Arc<tokio::sync::Notify>,
            release: Arc<tokio::sync::Notify>,
        }

        impl AdapterLauncher for BlockingLauncher {
            fn launch(&self, spec: AdapterSpec, _reuse: Option<u16>) -> LaunchFuture {
                let block = spec.cwd == self.blocked_cwd;
                let entered = self.entered.clone();
                let release = self.release.clone();
                Box::pin(async move {
                    if block {
                        entered.notify_one();
                        let _ = tokio::time::timeout(std::time::Duration::from_secs(5), release.notified()).await;
                    }
                    let (client, server) = tokio::io::duplex(1 << 16);
                    tokio::spawn(minimal_debug_adapter(server));
                    let (r, w) = tokio::io::split(client);
                    Ok(AdapterIo {
                        launch_after_configuration: false,
                        reader: Box::new(r),
                        writer: Box::new(w),
                        child: None,
                        port: None,
                        stderr: Arc::default(),
                        program_output: None,
                        elevated: None,
                    })
                })
            }
        }

        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root_a = base.join("proj-a");
        let root_b = base.join("proj-b");
        std::fs::create_dir(&root_a).unwrap();
        std::fs::create_dir(&root_b).unwrap();

        let entered = Arc::new(tokio::sync::Notify::new());
        let release = Arc::new(tokio::sync::Notify::new());
        let mut host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        host.debugger = ide_dap::DebugManager::with_launcher(
            host.languages.clone(),
            Arc::new(BlockingLauncher {
                blocked_cwd: root_a.clone(),
                entered: entered.clone(),
                release: release.clone(),
            }),
        );
        let host = Arc::new(host);
        host.open_project("main", &root_a).unwrap();
        host.set_project_trust(&root_a, true, false).await.unwrap();
        host.open_project("other", &root_b).unwrap();
        host.set_project_trust(&root_b, true, false).await.unwrap();

        let launch_cfg = |cwd: &Path| ide_dap::LaunchConfig {
            name: "app".into(),
            adapter: "codelldb".into(),
            request: "launch".into(),
            program: Some("/bin/true".into()),
            args: vec![],
            cwd: Some(cwd.into()),
            env: Default::default(),
            extra_json: None,
            elevated: false,
        };

        let other_id = ops::debug::debug_start(&host, "other", launch_cfg(&root_b)).await.unwrap();
        let start_a = tokio::spawn({
            let host = host.clone();
            let cfg = launch_cfg(&root_a);
            async move { ops::debug::debug_start(&host, "main", cfg).await }
        });

        tokio::time::timeout(std::time::Duration::from_secs(5), entered.notified()).await.unwrap();
        host.close_project("main");
        release.notify_waiters();

        let result = tokio::time::timeout(std::time::Duration::from_secs(5), start_a).await.unwrap().unwrap();
        assert_eq!(
            result.as_ref().map_err(|e| e.kind),
            Err(ide_core::error::ErrorKind::Cancelled),
            "debug_start should fail as cancelled when project closes mid-launch, got {result:?}"
        );
        assert!(host.debugger.sessions(Some("main")).is_empty(), "closed window must have no live debug sessions");
        assert_eq!(
            host.debugger.sessions(Some("other")).into_iter().map(|s| s.id).collect::<Vec<_>>(),
            vec![other_id],
            "other window's debug session must remain alive"
        );

        host.close_project("other");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn closing_project_during_cargo_debug_build_cancels_build_and_skips_adapter() {
        use ide_dap::adapter::{AdapterIo, AdapterLauncher, AdapterSpec, LaunchFuture};
        use std::sync::atomic::{AtomicUsize, Ordering};

        struct CountingLauncher(Arc<AtomicUsize>);

        impl AdapterLauncher for CountingLauncher {
            fn launch(&self, _spec: AdapterSpec, _reuse: Option<u16>) -> LaunchFuture {
                self.0.fetch_add(1, Ordering::SeqCst);
                let (client, server) = tokio::io::duplex(1 << 16);
                tokio::spawn(minimal_debug_adapter(server));
                let (r, w) = tokio::io::split(client);
                Box::pin(async move {
                    Ok(AdapterIo {
                        launch_after_configuration: false,
                        reader: Box::new(r),
                        writer: Box::new(w),
                        child: None,
                        port: None,
                        stderr: Arc::default(),
                        program_output: None,
                        elevated: None,
                    })
                })
            }
        }

        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("rust-proj");
        let marker = root.join("build-script.pid");
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::write(
            root.join("Cargo.toml"),
            "[package]\nname = \"slowbuild\"\nversion = \"0.1.0\"\nedition = \"2021\"\n",
        )
        .unwrap();
        std::fs::write(
            root.join("build.rs"),
            format!(
                "fn main() {{\n    std::fs::write({:?}, std::process::id().to_string()).unwrap();\n    std::thread::sleep(std::time::Duration::from_secs(5));\n}}\n",
                marker
            ),
        )
        .unwrap();
        std::fs::write(root.join("src/main.rs"), "fn main() {}\n").unwrap();

        let launches = Arc::new(AtomicUsize::new(0));
        let mut host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        host.debugger =
            ide_dap::DebugManager::with_launcher(host.languages.clone(), Arc::new(CountingLauncher(launches.clone())));
        let host = Arc::new(host);
        host.open_project("main", &root).unwrap();
        host.set_project_trust(&root, true, false).await.unwrap();

        let cfg = ide_dap::LaunchConfig {
            name: "cargo build".into(),
            adapter: "codelldb".into(),
            request: "launch".into(),
            program: None,
            args: vec![],
            cwd: Some(root.clone().into()),
            env: Default::default(),
            extra_json: Some(serde_json::json!({ "cargo": { "args": ["build", "--bin", "slowbuild"] } }).to_string()),
            elevated: false,
        };
        let start = tokio::spawn({
            let host = host.clone();
            async move { ops::debug::debug_start(&host, "main", cfg).await }
        });

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
        let build_pid: u32 = loop {
            if let Ok(text) = std::fs::read_to_string(&marker)
                && let Ok(pid) = text.trim().parse::<u32>()
            {
                break pid;
            }
            assert!(std::time::Instant::now() < deadline, "cargo build script never started");
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        };

        host.close_project_detached("main");
        let result = tokio::time::timeout(std::time::Duration::from_secs(10), start).await.unwrap().unwrap();
        host.wait_detached_closes();
        assert_eq!(
            result.as_ref().map_err(|e| e.kind),
            Err(ide_core::error::ErrorKind::Cancelled),
            "cargo build debug_start should be cancelled on close, got {result:?}"
        );
        assert_eq!(launches.load(Ordering::SeqCst), 0, "adapter must not be launched after close");
        assert!(host.debugger.sessions(Some("main")).is_empty(), "no session may be registered after close");
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
        while ide_core::process::process_alive(build_pid) {
            assert!(std::time::Instant::now() < deadline, "cargo build script pid {build_pid} outlived cancellation");
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn closing_last_project_retires_shared_gradle_daemon_registry_and_exit_retires_all() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let proj_a = base.join("gradle-a");
        let proj_b = base.join("gradle-b");
        for dir in [&proj_a, &proj_b] {
            std::fs::create_dir_all(dir.join("gradle/wrapper")).unwrap();
            std::fs::write(
                dir.join("gradle/wrapper/gradle-wrapper.properties"),
                r"distributionUrl=https\://services.gradle.org/distributions/gradle-8.10.2-openidea-test-bin.zip\n",
            )
            .unwrap();
        }

        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        host.open_project("win-a", &proj_a).unwrap();
        host.open_project("win-b", &proj_b).unwrap();

        let mut env_a = std::collections::BTreeMap::new();
        let mut env_b = std::collections::BTreeMap::new();
        let reg_a = ide_core::gradle_daemon::prepare_gradle_env(Some(&proj_a), &proj_a, "./gradlew", &mut env_a)
            .expect("global gradle daemon manager available");
        let reg_b = ide_core::gradle_daemon::prepare_gradle_env(Some(&proj_b), &proj_b, "./gradlew", &mut env_b)
            .expect("global gradle daemon manager available");
        assert_eq!(reg_a, reg_b, "both open projects using the same wrapper share a daemon registry");

        let version_dir = reg_a.join("8.10.2");
        std::fs::create_dir_all(&version_dir).unwrap();
        let reg_file = version_dir.join("registry.bin");
        std::fs::write(&reg_file, b"registry").unwrap();

        // Closing one project leaves the shared daemon registry active for the other open window.
        host.close_project("win-a");
        assert!(reg_file.exists(), "shared daemon registry must stay alive while win-b is still open");

        // Closing the last project using that installation retires the registry immediately.
        host.close_project("win-b");
        assert!(!reg_file.exists(), "closing the last project must remove registry.bin so idle daemons expire");

        // Opening a project again and exiting the host retires all tracked registries via stop_processes_on_exit.
        host.open_project("win-a", &proj_a).unwrap();
        let mut env_c = std::collections::BTreeMap::new();
        let reg_c = ide_core::gradle_daemon::prepare_gradle_env(Some(&proj_a), &proj_a, "./gradlew", &mut env_c)
            .expect("fresh registry after reopen");
        assert_ne!(reg_c, reg_a);
        let reg_file_c = reg_c.join("8.10.2").join("registry.bin");
        std::fs::create_dir_all(reg_file_c.parent().unwrap()).unwrap();
        std::fs::write(&reg_file_c, b"registry").unwrap();

        host.stop_processes_on_exit();
        assert!(!reg_file_c.exists(), "stop_processes_on_exit must retire all IDE-owned daemon registries");
        host.close_project("win-a");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn stop_debug_sessions_on_exit_stops_sessions_of_every_window() {
        use ide_dap::adapter::{AdapterIo, AdapterLauncher, AdapterSpec, LaunchFuture};

        struct ExitLauncher;

        impl AdapterLauncher for ExitLauncher {
            fn launch(&self, _spec: AdapterSpec, _reuse: Option<u16>) -> LaunchFuture {
                let (client, server) = tokio::io::duplex(1 << 16);
                tokio::spawn(minimal_debug_adapter(server));
                let (r, w) = tokio::io::split(client);
                Box::pin(async move {
                    Ok(AdapterIo {
                        launch_after_configuration: false,
                        reader: Box::new(r),
                        writer: Box::new(w),
                        child: None,
                        port: None,
                        stderr: Arc::default(),
                        program_output: None,
                        elevated: None,
                    })
                })
            }
        }

        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("proj");
        std::fs::create_dir(&root).unwrap();

        let mut host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        host.debugger = ide_dap::DebugManager::with_launcher(host.languages.clone(), Arc::new(ExitLauncher));
        let host = Arc::new(host);
        host.open_project("main", &root).unwrap();
        host.set_project_trust(&root, true, false).await.unwrap();

        let cfg = ide_dap::LaunchConfig {
            name: "app".into(),
            adapter: "codelldb".into(),
            request: "launch".into(),
            program: Some("/bin/true".into()),
            args: vec![],
            cwd: Some(root.clone().into()),
            env: Default::default(),
            extra_json: None,
            elevated: false,
        };
        let id = ops::debug::debug_start(&host, "main", cfg).await.unwrap();
        assert_eq!(
            host.debugger.sessions(None).into_iter().map(|s| s.id).collect::<Vec<_>>(),
            vec![id],
            "a session must be live before exit"
        );

        // Called from a blocking thread, as the desktop event loop does on exit.
        let done = tokio::task::spawn_blocking({
            let host = host.clone();
            move || host.stop_debug_sessions_on_exit()
        });
        tokio::time::timeout(std::time::Duration::from_secs(15), done).await.unwrap().unwrap();
        assert!(host.debugger.sessions(None).is_empty(), "exit must stop debug sessions of every window");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn clients_left_cancels_only_the_departing_wizards_request_before_a_project_opens() {
        let temp = tempfile::tempdir().unwrap();
        let host = Host::new(HostConfig::for_test(temp.path()));
        let first = host.begin_window_request("first|main", RequestId(1));
        let second = host.begin_window_request("second|main", RequestId(2));
        host.clients_left(&|w| w.starts_with("first|"), &|w| w.starts_with("second|"), false);
        assert!(first.is_cancelled());
        assert!(!second.is_cancelled());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_closed_window_stops_only_its_own_watches() {
        let temp = tempfile::tempdir().unwrap();
        let host = Host::new(HostConfig { owner: |_| "main", ..HostConfig::for_test(temp.path()) });
        let begin = |window: &str, id| host.begin_window_request(window, RequestId(id));
        let (watch, other, work) = (begin("diff-main-0", 1), begin("diff-main-1", 2), begin("diff-main-0", 3));
        host.watch_until_closed("diff-main-0", RequestId(1));
        host.watch_until_closed("diff-main-1", RequestId(2));

        host.window_closed("diff-main-0");
        assert!(watch.is_cancelled());
        assert!(!other.is_cancelled(), "another window still shows its stream");
        assert!(!work.is_cancelled(), "work the window started goes on");

        host.end_request(RequestId(2));
        assert!(host.watch_requests.lock().is_empty());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn clients_left_unsubscribes_gone_windows_agent_sinks_and_keeps_connected_clients() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir(&root).unwrap();
        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        let win_a = "desk1.project-1|main";
        let win_b = "desk1.project-2|main";
        let project = host.open_project(win_a, &root).unwrap();
        host.open_project(win_b, &root).unwrap();

        ops::agent::agent_subscribe(&host, win_a, ops::Channel::new(|_| {}), "project-1".into()).unwrap();
        ops::agent::agent_subscribe(&host, win_a, ops::Channel::new(|_| {}), "editor-1".into()).unwrap();
        ops::agent::agent_subscribe(&host, win_b, ops::Channel::new(|_| {}), "project-2".into()).unwrap();

        let subs = project.agents.subscribers();
        assert!(subs.contains(&format!("{win_a}/project-1")));
        assert!(subs.contains(&format!("{win_a}/editor-1")));
        assert!(subs.contains(&format!("{win_b}/project-2")));

        host.clients_left(&|w| w.starts_with("desk1.project-1|"), &|w| w.starts_with("desk1.project-2|"), false);

        let subs_after = project.agents.subscribers();
        assert!(
            !subs_after.contains(&format!("{win_a}/project-1")),
            "gone client's primary agent sink leaked: {subs_after:?}"
        );
        assert!(
            !subs_after.contains(&format!("{win_a}/editor-1")),
            "gone client's auxiliary agent sink leaked: {subs_after:?}"
        );
        assert!(
            subs_after.contains(&format!("{win_b}/project-2")),
            "connected client's agent sink was dropped: {subs_after:?}"
        );

        // If a client of the same window scope is already connected again, a stale cleanup must not drop it.
        ops::agent::agent_subscribe(&host, win_a, ops::Channel::new(|_| {}), "project-1".into()).unwrap();
        host.clients_left(&|w| w.starts_with("desk1.project-1|"), &|w| w.starts_with("desk1.project-1|"), false);
        assert!(
            project.agents.subscribers().contains(&format!("{win_a}/project-1")),
            "reconnected client's agent sink must survive stale cleanup"
        );

        host.close_project(win_a);
        host.close_project(win_b);
    }
}
