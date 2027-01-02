//! Language server manager.
//!
//! Servers start lazily per `(server name, workspace root)` when a document of
//! a matching language opens. Several servers may serve one language (e.g.
//! `vtsls` + `eslint`); results are merged. Every request takes positions in
//! IDE coordinates (UTF-16, 0-based) and returns IDE types from [`types`],
//! never `lsp-types`, so the IPC surface stays stable.

mod angular;
mod angular_rename;
mod arduino;
mod blade;
mod caps;
mod clang_tidy;
mod closing_labels;
mod compose;
mod convert;
mod doc_selectors;
mod dockerfile;
mod external_project;
mod file_ops;
mod file_watch;
mod flutter_outline;
mod go_mod;
mod go_scope;
mod handler;
mod idle;
mod injections;
mod inspect;
mod java_build_coordinator;
mod java_library_usages;
pub mod java_project;
pub mod jdtls;
mod kotlin_lsp;
mod launch;
mod library_source;
mod linked_maven;
mod loading;
mod maven_placeholder;
mod message_requests;
mod notebook;
mod phoxite;
mod plugin_requests;
mod pull;
mod pydantic_field;
mod python_lsp;
mod razor;
mod roslyn;
mod scope;
mod server;
mod server_log;
mod source_actions;
mod spring_aop;
mod spring_beans;
mod spring_events;
mod svelte;
mod svelte_component_refs;
mod svelte_file_moves;
mod switch_source_header;
mod tcp;
mod text;
mod ts_ancestor_modules;
mod ts_file_moves;
mod ts_parameter_hints;
mod ts_rename_check;
mod tsserver_bridge;
pub mod types;
mod unity;
mod unity_asmdef;
mod unity_shaders;
mod unity_ui;
mod uri;
mod virtual_doc;
mod vue_navigation;
mod vue_refs;
mod watched_hold;
mod xml_catalog;
mod xml_comment;

pub use external_project::{LIBRARY_SCRIPT_BYTES_LIMIT, ScriptLibraries, script_lib_file};
pub use injections::{InjectedRange, InjectionProvider, MAX_INJECTED_DOCUMENT_BYTES};
pub use inspect::{CheckedServer, DocumentCheck, FileInspection, InspectHost, InspectOptions};
pub use java_build_coordinator::JavaBuildCoordinator;
pub use jdtls::exception_breakpoints::JdtExceptionBreakpoints;
pub use jdtls::jvm_inspect::JdtJvmInspector;
pub use jdtls::redefine::JdtClassRedefiner;
pub use jdtls::stream_trace::JdtStreamTracer;
pub use kotlin_lsp::{ANDROID_SOURCE_SET, KotlinDebugServer, KotlinDebugUnavailable};
pub use launch::{LaunchError, Launcher, ProcessLauncher};
pub use message_requests::answer as answer_message_request;
pub use notebook::{NotebookCell, NotebookCellDoc, NotebookCellText, cell_uri};
pub use plugin_requests::plugin_method_allowed;
pub use scope::{CandidateFiles, CandidateFn, CandidateQuery, MAX_CANDIDATES};
#[doc(hidden)]
pub use server::NotificationHold;
pub use server_log::set_server_log_dir;
pub use uri::{path_to_uri_string, uri_target, uri_to_path};

use angular_rename::Templates;
use caps::{ServerCaps, SyncKind};
use convert::{Conv, lsp_range};
use futures::future::join_all;
use futures::{FutureExt, StreamExt};
use ide_core::error::ErrorKind;
use ide_core::{
    CancellationToken, DocId, IdeError, IdeResult, LanguageId, Location, OutlineItem, Pos, Range, SharedSink, TextEdit,
    WorkspaceEdit,
};
use ide_jsonrpc::RpcError;
use ide_language::{LanguageRegistry, LanguageServerConfig};
use ide_text::AppliedChange;
use lsp_types as lsp;
use parking_lot::{Mutex, RwLock};
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use server::{Conn, Running, Server};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock, Weak};
use std::time::Duration;
use text::{DocText, Encoding};
use types::*;

const DART_SERVER: &str = "dart";
/// The server that reports a JSON document's schemas ([`LspManager::document_schemas`]).
const JSON_SERVER: &str = "vscode-json-language-server";
const DEFAULT_TIMEOUT: Duration = Duration::from_secs(10);
const ON_TYPE_FORMAT_TIMEOUT: Duration = Duration::from_secs(3);
const COMPLETION_TIMEOUT: Duration = Duration::from_secs(5);
const LONG_TIMEOUT: Duration = Duration::from_secs(30);
/// Explicit project-wide Find/Show Usages (#7376): a large workspace (e.g. jdtls or Roslyn's
/// first solution compilation) can take longer than `LONG_TIMEOUT`, and the user cancels it from
/// the Find tool window or popup instead.
const USAGES_TIMEOUT: Duration = Duration::from_secs(300);
/// Finding out which usages write the symbol: the usages are shown already, so it has to be short.
const ACCESS_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_ACCESS_FILES: usize = 200;

/// Above this many changes in one edit, sync the full document text instead of replaying every
/// change through `DocText::apply` and forwarding thousands of incremental LSP events.
const MAX_INCREMENTAL_CHANGES: usize = 256;

fn did_change_content(
    sync: SyncKind,
    in_sync: bool,
    key: u8,
    events: &HashMap<u8, Vec<Value>>,
    full: &OnceLock<Value>,
    text: &str,
) -> Value {
    if !in_sync || sync == SyncKind::Full {
        full.get_or_init(|| json!([{ "text": text }])).clone()
    } else {
        Value::Array(events.get(&key).cloned().unwrap_or_default())
    }
}

/// How long a server may take to answer `initialize`. Some import the whole
/// build there (kotlin-lsp, jdtls on a large Gradle project) and need minutes
/// on a cold start; the status shows "starting" meanwhile, and a crash still
/// ends the wait at once.
const INITIALIZE_TIMEOUT: Duration = Duration::from_secs(300);
/// How long a request waits for a server that is still initializing.
const START_WAIT: Duration = Duration::from_secs(10);
/// Once a matching server is ready, how much longer a request waits for still-starting
/// siblings so a nearly-ready one can contribute to the merged result.
const READY_GRACE: Duration = Duration::from_millis(200);
/// File moves may start a server (jdtls takes a while to import).
const FILE_OP_START_WAIT: Duration = Duration::from_secs(20);
/// Files of a moved folder looked at to find the languages involved.
const FILE_OP_SAMPLE: usize = 200;

pub type ApplyEditHook = Arc<dyn Fn(WorkspaceEdit) -> bool + Send + Sync>;
/// Adjusts a server's configuration (env, initialization options) from user
/// settings before each launch; receives the server's workspace root.
pub type ConfigFn = dyn Fn(&mut LanguageServerConfig, &Path) + Send + Sync;
pub type ConfigHook = Arc<ConfigFn>;
/// Prepares dependencies on a blocking worker immediately before launching an installed server.
pub type PrepareFn = dyn Fn(&LanguageServerConfig, &Path, &CancellationToken) + Send + Sync;
/// The servers a language uses, from its definition's list (user settings
/// disable some and add others).
pub type ServersFn = dyn Fn(&LanguageId, &[LanguageServerConfig]) -> Vec<LanguageServerConfig> + Send + Sync;
/// Whether language servers may see a file edited without a project.
pub type FileTrustFn = dyn Fn(&Path) -> bool + Send + Sync;
/// Called before a manual restart of `server_name` (e.g. to clear cached tool probes).
pub type RestartFn = dyn Fn(&str) + Send + Sync;
/// Re-probes Dockerfile Buildx availability off the UI thread; returns `true` only on a state flip.
pub type DockerfileProbeFn = dyn Fn(&Path) -> bool + Send + Sync;
type JdtRecoveryFn = dyn Fn(DocId, VirtualDocumentContent, &dyn Fn() -> bool) + Send + Sync;

struct Attached {
    server: Arc<Server>,
    /// Instance generation the document was `didOpen`ed on, if any.
    opened_gen: Option<u64>,
}

/// Marks a file as having a revision request in flight, whatever way that
/// request ends (including cancellation). The file, not one document, is what
/// the server and the swap belong to.
struct RevisionBusy<'a> {
    lsp: &'a LspManager,
    path: PathBuf,
}

impl Drop for RevisionBusy<'_> {
    fn drop(&mut self) {
        let mut busy = self.lsp.revision_busy.lock();
        match busy.get_mut(&self.path) {
            Some(n) if *n > 1 => *n -= 1,
            _ => {
                busy.remove(&self.path);
            }
        }
    }
}

/// A document whose text the server currently holds as a Git revision's.
struct SwappedRevision {
    /// The working copy's text, to put back when it is needed again.
    text: Arc<DocText>,
}

/// The versions one file has been sent at. The servers keep a counter of their
/// own: a revision swap moves it on without the editor's documents moving, so
/// `offset` is what the servers are ahead of the editor by.
struct ServedVersions {
    /// The last version the servers have seen for the file.
    last: i32,
    /// The servers' version minus the editor's, kept until the file closes.
    offset: i32,
}

struct DocState {
    path: PathBuf,
    /// `path` with links resolved, to recognise a document under another name.
    canonical: PathBuf,
    uri: lsp::Uri,
    language: LanguageId,
    version: i32,
    text: Arc<DocText>,
    servers: Vec<Attached>,
    /// Open YAML document whose filename does not match a Compose glob and whose content is Compose.
    compose_detected: bool,
    /// The notebook a code cell belongs to: synced through `notebookDocument/*`, not as a file.
    notebook: Option<PathBuf>,
    /// When the servers last got new text (open or change): diagnostics published before are stale.
    changed: std::time::Instant,
    flutter_outline: Option<FlutterOutline>,
    /// The `textDocument/documentSymbol` request in flight for the current text, joined by every
    /// caller: the outline, Code Vision, gutter markers and Next Method each ask after an edit.
    symbols: Option<SymbolsRequest>,
    /// The Dart server's closing labels for the current text; dropped on the next change.
    closing_labels: Option<ClosingLabels>,
    /// The last semantic tokens a server sent with a `resultId`, to ask it for a delta next.
    semantic_tokens: Option<SemanticTokensResult>,
    /// The server instance whose whole-file semantic tokens failed for this document (gopls refuses
    /// files over 100 KB): until it restarts, the editor asks it for the visible ranges instead.
    semantic_by_range: Option<(ide_core::ServerId, u64)>,
}

/// Builds full-text `didChange` notifications for every server that has `d`
/// open. Sending them is deliberately left to the caller, outside the `docs`
/// lock: a slow server pipe must not stall every document operation.
fn full_text_notifications(d: &DocState, text: &str) -> Vec<(Arc<Server>, Running, Value)> {
    let mut out = Vec::new();
    for a in &d.servers {
        let Some(run) = a.server.running() else { continue };
        if a.opened_gen != Some(run.generation) || run.caps.read().sync == SyncKind::None {
            continue;
        }
        out.push((
            a.server.clone(),
            run,
            json!({
                "textDocument": { "uri": d.uri, "version": d.version },
                "contentChanges": [{ "text": text }],
            }),
        ));
    }
    out
}

fn send_full_texts(notifications: Vec<(Arc<Server>, Running, Value)>) {
    for (server, run, params) in notifications {
        if let Err(e) = run.peer.notify("textDocument/didChange", params) {
            tracing::debug!("{}: didChange (revision): {e}", server.name);
        }
    }
}

struct ClosingLabels {
    server: ide_core::ServerId,
    generation: u64,
    hints: Vec<InlayHint>,
}

struct SemanticTokensResult {
    server: ide_core::ServerId,
    generation: u64,
    result_id: String,
    /// The server's relative encoding, which its delta edits index into.
    data: Arc<Vec<i64>>,
}

/// The `data` of a `SemanticTokens` answer.
fn semantic_token_array(v: &Value) -> Option<Vec<i64>> {
    Some(v.get("data")?.as_array()?.iter().map(|n| n.as_i64().unwrap_or(0)).collect())
}

type SymbolsAnswer = IdeResult<Option<Vec<OutlineItem>>>;
type SharedSymbols = futures::future::Shared<futures::future::BoxFuture<'static, SymbolsAnswer>>;

struct SymbolsRequest {
    version: i32,
    /// The instances asked; a restart or another server becoming ready asks again.
    servers: Vec<(ide_core::ServerId, u64)>,
    /// Weak: when every caller gives up, the request is dropped (and cancelled) as before.
    answer: futures::future::WeakShared<futures::future::BoxFuture<'static, SymbolsAnswer>>,
}

/// The widget tree last published for a document, valid while that server instance runs.
/// ponytail: positions lag edits until the server's next publish, which follows each analysis.
struct FlutterOutline {
    server: ide_core::ServerId,
    generation: u64,
    items: Vec<OutlineItem>,
}

impl DocState {
    fn orphaned_jdt(&self, registered: &[Arc<Server>]) -> bool {
        // An ordinary restart retains the provider's identity. An unlisted
        // instance or one that gave up needs a fresh source before reattachment.
        virtual_doc::scheme(self.uri.as_str()) == "jdt"
            && !self.servers.iter().any(|a| registered.iter().any(|s| s.id == a.server.id) && !a.server.cannot_start())
    }

    fn jdt_provider(&self) -> Option<Arc<Server>> {
        self.servers.first().filter(|_| virtual_doc::scheme(self.uri.as_str()) == "jdt").map(|a| a.server.clone())
    }

    /// `language_id`: what the receiving server knows the document's language as.
    fn did_open_params(&self, language_id: &str) -> Value {
        json!({
            "textDocument": {
                "uri": self.uri,
                "languageId": language_id,
                "version": self.version,
                "text": self.text.as_str(),
            }
        })
    }
}

/// A server instance a request can be sent to.
#[derive(Clone)]
struct Target {
    server: Arc<Server>,
    run: Running,
    /// The capabilities for the document asked about, when registrations scoped to some
    /// documents select it (Roslyn's Razor features); the instance's otherwise.
    doc_caps: Option<Arc<ServerCaps>>,
}

/// A target's capabilities: its document's, or the instance's (read-locked).
enum CapsRef<'a> {
    Instance(parking_lot::RwLockReadGuard<'a, ServerCaps>),
    Document(&'a ServerCaps),
}

impl std::ops::Deref for CapsRef<'_> {
    type Target = ServerCaps;
    fn deref(&self) -> &ServerCaps {
        match self {
            Self::Instance(caps) => caps,
            Self::Document(caps) => caps,
        }
    }
}

impl Target {
    /// A target not tied to one document.
    fn new(server: Arc<Server>, run: Running) -> Self {
        Self { server, run, doc_caps: None }
    }
    fn enc(&self) -> Encoding {
        self.run.caps.read().encoding
    }
    fn caps(&self) -> CapsRef<'_> {
        match &self.doc_caps {
            Some(caps) => CapsRef::Document(caps),
            None => CapsRef::Instance(self.run.caps.read()),
        }
    }
}

struct DocSnap {
    version: i32,
    path: PathBuf,
    uri: lsp::Uri,
    language: LanguageId,
    text: Arc<DocText>,
    servers: Vec<Arc<Server>>,
    /// [`DocState::changed`].
    changed: std::time::Instant,
}

impl DocSnap {
    fn ident(&self) -> Value {
        json!({ "uri": self.uri })
    }
    fn position(&self, t: &Target, pos: Pos) -> lsp::Position {
        self.text.ide_to_lsp(t.enc(), pos)
    }
    fn range(&self, t: &Target, r: Range) -> lsp::Range {
        lsp_range(&self.text, t.enc(), r)
    }
    fn pos_params(&self, t: &Target, pos: Pos) -> Value {
        json!({ "textDocument": self.ident(), "position": self.position(t, pos) })
    }
    /// Whether `t` is asked about `pos`: the Angular server not about the
    /// TypeScript outside a component's template and styles (see [`angular`]).
    fn asks(&self, t: &Target, pos: Pos) -> bool {
        t.server.name != angular::SERVER
            || angular::serves_position(self.language.as_str(), self.text.as_str(), self.text.byte_offset(pos))
    }
}

/// Receives the folders outside the project that servers want watched.
pub type WatchRootsFn = dyn Fn(Vec<PathBuf>) + Send + Sync;

pub type JdtlsSharedFn = dyn Fn() -> bool + Send + Sync;

/// Whether the user blocked background network requests (`general.blockBackgroundRequests`).
pub type RequestsBlockedFn = dyn Fn() -> bool + Send + Sync;

/// Returns the active UI locale setting (`appearance.locale`, e.g. `"zh"` or `"en"`).
pub type LocaleFn = dyn Fn() -> String + Send + Sync;

pub type MavenRepositoryFn = dyn Fn() -> Option<PathBuf> + Send + Sync;

/// Maps OpenIDEA's `appearance.locale` setting to an IETF BCP 47 tag for LSP `initialize.locale`.
/// Matches `LOCALES` in `src/platform/i18n.ts`; explicit BCP 47 tags pass through normalized,
/// while empty / `system` / `auto` fall back to `"en"`.
pub fn lsp_locale(setting: &str) -> String {
    let trimmed = setting.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("system") || trimmed.eq_ignore_ascii_case("auto") {
        return "en".into();
    }
    let normalized = trimmed.replace('_', "-");
    match normalized.to_ascii_lowercase().as_str() {
        "en" => "en".into(),
        "zh" => "zh-CN".into(),
        "zh-tw" => "zh-TW".into(),
        "ko" => "ko".into(),
        "fr" => "fr".into(),
        "pl" => "pl".into(),
        "pt" => "pt-BR".into(),
        "es" => "es-MX".into(),
        "tr" => "tr-TR".into(),
        "ru" => "ru".into(),
        "it" => "it".into(),
        _ => normalized,
    }
}

#[derive(Default)]
struct JdtlsWorkspace {
    initialized: bool,
    shared: bool,
    roots: Vec<PathBuf>,
    transitioning: bool,
}

/// The linked builds one java-analyzer serves: a single one keeps its own server.
fn shared_builds(linked: &[PathBuf]) -> &[PathBuf] {
    if linked.len() >= 2 { linked } else { &[] }
}

fn is_local_jdtls(config: &LanguageServerConfig) -> bool {
    config.name == "jdtls"
}

/// How long `shutdown` + `exit` may take before the server is killed. jdtls saves its Eclipse
/// workspace on shutdown, which takes seconds for a large multi-module project; killed first, it
/// refreshes and rebuilds the whole workspace on the next start.
fn graceful_stop_budget(config: &LanguageServerConfig) -> Duration {
    Duration::from_secs(if is_local_jdtls(config) { 8 } else { 3 })
}

/// See [`LspManager::hold_watched_files`].
pub struct WatchedFilesHold<'a>(&'a LspManager);

impl Drop for WatchedFilesHold<'_> {
    fn drop(&mut self) {
        self.0.watched_hold.release(self.0);
    }
}

pub struct LspManager {
    me: Weak<LspManager>,
    project_root: PathBuf,
    content_roots: RwLock<Vec<PathBuf>>,
    /// Maven projects linked from outside `project_root`. Both Java analyzers
    /// import them as workspace folders; jdtls keeps `projectConfigurations`
    /// unset so the opened root is still discovered automatically.
    jdtls_import_roots: RwLock<Vec<PathBuf>>,
    /// The ones of these the POM of `project_root` lists as modules (`<module>../core</module>`).
    own_maven_modules: RwLock<Vec<PathBuf>>,
    /// Folders of Maven or Gradle builds inside `project_root` (canonical). Two or more
    /// independent builds share one java-analyzer at the opened
    /// root, so navigation between them reaches workspace sources, not library copies.
    linked_build_roots: RwLock<Vec<PathBuf>>,
    /// Set but not applied yet ([`Self::apply_linked_build_roots`]).
    next_linked_build_roots: Mutex<Option<Vec<PathBuf>>>,
    java_build_exclusions: RwLock<ide_vfs::ExcludeMatcher>,
    /// The projects of a workspace window, as a container or attached to the opened one.
    java_workspace_projects: RwLock<Vec<PathBuf>>,
    /// Those of [`Self::java_workspace_projects`] with a `pom.xml` at their top, when there are two
    /// or more: they share one java-analyzer at the window's root, which imports each of them as a
    /// workspace folder. Empty otherwise.
    java_workspace_members: RwLock<Vec<PathBuf>>,
    languages: Arc<LanguageRegistry>,
    sink: SharedSink,
    launcher: Arc<dyn Launcher>,
    runtime: tokio::runtime::Handle,
    servers: Mutex<Vec<Arc<Server>>>,
    docs: Mutex<HashMap<DocId, DocState>>,
    /// Documents whose text is currently a Git revision's, so the working copy
    /// can be put back when a request or edit needs it again.
    swapped: Mutex<HashMap<PathBuf, SwappedRevision>>,
    /// The versions the servers hold for a file. Two documents can share one
    /// file (an editor tab and a diff pane) while the server keeps a single
    /// counter: every change we send goes through this one.
    served: Mutex<HashMap<PathBuf, ServedVersions>>,
    /// Files with a revision request in flight: the swap must survive the
    /// request, even when it comes from another document of the same file.
    revision_busy: Mutex<HashMap<PathBuf, usize>>,
    /// The last version a file was sent at with a revision's text: a late report
    /// for it describes the revision, not the working copy.
    revision_versions: Mutex<HashMap<PathBuf, i32>>,
    apply_edit_hook: RwLock<Option<ApplyEditHook>>,
    applied_edits: tokio::sync::broadcast::Sender<(ide_core::ServerId, WorkspaceEdit)>,
    config_hook: RwLock<Option<ConfigHook>>,
    prepare_hook: RwLock<Option<Arc<PrepareFn>>>,
    servers_hook: RwLock<Option<Arc<ServersFn>>>,
    restart_hook: RwLock<Option<Arc<RestartFn>>>,
    dockerfile_probe_hook: RwLock<Option<Arc<DockerfileProbeFn>>>,
    dockerfile_probe_inflight: Arc<AtomicBool>,
    candidates_hook: RwLock<Option<Arc<CandidateFn>>>,
    excludes_hook: RwLock<Option<Arc<external_project::ExcludesFn>>>,
    /// Script libraries by contributor ([`Self::set_script_libraries`]).
    script_libraries: Mutex<BTreeMap<String, ScriptLibraries>>,
    watch_roots_hook: RwLock<Option<Arc<WatchRootsFn>>>,
    jdtls_shared_hook: RwLock<Option<Arc<JdtlsSharedFn>>>,
    locale_hook: RwLock<Option<Arc<LocaleFn>>>,
    maven_repository: RwLock<Option<Arc<MavenRepositoryFn>>>,
    requests_blocked_hook: RwLock<Option<Arc<RequestsBlockedFn>>>,
    jdtls_workspace: Mutex<JdtlsWorkspace>,
    java_build_coordinator: RwLock<Arc<JavaBuildCoordinator>>,
    reconfigure_lock: tokio::sync::Mutex<()>,
    shutting_down: AtomicBool,
    execution_allowed: AtomicBool,
    /// Set for a window editing loose files; see [`LspManager::set_loose_files`].
    loose_files: RwLock<Option<Arc<FileTrustFn>>>,
    java_usages_warned: AtomicBool,
    /// java-debug DAP port → the module path whose jdtls serves it, and the session token
    /// java-debug 0.60.1+ requires on each connection.
    debug_servers: Mutex<HashMap<u16, (PathBuf, Option<String>)>>,
    configuration_cache: Arc<Mutex<jdtls::configuration::ConfigurationCache>>,
    /// Generated Java sources last reported per Maven root; see
    /// [`LspManager::notify_generated_sources`].
    generated_sources: Mutex<HashMap<PathBuf, HashMap<PathBuf, std::time::SystemTime>>>,
    /// `window/showMessage` texts already surfaced; servers repeat them on every restart/reconfigure.
    shown_messages: Mutex<HashSet<(String, String)>>,
    /// Original text of renames waiting for their post-rename TypeScript check.
    rename_baselines: Mutex<HashMap<u32, ts_rename_check::PendingBaseline>>,
    rename_baseline_next: std::sync::atomic::AtomicU32,
    /// go.mod files whose upgrades gopls has been asked to check this session.
    go_mod_checked: Mutex<HashSet<PathBuf>>,
    go_mod_queries: Mutex<go_mod::Queries>,
    /// Incremented when project files that Unity assembly definitions depend on change.
    workspace_revision: std::sync::atomic::AtomicU64,
    /// Cached shared Unity project model, keyed by workspace revision and exclusions.
    asmdef_cache: Mutex<unity_asmdef::Cache>,
    /// Lazy per-project Unity GUID-to-asset index for go-to-definition.
    unity_guids: Arc<Mutex<unity::GuidIndex>>,
    /// rust-analyzer's watched-file notifications, held for the VCS commands rewriting the working tree.
    watched_hold: watched_hold::Held<LspManager>,
    /// Last built-in diagnostics published for each `.asmdef` / `.asmref` document.
    asmdef_diagnostics: Mutex<HashMap<PathBuf, Vec<ide_core::Diagnostic>>>,
    /// Virtual (non-`file:`) URIs a server returned, by the server that owns them.
    virtual_origins: Mutex<HashMap<String, ide_core::ServerId>>,
    /// The provider of the last cached text for each `jdt:` URI.
    jdt_text_servers: Mutex<HashMap<String, ide_core::ServerId>>,
    /// Contents fetched for virtual URIs.
    virtual_docs: Mutex<HashMap<String, VirtualDocumentContent>>,
    /// Modification time of the archive behind a cached library class, so a jar
    /// replaced in place (a SNAPSHOT installed again) is read again.
    virtual_stamps: Mutex<HashMap<String, virtual_doc::ArchiveStamp>>,
    jdt_recovery_hook: RwLock<Option<Arc<JdtRecoveryFn>>>,
    jdt_recovery: tokio::sync::Mutex<()>,
    injections: injections::State,
    /// Open notebooks by path. Locked before `docs` when both are.
    notebooks: Mutex<HashMap<PathBuf, notebook::NotebookState>>,
    /// The HTML of open Razor documents, for Roslyn's HTML requests.
    razor: razor::State,
    /// Source archives attached via `java-analyzer/attachSources`, replayed after a server restart.
    attached_java_sources: Mutex<HashMap<PathBuf, PathBuf>>,
    java_classpath_revision: std::sync::atomic::AtomicU64,
    /// Called on a blocking worker when replayed Java source attachments rewrote stubs on disk.
    java_sources_replayed_hook: RwLock<Option<Arc<dyn Fn() + Send + Sync>>>,
}

/// Fetched virtual documents kept before the cache is reset.
const VIRTUAL_CACHE_LIMIT: usize = 256;

fn runtime_handle() -> tokio::runtime::Handle {
    static FALLBACK: std::sync::OnceLock<tokio::runtime::Runtime> = std::sync::OnceLock::new();
    tokio::runtime::Handle::try_current().unwrap_or_else(|_| {
        FALLBACK
            .get_or_init(|| {
                tokio::runtime::Builder::new_multi_thread()
                    .worker_threads(2)
                    .thread_name("ide-lsp")
                    .enable_all()
                    .build()
                    .expect("build ide-lsp runtime")
            })
            .handle()
            .clone()
    })
}

fn goto_is_empty(r: &Option<lsp::GotoDefinitionResponse>) -> bool {
    match r {
        None => true,
        Some(lsp::GotoDefinitionResponse::Scalar(_)) => false,
        Some(lsp::GotoDefinitionResponse::Array(v)) => v.is_empty(),
        Some(lsp::GotoDefinitionResponse::Link(v)) => v.is_empty(),
    }
}

/// Whether every target of `r` lies in `uri`, the document asked about. While its semantic
/// server loads, vtsls answers from a single-file syntax server: a name imported from another
/// module (`import { getValue } from './lib'`) leads to its own import. Such an answer counts as
/// incomplete, so it is asked again once loading ends; afterwards a same-file answer is final.
fn goto_only_in(r: &Option<lsp::GotoDefinitionResponse>, uri: &lsp::Uri) -> bool {
    let own = |target: &lsp::Uri| target == uri || uri::uri_to_path(target.as_str()) == uri::uri_to_path(uri.as_str());
    match r {
        None => false,
        Some(lsp::GotoDefinitionResponse::Scalar(l)) => own(&l.uri),
        Some(lsp::GotoDefinitionResponse::Array(v)) => !v.is_empty() && v.iter().all(|l| own(&l.uri)),
        Some(lsp::GotoDefinitionResponse::Link(v)) => !v.is_empty() && v.iter().all(|l| own(&l.target_uri)),
    }
}

/// Whether the caret is on the method name of a Java method reference (`Type::method`).
/// A method reference can name a functional interface's method through JDT's selection-based
/// definition when the referenced method is inherited, so ask the AST binding command instead.
fn java_method_reference_at(text: &DocText, pos: Pos) -> bool {
    let line = text.line(pos.line as usize);
    let mut utf16 = 0u32;
    let mut at = line.len();
    for (i, c) in line.char_indices() {
        if utf16 >= pos.col {
            at = i;
            break;
        }
        utf16 += c.len_utf16() as u32;
    }
    let before = line[..at].trim_end();
    let Some(colon) = before.rfind("::") else { return false };
    before[colon + 2..].trim_start().chars().all(|c| c.is_alphanumeric() || c == '_' || c == '$')
}

const TIMED_OUT: &str = " timed out";

/// Whether `e` is a request that got no answer in time (see `rpc_err`).
fn is_timeout(e: &IdeError) -> bool {
    e.kind == ErrorKind::Protocol && e.message.ends_with(TIMED_OUT)
}

fn rpc_err(server: &str, method: &str, e: RpcError) -> IdeError {
    match e {
        RpcError::Cancelled => IdeError::cancelled(),
        RpcError::Server { code, .. } if code == ide_jsonrpc::codes::CONTENT_MODIFIED => IdeError::cancelled(),
        RpcError::Closed => IdeError::unavailable(format!("{server} is not running")),
        RpcError::Timeout => IdeError::new(ErrorKind::Protocol, format!("{server}: {method}{TIMED_OUT}")),
        RpcError::Server { message, .. } => IdeError::new(ErrorKind::Protocol, format!("{server}: {message}")),
        RpcError::Protocol(m) => IdeError::new(ErrorKind::Protocol, format!("{server}: {m}")),
    }
}

/// Sends the user's `didOpen` for `path`, closing a transient copy of the file
/// first (one a references search opened).
fn user_did_open(server: &Server, run: &Running, path: &Path, uri: &lsp::Uri, params: Value) {
    if server.take_transient(path, run.generation)
        && let Err(e) = run.peer.notify("textDocument/didClose", json!({ "textDocument": { "uri": uri } }))
    {
        tracing::debug!("{}: didClose: {e}", server.name);
    }
    if let Err(e) = run.peer.notify("textDocument/didOpen", params) {
        tracing::debug!("{}: didOpen: {e}", server.name);
    }
}

/// No target for `feature`: names the running servers that lack it, so the UI can
/// tell "the server can't do this" from "no server is running" (the UI's
/// `unavailableText` matches the "… doesn't support …" wording).
/// vscode-css-language-server, which lists a selector's own rule among its references.
const CSS_SERVER: &str = "vscode-css-language-server";

fn unsupported(servers: &[Arc<Server>], feature: &str) -> IdeError {
    let running: Vec<&str> = servers.iter().filter(|s| s.running().is_some()).map(|s| s.name.as_str()).collect();
    if running.is_empty() {
        IdeError::unavailable(format!("no running language server supports {feature}"))
    } else {
        let servers = running.join(", ");
        IdeError::unavailable(format!("{servers} doesn't support {feature}"))
    }
}

// web-ls caches auto-import paths per file across didChangeConfiguration and
// didClose. Restart only for import preferences, replaying the open buffers.
fn web_ls_imports_changed(current: &LanguageServerConfig, next: &LanguageServerConfig) -> bool {
    if current.name != "web-ls" {
        return false;
    }
    let before = handler::all_settings(current);
    let after = handler::all_settings(next);
    ["js/ts", "typescript", "javascript"].iter().any(|&language| {
        let old = &before[language]["preferences"];
        let new = &after[language]["preferences"];
        [
            "importModuleSpecifier",
            "importModuleSpecifierEnding",
            "autoImportFileExcludePatterns",
            "autoImportSpecifierExcludeRegexes",
        ]
        .iter()
        .any(|&key| old[key] != new[key])
    })
}

/// Folds per-server results: any success wins over errors; errors surface only
/// when every server failed (cancellation first).
struct Outcome<T> {
    value: Option<T>,
    error: Option<IdeError>,
}

impl<T> Outcome<T> {
    fn new() -> Self {
        Self { value: None, error: None }
    }
    fn fail(&mut self, e: IdeError) {
        if e.kind == ErrorKind::Cancelled || self.error.is_none() {
            self.error = Some(e);
        }
    }
    fn finish(self, empty: T) -> IdeResult<T> {
        match (self.value, self.error) {
            (Some(v), _) => Ok(v),
            (None, Some(e)) => Err(e),
            (None, None) => Ok(empty),
        }
    }
}

/// How often a rename the server withdrew (`ContentModified`) is asked, and the pause between.
const RENAME_ATTEMPTS: u32 = 5;
const RENAME_RETRY_DELAY: std::time::Duration = std::time::Duration::from_millis(300);
/// How often a semantic tokens, inlay hints or code lens request the server withdrew
/// (`ContentModified`) is asked again, and the pause between.
const STALE_RETRIES: u32 = 2;
const STALE_RETRY_DELAY: std::time::Duration = std::time::Duration::from_millis(150);

/// Implementation requests of one line-marker pass in flight at once.
const IMPLEMENTATION_CONCURRENCY: usize = 4;

/// How a virtual document's content was decoded, and whether it can be
/// re-decoded ("Reload with Encoding").
struct Decoding {
    encoding: String,
    has_bom: bool,
    can_reload: bool,
}

/// A virtual document and the JDT server that supplied this copy of its text.
#[derive(Clone, Debug)]
pub struct VirtualDocumentContent {
    pub document: VirtualDocument,
    pub provider: Option<ide_core::ServerId>,
}

enum VirtualTextOrigin<'a> {
    Server(Option<ide_core::ServerId>),
    Jdt { target: &'a Target, replace: bool },
}

impl Decoding {
    /// Text the server decoded itself: no raw bytes here to re-read.
    fn server_text() -> Self {
        Decoding { encoding: "utf-8".into(), has_bom: false, can_reload: false }
    }
}

/// jdtls' source attachment of a `jdt:` class (`java.project.resolveSourceAttachment`).
struct SourceAttachment {
    path: Option<String>,
    encoding: Option<String>,
    can_edit_encoding: bool,
}

/// Reads a `jar:` document's source: an entry as is, a class from the sources
/// jar next to its binary. `encoding` decodes with it instead of detecting.
fn read_jar_source(
    uri: &str,
    encoding: Option<&str>,
    repository: Option<&MavenRepositoryFn>,
) -> Option<(String, ide_vfs::LoadedText)> {
    match library_source::parse(uri) {
        Some(e) if !e.entry.ends_with(".class") => {
            library_source::read_entry(&e.jar, &e.entry, encoding).map(|loaded| (e.entry, loaded))
        }
        Some(_) => library_source::class_source(uri, encoding, repository)
            .and_then(|(source, loaded)| Some((library_source::parse(&source)?.entry, loaded))),
        None => None,
    }
}

/// Library classes in `jar:` targets (the official Kotlin LSP) go to their source
/// in the artifact's sources jar when it is cached, at the declaration of the
/// name navigated from; [`LspManager::virtual_document`] serves it.
async fn library_sources(snap: &DocSnap, manager: &LspManager, pos: Pos, locs: Vec<Location>) -> Vec<Location> {
    let jar_class = |u: &str| u.starts_with("jar:") && u.ends_with(".class");
    // The path names the class's source file (`Db.kt`); the handle in the query, the class.
    let jdt_class = |u: &str| u.starts_with("jdt://contents/") && u.contains(".class");
    if !locs.iter().any(|l| l.uri.as_deref().is_some_and(|u| jar_class(u) || jdt_class(u))) {
        return locs;
    }
    let name = library_source::identifier_at(snap.text.line(pos.line as usize), pos.col).map(str::to_owned);
    let root = manager.project_root.clone();
    let repository = manager.maven_repository.read().clone();
    tokio::task::spawn_blocking(move || {
        locs.into_iter()
            .map(|loc| {
                // A class JDT finds in a project's class folder (Kotlin compiled for Java code):
                // the project's source file, not the decompiled class.
                if let Some(uri) = loc.uri.as_deref().filter(|u| jdt_class(u)) {
                    let source = library_source::folder_class(uri)
                        .and_then(|(package, class)| library_source::project_class_source(&root, &package, &class));
                    let Some(source) = source else { return loc };
                    let range = name
                        .as_deref()
                        .zip(std::fs::read_to_string(&source).ok())
                        .map(|(n, text)| library_source::declaration_range(&text, n))
                        .unwrap_or_default();
                    return Location { path: source.into(), range, uri: None };
                }
                let Some(uri) = loc.uri.as_deref().filter(|u| jar_class(u)) else {
                    return loc;
                };
                let Some((source, loaded)) = library_source::class_source(uri, None, repository.as_deref()) else {
                    return loc;
                };
                let range =
                    name.as_deref().map(|n| library_source::declaration_range(&loaded.text, n)).unwrap_or_default();
                Location { path: source.clone().into(), range, uri: Some(source) }
            })
            .collect()
    })
    .await
    .unwrap_or_default()
}

const JAVA_IMPLEMENTATIONS: &str = "openidea.java.implementations";

/// jdtls' locations of the implementations of the method at a position in the classes named
/// with it, for implementation classes in dependencies: its standard request puts those at the
/// start of the decompiled class instead of at the method.
const JAVA_IMPLEMENTATION_LOCATIONS: &str = "openidea.java.implementationLocations";
/// jdtls command (`java/java-usages`): the implementations of several types and methods of a
/// library class. The standard request searches the JDK too, for one of them at a time.
const JAVA_IMPLEMENTATION_MARKERS: &str = "openidea.java.implementationMarkers";

/// The answer of [`JAVA_IMPLEMENTATIONS`]: `complete` when the type is declared in the
/// sources, so no dependency can implement it.
#[derive(serde::Deserialize)]
struct SourceImplementations {
    locations: Vec<lsp::Location>,
    complete: bool,
}

/// The answer of [`JAVA_IMPLEMENTATION_LOCATIONS`]: one entry per requested class, `None` when
/// it has no implementation of the method.
#[derive(serde::Deserialize)]
struct TargetImplementations {
    locations: Vec<Option<lsp::Location>>,
}

/// Receives the implementations found so far, before a slower search for the rest.
type Partial<'a> = Option<&'a (dyn Fn(Vec<Location>) + Send + Sync)>;

/// Receives the references found so far, before a slower search for the rest.
pub type PartialReferences<'a> = Option<&'a (dyn Fn(References) + Send + Sync)>;

/// `first`, then those of `more` not in it (same file and start).
fn merge_locations(first: Vec<Location>, more: Vec<Location>) -> Vec<Location> {
    let mut seen: HashSet<(PathBuf, Pos)> = first.iter().map(|l| (l.path.to_path_buf(), l.range.start)).collect();
    let mut out = first;
    out.extend(more.into_iter().filter(|l| seen.insert((l.path.to_path_buf(), l.range.start))));
    out
}

/// Normalizes URIs and clamps positions on an incoming LSP 3.17 `$/progress` partial
/// references payload, parsing per element so one malformed item never drops a whole batch.
fn parse_partial_locations(mut val: Value, conv: &convert::Conv<'_>, server_name: &str) -> Vec<Location> {
    virtual_doc::normalize_uris(&mut val);
    convert::clamp_positions(&mut val);
    let Value::Array(items) = val else {
        if !val.is_null() {
            tracing::warn!("{server_name}: ignoring non-array partial references payload");
        }
        return Vec::new();
    };
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        match serde_json::from_value::<lsp::Location>(item) {
            Ok(loc) => {
                if let Some(converted) = conv.location(&loc) {
                    out.push(converted);
                }
            }
            Err(e) => {
                tracing::warn!("{server_name}: skipping invalid partial reference location: {e}");
            }
        }
    }
    out
}

/// Time between two updates of a streamed usage list. Every update carries the whole list, so the
/// time grows with it: a search with tens of thousands of usages doesn't keep resending them.
fn partial_interval(shown: usize) -> Duration {
    const BASE: Duration = Duration::from_millis(60);
    const LOCATIONS_PER_STEP: usize = 1000;
    BASE * u32::try_from(shown / LOCATIONS_PER_STEP).unwrap_or(u32::MAX).clamp(1, 50)
}

fn goto_method(kind: GotoKind) -> (&'static str, &'static str, &'static str) {
    match kind {
        GotoKind::Definition => ("textDocument/definition", "definitionProvider", "go to definition"),
        GotoKind::Declaration => ("textDocument/declaration", "declarationProvider", "go to declaration"),
        GotoKind::TypeDefinition => ("textDocument/typeDefinition", "typeDefinitionProvider", "go to type definition"),
        GotoKind::Implementation => ("textDocument/implementation", "implementationProvider", "go to implementation"),
    }
}

impl LspManager {
    pub fn new(project_root: PathBuf, languages: Arc<LanguageRegistry>, sink: SharedSink) -> Arc<Self> {
        Self::with_launcher(project_root, languages, sink, Arc::new(ProcessLauncher))
    }

    /// Like [`LspManager::new`] with a custom way of starting servers (tests, remote setups).
    pub fn with_launcher(
        project_root: PathBuf,
        languages: Arc<LanguageRegistry>,
        sink: SharedSink,
        launcher: Arc<dyn Launcher>,
    ) -> Arc<Self> {
        Arc::<Self>::new_cyclic(|me| Self {
            me: me.clone(),
            project_root,
            content_roots: RwLock::new(Vec::new()),
            jdtls_import_roots: RwLock::new(Vec::new()),
            own_maven_modules: RwLock::new(Vec::new()),
            linked_build_roots: RwLock::new(Vec::new()),
            next_linked_build_roots: Mutex::new(None),
            java_build_exclusions: RwLock::new(ide_vfs::ExcludeMatcher::new(&[])),
            java_workspace_projects: RwLock::new(Vec::new()),
            java_workspace_members: RwLock::new(Vec::new()),
            languages,
            sink: {
                let me = me.clone();
                Arc::new(move |event| {
                    if let Some(mgr) = me.upgrade() {
                        if let Some(event) = mgr.map_injected_event(event) {
                            sink.emit(event);
                        }
                    } else {
                        sink.emit(event);
                    }
                })
            },
            launcher,
            runtime: runtime_handle(),
            servers: Mutex::new(Vec::new()),
            docs: Mutex::new(HashMap::new()),
            swapped: Mutex::new(HashMap::new()),
            served: Mutex::new(HashMap::new()),
            revision_busy: Mutex::new(HashMap::new()),
            revision_versions: Mutex::new(HashMap::new()),
            apply_edit_hook: RwLock::new(None),
            applied_edits: tokio::sync::broadcast::channel(64).0,
            config_hook: RwLock::new(None),
            prepare_hook: RwLock::new(None),
            servers_hook: RwLock::new(None),
            restart_hook: RwLock::new(None),
            dockerfile_probe_hook: RwLock::new(None),
            dockerfile_probe_inflight: Arc::new(AtomicBool::new(false)),
            candidates_hook: RwLock::new(None),
            excludes_hook: RwLock::new(None),
            script_libraries: Mutex::default(),
            watch_roots_hook: RwLock::new(None),
            jdtls_shared_hook: RwLock::new(None),
            locale_hook: RwLock::new(None),
            maven_repository: RwLock::new(None),
            requests_blocked_hook: RwLock::new(None),
            jdtls_workspace: Mutex::new(Default::default()),
            java_build_coordinator: RwLock::new(Arc::default()),
            reconfigure_lock: tokio::sync::Mutex::new(()),
            shutting_down: AtomicBool::new(false),
            execution_allowed: AtomicBool::new(true),
            loose_files: RwLock::new(None),
            java_usages_warned: AtomicBool::new(false),
            debug_servers: Mutex::new(HashMap::new()),
            configuration_cache: Arc::new(Mutex::new(Default::default())),
            generated_sources: Mutex::new(HashMap::new()),
            shown_messages: Mutex::new(HashSet::new()),
            rename_baselines: Mutex::new(HashMap::new()),
            rename_baseline_next: std::sync::atomic::AtomicU32::new(1),
            go_mod_checked: Mutex::new(HashSet::new()),
            go_mod_queries: Mutex::new(go_mod::Queries::default()),
            workspace_revision: Default::default(),
            asmdef_cache: Mutex::new(unity_asmdef::Cache::default()),
            unity_guids: Arc::new(Mutex::new(unity::GuidIndex::default())),
            watched_hold: Default::default(),
            asmdef_diagnostics: Mutex::new(HashMap::new()),
            virtual_origins: Mutex::new(HashMap::new()),
            jdt_text_servers: Mutex::new(HashMap::new()),
            virtual_docs: Mutex::new(HashMap::new()),
            virtual_stamps: Mutex::new(HashMap::new()),
            jdt_recovery_hook: RwLock::new(None),
            jdt_recovery: tokio::sync::Mutex::new(()),
            injections: injections::State::default(),
            notebooks: Mutex::new(HashMap::new()),
            razor: razor::State::default(),
            attached_java_sources: Mutex::new(HashMap::new()),
            java_classpath_revision: Default::default(),
            java_sources_replayed_hook: RwLock::new(None),
        })
    }

    // ---- server lookup & lifecycle ----

    pub fn set_content_roots(&self, roots: Vec<PathBuf>) {
        let changed = {
            let mut current = self.content_roots.write();
            let changed = *current != roots;
            *current = roots;
            changed
        };
        if changed
            && self.desired_jdtls_workspace().0
            && let Some(me) = self.me.upgrade()
        {
            me.reconfigure_soon();
        }
    }

    /// Directories of Maven projects linked from outside the opened root. The jdtls
    /// rooted at the opened project scans them together with that root. An empty list
    /// leaves discovery as the single `rootUri` scan.
    pub fn set_jdtls_import_roots(&self, mut roots: Vec<PathBuf>) {
        roots.retain(|root| root.is_absolute() && root.is_dir() && !root.starts_with(&self.project_root));
        roots.sort();
        roots.dedup();
        let changed = {
            let mut current = self.jdtls_import_roots.write();
            let changed = *current != roots;
            *current = roots;
            changed
        };
        if changed && let Some(me) = self.me.upgrade() {
            me.reconfigure_soon();
            // java-analyzer imports its workspace folders on initialization.
            // Link/unlink also changes which server owns an external file.
            if self.servers.lock().iter().any(|s| s.name == "java-analyzer") {
                self.runtime.spawn(async move { me.restart_java_analyzer().await });
            }
        }
    }

    /// Which of the next [`Self::set_jdtls_import_roots`] the project's own POM lists as modules.
    pub fn set_own_maven_modules(&self, modules: Vec<PathBuf>) {
        *self.own_maven_modules.write() = modules;
    }

    /// Folders whose build markers must not start a separate Java server.
    pub fn set_java_build_exclusions(&self, globs: &[String]) {
        *self.java_build_exclusions.write() = ide_vfs::ExcludeMatcher::new(globs);
    }

    /// Whether `path`, a removed file or folder, held one of the [`Self::set_linked_build_roots`].
    pub fn holds_linked_build(&self, path: &Path) -> bool {
        let current = self.linked_build_roots.read();
        let next = self.next_linked_build_roots.lock();
        next.as_ref().unwrap_or(&current).iter().any(|build| build.starts_with(path))
    }

    /// The Maven and Gradle builds inside the opened root ([`Self::linked_build_roots`]).
    pub fn set_linked_build_roots(&self, mut roots: Vec<PathBuf>) {
        roots.sort();
        roots.dedup();
        // Running java-analyzers change routes in `reconfigure`, which moves the open files with them.
        let changed = {
            let servers = self.servers.lock();
            let mut current = self.linked_build_roots.write();
            // One build is served alike whether it is listed or not.
            let changed = shared_builds(&current) != shared_builds(&roots);
            if changed && servers.iter().any(|s| s.name == "java-analyzer") {
                *self.next_linked_build_roots.lock() = Some(roots);
            } else {
                *self.next_linked_build_roots.lock() = None;
                *current = roots;
            }
            changed
        };
        if changed && let Some(me) = self.me.upgrade() {
            me.reconfigure_soon();
        }
    }

    /// Applies the last [`Self::set_linked_build_roots`]: the own server of a build that now shares
    /// one stops, and so does a shared server no build shares any more. Runs under `reconfigure_lock`.
    async fn apply_linked_build_roots(&self) {
        let (roots, left) = {
            let mut current = self.linked_build_roots.write();
            let Some(roots) = self.next_linked_build_roots.lock().take() else { return };
            let mut left = shared_builds(&current).to_vec();
            left.retain(|build| !shared_builds(&roots).contains(build));
            *current = roots.clone();
            (roots, left)
        };
        // A server with only library sources open has no project file that says where they go.
        let library_only: Vec<ide_core::ServerId> = {
            let docs = self.docs.lock();
            let ids = |library| {
                let docs = docs.values().filter(move |d| self.is_library(&d.path) == library);
                docs.flat_map(|d| d.servers.iter().map(|a| a.server.id)).collect::<Vec<_>>()
            };
            let project = ids(false);
            ids(true).into_iter().filter(|id| !project.contains(id)).collect()
        };
        self.replace_java_analyzers(|s| {
            s.java_workspace_folders.is_none()
                && !library_only.contains(&s.id)
                && ide_core::canonicalize(&s.root).is_ok_and(|root| {
                    // An opened folder that is a project itself serves every file in it either way.
                    let shared = shared_builds(&roots).iter().any(|build| s.root == self.project_root_for(build));
                    !shared
                        && left.iter().any(|build| {
                            *build != root
                                && s.root == self.project_root_for(build)
                                && launch::marked_root(&s.root, &s.root, &s.config.root_markers).is_none()
                        })
                        || {
                            // Its files may belong to a build that appeared above it.
                            let project = self.project_root_for(&root);
                            let build = launch::marked_root(&project, &root, &s.config.root_markers);
                            s.root != project && shared_builds(&roots).contains(&build.unwrap_or(root))
                        }
                })
        })
        .await;
    }

    /// The projects of the workspace window ([`Self::java_workspace_projects`]). Their folders are
    /// resolved when the members are picked, so a folder created later still joins.
    pub fn set_java_workspace_projects(&self, mut projects: Vec<PathBuf>) {
        projects.sort();
        projects.dedup();
        *self.java_workspace_projects.write() = projects;
        self.recheck_java_workspace_members();
    }

    /// Creations and removals can change which workspace projects have a `pom.xml`.
    pub fn java_build_files_changed<'a>(&self, paths: impl IntoIterator<Item = &'a PathBuf>) {
        let relevant = {
            let projects = self.java_workspace_projects.read();
            let members = self.java_workspace_members.read();
            !projects.is_empty()
                && paths.into_iter().any(|path| {
                    if projects.contains(path) || members.contains(path) {
                        return true;
                    }
                    let Some(parent) =
                        path.parent().filter(|_| path.file_name().is_some_and(|n| n.eq_ignore_ascii_case("pom.xml")))
                    else {
                        return false;
                    };
                    // A removed directory can only match its declared or previously resolved path.
                    projects.iter().chain(members.iter()).any(|dir| dir == parent)
                        || ide_core::canonicalize(parent).is_ok_and(|parent| {
                            projects.iter().any(|dir| ide_core::canonicalize(dir).is_ok_and(|dir| dir == parent))
                        })
                })
        };
        if relevant {
            self.recheck_java_workspace_members();
        }
    }

    /// Updates [`Self::java_workspace_members`]. java-analyzer gets its workspace folders only when
    /// it starts, so a changed set restarts it: open files attach to the servers the new set picks.
    fn recheck_java_workspace_members(&self) {
        let changed = {
            let projects = self.java_workspace_projects.read();
            let mut current = self.java_workspace_members.write();
            let mut members: Vec<_> = projects
                .iter()
                .filter_map(|p| ide_core::canonicalize(p).ok())
                .filter(|p| p.join("pom.xml").is_file())
                .collect();
            members.sort();
            members.dedup();
            if members.len() < 2 {
                members.clear();
            }
            let changed = *current != members;
            *current = members;
            changed
        };
        if changed
            && self.servers.lock().iter().any(|s| s.name == "java-analyzer")
            && let Some(me) = self.me.upgrade()
        {
            self.runtime.spawn(async move { me.restart_java_analyzer().await });
        }
    }

    async fn restart_java_analyzer(&self) {
        let _reconfigure = self.reconfigure_lock.lock().await;
        self.replace_java_analyzers(|_| true).await;
    }

    /// Stops the `stale` java-analyzers and attaches the open files to the servers they get now.
    async fn replace_java_analyzers(&self, stale: impl Fn(&Server) -> bool) {
        // Like `reconfigure`, under its lock: no start races a reconfiguration, and none follows a shutdown.
        if self.shutting_down.load(Ordering::Acquire) || !self.execution_allowed.load(Ordering::Acquire) {
            return;
        }
        let (retired, libraries) = {
            let _gate = self.injections.gate.lock();
            let mut servers = self.servers.lock();
            let retired: Vec<_> = servers.iter().filter(|s| s.name == "java-analyzer" && stale(s)).cloned().collect();
            let gone = |s: &Arc<Server>| retired.iter().any(|r| r.id == s.id);
            servers.retain(|s| !gone(s));
            let mut docs = self.docs.lock();
            // Library sources follow a project file of the server they were on.
            let mut libraries: Vec<(DocId, LanguageId, PathBuf)> = Vec::new();
            for (id, d) in docs.iter().filter(|(_, d)| self.is_library(&d.path)) {
                let Some(server) = d.servers.iter().map(|a| &a.server).find(|s| gone(s)) else { continue };
                let on_it =
                    |p: &&DocState| p.servers.iter().any(|a| a.server.id == server.id) && !self.is_library(&p.path);
                if let Some(project) = docs.values().find(on_it) {
                    libraries.push((*id, project.language.clone(), project.path.clone()));
                }
            }
            for doc in docs.values_mut() {
                doc.servers.retain(|a| !gone(&a.server));
            }
            (retired, libraries)
        };
        if retired.is_empty() {
            return;
        }
        for server in &retired {
            self.stop_instance(server, true).await;
        }
        self.forget(&retired);
        for (id, language, path) in libraries {
            let _gate = self.injections.gate.lock();
            let Some(server) = self.servers_for(&language, &path).into_iter().find(|s| s.name == "java-analyzer")
            else {
                continue;
            };
            if let Some(d) = self.docs.lock().get_mut(&id)
                && !d.servers.iter().any(|a| a.server.name == server.name)
            {
                let mut attached = Attached { server: server.clone(), opened_gen: None };
                self.open_attachment(d, &mut attached);
                d.servers.push(attached);
            }
            self.ensure_started(&server);
        }
        self.attach_fallbacks();
        // Stopping cleared the diagnostics of files that may be open on another java-analyzer by now.
        let running: Vec<_> = self.servers.lock().iter().filter(|s| s.name == "java-analyzer").cloned().collect();
        for server in running {
            self.resend_server_diagnostics(&server);
        }
    }

    /// The Java server root for a build marker, including the case of one java-analyzer
    /// shared by several Maven or Gradle builds; `project` is the root holding the file. java-analyzer
    /// imports one workspace: with several builds side by side in the opened
    /// folder, their files are served from the opened root (which the server scans for every
    /// project), and in a workspace window the members' files are served from the window's
    /// root, which imports every member (#8224).
    fn java_route(&self, cfg: &LanguageServerConfig, root: PathBuf, project: &Path) -> (PathBuf, Option<Vec<PathBuf>>) {
        if matches!(cfg.name.as_str(), "java-analyzer" | "jdtls")
            && root != project
            && (root
                .strip_prefix(&self.project_root)
                .is_ok_and(|rel| self.java_build_exclusions.read().is_excluded(rel))
                || root.ancestors().take_while(|dir| *dir != project).any(ide_core::project_roots::is_linked_worktree))
        {
            return (project.to_path_buf(), None);
        }
        if cfg.name != "java-analyzer" {
            return (root, None);
        }
        let Ok(marked) = ide_core::canonicalize(&root) else { return (root, None) };
        {
            let members = self.java_workspace_members.read();
            if !members.is_empty()
                && ide_core::canonicalize(project).is_ok_and(|project| {
                    members.contains(&project)
                        && (marked == project || (marked.starts_with(&project) && marked.join("pom.xml").is_file()))
                })
            {
                return (self.project_root.clone(), Some(members.clone()));
            }
        }
        let linked = self.linked_build_roots.read();
        // A single in-window Maven reactor plus an explicit external reactor
        // is also a shared workspace, even if the opened folder has no POM.
        let external = project == self.project_root
            && !self.jdtls_import_roots.read().is_empty()
            && (marked == project || linked.contains(&marked));
        (if shared_builds(&linked).contains(&marked) || external { project.to_path_buf() } else { root }, None)
    }

    pub fn jdtls_import_roots(&self) -> Vec<PathBuf> {
        self.jdtls_import_roots.read().clone()
    }

    /// Coordinates Java builders across all project windows of the host.
    pub fn set_java_build_coordinator(&self, coordinator: Arc<JavaBuildCoordinator>) {
        *self.java_build_coordinator.write() = coordinator;
    }

    /// Shares JDT LS within this manager; callers reconfigure after the hook's value changes.
    pub fn set_jdtls_shared_hook(&self, hook: Box<JdtlsSharedFn>) {
        *self.jdtls_shared_hook.write() = Some(Arc::from(hook));
    }

    /// Provides the UI locale (`appearance.locale`) sent in LSP `initialize.locale`.
    /// Callers invoke [`Self::reconfigure`] when the locale changes so running servers restart.
    pub fn set_locale_hook(&self, hook: Box<LocaleFn>) {
        *self.locale_hook.write() = Some(Arc::from(hook));
    }

    /// Resolve the current local repository on the blocking source lookup thread.
    pub fn set_maven_repository_hook(&self, hook: Box<MavenRepositoryFn>) {
        *self.maven_repository.write() = Some(Arc::from(hook));
    }

    /// Read before each request to a package registry that the user did not ask for.
    pub fn set_requests_blocked_hook(&self, hook: Box<RequestsBlockedFn>) {
        *self.requests_blocked_hook.write() = Some(Arc::from(hook));
    }

    fn background_requests_blocked(&self) -> bool {
        self.requests_blocked_hook.read().as_ref().is_some_and(|hook| hook())
    }

    fn current_locale(&self) -> String {
        self.locale_hook.read().as_ref().map(|hook| lsp_locale(&hook())).unwrap_or_else(|| "en".into())
    }

    fn desired_jdtls_workspace(&self) -> (bool, Vec<PathBuf>) {
        let shared = self.jdtls_shared_hook.read().as_ref().is_some_and(|hook| hook());
        let mut roots = Vec::new();
        if shared {
            roots.push(self.project_root.clone());
            for root in self.content_roots.read().iter() {
                if root.is_absolute() && root.is_dir() && !roots.contains(root) {
                    roots.push(root.clone());
                }
            }
        }
        (shared, roots)
    }

    fn jdtls_workspace_state(&self) -> parking_lot::MutexGuard<'_, JdtlsWorkspace> {
        let mut state = self.jdtls_workspace.lock();
        if !state.initialized {
            (state.shared, state.roots) = self.desired_jdtls_workspace();
            state.initialized = true;
        }
        state
    }

    fn server_workspace_roots(&self, server: &Server) -> Vec<PathBuf> {
        if server.name == "kotlin-language-server"
            && let Some(roots) = server.instance_config().env.get("OPENIDEA_ANDROID_ROOTS")
        {
            return std::env::split_paths(roots).collect();
        }
        if is_local_jdtls(&server.config) {
            let state = self.jdtls_workspace_state();
            if state.shared {
                return state.roots.clone();
            }
            // The opened project's server also scans linked external Maven projects.
            // Other in-root builds keep their own server and their own root.
            if server.root == self.project_root {
                return self.project_and_import_roots();
            }
        }
        // The members only: a container window's own folder holds no sources, and an attached
        // workspace's opened project is one of the members.
        let mut roots = server.java_workspace_folders.clone().unwrap_or_else(|| vec![server.root.clone()]);
        if server.name == "java-analyzer" {
            self.extend_analyzer_roots(server, &mut roots);
        }
        roots
    }

    fn project_and_import_roots(&self) -> Vec<PathBuf> {
        let mut roots = vec![self.project_root.clone()];
        for root in self.jdtls_import_roots.read().iter() {
            if root.is_absolute() && root.is_dir() && !roots.contains(root) {
                roots.push(root.clone());
            }
        }
        roots
    }

    fn imports_external_java(&self, config: &LanguageServerConfig, path: &Path) -> bool {
        (is_local_jdtls(config) || config.name == "java-analyzer")
            && self.jdtls_import_roots.read().iter().any(|root| path.starts_with(root))
    }

    /// Files edited without a project: each is served only while `trusted` says so, from its own
    /// folder and without workspace folders, so a server's project is the open files.
    pub fn set_loose_files(&self, trusted: Box<FileTrustFn>) {
        *self.loose_files.write() = Some(Arc::from(trusted));
    }

    /// Whether language servers may see the file at `path`.
    fn may_serve(&self, path: &Path) -> bool {
        let trusted = self.loose_files.read().clone();
        trusted.is_none_or(|trusted| trusted(path))
    }

    fn project_root_for(&self, path: &Path) -> PathBuf {
        if self.loose_files.read().is_some() {
            return path.parent().unwrap_or(&self.project_root).to_path_buf();
        }
        self.content_roots
            .read()
            .iter()
            .chain(std::iter::once(&self.project_root))
            .filter(|root| path.starts_with(root))
            .max_by_key(|root| root.components().count())
            .cloned()
            .unwrap_or_else(|| self.project_root.clone())
    }

    /// `path` as the project's roots spell it ([`ide_language::project_spelling`]).
    fn in_project_spelling<'a>(&self, path: &'a Path) -> std::borrow::Cow<'a, Path> {
        ide_language::project_spelling(path, |p| p.starts_with(self.project_root_for(p)))
    }

    /// Whether `path` is outside the project: a library source, served by some project's server.
    fn is_library(&self, path: &Path) -> bool {
        let path = self.in_project_spelling(path);
        !path.starts_with(self.project_root_for(&path))
    }

    fn server_for(&self, cfg: &LanguageServerConfig, language: &LanguageId, path: &Path) -> Arc<Server> {
        let shared = is_local_jdtls(cfg).then(|| self.jdtls_workspace_state());
        let project = self.project_root_for(path);
        let android = kotlin_lsp::android_source_set(&cfg.name, &project, path);
        let mut servers = self.servers.lock();
        let sketch = (cfg.name == arduino::SERVER).then(|| arduino::sketch_root(&project, path)).flatten();
        let (root, java_workspace_folders) =
            if shared.as_ref().is_some_and(|state| state.shared) || self.imports_external_java(cfg, path) {
                // One server for the opened root and an explicitly linked Maven
                // project, so completion and navigation see the live source graph.
                // Preserve the shared Maven workspace route rather than creating
                // a second analyzer at the same root for external source files.
                let folders = if cfg.name == "java-analyzer" {
                    let members = self.java_workspace_members.read();
                    (!members.is_empty()).then(|| members.clone())
                } else {
                    None
                };
                (self.project_root.clone(), folders)
            } else {
                sketch
                    .or_else(|| launch::find_root(&project, path, &cfg.root_markers))
                    .map(|root| self.java_route(cfg, root, &project))
                    .unwrap_or_else(|| {
                        // A configuration probe can register a root without starting it. Opening
                        // library sources should reuse a live module before importing that root.
                        servers
                            .iter()
                            .filter(|s| s.name == cfg.name)
                            .min_by_key(|s| (!s.is_starting() && s.running().is_none(), s.root != self.project_root))
                            .map(|s| (s.root.clone(), s.java_workspace_folders.clone()))
                            .unwrap_or_else(|| (self.project_root.clone(), None))
                    })
            };
        if let Some(s) = servers.iter().find(|s| {
            s.name == cfg.name
                && s.root == root
                && s.java_workspace_folders == java_workspace_folders
                && (cfg.name != "kotlin-language-server" || s.config.env.get(ANDROID_SOURCE_SET) == android.as_ref())
        }) {
            if !path.starts_with(&project) {
                tracing::debug!(
                    server = ?s.id,
                    name = %s.name,
                    root = %s.root.display(),
                    "reusing language server for external file"
                );
            }
            let s = s.clone();
            drop(servers);
            if s.add_language(language) {
                s.announce_languages(&self.sink);
            }
            return s;
        }
        let mut config = cfg.clone();
        if let Some(src) = android {
            config.env.insert(ANDROID_SOURCE_SET.into(), src);
        }
        let mut server = Server::new(config, root, language.clone());
        server.java_workspace_folders = java_workspace_folders;
        let server = Arc::new(server);
        tracing::debug!(
            server = ?server.id,
            name = %server.name,
            root = %server.root.display(),
            external = !path.starts_with(&project),
            "created language server route"
        );
        servers.push(server.clone());
        server
    }

    /// The servers serving `path`: every regular one, and each `fallback` one
    /// only while all servers listed before it have given up (missing, not
    /// launchable, or crashed for good). One that requires a root marker serves
    /// only files below one, and stands in for no other. One that a server before
    /// it `replaces` is left out while that server serves the file.
    fn servers_for(&self, language: &LanguageId, path: &Path) -> Vec<Arc<Server>> {
        if !self.may_serve(path) {
            return Vec::new();
        }
        let mut out = self.declared_servers_for(language, path, true);
        let path = &*self.in_project_spelling(path);
        for server in self.servers.lock().iter().filter(|s| s.config.dynamic_documents && path.starts_with(&s.root)) {
            if !out.iter().any(|s| s.id == server.id)
                && server.instance().is_some_and(|run| run.documents.read().opens(language.as_str(), path))
            {
                server.add_language(language);
                out.push(server.clone());
            }
        }
        out
    }

    fn declared_servers_for(&self, language: &LanguageId, path: &Path, allow_joins: bool) -> Vec<Arc<Server>> {
        let path = &*self.in_project_spelling(path);
        if let Some(servers) = self.arduino_servers(language, path) {
            return servers;
        }
        let mut out = Vec::new();
        let mut available_before = false;
        let mut replaced: Vec<String> = Vec::new();
        for sc in &self.language_servers(language) {
            if !self.in_scope(sc, path) {
                continue;
            }
            if let Some(host) = sc.joins.as_deref().map(LanguageId::new).filter(|host| host != language) {
                // The instance that serves the other language here, when this server is that one.
                if allow_joins
                    && let Some(server) =
                        self.declared_servers_for(&host, path, false).into_iter().find(|s| s.name == sc.name)
                {
                    server.add_language(language);
                    out.push(server);
                }
                continue;
            }
            if (sc.fallback && available_before) || replaced.contains(&sc.name) {
                continue;
            }
            let server = self.server_for(sc, language, path);
            available_before |= !sc.require_root_marker && !server.gave_up();
            if !server.gave_up() {
                replaced.extend(sc.replaces.iter().cloned());
            }
            out.push(server);
        }
        out
    }

    /// Whether `sc` may serve `path` at all: below a root marker when it needs one
    /// (also when it only joins another language's server), and among its `files`.
    fn in_scope(&self, sc: &LanguageServerConfig, path: &Path) -> bool {
        if (sc.require_root_marker || sc.joins.is_some())
            && launch::marked_root(&self.project_root_for(path), path, &sc.root_markers).is_none()
        {
            return false;
        }
        sc.files.is_empty() || {
            let path = path.to_string_lossy().replace('\\', "/");
            sc.files.iter().any(|pattern| {
                globset::GlobBuilder::new(pattern)
                    .literal_separator(true)
                    .build()
                    .is_ok_and(|glob| glob.compile_matcher().is_match(&path))
            })
        }
    }

    /// Starts the servers a language of `path` joins, and the ones listed before
    /// them there: whether a joined server serves the file is known once those
    /// before it run or turn out to be missing.
    fn wake_joined(&self, language: &LanguageId, path: &Path) {
        if !self.may_serve(path) {
            return;
        }
        let path = &*self.in_project_spelling(path);
        for sc in self.language_servers(language).iter().filter(|sc| sc.joins.is_some() && self.in_scope(sc, path)) {
            let host = LanguageId::new(sc.joins.as_deref().unwrap_or_default());
            if &host == language {
                continue;
            }
            let chain = self.language_servers(&host);
            let upto = chain.iter().position(|c| c.name == sc.name).map_or(0, |at| at + 1);
            for server in self.declared_servers_for(&host, path, false) {
                if chain[..upto].iter().any(|c| c.name == server.name) {
                    self.ensure_started(&server);
                }
            }
        }
    }

    /// The definitions of the servers `language` uses.
    fn language_servers(&self, language: &LanguageId) -> Vec<LanguageServerConfig> {
        if !self.execution_allowed.load(Ordering::Acquire) {
            return Vec::new();
        }
        let Some(cfg) = self.languages.get(language) else { return Vec::new() };
        match self.servers_hook.read().clone() {
            Some(hook) => hook(language, &cfg.language_servers),
            None => cfg.language_servers,
        }
    }

    /// A server turned out to be missing: attach the fallbacks it was hiding
    /// to the open documents (and start them). Also attaches servers newly
    /// enabled in settings.
    fn attach_fallbacks(&self) {
        let _gate = self.injections.gate.lock();
        let open: Vec<(DocId, LanguageId, PathBuf)> = self
            .docs
            .lock()
            .iter()
            .filter(|(_, d)| d.notebook.is_none() && virtual_doc::scheme(d.uri.as_str()) != "jdt")
            .map(|(id, d)| (*id, d.language.clone(), d.path.clone()))
            .collect();
        let wanted: Vec<(DocId, Vec<Arc<Server>>)> =
            open.into_iter().map(|(id, language, path)| (id, self.servers_for(&language, &path))).collect();
        let mut start = Vec::new();
        let mut opened = Vec::new();
        {
            let mut docs = self.docs.lock();
            for (id, servers) in wanted {
                let Some(d) = docs.get_mut(&id) else { continue };
                let library = self.is_library(&d.path);
                for server in &servers {
                    if d.servers.iter().any(|a| {
                        a.server.id == server.id
                            // A library source has no server of its own: it stays on the one it has.
                            || (library
                                && server.name == "java-analyzer"
                                && a.server.name == server.name
                                && (a.server.is_starting() || a.server.running().is_some()))
                    }) {
                        continue;
                    }
                    let mut attached = Attached { server: server.clone(), opened_gen: None };
                    if let Some(run) = server.running() {
                        if run.opens_document(&d.language, &d.path) {
                            let language_id = self.languages.server_language_id(&d.language, &server.name);
                            user_did_open(server, &run, &d.path, &d.uri, d.did_open_params(&language_id));
                        }
                        attached.opened_gen = Some(run.generation);
                        opened.push((id, server.clone()));
                    }
                    d.servers.push(attached);
                    if !start.iter().any(|s: &Arc<Server>| s.id == server.id) {
                        start.push(server.clone());
                    }
                }
                // In definition order: the first server answers hover, rename and symbols.
                d.servers.sort_by_key(|a| servers.iter().position(|s| s.id == a.server.id).unwrap_or(usize::MAX));
            }
        }
        for (doc, server) in opened {
            self.schedule_pull(doc, Some(&server), Duration::ZERO);
        }
        for server in self.attach_notebook_servers() {
            if !start.iter().any(|s| s.id == server.id) {
                start.push(server);
            }
        }
        for server in &start {
            self.ensure_started(server);
        }
        self.schedule_jdt_recovery();
    }

    fn schedule_jdt_recovery(&self) {
        let Some(replace) = self.jdt_recovery_hook.read().clone() else { return };
        let registered = self.servers.lock().clone();
        if self.docs.lock().values().any(|d| d.orphaned_jdt(&registered))
            && let Some(me) = self.me.upgrade()
        {
            self.runtime.spawn(async move { me.recover_jdt_documents(replace).await });
        }
    }

    async fn recover_jdt_documents(self: Arc<Self>, replace: Arc<JdtRecoveryFn>) {
        let _recovery = self.jdt_recovery.lock().await;
        let (registered, orphans) = {
            // Wait for workspace recreation to finish before choosing a successor.
            let _reconfigure = self.reconfigure_lock.lock().await;
            if self.shutting_down.load(Ordering::Acquire) || !self.execution_allowed.load(Ordering::Acquire) {
                return;
            }
            let _gate = self.injections.gate.lock();
            let registered = self.servers.lock().clone();
            let orphans: Vec<_> = self
                .docs
                .lock()
                .iter_mut()
                .filter(|(_, d)| d.orphaned_jdt(&registered))
                .map(|(id, d)| {
                    // A later restart of a failed instance must re-fetch the
                    // class as well, even if it keeps its registered identity.
                    d.servers.clear();
                    (*id, d.uri.as_str().to_owned())
                })
                .collect();
            (registered, orphans)
        };
        if orphans.is_empty() {
            return;
        }
        if !registered.iter().any(|s| {
            (s.running().is_some() || s.is_starting()) && s.languages().iter().any(|lang| lang.as_str() == "java")
        }) {
            self.start_jdt_recovery_server();
        }
        for (doc, uri) in orphans {
            let Ok(content) = self.refresh_virtual(doc, &uri).await else {
                // The running modules may no longer know this class. A ready
                // workspace server schedules another recovery pass.
                self.start_jdt_recovery_server();
                continue;
            };
            let Some(provider) = content.provider else { continue };
            let manager = self.clone();
            let replace = replace.clone();
            let _ = tokio::task::spawn_blocking(move || {
                replace(doc, content, &|| {
                    let registered = manager.servers.lock().clone();
                    registered.iter().any(|s| s.id == provider && s.running().is_some())
                        && manager.docs.lock().get(&doc).is_some_and(|d| d.orphaned_jdt(&registered))
                });
            })
            .await;
        }
    }

    fn start_jdt_recovery_server(&self) {
        if !self.project_root.is_dir() {
            return;
        }
        let java = LanguageId::new("java");
        if let Some(config) = self
            .language_servers(&java)
            .into_iter()
            .find(|c| c.name == jdtls::SERVER && self.in_scope(c, &self.project_root))
        {
            let server = self.server_for(&config, &java, &self.project_root);
            self.ensure_started(&server);
        }
    }

    /// Reconciles open documents when a server registers or withdraws a selector.
    fn document_selectors_changed(&self) {
        if let Some(me) = self.me.upgrade() {
            self.runtime.spawn(async move { me.fallbacks_take_over().await });
        }
    }

    fn ensure_started(&self, server: &Arc<Server>) {
        if self.shutting_down.load(Ordering::Acquire) || !self.execution_allowed.load(Ordering::Acquire) {
            return;
        }
        // A server dropped meanwhile (disabled in settings, shadowed by another) must not come
        // back as a process nothing lists, serves or stops: a crash backoff can outlive it.
        if !self.servers.lock().iter().any(|s| s.id == server.id) {
            return;
        }
        let workspace = is_local_jdtls(&server.config).then(|| self.jdtls_workspace_state());
        if let Some(state) = &workspace {
            if state.transitioning {
                return;
            }
            let (shared, roots) = self.desired_jdtls_workspace();
            if state.shared != shared || (shared && state.roots != roots) {
                if let Some(me) = self.me.upgrade() {
                    me.reconfigure_soon();
                }
                return;
            }
        }
        let startup = if is_local_jdtls(&server.config) {
            match server.startup_lock.clone().try_lock_owned() {
                Ok(guard) => Some(guard),
                Err(_) => return,
            }
        } else {
            None
        };
        // `begin_start` only claims Idle servers, so a claimed server is never a
        // live one. Its root is the process's working directory: starting with
        // one deleted from disk fails (`os error 267` on Windows). Such a
        // server can never serve again, so drop it instead of leaving a
        // permanently "Crashed" entry behind (e.g. the root vanishing during
        // the crash-restart backoff, or an open-file request arriving later).
        let Some(generation) = server.begin_start() else { return };
        server.set_effective_locale(generation, self.current_locale());
        let Some(me) = self.me.upgrade() else { return };
        if !server.root.is_dir() {
            tracing::info!("{}: workspace root {} is gone, dropping", server.name, server.root.display());
            server.begin_stop(&self.sink, true);
            self.forget(std::slice::from_ref(server));
            return;
        }
        let server = server.clone();
        self.runtime.spawn(async move {
            let _startup = startup;
            me.run_instance(server, generation).await;
        });
    }

    async fn run_instance(self: Arc<Self>, server: Arc<Server>, generation: u64) {
        let Some(cancel) = server.starting_status(generation, &self.sink) else { return };
        let registration = if is_local_jdtls(&server.config) {
            let coordinator = self.java_build_coordinator.read().clone();
            match coordinator.register(&server, generation, self.server_workspace_roots(&server), &cancel).await {
                Ok(registration) => Some(registration),
                Err(_) => return,
            }
        } else {
            None
        };
        // Includes settings/prepare, blocking-pool queueing, launch and initialize.
        let started = std::time::Instant::now();
        tracing::info!(server = ?server.id, generation, name = %server.name, "starting language server");
        let handler = Arc::new(handler::ClientHandler::new(self.me.clone(), server.clone(), generation));
        let me = self.clone();
        let tail = server.clone();
        let launch_cancel = cancel.clone();
        // The settings hook may touch the filesystem (e.g. scanning for JDKs); TCP
        // servers may take a while to start listening.
        let launched = tokio::task::spawn_blocking(move || {
            // The project's direnv environment (a Nix devshell) may hold the server and its
            // toolchain: start once it has loaded.
            ide_core::project_env::wait(&tail.root, &launch_cancel);
            if !me.execution_allowed.load(Ordering::Acquire) {
                return Err(LaunchError::Config("Project is in Restricted Mode".into()));
            }
            let mut cfg = me.configured(&tail);
            if !me.execution_allowed.load(Ordering::Acquire) || launch_cancel.is_cancelled() {
                return Err(LaunchError::Config("Project is in Restricted Mode".into()));
            }
            tail.set_effective_config(generation, cfg.clone());
            let prepare = me.prepare_hook.read().clone();
            if !launch_cancel.is_cancelled()
                && me.launcher.available(&cfg, &tail.root)
                && let Some(prepare) = prepare
            {
                prepare(&cfg, &tail.root, &launch_cancel);
                cfg = me.configured(&tail);
            }
            tail.set_effective_config(generation, cfg.clone());
            let root = tail.root.clone();
            if let Some(message) = &cfg.launch_error {
                // A missing binary still asks to be installed first.
                let missing = !me.launcher.available(&cfg, &root);
                return Err(if missing { LaunchError::Missing } else { LaunchError::Config(message.clone()) });
            }
            if cfg.name == "java-analyzer" && root == me.project_root && tail.java_workspace_folders.is_none() {
                let linked = me.linked_build_roots.read().clone();
                let excludes = me.java_build_exclusions.read().clone();
                let builds = java_project::nested_builds(&root, &linked, excludes, &launch_cancel);
                tail.set_nested_java_builds(generation, builds);
            }
            if !me.execution_allowed.load(Ordering::Acquire) || launch_cancel.is_cancelled() {
                return Err(LaunchError::Config("Project is in Restricted Mode".into()));
            }
            let log = server_log::ServerLog::open(&cfg.name, &root);
            me.launcher.launch_resolved(
                &cfg,
                &root,
                handler,
                Box::new(move |line| {
                    if let Some(log) = &log {
                        log.line(&line);
                    }
                    tail.push_stderr(generation, line)
                }),
                &launch_cancel,
            )
        })
        .await
        .unwrap_or_else(|e| Err(LaunchError::Failed(e.to_string())));

        let peer = match launched {
            Ok((peer, binary)) => {
                if !server.set_resolved_binary(generation, binary) {
                    Self::kill_peer(&server, &peer).await;
                    return;
                }
                peer
            }
            Err(LaunchError::Missing) => {
                let cfg = server.effective_config();
                let message =
                    cfg.install_hint.clone().unwrap_or_else(|| format!("{} was not found on PATH", cfg.command));
                if server.fail_start(
                    generation,
                    Conn::Missing,
                    &self.sink,
                    ide_core::event::ServerStatus::Missing,
                    Some(message),
                ) {
                    self.fallbacks_take_over().await;
                }
                return;
            }
            Err(LaunchError::Config(message)) => {
                tracing::warn!("{}: {message}", server.name);
                if server.fail_start(
                    generation,
                    Conn::Failed,
                    &self.sink,
                    ide_core::event::ServerStatus::Misconfigured,
                    Some(message),
                ) {
                    self.fallbacks_take_over().await;
                }
                return;
            }
            Err(LaunchError::Failed(message)) => {
                tracing::warn!("{}: {message}", server.name);
                if server.fail_start(
                    generation,
                    Conn::Failed,
                    &self.sink,
                    ide_core::event::ServerStatus::Crashed,
                    Some(message),
                ) {
                    let cfg = server.instance_config();
                    if let Some(pin) = cfg.pinned {
                        self.sink.emit(ide_core::IdeEvent::PluginServerLaunchFailed {
                            plugin_id: pin.plugin,
                            program: cfg.command,
                        });
                    }
                    self.fallbacks_take_over().await;
                }
                return;
            }
        };

        let mut init = self.initialize_params(&server);
        if server.name == "jdtls"
            && init["initializationOptions"].get("triggerFiles").is_none()
            && let Some(paths) = init
                .pointer("/initializationOptions/settings/java/project/sourcePaths")
                .and_then(Value::as_array)
                .cloned()
        {
            let root = server.root.clone();
            if let Ok(Some(path)) = tokio::task::spawn_blocking(move || jdtls::source_trigger(&root, &paths)).await {
                init["initializationOptions"]["triggerFiles"] = json!([uri::path_to_uri_string(&path)]);
            }
        }
        let result = tokio::select! {
            biased;
            () = cancel.cancelled() => {
                Self::kill_peer(&server, &peer).await;
                return;
            }
            result = tokio::time::timeout(INITIALIZE_TIMEOUT, peer.request::<_, Value>("initialize", init, Some(cancel.clone()))) => result.unwrap_or(Err(RpcError::Timeout)),
        };
        let (caps, version) = match result {
            Ok(result) => {
                tracing::info!(
                    server = ?server.id,
                    generation,
                    name = %server.name,
                    startup_to_initialize_ms = started.elapsed().as_millis() as u64,
                    "language server initialized"
                );
                if let Some(info) = result.get("serverInfo") {
                    tracing::info!(server = ?server.id, generation, "{} initialized: {info}", server.name);
                }
                let mut caps_val = result.get("capabilities").cloned().unwrap_or_else(|| json!({}));
                if server.name == arduino::SERVER {
                    arduino::sanitize_server_capabilities(&mut caps_val);
                }
                let mut caps = ServerCaps::parse(caps_val);
                let cfg = server.effective_config();
                caps.restrict(caps::Restriction::new(&server.name, &cfg.features, &cfg.code_action_kinds));
                let version = result["serverInfo"]["version"].as_str().and_then(|v| semver::Version::parse(v).ok());
                (caps, version)
            }
            Err(e) => {
                tracing::warn!("{}: initialize failed: {e}", server.name);
                match e {
                    // The server is exiting: let it, so the crash report has its exit code and last output.
                    RpcError::Closed => {
                        let _ = tokio::time::timeout(Duration::from_secs(3), peer.closed()).await;
                    }
                    RpcError::Timeout => {
                        server.set_start_error(
                            generation,
                            format!("it did not answer initialize within {} s", INITIALIZE_TIMEOUT.as_secs()),
                        );
                    }
                    e => server.set_start_error(generation, format!("initialize failed ({e})")),
                }
                Self::kill_peer(&server, &peer).await;
                // Treated like a crash so transient failures retry with backoff.
                self.spawn_supervisor(server, generation, peer, registration);
                return;
            }
        };
        let run = Running {
            generation,
            peer: peer.clone(),
            caps: Arc::new(RwLock::new(caps)),
            version,
            watchers: Default::default(),
            documents: Default::default(),
            opened_projects: Default::default(),
            workspace_projects: Default::default(),
            roslyn_projects_loaded: Default::default(),
        };
        if !server.set_initializing(run.clone()) {
            Self::kill_peer(&server, &peer).await;
            return;
        }
        if let Err(e) = peer.notify("initialized", json!({})) {
            tracing::warn!("{}: {e}", server.name);
        }
        // Sent even without settings: servers that don't ask with `workspace/configuration`
        // only learn settings this way, and Pyright, given workspace folders, waits for it
        // before asking and loading the workspace.
        let mut settings = handler::all_settings(&server.effective_config());
        if settings.is_null() {
            settings = json!({});
        }
        if let Err(e) = peer.notify("workspace/didChangeConfiguration", json!({ "settings": settings })) {
            tracing::debug!("{}: didChangeConfiguration: {e}", server.name);
        }
        if server.name == roslyn::NAME {
            let root = server.root.clone();
            let startup =
                tokio::task::spawn_blocking(move || roslyn::startup_projects(&root)).await.unwrap_or_default();
            run.opened_projects.lock().extend(startup.unresolved);
            if startup.has_workspace_projects {
                run.workspace_projects.store(true, Ordering::Release);
            }
            if !startup.outside.is_empty() {
                let projects: Vec<_> = startup.outside.iter().map(|p| uri::path_to_uri_string(p)).collect();
                if let Err(e) = peer.notify("project/open", json!({ "projects": projects })) {
                    tracing::debug!("{}: project/open: {e}", server.name);
                }
            }
        }

        self.refresh_external_project(&server, &run).await;
        self.replay_java_source_attachments(&server, &run).await;
        self.send_java_libraries(&server, &run, None);

        // Publish readiness and (re)open attached documents atomically w.r.t. did_change.
        let mut reopened = Vec::new();
        let ready = {
            let mut docs = self.docs.lock();
            if !server.mark_ready(generation, run.clone()) {
                false
            } else {
                for (id, d) in docs.iter_mut().filter(|(_, d)| d.notebook.is_none()) {
                    let open_close = run.opens_document(&d.language, &d.path);
                    let params = d.did_open_params(&self.languages.server_language_id(&d.language, &server.name));
                    for a in
                        d.servers.iter_mut().filter(|a| a.server.id == server.id && a.opened_gen != Some(generation))
                    {
                        if open_close {
                            user_did_open(&server, &run, &d.path, &d.uri, params.clone());
                        }
                        a.opened_gen = Some(generation);
                        reopened.push(*id);
                    }
                }
                true
            }
        };
        if !ready {
            Self::kill_peer(&server, &peer).await;
            return;
        }
        for doc in reopened {
            self.schedule_pull(doc, Some(&server), Duration::ZERO);
        }
        if server.languages().iter().any(|language| language.as_str() == "java") {
            self.schedule_jdt_recovery();
        }
        self.reopen_notebooks(&server, &run);
        self.check_clang_tidy(&server).await;
        self.check_vue_navigation(&server).await;
        self.check_ts_ancestor_modules(&server).await;
        server.refresh_busy_status(&self.sink);
        server.announce_ready(generation);
        self.spawn_supervisor(server, generation, peer, registration);
    }

    fn spawn_supervisor(
        &self,
        server: Arc<Server>,
        generation: u64,
        peer: ide_jsonrpc::Peer,
        registration: Option<java_build_coordinator::Registration>,
    ) {
        let weak = self.me.clone();
        self.runtime.spawn(async move {
            let code = peer.closed().await;
            let stopped_reading = peer.stopped_reading();
            if registration.is_some() && peer.pid().is_some() {
                peer.kill();
                peer.exited().await;
            }
            drop(registration);
            if let Some(me) = weak.upgrade() {
                me.on_instance_closed(server, generation, code, stopped_reading).await;
            }
        });
    }

    async fn on_instance_closed(
        self: Arc<Self>,
        server: Arc<Server>,
        generation: u64,
        code: Option<i32>,
        stopped_reading: bool,
    ) {
        if self.shutting_down.load(Ordering::Acquire) {
            return;
        }
        if stopped_reading {
            tracing::warn!("{} stopped reading its input", server.name);
            server.set_stopped_reading(generation);
        }
        // Read the stderr of this instance before `on_closed` retires it: a new instance may
        // start and clear the buffer before the notice below is emitted.
        let python_out_of_memory = python_lsp::SERVERS.contains(&server.name.as_str())
            && server.stderr_contains(python_lsp::HEAP_OUT_OF_MEMORY);
        let Some(delay) = server.on_closed(generation, &self.sink, code) else { return };
        if server.name == jdtls::SERVER
            && code == Some(jdtls::OUT_OF_MEMORY_EXIT)
            && self.first_message(&server.name, jdtls::OUT_OF_MEMORY)
        {
            self.sink.emit(ide_core::IdeEvent::Notify {
                level: ide_core::event::NotifyLevel::Error,
                title: "Java language server ran out of memory".into(),
                body: Some(jdtls::OUT_OF_MEMORY.into()),
            });
        }
        if python_out_of_memory && self.first_message(&server.name, python_lsp::OUT_OF_MEMORY) {
            self.sink.emit(ide_core::IdeEvent::Notify {
                level: ide_core::event::NotifyLevel::Error,
                title: "Python language server ran out of memory".into(),
                body: Some(python_lsp::OUT_OF_MEMORY.into()),
            });
        }
        self.file_watch_roots_changed();
        if server.config.dynamic_documents {
            self.document_selectors_changed();
        }
        if !server.root.is_dir() {
            self.forget(std::slice::from_ref(&server));
            return;
        }
        match delay {
            Some(delay) => {
                tokio::time::sleep(delay).await;
                if server.is_idle_gen(generation) {
                    self.ensure_started(&server);
                }
            }
            // Gave up (crashed repeatedly, or its build expired): the fallbacks it hid take over.
            None => self.fallbacks_take_over().await,
        }
    }

    fn initialize_params(&self, server: &Server) -> Value {
        let root = self.loose_files.read().is_none().then_some(&server.root);
        let cfg = server.effective_config();
        let mut init_options =
            cfg.initialization_options.as_ref().and_then(|v| serde_json::to_value(v).ok()).unwrap_or(Value::Null);
        if server.name == "jdtls" {
            if !init_options.is_object() {
                init_options = json!({});
            }
            init_options["settings"] = handler::all_settings(&cfg);
            let shared = is_local_jdtls(&server.config) && self.jdtls_workspace_state().shared;
            // jdtls imports `initializationOptions.workspaceFolders` by scanning each
            // directory. It ignores the LSP workspace folder list for that first import,
            // and a `projectConfigurations` list replaces the scan. Extra Maven projects
            // are therefore folders here, not an explicit build-file list, so projects
            // under the opened root are still discovered.
            let folders: Vec<String> =
                self.server_workspace_roots(server).iter().map(|root| uri::path_to_uri_string(root)).collect();
            if shared || folders.len() > 1 {
                init_options["workspaceFolders"] = json!(folders);
            }
            let triggers: Vec<_> = self
                .docs
                .lock()
                .values()
                .filter(|d| {
                    d.language.as_str() == "java"
                        && d.path.is_absolute()
                        && d.servers.iter().any(|a| a.server.id == server.id)
                })
                .map(|d| uri::path_to_uri_string(&d.path))
                .collect();
            if !triggers.is_empty() && init_options.get("triggerFiles").is_none() {
                // Re-import cached invisible projects with the current source model.
                init_options["triggerFiles"] = json!(triggers);
            }
        }
        if server.name == "java-analyzer" {
            // It imports the project right after `initialize`: with the Maven profiles only in the
            // `didChangeConfiguration` that follows, it would import twice.
            init_options = handler::all_settings(&cfg);
        }
        let locale = server.effective_locale().unwrap_or_else(|| self.current_locale());
        let mut params = json!({
            "processId": std::process::id(),
            "clientInfo": { "name": "OpenIDEA", "version": env!("CARGO_PKG_VERSION") },
            "locale": locale,
            "rootPath": root.map(|root| root.to_string_lossy()),
            "rootUri": root.map(|root| uri::path_to_uri(root)),
            "workspaceFolders": self.workspace_folders(server),
            "capabilities": caps::client_capabilities(),
            "trace": "off",
        });
        if server.name == arduino::SERVER {
            arduino::configure_client_capabilities(&mut params["capabilities"]);
        }
        if server.name == "gopls" {
            params["capabilities"]["experimental"]["interactiveResolve"] =
                json!({ "inputTypes": ["string", "enum", "lazyEnum", "file"] });
        }
        if server.name == "csharp-ls" {
            params["capabilities"]["experimental"]["csharp"]["metadataUris"] = json!(true);
        }
        if cfg.dynamic_documents {
            params["capabilities"]["textDocument"]["synchronization"]["dynamicRegistration"] = json!(true);
        }
        if server.name == razor::ROSLYN {
            razor::configure_client_capabilities(&mut params["capabilities"]);
        }
        if !init_options.is_null() {
            params["initializationOptions"] = init_options;
        }
        params
    }

    pub(crate) fn workspace_folders(&self, server: &Server) -> Value {
        if self.loose_files.read().is_some() {
            return Value::Null;
        }
        json!(
            self.server_workspace_roots(server)
                .iter()
                .map(|root| {
                    let name =
                        root.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "root".into());
                    json!({"uri": uri::path_to_uri(root), "name": name})
                })
                .collect::<Vec<_>>()
        )
    }

    pub(crate) fn sink(&self) -> &SharedSink {
        &self.sink
    }

    /// True the first time `server` shows `text` in this project.
    pub(crate) fn first_message(&self, server: &str, text: &str) -> bool {
        self.shown_messages.lock().insert((server.to_owned(), text.to_owned()))
    }

    /// Whether `server` has shown a message containing `needle` in this project.
    pub(crate) fn shown_message_containing(&self, server: &str, needle: &str) -> bool {
        self.shown_messages.lock().iter().any(|(s, text)| s == server && text.contains(needle))
    }

    pub(crate) fn apply_edit_hook(&self) -> Option<ApplyEditHook> {
        self.apply_edit_hook.read().clone()
    }

    /// Text of an open document by path, for position-encoding conversion.
    pub(crate) fn text_for_path(&self, path: &Path) -> Option<Arc<DocText>> {
        if let Some(t) = self.docs.lock().values().find(|d| d.path == path).map(|d| d.text.clone()) {
            return Some(t);
        }
        if let Ok(key) = ide_core::canonicalize(path)
            && let Some(text) = self.docs.lock().values().find(|d| d.canonical == key).map(|d| d.text.clone())
        {
            return Some(text);
        }
        let key = path.to_str().filter(|s| ide_core::is_virtual_uri(s))?;
        self.virtual_docs.lock().get(key).map(|d| Arc::new(DocText::new(&d.document.text)))
    }

    pub(crate) fn conv(&self, enc: Encoding) -> Conv<'_> {
        Conv::new(enc, move |p: &Path| self.text_for_path(p))
            .with_injections(move |loc| self.map_injected_location(loc), move |edit| self.map_injected_edit(edit))
            .with_versions(move |p: &Path, v: i32| self.editor_version(p, v))
    }

    // ---- document sync (driven by ide-workspace's DocumentObserver) ----
    pub fn did_open(&self, doc: DocId, path: &Path, language: &LanguageId, version: u32, text: &str) {
        let _gate = self.injections.gate.lock();
        if self.docs.lock().contains_key(&doc) {
            self.close_injections(doc);
            self.close_document(doc);
        }
        let servers = self.servers_for(language, path);
        let uri = uri::path_to_uri(path);
        if language.as_str() == "razor" {
            // Before Roslyn sees the document, which it answers with the document's HTML.
            self.open_razor_document(uri.as_str(), true);
        }
        self.attach(doc, path.to_owned(), uri, language, version, text, servers);
        if ide_language::unity_asmdef::kind_for_path(path).is_some() {
            self.bump_workspace_revision();
            self.refresh_asmdef_diagnostics();
        }
        self.wake_joined(language, path);
        self.schedule_injections(doc);
    }

    /// Opens a read-only virtual document on the server that provided its text.
    pub fn did_open_virtual(&self, doc: DocId, uri: &str, language: &LanguageId, version: u32, text: &str) {
        self.did_open_virtual_from(doc, uri, language, version, text, None);
    }

    pub fn did_open_virtual_from(
        &self,
        doc: DocId,
        uri: &str,
        language: &LanguageId,
        version: u32,
        text: &str,
        provider: Option<ide_core::ServerId>,
    ) {
        let _gate = self.injections.gate.lock();
        if self.docs.lock().contains_key(&doc) {
            self.close_injections(doc);
            self.close_document(doc);
        }
        let Ok(lsp_uri) = uri.parse::<lsp::Uri>() else {
            tracing::debug!("not a valid URI: {uri}");
            return;
        };
        let servers = match provider {
            Some(id) => self.servers.lock().iter().filter(|s| s.id == id).cloned().collect(),
            None => match self.jdt_text_server(uri) {
                Some(s) => vec![s],
                None => self.servers_for(language, &self.project_root),
            },
        };
        self.attach(doc, PathBuf::from(uri), lsp_uri, language, version, text, servers);
        if virtual_doc::scheme(uri) == "jdt" {
            self.schedule_jdt_recovery();
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn attach(
        &self,
        doc: DocId,
        path: PathBuf,
        uri: lsp::Uri,
        language: &LanguageId,
        version: u32,
        text: &str,
        servers: Vec<Arc<Server>>,
    ) {
        let canonical = ide_core::canonicalize(&path).unwrap_or_else(|_| path.clone());
        let canonical_path = canonical.clone();
        let compose_detected = language.as_str() == "yaml" && compose::is_content_detected_compose_file(&path, text);
        let mut state = DocState {
            path,
            canonical,
            uri,
            language: language.clone(),
            version: version as i32,
            text: Arc::new(DocText::new(text)),
            servers: servers.iter().map(|s| Attached { server: s.clone(), opened_gen: None }).collect(),
            compose_detected,
            notebook: None,
            changed: std::time::Instant::now(),
            flutter_outline: None,
            symbols: None,
            closing_labels: None,
            semantic_tokens: None,
            semantic_by_range: None,
        };
        // A diff pane may have this file swapped while an editor tab opens it:
        // put the working copy back first, so both documents agree again, then
        // take a version above whatever the restore sent to the servers.
        self.restore_revision_path(&state.path, false, None);
        // The same file can be open as two documents (an editor tab and a diff
        // pane) while the server keeps one version counter.
        state.version = self.send_version(&state.path, state.version);
        let compose_added = {
            let mut docs = self.docs.lock();
            let already_detected =
                compose_detected && docs.values().any(|d| d.compose_detected && d.path == state.path);
            let mut servers = std::mem::take(&mut state.servers);
            for a in &mut servers {
                self.open_attachment(&state, a);
            }
            state.servers = servers;
            docs.insert(doc, state);
            compose_detected && !already_detected
        };
        self.schedule_pull(doc, None, Duration::ZERO);
        for s in &servers {
            self.ensure_started(s);
            // Waits for a server still starting, so it is not tied to `running()` below.
            if s.name == "gopls"
                && let Some(me) = self.me.upgrade()
            {
                let (path, server) = (canonical_path.clone(), s.clone());
                self.runtime.spawn(async move { me.check_go_mod(doc, &path, server).await });
            }
            if s.running().is_some()
                && let Some(me) = self.me.upgrade()
            {
                if s.name == compose::SERVER && compose_added {
                    me.reconfigure_soon();
                }
                let hint = me.clone();
                let server = s.clone();
                self.runtime.spawn(async move { me.check_clang_tidy(&server).await });
                let server = s.clone();
                self.runtime.spawn(async move { hint.check_vue_navigation(&server).await });
            }
        }
    }

    fn open_attachment(&self, doc: &DocState, attachment: &mut Attached) {
        if let Some(run) = attachment.server.running() {
            if run.opens_document(&doc.language, &doc.path) {
                let language_id = self.languages.server_language_id(&doc.language, &attachment.server.name);
                let params = doc.did_open_params(&language_id);
                user_did_open(&attachment.server, &run, &doc.path, &doc.uri, params);
            }
            attachment.opened_gen = Some(run.generation);
        }
    }

    pub fn did_change(&self, doc: DocId, version: u32, changes: &[AppliedChange], full_text: &dyn Fn() -> String) {
        self.sync_change(doc, version, changes, full_text, None);
    }

    /// Syncs a virtual replacement with the server that supplied its text, even
    /// when the URI cache has since been invalidated or repopulated.
    pub fn did_reload_virtual(
        &self,
        doc: DocId,
        version: u32,
        changes: &[AppliedChange],
        full_text: &dyn Fn() -> String,
        provider: ide_core::ServerId,
    ) {
        self.sync_change(doc, version, changes, full_text, Some(provider));
    }

    fn sync_change(
        &self,
        doc: DocId,
        version: u32,
        changes: &[AppliedChange],
        full_text: &dyn Fn() -> String,
        provider: Option<ide_core::ServerId>,
    ) {
        // The servers may be holding a revision's text while a jump is being
        // answered. That text is stale the moment the user edits; drop it so
        // no later restore can put the pre-edit copy back. This edit is sent
        // in full below, since the servers cannot apply incremental changes
        // computed against the working copy to a revision.
        let had_swap = self.cancel_revision_swap(doc);
        let _gate = self.injections.gate.lock();
        let mut docs = self.docs.lock();
        let Some(d) = docs.get_mut(&doc) else { return };
        let new_provider = provider.filter(|id| !matches!(d.servers.as_slice(), [a] if a.server.id == *id));
        if provider.is_some() && changes.is_empty() && new_provider.is_none() {
            return;
        }
        // One counter per file, above the swap's versions too: a change the
        // server sees as stale would be dropped, leaving its text on the
        // revision.
        d.version = self.send_version(&d.path, version as i32);
        d.changed = std::time::Instant::now();
        d.closing_labels = None;
        d.symbols = None;

        if let Some(id) = new_provider {
            let server = self.servers.lock().iter().find(|s| s.id == id).cloned();
            // Reload replaced the displayed source. Navigation on this DocId must use the
            // provider of that text, and the old provider must not reopen it after a restart.
            let old = std::mem::take(&mut d.servers);
            for attachment in &old {
                if let Some(run) = attachment.opened_gen.and_then(|g| attachment.server.running_gen(g))
                    && run.opens_document(&d.language, &d.path)
                    && let Err(e) =
                        run.peer.notify("textDocument/didClose", json!({ "textDocument": { "uri": d.uri } }))
                {
                    tracing::debug!("{}: didClose: {e}", attachment.server.name);
                }
            }
            d.text = Arc::new(DocText::new(&full_text()));
            if let Some(server) = &server {
                let mut attachment = Attached { server: server.clone(), opened_gen: None };
                self.open_attachment(d, &mut attachment);
                d.servers.push(attachment);
            }
            let path = d.path.clone();
            drop(docs);
            for attachment in old {
                self.forget_pulled(&attachment.server, &path, attachment.server.running().as_ref());
            }
            if let Some(server) = &server {
                self.ensure_started(server);
                self.schedule_pull(doc, None, Duration::ZERO);
            } else {
                self.schedule_jdt_recovery();
            }
            return;
        }

        // Servers that have this document open on their current instance.
        let targets: Vec<(Arc<Server>, Running, SyncKind, Encoding)> = d
            .servers
            .iter()
            .filter_map(|a| {
                let run = a.server.running()?;
                (a.opened_gen == Some(run.generation)).then_some(())?;
                let (sync, enc) = {
                    let caps = run.caps.read();
                    (caps.sync, caps.encoding)
                };
                (sync != SyncKind::None).then(|| (a.server.clone(), run, sync, enc))
            })
            .collect();
        let wants = |e: Encoding| targets.iter().any(|t| t.2 == SyncKind::Incremental && t.3 == e);
        let (need8, need16, need32) = (wants(Encoding::Utf8), wants(Encoding::Utf16), wants(Encoding::Utf32));

        let mut events: HashMap<u8, Vec<Value>> = HashMap::new();
        let text = Arc::make_mut(&mut d.text);
        let mut in_sync = true;
        if had_swap || changes.len() > MAX_INCREMENTAL_CHANGES {
            // Both the local copy and the servers hold the revision's text when `had_swap` is
            // set; for a huge edit batch, replaying every change into `DocText` and sending
            // thousands of incremental LSP events is O(E * N) here and in the server.
            text.set(&full_text());
            in_sync = false;
        } else {
            for c in changes {
                for (need, enc, key) in
                    [(need8, Encoding::Utf8, 8u8), (need16, Encoding::Utf16, 16), (need32, Encoding::Utf32, 32)]
                {
                    if need {
                        let range = lsp_range(text, enc, c.range);
                        events.entry(key).or_default().push(json!({ "range": range, "text": c.text }));
                    }
                }
                if text.apply(c.range, &c.text).is_err() {
                    in_sync = false;
                    break;
                }
            }
            if !in_sync {
                tracing::warn!("lsp text copy of {} out of sync; resending full text", d.path.display());
                text.set(&full_text());
            }
        }
        let full = OnceLock::new();
        for (server, run, sync, enc) in targets {
            let key = match enc {
                Encoding::Utf8 => 8,
                Encoding::Utf16 => 16,
                Encoding::Utf32 => 32,
            };
            let content = did_change_content(sync, in_sync, key, &events, &full, text.as_str());
            let params = json!({
                "textDocument": { "uri": d.uri, "version": d.version },
                "contentChanges": content,
            });
            if let Err(e) = run.peer.notify("textDocument/didChange", params) {
                tracing::debug!("{}: didChange: {e}", server.name);
            }
        }
        // svelte-language-server reads TypeScript and JavaScript files from disk otherwise.
        self.notify_svelte_ts_or_js(&d.language, &d.canonical, Some(text.as_str()));
        let compose_changed = if d.language.as_str() == "yaml" && !compose::is_named_compose_file(&d.path) {
            let now = compose::is_compose_content(text.as_str());
            let changed = std::mem::replace(&mut d.compose_detected, now) != now;
            let closed_path = d.path.clone();
            changed && !docs.iter().any(|(id, other)| *id != doc && other.compose_detected && other.path == closed_path)
        } else {
            false
        };
        // The same file can be open twice (an editor tab and a diff pane): they
        // share one server document, so they must share its text.
        drop(docs);
        {
            let mut all = self.docs.lock();
            let shared = all.get(&doc).map(|d| (d.path.clone(), d.text.clone(), d.version));
            if let Some((path, text, version)) = shared {
                for other in all.values_mut().filter(|o| o.path == path) {
                    other.text = text.clone();
                    other.version = version;
                }
            }
        }
        let asmdef_doc = self
            .docs
            .lock()
            .get(&doc)
            .filter(|d| ide_language::unity_asmdef::kind_for_path(&d.path).is_some())
            .map(|d| (d.path.clone(), d.text.as_str().to_owned()));
        if let Some((path, text)) = asmdef_doc {
            self.publish_asmdef_diagnostics(&path, &text);
        }
        if compose_changed && let Some(me) = self.me.upgrade() {
            me.reconfigure_soon();
        }
        self.schedule_pull(doc, None, pull::AFTER_EDIT);
        self.pull_dependents_after_edit(doc);
        self.invalidate_injections(doc);
        self.schedule_injections(doc);
    }

    /// Sends the documents open on instance `generation` of `server` again, as a `didChange`
    /// with their unchanged text, so the server parses them with the settings it just read.
    pub(crate) fn resync_documents(&self, server: &Server, generation: u64) {
        self.resync_documents_except(server, generation, None);
    }

    /// [`Self::resync_documents`] without `except`, which was just saved and already notified.
    fn resync_documents_except(&self, server: &Server, generation: u64, except: Option<DocId>) {
        let Some(run) = server.running_gen(generation) else { return };
        if run.caps.read().sync == SyncKind::None {
            return;
        }
        let mut docs = self.docs.lock();
        for (id, d) in docs.iter_mut() {
            if Some(*id) == except || d.notebook.is_some() {
                continue;
            }
            if !d.servers.iter().any(|a| a.server.id == server.id && a.opened_gen == Some(generation)) {
                continue;
            }
            d.symbols = None;
            let params = json!({
                "textDocument": { "uri": d.uri, "version": d.version },
                "contentChanges": [{ "text": d.text.as_str() }],
            });
            if let Err(e) = run.peer.notify("textDocument/didChange", params) {
                tracing::debug!("{}: didChange: {e}", server.name);
            }
        }
    }

    /// Re-sends the open documents of servers attached to an editor over TCP (Godot's) when an
    /// IDE window regains focus. Such an editor scans the project when its window is focused and
    /// only publishes diagnostics for the documents it receives.
    pub fn recheck_editor_attached_documents(&self) {
        let servers: Vec<Arc<Server>> = self.servers.lock().clone();
        for server in servers {
            if server.config.connect.is_none() {
                continue;
            }
            let Some(run) = server.running() else { continue };
            if run.caps.read().has("diagnosticProvider") {
                continue;
            }
            let generation = run.generation;
            self.resync_documents(&server, generation);
        }
    }

    /// Reopens the Java files open on `server`'s instance `generation` (a `didClose`/`didOpen`
    /// pair each) once jdtls has imported the project. A file opened before the import resolves
    /// to the fallback standalone project, and jdtls never rebinds it to the real one: its later
    /// `didChange`s silently drop (the re-resolved compilation unit is no working copy), so the
    /// server's buffer keeps the text it was opened with and only workspace builds — nothing
    /// triggers one for an open file — refresh its diagnostics. Reopening resolves the file
    /// against the imported project; the document itself and its versions are unaffected.
    pub(crate) fn rebind_java_documents(&self, server: &Server, generation: u64) {
        let Some(run) = server.running_gen(generation) else { return };
        if run.caps.read().sync == SyncKind::None {
            return;
        }
        let mut docs = self.docs.lock();
        for d in
            docs.values_mut().filter(|d| d.notebook.is_none() && d.language.as_str() == "java" && d.path.is_absolute())
        {
            if !d.servers.iter().any(|a| a.server.id == server.id && a.opened_gen == Some(generation)) {
                continue;
            }
            if !run.opens_document(&d.language, &d.path) {
                continue;
            }
            d.symbols = None;
            if let Err(e) = run.peer.notify("textDocument/didClose", json!({ "textDocument": { "uri": d.uri } })) {
                tracing::debug!("{}: didClose: {e}", server.name);
                continue;
            }
            let language_id = self.languages.server_language_id(&d.language, &server.name);
            if let Err(e) = run.peer.notify("textDocument/didOpen", d.did_open_params(&language_id)) {
                tracing::debug!("{}: didOpen: {e}", server.name);
            }
        }
    }

    pub fn did_save(&self, doc: DocId, text: &str) {
        let mut docs = self.docs.lock();
        let Some(d) = docs.get_mut(&doc) else { return };
        // A save can rebuild the project (and the text may differ): ask for symbols again.
        d.symbols = None;
        if d.text.as_str() != text {
            Arc::make_mut(&mut d.text).set(text);
        }
        let mut recheck = Vec::new();
        for a in &d.servers {
            let Some(run) = a.server.running() else { continue };
            if a.opened_gen != Some(run.generation) {
                continue;
            }
            // An editor-attached server (Godot) only publishes diagnostics for the documents
            // it is sent; after a save the other open files may now be valid.
            if a.server.config.connect.is_some() && !run.caps.read().has("diagnosticProvider") {
                recheck.push((a.server.clone(), run.generation));
            }
            let Some(include_text) = run.caps.read().save else { continue };
            let mut params = json!({ "textDocument": { "uri": d.uri } });
            if include_text {
                params["text"] = json!(text);
            }
            if let Err(e) = run.peer.notify("textDocument/didSave", params) {
                tracing::debug!("{}: didSave: {e}", a.server.name);
            }
        }
        let asmdef_path = ide_language::unity_asmdef::kind_for_path(&d.path).is_some().then(|| d.path.clone());
        let is_dockerfile = d.language.as_str() == "dockerfile";
        drop(docs);
        for (server, generation) in recheck {
            self.resync_documents_except(&server, generation, Some(doc));
        }
        if let Some(path) = asmdef_path {
            self.bump_workspace_revision();
            self.publish_asmdef_diagnostics(&path, text);
        }
        self.schedule_pull(doc, None, Duration::ZERO);
        self.pull_dependents(doc);
        self.go_mod_saved(doc);
        if is_dockerfile {
            self.refresh_dockerfile_probe_soon();
        }
    }

    /// Re-probes Docker/Buildx availability in the background on Dockerfile saves (single-flight);
    /// reconfigures servers only when the probe reports an online/offline state flip.
    fn refresh_dockerfile_probe_soon(&self) {
        let Some(hook) = self.dockerfile_probe_hook.read().clone() else { return };
        let Some(me) = self.me.upgrade() else { return };
        if self.dockerfile_probe_inflight.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire).is_err() {
            return;
        }
        let inflight = self.dockerfile_probe_inflight.clone();
        let root = self.project_root.clone();
        self.runtime.spawn(async move {
            struct Guard(Arc<AtomicBool>);
            impl Drop for Guard {
                fn drop(&mut self) {
                    self.0.store(false, Ordering::Release);
                }
            }
            let _guard = Guard(inflight);
            let flipped = tokio::task::spawn_blocking(move || hook(&root)).await.unwrap_or(false);
            if flipped {
                me.reconfigure_soon();
            }
        });
    }

    pub fn did_close(&self, doc: DocId) {
        let _gate = self.injections.gate.lock();
        self.close_injections(doc);
        self.close_document(doc);
    }

    fn close_document(&self, doc: DocId) {
        self.go_mod_queries.lock().cancel(doc);
        let (d, compose_removed, path_closed) = {
            let mut docs = self.docs.lock();
            let Some(d) = docs.remove(&doc) else { return };
            let removed =
                d.compose_detected && !docs.values().any(|other| other.compose_detected && other.path == d.path);
            let closed = !docs.values().any(|other| other.path == d.path);
            (d, removed, closed)
        };
        if compose_removed && let Some(me) = self.me.upgrade() {
            me.reconfigure_soon();
        }
        if d.language.as_str() == "razor" {
            let servers: Vec<Arc<Server>> = d.servers.iter().map(|a| a.server.clone()).collect();
            self.close_razor_document(d.uri.as_str(), &servers);
        }
        if path_closed {
            // The servers forget the file with its last document, so their
            // version counter starts again with the next one.
            self.swapped.lock().remove(&d.path);
            self.served.lock().remove(&d.path);
            self.revision_versions.lock().remove(&d.path);
            self.clear_asmdef_diagnostics(&d.path);
            // Unsaved text it was sent goes with the file's last document: it reads the file again.
            self.notify_svelte_ts_or_js(&d.language, &d.canonical, None);
        }
        for a in &d.servers {
            {
                let mut usage = a.server.usage.lock();
                usage.last = std::time::Instant::now();
                if d.path.is_absolute() {
                    usage.file = Some((d.path.clone(), d.language.clone()));
                }
            }
            self.forget_pulled(&a.server, &d.path, a.server.running().as_ref());
            let Some(run) = a.server.running() else { continue };
            if a.opened_gen == Some(run.generation)
                && run.opens_document(&d.language, &d.path)
                && let Err(e) = run.peer.notify("textDocument/didClose", json!({ "textDocument": { "uri": d.uri } }))
            {
                tracing::debug!("{}: didClose: {e}", a.server.name);
            }
        }
    }

    // ---- request plumbing ----

    fn snapshot(&self, doc: DocId) -> IdeResult<DocSnap> {
        let docs = self.docs.lock();
        let d = docs.get(&doc).ok_or_else(|| IdeError::not_found(format!("{doc} is not open")))?;
        // A cell is asked only of the servers its notebook is open on (those that sync notebooks).
        let servers = d
            .servers
            .iter()
            .filter(|a| {
                d.notebook.is_none()
                    || a.opened_gen.is_some_and(|g| a.server.running().is_some_and(|run| run.generation == g))
            })
            .map(|a| a.server.clone())
            .collect();
        Ok(DocSnap {
            version: d.version,
            path: d.path.clone(),
            uri: d.uri.clone(),
            language: d.language.clone(),
            text: d.text.clone(),
            servers,
            changed: d.changed,
        })
    }

    async fn ready_targets(&self, servers: &[Arc<Server>], pred: impl Fn(&ServerCaps) -> bool) -> Vec<Target> {
        self.targets_for(servers, None, pred).await
    }

    /// [`Self::ready_targets`] for a request about `snap`'s document, with the capabilities
    /// registered for that document ([`ServerCaps::for_document`]).
    async fn doc_ready_targets(
        &self,
        snap: &DocSnap,
        servers: &[Arc<Server>],
        pred: impl Fn(&ServerCaps) -> bool,
    ) -> Vec<Target> {
        self.targets_for(servers, Some((&snap.language, snap.path.as_path())), pred).await
    }

    fn matching_target(
        server: &Arc<Server>,
        run: Running,
        doc: Option<(&LanguageId, &Path)>,
        pred: impl Fn(&ServerCaps) -> bool,
    ) -> Option<Target> {
        let doc_caps =
            doc.and_then(|(language, path)| run.caps.read().for_document(language.as_str(), path)).map(Arc::new);
        let ok = match &doc_caps {
            Some(caps) => pred(caps),
            None => pred(&run.caps.read()),
        };
        ok.then(|| Target { server: server.clone(), run, doc_caps })
    }

    fn doc_ready_now_targets(
        &self,
        snap: &DocSnap,
        servers: &[Arc<Server>],
        pred: impl Fn(&ServerCaps) -> bool,
    ) -> Vec<Target> {
        let doc = Some((&snap.language, snap.path.as_path()));
        servers.iter().filter_map(|s| Self::matching_target(s, s.running()?, doc, &pred)).collect()
    }

    async fn targets_for(
        &self,
        servers: &[Arc<Server>],
        doc: Option<(&LanguageId, &Path)>,
        pred: impl Fn(&ServerCaps) -> bool,
    ) -> Vec<Target> {
        let ready = join_all(servers.iter().map(|s| s.wait_ready(START_WAIT))).await;
        servers.iter().zip(ready).filter_map(|(s, run)| Self::matching_target(s, run?, doc, &pred)).collect()
    }

    /// [`Self::targets_for`] for popups at the caret, which the user asks for again with the next
    /// key or pointer move: a server still starting [`READY_GRACE`] after the first match is left
    /// out. Requests whose result stays or is applied (usages, rename, symbols) need every server.
    async fn popup_targets_for(
        &self,
        servers: &[Arc<Server>],
        doc: Option<(&LanguageId, &Path)>,
        pred: impl Fn(&ServerCaps) -> bool,
    ) -> Vec<Target> {
        let mut waits: futures::stream::FuturesUnordered<_> = servers
            .iter()
            .enumerate()
            .map(|(index, server)| async move { (index, server.wait_ready(START_WAIT).await) })
            .collect();
        let mut found: Vec<(usize, Target)> = Vec::new();
        let mut deadline: Option<tokio::time::Instant> = None;
        loop {
            let next = match deadline {
                Some(deadline) => match tokio::time::timeout_at(deadline, waits.next()).await {
                    Ok(next) => next,
                    Err(_) => break,
                },
                None => waits.next().await,
            };
            let Some((index, run)) = next else { break };
            let Some(run) = run else { continue };
            let Some(target) = Self::matching_target(&servers[index], run, doc, &pred) else { continue };
            found.push((index, target));
            if deadline.is_none() {
                deadline = Some(tokio::time::Instant::now() + READY_GRACE);
            }
        }
        found.sort_by_key(|(index, _)| *index);
        found.into_iter().map(|(_, target)| target).collect()
    }

    async fn doc_targets(
        &self,
        doc: DocId,
        feature: &str,
        pred: impl Fn(&ServerCaps) -> bool,
    ) -> IdeResult<(DocSnap, Vec<Target>)> {
        self.doc_targets_impl(doc, feature, pred, true).await
    }

    /// [`Self::doc_targets`] for a popup at the caret ([`Self::popup_targets_for`]).
    async fn popup_targets(
        &self,
        doc: DocId,
        feature: &str,
        pred: impl Fn(&ServerCaps) -> bool,
    ) -> IdeResult<(DocSnap, Vec<Target>)> {
        self.restore_revision(doc);
        let snap = self.snapshot(doc)?;
        let about = Some((&snap.language, snap.path.as_path()));
        let targets = self.popup_targets_for(&snap.servers, about, pred).await;
        if targets.is_empty() {
            return Err(unsupported(&snap.servers, feature));
        }
        Ok((snap, targets))
    }

    async fn doc_targets_impl(
        &self,
        doc: DocId,
        feature: &str,
        pred: impl Fn(&ServerCaps) -> bool,
        restore: bool,
    ) -> IdeResult<(DocSnap, Vec<Target>)> {
        // A request on the working copy means the revision text must go.
        if restore {
            self.restore_revision(doc);
        }
        let snap = self.snapshot(doc)?;
        let targets = self.doc_ready_targets(&snap, &snap.servers, pred).await;
        if targets.is_empty() {
            return Err(unsupported(&snap.servers, feature));
        }
        Ok((snap, targets))
    }

    async fn request_raw(
        &self,
        t: &Target,
        method: &str,
        mut params: Value,
        cancel: Option<&CancellationToken>,
        timeout: Duration,
    ) -> IdeResult<Value> {
        // ImplementationParams accepts an optional client work-done token. Servers
        // may report on it even when implementationProvider is advertised as `true`.
        let progress = (method == "textDocument/implementation")
            .then(|| t.server.track_request_progress(t.run.generation, self.sink(), cancel));
        let cancel = if let Some(progress) = &progress {
            params["workDoneToken"] = json!(progress.wire_token());
            Some(progress.cancel.clone())
        } else {
            cancel.cloned()
        };
        let stamp = self.injected_request_stamp(&params);
        t.server.usage.lock().last = std::time::Instant::now();
        let fut = async {
            let mut value = t.run.peer.request::<Value, Value>(method, params, cancel).await?;
            virtual_doc::normalize_uris(&mut value);
            convert::clamp_positions(&mut value);
            Ok::<_, RpcError>(value)
        };
        let result = match tokio::time::timeout(timeout, fut).await {
            Ok(r) => r.map_err(|e| rpc_err(&t.server.name, method, e)),
            Err(_) => Err(rpc_err(&t.server.name, method, RpcError::Timeout)),
        };
        if let Some((doc, version)) = stamp {
            self.check_injected_request(doc, version)?;
        }
        result
    }

    async fn call<P: Serialize, R: DeserializeOwned>(
        &self,
        t: &Target,
        method: &str,
        params: P,
        cancel: Option<&CancellationToken>,
        timeout: Duration,
    ) -> IdeResult<R> {
        let params = serde_json::to_value(params).map_err(|e| IdeError::internal(e.to_string()))?;
        let value = self.request_raw(t, method, params, cancel, timeout).await?;
        serde_json::from_value(value)
            .map_err(|e| rpc_err(&t.server.name, method, RpcError::Protocol(format!("{method}: {e}"))))
    }

    async fn call_value(
        &self,
        t: &Target,
        method: &str,
        params: Value,
        cancel: Option<&CancellationToken>,
        timeout: Duration,
    ) -> IdeResult<Value> {
        self.request_raw(t, method, params, cancel, timeout).await
    }

    async fn call_value_retrying(
        &self,
        t: &Target,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> IdeResult<Value> {
        let mut attempt = 0;
        loop {
            match self.call_value(t, method, params.clone(), None, timeout).await {
                Err(e) if e.kind == ErrorKind::Cancelled && attempt < STALE_RETRIES => {
                    attempt += 1;
                    tokio::time::sleep(STALE_RETRY_DELAY).await;
                }
                result => return result,
            }
        }
    }

    /// [`Self::call`], asked again when the server withdrew the answer because the text changed
    /// (`ContentModified`, which arrives as a cancellation as no cancel token is passed).
    /// The client advertises `retryOnContentModified` for the methods that use it.
    async fn call_retrying<P: Serialize + Clone, R: DeserializeOwned>(
        &self,
        t: &Target,
        method: &str,
        params: P,
        timeout: Duration,
    ) -> IdeResult<R> {
        let mut attempt = 0;
        loop {
            match self.call(t, method, params.clone(), None, timeout).await {
                Err(e) if e.kind == ErrorKind::Cancelled && attempt < STALE_RETRIES => {
                    attempt += 1;
                    tokio::time::sleep(STALE_RETRY_DELAY).await;
                }
                result => return result,
            }
        }
    }

    // ---- features ----
    /// Trigger characters the language servers for `doc` declare for completion, in order and once each.
    pub async fn completion_triggers(&self, doc: DocId) -> IdeResult<Vec<String>> {
        let (_snap, targets) = self.popup_targets(doc, "completion", |c| c.has("completionProvider")).await?;
        let mut triggers = std::collections::BTreeSet::new();
        for target in targets {
            triggers.extend(target.caps().completion_triggers());
        }
        Ok(triggers.into_iter().collect())
    }

    pub async fn completion(
        &self,
        doc: DocId,
        pos: Pos,
        trigger: Option<String>,
        cancel: CancellationToken,
    ) -> IdeResult<CompletionList> {
        let snap = self.snapshot(doc)?;
        let text = snap.text.as_str();
        let offset = snap.text.byte_offset(pos);
        let asmdef = self.asmdef_completion(&snap.path, text, offset);
        if snap.servers.is_empty()
            && let Some(list) = unity_shaders::completion(&snap.language, text, offset, pos)
                .or_else(|| unity_ui::completion(&snap.language, text, offset, pos))
                .or_else(|| asmdef.clone())
        {
            return Ok(list);
        }
        let (snap, targets) = match self.popup_targets(doc, "completion", |c| c.has("completionProvider")).await {
            Ok(found) => found,
            Err(_error) if asmdef.is_some() => return Ok(asmdef.expect("checked above")),
            Err(error) => return Err(error),
        };
        let requests = targets.iter().filter(|t| snap.asks(t, pos)).map(|t| {
            let context = match &trigger {
                Some(ch) if t.caps().completion_triggers().contains(ch) => {
                    json!({ "triggerKind": 2, "triggerCharacter": ch })
                }
                _ => json!({ "triggerKind": 1 }),
            };
            let mut params = snap.pos_params(t, pos);
            params["context"] = context;
            let cancel = &cancel;
            async move {
                let r = self.call_value(t, "textDocument/completion", params, Some(cancel), COMPLETION_TIMEOUT);
                (t, r.await)
            }
        });
        let mut out = Outcome::new();
        let asmdef_labels: HashSet<String> = asmdef
            .as_ref()
            .map(|list| list.items.iter().map(|item| item.label.to_ascii_lowercase()).collect())
            .unwrap_or_default();
        if let Some(list) = asmdef {
            out.value = Some(list);
        }
        for (t, result) in join_all(requests).await {
            match result {
                Ok(v) => {
                    let (incomplete, mut items) = convert::parse_completion_response(v);
                    if t.server.name == jdtls::SERVER
                        && !cancel.is_cancelled()
                        && !items.iter().any(|i| i.kind == Some(lsp::CompletionItemKind::METHOD))
                        && jdtls::type_receiver(&snap.text.as_str()[..snap.text.byte_offset(pos)])
                        && t.caps().commands().iter().any(|c| c == jdtls::STATIC_METHODS)
                    {
                        let params = json!({
                            "command": jdtls::STATIC_METHODS,
                            "arguments": [snap.uri, pos.line, pos.col]
                        });
                        if let Ok(extra) = self
                            .call_value(t, "workspace/executeCommand", params, Some(&cancel), Duration::from_secs(1))
                            .await
                        {
                            items.extend(convert::parse_completion_response(extra).1);
                        }
                    }
                    let injected = self.is_injected_doc(doc);
                    let mut non_injected_bound: Option<bool> = None;
                    let conv = self.conv(t.enc());
                    let list = out.value.get_or_insert(CompletionList { is_incomplete: false, items: Vec::new() });
                    list.is_incomplete |= incomplete;
                    list.items.extend(items.into_iter().filter_map(|i| {
                        if !asmdef_labels.is_empty() && asmdef_labels.contains(&i.label.to_ascii_lowercase()) {
                            return None;
                        }
                        let mut item = convert::completion_item(&conv, &snap.path, i, t.server.id);
                        let keep = if injected {
                            self.bound_completion(doc, &mut item)
                        } else if let Some(keep) = non_injected_bound {
                            keep
                        } else {
                            let keep = self.bound_completion(doc, &mut item);
                            non_injected_bound = Some(keep);
                            keep
                        };
                        keep.then_some(item)
                    }));
                }
                Err(e) => out.fail(e),
            }
        }
        out.finish(CompletionList { is_incomplete: false, items: Vec::new() })
    }

    /// LSP 3.18 `textDocument/inlineCompletion` from every server advertising
    /// `inlineCompletionProvider` (`automatic`: triggered by typing, not explicitly).
    pub async fn inline_completion(
        &self,
        doc: DocId,
        pos: Pos,
        automatic: bool,
        cancel: CancellationToken,
    ) -> IdeResult<Vec<InlineCompletionItem>> {
        let (snap, targets) = self.doc_targets(doc, "inline completion", |c| c.has("inlineCompletionProvider")).await?;
        let requests = targets.iter().map(|t| {
            let mut params = snap.pos_params(t, pos);
            params["context"] = json!({ "triggerKind": if automatic { 2 } else { 1 } });
            let cancel = &cancel;
            async move {
                let r = self.call_value(t, "textDocument/inlineCompletion", params, Some(cancel), COMPLETION_TIMEOUT);
                (t, r.await)
            }
        });
        let mut out = Outcome::new();
        for (t, result) in join_all(requests).await {
            match result {
                Ok(v) => {
                    let conv = self.conv(t.enc());
                    let items = convert::inline_completion_items(&conv, &snap.path, v, t.server.id);
                    out.value.get_or_insert_with(Vec::new).extend(items);
                }
                Err(e) => out.fail(e),
            }
        }
        out.finish(Vec::new())
    }

    pub async fn resolve_completion(&self, doc: DocId, mut item: CompletionItem) -> IdeResult<CompletionItem> {
        let original = item.clone();
        let host_doc = doc;
        let doc = self.resolve_injected_origin(doc, &mut item.data)?;
        let snap = self.snapshot(doc)?;
        let Some(server) = snap.servers.iter().find(|s| s.id == item.server) else { return Ok(original) };
        let Some(t) = self
            .doc_ready_targets(&snap, std::slice::from_ref(server), |c| {
                c.has_sub("completionProvider", "resolveProvider")
            })
            .await
            .pop()
        else {
            return Ok(original);
        };
        if let Some(command) = item.command.take() {
            item.command = Some(self.injected_command(doc, command)?.1);
        }
        let lsp_item = convert::lsp_completion_item(&snap.text, t.enc(), &item);
        let resolved: lsp::CompletionItem =
            self.call(&t, "completionItem/resolve", lsp_item, None, DEFAULT_TIMEOUT).await?;
        if doc != host_doc {
            self.check_injected_request(doc, snap.version)?;
        }
        let mut out = item;
        convert::overlay_completion(&self.conv(t.enc()), &snap.path, &mut out, resolved, false);
        if !self.bound_completion(doc, &mut out) {
            return Err(IdeError::cancelled());
        }
        Ok(out)
    }

    pub async fn hover(&self, doc: DocId, pos: Pos, cancel: CancellationToken) -> IdeResult<Option<Hover>> {
        let snap = self.snapshot(doc)?;
        if snap.servers.is_empty() {
            let text = snap.text.as_str();
            let offset = snap.text.byte_offset(pos);
            if let Some(hover) = unity_shaders::hover(&snap.language, text, offset)
                .or_else(|| unity_ui::hover(&snap.language, text, offset))
            {
                return Ok(Some(hover));
            }
        }
        let (snap, targets) = self.popup_targets(doc, "hover", |c| c.has("hoverProvider")).await?;
        let mut out = Outcome::new();
        for t in targets.iter().filter(|t| snap.asks(t, pos)) {
            let r: IdeResult<Option<lsp::Hover>> =
                loading::while_loading(&t.server, Some(&cancel), loading::LOADING_WAIT, Option::is_none, || {
                    self.call(t, "textDocument/hover", snap.pos_params(t, pos), Some(&cancel), DEFAULT_TIMEOUT)
                })
                .await;
            match r {
                // Still loading: no documentation yet, not an error.
                Err(e) if e.kind == ErrorKind::TimedOut && t.server.is_loading() => out.value = Some(None),
                Ok(Some(h)) => {
                    if let Some(mut h) = convert::hover(&self.conv(t.enc()), &snap.path, h) {
                        if let Some(range) = h.range {
                            let Some(range) = self.clip_injected_range(doc, range) else { continue };
                            h.range = Some(range);
                        }
                        return Ok(Some(h));
                    }
                    out.value = Some(None);
                }
                Ok(None) => out.value = Some(None),
                Err(e) if e.kind == ErrorKind::Cancelled => return Err(e),
                Err(e) => out.fail(e),
            }
        }
        out.finish(None)
    }

    pub async fn signature_help(&self, doc: DocId, pos: Pos) -> IdeResult<Option<SignatureHelp>> {
        let (snap, targets) = self.popup_targets(doc, "signature help", |c| c.has("signatureHelpProvider")).await?;
        let mut out = Outcome::new();
        for t in targets.iter().filter(|t| snap.asks(t, pos)) {
            let mut params = snap.pos_params(t, pos);
            params["context"] = json!({ "triggerKind": 1, "isRetrigger": false });
            match self
                .call::<_, Option<lsp::SignatureHelp>>(t, "textDocument/signatureHelp", params, None, DEFAULT_TIMEOUT)
                .await
            {
                Ok(Some(h)) => {
                    if let Some(h) = convert::signature_help(t.enc(), h) {
                        return Ok(Some(h));
                    }
                    out.value = Some(None);
                }
                Ok(None) => out.value = Some(None),
                Err(e) => out.fail(e),
            }
        }
        out.finish(None)
    }

    pub async fn goto(&self, doc: DocId, pos: Pos, kind: GotoKind) -> IdeResult<Vec<Location>> {
        self.goto_with(doc, pos, kind, true).await
    }

    /// [`Self::goto`]; `restore = false` answers with the text the servers
    /// already hold: the caller mapped its positions into that text, so putting
    /// the working copy back would both re-parse the file and invalidate the
    /// mapping.
    pub async fn goto_with(&self, doc: DocId, pos: Pos, kind: GotoKind, restore: bool) -> IdeResult<Vec<Location>> {
        let mut asked_at = None;
        if matches!(kind, GotoKind::Definition) {
            let snap = self.snapshot(doc)?;
            asked_at = Some(snap.version);
            let excludes = self.excludes_hook.read().as_ref().map(|hook| hook()).unwrap_or_default();
            if let Some(found) = unity::guid_navigation(
                self.project_root.clone(),
                self.unity_guids.clone(),
                excludes,
                &snap.path,
                snap.text.as_str(),
                snap.text.byte_offset(pos),
                CancellationToken::new(),
            )
            .await
            {
                return Ok(vec![found]);
            }
            if let Some(found) = unity_shaders::include_navigation(
                &snap.language,
                &self.project_root,
                &snap.path,
                snap.text.as_str(),
                snap.text.byte_offset(pos),
            )
            .await
            {
                return Ok(vec![found]);
            }
            if let Some(result) =
                self.configuration_navigation(&snap, pos, false, false, &CancellationToken::new()).await?
                && !result.locations.is_empty()
            {
                return Ok(result.locations);
            }
            if let Some(found) = self.vue_ref_navigation(doc, &snap, pos).await {
                return Ok(found);
            }
        }
        let (method, cap, feature) = goto_method(kind);
        let (snap, targets) = self.doc_targets_impl(doc, feature, |c| c.has(cap), restore).await?;
        let mut found_none = Vec::new();
        let result = self.goto_noting(&snap, &targets, method, pos, None, None, &mut found_none).await;
        // JDT's selection-based definition can name the functional interface method for an
        // inherited method reference. Ask the Java binding command when that is what came back,
        // when the caret is on a method reference, or when the server found no target at all.
        let method_reference = snap.language.as_str() == "java" && java_method_reference_at(&snap.text, pos);
        if kind == GotoKind::Definition
            && snap.language.as_str() == "java"
            && (method_reference
                || result.as_ref().is_ok_and(|locs| {
                    locs.is_empty()
                        || locs.iter().any(|l| {
                            let path = l.path.to_string_lossy().replace('\\', "/");
                            let uri = l.uri.as_deref().unwrap_or_default();
                            path.contains("java/util/function")
                                || path.contains("java.util.function")
                                || uri.contains("java/util/function")
                                || uri.contains("java.util.function")
                        })
                }))
            && let Ok(found) = self.java_method_reference_definition(&snap, pos, &targets).await
            && !found.is_empty()
        {
            return Ok(found);
        }
        if let Some(version) = asked_at
            && result.as_ref().is_ok_and(Vec::is_empty)
            && let Some(readers) = self.open_configuration_readers(doc, version, &snap, &found_none, pos).await
        {
            return Ok(readers);
        }
        result
    }

    /// Answers a definition inside a Git revision's text by swapping the working
    /// document in the server, the way a second isolated analysis would: the
    /// revision text stays in place while the diff pane is in use, and the
    /// working copy returns on the next request or edit that needs it.
    pub async fn revision_definition(&self, doc: DocId, text: &str, pos: Pos) -> IdeResult<Vec<Location>> {
        let path = {
            let docs = self.docs.lock();
            let Some(d) = docs.get(&doc) else { return Err(IdeError::not_found(format!("{doc} is not open"))) };
            d.path.clone()
        };
        *self.revision_busy.lock().entry(path.clone()).or_insert(0) += 1;
        // Cleared on drop as well: a cancelled request must not leave the file
        // marked busy, which would block every later restore. Keyed by path:
        // another document of the same file shares the server and the swap.
        let _busy = RevisionBusy { lsp: self, path: path.clone() };
        self.swap_revision_text(doc, text);
        self.goto(doc, pos, GotoKind::Definition).await
    }

    /// Answers Find Usages inside a Git revision's text the way
    /// [`Self::revision_definition`] answers a jump: the revision's content is
    /// swapped onto the working document for the search. Hits in the file
    /// itself come back in the revision's coordinates; the caller maps them for
    /// display.
    #[allow(clippy::too_many_arguments)]
    pub async fn revision_references(
        &self,
        doc: DocId,
        text: &str,
        pos: Pos,
        include_declaration: bool,
        project_wide: bool,
        libraries: bool,
        cancel: CancellationToken,
        partial: PartialReferences<'_>,
    ) -> IdeResult<References> {
        let path = {
            let docs = self.docs.lock();
            let Some(d) = docs.get(&doc) else { return Err(IdeError::not_found(format!("{doc} is not open"))) };
            d.path.clone()
        };
        *self.revision_busy.lock().entry(path.clone()).or_insert(0) += 1;
        let _busy = RevisionBusy { lsp: self, path };
        self.swap_revision_text(doc, text);
        self.references_streaming(doc, pos, include_declaration, project_wide, libraries, cancel, partial).await
    }

    /// The version to send for a change the editor makes at `client`: the
    /// editor's own, unless a swap already moved the servers' counter on.
    fn send_version(&self, path: &Path, client: i32) -> i32 {
        let mut served = self.served.lock();
        let v = match served.get(path) {
            Some(e) => (client + e.offset).max(e.last + 1),
            None => client,
        };
        served.insert(path.to_path_buf(), ServedVersions { last: v, offset: v - client });
        v
    }

    /// The version the servers see when the file's text is swapped for a
    /// revision or put back: always new to them.
    fn swap_version(&self, path: &Path, client: i32) -> i32 {
        let mut served = self.served.lock();
        let v = served.get(path).map_or(client, |e| e.last) + 1;
        served.insert(path.to_path_buf(), ServedVersions { last: v, offset: v - client });
        v
    }

    /// The editor's version for a file the servers hold at `server`, so an edit
    /// they computed is checked against the document it belongs to.
    fn editor_version(&self, path: &Path, server: i32) -> i32 {
        self.served.lock().get(path).map_or(server, |e| server - e.offset)
    }

    /// Forgets a live swap when the working copy is edited: the text the
    /// servers hold is now stale, and the change that follows is sent in full.
    fn cancel_revision_swap(&self, doc: DocId) -> bool {
        let path = self.docs.lock().get(&doc).map(|d| d.path.clone());
        let Some(path) = path else { return false };
        self.swapped.lock().remove(&path).is_some()
    }

    /// Sends `text` as the document's content, keeping the working copy to
    /// restore. Notifications are sent after the lock is released.
    fn swap_revision_text(&self, doc: DocId, text: &str) {
        let mut docs = self.docs.lock();
        let Some(path) = docs.get(&doc).map(|d| d.path.clone()) else { return };
        // The working copy to restore: the entry's, if one is already swapped
        // (its text is the revision's now), else the document's own.
        let previous = match self.swapped.lock().get(&path).map(|s| s.text.clone()) {
            Some(working) => {
                // The document already holds this revision: nothing to send.
                if docs.get(&doc).is_some_and(|d| d.text.as_str() == text) {
                    return;
                }
                working
            }
            None => docs.get(&doc).map(|d| d.text.clone()).unwrap_or_else(|| Arc::new(DocText::new(""))),
        };
        let client = docs.get(&doc).map_or(0, |d| self.editor_version(&path, d.version));
        let version = self.swap_version(&path, client);
        let notifications = if let Some(d) = docs.get_mut(&doc) {
            d.version = version;
            d.text = Arc::new(DocText::new(text));
            full_text_notifications(d, text)
        } else {
            Vec::new()
        };
        self.swapped.lock().insert(path.clone(), SwappedRevision { text: previous });
        self.revision_versions.lock().insert(path.clone(), version);
        drop(docs);
        send_full_texts(notifications);
    }

    /// Whether a `publishDiagnostics` for `path` at `version` describes a Git revision's
    /// text: sent while the file is swapped, or naming the version the swap was sent at.
    pub(crate) fn revision_diagnostics(&self, path: &Path, version: Option<i32>) -> bool {
        self.is_swapped(path) || version.is_some_and(|v| self.revision_versions.lock().get(path) == Some(&v))
    }

    /// Whether the servers currently hold `path`'s text as a Git revision's.
    pub fn is_swapped(&self, path: &Path) -> bool {
        self.swapped.lock().contains_key(path)
    }

    /// While swapped: the revision's text the servers hold, and the working
    /// copy's text waiting to go back. Every document of the file shares both.
    pub fn swapped_texts(&self, path: &Path) -> Option<(String, String)> {
        let restored = self.swapped.lock().get(path)?.text.as_str().to_owned();
        let held = self.docs.lock().values().find(|d| d.path == path)?.text.as_str().to_owned();
        Some((held, restored))
    }

    /// Puts the working copy back on every document of the file: they share one
    /// server document, so they must share one text and one version too.
    fn restore_revision(&self, doc: DocId) -> bool {
        let path = self.docs.lock().get(&doc).map(|d| d.path.clone());
        let Some(path) = path else { return false };
        self.restore_revision_path(&path, true, Some(doc))
    }

    pub fn restore_revision_path(&self, path: &Path, check_busy: bool, caller: Option<DocId>) -> bool {
        if check_busy && self.revision_busy.lock().contains_key(path) {
            return false;
        }
        let Some(state) = self.swapped.lock().remove(path) else { return false };
        let mut docs = self.docs.lock();
        let client = docs.values().find(|d| d.path == path).map_or(0, |d| self.editor_version(path, d.version));
        let version = self.swap_version(path, client);
        for other in docs.values_mut().filter(|d| d.path == path) {
            other.text = state.text.clone();
            other.version = version;
        }
        // Send through a document the servers have open. Every document of the
        // file now holds the same text and the same version.
        let notifications = caller
            .and_then(|id| docs.get(&id))
            .or_else(|| docs.values().find(|d| d.path == path))
            .map(|d| full_text_notifications(d, d.text.as_str()))
            .unwrap_or_default();
        drop(docs);
        send_full_texts(notifications);
        true
    }

    /// Go to Implementation, with the implementations found first passed to `partial` while
    /// the search goes on: jdtls answers from the project's sources quickly, then searches every
    /// dependency jar for a type declared in one. Returns them all, the first ones first.
    pub async fn goto_implementation(
        &self,
        doc: DocId,
        pos: Pos,
        cancel: CancellationToken,
        partial: &(dyn Fn(Vec<Location>) + Send + Sync),
    ) -> IdeResult<Vec<Location>> {
        let (method, cap, feature) = goto_method(GotoKind::Implementation);
        let (snap, targets) = self.doc_targets(doc, feature, |c| c.has(cap)).await?;
        self.goto_in(&snap, &targets, method, pos, Some(&cancel), Some(partial)).await
    }

    /// Implementations of the symbols at each of `positions` (gutter line
    /// markers), one list per position in order. A position whose request
    /// fails gets an empty list; when every one fails, the first error is
    /// returned (an unavailable server is not "no implementations").
    pub async fn implementations(
        &self,
        doc: DocId,
        positions: &[Pos],
        cancel: CancellationToken,
    ) -> IdeResult<Vec<Vec<Location>>> {
        self.goto_each(GotoKind::Implementation, doc, positions, cancel).await
    }

    /// [`Self::implementations`] in a library class jdtls opened, in one request.
    async fn java_library_implementations(
        &self,
        doc: DocId,
        positions: &[Pos],
        cancel: CancellationToken,
    ) -> IdeResult<Vec<Vec<Location>>> {
        let (_, cap, feature) = goto_method(GotoKind::Implementation);
        let (snap, targets) = self.doc_targets(doc, feature, |c| c.has(cap)).await?;
        let supported = |t: &&Target| {
            t.server.name == jdtls::SERVER && t.caps().commands().iter().any(|c| c == JAVA_IMPLEMENTATION_MARKERS)
        };
        let Some(t) = targets.iter().find(supported) else {
            return Err(IdeError::unavailable("the language server lists no implementations for library classes"));
        };
        let at: Vec<_> = positions
            .iter()
            .map(|pos| {
                let position = &snap.pos_params(t, *pos)["position"];
                json!([position["line"], position["character"]])
            })
            .collect();
        let uri = snap.pos_params(t, Pos::default())["textDocument"]["uri"].clone();
        let found: Vec<Vec<lsp::Location>> = self
            .call(
                t,
                "workspace/executeCommand",
                json!({ "command": JAVA_IMPLEMENTATION_MARKERS, "arguments": [uri, at] }),
                Some(&cancel),
                LONG_TIMEOUT,
            )
            .await?;
        let mut out = Vec::with_capacity(positions.len());
        for locations in found {
            let mut locs = convert::goto_response(&self.conv(t.enc()), lsp::GotoDefinitionResponse::Array(locations));
            locs.iter_mut().for_each(|l| self.use_open_jdt_source(&snap, &mut l.path, &mut l.uri));
            self.note_virtual(&t.server, locs.iter().map(|l| l.uri.as_deref()));
            out.push(locs);
        }
        out.resize_with(positions.len(), Vec::new);
        Ok(out)
    }

    /// The same `kind` of go-to request at each of `positions`, with the answers of
    /// [`Self::implementations`] (the ↑ gutter markers of languages without a type hierarchy).
    pub async fn goto_each(
        &self,
        kind: GotoKind,
        doc: DocId,
        positions: &[Pos],
        cancel: CancellationToken,
    ) -> IdeResult<Vec<Vec<Location>>> {
        if matches!(kind, GotoKind::Implementation)
            && self.snapshot(doc).is_ok_and(|snap| virtual_doc::scheme(snap.uri.as_str()) == "jdt")
        {
            return self.java_library_implementations(doc, positions, cancel).await;
        }
        let (method, cap, feature) = goto_method(kind);
        let (snap, targets) = self.doc_targets(doc, feature, |c| c.has(cap)).await?;
        let requests = positions.iter().copied().map(|pos| {
            let (snap, targets, cancel) = (&snap, &targets, &cancel);
            async move {
                if cancel.is_cancelled() {
                    return Err(IdeError::cancelled());
                }
                self.goto_in(snap, targets, method, pos, Some(cancel), None).await
            }
        });
        let results: Vec<IdeResult<Vec<Location>>> =
            futures::stream::iter(requests).buffered(IMPLEMENTATION_CONCURRENCY).collect().await;
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        if !results.is_empty() && results.iter().all(Result::is_err) {
            return Err(results.into_iter().find_map(Result::err).expect("all failed"));
        }
        Ok(results.into_iter().map(Result::unwrap_or_default).collect())
    }

    /// jdtls: the implementations in the project's sources (`openidea.java.implementations`),
    /// and whether they are all there are. Its standard request builds the type hierarchy over
    /// every dependency jar too, which takes long in a project with many dependencies.
    async fn java_source_implementations(
        &self,
        snap: &DocSnap,
        t: &Target,
        pos: Pos,
        cancel: Option<&CancellationToken>,
    ) -> (Vec<Location>, bool) {
        if t.server.name != "jdtls" || !t.caps().commands().iter().any(|c| c == JAVA_IMPLEMENTATIONS) {
            return (Vec::new(), false);
        }
        let params = snap.pos_params(t, pos);
        let arguments =
            json!([params["textDocument"]["uri"], params["position"]["line"], params["position"]["character"]]);
        let result: IdeResult<SourceImplementations> = self
            .call(
                t,
                "workspace/executeCommand",
                json!({ "command": JAVA_IMPLEMENTATIONS, "arguments": arguments }),
                cancel,
                DEFAULT_TIMEOUT,
            )
            .await;
        match result {
            Ok(found) => {
                let locs =
                    convert::goto_response(&self.conv(t.enc()), lsp::GotoDefinitionResponse::Array(found.locations));
                let locs = library_sources(snap, self, pos, locs).await;
                self.note_virtual(&t.server, locs.iter().map(|l| l.uri.as_deref()));
                (locs, found.complete)
            }
            Err(e) => {
                tracing::debug!("{JAVA_IMPLEMENTATIONS}: {}", e.message);
                (Vec::new(), false)
            }
        }
    }

    /// Library classes in `jar:` targets that have no cached sources jar: the official Kotlin
    /// LSP decompiles them to signatures only (`/* compiled code */`). When jdtls is running,
    /// the same class from its Java model instead, decompiled with method bodies and navigable.
    /// Its documents belong to jdtls ([`Self::virtual_document`] records it).
    async fn jdt_library_classes(&self, snap: &DocSnap, pos: Pos, locs: Vec<Location>) -> Vec<Location> {
        let lib_class = |u: &str| {
            (u.starts_with("jar:") && u.ends_with(".class"))
                || (u.starts_with("jdt://contents/") && u.contains(".class"))
        };
        if !locs.iter().any(|l| l.uri.as_deref().is_some_and(lib_class))
            || !self.servers.lock().iter().any(|s| s.name == jdtls::SERVER && s.running().is_some())
        {
            return locs;
        }
        let name = library_source::identifier_at(snap.text.line(pos.line as usize), pos.col).map(str::to_owned);
        let mut out = Vec::with_capacity(locs.len());
        for loc in locs {
            let Some(original) = loc.uri.as_deref().filter(|u| lib_class(u)) else {
                out.push(loc);
                continue;
            };
            let jdt = original.starts_with("jdt:");
            let uri = if !jdt {
                let Some(entry) = library_source::parse(original) else {
                    out.push(loc);
                    continue;
                };
                // The Kotlin server may name the jar by another path than jdtls (its own copy of a
                // `system`-scope jar): its stub would be all the user gets, so take jdtls' only class
                // of that name.
                match self.archive_class(entry.jar, entry.entry, true).await {
                    Ok(uri) => uri,
                    Err(e) => {
                        tracing::info!("library class stays a stub: {}", e.message);
                        out.push(loc);
                        continue;
                    }
                }
            } else {
                original.to_owned()
            };
            let destination = if uri == snap.uri.as_str() { None } else { self.virtual_document(&uri).await.ok() };
            let text = if uri == snap.uri.as_str() {
                Some(snap.text.as_str())
            } else {
                destination.as_ref().map(|doc| doc.text.as_str())
            };
            let range = match (&name, text) {
                // jdtls' own class: its range is exact (overloads included) unless it maps a
                // Lombok-generated member onto the annotation or class header, which doesn't
                // name the member; only then look the declaration up in the source.
                (Some(name), Some(text)) if jdt => {
                    let line = text.lines().nth(loc.range.start.line as usize).unwrap_or_default();
                    if library_source::identifier_at(line, loc.range.start.col) == Some(name.as_str()) {
                        loc.range
                    } else {
                        Some(library_source::declaration_range(text, name))
                            .filter(|r| *r != Range::default())
                            .unwrap_or(loc.range)
                    }
                }
                (Some(name), Some(text)) => library_source::declaration_range(text, name),
                _ if jdt => loc.range,
                _ => Range::default(),
            };
            out.push(if jdt {
                Location { range, ..loc }
            } else {
                Location { path: uri.clone().into(), range, uri: Some(uri) }
            });
        }
        out
    }

    /// jdtls: where the implementation methods of the method at `pos` are declared in the
    /// dependency classes `locs` point at. Its standard request answers those with `0:0`, the
    /// start of the class file's decompiled source; [`JAVA_IMPLEMENTATION_LOCATIONS`] resolves
    /// the declaration itself.
    async fn java_implementation_locations(
        &self,
        snap: &DocSnap,
        t: &Target,
        pos: Pos,
        locs: Vec<Location>,
        cancel: Option<&CancellationToken>,
    ) -> Vec<Location> {
        if t.server.name != "jdtls" || !t.caps().commands().iter().any(|c| c == JAVA_IMPLEMENTATION_LOCATIONS) {
            return locs;
        }
        let targets: Vec<(usize, String)> = locs
            .iter()
            .enumerate()
            .filter_map(|(i, l)| {
                let uri = l.uri.as_deref()?;
                (virtual_doc::scheme(uri) == "jdt" && l.range.start.line == 0).then(|| (i, uri.to_owned()))
            })
            .collect();
        if targets.is_empty() {
            return locs;
        }
        let params = snap.pos_params(t, pos);
        let arguments = json!([
            params["textDocument"]["uri"],
            params["position"]["line"],
            params["position"]["character"],
            targets.iter().map(|(_, uri)| uri).collect::<Vec<_>>(),
        ]);
        let result: IdeResult<TargetImplementations> = self
            .call(
                t,
                "workspace/executeCommand",
                json!({ "command": JAVA_IMPLEMENTATION_LOCATIONS, "arguments": arguments }),
                cancel,
                LONG_TIMEOUT,
            )
            .await;
        let found = match result {
            Ok(found) if found.locations.len() == targets.len() => found,
            Ok(_) => return locs,
            Err(e) => {
                tracing::debug!("{JAVA_IMPLEMENTATION_LOCATIONS}: {}", e.message);
                return locs;
            }
        };
        let mut out = locs;
        for ((i, _), loc) in targets.into_iter().zip(found.locations) {
            if let Some(loc) = loc.as_ref().and_then(|l| self.conv(t.enc()).location(l)) {
                out[i] = loc;
            }
        }
        out
    }

    /// Refines the implementation `locs` of the method at `pos`: jdtls puts an implementation in
    /// a dependency at the start of its decompiled class instead of at the method, which matters
    /// when the gutter marker's targets are opened one by one.
    pub async fn implementation_locations(
        &self,
        doc: DocId,
        pos: Pos,
        locs: Vec<Location>,
        cancel: CancellationToken,
    ) -> IdeResult<Vec<Location>> {
        let (_, cap, feature) = goto_method(GotoKind::Implementation);
        let (snap, targets) = self.doc_targets(doc, feature, |c| c.has(cap)).await?;
        let mut out = locs;
        for t in &targets {
            out = self.java_implementation_locations(&snap, t, pos, out, Some(&cancel)).await;
        }
        Ok(out)
    }

    async fn goto_in(
        &self,
        snap: &DocSnap,
        targets: &[Target],
        method: &str,
        pos: Pos,
        cancel: Option<&CancellationToken>,
        partial: Partial<'_>,
    ) -> IdeResult<Vec<Location>> {
        self.goto_noting(snap, targets, method, pos, cancel, partial, &mut Vec::new()).await
    }

    /// [`Self::goto_in`]; `found_none` receives the servers that answered with no location, unlike
    /// those that failed.
    #[allow(clippy::too_many_arguments)]
    async fn goto_noting<'t>(
        &self,
        snap: &DocSnap,
        targets: &'t [Target],
        method: &str,
        pos: Pos,
        cancel: Option<&CancellationToken>,
        partial: Partial<'_>,
        found_none: &mut Vec<&'t Target>,
    ) -> IdeResult<Vec<Location>> {
        let mut out = Outcome::new();
        for t in targets.iter().filter(|t| snap.asks(t, pos)) {
            // Found in the sources before the standard request searches the dependencies too.
            let mut first = Vec::new();
            if method == "textDocument/implementation" {
                let (locs, complete) = self.java_source_implementations(snap, t, pos, cancel).await;
                if complete && !locs.is_empty() {
                    return Ok(locs);
                }
                if let Some(partial) = partial
                    && !locs.is_empty()
                {
                    partial(locs.clone());
                    first = locs;
                }
            }
            let incomplete = |r: &Option<lsp::GotoDefinitionResponse>| {
                goto_is_empty(r) || (t.server.config.tsserver_project && goto_only_in(r, &snap.uri))
            };
            let r = loading::while_loading(&t.server, cancel, loading::LOADING_WAIT, incomplete, || {
                self.call::<_, Option<lsp::GotoDefinitionResponse>>(
                    t,
                    method,
                    snap.pos_params(t, pos),
                    cancel,
                    DEFAULT_TIMEOUT,
                )
            })
            .await;
            match r {
                Ok(Some(r)) => {
                    let mut locs = convert::goto_response(&self.conv(t.enc()), r);
                    locs.iter_mut().for_each(|l| self.use_open_jdt_source(snap, &mut l.path, &mut l.uri));
                    let locs = library_sources(snap, self, pos, locs).await;
                    // Only explicit Go to Implementation: gutter markers ask for every line.
                    let locs = if method == "textDocument/implementation" && partial.is_some() {
                        self.java_implementation_locations(snap, t, pos, locs, cancel).await
                    } else {
                        locs
                    };
                    self.note_virtual(&t.server, locs.iter().map(|l| l.uri.as_deref()));
                    self.note_arduino_sources(&t.server, &locs);
                    let locs = self.jdt_library_classes(snap, pos, locs).await;
                    let locs = merge_locations(first, locs);
                    if !locs.is_empty() {
                        return Ok(locs);
                    }
                    found_none.push(t);
                    out.value = Some(Vec::new());
                }
                Ok(None) if !first.is_empty() => return Ok(first),
                Ok(None) => {
                    found_none.push(t);
                    out.value = Some(Vec::new());
                }
                // Those shown stay valid when the rest can't be found.
                Err(e) if !first.is_empty() && e.kind != ErrorKind::Cancelled => {
                    tracing::debug!("go to implementation in the dependencies: {}", e.message);
                    return Ok(first);
                }
                Err(e) => out.fail(e),
            }
        }
        out.finish(Vec::new())
    }

    /// References of the symbol at `pos`. With `project_wide`, files outside
    /// the servers' analysis scope that mention the name are opened for the
    /// search (see [`scope`]); without, only what the servers analyse counts
    /// (cheap, for bulk scans over many symbols). Java: without `libraries`,
    /// only the workspace's sources are searched (`libraries_skipped`); with
    /// it and `project_wide`, those found there arrive on `partial` before
    /// the dependencies and the JDK are searched.
    #[allow(clippy::too_many_arguments)]
    pub async fn references_streaming(
        &self,
        doc: DocId,
        pos: Pos,
        include_declaration: bool,
        project_wide: bool,
        libraries: bool,
        cancel: CancellationToken,
        partial: PartialReferences<'_>,
    ) -> IdeResult<References> {
        self.references_or_count(doc, pos, include_declaration, project_wide, libraries, false, cancel, partial).await
    }

    /// [`Self::references_streaming`], except that with `count_only` a server may leave out usages
    /// that are expensive to find: only for a number that is shown, never to decide whether code
    /// can be deleted or changed.
    #[allow(clippy::too_many_arguments)]
    pub async fn references_or_count(
        &self,
        doc: DocId,
        pos: Pos,
        include_declaration: bool,
        project_wide: bool,
        libraries: bool,
        count_only: bool,
        cancel: CancellationToken,
        partial: PartialReferences<'_>,
    ) -> IdeResult<References> {
        let snap = self.snapshot(doc)?;
        if snap.language.as_str() != "java"
            && let Some(result) = self.configuration_navigation(&snap, pos, true, include_declaration, &cancel).await?
        {
            return Ok(result);
        }
        // Scoped probes back code lenses and bulk analysis. Keep their native cost;
        // configuration indexing is reserved for explicit, project-wide usages.
        let configuration = async {
            if project_wide && snap.language.as_str() == "java" {
                self.configuration_navigation(&snap, pos, true, include_declaration, &cancel).await
            } else {
                Ok(None)
            }
        };
        let native = self.native_references(
            doc,
            pos,
            include_declaration,
            project_wide,
            libraries,
            count_only,
            cancel.clone(),
            partial,
        );
        futures::pin_mut!(configuration, native);
        let (configuration, result) = match futures::future::select(configuration, native).await {
            futures::future::Either::Left((configuration, native)) => (configuration, native.await),
            futures::future::Either::Right((result, configuration)) => {
                // The configuration index is rebuilt after Java changes, which takes seconds in a
                // project with many dependencies: the usages found meanwhile are shown first.
                if let (Some(partial), Ok(found)) = (partial, &result)
                    && !found.locations.is_empty()
                {
                    partial(found.clone());
                }
                (configuration.await, result)
            }
        };
        let configuration = configuration?;
        let mut result = result?;
        if let Some(configuration) = configuration {
            result.locations.extend(configuration.locations);
            result.incomplete = result.incomplete.or(configuration.incomplete);
            convert::dedup_locations(&mut result.locations);
        }
        Ok(result)
    }

    #[allow(clippy::too_many_arguments)]
    async fn native_references(
        &self,
        doc: DocId,
        pos: Pos,
        include_declaration: bool,
        project_wide: bool,
        libraries: bool,
        count_only: bool,
        cancel: CancellationToken,
        partial: PartialReferences<'_>,
    ) -> IdeResult<References> {
        let (snap, targets) = self.doc_targets(doc, "find references", |c| c.has("referencesProvider")).await?;
        // The extension preserves method identity before JDT collapses references to locations.
        // Old/custom servers retain the standard protocol, including cancellation and scope widening.
        if targets.len() == 1
            && targets[0].server.name == "jdtls"
            && targets[0].caps().commands().iter().any(|c| c == "openidea.java.usages")
        {
            let classified = async {
                let t = &targets[0];
                let extension_error = Mutex::new(None);
                let (snap, cancel, extension_error) = (&snap, &cancel, &extension_error);
                // `sources`: the workspace's source folders only, without dependency jars and the JDK.
                let query = |sources: bool| async move {
                    if cancel.is_cancelled() || self.docs.lock().get(&doc).is_none_or(|d| d.version != snap.version) {
                        return Err(IdeError::cancelled());
                    }
                    let params = snap.pos_params(t, pos);
                    let mut arguments = json!([
                        params["textDocument"]["uri"],
                        params["position"]["line"],
                        params["position"]["character"],
                        include_declaration
                    ]);
                    if sources {
                        arguments.as_array_mut().expect("arguments").push(json!("sources"));
                    }
                    #[derive(serde::Deserialize)]
                    struct JavaReference {
                        #[serde(default)]
                        access: Option<ReferenceAccess>,
                        location: lsp::Location,
                        kind: ReferenceKind,
                        #[serde(default)]
                        text: Option<String>,
                    }
                    let result: IdeResult<Vec<JavaReference>> = self
                        .call(
                            t,
                            "workspace/executeCommand",
                            json!({ "command": "openidea.java.usages", "arguments": arguments }),
                            Some(cancel),
                            if project_wide { USAGES_TIMEOUT } else { LONG_TIMEOUT },
                        )
                        .await;
                    if let Err(e) = &result {
                        *extension_error.lock() = Some(e.clone());
                    }
                    let rows = result?;
                    if cancel.is_cancelled() || self.docs.lock().get(&doc).is_none_or(|d| d.version != snap.version) {
                        return Err(IdeError::cancelled());
                    }
                    let conv = self.conv(t.enc());
                    Ok(rows
                        .into_iter()
                        .filter_map(|r| {
                            let mut location = conv.location(&r.location)?;
                            self.use_open_jdt_source(snap, &mut location.path, &mut location.uri);
                            Some(ClassifiedReference { location, kind: r.kind, access: r.access, text: r.text })
                        })
                        .collect::<Vec<_>>())
                };
                let files = |v: &Vec<ClassifiedReference>| {
                    v.iter().filter(|r| r.location.uri.is_none()).map(|r| r.location.path.to_path_buf()).collect()
                };
                let mut libraries_skipped = false;
                let widened = if project_wide {
                    // A library method has thousands of usages in the dependencies and the JDK,
                    // which take seconds to search: those in the sources (where scope widening
                    // searches again) are shown first, then the rest are searched once.
                    let shown = |first: &Vec<ClassifiedReference>| {
                        if let Some(partial) = partial
                            && !first.is_empty()
                        {
                            partial(References {
                                locations: first.iter().map(|r| r.location.clone()).collect(),
                                classified: first.clone(),
                                incomplete: None,
                                libraries_skipped: false,
                                libraries_searched: libraries,
                            });
                        }
                    };
                    let sources = self.widened(snap, t, pos, cancel, || query(true), files, shown).await?;
                    if let Some(e) = extension_error.lock().take() {
                        return Err(e);
                    }
                    let mut seen = std::collections::HashSet::new();
                    let found: Vec<_> = sources
                        .second
                        .into_iter()
                        .flatten()
                        .chain(sources.first)
                        .filter(|r| seen.insert(r.location.clone()))
                        .collect();
                    let all = if !libraries {
                        libraries_skipped = true;
                        Vec::new()
                    } else {
                        if let Some(partial) = partial
                            && !found.is_empty()
                        {
                            partial(References {
                                locations: found.iter().map(|r| r.location.clone()).collect(),
                                classified: found.clone(),
                                incomplete: sources.incomplete,
                                libraries_skipped: false,
                                libraries_searched: true,
                            });
                        }
                        query(false).await?
                    };
                    scope::Widened { first: all, second: Some(found), incomplete: sources.incomplete }
                } else {
                    // Scoped probes (usage counts, bulk scans) run for many symbols at once:
                    // without `libraries`, the dependencies and the JDK are not searched.
                    libraries_skipped = !libraries;
                    let first = query(!libraries).await?;
                    let empty = first.is_empty();
                    scope::Widened::only(first, empty, &t.server)
                };
                // A changed source also invalidates an earlier answer retained by scope widening.
                if cancel.is_cancelled() || self.docs.lock().get(&doc).is_none_or(|d| d.version != snap.version) {
                    return Err(IdeError::cancelled());
                }
                // Scope widening can retain the first answer after a failed second query.
                if let Some(e) = extension_error.lock().take() {
                    return Err(e);
                }
                let mut seen = std::collections::HashSet::new();
                // Prefer the second query's metadata for repeated locations.
                let classified: Vec<_> = widened
                    .second
                    .into_iter()
                    .flatten()
                    .chain(widened.first)
                    .filter(|r| seen.insert(r.location.clone()))
                    .collect();
                let locations: Vec<Location> = classified.iter().map(|r| r.location.clone()).collect();
                self.note_virtual(&t.server, locations.iter().map(|l| l.uri.as_deref()));
                self.note_arduino_sources(&t.server, &locations);
                Ok(References {
                    locations,
                    classified,
                    incomplete: widened.incomplete,
                    libraries_skipped,
                    libraries_searched: !libraries_skipped,
                })
            }
            .await;
            match classified {
                Ok(references) => return Ok(references),
                Err(e) => {
                    if e.kind == ErrorKind::Cancelled
                        || cancel.is_cancelled()
                        || self.docs.lock().get(&doc).is_none_or(|d| d.version != snap.version)
                    {
                        return Err(IdeError::cancelled());
                    }
                    // The standard references search the same sources and the dependencies too:
                    // after a search that ran out of time, it would only make the wait longer.
                    if is_timeout(&e) {
                        return Err(e);
                    }
                    if !self.java_usages_warned.swap(true, Ordering::Relaxed) {
                        tracing::warn!("Java usages extension failed; using standard references: {e}");
                    }
                }
            }
        }
        if project_wide && targets.iter().all(|t| t.server.roslyn_loading_workspace(&t.run)) {
            return Err(IdeError::unavailable("C# workspace is still loading"));
        }
        let single = targets.len() == 1;
        let java = project_wide && snap.language.as_str() == "java";
        let requests = targets.iter().map(|t| {
            let (snap, cancel) = (&snap, &cancel);
            async move {
                if t.server.roslyn_loading_workspace(&t.run) {
                    return (t, Ok(scope::Widened::only(Vec::new(), true, &t.server)));
                }
                // The Angular server searches the file's own project only: more open
                // files don't widen it.
                let angular = t.server.name == angular::SERVER;
                let in_libraries = java && libraries && java_library_usages::supported(t);
                // Only project-wide single-server searches stream `partialResultToken` chunks;
                // scoped Code Vision probes (`project_wide == false`) stay quiet single-shot calls.
                let stream_partial =
                    partial.filter(|_| project_wide && single && t.server.name != CSS_SERVER && !angular);
                // Preserves pass-1 locations across `scope::widened`'s second pass so pass-2
                // partial updates never shrink or replace already-shown usages in the UI.
                let streamed_baseline: Mutex<Option<Vec<Location>>> = Mutex::new(None);
                let query = || {
                    let streamed_baseline = &streamed_baseline;
                    async move {
                        if count_only && java_library_usages::counts_by_module(t) {
                            return self.java_usages_to_count(snap, t, pos, include_declaration, cancel).await;
                        }
                        let mut params = snap.pos_params(t, pos);
                        params["context"] = json!({ "includeDeclaration": include_declaration });
                        let timeout = if project_wide && (java || t.server.name == roslyn::NAME) {
                            USAGES_TIMEOUT
                        } else {
                            LONG_TIMEOUT
                        };
                        let conv = self.conv(t.enc());
                        if let Some(on_partial) = stream_partial {
                            let mut stream = t.server.begin_partial_results();
                            params["partialResultToken"] = json!(stream.token());
                            let baseline = streamed_baseline.lock().clone();
                            let indexing_at_start = baseline.is_none() && t.server.indexing();
                            let mut pass_deduper = convert::LocationDeduper::default();
                            let mut pass_locs: Vec<Location> = Vec::new();
                            let mut ui_deduper = convert::LocationDeduper::default();
                            let mut ui_locs: Vec<Location> = Vec::new();
                            if let Some(base) = baseline {
                                for mut loc in base {
                                    if ui_deduper.insert(&mut loc) {
                                        ui_locs.push(loc);
                                    }
                                }
                            }
                            let mut has_workspace_loc = pass_locs.iter().any(|l| l.uri.is_none());
                            let mut emitted_once = false;
                            let mut dirty = false;
                            let mut last_emit = tokio::time::Instant::now();
                            let mut stream_closed = false;

                            let ingest = |val: Value,
                                              pass_deduper: &mut convert::LocationDeduper,
                                              pass_locs: &mut Vec<Location>,
                                              ui_deduper: &mut convert::LocationDeduper,
                                              ui_locs: &mut Vec<Location>,
                                              has_workspace_loc: &mut bool,
                                              dirty: &mut bool| {
                                let batch = parse_partial_locations(val, &conv, &t.server.name);
                                if batch.is_empty() {
                                    return;
                                }
                                let mut new_uris: Vec<Option<String>> = Vec::new();
                                for mut loc in batch {
                                    if loc.uri.is_none() {
                                        *has_workspace_loc = true;
                                    }
                                    if pass_deduper.insert(&mut loc) {
                                        let mut ui_loc = loc.clone();
                                        pass_locs.push(loc);
                                        if ui_deduper.insert(&mut ui_loc) {
                                            new_uris.push(ui_loc.uri.clone());
                                            ui_locs.push(ui_loc);
                                            *dirty = true;
                                        }
                                    }
                                }
                                if !new_uris.is_empty() {
                                    self.note_virtual(&t.server, new_uris.iter().map(Option::as_deref));
                                }
                            };

                            let call = self.call::<_, Option<Vec<lsp::Location>>>(
                                t,
                                "textDocument/references",
                                params,
                                Some(cancel),
                                timeout,
                            );
                            futures::pin_mut!(call);
                            let final_locs = loop {
                                let can_emit = dirty && !cancel.is_cancelled() && !(indexing_at_start && !has_workspace_loc);
                                let flush_at = last_emit + partial_interval(ui_locs.len());
                                let wait_flush = can_emit && emitted_once;
                                tokio::select! {
                                    biased;
                                    res = &mut call => break res?,
                                    maybe_val = stream.recv(), if !stream_closed => {
                                        match maybe_val {
                                            Some(val) => {
                                                ingest(
                                                    val,
                                                    &mut pass_deduper,
                                                    &mut pass_locs,
                                                    &mut ui_deduper,
                                                    &mut ui_locs,
                                                    &mut has_workspace_loc,
                                                    &mut dirty,
                                                );
                                                while let Some(more) = stream.try_recv() {
                                                    ingest(
                                                        more,
                                                        &mut pass_deduper,
                                                        &mut pass_locs,
                                                        &mut ui_deduper,
                                                        &mut ui_locs,
                                                        &mut has_workspace_loc,
                                                        &mut dirty,
                                                    );
                                                }
                                                let ready_to_emit = dirty
                                                    && !cancel.is_cancelled()
                                                    && !(indexing_at_start && !has_workspace_loc)
                                                    && (!emitted_once || last_emit.elapsed() >= partial_interval(ui_locs.len()));
                                                if ready_to_emit {
                                                    on_partial(References {
                                                        locations: ui_locs.clone(),
                                                        libraries_searched: in_libraries,
                                                        ..Default::default()
                                                    });
                                                    emitted_once = true;
                                                    dirty = false;
                                                    last_emit = tokio::time::Instant::now();
                                                }
                                            }
                                            None => stream_closed = true,
                                        }
                                    }
                                    () = tokio::time::sleep_until(flush_at), if wait_flush => {
                                        if dirty && !cancel.is_cancelled() && !(indexing_at_start && !has_workspace_loc) {
                                            on_partial(References {
                                                locations: ui_locs.clone(),
                                                libraries_searched: in_libraries,
                                                ..Default::default()
                                            });
                                            dirty = false;
                                            last_emit = tokio::time::Instant::now();
                                        }
                                    }
                                }
                            };
                            while let Some(val) = stream.try_recv() {
                                for mut loc in parse_partial_locations(val, &conv, &t.server.name) {
                                    if pass_deduper.insert(&mut loc) {
                                        pass_locs.push(loc);
                                    }
                                }
                            }
                            if let Some(raw) = final_locs {
                                for loc in raw.iter().filter_map(|l| conv.location(l)) {
                                    let mut loc = loc;
                                    if pass_deduper.insert(&mut loc) {
                                        pass_locs.push(loc);
                                    }
                                }
                            }
                            return Ok(pass_locs);
                        }
                        let locs: Option<Vec<lsp::Location>> =
                            self.call(t, "textDocument/references", params, Some(cancel), timeout).await?;
                        Ok(locs.unwrap_or_default().iter().filter_map(|l| conv.location(l)).collect::<Vec<Location>>())
                    }
                };
                let files =
                    |v: &Vec<Location>| v.iter().filter(|l| l.uri.is_none()).map(|l| l.path.to_path_buf()).collect();
                // With one server, what it finds in its own scope is shown while the files beyond
                // it are searched. The CSS server's answer still loses the rule's own selector.
                let shown = |first: &Vec<Location>| {
                    *streamed_baseline.lock() = Some(first.clone());
                    if let Some(partial) = partial
                        && single
                        && t.server.name != CSS_SERVER
                        && !first.is_empty()
                    {
                        self.note_virtual(&t.server, first.iter().map(|l| l.uri.as_deref()));
                        partial(References {
                            locations: first.clone(),
                            libraries_searched: in_libraries,
                            ..Default::default()
                        });
                    }
                };
                let mut result = if project_wide && !angular {
                    self.widened(snap, t, pos, cancel, &query, files, &shown).await
                } else {
                    query().await.map(|first| {
                        let empty = first.is_empty();
                        scope::Widened::only(first, empty, &t.server)
                    })
                };
                if in_libraries && let Ok(found) = result {
                    if single && partial.is_some() {
                        let mut first = found.first.clone();
                        first.extend(found.second.iter().flatten().cloned());
                        shown(&first);
                    }
                    result = self.with_library_usages(snap, t, pos, include_declaration, cancel, found, &shown).await;
                }
                (t, result)
            }
        });
        // The Angular server lists the declaration even when not asked to: the one
        // the definition at `pos` points to is taken out of its answer. So does the CSS server
        // with a selector's own rule (`.button`), always: where CSS Modules Kit defines the class
        // name (`button`), vtsls lists the declaration itself when asked.
        let declarations = async {
            let listed =
                |t: &Target| (t.server.name == angular::SERVER && !include_declaration) || t.server.name == CSS_SERVER;
            if !targets.iter().any(listed) {
                return Vec::new();
            }
            let defining = self.doc_ready_targets(&snap, &snap.servers, |c| c.has("definitionProvider")).await;
            self.goto_in(&snap, &defining, "textDocument/definition", pos, Some(&cancel), None)
                .await
                .unwrap_or_default()
        };
        let (results, declarations) = futures::join!(join_all(requests), declarations);
        let mut out = Outcome::new();
        for (t, r) in results {
            match r {
                Ok(w) => {
                    let acc = out.value.get_or_insert_with(References::default);
                    if java && java_library_usages::supported(t) {
                        acc.libraries_skipped |= !libraries;
                        acc.libraries_searched |= libraries;
                    }
                    let mut locs: Vec<Location> = w.first.into_iter().chain(w.second.into_iter().flatten()).collect();
                    if t.server.name == angular::SERVER {
                        locs.retain(|l| !declarations.contains(l));
                    } else if t.server.name == CSS_SERVER {
                        let overlaps = |a: &Location, b: &Location| {
                            a.path == b.path
                                && a.uri == b.uri
                                && a.range.start <= b.range.end
                                && b.range.start <= a.range.end
                        };
                        locs.retain(|l| !declarations.iter().any(|d| overlaps(d, l)));
                    }
                    self.note_virtual(&t.server, locs.iter().map(|l| l.uri.as_deref()));
                    self.note_arduino_sources(&t.server, &locs);
                    acc.locations.extend(locs);
                    acc.incomplete = acc.incomplete.or(w.incomplete);
                }
                Err(e) => out.fail(e),
            }
        }
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let mut v = out.finish(References::default())?;
        convert::dedup_locations(&mut v.locations);
        if project_wide && let Some(t) = targets.first().filter(|_| snap.language.as_str() == "go") {
            // Usages in other modules take a view per module: those in reach come first.
            if let Some(partial) = partial
                && !v.locations.is_empty()
            {
                partial(v.clone());
            }
            let shown = v.locations.len();
            v.locations.extend(self.go_mentions_beyond_search(&snap, t, pos, &cancel, false).await.locations);
            if cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            convert::dedup_locations(&mut v.locations);
            if t.caps().has("documentHighlightProvider") {
                if let Some(partial) = partial.filter(|_| v.locations.len() > shown) {
                    partial(v.clone());
                }
                v.classified = self.reference_access(t, &v.locations, &cancel).await;
                if cancel.is_cancelled() {
                    return Err(IdeError::cancelled());
                }
            }
        }
        Ok(v)
    }

    /// Which of a symbol's `locations` read and which write it, as the server's document
    /// highlights say: one request per file, since the answer covers the file's other usages.
    /// One entry per location, `Unknown` where the server gives no kind; empty when nothing
    /// is written, as for a function or a type.
    async fn reference_access(
        &self,
        t: &Target,
        locations: &[Location],
        cancel: &CancellationToken,
    ) -> Vec<ClassifiedReference> {
        let mut seen = std::collections::HashSet::new();
        let firsts: Vec<Location> = locations
            .iter()
            .filter(|l| l.uri.is_none() && seen.insert(l.path.clone()))
            .take(MAX_ACCESS_FILES)
            .cloned()
            .collect();
        let mut answers = futures::stream::iter(firsts)
            .map(|l| async move {
                let conv = self.conv(t.enc());
                let params = json!({
                    "textDocument": { "uri": uri::path_to_uri_string(&l.path) },
                    "position": conv.lsp_pos(&l.path, l.range.start)?,
                });
                let highlights: Option<Vec<lsp::DocumentHighlight>> =
                    self.call(t, "textDocument/documentHighlight", params, Some(cancel), ACCESS_TIMEOUT).await.ok()?;
                let highlights = highlights?.into_iter().map(|h| convert::highlight(&conv, &l.path, h));
                Some(highlights.map(|h| ((l.path.clone(), h.range), h.kind)).collect::<Vec<_>>())
            })
            .buffer_unordered(8);
        let mut kinds = std::collections::HashMap::new();
        // The usages are complete already: what the server doesn't answer in time stays unknown.
        let _ = tokio::time::timeout(ACCESS_TIMEOUT, async {
            while let Some(found) = answers.next().await {
                kinds.extend(found.into_iter().flatten());
            }
        })
        .await;
        let access = |l: &Location| match kinds.get(&(l.path.clone(), l.range)).filter(|_| l.uri.is_none()) {
            Some(HighlightKind::Read) => ReferenceAccess::Read,
            Some(HighlightKind::Write) => ReferenceAccess::Write,
            Some(HighlightKind::Text) | None => ReferenceAccess::Unknown,
        };
        let classified: Vec<_> = locations
            .iter()
            .map(|l| ClassifiedReference {
                access: Some(access(l)),
                location: l.clone(),
                kind: ReferenceKind::Unknown,
                text: None,
            })
            .collect();
        if classified.iter().any(|r| matches!(r.access, Some(ReferenceAccess::Write))) {
            classified
        } else {
            Vec::new()
        }
    }

    pub async fn document_highlights(&self, doc: DocId, pos: Pos) -> IdeResult<Vec<Highlight>> {
        let (snap, targets) =
            self.doc_targets(doc, "document highlights", |c| c.has("documentHighlightProvider")).await?;
        let mut out = Outcome::new();
        for t in &targets {
            let r = self
                .call::<_, Option<Vec<lsp::DocumentHighlight>>>(
                    t,
                    "textDocument/documentHighlight",
                    snap.pos_params(t, pos),
                    None,
                    DEFAULT_TIMEOUT,
                )
                .await;
            match r {
                Ok(Some(hs)) if !hs.is_empty() => {
                    let conv = self.conv(t.enc());
                    return Ok(hs
                        .into_iter()
                        .filter_map(|h| {
                            let mut h = convert::highlight(&conv, &snap.path, h);
                            h.range = self.clip_injected_range(doc, h.range)?;
                            Some(h)
                        })
                        .collect());
                }
                Ok(_) => out.value = Some(Vec::new()),
                Err(e) => out.fail(e),
            }
        }
        out.finish(Vec::new())
    }

    pub async fn document_symbols(&self, doc: DocId) -> IdeResult<Option<Vec<OutlineItem>>> {
        let snap = self.snapshot(doc)?;
        let targets = self.doc_ready_targets(&snap, &snap.servers, |c| c.has("documentSymbolProvider")).await;
        let servers: Vec<_> = targets.iter().map(|t| (t.server.id, t.run.generation)).collect();
        let version = snap.version;
        let started = std::time::Instant::now();
        let me = self.me.upgrade().ok_or_else(IdeError::cancelled)?;
        let (answer, joined) = {
            let mut docs = self.docs.lock();
            // A notebook cell's version moves before its servers get the text: don't join across that.
            let mut d = docs.get_mut(&doc).filter(|d| d.version == version && d.notebook.is_none());
            let asking = d
                .as_ref()
                .and_then(|d| d.symbols.as_ref())
                .filter(|r| r.version == version && r.servers == servers)
                .and_then(|r| r.answer.upgrade())
                .filter(|s| s.peek().is_none());
            match asking {
                Some(shared) => (shared, Some((snap, targets))),
                None => {
                    let shared: SharedSymbols =
                        async move { me.ask_document_symbols(&snap, &targets).await }.boxed().shared();
                    if let Some(d) = d.as_mut() {
                        d.symbols = shared.downgrade().map(|answer| SymbolsRequest { version, servers, answer });
                    }
                    (shared, None)
                }
            }
        };
        let result = answer.clone().await;
        // Only requests in flight are shared: a server can answer differently for the same text
        // later (a build, a classpath or settings change), so the next caller asks again.
        {
            let mut docs = self.docs.lock();
            if let Some(d) = docs.get_mut(&doc)
                && d.symbols.as_ref().and_then(|r| r.answer.upgrade()).is_some_and(|s| s.ptr_eq(&answer))
            {
                d.symbols = None;
            }
        }
        // A caller that joined late would have had its own timeout: a failure isn't its answer.
        // It asks again within what is left of that timeout.
        match (result, joined) {
            (Err(e), Some((snap, targets))) => match DEFAULT_TIMEOUT.checked_sub(started.elapsed()) {
                Some(left) => {
                    tokio::time::timeout(left, self.ask_document_symbols(&snap, &targets)).await.unwrap_or(Err(e))
                }
                None => Err(e),
            },
            (result, _) => result,
        }
    }

    /// Callers after this don't join a symbols request of `path` (of every document for `None`)
    /// sent before: the server analysed again (a build, a classpath change).
    pub(crate) fn forget_document_symbols(&self, path: Option<&Path>) {
        for d in self.docs.lock().values_mut().filter(|d| path.is_none_or(|p| d.path == p)) {
            d.symbols = None;
        }
    }

    async fn ask_document_symbols(&self, snap: &DocSnap, targets: &[Target]) -> SymbolsAnswer {
        let mut out = Outcome::new();
        for t in targets {
            let params = json!({ "textDocument": snap.ident() });
            match self
                .call::<_, Option<lsp::DocumentSymbolResponse>>(
                    t,
                    "textDocument/documentSymbol",
                    params,
                    None,
                    DEFAULT_TIMEOUT,
                )
                .await
            {
                Ok(Some(r)) => return Ok(Some(convert::document_symbols(&self.conv(t.enc()), &snap.path, r))),
                Ok(None) => out.value = Some(Some(Vec::new())),
                Err(e) => out.fail(e),
            }
        }
        out.finish(None)
    }

    /// The document's widget tree, when its running Dart server published one.
    pub fn flutter_outline(&self, doc: DocId) -> Option<Vec<OutlineItem>> {
        let docs = self.docs.lock();
        let d = docs.get(&doc)?;
        let outline = d.flutter_outline.as_ref()?;
        d.servers
            .iter()
            .any(|a| a.server.id == outline.server && a.server.is_live(outline.generation))
            .then(|| outline.items.clone())
    }

    /// The arguments of the call at `pos` the Flutter Property Editor shows; `None` outside a
    /// call, or when no Dart server serves the document.
    pub async fn editable_arguments(&self, doc: DocId, pos: Pos) -> IdeResult<Option<EditableArguments>> {
        let (snap, targets) = self.doc_targets(doc, "the property editor", |_| true).await?;
        let Some(t) = targets.iter().find(|t| t.server.name == DART_SERVER) else { return Ok(None) };
        self.call(t, "dart/textDocument/editableArguments", snap.pos_params(t, pos), None, DEFAULT_TIMEOUT).await
    }

    /// Sets the argument `name` of the call at `pos` to `value` (`None` passes null). The server
    /// sends the edit back as `workspace/applyEdit`, which the apply-edit hook applies.
    pub async fn edit_argument(
        &self,
        doc: DocId,
        pos: Pos,
        name: String,
        value: Option<ArgumentValue>,
    ) -> IdeResult<()> {
        let (snap, targets) = self.doc_targets(doc, "the property editor", |_| true).await?;
        let t = targets
            .iter()
            .find(|t| t.server.name == DART_SERVER)
            .ok_or_else(|| IdeError::unavailable("no Dart language server serves this document"))?;
        let mut params = snap.pos_params(t, pos);
        params["edit"] = json!({ "name": name, "newValue": value });
        let _: Value = self.call(t, "dart/textDocument/editArgument", params, None, DEFAULT_TIMEOUT).await?;
        Ok(())
    }

    /// Records a published outline; whether what the open documents of `path` show changed.
    /// A closed generation leaves the stored outline alone.
    fn set_flutter_outline(
        &self,
        path: &Path,
        server: &Server,
        generation: u64,
        items: Option<Vec<OutlineItem>>,
    ) -> bool {
        // Lock order is `docs`, then `server.state`.
        let mut docs = self.docs.lock();
        server
            .with_live_generation(generation, |_| {
                let mut changed = false;
                for d in docs.values_mut().filter(|d| d.path == path) {
                    changed |= d.flutter_outline.is_some() || items.is_some();
                    d.flutter_outline =
                        items.clone().map(|items| FlutterOutline { server: server.id, generation, items });
                }
                changed
            })
            .unwrap_or(false)
    }

    /// Records published closing labels; whether what the open documents of `path` show changed.
    /// A closed generation leaves the stored labels alone.
    fn set_closing_labels(
        &self,
        path: &Path,
        server: &Server,
        generation: u64,
        enc: Encoding,
        labels: Vec<closing_labels::Label>,
    ) -> bool {
        // Lock order is `docs`, then `server.state`. Hints need each document's text,
        // so they are computed while `docs` is held and before `server.state`.
        let mut docs = self.docs.lock();
        let prepared: Vec<(DocId, Vec<InlayHint>, bool)> = docs
            .iter()
            .filter(|(_, d)| d.path == path && d.notebook.is_none())
            .map(|(id, d)| {
                // Not `self.conv`: it would lock `docs` again for a UTF-8 server's text.
                let text = d.text.clone();
                let conv = Conv::new(enc, move |_: &Path| Some(text.clone()));
                let hints = closing_labels::hints(&conv, path, &d.text, labels.clone());
                let changed = !hints.is_empty() || d.closing_labels.as_ref().is_some_and(|c| !c.hints.is_empty());
                (*id, hints, changed)
            })
            .collect();
        server
            .with_live_generation(generation, |_| {
                let mut changed = false;
                for (id, hints, doc_changed) in prepared {
                    let Some(d) = docs.get_mut(&id) else { continue };
                    changed |= doc_changed;
                    d.closing_labels = Some(ClosingLabels { server: server.id, generation, hints });
                }
                changed
            })
            .unwrap_or(false)
    }

    fn closing_label_hints(&self, doc: DocId, range: Range) -> Vec<InlayHint> {
        let docs = self.docs.lock();
        let Some(d) = docs.get(&doc) else { return Vec::new() };
        let Some(c) = d.closing_labels.as_ref() else { return Vec::new() };
        if !d.servers.iter().any(|a| a.server.id == c.server && a.server.is_live(c.generation)) {
            return Vec::new();
        }
        c.hints.iter().filter(|h| range.start <= h.position && h.position <= range.end).cloned().collect()
    }

    pub async fn workspace_symbols(&self, query: &str, cancel: CancellationToken) -> IdeResult<Vec<WorkspaceSymbol>> {
        let servers: Vec<Arc<Server>> = self.servers.lock().clone();
        self.workspace_symbols_of(servers, query, cancel).await
    }

    pub(crate) async fn target_symbols(
        &self,
        t: &Target,
        query: &str,
        cancel: &CancellationToken,
        timeout: Duration,
    ) -> IdeResult<Vec<WorkspaceSymbol>> {
        let params = json!({ "query": query });
        let r = self
            .call::<_, Option<lsp::WorkspaceSymbolResponse>>(t, "workspace/symbol", params, Some(cancel), timeout)
            .await?;
        Ok(r.map(|r| convert::workspace_symbols(&self.conv(t.enc()), r)).unwrap_or_default())
    }

    pub(crate) async fn workspace_symbols_of(
        &self,
        servers: Vec<Arc<Server>>,
        query: &str,
        cancel: CancellationToken,
    ) -> IdeResult<Vec<WorkspaceSymbol>> {
        let resumed = self.resume_for_symbols(&servers, &cancel).await;
        let timeout = if resumed { idle::RESUMED_TIMEOUT } else { DEFAULT_TIMEOUT };
        let targets = self.ready_targets(&servers, |c| c.has("workspaceSymbolProvider")).await;
        if targets.is_empty() {
            return Err(unsupported(&servers, "workspace symbols"));
        }
        let requests = targets.iter().map(|t| {
            let cancel = &cancel;
            async move { (t, self.target_symbols(t, query, cancel, timeout).await) }
        });
        let mut out = Outcome::new();
        for (t, r) in join_all(requests).await {
            match r {
                Ok(syms) => {
                    self.note_virtual(&t.server, syms.iter().map(|s| s.location.uri.as_deref()));
                    out.value.get_or_insert_with(Vec::new).extend(syms);
                }
                Err(e) => out.fail(e),
            }
        }
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        out.finish(Vec::new())
    }

    pub async fn code_actions(&self, doc: DocId, range: Range, only: Vec<String>) -> IdeResult<Vec<CodeAction>> {
        self.query_code_actions(doc, range, only, None).await.map(|q| q.actions)
    }

    /// Like [`Self::code_actions`], only from servers that are already running and ready: never
    /// waits for a server that is still starting.
    pub async fn code_actions_now(&self, doc: DocId, range: Range, only: Vec<String>) -> IdeResult<Vec<CodeAction>> {
        self.restore_revision(doc);
        let snap = self.snapshot(doc)?;
        let targets = self.doc_ready_now_targets(&snap, &snap.servers, |c| c.has("codeActionProvider"));
        if targets.is_empty() {
            return Err(unsupported(&snap.servers, "code actions"));
        }
        self.code_actions_for_targets(doc, &snap, &targets, range, &only, None).await.map(|q| q.actions)
    }

    /// Like [`Self::code_actions`], cancellable, with the servers' advertised kinds.
    pub async fn code_action_query(
        &self,
        doc: DocId,
        range: Range,
        only: Vec<String>,
        cancel: CancellationToken,
    ) -> IdeResult<CodeActionQuery> {
        let result = self.query_code_actions(doc, range, only, Some(&cancel)).await;
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        result
    }

    async fn query_code_actions(
        &self,
        doc: DocId,
        range: Range,
        only: Vec<String>,
        cancel: Option<&CancellationToken>,
    ) -> IdeResult<CodeActionQuery> {
        let (snap, targets) = self.doc_targets(doc, "code actions", |c| c.has("codeActionProvider")).await?;
        self.code_actions_for_targets(doc, &snap, &targets, range, &only, cancel).await
    }

    async fn code_actions_for_targets(
        &self,
        doc: DocId,
        snap: &DocSnap,
        targets: &[Target],
        range: Range,
        only: &[String],
        cancel: Option<&CancellationToken>,
    ) -> IdeResult<CodeActionQuery> {
        let advertised_kinds = targets.iter().try_fold(Vec::<String>::new(), |mut acc, t| {
            for k in t.caps().code_action_kinds()? {
                if !acc.contains(&k) {
                    acc.push(k);
                }
            }
            Some(acc)
        });
        let with_diagnostics = !source_actions_only(only);
        let requests = targets.iter().map(|t| {
            let lsp_range = snap.range(t, range);
            let diagnostics: Vec<lsp::Diagnostic> = if with_diagnostics {
                t.server.diagnostics_matching(&snap.path, |d| convert::ranges_overlap(d.range, lsp_range))
            } else {
                Vec::new()
            };
            let mut context = json!({ "diagnostics": diagnostics, "triggerKind": 1 });
            if !only.is_empty() {
                context["only"] = json!(only);
            }
            let params = json!({ "textDocument": snap.ident(), "range": lsp_range, "context": context });
            async move {
                (
                    t,
                    self.call::<_, Option<Vec<lsp::CodeActionOrCommand>>>(
                        t,
                        "textDocument/codeAction",
                        params,
                        cancel,
                        DEFAULT_TIMEOUT,
                    )
                    .await,
                )
            }
        });
        let mut out = Outcome::new();
        for (t, r) in join_all(requests).await {
            match r {
                Ok(actions) => {
                    let conv = self.conv(t.enc());
                    let acc = out.value.get_or_insert_with(Vec::new);
                    let caps = t.caps();
                    acc.extend(
                        actions
                            .unwrap_or_default()
                            .into_iter()
                            .map(|a| {
                                let mut action =
                                    convert::code_action(&conv, &snap.path, a, t.server.id, &t.server.name);
                                self.tag_injected_origin(doc, &mut action.data);
                                self.tag_injected_command(doc, action.server, &mut action.command);
                                action
                            })
                            // Servers may ignore `only`, and the kinds kept for this one.
                            .filter(|a| caps.restriction.keeps_action(a.kind.as_deref())),
                    );
                }
                Err(e) => out.fail(e),
            }
        }
        out.finish(Vec::new()).map(|actions| CodeActionQuery { actions, advertised_kinds })
    }

    pub async fn resolve_code_action(&self, doc: DocId, mut action: CodeAction) -> IdeResult<CodeAction> {
        let original = action.clone();
        let host_doc = doc;
        let doc = self.resolve_injected_origin(doc, &mut action.data)?;
        let snap = self.snapshot(doc)?;
        let servers: Vec<Arc<Server>> = match snap.servers.iter().find(|s| s.id == action.server) {
            Some(s) => vec![s.clone()],
            None => self.servers.lock().iter().filter(|s| s.id == action.server).cloned().collect(),
        };
        let Some(t) =
            self.doc_ready_targets(&snap, &servers, |c| c.has_sub("codeActionProvider", "resolveProvider")).await.pop()
        else {
            return Ok(original);
        };
        if let Some(command) = action.command.take() {
            action.command = Some(self.injected_command(doc, command)?.1);
        }
        let resolved: lsp::CodeAction =
            self.call(&t, "codeAction/resolve", convert::lsp_code_action(&action), None, DEFAULT_TIMEOUT).await?;
        if doc != host_doc {
            self.check_injected_request(doc, snap.version)?;
        }
        let mut action = convert::merge_code_action(&self.conv(t.enc()), action, resolved);
        self.tag_injected_origin(doc, &mut action.data);
        self.tag_injected_command(doc, action.server, &mut action.command);
        Ok(action)
    }

    pub async fn execute_command(&self, doc: DocId, command: Command) -> IdeResult<()> {
        if command.command == injections::COMMAND {
            self.refresh_injections(doc).await?;
        }
        let (doc, command, server) = self.injected_command(doc, command)?;
        let servers = match self.snapshot(doc) {
            Ok(snap) => snap.servers,
            Err(_) => self.servers.lock().clone(),
        };
        let name = command.command.clone();
        let servers: Vec<_> = servers.into_iter().filter(|s| server.is_none_or(|id| s.id == id)).collect();
        let targets = self.ready_targets(&servers, |c| c.commands().contains(&name)).await;
        let t = targets
            .first()
            .ok_or_else(|| IdeError::unavailable(format!("no language server provides command `{name}`")))?;
        let params = json!({ "command": command.command, "arguments": command.arguments });
        let _: Value = self.call(t, "workspace/executeCommand", params, None, LONG_TIMEOUT).await?;
        Ok(())
    }

    /// Where other files import `doc`'s file (VS Code's Find File References): tsserver's
    /// `fileReferences` through vtsls' `typescript.tsserverRequest`, which also answers for a
    /// `.vue` component with the Vue TypeScript plugin (vtsls' own command refuses non-TS
    /// documents). A Svelte component's usages come from svelte-language-server instead
    /// ([`Self::svelte_component_references`]). Unavailable when neither server serves the document.
    pub async fn file_references(&self, doc: DocId, cancel: CancellationToken) -> IdeResult<Vec<Location>> {
        let snap = self.snapshot(doc)?;
        // Only the TypeScript servers are waited for, not every server of the document (linters).
        let ts: Vec<_> = snap.servers.iter().filter(|s| s.config.tsserver_project).cloned().collect();
        let targets = self.ready_targets(&ts, |c| c.commands().iter().any(|c| c == ts_file_moves::COMMAND)).await;
        let Some(t) = targets.first() else {
            return self.svelte_component_references(&snap, &cancel).await;
        };
        let params = json!({
            "command": ts_file_moves::COMMAND,
            "arguments": ["fileReferences", { "file": snap.path }],
        });
        let result: Value = self.call(t, "workspace/executeCommand", params, Some(&cancel), LONG_TIMEOUT).await?;
        Ok(ts_file_moves::file_references(&result))
    }

    /// Runs vtsls' own `command` for `doc`. typescript-language-server, TypeScript 7 and the
    /// Vue / Astro servers have none of these commands: they need vtsls.
    async fn vtsls_command(
        &self,
        doc: DocId,
        command: &str,
        arguments: impl FnOnce(&DocSnap, &Target) -> Option<Value>,
        cancel: Option<&CancellationToken>,
    ) -> IdeResult<(Target, Value)> {
        let snap = self.snapshot(doc)?;
        let t = self
            .ready_targets(&snap.servers, |c| c.commands().iter().any(|c| c == command))
            .await
            .into_iter()
            .find(|t| t.server.name == "vtsls")
            .ok_or_else(|| IdeError::unavailable("This needs the vtsls TypeScript language server"))?;
        let arguments =
            arguments(&snap, &t).ok_or_else(|| IdeError::invalid(format!("invalid `{command}` arguments")))?;
        let params = json!({ "command": command, "arguments": arguments });
        let result = self.call(&t, "workspace/executeCommand", params, cancel, LONG_TIMEOUT).await?;
        Ok((t, result))
    }

    /// Go to Source Definition: the JavaScript implementation of what `pos` refers to, not its
    /// `.d.ts` declaration (vtsls' `typescript.goToSourceDefinition`; web-ls and TypeScript 7
    /// have a request of their own).
    pub async fn source_definition(&self, doc: DocId, pos: Pos, cancel: CancellationToken) -> IdeResult<Vec<Location>> {
        const COMMAND: &str = "typescript.goToSourceDefinition";
        let by_request =
            |c: &ServerCaps| c.restriction.definition() && c.has_sub("experimental", "customSourceDefinitionProvider");
        let by_command = |c: &ServerCaps| c.commands().iter().any(|c| c == COMMAND);
        let feature = "go to source definition";
        let (snap, targets) = self.doc_targets(doc, feature, |c| by_request(c) || by_command(c)).await?;
        let (asked, others): (Vec<_>, Vec<_>) = targets.into_iter().partition(|t| by_request(&t.caps()));
        if !asked.is_empty() {
            let method = "custom/textDocument/sourceDefinition";
            return self.goto_in(&snap, &asked, method, pos, Some(&cancel), None).await;
        }
        let t = others.iter().find(|t| t.server.name == "vtsls").ok_or_else(|| unsupported(&snap.servers, feature))?;
        let params = json!({ "command": COMMAND, "arguments": [snap.uri, snap.position(t, pos)] });
        let locs: Option<Vec<lsp::Location>> =
            self.call(t, "workspace/executeCommand", params, Some(&cancel), LONG_TIMEOUT).await?;
        let conv = self.conv(t.enc());
        Ok(locs.iter().flatten().filter_map(|l| conv.location(l)).collect())
    }

    /// Opens the `tsconfig.json` / `jsconfig.json` of `doc`'s project, or the TS Server log:
    /// vtsls answers with `window/showDocument` (or a message when there is none).
    pub async fn open_typescript_file(&self, doc: DocId, what: TypeScriptFile) -> IdeResult<()> {
        let (command, with_uri) = match what {
            TypeScriptFile::ProjectConfig => {
                let snap = self.snapshot(doc)?;
                let js = snap.language.as_str().starts_with("javascript");
                (if js { "javascript.goToProjectConfig" } else { "typescript.goToProjectConfig" }, true)
            }
            TypeScriptFile::ServerLog => ("typescript.openTsServerLog", false),
        };
        self.vtsls_command(doc, command, |snap, _| Some(if with_uri { json!([snap.uri]) } else { json!([]) }), None)
            .await?;
        Ok(())
    }

    /// The files tsserver suggests for vtsls' Move to File `command` (from a code action).
    pub async fn move_to_file_targets(
        &self,
        doc: DocId,
        command: Command,
        cancel: CancellationToken,
    ) -> IdeResult<Vec<PathBuf>> {
        let snap = self.snapshot(doc)?;
        let request = ts_file_moves::move_to_file_suggestions_request(&snap.path, &command.arguments)
            .ok_or_else(|| IdeError::invalid("invalid Move to File command"))?;
        let (_, result) = self
            .vtsls_command(doc, ts_file_moves::COMMAND, |_, _| request.get("arguments").cloned(), Some(&cancel))
            .await?;
        Ok(ts_file_moves::move_to_file_suggestions(&result))
    }

    /// Whether a server of `doc` (`server`, when given) provides the command `name`. Code actions
    /// can carry commands other editors' extensions run themselves after the edit (vtsls'
    /// `_typescript.didOrganizeImports`): no server provides those.
    pub async fn provides_command(&self, doc: DocId, server: Option<ide_core::ServerId>, name: &str) -> bool {
        if name == injections::COMMAND {
            return self.provides_injected_command(doc, server);
        }
        let servers = match self.snapshot(doc) {
            Ok(snap) => snap.servers,
            Err(_) => self.servers.lock().clone(),
        };
        self.ready_targets(&servers, |c| c.commands().iter().any(|c| c == name))
            .await
            .iter()
            .any(|t| server.is_none_or(|s| t.server.id == s))
    }

    async fn command_target(&self, doc: DocId, server: ide_core::ServerId, name: &str) -> IdeResult<Target> {
        let snap = self.snapshot(doc)?;
        self.ready_targets(&snap.servers, |c| c.commands().iter().any(|c| c == name))
            .await
            .into_iter()
            .find(|t| t.server.id == server)
            .ok_or_else(|| IdeError::unavailable(format!("no language server provides command `{name}`")))
    }

    /// The entries a lazyEnum form field offers for `query` (`interactive/listEnum`), on the
    /// interactive server of `doc`. An empty list when the server does not do interactive resolution.
    pub async fn resolve_enum(
        &self,
        doc: DocId,
        server: ide_core::ServerId,
        query: EnumQuery,
        cancel: CancellationToken,
    ) -> IdeResult<Vec<FormEnumEntry>> {
        let interactive = {
            let servers = match self.snapshot(doc) {
                Ok(snap) => snap.servers,
                Err(_) => self.servers.lock().clone(),
            };
            servers.iter().find(|s| s.id == server).and_then(|s| s.running()).is_some_and(|run| {
                run.caps
                    .read()
                    .raw
                    .pointer("/experimental/interactiveResolveProvider/kinds")
                    .and_then(Value::as_array)
                    .is_some_and(|k| k.iter().any(|v| v == "command"))
            })
        };
        if !interactive {
            return Ok(Vec::new());
        }
        let snap = self.snapshot(doc)?;
        let t = self
            .ready_targets(&snap.servers, |_| true)
            .await
            .into_iter()
            .find(|t| t.server.id == server)
            .ok_or_else(|| IdeError::unavailable("language server is not running"))?;
        let params = json!({ "source": query.source, "config": query.config, "query": query.query });
        self.call(&t, "interactive/listEnum", params, Some(&cancel), LONG_TIMEOUT).await
    }

    /// Resolve only after explicit invocation; previews must never ask for input.
    pub async fn resolve_command(
        &self,
        doc: DocId,
        server: ide_core::ServerId,
        command: Command,
        answers: Vec<FormAnswer>,
        cancel: CancellationToken,
    ) -> IdeResult<Option<CommandForm>> {
        let (doc, command, pinned) = self.injected_command(doc, command)?;
        if pinned.is_some_and(|id| id != server) {
            return Err(IdeError::cancelled());
        }
        // Nothing to ask for a command its server doesn't provide (executing it decides).
        if !self.provides_command(doc, Some(server), &command.command).await {
            return Ok(None);
        }
        let t = self.command_target(doc, server, &command.command).await?;
        let interactive = t.server.name == "gopls"
            && t.caps()
                .raw
                .pointer("/experimental/interactiveResolveProvider/kinds")
                .and_then(Value::as_array)
                .is_some_and(|k| k.iter().any(|v| v == "command"));
        if !interactive {
            return Ok(None);
        }
        let params = json!({ "command": command.command, "arguments": command.arguments, "formAnswers": answers });
        let response: Value = self.call(&t, "command/resolve", params, Some(&cancel), LONG_TIMEOUT).await?;
        let parse_error = |e: serde_json::Error| IdeError::internal(format!("invalid command form: {e}"));
        let fields = response.get("formFields").filter(|v| !v.is_null()).cloned().unwrap_or(json!([]));
        for field in fields.as_array().into_iter().flatten() {
            if !matches!(
                field.pointer("/type/kind").and_then(Value::as_str),
                Some("string" | "enum" | "lazyEnum" | "file")
            ) {
                return Err(IdeError::unavailable("unsupported command input type"));
            }
        }
        let mut command = Some(Command {
            title: command.title,
            command: response
                .get("command")
                .and_then(Value::as_str)
                .ok_or_else(|| IdeError::internal("command form omitted command"))?
                .to_owned(),
            arguments: serde_json::from_value(response.get("arguments").cloned().unwrap_or(json!([])))
                .map_err(parse_error)?,
        });
        self.tag_injected_command(doc, server, &mut command);
        Ok(Some(CommandForm {
            command: command.expect("resolved command"),
            form_fields: serde_json::from_value(fields).map_err(parse_error)?,
            form_answers: serde_json::from_value(
                response.get("formAnswers").filter(|v| !v.is_null()).cloned().unwrap_or(json!([])),
            )
            .map_err(parse_error)?,
        }))
    }

    /// Execute on the originating server and return files from successfully applied edits.
    pub async fn execute_action_command(
        &self,
        doc: DocId,
        server: ide_core::ServerId,
        command: Command,
        answers: Vec<FormAnswer>,
        cancel: CancellationToken,
    ) -> IdeResult<Vec<PathBuf>> {
        if command.command == injections::COMMAND {
            self.refresh_injections(doc).await?;
        }
        let (doc, command, pinned) = self.injected_command(doc, command)?;
        if pinned.is_some_and(|id| id != server) {
            return Err(IdeError::cancelled());
        }
        let t = self.command_target(doc, server, &command.command).await?;
        let open_created = t.server.name == "gopls" && command.command == "gopls.add_test";
        let mut edits = self.applied_edits.subscribe();
        let mut params = json!({ "command": command.command, "arguments": command.arguments });
        if !answers.is_empty() {
            params["formAnswers"] = json!(answers);
        }
        let _: Value = self.call(&t, "workspace/executeCommand", params, Some(&cancel), LONG_TIMEOUT).await?;
        let mut created = Vec::new();
        while let Ok((origin, edit)) = edits.try_recv() {
            if open_created && origin == server {
                for file in edit.files {
                    if let ide_core::FileEdit::Create { path, .. } = file {
                        created.push(path.into());
                    }
                }
            }
        }
        Ok(created)
    }

    pub async fn prepare_rename(&self, doc: DocId, pos: Pos) -> IdeResult<Option<Range>> {
        let (snap, targets) = self.doc_targets(doc, "rename", |c| c.has("renameProvider")).await?;
        let mut out = Outcome::new();
        for t in &targets {
            match self.prepare_rename_on(&snap, t, pos).await {
                Ok(Some(range)) => return Ok(Some(range)),
                Ok(None) => out.value = Some(None),
                Err(e) => out.fail(e),
            }
        }
        out.finish(None)
    }

    /// What `t` renames at `pos`; one without `prepareRename` renames the word there.
    async fn prepare_rename_on(&self, snap: &DocSnap, t: &Target, pos: Pos) -> IdeResult<Option<Range>> {
        if !t.caps().has_sub("renameProvider", "prepareProvider") {
            return Ok(snap.text.word_range_at(pos));
        }
        let r: Option<lsp::PrepareRenameResponse> =
            self.call(t, "textDocument/prepareRename", snap.pos_params(t, pos), None, DEFAULT_TIMEOUT).await?;
        let conv = self.conv(t.enc());
        Ok(match r {
            None => None,
            Some(lsp::PrepareRenameResponse::Range(r)) => Some(conv.range(&snap.path, r)),
            Some(lsp::PrepareRenameResponse::RangeWithPlaceholder { range, .. }) => Some(conv.range(&snap.path, range)),
            Some(lsp::PrepareRenameResponse::DefaultBehavior { default_behavior }) => {
                if default_behavior {
                    snap.text.word_range_at(pos)
                } else {
                    None
                }
            }
        })
    }

    /// Renames across the project: like [`Self::references_streaming`], files outside the
    /// server's analysis scope that mention the name are opened for the request.
    /// Every server that can rename there does: the Angular server adds the
    /// templates to vtsls's edit, whose own edits win where both change the same text.
    /// Where it can't, see [`angular_rename`].
    pub async fn rename(
        &self,
        doc: DocId,
        pos: Pos,
        new_name: String,
        cancel: CancellationToken,
    ) -> IdeResult<Renamed> {
        let (snap, targets) = self.doc_targets(doc, "rename", |c| c.has("renameProvider")).await?;
        // What the servers are asked about; any of it that changes until their answers are in voids them.
        let texts = angular_rename::beside_typescript(&snap, &targets, pos).then(|| Arc::new(self.open_texts()));
        let (renaming, mut templates) = self.rename_targets(&snap, &targets, pos).await;
        let edits = join_all(renaming.iter().map(|t| self.rename_on(&snap, t, pos, &new_name, &cancel))).await;
        let mut out = Outcome::new();
        let mut incomplete = None;
        for (t, edit) in renaming.iter().zip(edits) {
            // The Angular server may refuse only now, with an empty edit.
            if texts.is_some() && t.server.name == angular::SERVER {
                match &edit {
                    Ok(renamed) if renamed.edit.files.is_empty() => templates = Templates::Refused(t),
                    Ok(_) => {}
                    Err(_) => templates = Templates::Unchecked,
                }
            }
            match edit {
                Ok(renamed) => {
                    incomplete = incomplete.or(renamed.incomplete);
                    match &mut out.value {
                        Some(merged) => convert::merge_workspace_edit(merged, renamed.edit),
                        None => out.value = Some(renamed.edit),
                    }
                }
                // The Angular server's edit alone would leave the TypeScript usages behind.
                Err(e) if texts.is_some() && t.server.name != angular::SERVER => return Err(e),
                Err(e) => out.fail(e),
            }
        }
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let mut edit = out.finish(WorkspaceEdit::default())?;
        let left_out = !matches!(templates, Templates::Covered) && !edit.files.is_empty();
        let checked = if left_out && self.may_be_in_templates(&snap, &targets, pos, &cancel).await {
            match (templates, &texts) {
                (Templates::Refused(t), Some(texts)) => {
                    self.rename_in_templates(&snap, t, pos, &new_name, &mut edit, texts.clone(), &cancel).await?
                }
                _ => false,
            }
        } else {
            true
        };
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        if texts.is_some_and(|texts| self.changed_since(&texts, &edit)) {
            return Err(IdeError::new(ErrorKind::OutOfSync, "a file changed while computing rename; request it again"));
        }
        if !checked {
            incomplete = incomplete.or(Some(ReferencesIncomplete::ServerFailed));
        }
        Ok(Renamed { preview: false, edit, incomplete })
    }

    /// The servers that can rename at `pos`, the first one when none can (a
    /// single one is asked without `prepareRename`), and who renames the templates.
    async fn rename_targets<'t>(
        &self,
        snap: &DocSnap,
        targets: &'t [Target],
        pos: Pos,
    ) -> (Vec<&'t Target>, Templates<'t>) {
        let mut templates = Templates::Covered;
        if targets.len() > 1 {
            let prepared = join_all(targets.iter().map(|t| self.prepare_rename_on(snap, t, pos))).await;
            if angular_rename::beside_typescript(snap, targets, pos)
                && let Some((t, r)) = targets.iter().zip(&prepared).find(|(t, _)| t.server.name == angular::SERVER)
            {
                templates = match r {
                    Ok(Some(_)) => Templates::Covered,
                    Ok(None) => Templates::Refused(t),
                    Err(_) => Templates::Unchecked,
                };
            }
            let able: Vec<&Target> =
                targets.iter().zip(prepared).filter(|(_, r)| matches!(r, Ok(Some(_)))).map(|(t, _)| t).collect();
            // CSS Modules Kit (vtsls) renames a class in the stylesheet and its scripts; the CSS
            // server's own edit replaces the whole selector (`.button`) and would drop the dot.
            if able.iter().any(|t| t.server.name == "vtsls") {
                return (able.into_iter().filter(|t| t.server.name != CSS_SERVER).collect(), templates);
            }
            if !able.is_empty() {
                return (able, templates);
            }
        }
        (vec![&targets[0]], templates)
    }

    async fn rename_on(
        &self,
        snap: &DocSnap,
        t: &Target,
        pos: Pos,
        new_name: &str,
        cancel: &CancellationToken,
    ) -> IdeResult<Renamed> {
        let query = || async {
            let mut params = snap.pos_params(t, pos);
            params["newName"] = json!(new_name);
            // A server still analysing an edit withdraws the rename (`ContentModified`, which
            // arrives as a cancellation). The user asked for it: ask again shortly instead of
            // dropping it without a word, and say why if it keeps being withdrawn.
            let mut attempt = 0;
            let r: Option<lsp::WorkspaceEdit> = loop {
                match self.call(t, "textDocument/rename", params.clone(), Some(cancel), LONG_TIMEOUT).await {
                    Err(e) if e.kind == ide_core::error::ErrorKind::Cancelled && !cancel.is_cancelled() => {
                        attempt += 1;
                        if attempt >= RENAME_ATTEMPTS {
                            return Err(IdeError::invalid(format!(
                                "{} was still analysing a change and withdrew the rename; try again",
                                t.server.name
                            )));
                        }
                        tokio::time::sleep(RENAME_RETRY_DELAY).await;
                    }
                    r => break r?,
                }
            };
            Ok(r.map(|e| convert::workspace_edit(&self.conv(t.enc()), e)).unwrap_or_default())
        };
        // The Angular server renames in the file's own project only, whatever is open.
        if t.server.name == angular::SERVER {
            let edit = query().await?;
            let empty = edit.files.is_empty();
            let w = scope::Widened::only((), empty, &t.server);
            return Ok(Renamed { preview: false, edit, incomplete: w.incomplete });
        }
        let files = |e: &WorkspaceEdit| {
            e.files
                .iter()
                .filter_map(|f| match f {
                    ide_core::FileEdit::Edit { path, .. } => Some(path.to_path_buf()),
                    _ => None,
                })
                .collect()
        };
        let w = self.widened(snap, t, pos, cancel, query, files, |_| {}).await?;
        // The second edit covers the first: its files stay analysed.
        let mut edit = w.second.unwrap_or(w.first);
        let mut more: BTreeMap<PathBuf, Vec<TextEdit>> = BTreeMap::new();
        for l in self.go_mentions_beyond_search(snap, t, pos, cancel, false).await.locations {
            more.entry(l.path.to_path_buf())
                .or_default()
                .push(TextEdit { range: l.range, new_text: new_name.to_owned() });
        }
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let files =
            more.into_iter().map(|(path, edits)| ide_core::FileEdit::Edit { path: path.into(), edits, version: None });
        convert::merge_workspace_edit(&mut edit, WorkspaceEdit { files: files.collect(), ..Default::default() });
        Ok(Renamed { preview: false, edit, incomplete: w.incomplete })
    }

    // ---- file operations (`workspace/willRenameFiles`, `workspace/didRenameFiles`) ----

    /// Servers that may care about `paths` (with `is_dir`) moving: those serving
    /// their languages (started when needed) and every other running server.
    fn servers_for_paths(&self, paths: &[(PathBuf, bool)]) -> Vec<Arc<Server>> {
        let mut out: Vec<Arc<Server>> = Vec::new();
        for (path, is_dir) in paths {
            let files = if *is_dir { sample_files(path, FILE_OP_SAMPLE) } else { vec![path.clone()] };
            let mut langs: Vec<LanguageId> = Vec::new();
            for f in &files {
                let l = self.languages.detect(f, None);
                if !langs.contains(&l) {
                    langs.push(l);
                }
            }
            for l in langs {
                for s in self.servers_for(&l, path) {
                    if !out.iter().any(|o| o.id == s.id) {
                        out.push(s);
                    }
                }
            }
        }
        // Loose files are no workspace a server of another file would need to follow.
        if self.loose_files.read().is_some() {
            return out;
        }
        let running: Vec<Arc<Server>> = self.servers.lock().iter().filter(|s| s.running().is_some()).cloned().collect();
        for s in running {
            if !out.iter().any(|o| o.id == s.id) {
                out.push(s);
            }
        }
        out
    }

    /// `{ files: [{ oldUri, newUri }] }` for the moves `t`'s `op` filters accept.
    fn file_op_params(t: &Target, op: &str, moves: &[(PathBuf, PathBuf, bool)]) -> Option<Value> {
        let caps = t.caps();
        let filters = file_ops::parse_filters(caps.file_operation(op))?;
        let files: Vec<Value> = moves
            .iter()
            .filter(|(from, _, is_dir)| file_ops::any_match(&filters, from, *is_dir))
            .map(|(from, to, _)| json!({ "oldUri": uri::path_to_uri(from), "newUri": uri::path_to_uri(to) }))
            .collect();
        (!files.is_empty()).then(|| json!({ "files": files }))
    }

    /// Some servers (tsserver) only answer for files of a loaded project: when
    /// `t` has no document open, one moved file of its languages is opened for the request.
    fn open_for_file_op(&self, t: &Target, moves: &[(PathBuf, PathBuf, bool)]) -> scope::TransientFiles<'_> {
        let mut opened = scope::TransientFiles::empty(self, t);
        if !t.caps().open_close {
            return opened;
        }
        let busy =
            self.docs.lock().values().any(|d| {
                d.servers.iter().any(|a| a.server.id == t.server.id && a.opened_gen == Some(t.run.generation))
            });
        if busy {
            return opened;
        }
        let languages = t.server.languages();
        let candidate =
            moves.iter().flat_map(
                |(from, _, is_dir)| {
                    if *is_dir { sample_files(from, FILE_OP_SAMPLE) } else { vec![from.clone()] }
                },
            );
        for file in candidate {
            // A move may have already removed the sampled entry on disk.
            if !file.is_file() {
                continue;
            }
            let language = self.languages.detect(&file, None);
            if !languages.contains(&language) {
                continue;
            }
            let Ok(text) = std::fs::read_to_string(&file) else { continue };
            opened.hold(&file, &language, &text);
            break;
        }
        opened
    }

    /// Asks the servers for the edits that keep references intact when files or
    /// folders move (`moves`: from → to, before the move happens).
    pub async fn will_rename_files(
        &self,
        moves: &[(PathBuf, PathBuf)],
        cancel: CancellationToken,
    ) -> IdeResult<FileRenameEdits> {
        let moves = with_kind(moves);
        let servers = self.servers_for_paths(&moves.iter().map(|(f, _, d)| (f.clone(), *d)).collect::<Vec<_>>());
        for s in &servers {
            self.ensure_started(s);
        }
        let ready = join_all(servers.iter().map(|s| s.wait_ready(FILE_OP_START_WAIT))).await;
        let targets: Vec<Target> =
            servers.iter().zip(ready).filter_map(|(s, run)| Some(Target::new(s.clone(), run?))).collect();
        self.file_rename_edits(targets, &moves, LONG_TIMEOUT, cancel).await
    }

    /// Whether a running Java server serves one of `paths`.
    pub fn has_java_server(&self, paths: &[PathBuf]) -> bool {
        !self.java_targets(paths.iter()).is_empty()
    }

    fn java_targets<'a>(&self, paths: impl Iterator<Item = &'a PathBuf>) -> Vec<Target> {
        let java = LanguageId::new("java");
        let mut targets: Vec<Target> = Vec::new();
        for s in paths.flat_map(|path| self.servers_for(&java, path)) {
            if !targets.iter().any(|t| t.server.id == s.id)
                && let Some(run) = s.running()
            {
                targets.push(Target::new(s, run));
            }
        }
        targets
    }

    /// The edits [`Self::will_rename_files`] would make for Java files and folders that are copied
    /// instead (`copies`: from → to, before the copy). A copy doesn't wait for a server to start:
    /// only the running ones are asked.
    ///
    /// `texts` is what the copy of each Java file will have. Edits are positions in the text the
    /// server has, and a server may read a file on disk differently, so each file is open there with
    /// that very text for the request. Fails when an editor has it open with another one.
    pub async fn java_copy_edits(
        &self,
        copies: &[(PathBuf, PathBuf)],
        texts: &[(PathBuf, String)],
    ) -> IdeResult<FileRenameEdits> {
        let java = LanguageId::new("java");
        let targets = self.java_targets(copies.iter().map(|(from, _)| from));
        let unsure = |path: &Path| {
            IdeError::invalid(format!(
                "{} has unsaved changes or is open in another way than as this Java file",
                path.display()
            ))
        };
        // Before `file_rename_edits` opens a sample file with the text on disk.
        let mut held = Vec::new();
        for t in &targets {
            if !t.caps().open_close {
                return Err(IdeError::invalid(format!("{} doesn't take the text of files", t.server.name)));
            }
            let mut opened = scope::TransientFiles::empty(self, t);
            let mut versions = Vec::with_capacity(texts.len());
            for (path, text) in texts {
                let version = self.served_version(t, path, text).ok_or_else(|| unsure(path))?;
                if version.is_none() && !opened.hold_alone(path, &java, text) {
                    return Err(unsure(path));
                }
                versions.push(version);
            }
            held.push((opened, versions));
        }
        let edits = self
            .file_rename_edits(targets.clone(), &with_kind(copies), DEFAULT_TIMEOUT, CancellationToken::new())
            .await?;
        for (t, (_, versions)) in targets.iter().zip(&held) {
            for ((path, text), version) in texts.iter().zip(versions) {
                // An editor may have opened, changed or closed the file meanwhile.
                let taken = version.is_none() && !t.server.suppresses_diagnostics(path);
                if taken || self.served_version(t, path, text).as_ref() != Some(version) {
                    return Err(IdeError::invalid(format!("{} was changed meanwhile", path.display())));
                }
            }
        }
        Ok(edits)
    }

    /// The document and version at which an editor has `path` open on `t` with exactly `text`,
    /// `Some(None)` when no editor has it open. `None`: open with another text, on another server
    /// or through a link, or `t` was restarted.
    fn served_version(&self, t: &Target, path: &Path, text: &str) -> Option<Option<(DocId, i32)>> {
        t.server.running().filter(|run| run.generation == t.run.generation)?;
        let docs = self.docs.lock();
        let mut version = None;
        for (id, d) in docs.iter().filter(|(_, d)| d.path == path || d.canonical == path) {
            let served = d.servers.iter().any(|a| a.server.id == t.server.id && a.opened_gen == Some(t.run.generation));
            if d.path != path || !served || d.text.as_str() != text {
                return None;
            }
            version = Some((*id, d.version));
        }
        Some(version)
    }

    async fn file_rename_edits(
        &self,
        targets: Vec<Target>,
        moves: &[(PathBuf, PathBuf, bool)],
        timeout: Duration,
        cancel: CancellationToken,
    ) -> IdeResult<FileRenameEdits> {
        let mut out = FileRenameEdits::default();
        let mut svelte = WorkspaceEdit::default();
        for t in targets {
            let Some(params) = Self::file_op_params(&t, "willRename", moves) else {
                if t.server.config.tsserver_project && t.caps().commands().iter().any(|c| c == ts_file_moves::COMMAND) {
                    out.servers.push(t.server.name.clone());
                    let opened = self.open_for_file_op(&t, moves);
                    for (from, to, _) in moves {
                        let r: IdeResult<Value> = self
                            .call(
                                &t,
                                "workspace/executeCommand",
                                ts_file_moves::request(from, to),
                                Some(&cancel),
                                timeout,
                            )
                            .await;
                        match r {
                            Ok(result) => out.edit.files.extend(ts_file_moves::edit(&result).files),
                            Err(e) if e.kind == ErrorKind::Cancelled && cancel.is_cancelled() => return Err(e),
                            Err(e) => out.errors.push(e.message),
                        }
                    }
                    drop(opened);
                } else if t.server.name == svelte_file_moves::SERVER {
                    out.servers.push(t.server.name.clone());
                    let opened = self.open_for_file_op(&t, moves);
                    for (from, to, _) in moves {
                        if cancel.is_cancelled() {
                            return Err(IdeError::cancelled());
                        }
                        let r: IdeResult<Option<lsp::WorkspaceEdit>> = self
                            .call(
                                &t,
                                svelte_file_moves::METHOD,
                                svelte_file_moves::request(from, to),
                                Some(&cancel),
                                timeout,
                            )
                            .await;
                        // VS Code asks after the move; here the edits join the move's preview and
                        // undo, so the request comes first. The server takes it for the move
                        // itself: its project then holds the file at `to`, read before anything is
                        // there. Asking for the way back restores its project, whether the move is
                        // made or not; the documents it dropped are sent again.
                        let back: IdeResult<Value> = self
                            .call(&t, svelte_file_moves::METHOD, svelte_file_moves::request(to, from), None, timeout)
                            .await;
                        if let Err(e) = back {
                            tracing::debug!("{}: {}: {e:?}", t.server.name, svelte_file_moves::METHOD);
                        }
                        self.reopen_svelte_documents(&t, from);
                        match r {
                            Ok(Some(edit)) => {
                                svelte.files.extend(convert::workspace_edit(&self.conv(t.enc()), edit).files)
                            }
                            Ok(None) => {}
                            Err(e) if e.kind == ErrorKind::Cancelled && cancel.is_cancelled() => return Err(e),
                            Err(e) => out.errors.push(e.message),
                        }
                    }
                    drop(opened);
                }
                continue;
            };
            out.servers.push(t.server.name.clone());
            let opened = self.open_for_file_op(&t, moves);
            let start = std::time::Instant::now();
            let mut attempt = 0;
            // A server still taking in a file change withdraws the answer (`ContentModified`).
            let r: IdeResult<Option<lsp::WorkspaceEdit>> = loop {
                let left = timeout.saturating_sub(start.elapsed());
                match self.call(&t, "workspace/willRenameFiles", params.clone(), Some(&cancel), left).await {
                    Err(e) if e.kind == ErrorKind::Cancelled && !cancel.is_cancelled() => {
                        attempt += 1;
                        if attempt >= RENAME_ATTEMPTS || start.elapsed() + RENAME_RETRY_DELAY >= timeout {
                            break Err(IdeError::invalid(format!(
                                "{} was still analysing a change and withdrew its answer",
                                t.server.name
                            )));
                        }
                        tokio::time::sleep(RENAME_RETRY_DELAY).await;
                    }
                    r => break r,
                }
            };
            drop(opened);
            match r {
                Ok(Some(edit)) => out.edit.files.extend(convert::workspace_edit(&self.conv(t.enc()), edit).files),
                Ok(None) => {}
                Err(e) if e.kind == ErrorKind::Cancelled && cancel.is_cancelled() => return Err(e),
                Err(e) => out.errors.push(e.message),
            }
        }
        // After the others: what they already update is left out.
        svelte_file_moves::merge(&mut out.edit, svelte, moves);
        Ok(out)
    }

    /// Tells running servers that files or folders moved (`moves`: from → to, after the move).
    pub fn did_rename_files(&self, moves: &[(PathBuf, PathBuf)]) {
        if !moves.is_empty() {
            self.configuration_cache.lock().invalidate_paths();
            self.unity_guids.lock().files_moved(&self.project_root, moves);
        }
        let moves: Vec<(PathBuf, PathBuf, bool)> =
            moves.iter().map(|(f, t)| (f.clone(), t.clone(), t.is_dir())).collect();
        let servers: Vec<Arc<Server>> = self.servers.lock().clone();
        for s in servers {
            let Some(run) = s.running() else { continue };
            let t = Target::new(s.clone(), run);
            let Some(params) = Self::file_op_params(&t, "didRename", &moves) else { continue };
            if let Err(e) = t.run.peer.notify("workspace/didRenameFiles", params) {
                tracing::debug!("{}: didRenameFiles: {e}", s.name);
            }
        }
    }

    /// Files that changed on disk, outside the editor too (a checkout, another tool), sent to
    /// running servers through `workspace/didChangeWatchedFiles`. A server that registered file
    /// watchers hears of what they match, including `excluded_dirs` (folders in excluded or
    /// ignored trees whose entries came or went, reported as created): a package installed
    /// into `.venv` or a `go.mod` rewritten by `go get` is picked up without a restart. Other
    /// servers hear of their languages' files under their root; without it jdtls's incremental
    /// build never sees them, so a launch runs stale classes.
    ///
    /// Creates and changes for documents synced on a server's current instance are left out.
    /// Their text reaches the server through `didOpen`/`didChange`, including clean-buffer
    /// reloads. A server that re-reads the file on the watched change (csharp-ls) would apply
    /// the reload and then the `didChange` computed against the pre-reload copy, so it would
    /// keep analysing content that diverges from both the disk and the editor (#1780).
    /// Deletions still reach it: document sync does not describe workspace membership.
    pub fn watched_files_changed(
        &self,
        created: &[PathBuf],
        modified: &[PathBuf],
        removed: &[PathBuf],
        excluded_dirs: &[PathBuf],
    ) {
        self.watched_files_changed_for(None, created, modified, removed, excluded_dirs);
    }

    /// As `watched_files_changed`, with ignored paths that require a matching registered watcher.
    pub fn watched_files_changed_with_ignored(
        &self,
        created: &[PathBuf],
        modified: &[PathBuf],
        removed: &[PathBuf],
        excluded_dirs: &[PathBuf],
        ignored: [&[PathBuf]; 3],
    ) {
        self.dispatch_watched_files(None, created, modified, removed, excluded_dirs, ignored);
    }

    /// Until the returned value is dropped, rust-analyzer hears of watched file changes only then,
    /// in order: it must not react to files a VCS command put aside while it runs (#11730).
    pub fn hold_watched_files(&self) -> WatchedFilesHold<'_> {
        self.watched_hold.hold();
        WatchedFilesHold(self)
    }

    /// Forgets the Unity GUID index after dropped watcher events or a rescan, so the next lookup
    /// rebuilds it from the project folders.
    pub fn watched_files_rescanned(&self) {
        self.unity_guids.lock().invalidate();
    }

    /// [`Self::watched_files_changed`] for the servers in `only` (all when `None`).
    pub(crate) fn watched_files_changed_for(
        &self,
        only: Option<&HashSet<ide_core::ServerId>>,
        created: &[PathBuf],
        modified: &[PathBuf],
        removed: &[PathBuf],
        excluded_dirs: &[PathBuf],
    ) {
        self.dispatch_watched_files(only, created, modified, removed, excluded_dirs, [&[]; 3]);
    }

    fn dispatch_watched_files(
        &self,
        only: Option<&HashSet<ide_core::ServerId>>,
        created: &[PathBuf],
        modified: &[PathBuf],
        removed: &[PathBuf],
        excluded_dirs: &[PathBuf],
        [ignored_created, ignored_modified, ignored_removed]: [&[PathBuf]; 3],
    ) {
        use file_watch::Change;
        let asmdefs_changed = created
            .iter()
            .chain(modified)
            .chain(removed)
            .chain(excluded_dirs)
            .chain(ignored_created)
            .chain(ignored_modified)
            .chain(ignored_removed)
            .any(|path| unity_asmdef::is_project_file_change(path));
        if asmdefs_changed {
            self.bump_workspace_revision();
            self.refresh_asmdef_diagnostics();
        }
        {
            let mut guids = self.unity_guids.lock();
            guids.files_changed(&self.project_root, created, modified, removed, excluded_dirs);
            guids.files_changed(&self.project_root, ignored_created, ignored_modified, ignored_removed, &[]);
        }
        if !created.is_empty()
            || !removed.is_empty()
            || !excluded_dirs.is_empty()
            || !ignored_created.is_empty()
            || !ignored_removed.is_empty()
        {
            self.configuration_cache.lock().invalidate_paths();
        }
        let servers: Vec<Arc<Server>> = self.servers.lock().clone();
        if servers.iter().any(|s| s.name == xml_catalog::SERVER && only.is_none_or(|ids| ids.contains(&s.id)))
            && (created.iter().chain(removed).any(|path| xml_catalog::affects_catalog(path))
                || modified.iter().any(|path| xml_catalog::is_spring_schemas(path)))
            && let Some(me) = self.me.upgrade()
        {
            me.reconfigure_soon();
        }
        for server in &servers {
            server.idle_files_changed(self.sink(), modified.iter().chain(removed));
        }
        let reload = if servers.iter().any(|s| s.name == roslyn::NAME) {
            roslyn::projects_under_new_editorconfigs(created)
        } else {
            Vec::new()
        };
        let open: HashMap<(ide_core::ServerId, u64), HashSet<PathBuf>> = {
            let docs = self.docs.lock();
            let mut open: HashMap<_, HashSet<_>> = HashMap::new();
            for d in docs.values() {
                for a in &d.servers {
                    if let Some(generation) = a.opened_gen {
                        open.entry((a.server.id, generation))
                            .or_default()
                            .extend([d.path.clone(), d.canonical.clone()]);
                    }
                }
            }
            open
        };
        let canonical: HashMap<_, _> = created
            .iter()
            .chain(modified)
            .chain(ignored_created)
            .chain(ignored_modified)
            .filter_map(|p| ide_core::canonicalize(p).ok().map(|c| (p, c)))
            .collect();
        // The tree also reports an ignored removal when it cannot tell whether a directory vanished.
        let ignored_deletions: HashSet<_> = ignored_removed.iter().collect();
        for s in servers {
            if only.is_some_and(|only| !only.contains(&s.id)) {
                continue;
            }
            let Some(run) = s.running() else { continue };
            let open = open.get(&(s.id, run.generation)).filter(|_| run.caps.read().sync != SyncKind::None);
            // jdtls owns its annotation-processor output; javac's copy of those files is not an edit.
            let jdtls = s.name == "jdtls";
            let send = |p: &PathBuf, change: Change| {
                if jdtls && jdtls::is_processor_output(p) {
                    return false;
                }
                change == Change::Deleted
                    || !open
                        .is_some_and(|paths| paths.contains(p) || canonical.get(p).is_some_and(|c| paths.contains(c)))
            };
            let all = [(created, Change::Created), (modified, Change::Changed), (removed, Change::Deleted)]
                .into_iter()
                .flat_map(|(paths, change)| paths.iter().map(move |p| (p, change)))
                .filter(|(p, change)| *change != Change::Deleted || !ignored_deletions.contains(p));
            let watchers = run.watchers.read();
            let roots = self.server_workspace_roots(&s);
            let projects: Vec<PathBuf>;
            let mut changes: Vec<(&PathBuf, Change)> = if watchers.is_empty() {
                // Dart watches the filesystem itself and rejects this unregistered notification.
                if s.name == "dart" {
                    continue;
                }
                let languages = s.languages();
                all.filter(|(p, change)| {
                    roots.iter().any(|root| p.starts_with(root))
                        && languages.contains(&self.languages.detect(p, None))
                        && send(p, *change)
                })
                .collect()
            } else {
                let ignored = [
                    (ignored_created, Change::Created),
                    (ignored_modified, Change::Changed),
                    (ignored_removed, Change::Deleted),
                ]
                .into_iter()
                .flat_map(|(paths, change)| paths.iter().map(move |p| (p, change)));
                all.chain(excluded_dirs.iter().map(|p| (p, Change::Created)))
                    .chain(ignored)
                    .filter(|(p, change)| roots.iter().any(|root| watchers.wants(root, p, *change)) && send(p, *change))
                    .collect()
            };
            drop(watchers);
            let stale: Vec<PathBuf>;
            if s.name == roslyn::NAME {
                // Once each: Roslyn watches the projects it has loaded. One opened before a project
                // it references existed resolves the reference only when it reloads.
                let mut opened = run.opened_projects.lock();
                for path in removed.iter().chain(ignored_removed) {
                    opened.remove(path);
                }
                let mut new = roslyn::new_projects(&roots, created, ignored_created);
                new.retain(|p| !opened.contains(p));
                if !new.is_empty() {
                    stale = roslyn::projects_referencing(&opened, &new);
                    let uris: Vec<_> = new.iter().map(|p| uri::path_to_uri_string(p)).collect();
                    if let Err(e) = run.peer.notify("project/open", json!({ "projects": uris })) {
                        tracing::debug!("{}: project/open: {e}", s.name);
                    } else {
                        if new.iter().any(|p| roslyn::is_roslyn_project(p)) {
                            run.workspace_projects.store(true, Ordering::Release);
                        }
                        opened.extend(new);
                        changes.extend(stale.iter().map(|p| (p, Change::Changed)));
                    }
                }
                drop(opened);
                changes.extend(reload.iter().map(|p| (p, Change::Changed)));
                // Roslyn built its project model when the server started, so a source file
                // created outside the editor stays outside it (#9159): its declaration is
                // unresolved until the analyzer restarts. The project owning the file (or the
                // projects above it when ownership is unclear) is reported as changed, which has
                // Roslyn reload it with the file. The same open/canonical filter as above keeps a
                // restored or atomic-replace copy of an open document from reloading the project
                // behind the editor's back.
                let languages = s.languages();
                // Each directory once: a checkout creates many files under the same folders.
                let created_sources: Vec<&PathBuf> = created
                    .iter()
                    .filter(|p| {
                        roots.iter().any(|root| p.starts_with(root))
                            && languages.contains(&self.languages.detect(p, None))
                            && send(p, Change::Created)
                    })
                    .collect();
                let dirs: std::collections::BTreeSet<&Path> = created_sources
                    .iter()
                    .flat_map(|p| {
                        p.ancestors().skip(1).take_while(|dir| roots.iter().any(|root| dir.starts_with(root)))
                    })
                    .collect();
                let dir_projects: HashMap<&Path, Vec<PathBuf>> = dirs
                    .into_iter()
                    .map(|dir| {
                        let mut found: Vec<PathBuf> = std::fs::read_dir(dir)
                            .ok()
                            .into_iter()
                            .flatten()
                            .filter_map(|entry| entry.ok().map(|entry| entry.path()))
                            .filter(|path| roslyn::is_project_file(path))
                            .collect();
                        found.sort();
                        found.dedup();
                        (dir, found)
                    })
                    .collect();
                let mut seen: std::collections::BTreeSet<PathBuf> = std::collections::BTreeSet::new();
                for path in created_sources {
                    let mut candidates: Vec<PathBuf> = Vec::new();
                    for dir in path.ancestors().skip(1).take_while(|dir| roots.iter().any(|root| dir.starts_with(root)))
                    {
                        if let Some(found) = dir_projects.get(dir) {
                            candidates.extend(found.iter().cloned());
                        }
                    }
                    candidates.sort();
                    candidates.dedup();
                    if candidates.is_empty() {
                        continue;
                    }
                    let unity_root = self.asmdef_project_root(path);
                    let owner = if ide_unity::is_project(&unity_root) {
                        let model = self.asmdef_model(path);
                        unity::owning_project(&unity_root, path, &candidates, &model)
                            .filter(|owner| candidates.contains(owner))
                    } else {
                        None
                    };
                    if let Some(owner) = owner {
                        seen.insert(owner);
                    } else {
                        seen.extend(candidates);
                    }
                }
                projects = seen.into_iter().collect();
                let new: Vec<(&PathBuf, Change)> = projects
                    .iter()
                    .map(|p| (p, Change::Changed))
                    .filter(|(p, _)| !changes.iter().any(|(c, _)| c == p))
                    .collect();
                changes.extend(new);
            }
            if changes.is_empty() {
                continue;
            }
            // A Java server (jdtls, java-analyzer) rebuilds a source file that changed on disk but
            // keeps the diagnostics of the open files it checked before: a reference to a class
            // another tool adds (a code generator's output) stays "cannot be resolved" until the
            // file is edited or reopened. Sending the open files again makes it check them
            // against the new sources.
            let recheck_open = (jdtls || s.languages().iter().any(|l| l.as_str() == "java"))
                && changes.iter().any(|(p, _)| p.extension().is_some_and(|e| e == "java"));
            let changes: Vec<Value> =
                changes.iter().map(|(p, c)| json!({ "uri": uri::path_to_uri(p), "type": *c as u8 })).collect();
            let generation = run.generation;
            if s.name == "rust-analyzer" {
                self.watched_hold.run(
                    self,
                    Box::new(move |lsp: &LspManager| lsp.send_watched_files(&s, generation, changes, recheck_open)),
                );
            } else {
                self.send_watched_files(&s, generation, changes, recheck_open);
            }
        }
    }

    /// Tells `s` of `changes`, unless it restarted since they were worked out for it.
    fn send_watched_files(&self, s: &Server, generation: u64, changes: Vec<Value>, recheck_open: bool) {
        let Some(run) = s.running_gen(generation) else { return };
        if let Err(e) = run.peer.notify("workspace/didChangeWatchedFiles", json!({ "changes": changes })) {
            tracing::debug!("{}: didChangeWatchedFiles: {e}", s.name);
        } else if recheck_open {
            self.recheck_documents(s, generation);
        }
    }

    /// [`Self::resync_documents`], then pulls their diagnostics from `server` again.
    fn recheck_documents(&self, server: &Server, generation: u64) {
        self.resync_documents(server, generation);
        let docs: Vec<DocId> = self
            .docs
            .lock()
            .iter()
            .filter(|(_, d)| d.servers.iter().any(|a| a.server.id == server.id && a.opened_gen == Some(generation)))
            .map(|(id, _)| *id)
            .collect();
        for doc in docs {
            self.schedule_pull(doc, Some(server), pull::AFTER_EDIT);
        }
    }

    /// Called with the folders outside the project that servers registered file watchers
    /// for (a virtualenv elsewhere, a path dependency), whenever they change. Changes
    /// below them go to [`Self::watched_files_changed`].
    pub fn set_file_watch_roots_hook(&self, hook: Box<WatchRootsFn>) {
        *self.watch_roots_hook.write() = Some(Arc::from(hook));
        self.file_watch_roots_changed();
    }

    pub(crate) fn file_watch_roots_changed(&self) {
        let Some(hook) = self.watch_roots_hook.read().clone() else { return };
        let servers: Vec<Arc<Server>> = self.servers.lock().clone();
        let mut roots: Vec<PathBuf> = Vec::new();
        for run in servers.iter().filter_map(|s| s.instance()) {
            roots.extend(
                run.watchers.read().bases().filter(|b| !b.starts_with(&self.project_root)).map(Path::to_path_buf),
            );
        }
        roots.sort();
        roots.dedup();
        // Sorted, so a folder's subfolders follow it.
        let mut outer: Vec<PathBuf> = Vec::new();
        for r in roots {
            if !outer.last().is_some_and(|o| r.starts_with(o)) {
                outer.push(r);
            }
        }
        hook(outer);
    }

    /// Checks initialized capabilities, including dynamic registrations, before choosing a formatter.
    pub async fn can_format(&self, doc: DocId) -> IdeResult<bool> {
        let snap = self.snapshot(doc)?;
        Ok(!self.doc_ready_targets(&snap, &snap.servers, |c| c.has("documentFormattingProvider")).await.is_empty())
    }

    /// Servers for a snapshot of `path` at `snapshot`, which the request is about.
    async fn snapshot_targets(
        &self,
        path: &Path,
        snapshot: &Path,
        language: &LanguageId,
        feature: &str,
        supports: impl Fn(&ServerCaps) -> bool,
    ) -> IdeResult<Vec<Target>> {
        let supports = |caps: &ServerCaps| caps.open_close && supports(caps);
        let servers = self.servers_for(language, path);
        for server in &servers {
            self.ensure_started(server);
        }
        // With the capabilities registered for the snapshot: selectors match the document the
        // server is sent, not the file it is a snapshot of.
        let doc = Some((language, snapshot));
        let mut targets = self.targets_for(&servers, doc, supports).await;
        if targets.is_empty() {
            // A primary server can become unavailable while it initializes.
            let candidates = self.servers_for(language, path);
            if candidates.iter().any(|server| !servers.iter().any(|old| old.id == server.id)) {
                for server in &candidates {
                    self.ensure_started(server);
                }
                targets = self.targets_for(&candidates, doc, supports).await;
            }
        }
        if targets.is_empty() {
            return Err(unsupported(&servers, feature));
        }
        Ok(targets)
    }

    async fn text_format_targets(&self, path: &Path, snapshot: &Path, language: &LanguageId) -> IdeResult<Vec<Target>> {
        self.snapshot_targets(path, snapshot, language, "snapshot formatting", |c| c.has("documentFormattingProvider"))
            .await
    }

    pub async fn can_format_text(&self, path: &Path, language: &LanguageId) -> bool {
        let Ok(snapshot) = scope::snapshot_path(path, "format") else { return false };
        self.text_format_targets(path, &snapshot, language).await.is_ok()
    }

    /// Use a transient URI so requests in the editor still see the working buffer.
    pub async fn format_text(
        &self,
        path: &Path,
        language: &LanguageId,
        text: &str,
        options: FormatOptions,
    ) -> IdeResult<Vec<TextEdit>> {
        let path_to_snapshot = scope::snapshot_path(path, "format")?;
        let targets = self.text_format_targets(path, &path_to_snapshot, language).await?;
        let target = &targets[0];
        let mut opened = scope::TransientFiles::empty(self, target);
        opened.hold(&path_to_snapshot, language, text);
        let params = json!({
            "textDocument": { "uri": opened.files[0].1 },
            "options": jdtls::format_request_options(&target.server.effective_config(), &options),
        });
        let edits: Option<Vec<lsp::TextEdit>> =
            self.call(target, "textDocument/formatting", params, None, DEFAULT_TIMEOUT).await?;
        let text = Arc::new(DocText::new(text));
        let converter = Conv::new(target.enc(), |_| Some(text.clone()));
        let edits = converter.text_edits(&path_to_snapshot, edits.unwrap_or_default());
        Ok(jdtls::keep_first_column_comments(&target.server.effective_config(), text.as_str(), edits))
    }

    pub async fn format(&self, doc: DocId, range: Option<Range>, options: FormatOptions) -> IdeResult<Vec<TextEdit>> {
        let (method, cap, feature) = match range {
            None => ("textDocument/formatting", "documentFormattingProvider", "formatting"),
            Some(_) => ("textDocument/rangeFormatting", "documentRangeFormattingProvider", "range formatting"),
        };
        let (snap, targets) = if options.lsp_only {
            self.restore_revision(doc);
            let snap = self.snapshot(doc)?;
            let targets = self.doc_ready_now_targets(&snap, &snap.servers, |c| c.has(cap));
            if targets.is_empty() {
                return Err(unsupported(&snap.servers, feature));
            }
            (snap, targets)
        } else {
            self.doc_targets(doc, feature, |c| c.has(cap)).await?
        };
        let t = &targets[0];
        let mut params = json!({
            "textDocument": snap.ident(),
            "options": jdtls::format_request_options(&t.server.effective_config(), &options),
        });
        if let Some(r) = range {
            params["range"] = json!(snap.range(t, r));
        }
        let timeout = if options.lsp_only { ON_TYPE_FORMAT_TIMEOUT } else { DEFAULT_TIMEOUT };
        let edits: Option<Vec<lsp::TextEdit>> = self.call(t, method, params, None, timeout).await?;
        let edits = self.conv(t.enc()).text_edits(&snap.path, edits.unwrap_or_default());
        Ok(jdtls::keep_first_column_comments(&t.server.effective_config(), snap.text.as_str(), edits))
    }

    pub async fn inlay_hints(&self, doc: DocId, range: Range) -> IdeResult<Vec<InlayHint>> {
        let (snap, targets) = self.doc_targets(doc, "inlay hints", |c| c.has("inlayHintProvider")).await?;
        let angular = angular::serves_inlay_hints(snap.language.as_str(), snap.text.as_str());
        let requests = targets
            .iter()
            .filter(|t| (angular || t.server.name != angular::SERVER) && !t.server.roslyn_loading_workspace(&t.run))
            .map(|t| {
                let params = json!({ "textDocument": snap.ident(), "range": snap.range(t, range) });
                async move {
                    (
                        t,
                        self.call_retrying::<_, Option<Vec<lsp::InlayHint>>>(
                            t,
                            "textDocument/inlayHint",
                            params,
                            DEFAULT_TIMEOUT,
                        )
                        .await,
                    )
                }
            });
        let mut out = Outcome::new();
        for (t, r) in join_all(requests).await {
            match r {
                Ok(hints) => {
                    let conv = self.conv(t.enc());
                    let all_parameters = t.server.config.tsserver_project || t.server.name == "web-ls";
                    let text = snap.text.as_str();
                    let acc = out.value.get_or_insert_with(Vec::new);
                    acc.extend(
                        hints
                            .unwrap_or_default()
                            .into_iter()
                            .map(|h| convert::inlay_hint(&conv, &snap.path, h))
                            // The TypeScript servers send all parameter names: keep WebStorm's.
                            .filter(|h| {
                                !all_parameters
                                    || h.kind != InlayKind::Parameter
                                    || ts_parameter_hints::shown_at(&text[snap.text.byte_offset(h.position)..])
                            }),
                    );
                }
                Err(e) => out.fail(e),
            }
        }
        let mut v = out.finish(Vec::new())?;
        v.extend(self.closing_label_hints(doc, range));
        v.sort_by_key(|h| h.position);
        Ok(v)
    }

    pub async fn semantic_tokens(&self, doc: DocId) -> IdeResult<Option<SemanticTokens>> {
        let snap = self.snapshot(doc)?;
        let targets: Vec<_> = self
            .doc_ready_targets(&snap, &snap.servers, |c| {
                (c.semantic_tokens_full() || c.semantic_tokens_range()) && c.semantic_legend.is_some()
            })
            .await
            .into_iter()
            .filter(|t| !t.server.roslyn_loading_workspace(&t.run))
            .collect();
        let Some(t) = targets.iter().find(|t| t.caps().semantic_tokens_full()).or(targets.first()) else {
            return Ok(None);
        };
        let by_range = |doc_state: Option<&DocState>| {
            !t.caps().semantic_tokens_full()
                || doc_state.and_then(|d| d.semantic_by_range) == Some((t.server.id, t.run.generation))
        };
        if by_range(self.docs.lock().get(&doc)) {
            return Ok(Some(self.decoded_semantic_tokens(t, &snap, &[], true)));
        }
        let data = match self.semantic_token_data(doc, &snap, t).await {
            Ok(Some(data)) => data,
            Ok(None) => return Ok(None),
            // Any failure, not one server's wording: a size limit, a timeout on a huge file…
            Err(e)
                if t.caps().semantic_tokens_range()
                    && !matches!(e.kind, ErrorKind::Cancelled | ErrorKind::Unavailable) =>
            {
                tracing::debug!("{}: semanticTokens/full: {}; asking by range", t.server.name, e.message);
                if let Some(d) = self.docs.lock().get_mut(&doc) {
                    d.semantic_by_range = Some((t.server.id, t.run.generation));
                    d.semantic_tokens = None;
                }
                return Ok(Some(self.decoded_semantic_tokens(t, &snap, &[], true)));
            }
            Err(e) => return Err(e),
        };
        Ok(Some(self.decoded_semantic_tokens(t, &snap, &data, false)))
    }

    /// The semantic tokens of `range` (`textDocument/semanticTokens/range`), for a document whose
    /// whole-file answer came back `by_range`.
    pub async fn semantic_tokens_range(
        &self,
        doc: DocId,
        range: Range,
        cancel: CancellationToken,
    ) -> IdeResult<Option<SemanticTokens>> {
        let snap = self.snapshot(doc)?;
        let targets: Vec<_> = self
            .doc_ready_targets(&snap, &snap.servers, |c| c.semantic_tokens_range() && c.semantic_legend.is_some())
            .await
            .into_iter()
            .filter(|t| !t.server.roslyn_loading_workspace(&t.run))
            .collect();
        let Some(t) = targets.first() else { return Ok(None) };
        let params = json!({ "textDocument": snap.ident(), "range": snap.range(t, range) });
        let r = self.call_value(t, "textDocument/semanticTokens/range", params, Some(&cancel), DEFAULT_TIMEOUT).await?;
        let Some(data) = semantic_token_array(&r) else { return Ok(None) };
        Ok(Some(self.decoded_semantic_tokens(t, &snap, &data, false)))
    }

    fn decoded_semantic_tokens(&self, t: &Target, snap: &DocSnap, data: &[i64], by_range: bool) -> SemanticTokens {
        let (enc, legend) = {
            let caps = t.caps();
            (caps.encoding, caps.semantic_legend.clone().unwrap_or_default())
        };
        let text = (enc != Encoding::Utf16 && !data.is_empty())
            .then(|| self.text_for_path(&snap.path).unwrap_or(snap.text.clone()));
        SemanticTokens {
            data: convert::decode_semantic_tokens(data, enc, text.as_deref()),
            token_types: legend.0,
            token_modifiers: legend.1,
            by_range,
        }
    }

    /// The server's raw token data for the document: a delta on its previous answer when it
    /// supports them, else (or when the delta can't be used) everything.
    async fn semantic_token_data(&self, doc: DocId, snap: &DocSnap, t: &Target) -> IdeResult<Option<Arc<Vec<i64>>>> {
        let previous = t
            .caps()
            .semantic_tokens_delta()
            .then(|| {
                let docs = self.docs.lock();
                let p = docs.get(&doc)?.semantic_tokens.as_ref()?;
                (p.server == t.server.id && p.generation == t.run.generation)
                    .then(|| (p.result_id.clone(), p.data.clone()))
            })
            .flatten();
        let mut answer = None;
        if let Some((result_id, base)) = previous {
            let params = json!({ "textDocument": snap.ident(), "previousResultId": result_id });
            match self.call_value_retrying(t, "textDocument/semanticTokens/full/delta", params, DEFAULT_TIMEOUT).await {
                Ok(v) if !v.is_null() => {
                    let data = match v.get("edits").and_then(Value::as_array) {
                        Some(edits) => convert::apply_semantic_token_edits(&base, edits),
                        None => semantic_token_array(&v),
                    };
                    answer = data.map(|d| (v.get("resultId").and_then(Value::as_str).map(str::to_owned), d));
                }
                Ok(_) => {}
                Err(e) => tracing::debug!("{}: semanticTokens/full/delta: {}", t.server.name, e.message),
            }
        }
        if answer.is_none() {
            let params = json!({ "textDocument": snap.ident() });
            let r = self.call_value_retrying(t, "textDocument/semanticTokens/full", params, DEFAULT_TIMEOUT).await?;
            answer = (!r.is_null()).then_some(r).and_then(|v| {
                Some((v.get("resultId").and_then(Value::as_str).map(str::to_owned), semantic_token_array(&v)?))
            });
        }
        let Some((result_id, data)) = answer else {
            if let Some(d) = self.docs.lock().get_mut(&doc) {
                d.semantic_tokens = None;
            }
            return Ok(None);
        };
        let data = Arc::new(data);
        if let Some(d) = self.docs.lock().get_mut(&doc) {
            d.semantic_tokens = result_id.map(|result_id| SemanticTokensResult {
                server: t.server.id,
                generation: t.run.generation,
                result_id,
                data: data.clone(),
            });
        }
        Ok(Some(data))
    }

    /// The document's code lenses, resolved. Without `implementations`, java-analyzer's implementation
    /// counts are left out; its reference counts always are, as Code Vision counts usages itself.
    pub async fn code_lens(&self, doc: DocId, implementations: bool) -> IdeResult<Vec<CodeLens>> {
        let (snap, targets) = self.doc_targets(doc, "code lens", |c| c.has("codeLensProvider")).await?;
        let requests = targets.iter().filter(|t| !t.server.roslyn_loading_workspace(&t.run)).map(|t| {
            let params = json!({ "textDocument": snap.ident() });
            async move {
                let lenses = self
                    .call_retrying::<_, Option<Vec<lsp::CodeLens>>>(t, "textDocument/codeLens", params, DEFAULT_TIMEOUT)
                    .await?;
                let mut lenses = lenses.unwrap_or_default();
                // Counting them on resolve searches the whole project for every declaration.
                if t.server.name == "java-analyzer" {
                    lenses.retain(|l| {
                        let counts = l.data.as_ref().and_then(|d| d.get("implementations")).and_then(Value::as_bool);
                        l.command.is_some()
                            || counts.is_none_or(|of_implementations| of_implementations && implementations)
                    });
                }
                if !t.caps().has_sub("codeLensProvider", "resolveProvider") {
                    return Ok::<_, IdeError>((t, lenses));
                }
                let resolved = join_all(lenses.into_iter().map(|l| async move {
                    if l.command.is_some() {
                        return l;
                    }
                    let original = l.clone();
                    self.call::<_, lsp::CodeLens>(t, "codeLens/resolve", l, None, DEFAULT_TIMEOUT)
                        .await
                        .unwrap_or(original)
                }))
                .await;
                Ok((t, resolved))
            }
        });
        let mut out = Outcome::new();
        for r in join_all(requests).await {
            match r {
                Ok((t, lenses)) => {
                    let conv = self.conv(t.enc());
                    let acc = out.value.get_or_insert_with(Vec::new);
                    acc.extend(lenses.into_iter().map(|l| convert::code_lens(&conv, &snap.path, l)));
                }
                Err(e) => out.fail(e),
            }
        }
        out.finish(Vec::new())
    }

    /// The document's links; ones without a target are resolved when the server can.
    pub async fn document_links(&self, doc: DocId) -> IdeResult<Vec<DocumentLink>> {
        let (snap, targets) = self.doc_targets(doc, "document links", |c| c.has("documentLinkProvider")).await?;
        let requests = targets.iter().map(|t| {
            let params = json!({ "textDocument": snap.ident() });
            async move {
                let links = self
                    .call::<_, Option<Vec<lsp::DocumentLink>>>(
                        t,
                        "textDocument/documentLink",
                        params,
                        None,
                        DEFAULT_TIMEOUT,
                    )
                    .await?
                    .unwrap_or_default();
                if !t.caps().has_sub("documentLinkProvider", "resolveProvider") {
                    return Ok::<_, IdeError>((t, links));
                }
                let resolved = join_all(links.into_iter().map(|l| async move {
                    if l.target.is_some() {
                        return l;
                    }
                    let original = l.clone();
                    self.call::<_, lsp::DocumentLink>(t, "documentLink/resolve", l, None, DEFAULT_TIMEOUT)
                        .await
                        .unwrap_or(original)
                }))
                .await;
                Ok((t, resolved))
            }
        });
        let mut out = Outcome::new();
        for r in join_all(requests).await {
            match r {
                Ok((t, links)) => {
                    let conv = self.conv(t.enc());
                    let acc = out.value.get_or_insert_with(Vec::new);
                    acc.extend(links.into_iter().filter_map(|l| convert::document_link(&conv, &snap.path, l)));
                }
                Err(e) => out.fail(e),
            }
        }
        out.finish(Vec::new())
    }

    /// The URLs of the schemas the JSON or YAML server checks the document against; none when no
    /// schema applies to it.
    pub async fn document_schemas(&self, doc: DocId) -> IdeResult<Vec<String>> {
        let snap = self.snapshot(doc)?;
        let servers: Vec<_> = snap
            .servers
            .iter()
            .filter(|s| [JSON_SERVER, compose::SERVER].contains(&s.name.as_str()))
            .cloned()
            .collect();
        let Some(t) = self.doc_ready_targets(&snap, &servers, |_| true).await.pop() else {
            return Err(unsupported(&servers, "JSON schemas"));
        };
        let params = json!([snap.uri]);
        if t.server.name == JSON_SERVER {
            #[derive(serde::Deserialize)]
            struct Status {
                schemas: Vec<String>,
            }
            Ok(self.call::<_, Status>(&t, "json/languageStatus", params, None, DEFAULT_TIMEOUT).await?.schemas)
        } else {
            #[derive(serde::Deserialize)]
            struct Schema {
                uri: String,
            }
            let schemas: Vec<Schema> = self.call(&t, "yaml/get/jsonSchema", params, None, DEFAULT_TIMEOUT).await?;
            Ok(schemas.into_iter().map(|s| s.uri).collect())
        }
    }

    /// The colors the servers find in the document (`textDocument/documentColor`), each tagged with
    /// its server for [`Self::color_presentations`]. An answer for an older version is dropped.
    pub async fn document_colors(&self, doc: DocId) -> IdeResult<Vec<DocumentColor>> {
        let (snap, targets) = self.doc_targets(doc, "document colors", |c| c.has("colorProvider")).await?;
        let requests = targets.iter().map(|t| {
            let params = json!({ "textDocument": snap.ident() });
            async move {
                let colors = self
                    .call_retrying::<_, Option<Vec<lsp::ColorInformation>>>(
                        t,
                        "textDocument/documentColor",
                        params,
                        DEFAULT_TIMEOUT,
                    )
                    .await;
                (t, colors)
            }
        });
        let mut out = Outcome::new();
        for (t, r) in join_all(requests).await {
            match r {
                Ok(colors) => {
                    let conv = self.conv(t.enc());
                    let acc = out.value.get_or_insert_with(Vec::new);
                    acc.extend(
                        colors
                            .unwrap_or_default()
                            .into_iter()
                            .map(|c| convert::document_color(&conv, &snap.path, t.server.id, c)),
                    );
                }
                Err(e) => out.fail(e),
            }
        }
        if self.docs.lock().get(&doc).is_none_or(|d| d.version != snap.version) {
            return Err(IdeError::cancelled());
        }
        out.finish(Vec::new())
    }

    /// How `color.server` would write `color` at its range (`textDocument/colorPresentation`).
    pub async fn color_presentations(&self, doc: DocId, color: DocumentColor) -> IdeResult<Vec<ColorPresentation>> {
        let snap = self.snapshot(doc)?;
        let Some(server) = snap.servers.iter().find(|s| s.id == color.server) else { return Ok(Vec::new()) };
        let Some(t) =
            self.doc_ready_targets(&snap, std::slice::from_ref(server), |c| c.has("colorProvider")).await.pop()
        else {
            return Ok(Vec::new());
        };
        let params = json!({
            "textDocument": snap.ident(),
            "color": { "red": color.red, "green": color.green, "blue": color.blue, "alpha": color.alpha },
            "range": snap.range(&t, color.range),
        });
        let list: Option<Vec<lsp::ColorPresentation>> =
            self.call(&t, "textDocument/colorPresentation", params, None, DEFAULT_TIMEOUT).await?;
        if self.docs.lock().get(&doc).is_none_or(|d| d.version != snap.version) {
            return Err(IdeError::cancelled());
        }
        let conv = self.conv(t.enc());
        Ok(list
            .unwrap_or_default()
            .into_iter()
            .map(|p| convert::color_presentation(&conv, &snap.path, color.range, p))
            .collect())
    }

    pub async fn call_hierarchy(
        &self,
        doc: DocId,
        pos: Pos,
        direction: HierarchyDirection,
        cancel: CancellationToken,
    ) -> IdeResult<CallHierarchy> {
        let (snap, targets) = self.doc_targets(doc, "call hierarchy", |c| c.has("callHierarchyProvider")).await?;
        let t = &targets[0];
        let cancel = &cancel;
        let items: Option<Vec<lsp::CallHierarchyItem>> = self
            .call(t, "textDocument/prepareCallHierarchy", snap.pos_params(t, pos), Some(cancel), DEFAULT_TIMEOUT)
            .await?;
        let items = items.filter(|i| !i.is_empty()).ok_or_else(no_hierarchy_target)?;
        let mut root = convert::call_item(&self.conv(t.enc()), &items[0], Vec::new());
        if let Some(root) = &mut root {
            self.use_open_jdt_source(&snap, &mut root.path, &mut root.uri);
        }
        let query = || async {
            let mut out = Vec::new();
            for item in &items {
                let params = json!({ "item": item });
                match direction {
                    HierarchyDirection::Incoming => {
                        let calls: Option<Vec<lsp::CallHierarchyIncomingCall>> =
                            self.call(t, "callHierarchy/incomingCalls", params, Some(cancel), LONG_TIMEOUT).await?;
                        let conv = self.conv(t.enc());
                        for c in calls.unwrap_or_default() {
                            let (path, _) = uri_target(c.from.uri.as_str());
                            let ranges = c.from_ranges.iter().map(|r| conv.range(&path, *r)).collect();
                            out.extend(convert::call_item(&conv, &c.from, ranges));
                        }
                    }
                    HierarchyDirection::Outgoing => {
                        let calls: Option<Vec<lsp::CallHierarchyOutgoingCall>> =
                            self.call(t, "callHierarchy/outgoingCalls", params, Some(cancel), LONG_TIMEOUT).await?;
                        let conv = self.conv(t.enc());
                        let (src, _) = uri_target(item.uri.as_str());
                        for c in calls.unwrap_or_default() {
                            let ranges = c.from_ranges.iter().map(|r| conv.range(&src, *r)).collect();
                            out.extend(
                                convert::call_item(&conv, &c.to, ranges)
                                    .map(|to| HierarchyItem { from_path: Some(src.clone().into()), ..to }),
                            );
                        }
                    }
                }
            }
            Ok(out)
        };
        let (out, incomplete) = match direction {
            // Callers are references: they may sit in files outside the server's scope.
            HierarchyDirection::Incoming => {
                let files = |v: &Vec<HierarchyItem>| {
                    v.iter().filter(|i| i.uri.is_none()).map(|i| i.path.to_path_buf()).collect()
                };
                let w = self.widened(&snap, t, pos, cancel, query, files, |_| {}).await?;
                (w.second.unwrap_or(w.first), w.incomplete)
            }
            HierarchyDirection::Outgoing => (query().await?, None),
        };
        let mut out = out;
        if direction == HierarchyDirection::Incoming {
            for caller in self.go_mentions_beyond_search(&snap, t, pos, cancel, true).await.callers {
                match out.iter_mut().find(|i| i.path == caller.path && i.range == caller.range) {
                    Some(item) => item.from_ranges.extend(caller.from_ranges),
                    None => out.push(caller),
                }
            }
        }
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        self.note_virtual(&t.server, out.iter().chain(&root).map(|i| i.uri.as_deref()));
        Ok(CallHierarchy { root, items: out, incomplete })
    }

    /// `rooted`: also resolves the type it is for, which can take another request.
    pub async fn type_hierarchy(
        &self,
        doc: DocId,
        pos: Pos,
        direction: HierarchyDirection,
        rooted: bool,
        cancel: CancellationToken,
    ) -> IdeResult<TypeHierarchy> {
        let (snap, targets) = self.doc_targets(doc, "type hierarchy", |c| c.has("typeHierarchyProvider")).await?;
        let t = &targets[0];
        let cancel = Some(&cancel);
        // Items stay raw JSON: they go back to the server as they came (`data`),
        // and lsp-types mistypes `tags` (jdtls sends an array).
        let items: Option<Vec<serde_json::Value>> =
            self.call(t, "textDocument/prepareTypeHierarchy", snap.pos_params(t, pos), cancel, DEFAULT_TIMEOUT).await?;
        let items = items.filter(|i| !i.is_empty()).ok_or_else(no_hierarchy_target)?;
        // Several candidates share the list: none of them is the type it is for.
        let mut root = match items.as_slice() {
            [item] if rooted => {
                convert::type_item_from_json(item).and_then(|i| convert::type_item(&self.conv(t.enc()), &i))
            }
            _ => None,
        };
        if let Some(root) = &mut root {
            // On a constructor or method, jdtls names the type but gives the member's place.
            if items[0]["data"]["method"].is_string() {
                let params = json!({ "textDocument": { "uri": items[0]["uri"] } });
                let symbols: Option<lsp::DocumentSymbolResponse> =
                    self.call(t, "textDocument/documentSymbol", params, cancel, DEFAULT_TIMEOUT).await.ok().flatten();
                let outline = symbols.map(|r| convert::document_symbols(&self.conv(t.enc()), &root.path, r));
                if let Some(ty) = declaring(&outline.unwrap_or_default(), root.selection_range.start) {
                    root.range = ty.range;
                    root.selection_range = ty.selection_range;
                }
            }
            self.use_open_jdt_source(&snap, &mut root.path, &mut root.uri);
        }
        let method = match direction {
            HierarchyDirection::Incoming => "typeHierarchy/supertypes",
            HierarchyDirection::Outgoing => "typeHierarchy/subtypes",
        };
        let mut out = Vec::new();
        for item in items {
            let related: Option<Vec<serde_json::Value>> =
                self.call(t, method, json!({ "item": item }), cancel, LONG_TIMEOUT).await?;
            let conv = self.conv(t.enc());
            out.extend(
                related
                    .unwrap_or_default()
                    .iter()
                    .filter_map(convert::type_item_from_json)
                    .filter_map(|i| convert::type_item(&conv, &i)),
            );
        }
        self.note_virtual(&t.server, out.iter().chain(&root).map(|i| i.uri.as_deref()));
        Ok(TypeHierarchy { root, items: out })
    }

    // ---- virtual documents ----

    /// Remembers which server returned virtual URIs, so their contents and
    /// requests inside them go back to it.
    /// A library source that is open keeps its URI in jdtls' answers, which can come from another
    /// project of the workspace: the declaration at the caret would be a jump to itself in a
    /// second tab, and the file's own usages would be another file's.
    fn use_open_jdt_source(&self, snap: &DocSnap, path: &mut ide_core::IpcPath, uri: &mut Option<String>) {
        let Some(named) = uri.as_deref().filter(|u| u.starts_with("jdt:") && *u != snap.uri.as_str()) else {
            return;
        };
        let open = if virtual_doc::same_jdt_source(snap.uri.as_str(), named) {
            snap.uri.to_string()
        } else {
            let docs = self.docs.lock();
            let mut same = docs.values().map(|d| d.uri.as_str()).filter(|u| virtual_doc::same_jdt_source(u, named));
            let Some(first) = same.next() else { return };
            // The one it names comes first when several are open.
            if first == named || same.any(|u| u == named) {
                return;
            }
            first.to_owned()
        };
        *path = PathBuf::from(&open).into();
        *uri = Some(open);
    }

    fn note_virtual<'u>(&self, server: &Arc<Server>, uris: impl Iterator<Item = Option<&'u str>>) {
        let mut origins = None;
        for uri in uris.flatten() {
            origins.get_or_insert_with(|| self.virtual_origins.lock()).insert(uri.to_owned(), server.id);
        }
    }

    fn origin_server(&self, uri: &str) -> Option<Arc<Server>> {
        let id = *self.virtual_origins.lock().get(uri)?;
        self.servers.lock().iter().find(|s| s.id == id).cloned()
    }

    /// The binary archive behind a library document, never its displayed tab title.
    pub fn library_archive(uri: &str) -> Option<PathBuf> {
        if virtual_doc::scheme(uri) == "jar" {
            return library_source::parse(uri).map(|e| e.jar);
        }
        virtual_doc::description(uri).filter(|p| p.ends_with(".jar") && Path::new(p).is_absolute()).map(PathBuf::from)
    }

    /// Open an attached archive at the declaration under the decompiled editor's caret.
    pub async fn library_source_location(
        &self,
        uri: &str,
        sources: PathBuf,
        pos: Pos,
        cancel: &CancellationToken,
    ) -> IdeResult<Option<Location>> {
        let open =
            self.docs.lock().values().find(|doc| doc.uri.as_str() == uri).map(|d| (d.text.clone(), d.jdt_provider()));
        let (previous, provider) = match open {
            Some((text, provider)) => (text, provider),
            None => {
                let doc = tokio::select! {
                    result = self.virtual_document_with_provider(uri) => result?,
                    _ = cancel.cancelled() => return Err(IdeError::cancelled()),
                };
                let provider = doc.provider.and_then(|id| self.servers.lock().iter().find(|s| s.id == id).cloned());
                (Arc::new(DocText::new(&doc.document.text)), provider)
            }
        };
        let name = previous
            .as_str()
            .lines()
            .nth(pos.line as usize)
            .and_then(|line| library_source::identifier_at(line, pos.col))
            .map(str::to_owned);
        let original = uri.to_owned();
        let archive = sources.clone();
        let found = tokio::task::spawn_blocking(move || {
            library_source::source_in_archive(&original, &archive, None).map(|(uri, loaded)| {
                let range =
                    name.as_deref().map(|n| library_source::declaration_range(&loaded.text, n)).unwrap_or_default();
                Location { path: uri.clone().into(), uri: Some(uri), range }
            })
        })
        .await
        .map_err(|e| IdeError::internal(e.to_string()))?;
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        if found.is_some() {
            if virtual_doc::scheme(uri) == "jdt" {
                let result = self
                    .jdt_class_command(
                        uri,
                        provider,
                        "java.project.updateSourceAttachment",
                        vec![json!({ "classFileUri": uri, "attributes": { "sourceAttachmentPath": sources } })],
                        cancel,
                    )
                    .await?;
                if let Some(error) = result.get("errorMessage").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                    return Err(IdeError::unavailable(error));
                }
            }
            self.virtual_docs.lock().remove(uri);
        }
        Ok(found)
    }

    /// Whether the archive (or class file) behind a cached class changed since it was read.
    /// Stats it: call from a blocking worker.
    pub fn library_class_changed(&self, uri: &str) -> bool {
        let Some(stamp) = self.virtual_stamps.lock().get(uri).copied() else { return false };
        virtual_doc::archive_modified(uri) != Some(stamp)
    }

    /// Archives behind cached library classes that changed since they were read.
    /// Stats each archive: call from a blocking worker.
    pub fn changed_library_archives(&self) -> Vec<PathBuf> {
        let uris: Vec<String> = self.virtual_stamps.lock().keys().cloned().collect();
        let mut archives: Vec<PathBuf> = uris
            .iter()
            .filter(|uri| self.library_class_changed(uri))
            .filter_map(|uri| virtual_doc::archive(uri))
            .collect();
        archives.sort();
        archives.dedup();
        archives
    }

    /// Drop cached text after JDT LS reopens the archives. A request could have
    /// read the old attachment while the binary already had its new timestamp.
    pub fn invalidate_library_archives(&self, archives: &std::collections::HashSet<PathBuf>) {
        if !archives.is_empty() {
            let changed = |uri: &String| virtual_doc::archive(uri).is_some_and(|archive| archives.contains(&archive));
            let mut cache = self.virtual_docs.lock();
            cache.retain(|uri, _| !changed(uri));
            // The server that last returned the class is asked first for the new archive's text.
            self.jdt_text_servers.lock().retain(|uri, _| !changed(uri));
        }
    }

    /// Contents of a virtual document, from the server that owns `uri`:
    /// `workspace/textDocumentContent` (LSP 3.18) when the server serves the
    /// scheme, jdtls' `java/classFileContents` for `jdt:` URIs. A `jar:` entry
    /// is read from its archive, a `jar:` class shown as its library source
    /// (see [`library_source`]) or else decompiled by the server. Cached.
    pub async fn virtual_document(&self, uri: &str) -> IdeResult<VirtualDocument> {
        self.virtual_document_with_provider(uri).await.map(|content| content.document)
    }

    /// Reads the content together with the provider of a JDT class.
    pub async fn virtual_document_with_provider(&self, uri: &str) -> IdeResult<VirtualDocumentContent> {
        self.read_virtual_document(uri, None).await
    }

    /// Re-reads an open library class, preferring the server that supplied its displayed text.
    pub async fn refresh_virtual(&self, doc: DocId, uri: &str) -> IdeResult<VirtualDocumentContent> {
        self.read_virtual_document(uri, Some(doc)).await
    }

    async fn read_virtual_document(&self, uri: &str, doc: Option<DocId>) -> IdeResult<VirtualDocumentContent> {
        let scheme = virtual_doc::scheme(uri);
        let refresh_jdt = scheme == "jdt" && doc.is_some();
        let cached = (!refresh_jdt).then(|| self.virtual_docs.lock().get(uri).cloned()).flatten();
        if let Some(d) = cached {
            let stamp = self.virtual_stamps.lock().get(uri).copied();
            let current = {
                let uri = uri.to_owned();
                tokio::task::spawn_blocking(move || virtual_doc::archive_modified(&uri)).await.ok().flatten()
            };
            if stamp.is_none() || stamp == current {
                return Ok(d);
            }
            let mut cache = self.virtual_docs.lock();
            cache.remove(uri);
            self.jdt_text_servers.lock().remove(uri);
        }
        // jdtls keeps the class it decompiled from this path before.
        let recompiled = virtual_doc::class_file(uri).is_some() && self.virtual_stamps.lock().contains_key(uri);
        let jar_class = scheme == "jar" && library_source::parse(uri).is_some_and(|e| e.entry.ends_with(".class"));
        if scheme == "jar" {
            let found = {
                let uri = uri.to_owned();
                let repository = self.maven_repository.read().clone();
                tokio::task::spawn_blocking(move || read_jar_source(&uri, None, repository.as_deref()))
                    .await
                    .ok()
                    .flatten()
            };
            if let Some((entry, loaded)) = found {
                return self.store_jar_entry(uri, entry, loaded);
            }
        }
        let class_file = scheme == "jdt" || (scheme == "file" && uri.ends_with(".class"));
        let origin = doc
            .and_then(|doc| self.docs.lock().get(&doc).and_then(DocState::jdt_provider))
            .or_else(|| self.jdt_text_server(uri));
        let mut servers: Vec<Arc<Server>> = origin.iter().cloned().collect();
        servers.extend(self.servers.lock().iter().filter(|s| Some(s.id) != origin.as_ref().map(|o| o.id)).cloned());
        let targets = self.ready_targets(&servers, |_| true).await;
        let mut error = None;
        for t in &targets {
            let languages = t.server.languages();
            let mut description = None;
            let serves_scheme = t.caps().content_schemes().iter().any(|s| s == scheme);
            let result: IdeResult<Option<String>> = if serves_scheme && !class_file && !jar_class {
                self.call::<_, Option<Value>>(
                    t,
                    "workspace/textDocumentContent",
                    json!({ "uri": uri }),
                    None,
                    LONG_TIMEOUT,
                )
                .await
                .map(|v| v.and_then(|v| v.get("text").and_then(Value::as_str).map(str::to_owned)))
            } else if class_file && languages.iter().any(|l| l.as_str() == "java") {
                if recompiled && t.server.name == jdtls::SERVER {
                    self.clear_decompiled(t).await;
                }
                self.call::<_, Option<String>>(t, "java/classFileContents", json!({ "uri": uri }), None, LONG_TIMEOUT)
                    .await
            } else if scheme == "csharp" && t.server.name == "csharp-ls" {
                self.call::<_, Option<virtual_doc::CSharpMetadata>>(
                    t,
                    "csharp/metadata",
                    json!({ "textDocument": { "uri": uri } }),
                    None,
                    LONG_TIMEOUT,
                )
                .await
                .map(|metadata| {
                    metadata.map(|m| {
                        description = m.assembly_name.filter(|name| !name.is_empty());
                        m.source
                    })
                })
            } else if jar_class && t.caps().commands().iter().any(|c| c == "decompile") {
                // The official Kotlin LSP: `decompile` answers `{ code, language }`.
                self.call::<_, Option<Value>>(
                    t,
                    "workspace/executeCommand",
                    json!({ "command": "decompile", "arguments": [uri] }),
                    None,
                    LONG_TIMEOUT,
                )
                .await
                .map(|v| {
                    v.and_then(|v| match v {
                        Value::String(text) => Some(text),
                        v => ["code", "text", "content"]
                            .iter()
                            .find_map(|k| v.get(k).and_then(Value::as_str))
                            .map(str::to_owned),
                    })
                })
            } else {
                continue;
            };
            let text = match result {
                Ok(Some(text)) if !text.is_empty() => text,
                Ok(_) => continue,
                Err(e) => {
                    error.get_or_insert(e);
                    continue;
                }
            };
            // jdtls decodes attached sources itself: its attachment encoding is
            // the document's real charset, and editable ones can be re-decoded.
            let decoding = if scheme == "jdt" && t.server.name == jdtls::SERVER && !virtual_doc::is_decompiled(&text) {
                match self.jdt_source_attachment(uri, t).await {
                    Some(att) if att.path.is_some() => Decoding {
                        encoding: att.encoding.unwrap_or_else(|| "utf-8".into()),
                        has_bom: false,
                        can_reload: att.can_edit_encoding,
                    },
                    _ => Decoding::server_text(),
                }
            } else {
                Decoding::server_text()
            };
            let origin = if scheme == "jdt" {
                VirtualTextOrigin::Jdt { target: t, replace: refresh_jdt }
            } else {
                VirtualTextOrigin::Server(Some(t.server.id))
            };
            match self.store_virtual(uri, text, None, description, &languages, origin, decoding) {
                Ok(doc) => return Ok(doc),
                Err(e) => {
                    error.get_or_insert(e);
                }
            }
        }
        if jar_class && error.is_none() {
            return Err(IdeError::not_found(format!(
                "no source or decompiler is available for {}: its sources jar is not in the local Maven or Gradle cache, and no language server decompiles it",
                virtual_doc::title(uri, false)
            )));
        }
        Err(error.unwrap_or_else(|| IdeError::not_found(format!("no language server provides the contents of {uri}"))))
    }

    /// Caches `text` as the virtual document `uri`, titled `title` (else after the URI).
    #[allow(clippy::too_many_arguments)]
    fn store_virtual(
        &self,
        uri: &str,
        text: String,
        title: Option<String>,
        description: Option<String>,
        languages: &[LanguageId],
        origin: VirtualTextOrigin<'_>,
        decoding: Decoding,
    ) -> IdeResult<VirtualDocumentContent> {
        let decompiled = if virtual_doc::scheme(uri) == "csharp" {
            virtual_doc::is_csharp_decompiled(uri)
        } else {
            virtual_doc::is_decompiled(&text)
        };
        let title = title.unwrap_or_else(|| virtual_doc::title(uri, decompiled));
        let mut detected = self.languages.detect(Path::new(&title), None);
        if let Some(stem) = title.strip_suffix(".class").filter(|_| virtual_doc::is_java_class_stub(&text)) {
            detected = self.languages.detect(Path::new(&format!("{stem}.java")), None);
        }
        let language_id = if detected == LanguageId::plain_text() {
            languages.first().cloned().unwrap_or(detected)
        } else {
            detected
        };
        let doc = VirtualDocument {
            uri: uri.to_owned(),
            text,
            language_id,
            title,
            description: description.or_else(|| virtual_doc::description(uri)),
            decompiled,
            encoding: decoding.encoding,
            has_bom: decoding.has_bom,
            can_reload_encoding: decoding.can_reload,
        };
        let stamp = virtual_doc::archive_modified(uri);
        let mut cache = self.virtual_docs.lock();
        // Concurrent first reads share one text, encoding and provider. An explicit reload replaces them.
        if matches!(origin, VirtualTextOrigin::Jdt { replace: false, .. })
            && let Some(shown) = cache.get(uri)
        {
            return Ok(shown.clone());
        }
        let publish = |server, provider| {
            if let Some(server) = server {
                self.virtual_origins.lock().entry(uri.to_owned()).or_insert(server);
            }
            let mut stamps = self.virtual_stamps.lock();
            if cache.len() >= VIRTUAL_CACHE_LIMIT {
                cache.clear();
                stamps.clear();
            }
            let content = VirtualDocumentContent { document: doc, provider };
            cache.insert(uri.to_owned(), content.clone());
            match stamp {
                Some(stamp) => stamps.insert(uri.to_owned(), stamp),
                None => stamps.remove(uri),
            };
            content
        };
        match origin {
            VirtualTextOrigin::Server(server) => Ok(publish(server, None)),
            VirtualTextOrigin::Jdt { target, .. } => {
                // Keep registry membership and generation stable through publication.
                let servers = self.servers.lock();
                let server = servers.iter().find(|s| s.id == target.server.id).ok_or_else(IdeError::cancelled)?;
                server
                    .with_running_generation(target.run.generation, || {
                        self.jdt_text_servers.lock().insert(uri.to_owned(), server.id);
                        publish(Some(server.id), Some(server.id))
                    })
                    .ok_or_else(IdeError::cancelled)
            }
        }
    }

    /// Caches a decoded `jar:` entry under the document's original URI, titled
    /// after the entry; the backend owns these bytes, so they can be re-decoded.
    fn store_jar_entry(
        &self,
        uri: &str,
        entry: String,
        loaded: ide_vfs::LoadedText,
    ) -> IdeResult<VirtualDocumentContent> {
        let title = entry.rsplit('/').next().unwrap_or(&entry).to_owned();
        self.store_virtual(
            uri,
            loaded.text,
            Some(title),
            None,
            &[],
            VirtualTextOrigin::Server(self.origin_server(uri).map(|s| s.id)),
            Decoding { encoding: loaded.encoding, has_bom: loaded.has_bom, can_reload: true },
        )
    }

    /// Prefer the provider of cached JDT text when fetching class content. If it is
    /// unavailable, use the server that last returned the URI.
    pub(crate) fn jdt_text_server(&self, uri: &str) -> Option<Arc<Server>> {
        let id = self.jdt_text_servers.lock().get(uri).copied();
        id.and_then(|id| self.servers.lock().iter().find(|s| s.id == id).cloned())
            .filter(|s| !s.cannot_start())
            .or_else(|| self.origin_server(uri))
    }

    /// The source attachment the jdtls serving `jdt:` class `uri` resolves; `None` when the
    /// command is unavailable or the class's container cannot be queried.
    async fn jdt_source_attachment(&self, uri: &str, target: &Target) -> Option<SourceAttachment> {
        const COMMAND: &str = "java.project.resolveSourceAttachment";
        let arguments = vec![json!({ "classFileUri": uri })];
        let result: Value = self
            .call(
                target,
                "workspace/executeCommand",
                json!({ "command": COMMAND, "arguments": arguments }),
                None,
                jdtls::COMMAND_TIMEOUT,
            )
            .await
            .ok()?;
        if result.get("errorMessage").and_then(Value::as_str).is_some_and(|s| !s.is_empty()) {
            return None;
        }
        let attrs = result.get("attributes")?;
        let non_empty = |key: &str| attrs.get(key).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_owned);
        Some(SourceAttachment {
            path: non_empty("sourceAttachmentPath"),
            encoding: non_empty("sourceAttachmentEncoding"),
            can_edit_encoding: attrs.get("canEditEncoding").and_then(Value::as_bool).unwrap_or(true),
        })
    }

    /// Updates a `jdt:` class's source attachment encoding. The command drops
    /// the attachment when the path is omitted, so the resolved path is always
    /// sent along with the encoding.
    async fn update_jdt_source_encoding(
        &self,
        target: &Target,
        uri: &str,
        path: &str,
        encoding: &str,
    ) -> IdeResult<()> {
        let result: Value = self
            .call(
                target,
                "workspace/executeCommand",
                json!({ "command": "java.project.updateSourceAttachment", "arguments": [{
                    "classFileUri": uri,
                    "attributes": { "sourceAttachmentPath": path, "sourceAttachmentEncoding": encoding },
                }]}),
                None,
                jdtls::COMMAND_TIMEOUT,
            )
            .await?;
        if let Some(error) = result.get("errorMessage").and_then(Value::as_str).filter(|s| !s.is_empty()) {
            return Err(IdeError::unavailable(error));
        }
        Ok(())
    }

    /// Waits until the resolved attachment reports `encoding`; `false` once
    /// `until` passes. Maven applies attachment updates in a background job,
    /// so the new encoding is not visible immediately after the update.
    async fn wait_for_jdt_source_encoding(
        &self,
        target: &Target,
        uri: &str,
        encoding: &str,
        until: tokio::time::Instant,
    ) -> bool {
        loop {
            if target.server.running_gen(target.run.generation).is_none() {
                return false;
            }
            match self.jdt_source_attachment(uri, target).await {
                Some(att) if att.encoding.as_deref() == Some(encoding) => return true,
                _ if tokio::time::Instant::now() < until => {
                    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
                }
                _ => return false,
            }
        }
    }

    /// "Reload with Encoding" for a virtual document: re-reads its origin with
    /// `encoding` and replaces the cached content. `jar:` entries are re-read
    /// here; `jdt:` sources are decoded by jdtls, so its source attachment
    /// encoding is updated and the contents fetched again (keeping the server's
    /// text and positions in sync). Server-generated content cannot be re-decoded.
    pub async fn reload_virtual(&self, uri: &str, encoding: &str) -> IdeResult<VirtualDocument> {
        self.reload_virtual_with_provider(uri, encoding, None).await.map(|content| content.document)
    }

    /// Re-decodes a virtual document and returns the JDT provider with its replacement text.
    pub async fn reload_virtual_with_provider(
        &self,
        uri: &str,
        encoding: &str,
        doc: Option<DocId>,
    ) -> IdeResult<VirtualDocumentContent> {
        ide_vfs::encode("", encoding, false)?;
        let provider = doc.and_then(|doc| self.docs.lock().get(&doc).and_then(DocState::jdt_provider));
        match virtual_doc::scheme(uri) {
            "jar" => {
                let (owned_uri, owned_encoding) = (uri.to_owned(), encoding.to_owned());
                let repository = self.maven_repository.read().clone();
                let found = tokio::task::spawn_blocking(move || {
                    read_jar_source(&owned_uri, Some(&owned_encoding), repository.as_deref())
                })
                .await
                .map_err(|e| IdeError::internal(e.to_string()))?;
                let Some((entry, loaded)) = found else {
                    return Err(IdeError::not_found(format!(
                        "no source is available for {}",
                        virtual_doc::title(uri, false)
                    )));
                };
                self.store_jar_entry(uri, entry, loaded)
            }
            "jdt" if provider.clone().or_else(|| self.jdt_text_server(uri)).is_none_or(|s| s.name == jdtls::SERVER) => {
                let target = self.jdt_class_target(uri, provider, &CancellationToken::new()).await?;
                let Some(att) = self.jdt_source_attachment(uri, &target).await else {
                    return Err(IdeError::unavailable("jdtls cannot resolve the source attachment of this class"));
                };
                let Some(path) = att.path else {
                    return Err(IdeError::invalid("this class has no attached sources to re-decode"));
                };
                if !att.can_edit_encoding {
                    return Err(IdeError::invalid("the source attachment encoding of this library cannot be changed"));
                }
                self.update_jdt_source_encoding(&target, uri, &path, encoding).await?;
                // Maven containers apply the update in a background job (persist
                // attached sources, then refresh the classpath): wait until the
                // resolved attachment reports the new encoding, else the refetch
                // below would still decode with the old one.
                let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
                let first_try = tokio::time::Instant::now() + std::time::Duration::from_secs(3);
                if !self.wait_for_jdt_source_encoding(&target, uri, encoding, first_try).await {
                    // jdtls matches the existing encoding attribute by reference
                    // (`==`), so an entry restored from the saved container state
                    // gains a duplicate attribute and keeps the old value. That
                    // update still refreshes the container, after which a second
                    // update replaces the value correctly.
                    self.update_jdt_source_encoding(&target, uri, &path, encoding).await?;
                    if !self.wait_for_jdt_source_encoding(&target, uri, encoding, deadline).await {
                        return Err(IdeError::unavailable(
                            "jdtls did not apply the source attachment encoding; try reloading again",
                        ));
                    }
                }
                // JDT keeps the class file's decoded buffer cached, so
                // classFileContents would still return the old decoding: re-read
                // the attached source entry here, like `jar:` documents. The
                // server's open document is kept in sync by the regular
                // document change flow.
                let (owned_uri, owned_path, owned_encoding) = (uri.to_owned(), path.clone(), encoding.to_owned());
                let found = tokio::task::spawn_blocking(move || {
                    library_source::source_in_archive(&owned_uri, Path::new(&owned_path), Some(&owned_encoding))
                })
                .await
                .map_err(|e| IdeError::internal(e.to_string()))?;
                let (text, decoding) = if let Some((_source_uri, loaded)) = found {
                    (loaded.text, Decoding { encoding: loaded.encoding, has_bom: loaded.has_bom, can_reload: true })
                } else {
                    // For non-archive attachments, ask the same server for its contents.
                    let text: Option<String> =
                        self.call(&target, "java/classFileContents", json!({ "uri": uri }), None, LONG_TIMEOUT).await?;
                    let text = text.filter(|text| !text.is_empty()).ok_or_else(|| {
                        IdeError::not_found(format!("no language server provides the contents of {uri}"))
                    })?;
                    (text, Decoding { encoding: encoding.into(), has_bom: false, can_reload: true })
                };
                self.store_virtual(
                    uri,
                    text,
                    None,
                    None,
                    &[],
                    VirtualTextOrigin::Jdt { target: &target, replace: true },
                    decoding,
                )
            }
            _ => Err(IdeError::invalid(
                "this document's content is generated by a language server and cannot be re-decoded with another encoding",
            )),
        }
    }

    /// Called when a server sends `workspace/applyEdit`; installed by `src-tauri`
    /// so edits flow through `ide-workspace::Documents`.
    pub fn set_config_hook(&self, hook: Box<ConfigFn>) {
        *self.config_hook.write() = Some(Arc::from(hook));
    }

    pub fn set_prepare_hook(&self, hook: Box<PrepareFn>) {
        *self.prepare_hook.write() = Some(Arc::from(hook));
    }

    /// Installed by `src-tauri` to apply the servers enabled / defined in settings.
    pub fn set_servers_hook(&self, hook: Box<ServersFn>) {
        *self.servers_hook.write() = Some(Arc::from(hook));
    }

    pub fn set_restart_hook(&self, hook: Box<RestartFn>) {
        *self.restart_hook.write() = Some(Arc::from(hook));
    }

    pub fn set_dockerfile_probe_hook(&self, hook: Box<DockerfileProbeFn>) {
        *self.dockerfile_probe_hook.write() = Some(Arc::from(hook));
    }

    /// The server's base configuration with the settings hook applied.
    fn configured(&self, server: &Server) -> LanguageServerConfig {
        let mut cfg = server.config.clone();
        // A server instance can outlive a pin. Reconfigure from the owner's
        // current grant, never from a same-named executable on PATH.
        if let Some(previous) = &cfg.pinned {
            let current =
                server.languages().into_iter().flat_map(|language| self.language_servers(&language)).find(|c| {
                    c.name == cfg.name
                        && c.command == cfg.command
                        && c.pinned.as_ref().is_some_and(|p| p.plugin == previous.plugin)
                });
            let Some(current) = current else {
                cfg.launch_error = Some("The plugin's language server is no longer approved".into());
                return cfg;
            };
            cfg.pinned = current.pinned;
        }
        if !self.execution_allowed.load(Ordering::Acquire) {
            cfg.launch_error = Some("Project is in Restricted Mode".into());
            return cfg;
        }
        if let Some(hook) = self.config_hook.read().clone() {
            hook(&mut cfg, &server.root);
        }
        if cfg.name == compose::SERVER {
            compose::configure_yaml_compose_schemas(&mut cfg, &self.open_compose_files());
        }
        if cfg.name == xml_catalog::SERVER {
            xml_catalog::configure_lemminx_catalogs(&mut cfg, &self.project_root);
        }
        cfg
    }

    fn open_compose_files(&self) -> Vec<PathBuf> {
        let mut files: Vec<PathBuf> =
            self.docs.lock().values().filter(|d| d.compose_detected).map(|d| d.path.clone()).collect();
        files.sort();
        files.dedup();
        files
    }

    /// Restarts running servers whose settings-derived configuration changed
    /// (e.g. a new project interpreter); stopped ones pick it up on their next start.
    /// A change of `settings` alone reaches a running server without a restart.
    /// Servers no longer enabled stop; newly enabled ones attach to open documents.
    pub fn set_execution_allowed(&self, allowed: bool) {
        let previous = self.execution_allowed.swap(allowed, Ordering::AcqRel);
        if !allowed {
            self.go_mod_queries.lock().cancel_all();
            for server in self.servers.lock().iter() {
                server.start_token().cancel();
            }
        }
        if allowed && !previous {
            let servers = self.servers.lock().clone();
            for server in &servers {
                server.reset_for_restart();
                self.ensure_started(server);
            }
        }
        if allowed != previous {
            self.injection_providers_changed();
        }
    }

    /// [`Self::reconfigure`] on the manager's runtime, for callers outside one (file watchers).
    pub fn reconfigure_soon(self: &Arc<Self>) {
        let me = self.clone();
        self.runtime.spawn(async move { me.reconfigure().await });
    }

    pub async fn reconfigure(&self) {
        let _reconfigure = self.reconfigure_lock.lock().await;
        if !self.execution_allowed.load(Ordering::Acquire) {
            let servers = self.servers.lock().clone();
            join_all(servers.iter().map(|s| self.stop_instance(s, true))).await;
            return;
        }
        let existing: Vec<ide_core::ServerId> = self.servers.lock().iter().map(|s| s.id).collect();
        self.apply_linked_build_roots().await;
        self.reconfigure_jdtls_workspace().await;
        self.stop_unlisted().await;
        let Some(me) = self.me.upgrade() else { return };
        let next_locale = self.current_locale();
        let servers: Vec<Arc<Server>> = self.servers.lock().clone();
        for s in servers {
            // Created in this pass (the jdtls of a new workspace layout): it starts with the
            // current configuration, though it may not have recorded it yet.
            if !existing.contains(&s.id) {
                continue;
            }
            // The settings hook may run tools (`npm root -g`), as when the server starts.
            let next = match tokio::task::spawn_blocking({
                let (me, s) = (me.clone(), s.clone());
                move || me.configured(&s)
            })
            .await
            {
                Ok(next) => next,
                Err(e) => {
                    tracing::warn!("{}: settings hook failed: {e}", s.name);
                    continue;
                }
            };
            let current = s.instance_config();
            let locale_changed = s.effective_locale().is_some_and(|l| l != next_locale);
            if next == current && !locale_changed {
                continue;
            }
            let without_settings = |c: &LanguageServerConfig| LanguageServerConfig { settings: None, ..c.clone() };
            if !locale_changed
                && let Some(run) = s.running()
                && without_settings(&next) == without_settings(&current)
                && !jdtls::source_paths_removed(&current, &next)
                && !jdtls::maven_settings_changed(&current, &next)
                && !web_ls_imports_changed(&current, &next)
            {
                s.set_effective_config(run.generation, next);
                self.send_java_libraries(&s, &run, Some(&current));
                let params = json!({ "settings": handler::all_settings(&s.effective_config()) });
                if let Err(e) = run.peer.notify("workspace/didChangeConfiguration", params) {
                    tracing::debug!("{}: didChangeConfiguration: {e}", s.name);
                }
                continue;
            }
            match s.status() {
                ide_core::event::ServerStatus::Ready
                | ide_core::event::ServerStatus::Busy
                | ide_core::event::ServerStatus::Starting => {
                    tracing::info!(
                        "{}: {} changed, restarting",
                        s.name,
                        if locale_changed && next == current { "locale" } else { "configuration" }
                    );
                    self.stop_instance(&s, false).await;
                    s.reset_for_restart();
                    self.ensure_started(&s);
                }
                // Missing / crashed / misconfigured servers retry with the new configuration (e.g. a new PATH).
                ide_core::event::ServerStatus::Missing
                | ide_core::event::ServerStatus::Crashed
                | ide_core::event::ServerStatus::Misconfigured
                    if next != current =>
                {
                    s.reset_for_restart();
                    self.ensure_started(&s);
                }
                _ => {}
            }
        }
        self.attach_fallbacks();
        self.detach_shadowed_fallbacks().await;
        self.injection_providers_changed();
    }

    async fn reconfigure_jdtls_workspace(&self) {
        let (shared, roots) = self.desired_jdtls_workspace();
        let retired = {
            // Opens attach atomically with root selection; no document can acquire an old
            // instance between removing the registry entries and detaching its documents.
            let _gate = self.injections.gate.lock();
            let mut state = self.jdtls_workspace_state();
            if state.shared == shared && (!shared || state.roots == roots) {
                return;
            }
            state.transitioning = true;
            state.shared = shared;
            state.roots = roots;
            let mut servers = self.servers.lock();
            let retired: Vec<_> = servers.iter().filter(|s| is_local_jdtls(&s.config)).cloned().collect();
            servers.retain(|s| !is_local_jdtls(&s.config));
            for doc in self.docs.lock().values_mut() {
                doc.servers.retain(|a| !is_local_jdtls(&a.server.config));
            }
            retired
        };
        for server in &retired {
            self.stop_instance(server, true).await;
        }
        self.forget(&retired);
        self.jdtls_workspace.lock().transitioning = false;
        self.attach_fallbacks();
        let pending: Vec<_> = self.servers.lock().iter().filter(|s| is_local_jdtls(&s.config)).cloned().collect();
        for server in pending {
            self.ensure_started(&server);
        }
    }

    /// A server gave up: its fallbacks take over the open documents, and the servers
    /// they replace leave.
    async fn fallbacks_take_over(&self) {
        self.attach_fallbacks();
        self.detach_shadowed_fallbacks().await;
    }

    /// A server enabled again shadows the fallbacks attached in its place, and a
    /// fallback that took over may replace a server attached earlier: they leave the
    /// open documents, and stop once no document uses them. So do the servers of a
    /// loose file that is no longer trusted. A document whose project got another instance
    /// (a build left the shared java-analyzer) leaves the former one, which keeps running
    /// as it does when the document closes.
    async fn detach_shadowed_fallbacks(&self) {
        // As in `attach_fallbacks`: no other pass moves a document between the choice and the move.
        let gate = self.injections.gate.lock();
        let open: Vec<(DocId, LanguageId, PathBuf)> = self
            .docs
            .lock()
            .iter()
            .filter(|(_, d)| virtual_doc::scheme(d.uri.as_str()) != "jdt")
            .map(|(id, d)| (*id, d.language.clone(), d.path.clone()))
            .collect();
        let mut shadowed: Vec<(DocId, Vec<ide_core::ServerId>)> = Vec::new();
        for (id, language, path) in open {
            let configs = self.language_servers(&language);
            let wanted = self.servers_for(&language, &path);
            let library = self.is_library(&path);
            let docs = self.docs.lock();
            let Some(d) = docs.get(&id) else { continue };
            // A library source has no project of its own: it stays on the server it has.
            let moved = |former: &Server| {
                let attached = |s: &Arc<Server>| d.servers.iter().any(|a| a.server.id == s.id);
                !library && wanted.iter().any(|w| w.name == former.name && attached(w))
            };
            let gone: Vec<ide_core::ServerId> = d
                .servers
                .iter()
                .filter(|a| {
                    !wanted.iter().any(|w| w.id == a.server.id)
                        && (!self.may_serve(&path)
                            || moved(&a.server)
                            || a.server.config.dynamic_documents
                            || configs.iter().any(|c| (c.fallback || c.joins.is_some()) && c.name == a.server.name)
                            || configs.iter().any(|c| c.replaces.contains(&a.server.name))
                            || (a.server.name == "clangd" && wanted.iter().any(|s| s.name == arduino::SERVER)))
                })
                .map(|a| a.server.id)
                .collect();
            if !gone.is_empty() {
                shadowed.push((id, gone));
            }
        }
        if shadowed.is_empty() {
            return;
        }
        let mut detached: Vec<Arc<Server>> = Vec::new();
        let mut moved: Vec<(Arc<Server>, PathBuf)> = Vec::new();
        {
            let mut docs = self.docs.lock();
            for (id, gone) in shadowed {
                let Some(d) = docs.get_mut(&id) else { continue };
                let (leaving, staying): (Vec<Attached>, Vec<Attached>) =
                    d.servers.drain(..).partition(|a| gone.contains(&a.server.id));
                d.servers = staying;
                for a in leaving {
                    let successor = d.servers.iter().find(|s| s.server.name == a.server.name).map(|s| s.server.clone());
                    if let Some(run) = a.server.running()
                        && a.opened_gen == Some(run.generation)
                        && (a.server.config.dynamic_documents || run.caps.read().open_close)
                    {
                        if successor.is_some() {
                            a.server.drop_late_diagnostics(&d.path, run.generation);
                        }
                        if let Err(e) =
                            run.peer.notify("textDocument/didClose", json!({ "textDocument": { "uri": d.uri } }))
                        {
                            tracing::debug!("{}: didClose: {e}", a.server.name);
                        }
                    }
                    a.server.forget_diagnostics(&d.path);
                    self.sink.emit(ide_core::IdeEvent::Diagnostics {
                        path: d.path.clone().into(),
                        source: a.server.name.clone(),
                        items: Vec::new(),
                    });
                    if (successor.is_none() || a.server.config.fallback)
                        && !detached.iter().any(|s| s.id == a.server.id)
                    {
                        detached.push(a.server);
                    }
                    moved.extend(successor.map(|s| (s, d.path.clone())));
                }
            }
            let in_use = |s: &Arc<Server>| docs.values().any(|d| d.servers.iter().any(|a| a.server.id == s.id));
            detached.retain(|s| !in_use(s));
        }
        drop(gate);
        // Clearing what the former server showed also cleared what the new one reported by now.
        for (server, path) in moved {
            let items = server.diagnostics_for(&path);
            if !items.is_empty() {
                let encoding = server.running().map(|r| r.caps.read().encoding).unwrap_or_default();
                self.emit_diagnostics(&server, path, items, encoding);
            }
        }
        if detached.is_empty() {
            return;
        }
        for s in &detached {
            tracing::info!("{}: serves no open document any more, stopping", s.name);
            self.stop_instance(s, true).await;
        }
        self.forget(&detached);
    }

    /// Stops and forgets the servers that none of their languages uses any more.
    async fn stop_unlisted(&self) {
        let servers: Vec<Arc<Server>> = self.servers.lock().clone();
        let unlisted: Vec<Arc<Server>> = servers
            .into_iter()
            .filter(|s| !s.languages().iter().any(|l| self.language_servers(l).iter().any(|c| c.name == s.name)))
            .collect();
        if unlisted.is_empty() {
            return;
        }
        for s in &unlisted {
            tracing::info!("{}: no longer enabled, stopping", s.name);
            self.stop_instance(s, true).await;
        }
        let _gate = self.injections.gate.lock();
        let gone = |s: &Arc<Server>| unlisted.iter().any(|u| u.id == s.id);
        for d in self.docs.lock().values_mut() {
            d.servers.retain(|a| !gone(&a.server));
        }
        self.forget(&unlisted);
    }

    /// Drops stopped servers from the list and tells the UI they are gone.
    fn forget(&self, gone: &[Arc<Server>]) {
        self.servers.lock().retain(|s| !gone.iter().any(|g| g.id == s.id));
        for s in gone {
            self.sink.emit(ide_core::IdeEvent::LanguageServerRemoved { server: s.id });
        }
        self.schedule_jdt_recovery();
    }

    pub fn set_apply_edit_hook(&self, hook: Box<dyn Fn(WorkspaceEdit) -> bool + Send + Sync>) {
        *self.apply_edit_hook.write() = Some(Arc::from(hook));
    }

    /// Commits recovered class text through the workspace's document lock.
    pub fn set_jdt_recovery_hook(&self, hook: Box<JdtRecoveryFn>) {
        *self.jdt_recovery_hook.write() = Some(Arc::from(hook));
    }

    /// Called on a blocking worker after remembered `java-analyzer/attachSources` bindings are
    /// replayed on server startup, so open buffers reload any stubs rewritten on disk.
    pub fn set_java_sources_replayed_hook(&self, hook: Box<dyn Fn() + Send + Sync>) {
        *self.java_sources_replayed_hook.write() = Some(Arc::from(hook));
    }

    /// Emits every server's current diagnostics again: a UI that (re)loaded
    /// after they were published has missed those events.
    pub fn resend_diagnostics(&self) {
        let servers: Vec<Arc<Server>> = self.servers.lock().clone();
        for server in servers {
            self.resend_server_diagnostics(&server);
        }
        self.resend_asmdef_diagnostics();
    }

    fn resend_server_diagnostics(&self, server: &Arc<Server>) {
        let encoding = server.running().map(|r| r.caps.read().encoding).unwrap_or_default();
        for (path, items) in server.diagnostics_by_path() {
            self.emit_diagnostics(server, path, items, encoding);
        }
    }

    /// Delay notifications of `server`'s current generation until the returned hold is opened.
    #[doc(hidden)]
    pub fn hold_notifications(&self, server: ide_core::ServerId) -> Option<Arc<NotificationHold>> {
        let server = self.servers.lock().iter().find(|s| s.id == server).cloned()?;
        Some(server.hold_notifications())
    }

    pub fn servers(&self) -> Vec<ServerInfo> {
        self.server_infos(|_| true)
    }

    /// The servers something has needed so far, also those that are down again or failed to start.
    pub fn used_servers(&self) -> Vec<ServerInfo> {
        self.server_infos(|s| s.generation() > 0)
    }

    fn server_infos(&self, listed: impl Fn(&Server) -> bool) -> Vec<ServerInfo> {
        self.servers
            .lock()
            .iter()
            .filter(|s| listed(s))
            .map(|s| ServerInfo {
                id: s.id,
                name: s.name.clone(),
                root: s.root.clone().into(),
                languages: s.languages(),
                status: s.status(),
                pid: s.running().and_then(|r| r.peer.pid()),
                label: s.display_name(),
            })
            .collect()
    }

    /// Servers associated with this open document, including ones still starting or stopped.
    pub fn document_servers(&self, doc: DocId) -> Vec<ide_core::ServerId> {
        self.docs.lock().get(&doc).map(|d| d.servers.iter().map(|a| a.server.id).collect()).unwrap_or_default()
    }

    /// Starts `server` again. One nothing has needed yet stays down: its first start uses the
    /// current settings anyway.
    pub async fn restart(&self, server: ide_core::ServerId) -> IdeResult<()> {
        let s = {
            // Only the restart itself holds the lock: a start can take minutes (a Gradle or
            // Maven import), and `reconfigure` and `shutdown_all` wait for it.
            let _reconfigure = self.reconfigure_lock.lock().await;
            let s = self
                .servers
                .lock()
                .iter()
                .find(|s| s.id == server)
                .cloned()
                .ok_or_else(|| IdeError::not_found(format!("unknown language server {server}")))?;
            if !s.root.is_dir() {
                return Err(IdeError::unavailable(format!(
                    "the workspace root of {} is gone: {}",
                    s.name,
                    s.root.display()
                )));
            }
            if let Some(hook) = self.restart_hook.read().clone() {
                hook(&s.name);
            }
            if s.generation() == 0 {
                return Ok(());
            }
            self.stop_instance(&s, false).await;
            s.reset_for_restart();
            self.ensure_started(&s);
            // Started again: it shadows the fallbacks that took over while it was down.
            self.detach_shadowed_fallbacks().await;
            s
        };
        if matches!(s.name.as_str(), dockerfile::LEGACY_SERVER | dockerfile::MODERN_SERVER)
            && let Some(me) = self.me.upgrade()
        {
            me.reconfigure_soon();
        }
        match s.wait_ready(Duration::from_secs(60)).await {
            Some(_) => Ok(()),
            // Still importing the project: the restart worked, the server is just not ready yet.
            None if s.is_starting() => Ok(()),
            // Linking its project replaced it meanwhile.
            None if s.root.is_dir() && !self.servers.lock().iter().any(|r| r.id == s.id) => Ok(()),
            None => {
                Err(IdeError::unavailable(s.status_message().unwrap_or_else(|| format!("{} failed to start", s.name))))
            }
        }
    }

    /// Stops the running servers launched from `dir` or loading files from it, and returns
    /// them to be started again: Windows keeps a running program's files locked, so a tool
    /// can't be replaced under its server (updating jdtls while it runs).
    pub async fn stop_using(&self, dir: &Path) -> Vec<ide_core::ServerId> {
        let _reconfigure = self.reconfigure_lock.lock().await;
        let servers: Vec<Arc<Server>> = self
            .servers
            .lock()
            .iter()
            .filter(|s| s.running().is_some() || s.is_starting())
            .filter(|s| {
                s.resolved_binary.read().as_deref().is_some_and(|b| b.starts_with(dir))
                    || config_mentions(&s.effective_config(), dir)
            })
            .cloned()
            .collect();
        join_all(servers.iter().map(|s| self.stop_instance(s, true))).await;
        servers.iter().map(|s| s.id).collect()
    }

    /// Stops `server` on request. It stays down until a document it serves is opened again,
    /// which starts it like any first start.
    pub async fn stop(&self, server: ide_core::ServerId) -> IdeResult<()> {
        let _reconfigure = self.reconfigure_lock.lock().await;
        let s = self
            .servers
            .lock()
            .iter()
            .find(|s| s.id == server)
            .cloned()
            .ok_or_else(|| IdeError::not_found(format!("unknown language server {server}")))?;
        self.stop_instance(&s, true).await;
        Ok(())
    }

    /// Gracefully stops the current instance (`shutdown` + `exit`, then kill).
    async fn stop_instance(&self, server: &Arc<Server>, final_stop: bool) {
        let Some(run) = server.begin_stop(&self.sink, final_stop) else {
            if is_local_jdtls(&server.config) {
                let _startup = server.startup_lock.lock().await;
            }
            return;
        };
        let peer = run.peer.clone();
        // A server we connected to without starting it (an open Godot editor) is not
        // ours to shut down: only the connection closes.
        if peer.pid().is_none() && server.effective_config().connect.is_some() {
            peer.kill();
            server.end_stop(run.generation, &self.sink);
            self.file_watch_roots_changed();
            return;
        }
        let graceful = async {
            self.close_external_project(server, &run).await;
            peer.request::<_, Value>("shutdown", (), None).await.ok();
            peer.notify("exit", ()).ok();
            // A server of ours reads EOF only once we close the write end; clangd waits for
            // it in a thread of its own and would otherwise never exit.
            if peer.pid().is_some() {
                peer.close_input();
            }
            peer.closed().await;
        };
        let budget = graceful_stop_budget(&server.config);
        if tokio::time::timeout(budget, graceful).await.is_err() {
            tracing::warn!(server = ?server.id, name = %server.name, "language server did not stop within {budget:?}; killing it");
            peer.kill();
            let _ = tokio::time::timeout(Duration::from_secs(2), peer.closed()).await;
        }
        Self::kill_peer(server, &peer).await;
        if is_local_jdtls(&server.config) {
            let _startup = server.startup_lock.lock().await;
            self.java_build_coordinator.read().retire(server.id, run.generation);
        }
        server.end_stop(run.generation, &self.sink);
        self.file_watch_roots_changed();
    }

    async fn kill_peer(server: &Server, peer: &ide_jsonrpc::Peer) {
        peer.kill();
        if is_local_jdtls(&server.config) && peer.pid().is_some() {
            peer.exited().await;
        }
    }

    /// Force-kills every running server. Called after a graceful `shutdown_all`
    /// timed out, so a hung language server cannot keep the process alive (the
    /// remote daemon never drops the manager, so its `Drop` would not run).
    pub fn kill_all(&self) {
        self.shutting_down.store(true, Ordering::Release);
        for s in self.servers.lock().iter() {
            if let Some(run) = s.running() {
                run.peer.kill();
            }
        }
    }

    pub async fn shutdown_all(&self) {
        self.shutting_down.store(true, Ordering::Release);
        self.go_mod_queries.lock().cancel_all();
        let _reconfigure = self.reconfigure_lock.lock().await;
        let servers: Vec<Arc<Server>> = self.servers.lock().clone();
        join_all(servers.iter().map(|s| self.stop_instance(s, true))).await;
    }
}

impl Drop for LspManager {
    fn drop(&mut self) {
        for s in self.servers.get_mut().iter() {
            if let Some(run) = s.running() {
                run.peer.kill();
            }
        }
    }
}

/// `moves` with whether each is a folder.
fn with_kind(moves: &[(PathBuf, PathBuf)]) -> Vec<(PathBuf, PathBuf, bool)> {
    moves.iter().map(|(from, to)| (from.clone(), to.clone(), from.is_dir())).collect()
}

/// Up to `limit` files below `dir` (hidden folders, `node_modules` and `target` skipped).
fn sample_files(dir: &Path, limit: usize) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        let Ok(read) = std::fs::read_dir(&d) else { continue };
        for entry in read.flatten() {
            if out.len() >= limit {
                return out;
            }
            let name = entry.file_name();
            let name = name.to_string_lossy();
            match entry.file_type() {
                Ok(ft) if ft.is_dir() => {
                    if !name.starts_with('.') && name != "node_modules" && name != "target" {
                        stack.push(entry.path());
                    }
                }
                Ok(ft) if ft.is_file() => out.push(entry.path()),
                _ => {}
            }
        }
    }
    out
}

/// Whole-file `source.*` actions (Optimize Imports, fix all) don't act on
/// diagnostics; passing them makes some servers hold back (tsserver keeps
/// unused imports while the file has errors).
fn source_actions_only(only: &[String]) -> bool {
    !only.is_empty() && only.iter().all(|k| k == "source" || k.starts_with("source."))
}

/// The symbol declaring the member named at `member`.
fn declaring(outline: &[OutlineItem], member: Pos) -> Option<&OutlineItem> {
    outline.iter().find_map(|i| {
        if i.children.iter().any(|c| c.selection_range.start == member) {
            Some(i)
        } else {
            declaring(&i.children, member)
        }
    })
}

/// Preparing a call / type hierarchy found no symbol at the position: the UI
/// then retries at the enclosing declaration.
fn no_hierarchy_target() -> IdeError {
    IdeError::not_found("No symbol to show the hierarchy of at the caret")
}

/// Whether a server's launch names a path inside `dir` (a bundle it loads, a jar on its command line).
fn config_mentions(config: &LanguageServerConfig, dir: &Path) -> bool {
    let Ok(text) = serde_json::to_string(config) else { return false };
    let dir = dir.to_string_lossy();
    // In JSON a Windows path's backslashes are escaped; the launch may also use forward slashes.
    [dir.replace('\\', "\\\\"), dir.replace('\\', "/")].iter().any(|d| text.contains(d.as_str()))
}

#[cfg(test)]
mod tool_dir_tests {
    use super::*;

    #[test]
    fn a_launch_naming_a_file_of_the_tool_uses_it() {
        let mut config: LanguageServerConfig = toml::from_str(
            r#"name = "jdtls"
command = "jdtls""#,
        )
        .unwrap();
        let tool = Path::new(r"C:\Users\me\AppData\Roaming\openidea\tools\java-debug");
        assert!(!config_mentions(&config, tool));
        config.args = vec![r"-javaagent:C:\Users\me\AppData\Roaming\openidea\tools\java-debug\bin\x.jar".into()];
        assert!(config_mentions(&config, tool));
        config.args = vec!["--bundle=C:/Users/me/AppData/Roaming/openidea/tools/java-debug/bin/x.jar".into()];
        assert!(config_mentions(&config, tool));
        assert!(!config_mentions(&config, Path::new(r"C:\Users\me\AppData\Roaming\openidea\tools\jdtls")));
    }
}

#[cfg(test)]
mod send_check {
    use super::*;

    fn assert_send<T: Send>(_: T) {}

    #[allow(dead_code, unreachable_code, clippy::diverging_sub_expression)]
    fn futures_are_send(m: &LspManager) {
        let doc = DocId(1);
        assert_send(m.completion(doc, Pos::default(), None, CancellationToken::new()));
        assert_send(m.hover(doc, Pos::default(), CancellationToken::new()));
        assert_send(m.code_lens(doc, true));
        assert_send(m.workspace_symbols("", CancellationToken::new()));
        assert_send(m.call_hierarchy(doc, Pos::default(), HierarchyDirection::Incoming, CancellationToken::new()));
        assert_send(m.restart(ide_core::ServerId(1)));
        assert_send(m.shutdown_all());
        assert_send(m.semantic_tokens(doc));
        assert_send(m.code_actions(doc, Range::default(), vec![]));
        assert_send(m.will_rename_files(&[], CancellationToken::new()));
    }
}

#[cfg(test)]
mod timeout_tests {
    use super::*;

    #[test]
    fn a_request_without_an_answer_in_time_is_a_timeout() {
        assert!(is_timeout(&rpc_err("jdtls", "workspace/executeCommand", RpcError::Timeout)));
        assert!(!is_timeout(&rpc_err("jdtls", "workspace/executeCommand", RpcError::Protocol("bad".into()))));
        assert!(!is_timeout(&rpc_err("jdtls", "workspace/executeCommand", RpcError::Cancelled)));
        assert!(!is_timeout(&IdeError::new(ErrorKind::Protocol, "jdtls: NoSuchMethodError")));
    }
}

#[cfg(test)]
mod partial_interval_tests {
    use super::*;

    #[test]
    fn long_usage_lists_are_resent_less_often() {
        assert_eq!(partial_interval(0), Duration::from_millis(60));
        assert_eq!(partial_interval(1999), Duration::from_millis(60));
        assert_eq!(partial_interval(10_000), Duration::from_millis(600));
        assert_eq!(partial_interval(usize::MAX), Duration::from_secs(3));
    }
}

#[cfg(test)]
mod code_action_tests {
    use super::source_actions_only;

    #[test]
    fn source_kinds_skip_diagnostics() {
        let kinds = |v: &[&str]| v.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>();
        assert!(source_actions_only(&kinds(&["source.organizeImports"])));
        assert!(source_actions_only(&kinds(&["source", "source.fixAll"])));
        assert!(!source_actions_only(&kinds(&[])));
        assert!(!source_actions_only(&kinds(&["quickfix"])));
        assert!(!source_actions_only(&kinds(&["source.organizeImports", "refactor"])));
        assert!(!source_actions_only(&kinds(&["sourcefoo"])));
    }
}

#[cfg(test)]
mod java_method_reference_tests {
    use super::java_method_reference_at;
    use crate::text::DocText;
    use ide_core::Pos;

    #[test]
    fn finds_the_method_name_of_a_method_reference() {
        let text = DocText::new("wrapper.set(XbkBtbOutNotice::getUpdateTime, now);");
        let col = "wrapper.set(XbkBtbOutNotice::get".len() as u32;
        assert!(java_method_reference_at(&text, Pos::new(0, col)));
    }

    #[test]
    fn allows_whitespace_around_the_method_reference_operator() {
        let text = DocText::new("wrapper.set(XbkBtbOutNotice :: getUpdateTime, now);");
        let col = "wrapper.set(XbkBtbOutNotice :: get".len() as u32;
        assert!(java_method_reference_at(&text, Pos::new(0, col)));
    }

    #[test]
    fn ignores_regular_calls_and_the_referenced_type() {
        let text = DocText::new("wrapper.set(XbkBtbOutNotice::getUpdateTime, now);");
        let type_col = "wrapper.set(XbkBtbOutNotice".len() as u32;
        assert!(!java_method_reference_at(&text, Pos::new(0, type_col)));
        let call = DocText::new("wrapper.set(getUpdateTime(), now);");
        assert!(!java_method_reference_at(&call, Pos::new(0, "wrapper.set(get".len() as u32)));
    }
}

#[cfg(test)]
mod did_change_content_tests {
    use super::*;

    #[test]
    fn incremental_content_does_not_build_the_full_document() {
        let full = OnceLock::new();
        let key = 16;
        let events = HashMap::from([(
            key,
            vec![json!({
                "range": {
                    "start": { "line": 0, "character": 0 },
                    "end": { "line": 0, "character": 1 }
                },
                "text": "x"
            })],
        )]);

        let content = did_change_content(SyncKind::Incremental, true, key, &events, &full, "1 MB document");

        assert_eq!(content, Value::Array(events[&key].clone()));
        assert!(full.get().is_none(), "incremental sync must not materialize the full document");
    }

    #[test]
    fn full_sync_reuses_the_full_document_payload() {
        let full = OnceLock::new();
        let key = 16;
        let events = HashMap::new();

        let first = did_change_content(SyncKind::Full, true, key, &events, &full, "whole document");
        let second = did_change_content(SyncKind::Full, true, key, &events, &full, "whole document");

        assert_eq!(first, json!([{ "text": "whole document" }]));
        assert_eq!(second, first);
        assert!(full.get().is_some());
    }

    #[test]
    fn out_of_sync_incremental_change_sends_the_full_document() {
        let full = OnceLock::new();
        let events = HashMap::new();

        let content = did_change_content(SyncKind::Incremental, false, 16, &events, &full, "whole document");

        assert_eq!(content, json!([{ "text": "whole document" }]));
    }
}

#[cfg(test)]
mod external_go_routing_tests {
    use super::*;

    fn manager(root: &Path) -> Arc<LspManager> {
        LspManager::new(
            root.to_owned(),
            Arc::new(LanguageRegistry::load(None).unwrap()),
            Arc::new(|_: ide_core::IdeEvent| {}),
        )
    }

    fn route(manager: &LspManager, path: &Path) -> Arc<Server> {
        let language = LanguageId::new("go");
        let config = manager.languages.get(&language).unwrap();
        manager.server_for(&config.language_servers[0], &language, path)
    }

    fn module(root: &Path, name: &str) -> PathBuf {
        let root = root.join(name);
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("go.mod"), format!("module example.test/{name}\n")).unwrap();
        root.join("main.go")
    }

    // Characterize the fallback, not a promise that this is the correct consumer
    // context for a shared dependency. No gopls process is launched in these tests.
    #[tokio::test]
    async fn external_go_file_reuses_first_module_without_creating_another_server() {
        let workspace = tempfile::tempdir().unwrap();
        let cache = tempfile::tempdir().unwrap();
        let a = module(workspace.path(), "a");
        let b = module(workspace.path(), "b");
        let dependency = cache.path().join("dependency.go");
        for order in [[&a, &b], [&b, &a]] {
            let manager = manager(workspace.path());
            let first = route(&manager, order[0]);
            let second = route(&manager, order[1]);
            assert_ne!(first.id, second.id);
            assert_eq!(route(&manager, &dependency).id, first.id);
            assert_eq!(route(&manager, &dependency).id, first.id);
            assert_eq!(manager.servers.lock().len(), 2);
        }
    }

    #[tokio::test]
    async fn external_go_file_restored_first_keeps_project_root_fallback() {
        let workspace = tempfile::tempdir().unwrap();
        let cache = tempfile::tempdir().unwrap();
        let a = module(workspace.path(), "a");
        let dependency = cache.path().join("dependency.go");
        let manager = manager(workspace.path());
        let restored = route(&manager, &dependency);
        assert_eq!(restored.root, workspace.path());
        let consumer = route(&manager, &a);
        assert_ne!(restored.id, consumer.id);
        assert_eq!(route(&manager, &dependency).id, restored.id);
        assert_eq!(manager.servers.lock().len(), 2);
    }
}

#[cfg(test)]
mod jdt_origin_tests {
    use super::*;
    use ide_jsonrpc::{NoopHandler, Peer};

    const URI: &str = "jdt://contents/lib.jar/p/A.java?=demo/%5C/m2%5C/lib.jar%3Cp%28A.class";

    fn start(server: Arc<Server>) -> Target {
        let generation = server.begin_start().unwrap();
        let run = Running {
            generation,
            peer: Peer::connect(tokio::io::empty(), tokio::io::sink(), Arc::new(NoopHandler)),
            caps: Arc::new(RwLock::new(ServerCaps::parse(json!({})))),
            version: None,
            watchers: Default::default(),
            documents: Default::default(),
            opened_projects: Default::default(),
            workspace_projects: Default::default(),
            roslyn_projects_loaded: Default::default(),
        };
        assert!(server.mark_ready(generation, run.clone()));
        Target::new(server, run)
    }

    #[tokio::test]
    async fn java_markers_ignore_nested_checkouts_and_excluded_folders() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let languages = Arc::new(LanguageRegistry::load(None).unwrap());
        let manager = LspManager::new(root.to_owned(), languages, Arc::new(|_: ide_core::IdeEvent| {}));
        manager.set_java_build_exclusions(&["/scratch".into()]);
        let language = LanguageId::new("java");
        let config = manager.languages.get(&language).unwrap();
        for dir in ["app", "sub/wt/app", "scratch/app"] {
            std::fs::create_dir_all(root.join(dir)).unwrap();
            std::fs::write(root.join(dir).join("pom.xml"), "<project/>").unwrap();
        }
        std::fs::write(root.join("sub/wt/.git"), "gitdir: ../../.git/worktrees/wt").unwrap();
        for name in ["java-analyzer", "jdtls"] {
            let server = config.language_servers.iter().find(|s| s.name == name).unwrap();
            let route = |path: &str| manager.server_for(server, &language, &root.join(path)).root.clone();
            assert_eq!(route("sub/wt/app/A.java"), root);
            assert_eq!(route("scratch/app/A.java"), root);
            assert_eq!(route("app/A.java"), root.join("app"));
        }
    }

    fn routes(root: &Path) -> (Arc<LspManager>, Target, Target) {
        let languages = Arc::new(LanguageRegistry::load(None).unwrap());
        let manager = LspManager::new(root.to_owned(), languages, Arc::new(|_: ide_core::IdeEvent| {}));
        let language = LanguageId::new("java");
        let config = manager.languages.get(&language).unwrap();
        let jdtls = config.language_servers.iter().find(|s| s.name == "jdtls").unwrap();
        let module = root.join("app");
        std::fs::create_dir(&module).unwrap();
        std::fs::write(module.join("pom.xml"), "").unwrap();
        let first = start(manager.server_for(jdtls, &language, &module.join("A.java")));
        let second = start(manager.server_for(jdtls, &language, &root.join("B.java")));
        assert_ne!(first.server.id, second.server.id);
        (manager, first, second)
    }

    fn store(manager: &LspManager, text: &str, target: &Target, encoding: &str) -> IdeResult<VirtualDocumentContent> {
        manager.store_virtual(
            URI,
            text.to_owned(),
            None,
            None,
            &[LanguageId::new("java")],
            VirtualTextOrigin::Jdt { target, replace: false },
            Decoding { encoding: encoding.to_owned(), has_bom: false, can_reload: true },
        )
    }

    #[tokio::test]
    async fn concurrent_jdt_class_reads_keep_the_first_text_and_owner() {
        let workspace = tempfile::tempdir().unwrap();
        let (manager, first, second) = routes(workspace.path());
        let shown = store(&manager, "class A { /* first */ }", &first, "gbk").unwrap();
        let late = store(&manager, "class A { /* second */ }", &second, "utf-8").unwrap();
        assert_eq!(late.document, shown.document);
        assert_eq!(late.provider, Some(first.server.id));
        assert_eq!(manager.jdt_text_server(URI).map(|s| s.id), Some(first.server.id));
    }

    #[tokio::test]
    async fn retired_jdt_responses_cannot_win_the_cache() {
        let workspace = tempfile::tempdir().unwrap();
        let (manager, first, successor) = routes(workspace.path());

        first.server.begin_stop(manager.sink(), true).unwrap();
        first.server.end_stop(first.run.generation, manager.sink());
        let restarted = start(first.server.clone());
        assert_ne!(restarted.run.generation, first.run.generation);
        assert!(store(&manager, "class A { /* old generation */ }", &first, "gbk").is_err());

        manager.forget(std::slice::from_ref(&restarted.server));
        assert!(store(&manager, "class A { /* removed server */ }", &restarted, "gbk").is_err());
        let shown = store(&manager, "class A { /* successor */ }", &successor, "utf-8").unwrap();
        assert_eq!(shown.document.text, "class A { /* successor */ }");
        assert_eq!(shown.document.encoding, "utf-8");
        assert_eq!(manager.jdt_text_server(URI).map(|s| s.id), Some(successor.server.id));

        manager.invalidate_library_archives(&HashSet::from([PathBuf::from("/m2/lib.jar")]));
        assert_eq!(manager.jdt_text_server(URI).map(|s| s.id), Some(successor.server.id));
        assert!(!manager.jdt_text_servers.lock().contains_key(URI));
    }
}

#[cfg(test)]
mod fsharp_signature_routing_tests {
    use super::*;

    // `.fsi` files are their own language (own grammar) but belong to the same F# server.
    #[tokio::test]
    async fn signature_files_share_the_source_server_and_are_opened_as_fsharp() {
        let workspace = tempfile::tempdir().unwrap();
        let languages = Arc::new(LanguageRegistry::load(None).unwrap());
        let manager = LspManager::new(workspace.path().to_owned(), languages, Arc::new(|_: ide_core::IdeEvent| {}));
        let route = |id: &str, file: &str| {
            let language = LanguageId::new(id);
            let config = manager.languages.get(&language).unwrap();
            manager.server_for(&config.language_servers[0], &language, &workspace.path().join(file))
        };

        let source = route("fsharp", "Library.fs");
        let signature = route("fsharp.signature", "Library.fsi");

        assert_eq!(source.id, signature.id);
        assert_eq!(manager.languages.server_language_id(&LanguageId::new("fsharp.signature"), &source.name), "fsharp");
    }
}

#[cfg(test)]
mod lsp_locale_tests {
    use super::lsp_locale;

    #[test]
    fn maps_ui_locales_to_bcp47_tags() {
        for (setting, expected) in [
            ("en", "en"),
            ("zh", "zh-CN"),
            ("zh-TW", "zh-TW"),
            ("zh_tw", "zh-TW"),
            ("ko", "ko"),
            ("fr", "fr"),
            ("pl", "pl"),
            ("pt", "pt-BR"),
            ("es", "es-MX"),
            ("tr", "tr-TR"),
            ("ru", "ru"),
            ("it", "it"),
            ("zh-CN", "zh-CN"),
            ("ja_JP", "ja-JP"),
            ("", "en"),
            ("system", "en"),
            ("auto", "en"),
        ] {
            assert_eq!(lsp_locale(setting), expected, "setting={setting:?}");
        }
    }
}

#[cfg(all(test, unix))]
mod android_kotlin_routing_tests {
    use super::*;

    #[tokio::test]
    async fn android_kotlin_routes_by_module_and_test_scope() {
        let workspace = tempfile::tempdir().unwrap();
        let root = workspace.path();
        std::fs::write(root.join("settings.gradle"), "").unwrap();
        for module in ["app", "lib"] {
            let main = root.join(module).join("src/main");
            std::fs::create_dir_all(&main).unwrap();
            std::fs::write(main.join("AndroidManifest.xml"), "").unwrap();
        }
        let languages = Arc::new(LanguageRegistry::load(None).unwrap());
        let manager = LspManager::new(root.to_owned(), languages, Arc::new(|_: ide_core::IdeEvent| {}));
        let language = LanguageId::new("kotlin");
        let config = manager.languages.get(&language).unwrap();
        let route = |server: &str, file: &str| {
            let cfg = config.language_servers.iter().find(|s| s.name == server).unwrap();
            manager.server_for(cfg, &language, &root.join(file)).id
        };
        let fallback = |file| route("kotlin-language-server", file);
        let main = fallback("app/src/main/kotlin/A.kt");
        let unit = fallback("app/src/test/kotlin/A.kt");
        let device = fallback("app/src/androidTest/kotlin/A.kt");
        assert_ne!(main, unit);
        assert_ne!(main, device);
        assert_ne!(unit, device);
        assert_ne!(device, fallback("lib/src/androidTest/kotlin/A.kt"));
        assert_eq!(main, fallback("app/src/debug/kotlin/A.kt"));
        assert_eq!(unit, fallback("app/src/testDebug/kotlin/A.kt"));
        assert_eq!(device, fallback("app/src/androidTestFreeDebug/kotlin/com/src/A.kt"));
        assert_eq!(route("kotlin-lsp", "app/src/main/A.kt"), route("kotlin-lsp", "app/src/androidTest/A.kt"));
    }
}

#[cfg(test)]
mod stale_generation_state_tests {
    use super::*;
    use ide_core::{IdeEvent, SymbolKind};
    use ide_jsonrpc::{NoopHandler, Peer};

    struct Missing;
    impl Launcher for Missing {
        fn launch(
            &self,
            _: &LanguageServerConfig,
            _: &Path,
            _: Arc<dyn ide_jsonrpc::Handler>,
            _: Box<dyn Fn(String) + Send + Sync>,
        ) -> Result<Peer, LaunchError> {
            Err(LaunchError::Missing)
        }
    }

    fn start(server: &Arc<Server>) -> u64 {
        let generation = server.begin_start().unwrap();
        let run = Running {
            generation,
            peer: Peer::connect(tokio::io::empty(), tokio::io::sink(), Arc::new(NoopHandler)),
            caps: Arc::new(RwLock::new(ServerCaps::parse(json!({
                "textDocumentSync": { "openClose": true, "change": 1 }
            })))),
            version: None,
            watchers: Default::default(),
            documents: Default::default(),
            opened_projects: Default::default(),
            workspace_projects: Default::default(),
            roslyn_projects_loaded: Default::default(),
        };
        assert!(server.mark_ready(generation, run));
        generation
    }

    fn outline_item(name: &str) -> OutlineItem {
        let range = Range::new(Pos::new(0, 0), Pos::new(0, 9));
        OutlineItem {
            name: name.into(),
            detail: None,
            kind: SymbolKind::Widget,
            range,
            selection_range: range,
            children: Vec::new(),
            visibility: None,
            implements: None,
            self_type: None,
            flavor: None,
        }
    }

    /// The notification handler can still reach these setters after a generation check;
    /// a closed generation must not replace outline or closing-label state already stored.
    #[tokio::test]
    async fn stale_closed_generation_does_not_overwrite_outline_or_closing_labels() {
        let root = tempfile::tempdir().unwrap();
        std::fs::write(root.path().join("pubspec.yaml"), "name: demo\n").unwrap();
        let path = root.path().join("main.dart");
        let text = "Center(\n  child: Text('x'))\n";
        std::fs::write(&path, text).unwrap();
        let mgr = LspManager::with_launcher(
            ide_core::canonicalize(root.path()).unwrap(),
            Arc::new(LanguageRegistry::load(None).unwrap()),
            Arc::new(|_: IdeEvent| {}),
            Arc::new(Missing),
        );
        let language = LanguageId::new("dart");
        let config = mgr.languages.get(&language).unwrap();
        let dart = config.language_servers.iter().find(|s| s.name == "dart").unwrap();
        let server = mgr.server_for(dart, &language, &path);
        let generation = start(&server);
        let doc = DocId::next();
        mgr.did_open(doc, &path, &language, 1, text);

        assert!(mgr.set_flutter_outline(&path, &server, generation, Some(vec![outline_item("Text")])));
        assert_eq!(mgr.flutter_outline(doc).unwrap()[0].name, "Text");

        let labels: Vec<closing_labels::Label> = serde_json::from_value(json!([
            { "range": {"start":{"line":1,"character":9},"end":{"line":1,"character":18}}, "label": "Text" },
            { "range": {"start":{"line":0,"character":0},"end":{"line":1,"character":19}}, "label": "Center" },
        ]))
        .unwrap();
        assert!(mgr.set_closing_labels(&path, &server, generation, Encoding::Utf16, labels));
        let whole = Range::new(Pos::new(0, 0), Pos::new(2, 0));
        assert_eq!(mgr.closing_label_hints(doc, whole)[0].label, "// Text // Center");

        let sink: SharedSink = Arc::new(|_: IdeEvent| {});
        let run = server.begin_stop(&sink, true).unwrap();
        server.end_stop(run.generation, &sink);
        assert!(!server.is_live(generation));

        let stale_labels: Vec<closing_labels::Label> = serde_json::from_value(json!([
            { "range": {"start":{"line":1,"character":9},"end":{"line":1,"character":18}}, "label": "Icon" },
        ]))
        .unwrap();
        mgr.set_flutter_outline(&path, &server, generation, Some(vec![outline_item("Icon")]));
        mgr.set_closing_labels(&path, &server, generation, Encoding::Utf16, stale_labels);

        let stored_outline =
            mgr.docs.lock().get(&doc).unwrap().flutter_outline.as_ref().map(|o| o.items[0].name.clone());
        assert_eq!(
            stored_outline.as_deref(),
            Some("Text"),
            "a closed generation must not overwrite the stored Flutter outline"
        );
        let stored_labels =
            mgr.docs.lock().get(&doc).unwrap().closing_labels.as_ref().map(|c| c.hints[0].label.clone());
        assert_eq!(
            stored_labels.as_deref(),
            Some("// Text // Center"),
            "a closed generation must not overwrite the stored closing labels"
        );
    }
}

#[cfg(test)]
mod ready_targets_tests {
    use super::*;
    use ide_jsonrpc::{NoopHandler, Peer};

    fn manager() -> Arc<LspManager> {
        LspManager::new(
            PathBuf::from("/p"),
            Arc::new(LanguageRegistry::load(None).unwrap()),
            Arc::new(|_: ide_core::IdeEvent| {}),
        )
    }

    fn server(name: &str) -> Arc<Server> {
        let cfg: LanguageServerConfig = toml::from_str(&format!("name = \"{name}\"\ncommand = \"{name}\"")).unwrap();
        Arc::new(Server::new(cfg, PathBuf::from("/p"), LanguageId::new("python")))
    }

    fn running(generation: u64, caps: Value) -> Running {
        Running {
            generation,
            peer: Peer::connect(tokio::io::empty(), tokio::io::sink(), Arc::new(NoopHandler)),
            caps: Arc::new(RwLock::new(ServerCaps::parse(caps))),
            version: None,
            watchers: Default::default(),
            documents: Default::default(),
            opened_projects: Default::default(),
            workspace_projects: Default::default(),
            roslyn_projects_loaded: Default::default(),
        }
    }

    fn make_ready(server: &Arc<Server>, caps: Value) {
        let generation = server.begin_start().unwrap();
        assert!(server.mark_ready(generation, running(generation, caps)));
        server.announce_ready(generation);
    }

    fn complete_start(server: &Arc<Server>, generation: u64, caps: Value) {
        assert!(server.mark_ready(generation, running(generation, caps)));
        server.announce_ready(generation);
    }

    fn hover_caps() -> Value {
        json!({ "hoverProvider": true })
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn ready_matching_server_does_not_wait_for_starting_sibling() {
        let manager = manager();
        let ready = server("basedpyright");
        make_ready(&ready, hover_caps());
        let starting = server("ruff");
        let _generation = starting.begin_start().unwrap();
        let servers = [ready.clone(), starting];

        let targets = tokio::time::timeout(
            Duration::from_secs(1),
            manager.popup_targets_for(&servers, None, |caps| caps.has("hoverProvider")),
        )
        .await
        .expect("a ready hover server must answer without waiting for its starting sibling");
        assert_eq!(targets.len(), 1);
        assert_eq!(targets[0].server.id, ready.id);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn ready_non_matching_server_does_not_shortcut_a_starting_matching_server() {
        let manager = manager();
        let ready = server("ruff");
        make_ready(&ready, json!({ "formattingProvider": true }));
        let starting = server("basedpyright");
        let generation = starting.begin_start().unwrap();
        let finishing = starting.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(50)).await;
            complete_start(&finishing, generation, hover_caps());
        });
        let servers = [ready, starting.clone()];

        let targets = tokio::time::timeout(
            Duration::from_secs(2),
            manager.popup_targets_for(&servers, None, |caps| caps.has("hoverProvider")),
        )
        .await
        .expect("the request must keep waiting for the only matching server");
        assert_eq!(targets.len(), 1);
        assert_eq!(targets[0].server.id, starting.id);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_request_whose_result_stays_waits_for_every_server() {
        let manager = manager();
        let ready = server("basedpyright");
        make_ready(&ready, json!({ "referencesProvider": true }));
        let starting = server("ruff");
        let generation = starting.begin_start().unwrap();
        let finishing = starting.clone();
        tokio::spawn(async move {
            tokio::time::sleep(READY_GRACE * 3).await;
            complete_start(&finishing, generation, json!({ "referencesProvider": true }));
        });
        let servers = [ready.clone(), starting.clone()];

        let targets = manager.ready_targets(&servers, |caps| caps.has("referencesProvider")).await;
        assert_eq!(targets.iter().map(|t| t.server.id).collect::<Vec<_>>(), vec![ready.id, starting.id]);
    }

    #[tokio::test]
    async fn matching_targets_keep_input_server_order() {
        let manager = manager();
        let first = server("first");
        make_ready(&first, hover_caps());
        let second = server("second");
        make_ready(&second, hover_caps());
        let servers = [first.clone(), second.clone()];

        let targets = manager.popup_targets_for(&servers, None, |caps| caps.has("hoverProvider")).await;
        assert_eq!(targets.iter().map(|t| t.server.id).collect::<Vec<_>>(), vec![first.id, second.id]);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn sibling_becoming_ready_within_grace_is_included() {
        let manager = manager();
        let ready = server("basedpyright");
        make_ready(&ready, hover_caps());
        let starting = server("ruff");
        let generation = starting.begin_start().unwrap();
        let finishing = starting.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(20)).await;
            complete_start(&finishing, generation, hover_caps());
        });
        let servers = [ready.clone(), starting.clone()];

        let targets = tokio::time::timeout(
            Duration::from_secs(2),
            manager.popup_targets_for(&servers, None, |caps| caps.has("hoverProvider")),
        )
        .await
        .expect("the sibling becoming ready within the grace should merge into the result");
        assert_eq!(targets.iter().map(|t| t.server.id).collect::<Vec<_>>(), vec![ready.id, starting.id]);
    }
}
