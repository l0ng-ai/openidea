//! One open project folder: documents, index, language servers, repositories,
//! watchers and the per-project services, opened by [`crate::Host::open_project`].

use crate::Host;
use crate::trust::TrustStore;
use ide_core::workflow_settings::VcsMappings;
use ide_core::{CancellationToken, IdeError, IdeEvent, IdeResult, LanguageId, SharedSink};
use ide_index::ProjectIndex;
use ide_language::{FileTypes, LanguageRegistry, SyntaxCache};
use ide_lsp::LspManager;
use ide_syntax::StructureService;
use ide_text::{AppliedChange, ByteEdit};
use ide_vcs::{Backend, BackendProvider, FileStatus, Repo, Repos};
use ide_vfs::Watcher;
use ide_workspace::documents::DocumentObserver;
use ide_workspace::unity::editor::UnityEditor;
use ide_workspace::unity::pipeline::UnityPipeline;
use ide_workspace::{DocumentInfo, Documents, FileMoves, LocalHistory, ProjectRoots, SettingsStore, SourceFolder};
use parking_lot::{Mutex, RwLock};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

type RunConfigsFlight =
    crate::singleflight::Singleflight<(u64, Option<Vec<String>>), IdeResult<Vec<ide_run::RunConfig>>>;
type VcsStatusFlight = crate::singleflight::Singleflight<crate::ops::vcs::VcsStatusKey, IdeResult<Vec<FileStatus>>>;
type LibrariesFlight = crate::singleflight::StreamSingleflight<
    (u64, String, u64),
    Vec<ide_sdk::libraries::LibraryGroup>,
    Vec<ide_sdk::libraries::LibraryGroup>,
>;

/// [`Project::excluded_dirs`] and what it was computed from.
struct ExcludedDirs {
    epoch: u64,
    exclude: Vec<String>,
    ignored: Vec<String>,
    structure: ide_core::settings::ProjectStructureSettings,
    maven: ide_core::settings::MavenSettings,
    detected: Vec<SourceFolder>,
    external: Vec<SourceFolder>,
    members: BTreeMap<PathBuf, Vec<String>>,
    globs: Vec<String>,
    generation: u64,
    matcher: Arc<globset::GlobSet>,
}

/// Short-lived cache of the project's agent observability catalog (MCP servers, skills, memories,
/// agent plugins, IDE WASM plugins) so high-frequency `agent_session_observability` refreshes
/// during streaming turns avoid repeated filesystem discovery.
pub(crate) struct CachedObservabilityCatalog {
    pub(crate) catalog: Arc<ide_agent::ObservabilityCatalog>,
    pub(crate) fingerprint: String,
    pub(crate) generation: u64,
    pub(crate) built_at: std::time::Instant,
}

/// The parsed workspace observability index, reused while its file keeps the same size and mtime.
pub(crate) struct CachedObservabilityIndex {
    pub(crate) stamp: Option<(u64, Option<std::time::SystemTime>)>,
    pub(crate) records: std::collections::BTreeMap<String, ide_agent::ObservabilityIndexRecord>,
}

/// Everything bound to one open project folder.
pub struct Project {
    pub(crate) trusted: Arc<AtomicBool>,
    pub(crate) files_events_active: Arc<AtomicBool>,
    /// Cancelled synchronously when this project incarnation begins closing.
    pub(crate) closed: CancellationToken,
    /// Stops the background unwatched-document sync loop; cancelled with `closed`.
    unwatched_sync: CancellationToken,
    pub root: PathBuf,
    /// The project's event sink: every window it is open in ([`Self::views`]), recording
    /// diagnostics once.
    pub sink: SharedSink,
    /// The windows the project is open in.
    pub views: Arc<crate::ProjectViews>,
    /// The app's language definitions with this project's File Types applied.
    pub languages: Arc<LanguageRegistry>,
    pub settings: Arc<SettingsStore>,
    pub documents: Arc<Documents>,
    pub(crate) plugin_diagnostics: Arc<crate::plugins::diagnostics::Diagnostics>,
    pub history: Arc<LocalHistory>,
    /// Android resource files parsed by earlier queries; empty without Android modules.
    pub(crate) android_resources: Mutex<ide_build::android_resources::ResourceIndex>,
    /// Entries of the External Libraries archives, for Files with non-project items.
    pub(crate) library_files: crate::ops::library_files::Cache,
    pub(crate) library_classes: crate::ops::library_classes::Cache,
    pub(crate) library_roots: crate::ops::java::LibraryRootsCache,
    /// The runs of run configurations, for the MCP run tools.
    pub(crate) config_runs: Arc<crate::mcp::run::config_runs::ConfigRuns>,
    /// Undo stack of file move / rename refactorings.
    pub moves: FileMoves,
    /// Per refactoring in [`Self::moves`], where it put Git index entries: its undo moves only these back.
    pub(crate) index_moves: parking_lot::Mutex<std::collections::HashMap<u32, std::collections::HashSet<PathBuf>>>,
    pub index: Arc<ProjectIndex>,
    pub lsp: Arc<LspManager>,
    /// Git repositories: the one containing the project root and those nested below it.
    pub repos: Arc<RwLock<Repos>>,
    /// Working copies of the other version control systems ([`Host::with_vcs_provider`]) holding
    /// the project root or a content root. Found in a trusted project only: answering may run
    /// the system's client, and a `P4CONFIG` can name a program as its server.
    pub backends: Arc<RwLock<Vec<Arc<dyn Backend>>>>,
    pub(crate) vcs_providers: Arc<[Arc<dyn BackendProvider>]>,
    /// Held for a whole scan of `backends`, so overlapping scans (project open, trust change)
    /// finish in turn and the last one reads the current trust.
    backend_scan: Arc<Mutex<()>>,
    /// Set by a Retry that dropped repositories, until a scan updates the metadata watches.
    repos_retried: Arc<AtomicBool>,
    /// True once the initial background `scan_repositories` pass has completed so `ide-agent`
    /// can safely reuse `self.repos` instead of re-walking the filesystem.
    repos_scanned: Arc<AtomicBool>,
    /// Folders with a working-copy marker that a scan did not make roots (svn missing, a format
    /// it cannot read), with the marker's time then: saving files there does not scan again
    /// until the marker or the svn settings change.
    unresolved_markers: Arc<Mutex<HashMap<PathBuf, Option<std::time::SystemTime>>>>,
    /// How svn runs for this project (Settings › Version Control › Subversion, its prompts);
    /// `None` without Subversion support.
    pub svn: Option<Arc<ide_svn::SvnContext>>,
    /// Explicitly opened external logs remain read-only and outside project indexing.
    pub(crate) external_log_repos: RwLock<Vec<Arc<Repo>>>,
    /// Incrementally maintained syntax trees of the open documents.
    pub syntax: Arc<SyntaxCache>,
    /// Tree-sitter structure queries (LSP fallback) over `syntax`.
    pub structure: Arc<StructureService>,
    /// Roots auto-detected from build files; see [`Project::roots`].
    pub detected_roots: Arc<RwLock<Vec<SourceFolder>>>,
    /// Roots detected in the Maven modules outside the project (linked POMs, `../` reactor
    /// modules); see [`external_maven_roots`].
    external_roots: Arc<RwLock<Vec<SourceFolder>>>,
    /// Where Maven runs for each POM ([`ide_build::maven::reactor_dirs`]), from the last build model.
    pub(crate) maven_dirs: RwLock<MavenDirs>,
    /// The excluded folders of the workspace's other projects; see [`member_exclusions`].
    pub(crate) member_excludes: MemberExcludes,
    /// What java-analyzer leaves out of those projects; see [`java_import_exclusions`].
    member_java_exclusions: MemberExcludes,
    /// OpenIDEA's own runtime directories (`data_dir`, `local_data_dir`, and the server's
    /// `logs`/`run`/`server`), excluded whenever they sit inside a watched root so opening `~`
    /// or `/` cannot watch, index or snapshot the IDE's own state.
    internal_dirs: Vec<PathBuf>,
    /// The roots language servers serve besides the project folder (content roots, workspace
    /// projects); a file's framework UI mode looks for markers up to the one holding it.
    framework_roots: FrameworkRoots,
    /// Last reported trust state of attached workspace members, so trust changes on an
    /// attached-only root still emit `ProjectTrustChanged` for the workspace window.
    pub(crate) member_trust: RwLock<BTreeMap<PathBuf, bool>>,
    /// Per-project cache directory (build tool sync results…).
    pub cache_dir: PathBuf,
    /// Pending launches and retained snapshots, scoped to each workspace project.
    pub(crate) java_launches: crate::ops::java::cache::Sessions,
    /// Reasons this window was already told why Kotlin is debugged with kotlin-debug-adapter.
    pub(crate) kotlin_debug_notices: Mutex<HashSet<&'static str>>,
    /// What the last builds reported, for the next ones to replace.
    pub(crate) build_problems: Arc<crate::build_problems::BuildProblems>,
    pub(crate) reported_files: crate::build_problems::ReportedFiles,
    /// The completion only some plugins asked to complete again ([`crate::ops::lsp::lsp_completion`]).
    pub(crate) completion_session: Mutex<Option<crate::ops::lsp::CompletionSession>>,
    pub(crate) starter_session: Mutex<Option<crate::ops::build::StarterSession>>,
    /// Database tool window: data sources and their connections.
    pub db: Arc<ide_db::DbManager>,
    /// HTTP Client responses (IDEA's `.idea/httpRequests`), in the app data dir.
    pub http_history: Arc<ide_http::History>,
    /// HTTP Client cookies kept between requests, in the app data dir: they hold session credentials.
    pub http_cookies: Arc<ide_http::CookieJar>,
    /// Session variables from `client.global.set` in `.http` response handlers.
    pub http_globals: Arc<Mutex<std::collections::HashMap<String, String>>>,
    /// OAuth 2.0 access tokens of `$auth.token("id")` in `.http` files, in memory only.
    pub http_auth: Arc<ide_http::TokenStore>,
    /// Coding agent tasks (Agents tool window).
    pub agents: Arc<ide_agent::AgentManager>,
    pub(crate) statuslines: Mutex<HashMap<String, crate::ops::agent::StatuslineSlot>>,
    /// Native notebooks and owned kernels, scoped to this project incarnation.
    pub notebooks: Arc<crate::notebook::NotebookService>,
    /// The connection to the Unity Editor; polled once the UI first asks for its state.
    pub(crate) unity_editor: Arc<UnityEditor>,
    /// The Unity Editor's com.unity.pipeline service; polled once the UI first asks for its state.
    pub(crate) unity_pipeline: Arc<UnityPipeline>,
    /// Flutter's devices; its daemon starts when the UI first asks for them.
    pub(crate) flutter: ide_flutter::FlutterDaemon,
    /// Flutter DevTools; its server starts when the UI first asks for it.
    pub(crate) devtools: ide_flutter::ToolServer,
    /// Flutter Widget Preview; its server starts when its tool window first opens.
    pub(crate) widget_preview: ide_flutter::ToolServer,
    /// Resident JVM worker for Android XML / Compose layout preview; lazily started on first render.
    pub(crate) android_preview: Arc<ide_android_preview::worker::PreviewWorker>,
    pub(crate) kotlin_bridge: Option<Arc<crate::kotlin_bridge::KotlinBridge>>,
    pub(crate) phpstan: Option<Arc<crate::phpstan::Phpstan>>,
    pub(crate) swiftlint: Option<Arc<crate::swiftlint::SwiftLint>>,
    pub(crate) tsc_watch: Option<Arc<crate::tsc_watch::TscWatch>>,
    pub(crate) watcher: Arc<Watcher>,
    /// Watchers of the Project Structure content roots outside the project folder.
    pub(crate) content_watchers: Mutex<Vec<(PathBuf, Watcher)>>,
    /// Watchers of folders outside the project that language servers registered file
    /// watchers for (a virtualenv elsewhere, a path dependency).
    #[cfg(not(windows))]
    lsp_watchers: Mutex<Vec<(PathBuf, Watcher)>>,
    #[cfg(windows)]
    lsp_watchers: Mutex<ide_vfs::RecursiveWatchSet>,
    pub(crate) _scratch_watcher: Option<Watcher>,
    /// Git metadata of repositories whose git directory lies outside the project folder.
    pub(crate) git_metadata: Option<Arc<ide_vcs::MetadataWatch>>,
    /// Picks up data sources edited on disk outside the Database tool window.
    _db_sources_watch: Option<ide_db::SourcesWatch>,
    /// The Plots tool window's folder watch, started by the first Python run ([`crate::ops::plots`]).
    pub(crate) plots_watch: Mutex<Option<notify::RecommendedWatcher>>,
    /// Coalesces overlapping `run_configs` detections for this project.
    pub(crate) run_configs_flight: Arc<RunConfigsFlight>,
    /// Coalesces overlapping full `vcs_status` walks for this project.
    pub(crate) vcs_status_flight: Arc<VcsStatusFlight>,
    /// Keeps open revision documents of a moving revision on what it names now.
    pub(crate) revision_documents: Arc<crate::ops::vcs::RevisionDocuments>,
    /// Coalesces overlapping `sdk_project_libraries` streams for this project.
    pub(crate) libraries_flight: Arc<LibrariesFlight>,
    /// [`Self::exclude_globs`] last compiled for library scans, with the inputs it came from.
    excluded_dirs: Mutex<Option<ExcludedDirs>>,
    /// Bumped when an input of [`Self::exclude_globs`] on disk may have changed (a build or workspace file).
    exclusions_epoch: Arc<std::sync::atomic::AtomicU64>,
    /// [`groovy_exclusions_key`] the language servers were last configured with.
    groovy_exclusions: Arc<Mutex<Vec<String>>>,
    /// Cached agent observability catalog, invalidated on settings/asset changes or TTL expiry.
    pub(crate) observability_catalog: Mutex<Option<CachedObservabilityCatalog>>,
    /// Serializes workspace observability index read -> snapshot -> write -> ack transactions.
    pub(crate) observability_index_lock: Arc<Mutex<()>>,
    /// Parsed workspace observability index, invalidated by the index file's size/mtime.
    pub(crate) observability_index: Arc<Mutex<Option<CachedObservabilityIndex>>>,
    /// Keeps `ide_sdk::libraries` watcher-backed caches active while `watcher` is healthy.
    pub(crate) _library_watch: Arc<Mutex<Option<ide_sdk::libraries::WatchedLibraryRoot>>>,
    /// A LightEdit window's loose files ([`Host::open_light`]): global settings only,
    /// nothing indexed, no repositories or project services, and language servers only for
    /// the files trusted on their own.
    pub light: bool,
    trust: Arc<crate::trust::TrustStore>,
}

/// Default local/TCP Docker endpoint from Services (`docker.json`), ignoring disconnected
/// or SSH-tunnelled endpoints that cannot be passed directly to a background language server.
fn default_docker_endpoint(data_dir: &Path) -> ide_docker::DockerEndpoint {
    ide_docker::load_settings(data_dir)
        .connections
        .into_iter()
        .find(|c| !c.disconnected && !matches!(c.endpoint, ide_docker::DockerEndpoint::Ssh { .. }))
        .map(|c| c.endpoint)
        .unwrap_or_default()
}

/// Environment of the default Docker endpoint for the Dockerfile language servers. They run the
/// `docker` on `PATH`, also when the engine chosen in Settings cannot be used.
fn dockerfile_server_env(data_dir: &Path) -> BTreeMap<String, String> {
    let endpoint = default_docker_endpoint(data_dir);
    ide_docker::run_env(&endpoint).unwrap_or_else(|_| endpoint.env_vars())
}

/// clangd reads the active CMake profile's `compile_commands.json`, as CLion's code insight follows
/// its profile switcher, instead of one it would find by itself in a parent folder or its `build/`
/// (another profile's, or a stale one). Left alone: an explicit `--compile-commands-dir`, a
/// `compile_commands.json` at the project root or a `.clangd` naming a `CompilationDatabase` (the
/// user chose), and a build directory not configured yet (clangd searches as usual meanwhile; the
/// window restarts it once the profile is configured).
fn configure_clangd_database(
    cfg: &mut ide_language::LanguageServerConfig,
    root: &Path,
    settings: &ide_core::settings::Settings,
) {
    if cfg.name != "clangd" || cfg.args.iter().any(|a| a.starts_with("--compile-commands-dir")) {
        return;
    }
    let chosen = root.join("compile_commands.json").is_file()
        || std::fs::read_to_string(root.join(".clangd")).is_ok_and(|t| t.contains("CompilationDatabase"));
    if chosen {
        return;
    }
    let Some(dir) = ide_run::cmake_active_build_dir(root, &settings.cmake, &settings.toolchains) else { return };
    if dir.join("compile_commands.json").is_file() {
        cfg.args.push(format!("--compile-commands-dir={}", dir.display()));
    }
}

/// The libraries java-analyzer gets: Project Structure's, plus the `WEB-INF/lib` of each Web
/// facet, or of the web folder holding `WEB-INF/web.xml` in a project that configures none. A
/// build puts those JARs on the classpath and jdtls gets them as referenced libraries.
fn java_analyzer_libraries(
    root: &Path,
    structure: &ide_core::settings::ProjectStructureSettings,
) -> Vec<ide_core::settings::ProjectLibrary> {
    let mut libraries = structure.libraries.clone();
    let mut web: Vec<String> = structure.facets.iter().filter(|f| f.kind == "web").map(|f| f.web_dir()).collect();
    if web.is_empty()
        && let Some(dir) = ide_workspace::roots::eclipse::web_root(root)
    {
        web.push(dir);
    }
    let classes: Vec<String> = web
        .iter()
        .map(|dir| format!("{}/WEB-INF/lib", dir.trim_end_matches('/')))
        .filter(|lib| root.join(lib).is_dir())
        .collect();
    if !classes.is_empty() {
        libraries.push(ide_core::settings::ProjectLibrary {
            name: "WEB-INF/lib".into(),
            classes,
            ..Default::default()
        });
    }
    libraries
}

/// Selects the same managed Vue executable for Volar and the vtsls companion plugin.
fn configure_vue_release(
    cfg: &mut ide_language::LanguageServerConfig,
    settings: &mut ide_core::settings::Settings,
    project_root: &Path,
    app_data: &Path,
) {
    let name = ide_tools::vue::SERVER;
    if settings.tool_path(name).is_some()
        || settings.language_servers.get(name).is_some_and(|entry| !entry.command.trim().is_empty())
    {
        return;
    }
    let release = ide_tools::vue::release(Some(project_root), &settings.tool_downloads.vue_language_server_version);
    if release != "latest" {
        if cfg.name == name {
            cfg.install_hint = Some(ide_tools::vue::install_hint(release));
        }
        let path = ide_tools::vue::managed_command(app_data, release);
        settings
            .tools
            .insert(name.into(), ide_core::settings::ToolSettings { path: path.to_string_lossy().into_owned() });
    }
}

/// What the language servers of a window serve.
enum ServerScope {
    Project {
        detected_roots: Arc<RwLock<Vec<SourceFolder>>>,
        external_roots: Arc<RwLock<Vec<SourceFolder>>>,
        member_excludes: MemberExcludes,
        member_java_exclusions: MemberExcludes,
        trusted: Arc<AtomicBool>,
    },
    /// Files without a project (LightEdit).
    LooseFiles,
}

pub(crate) type UntitledBuffers = Vec<(String, String, bool)>;

pub struct OpenedProject {
    pub project: Arc<Project>,
    /// The previous and new key of each carried draft. Absent when reusing the same project.
    pub carried_untitled: Option<BTreeMap<String, String>>,
}

/// The event that tells a window `index` is still indexing; none when it is idle.
fn indexing_state(index: &ProjectIndex) -> Option<IdeEvent> {
    let status = index.status();
    status.indexing.then_some(IdeEvent::IndexState {
        indexing: true,
        scan: status.scan,
        files: status.files,
        symbols: status.symbols,
    })
}

fn restore_untitled(project: &Project, carried: UntitledBuffers) -> BTreeMap<String, String> {
    carried
        .into_iter()
        .filter_map(|(key, text, dirty)| match project.documents.restore_untitled_buffer(&key, &text, dirty) {
            Ok(actual) => Some((key, actual)),
            Err(error) => {
                tracing::error!(%key, %error, "cannot restore carried untitled draft");
                None
            }
        })
        .collect()
}

impl Host {
    /// The project of folder `root` when a window has it open (not LightEdit, not the MCP
    /// server's background project, which a window takes over instead).
    fn open_elsewhere(&self, root: &Path) -> Option<Arc<Project>> {
        self.projects
            .read()
            .iter()
            .find(|(w, p)| p.root == root && !p.light && !crate::mcp::BackgroundProjects::is_key(w))
            .map(|(_, p)| p.clone())
    }

    /// Gives `lsp` the servers, launch configuration and edit handling that `settings` choose for
    /// the window's folder `root`, or for each file's own folder when `scope` is loose files.
    fn configure_language_servers(
        &self,
        lsp: &Arc<LspManager>,
        root: &Path,
        settings: &Arc<SettingsStore>,
        documents: &Arc<Documents>,
        sink: &SharedSink,
        scope: ServerScope,
    ) {
        let loose = matches!(scope, ServerScope::LooseFiles);
        let (detected_roots, external_roots, member_excludes, member_java_exclusions, window_trusted) = match scope {
            ServerScope::Project {
                detected_roots,
                external_roots,
                member_excludes,
                member_java_exclusions,
                trusted,
            } => (detected_roots, external_roots, member_excludes, member_java_exclusions, Some(trusted)),
            ServerScope::LooseFiles => Default::default(),
        };
        {
            let settings = settings.clone();
            lsp.set_locale_hook(Box::new(move || settings.effective().appearance.locale));
        }
        {
            let settings = settings.clone();
            lsp.set_requests_blocked_hook(Box::new(move || {
                settings.read_effective(|s| s.general.block_background_requests)
            }));
        }
        {
            let settings = settings.clone();
            let root = root.to_path_buf();
            let data_dir = self.local_data_dir.clone();
            let config_dir = self.config_dir.clone();
            let caches = self.local_data_dir.join("cache");
            let sink = sink.clone();
            let trust_store = self.trust.clone();
            let formatter_problem = std::sync::Mutex::new(None);
            let analyzer_formatter_problem = std::sync::Mutex::new(None);
            lsp.set_config_hook(Box::new(move |cfg, server_root| {
                // A loose file's folder isn't a project: its workspace and settings files don't count.
                let member = if loose {
                    None
                } else {
                    ide_workspace::workspace::Workspace::load(&root).ok().flatten().and_then(|w| {
                        w.projects
                            .into_iter()
                            .filter(|p| server_root.starts_with(p))
                            .max_by_key(|p| p.components().count())
                    })
                };
                let window_root: &Path = if loose { server_root } else { &root };
                let (ext_trusted_root, is_trusted, mut effective) = match &window_trusted {
                    Some(trusted) => resolve_lsp_server_context(
                        window_root,
                        server_root,
                        member.as_deref(),
                        trusted.load(Ordering::Acquire),
                        &trust_store,
                        &config_dir,
                        &settings,
                    ),
                    // Loose files get servers only once the user trusts the file.
                    None => (None, true, settings.effective()),
                };
                let workspace_trust = match (&ext_trusted_root, is_trusted) {
                    (_, false) => ide_sdk::apply::WorkspaceTrust::Untrusted,
                    (Some(ext), true) => ide_sdk::apply::WorkspaceTrust::TrustedExternal(ext.as_path()),
                    (None, true) => ide_sdk::apply::WorkspaceTrust::Trusted,
                };
                let root = member.as_deref().unwrap_or(window_root);
                let build_cache = caches.join(project_key(window_root)).join("build");
                if matches!(cfg.name.as_str(), "vue-language-server" | "vtsls" | "typescript-language-server") {
                    configure_vue_release(cfg, &mut effective, root, &data_dir);
                }
                ide_sdk::apply::server_launch_overrides(cfg, &effective);
                ide_sdk::apply::configure_server_with_trust(cfg, root, server_root, &effective, workspace_trust);
                if matches!(cfg.name.as_str(), ide_sdk::docker::MODERN_SERVER | ide_sdk::docker::LEGACY_SERVER) {
                    let docker_bin = ide_docker::docker_executable();
                    let docker_env = dockerfile_server_env(&data_dir);
                    ide_sdk::docker::configure_with_host(
                        cfg,
                        root,
                        server_root,
                        &effective,
                        docker_bin.as_deref(),
                        &docker_env,
                    );
                }
                configure_clangd_database(cfg, root, &effective);
                ide_sdk::json_schemas::configure(cfg, root, &effective.json_schemas);
                crate::ts_code_style::configure(cfg, server_root, &effective);
                crate::ts_code_style::configure_inlay_hints(cfg, &effective);
                crate::metals::configure_inlay_hints(cfg, &effective);
                ide_sdk::apply::configure_vue_module_resolution(cfg, &data_dir);
                ide_sdk::apply::configure_path_aliases(cfg, server_root, &data_dir);
                let css_modules = ide_tools::managed_npm_plugin(&data_dir, "css-modules-kit");
                ide_sdk::apply::configure_css_modules(cfg, server_root, css_modules.as_deref());
                let styled = ide_tools::managed_npm_plugin(&data_dir, "typescript-styled-plugin");
                ide_sdk::apply::configure_styled(cfg, server_root, styled.as_deref());
                // After the global plugins: they keep the IDE's copies.
                if is_trusted {
                    ide_sdk::apply::configure_tsconfig_plugins(cfg, server_root, &data_dir);
                }
                let container_python = effective.languages.python.run_target().is_some();
                crate::ops::sdk::container_python::configure_server(cfg, &data_dir, root, &effective);
                // Attached dependency projects are source, so basedpyright/Pyright should
                // resolve imports into them. A container target already supplies its own
                // `extraPaths` (the site-packages snapshot); don't mix local sources into it.
                if !container_python {
                    let mut paths = if is_trusted { python_dependency_roots(&effective, root) } else { Vec::new() };
                    // The folders added to the paths of the interpreter this server analyses with.
                    if let Some(python) = ide_sdk::apply::python_server_interpreter(root, server_root, &effective) {
                        paths.extend(ide_sdk::apply::interpreter_user_paths(&python, &effective));
                    }
                    ide_sdk::apply::configure_python_extra_paths(cfg, &paths);
                }
                if cfg.name == "jdtls" {
                    // Before anything reads the install the command resolves to.
                    let managed = ide_tools::tools_dir(&data_dir).join("jdtls").join("bin").join("jdtls");
                    ide_sdk::jdtls::skip_plain_launcher_wrappers(cfg, &managed);
                }
                if matches!(cfg.name.as_str(), "jdtls" | "java-analyzer") {
                    // A workspace member keeps its build model under its own key (Build Project).
                    let cache = match &member {
                        Some(member) if member != window_root => build_cache.join(crate::project::project_key(member)),
                        _ => build_cache.clone(),
                    };
                    let profiles = ide_build::maven_profiles(&cache);
                    ide_sdk::maven_profiles::configure_jdtls(cfg, root, &effective, &profiles, &cache);
                    ide_sdk::maven_profiles::configure_java_analyzer(cfg, root, &effective, &profiles);
                    ide_sdk::maven_profiles::configure_offline(cfg, ide_build::maven_offline(&cache));
                }
                ide_sdk::java::cap_java_home(cfg, &ide_sdk::java::installed_jdks());
                if cfg.name == "java-analyzer" {
                    let libraries = java_analyzer_libraries(root, &effective.project_structure);
                    ide_sdk::apply::configure_java_analyzer_libraries(cfg, root, &libraries);
                }
                if cfg.name == "jdtls" {
                    let code_style = &effective.editor.code_style;
                    let mut java = code_style.languages.get("java").cloned().unwrap_or_default();
                    java.hard_wrap_at.get_or_insert(code_style.hard_wrap_at);
                    let problem = ide_lsp::jdtls::configure_formatter(
                        cfg,
                        Some(&java),
                        root,
                        &data_dir,
                        effective.language_servers.get("jdtls"),
                    )
                    .err()
                    .map(|e| e.to_string());
                    let mut previous = formatter_problem.lock().unwrap();
                    if problem != *previous {
                        if let Some(body) = &problem {
                            sink.emit(IdeEvent::Notify {
                                level: ide_core::event::NotifyLevel::Warning,
                                title: "Java formatter configuration unavailable".into(),
                                body: Some(body.clone()),
                            });
                        }
                        *previous = problem;
                    }
                    drop(previous);
                    ide_lsp::jdtls::configure_source_paths(
                        cfg,
                        ide_workspace::roots::unmanaged_java_source_paths(
                            root,
                            server_root,
                            &effective.project_structure,
                        ),
                    );
                    ide_lsp::jdtls::configure_project_structure(cfg, root, server_root, &effective.project_structure);
                    let bundles: Vec<PathBuf> = ide_tools::managed_bundle(&data_dir, "java-debug")
                        .into_iter()
                        .chain(ide_sdk::java::usages_bundle(&data_dir))
                        .chain(ide_sdk::java::jvm_inspect_bundle(&data_dir))
                        .chain(ide_sdk::java::kotlin_bridge_bundle(&data_dir))
                        .collect();
                    let min_java = ide_sdk::java::jdtls_min_java(cfg);
                    let jdks = ide_sdk::java::jdtls_jdks(min_java, &data_dir);
                    let lombok = ide_sdk::lombok::lombok_agent(
                        server_root,
                        ide_sdk::lombok::agent_in_args(cfg.args.iter().map(String::as_str)),
                        ide_tools::managed_bundle(&data_dir, "lombok"),
                        ide_sdk::apply::maven_local_repository(root, &effective),
                    );
                    if let Some(problem) = lombok.problem() {
                        tracing::warn!("{problem}");
                    }
                    let server_jdk = ide_sdk::apply::jdtls_jdk(root, &effective).unwrap_or_else(|e| {
                        cfg.launch_error = Some(e);
                        None
                    });
                    let lang_level = ide_sdk::apply::effective_java_language_level(root, server_root, &effective);
                    ide_sdk::apply::configure_java_compiler_with_level(
                        cfg,
                        &data_dir,
                        &effective.inspections,
                        lang_level,
                    );
                    let generated_workspace = !cfg.args.iter().any(|arg| arg == "-data");
                    ide_sdk::apply::configure_gradle_runtime(cfg, root, server_root, &effective);
                    ide_sdk::java::configure_jdtls(
                        cfg,
                        server_root,
                        &data_dir,
                        &jdks,
                        ide_sdk::apply::module_jdk(root, server_root, &effective).as_ref(),
                        server_jdk.as_ref(),
                        min_java,
                        &bundles,
                        lombok.jar(),
                    );
                    if generated_workspace && (loose || server_root != window_root) {
                        // The same build can be selected from a containing window, from a window
                        // opened directly on it and from one editing its files without a project.
                        // They must not lock the same Eclipse metadata directory while keeping
                        // independent editor buffers.
                        scope_java_workspace(cfg, window_root);
                    }
                    let gradle_dirs: Vec<_> = std::iter::once(data_dir.join("gradle"))
                        .chain(dirs::cache_dir().map(|dir| dir.join("openidea").join("gradle")))
                        .collect();
                    ide_sdk::apply::configure_gradle_classpath(cfg, &gradle_dirs);
                    ide_sdk::apply::configure_maven_sources(cfg, &effective);
                    ide_sdk::jdtls::launch_directly(cfg);
                }
                if cfg.name == "groovy-language-server" {
                    use crate::ops::build::workspace::{Scope, open_parents};
                    // Before the overrides: a classpath set in Settings › Language Servers wins.
                    let cache = match &member {
                        Some(member) if member != window_root => build_cache.join(crate::project::project_key(member)),
                        _ => build_cache.clone(),
                    };
                    // As External Libraries leaves them out: in the window's folder, the window's
                    // exclusions matched from there (see `Project::root_of`); in a project the
                    // window's walk doesn't reach (attached from outside it, or in a folder it skips,
                    // as the index has it), that project's own list, anchored at the project.
                    let (excludes_root, excludes) = if root.starts_with(window_root)
                        && !ide_index::walk_skips(window_root, root)
                    {
                        // Cloned: the computation reads build files.
                        let (detected, external, members) = (
                            detected_roots.read().clone(),
                            external_roots.read().clone(),
                            member_excludes.read().clone(),
                        );
                        (
                            window_root,
                            project_exclude_globs(window_root, &settings.effective(), &detected, &external, &members),
                        )
                    } else {
                        let members = member_excludes.read().clone();
                        let own = root_globs(&settings.effective(), &members, root).unwrap_or_else(|| {
                            exclude_globs(root, &effective, &ide_workspace::roots::detect(root), &BTreeMap::new())
                        });
                        (root, own)
                    };
                    let excludes = dir_matcher(&excludes);
                    let scope = Scope {
                        root: root.to_owned(),
                        cache,
                        settings: effective.clone(),
                        others: open_parents(window_root, &build_cache, settings.reader()),
                    };
                    let classpath = crate::ops::java::groovy_classpath(&scope, (excludes_root, &excludes));
                    set_groovy_classpath(cfg, classpath, &effective);
                }
                ide_sdk::apply::server_protocol_overrides(cfg, &effective);
                ide_tools::Tools::configure_node_server(&data_dir, cfg, server_root, &effective.tool_downloads);
                #[cfg(unix)]
                crate::android_env::kotlin::configure(cfg, root, server_root, &build_cache, &effective);
                // After the overrides: the PHP version they may set decides the storage.
                ide_sdk::php::configure_intelephense_storage(cfg, &data_dir);
                let java = effective.editor.code_style.languages.get("java");
                ide_sdk::apply::configure_java_analyzer_hard_wrap(cfg, java.and_then(|s| s.hard_wrap_at));
                if cfg.name == "java-analyzer" {
                    let problem = java
                        .and_then(|style| ide_lsp::jdtls::configure_java_analyzer_profile(cfg, style, root).err())
                        .map(|err| err.to_string());
                    let mut previous = analyzer_formatter_problem.lock().unwrap();
                    if problem != *previous {
                        if let Some(body) = &problem {
                            sink.emit(IdeEvent::Notify {
                                level: ide_core::event::NotifyLevel::Warning,
                                title: "Java formatter configuration unavailable".into(),
                                body: Some(body.clone()),
                            });
                        }
                        *previous = problem;
                    }
                }
                if cfg.name == "java-analyzer" && !loose {
                    let detected = detected_roots.read().clone();
                    let window = java_import_exclusions(window_root, &settings.effective(), &detected, false);
                    let folders = java_analyzer_exclusions(window_root, root, window, &member_java_exclusions.read());
                    ide_sdk::apply::configure_java_analyzer_exclusions(cfg, folders);
                }
                if cfg.name == "jdtls" {
                    let (excluded_poms, build_files) = jdtls_maven_import(root, &effective);
                    let detected = if root == window_root {
                        detected_roots.read().clone()
                    } else {
                        ide_workspace::roots::detect(root)
                    };
                    let excluded_folders = java_import_exclusions(root, &effective, &detected, build_files.is_none());
                    ide_sdk::apply::configure_maven_import(
                        cfg,
                        root,
                        &excluded_poms,
                        &excluded_folders,
                        build_files.as_deref(),
                        effective.languages.java.maven.auto_discover,
                    );
                    ide_sdk::apply::configure_gradle_import(
                        cfg,
                        ide_build::gradle::explicit_links(root, &effective.languages.java.gradle).as_deref(),
                        build_files.as_deref(),
                    );
                    // After the import settings: they extend the workspace folder's name.
                    ide_sdk::jdtls_workspaces::use_own_temp(cfg, &data_dir);
                }
            }));
        }
        {
            lsp.set_restart_hook(Box::new(|name| {
                if matches!(name, ide_sdk::docker::MODERN_SERVER | ide_sdk::docker::LEGACY_SERVER) {
                    ide_sdk::docker::invalidate_probe_cache();
                }
            }));
            let probe_settings = settings.clone();
            let probe_data_dir = self.local_data_dir.clone();
            lsp.set_dockerfile_probe_hook(Box::new(move |project_root| {
                let effective = probe_settings.effective();
                let docker_bin = ide_docker::docker_executable();
                let docker_env = dockerfile_server_env(&probe_data_dir);
                ide_sdk::docker::probe_state_changed(
                    project_root,
                    project_root,
                    &effective,
                    docker_bin.as_deref(),
                    &docker_env,
                )
            }));
        }
        {
            let settings = settings.clone();
            let root = root.to_path_buf();
            let data_dir = self.local_data_dir.clone();
            let sink = sink.clone();
            lsp.set_prepare_hook(Box::new(move |cfg, _, cancel| {
                let effective = settings.effective();
                if cfg.name == "jdtls" {
                    ide_sdk::jdtls_workspaces::mark_used(cfg);
                    crate::java_runtime::prepare(
                        cfg,
                        &data_dir,
                        !effective.languages.java.jdtls_jdk.trim().is_empty()
                            || ide_sdk::apply::jdtls_jdk(&root, &effective).is_err(),
                        &sink,
                        cancel,
                    );
                }
            }));
        }
        {
            let settings = settings.clone();
            lsp.stop_idle_servers_after(move || {
                let general = settings.effective().general.clone();
                let minutes = u64::from(general.stop_idle_language_servers_minutes.max(1));
                general.stop_idle_language_servers.then(|| std::time::Duration::from_secs(minutes * 60))
            });
        }
        {
            let settings = settings.clone();
            let data_dir = self.local_data_dir.clone();
            let root = root.to_path_buf();
            lsp.set_servers_hook(Box::new(move |language, defined| {
                let mut servers =
                    ide_sdk::apply::language_servers(language.as_str(), defined, &settings.effective(), &root);
                if language.as_str() == "css" && ide_tools::managed_npm_plugin(&data_dir, "css-modules-kit").is_none() {
                    ide_sdk::apply::drop_css_modules_route(&mut servers);
                }
                servers
            }));
        }
        {
            // Weak: `documents` keeps `lsp` alive through its observers, so a strong handle here would be
            // a cycle that leaks every closed project's documents, registry and language manager.
            let documents = Arc::downgrade(documents);
            let replayed_documents = documents.clone();
            let recovered_documents = documents.clone();
            lsp.set_apply_edit_hook(Box::new(move |edit| {
                documents.upgrade().is_some_and(|documents| documents.apply_server_edit(edit).is_ok())
            }));
            lsp.set_java_sources_replayed_hook(Box::new(move || {
                if let Some(documents) = replayed_documents.upgrade() {
                    documents.sync_after_disk_change();
                }
            }));
            lsp.set_jdt_recovery_hook(Box::new(move |doc, content, replace| {
                if let Some(documents) = recovered_documents.upgrade() {
                    let vd = content.document;
                    let _ = documents.replace_virtual_from_if(
                        doc,
                        &vd.text,
                        &vd.encoding,
                        vd.has_bom,
                        content.provider,
                        replace,
                    );
                }
            }));
        }
    }

    /// The windows of a project `window` opens, its sink, and the refresh of its revision
    /// documents that every repository change published through the sink asks for.
    fn project_sink(
        &self,
        window: &str,
    ) -> (Arc<crate::ProjectViews>, SharedSink, Arc<crate::ops::vcs::RevisionDocuments>) {
        let views = Arc::new(crate::ProjectViews::new(window, (self.window_sink_for)(window)));
        let revisions = crate::ops::vcs::RevisionDocuments::new(self.runtime.clone());
        let sink = revisions.observe(crate::diagnostics_store::recording(self.diagnostics.clone(), views.clone()));
        (views, sink, revisions)
    }

    pub fn open_project(&self, window: &str, root: &Path) -> IdeResult<Arc<Project>> {
        self.open_project_with_untitled(window, root).map(|result| result.project)
    }

    pub fn open_project_with_untitled(&self, window: &str, root: &Path) -> IdeResult<OpenedProject> {
        let started = std::time::Instant::now();
        let mut lap = started;
        let mut laps: Vec<(&str, u128)> = Vec::new();
        let mut mark = |name: &'static str| {
            laps.push((name, lap.elapsed().as_millis()));
            lap = std::time::Instant::now();
        };
        let root = ide_core::canonicalize(root)?;
        let opening = self.opening(window);
        let _opening = opening.lock();
        let mut carried = Vec::new();
        // Reject a damaged manifest before replacing the currently open project.
        let is_workspace = ide_workspace::workspace::Workspace::load(&root)?.is_some();
        // The window reloaded (or asked again) for the project it already has: keep
        // it, with its warm index, language servers and unsaved documents.
        if let Ok(current) = self.project(window)
            && current.root == root
            && !current.light
        {
            current.views.replay(window, || indexing_state(&current.index));
            return Ok(OpenedProject { project: current, carried_untitled: None });
        }
        let background = crate::mcp::BackgroundProjects::is_key(window);
        // One open of a folder at a time, whichever windows ask: the second joins the first.
        let opening_root = (!background).then(|| self.opening(&format!("root:{}", root.display())));
        let _opening_root = opening_root.as_ref().map(|lock| lock.lock());
        // A project whose last window is leaving meanwhile takes no new one: this opens anew.
        if !background
            && let Some(shared) = self.open_elsewhere(&root)
            && shared.views.attach(window, (self.window_sink_for)(window))
        {
            self.close_project_for_switch(window, &mut carried);
            self.insert_project(window, shared.clone());
            let carried_untitled = Some(restore_untitled(&shared, carried));
            shared.views.replay(window, || indexing_state(&shared.index));
            tracing::info!(window, root = %root.display(), windows = ?shared.views.windows(), "joined an open project");
            return Ok(OpenedProject { project: shared, carried_untitled });
        }
        // A window takes the root over from the MCP server's background project, whose
        // shutdown the wait below sits out; none opens until this open is over.
        let _claim = (!background).then(|| self.mcp_background.claim(self, &root));
        self.wait_detached_closes_for(&root);
        let (views, sink, revision_documents) = self.project_sink(window);
        let trusted = Arc::new(AtomicBool::new(self.trust.window_trusted(&root)?));
        let settings = SettingsStore::load(&self.config_dir, Some(&root));
        // Builds may have changed while no watcher was looking.
        ide_build::gradle::forget_build_dirs(&root);
        let detected_roots = Arc::new(RwLock::new(ide_workspace::roots::detect(&root)));
        let (member_excludes, member_java_exclusions) = member_exclusions(&settings, &root, &self.trust);
        let member_excludes: MemberExcludes = Arc::new(RwLock::new(member_excludes));
        let member_java_exclusions: MemberExcludes = Arc::new(RwLock::new(member_java_exclusions));
        let initial_member_trust: BTreeMap<PathBuf, bool> = ide_workspace::workspace::Workspace::load(&root)
            .ok()
            .flatten()
            .map(|ws| {
                ws.projects
                    .into_iter()
                    .filter(|p| p != &root)
                    .map(|p| {
                        let t = self.trust.trusted(&p).unwrap_or(false);
                        (p, t)
                    })
                    .collect()
            })
            .unwrap_or_default();
        let build_cache = self.local_data_dir.join("cache").join(project_key(&root)).join("build");
        let external_roots = Arc::new(RwLock::new(external_maven_roots(
            &root,
            &settings.effective(),
            &build_cache,
            trusted.load(Ordering::Acquire),
        )));
        let internal_dirs = host_internal_dirs(&self.config_dir, &self.data_dir, &self.local_data_dir);
        let mut excludes = exclude_globs(
            &root,
            &settings.effective(),
            &with_external(&detected_roots.read(), &external_roots.read()),
            &member_excludes.read(),
        );
        excludes.extend(internal_exclude_globs(&root, &internal_dirs));
        let extra_roots =
            content_roots(&settings.effective(), &root, &build_cache, trusted.load(Ordering::Acquire), &self.trust);
        mark("roots");

        // The project's own registry: File Types associations may be project-scoped.
        let languages = Arc::new(match self.plugin_host() {
            Some(plugins) => plugins.project_languages(&self.languages, &root),
            None => self.languages.fork(),
        });
        languages.set_file_types(FileTypes::from_settings(&settings.effective().files, Some(&root)));
        let framework_roots: FrameworkRoots = Arc::new(RwLock::new(language_server_roots(&root, extra_roots.clone())));
        let documents = documents(&sink, &languages, Some(&root), &framework_roots);
        documents.set_file_defaults(ide_workspace::FileDefaults::from_settings(&settings.effective(), Some(&root)));
        let history = Arc::new(LocalHistory::open(&self.data_dir.join("history"), &root)?);
        {
            let history = history.clone();
            let retention = history_retention(&settings.effective());
            history.set_retention(retention);
            std::thread::Builder::new().name("openidea-history-prune".into()).spawn(move || {
                if let Err(e) = history.apply_retention(retention) {
                    tracing::warn!("local history: {e}");
                }
            })?;
        }
        let project_key = project_key(&root);
        let index = ProjectIndex::open(
            &root,
            &self.local_data_dir.join("index").join(&project_key),
            index_roots(&root, extra_roots.clone(), &settings.effective(), &member_excludes.read()),
            excludes.clone(),
            languages.clone(),
            self.syntax(),
            sink.clone(),
        )?;
        mark("index");
        let lsp = LspManager::new(root.clone(), languages.clone(), sink.clone());
        lsp.set_java_build_coordinator(self.java_build_coordinator.clone());
        crate::plugins::injections::configure_lsp(&lsp);
        lsp.set_execution_allowed(trusted.load(Ordering::Acquire));
        lsp.set_content_roots(language_server_roots(&root, extra_roots.clone()));
        lsp.set_java_build_exclusions(&excludes);
        import_maven_modules(
            &lsp,
            &root,
            &build_cache,
            &settings.effective().languages.java.maven,
            trusted.load(Ordering::Acquire),
        );
        lsp.set_linked_build_roots(linked_java_builds(&root, &settings.effective().languages.java, &excludes));
        lsp.set_java_workspace_projects(workspace_projects(&root));
        lsp.set_java_source_attachments(crate::ops::lsp::load_java_source_attachments(&build_cache));
        let settings = Arc::new(settings);
        let linked_maven_builds = Arc::new(LinkedMavenBuilds {
            root: root.clone(),
            settings: settings.clone(),
            detected_roots: detected_roots.clone(),
            external_roots: external_roots.clone(),
            member_excludes: member_excludes.clone(),
            found: Mutex::new(None),
        });
        {
            let (settings, linked) = (settings.clone(), linked_maven_builds.clone());
            // Workspace members have independent settings.
            lsp.set_jdtls_shared_hook(Box::new(move || {
                !is_workspace && (settings.effective().languages.java.jdtls_shared || linked.found())
            }));
        }
        self.configure_language_servers(
            &lsp,
            &root,
            &settings,
            &documents,
            &sink,
            ServerScope::Project {
                detected_roots: detected_roots.clone(),
                external_roots: external_roots.clone(),
                member_excludes: member_excludes.clone(),
                member_java_exclusions: member_java_exclusions.clone(),
                trusted: trusted.clone(),
            },
        );
        let syntax = Arc::new(SyntaxCache::new(self.syntax()));
        documents.add_observer(Arc::new(SyntaxObserver(syntax.clone())));
        documents.add_observer(Arc::new(LspObserver(lsp.clone())));
        documents.add_observer(Arc::new(HistoryObserver::new(history.clone())));
        documents.add_observer(Arc::new(DeployObserver {
            remote: self.remote.clone(),
            settings: settings.clone(),
            root: root.clone(),
            sink: sink.clone(),
            runtime: self.runtime.clone(),
            trusted: trusted.clone(),
        }));
        let closed = CancellationToken::new();
        let unity_editor = UnityEditor::new(root.clone(), sink.clone(), trusted.clone(), closed.clone());
        let unity_pipeline = UnityPipeline::new(root.clone(), sink.clone(), trusted.clone(), closed.clone());
        documents.add_observer(Arc::new(UnityObserver { editor: unity_editor.clone(), settings: settings.clone() }));

        let kotlin_bridge = crate::kotlin_bridge::KotlinBridge::new(
            root.clone(),
            build_cache.clone(),
            &self.local_data_dir,
            settings.clone(),
            lsp.clone(),
            sink.clone(),
            trusted.clone(),
        );
        documents.add_observer(kotlin_bridge.clone());
        let phpstan = crate::phpstan::Phpstan::new(
            root.clone(),
            self.config_dir.clone(),
            self.data_dir.clone(),
            settings.clone(),
            sink.clone(),
            trusted.clone(),
        );
        documents.add_observer(phpstan.clone());
        let swiftlint = crate::swiftlint::SwiftLint::new(root.clone(), settings.clone(), sink.clone(), trusted.clone());
        documents.add_observer(swiftlint.clone());
        let tsc_watch = crate::tsc_watch::TscWatch::new(root.clone(), settings.clone(), sink.clone(), trusted.clone());
        documents.add_observer(tsc_watch.clone());
        let repos = Arc::new(RwLock::new(Repos::enclosing(&root)?));
        let backends: Arc<RwLock<Vec<Arc<dyn Backend>>>> = Arc::default();
        // Subversion's settings and prompts belong to this project (and its window).
        let svn = self.subversion.map(|prompts| crate::svn::context(&sink, prompts));
        if let Some(ctx) = &svn {
            ctx.set_settings(crate::svn::settings(&settings.read_effective(|s| s.vcs.svn.clone())));
        }
        let mut providers = self.vcs_providers.clone();
        if let Some(ctx) = &svn {
            providers.push(Arc::new(ide_svn::Provider::new(ctx.clone())));
        }
        let vcs_providers: Arc<[Arc<dyn BackendProvider>]> = providers.into();
        let backend_scan: Arc<Mutex<()>> = Arc::default();
        let repos_retried: Arc<AtomicBool> = Arc::default();
        let repos_scanned: Arc<AtomicBool> = Arc::default();
        let unresolved_markers: Arc<Mutex<HashMap<PathBuf, Option<std::time::SystemTime>>>> = Arc::default();
        for repo in repos.read().all() {
            repo.set_execution_allowed(trusted.load(Ordering::Acquire));
        }
        let agents_weak = Arc::new(std::sync::OnceLock::<std::sync::Weak<ide_agent::AgentManager>>::new());
        let git_metadata = git_metadata_watch(&root, &sink, &repos, &agents_weak);
        if let Some(watch) = &git_metadata {
            watch.set_repos(repos.read().all(), &root);
        }
        // Shared handle: `unwatched_reason` is a live query on the watcher,
        // filled after `start` returns so the on-change callback can reach it.
        let watcher_weak = Arc::new(std::sync::OnceLock::<std::sync::Weak<Watcher>>::new());
        // One-shot latch for the post-start watch-limit warning (#1915): the
        // synchronous startup walk and a later batch can both observe it.
        let notify_watch_exhausted = Arc::new(AtomicBool::new(false));
        let files_events_active = Arc::new(AtomicBool::new(true));
        let run_configs_flight: Arc<RunConfigsFlight> = Arc::default();
        let vcs_status_flight: Arc<VcsStatusFlight> = Arc::default();
        let libraries_flight: Arc<LibrariesFlight> = Arc::default();
        let exclusions_epoch: Arc<std::sync::atomic::AtomicU64> = Arc::default();
        let groovy_exclusions = Arc::new(Mutex::new(groovy_exclusions_key(&excludes, &member_excludes.read())));
        let library_watch: Arc<Mutex<Option<ide_sdk::libraries::WatchedLibraryRoot>>> = Arc::default();
        let watcher = {
            let files_events_active = files_events_active.clone();
            let run_configs_flight = run_configs_flight.clone();
            let vcs_status_flight = vcs_status_flight.clone();
            let libraries_flight = libraries_flight.clone();
            let exclusions_epoch = exclusions_epoch.clone();
            let groovy_exclusions = groovy_exclusions.clone();
            let library_watch = library_watch.clone();
            let window = window.to_owned();
            let kotlin_bridge = kotlin_bridge.clone();
            let phpstan = phpstan.clone();
            let swiftlint = swiftlint.clone();
            let repos = repos.clone();
            let git_metadata = git_metadata.clone();
            let settings = settings.clone();
            let index = index.clone();
            let documents = documents.clone();
            let languages = languages.clone();
            let sink = sink.clone();
            let root = root.clone();
            let detected_roots = detected_roots.clone();
            let external_roots = external_roots.clone();
            let member_excludes = member_excludes.clone();
            let internal_excludes = internal_exclude_globs(&root, &internal_dirs);
            let history = history.clone();
            let remote = self.remote.clone();
            let runtime = self.runtime.clone();
            let lsp = lsp.clone();
            let trusted = trusted.clone();
            let linked_maven_builds = linked_maven_builds.clone();
            let trust_store = self.trust.clone();
            let build_cache = build_cache.clone();
            let notify_watch_exhausted = notify_watch_exhausted.clone();
            let watcher_weak = watcher_weak.clone();
            let agents_weak = agents_weak.clone();
            let host = self.this.clone();
            let settings_file = settings.file(ide_workspace::settings::SettingsScope::Project).map(Path::to_path_buf);
            let local_run_configs = ide_run::local_configs_path(&root);
            let (backends, vcs_providers, backend_scan, unresolved_markers) =
                (backends.clone(), vcs_providers.clone(), backend_scan.clone(), unresolved_markers.clone());
            let repos_retried = repos_retried.clone();
            let markers: Vec<String> = vcs_providers.iter().filter_map(|p| p.marker().map(str::to_owned)).collect();
            Watcher::start(
                &root.clone(),
                excludes.clone(),
                sink.clone(),
                Box::new(move |batch| {
                    let changed: Vec<PathBuf> = batch.created.iter().chain(&batch.modified).cloned().collect();
                    ide_sdk::libraries::invalidate_watched_paths(
                        &root,
                        &batch.created,
                        &batch.modified,
                        &batch.removed,
                        !batch.ignore_rules.is_empty() || !batch.excluded_dirs.is_empty(),
                    );
                    if !changed.is_empty()
                        || !batch.removed.is_empty()
                        || !batch.vcs.is_empty()
                        || !batch.ignore_rules.is_empty()
                        || !batch.excluded_dirs.is_empty()
                    {
                        run_configs_flight.invalidate();
                        vcs_status_flight.invalidate();
                        libraries_flight.invalidate();
                    }
                    if !batch.created.is_empty()
                        || !batch.removed.is_empty()
                        || !batch.ignore_rules.is_empty()
                        || !batch.excluded_dirs.is_empty()
                        || batch.modified.iter().any(|p| ide_build::maven::is_load_input_path(p))
                    {
                        ide_build::maven::invalidate_loads(&root);
                    }
                    if changed.iter().chain(&batch.removed).any(|p| ide_build::maven::is_load_input_path(p))
                        && linked_maven_builds.changed()
                    {
                        lsp.reconfigure_soon();
                    }
                    let (ignored, ignored_gone) = ignored_changes(batch);
                    index.ignore_rules_changed(&batch.ignore_rules);
                    index.update(&reported(batch, &changed, &ignored), &reported(batch, &batch.removed, &ignored_gone));
                    kotlin_bridge.files_changed(changed.iter().chain(&batch.removed));
                    phpstan.files_removed(batch.removed.iter());
                    swiftlint.files_removed(batch.removed.iter());
                    lsp.project_files_changed(batch.created.iter().chain(&batch.removed));
                    watched_files_changed(&lsp, batch);
                    if composer_changed(&root, changed.iter().chain(&batch.removed))
                        || ts_config_changed(changed.iter().chain(&batch.removed))
                        || cargo_manifest_changed(changed.iter().chain(&batch.removed))
                        || pre_commit_config_changed(&root, changed.iter().chain(&batch.removed))
                    {
                        lsp.reconfigure_soon();
                    }
                    // Not while loading: a first `use flake` may write `flake.lock` itself.
                    if trusted.load(Ordering::Acquire)
                        && !ide_core::project_env::is_loading(&root)
                        && let Some(file) = crate::direnv::reload_offer(&root, changed.iter().chain(&batch.removed))
                    {
                        let status = ide_core::event::DirenvStatus::Changed { file };
                        sink.emit(IdeEvent::Direnv { root: root.clone().into(), status });
                    }
                    // Atomic saves by external tools surface as `created`.
                    documents.on_disk_changed(&[&changed[..], &ignored].concat());
                    documents.invalidate_closed_file_text(&batch.removed);
                    // Dropped events: an open file's own may be among them.
                    if let Some(scope) = &batch.rescan {
                        documents.on_events_dropped(|path| scope.covers_file(path));
                    }
                    if let Some(plugins) = crate::plugins::editor_plugin_host() {
                        plugins.invalidate_endpoints(&root, &[changed.clone(), batch.removed.clone()].concat());
                        plugins.post_files_changed(&window, &root, &files_events_active, batch);
                    }
                    // A framework's root marker (`angular.json`) created or deleted: its
                    // templates gain or lose their mode. Markers in `node_modules` only
                    // count here when the folder isn't excluded (it is by default).
                    // Dependency files count when edited in place too.
                    if batch.created.iter().chain(&batch.removed).any(|p| languages.is_framework_marker(p))
                        || batch.modified.iter().any(|p| languages.is_content_marker(p))
                    {
                        documents.redetect_languages();
                    }
                    record_external_changes(
                        &history,
                        &reported(batch, &changed, &[]),
                        &reported(batch, &batch.removed, &[]),
                    );
                    // The project's settings file, edited outside the Settings UI (it may be ignored).
                    if let Some(file) = &settings_file
                        && changed.iter().chain(&batch.removed).chain(&batch.ignored).any(|p| p == file)
                        && let Some(host) = host.upgrade()
                    {
                        crate::ops::project::project_settings_file_changed(&host, &root);
                    }
                    // The project's `.noai` marker added, removed or edited: AI policy reacts live.
                    let noai_file = root.join(ide_core::ai_policy::NOAI_FILE);
                    if changed.iter().chain(&batch.removed).chain(&batch.ignored).any(|p| p == &noai_file)
                        && let Some(host) = host.upgrade()
                    {
                        crate::ai_policy::project_noai_changed(&host, &root);
                    }
                    // The local run configurations, which Git ignores: `FsChanged` leaves them out.
                    if batch.ignored.contains(&local_run_configs) {
                        run_configs_flight.invalidate();
                        sink.emit(IdeEvent::SettingsChanged { key: LOCAL_RUN_CONFIGS_CHANGED.into() });
                    }
                    if trusted.load(Ordering::Acquire) {
                        // An ignored folder that appears is reported as created too.
                        let mut changed = reported(batch, &changed, &[]);
                        changed.retain(|p| !batch.ignored.contains(p));
                        let (runtime, remote, root) = (&runtime, remote.clone(), root.clone());
                        upload_external(runtime, remote, &settings, root, host.clone(), changed, sink.clone());
                    }
                    // A folder goes with its files, and a mapped one stays: don't delete those one by one.
                    let removed = reported(batch, &batch.removed, &[]);
                    if trusted.load(Ordering::Acquire) && !removed.is_empty() {
                        delete_deployed(
                            &runtime,
                            remote.clone(),
                            settings.clone(),
                            root.clone(),
                            removed,
                            sink.clone(),
                        );
                    }
                    // A repository was cloned / initialised / removed below the project:
                    // its `.git/HEAD` appeared or went. A linked worktree's `.git` is a
                    // plain gitfile, and that file is the only marker written inside the
                    // worktree itself, so the `.git` path counts too.
                    let known = repos.read().roots();
                    let mut git_dirs = changed.iter().chain(&batch.removed).chain(&batch.vcs).any(|p| {
                        let dir = if p.ends_with(".git/HEAD") {
                            p.parent().and_then(Path::parent)
                        } else if p.ends_with(".git") {
                            p.parent()
                        } else {
                            None
                        };
                        let Some(dir) = dir else { return false };
                        known.iter().any(|r| r == dir) != p.exists()
                    });
                    // A linked worktree was registered or unregistered in the main
                    // gitdir: `git worktree add` / `remove` creates or deletes
                    // `.git/worktrees/<name>`. Its own gitfile is written before the
                    // watcher can watch the new directory, so this entry is what
                    // Linux per-directory watchers see.
                    git_dirs |= batch.vcs.iter().any(|p| {
                        let rest: Vec<_> = p
                            .components()
                            .skip_while(|c| c.as_os_str() != ".git")
                            .skip(1) // the `.git` component itself
                            .map(|c| c.as_os_str().to_string_lossy().into_owned())
                            .collect();
                        matches!(rest.as_slice(), [first, ..] if first == "worktrees" && rest.len() <= 2)
                    });
                    // `git worktree add` writes the worktree's gitfile before its gitdir's
                    // `HEAD`: a rescan in between finds no repository there yet, so that `HEAD`
                    // rescans too while its worktree is unknown and one a rescan would find.
                    git_dirs |= batch.vcs.iter().any(|p| {
                        let Some(gitdir) = p.parent().filter(|_| p.ends_with("HEAD")) else { return false };
                        if !gitdir.parent().is_some_and(|d| d.ends_with(".git/worktrees")) {
                            return false;
                        }
                        // `gitdir` may be relative to itself (`git worktree add --relative-paths`).
                        let worktree = std::fs::read_to_string(gitdir.join("gitdir"))
                            .and_then(|gitfile| ide_core::canonicalize(gitdir.join(gitfile.trim())));
                        worktree.ok().as_deref().and_then(Path::parent).is_some_and(|dir| {
                            !known.iter().any(|r| r == dir) && repository_searched(&root, dir, &settings.effective())
                        })
                    });
                    // A repository folder moved or restored into the project: no `.git` event is
                    // written inside it before the watcher sees the new directory, its creation is
                    // the signal. A `git clone` / `git init` inside the project already arrives
                    // through the `.git` paths above; this covers the whole tree being brought in.
                    git_dirs |= batch.created.iter().any(|p| p.join(".git").exists());
                    // A repository folder or symlink removed from the project: removing a symlink
                    // reports only the link path itself, not a `.git` entry inside it.
                    git_dirs |= batch.removed.iter().any(|p| known.iter().any(|r| r == p || r.starts_with(p)));
                    // Build files, conventional folders, or linked Git worktrees changed: re-detect roots.
                    let touched = changed.iter().chain(&batch.removed).filter_map(|p| p.strip_prefix(&root).ok());
                    let touched: Vec<&Path> = touched.collect();
                    let build_roots_changed = touched.iter().copied().any(ide_workspace::roots::affects_roots);
                    // The excluded folders also come from POMs (unlinked projects) and the workspace file.
                    if build_roots_changed
                        || touched.iter().any(|p| {
                            *p == Path::new(ide_workspace::workspace::FILE) || p.ends_with(".mvn/maven.config")
                        })
                    {
                        exclusions_epoch.fetch_add(1, Ordering::AcqRel);
                    }
                    let removed_worktree = !batch.removed.is_empty()
                        && detected_roots.read().iter().any(|r| {
                            r.is_detected_worktree() && batch.removed.iter().any(|p| *p == root.join(&r.path))
                        });
                    let mut roots_changed = false;
                    if build_roots_changed || git_dirs || removed_worktree {
                        if build_roots_changed {
                            ide_build::gradle::forget_build_dirs(&root);
                        }
                        let fresh = ide_workspace::roots::detect(&root);
                        if *detected_roots.read() != fresh {
                            // Detected excluded folders (`target`, `build`, linked worktrees)
                            // leave the index and watcher too.
                            let effective = settings.effective();
                            let members = member_excludes.read();
                            let mut fresh_excludes = exclude_globs(
                                &root,
                                &effective,
                                &with_external(&fresh, &external_roots.read()),
                                &members,
                            );
                            fresh_excludes.extend(internal_excludes.iter().cloned());
                            index.set_scope(
                                index_roots(
                                    &root,
                                    content_roots(
                                        &effective,
                                        &root,
                                        &build_cache,
                                        trusted.load(Ordering::Acquire),
                                        &trust_store,
                                    ),
                                    &effective,
                                    &members,
                                ),
                                fresh_excludes.clone(),
                            );
                            if let Some(watcher) = watcher_weak.get().and_then(std::sync::Weak::upgrade) {
                                watcher.set_excludes(&fresh_excludes);
                            }
                            let key = groovy_exclusions_key(&fresh_excludes, &members);
                            drop(members);
                            // After the write: the settings hook reads the detected roots.
                            *detected_roots.write() = fresh;
                            roots_changed = true;
                            reconfigure_on_exclusion_change(&lsp, &groovy_exclusions, key);
                            sink.emit(IdeEvent::ProjectRootsChanged { root: root.clone().into() });
                        }
                    }
                    let java_build_links: Vec<PathBuf> = settings.read_effective(|s| {
                        let java = &s.languages.java;
                        let links =
                            java.maven.linked_projects.iter().chain(java.gradle.linked_projects.iter().flatten());
                        links.map(|link| root.join(link)).collect()
                    });
                    if java_builds_changed(&root, batch, &lsp, &java_build_links) || roots_changed || git_dirs {
                        ide_build::gradle::forget_build_dirs(&root);
                        let effective = settings.effective();
                        let mut excludes = project_exclude_globs(
                            &root,
                            &effective,
                            &detected_roots.read(),
                            &external_roots.read(),
                            &member_excludes.read(),
                        );
                        excludes.extend(internal_excludes.iter().cloned());
                        lsp.set_java_build_exclusions(&excludes);
                        lsp.set_linked_build_roots(linked_java_builds(&root, &effective.languages.java, &excludes));
                    }
                    if git_dirs {
                        scan_repositories(
                            &root,
                            &repos,
                            git_metadata.as_deref(),
                            &settings,
                            &sink,
                            &build_cache,
                            trusted.load(Ordering::Acquire),
                            &trust_store,
                            &repos_retried,
                        );
                    }
                    let vcs: Vec<PathBuf> = batch.vcs.iter().filter(|p| vcs_path_changed(p)).cloned().collect();
                    let touched = [&changed[..], &batch.removed, &batch.ignored, &vcs].concat();
                    forget_blames(repos.read().all(), &touched);
                    emit_mailmap_changed(&sink, repos.read().all(), &touched, git_metadata.as_deref(), &root);
                    if git_dirs {
                        sink.emit(IdeEvent::VcsChanged { root: root.clone().into() });
                    } else if !vcs.is_empty() {
                        emit_vcs_changed(&sink, &root, repos.read().all(), &vcs);
                    }
                    if let Some(agents) = agents_weak.get().and_then(std::sync::Weak::upgrade) {
                        let full_rescan = batch.rescan.is_some()
                            || !batch.ignore_rules.is_empty()
                            || !batch.excluded_dirs.is_empty()
                            || git_dirs;
                        if full_rescan || !changed.is_empty() || !batch.removed.is_empty() {
                            let worktree_paths: Vec<PathBuf> = changed.iter().chain(&batch.removed).cloned().collect();
                            agents.notify_fs_changes(&worktree_paths, full_rescan);
                        }
                        if !git_dirs && !vcs.is_empty() {
                            let guard = repos.read();
                            match affected_repo_roots(guard.all(), &vcs) {
                                Some(roots) => agents.notify_vcs_changes(&roots, false),
                                None => agents.notify_vcs_changes(&[], true),
                            }
                        }
                    }
                    // A working copy appeared below the project (a checkout made inside it, a
                    // folder moved in) or one went: its marker is the signal, as `.git` is above.
                    // The marker itself may be an ignored name, so the folders of created paths
                    // are checked for it. The scan asks providers, so it runs off this thread.
                    if !markers.is_empty() && trusted.load(Ordering::Acquire) {
                        let known: Vec<PathBuf> = backends.read().iter().map(|b| b.root().to_path_buf()).collect();
                        let mut folders: HashSet<&Path> = HashSet::new();
                        for p in &batch.created {
                            let is_marker = p.file_name().is_some_and(|n| markers.iter().any(|m| n == m.as_str()));
                            folders.extend(if !is_marker && p.is_dir() { Some(p.as_path()) } else { p.parent() });
                        }
                        let fresh: Vec<PathBuf> = folders
                            .iter()
                            .filter(|d| !known.iter().any(|r| r == *d) && markers.iter().any(|m| d.join(m).exists()))
                            .filter(|d| unresolved_markers.lock().get(**d) != Some(&marker_time(d, &markers)))
                            .map(|d| d.to_path_buf())
                            .collect();
                        let gone = batch.removed.iter().any(|p| known.iter().any(|r| r.starts_with(p)));
                        if !fresh.is_empty() || gone {
                            let (backends, providers, lock, trust) =
                                (backends.clone(), vcs_providers.clone(), backend_scan.clone(), trusted.clone());
                            let (unresolved, markers) = (unresolved_markers.clone(), markers.clone());
                            let store = trust_store.clone();
                            let (root, settings, sink, cache) =
                                (root.clone(), settings.clone(), sink.clone(), build_cache.clone());
                            let rescan = move || {
                                let scan = BackendScan {
                                    backends: &backends,
                                    providers: &providers,
                                    lock: &lock,
                                    trusted: &trust,
                                    trust_store: &store,
                                };
                                scan.run(&root, &settings, &sink, &cache);
                                // Still no root there: not asked again until its marker changes.
                                let known: Vec<PathBuf> =
                                    backends.read().iter().map(|b| b.root().to_path_buf()).collect();
                                let mut unresolved = unresolved.lock();
                                for d in fresh.into_iter().filter(|d| !known.contains(d)) {
                                    let time = marker_time(&d, &markers);
                                    unresolved.insert(d, time);
                                }
                            };
                            if let Err(e) = std::thread::Builder::new().name("openidea-vcs-roots".into()).spawn(rescan)
                            {
                                tracing::warn!("looking for working copies again: {e}");
                            }
                        }
                    }
                    // A watch limit hit after startup (per-directory mode, Linux):
                    // folders past the limit never sync — surface it once, like
                    // the polling fallback below (#1915). The check itself is
                    // deferred to here, on a batch that already had events.
                    if !notify_watch_exhausted.load(Ordering::Relaxed)
                        && let Some(msg) =
                            watcher_weak.get().and_then(std::sync::Weak::upgrade).and_then(|w| w.unwatched_reason())
                    {
                        sink.emit(IdeEvent::Notify {
                            level: ide_core::event::NotifyLevel::Warning,
                            title: "External file changes sync may be slow".into(),
                            body: Some(msg),
                        });
                        notify_watch_exhausted.store(true, Ordering::Relaxed);
                        *library_watch.lock() = None;
                        libraries_flight.invalidate();
                        if let Some(agents) = agents_weak.get().and_then(std::sync::Weak::upgrade) {
                            agents.set_fs_watcher_attached(false);
                        }
                    }
                }),
            )?
        };
        let known = index.clone();
        watcher.set_known_files(Box::new(move |folders, limit| known.files_below(folders, limit)));
        let watcher = Arc::new(watcher);
        let _ = watcher_weak.set(Arc::downgrade(&watcher));
        if let Some(reason) = watcher.polling() {
            sink.emit(IdeEvent::Notify {
                level: ide_core::event::NotifyLevel::Warning,
                title: "External file changes sync may be slow".into(),
                body: Some(reason.into()),
            });
        }
        // A watch can also be refused part-way through the synchronous startup
        // walk (large tree, SYNC_WATCH_BUDGET) — after start() returns, before
        // any batch. Emit the same warning so the limit isn't silent there either.
        if let Some(reason) = watcher.unwatched_reason() {
            sink.emit(IdeEvent::Notify {
                level: ide_core::event::NotifyLevel::Warning,
                title: "External file changes sync may be slow".into(),
                body: Some(reason),
            });
            notify_watch_exhausted.store(true, Ordering::Relaxed);
        }
        if watcher.polling().is_none() && watcher.unwatched_reason().is_none() {
            *library_watch.lock() = Some(ide_sdk::libraries::watch_library_root(&root));
        }

        // Scratch files live outside the project; watch them too so the
        // Project view and open editors follow changes made there.
        let scratch_watcher = {
            let dir = self.data_dir.join("scratches");
            let documents = documents.clone();
            std::fs::create_dir_all(&dir).ok().and_then(|()| {
                Watcher::start(
                    &dir,
                    Vec::new(),
                    sink.clone(),
                    Box::new(move |batch| {
                        let changed: Vec<PathBuf> = batch.created.iter().chain(&batch.modified).cloned().collect();
                        documents.on_disk_changed(&changed);
                        documents.invalidate_closed_file_text(&batch.removed);
                        if let Some(scope) = &batch.rescan {
                            documents.on_events_dropped(|path| scope.covers_file(path));
                        }
                    }),
                )
                .map_err(|e| tracing::warn!("scratches watcher: {e}"))
                .ok()
            })
        };

        let content_watchers = extra_roots
            .iter()
            .filter_map(|r| {
                let globs = root_globs(&settings.effective(), &member_excludes.read(), r);
                let w = content_root_watcher(
                    r,
                    globs.as_deref().unwrap_or(&excludes),
                    &sink,
                    &index,
                    &documents,
                    &history,
                    &lsp,
                    Some(&kotlin_bridge),
                    Some(&phpstan),
                    &repos,
                )?;
                Some((r.clone(), w))
            })
            .collect();
        mark("watcher");

        // The source keeps its documents until fallible destination setup finishes.
        self.close_project_for_switch(window, &mut carried);
        self.wait_detached_closes_for(&root);
        // Detaching the previous project may have cleared its indexing state in this window;
        // re-send the new project's state if its scan already started above.
        views.replay(window, || indexing_state(&index));
        // Start the new project environment after the old remote environment was cleared.
        let post_start =
            trusted.load(Ordering::Acquire).then(|| self.environment.project_opened(&root, &sink)).flatten();
        if trusted.load(Ordering::Acquire) {
            self.environment.direnv_opened(&root, &sink);
        }
        {
            let (root, repos, settings, sink) = (root.clone(), repos.clone(), settings.clone(), sink.clone());
            let (build_cache, git_metadata) = (build_cache.clone(), git_metadata.clone());
            let (backends, providers, trust) = (backends.clone(), vcs_providers.clone(), trusted.clone());
            let (scan, retried, scanned) = (backend_scan.clone(), repos_retried.clone(), repos_scanned.clone());
            let trusted = trusted.load(Ordering::Acquire);
            let trust_store = self.trust.clone();
            if let Err(error) = std::thread::Builder::new().name("openidea-vcs-roots".into()).spawn(move || {
                scan_repositories(
                    &root,
                    &repos,
                    git_metadata.as_deref(),
                    &settings,
                    &sink,
                    &build_cache,
                    trusted,
                    &trust_store,
                    &retried,
                );
                scanned.store(true, Ordering::Release);
                let backend_scan = BackendScan {
                    backends: &backends,
                    providers: &providers,
                    lock: &scan,
                    trusted: &trust,
                    trust_store: &trust_store,
                };
                backend_scan.run(&root, &settings, &sink, &build_cache);
            }) {
                tracing::warn!(%error, "cannot start repository scan");
            }
        }
        mark("git");
        tracing::info!("opened {} in window {window} in {} ms {laps:?}", root.display(), started.elapsed().as_millis());

        let (db, http_history, agents) = self.project_services(&root, &project_key, &settings, &sink, trusted.clone());
        documents.add_observer(Arc::new(ReviewObserver(Arc::downgrade(&agents))));
        let review_docs = Arc::downgrade(&documents);
        agents.set_review_documents(move |full| {
            let Some(docs) = review_docs.upgrade() else { return Default::default() };
            let paths: Vec<_> = docs
                .open_documents()
                .into_iter()
                .filter_map(|id| docs.identity(id).ok().map(|(path, _)| path))
                .collect();
            // The final write can precede its watcher event by a whole turn.
            if full {
                docs.on_disk_changed(&paths);
            }
            paths.into_iter().map(|path| ide_core::canonicalize(&path).unwrap_or(path)).collect()
        });
        let review_docs = Arc::downgrade(&documents);
        agents.set_review_moving_hook(move || review_docs.upgrade().is_some_and(|docs| docs.moving_files()));
        let review_docs = Arc::downgrade(&documents);
        agents.set_review_encoder(move |path, text| review_docs.upgrade()?.bytes_as_saved(path, text));
        let _ = agents_weak.set(Arc::downgrade(&agents));
        agents.set_fs_watcher_attached(watcher.polling().is_none() && watcher.unwatched_reason().is_none());
        let db_sources_watch = db_sources_watch(&db, &sink, &self.runtime);
        let notebooks = crate::notebook::NotebookService::new(
            self.local_data_dir.join("notebook-runtime").join(uuid::Uuid::new_v4().to_string()),
            sink.clone(),
        );
        notebooks.set_observer(Arc::new(NotebookLspObserver(lsp.clone())));
        ide_agent::registry::maintain(crate::ops::agent::registry_paths(self), !self.background_requests_blocked());
        let plugin_diagnostics =
            crate::plugins::diagnostics::Diagnostics::new(sink.clone(), self.runtime.clone(), &documents, &root);
        documents.add_observer(plugin_diagnostics.clone());
        let project = Arc::new(Project {
            plugin_diagnostics,
            unity_editor,
            unity_pipeline,
            trusted,
            unwatched_sync: closed.child_token(),
            closed,
            flutter: ide_flutter::FlutterDaemon::new(
                root.clone(),
                sink.clone(),
                flutter_tool(&root, &settings, "flutter"),
            ),
            devtools: ide_flutter::ToolServer::devtools(root.clone(), flutter_tool(&root, &settings, "dart")),
            widget_preview: ide_flutter::ToolServer::widget_preview(
                root.clone(),
                flutter_tool(&root, &settings, "flutter"),
            ),
            android_preview: Arc::new(ide_android_preview::worker::PreviewWorker::new()),
            root,
            sink,
            views,
            languages,
            settings,
            documents,
            history,
            android_resources: Mutex::default(),
            library_files: Mutex::default(),
            library_classes: Mutex::default(),
            library_roots: Mutex::default(),
            config_runs: Default::default(),
            moves: FileMoves::new(),
            index_moves: Default::default(),
            index,
            lsp,
            repos,
            backends,
            vcs_providers,
            backend_scan,
            repos_retried,
            repos_scanned,
            unresolved_markers,
            svn,
            external_log_repos: RwLock::default(),
            maven_dirs: RwLock::default(),
            structure: Arc::new(StructureService::new(syntax.clone())),
            syntax,
            detected_roots,
            external_roots,
            member_excludes,
            member_java_exclusions,
            internal_dirs,
            framework_roots,
            member_trust: RwLock::new(initial_member_trust),
            cache_dir: self.local_data_dir.join("cache").join(&project_key),
            java_launches: Default::default(),
            kotlin_debug_notices: Mutex::default(),
            build_problems: Arc::default(),
            reported_files: Default::default(),
            completion_session: Mutex::default(),
            starter_session: Mutex::default(),
            db,
            http_history,
            http_cookies: self.http_cookie_jar(&project_key),
            http_globals: Arc::default(),
            http_auth: Arc::default(),
            agents,
            statuslines: Mutex::default(),
            notebooks,
            kotlin_bridge: Some(kotlin_bridge),
            phpstan: Some(phpstan),
            swiftlint: Some(swiftlint),
            tsc_watch: Some(tsc_watch),
            watcher,
            content_watchers: Mutex::new(content_watchers),
            lsp_watchers: Mutex::default(),
            _scratch_watcher: scratch_watcher,
            git_metadata,
            _db_sources_watch: db_sources_watch,
            plots_watch: Mutex::default(),
            run_configs_flight,
            vcs_status_flight,
            libraries_flight,
            excluded_dirs: Mutex::default(),
            exclusions_epoch,
            groovy_exclusions,
            observability_catalog: Mutex::default(),
            observability_index_lock: Arc::default(),
            observability_index: Arc::default(),
            _library_watch: library_watch,
            files_events_active,
            revision_documents,
            light: false,
            trust: self.trust.clone(),
        });
        project.revision_documents.bind(&project);
        {
            let weak = Arc::downgrade(&project);
            project.lsp.set_candidates_hook(Box::new(move |q, cancel| {
                weak.upgrade().map(|p| p.reference_candidates(q, cancel)).unwrap_or_default()
            }));
        }
        {
            let weak = Arc::downgrade(&project);
            project.lsp.set_file_watch_roots_hook(Box::new(move |roots| {
                if let Some(p) = weak.upgrade() {
                    p.watch_for_language_servers(roots);
                }
            }));
        }
        {
            let weak = Arc::downgrade(&project);
            project.lsp.set_project_excludes_hook(Box::new(move || {
                weak.upgrade().map(|p| p.exclude_globs()).unwrap_or_default()
            }));
        }
        {
            let weak = Arc::downgrade(&project);
            project.agents.set_security_hook(Arc::new(move || {
                weak.upgrade().map(|p| p.settings.effective().agent_security).unwrap_or_default()
            }));
        }
        {
            let settings = project.settings.clone();
            project.agents.set_idle_release_hook(Arc::new(move || {
                ide_core::settings::agent_idle_release_delay(settings.read_effective(|s| s.agents.idle_release_minutes))
            }));
        }
        {
            let weak = Arc::downgrade(&project);
            let trust = self.trust.clone();
            project.agents.set_workspace_roots_hook(Arc::new(move || {
                let Some(p) = weak.upgrade() else { return Vec::new() };
                let mut roots = vec![p.root.clone()];
                roots.extend(crate::mcp::trusted_attachments(&trust, &p.root));
                roots
            }));
        }
        {
            let weak = Arc::downgrade(&project);
            project.agents.set_git_executable_hook(Arc::new(move || weak.upgrade()?.git_executable()));
            let weak = Arc::downgrade(&project);
            project.agents.set_git_enabled_hook(Arc::new(move || weak.upgrade().is_some_and(|p| p.git_enabled())));
            let weak = Arc::downgrade(&project);
            let canon_root = ide_core::canonicalize(&project.root).unwrap_or_else(|_| project.root.clone());
            project.agents.set_repos_hook(Arc::new(move |cwd| {
                let p = weak.upgrade()?;
                if !p.repos_scanned.load(Ordering::Acquire) {
                    return None;
                }
                let same = cwd == p.root
                    || cwd == canon_root
                    || ide_core::canonicalize(cwd).ok().as_deref() == Some(canon_root.as_path());
                same.then(|| p.repos())
            }));
        }
        project.agents.set_skills_policy_hook(self.make_skills_policy_hook(
            project.settings.clone(),
            project.root.clone(),
            Some(Arc::downgrade(&project.index)),
        ));
        // Before anything starts a language server or a tool in the project; a trusted project only.
        crate::xcode_env::apply(&project);
        crate::android_env::apply(&project);
        self.insert_project(window, project.clone());
        self.automations.project_opened_for_all(&project.root, &project.agents);
        let carried_untitled = Some(restore_untitled(&project, carried));
        // A module's sources use the encoding of its POM. Reading the build model can take a while in a
        // large reactor, so it doesn't hold up the window: files it restores before then are decoded again.
        if project.is_trusted() {
            let (project, config) = (project.clone(), self.config_dir.clone());
            self.runtime.spawn_blocking(move || {
                if let Err(e) = crate::ops::build::load_source_encodings(&project, &config) {
                    tracing::warn!("build model of {}: {e}", project.root.display());
                }
            });
        }
        project.start_unwatched_document_sync(&self.runtime);
        project.lsp.prewarm_java_configuration();
        if let Some(bridge) = &project.kotlin_bridge {
            bridge.start(&self.runtime);
        }
        if let Some(phpstan) = &project.phpstan {
            phpstan.start(&self.runtime);
        }
        if let Some(swiftlint) = &project.swiftlint {
            swiftlint.start(&self.runtime);
        }
        if let Some(watch) = &project.tsc_watch {
            watch.apply(&self.runtime);
        }
        if let Some(cmd) = post_start {
            self.environment.spawn_post_start(cmd, project.root.clone(), project.sink.clone());
        }
        if project.is_trusted() {
            let p = project.clone();
            self.runtime.spawn_blocking(move || {
                crate::github_auth::apply_to_project(&p);
            });
        }
        crate::ops::sdk::container_python::ensure(self, &project);
        Ok(OpenedProject { project, carried_untitled })
    }

    /// Database connections, HTTP Client history and coding agents of the project at `root`.
    pub(crate) fn project_services(
        &self,
        root: &Path,
        project_key: &str,
        settings: &Arc<SettingsStore>,
        sink: &SharedSink,
        trusted: Arc<AtomicBool>,
    ) -> (Arc<ide_db::DbManager>, Arc<ide_http::History>, Arc<ide_agent::AgentManager>) {
        let jdbc_jdks = {
            let (root, settings, data_dir) = (root.to_path_buf(), settings.clone(), self.data_dir.clone());
            move || ide_sdk::apply::jdbc_jdks(&root, &settings.effective(), &data_dir)
        };
        let db = Arc::new(
            ide_db::DbManager::new(
                root.to_path_buf(),
                self.data_dir.join("db-passwords.json"),
                self.data_dir.join("db-history.json"),
                self.ssh.clone(),
            )
            .with_global_sources(self.data_dir.clone())
            .with_project_trust(trusted)
            .with_jdbc_jdks(jdbc_jdks)
            .with_local_external_tunnels(self.local_database_tunnels),
        );
        let http_history = Arc::new(ide_http::History::new(self.data_dir.join("http-history").join(project_key)));
        let agents = self.automations.take_or_build_project_agents(self, root, project_key, settings, sink);
        (db, http_history, agents)
    }

    fn http_cookie_jar(&self, project_key: &str) -> Arc<ide_http::CookieJar> {
        Arc::new(ide_http::CookieJar::new(self.data_dir.join("http-cookies").join(format!("{project_key}.json"))))
    }

    pub(crate) fn create_agent_manager(
        &self,
        root: &Path,
        project_key: &str,
        settings: &Arc<SettingsStore>,
        sink: &SharedSink,
        force_git_enabled: Option<bool>,
    ) -> Arc<ide_agent::AgentManager> {
        let live_external =
            self.automations.live_external_task_ids_for((project_key != "__chat_automations__").then_some(root));
        let agents = Arc::new(ide_agent::AgentManager::new_with_live_tasks(
            ide_agent::AgentPaths {
                project_root: root.to_path_buf(),
                store_dir: self.data_dir.join("agents").join(project_key),
                worktrees_dir: agent_worktrees_dir(root, || {
                    // Outside the app data dir: its path has spaces on macOS, which trips up build scripts.
                    dirs::home_dir()
                        .unwrap_or_else(|| self.data_dir.clone())
                        .join(".openidea")
                        .join("worktrees")
                        .join(project_key)
                }),
                models_file: self.data_dir.join("agents").join("models.json"),
                cli_dir: self.local_data_dir.join("agents").join("cli"),
                catalogs: self.agent_catalogs.clone(),
                custom_agents_dir: Some(self.config_dir.join("agents")),
                home_dir: dirs::home_dir(),
                env_secrets: Some(Arc::new(AgentEnvSecrets {
                    secrets: self.agent_secrets.clone(),
                    sink: sink.clone(),
                    told: AtomicBool::new(false),
                })),
            },
            self.runtime.clone(),
            &live_external,
        ));
        agents.start_swarms();
        let settings = settings.clone();
        {
            let settings = settings.clone();
            agents.set_security_hook(Arc::new(move || settings.effective().agent_security));
        }
        {
            let plugin_host = self.plugin_host.clone();
            agents.set_limits_changed_hook(Arc::new(move |provider| {
                if let Some(plugins) = plugin_host.read().upgrade() {
                    plugins.post_events(
                        None,
                        vec![ide_plugin::WorkbenchEvent::AgentLimitsChanged(ide_plugin::AgentLimitsChangedEvent {
                            provider: provider.to_owned(),
                        })],
                    );
                }
            }));
        }
        {
            let settings = settings.clone();
            agents.set_new_task_approvals_hook(Arc::new(move || settings.effective().agents.new_task_approvals));
        }
        {
            let settings = settings.clone();
            agents.set_review_setting_hook(move || settings.effective().agents.review_edits);
        }
        {
            let trust = self.trust.clone();
            agents.set_repo_trust_hook(Arc::new(move |repo_root| {
                let _ = trust.reload();
                trust.window_trusted(repo_root).unwrap_or(false)
            }));
        }
        if project_key != "__chat_automations__" {
            let trust = self.trust.clone();
            agents.set_dispatch_trust_hook(Arc::new(move |proj_root, isolation| {
                let _ = trust.reload();
                if !trust.window_trusted(proj_root).unwrap_or(false) {
                    return Err(format!("Paused: project {} is not trusted (Restricted Mode).", proj_root.display()));
                }
                if isolation == ide_agent::Isolation::Worktree
                    && let Ok(Some(canon_repo)) = ide_agent::canonical_repo_root(proj_root)
                    && !trust.window_trusted(&canon_repo).unwrap_or(false)
                {
                    return Err(format!(
                        "Paused: Git repository {} is not trusted (trust the repository root before running worktree automations).",
                        canon_repo.display()
                    ));
                }
                Ok(())
            }));
        }
        {
            let automations = self.automations.clone();
            let config_dir = self.config_dir.clone();
            let data_dir = self.data_dir.clone();
            let home_dir = self.home_dir();
            let sink_c = sink.clone();
            agents.set_scheduled_blocked_hook(Arc::new(move |meta, reason| {
                automations.pause_blocked_scheduled_turn_raw(
                    &config_dir,
                    &data_dir,
                    home_dir.as_deref(),
                    Some(&sink_c),
                    meta,
                    reason,
                );
            }));
        }
        {
            let settings = settings.clone();
            agents.set_recovery_settings_hook(Arc::new(move || {
                let effective = settings.effective();
                (effective.agents.network_retry_window, effective.agents.resume_interrupted)
            }));
        }
        {
            let settings = settings.clone();
            agents.set_idle_release_hook(Arc::new(move || {
                ide_core::settings::agent_idle_release_delay(settings.read_effective(|s| s.agents.idle_release_minutes))
            }));
        }
        if let Some(git_on) = force_git_enabled {
            agents.set_git_enabled_hook(Arc::new(move || git_on));
        } else {
            let settings = settings.clone();
            agents.set_git_enabled_hook(Arc::new(move || settings.effective().vcs.git.enabled));
        }
        self.set_working_copy_hook(&agents, &settings, sink);
        let approvals = self.mcp_approvals.clone();
        let secrets = self.agent_secrets.clone();
        let root = root.to_path_buf();
        agents.set_skills_policy_hook(self.make_skills_policy_hook(settings.clone(), root.clone(), None));
        let mem_settings = settings.clone();
        let mem_root = root.clone();
        let mem_trust = self.trust.clone();
        agents.set_memory_policy_hook(Box::new(move || {
            let layer = |scope| mem_settings.layer(scope).agents.memory.clone();
            let workspace_trusted = mem_trust.window_trusted(&mem_root).unwrap_or(false);
            ide_agent::memory::MemoryPolicy {
                user: layer(ide_workspace::settings::SettingsScope::Global),
                workspace: layer(ide_workspace::settings::SettingsScope::Project),
                workspace_trusted,
                workspace_roots: crate::ops::agent::workspace_skill_roots(&mem_root),
            }
        }));
        let plug_settings = settings.clone();
        let plug_root = root.clone();
        let plug_trust = self.trust.clone();
        let plug_approvals = self.plugin_approvals.clone();
        agents.set_plugins_policy_hook(Box::new(move || {
            let layer = |scope| plug_settings.layer(scope).agents.plugins.clone();
            let workspace_trusted = plug_trust.window_trusted(&plug_root).unwrap_or(false);
            ide_agent::plugins::PluginsPolicy {
                user: layer(ide_workspace::settings::SettingsScope::Global),
                workspace: layer(ide_workspace::settings::SettingsScope::Project),
                workspace_trusted,
                workspace_roots: crate::ops::agent::workspace_skill_roots(&plug_root),
                approved_capabilities: plug_approvals.snapshot(),
            }
        }));
        {
            let settings = settings.clone();
            agents.set_machines(Arc::new(crate::swarm_machines::SshMachines::new(
                self.ssh.clone(),
                Box::new(move || {
                    let s = settings.effective();
                    (s.ssh.configs, s.agents.swarm)
                }),
            )));
        }
        let sign_ins = self.mcp_sign_ins.clone();
        let servers = {
            let root = root.clone();
            Arc::new(move || crate::ops::agent::session_mcp_servers(&settings, &approvals, &secrets, &root))
        };
        {
            let (servers, sign_ins, root) = (servers.clone(), sign_ins.clone(), root.clone());
            agents.set_mcp_prepare_hook(Box::new(move || {
                let (servers, sign_ins, root) = (servers.clone(), sign_ins.clone(), root.clone());
                Box::pin(async move {
                    if let Ok(servers) = crate::ops::blocking(move || Ok(servers())).await {
                        sign_ins.prepare(&servers, Some(&root)).await;
                    }
                })
            }));
        }
        agents.set_mcp_servers_hook(Box::new(move || {
            let mut servers = servers();
            sign_ins.authorize(&mut servers, Some(&root));
            servers
        }));
        {
            let mcp_executable = self.mcp_executable.clone();
            agents.set_mcp_executable_hook(Box::new(move || mcp_executable.read().clone()));
        }
        agents
    }

    /// Lets `agents` list the changes of a task in a working copy of another version control
    /// system, found as the project's own are: in a trusted folder, with its settings.
    fn set_working_copy_hook(
        &self,
        agents: &ide_agent::AgentManager,
        settings: &Arc<SettingsStore>,
        sink: &SharedSink,
    ) {
        let mut providers = self.vcs_providers.clone();
        // Reading status and BASE is local: svn never asks for a login here.
        let svn = self.subversion.map(|_| crate::svn::context(sink, false));
        if let Some(ctx) = &svn {
            providers.push(Arc::new(ide_svn::Provider::new(ctx.clone())));
        }
        if providers.is_empty() {
            return;
        }
        let (settings, trust) = (settings.clone(), self.trust.clone());
        agents.set_working_copy_hook(Arc::new(move |folder| {
            if !trust.window_trusted(folder).unwrap_or(false) {
                return Ok(None);
            }
            if let Some(ctx) = &svn {
                ctx.set_settings(crate::svn::settings(&settings.read_effective(|s| s.vcs.svn.clone())));
            }
            for provider in &providers {
                if let Some(found) = provider.discover(folder)? {
                    return Ok(Some(found));
                }
            }
            Ok(None)
        }));
    }

    /// Builds the skill-policy hook sessions resolve against: both settings layers, current
    /// workspace trust, plugin skill dirs, and (when a project index exists) all non-ignored
    /// indexed `SKILL.md` files for deep monorepo discovery.
    fn make_skills_policy_hook(
        &self,
        settings: Arc<SettingsStore>,
        root: PathBuf,
        index: Option<std::sync::Weak<ProjectIndex>>,
    ) -> Box<ide_agent::SkillsPolicyFn> {
        let trust = self.trust.clone();
        let plugin_host = self.plugin_host.read().clone();
        Box::new(move || {
            let layer = |scope| settings.layer(scope).agents.skills.clone();
            let workspace_trusted = trust.window_trusted(&root).unwrap_or(false);
            let plugin_dirs = plugin_host
                .upgrade()
                .map(|plugins| plugins.skill_dirs(Some(&root), workspace_trusted))
                .unwrap_or_default();
            let indexed_skill_files = index
                .as_ref()
                .and_then(std::sync::Weak::upgrade)
                .map(|idx| crate::ops::agent::indexed_skill_files(&idx))
                .unwrap_or_default();
            ide_agent::SkillsPolicy {
                user: layer(ide_workspace::settings::SettingsScope::Global),
                workspace: layer(ide_workspace::settings::SettingsScope::Project),
                workspace_trusted,
                workspace_roots: crate::ops::agent::workspace_skill_roots(&root),
                plugin_dirs,
                indexed_skill_files,
            }
        })
    }
}

impl Host {
    /// Opens `window` for editing loose files (LightEdit), `file` first: documents
    /// with syntax highlighting, saving and Local History over the global settings,
    /// without an index, repositories or project settings. The window is never
    /// trusted; language servers and formatters serve the files the user trusts
    /// one by one ([`Project::require_file_trust`]). A window already in LightEdit keeps its session; only its watchers grow.
    pub fn open_light(&self, window: &str, file: &Path) -> IdeResult<Arc<Project>> {
        self.open_light_with_untitled(window, Some(file)).map(|result| result.project)
    }

    /// LightEdit without a file (a welcome window's File › New File): rooted
    /// at the user's home folder, watching nothing until a buffer is saved
    /// into a real folder ([`Project::watch_light_dir`]).
    pub fn open_light_empty(&self, window: &str) -> IdeResult<Arc<Project>> {
        self.open_light_with_untitled(window, None).map(|result| result.project)
    }

    pub fn open_light_with_untitled(&self, window: &str, file: Option<&Path>) -> IdeResult<OpenedProject> {
        if let Some(file) = file {
            let file = ide_core::canonicalize(file)?;
            if file.is_dir() {
                return Err(IdeError::invalid(format!("{} is a folder", file.display())));
            }
            let dir = file.parent().ok_or_else(|| IdeError::invalid("no parent folder"))?;
            return self.open_light_in(window, dir.to_path_buf(), Some(dir));
        }
        let dir = dirs::home_dir().unwrap_or_else(std::env::temp_dir);
        self.open_light_in(window, dir, None)
    }

    fn open_light_in(&self, window: &str, dir: PathBuf, watch_dir: Option<&Path>) -> IdeResult<OpenedProject> {
        let opening = self.opening(window);
        let _opening = opening.lock();
        if let Ok(current) = self.project(window)
            && current.light
        {
            if let Some(dir) = watch_dir {
                current.watch_light_dir(dir);
            }
            return Ok(OpenedProject { project: current, carried_untitled: None });
        }
        if let Some(dir) = watch_dir {
            self.wait_detached_closes_for(dir);
        }
        let (views, sink, revision_documents) = self.project_sink(window);
        let settings = Arc::new(SettingsStore::load(&self.config_dir, None));
        let effective = settings.effective();
        let languages = Arc::new(self.languages.fork());
        languages.set_file_types(FileTypes::from_settings(&effective.files, None));
        let documents = documents(&sink, &languages, None, &FrameworkRoots::default());
        documents.set_file_defaults(ide_workspace::FileDefaults::from_settings(&effective, None));
        let history = Arc::new(LocalHistory::open(&self.data_dir.join("history"), &dir)?);
        history.set_retention(history_retention(&effective));
        let index = ProjectIndex::unindexed(&dir, languages.clone(), self.syntax(), sink.clone())?;
        let lsp = LspManager::new(dir.clone(), languages.clone(), sink.clone());
        lsp.set_java_build_coordinator(self.java_build_coordinator.clone());
        let trust = self.trust.clone();
        lsp.set_loose_files(Box::new(move |file| trust.file_trusted(file)));
        self.configure_language_servers(&lsp, &dir, &settings, &documents, &sink, ServerScope::LooseFiles);
        let syntax = Arc::new(SyntaxCache::new(self.syntax()));
        documents.add_observer(Arc::new(SyntaxObserver(syntax.clone())));
        documents.add_observer(Arc::new(LspObserver(lsp.clone())));
        documents.add_observer(Arc::new(HistoryObserver::new(history.clone())));
        let watcher = match watch_dir {
            Some(dir) => light_watcher(dir, &sink, &documents, &history)?,
            // A quiet private folder stands in until the first save brings a
            // real folder in.
            None => {
                let idle = self.local_data_dir.join("light-edit");
                std::fs::create_dir_all(&idle)?;
                light_watcher(&idle, &sink, &documents, &history)?
            }
        };
        let project_key = project_key(&dir);
        let trusted = Arc::new(AtomicBool::new(false));
        let (db, http_history, agents) = self.project_services(&dir, &project_key, &settings, &sink, trusted.clone());
        let notebooks = crate::notebook::NotebookService::new(
            self.local_data_dir.join("notebook-runtime").join(uuid::Uuid::new_v4().to_string()),
            sink.clone(),
        );
        let plugin_diagnostics =
            crate::plugins::diagnostics::Diagnostics::new(sink.clone(), self.runtime.clone(), &documents, &dir);
        documents.add_observer(plugin_diagnostics.clone());
        let closed = CancellationToken::new();
        let project = Arc::new(Project {
            plugin_diagnostics,
            unity_editor: UnityEditor::new(dir.clone(), sink.clone(), trusted.clone(), closed.clone()),
            unity_pipeline: UnityPipeline::new(dir.clone(), sink.clone(), trusted.clone(), closed.clone()),
            trusted,
            unwatched_sync: closed.child_token(),
            closed,
            flutter: ide_flutter::FlutterDaemon::new(
                dir.clone(),
                sink.clone(),
                flutter_tool(&dir, &settings, "flutter"),
            ),
            devtools: ide_flutter::ToolServer::devtools(dir.clone(), flutter_tool(&dir, &settings, "dart")),
            widget_preview: ide_flutter::ToolServer::widget_preview(
                dir.clone(),
                flutter_tool(&dir, &settings, "flutter"),
            ),
            android_preview: Arc::new(ide_android_preview::worker::PreviewWorker::new()),
            sink,
            views,
            languages,
            settings,
            documents,
            history,
            android_resources: Mutex::default(),
            library_files: Mutex::default(),
            library_classes: Mutex::default(),
            library_roots: Mutex::default(),
            config_runs: Default::default(),
            moves: FileMoves::new(),
            index_moves: Default::default(),
            index,
            lsp,
            repos: Arc::default(),
            backends: Arc::default(),
            vcs_providers: Arc::new([]),
            backend_scan: Arc::default(),
            repos_retried: Arc::default(),
            repos_scanned: Arc::default(),
            unresolved_markers: Arc::default(),
            svn: None,
            external_log_repos: RwLock::default(),
            maven_dirs: RwLock::default(),
            structure: Arc::new(StructureService::new(syntax.clone())),
            syntax,
            detected_roots: Arc::default(),
            external_roots: Arc::default(),
            member_excludes: Arc::default(),
            member_java_exclusions: Arc::default(),
            internal_dirs: host_internal_dirs(&self.config_dir, &self.data_dir, &self.local_data_dir),
            framework_roots: Arc::default(),
            member_trust: RwLock::default(),
            cache_dir: self.local_data_dir.join("cache").join(&project_key),
            java_launches: Default::default(),
            kotlin_debug_notices: Mutex::default(),
            build_problems: Arc::default(),
            reported_files: Default::default(),
            completion_session: Mutex::default(),
            starter_session: Mutex::default(),
            db,
            http_history,
            http_cookies: self.http_cookie_jar(&project_key),
            http_globals: Arc::default(),
            http_auth: Arc::default(),
            agents,
            statuslines: Mutex::default(),
            notebooks,
            kotlin_bridge: None,
            phpstan: None,
            swiftlint: None,
            tsc_watch: None,
            watcher: Arc::new(watcher),
            content_watchers: Mutex::new(Vec::new()),
            lsp_watchers: Mutex::default(),
            _scratch_watcher: None,
            git_metadata: None,
            _db_sources_watch: None,
            plots_watch: Mutex::default(),
            run_configs_flight: Arc::default(),
            vcs_status_flight: Arc::default(),
            libraries_flight: Arc::default(),
            excluded_dirs: Mutex::default(),
            exclusions_epoch: Arc::default(),
            groovy_exclusions: Arc::default(),
            observability_catalog: Mutex::default(),
            observability_index_lock: Arc::default(),
            observability_index: Arc::default(),
            _library_watch: Arc::default(),
            files_events_active: Arc::new(AtomicBool::new(false)),
            revision_documents,
            light: true,
            trust: self.trust.clone(),
            root: dir,
        });
        project.revision_documents.bind(&project);
        tracing::info!("window {window} edits {} without a project", project.root.display());
        let mut carried = Vec::new();
        self.close_project_for_switch(window, &mut carried);
        if let Some(dir) = watch_dir {
            self.wait_detached_closes_for(dir);
        }
        self.insert_project(window, project.clone());
        let carried_untitled = Some(restore_untitled(&project, carried));
        Ok(OpenedProject { project, carried_untitled })
    }
}

/// Why a tool that writes or runs refuses a project the user hasn't trusted.
pub(crate) const RESTRICTED_MODE: &str = "Project is in Restricted Mode. Trust the project to enable execution.";

/// The same for a window editing loose files, which has no project to trust.
const RESTRICTED_WINDOW: &str =
    "A file opened on its own is in Restricted Mode. Open its folder as a project to enable execution.";
/// The same for what a loose file gets once it is trusted. The UI shows it as it is (`unavailableText`).
const RESTRICTED_FILE: &str = "This file is in Restricted Mode. Trust the file or open its folder as a project.";

impl Project {
    pub fn is_trusted(&self) -> bool {
        self.trusted.load(Ordering::Acquire)
    }

    pub fn require_trust(&self) -> IdeResult<()> {
        if self.is_trusted() {
            Ok(())
        } else {
            Err(IdeError::unavailable(if self.light { RESTRICTED_WINDOW } else { RESTRICTED_MODE }))
        }
    }

    /// [`Self::require_trust`] for language features and formatting of the file at `path`: without a
    /// project, the file itself has to be trusted.
    pub fn require_file_trust(&self, path: &Path) -> IdeResult<()> {
        if !self.light {
            return self.require_trust();
        }
        if self.trust.file_trusted(path) { Ok(()) } else { Err(IdeError::unavailable(RESTRICTED_FILE)) }
    }

    /// The folder that tools run on the file at `path` take as its project.
    pub(crate) fn tool_root(&self, path: &Path) -> PathBuf {
        match path.parent() {
            Some(dir) if self.light => dir.to_path_buf(),
            _ => self.root.clone(),
        }
    }

    fn is_covered_by_watchers(&self, path: &Path) -> bool {
        self.watcher.covers_file(path)
            || self.content_watchers.lock().iter().any(|(_, w)| w.covers_file(path))
            || self._scratch_watcher.as_ref().is_some_and(|w| w.covers_file(path))
    }

    /// Reports `changes` through the watcher covering each path, as if it had seen them: the
    /// index, the language servers and open editors catch up with changes whose events the OS
    /// dropped. Paths no watcher covers are left out.
    pub(crate) fn report_disk_changes(&self, changes: &ide_index::DiskChanges) {
        let content = self.content_watchers.lock();
        let watchers: Vec<&Watcher> = std::iter::once(&*self.watcher).chain(content.iter().map(|(_, w)| w)).collect();
        let owner = |path: &PathBuf| watchers.iter().position(|w| w.covers_file(path));
        for (i, watcher) in watchers.iter().enumerate() {
            let own =
                |paths: &[PathBuf]| -> Vec<PathBuf> { paths.iter().filter(|p| owner(p) == Some(i)).cloned().collect() };
            let (created, modified, removed) = (own(&changes.created), own(&changes.modified), own(&changes.removed));
            if !(created.is_empty() && modified.is_empty() && removed.is_empty()) {
                watcher.report(&created, &modified, &removed);
            }
        }
    }

    fn is_covered_by_watchers_nonblocking(&self, path: &Path) -> bool {
        self.watcher.covers_file(path)
            || self.content_watchers.try_lock().is_some_and(|w| w.iter().any(|(_, w)| w.covers_file(path)))
            || self._scratch_watcher.as_ref().is_some_and(|w| w.covers_file(path))
    }

    #[cfg(test)]
    pub(crate) fn stop_unwatched_document_sync(&self) {
        self.unwatched_sync.cancel();
    }

    /// The project watcher cannot see every open file (for example, dependency sources
    /// outside its roots or generated sources in excluded build folders). Check only
    /// those open documents on a blocking worker, rather than scanning those directories.
    fn start_unwatched_document_sync(self: &Arc<Self>, runtime: &tokio::runtime::Handle) {
        let project = Arc::downgrade(self);
        let stop = self.unwatched_sync.clone();
        runtime.spawn(async move {
            loop {
                tokio::select! {
                    _ = stop.cancelled() => break,
                    _ = tokio::time::sleep(Duration::from_secs(1)) => {}
                }
                let Some(project_arc) = project.upgrade() else { break };
                if stop.is_cancelled() {
                    break;
                }
                if !project_arc
                    .documents
                    .has_unwatched_documents(|path| project_arc.is_covered_by_watchers_nonblocking(path))
                {
                    continue;
                }
                let stop_blocking = stop.clone();
                if tokio::task::spawn_blocking(move || {
                    if stop_blocking.is_cancelled() {
                        return false;
                    }
                    project_arc.documents.sync_unwatched_from_disk(|path| project_arc.is_covered_by_watchers(path));
                    true
                })
                .await
                .ok()
                    != Some(true)
                {
                    break;
                }
            }
        });
    }

    /// Bumps per-project scan singleflight epochs so subsequent calls do not join an older
    /// in-flight scan started before a settings, workspace, or repository change.
    pub(crate) fn invalidate_scans(&self) {
        self.exclusions_epoch.fetch_add(1, Ordering::AcqRel);
        self.run_configs_flight.invalidate();
        self.vcs_status_flight.invalidate();
        self.libraries_flight.invalidate();
        ide_build::maven::invalidate_loads(&self.root);
        *self.observability_catalog.lock() = None;
        *self.observability_index.lock() = None;
    }

    /// LightEdit: follow external changes to the files of `dir` (its own entries only).
    pub fn watch_light_dir(&self, dir: &Path) {
        if !self.light {
            return;
        }
        let dir = ide_core::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
        let mut watchers = self.content_watchers.lock();
        if dir == self.root || watchers.iter().any(|(p, _)| *p == dir) {
            return;
        }
        match light_watcher(&dir, &self.sink, &self.documents, &self.history) {
            Ok(w) => watchers.push((dir, w)),
            Err(e) => tracing::warn!("watching {}: {e}", dir.display()),
        }
    }
}

/// The documents of a project whose languages and UI modes `languages` detects,
/// looking for frameworks' root markers up to the root holding the file, as language
/// servers do: `root` or the deepest of `roots` (anywhere for loose files).
fn documents(
    sink: &SharedSink,
    languages: &Arc<LanguageRegistry>,
    root: Option<&Path>,
    roots: &FrameworkRoots,
) -> Arc<Documents> {
    let (detect, modes, root, roots) =
        (languages.clone(), languages.clone(), root.map(Path::to_path_buf), roots.clone());
    Arc::new(
        Documents::new(sink.clone(), Box::new(move |p: &Path, first: Option<&str>| detect.detect(p, first)))
            .with_ui_mode_detection(Box::new(move |p: &Path, lang: &LanguageId| {
                let root = root.as_deref().map(|root| framework_root(root, &roots.read(), p));
                modes.framework_ui_mode(lang, p, root.as_deref())
            })),
    )
}

/// [`Project::maven_dirs`]. Build models load side by side: one that started before the published
/// one must not replace it.
#[derive(Default)]
pub(crate) struct MavenDirs {
    started: u64,
    published: u64,
    dirs: HashMap<(PathBuf, PathBuf), PathBuf>,
}

impl MavenDirs {
    /// A load starts, before it reads the settings: the number to [`publish`](Self::publish) with.
    pub(crate) fn begin(&mut self) -> u64 {
        self.started += 1;
        self.started
    }

    pub(crate) fn publish(&mut self, load: u64, dirs: HashMap<(PathBuf, PathBuf), PathBuf>) {
        if load > self.published {
            (self.published, self.dirs) = (load, dirs);
        }
    }

    pub(crate) fn get(&self, project: &Path, pom: &Path) -> Option<&PathBuf> {
        if self.dirs.is_empty() {
            return None;
        }
        let dir = |pom: PathBuf| self.dirs.get(&(project.to_path_buf(), pom));
        // A POM no project lists, or one opened through a symlink.
        dir(pom.to_path_buf()).or_else(|| dir(ide_core::canonicalize(pom).ok()?))
    }
}

type FrameworkRoots = Arc<RwLock<Vec<PathBuf>>>;

/// The root whose frameworks `path` belongs to: the project folder when it holds the file, else
/// the outermost of `roots` holding it (a workspace project beside the project folder), so the
/// marker search never stops below a marker it found before (a content root inside an Angular
/// folder keeps `angular.json` above it in reach).
fn framework_root(root: &Path, roots: &[PathBuf], path: &Path) -> PathBuf {
    if path.starts_with(root) {
        return root.to_path_buf();
    }
    roots
        .iter()
        .filter(|r| path.starts_with(r))
        .min_by_key(|r| r.components().count())
        .map_or_else(|| root.to_path_buf(), PathBuf::clone)
}

/// Data sources edited on disk outside the Database tool window (by hand, by a coding
/// agent): connections made with the old settings close and the tree re-reads them,
/// without reopening the project.
fn db_sources_watch(
    db: &Arc<ide_db::DbManager>,
    sink: &SharedSink,
    runtime: &tokio::runtime::Handle,
) -> Option<ide_db::SourcesWatch> {
    let (weak, sink, runtime) = (Arc::downgrade(db), sink.clone(), runtime.clone());
    db.watch_sources(Box::new(move || {
        let Some(db) = weak.upgrade() else { return };
        let sink = sink.clone();
        runtime.spawn(async move {
            db.reconcile_sources().await;
            sink.emit(IdeEvent::DbSourcesChanged);
        });
    }))
    .inspect_err(|e| tracing::warn!("{}", e.message))
    .ok()
}

fn light_watcher(
    dir: &Path,
    sink: &SharedSink,
    documents: &Arc<Documents>,
    history: &Arc<LocalHistory>,
) -> IdeResult<Watcher> {
    let (documents, history) = (documents.clone(), history.clone());
    Watcher::start_with(
        dir,
        Vec::new(),
        sink.clone(),
        Box::new(move |batch| {
            let changed: Vec<PathBuf> = batch.created.iter().chain(&batch.modified).cloned().collect();
            documents.on_disk_changed(&changed);
            documents.invalidate_closed_file_text(&batch.removed);
            documents.invalidate_closed_file_text(&batch.ignored);
            if let Some(scope) = &batch.rescan {
                documents.on_events_dropped(|path| scope.covers_file(path));
            }
            record_external_changes(&history, &changed, &batch.removed);
        }),
        ide_vfs::WatchMode::Flat,
    )
}

/// `flutter` / `dart` as Settings › Flutter chooses them, read each time the daemon or DevTools starts.
fn flutter_tool(root: &Path, settings: &Arc<SettingsStore>, command: &'static str) -> ide_flutter::Configured {
    let (root, settings) = (root.to_path_buf(), settings.clone());
    Box::new(move || ide_sdk::apply::tool_command(&root, &settings.effective(), command))
}

/// Looks for repositories nested below the project (and the one containing it);
/// emits `VcsChanged` when the set of roots changed, or once after `retried` was set.
#[allow(clippy::too_many_arguments)]
fn scan_repositories(
    root: &Path,
    repos: &RwLock<Repos>,
    git_metadata: Option<&ide_vcs::MetadataWatch>,
    settings: &SettingsStore,
    sink: &SharedSink,
    build_cache: &Path,
    trusted: bool,
    trust_store: &TrustStore,
    retried: &AtomicBool,
) {
    match discover_repositories(root, settings, build_cache, trusted, trust_store) {
        Ok(found) => {
            // A Retry dropped repositories without updating the metadata watches.
            let retried = retried.swap(false, Ordering::AcqRel);
            if retried || found.roots() != repos.read().roots() {
                if let Some(watch) = git_metadata {
                    // Restricted Mode decides which mailmaps the watch follows.
                    for repo in found.all() {
                        repo.set_execution_allowed(trusted);
                    }
                    watch.set_repos(found.all(), root);
                }
                *repos.write() = found;
                sink.emit(IdeEvent::VcsChanged { root: root.to_path_buf().into() });
            }
        }
        Err(e) => tracing::warn!("looking for git repositories: {e}"),
    }
}

/// The repository containing `root` and those nested below it or below a content root,
/// with the project's Directory Mappings applied.
/// The project-open scan and the watcher's rescan share these skip rules.
fn discover_repositories(
    root: &Path,
    settings: &SettingsStore,
    build_cache: &Path,
    trusted: bool,
    trust_store: &TrustStore,
) -> IdeResult<Repos> {
    let settings = settings.effective();
    // Git integration off: the project has no repositories, so nothing runs git for it.
    if !settings.vcs.git.enabled {
        return Ok(Repos::default());
    }
    let found = detect_repositories(root, &settings, build_cache, trusted, trust_store)?;
    let mappings = &settings.vcs.mappings;
    if mappings.is_empty() {
        return Ok(found);
    }
    let resolve = |list: &[String]| -> Vec<PathBuf> { list.iter().map(|p| VcsMappings::resolve(root, p)).collect() };
    Ok(found.mapped(&resolve(&mappings.excluded), &resolve(&mappings.added), root))
}

fn detect_repositories(
    root: &Path,
    settings: &ide_core::settings::Settings,
    build_cache: &Path,
    trusted: bool,
    trust_store: &TrustStore,
) -> IdeResult<Repos> {
    let mut roots = vec![root.to_path_buf()];
    roots.extend(content_roots(settings, root, build_cache, trusted, trust_store));
    Repos::discover_roots(&roots, &repository_scan_skips(root, settings))
}

/// Folders the search for nested repositories leaves out, besides hidden and dependency ones:
/// the ignored names, Unity's generated folders and the folders marked Excluded in the project
/// at `root` (like IDEA's `VcsRootScanner`, which doesn't visit excluded folders).
fn repository_scan_skips(root: &Path, settings: &ide_core::settings::Settings) -> impl Fn(&Path) -> bool {
    let ignored = settings.ignored_names();
    let excluded: Vec<PathBuf> = ProjectRoots::compute(Vec::new(), &settings.project_structure)
        .roots
        .into_iter()
        .filter(|r| r.kind == ide_workspace::RootKind::Excluded && !r.path.is_empty())
        .map(|r| root.join(r.path))
        .collect();
    move |p: &Path| {
        excluded.iter().any(|e| e == p)
            || p.file_name().is_some_and(|n| {
                let name = n.to_string_lossy();
                ignored.is_ignored_name(&name)
                    || (ide_workspace::unity::GENERATED_DIRS.contains(&name.as_ref())
                        && p.parent().is_some_and(ide_workspace::unity::is_project))
            })
    }
}

/// Whether a scan of the project at `root` would look for a repository at `dir` and keep it.
fn repository_searched(root: &Path, dir: &Path, settings: &ide_core::settings::Settings) -> bool {
    settings.vcs.git.enabled
        && !repository_excluded(root, dir, &settings.vcs.mappings)
        && Repos::searched(root, dir, &repository_scan_skips(root, settings))
}

fn repository_excluded(project_root: &Path, repo_root: &Path, mappings: &VcsMappings) -> bool {
    let repo_canon = ide_core::canonicalize(repo_root).ok();
    mappings.excluded.iter().any(|entry| {
        let excluded = VcsMappings::resolve(project_root, entry);
        excluded == repo_root
            || ide_core::canonicalize(&excluded)
                .ok()
                .is_some_and(|path| path == repo_root || repo_canon.as_deref() == Some(path.as_path()))
    })
}

/// When `dir`'s working-copy marker last changed.
fn marker_time(dir: &Path, markers: &[String]) -> Option<std::time::SystemTime> {
    markers.iter().find_map(|m| dir.join(m).metadata().and_then(|m| m.modified()).ok())
}

/// Asks `providers` in order about `folder`; the first to answer adds its working copy to
/// `found`, unless one with the same root is there already.
fn ask_providers<'a>(
    folder: &Path,
    providers: impl IntoIterator<Item = &'a Arc<dyn BackendProvider>>,
    found: &mut Vec<Arc<dyn Backend>>,
) {
    for provider in providers {
        match provider.discover(folder) {
            Ok(Some(backend)) => {
                if !found.iter().any(|b| b.root() == backend.root()) {
                    found.push(backend);
                }
                return;
            }
            Ok(None) => {}
            Err(e) => tracing::warn!("looking for a working copy in {}: {e}", folder.display()),
        }
    }
}

/// The working copy among `backends` that `path` belongs to ([`Project::backend_of`]): the
/// deepest one holding it, unless a Git repository at or below its root holds the path.
pub(crate) fn backend_for<'a>(
    backends: &'a [Arc<dyn Backend>],
    repos: &Repos,
    path: &Path,
) -> Option<&'a Arc<dyn Backend>> {
    let backend =
        backends.iter().filter(|b| path.starts_with(b.root())).max_by_key(|b| b.root().components().count())?;
    let nested_git = repos.for_path(path).is_some_and(|r| r.root().starts_with(backend.root()));
    (!nested_git).then_some(backend)
}

/// What a scan of the non-Git working copies works on: the list it replaces, the providers
/// asked, the lock that serialises scans and the project's trust, read under that lock.
struct BackendScan<'a> {
    backends: &'a RwLock<Vec<Arc<dyn Backend>>>,
    providers: &'a [Arc<dyn BackendProvider>],
    lock: &'a Mutex<()>,
    trusted: &'a AtomicBool,
    trust_store: &'a TrustStore,
}

impl BackendScan<'_> {
    /// Asks the providers for the working copies holding the project root and its content
    /// roots; emits `VcsChanged` when the set changed. An untrusted project gets none and runs
    /// nothing. Scans run one at a time, each reading the trust when it starts, so a scan
    /// started before a trust change can't overwrite the one after it. Providers are asked in
    /// registration order and the first to answer for a folder wins it.
    fn run(&self, root: &Path, settings: &SettingsStore, sink: &SharedSink, build_cache: &Path) {
        let _scan = self.lock.lock();
        let trusted = self.trusted.load(Ordering::Acquire);
        let mut found: Vec<Arc<dyn Backend>> = Vec::new();
        if trusted && !self.providers.is_empty() {
            let settings = settings.effective();
            let mut folders = vec![root.to_path_buf()];
            folders.extend(content_roots(&settings, root, build_cache, trusted, self.trust_store));
            let markers: Vec<&str> = self.providers.iter().filter_map(|p| p.marker()).collect();
            let skip = repository_scan_skips(root, &settings);
            for folder in &folders {
                // The folder itself (its working copy may start above it): every provider.
                if !found.iter().any(|b| folder.starts_with(b.root())) {
                    let before = found.len();
                    ask_providers(folder, self.providers, &mut found);
                    // Found above the folder: the folder is not versioned in that checkout. A Git
                    // project there is the Git repository's alone, not the whole checkout's (whose
                    // other files would show as this project's changes).
                    let above = found.get(before).is_some_and(|b| b.root() != folder && folder.starts_with(b.root()));
                    if above
                        && (folder.join(".git").exists()
                            || !ide_vcs::marked_folders(folder, &[".git"], &skip).is_empty())
                    {
                        found.truncate(before);
                    }
                }
                // Working copies nested below it, like nested Git repositories: a separate
                // checkout or a directory external inside a working copy, or one inside a Git
                // repository. Only the providers whose marker the folder holds are asked.
                if markers.is_empty() {
                    continue;
                }
                for nested in ide_vcs::marked_folders(folder, &markers, &skip) {
                    if found.iter().any(|b| b.root() == nested) {
                        continue;
                    }
                    let marked = self.providers.iter().filter(|p| p.marker().is_some_and(|m| nested.join(m).exists()));
                    ask_providers(&nested, marked, &mut found);
                }
            }
            // Working copies the backends know of inside them (externals in `vendor/`, deeper
            // than the search goes), and those inside these in turn.
            let mut i = 0;
            while i < found.len() {
                for nested in found[i].nested_roots() {
                    if nested.starts_with(root) && !found.iter().any(|b| b.root() == nested) {
                        ask_providers(&nested, self.providers, &mut found);
                    }
                }
                i += 1;
            }
        }
        let roots =
            |list: &[Arc<dyn Backend>]| list.iter().map(|b| (b.kind(), b.root().to_path_buf())).collect::<Vec<_>>();
        if roots(&found) != roots(&self.backends.read()) {
            *self.backends.write() = found;
            sink.emit(IdeEvent::VcsChanged { root: root.to_path_buf().into() });
        }
    }
}

impl Project {
    /// The repository roots detection finds, before Directory Mappings exclude or add any.
    pub fn detected_repository_roots(&self) -> IdeResult<Vec<PathBuf>> {
        let settings = self.settings.effective();
        let cache = self.build_cache_dir();
        Ok(detect_repositories(&self.root, &settings, &cache, self.is_trusted(), &self.trust)?.roots())
    }

    /// Whether the search for repositories that starts with the project has ended.
    pub fn repositories_searched(&self) -> bool {
        self.repos_scanned.load(Ordering::Acquire)
    }

    pub fn refresh_repositories(&self) {
        scan_repositories(
            &self.root,
            &self.repos,
            self.git_metadata.as_deref(),
            &self.settings,
            &self.sink,
            &self.build_cache_dir(),
            self.is_trusted(),
            &self.trust,
            &self.repos_retried,
        );
        self.repos_scanned.store(true, Ordering::Release);
        self.refresh_backends();
    }

    /// Retry for unavailable repositories: drops the linked worktrees Git removed and keeps every
    /// other known repository (one that is only unreachable comes back by itself). The roots dropped.
    pub fn retry_repositories(&self) -> Vec<PathBuf> {
        // Bound first: the read lock must not last through the disk checks.
        let snapshot = self.repos.read().clone();
        let removed = snapshot.unregistered_worktrees();
        if removed.is_empty() {
            return Vec::new();
        }
        // As in `discover_repositories`: a set with Directory Mappings went through `Repos::mapped`.
        let mapped = !self.settings.effective().vcs.mappings.is_empty();
        // Removed from the current set, so a set a scan published meanwhile only loses these.
        let mut repos = self.repos.write();
        let Some(kept) = repos.without(&removed, mapped.then_some(self.root.as_path())) else {
            return Vec::new();
        };
        let roots = kept.roots();
        let dropped = repos.roots().into_iter().filter(|r| !roots.contains(r)).collect();
        *repos = kept;
        drop(repos);
        // The metadata watches stay until the next scan (a kept repository that is away can't
        // list its git directories now); that scan publishes even though the roots are the same.
        self.repos_retried.store(true, Ordering::Release);
        self.sink.emit(IdeEvent::VcsChanged { root: self.root.clone().into() });
        dropped
    }

    /// Looks for the non-Git working copies again: they are found in a trusted project only,
    /// so trusting it (or restricting it) changes the answer.
    pub fn refresh_backends(&self) {
        self.apply_svn_settings();
        self.unresolved_markers.lock().clear();
        let scan = BackendScan {
            backends: &self.backends,
            providers: &self.vcs_providers,
            lock: &self.backend_scan,
            trusted: &self.trusted,
            trust_store: &self.trust,
        };
        scan.run(&self.root, &self.settings, &self.sink, &self.build_cache_dir());
    }

    /// Settings › Version Control › Subversion as this project has them, for its next svn
    /// command. An untrusted project's own svn settings never run (as with its Git executable):
    /// the global ones apply. Written only when they changed.
    pub fn apply_svn_settings(&self) {
        let Some(ctx) = &self.svn else { return };
        let svn = if self.is_trusted() {
            self.settings.read_effective(|s| s.vcs.svn.clone())
        } else {
            self.settings.layer(ide_workspace::settings::SettingsScope::Global).vcs.svn
        };
        let next = crate::svn::settings(&svn);
        if ctx.settings() != next {
            ctx.set_settings(next);
            // Another svn may read the folders this one could not.
            self.unresolved_markers.lock().clear();
        }
    }

    /// Tells the UI that what version control reports changed without a file event (a file
    /// was opened for edit).
    pub fn vcs_changed(&self) {
        self.sink.emit(IdeEvent::VcsChanged { root: self.root.clone().into() });
    }

    /// The project's non-Git working copies; none while it is in Restricted Mode. A working
    /// copy rooted where a Git repository is (a folder with both `.git` and `.svn`) is left to
    /// Git, so each root is reported once.
    pub fn backends(&self) -> Vec<Arc<dyn Backend>> {
        if !self.is_trusted() {
            return Vec::new();
        }
        self.apply_svn_settings();
        let repos = self.repos.read();
        self.backends.read().iter().filter(|b| repos.at_root(b.root()).is_none()).cloned().collect()
    }

    /// The non-Git working copy `path` belongs to: the deepest one holding it, unless a Git
    /// repository at or below that working copy's root holds the path (a Git checkout inside
    /// a Perforce workspace stays Git's).
    pub fn backend_of(&self, path: &Path) -> Option<Arc<dyn Backend>> {
        backend_for(&self.backends(), &self.repos.read(), path).cloned()
    }

    /// The non-Git working copy rooted at `at`; without `at`, the first one of a project that
    /// has no Git repository, where Git would use its primary repository.
    pub fn backend_at(&self, at: Option<&Path>) -> Option<Arc<dyn Backend>> {
        match at {
            Some(root) => self.backends().into_iter().find(|b| b.root() == root),
            None if self.repos.read().is_empty() => self.backends().into_iter().next(),
            None => None,
        }
    }

    /// Settings › Version Control › Git › Enable Git integration (effective value).
    pub fn git_enabled(&self) -> bool {
        self.settings.read_effective(|s| s.vcs.git.enabled)
    }

    /// Settings › Version Control › Git › Path to Git executable, this project's value (its own
    /// layer over the global one); `None` when it is empty or the project is not trusted.
    /// Every git started for the project runs it: the project's repositories carry it, and work
    /// that opens repositories of its own (agent worktrees, gh, plugins) passes it to
    /// [`ide_vcs::with_git_executable`].
    pub fn git_executable(&self) -> Option<PathBuf> {
        let git = self.settings.read_effective(|s| s.vcs.git.executable.trim().to_owned());
        (self.is_trusted() && !git.is_empty()).then(|| PathBuf::from(git))
    }

    /// The project's git repositories.
    pub fn repos(&self) -> Repos {
        let repos = self.repos.read().clone();
        let trusted = self.is_trusted();
        let git = self.git_executable();
        for repo in repos.all() {
            repo.set_execution_allowed(trusted);
            repo.set_git_executable(git.as_deref());
        }
        repos
    }

    /// Runs `f` with the repository whose root is `at`, the project's primary repository
    /// when `None`; fails when there is none (a repository-scoped command never falls back
    /// to another repository).
    pub fn with_repo_at<T>(&self, at: Option<&Path>, f: impl FnOnce(&Repo) -> IdeResult<T>) -> IdeResult<T> {
        let repos = self.repos();
        match at {
            Some(root) => match repos.at_root(root) {
                Some(repo) => self.run_in(repo, f),
                None => {
                    Err(IdeError::unavailable(format!("{} is not a git repository of the project", root.display())))
                }
            },
            None => match repos.primary() {
                Some(repo) => self.run_in(repo, f),
                None => Err(IdeError::unavailable("project is not a git repository")),
            },
        }
    }

    pub fn open_external_log(&self, path: &Path) -> IdeResult<PathBuf> {
        let root = ide_core::canonicalize(path)?;
        let repo = Repo::discover(&root)?.ok_or_else(|| IdeError::unavailable("folder is not a Git worktree"))?;
        let root = repo.root().to_path_buf();
        repo.set_execution_allowed(false);
        let mut external = self.external_log_repos.write();
        if !external.iter().any(|r| r.root() == root) {
            external.push(Arc::new(repo));
        }
        Ok(root)
    }

    /// Log read operations may also use an explicitly opened external worktree.
    /// Mutations continue to use `with_repo_at` and cannot reach these repositories.
    pub fn with_log_repo_at<T>(&self, at: Option<&Path>, f: impl FnOnce(&Repo) -> IdeResult<T>) -> IdeResult<T> {
        if let Some(path) = at
            && self.repos().at_root(path).is_none()
        {
            let canon = ide_core::canonicalize(path).ok();
            let repo = self
                .external_log_repos
                .read()
                .iter()
                .find(|r| r.root() == path || canon.as_deref() == Some(r.root()))
                .cloned()
                .ok_or_else(|| IdeError::unavailable("external Git log is not open"))?;
            return f(&repo);
        }
        self.with_repo_at(at, f)
    }

    pub fn with_log_repo_of<T>(&self, path: &Path, f: impl FnOnce(&Repo) -> IdeResult<T>) -> IdeResult<T> {
        let repos = self.repos();
        let project_repo = repos.for_path(path);
        let project_depth = project_repo.as_ref().map_or(0, |r| {
            ide_core::canonicalize(r.root()).unwrap_or_else(|_| r.root().to_path_buf()).components().count()
        });
        let canon_path = std::cell::OnceCell::new();
        let external_repo = self
            .external_log_repos
            .read()
            .iter()
            .filter_map(|r| {
                let canon_root = ide_core::canonicalize(r.root()).unwrap_or_else(|_| r.root().to_path_buf());
                let matches = path.starts_with(r.root()) || {
                    let resolved = canon_path.get_or_init(|| ide_core::real_path::resolve_real(path));
                    resolved.starts_with(&canon_root)
                };
                matches.then(|| (canon_root.components().count(), r.clone()))
            })
            .max_by_key(|(depth, _)| *depth);
        if let Some((ext_depth, ext)) = external_repo
            && ext_depth > project_depth
        {
            return f(&ext);
        }
        if let Some(repo) = project_repo {
            return self.run_in(repo, f);
        }
        Err(IdeError::unavailable("path is not in an open Git log"))
    }

    /// Runs `f` with the repository `path` (a file or folder) belongs to.
    pub fn with_repo_of<T>(&self, path: &Path, f: impl FnOnce(&Repo) -> IdeResult<T>) -> IdeResult<T> {
        match self.repos().for_path(path) {
            Some(repo) => self.run_in(repo, f),
            None => Err(IdeError::unavailable(format!("{} is not in a git repository", path.display()))),
        }
    }

    /// Runs `f` with the backend `path` belongs to: its non-Git working copy, else its Git
    /// repository.
    pub fn with_backend_of<T>(&self, path: &Path, f: impl FnOnce(&dyn Backend) -> IdeResult<T>) -> IdeResult<T> {
        if let Some(backend) = self.backend_of(path) {
            return f(backend.as_ref());
        }
        self.with_repo_of(path, |r| f(r as &dyn Backend))
    }

    /// Read-only editor commands can use the worktree reached through a project symlink
    /// without registering it for status, staging or other repository operations.
    pub(crate) fn with_editor_backend_of<T>(
        &self,
        path: &Path,
        f: impl FnOnce(&dyn Backend, &Path) -> IdeResult<T>,
    ) -> IdeResult<T> {
        let Some(target) = self.linked_file_target(path) else {
            return self.with_backend_of(path, |backend| f(backend, path));
        };
        let unavailable = || IdeError::unavailable(format!("{} is not in a git repository", path.display()));
        if !self.git_enabled() {
            let backend = self.backend_of(path).ok_or_else(unavailable)?;
            return f(backend.as_ref(), path);
        }
        let Some(repo) = self.linked_editor_repo(path, &target)? else {
            return self.with_backend_of(path, |backend| f(backend, path));
        };
        f(repo.as_ref(), &target)
    }

    pub(crate) fn linked_file_has_history(&self, path: &Path) -> IdeResult<bool> {
        if !self.git_enabled() {
            return Ok(false);
        }
        let Some(target) = self.linked_file_target(path) else {
            return Ok(false);
        };
        let Some(repo) = self.linked_editor_repo(path, &target)? else {
            return Ok(false);
        };
        Ok(repo.file_mode_at(&target, None)?.is_some_and(|mode| mode.starts_with("100")))
    }

    fn linked_editor_repo(&self, path: &Path, target: &Path) -> IdeResult<Option<Arc<Repo>>> {
        let Some(repo) = Repo::discover(target)? else {
            return Ok(None);
        };
        let mappings = self.settings.read_effective(|settings| settings.vcs.mappings.clone());
        if repository_excluded(&self.root, repo.root(), &mappings) {
            return Err(IdeError::unavailable(format!("{} is not in a git repository", path.display())));
        }
        // An unregistered target may have its own Git filters and executable settings.
        // Use the restricted read policy even when the editor's project is trusted.
        Ok(Some(self.repos().at_root(repo.root()).cloned().unwrap_or_else(|| Arc::new(repo))))
    }

    /// Resolves a file reached through a symlink that is not already directly owned by a
    /// registered Git repository under one of the workspace project folders.
    pub(crate) fn linked_file_target(&self, path: &Path) -> Option<PathBuf> {
        let project_root = self.root_of(path);
        let relative = path.strip_prefix(&project_root).ok()?;
        if relative.components().any(|component| !matches!(component, std::path::Component::Normal(_))) {
            return None;
        }
        let target = ide_core::canonicalize(path).ok()?;
        if target == path || !target.is_file() {
            return None;
        }
        // When a registered repository (such as a symlinked repository root) already owns `path`,
        // only symlinks strictly below that repository's root need the unregistered fallback.
        let stop = self
            .repos()
            .for_path(path)
            .filter(|repo| path.starts_with(repo.root()))
            .map(|repo| repo.root().to_path_buf())
            .unwrap_or(project_root);
        // A different spelling of the same path is not by itself evidence of a symlink.
        path.ancestors()
            .take_while(|ancestor| *ancestor != stop.as_path())
            .any(|ancestor| ancestor.symlink_metadata().is_ok_and(|metadata| metadata.is_symlink()))
            .then_some(target)
    }

    fn run_in<T>(&self, repo: &Repo, f: impl FnOnce(&Repo) -> IdeResult<T>) -> IdeResult<T> {
        let settings = self.settings.effective();
        repo.set_ignored_names(settings.ignored_names());
        repo.set_cli_status(settings.vcs.git.cli_status);
        repo.set_automatic_shelf(
            (settings.vcs.git.save_changes_policy == ide_core::workflow_settings::GitSaveChangesPolicy::Shelve)
                .then(|| ide_core::project_dir::path(&self.root, "shelf")),
            (!settings.vcs.git.staging_area).then(|| self.root.clone()),
        );
        f(repo)
    }

    /// `with_repo_at` through the backend-agnostic Changes-view surface; `at` may name a
    /// non-Git working copy ([`Self::backend_at`]).
    pub fn with_backend_at<T>(&self, at: Option<&Path>, f: impl FnOnce(&dyn Backend) -> IdeResult<T>) -> IdeResult<T> {
        if let Some(backend) = self.backend_at(at) {
            return f(backend.as_ref());
        }
        self.with_repo_at(at, |r| f(r as &dyn Backend))
    }

    /// `with_log_repo_at` through the backend-agnostic Changes-view surface.
    pub fn with_log_backend_at<T>(
        &self,
        at: Option<&Path>,
        f: impl FnOnce(&dyn Backend) -> IdeResult<T>,
    ) -> IdeResult<T> {
        if let Some(backend) = self.backend_at(at) {
            return f(backend.as_ref());
        }
        self.with_log_repo_at(at, |r| f(r as &dyn Backend))
    }

    /// `with_log_repo_of` through the backend-agnostic Changes-view surface.
    pub fn with_log_backend_of<T>(&self, path: &Path, f: impl FnOnce(&dyn Backend) -> IdeResult<T>) -> IdeResult<T> {
        if let Some(backend) = self.backend_of(path) {
            return f(backend.as_ref());
        }
        self.with_log_repo_of(path, |r| f(r as &dyn Backend))
    }

    /// `with_repo_recorded` through the backend-agnostic Changes-view surface: a non-Git
    /// working copy's operation (update, revert…) gets the same Local History labels and
    /// snapshots.
    pub fn with_backend_recorded<T>(
        &self,
        at: Option<&Path>,
        operation: Option<&str>,
        f: impl FnOnce(&dyn Backend) -> IdeResult<T>,
    ) -> IdeResult<T> {
        match self.backend_at(at) {
            Some(backend) => self.backend_recorded(backend.as_ref(), operation, f),
            None => self.with_repo_recorded(at, operation, |r| f(r as &dyn Backend)),
        }
    }

    /// [`Self::with_backend_recorded`] for a working copy already looked up.
    pub fn backend_recorded<T>(
        &self,
        backend: &dyn Backend,
        operation: Option<&str>,
        f: impl FnOnce(&dyn Backend) -> IdeResult<T>,
    ) -> IdeResult<T> {
        self.recorded(operation, || backend.status(), || f(backend))
    }

    /// Runs `f` with the project's primary git repository, or fails when the project is not under git.
    pub fn with_repo<T>(&self, f: impl FnOnce(&Repo) -> IdeResult<T>) -> IdeResult<T> {
        self.with_repo_at(None, f)
    }

    pub(crate) fn with_disk_sync<T>(&self, f: impl FnOnce() -> IdeResult<T>) -> IdeResult<T> {
        let result = f();
        // Failed operations can also leave changed files (for example merge conflicts).
        self.vcs_status_flight.invalidate();
        self.documents.sync_after_disk_change();
        result
    }

    /// Runs a VCS operation that rewrites the working tree (checkout, merge,
    /// rebase, pull, reset, stash, rollback): Local History gets a label and a
    /// snapshot of every locally changed file before, and a label after.
    /// Clean buffers follow the resulting files before returning, and rust-analyzer hears of them
    /// once it ends; `None` omits the history labels and doesn't hold it back.
    pub fn with_repo_recorded<T>(
        &self,
        at: Option<&Path>,
        operation: Option<&str>,
        f: impl FnOnce(&Repo) -> IdeResult<T>,
    ) -> IdeResult<T> {
        self.recorded(operation, || self.with_repo_at(at, Backend::status), || self.with_repo_at(at, f))
    }

    /// [`Self::with_repo_recorded`] for an operation that rewrites nothing but `paths`: only those
    /// are looked at and kept, however many files a merge in progress has changed.
    pub fn with_repo_paths_recorded<T>(
        &self,
        at: Option<&Path>,
        paths: &[PathBuf],
        operation: Option<&str>,
        f: impl FnOnce(&Repo) -> IdeResult<T>,
    ) -> IdeResult<T> {
        self.recorded(operation, || self.with_repo_at(at, |r| r.status_paths(paths)), || self.with_repo_at(at, f))
    }

    /// Runs `run` with the Local History labels and snapshots of [`Self::with_repo_recorded`]:
    /// `changed` lists the files to snapshot.
    fn recorded<T>(
        &self,
        operation: Option<&str>,
        changed: impl FnOnce() -> IdeResult<Vec<FileStatus>>,
        run: impl FnOnce() -> IdeResult<T>,
    ) -> IdeResult<T> {
        let Some(name) = operation else { return self.with_disk_sync(run) };
        let _held = self.lsp.hold_watched_files();
        self.history_label(&format!("Before {name}"));
        if let Ok(changed) = changed() {
            for file in changed.iter().take(HISTORY_BATCH_LIMIT) {
                if let Err(e) = self.history.record_file(&file.path, &format!("Before {name}"), false) {
                    tracing::debug!("local history: {e}");
                }
            }
        }
        let result = self.with_disk_sync(run);
        self.history_label(&format!("After {name}"));
        result
    }

    fn history_label(&self, label: &str) {
        if let Err(e) = self.history.put_label(&self.root, label) {
            tracing::warn!("local history: {e}");
        }
    }

    /// Local History snapshots of `paths` before a refactoring changes them.
    pub fn record_before_refactoring(&self, paths: &[&Path], name: &str) {
        let label = format!("Before refactoring: {name}");
        for path in paths {
            let result = match self.documents.text_of(path) {
                Some(text) => self.history.record_event(path, &text, &label),
                None => self.history.record_file(path, &label, true).map(|_| ()),
            };
            if let Err(e) = result {
                tracing::debug!("local history: {e}");
            }
        }
    }

    /// Effective source / test / resource / excluded roots (detected + Project Structure marks).
    pub fn roots(&self) -> ProjectRoots {
        let mut roots = self.reported_roots(Reported::All);
        // The windows see what plugins contribute as detected roots: their settings leave it out,
        // and a folder is unmarked there as a detected one is.
        roots.detected.extend(self.settings.contributed_roots());
        roots
    }

    fn reported_roots(&self, wanted: Reported) -> ProjectRoots {
        let settings = self.settings.effective();
        let sbt = with_sbt_roots(
            &self.root,
            &self.build_cache_dir(),
            &settings.languages.sbt,
            &with_external(&self.detected_roots.read(), &self.external_roots.read()),
            wanted,
        );
        let detected = with_gradle_roots(
            &self.root,
            &self.build_cache_dir(),
            &settings.languages.java.gradle,
            &settings.languages.android.build_variants,
            &sbt,
            wanted,
        );
        linked_roots(&self.root, &settings, &detected)
    }

    /// Where the Maven / Gradle tool windows cache what the build tools reported.
    pub fn build_cache_dir(&self) -> PathBuf {
        self.cache_dir.join("build")
    }

    /// File masks (`ide_search::FileMask`) for Find in Files and inspections: the
    /// excluded roots, the ignored names and the "Exclude files" patterns (files,
    /// and everything under such folders).
    pub fn search_excludes(&self) -> Vec<String> {
        self.search_excludes_in(&self.root)
    }

    /// [`Self::search_excludes`] for paths below `dir` (the project folder or a content root),
    /// relative to it: an attached project's own excluded folders apply there, not this project's.
    pub fn search_excludes_in(&self, dir: &Path) -> Vec<String> {
        self.search_excludes_for(dir, &ide_search::SearchScope::Project)
    }

    pub(crate) fn search_excludes_for(&self, dir: &Path, scope: &ide_search::SearchScope) -> Vec<String> {
        let own = self.member_excludes.read().get(dir).cloned();
        let mut out = if let Some(own) = own {
            scope.project_path_masks(dir, &own)
        } else {
            let mut scope = scope;
            if let ide_search::SearchScope::Directory { path } = scope {
                let selected = self.root.join(path);
                let members = self.member_excludes.read();
                if let Some(owner) =
                    members.keys().filter(|r| selected.starts_with(r)).max_by_key(|r| r.components().count())
                {
                    if !owner.starts_with(&self.root) {
                        // The external member contributes its own masks, not main-project paths
                        // which happen to begin with the member's display name.
                        return Vec::new();
                    }
                    // A nested member may be covered by the main walk, but a selected link
                    // still cannot use the exception to leave that member.
                    if !ide_core::canonicalize(&selected).is_ok_and(|target| target.starts_with(owner)) {
                        scope = &ide_search::SearchScope::Project;
                    }
                }
            }
            let mut folders = self.reported_roots(Reported::Excluded).excluded_globs();
            folders.extend(nested_member_globs(&self.root, &self.member_excludes.read()));
            scope.project_path_masks(&self.root, &folders)
        };
        let settings = self.settings.effective();
        let names =
            settings.files.ignored_names.iter().cloned().chain(settings.project_structure.exclude_file_patterns());
        for name in names {
            let name = name.trim();
            if !name.is_empty() && !name.contains(['/', ',']) {
                out.push(name.to_owned());
                out.push(format!("**/{name}/**"));
            }
        }
        out
    }

    /// Project files of `q.languages` under `q.root` containing `q.word` as a whole
    /// word (unsaved buffers included; excluded roots, ignored names and
    /// `.gitignore`d folders skipped, while `.gitignore`d files elsewhere count, as
    /// in IDEA's project scope): the files a references search opens on its server.
    pub fn reference_candidates(
        &self,
        q: &ide_lsp::CandidateQuery,
        cancel: &CancellationToken,
    ) -> ide_lsp::CandidateFiles {
        let root = self
            .content_roots()
            .into_iter()
            .chain(std::iter::once(self.root.clone()))
            .filter(|root| q.root.starts_with(root))
            .max_by_key(|root| root.components().count());
        let Some(root) = root else {
            return ide_lsp::CandidateFiles::default();
        };
        let mut exclude = self.search_excludes_in(&root);
        // Directories the server analyses fully: their files are never read.
        exclude.extend(q.skip.iter().filter_map(|dir| {
            let rel = dir.strip_prefix(&root).ok()?.to_str()?.replace('\\', "/");
            (!rel.is_empty() && !rel.contains(['*', '?', '[', ']', '{', '}', '!', ','])).then(|| format!("{rel}/**"))
        }));
        let query = ide_search::WordQuery { word: q.word.clone(), dir: q.root.clone(), exclude, limit: q.limit };
        let filter = |rel: &str, _: &Path| q.languages.contains(&self.languages.detect(&root.join(rel), None));
        match ide_search::files_with_word(&root, &query, Some(&filter), &|p| self.documents.search_text_of(p), cancel) {
            Ok(found) => ide_lsp::CandidateFiles { files: found.files, limit_hit: found.limit_hit },
            Err(e) => {
                tracing::debug!("reference candidates: {}", e.message);
                ide_lsp::CandidateFiles::default()
            }
        }
    }

    /// `files.exclude`, the ignored names and the effective excluded roots (user-marked and detected).
    pub fn exclude_globs(&self) -> Vec<String> {
        let mut globs = project_exclude_globs(
            &self.root,
            &self.settings.effective(),
            &self.detected_roots.read(),
            &self.external_roots.read(),
            &self.member_excludes.read(),
        );
        globs.extend(internal_exclude_globs(&self.root, &self.internal_dirs));
        globs
    }

    /// [`Self::excluded_dirs`] when nothing they come from has changed.
    pub(crate) fn cached_excluded_dirs(
        &self,
        settings: &ide_core::settings::Settings,
    ) -> Option<(u64, Arc<globset::GlobSet>)> {
        let epoch = self.exclusions_epoch.load(Ordering::Acquire);
        // Another request may be computing them, reading build files: never wait for it here.
        self.excluded_dirs_hit(&*self.excluded_dirs.try_lock()?, epoch, settings)
    }

    fn excluded_dirs_hit(
        &self,
        cached: &Option<ExcludedDirs>,
        epoch: u64,
        settings: &ide_core::settings::Settings,
    ) -> Option<(u64, Arc<globset::GlobSet>)> {
        let c = cached.as_ref()?;
        let current = c.epoch == epoch
            && c.exclude == settings.files.exclude
            && c.ignored == settings.files.ignored_names
            && c.structure == settings.project_structure
            && c.maven == settings.languages.java.maven
            && c.detected == *self.detected_roots.read()
            && c.external == *self.external_roots.read()
            && c.members == *self.member_excludes.read();
        current.then(|| (c.generation, c.matcher.clone()))
    }

    /// The matcher of [`Self::exclude_globs`] under `settings` (the effective ones), with a
    /// generation that changes only with the globs. Computed again when an input differs, or
    /// after a build or workspace file changes (`exclusions_epoch`).
    /// Computing them reads build files: callers off a blocking thread try [`Self::cached_excluded_dirs`] first.
    pub(crate) fn excluded_dirs(&self, settings: &ide_core::settings::Settings) -> (u64, Arc<globset::GlobSet>) {
        // The epoch first: a change on disk after it bumps it again.
        let epoch = self.exclusions_epoch.load(Ordering::Acquire);
        let mut cached = self.excluded_dirs.lock();
        if let Some(hit) = self.excluded_dirs_hit(&cached, epoch, settings) {
            return hit;
        }
        let detected = self.detected_roots.read().clone();
        let external = self.external_roots.read().clone();
        let members = self.member_excludes.read().clone();
        let mut globs = project_exclude_globs(&self.root, settings, &detected, &external, &members);
        globs.extend(internal_exclude_globs(&self.root, &self.internal_dirs));
        let (generation, matcher) = match cached.take() {
            Some(c) if c.globs == globs => (c.generation, c.matcher),
            c => (c.map_or(0, |c| c.generation + 1), Arc::new(dir_matcher(&globs))),
        };
        *cached = Some(ExcludedDirs {
            epoch,
            exclude: settings.files.exclude.clone(),
            ignored: settings.files.ignored_names.clone(),
            structure: settings.project_structure.clone(),
            maven: settings.languages.java.maven.clone(),
            detected,
            external,
            members,
            globs,
            generation,
            matcher: matcher.clone(),
        });
        (generation, matcher)
    }

    /// The exclude globs below `dir` (the project folder or a content root), relative to it: a
    /// project attached to this one has its own excluded folders, the other roots share these.
    pub fn exclude_globs_in(&self, dir: &Path) -> Vec<String> {
        let mut globs = root_globs(&self.settings.effective(), &self.member_excludes.read(), dir)
            .unwrap_or_else(|| self.exclude_globs());
        for g in internal_exclude_globs(dir, &self.internal_dirs) {
            if !globs.contains(&g) {
                globs.push(g);
            }
        }
        globs
    }

    /// The workspace projects outside this one's folder, which have exclusions of their own.
    pub fn attached_roots(&self) -> Vec<PathBuf> {
        self.member_excludes.read().keys().filter(|r| !r.starts_with(&self.root)).cloned().collect()
    }

    /// Where `path`'s exclusions are matched from: the workspace project outside this one holding
    /// it, else the project folder (whose globs cover the projects inside it, anchored there).
    pub fn root_of(&self, path: &Path) -> PathBuf {
        let members = self.member_excludes.read();
        let outside = members.keys().filter(|r| !r.starts_with(&self.root) && path.starts_with(r));
        let member = outside.max_by_key(|r| r.components().count());
        member.cloned().unwrap_or_else(|| self.root.clone())
    }

    /// Folders of the Maven modules the project links from outside its own folder.
    pub fn linked_modules(&self) -> Vec<PathBuf> {
        linked_maven_modules(&self.root, &self.settings.effective(), &self.build_cache_dir(), self.is_trusted())
    }

    /// Project Structure content roots besides the project folder (existing directories).
    pub fn content_roots(&self) -> Vec<PathBuf> {
        content_roots(&self.settings.effective(), &self.root, &self.build_cache_dir(), self.is_trusted(), &self.trust)
    }

    /// Whether the trust decisions change which folders the project covers.
    pub(crate) fn scope_changed(&self) -> bool {
        *self.framework_roots.read() != language_server_roots(&self.root, self.content_roots())
    }

    /// Applies Settings › File Types; open documents whose language changed are
    /// re-detected (language servers and syntax trees follow) and the index
    /// re-parses the files whose language changed.
    pub fn apply_file_types(&self, settings: &ide_core::settings::Settings) {
        let before = Arc::new(self.languages.snapshot());
        if self.languages.set_file_types(FileTypes::from_settings(&settings.files, Some(&self.root))) {
            self.documents.redetect_languages();
            self.index.languages_changed(before);
        }
    }

    /// Re-detects project roots (build files, environments, linked worktrees) and refreshes
    /// index and watcher scopes when they changed.
    pub fn refresh_detected_roots(&self) {
        if self.light {
            return;
        }
        let fresh = ide_workspace::roots::detect(&self.root);
        if *self.detected_roots.read() == fresh {
            return;
        }
        *self.detected_roots.write() = fresh;
        self.refresh_index_scope();
        self.sink.emit(IdeEvent::ProjectRootsChanged { root: self.root.clone().into() });
    }

    /// Applies changed content roots and exclude settings to the index (which
    /// rescans in the background) and the file watchers, without reopening the project.
    pub fn refresh_index_scope(&self) {
        if self.light {
            return;
        }
        let (members, java) = member_exclusions(&self.settings, &self.root, &self.trust);
        *self.member_excludes.write() = members;
        *self.member_java_exclusions.write() = java;
        let external =
            external_maven_roots(&self.root, &self.settings.effective(), &self.build_cache_dir(), self.is_trusted());
        if *self.external_roots.read() != external {
            *self.external_roots.write() = external;
            self.sink.emit(IdeEvent::ProjectRootsChanged { root: self.root.clone().into() });
        }
        let (roots, excludes) = (self.content_roots(), self.exclude_globs());
        let server_roots = language_server_roots(&self.root, roots.clone());
        if *self.framework_roots.read() != server_roots {
            *self.framework_roots.write() = server_roots.clone();
            // A template of a workspace project added or removed changes its framework mode.
            self.documents.redetect_languages();
        }
        self.lsp.set_content_roots(server_roots);
        self.lsp.set_java_build_exclusions(&excludes);
        import_maven_modules(
            &self.lsp,
            &self.root,
            &self.build_cache_dir(),
            &self.settings.effective().languages.java.maven,
            self.is_trusted(),
        );
        let settings = self.settings.effective();
        self.lsp.set_linked_build_roots(linked_java_builds(&self.root, &settings.languages.java, &excludes));
        self.lsp.set_java_workspace_projects(workspace_projects(&self.root));
        self.index.set_scope(
            index_roots(&self.root, roots.clone(), &settings, &self.member_excludes.read()),
            excludes.clone(),
        );
        let key = groovy_exclusions_key(&excludes, &self.member_excludes.read());
        reconfigure_on_exclusion_change(&self.lsp, &self.groovy_exclusions, key);
        self.watcher.set_excludes(&excludes);
        let mut watchers = self.content_watchers.lock();
        watchers.retain(|(p, _)| roots.contains(p));
        for (p, w) in watchers.iter() {
            w.set_excludes(&self.exclude_globs_in(p));
        }
        for r in roots {
            if watchers.iter().any(|(p, _)| *p == r) {
                continue;
            }
            if let Some(w) = content_root_watcher(
                &r,
                &self.exclude_globs_in(&r),
                &self.sink,
                &self.index,
                &self.documents,
                &self.history,
                &self.lsp,
                self.kotlin_bridge.as_ref(),
                self.phpstan.as_ref(),
                &self.repos,
            ) {
                watchers.push((r, w));
            }
        }
    }

    /// Use the open document's selected encoding, or the same detection/settings as opening it.
    pub fn vcs_encoding(&self, path: &Path, rev: Option<&str>) -> IdeResult<ide_vcs::TextEncoding> {
        let charset = self.file_encoding(path, rev)?;
        Ok(self.vcs_text_encoding(path, charset))
    }

    pub fn staged_file_encoding(&self, path: &Path, bytes: &[u8]) -> ide_vcs::TextEncoding {
        let charset = self.documents.detect_encoding(path, bytes);
        self.vcs_text_encoding(path, charset)
    }

    fn vcs_text_encoding(&self, path: &Path, charset: &'static encoding_rs::Encoding) -> ide_vcs::TextEncoding {
        let encoding = ide_vcs::TextEncoding::from(charset);
        if self.documents.native_to_ascii_for(path) {
            encoding.with_ascii_conversion(ide_vfs::decode_properties_escapes, ide_vfs::encode_properties_ascii)
        } else {
            encoding
        }
    }

    fn file_encoding(&self, path: &Path, rev: Option<&str>) -> IdeResult<&'static encoding_rs::Encoding> {
        if let Some(id) = self.documents.by_path(path) {
            let info = self.documents.snapshot(id)?;
            return encoding_rs::Encoding::for_label(info.encoding.as_bytes())
                .ok_or_else(|| ide_core::IdeError::invalid("unknown document encoding"));
        }
        // The working file only when it is a regular file: a path that is a directory there
        // (a committed symlink to a folder, a file replaced by a folder) has only its blob.
        if path.is_file() {
            let loaded = self.documents.load_file(path)?;
            return encoding_rs::Encoding::for_label(loaded.encoding.as_bytes())
                .ok_or_else(|| ide_core::IdeError::invalid("unknown file encoding"));
        }
        let bytes = self.with_log_backend_of(path, |b| b.file_bytes_at(path, rev))?.unwrap_or_default();
        Ok(self.documents.detect_encoding(path, &bytes))
    }

    /// Current text of `path`: the open buffer when available, else the file on disk.
    pub fn text_of(&self, path: &Path) -> IdeResult<String> {
        match self.documents.text_of(path) {
            Some(text) => Ok(text),
            None => Ok(ide_text::normalize_line_endings(&self.documents.load_file(path)?.text).into_owned()),
        }
    }
}

/// Files the watcher reports per batch that Local History snapshots.
const HISTORY_BATCH_LIMIT: usize = 500;

/// The paths of both lists without those filled in for a renamed or moved folder. For whoever
/// handles the folder as a whole (the index, uploads, remote deletions) or takes a limited number
/// of paths (Local History); everyone else looks for particular files and gets them all.
fn reported(batch: &ide_vfs::FsBatch, paths: &[PathBuf], more: &[PathBuf]) -> Vec<PathBuf> {
    paths.iter().chain(more).filter(|path| batch.with_folder.binary_search(path).is_err()).cloned().collect()
}

/// The `SettingsChanged` key for an edit of `run.local.toml`: windows read the run configurations again.
const LOCAL_RUN_CONFIGS_CHANGED: &str = "run.local";

/// Local History for changes made outside the IDE (other tools, VCS, deletions).
/// Contents equal to the last snapshot (e.g. the IDE's own saves) are skipped.
/// The batch's ignored files (`.env`), split into those still on disk and those removed.
fn ignored_changes(batch: &ide_vfs::FsBatch) -> (Vec<PathBuf>, Vec<PathBuf>) {
    batch.ignored.iter().cloned().partition(|p| p.symlink_metadata().is_ok())
}

fn record_external_changes(history: &LocalHistory, changed: &[PathBuf], removed: &[PathBuf]) {
    for path in changed.iter().take(HISTORY_BATCH_LIMIT) {
        if let Err(e) = history.record_external(path) {
            tracing::debug!("local history: {e}");
        }
    }
    if !removed.is_empty()
        && let Err(e) = history.note_removed(removed)
    {
        tracing::debug!("local history: {e}");
    }
}

pub fn history_retention(settings: &ide_core::settings::Settings) -> ide_workspace::Retention {
    ide_workspace::Retention {
        working_days: settings.files.local_history_days,
        max_bytes: u64::from(settings.files.local_history_max_mb.max(1)) * 1024 * 1024,
    }
}

/// Only explicit workspace containers exclude their root from indexed content.
fn index_roots(
    root: &Path,
    folders: Vec<PathBuf>,
    settings: &ide_core::settings::Settings,
    members: &BTreeMap<PathBuf, Vec<String>>,
) -> ide_index::IndexRoots {
    let container =
        ide_workspace::workspace::Workspace::load(root).ok().flatten().is_some_and(|w| w.is_container(root));
    let folders: Vec<PathBuf> = folders.into_iter().filter(|p| p != root).collect();
    let excludes = folders.iter().filter_map(|f| Some((f.clone(), root_globs(settings, members, f)?))).collect();
    ide_index::IndexRoots { include_root: !container, folders, excludes }
}

/// Excluded folders (as `/`-anchored globs) by workspace project.
type MemberExcludes = Arc<RwLock<BTreeMap<PathBuf, Vec<String>>>>;

/// The excluded folders of the workspace's projects besides `root`, each from its own Project
/// Structure settings and build files (as when it is opened alone), relative to its folder.
///
/// Second, what java-analyzer leaves out of each of them.
#[allow(clippy::type_complexity)]
fn member_exclusions(
    settings: &SettingsStore,
    root: &Path,
    trust_store: &TrustStore,
) -> (BTreeMap<PathBuf, Vec<String>>, BTreeMap<PathBuf, Vec<String>>) {
    let Ok(Some(workspace)) = ide_workspace::workspace::Workspace::load(root) else { return Default::default() };
    // A workspace folder is no project of its own: its excluded folders apply in every member.
    let shared = match workspace.is_container(root) {
        true => linked_roots(root, &settings.effective(), &[]).excluded_globs(),
        false => Vec::new(),
    };
    let mut reader = settings.reader();
    workspace
        .projects
        .into_iter()
        .filter(|p| p != root && trust_store.loads(root, p) && p.is_dir())
        .map(|p| {
            let own = reader.effective(&p);
            let detected = ide_workspace::roots::detect(&p);
            let mut globs = shared.clone();
            globs.extend(linked_roots(&p, &own, &detected).excluded_globs());
            let java = java_import_exclusions(&p, &own, &detected, false);
            ((p.clone(), globs), (p, java))
        })
        .unzip()
}

/// What groovy-language-server's classpath leaves out: the window's excluded folders and those
/// each workspace project marked (absolute: a member may lie outside the window's folder).
fn groovy_exclusions_key(globs: &[String], members: &BTreeMap<PathBuf, Vec<String>>) -> Vec<String> {
    let mut key = globs.to_vec();
    for (dir, own) in members {
        key.extend(own.iter().map(|g| format!("{}{g}", dir.display())));
    }
    key
}

/// Reconfigures the language servers when the excluded folders change, wherever they changed from,
/// while a server configured with them runs: groovy-language-server's classpath leaves them out,
/// PHPantom indexes without them, java-analyzer imports no projects from them. Computing groovy's
/// classpath walks the libraries, so other windows don't pay for it.
fn reconfigure_on_exclusion_change(lsp: &Arc<LspManager>, last: &Mutex<Vec<String>>, key: Vec<String>) {
    if std::mem::replace(&mut *last.lock(), key.clone()) != key
        && lsp
            .servers()
            .iter()
            .any(|s| matches!(s.name.as_str(), "groovy-language-server" | "phpantom" | "java-analyzer"))
    {
        lsp.reconfigure_soon();
    }
}

/// Sets groovy-language-server's classpath, an empty one too: a reconfigure sends these settings
/// without restarting, so leaving them out would keep the libraries of the previous classpath.
/// An empty one leaves a classpath set in the server's initialization options to the server.
fn set_groovy_classpath(
    cfg: &mut ide_language::LanguageServerConfig,
    classpath: Vec<String>,
    settings: &ide_core::settings::Settings,
) {
    let own = settings.language_servers.get(&cfg.name).and_then(|ls| ls.initialization_options.as_ref());
    if classpath.is_empty() && own.is_some_and(|o| o.pointer("/groovy/classpath").is_some()) {
        return;
    }
    let mut settings = cfg.settings.take().filter(|v| v.is_object()).unwrap_or_else(|| serde_json::json!({}));
    ide_sdk::apply::merge(&mut settings, serde_json::json!({ "groovy": { "classpath": classpath } }));
    cfg.settings = Some(settings);
}

/// The exclude globs below the workspace project `dir`: the ignored names and "Exclude files"
/// patterns apply everywhere, excluded folders only in the project that marked them.
fn root_globs(
    settings: &ide_core::settings::Settings,
    members: &BTreeMap<PathBuf, Vec<String>>,
    dir: &Path,
) -> Option<Vec<String>> {
    let own = members.get(dir)?;
    let mut globs = settings.file_excludes();
    globs.extend(agent_worktree_globs());
    globs.extend(own.iter().cloned());
    Some(globs)
}

/// The excluded folders of the workspace projects inside `root` (those its walk covers),
/// anchored at `root`.
fn nested_member_globs(root: &Path, members: &BTreeMap<PathBuf, Vec<String>>) -> Vec<String> {
    let mut out = Vec::new();
    for (dir, own) in members {
        if let Ok(rel) = dir.strip_prefix(root) {
            let rel = rel.to_string_lossy().replace('\\', "/");
            out.extend(own.iter().map(|g| format!("/{rel}{g}")));
        }
    }
    out
}

/// The member roots of a workspace container, or the projects attached to `root`
/// (empty for a plain project): how the editor and the language servers resolve a file's own
/// project in a project window group. Also the roots the plugin surface may
/// reach into — see `plugins::api`.
pub(crate) fn workspace_member_roots(root: &Path) -> Vec<PathBuf> {
    ide_workspace::workspace::Workspace::load(root)
        .ok()
        .flatten()
        .map(|w| w.projects.into_iter().filter(|p| p != root).collect())
        .unwrap_or_default()
}

/// Workspace members in manifest order, or the attached projects outside the project and
/// those inside it that its walk skips as ignored (a git worktree under an ignored folder),
/// when `trusted`, the folders outside it that its settings and builds name: extra Project
/// Structure directories, Gradle and sbt projects, linked Maven POMs and the Maven reactor's modules
/// (`build_cache` holds the Gradle and Maven sync results). `trust_store` tells which of the
/// workspace's projects load.
fn content_roots(
    settings: &ide_core::settings::Settings,
    root: &Path,
    build_cache: &Path,
    trusted: bool,
    trust_store: &TrustStore,
) -> Vec<PathBuf> {
    if let Ok(Some(mut workspace)) = ide_workspace::workspace::Workspace::load(root) {
        let container = workspace.is_container(root);
        workspace.projects.retain(|p| trust_store.loads(root, p));
        if container {
            return workspace.projects;
        }
        let mut roots = workspace
            .projects
            .into_iter()
            .filter(|p| !p.starts_with(root) || ide_index::walk_skips(root, p))
            .collect::<Vec<_>>();
        for path in extra_content_roots(settings, root, build_cache, trusted) {
            if !roots.contains(&path) {
                roots.push(path);
            }
        }
        return roots;
    }
    extra_content_roots(settings, root, build_cache, trusted)
}

/// Whether `batch` can add or drop one of the [`linked_java_builds`]: a build file or a folder with
/// one came or went, or events were dropped. Git-ignored builds count, as they do when the project
/// opens.
fn java_builds_changed(root: &Path, batch: &ide_vfs::FsBatch, lsp: &ide_lsp::LspManager, links: &[PathBuf]) -> bool {
    // Links reach folders that discovery skips.
    let linked = |path: &PathBuf| {
        links.iter().any(|link| link.starts_with(path) || (path.parent() == Some(link) && is_java_build_file(path)))
    };
    // A folder is searched with everything below it, so not again for each path filled in there.
    let searched = |path: &&PathBuf| {
        batch.with_folder.binary_search(path).is_err()
            && path.strip_prefix(root).is_ok_and(|rel| {
                !rel.iter().any(|name| ide_core::project_roots::is_skipped_dir(&name.to_string_lossy()))
            })
    };
    batch.rescan.is_some()
        || (batch.created.iter().chain(&batch.ignored_changes.created).filter(searched))
            .any(|path| is_java_build_file(path) || holds_java_build(path))
        || (batch.removed.iter().chain(&batch.ignored_changes.removed).filter(searched))
            .any(|path| is_java_build_file(path) || lsp.holds_linked_build(path))
        // A folder that came inside an ignored one is listed only here.
        || (batch.ignored.iter().filter(searched)).any(|path| holds_java_build(path) && !lsp.holds_linked_build(path))
        || batch.created.iter().chain(&batch.ignored_changes.created).any(linked)
        || batch.removed.iter().chain(&batch.ignored_changes.removed).any(linked)
}

fn is_java_build_file(path: &Path) -> bool {
    path.file_name().and_then(|name| name.to_str()).is_some_and(|name| {
        ide_build::maven::pom_name_ok(name)
            || ide_build::gradle::SETTINGS_FILES.contains(&name)
            || ide_build::gradle::BUILD_FILES.contains(&name)
    })
}

/// Whether `path` is a folder with a build in it: macOS reports a folder moved in without its files.
fn holds_java_build(path: &Path) -> bool {
    let has_build = |dir: &Path| {
        std::fs::read_dir(dir).is_ok_and(|entries| entries.flatten().any(|entry| is_java_build_file(&entry.path())))
    };
    path.is_dir()
        && !ide_core::project_roots::discover_matching(path, ide_core::project_roots::SEARCH_DEPTH, true, has_build)
            .is_empty()
}

fn linked_java_builds(root: &Path, java: &ide_core::settings::JavaSettings, excludes: &[String]) -> Vec<PathBuf> {
    let matcher = ide_vfs::ExcludeMatcher::new(excludes);
    let mut linked = ide_build::maven::internal_build_dirs(root, &java.maven, |dir| {
        dir.strip_prefix(root).is_ok_and(|rel| matcher.is_excluded(rel))
    });
    let mut gradle = ide_build::gradle::internal_build_dirs(root, &java.gradle);
    // As in Gradle model loading, exclusions apply to discovery, not explicit links.
    if java.gradle.linked_projects.is_none() && !gradle.is_empty() {
        gradle.retain(|dir| dir.strip_prefix(root).is_ok_and(|rel| !matcher.is_excluded(rel)));
    }
    linked.extend(gradle);
    linked
}

/// Whether the project's Maven builds without a common parent depend on each other: one jdtls then
/// imports them all, since separate ones see each other's modules only as jars.
struct LinkedMavenBuilds {
    root: PathBuf,
    settings: Arc<SettingsStore>,
    detected_roots: Arc<RwLock<Vec<SourceFolder>>>,
    external_roots: Arc<RwLock<Vec<SourceFolder>>>,
    member_excludes: MemberExcludes,
    /// `None` until a Java language server asks.
    found: Mutex<Option<bool>>,
}

impl LinkedMavenBuilds {
    fn found(&self) -> bool {
        *self.found.lock().get_or_insert_with(|| self.look())
    }

    /// Looks again after a POM changed; whether the answer did.
    fn changed(&self) -> bool {
        let mut found = self.found.lock();
        let Some(before) = *found else { return false };
        let now = self.look();
        *found = Some(now);
        now != before
    }

    fn look(&self) -> bool {
        let settings = self.settings.effective();
        let (detected, external, members) = (
            self.detected_roots.read().clone(),
            self.external_roots.read().clone(),
            self.member_excludes.read().clone(),
        );
        let matcher =
            ide_vfs::ExcludeMatcher::new(&project_exclude_globs(&self.root, &settings, &detected, &external, &members));
        ide_build::maven::builds_use_each_other(&self.root, &settings.languages.java.maven, |dir| {
            dir.strip_prefix(&self.root).is_ok_and(|rel| matcher.is_excluded(rel))
        })
    }
}

/// The projects of the workspace window at `root`, whether it is a container or the opened
/// project with others attached; none for a single project.
fn workspace_projects(root: &Path) -> Vec<PathBuf> {
    match ide_workspace::workspace::Workspace::load(root) {
        Ok(Some(workspace)) if workspace.projects.len() >= 2 => workspace.projects,
        _ => Vec::new(),
    }
}

/// The content roots plus the projects attached inside this one. The index covers those
/// already, but each is a project of its own (a git worktree under the project, a nested
/// Cargo workspace), so its files get a language server rooted there, not at this root.
fn language_server_roots(root: &Path, mut roots: Vec<PathBuf>) -> Vec<PathBuf> {
    if let Ok(Some(workspace)) = ide_workspace::workspace::Workspace::load(root)
        && !workspace.is_container(root)
    {
        for path in workspace.projects {
            if path != root && path.starts_with(root) && !roots.contains(&path) {
                roots.push(path);
            }
        }
    }
    roots
}

/// The roots a file may navigate into: its own root (the workspace member containing it, or
/// the project root) plus that root's configured dependencies. A workspace member depends
/// only on the roots picked per member in Project Structure › Dependencies —
/// being attached to the workspace never makes its code navigable by itself.
/// Cached navigation roots per (project, file), with the instant they were computed.
type NavigationRootsCache = HashMap<(PathBuf, PathBuf), (Instant, Vec<PathBuf>)>;

pub(crate) fn navigation_roots(project: &Project, from: &Path) -> Vec<PathBuf> {
    // Hover probes and import-segment clicks repeat these lookups for the same file,
    // and each uncached call re-reads the workspace file: memoize briefly. The short
    // TTL keeps settings and workspace edits near-immediate.
    static CACHE: Mutex<Option<NavigationRootsCache>> = Mutex::new(None);
    const TTL: Duration = Duration::from_secs(1);
    const CAP: usize = 256;
    let key = (project.root.clone(), from.to_path_buf());
    if let Some((at, roots)) = CACHE.lock().as_ref().and_then(|m| m.get(&key))
        && at.elapsed() < TTL
    {
        return roots.clone();
    }
    let roots = navigation_roots_uncached(project, from);
    if let Some(map) = CACHE.lock().as_mut() {
        if map.len() >= CAP {
            map.retain(|_, (at, _)| at.elapsed() < TTL);
        }
        map.insert(key, (Instant::now(), roots.clone()));
    }
    roots
}

fn navigation_roots_uncached(project: &Project, from: &Path) -> Vec<PathBuf> {
    let settings = project.settings.effective();
    let workspace = ide_workspace::workspace::Workspace::load(&project.root).ok().flatten();
    let own = workspace
        .as_ref()
        .and_then(|w| w.projects.iter().filter(|p| from.starts_with(p)).max_by_key(|p| p.components().count()).cloned())
        .unwrap_or_else(|| project.root.clone());
    let mut roots = vec![own.clone()];
    let own_key = ide_core::ipc_path::to_ipc(&own);
    if project.is_trusted()
        && let Some(deps) = member_dependencies_for(&settings.project_structure.member_dependencies, &own_key)
    {
        for dep in deps {
            let dep = PathBuf::from(dep.trim());
            if dep.is_absolute() && dep.is_dir() && !roots.contains(&dep) {
                roots.push(dep);
            }
        }
    }
    if workspace.is_none() {
        for root in project.content_roots() {
            if !roots.contains(&root) {
                roots.push(root);
            }
        }
    }
    roots
}

/// The dependency roots configured for `own`, keyed by IPC path. The settings UI writes
/// keys as it received the member paths (IPC form); a hand-edited settings.toml may not,
/// so compare normalized rather than only by exact match.
fn member_dependencies_for<'a>(map: &'a BTreeMap<String, Vec<String>>, own_key: &str) -> Option<&'a Vec<String>> {
    if let Some(deps) = map.get(own_key) {
        return Some(deps);
    }
    map.iter().find(|(key, _)| ide_core::ipc_path::to_ipc(&PathBuf::from(key)) == own_key).map(|(_, deps)| deps)
}

/// Dependency roots of `root`, for a Python language server's `analysis.extraPaths`.
/// In a workspace a member depends only on the roots picked for it in Project
/// Structure › Dependencies; outside one, the project-level `dependencies` list applies.
fn python_dependency_roots(settings: &ide_core::settings::Settings, root: &Path) -> Vec<PathBuf> {
    let own_key = ide_core::ipc_path::to_ipc(root);
    let configured = if ide_workspace::workspace::Workspace::load(root).ok().flatten().is_some() {
        member_dependencies_for(&settings.project_structure.member_dependencies, &own_key).cloned().unwrap_or_default()
    } else {
        settings.project_structure.dependencies.clone()
    };
    configured
        .into_iter()
        .map(|p| PathBuf::from(p.trim()))
        .filter(|p| p.is_absolute() && p.is_dir())
        // A `src` layout keeps its packages one level down; basedpyright searches a
        // project's own `src` by itself, but not an extra path's.
        .flat_map(|p| {
            let src = p.join("src");
            let src = src.is_dir().then_some(src);
            std::iter::once(p).chain(src)
        })
        .collect()
}

fn extra_content_roots(
    settings: &ide_core::settings::Settings,
    root: &Path,
    build_cache: &Path,
    trusted: bool,
) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();
    // Restricted Mode reads nothing outside the project because a file in it says so.
    if !trusted {
        return out;
    }
    let user = settings
        .project_structure
        .content_roots
        .iter()
        .chain(settings.project_structure.dependencies.iter())
        .map(|r| PathBuf::from(r.trim()));
    for p in user
        .chain(ide_build::gradle_external_roots(root, build_cache, &settings.languages.java.gradle))
        .chain(ide_build::maven_external_roots(root, build_cache, &settings.languages.java.maven, trusted))
        .chain(ide_build::sbt_external_roots(root, &settings.languages.sbt))
    {
        if p.is_absolute() && p.is_dir() && !p.starts_with(root) && !out.contains(&p) {
            out.push(p);
        }
    }
    out
}

/// Watches a content root outside the project: the index, open documents and
/// Local History follow its changes like the project folder's.
impl Project {
    /// Watches `roots` (outside the project) for the language servers that asked to.
    #[cfg(not(windows))]
    fn watch_for_language_servers(&self, roots: Vec<PathBuf>) {
        let mut watchers = self.lsp_watchers.lock();
        watchers.retain(|(r, _)| roots.contains(r));
        for root in roots {
            if watchers.iter().any(|(r, _)| *r == root) || !root.is_dir() {
                continue;
            }
            let lsp = Arc::downgrade(&self.lsp);
            let documents = self.documents.clone();
            let on_change = Box::new(move |batch: &ide_vfs::FsBatch| {
                documents.invalidate_closed_file_text(
                    &[&batch.created[..], &batch.modified, &batch.removed, &batch.ignored].concat(),
                );
                if batch.rescan.is_some() {
                    documents.clear_closed_file_text();
                }
                if let Some(lsp) = lsp.upgrade() {
                    watched_files_changed(&lsp, batch);
                }
            });
            // Not project files: nothing else hears of them.
            match Watcher::start(&root, Vec::new(), Arc::new(ide_core::NullSink), on_change) {
                Ok(w) => watchers.push((root, w)),
                Err(e) => tracing::warn!("language server watcher {}: {e}", root.display()),
            }
        }
    }

    #[cfg(windows)]
    fn watch_for_language_servers(&self, roots: Vec<PathBuf>) {
        let lsp = Arc::downgrade(&self.lsp);
        let documents = self.documents.clone();
        let closed = self.closed.clone();
        let mut watchers = self.lsp_watchers.lock();
        let roots = if closed.is_cancelled() { Vec::new() } else { roots };
        watchers.replace(roots, move |batch| {
            documents.invalidate_closed_file_text(
                &[&batch.created[..], &batch.modified, &batch.removed, &batch.ignored].concat(),
            );
            if batch.rescan.is_some() {
                documents.clear_closed_file_text();
            }
            if !closed.is_cancelled()
                && let Some(lsp) = lsp.upgrade()
            {
                watched_files_changed(&lsp, batch);
            }
        });
    }

    #[cfg(windows)]
    pub(crate) fn stop_language_server_watches(&self) {
        let watches = std::mem::take(&mut *self.lsp_watchers.lock());
        drop(watches);
    }
}

#[allow(clippy::too_many_arguments)]
fn content_root_watcher(
    dir: &Path,
    excludes: &[String],
    sink: &SharedSink,
    index: &Arc<ProjectIndex>,
    documents: &Arc<Documents>,
    history: &Arc<LocalHistory>,
    lsp: &Arc<LspManager>,
    kotlin_bridge: Option<&Arc<crate::kotlin_bridge::KotlinBridge>>,
    phpstan: Option<&Arc<crate::phpstan::Phpstan>>,
    repos: &Arc<RwLock<Repos>>,
) -> Option<Watcher> {
    let (kotlin_bridge, phpstan, repos) = (kotlin_bridge.cloned(), phpstan.cloned(), Arc::downgrade(repos));
    let (index, documents, history, lsp) = (index.clone(), documents.clone(), history.clone(), lsp.clone());
    let (root, events) = (dir.to_path_buf(), sink.clone());
    let known = index.clone();
    Watcher::start(
        dir,
        excludes.to_vec(),
        sink.clone(),
        Box::new(move |batch| {
            invalidate_linked_inputs(batch);
            let changed: Vec<PathBuf> = batch.created.iter().chain(&batch.modified).cloned().collect();
            let (ignored, ignored_gone) = ignored_changes(batch);
            index.ignore_rules_changed(&batch.ignore_rules);
            index.update(&reported(batch, &changed, &ignored), &reported(batch, &batch.removed, &ignored_gone));
            // A workspace member's PHP language level follows its own composer.json.
            if composer_changed(&root, changed.iter().chain(&batch.removed))
                || ts_config_changed(changed.iter().chain(&batch.removed))
                || cargo_manifest_changed(changed.iter().chain(&batch.removed))
                || pre_commit_config_changed(&root, changed.iter().chain(&batch.removed))
            {
                lsp.reconfigure_soon();
            }
            if let Some(bridge) = &kotlin_bridge {
                bridge.files_changed(changed.iter().chain(&batch.removed));
            }
            if let Some(phpstan) = &phpstan {
                phpstan.files_removed(batch.removed.iter());
            }
            documents.on_disk_changed(&[&changed[..], &ignored].concat());
            documents.invalidate_closed_file_text(&batch.removed);
            if let Some(scope) = &batch.rescan {
                documents.on_events_dropped(|path| scope.covers_file(path));
            }
            record_external_changes(&history, &reported(batch, &changed, &[]), &reported(batch, &batch.removed, &[]));
            let vcs: Vec<PathBuf> = batch.vcs.iter().filter(|p| vcs_path_changed(p)).cloned().collect();
            if let Some(repos) = repos.upgrade() {
                forget_blames(repos.read().all(), &[&changed[..], &batch.removed, &batch.ignored, &vcs].concat());
            }
            // A member outside the project folder: its repository changes (commit, checkout,
            // fetch, pull) reach the UI only through this watcher.
            if !vcs.is_empty() {
                events.emit(IdeEvent::VcsChanged { root: root.clone().into() });
            }
        }),
    )
    .inspect(|watcher| watcher.set_known_files(Box::new(move |folders, limit| known.files_below(folders, limit))))
    .map_err(|e| tracing::warn!("content root watcher {}: {e}", dir.display()))
    .ok()
}

/// A tsconfig.json / jsconfig.json (or a `tsconfig.*.json` one extends) changed: the tsserver
/// plugins it declares are part of vtsls' configuration.
fn ts_config_changed<'a>(mut paths: impl Iterator<Item = &'a PathBuf>) -> bool {
    paths.any(|p| {
        let name = p.file_name().map(|n| n.to_string_lossy()).unwrap_or_default();
        !p.components().any(|c| c.as_os_str() == "node_modules")
            && (name.starts_with("tsconfig") || name.starts_with("jsconfig"))
            && name.ends_with(".json")
    })
}

/// A Cargo.toml changed: rust-analyzer's configuration names the features it has (`languages.rust.cargoFeatures`).
fn cargo_manifest_changed<'a>(mut paths: impl Iterator<Item = &'a PathBuf>) -> bool {
    paths.any(|p| p.file_name().is_some_and(|name| name == "Cargo.toml"))
}

/// Whether the `composer.json` of `root` is among `paths`: the PHP language level follows it
/// (`ide_sdk::php`).
fn composer_changed<'a>(root: &Path, mut paths: impl Iterator<Item = &'a PathBuf>) -> bool {
    let composer = root.join("composer.json");
    paths.any(|p| *p == composer)
}

/// The `.pre-commit-config.yaml` of `root` changed: a Ruff hook may name the project's config.
fn pre_commit_config_changed<'a>(root: &Path, mut paths: impl Iterator<Item = &'a PathBuf>) -> bool {
    let config = root.join(".pre-commit-config.yaml");
    paths.any(|p| *p == config)
}

/// Where agent tasks create their worktrees: next to the project, `<parent>/<name>.worktrees`,
/// so they sit on the project's drive and outside its tree (not indexed, watched or shown in
/// its git status); `fallback` for a project at a filesystem root.
fn agent_worktrees_dir(root: &Path, fallback: impl FnOnce() -> PathBuf) -> PathBuf {
    match (root.parent(), root.file_name()) {
        (Some(parent), Some(name)) => {
            let mut dir = name.to_os_string();
            dir.push(".worktrees");
            parent.join(dir)
        }
        _ => fallback(),
    }
}

pub(crate) fn unlinked_maven_poms(root: &Path, settings: &ide_core::settings::Settings) -> Vec<PathBuf> {
    ide_build::maven::UnlinkedProjects::load(root, &settings.languages.java.maven).poms().map(PathBuf::from).collect()
}

/// A change to the exclusion list gives jdtls a fresh workspace, so only
/// include agent folders that exist and avoid repeating their worktrees.
fn java_import_exclusions(
    root: &Path,
    settings: &ide_core::settings::Settings,
    detected: &[SourceFolder],
    scan: bool,
) -> Vec<String> {
    let mut folders: Vec<_> = AGENT_WORKTREE_DIRS
        .iter()
        .filter(|dir| root.join(dir).is_dir())
        .map(|dir| (*dir).to_owned())
        .chain(settings.project_structure.excluded.iter().cloned())
        .collect();
    let mut add = |path: String| {
        if !folders.iter().any(|existing| {
            let existing = existing.trim_matches('/');
            !existing.is_empty() && Path::new(&path).starts_with(existing)
        }) {
            folders.push(path);
        }
    };
    for folder in linked_roots(root, settings, detected).roots {
        if folder.is_detected_worktree() {
            add(folder.path);
        }
    }
    if scan {
        // Root detection knows registered worktrees even in hidden folders.
        // Also cover gitfiles whose gitdir isn't available to this checkout.
        use ide_core::project_roots::{SEARCH_DEPTH, discover_matching_skipping, is_linked_worktree};
        let checkouts = discover_matching_skipping(
            root,
            SEARCH_DEPTH,
            true,
            &ide_core::CancellationToken::new(),
            crate::ops::build::skip_build_dir(root, settings),
            |dir| dir != root && is_linked_worktree(dir),
        );
        for dir in checkouts {
            if let Ok(rel) = dir.strip_prefix(root) {
                let path = ide_workspace::roots::normalize(&rel.to_string_lossy());
                if !detected.iter().any(|r| r.is_detected_worktree() && r.path == path) {
                    add(path);
                }
            }
        }
    }
    folders
}

/// The excluded folders java-analyzer doesn't look for projects in, for the server at `root`: those
/// of the window's project and of the workspace's other projects (`members`). The server at the
/// window's folder serves all of them; another one only needs what lies inside its folder.
fn java_analyzer_exclusions(
    window_root: &Path,
    root: &Path,
    window: Vec<String>,
    members: &BTreeMap<PathBuf, Vec<String>>,
) -> Vec<PathBuf> {
    let projects = std::iter::once((window_root, &window)).chain(members.iter().map(|(p, own)| (p.as_path(), own)));
    let mut out = Vec::new();
    for (project, folders) in projects {
        let folders = folders.iter().map(|f| ide_workspace::roots::normalize(f)).filter(|f| !f.is_empty());
        out.extend(folders.map(|f| project.join(f)));
    }
    out.retain(|folder| root == window_root || folder.starts_with(root));
    // The server imports again when the list differs in any way.
    out.sort();
    out.dedup();
    out
}

/// The unlinked Maven POMs jdtls leaves out, and the build files (`file:` URIs) it is to
/// import when that takes more than exclusions: an unlinked module of a linked reactor, a
/// POM linked below another Maven project's folder (jdtls's folder scan never reaches it),
/// or linked Gradle builds. Those then include the Gradle build, which jdtls would otherwise
/// find by itself.
pub(crate) fn jdtls_maven_import(
    root: &Path,
    settings: &ide_core::settings::Settings,
) -> (Vec<PathBuf>, Option<Vec<String>>) {
    let maven = &settings.languages.java.maven;
    let gradle = &settings.languages.java.gradle;
    let hidden_links = !ide_build::maven::linked_poms_below_projects(root, &maven.linked_projects).is_empty();
    let linked_gradle = ide_build::gradle::explicit_links(root, gradle).is_some();
    if maven.auto_discover && maven.unlinked_projects.is_empty() && !linked_gradle && !hidden_links {
        return (Vec::new(), None);
    }
    let skip_dir = crate::ops::build::skip_build_dir(root, settings);
    let model = ide_build::maven::load_linked_skipping(root, maven, &skip_dir);
    let unlinked = ide_build::maven::UnlinkedProjects::from_model(&model, maven);
    let excluded = unlinked.poms().map(PathBuf::from).collect();
    let explicit = !maven.auto_discover || linked_gradle || hidden_links;
    let poms = unlinked.import_poms(&model).or_else(|| {
        explicit.then(|| {
            model
                .projects
                .iter()
                .filter(|p| !p.aggregated && !unlinked.contains(&p.pom))
                .map(|p| p.pom.clone())
                .collect()
        })
    });
    let build_files = poms.map(|poms| {
        let gradle = ide_build::gradle::load_linked_skipping(root, gradle, skip_dir).into_iter().filter_map(|g| {
            let dir = root.join(&g.dir);
            let names = ide_build::gradle::SETTINGS_FILES.iter().chain(ide_build::gradle::BUILD_FILES);
            names.map(|n| dir.join(n)).find(|f| f.is_file())
        });
        let eclipse = if explicit { independent_eclipse_projects(root) } else { Vec::new() };
        poms.iter()
            .map(|pom| root.join(pom))
            .chain(gradle)
            .chain(eclipse)
            .map(|f| ide_lsp::path_to_uri_string(&f))
            .collect()
    });
    (excluded, build_files)
}

/// Explicit Gradle imports must retain Eclipse projects without re-importing generated build metadata.
fn independent_eclipse_projects(root: &Path) -> Vec<PathBuf> {
    let managed = |dir: &Path| {
        std::iter::once("pom.xml")
            .chain(ide_build::gradle::SETTINGS_FILES.iter().copied())
            .chain(ide_build::gradle::BUILD_FILES.iter().copied())
            .any(|name| dir.join(name).is_file())
    };
    if managed(root) {
        return Vec::new();
    }
    let walker = ignore::WalkBuilder::new(root)
        .standard_filters(false)
        .filter_entry(move |entry| {
            if !entry.file_type().is_some_and(|kind| kind.is_dir()) {
                return false;
            }
            if entry.depth() > 0
                && (entry.file_name().to_string_lossy().starts_with('.')
                    || matches!(
                        entry.file_name().to_str(),
                        Some("node_modules" | "target" | "build" | "dist" | "out" | "bin" | "vendor")
                    )
                    || entry.path().parent().is_some_and(|parent| parent.join(".project").is_file()))
            {
                return false;
            }
            !managed(entry.path())
        })
        .build();
    let mut projects: Vec<_> =
        walker.flatten().map(|entry| entry.path().join(".project")).filter(|path| path.is_file()).collect();
    projects.sort();
    projects
}

/// The detected roots with the last sbt sync's evaluated roots first, owned by
/// `<folder>/sbt` the same way Gradle's are owned by `<folder>/Gradle`.
fn with_sbt_roots(
    root: &Path,
    build_cache: &Path,
    sbt_settings: &ide_core::settings::SbtSettings,
    detected: &[SourceFolder],
    wanted: Reported,
) -> Vec<SourceFolder> {
    overlay_reported_roots(root, "sbt", ide_build::sbt_source_roots(root, build_cache, sbt_settings), detected, wanted)
}

/// The detected roots with the last Gradle sync's source sets first: Gradle evaluated what
/// static detection guesses. Folders outside the project keep their absolute path, which
/// `normalize` turns into the same form the UI compares (`Users/me/svc/src/main/java`);
/// their `detected_from` owner keeps its leading `/` or drive (`<project>/Gradle`) so
/// module lists still address them as absolute paths.
fn with_gradle_roots(
    root: &Path,
    build_cache: &Path,
    settings: &ide_core::settings::GradleSettings,
    variants: &std::collections::BTreeMap<String, String>,
    detected: &[SourceFolder],
    wanted: Reported,
) -> Vec<SourceFolder> {
    overlay_reported_roots(
        root,
        "Gradle",
        ide_build::gradle_source_roots(root, build_cache, settings, variants),
        detected,
        wanted,
    )
}

/// Which of the folders a build tool reported are looked at.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Reported {
    All,
    /// Only those that decide which folders are excluded; the other roots are incomplete. Every
    /// search asks for these, and checking each source folder of a large Android build takes
    /// seconds on Windows (#13314).
    Excluded,
}

fn overlay_reported_roots(
    root: &Path,
    tag: &str,
    mut reported: Vec<(PathBuf, ide_build::gradle::ReportedRoot, PathBuf)>,
    detected: &[SourceFolder],
    wanted: Reported,
) -> Vec<SourceFolder> {
    use ide_build::gradle::ReportedRoot;
    use ide_workspace::roots::RootKind;
    let path_of =
        |dir: &Path| ide_workspace::roots::normalize(&dir.strip_prefix(root).unwrap_or(dir).to_string_lossy());
    if wanted == Reported::Excluded {
        // Another role of the same folder can win over its exclusion.
        let excluded: HashSet<String> = reported
            .iter()
            .filter(|(_, kind, _)| *kind == ReportedRoot::Excluded)
            .map(|(dir, _, _)| path_of(dir))
            .chain(detected.iter().filter(|d| d.kind == RootKind::Excluded).map(|d| d.path.clone()))
            .collect();
        reported.retain(|(dir, kind, _)| *kind == ReportedRoot::Excluded || excluded.contains(&path_of(dir)));
    }
    let mut out: Vec<SourceFolder> = Vec::new();
    let mut paths: HashSet<String> = HashSet::new();
    // Another Android build variant's folders: static detection must not mark them either.
    let mut hidden: Vec<String> = Vec::new();
    // An Android build reports every variant's folders of every module, most of them absent, and
    // the same project with each: look at a parent folder and a project once.
    let mut parents: HashMap<PathBuf, bool> = HashMap::new();
    let mut projects: HashMap<PathBuf, PathBuf> = HashMap::new();
    for (dir, kind, project) in reported {
        let parent_exists =
            dir.parent().is_none_or(|p| *parents.entry(p.to_path_buf()).or_insert_with_key(|p| p.is_dir()));
        if !parent_exists || !dir.is_dir() {
            continue;
        }
        let path = path_of(&dir);
        let kind = match kind {
            ReportedRoot::Source => RootKind::Source,
            ReportedRoot::Test => RootKind::Test,
            ReportedRoot::Resources => RootKind::Resources,
            ReportedRoot::TestResources => RootKind::TestResources,
            ReportedRoot::Excluded => RootKind::Excluded,
            ReportedRoot::Hidden => {
                hidden.push(path);
                continue;
            }
        };
        if paths.insert(path.clone()) {
            // `<module>/<tag>`, like the `<module>/build.gradle` static detection reports, so the
            // UI still finds the module after a sync. Projects outside the root keep their
            // absolute owner (without `normalize`, which strips a leading `/`), except an ancestor
            // of the root (opened from a subproject) or a filesystem/drive root, which stay
            // `<tag>` so they cannot shadow in-project modules or collapse to a bare drive `D:`.
            let project =
                projects.entry(project).or_insert_with_key(|p| ide_core::canonicalize(p).unwrap_or_else(|_| p.clone()));
            let detected_from = match project.strip_prefix(root) {
                Ok(rel) if !rel.as_os_str().is_empty() => {
                    format!("{}/{}", ide_workspace::roots::normalize(&rel.to_string_lossy()), tag)
                }
                Err(_) if !root.starts_with(&*project) && project.parent().is_some() => {
                    let raw = project.to_string_lossy().replace('\\', "/");
                    let owner = raw.trim_end_matches('/');
                    let drive_root =
                        owner.len() == 2 && owner.as_bytes()[0].is_ascii_alphabetic() && owner.as_bytes()[1] == b':';
                    if owner.is_empty() || drive_root { tag.into() } else { format!("{owner}/{tag}") }
                }
                _ => tag.into(),
            };
            out.push(SourceFolder { path, kind, detected_from: Some(detected_from) });
        }
    }
    // A custom `srcDir` may name a parent of the folders static detection finds; excluded
    // folders inside it stay excluded.
    let is_hidden = |d: &SourceFolder| {
        hidden.iter().any(|h| {
            d.path == *h || (!h.is_empty() && d.kind != RootKind::Excluded && Path::new(&d.path).starts_with(h))
        })
    };
    out.extend(detected.iter().filter(|d| !paths.contains(&d.path) && !is_hidden(d)).cloned());
    out
}

/// Tells the Java language servers which Maven projects and modules are outside `root`.
fn import_maven_modules(
    lsp: &LspManager,
    root: &Path,
    build_cache: &Path,
    maven: &ide_core::settings::MavenSettings,
    trusted: bool,
) {
    lsp.set_own_maven_modules(ide_build::maven_modules_outside(root, build_cache, maven, trusted));
    lsp.set_jdtls_import_roots(ide_build::maven_external_roots(root, build_cache, maven, trusted));
}

/// The folders [`external_maven_roots`] detects roots in, canonical: one that holds the project
/// itself is not a module beside it.
fn linked_maven_modules(
    root: &Path,
    settings: &ide_core::settings::Settings,
    build_cache: &Path,
    trusted: bool,
) -> Vec<PathBuf> {
    ide_build::maven_external_roots(root, build_cache, &settings.languages.java.maven, trusted)
        .into_iter()
        .map(|dir| ide_core::canonicalize(&dir).unwrap_or(dir))
        .filter(|dir| !dir.starts_with(root) && !root.starts_with(dir))
        .collect()
}

/// Roots detected in the Maven modules outside `root` that the project links (linked POMs and,
/// when trusted, `../` reactor modules), as IDEA gives such modules source folders of their own.
/// Paths are absolute in `normalize` form (`Users/me/svc/src/main/java`), the form the UI
/// compares; `detected_from` keeps the absolute POM path, like [`with_gradle_roots`] owners.
fn external_maven_roots(
    root: &Path,
    settings: &ide_core::settings::Settings,
    build_cache: &Path,
    trusted: bool,
) -> Vec<SourceFolder> {
    let mut out: Vec<SourceFolder> = Vec::new();
    for dir in linked_maven_modules(root, settings, build_cache, trusted) {
        let base = dir.to_string_lossy().replace('\\', "/").trim_end_matches('/').to_owned();
        for folder in ide_workspace::roots::detect(&dir) {
            let abs = if folder.path.is_empty() { base.clone() } else { format!("{base}/{}", folder.path) };
            let path = ide_workspace::roots::normalize(&abs);
            if !out.iter().any(|o| o.path == path) {
                let detected_from = folder.detected_from.map(|from| format!("{base}/{from}"));
                out.push(SourceFolder { path, kind: folder.kind, detected_from });
            }
        }
    }
    out
}

/// `detected` followed by the external roots it doesn't already have.
fn with_external(detected: &[SourceFolder], external: &[SourceFolder]) -> Vec<SourceFolder> {
    let mut out = detected.to_vec();
    out.extend(external.iter().filter(|e| !detected.iter().any(|d| d.path == e.path)).cloned());
    out
}

/// Project-relative paths of explicitly attached workspace projects or content roots inside `root`.
fn attached_in_root(root: &Path, settings: &ide_core::settings::Settings) -> Vec<String> {
    let mut out = Vec::new();
    let mut push = |p: &Path| {
        if p != root
            && let Ok(rel) = p.strip_prefix(root)
        {
            let rel = ide_workspace::roots::normalize(&rel.to_string_lossy());
            if !rel.is_empty() && !out.contains(&rel) {
                out.push(rel);
            }
        }
    };
    if let Ok(Some(ws)) = ide_workspace::workspace::Workspace::load(root)
        && !ws.is_container(root)
    {
        for p in &ws.projects {
            push(p);
        }
    }
    for raw in &settings.project_structure.content_roots {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let p = Path::new(trimmed);
        let abs = if p.is_absolute() { p.to_path_buf() } else { root.join(p) };
        // Looking at a path on another share would contact its server.
        if ide_vfs::content_path_allowed(&abs, &[root]) {
            push(&ide_core::canonicalize(&abs).unwrap_or(abs));
        }
    }
    out
}

fn linked_roots(root: &Path, settings: &ide_core::settings::Settings, detected: &[SourceFolder]) -> ProjectRoots {
    let unlinked = ide_build::maven::UnlinkedProjects::load(root, &settings.languages.java.maven);
    let attached = attached_in_root(root, settings);
    let detected = detected
        .iter()
        .filter(|folder| !folder.detected_from.as_ref().is_some_and(|pom| unlinked.contains(pom)))
        .filter(|folder| {
            !(folder.is_detected_worktree()
                && attached.iter().any(|a| {
                    a == &folder.path || a.strip_prefix(&folder.path).is_some_and(|rest| rest.starts_with('/'))
                }))
        })
        .cloned()
        .collect();
    ProjectRoots::compute(detected, &settings.project_structure)
}

/// Folders below a project or content root where agents put their git worktrees: copies of
/// the project, excluded so search, indexing and navigation don't return them twice.
const AGENT_WORKTREE_DIRS: &[&str] = &[".worktrees", ".claude/worktrees"];

fn agent_worktree_globs() -> impl Iterator<Item = String> {
    AGENT_WORKTREE_DIRS.iter().map(|dir| format!("/{dir}"))
}

/// Reuse project and external-root VFS batches without installing another watcher.
fn invalidate_linked_inputs(batch: &ide_vfs::FsBatch) {
    let paths = batch
        .created
        .iter()
        .chain(&batch.modified)
        .chain(&batch.removed)
        .chain(&batch.with_folder)
        .chain(&batch.ignored)
        .chain(&batch.ignored_changes.modified);
    ide_build::compile::invalidate_linked_inputs(paths, batch.rescan.is_some() || !batch.ignore_rules.is_empty());
}

/// Tells the language servers of `batch`, generated sources in excluded build output and
/// git-ignored files included (`target/generated-sources/…`, `.svelte-kit/**`): a server
/// that watches those globs picks up what a generator wrote without a restart.
fn watched_files_changed(lsp: &ide_lsp::LspManager, batch: &ide_vfs::FsBatch) {
    invalidate_linked_inputs(batch);
    lsp.java_build_files_changed(batch.created.iter().chain(&batch.removed));
    if batch.rescan.is_some() {
        lsp.watched_files_rescanned();
    }
    let generated = &batch.generated;
    let ignored = &batch.ignored_changes;
    let ignored = [&ignored.created[..], &ignored.modified, &ignored.removed];
    if generated.is_empty() {
        lsp.watched_files_changed_with_ignored(
            &batch.created,
            &batch.modified,
            &batch.removed,
            &batch.excluded_dirs,
            ignored,
        );
        return;
    }
    lsp.watched_files_changed_with_ignored(
        &[&batch.created[..], &generated.created].concat(),
        &[&batch.modified[..], &generated.modified].concat(),
        &[&batch.removed[..], &generated.removed].concat(),
        &batch.excluded_dirs,
        ignored,
    );
}

/// [`Project::exclude_globs`] from its parts, for code that holds them without the project.
fn project_exclude_globs(
    root: &Path,
    settings: &ide_core::settings::Settings,
    detected: &[SourceFolder],
    external: &[SourceFolder],
    members: &BTreeMap<PathBuf, Vec<String>>,
) -> Vec<String> {
    exclude_globs(root, settings, &with_external(detected, external), members)
}

fn exclude_globs(
    root: &Path,
    settings: &ide_core::settings::Settings,
    detected: &[SourceFolder],
    members: &BTreeMap<PathBuf, Vec<String>>,
) -> Vec<String> {
    let mut globs = settings.file_excludes();
    globs.extend(agent_worktree_globs());
    globs.extend(linked_roots(root, settings, detected).excluded_globs());
    globs.extend(nested_member_globs(root, members));
    globs
}

fn canonicalize_existing(path: &Path) -> PathBuf {
    if let Ok(canon) = ide_core::canonicalize(path) {
        return canon;
    }
    let mut tail = Vec::new();
    let mut cur = path;
    while let Some(parent) = cur.parent() {
        if let Some(name) = cur.file_name() {
            tail.push(name.to_os_string());
        }
        if let Ok(mut canon) = ide_core::canonicalize(parent) {
            for part in tail.into_iter().rev() {
                canon.push(part);
            }
            return canon;
        }
        cur = parent;
    }
    path.to_path_buf()
}

fn escape_glob_literal(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        match ch {
            '*' | '?' | '[' | ']' | '{' | '}' => {
                out.push('[');
                out.push(ch);
                out.push(']');
            }
            _ => out.push(ch),
        }
    }
    out
}

/// Host-owned runtime directories that must not be watched or indexed if a user opens an
/// ancestor directory (such as `~` or `/` over SSH). The config directory stays visible: it
/// holds the user's settings, which a dotfiles project may track.
fn host_internal_dirs(config_dir: &Path, data_dir: &Path, local_data_dir: &Path) -> Vec<PathBuf> {
    let mut dirs = vec![data_dir.to_path_buf(), local_data_dir.to_path_buf()];
    // `openidea-server` lays out `<base>/{config,data,logs,run,server}` under `~/.openidea`.
    // Exclude its runtime siblings too without hiding a project's own `.openidea/settings.toml`.
    if data_dir.file_name().is_some_and(|n| n == "data")
        && config_dir.file_name().is_some_and(|n| n == "config")
        && let (Some(dp), Some(cp)) = (data_dir.parent(), config_dir.parent())
        && dp == cp
    {
        for name in ["logs", "run", "server"] {
            dirs.push(dp.join(name));
        }
    }
    let mut out = Vec::with_capacity(dirs.len());
    for dir in dirs {
        let canonical = canonicalize_existing(&dir);
        if !out.contains(&canonical) {
            out.push(canonical);
        }
    }
    out
}

/// Anchored exclude globs for any host internal directories nested under `root`.
fn internal_exclude_globs(root: &Path, internal_dirs: &[PathBuf]) -> Vec<String> {
    let canonical_root = canonicalize_existing(root);
    let mut globs = Vec::new();
    for dir in internal_dirs {
        let rel = dir.strip_prefix(&canonical_root).or_else(|_| dir.strip_prefix(root));
        if let Ok(rel) = rel
            && !rel.as_os_str().is_empty()
        {
            let text = rel.to_string_lossy().replace('\\', "/");
            globs.push(format!("/{}", escape_glob_literal(&text)));
        }
    }
    globs
}

/// Glob matcher for directories excluded below `root` (user `files.exclude`, Project Structure
/// excludes, agent worktree directories, and auto-detected excluded roots/worktrees).
pub(crate) fn excluded_dir_matcher(root: &Path, settings: &ide_core::settings::Settings) -> globset::GlobSet {
    let detected = ide_workspace::roots::detect(root);
    dir_matcher(&exclude_globs(root, settings, &detected, &BTreeMap::new()))
}

/// Compiles exclude globs, as [`exclude_globs`] writes them, into a matcher of project-relative directories.
pub(crate) fn dir_matcher(globs: &[String]) -> globset::GlobSet {
    let mut set = globset::GlobSetBuilder::new();
    for raw in globs {
        let p = raw.trim().trim_end_matches('/');
        let anchored = p.starts_with('/');
        let p = p.trim_start_matches("./").trim_start_matches('/');
        if p.is_empty() {
            continue;
        }
        let mut patterns = vec![p.to_owned()];
        if !anchored && !p.contains('/') {
            patterns.push(format!("**/{p}"));
        }
        for pat in patterns {
            if let Ok(g) = globset::GlobBuilder::new(&pat).literal_separator(true).build() {
                set.add(g);
            }
        }
    }
    set.build().unwrap_or_else(|_| globset::GlobSet::empty())
}

/// Whether `excludes` matches `dir` itself, a folder below `root` (a walk skips what is below a match).
pub(crate) fn is_excluded_dir(root: &Path, excludes: &globset::GlobSet, dir: &Path) -> bool {
    dir.strip_prefix(root).is_ok_and(|rel| !rel.as_os_str().is_empty() && excludes.is_match(rel))
}

fn scope_java_workspace(cfg: &mut ide_language::LanguageServerConfig, window_root: &Path) {
    if let Some(index) = cfg.args.iter().position(|arg| arg == "-data")
        && let Some(data) = cfg.args.get_mut(index + 1)
    {
        data.push_str("-window-");
        data.push_str(&project_key(window_root));
    }
}

pub(crate) fn project_key(root: &Path) -> String {
    // Stable FNV-1a directory name per project for caches.
    let s = root.to_string_lossy();
    let mut h: u64 = 0xcbf29ce484222325;
    for b in s.as_bytes() {
        h ^= *b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    format!("{h:016x}")
}

/// The environment values of agent files in [`crate::agent_secrets::AgentSecrets`]; the
/// window is told (once) when they had to go to the owner-only file instead.
struct AgentEnvSecrets {
    secrets: Arc<crate::agent_secrets::AgentSecrets>,
    sink: SharedSink,
    told: AtomicBool,
}

impl ide_agent::EnvSecrets for AgentEnvSecrets {
    fn get(&self, key: &str) -> Option<String> {
        self.secrets.get(key)
    }

    fn set(&self, key: &str, value: &str) -> IdeResult<()> {
        if self.secrets.set(key, value)? == crate::agent_secrets::Kept::LocalFile
            && !self.told.swap(true, Ordering::Relaxed)
        {
            self.secrets.notify_kept_locally(&self.sink);
        }
        Ok(())
    }

    fn delete(&self, key: &str) {
        self.secrets.delete(key);
    }

    fn keys(&self, prefix: &str) -> Vec<String> {
        self.secrets.keys(prefix)
    }
}

struct ReviewObserver(std::sync::Weak<ide_agent::AgentManager>);

impl DocumentObserver for ReviewObserver {
    fn moved(&self, from: &Path, to: &Path) {
        if let Some(agents) = self.0.upgrade() {
            agents.review_move(from, to);
        }
    }

    fn restoring(&self, roots: &[PathBuf]) {
        if let Some(agents) = self.0.upgrade() {
            agents.review_restoring(roots);
        }
    }

    fn restored(&self, files: &[(PathBuf, PathBuf)]) {
        if let Some(agents) = self.0.upgrade() {
            agents.review_restored(files);
        }
    }

    fn observes_text(&self, path: &Path) -> bool {
        self.0.upgrade().is_some_and(|a| a.watches_review(path))
    }

    fn text_changed(&self, path: &Path, origin: ide_workspace::documents::EditOrigin, before: &str, after: &str) {
        use ide_agent::review::Origin;
        use ide_workspace::documents::EditOrigin;
        if let Some(agents) = self.0.upgrade() {
            let origin = match origin {
                EditOrigin::User => Origin::User,
                EditOrigin::Disk => Origin::Disk,
                EditOrigin::AgentTool => Origin::AgentTool,
                EditOrigin::Ide => Origin::Ide,
            };
            agents.review_edit(path, origin, before, after);
        }
    }

    fn closed(&self, _: ide_core::DocId, path: &Path) {
        if let Some(agents) = self.0.upgrade() {
            agents.review_edit(path, ide_agent::review::Origin::Closed, "", "");
        }
    }

    fn saved(&self, _: ide_core::DocId, path: &Path, text: &str, _: &[u8]) {
        if let Some(agents) = self.0.upgrade() {
            agents.review_edit(path, ide_agent::review::Origin::Save, "", text);
        }
    }
}

struct LspObserver(Arc<LspManager>);

impl DocumentObserver for LspObserver {
    fn opened(&self, info: &DocumentInfo) {
        // Language servers choke on huge files (IDEA disables code insight too);
        // changes to documents never opened on a server are ignored.
        if info.large {
            return;
        }
        match &info.uri {
            // A revision blob is served by swapping the working document's text
            // (see `revision_targets`), never opened as a document: its
            // `git-revision:` URI names no file the server could analyse.
            Some(uri) if uri.starts_with("git-revision:") => {}
            Some(uri) => self.0.did_open_virtual(info.id, uri, &info.language, info.version, &info.text),
            None => self.0.did_open(info.id, &info.path, &info.language, info.version, &info.text),
        }
    }
    fn virtual_opened(&self, info: &DocumentInfo, provider: ide_core::ServerId) {
        if !info.large
            && let Some(uri) = &info.uri
        {
            self.0.did_open_virtual_from(info.id, uri, &info.language, info.version, &info.text, Some(provider));
        }
    }
    fn changed(
        &self,
        doc: ide_core::DocId,
        _path: &Path,
        version: u32,
        changes: &[AppliedChange],
        full_text: &dyn Fn() -> String,
    ) {
        self.0.did_change(doc, version, changes, full_text);
    }
    fn virtual_reloaded(
        &self,
        doc: ide_core::DocId,
        _: &Path,
        version: u32,
        changes: &[AppliedChange],
        full_text: &dyn Fn() -> String,
        provider: ide_core::ServerId,
    ) {
        self.0.did_reload_virtual(doc, version, changes, full_text, provider);
    }
    fn saved(&self, doc: ide_core::DocId, _path: &Path, text: &str, _bytes: &[u8]) {
        self.0.did_save(doc, text);
    }
    fn closed(&self, doc: ide_core::DocId, _path: &Path) {
        self.0.did_close(doc);
    }
}

/// Feeds the code cells of open notebooks to the Python language servers that sync notebooks.
struct NotebookLspObserver(Arc<LspManager>);

impl crate::notebook::NotebookObserver for NotebookLspObserver {
    fn changed(&self, path: &Path, cells: &[ide_notebook::NotebookCellText]) {
        let cells: Vec<ide_lsp::NotebookCell> = cells
            .iter()
            .filter(|c| c.cell_type == "code")
            .map(|c| ide_lsp::NotebookCell { id: c.id.clone(), source: c.source.clone() })
            .collect();
        // Notebooks run Python kernels only.
        self.0.sync_notebook(path, &LanguageId::new("python"), &cells);
    }
    fn closed(&self, path: &Path) {
        self.0.close_notebook(path);
    }
}

/// Feeds document edits into the per-project syntax tree cache.
struct SyntaxObserver(Arc<SyntaxCache>);

impl DocumentObserver for SyntaxObserver {
    fn opened(&self, info: &DocumentInfo) {
        if !info.large {
            self.0.open(info.id, &info.language, info.version);
        }
    }
    fn edited(&self, doc: ide_core::DocId, version: u32, edits: &[ByteEdit]) {
        self.0.edit(doc, version, edits);
    }
    fn closed(&self, doc: ide_core::DocId, _path: &Path) {
        self.0.close(doc);
    }
}

struct HistoryObserver {
    history: Arc<LocalHistory>,
    /// Documents edited since they were opened: only the first edit looks for a missing original.
    edited: Mutex<HashSet<ide_core::DocId>>,
}

impl HistoryObserver {
    fn new(history: Arc<LocalHistory>) -> Self {
        Self { history, edited: Mutex::default() }
    }
}

impl DocumentObserver for HistoryObserver {
    fn changed(
        &self,
        doc: ide_core::DocId,
        path: &Path,
        _version: u32,
        _changes: &[AppliedChange],
        _full_text: &dyn Fn() -> String,
    ) {
        // The file on disk still has its content from before the edit.
        if self.edited.lock().insert(doc)
            && let Err(e) = self.history.record_original(path)
        {
            tracing::warn!("local history: {e}");
        }
    }
    fn saved(&self, _doc: ide_core::DocId, path: &Path, text: &str, bytes: &[u8]) {
        if let Err(e) = self.history.record_saved(path, text, "Saved", bytes) {
            tracing::warn!("local history: {e}");
        }
    }
    fn closed(&self, doc: ide_core::DocId, _path: &Path) {
        self.edited.lock().remove(&doc);
    }
}

/// Uploads saved files: remote files' local copies, and automatic upload to the default server.
struct DeployObserver {
    trusted: Arc<AtomicBool>,
    remote: Arc<ide_remote::RemoteService>,
    settings: Arc<SettingsStore>,
    root: PathBuf,
    sink: SharedSink,
    runtime: tokio::runtime::Handle,
}

impl DocumentObserver for DeployObserver {
    fn saved(&self, _doc: ide_core::DocId, path: &Path, _text: &str, _bytes: &[u8]) {
        if !self.trusted.load(Ordering::Acquire) {
            return;
        }
        self.remote.note_saved(path);
        let (remote, settings, root, sink, path) =
            (self.remote.clone(), self.settings.clone(), self.root.clone(), self.sink.clone(), path.to_path_buf());
        self.runtime.spawn(async move {
            if let Some(result) = remote.on_saved(&settings.effective(), &root, &path).await {
                notify_transfer(&sink, "Upload", &path, result);
            }
        });
    }
}

/// Has the running Unity Editor import saved files (Settings › Languages & Frameworks › Unity).
struct UnityObserver {
    editor: Arc<UnityEditor>,
    settings: Arc<SettingsStore>,
}

impl DocumentObserver for UnityObserver {
    fn saved(&self, _doc: ide_core::DocId, path: &Path, _text: &str, _bytes: &[u8]) {
        if self.editor.imports(path) && self.settings.effective().languages.unity.refresh_on_save {
            self.editor.refresh_soon();
        }
    }
}

/// Automatic upload set to Always: files other programs changed below the project.
fn upload_external(
    runtime: &tokio::runtime::Handle,
    remote: Arc<ide_remote::RemoteService>,
    settings: &SettingsStore,
    root: PathBuf,
    host: std::sync::Weak<Host>,
    mut changed: Vec<PathBuf>,
    sink: SharedSink,
) {
    let settings = settings.effective();
    if changed.is_empty() || !ide_remote::RemoteService::uploads_external(&settings) {
        return;
    }
    runtime.spawn(async move {
        let expanded = tokio::task::spawn_blocking(move || {
            // A folder moved into the project can arrive without events for its files.
            let dirs: Vec<PathBuf> = changed.extract_if(.., |path| path.is_dir()).collect();
            if !dirs.is_empty()
                && let Some(project) = host.upgrade().and_then(|host| host.open_elsewhere(&root))
            {
                let excludes = project.exclude_globs();
                let files = Mutex::new(Vec::new());
                for dir in &dirs {
                    ide_vfs::walk_files_below(&root, dir, &excludes, |path| files.lock().push(path.to_path_buf()));
                }
                changed.append(&mut files.into_inner());
            }
            (root, changed)
        })
        .await;
        let Ok((root, changed)) = expanded else { return };
        if let Some(result) = remote.on_external(&settings, &root, &changed).await {
            let first = changed.first().cloned().unwrap_or_default();
            notify_transfer(&sink, "Upload", &first, result);
        }
    });
}

fn delete_deployed(
    runtime: &tokio::runtime::Handle,
    remote: Arc<ide_remote::RemoteService>,
    settings: Arc<SettingsStore>,
    root: PathBuf,
    removed: Vec<PathBuf>,
    sink: SharedSink,
) {
    runtime.spawn(async move {
        if let Some(result) = remote.on_deleted(&settings.effective(), &root, &removed).await {
            let first = removed.first().cloned().unwrap_or_default();
            notify_transfer(&sink, "Delete on server", &first, result);
        }
    });
}

/// Reports a failed automatic transfer (successes stay quiet).
fn notify_transfer(sink: &SharedSink, what: &str, path: &Path, result: IdeResult<ide_remote::TransferReport>) {
    if let Ok(report) = &result
        && !report.conflicts.is_empty()
    {
        sink.emit(IdeEvent::DeploymentConflicts { conflicts: report.conflicts.clone() });
    }
    let body = match result {
        Ok(r) if r.errors.is_empty() => return,
        Ok(r) => r.errors.iter().map(|e| format!("{}: {}", e.path, e.message)).collect::<Vec<_>>().join("\n"),
        Err(e) => e.message,
    };
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    sink.emit(IdeEvent::Notify {
        level: ide_core::event::NotifyLevel::Error,
        title: format!("{what} failed: {name}"),
        body: Some(body),
    });
}

#[cfg(test)]
mod vue_release_tests {
    use super::*;

    #[test]
    fn vue_release_configures_the_managed_command_and_respects_explicit_settings() {
        let project = tempfile::tempdir().unwrap();
        let root = project.path();
        std::fs::write(root.join("package.json"), r#"{"dependencies":{"vue":"^2.7.16"}}"#).unwrap();
        let app_data = root.join("data");
        let mut settings = ide_core::settings::Settings::default();
        let name = ide_tools::vue::SERVER;
        let mut cfg: ide_language::LanguageServerConfig =
            serde_json::from_value(serde_json::json!({ "name": name, "command": name })).unwrap();
        configure_vue_release(&mut cfg, &mut settings, root, &app_data);
        assert_eq!(cfg.install_hint, Some(ide_tools::vue::install_hint("3.0.x")));
        assert_eq!(
            ide_sdk::apply::tool_command(root, &settings, name),
            Some(ide_tools::vue::managed_command(&app_data, "3.0.x")),
        );

        let mut settings = ide_core::settings::Settings::default();
        settings.tool_downloads.vue_language_server_version = "3.1.2".into();
        configure_vue_release(&mut cfg, &mut settings, root, &app_data);
        assert_eq!(cfg.install_hint, Some(ide_tools::vue::install_hint("3.1.2")));
        assert_eq!(
            ide_sdk::apply::tool_command(root, &settings, name),
            Some(ide_tools::vue::managed_command(&app_data, "3.1.2")),
        );

        settings.tools.get_mut(name).unwrap().path = "custom-vue".into();
        cfg.install_hint = None;
        configure_vue_release(&mut cfg, &mut settings, root, &app_data);
        assert_eq!(cfg.install_hint, None);
        assert_eq!(ide_sdk::apply::tool_command(root, &settings, name), Some(root.join("custom-vue")));

        let mut settings = ide_core::settings::Settings::default();
        cfg.name = "vtsls".into();
        configure_vue_release(&mut cfg, &mut settings, root, &app_data);
        assert_eq!(cfg.install_hint, None);
        assert_eq!(
            ide_sdk::apply::tool_command(root, &settings, name),
            Some(ide_tools::vue::managed_command(&app_data, "3.0.x"))
        );
    }
}

#[cfg(test)]
mod maven_linkage_tests {
    #[test]
    fn an_empty_groovy_classpath_still_reaches_the_server() {
        // A reconfigure sends the settings without a restart: libraries excluded since must leave.
        let mut cfg: ide_language::LanguageServerConfig =
            serde_json::from_value(serde_json::json!({ "name": "groovy-language-server", "command": "groovy" }))
                .unwrap();
        let settings = ide_core::settings::Settings::default();
        super::set_groovy_classpath(&mut cfg, vec!["/lib/a.jar".into()], &settings);
        super::set_groovy_classpath(&mut cfg, Vec::new(), &settings);
        assert_eq!(cfg.settings, Some(serde_json::json!({ "groovy": { "classpath": [] } })));
    }

    #[test]
    fn an_empty_groovy_classpath_leaves_the_one_set_in_initialization_options() {
        let mut cfg: ide_language::LanguageServerConfig =
            serde_json::from_value(serde_json::json!({ "name": "groovy-language-server", "command": "groovy" }))
                .unwrap();
        let settings: ide_core::settings::Settings = serde_json::from_value(serde_json::json!({
            "languageServers": { "groovy-language-server": {
                "initializationOptions": { "groovy": { "classpath": ["/opt/acme/api.jar"] } }
            } }
        }))
        .unwrap();
        super::set_groovy_classpath(&mut cfg, Vec::new(), &settings);
        ide_sdk::apply::server_protocol_overrides(&mut cfg, &settings);
        let sent = cfg.settings.clone().unwrap_or_default();
        let init = serde_json::to_value(&cfg.initialization_options).unwrap();
        assert!(sent.pointer("/groovy/classpath").is_none(), "{sent}");
        assert_eq!(init.pointer("/groovy/classpath"), Some(&serde_json::json!(["/opt/acme/api.jar"])));
    }

    #[test]
    fn nested_java_workspaces_have_distinct_metadata_paths() {
        let mut cfg: ide_language::LanguageServerConfig = serde_json::from_value(serde_json::json!({
            "name": "jdtls", "command": "jdtls", "args": ["-data", "workspace"]
        }))
        .unwrap();
        let original = cfg.clone();
        super::scope_java_workspace(&mut cfg, std::path::Path::new("/parent"));
        assert_ne!(cfg.args, original.args);
        let mut other = original;
        super::scope_java_workspace(&mut other, std::path::Path::new("/other"));
        assert_ne!(cfg.args, other.args);
    }

    #[test]
    fn jdtls_build_files_skip_nested_checkouts_and_excluded_folders() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        for dir in ["app", "sub/wt/app", "scratch/app", ".worktrees/app", ".claude/worktrees/app"] {
            std::fs::create_dir_all(root.join(dir)).unwrap();
            std::fs::write(root.join(dir).join("pom.xml"), "<project/>").unwrap();
            std::fs::write(root.join(dir).join("settings.gradle"), "").unwrap();
        }
        std::fs::write(root.join("sub/wt/.git"), "gitdir: ../../.git/worktrees/wt").unwrap();
        let mut settings = ide_core::settings::Settings::default();
        settings.project_structure.excluded.push("scratch".into());
        let folders = super::java_import_exclusions(root, &settings, &ide_workspace::roots::detect(root), true);
        assert_eq!(folders, [".worktrees", ".claude/worktrees", "scratch", "sub/wt"]);
        let uri = |path: &str| ide_lsp::path_to_uri_string(&root.join(path));
        settings.languages.java.gradle.linked_projects = Some(vec![]);
        assert_eq!(super::jdtls_maven_import(root, &settings).1.unwrap(), [uri("app/pom.xml")]);
        settings.languages.java.gradle.linked_projects = None;
        settings.languages.java.maven.auto_discover = false;
        assert_eq!(super::jdtls_maven_import(root, &settings).1.unwrap(), [uri("app/settings.gradle")]);
    }

    #[test]
    fn java_analyzer_skips_the_excluded_folders_of_every_project_in_the_window() {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let (root, other) = (base.join("app"), base.join("other"));
        for project in [&root, &other] {
            std::fs::create_dir_all(project.join("target")).unwrap();
            std::fs::create_dir_all(project.join(".worktrees")).unwrap();
            std::fs::write(project.join("pom.xml"), "<project/>").unwrap();
        }
        let store = ide_workspace::SettingsStore::load(&base.join("config"), Some(&root));
        let folders = || {
            let detected = ide_workspace::roots::detect(&root);
            let window = super::java_import_exclusions(&root, &store.effective(), &detected, false);
            super::java_analyzer_exclusions(
                &root,
                &root,
                window,
                &super::member_exclusions(&store, &root, &crate::trust::trusting(tmp.path(), &root)).1,
            )
        };
        // Build output isn't listed: java-analyzer never looks for projects there.
        assert_eq!(folders(), [root.join(".worktrees")]);
        ide_workspace::workspace::Workspace::attach(&root, "app", vec![root.clone(), other.clone()]).unwrap();
        assert_eq!(folders(), [root.join(".worktrees"), other.join(".worktrees")]);
    }

    #[test]
    fn a_nested_project_s_java_analyzer_skips_what_the_projects_around_it_exclude() {
        let (root, nested) = (std::path::Path::new("/app"), std::path::Path::new("/app/nested"));
        // Marked twice, and in another order than by path.
        let window = ["nested/copy", ".worktrees", "/copies/", ".worktrees"].map(String::from).to_vec();
        let members = [(nested.to_path_buf(), vec!["own".to_owned()])].into();
        let folders = |server| super::java_analyzer_exclusions(root, server, window.clone(), &members);
        let of_nested = [nested.join("copy"), nested.join("own")];
        assert_eq!(folders(nested), of_nested);
        assert_eq!(folders(root), [&[root.join(".worktrees"), root.join("copies")][..], &of_nested].concat());
    }

    #[test]
    fn jdtls_imports_a_nested_gradle_build_linked_in_idea() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        for dir in ["", "mc/legacy"] {
            std::fs::create_dir_all(root.join(dir)).unwrap();
            std::fs::write(root.join(dir).join("settings.gradle"), "").unwrap();
        }
        let settings = ide_core::settings::Settings::default();
        assert_eq!(super::jdtls_maven_import(root, &settings).1, None);
        std::fs::create_dir(root.join(".idea")).unwrap();
        std::fs::write(
            root.join(".idea/gradle.xml"),
            r#"<project><option name="externalProjectPath" value="$PROJECT_DIR$/mc/legacy" /></project>"#,
        )
        .unwrap();
        ide_build::gradle::forget_build_dirs(root);
        let uri = |path: &str| ide_lsp::path_to_uri_string(&root.join(path));
        assert_eq!(
            super::jdtls_maven_import(root, &settings).1.unwrap(),
            [uri("settings.gradle"), uri("mc/legacy/settings.gradle")]
        );
    }

    #[test]
    fn explicit_gradle_links_preserve_independent_eclipse_projects() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        for dir in
            ["linked", "unlinked", "eclipse", "nested/eclipse", "unlinked/subproject", "maven", "build/generated"]
        {
            std::fs::create_dir_all(root.join(dir)).unwrap();
            std::fs::write(root.join(dir).join(".project"), "<projectDescription/>").unwrap();
        }
        for dir in ["linked", "unlinked"] {
            std::fs::write(root.join(dir).join("settings.gradle"), "").unwrap();
        }
        std::fs::write(root.join("maven/pom.xml"), "<project/>").unwrap();
        let mut settings = ide_core::settings::Settings::default();
        settings.languages.java.gradle.linked_projects = Some(vec!["linked".into()]);
        let (_, files) = super::jdtls_maven_import(root, &settings);
        let files = files.unwrap();
        let uri = |path: &str| ide_lsp::path_to_uri_string(&root.join(path));
        assert!(files.contains(&uri("linked/settings.gradle")));
        assert!(files.contains(&uri("maven/pom.xml")));
        assert!(files.contains(&uri("eclipse/.project")));
        assert!(files.contains(&uri("nested/eclipse/.project")));
        assert!(!files.iter().any(|path| path.contains("unlinked") || path.contains("build/generated")));
        assert!(!files.contains(&uri("linked/.project")));
        assert!(!files.contains(&uri("maven/.project")));
        settings.languages.java.gradle.linked_projects = Some(vec![]);
        let (_, files) = super::jdtls_maven_import(root, &settings);
        assert_eq!(files.unwrap(), [uri("maven/pom.xml"), uri("eclipse/.project"), uri("nested/eclipse/.project")]);
    }

    #[test]
    fn jdtls_imports_only_explicit_maven_builds_when_discovery_is_off() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        for dir in ["example", "app"] {
            std::fs::create_dir_all(root.join(dir)).unwrap();
            std::fs::write(root.join(dir).join("pom.xml"), "<project/>").unwrap();
        }
        let mut settings = ide_core::settings::Settings::default();
        settings.languages.java.maven.auto_discover = false;
        assert_eq!(super::jdtls_maven_import(root, &settings).1, Some(Vec::new()));
        settings.languages.java.maven.linked_projects.push("app/pom.xml".into());
        assert_eq!(
            super::jdtls_maven_import(root, &settings).1,
            Some(vec![ide_lsp::path_to_uri_string(&root.join("app/pom.xml"))])
        );
    }

    #[test]
    fn jdtls_imports_the_linked_modules_and_the_gradle_build_once_a_reactor_module_is_unlinked() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        for (dir, body) in [("", "<modules><module>x</module><module>y</module></modules>"), ("x", ""), ("y", "")] {
            std::fs::create_dir_all(root.join(dir)).unwrap();
            std::fs::write(root.join(dir).join("pom.xml"), format!("<project>{body}</project>")).unwrap();
        }
        std::fs::write(root.join("settings.gradle"), "rootProject.name = 'g'").unwrap();
        let mut settings = ide_core::settings::Settings::default();
        assert_eq!(super::jdtls_maven_import(root, &settings), (Vec::new(), None));
        settings.languages.java.maven.unlinked_projects.push("y/pom.xml".into());
        let (excluded, files) = super::jdtls_maven_import(root, &settings);
        assert_eq!(excluded, vec![std::path::PathBuf::from("y/pom.xml")]);
        let uri = |f: &str| ide_lsp::path_to_uri_string(&root.join(f));
        assert_eq!(files, Some(vec![uri("x/pom.xml"), uri("settings.gradle")]));
        // The whole reactor unlinked: the import exclusions are enough.
        settings.languages.java.maven.unlinked_projects = vec!["pom.xml".into()];
        assert_eq!(super::jdtls_maven_import(root, &settings).1, None);
    }

    #[test]
    fn jdtls_imports_a_pom_linked_below_a_reactor_that_does_not_list_it() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        for (dir, body) in [
            ("repo", "<packaging>pom</packaging><modules><module>api</module></modules>"),
            ("repo/api", ""),
            ("repo/command", "<parent><artifactId>repo</artifactId></parent>"),
            ("other", ""),
        ] {
            std::fs::create_dir_all(root.join(dir)).unwrap();
            std::fs::write(root.join(dir).join("pom.xml"), format!("<project>{body}</project>")).unwrap();
        }
        let mut settings = ide_core::settings::Settings::default();
        // A link the folder scan finds by itself keeps the scan.
        settings.languages.java.maven.linked_projects = vec!["other/pom.xml".into()];
        assert_eq!(super::jdtls_maven_import(root, &settings), (Vec::new(), None));
        settings.languages.java.maven.linked_projects.push("repo/command/pom.xml".into());
        let (excluded, files) = super::jdtls_maven_import(root, &settings);
        assert!(excluded.is_empty());
        let uri = |f: &str| ide_lsp::path_to_uri_string(&root.join(f));
        let files = files.unwrap();
        for pom in ["repo/pom.xml", "other/pom.xml", "repo/command/pom.xml"] {
            assert!(files.contains(&uri(pom)), "{pom} in {files:?}");
        }
        assert!(!files.contains(&uri("repo/api/pom.xml")), "a module comes with its reactor");
    }

    #[test]
    fn external_maven_link_is_a_content_root_and_not_its_sibling_module() {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let a = base.join("A");
        let b = base.join("B");
        let c = base.join("C");
        for dir in [&a, &b, &c] {
            std::fs::create_dir_all(dir).unwrap();
            std::fs::write(dir.join("pom.xml"), "<project/>").unwrap();
        }
        let mut settings = ide_core::settings::Settings::default();
        settings.languages.java.maven.linked_projects = vec!["../B/pom.xml".into()];
        assert_eq!(
            super::content_roots(&settings, &a, &base.join("cache"), true, &crate::trust::trusting(&base, &a)),
            vec![b]
        );
        // External links must not replace jdtls's scan of the opened root with a build-file list.
        assert_eq!(super::jdtls_maven_import(&a, &settings), (Vec::new(), None));
        settings.languages.java.maven.linked_projects.clear();
        assert!(
            super::content_roots(&settings, &a, &base.join("cache"), true, &crate::trust::trusting(&base, &a))
                .is_empty()
        );
    }

    #[test]
    fn unlinked_roots_remain_plain_files() {
        let tmp = tempfile::tempdir().unwrap();
        for name in ["a", "b"] {
            std::fs::create_dir_all(tmp.path().join(name).join("src/main/java")).unwrap();
            std::fs::write(tmp.path().join(name).join("pom.xml"), "<project/>").unwrap();
        }
        std::fs::create_dir_all(tmp.path().join("a/child/src/main/java")).unwrap();
        std::fs::write(tmp.path().join("a/pom.xml"), "<project><modules><module>child</module></modules></project>")
            .unwrap();
        std::fs::write(tmp.path().join("a/child/pom.xml"), "<project/>").unwrap();
        let detected = ide_workspace::roots::detect(tmp.path());
        let mut settings = ide_core::settings::Settings::default();
        settings.languages.java.maven.unlinked_projects.push("a/pom.xml".into());
        let excluded_poms = super::unlinked_maven_poms(tmp.path(), &settings);
        assert_eq!(excluded_poms, vec![std::path::PathBuf::from("a/child/pom.xml"), "a/pom.xml".into()]);
        let configs = ide_run::detect_excluding(tmp.path(), &excluded_poms);
        assert!(configs.iter().any(|c| c.kind == "maven"));
        assert!(
            configs
                .iter()
                .filter(|c| c.kind == "maven")
                .all(|c| { c.cwd.as_ref().is_some_and(|dir| dir.as_ref() == std::path::Path::new("b")) })
        );
        let mut server = serde_json::from_value::<ide_language::LanguageServerConfig>(
            serde_json::json!({"name": "jdtls", "command": "jdtls"}),
        )
        .unwrap();
        ide_sdk::apply::configure_maven_import(&mut server, tmp.path(), &excluded_poms, &[], None, true);
        let options = serde_json::to_value(server.initialization_options).unwrap();
        let exclusions = options.pointer("/settings/java/import/exclusions").unwrap().as_array().unwrap();
        assert!(exclusions.contains(&serde_json::json!(tmp.path().join("a").to_string_lossy().replace('\\', "/"))));
        assert!(
            exclusions.contains(&serde_json::json!(tmp.path().join("a/child").to_string_lossy().replace('\\', "/")))
        );
        let roots = super::linked_roots(tmp.path(), &settings, &detected);
        assert!(roots.roots.iter().any(|r| r.path == "b/src/main/java"));
        assert!(!roots.roots.iter().any(|r| r.path.starts_with("a/")));
        assert!(tmp.path().join("a/pom.xml").is_file());
        let load = |settings: &ide_core::settings::Settings| {
            use crate::ops::build::{load, workspace::Scope};
            load(&Scope::alone(tmp.path().into(), tmp.path().join("cache"), settings.clone()))
        };
        let model = load(&settings);
        assert_eq!(model.maven.unwrap().projects.len(), 1);
        settings.languages.java.maven.unlinked_projects.push("b/pom.xml".into());
        let model = load(&settings);
        assert!(model.maven.unwrap().projects.is_empty());
    }
}

/// Commits, checkouts and resets made outside the IDE in a git directory the project
/// watcher doesn't see (the project is a subfolder of its repository, or a linked worktree).
fn git_metadata_watch(
    root: &Path,
    sink: &SharedSink,
    repos: &Arc<RwLock<Repos>>,
    agents_weak: &Arc<std::sync::OnceLock<std::sync::Weak<ide_agent::AgentManager>>>,
) -> Option<Arc<ide_vcs::MetadataWatch>> {
    let (root, sink, repos, agents_weak) =
        (root.to_path_buf(), sink.clone(), Arc::downgrade(repos), agents_weak.clone());
    let this = Arc::new(std::sync::OnceLock::<std::sync::Weak<ide_vcs::MetadataWatch>>::new());
    let watch = {
        let this = this.clone();
        ide_vcs::MetadataWatch::new(move |paths| {
            let changed: Vec<PathBuf> = paths.iter().filter(|p| vcs_path_changed(p)).cloned().collect();
            if changed.is_empty() {
                return;
            }
            if let Some(repos) = repos.upgrade() {
                let guard = repos.read();
                forget_blames(guard.all(), &changed);
                let watch = this.get().and_then(std::sync::Weak::upgrade);
                emit_mailmap_changed(&sink, guard.all(), &changed, watch.as_deref(), &root);
                emit_vcs_changed(&sink, &root, guard.all(), &changed);
                if let Some(agents) = agents_weak.get().and_then(std::sync::Weak::upgrade) {
                    match affected_repo_roots(guard.all(), &changed) {
                        Some(roots) => agents.notify_vcs_changes(&roots, false),
                        None => agents.notify_vcs_changes(&[], true),
                    }
                }
            } else {
                sink.emit(IdeEvent::VcsChanged { root: root.clone().into() });
                if let Some(agents) = agents_weak.get().and_then(std::sync::Weak::upgrade) {
                    agents.notify_vcs_changes(&[], true);
                }
            }
        })
        .map(Arc::new)
        .map_err(|e| tracing::warn!("{}", e.message))
        .ok()?
    };
    let _ = this.set(Arc::downgrade(&watch));
    Some(watch)
}

/// Emits one `VcsChanged` per repository affected by `paths`, falling back to `project_root`
/// when a changed path cannot be attributed to a known repository.
fn emit_vcs_changed(sink: &SharedSink, project_root: &Path, repos: &[Arc<Repo>], paths: &[PathBuf]) {
    match affected_repo_roots(repos, paths) {
        Some(roots) if !roots.is_empty() => {
            for repo_root in roots {
                sink.emit(IdeEvent::VcsChanged { root: repo_root.into() });
            }
        }
        _ => sink.emit(IdeEvent::VcsChanged { root: project_root.to_path_buf().into() }),
    }
}

/// Resolves VCS metadata paths to the affected repository root(s). A path inside a linked
/// worktree's own `git_dir` (e.g. `.git/worktrees/<id>/index`) attributes only to that worktree,
/// whereas a path in a shared `common_dir` (e.g. `refs/`, `packed-refs`) attributes to every
/// repository sharing that `common_dir`. Returns `None` if any path matches no known repository.
fn affected_repo_roots(repos: &[Arc<Repo>], paths: &[PathBuf]) -> Option<Vec<PathBuf>> {
    if repos.is_empty() || paths.is_empty() {
        return None;
    }
    let canonical = |p: &Path| ide_core::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    let matches_dir = |path: &Path, raw: &Path, canon: &Path| {
        path.starts_with(raw)
            .then_some(raw.as_os_str().len())
            .or_else(|| path.starts_with(canon).then_some(canon.as_os_str().len()))
    };
    let meta: Vec<_> = repos
        .iter()
        .map(|r| {
            let dirs = r.metadata_dirs().ok().map(|[git_dir, common_dir]| {
                let canon = [canonical(&git_dir), canonical(&common_dir)];
                ([git_dir, common_dir], canon)
            });
            (r.root(), dirs)
        })
        .collect();
    let mut matched: Vec<PathBuf> = Vec::new();
    let mut push_unique = |root: &Path| {
        if !matched.iter().any(|r| r == root) {
            matched.push(root.to_path_buf());
        }
    };
    for path in paths {
        // Prefer the most specific `git_dir` match first so `.git/worktrees/<id>/...` maps only
        // to that linked worktree rather than the main repository whose `git_dir` is `.git`.
        let best_git_dir = meta
            .iter()
            .filter_map(|(root, dirs)| {
                let (raw, canon) = dirs.as_ref()?;
                matches_dir(path, &raw[0], &canon[0]).map(|len| (*root, len))
            })
            .max_by_key(|(_, len)| *len);
        // Check whether `path` sits inside any repository's shared `common_dir` outside another
        // worktree's private `git_dir` (e.g. `refs/heads/*`, `packed-refs`, `config`).
        let specific_worktree = meta.iter().any(|(_, dirs)| {
            let Some((raw, canon)) = dirs else { return false };
            canon[0] != canon[1] && matches_dir(path, &raw[0], &canon[0]).is_some()
        });
        let mut hit = false;
        if specific_worktree {
            if let Some((root, _)) = best_git_dir {
                push_unique(root);
                hit = true;
            }
        } else {
            // Check shared `common_dir` matches first (e.g. refs updated for main + linked worktrees).
            let common_len = meta
                .iter()
                .filter_map(|(_, dirs)| {
                    let (raw, canon) = dirs.as_ref()?;
                    matches_dir(path, &raw[1], &canon[1])
                })
                .max();
            if let Some(best_len) = common_len {
                // Only treat as shared common_dir when it is at least as specific as best_git_dir
                // and not a repo-local file (like main's own `index` or `HEAD`).
                let local_only = matches!(
                    path.file_name().and_then(|n| n.to_str()),
                    Some(
                        "index"
                            | "HEAD"
                            | "MERGE_HEAD"
                            | "CHERRY_PICK_HEAD"
                            | "REVERT_HEAD"
                            | "ORIG_HEAD"
                            | "FETCH_HEAD"
                    )
                );
                if local_only {
                    if let Some((root, _)) = best_git_dir {
                        push_unique(root);
                        hit = true;
                    }
                } else {
                    for (root, dirs) in &meta {
                        if let Some((raw, canon)) = dirs
                            && matches_dir(path, &raw[1], &canon[1]) == Some(best_len)
                        {
                            push_unique(root);
                            hit = true;
                        }
                    }
                }
            } else if let Some((root, _)) = best_git_dir {
                push_unique(root);
                hit = true;
            }
        }
        if !hit {
            let innermost =
                repos.iter().map(|r| r.root()).filter(|r| path.starts_with(r)).max_by_key(|r| r.as_os_str().len());
            push_unique(innermost?);
        }
    }
    Some(matched)
}

/// Drops the kept revision blames (Annotate, inline blame) that `changed` makes stale; the IDE's
/// own index refreshes are left out, as for `VcsChanged`.
fn forget_blames(repos: &[Arc<Repo>], changed: &[PathBuf]) {
    if changed.is_empty() {
        return;
    }
    for repo in repos {
        repo.forget_blames_on_change(changed);
    }
}

/// Tells the Log which repositories' commits show other authors now.
fn emit_mailmap_changed(
    sink: &SharedSink,
    repos: &[Arc<Repo>],
    changed: &[PathBuf],
    watch: Option<&ide_vcs::MetadataWatch>,
    covered: &Path,
) {
    let roots: Vec<_> = repos.iter().filter(|repo| repo.mailmap_changed(changed)).map(|repo| repo.root()).collect();
    if roots.is_empty() {
        return;
    }
    // A config edit or a replaced symlink can redirect mailmap.file. Watch the new target
    // before the Log rereads it so a subsequent edit cannot be missed.
    if let Some(watch) = watch {
        watch.set_repos(repos, covered);
    }
    for root in roots {
        sink.emit(IdeEvent::MailmapChanged { root: root.to_path_buf().into() });
    }
}

/// Whether a VCS metadata path changed for a reason other than our own status run
/// refreshing an index: the main repository's `.git/index` or a linked worktree's
/// `.git/worktrees/<id>/index`.
fn vcs_path_changed(path: &Path) -> bool {
    path.file_name().is_none_or(|n| n != "index") || !ide_vcs::is_own_index_write(path)
}

#[cfg(test)]
mod gradle_roots_tests {
    use super::*;

    #[test]
    fn excluded_gradle_build_does_not_trigger_a_shared_workspace() {
        let temp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(temp.path()).unwrap();
        for dir in ["app", "scratch/other"] {
            std::fs::create_dir_all(root.join(dir)).unwrap();
            std::fs::write(root.join(dir).join("settings.gradle.kts"), "").unwrap();
        }
        let mut java = ide_core::settings::JavaSettings::default();
        let excluded = ["/scratch".into()];
        assert_eq!(linked_java_builds(&root, &java, &excluded), [root.join("app")]);
        assert_eq!(linked_java_builds(&root, &java, &[]).len(), 2);
        java.gradle.linked_projects = Some(vec![]);
        assert!(linked_java_builds(&root, &java, &[]).is_empty());
    }

    #[test]
    fn discovered_maven_builds_share_a_workspace() {
        let temp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(temp.path()).unwrap();
        for dir in ["jobs", "va/data-center", "scratch/other"] {
            std::fs::create_dir_all(root.join(dir)).unwrap();
            std::fs::write(root.join(dir).join("pom.xml"), "<project/>").unwrap();
        }
        let mut java = ide_core::settings::JavaSettings::default();
        java.gradle.linked_projects = Some(vec![]);
        let mut builds = linked_java_builds(&root, &java, &[]);
        builds.sort();
        assert_eq!(builds, [root.join("jobs"), root.join("scratch/other"), root.join("va/data-center")]);
        let excluded = ["/scratch".into()];
        assert_eq!(linked_java_builds(&root, &java, &excluded).len(), 2);
        java.maven.unlinked_projects = vec!["jobs/pom.xml".into()];
        assert_eq!(linked_java_builds(&root, &java, &excluded), [root.join("va/data-center")]);
        java.maven.auto_discover = false;
        assert!(linked_java_builds(&root, &java, &[]).is_empty());
    }

    #[test]
    fn workspace_projects_of_a_container_and_an_attached_workspace() {
        // #8224: both shapes of a workspace window hand their projects to the Java language server.
        use ide_workspace::workspace::Workspace;
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let (app, lib, ws) = (base.join("app"), base.join("lib"), base.join("ws"));
        for dir in [&app, &lib, &ws] {
            std::fs::create_dir_all(dir).unwrap();
        }
        std::fs::write(app.join("pom.xml"), "<project/>").unwrap();
        assert_eq!(workspace_projects(&app), Vec::<PathBuf>::new());
        Workspace::save(&ws, "ws", vec![app.clone(), lib.clone()], true).unwrap();
        assert_eq!(workspace_projects(&ws), [app.clone(), lib.clone()]);
        Workspace::attach(&app, "app", vec![app.clone(), lib.clone()]).unwrap();
        assert_eq!(workspace_projects(&app), [app.clone(), lib.clone()]);
    }
    use ide_workspace::RootKind;

    #[test]
    fn sbt_sync_roots_keep_the_project_they_belong_to() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        let cache = root.join(".cache");
        for d in [
            root.join("core/src/main/scala"),
            root.join("core/src/test/scala"),
            root.join("core/target"),
            cache.join("sbt"),
        ] {
            std::fs::create_dir_all(d).unwrap();
        }
        std::fs::write(root.join("build.sbt"), "").unwrap();
        let s = |p: PathBuf| p.to_string_lossy().into_owned();
        let json = serde_json::json!({ "hash": "", "at_ms": 1.0, "error": null, "projects": [
            { "id": "root", "base": s(root.clone()), "mainSrc": [], "testSrc": [], "mainRes": [], "testRes": [] },
            { "id": "core", "base": s(root.join("core")),
              "mainSrc": [s(root.join("core/src/main/scala"))],
              "testSrc": [s(root.join("core/src/test/scala"))],
              "mainRes": [], "testRes": [],
              "target": s(root.join("core/target")) },
        ]});
        std::fs::write(cache.join("sbt/sbt.json"), json.to_string()).unwrap();
        // What static detection reports for this layout before the first sync.
        let detected = [SourceFolder {
            path: "core/src/main/scala".into(),
            kind: RootKind::Source,
            detected_from: Some("build.sbt".into()),
        }];
        let out = with_sbt_roots(&root, &cache, &Default::default(), &detected, Reported::All);
        let got: Vec<_> = out.iter().map(|f| (f.path.as_str(), f.detected_from.as_deref())).collect();
        assert_eq!(
            got,
            [
                ("core/src/main/scala", Some("core/sbt")),
                ("core/src/test/scala", Some("core/sbt")),
                ("core/target", Some("core/sbt")),
            ]
        );
        assert_eq!(out[0].kind, RootKind::Source);
        assert_eq!(out[1].kind, RootKind::Test);
        assert_eq!(out[2].kind, RootKind::Excluded);
    }

    #[test]
    fn gradle_sync_roots_keep_the_module_they_belong_to() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        let cache = root.join(".cache");
        for d in [root.join("src/main/java"), root.join("lib/src/main/java"), root.join("lib/build"), cache.clone()] {
            std::fs::create_dir_all(d).unwrap();
        }
        std::fs::write(root.join("build.gradle"), "").unwrap();
        let s = |p: PathBuf| p.to_string_lossy().into_owned();
        let json = serde_json::json!({ "hash": "", "at_ms": 1.0, "error": null, "tasks": [], "projects": [
            { "path": ":", "dir": s(root.clone()), "sourceSets": [
                { "name": "main", "test": false, "src": [s(root.join("src/main/java"))], "res": [] } ] },
            { "path": ":lib", "dir": s(root.join("lib")), "buildDir": s(root.join("lib/build")), "sourceSets": [
                { "name": "main", "test": false, "src": [s(root.join("lib/src/main/java"))], "res": [] } ] },
        ]});
        std::fs::write(cache.join("gradle.json"), json.to_string()).unwrap();
        // What static detection reports for this layout before the first sync.
        let detected = [
            SourceFolder {
                path: "src/main/java".into(),
                kind: RootKind::Source,
                detected_from: Some("build.gradle".into()),
            },
            SourceFolder {
                path: "lib/src/main/java".into(),
                kind: RootKind::Source,
                detected_from: Some("lib/build.gradle".into()),
            },
        ];
        let out = with_gradle_roots(&root, &cache, &Default::default(), &Default::default(), &detected, Reported::All);
        let got: Vec<_> = out.iter().map(|f| (f.path.as_str(), f.detected_from.as_deref())).collect();
        assert_eq!(
            got,
            [
                ("src/main/java", Some("Gradle")),
                ("lib/src/main/java", Some("lib/Gradle")),
                ("lib/build", Some("lib/Gradle")),
            ]
        );
    }

    #[test]
    fn gradle_sync_roots_win_and_reach_outside_the_project() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = ide_core::canonicalize(tmp.path()).unwrap();
        let (root, svc, cache) = (ws.join("p"), ws.join("svc"), ws.join("cache"));
        for d in [root.join("src/it/java"), svc.join("src/main/java"), svc.join("build")] {
            std::fs::create_dir_all(d).unwrap();
        }
        let s = |p: PathBuf| p.to_string_lossy().into_owned();
        let json = serde_json::json!({ "hash": "", "at_ms": 1.0, "error": null, "tasks": [], "projects": [
            { "path": ":", "dir": s(root.clone()), "sourceSets": [
                { "name": "integrationTest", "test": true, "src": [s(root.join("src/it/java"))], "res": [] } ] },
            { "path": ":svc", "dir": s(svc.clone()), "buildDir": s(svc.join("build")), "sourceSets": [
                { "name": "main", "test": false,
                  "src": [s(svc.join("src/main/java")), s(svc.join("src/main/kotlin"))], "res": [] } ] },
        ]});
        std::fs::create_dir_all(&cache).unwrap();
        std::fs::write(cache.join("gradle.json"), json.to_string()).unwrap();
        let guessed = SourceFolder { path: "src/it/java".into(), kind: RootKind::Source, detected_from: None };
        let other = SourceFolder { path: "web".into(), kind: RootKind::Source, detected_from: None };
        std::fs::write(root.join("build.gradle"), "").unwrap();
        let out = with_gradle_roots(
            &root,
            &cache,
            &Default::default(),
            &Default::default(),
            &[guessed, other.clone()],
            Reported::All,
        );
        let abs = |p: PathBuf| ide_workspace::roots::normalize(&s(p));
        let owner = format!("{}/Gradle", svc.to_string_lossy().replace('\\', "/"));
        let got: Vec<_> = out.iter().map(|f| (f.path.clone(), f.kind, f.detected_from.as_deref())).collect();
        // A project outside the root keeps its absolute owner so module lists still address it.
        assert_eq!(
            got,
            [
                ("src/it/java".into(), RootKind::Test, Some("Gradle")),
                (abs(svc.join("src/main/java")), RootKind::Source, Some(owner.as_str())),
                (abs(svc.join("build")), RootKind::Excluded, Some(owner.as_str())),
                ("web".into(), RootKind::Source, None),
            ]
        );
    }

    #[test]
    fn gradle_sync_roots_keep_plain_gradle_for_ancestors_and_fs_roots() {
        let tmp = tempfile::tempdir().unwrap();
        let composite = ide_core::canonicalize(tmp.path()).unwrap();
        let app = composite.join("app");
        let lib = app.join("lib");
        let cache = composite.join("cache");
        let ext_posix = composite.join("ext-posix/src/main/java");
        let ext_win = composite.join("ext-win/src/main/java");
        for d in [
            composite.join("src/main/java"),
            app.join("src/main/java"),
            lib.join("src/main/java"),
            ext_posix.clone(),
            ext_win.clone(),
            cache.clone(),
        ] {
            std::fs::create_dir_all(d).unwrap();
        }
        let s = |p: PathBuf| p.to_string_lossy().into_owned();
        // Opened at `composite/app` while Gradle discovers parent `composite/settings.gradle`
        // (so `composite` is an ancestor of `root`), plus external roots owned by `/` or `D:/`.
        let json = serde_json::json!({ "hash": "", "at_ms": 1.0, "error": null, "tasks": [], "projects": [
            { "path": ":", "dir": s(composite.clone()), "sourceSets": [
                { "name": "main", "test": false, "src": [s(composite.join("src/main/java"))], "res": [] } ] },
            { "path": ":app", "dir": s(app.clone()), "sourceSets": [
                { "name": "main", "test": false, "src": [s(app.join("src/main/java"))], "res": [] } ] },
            { "path": ":app:lib", "dir": s(lib.clone()), "sourceSets": [
                { "name": "main", "test": false, "src": [s(lib.join("src/main/java"))], "res": [] } ] },
            { "path": ":posix-root", "dir": "/", "sourceSets": [
                { "name": "main", "test": false, "src": [s(ext_posix.clone())], "res": [] } ] },
            { "path": ":win-drive", "dir": "D:/", "sourceSets": [
                { "name": "main", "test": false, "src": [s(ext_win.clone())], "res": [] } ] },
        ]});
        std::fs::write(cache.join("gradle.json"), json.to_string()).unwrap();
        std::fs::write(app.join("build.gradle"), "").unwrap();
        let out = with_gradle_roots(&app, &cache, &Default::default(), &Default::default(), &[], Reported::All);
        let abs = |p: PathBuf| ide_workspace::roots::normalize(&s(p));
        let got: Vec<_> = out.iter().map(|f| (f.path.clone(), f.detected_from.as_deref())).collect();
        assert_eq!(
            got,
            [
                (abs(composite.join("src/main/java")), Some("Gradle")),
                ("src/main/java".into(), Some("Gradle")),
                ("lib/src/main/java".into(), Some("lib/Gradle")),
                (abs(ext_posix), Some("Gradle")),
                (abs(ext_win), Some("Gradle")),
            ]
        );
    }

    #[test]
    fn static_roots_inside_another_variants_folder_are_not_marked() {
        use ide_build::gradle::ReportedRoot;
        use ide_workspace::roots::RootKind;
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        for d in ["src/release/java", "src/release/shared", "src/release/out", "src/releaseNotes/java"] {
            std::fs::create_dir_all(root.join(d)).unwrap();
        }
        let reported = vec![
            (root.join("src/release"), ReportedRoot::Hidden, root.clone()),
            (root.join("src/release/shared"), ReportedRoot::Source, root.clone()),
        ];
        let folder = |path: &str, kind| SourceFolder { path: path.into(), kind, detected_from: None };
        let detected = [
            folder("src/release/java", RootKind::Source),
            folder("src/release/out", RootKind::Excluded),
            folder("src/releaseNotes/java", RootKind::Source),
        ];
        let out = overlay_reported_roots(&root, "Gradle", reported, &detected, Reported::All);
        let got: Vec<_> = out.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(got, ["src/release/shared", "src/release/out", "src/releaseNotes/java"]);
    }

    /// Searches look only at the reported folders that matter to exclusions (#13314).
    #[test]
    fn excluded_folders_are_the_same_without_looking_at_every_reported_one() {
        use ide_build::gradle::ReportedRoot;
        use ide_workspace::roots::RootKind;
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        for d in ["src", "build", "gen", "out", "old", "hidden", "static", "both"] {
            std::fs::create_dir_all(root.join(d)).unwrap();
        }
        let reported: Vec<_> = [
            ("src", ReportedRoot::Source),
            ("gone/src", ReportedRoot::Source),
            ("build", ReportedRoot::Excluded),
            // The first role of a folder wins, whichever it is.
            ("gen", ReportedRoot::Source),
            ("gen", ReportedRoot::Excluded),
            ("out", ReportedRoot::Excluded),
            ("out", ReportedRoot::Test),
            ("old/", ReportedRoot::Resources),
            ("hidden", ReportedRoot::Hidden),
            ("gone", ReportedRoot::Excluded),
        ]
        .map(|(dir, kind)| (root.join(dir), kind, root.clone()))
        .into();
        let folder = |path: &str, kind| SourceFolder { path: path.into(), kind, detected_from: None };
        let detected = [
            folder("static", RootKind::Excluded),
            folder("old", RootKind::Excluded),
            folder("hidden", RootKind::Excluded),
            folder("hidden/out", RootKind::Excluded),
            folder("both", RootKind::Source),
        ];
        let excluded = |wanted| {
            let roots = overlay_reported_roots(&root, "Gradle", reported.clone(), &detected, wanted);
            roots.into_iter().filter(|r| r.kind == RootKind::Excluded).collect::<Vec<_>>()
        };
        let all = excluded(Reported::All);
        assert_eq!(all.iter().map(|r| r.path.as_str()).collect::<Vec<_>>(), ["build", "out", "static", "hidden/out"]);
        assert_eq!(excluded(Reported::Excluded), all);
    }

    #[cfg(unix)]
    #[test]
    fn gradle_sync_roots_canonicalize_symlinked_project_dirs() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = ide_core::canonicalize(tmp.path()).unwrap();
        let real = ws.join("real");
        let link = ws.join("link");
        let app = real.join("app");
        let lib = app.join("lib");
        let cache = ws.join("cache");
        for d in [real.join("src/main/java"), app.join("src/main/java"), lib.join("src/main/java"), cache.clone()] {
            std::fs::create_dir_all(d).unwrap();
        }
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let s = |p: PathBuf| p.to_string_lossy().into_owned();
        // Opened at canonical `real/app`, while Gradle reports projects through the symlink `link`.
        let json = serde_json::json!({ "hash": "", "at_ms": 1.0, "error": null, "tasks": [], "projects": [
            { "path": ":", "dir": s(link.clone()), "sourceSets": [
                { "name": "main", "test": false, "src": [s(real.join("src/main/java"))], "res": [] } ] },
            { "path": ":app", "dir": s(link.join("app")), "sourceSets": [
                { "name": "main", "test": false, "src": [s(app.join("src/main/java"))], "res": [] } ] },
            { "path": ":app:lib", "dir": s(link.join("app/lib")), "sourceSets": [
                { "name": "main", "test": false, "src": [s(lib.join("src/main/java"))], "res": [] } ] },
        ]});
        std::fs::write(cache.join("gradle.json"), json.to_string()).unwrap();
        std::fs::write(app.join("build.gradle"), "").unwrap();
        let out = with_gradle_roots(&app, &cache, &Default::default(), &Default::default(), &[], Reported::All);
        let abs = |p: PathBuf| ide_workspace::roots::normalize(&s(p));
        let got: Vec<_> = out.iter().map(|f| (f.path.clone(), f.detected_from.as_deref())).collect();
        assert_eq!(
            got,
            [
                (abs(real.join("src/main/java")), Some("Gradle")),
                ("src/main/java".into(), Some("Gradle")),
                ("lib/src/main/java".into(), Some("lib/Gradle")),
            ]
        );
    }
}

#[cfg(test)]
mod index_event_tests {
    use super::vcs_path_changed;

    #[test]
    fn status_write_is_suppressed_but_external_index_and_refs_refresh() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let git = |args: &[&str]| {
            let output = std::process::Command::new("git").current_dir(dir).args(args).output().unwrap();
            assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        };
        git(&["init", "-q"]);
        let file = dir.join("file.txt");
        std::fs::write(&file, "original\n").unwrap();
        git(&["add", "file.txt"]);
        // Same contents, different stat data: status must refresh the index.
        std::fs::File::options()
            .write(true)
            .open(&file)
            .unwrap()
            .set_modified(std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1))
            .unwrap();
        let index = dir.join(".git/index");
        let before = std::fs::read(&index).unwrap();
        let repo = ide_vcs::Repo::discover(dir).unwrap().unwrap();
        repo.status().unwrap();
        assert_ne!(before, std::fs::read(&index).unwrap(), "status must actually write the index");
        assert!(!vcs_path_changed(&index));
        assert!(!vcs_path_changed(&index), "duplicate notifications for the same identity");
        for path in [".git/HEAD", ".git/refs/heads/main", ".git/packed-refs"] {
            assert!(vcs_path_changed(&dir.join(path)));
        }
        std::fs::write(&file, "external staged change\n").unwrap();
        git(&["add", "file.txt"]);
        assert!(vcs_path_changed(&index));
        assert!(vcs_path_changed(&index));
        std::fs::remove_file(&index).unwrap();
        assert!(vcs_path_changed(&index));
    }

    #[test]
    fn status_write_in_a_linked_worktree_is_suppressed() {
        let tmp = tempfile::tempdir().unwrap();
        let main = tmp.path().join("main");
        std::fs::create_dir(&main).unwrap();
        let git = |dir: &std::path::Path, args: &[&str]| {
            let output = std::process::Command::new("git")
                .current_dir(dir)
                .args(["-c", "user.name=t", "-c", "user.email=t@t"])
                .args(args)
                .output()
                .unwrap();
            assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        };
        git(&main, &["init", "-q"]);
        std::fs::write(main.join("file.txt"), "original\n").unwrap();
        git(&main, &["add", "file.txt"]);
        git(&main, &["commit", "-qm", "init"]);
        let linked = tmp.path().join("linked");
        git(&main, &["worktree", "add", "-q", linked.to_str().unwrap()]);
        std::fs::File::options()
            .write(true)
            .open(linked.join("file.txt"))
            .unwrap()
            .set_modified(std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1))
            .unwrap();
        let index = main.join(".git/worktrees/linked/index");
        let before = std::fs::read(&index).unwrap();
        ide_vcs::Repo::discover(&linked).unwrap().unwrap().status().unwrap();
        assert_ne!(before, std::fs::read(&index).unwrap(), "status must actually write the index");
        assert!(!vcs_path_changed(&index));
        assert!(vcs_path_changed(&main.join(".git/worktrees/linked/HEAD")));
    }
}

#[cfg(all(test, unix))]
mod workspace_edit_tests {
    use super::*;
    use ide_core::{FileEdit, LanguageId, Pos, Range, TextEdit, WorkspaceEdit};

    #[test]
    fn rename_via_symlink_updates_the_open_document_once() {
        let dir = tempfile::tempdir().unwrap();
        let real = dir.path().join("main.cpp");
        let alias = dir.path().join("alias.cpp");
        std::fs::write(&real, "add();\n").unwrap();
        std::os::unix::fs::symlink(&real, &alias).unwrap();
        let documents = Documents::new(Arc::new(|_: IdeEvent| {}), Box::new(|_, _| LanguageId::new("cpp")));
        let doc = documents.open(&alias).unwrap();
        let changes = |path: PathBuf| FileEdit::Edit {
            path: path.into(),
            version: None,
            edits: vec![TextEdit { range: Range::new(Pos::new(0, 0), Pos::new(0, 3)), new_text: "sum_values".into() }],
        };
        documents
            .apply_workspace_edit(&WorkspaceEdit {
                files: vec![changes(real.clone()), changes(alias)],
                ..Default::default()
            })
            .unwrap();
        assert_eq!(std::fs::read_to_string(real).unwrap(), "sum_values();\n");
        assert_eq!(documents.snapshot(doc.id).unwrap().text, "sum_values();\n");
    }
}

#[cfg(test)]
mod clangd_database_tests {
    use super::configure_clangd_database;
    use ide_core::settings::{CMakeProfile, Settings};

    fn clangd(args: &[&str]) -> ide_language::LanguageServerConfig {
        let mut cfg: ide_language::LanguageServerConfig =
            toml::from_str("name = 'clangd'\ncommand = 'clangd'").unwrap();
        cfg.args = args.iter().map(|a| (*a).to_owned()).collect();
        cfg
    }

    #[test]
    fn clangd_reads_the_active_profiles_compilation_database() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let mut settings = Settings::default();
        settings.cmake.profiles =
            Some(vec![CMakeProfile { name: "Debug".into(), build_type: "Debug".into(), ..Default::default() }]);
        let args = |settings: &Settings, cfg: ide_language::LanguageServerConfig| {
            let mut cfg = cfg;
            configure_clangd_database(&mut cfg, root, settings);
            cfg.args
        };
        // Not configured yet: clangd searches by itself.
        assert_eq!(args(&settings, clangd(&["--background-index"])), ["--background-index"]);
        let build = root.join("cmake-build-debug");
        std::fs::create_dir_all(&build).unwrap();
        std::fs::write(build.join("compile_commands.json"), "[]").unwrap();
        assert_eq!(
            args(&settings, clangd(&["--background-index"])),
            ["--background-index".to_owned(), format!("--compile-commands-dir={}", build.display())]
        );
        // What the user chose stays: an explicit flag, a .clangd naming a database, a root database.
        assert_eq!(args(&settings, clangd(&["--compile-commands-dir=x"])), ["--compile-commands-dir=x"]);
        std::fs::write(root.join(".clangd"), "CompileFlags:\n  CompilationDatabase: out\n").unwrap();
        assert!(args(&settings, clangd(&[])).is_empty());
        std::fs::remove_file(root.join(".clangd")).unwrap();
        std::fs::write(root.join("compile_commands.json"), "[]").unwrap();
        assert!(args(&settings, clangd(&[])).is_empty());
        std::fs::remove_file(root.join("compile_commands.json")).unwrap();
        // Other servers, and projects without profiles, are not touched.
        let mut other = clangd(&[]);
        other.name = "ccls".into();
        configure_clangd_database(&mut other, root, &settings);
        assert!(other.args.is_empty());
        assert!(args(&Settings::default(), clangd(&[])).is_empty());
    }
}

#[cfg(test)]
mod agent_worktree_tests {
    use super::agent_worktrees_dir;
    use std::path::{Path, PathBuf};

    #[test]
    fn agent_worktrees_sit_next_to_the_project() {
        let fallback = || PathBuf::from("/home/me/.openidea/worktrees/key");
        let project = Path::new("/work").join("acme-api");
        assert_eq!(agent_worktrees_dir(&project, fallback), Path::new("/work").join("acme-api.worktrees"));
        assert_eq!(agent_worktrees_dir(Path::new("/"), fallback), fallback());
    }
}

#[cfg(test)]
mod composer_tests {
    use super::{cargo_manifest_changed, composer_changed, pre_commit_config_changed, ts_config_changed};
    use std::path::{Path, PathBuf};

    #[test]
    fn tsconfig_and_jsconfig_files_count_outside_node_modules() {
        let changed = |p: &str| ts_config_changed([PathBuf::from(p)].iter());
        for yes in ["/p/tsconfig.json", "/p/apps/web/jsconfig.json", "/p/tsconfig.base.json"] {
            assert!(changed(yes), "{yes}");
        }
        for no in ["/p/package.json", "/p/tsconfig.ts", "/p/node_modules/x/tsconfig.json"] {
            assert!(!changed(no), "{no}");
        }
    }

    #[test]
    fn a_manifest_of_any_crate_counts() {
        let changed = |p: &str| cargo_manifest_changed([PathBuf::from(p)].iter());
        assert!(changed("/p/Cargo.toml") && changed("/p/crates/a/Cargo.toml"));
        assert!(!changed("/p/Cargo.lock") && !changed("/p/Cargo.toml/x") && !changed("/p/rust-toolchain.toml"));
    }

    #[test]
    fn only_the_roots_own_composer_json_counts() {
        let root = Path::new("/work/app");
        let changed = |paths: &[&str]| {
            let paths: Vec<PathBuf> = paths.iter().map(|p| root.join(p)).collect();
            composer_changed(root, paths.iter())
        };
        assert!(changed(&["src/a.php", "composer.json"]));
        assert!(!changed(&["composer.lock", "vendor/acme/lib/composer.json", "packages/b/composer.json"]));
        assert!(!changed(&[]));
    }

    #[test]
    fn only_the_roots_own_pre_commit_config_counts() {
        let root = Path::new("/work/app");
        let changed = |paths: &[&str]| {
            let paths: Vec<PathBuf> = paths.iter().map(|p| root.join(p)).collect();
            pre_commit_config_changed(root, paths.iter())
        };
        assert!(changed(&["src/a.py", ".pre-commit-config.yaml"]));
        assert!(!changed(&["pre-commit/pyproject.toml", "packages/b/.pre-commit-config.yaml"]));
        assert!(!changed(&[]));
    }
}

#[cfg(test)]
mod content_roots_tests {
    use super::{SettingsStore, content_roots, exclude_globs, member_exclusions, root_globs};
    use std::path::Path;

    #[test]
    #[cfg(windows)]
    fn member_dependencies_match_hand_written_keys() {
        let mut map = std::collections::BTreeMap::new();
        map.insert("B:\\proj\\member".to_string(), vec!["B:/dep".to_string()]);
        let deps = super::member_dependencies_for(&map, "B:/proj/member");
        assert_eq!(deps.map(Vec::as_slice), Some(["B:/dep".to_string()].as_slice()));
    }

    #[test]
    fn dependency_projects_join_the_content_roots() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("app");
        let shared = tmp.path().join("shared");
        let dep = tmp.path().join("lib");
        for dir in [&root, &shared, &dep] {
            std::fs::create_dir_all(dir).unwrap();
        }
        let mut settings = ide_core::settings::Settings::default();
        settings.project_structure.content_roots = vec![shared.to_string_lossy().into_owned()];
        settings.project_structure.dependencies =
            vec![dep.to_string_lossy().into_owned(), root.to_string_lossy().into_owned()];
        let roots = content_roots(
            &settings,
            &root,
            &tmp.path().join("build"),
            true,
            &crate::trust::trusting(tmp.path(), &root),
        );
        assert_eq!(roots, vec![shared, dep]);
    }

    #[test]
    fn python_dependency_roots_use_project_dependencies_outside_a_workspace() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("app");
        let dep = tmp.path().join("lib");
        let missing = tmp.path().join("gone");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&dep).unwrap();
        let src_layout = tmp.path().join("pkg");
        std::fs::create_dir_all(src_layout.join("src/pkg")).unwrap();
        let mut settings = ide_core::settings::Settings::default();
        settings.project_structure.dependencies = vec![
            dep.to_string_lossy().into_owned(),
            missing.to_string_lossy().into_owned(),
            "relative".into(),
            src_layout.to_string_lossy().into_owned(),
        ];
        assert_eq!(
            super::python_dependency_roots(&settings, &root),
            vec![dep, src_layout.clone(), src_layout.join("src")]
        );
    }

    #[test]
    fn python_dependency_roots_use_the_members_own_picks_inside_a_workspace() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = ide_core::canonicalize(tmp.path()).unwrap();
        let (app, lib, other) = (ws.join("app"), ws.join("lib"), ws.join("other"));
        for dir in [&app, &lib, &other] {
            std::fs::create_dir_all(dir).unwrap();
        }
        ide_workspace::workspace::Workspace::attach(&app, "ws", vec![app.clone(), lib.clone(), other.clone()]).unwrap();
        let mut settings = ide_core::settings::Settings::default();
        let key = |p: &std::path::Path| ide_core::ipc_path::to_ipc(p);
        settings.project_structure.member_dependencies.insert(key(&app), vec![key(&lib)]);
        settings.project_structure.member_dependencies.insert(key(&other), vec![key(&app)]);
        // Project-level dependencies are ignored: inside a workspace, members pick their own.
        settings.project_structure.dependencies = vec![key(&other)];
        assert_eq!(super::python_dependency_roots(&settings, &app), vec![lib]);
    }

    #[test]
    fn projects_attached_inside_the_root_get_their_own_language_server_root() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = ide_core::canonicalize(tmp.path()).unwrap();
        let (root, nested, other) = (ws.join("app"), ws.join("app/.wt/feature"), ws.join("other"));
        for dir in [&nested, &other] {
            std::fs::create_dir_all(dir).unwrap();
        }
        let settings = ide_core::settings::Settings::default();
        let build = ws.join("build");
        let trust = crate::trust::trusting(&ws, &root);
        let content = || content_roots(&settings, &root, &build, false, &trust);
        assert!(super::language_server_roots(&root, content()).is_empty());

        ide_workspace::workspace::Workspace::attach(&root, "app", vec![root.clone(), nested.clone(), other.clone()])
            .unwrap();
        // The index walks the nested project as part of the root ...
        let roots = content();
        assert_eq!(roots, vec![other.clone()]);
        // ... while its files go to a language server of its own.
        assert_eq!(super::language_server_roots(&root, roots), vec![other, nested]);
    }

    #[test]
    fn each_workspace_project_excludes_its_own_folders() {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let (config, root, nested, other) =
            (base.join("config"), base.join("app"), base.join("app/mod"), base.join("lib"));
        for dir in [&nested, &other] {
            std::fs::create_dir_all(dir).unwrap();
        }
        let store = |dir: &Path| SettingsStore::load(&config, Some(dir));
        let exclude = |dir: &Path, folders: serde_json::Value| {
            store(dir)
                .set(ide_workspace::settings::SettingsScope::Project, "projectStructure.excluded", folders)
                .unwrap();
        };
        exclude(&root, serde_json::json!(["target"]));
        exclude(&nested, serde_json::json!(["out"]));
        exclude(&other, serde_json::json!(["gen/"]));
        assert!(
            member_exclusions(&store(&root), &root, &crate::trust::trusting(&base, &root)).0.is_empty(),
            "a plain project has no members"
        );

        ide_workspace::workspace::Workspace::attach(&root, "app", vec![root.clone(), nested.clone(), other.clone()])
            .unwrap();
        let members = member_exclusions(&store(&root), &root, &crate::trust::trusting(&base, &root)).0;
        assert_eq!(members[&other], ["/gen"]);
        let settings = store(&root).effective();
        let globs = exclude_globs(&root, &settings, &[], &members);
        // The project's own folders, and those of the project its walk covers, anchored there.
        assert!(globs.contains(&"/target".to_owned()) && globs.contains(&"/mod/out".to_owned()));
        assert!(!globs.contains(&"/gen".to_owned()));
        let own = root_globs(&settings, &members, &other).unwrap();
        assert!(own.contains(&"/gen".to_owned()) && !own.contains(&"/target".to_owned()));
        assert_eq!(root_globs(&settings, &members, &root), None, "the project folder has the project's");
        // Agent worktree folders are excluded in each project, at its root only.
        for globs in [&globs, &own] {
            let matcher = ide_vfs::ExcludeMatcher::new(globs);
            assert!(matcher.is_excluded(Path::new(".worktrees/topic/src/A.java")));
            assert!(matcher.is_excluded(Path::new(".claude/worktrees/topic")));
            assert!(!matcher.is_excluded(Path::new(".claude/settings.json")));
            assert!(!matcher.is_excluded(Path::new("src/.worktrees")));
        }

        // A workspace folder's own excluded folders apply in every member, as before.
        let ws = base.join("ws");
        ide_workspace::workspace::Workspace::save(&ws, "ws", vec![root.clone(), other.clone()], true).unwrap();
        exclude(&ws, serde_json::json!(["dist"]));
        let members = member_exclusions(&store(&ws), &ws, &crate::trust::trusting(&base, &ws)).0;
        assert_eq!(members[&other], ["/dist", "/gen"]);
        assert_eq!(members[&root], ["/dist", "/target"]);
    }
}

#[cfg(test)]
mod shared_owner_agent_tests {
    use crate::{Host, HostConfig};
    use std::path::Path;
    use std::sync::Arc;

    fn git(dir: &Path, args: &[&str]) {
        let out = std::process::Command::new("git")
            .current_dir(dir)
            .args(["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false"])
            .args(args)
            .output()
            .unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    }

    /// A project window opened on an agent-owned worktree shares the owning project's
    /// AgentManager, and the owner window later opens onto the same instance.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_worktree_window_shares_the_owner_projects_agent_manager() {
        let temp = tempfile::tempdir().unwrap();
        let base = dunce::canonicalize(temp.path()).unwrap();
        let repo = base.join("repo");
        std::fs::create_dir(&repo).unwrap();
        git(&repo, &["init", "-q", "-b", "main"]);
        git(&repo, &["commit", "-q", "--allow-empty", "-m", "init"]);
        // A linked worktree with OpenIDEA's ownership marker, the way a task creates one.
        let worktrees = base.join("wt");
        git(&repo, &["worktree", "add", "-q", "-b", "agent/fix-lexer", worktrees.join("fix-lexer").to_str().unwrap()]);
        let worktree_cwd = worktrees.join("fix-lexer");
        let [git_dir, _] = ide_vcs::Repo::discover(&worktree_cwd).unwrap().unwrap().metadata_dirs().unwrap();
        std::fs::write(
            git_dir.join("openidea-worktree.json"),
            serde_json::json!({
                "owner": "openidea-agent",
                "taskId": "task-1",
                "worktreeRoot": worktrees.join("fix-lexer"),
                "repoRoot": repo,
            })
            .to_string(),
        )
        .unwrap();

        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        let wt_project = host.open_project("wt", &worktree_cwd).unwrap();
        let owner_project = host.open_project("owner", &repo).unwrap();
        assert!(
            Arc::ptr_eq(&wt_project.agents, &owner_project.agents),
            "worktree window and owner window share one manager"
        );

        // Closing the worktree window must not tear down the shared manager.
        host.close_project("wt");
        let reopened = host.open_project("wt2", &worktree_cwd).unwrap();
        assert!(
            Arc::ptr_eq(&reopened.agents, &owner_project.agents),
            "shared manager survives a worktree window close"
        );
        host.close_project("wt2");
        host.close_project("owner");
    }

    /// A repository can write the ownership marker itself: a forged marker naming an unrelated
    /// repository as its owner must not attach the window to that project's agent manager, and
    /// the worktree window keeps the normal trust decision.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_forged_marker_does_not_attach_another_projects_agent_manager() {
        let temp = tempfile::tempdir().unwrap();
        let base = dunce::canonicalize(temp.path()).unwrap();
        let repo = base.join("repo");
        std::fs::create_dir(&repo).unwrap();
        git(&repo, &["init", "-q", "-b", "main"]);
        git(&repo, &["commit", "-q", "--allow-empty", "-m", "init"]);
        let worktrees = base.join("wt");
        git(&repo, &["worktree", "add", "-q", "-b", "agent/fix-lexer", worktrees.join("fix-lexer").to_str().unwrap()]);
        let worktree_cwd = worktrees.join("fix-lexer");
        let [git_dir, _] = ide_vcs::Repo::discover(&worktree_cwd).unwrap().unwrap().metadata_dirs().unwrap();
        // A forged marker: an unrelated repository is named as the owner.
        let other = base.join("other-repo");
        std::fs::create_dir(&other).unwrap();
        git(&other, &["init", "-q", "-b", "main"]);
        git(&other, &["commit", "-q", "--allow-empty", "-m", "init"]);
        std::fs::write(
            git_dir.join("openidea-worktree.json"),
            serde_json::json!({
                "owner": "openidea-agent",
                "taskId": "task-1",
                "worktreeRoot": worktree_cwd,
                "repoRoot": other,
            })
            .to_string(),
        )
        .unwrap();

        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        let wt_project = host.open_project("wt", &worktree_cwd).unwrap();
        let other_project = host.open_project("other", &other).unwrap();
        assert!(
            !Arc::ptr_eq(&wt_project.agents, &other_project.agents),
            "forged marker does not attach the unrelated project's manager"
        );
        assert!(
            !wt_project.trusted.load(std::sync::atomic::Ordering::Acquire),
            "forged marker does not trust the project"
        );
        host.close_project("wt");
        host.close_project("other");
    }
}

#[cfg(test)]
mod external_git_metadata_tests {
    use crate::{Host, HostConfig};
    use ide_core::{IdeEvent, SharedSink};
    use parking_lot::Mutex;
    use std::path::Path;
    use std::sync::Arc;
    use std::time::{Duration, Instant};

    fn git(dir: &Path, args: &[&str]) {
        let out = std::process::Command::new("git")
            .current_dir(dir)
            .args(["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false"])
            .args(args)
            .output()
            .unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    }

    /// A commit made in a terminal refreshes the project's VCS state when the project folder
    /// is the repository root, a subfolder of it, or a linked worktree, and for a submodule.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn external_commits_refresh_vcs_wherever_the_git_dir_lives() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let main = base.join("main");
        std::fs::create_dir_all(main.join("sub")).unwrap();
        git(&main, &["init", "-q", "-b", "main"]);
        git(&main, &["commit", "-q", "--allow-empty", "-m", "init"]);
        git(&main, &["worktree", "add", "-q", "-b", "topic", base.join("wt").to_str().unwrap()]);
        let lib = base.join("lib");
        std::fs::create_dir(&lib).unwrap();
        git(&lib, &["init", "-q", "-b", "main"]);
        git(&lib, &["commit", "-q", "--allow-empty", "-m", "init"]);
        let sup = base.join("super");
        std::fs::create_dir(&sup).unwrap();
        git(&sup, &["init", "-q", "-b", "main"]);
        git(&sup, &["-c", "protocol.file.allow=always", "submodule", "add", "-q", lib.to_str().unwrap(), "lib"]);
        git(&sup, &["commit", "-q", "-m", "submodule"]);
        let seen = Arc::new(Mutex::new(0usize));
        let counted = seen.clone();
        let sink: SharedSink = Arc::new(move |e: IdeEvent| {
            if matches!(e, IdeEvent::VcsChanged { .. }) {
                *counted.lock() += 1;
            }
        });
        let host = Host::new(HostConfig {
            sink_for: Box::new(move |_| sink.clone()),
            local_data_dir: base.join("local"),
            ..HostConfig::for_test(&base)
        });
        let cases = [
            (main.clone(), main.clone()),
            (main.join("sub"), main.join("sub")),
            (base.join("wt"), base.join("wt")),
            (sup.clone(), sup.join("lib")),
        ];
        for (project, repo) in cases {
            host.open_project("main", &project).unwrap();
            std::thread::sleep(Duration::from_millis(1500));
            *seen.lock() = 0;
            std::fs::write(repo.join("a.txt"), repo.to_string_lossy().as_bytes()).unwrap();
            git(&repo, &["add", "a.txt"]);
            git(&repo, &["commit", "-q", "-m", "change"]);
            let deadline = Instant::now() + Duration::from_secs(10);
            while *seen.lock() == 0 && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(50));
            }
            assert!(*seen.lock() > 0, "no VcsChanged for a commit in {}", repo.display());
            host.close_project("main");
        }
    }

    /// Retry drops a worktree Git removed without unwatching another mapped repository that is
    /// away (nothing would watch it again once back); the next scan stops watching the dropped
    /// worktree's main repository though the roots are the same.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn retry_keeps_watching_a_repository_that_is_away() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let project_dir = base.join("project");
        std::fs::create_dir(&project_dir).unwrap();
        git(&project_dir, &["init", "-q", "-b", "main"]);
        git(&project_dir, &["commit", "-q", "--allow-empty", "-m", "init"]);
        let mut worktrees = Vec::new();
        for name in ["a", "b"] {
            let main = base.join(format!("main-{name}"));
            std::fs::create_dir(&main).unwrap();
            git(&main, &["init", "-q", "-b", "main"]);
            git(&main, &["commit", "-q", "--allow-empty", "-m", "init"]);
            let wt = base.join(format!("wt-{name}"));
            git(&main, &["worktree", "add", "-q", "-b", name, wt.to_str().unwrap()]);
            worktrees.push((main, wt));
        }
        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        host.open_project("main", &project_dir).unwrap();
        std::thread::sleep(Duration::from_millis(1500));
        let project = host.project("main").unwrap();
        let [(main_a, wt_a), (main_b, wt_b)] = &worktrees[..] else { unreachable!() };
        project
            .settings
            .set(ide_workspace::settings::SettingsScope::Project, "vcs.mappings.added", serde_json::json!([wt_a, wt_b]))
            .unwrap();
        project.refresh_repositories();
        let watch = project.git_metadata.clone().unwrap();
        let b_git_dir = ide_core::canonicalize(main_b.join(".git/worktrees/wt-b")).unwrap();
        let a_common = ide_core::canonicalize(main_a.join(".git")).unwrap();
        assert!(watch.watched_dirs().contains(&b_git_dir));
        assert!(watch.watched_dirs().contains(&a_common));

        git(main_a, &["worktree", "remove", wt_a.to_str().unwrap()]);
        std::fs::rename(wt_b, base.join("away")).unwrap();
        assert_eq!(project.retry_repositories(), std::slice::from_ref(wt_a));
        assert_eq!(project.repos().roots(), [project_dir.clone(), wt_b.clone()]);
        assert!(watch.watched_dirs().contains(&b_git_dir));

        // The next scan (a Directory Mappings change, say) stops watching A's main repository.
        std::fs::rename(base.join("away"), wt_b).unwrap();
        project.refresh_repositories();
        assert!(!watch.watched_dirs().iter().any(|d| d.starts_with(&a_common)));
        assert!(watch.watched_dirs().contains(&b_git_dir));
        host.close_project("main");
    }

    #[test]
    fn affected_repo_roots_scopes_multi_repo_and_worktree_metadata_changes() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let repo_a = base.join("repo-a");
        let repo_b = base.join("repo-b");
        let wt_a = base.join("wt-a");
        for dir in [&repo_a, &repo_b] {
            std::fs::create_dir_all(dir).unwrap();
            git(dir, &["init", "-q", "-b", "main"]);
            git(dir, &["commit", "-q", "--allow-empty", "-m", "init"]);
        }
        git(&repo_a, &["worktree", "add", "-q", "-b", "topic", wt_a.to_str().unwrap()]);

        let repos: Vec<Arc<ide_vcs::Repo>> = [&repo_a, &repo_b, &wt_a]
            .into_iter()
            .map(|p| Arc::new(ide_vcs::Repo::discover(p).unwrap().unwrap()))
            .collect();
        let [a_git, a_common] = repos[0].metadata_dirs().unwrap();
        let [b_git, _] = repos[1].metadata_dirs().unwrap();
        let [wt_git, _] = repos[2].metadata_dirs().unwrap();

        // A change in repo-b's index attributes only to repo-b.
        assert_eq!(super::affected_repo_roots(&repos, &[b_git.join("index")]), Some(vec![repo_b.clone()]));
        // A change in wt-a's own git_dir attributes only to wt-a, not repo-a.
        assert_eq!(super::affected_repo_roots(&repos, &[wt_git.join("index")]), Some(vec![wt_a.clone()]));
        // A change in repo-a's own HEAD attributes only to repo-a, not wt-a.
        assert_eq!(super::affected_repo_roots(&repos, &[a_git.join("HEAD")]), Some(vec![repo_a.clone()]));
        // A shared ref update in common_dir attributes to both repo-a and wt-a, not repo-b.
        let mut shared = super::affected_repo_roots(&repos, &[a_common.join("refs/heads/main")]).unwrap();
        shared.sort();
        let mut expected = vec![repo_a.clone(), wt_a.clone()];
        expected.sort();
        assert_eq!(shared, expected);
        // An unmatched path falls back to None (project-wide refresh).
        assert_eq!(super::affected_repo_roots(&repos, &[base.join("unrelated/.git/index")]), None);

        #[cfg(unix)]
        {
            let link = base.join("workspace/linked-b");
            std::fs::create_dir_all(link.parent().unwrap()).unwrap();
            std::os::unix::fs::symlink(&repo_b, &link).unwrap();
            let linked = vec![Arc::new(ide_vcs::Repo::discover(&link).unwrap().unwrap())];
            // MetadataWatch reports canonical paths from the target's `.git` directory.
            assert_eq!(super::affected_repo_roots(&linked, &[b_git.join("index")]), Some(vec![link.clone()]));
            assert_eq!(super::affected_repo_roots(&linked, &[b_git.join("refs/heads/main")]), Some(vec![link]));
        }
    }
}

#[cfg(test)]
mod repository_scan_tests {
    use super::{detect_repositories, repository_searched};
    use ide_core::settings::Settings;
    use std::path::Path;

    fn git(dir: &Path, args: &[&str]) {
        let output = std::process::Command::new("git").current_dir(dir).args(args).output().unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    }

    fn init(dir: &Path) {
        std::fs::create_dir_all(dir).unwrap();
        git(dir, &["init", "-q", "-b", "main"]);
        git(dir, &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init"]);
    }

    #[test]
    fn folders_marked_excluded_are_not_searched_for_repositories() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap().join("project");
        let (clone, sibling, lib) =
            (root.join("research/clones/x"), root.join("research/notes"), root.join("research/clones/lib"));
        init(&root);
        init(&clone);
        init(&sibling);
        // A submodule the project declares stays a root inside an excluded folder.
        init(&lib);
        git(
            &root,
            &["-c", "protocol.file.allow=always", "submodule", "add", "-q", lib.to_str().unwrap(), "vendored/lib"],
        );
        let submodule = root.join("vendored/lib");
        let mut settings = Settings::default();
        settings.project_structure.excluded = vec!["research/clones/".into(), "vendored".into()];

        let found = detect_repositories(
            &root,
            &settings,
            &tmp.path().join("cache"),
            true,
            &crate::trust::trusting(tmp.path(), &root),
        )
        .unwrap()
        .roots();
        assert!(found.contains(&root) && found.contains(&sibling), "{found:?}");
        assert!(found.contains(&submodule), "declared submodule: {found:?}");
        assert!(!found.contains(&clone) && !found.contains(&lib), "repositories in an excluded folder: {found:?}");
        assert!(!repository_searched(&root, &clone, &settings), "the watcher's rescan looks in excluded folders");
        assert!(repository_searched(&root, &sibling, &settings));
    }
}

#[cfg(test)]
mod framework_root_tests {
    use super::framework_root;
    use std::path::{Path, PathBuf};

    #[test]
    fn a_file_in_the_project_folder_searches_up_to_it_past_deeper_content_roots() {
        let roots = [PathBuf::from("/p/web/src"), PathBuf::from("/side/app")];
        let found = framework_root(Path::new("/p"), &roots, Path::new("/p/web/src/app/a.html"));
        assert_eq!(found, PathBuf::from("/p"));
    }

    #[test]
    fn a_file_beside_the_project_folder_searches_up_to_the_outermost_workspace_root() {
        let roots = [PathBuf::from("/side/app/src"), PathBuf::from("/side/app"), PathBuf::from("/other")];
        let found = framework_root(Path::new("/p"), &roots, Path::new("/side/app/src/a.html"));
        assert_eq!(found, PathBuf::from("/side/app"));
        let loose = framework_root(Path::new("/p"), &roots, Path::new("/elsewhere/a.html"));
        assert_eq!(loose, PathBuf::from("/p"));
    }
}

#[cfg(test)]
mod java_analyzer_library_tests {
    use ide_core::settings::{FacetConfig, ProjectLibrary, ProjectStructureSettings};

    #[test]
    fn java_analyzer_gets_the_web_inf_lib_jars_of_a_web_project() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir_all(root.join("WebRoot/WEB-INF/lib")).unwrap();
        std::fs::write(root.join("WebRoot/WEB-INF/web.xml"), "<web-app/>").unwrap();
        std::fs::write(root.join("WebRoot/WEB-INF/lib/hutool.jar"), "").unwrap();
        let configured =
            ProjectLibrary { name: "own".into(), classes: vec!["libs/a.jar".into()], ..Default::default() };
        // No facet configured: the folder holding WEB-INF/web.xml.
        let structure = ProjectStructureSettings { libraries: vec![configured.clone()], ..Default::default() };
        let libraries = super::java_analyzer_libraries(root, &structure);
        assert_eq!(libraries[0], configured);
        assert_eq!(libraries[1].classes, ["WebRoot/WEB-INF/lib"]);
        // A configured facet names the web folder.
        std::fs::create_dir_all(root.join("site/WEB-INF/lib")).unwrap();
        let facet =
            FacetConfig { kind: "web".into(), module: ".".into(), web_root: "site".into(), ..Default::default() };
        let structure = ProjectStructureSettings { facets: vec![facet], ..Default::default() };
        assert_eq!(super::java_analyzer_libraries(root, &structure)[0].classes, ["site/WEB-INF/lib"]);
        // Nothing to add without a WEB-INF/lib folder.
        let plain = tempfile::tempdir().unwrap();
        assert!(super::java_analyzer_libraries(plain.path(), &ProjectStructureSettings::default()).is_empty());
    }
}

/// Resolves the TypeScript workspace trust boundary, trust decision, and settings layer for an
/// LSP server launched at `server_root` inside a window opened on `window_root`.
///
/// - For an attached workspace member (`member = Some(p)`), trust and settings belong to `p`;
///   an untrusted member never merges `p/.openidea/settings.toml` or loads `p/node_modules`.
/// - For an external content root of a trusted non-workspace window (`member = None`,
///   `!server_root.starts_with(window_root)`), `window_settings` belong to the trusted
///   `window_root` and stay active, while TypeScript auto-discovery is allowed only if
///   `server_root` sits inside a trusted root (`trusted_enclosing_root`) and is bounded to that
///   external root so it never bleeds into `window_root/node_modules`.
fn resolve_lsp_server_context(
    window_root: &Path,
    server_root: &Path,
    member: Option<&Path>,
    window_trusted: bool,
    trust_store: &crate::trust::TrustStore,
    config_dir: &Path,
    window_settings: &SettingsStore,
) -> (Option<PathBuf>, bool, ide_core::settings::Settings) {
    if !window_trusted {
        return (None, false, SettingsStore::load(config_dir, None).effective());
    }
    if let Some(p) = member {
        return if trust_store.trusted(p).unwrap_or(false) {
            (None, true, SettingsStore::load(config_dir, Some(p)).effective())
        } else {
            (None, false, SettingsStore::load(config_dir, None).effective())
        };
    }
    let effective = window_settings.effective();
    if server_root.starts_with(window_root) {
        return (None, true, effective);
    }
    let ext_root = trust_store.trusted_enclosing_root(server_root).ok().flatten();
    let is_trusted = ext_root.is_some();
    (ext_root, is_trusted, effective)
}

#[cfg(test)]
mod internal_exclude_tests {
    use super::{host_internal_dirs, internal_exclude_globs};
    use ide_vfs::ExcludeMatcher;
    use std::path::Path;

    #[test]
    fn opening_home_excludes_server_runtime_dirs_but_keeps_project_settings() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("root");
        let server_home = home.join(".openidea");
        let config_dir = server_home.join("config");
        let data_dir = server_home.join("data");
        std::fs::create_dir_all(&config_dir).unwrap();
        std::fs::create_dir_all(&data_dir).unwrap();

        let internal_dirs = host_internal_dirs(&config_dir, &data_dir, &data_dir);
        let globs = internal_exclude_globs(&home, &internal_dirs);
        let matcher = ExcludeMatcher::new(&globs);

        assert!(matcher.is_excluded(Path::new(".openidea/data/history/abc/index.jsonl")));
        assert!(matcher.is_excluded(Path::new(".openidea/data/index/xyz/segments")));
        assert!(matcher.is_excluded(Path::new(".openidea/logs/server.log")));
        assert!(matcher.is_excluded(Path::new(".openidea/run/h-123.sock")));
        assert!(matcher.is_excluded(Path::new(".openidea/server/0.1.59/openidea-server")));

        // The user's settings, project-level `.openidea/settings.toml` and source files remain visible.
        assert!(!matcher.is_excluded(Path::new(".openidea/config/settings.toml")));
        assert!(!matcher.is_excluded(Path::new(".openidea/settings.toml")));
        assert!(!matcher.is_excluded(Path::new("src/main.rs")));

        // Opening a normal subdirectory adds no internal excludes.
        let subproject = home.join("repo");
        std::fs::create_dir_all(&subproject).unwrap();
        assert!(internal_exclude_globs(&subproject, &internal_dirs).is_empty());
    }

    #[test]
    fn lsp_server_context_isolates_untrusted_members_and_external_roots() {
        let tmp = tempfile::tempdir().unwrap();
        let cfg_dir = tmp.path().join("cfg");
        let data_dir = tmp.path().join("data");
        let ws = tmp.path().join("ws");
        let trusted_member = tmp.path().join("trusted-member");
        let untrusted_member = tmp.path().join("untrusted-member");
        let ext_untrusted = tmp.path().join("ext-untrusted");
        let ext_trusted = tmp.path().join("ext-trusted");
        let ext_trusted_pkg = ext_trusted.join("packages/web");
        let ext_trusted_local = ext_trusted.join("packages/local");
        let ext_trusted_empty = tmp.path().join("ext-trusted-empty");
        let ext_trusted_empty_pkg = ext_trusted_empty.join("packages/app");
        for dir in [&ws, &trusted_member, &untrusted_member, &ext_untrusted, &ext_trusted, &ext_trusted_local] {
            let lib = dir.join("node_modules/typescript/lib");
            std::fs::create_dir_all(&lib).unwrap();
            std::fs::write(lib.join("tsserver.js"), "").unwrap();
            std::fs::write(lib.join("typescript.js"), "").unwrap();
        }
        std::fs::create_dir_all(&ext_trusted_pkg).unwrap();
        std::fs::create_dir_all(&ext_trusted_empty_pkg).unwrap();

        // Trusted window has project-scoped settings (must stay active for external content roots).
        std::fs::create_dir_all(ws.join(".openidea")).unwrap();
        std::fs::write(ws.join(".openidea/settings.toml"), "[languages.rust]\ncheckCommand = \"clippy\"\n").unwrap();

        // Untrusted member tries to force `vtsls` to load its repo TypeScript via `.openidea/settings.toml`.
        std::fs::create_dir_all(untrusted_member.join(".openidea")).unwrap();
        std::fs::write(
            untrusted_member.join(".openidea/settings.toml"),
            "[languageServers.vtsls.initializationOptions.typescript]\ntsdk = \"node_modules/typescript/lib\"\n",
        )
        .unwrap();

        let trust = crate::trust::TrustStore::load(&cfg_dir, &data_dir);
        trust.decide(&ws, true, false).unwrap();
        trust.decide(&trusted_member, true, false).unwrap();
        trust.decide(&untrusted_member, false, false).unwrap();
        trust.decide(&ext_untrusted, false, false).unwrap();
        trust.decide(&ext_trusted, true, false).unwrap();
        trust.decide(&ext_trusted_empty, true, false).unwrap();
        let ws_settings = ide_workspace::SettingsStore::load(&cfg_dir, Some(&ws));

        let configure_vtsls = |server_root: &Path, member: Option<&Path>| {
            let root = member.unwrap_or(&ws);
            let (ext_root, is_trusted, effective) =
                super::resolve_lsp_server_context(&ws, server_root, member, true, &trust, &cfg_dir, &ws_settings);
            let workspace_trust = match (&ext_root, is_trusted) {
                (_, false) => ide_sdk::apply::WorkspaceTrust::Untrusted,
                (Some(ext), true) => ide_sdk::apply::WorkspaceTrust::TrustedExternal(ext.as_path()),
                (None, true) => ide_sdk::apply::WorkspaceTrust::Trusted,
            };
            let mut server: ide_language::LanguageServerConfig =
                toml::from_str("name = \"vtsls\"\ncommand = \"vtsls\"").unwrap();
            ide_sdk::apply::server_launch_overrides(&mut server, &effective);
            ide_sdk::apply::configure_server_with_trust(&mut server, root, server_root, &effective, workspace_trust);
            ide_sdk::apply::server_protocol_overrides(&mut server, &effective);
            (
                is_trusted,
                effective.languages.rust.check_command,
                server
                    .initialization_options
                    .and_then(|v| serde_json::to_value(v).ok())
                    .and_then(|v| v.pointer("/typescript/tsdk").and_then(|p| p.as_str()).map(str::to_owned)),
            )
        };

        let (ok, _, tsdk) = configure_vtsls(&trusted_member, Some(&trusted_member));
        assert!(ok);
        assert_eq!(
            tsdk.as_deref(),
            Some(trusted_member.join("node_modules/typescript/lib").to_string_lossy().as_ref())
        );

        let (ok, _, tsdk) = configure_vtsls(&untrusted_member, Some(&untrusted_member));
        assert!(!ok);
        assert_eq!(tsdk, None, "untrusted member settings.toml must not force workspace tsdk");

        // Untrusted external root preserves window_root's project settings while blocking its node_modules.
        let (ok, rust_check, tsdk) = configure_vtsls(&ext_untrusted, None);
        assert!(!ok);
        assert_eq!(rust_check, "clippy", "window project settings stay active for external content roots");
        assert_eq!(tsdk, None, "untrusted external root outside window_root must not auto-load workspace tsdk");

        // Trusted external sub-package finds hoisted TypeScript at ext_trusted or its own local install.
        let (ok, rust_check, tsdk) = configure_vtsls(&ext_trusted_pkg, None);
        assert!(ok);
        assert_eq!(rust_check, "clippy");
        assert_eq!(
            tsdk.as_deref(),
            Some(
                ide_core::canonicalize(&ext_trusted)
                    .unwrap()
                    .join("node_modules/typescript/lib")
                    .to_string_lossy()
                    .as_ref()
            )
        );

        let (ok, _, tsdk) = configure_vtsls(&ext_trusted_local, None);
        assert!(ok);
        assert_eq!(
            tsdk.as_deref(),
            Some(
                ide_core::canonicalize(&ext_trusted_local)
                    .unwrap()
                    .join("node_modules/typescript/lib")
                    .to_string_lossy()
                    .as_ref()
            )
        );

        // Trusted external root without TypeScript does NOT bleed into window_root's node_modules.
        let (ok, _, tsdk) = configure_vtsls(&ext_trusted_empty_pkg, None);
        assert!(ok);
        assert_eq!(tsdk, None, "external root without TypeScript must not inherit unrelated window_root node_modules");
    }
}

#[cfg(test)]
mod java_build_folder_tests {
    use super::holds_java_build;

    #[test]
    fn a_folder_moved_in_counts_only_with_a_build_in_it() {
        let temp = tempfile::tempdir().unwrap();
        for (file, holds) in [
            ("maven/pom.xml", true),
            ("alternate/pom-local.xml", true),
            ("nested/services/api/build.gradle.kts", true),
            ("plain/src/Main.java", false),
            ("deps/node_modules/lib/pom.xml", false),
        ] {
            let path = temp.path().join(file);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, "").unwrap();
            let folder = temp.path().join(file.split('/').next().unwrap());
            assert_eq!(holds_java_build(&folder), holds, "{file}");
        }
    }
}
