//! One configured server for a `(name, root)` pair and the state of its current instance.

use crate::caps::ServerCaps;
use ide_core::event::ServerStatus;
use ide_core::{CancellationToken, IdeEvent, LanguageId, ServerId, SharedSink, TaskId};
use ide_jsonrpc::Peer;
use ide_language::LanguageServerConfig;
use lsp_types as lsp;
use parking_lot::{Mutex, RwLock};
use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{Notify, mpsc, watch};

/// An instance that stayed up this long ran fine: earlier crashes no longer count.
const STABLE_UPTIME: Duration = Duration::from_secs(180);
const MAX_RESTARTS: usize = 3;
const STDERR_LINES: usize = 50;
/// Diagnostics a server publishes for a transiently opened file, or one that moved to another
/// instance, shortly after its `didClose` (analysis that was already running) are dropped too.
const TRANSIENT_GRACE: Duration = Duration::from_secs(3);

/// A live, initialized instance.
#[derive(Clone)]
pub struct Running {
    pub generation: u64,
    pub peer: Peer,
    pub caps: Arc<RwLock<ServerCaps>>,
    /// `serverInfo.version`; `None` when the server gives none, or not a semantic one.
    pub version: Option<semver::Version>,
    /// `workspace/didChangeWatchedFiles` registrations.
    pub watchers: Arc<RwLock<crate::file_watch::FileWatchers>>,
    /// The registrations by document selector of a `dynamic-documents` server.
    pub documents: Arc<RwLock<crate::doc_selectors::DocumentSelectors>>,
    /// Roslyn projects opened after startup or started with missing references.
    pub opened_projects: Arc<Mutex<std::collections::BTreeSet<PathBuf>>>,
    /// Whether Roslyn has workspace solutions/projects (`.sln`/`.slnx`/`.csproj`/`.vbproj`)
    /// under its root, detected off the async runtime at startup or when projects are created.
    pub workspace_projects: Arc<std::sync::atomic::AtomicBool>,
    /// Whether Roslyn has reported `workspace/projectInitializationComplete` for this run.
    /// Until it arrives (and while Roslyn is actively reporting `$/progress`), passive background
    /// queries and usage probes avoid contending with solution load.
    pub roslyn_projects_loaded: Arc<std::sync::atomic::AtomicBool>,
}

impl Running {
    pub(crate) fn opens_document(&self, language: &ide_core::LanguageId, path: &Path) -> bool {
        self.caps.read().open_close || self.documents.read().opens(language.as_str(), path)
    }
}

pub enum Conn {
    Idle,
    Starting,
    Ready(Running),
    Stopping,
    /// Binary not found; restart re-checks.
    Missing,
    /// Gave up (spawn failure or repeated crashes); restart re-checks.
    Failed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Phase {
    Starting,
    Ready,
    Down,
}

pub(crate) struct State {
    nested_java_builds: Vec<PathBuf>,
    generation: u64,
    conn: Conn,
    restarting: bool,
    request_progress: HashMap<TaskId, RequestProgressState>,
    events: VecDeque<IdeEvent>,
    publishing: bool,
}

pub(crate) const REQUEST_PROGRESS_PREFIX: &str = "openidea/request/";
pub(crate) const PARTIAL_RESULT_PREFIX: &str = "openidea/partial/";

static NEXT_PARTIAL_TOKEN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

/// Active LSP 3.17 `partialResultToken` stream; unregisters its token on drop.
pub(crate) struct PartialResultStream<'a> {
    server: &'a Server,
    token: String,
    rx: mpsc::UnboundedReceiver<serde_json::Value>,
}

impl PartialResultStream<'_> {
    pub(crate) fn token(&self) -> &str {
        &self.token
    }

    pub(crate) async fn recv(&mut self) -> Option<serde_json::Value> {
        self.rx.recv().await
    }

    pub(crate) fn try_recv(&mut self) -> Option<serde_json::Value> {
        self.rx.try_recv().ok()
    }
}

impl Drop for PartialResultStream<'_> {
    fn drop(&mut self) {
        self.server.partial_results.lock().remove(&self.token);
    }
}

struct RequestProgressState {
    title: Option<String>,
    message: Option<String>,
    fraction: Option<f32>,
    _cancel: ide_core::task::CancelHandle,
}

impl RequestProgressState {
    fn event(&self, id: TaskId, done: bool) -> Option<IdeEvent> {
        Some(IdeEvent::Task {
            id,
            title: self.title.clone()?,
            message: self.message.clone(),
            fraction: self.fraction,
            done,
            cancellable: !done,
        })
    }
}

/// Progress provided to an LSP request. Dropping the request always retires its token.
pub(crate) struct RequestProgress<'a> {
    id: TaskId,
    server: &'a Server,
    sink: &'a SharedSink,
    pub(crate) cancel: CancellationToken,
}

impl RequestProgress<'_> {
    pub(crate) fn wire_token(&self) -> String {
        format!("{REQUEST_PROGRESS_PREFIX}{}", self.id.0)
    }
}

impl Drop for RequestProgress<'_> {
    fn drop(&mut self) {
        let mut st = self.server.state.lock();
        if let Some(progress) = st.request_progress.remove(&self.id) {
            st.events.extend(progress.event(self.id, true));
        }
        drop(st);
        self.server.publish(self.sink);
    }
}

/// A file opened on the server by the client itself (not by the user) for the
/// duration of a request, e.g. to widen a references search.
struct Transient {
    /// Requests holding the file open.
    holders: usize,
    generation: u64,
    /// The user opened the file meanwhile: its `didOpen` replaced ours.
    taken: bool,
    closed_at: Option<Instant>,
    diagnostics: Option<watch::Sender<Vec<lsp::Diagnostic>>>,
}

pub struct Progress {
    pub task: TaskId,
    pub title: String,
    pub message: Option<String>,
    /// Set while the server accepts `window/workDoneProgress/cancel` for it.
    pub cancel: Option<ide_core::task::CancelHandle>,
    /// When the server last reported on this token; a task that stops reporting is stuck.
    pub last: tokio::time::Instant,
    /// Last percentage, so a stalled task does not lose its bar.
    pub fraction: Option<f32>,
    /// Marked after the stale window of silence. The task stays visible, but no longer
    /// counts as busy: the work may resume and finish in the same task.
    pub stalled: bool,
}

impl Progress {
    /// Nothing came for `stale` and the task is not already marked: the work behind it is
    /// blocked on something that never answers (an HTTP read with no response header, Maven
    /// waiting for a repository). Its task must not hold the IDE while that lasts.
    pub fn silent(&self, stale: Duration) -> bool {
        !self.stalled && tokio::time::Instant::now() >= self.last + stale
    }
}

pub struct Server {
    pub id: ServerId,
    pub name: String,
    pub root: PathBuf,
    /// The Maven workspace folders of a shared java-analyzer route. An ordinary
    /// analyzer at the same root has no override.
    pub(crate) java_workspace_folders: Option<Vec<PathBuf>>,
    /// Configuration from the language definition.
    pub config: LanguageServerConfig,
    /// `config` with the settings hook applied, as the current instance was launched.
    effective: Mutex<Option<LanguageServerConfig>>,
    /// BCP 47 locale sent in `initialize` for the current (or last) instance.
    effective_locale: Mutex<Option<String>>,
    pub resolved_binary: RwLock<Option<PathBuf>>,
    languages: Mutex<Vec<LanguageId>>,
    state: Mutex<State>,
    /// The instance being initialized, from `initialized` until ready: registrations
    /// sent right after `initialized` must not be lost.
    initializing: Mutex<Option<Running>>,
    /// Fired when the instance being started is abandoned (stop / restart while starting).
    start_cancel: Mutex<CancellationToken>,
    phase: watch::Sender<Phase>,
    status: Mutex<(ServerStatus, Option<String>)>,
    /// Consecutive crashes of short-lived instances.
    crashes: Mutex<usize>,
    /// When the current instance became ready: only time spent running counts as uptime,
    /// not the time spent starting (an `initialize` that hangs for minutes is not a stable run).
    started: Mutex<Option<Instant>>,
    /// Why the current instance's `initialize` failed, for the crash report.
    start_error: Mutex<Option<(u64, String)>>,
    /// The instance whose outbound write made no progress, so it stopped reading stdin.
    stopped_reading: Mutex<Option<u64>>,
    stderr: Mutex<VecDeque<String>>,
    /// The instance whose JetBrains preview build reported, while running, that its license
    /// ran out: it stops serving after a short grace period, and only an update helps.
    expired_while_running: Mutex<Option<u64>>,
    pub progress: Mutex<HashMap<String, Progress>>,
    /// Active LSP 3.17 `partialResultToken` channels keyed by token string.
    partial_results: Mutex<HashMap<String, mpsc::UnboundedSender<serde_json::Value>>>,
    /// What the editor shows per path: the pushed and the pulled diagnostics together.
    diagnostics: Mutex<HashMap<PathBuf, Vec<lsp::Diagnostic>>>,
    /// `publishDiagnostics` per path.
    pushed: Mutex<HashMap<PathBuf, Vec<lsp::Diagnostic>>>,
    /// `textDocument/diagnostic` reports per path, and the latest pull asked for each.
    pulled: Mutex<HashMap<PathBuf, Pulled>>,
    /// Latest pull-diagnostics request per file; a newer pull or close cancels the previous one.
    pulls: Mutex<HashMap<PathBuf, (u64, CancellationToken)>>,
    /// Latest `publishDiagnostics` sequence per file so async sanitization cannot publish stale data.
    publish_seq: Mutex<HashMap<PathBuf, u64>>,
    /// The latest edit that asked for the other open files to be pulled once typing pauses.
    pub(crate) dependents_pull: std::sync::atomic::AtomicU64,
    /// Per path, the pull whose request is waiting for an answer.
    pub(crate) pulling: Mutex<HashMap<PathBuf, u64>>,
    /// Open files to pull again once the answer they are waiting for arrives.
    pub(crate) pull_after: Mutex<HashMap<PathBuf, ide_core::DocId>>,
    /// When diagnostics were last published per path (empty lists included).
    published: Mutex<HashMap<PathBuf, Instant>>,
    /// Woken on every `publishDiagnostics` (Inspect Code waits on it).
    pub published_notify: Notify,
    /// Woken when an empty answer stops being suspect (see [`Server::indexing`]).
    idle_notify: Notify,
    /// `experimental/serverStatus` (rust-analyzer): `None` until the server sends
    /// one, then whether it is still loading the project.
    loading: Mutex<Option<bool>>,
    /// Woken whenever a `$/progress` task ends or the server's loading state changes.
    phase_notify: Notify,
    transient: Mutex<HashMap<PathBuf, Transient>>,
    pub(crate) usage: Mutex<crate::idle::Usage>,
    pub java_build_lock: Arc<tokio::sync::Mutex<()>>,
    /// Classpath folders still missing after a full build (a module without output), so a
    /// launch rebuilds for a missing output folder only once.
    pub java_absent_outputs: Mutex<std::collections::HashSet<PathBuf>>,
    /// JDT retirement waits for launch and initialization cleanup, even before `Ready`.
    pub startup_lock: Arc<tokio::sync::Mutex<()>>,
    pub java_autobuild_suspended: std::sync::atomic::AtomicBool,
    pub java_coordinated_autobuild_suspended: std::sync::atomic::AtomicBool,
    pub external_project: tokio::sync::Mutex<crate::external_project::State>,
    pub external_diagnostics: std::sync::atomic::AtomicBool,
    pub external_refresh_queued: std::sync::atomic::AtomicBool,
    /// The instance whose just registered external project is loading, until an open file's
    /// diagnostics arrive (0: none).
    pub external_loading: std::sync::atomic::AtomicU64,
    /// jdtls sent `ServiceReady` on this instance: the project is imported.
    java_ready: std::sync::atomic::AtomicBool,
    /// kotlin-lsp's project import as the current instance last reported it.
    pub(crate) import_state: watch::Sender<Option<crate::kotlin_lsp::ImportState>>,
    pub(crate) import_cause: Mutex<crate::kotlin_lsp::ImportCause>,
    /// Test-only: delay this generation's notifications until the gate opens.
    notify_hold: Mutex<Option<(u64, Arc<NotificationHold>)>>,
    /// Cancels the previous Java diagnostics refresh when a newer one starts.
    java_diagnostics_refresh: Mutex<CancellationToken>,
}

/// Holds [`ClientHandler`] notification handling for one generation until the test opens it.
#[doc(hidden)]
pub struct NotificationHold {
    entered: std::sync::atomic::AtomicBool,
    open: std::sync::atomic::AtomicBool,
    handled: std::sync::atomic::AtomicUsize,
}

impl NotificationHold {
    fn new() -> Self {
        Self {
            entered: std::sync::atomic::AtomicBool::new(false),
            open: std::sync::atomic::AtomicBool::new(false),
            handled: std::sync::atomic::AtomicUsize::new(0),
        }
    }

    fn hold(&self) {
        self.entered.store(true, std::sync::atomic::Ordering::SeqCst);
        let deadline = Instant::now() + Duration::from_secs(30);
        while !self.open.load(std::sync::atomic::Ordering::SeqCst) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(1));
        }
    }

    /// Whether a notification of the held generation has reached the handler.
    pub fn entered(&self) -> bool {
        self.entered.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// Lets delayed notifications of the held generation run.
    pub fn open(&self) {
        self.open.store(true, std::sync::atomic::Ordering::SeqCst);
    }

    /// Notifications of the held generation that finished handling.
    pub fn handled(&self) -> usize {
        self.handled.load(std::sync::atomic::Ordering::SeqCst)
    }

    fn mark_handled(&self) {
        self.handled.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    }
}

impl Server {
    pub fn new(config: LanguageServerConfig, root: PathBuf, language: LanguageId) -> Self {
        Self {
            id: ServerId::next(),
            name: config.name.clone(),
            root,
            java_workspace_folders: None,
            config,
            effective: Mutex::new(None),
            effective_locale: Mutex::new(None),
            resolved_binary: RwLock::new(None),
            languages: Mutex::new(vec![language]),
            state: Mutex::new(State {
                nested_java_builds: Vec::new(),
                generation: 0,
                conn: Conn::Idle,
                restarting: false,
                request_progress: HashMap::new(),
                events: VecDeque::new(),
                publishing: false,
            }),
            initializing: Mutex::new(None),
            start_cancel: Mutex::new(CancellationToken::new()),
            phase: watch::channel(Phase::Down).0,
            status: Mutex::new((ServerStatus::Stopped, None)),
            crashes: Mutex::new(0),
            started: Mutex::new(None),
            start_error: Mutex::new(None),
            stopped_reading: Mutex::new(None),
            stderr: Mutex::new(VecDeque::new()),
            expired_while_running: Mutex::new(None),
            progress: Mutex::new(HashMap::new()),
            partial_results: Mutex::new(HashMap::new()),
            diagnostics: Mutex::new(HashMap::new()),
            pushed: Mutex::new(HashMap::new()),
            pulled: Mutex::new(HashMap::new()),
            pulls: Mutex::new(HashMap::new()),
            publish_seq: Mutex::new(HashMap::new()),
            dependents_pull: std::sync::atomic::AtomicU64::new(0),
            pulling: Mutex::new(HashMap::new()),
            pull_after: Mutex::new(HashMap::new()),
            published: Mutex::new(HashMap::new()),
            published_notify: Notify::new(),
            idle_notify: Notify::new(),
            loading: Mutex::new(None),
            phase_notify: Notify::new(),
            transient: Mutex::new(HashMap::new()),
            usage: Mutex::default(),
            java_build_lock: Arc::new(tokio::sync::Mutex::new(())),
            java_absent_outputs: Mutex::new(Default::default()),
            startup_lock: Arc::new(tokio::sync::Mutex::new(())),
            java_autobuild_suspended: std::sync::atomic::AtomicBool::new(false),
            java_coordinated_autobuild_suspended: std::sync::atomic::AtomicBool::new(false),
            external_project: tokio::sync::Mutex::new(Default::default()),
            external_diagnostics: std::sync::atomic::AtomicBool::new(false),
            external_refresh_queued: std::sync::atomic::AtomicBool::new(false),
            external_loading: std::sync::atomic::AtomicU64::new(0),
            java_ready: std::sync::atomic::AtomicBool::new(false),
            import_state: watch::channel(None).0,
            import_cause: Mutex::default(),
            notify_hold: Mutex::new(None),
            java_diagnostics_refresh: Mutex::new(CancellationToken::new()),
        }
    }

    /// Starts a new Java diagnostics refresh and cancels the one still running.
    pub(crate) fn replace_java_diagnostics_refresh(&self) -> CancellationToken {
        let next = CancellationToken::new();
        let mut current = self.java_diagnostics_refresh.lock();
        current.cancel();
        *current = next.clone();
        next
    }

    /// Generation of the current (or last) instance.
    pub fn generation(&self) -> u64 {
        self.state.lock().generation
    }

    /// Registers a unique LSP 3.17 `partialResultToken` stream on this server.
    pub(crate) fn begin_partial_results(&self) -> PartialResultStream<'_> {
        let id = NEXT_PARTIAL_TOKEN.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let token = format!("{PARTIAL_RESULT_PREFIX}{id}");
        let (tx, rx) = mpsc::unbounded_channel();
        self.partial_results.lock().insert(token.clone(), tx);
        PartialResultStream { server: self, token, rx }
    }

    /// Delivers an LSP 3.17 `$/progress` partial result payload to its active request.
    pub(crate) fn deliver_partial_result(&self, token: &str, value: serde_json::Value) {
        if let Some(tx) = self.partial_results.lock().get(token) {
            let _ = tx.send(value);
        }
    }

    /// Delay notifications of the current generation until [`NotificationHold::open`].
    #[doc(hidden)]
    pub fn hold_notifications(&self) -> Arc<NotificationHold> {
        let hold = Arc::new(NotificationHold::new());
        *self.notify_hold.lock() = Some((self.generation(), hold.clone()));
        hold
    }

    pub(crate) fn wait_if_notifications_held(&self, generation: u64) {
        let hold = self.notify_hold.lock().clone();
        if let Some((held, hold)) = hold
            && held == generation
        {
            hold.hold();
        }
    }

    pub(crate) fn mark_notification_handled(&self, generation: u64) {
        let hold = self.notify_hold.lock().clone();
        if let Some((held, hold)) = hold
            && held == generation
        {
            hold.mark_handled();
        }
    }

    /// Configuration of the current (or last) instance; the base config before the first launch.
    pub fn effective_config(&self) -> LanguageServerConfig {
        let mut config = self.instance_config();
        if self.java_autobuild_suspended.load(std::sync::atomic::Ordering::SeqCst)
            || self.java_coordinated_autobuild_suspended.load(std::sync::atomic::Ordering::SeqCst)
        {
            let mut settings = crate::handler::all_settings(&config);
            settings["java"]["autobuild"]["enabled"] = serde_json::json!(false);
            config.settings = Some(settings);
        }
        config
    }

    /// Settings used to launch the instance, before temporary builder suspension.
    pub fn instance_config(&self) -> LanguageServerConfig {
        self.effective.lock().clone().unwrap_or_else(|| self.config.clone())
    }

    /// The configured server's display name for the current (or last) instance.
    pub fn display_name(&self) -> Option<String> {
        self.effective.lock().as_ref().and_then(|c| c.display_name.clone())
    }

    pub(crate) fn set_nested_java_builds(&self, generation: u64, builds: Vec<PathBuf>) {
        let mut st = self.state.lock();
        if st.generation == generation && matches!(st.conn, Conn::Starting) {
            st.nested_java_builds = builds;
        }
    }

    pub(crate) fn nested_java_builds(&self) -> Vec<PathBuf> {
        self.state.lock().nested_java_builds.clone()
    }

    pub fn set_effective_config(&self, generation: u64, config: LanguageServerConfig) {
        let st = self.state.lock();
        if st.generation == generation && matches!(st.conn, Conn::Starting | Conn::Ready(_)) {
            *self.effective.lock() = Some(config);
        }
    }

    pub fn effective_locale(&self) -> Option<String> {
        self.effective_locale.lock().clone()
    }

    pub fn set_effective_locale(&self, generation: u64, locale: String) {
        let st = self.state.lock();
        if st.generation == generation && matches!(st.conn, Conn::Starting | Conn::Ready(_)) {
            *self.effective_locale.lock() = Some(locale);
        }
    }

    pub fn set_resolved_binary(&self, generation: u64, binary: Option<PathBuf>) -> bool {
        let st = self.state.lock();
        if st.generation != generation || !matches!(st.conn, Conn::Starting) {
            return false;
        }
        *self.resolved_binary.write() = binary;
        true
    }

    /// Whether `language` was new to this instance.
    pub fn add_language(&self, language: &LanguageId) -> bool {
        let mut langs = self.languages.lock();
        if langs.contains(language) {
            return false;
        }
        langs.push(language.clone());
        true
    }

    /// Reports the current status again while the server runs, so the UI's list of the
    /// languages it serves (`LspManager::servers`) catches up with one it was given since.
    pub fn announce_languages(&self, sink: &SharedSink) {
        let (status, message) = self.status.lock().clone();
        if !matches!(status, ServerStatus::Starting | ServerStatus::Ready | ServerStatus::Busy) {
            return;
        }
        let event = IdeEvent::LanguageServer {
            server: self.id,
            name: self.name.clone(),
            label: self.display_name(),
            status,
            message,
        };
        self.emit(sink, event);
    }

    pub fn languages(&self) -> Vec<LanguageId> {
        self.languages.lock().clone()
    }

    // ---- instance state machine ----

    /// Idle → Starting; returns the new generation.
    pub fn begin_start(&self) -> Option<u64> {
        let mut st = self.state.lock();
        if !matches!(st.conn, Conn::Idle) {
            return None;
        }
        st.generation += 1;
        st.conn = Conn::Starting;
        st.restarting = false;
        *self.start_cancel.lock() = CancellationToken::new();
        *self.started.lock() = None;
        *self.start_error.lock() = None;
        self.end_idle_stop(&mut st);
        self.usage.lock().last = Instant::now();
        // A crash report quotes only this instance's output, not its predecessors'.
        self.stderr.lock().clear();
        self.import_state.send_replace(None);
        self.phase.send_replace(Phase::Starting);
        Some(st.generation)
    }

    /// Publishes instance `generation`'s import state unless a newer start replaced it; checked
    /// under the state lock so it cannot land after [`Self::begin_start`]'s reset.
    pub(crate) fn set_import_state(&self, generation: u64, state: crate::kotlin_lsp::ImportState) {
        let st = self.state.lock();
        if st.generation == generation {
            self.import_state.send_replace(Some(state));
        }
    }

    /// Starting → Missing/Failed, publishing the status the failed start reports
    /// before waiters wake: a request that wakes on `Phase::Down` reads the status
    /// to say why it has no server, and must not still see `Starting`.
    pub fn fail_start(
        &self,
        generation: u64,
        conn: Conn,
        sink: &SharedSink,
        status: ServerStatus,
        message: Option<String>,
    ) -> bool {
        let mut st = self.state.lock();
        if st.generation != generation || !matches!(st.conn, Conn::Starting) {
            return false;
        }
        st.conn = conn;
        self.queue_status(&mut st, status, message);
        self.phase.send_replace(Phase::Down);
        drop(st);
        self.publish(sink);
        true
    }

    /// Starting → Ready. False when the start was superseded or cancelled.
    pub fn mark_ready(&self, generation: u64, run: Running) -> bool {
        let mut st = self.state.lock();
        if st.generation != generation || !matches!(st.conn, Conn::Starting) {
            return false;
        }
        st.conn = Conn::Ready(run);
        *self.initializing.lock() = None;
        *self.started.lock() = Some(Instant::now());
        true
    }

    /// Records why instance `generation` failed to initialize, so its crash report says so.
    pub fn set_start_error(&self, generation: u64, reason: String) {
        *self.start_error.lock() = Some((generation, reason));
    }

    /// Records that instance `generation` stopped reading its input.
    pub fn set_stopped_reading(&self, generation: u64) {
        *self.stopped_reading.lock() = Some(generation);
    }

    /// Wakes requests waiting for the instance (after status and documents are in place).
    pub fn announce_ready(&self, generation: u64) {
        let st = self.state.lock();
        if st.generation == generation && matches!(st.conn, Conn::Ready(_)) {
            self.phase.send_replace(Phase::Ready);
        }
    }

    pub fn running(&self) -> Option<Running> {
        match &self.state.lock().conn {
            Conn::Ready(r) => Some(r.clone()),
            _ => None,
        }
    }

    pub fn is_starting(&self) -> bool {
        matches!(self.state.lock().conn, Conn::Starting)
    }

    /// The server will not run until something changes: its binary is missing, its
    /// configuration can't launch it, or it crashed too often (or its build expired).
    /// Servers that crashed and are about to restart are not given up on.
    pub fn gave_up(&self) -> bool {
        matches!(self.state.lock().conn, Conn::Missing | Conn::Failed)
    }

    /// The instance told `initialized`, ready or not.
    pub fn instance(&self) -> Option<Running> {
        self.running().or_else(|| self.initializing.lock().clone())
    }

    /// Generation `generation` once it was told `initialized`, ready or not.
    pub fn initialized_gen(&self, generation: u64) -> Option<Running> {
        self.instance().filter(|r| r.generation == generation)
    }

    pub fn set_initializing(&self, run: Running) -> bool {
        let st = self.state.lock();
        if st.generation != run.generation || !matches!(st.conn, Conn::Starting) {
            return false;
        }
        *self.initializing.lock() = Some(run);
        true
    }

    /// The running instance if it is still generation `generation`.
    pub fn running_gen(&self, generation: u64) -> Option<Running> {
        self.running().filter(|r| r.generation == generation)
    }

    /// Publish a result while the generation that produced it is still running.
    pub(crate) fn with_running_generation<T>(&self, generation: u64, publish: impl FnOnce() -> T) -> Option<T> {
        let st = self.state.lock();
        (st.generation == generation && matches!(st.conn, Conn::Ready(_))).then(publish)
    }

    /// Run `apply` while `generation` is still starting or running. The state lock is held
    /// for the call: `apply` may take progress, loading, or diagnostics locks, but must not
    /// take `state` or `docs`, and must not publish.
    pub(crate) fn with_live_generation<T>(&self, generation: u64, apply: impl FnOnce(&mut State) -> T) -> Option<T> {
        let mut st = self.state.lock();
        if st.generation != generation || !matches!(st.conn, Conn::Starting | Conn::Ready(_)) {
            return None;
        }
        Some(apply(&mut st))
    }

    /// Instance `generation` is starting or running: not stopped, crashed or replaced.
    /// Work it reports before it is ready (a Gradle import answers `initialize` late) still counts.
    pub fn is_live(&self, generation: u64) -> bool {
        let st = self.state.lock();
        st.generation == generation && matches!(st.conn, Conn::Starting | Conn::Ready(_))
    }

    /// Waits through startup or a planned restart; returns the instance once ready.
    pub async fn wait_ready(&self, timeout: Duration) -> Option<Running> {
        let mut rx = self.phase.subscribe();
        tokio::time::timeout(timeout, async {
            loop {
                {
                    let st = self.state.lock();
                    // Read both under the writer's lock: a restart can begin just after a wakeup.
                    if *rx.borrow_and_update() != Phase::Starting {
                        return match &st.conn {
                            Conn::Ready(run) => Some(run.clone()),
                            _ => None,
                        };
                    }
                }
                if rx.changed().await.is_err() {
                    return None;
                }
            }
        })
        .await
        .ok()
        .flatten()
    }

    /// Whether a start or a planned restart is under way, which [`Server::wait_ready`] waits for.
    pub fn is_coming_up(&self) -> bool {
        *self.phase.borrow() == Phase::Starting
    }

    /// Ready → Stopping, returning the instance to shut down. An in-flight
    /// start is abandoned instead.
    pub fn begin_stop(&self, sink: &SharedSink, final_stop: bool) -> Option<Running> {
        let mut st = self.state.lock();
        if final_stop {
            st.restarting = false;
        }
        match std::mem::replace(&mut st.conn, Conn::Idle) {
            Conn::Ready(run) => {
                st.conn = Conn::Stopping;
                st.restarting = !final_stop;
                self.phase.send_replace(if st.restarting { Phase::Starting } else { Phase::Down });
                Some(run)
            }
            Conn::Starting => {
                st.generation += 1; // invalidates the in-flight start
                self.start_cancel.lock().cancel();
                self.queue_cleanup(&mut st);
                self.queue_status(&mut st, ServerStatus::Stopped, None);
                st.restarting = !final_stop;
                self.phase.send_replace(if st.restarting { Phase::Starting } else { Phase::Down });
                drop(st);
                self.publish(sink);
                None
            }
            other => {
                st.conn = other;
                if final_stop {
                    self.end_idle_stop(&mut st);
                    self.queue_status(&mut st, ServerStatus::Stopped, None);
                    self.phase.send_replace(Phase::Down);
                }
                drop(st);
                self.publish(sink);
                None
            }
        }
    }

    /// Cancelled when the current start is abandoned.
    pub fn start_token(&self) -> CancellationToken {
        self.start_cancel.lock().clone()
    }

    pub fn end_stop(&self, generation: u64, sink: &SharedSink) {
        let mut st = self.state.lock();
        if st.generation != generation || !matches!(st.conn, Conn::Stopping) {
            return;
        }
        self.queue_cleanup(&mut st);
        let idle = self.usage.lock().stopped.then(|| crate::idle::STOPPED.to_owned());
        self.queue_status(&mut st, ServerStatus::Stopped, idle);
        st.conn = Conn::Idle;
        self.phase.send_replace(if st.restarting { Phase::Starting } else { Phase::Down });
        drop(st);
        self.publish(sink);
    }

    /// Retires a crashed instance before another generation can start. Intentional
    /// closes belong to `end_stop`; a late supervisor must not clear its successor.
    pub fn on_closed(&self, generation: u64, sink: &SharedSink, code: Option<i32>) -> Option<Option<Duration>> {
        let mut st = self.state.lock();
        if st.generation != generation || !matches!(st.conn, Conn::Ready(_) | Conn::Starting) {
            return None;
        }
        let tail = self.stderr_tail(5);
        let cfg = self.effective_config();
        let start_error = self.start_error.lock().take().filter(|(g, _)| *g == generation).map(|(_, r)| r);
        let stopped_reading = self.stopped_reading.lock().take().is_some_and(|g| g == generation);
        let mut message = match (&start_error, stopped_reading, code, &cfg.connect) {
            (Some(reason), _, _, _) => format!("{} failed to start: {reason}", self.name),
            (None, true, _, _) => format!("{} stopped reading its input", self.name),
            (None, false, Some(c), _) => format!("{} exited with code {c}", self.name),
            (None, false, None, Some(addr)) => format!("{}: the connection to the server ({addr}) closed", self.name),
            (None, false, None, None) => format!("{} terminated unexpectedly", self.name),
        };
        if !tail.is_empty() {
            message.push_str(":\n");
            message.push_str(&tail);
        }
        // Starting the same build again can't help: only an update can.
        let expired = self.reported_expired_build();
        let delay = if expired { None } else { self.record_crash() };
        message.push_str(if expired {
            "\nThis build has expired; update it to start it again."
        } else if delay.is_some() {
            "\nRestarting…"
        } else {
            "\nCrashed repeatedly; restart it manually."
        });
        self.queue_cleanup(&mut st);
        self.queue_status(&mut st, ServerStatus::Crashed, Some(message));
        st.conn = if delay.is_some() { Conn::Idle } else { Conn::Failed };
        self.phase.send_replace(Phase::Down);
        drop(st);
        self.publish(sink);
        Some(delay)
    }

    pub fn is_idle_gen(&self, generation: u64) -> bool {
        let st = self.state.lock();
        st.generation == generation && matches!(st.conn, Conn::Idle)
    }

    /// Records a crash; returns the backoff before restarting, or `None` once
    /// [`MAX_RESTARTS`] instances in a row died before running [`STABLE_UPTIME`]
    /// (a server that crashes on every start, however slowly, is not restarted forever).
    /// An instance that never became ready has run for no time at all.
    pub fn record_crash(&self) -> Option<Duration> {
        let uptime = self.started.lock().map(|t| t.elapsed()).unwrap_or_default();
        let mut crashes = self.crashes.lock();
        if uptime >= STABLE_UPTIME {
            *crashes = 0;
        }
        *crashes += 1;
        let n = *crashes;
        (n <= MAX_RESTARTS).then(|| Duration::from_millis(500) * (1 << (n - 1)) as u32)
    }

    pub fn reset_for_restart(&self) {
        let mut st = self.state.lock();
        *self.crashes.lock() = 0;
        if matches!(st.conn, Conn::Missing | Conn::Failed) {
            st.conn = Conn::Idle;
        }
    }

    // ---- status ----

    pub fn status(&self) -> ServerStatus {
        self.status.lock().0
    }

    /// Whether the last start failed: the server is missing, misconfigured or crashed, also once
    /// it was stopped after giving up.
    pub fn cannot_start(&self) -> bool {
        self.gave_up()
            || matches!(self.status(), ServerStatus::Missing | ServerStatus::Misconfigured | ServerStatus::Crashed)
    }

    pub fn status_message(&self) -> Option<String> {
        self.status.lock().1.clone()
    }

    fn queue_status(&self, st: &mut State, status: ServerStatus, message: Option<String>) {
        let mut cur = self.status.lock();
        if cur.0 == status && cur.1 == message {
            return;
        }
        *cur = (status, message.clone());
        st.events.push_back(IdeEvent::LanguageServer {
            server: self.id,
            name: self.name.clone(),
            label: self.display_name(),
            status,
            message,
        });
    }

    fn queue_cleanup(&self, st: &mut State) {
        *self.initializing.lock() = None;
        self.partial_results.lock().clear();
        for (id, progress) in st.request_progress.drain() {
            st.events.extend(progress.event(id, true));
        }
        for (id, title) in self.take_progress() {
            st.events.push_back(IdeEvent::Task {
                id,
                title,
                message: None,
                fraction: None,
                done: true,
                cancellable: false,
            });
        }
        self.progress_ended();
        // What an idle server said about files nobody opened (a `tsconfig.json`) still holds.
        if !self.usage.lock().stopped {
            self.queue_diagnostics_cleared(st, self.take_diagnostic_paths());
        }
    }

    fn queue_diagnostics_cleared(&self, st: &mut State, paths: Vec<PathBuf>) {
        for path in paths {
            st.events.push_back(IdeEvent::Diagnostics {
                path: path.into(),
                source: self.name.clone(),
                items: Vec::new(),
            });
        }
    }

    /// Starting again or stopping for good: the diagnostics an idle stop kept go.
    fn end_idle_stop(&self, st: &mut State) {
        if std::mem::take(&mut self.usage.lock().stopped) {
            self.queue_diagnostics_cleared(st, self.take_diagnostic_paths());
        }
    }

    /// Drops the diagnostics an idle stop kept for files that changed since.
    pub(crate) fn idle_files_changed<'a>(&self, sink: &SharedSink, paths: impl Iterator<Item = &'a PathBuf>) {
        if !self.usage.lock().stopped {
            return;
        }
        let mut st = self.state.lock();
        let gone: Vec<PathBuf> = {
            let mut shown = self.diagnostics.lock();
            paths.filter(|p| shown.remove(*p).is_some()).cloned().collect()
        };
        self.queue_diagnostics_cleared(&mut st, gone);
        drop(st);
        self.publish(sink);
    }

    /// Whether a request or a task of the server reports progress; a stalled one doesn't count.
    pub(crate) fn reports_progress(&self) -> bool {
        !self.state.lock().request_progress.is_empty() || self.progress.lock().values().any(|p| !p.stalled)
    }

    pub(crate) fn track_request_progress<'a>(
        &'a self,
        generation: u64,
        sink: &'a SharedSink,
        parent_cancel: Option<&CancellationToken>,
    ) -> RequestProgress<'a> {
        let id = TaskId::next();
        let cancel = parent_cancel.map(CancellationToken::child_token).unwrap_or_default();
        let mut st = self.state.lock();
        if st.generation == generation && matches!(st.conn, Conn::Ready(_)) {
            let token = cancel.clone();
            st.request_progress.insert(
                id,
                RequestProgressState {
                    title: None,
                    message: None,
                    fraction: None,
                    _cancel: ide_core::task::on_cancel(id, move || token.cancel()),
                },
            );
        }
        RequestProgress { id, server: self, sink, cancel }
    }

    pub(crate) fn request_progress(&self, sink: &SharedSink, id: TaskId, update: lsp::WorkDoneProgress) {
        let mut st = self.state.lock();
        let Some(progress) = st.request_progress.get_mut(&id) else { return };
        let fraction = |p: u32| p.min(100) as f32 / 100.0;
        let event = match update {
            lsp::WorkDoneProgress::Begin(begin) => {
                progress.title = Some(begin.title);
                progress.message = begin.message;
                progress.fraction = begin.percentage.map(fraction);
                progress.event(id, false)
            }
            lsp::WorkDoneProgress::Report(report) => {
                progress.message = report.message.or_else(|| progress.message.take());
                progress.fraction = report.percentage.map(fraction).or(progress.fraction);
                progress.event(id, false)
            }
            lsp::WorkDoneProgress::End(end) => {
                progress.message = end.message.or_else(|| progress.message.take());
                progress.fraction = Some(1.0);
                let event = progress.event(id, true);
                st.request_progress.remove(&id);
                event
            }
        };
        // Queue under the state lock so a reply or cancellation can't publish `done`
        // before a concurrent progress update and leave a stale row.
        st.events.extend(event);
        drop(st);
        self.publish(sink);
    }

    pub fn emit(&self, sink: &SharedSink, event: IdeEvent) {
        self.state.lock().events.push_back(event);
        self.publish(sink);
    }

    /// Whether the server is busy, using a progress map the caller already holds.
    pub(crate) fn busy_with_progress(&self, progress: &HashMap<String, Progress>) -> bool {
        progress.values().any(|p| !p.stalled) || *self.loading.lock() == Some(true)
    }

    pub(crate) fn queue_event(st: &mut State, event: IdeEvent) {
        st.events.push_back(event);
    }

    /// Queue Ready or Busy from work already observed, without publishing.
    pub(crate) fn queue_ready_or_busy(&self, st: &mut State, busy: bool) {
        if !matches!(st.conn, Conn::Ready(_)) {
            return;
        }
        let message = self.expired_message(st.generation);
        self.queue_status(st, if busy { ServerStatus::Busy } else { ServerStatus::Ready }, message);
    }

    /// One drainer preserves event order, including when a sink reenters
    /// the server. No state or manager lock is held across an external callback.
    pub(crate) fn publish(&self, sink: &SharedSink) {
        let mut st = self.state.lock();
        if st.publishing {
            return;
        }
        st.publishing = true;
        loop {
            let Some(event) = st.events.pop_front() else {
                st.publishing = false;
                return;
            };
            drop(st);
            sink.emit(event);
            st = self.state.lock();
        }
    }

    pub fn starting_status(&self, generation: u64, sink: &SharedSink) -> Option<CancellationToken> {
        let mut st = self.state.lock();
        if st.generation != generation || !matches!(st.conn, Conn::Starting) {
            return None;
        }
        self.queue_status(&mut st, ServerStatus::Starting, None);
        let cancel = self.start_cancel.lock().clone();
        drop(st);
        self.publish(sink);
        Some(cancel)
    }

    /// Ready ⇄ Busy depending on active `$/progress` tokens.
    pub fn refresh_busy_status(&self, sink: &SharedSink) {
        let mut st = self.state.lock();
        if !matches!(st.conn, Conn::Ready(_)) {
            return;
        }
        let busy = self.is_busy();
        let message = self.expired_message(st.generation);
        self.queue_status(&mut st, if busy { ServerStatus::Busy } else { ServerStatus::Ready }, message);
        drop(st);
        self.publish(sink);
    }

    /// A running JetBrains preview build (kotlin-lsp) said its license ran out: it keeps the
    /// process alive but stops serving once a short grace period ends, without crashing. Its
    /// status then says the build expired, which offers the update a crashed one gets.
    pub fn report_expired_while_running(&self, generation: u64, sink: &SharedSink) {
        let mut st = self.state.lock();
        if st.generation != generation || !matches!(st.conn, Conn::Ready(_)) {
            return;
        }
        if self.expired_while_running.lock().replace(generation) == Some(generation) {
            return;
        }
        let busy = self.is_busy();
        let message = self.expired_message(generation);
        self.queue_status(&mut st, if busy { ServerStatus::Busy } else { ServerStatus::Ready }, message);
        drop(st);
        self.publish(sink);
    }

    fn expired_message(&self, generation: u64) -> Option<String> {
        (*self.expired_while_running.lock() == Some(generation))
            .then(|| format!("This build of {} has expired and stops working soon; update it.", self.name))
    }

    /// Whether the server reports work in progress (indexing, analysis). A task marked
    /// stuck stays visible but no longer holds the server busy.
    pub fn is_busy(&self) -> bool {
        self.progress.lock().values().any(|p| !p.stalled) || *self.loading.lock() == Some(true)
    }

    /// Whether the server says it is still loading the project, so an empty
    /// answer may not be final. Only `serverStatus` tells: `$/progress` also
    /// covers background work (indexing, builds) during which answers are final.
    /// vtsls is the exception: until its semantic server has loaded the project
    /// (`Initializing '…'`, `Analyzing '…' and its dependencies`) its single-file
    /// syntax server answers instead.
    pub fn is_loading(&self) -> bool {
        *self.loading.lock() == Some(true)
            || (self.config.tsserver_project
                && self.progress.lock().values().any(|p| !p.stalled && is_tsserver_loading(&p.title)))
    }

    /// Records `experimental/serverStatus`: `quiescent` false while the project loads (also
    /// set while vtsls loads an external project, see `external_project`).
    pub fn set_loading(&self, sink: &SharedSink, loading: bool) {
        if self.loading.lock().replace(loading) == Some(loading) {
            return;
        }
        self.refresh_busy_status(sink);
        self.phase_ended();
    }

    /// [`Self::set_loading`] only while `generation` is still starting or running.
    pub(crate) fn set_loading_if_live(&self, generation: u64, sink: &SharedSink, loading: bool) {
        let changed = self.with_live_generation(generation, |st| {
            if self.loading.lock().replace(loading) == Some(loading) {
                return false;
            }
            let busy = self.is_busy();
            self.queue_ready_or_busy(st, busy);
            true
        });
        if changed == Some(true) {
            self.publish(sink);
            self.phase_ended();
        }
    }

    /// Whether Roslyn is actively loading workspace projects (`$/progress` before
    /// `workspace/projectInitializationComplete`), so passive background pulls, hints, lenses,
    /// semantic tokens, and usage probes should wait or fast-fallback.
    ///
    /// Gated on `is_busy()` so a server that never sends `projectInitializationComplete`
    /// unlocks automatically once progress finishes or goes stale (`PROGRESS_STALE`).
    pub(crate) fn roslyn_loading_workspace(&self, run: &Running) -> bool {
        self.name == crate::roslyn::NAME
            && run.workspace_projects.load(std::sync::atomic::Ordering::Acquire)
            && !run.roslyn_projects_loaded.load(std::sync::atomic::Ordering::Acquire)
            && self.is_busy()
    }

    /// Whether an empty search answer may only mean the server has not indexed the project
    /// yet. jdtls' searches wait for its index themselves, and the progress it reports once
    /// the project is imported is background work (builds, validation): only the import counts.
    pub fn indexing(&self) -> bool {
        if self.name == "jdtls" {
            return self.is_busy() && !self.java_ready.load(std::sync::atomic::Ordering::Acquire);
        }
        self.is_busy()
    }

    /// Whether an empty answer may only mean the server has not loaded the project yet. Its
    /// `serverStatus` decides when it sends one: its `$/progress` then also covers work that
    /// changes no answer (rust-analyzer's `cargo check`).
    pub fn is_unsettled(&self) -> bool {
        let reports_loading = self.loading.lock().is_some();
        self.is_loading() || (!reports_loading && self.indexing())
    }

    /// Records jdtls' `ServiceReady`.
    pub fn set_java_ready(&self) {
        self.java_ready.store(true, std::sync::atomic::Ordering::Release);
        self.phase_ended();
    }

    /// Whether jdtls instance `generation` imported the project (`ServiceReady`).
    pub fn java_ready(&self, generation: u64) -> bool {
        self.java_ready.load(std::sync::atomic::Ordering::Acquire) && self.running_gen(generation).is_some()
    }

    /// Waits for [`Server::java_ready`], however long the import takes; false once the instance is
    /// gone. [`Server::wait_indexed`] also returns while jdtls reports no work yet.
    pub async fn wait_java_ready(&self, generation: u64) -> bool {
        loop {
            let phase = self.phase_notify.notified();
            if self.java_ready(generation) {
                return true;
            }
            if self.running_gen(generation).is_none() {
                return false;
            }
            phase.await;
        }
    }

    /// Down, with nothing about to start it: stopped on request, missing, or given up on.
    /// Not a server that was never started, is restarting, or crashed and comes back.
    pub fn is_stopped(&self) -> bool {
        let st = self.state.lock();
        match &st.conn {
            Conn::Starting | Conn::Ready(_) => false,
            Conn::Stopping => !st.restarting,
            Conn::Idle => st.generation > 0 && !st.restarting && self.status() != ServerStatus::Crashed,
            Conn::Missing | Conn::Failed => true,
        }
    }

    /// Whether progress token `token` is still running on this instance.
    pub fn has_progress(&self, token: &str) -> bool {
        self.progress.lock().contains_key(token)
    }

    /// Whether token `token` has reported nothing for `stale`.
    pub fn progress_silent(&self, token: &str, stale: Duration) -> bool {
        self.progress.lock().get(token).is_some_and(|p| p.silent(stale))
    }

    /// Called after a `$/progress` task ended.
    pub fn progress_ended(&self) {
        self.phase_ended();
    }

    fn phase_ended(&self) {
        self.phase_notify.notify_waiters();
        if !self.indexing() {
            self.idle_notify.notify_waiters();
        }
    }

    /// Woken when the next loading phase ends.
    pub fn phase_notified(&self) -> tokio::sync::futures::Notified<'_> {
        self.phase_notify.notified()
    }

    /// Waits until [`Server::indexing`] ends; false on timeout or cancellation.
    pub async fn wait_indexed(&self, timeout: Duration, cancel: &CancellationToken) -> bool {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            let notified = self.idle_notify.notified();
            if !self.indexing() || self.running().is_none() {
                return !self.indexing();
            }
            tokio::select! {
                () = notified => {}
                () = tokio::time::sleep_until(deadline) => return !self.indexing(),
                () = cancel.cancelled() => return false,
            }
        }
    }

    /// Waits until no `$/progress` task is active, background work included (jdtls' builds,
    /// rust-analyzer's `cargo check`), unlike [`Server::wait_indexed`]; false on timeout or
    /// cancellation.
    pub async fn wait_idle(&self, timeout: Duration, cancel: &CancellationToken) -> bool {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            let notified = self.phase_notify.notified();
            if !self.is_busy() || self.running().is_none() {
                return !self.is_busy();
            }
            tokio::select! {
                () = notified => {}
                () = tokio::time::sleep_until(deadline) => return !self.is_busy(),
                () = cancel.cancelled() => return false,
            }
        }
    }

    /// Waits until [`Server::is_loading`] ends, with `settled` until [`Server::is_unsettled`]
    /// does, and until Roslyn has loaded the projects; false when it still lasts at `deadline`. A server that is down is not waited for.
    pub async fn wait_loaded(&self, settled: bool, deadline: tokio::time::Instant) -> bool {
        /// For phases that end without a notification (a stalled task).
        const POLL: Duration = Duration::from_secs(3);
        let waiting = || {
            let unsettled = if settled { self.is_unsettled() } else { self.is_loading() };
            unsettled || self.running().is_some_and(|run| self.roslyn_loading_workspace(&run))
        };
        loop {
            let notified = self.phase_notify.notified();
            if !waiting() || self.running().is_none() {
                return true;
            }
            let now = tokio::time::Instant::now();
            if now >= deadline {
                return false;
            }
            tokio::select! {
                () = notified => {}
                () = tokio::time::sleep_until(deadline.min(now + POLL)) => {}
            }
        }
    }

    // ---- transiently opened files ----

    /// Registers a holder of the transient file `path` on instance `generation`;
    /// true when the caller must send `didOpen` (first holder).
    pub fn hold_transient(&self, path: &Path, generation: u64) -> bool {
        let mut map = self.transient.lock();
        map.retain(|_, t| t.holders > 0 || t.closed_at.is_some_and(|c| c.elapsed() < TRANSIENT_GRACE));
        let t = map.entry(path.to_owned()).or_insert(Transient {
            holders: 0,
            generation,
            taken: false,
            closed_at: None,
            diagnostics: None,
        });
        // A late holder of a retired instance must not replace the current copy.
        if t.holders > 0 && generation < t.generation {
            return false;
        }
        if t.holders == 0 || t.generation != generation {
            *t = Transient { holders: 1, generation, taken: false, closed_at: None, diagnostics: None };
            return true;
        }
        t.holders += 1;
        false
    }

    /// Whether a request holds `path` open on some instance.
    pub fn holds_transient(&self, path: &Path) -> bool {
        self.transient.lock().get(path).is_some_and(|t| t.holders > 0)
    }

    /// Drops a holder of `path`; true when the caller must send `didClose`
    /// (last holder, same instance, and the user did not open the file meanwhile).
    pub fn release_transient(&self, path: &Path, generation: u64) -> bool {
        let mut map = self.transient.lock();
        let Some(t) = map.get_mut(path) else { return false };
        if t.generation != generation || t.holders == 0 {
            return false;
        }
        t.holders -= 1;
        if t.holders > 0 {
            return false;
        }
        t.diagnostics = None;
        let close = !t.taken && t.generation == generation;
        if close {
            t.closed_at = Some(Instant::now());
        } else {
            map.remove(path);
        }
        close
    }

    /// The user's `path` closes on instance `generation` because another instance serves it now.
    pub fn drop_late_diagnostics(&self, path: &Path, generation: u64) {
        let closed_at = Some(Instant::now());
        let closed = Transient { holders: 0, generation, taken: false, closed_at, diagnostics: None };
        self.transient.lock().insert(path.to_owned(), closed);
    }

    /// The user opens `path` on instance `generation`: true when a transient
    /// copy is open there and must be closed before the user's `didOpen`.
    pub fn take_transient(&self, path: &Path, generation: u64) -> bool {
        let mut map = self.transient.lock();
        let Some(t) = map.get_mut(path) else { return false };
        let open = t.holders > 0 && !t.taken && t.generation == generation;
        if t.holders > 0 {
            t.taken = true;
            t.diagnostics = None;
        } else {
            map.remove(path);
        }
        open
    }

    /// Whether diagnostics published for `path` belong to a transient copy
    /// and must not reach the Problems view.
    pub fn suppresses_diagnostics(&self, path: &Path) -> bool {
        self.transient
            .lock()
            .get(path)
            .is_some_and(|t| !t.taken && (t.holders > 0 || t.closed_at.is_some_and(|c| c.elapsed() < TRANSIENT_GRACE)))
    }

    pub(crate) fn watch_transient_diagnostics(&self, path: &Path) -> watch::Receiver<Vec<lsp::Diagnostic>> {
        let (sender, receiver) = watch::channel(Vec::new());
        if let Some(transient) = self.transient.lock().get_mut(path) {
            transient.diagnostics = Some(sender);
        }
        receiver
    }

    /// Delivers a snapshot report privately. Other transient files discard their reports.
    pub(crate) fn redirect_transient_diagnostics(
        &self,
        path: &Path,
        generation: u64,
        version: Option<i32>,
        items: &mut Vec<lsp::Diagnostic>,
    ) -> bool {
        let transients = self.transient.lock();
        let Some(t) = transients.get(path).filter(|t| !t.taken && t.generation == generation) else {
            return false;
        };
        if let Some(sender) = &t.diagnostics
            && version.is_none_or(|v| v == 0)
        {
            sender.send_replace(std::mem::take(items));
        }
        t.holders > 0 || t.closed_at.is_some_and(|c| c.elapsed() < TRANSIENT_GRACE)
    }

    // ---- bookkeeping ----

    pub fn push_stderr(&self, generation: u64, line: String) {
        let st = self.state.lock();
        if st.generation != generation {
            return;
        }
        let mut buf = self.stderr.lock();
        if buf.len() == STDERR_LINES {
            buf.pop_front();
        }
        buf.push_back(ide_core::output_encoding::strip_ansi(&line));
    }

    pub fn stderr_tail(&self, n: usize) -> String {
        let buf = self.stderr.lock();
        let lines: Vec<&str> = buf.iter().map(String::as_str).collect();
        crash_excerpt(&lines, n)
    }

    /// Whether the current instance's stderr (ANSI-stripped as it was pushed) contains `needle`.
    pub fn stderr_contains(&self, needle: &str) -> bool {
        self.stderr.lock().iter().any(|l| l.contains(needle))
    }

    /// JetBrains preview builds (kotlin-lsp) refuse to run past their expiry date and
    /// exit with "This build of kotlin-server has expired".
    fn reported_expired_build(&self) -> bool {
        self.stderr.lock().iter().any(|l| is_expired_build_line(l))
    }

    pub fn take_progress(&self) -> Vec<(TaskId, String)> {
        *self.loading.lock() = None;
        self.external_loading.store(0, std::sync::atomic::Ordering::Release);
        self.java_ready.store(false, std::sync::atomic::Ordering::Release);
        self.progress.lock().drain().map(|(_, p)| (p.task, p.title)).collect()
    }

    /// Records the diagnostics the server pushed for `path`; returns what the file now shows.
    pub fn set_diagnostics(&self, path: PathBuf, items: Vec<lsp::Diagnostic>) -> Vec<lsp::Diagnostic> {
        set_or_remove(&mut self.pushed.lock(), path.clone(), items);
        self.combine(path)
    }

    /// [`Server::set_diagnostics`] for a publication tagged with a document version older than
    /// the text the server has now: shown, but not an answer for the current text, so
    /// [`Server::last_published`] keeps its time.
    pub fn set_obsolete_diagnostics(&self, path: PathBuf, items: Vec<lsp::Diagnostic>) -> Vec<lsp::Diagnostic> {
        let before = self.last_published(&path);
        let shown = self.set_diagnostics(path.clone(), items);
        let mut published = self.published.lock();
        match before {
            Some(at) => published.insert(path, at),
            None => published.remove(&path),
        };
        shown
    }

    /// Records a pulled report for `path` (`None` items: unchanged since `result_id`'s
    /// predecessor); returns what the file now shows.
    pub fn set_pulled(
        &self,
        path: PathBuf,
        result_id: Option<String>,
        items: Option<Vec<lsp::Diagnostic>>,
    ) -> Vec<lsp::Diagnostic> {
        {
            let mut pulled = self.pulled.lock();
            let entry = pulled.entry(path.clone()).or_default();
            entry.result_id = result_id;
            if let Some(items) = items {
                entry.items = items;
            }
        }
        self.combine(path)
    }

    /// Forgets the pulled report of a closed file; `None` when there was none.
    pub fn clear_pulled(&self, path: &Path) -> Option<Vec<lsp::Diagnostic>> {
        if let Some((_, prev)) = self.pulls.lock().remove(path) {
            prev.cancel();
        }
        self.pulled.lock().remove(path)?;
        Some(self.combine(path.to_owned()))
    }

    /// The `resultId` of the last report pulled for `path`.
    pub fn pulled_result_id(&self, path: &Path) -> Option<String> {
        self.pulled.lock().get(path).and_then(|p| p.result_id.clone())
    }

    /// Starts a pull for `path`, cancelling and superseding any earlier one; see [`Server::is_latest_pull`].
    pub fn next_pull(&self, path: &Path) -> (u64, CancellationToken) {
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
        let id = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let cancel = CancellationToken::new();
        if let Some((_, prev)) = self.pulls.lock().insert(path.to_owned(), (id, cancel.clone())) {
            prev.cancel();
        }
        (id, cancel)
    }

    pub fn is_latest_pull(&self, path: &Path, id: u64) -> bool {
        self.pulls.lock().get(path).is_some_and(|(cur, _)| *cur == id)
    }

    /// Advances and returns the publication sequence for `path` (superseding any earlier async
    /// diagnostic sanitization still in flight).
    pub fn next_publish_seq(&self, path: &Path) -> u64 {
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
        let id = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        self.publish_seq.lock().insert(path.to_owned(), id);
        id
    }

    pub fn is_latest_publish_seq(&self, path: &Path, id: u64) -> bool {
        self.publish_seq.lock().get(path).is_some_and(|&cur| cur == id)
    }

    fn combine(&self, path: PathBuf) -> Vec<lsp::Diagnostic> {
        let mut items = self.pushed.lock().get(&path).cloned().unwrap_or_default();
        if let Some(pulled) = self.pulled.lock().get(&path) {
            for d in &pulled.items {
                if !items.contains(d) {
                    items.push(d.clone());
                }
            }
        }
        {
            let mut d = self.diagnostics.lock();
            self.published.lock().insert(path.clone(), Instant::now());
            set_or_remove(&mut d, path, items.clone());
        }
        self.published_notify.notify_waiters();
        items
    }

    /// When diagnostics for `path` were last published by this server.
    pub fn last_published(&self, path: &Path) -> Option<Instant> {
        self.published.lock().get(path).copied()
    }

    pub fn diagnostics_for(&self, path: &Path) -> Vec<lsp::Diagnostic> {
        self.diagnostics.lock().get(path).cloned().unwrap_or_default()
    }

    /// The stored diagnostics of `path` that `keep` accepts, cloned in their stored order.
    pub fn diagnostics_matching(&self, path: &Path, keep: impl Fn(&lsp::Diagnostic) -> bool) -> Vec<lsp::Diagnostic> {
        let d = self.diagnostics.lock();
        d.get(path).map(|items| items.iter().filter(|d| keep(d)).cloned().collect()).unwrap_or_default()
    }

    /// Every published diagnostic, by file.
    pub fn diagnostics_snapshot(&self) -> Vec<(PathBuf, lsp::Diagnostic)> {
        let d = self.diagnostics.lock();
        d.iter().flat_map(|(p, items)| items.iter().map(move |i| (p.clone(), i.clone()))).collect()
    }

    /// The current diagnostics of each file that has some.
    pub fn diagnostics_by_path(&self) -> Vec<(PathBuf, Vec<lsp::Diagnostic>)> {
        self.diagnostics.lock().iter().map(|(p, d)| (p.clone(), d.clone())).collect()
    }

    /// Forgets what was reported for a file that left this server, with no new report in its place.
    pub fn forget_diagnostics(&self, path: &Path) {
        self.published.lock().remove(path);
        self.pushed.lock().remove(path);
        self.pulled.lock().remove(path);
        self.pulls.lock().remove(path);
        self.diagnostics.lock().remove(path);
    }

    pub fn take_diagnostic_paths(&self) -> Vec<PathBuf> {
        self.published.lock().clear();
        self.pushed.lock().clear();
        self.pulled.lock().clear();
        for (_, (_, cancel)) in self.pulls.lock().drain() {
            cancel.cancel();
        }
        self.diagnostics.lock().drain().map(|(p, _)| p).collect()
    }
}

/// A file's last `textDocument/diagnostic` report.
#[derive(Default)]
struct Pulled {
    result_id: Option<String>,
    items: Vec<lsp::Diagnostic>,
}

fn set_or_remove(map: &mut HashMap<PathBuf, Vec<lsp::Diagnostic>>, path: PathBuf, items: Vec<lsp::Diagnostic>) {
    if items.is_empty() {
        map.remove(&path);
    } else {
        map.insert(path, items);
    }
}

/// The last `n` stderr lines, led by the exception headline: Node.js / Python /
/// JVM crashes print the error first and a stack after it, so a plain tail
/// shows frames without saying what went wrong.
pub(crate) fn crash_excerpt(lines: &[&str], n: usize) -> String {
    const MAX_LINES: usize = 12;
    let start = lines.len().saturating_sub(n);
    let excerpt: Vec<&str> = match lines.iter().rposition(|l| is_error_headline(l)) {
        Some(i) if i >= start => lines[start..].to_vec(),
        Some(i) if lines.len() - i <= MAX_LINES => lines[i..].to_vec(),
        Some(i) => [lines[i], "…"].into_iter().chain(lines[start..].iter().copied()).collect(),
        None => lines[start..].to_vec(),
    };
    excerpt.join("\n")
}

fn is_error_headline(line: &str) -> bool {
    let l = line.trim_start();
    let head = l.split(':').next().unwrap_or_default();
    let named = (head.ends_with("Error") || head.ends_with("Exception")) && !head.contains(' ') && head.len() < l.len();
    named || l.starts_with("Exception in thread") || l.starts_with("thread '") && l.contains("panicked")
}

fn is_expired_build_line(line: &str) -> bool {
    line.contains("This build of ") && line.contains(" has expired")
}

/// What a running JetBrains preview build says once its date passes: "Your JetBrains license has
/// expired or is no longer valid. The language server keeps working for a short grace period…",
/// then a parked license gate.
pub(crate) fn reports_expired_license(text: &str) -> bool {
    let text = text.to_ascii_lowercase();
    text.contains("jetbrains license has expired") || text.contains("license gate: parked")
}

/// vtsls' progress titles while its semantic server loads a project or a file's dependencies.
fn is_tsserver_loading(title: &str) -> bool {
    title.starts_with("Initializing '") || (title.starts_with("Analyzing '") && title.ends_with("and its dependencies"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn retirement_events_preserve_successor_diagnostics_on_the_same_path() {
        for stopping in [false, true] {
            let s = Arc::new(server());
            let path = PathBuf::from("/p/a.vue");
            let generation = s.begin_start().unwrap();
            s.set_diagnostics(path.clone(), vec![lsp::Diagnostic::default()]);
            s.progress.lock().insert(
                "old".into(),
                Progress {
                    task: TaskId::next(),
                    title: "Old work".into(),
                    message: None,
                    cancel: None,
                    last: tokio::time::Instant::now(),
                    fraction: None,
                    stalled: false,
                },
            );
            let seen = Arc::new(Mutex::new(Vec::new()));
            let manager = Arc::new(Mutex::new(std::sync::Weak::<crate::LspManager>::new()));
            let sink: SharedSink = {
                let (s, path, seen, manager) = (s.clone(), path.clone(), seen.clone(), manager.clone());
                Arc::new(move |event: IdeEvent| match event {
                    IdeEvent::Diagnostics { items, .. } => seen.lock().push(items.len()),
                    IdeEvent::Task { done: true, .. } => {
                        s.begin_start().unwrap();
                        let shown = s.set_diagnostics(path.clone(), vec![lsp::Diagnostic::default()]);
                        let mgr = manager.lock().upgrade().unwrap();
                        mgr.emit_diagnostics(&s, path.clone(), shown, crate::text::Encoding::Utf16);
                    }
                    _ => {}
                })
            };
            let mgr = crate::LspManager::new(
                PathBuf::from("/p"),
                Arc::new(ide_language::LanguageRegistry::from_configs(vec![])),
                sink.clone(),
            );
            *manager.lock() = Arc::downgrade(&mgr);
            if stopping {
                s.state.lock().conn = Conn::Stopping;
                s.end_stop(generation, &sink);
            } else {
                assert!(s.on_closed(generation, &sink, None).is_some());
            }
            assert_eq!(s.diagnostics_for(&path).len(), 1);
            assert_eq!(*seen.lock(), vec![0, 1], "the UI must retain the replacement's diagnostics");
        }
    }

    fn server() -> Server {
        let cfg: LanguageServerConfig = toml::from_str("name = \"s\"\ncommand = \"s\"").unwrap();
        Server::new(cfg, PathBuf::from("/p"), LanguageId::new("vue"))
    }

    #[tokio::test(start_paused = true)]
    async fn a_progress_task_turns_silent_once_its_reports_stop() {
        let stale = Duration::from_secs(180);
        let mut p = Progress {
            task: TaskId::next(),
            title: "Importing Maven project(s)".into(),
            message: Some("https://maven.example/".into()),
            cancel: None,
            last: tokio::time::Instant::now(),
            fraction: Some(0.44),
            stalled: false,
        };
        assert!(!p.silent(stale));
        tokio::time::advance(stale).await;
        assert!(p.silent(stale), "no report for the whole window");
        // A report puts the task back to work, whatever it was doing.
        p.last = tokio::time::Instant::now();
        p.stalled = true;
        assert!(!p.silent(stale));
        p.stalled = false;
        assert!(!p.silent(stale));
    }

    #[test]
    fn a_stalled_progress_task_does_not_keep_the_server_busy() {
        let s = server();
        s.progress.lock().insert(
            "p".into(),
            Progress {
                task: TaskId::next(),
                title: "Importing Maven project(s)".into(),
                message: None,
                cancel: None,
                last: tokio::time::Instant::now(),
                fraction: None,
                stalled: true,
            },
        );
        assert!(!s.is_busy(), "a stuck task must not hold wait_indexed or ReferencesIncomplete::Indexing");
        s.progress.lock().get_mut("p").unwrap().stalled = false;
        assert!(s.is_busy(), "a reporting task keeps the server busy");
    }

    #[test]
    fn only_time_spent_ready_counts_as_uptime() {
        let sink: SharedSink = Arc::new(|_: IdeEvent| {});
        let s = server();
        for n in 1..=MAX_RESTARTS + 1 {
            // Never ready: crashes after a slow start count however long the start took.
            let generation = s.begin_start().unwrap();
            assert!(s.started.lock().is_none());
            s.set_start_error(generation, "it did not answer initialize within 300 s".into());
            let delay = s.on_closed(generation, &sink, None).unwrap();
            assert_eq!(delay.is_some(), n <= MAX_RESTARTS, "crash {n}");
            let message = s.status_message().unwrap();
            assert!(
                message.starts_with(&format!("{} failed to start: it did not answer initialize", s.name)),
                "{message}"
            );
            s.state.lock().conn = Conn::Idle;
        }
        assert!(matches!(s.state.lock().conn, Conn::Idle));
    }

    #[test]
    fn an_instance_is_live_from_its_start_until_it_is_retired() {
        let sink: SharedSink = Arc::new(|_: IdeEvent| {});
        let s = server();
        let generation = s.begin_start().unwrap();
        assert!(s.is_live(generation), "still starting: its progress (an import) is being watched");
        assert!(!s.is_live(generation + 1));
        assert!(s.fail_start(generation, Conn::Failed, &sink, ServerStatus::Crashed, None));
        assert!(!s.is_live(generation));
    }

    #[test]
    fn crashes_of_short_lived_instances_exhaust_the_budget_whatever_the_spacing() {
        let s = server();
        for _ in 0..MAX_RESTARTS {
            // Even crashes spread minutes apart count while each instance dies young.
            *s.started.lock() = Some(Instant::now());
            assert!(s.record_crash().is_some());
        }
        *s.started.lock() = Some(Instant::now());
        assert_eq!(s.record_crash(), None);
        s.reset_for_restart();
        assert!(s.record_crash().is_some());
    }

    #[test]
    fn a_stable_run_resets_the_budget() {
        let s = server();
        for _ in 0..MAX_RESTARTS {
            assert!(s.record_crash().is_some());
        }
        *s.started.lock() = Instant::now().checked_sub(STABLE_UPTIME);
        assert_eq!(s.record_crash(), Some(Duration::from_millis(500)));
    }

    #[test]
    fn external_build_suspends_only_the_effective_autobuild_setting() {
        let mut config: LanguageServerConfig = toml::from_str("name = \"jdtls\"\ncommand = \"jdtls\"").unwrap();
        config.settings = Some(serde_json::json!({"java": {"autobuild": {"enabled": true}, "other": "kept"}}));
        let server = Server::new(config.clone(), PathBuf::from("/p"), LanguageId::new("java"));
        server.java_autobuild_suspended.store(true, std::sync::atomic::Ordering::SeqCst);
        let settings = crate::handler::all_settings(&server.effective_config());
        assert_eq!(settings["java"]["autobuild"]["enabled"], false);
        assert_eq!(settings["java"]["other"], "kept");
        server.java_autobuild_suspended.store(false, std::sync::atomic::Ordering::SeqCst);
        assert_eq!(server.effective_config(), config);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_failed_start_reports_its_status_before_waiters_wake() {
        // The race behind "jdtls is not ready (Starting)": a request woken by the
        // phase change reads the status to say why it has no server, so the status
        // must already be the failure's.
        let s = Arc::new(server());
        let sink: SharedSink = Arc::new(|_: IdeEvent| {});
        let generation = s.begin_start().unwrap();
        let waiter = {
            let s = s.clone();
            tokio::spawn(async move {
                let run = s.wait_ready(Duration::from_secs(30)).await;
                (run.is_none(), s.status())
            })
        };
        tokio::task::yield_now().await;
        assert!(s.fail_start(generation, Conn::Failed, &sink, ServerStatus::Crashed, Some("boom".into())));
        assert_eq!(waiter.await.unwrap(), (true, ServerStatus::Crashed));
    }

    #[test]
    fn only_a_server_nothing_starts_again_is_stopped() {
        let sink: SharedSink = Arc::new(|_: IdeEvent| {});
        let s = server();
        assert!(!s.is_stopped(), "never started");
        let generation = s.begin_start().unwrap();
        assert!(!s.is_stopped(), "starting");
        s.on_closed(generation, &sink, Some(1)).unwrap().unwrap();
        assert!(!s.is_stopped(), "comes back after the crash");
        s.begin_start().unwrap();
        s.begin_stop(&sink, false);
        assert!(!s.is_stopped(), "restarting");
        s.begin_start().unwrap();
        s.begin_stop(&sink, true);
        assert!(s.is_stopped(), "stopped on request");
        let generation = s.begin_start().unwrap();
        assert!(s.fail_start(generation, Conn::Missing, &sink, ServerStatus::Missing, None));
        assert!(s.is_stopped(), "missing");
    }

    #[test]
    fn an_expired_build_is_not_restarted() {
        let sink: SharedSink = Arc::new(|_: IdeEvent| {});
        let s = server();
        let generation = s.begin_start().unwrap();
        s.push_stderr(generation, "idea.system.path=/tmp/idea-system".into());
        s.push_stderr(
            generation,
            "This build of kotlin-server has expired. The IDE will now close. Please download a new build".into(),
        );
        assert_eq!(s.on_closed(generation, &sink, Some(7)), Some(None));
        assert_eq!(s.status(), ServerStatus::Crashed);
        assert!(s.status_message().unwrap().ends_with("This build has expired; update it to start it again."));
        assert!(matches!(s.state.lock().conn, Conn::Failed));
        // A manual restart (after an update) starts it again.
        s.reset_for_restart();
        assert!(s.begin_start().is_some());

        // Any other crash is restarted.
        let s = server();
        let generation = s.begin_start().unwrap();
        s.push_stderr(generation, "Exception in thread main".into());
        assert_eq!(s.on_closed(generation, &sink, Some(1)), Some(Some(Duration::from_millis(500))));
    }

    #[test]
    fn a_server_that_stopped_reading_its_input_says_so_and_restarts() {
        let sink: SharedSink = Arc::new(|_: IdeEvent| {});
        let s = server();
        let generation = s.begin_start().unwrap();
        s.set_stopped_reading(generation);
        assert_eq!(s.on_closed(generation, &sink, None), Some(Some(Duration::from_millis(500))));
        let message = s.status_message().unwrap();
        assert!(message.starts_with("s stopped reading its input"), "{message}");
        assert!(message.contains("Restarting…"), "{message}");
    }

    #[test]
    fn a_superseded_start_is_not_announced() {
        let s = server();
        let generation = s.begin_start().unwrap();
        let sink: SharedSink = Arc::new(|_: IdeEvent| {});
        s.begin_stop(&sink, false); // abandons the start and invalidates its generation
        assert!(!s.fail_start(generation, Conn::Failed, &sink, ServerStatus::Crashed, Some("boom".into())));
        assert_eq!(s.status(), ServerStatus::Stopped);
    }

    #[tokio::test]
    async fn final_stop_cancels_pending_restarts_in_every_phase() {
        for phase in ["starting", "stopping", "between"] {
            let s = server();
            let sink: SharedSink = Arc::new(|_: IdeEvent| {});
            let generation = s.begin_start().unwrap();
            if phase == "starting" {
                s.begin_stop(&sink, false);
            } else {
                let mut st = s.state.lock();
                st.conn = Conn::Stopping;
                st.restarting = true;
            }
            if phase == "between" {
                s.end_stop(generation, &sink);
            }
            assert!(
                tokio::time::timeout(Duration::from_millis(10), s.wait_ready(Duration::from_secs(30))).await.is_err()
            );
            s.begin_stop(&sink, true);
            s.end_stop(generation, &sink);
            assert_eq!(*s.phase.borrow(), Phase::Down);
            assert!(
                tokio::time::timeout(Duration::from_secs(1), s.wait_ready(Duration::from_secs(30)))
                    .await
                    .unwrap()
                    .is_none()
            );
        }
    }

    #[test]
    fn failure_publication_can_restart_without_overwriting_the_new_phase() {
        for conn in [Conn::Missing, Conn::Failed] {
            let s = Arc::new(server());
            let generation = s.begin_start().unwrap();
            let seen = Arc::new(Mutex::new(Vec::new()));
            let sink: SharedSink = {
                let (s, seen) = (s.clone(), seen.clone());
                Arc::new(move |event: IdeEvent| {
                    if let IdeEvent::LanguageServer { status, .. } = event {
                        seen.lock().push(status);
                        if status == ServerStatus::Crashed {
                            s.reset_for_restart();
                            let next = s.begin_start().unwrap();
                            let sink: SharedSink = Arc::new(|_: IdeEvent| {});
                            assert!(s.starting_status(next, &sink).is_some());
                        }
                    }
                })
            };
            assert!(s.fail_start(generation, conn, &sink, ServerStatus::Crashed, Some("boom".into())));
            assert_eq!(*s.phase.borrow(), Phase::Starting);
            assert_eq!(s.status(), ServerStatus::Starting);
            assert_eq!(*seen.lock(), vec![ServerStatus::Crashed, ServerStatus::Starting]);
        }
    }

    #[test]
    fn retirement_callbacks_cannot_clear_successor_state() {
        for stopping in [false, true] {
            let s = Arc::new(server());
            let generation = s.begin_start().unwrap();
            s.set_diagnostics(PathBuf::from("old"), vec![lsp::Diagnostic::default()]);
            *s.loading.lock() = Some(true);
            if stopping {
                s.state.lock().conn = Conn::Stopping;
            }
            let sink: SharedSink = {
                let s = s.clone();
                Arc::new(move |event: IdeEvent| {
                    if matches!(event, IdeEvent::Diagnostics { .. }) {
                        let next = s.begin_start().unwrap();
                        s.set_diagnostics(PathBuf::from("new"), vec![lsp::Diagnostic::default()]);
                        *s.loading.lock() = Some(true);
                        let sink: SharedSink = Arc::new(|_: IdeEvent| {});
                        assert!(s.starting_status(next, &sink).is_some());
                    }
                })
            };
            if stopping {
                s.end_stop(generation, &sink);
            } else {
                assert_eq!(s.on_closed(generation, &sink, None), Some(Some(Duration::from_millis(500))));
            }
            assert_eq!(*s.phase.borrow(), Phase::Starting);
            assert_eq!(s.status(), ServerStatus::Starting);
            assert!(s.diagnostics_for(Path::new("old")).is_empty());
            assert_eq!(s.diagnostics_for(Path::new("new")).len(), 1);
            assert!(s.is_loading());
            assert_eq!(s.on_closed(generation, &sink, None), None);
            s.end_stop(generation, &sink);
            assert_eq!(*s.phase.borrow(), Phase::Starting);
            assert_eq!(s.diagnostics_for(Path::new("new")).len(), 1);
        }
    }

    #[test]
    fn a_start_keeps_its_cancel_token_when_publication_restarts_it() {
        let s = Arc::new(server());
        let generation = s.begin_start().unwrap();
        let sink: SharedSink = {
            let s = s.clone();
            Arc::new(move |event: IdeEvent| {
                if matches!(event, IdeEvent::LanguageServer { status: ServerStatus::Starting, .. })
                    && s.state.lock().generation == generation
                {
                    let sink: SharedSink = Arc::new(|_: IdeEvent| {});
                    s.begin_stop(&sink, false);
                    let next = s.begin_start().unwrap();
                    assert!(s.starting_status(next, &sink).is_some());
                }
            })
        };
        let cancel = s.starting_status(generation, &sink).unwrap();
        assert!(cancel.is_cancelled());
        assert!(!s.start_token().is_cancelled());
        assert!(s.starting_status(generation, &sink).is_none());
        assert_eq!(*s.phase.borrow(), Phase::Starting);
        assert_eq!(s.status(), ServerStatus::Starting);
    }

    #[test]
    fn abandoned_start_cannot_replace_successor_launch_metadata() {
        let s = server();
        let old = s.begin_start().unwrap();
        let sink: SharedSink = Arc::new(|_: IdeEvent| {});
        s.begin_stop(&sink, false);
        let next = s.begin_start().unwrap();
        let mut config = s.config.clone();
        config.command = "successor".into();
        s.set_effective_config(next, config.clone());
        assert!(s.set_resolved_binary(next, Some(PathBuf::from("successor"))));
        s.push_stderr(next, "successor output".into());
        config.command = "abandoned".into();
        s.set_effective_config(old, config);
        assert!(!s.set_resolved_binary(old, Some(PathBuf::from("abandoned"))));
        s.push_stderr(old, "abandoned output".into());
        assert_eq!(s.effective_config().command, "successor");
        assert_eq!(*s.resolved_binary.read(), Some(PathBuf::from("successor")));
        assert_eq!(s.stderr_tail(5), "successor output");
    }

    #[test]
    fn crash_report_quotes_only_the_crashed_instance_without_colour_codes() {
        let s = server();
        let sink: SharedSink = Arc::new(|_: IdeEvent| {});
        let first = s.begin_start().unwrap();
        s.push_stderr(first, "\x1b[31;1mfirst failure\x1b[0m".into());
        assert_eq!(s.stderr_tail(5), "first failure");
        assert!(s.on_closed(first, &sink, Some(1)).is_some());
        let second = s.begin_start().unwrap();
        s.push_stderr(second, "\x1b[31;1m\x1b[31;1msecond failure\x1b[0m".into());
        assert_eq!(s.stderr_tail(5), "second failure");
    }

    #[test]
    fn stderr_contains_sees_only_the_current_instance() {
        let s = server();
        let sink: SharedSink = Arc::new(|_: IdeEvent| {});
        let first = s.begin_start().unwrap();
        s.push_stderr(
            first,
            "FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory".into(),
        );
        assert!(s.stderr_contains("JavaScript heap out of memory"));
        assert!(s.on_closed(first, &sink, Some(134)).is_some());
        let second = s.begin_start().unwrap();
        s.push_stderr(first, "old generation JavaScript heap out of memory".into());
        assert!(!s.stderr_contains("JavaScript heap out of memory"));
        s.push_stderr(second, "JavaScript heap out of memory".into());
        assert!(s.stderr_contains("JavaScript heap out of memory"));
    }

    #[test]
    fn intentional_close_is_retired_only_by_the_stop_owner() {
        let s = server();
        let generation = s.begin_start().unwrap();
        s.state.lock().conn = Conn::Stopping;
        s.set_diagnostics(PathBuf::from("old"), vec![lsp::Diagnostic::default()]);
        let sink: SharedSink = Arc::new(|_: IdeEvent| {});
        assert_eq!(s.on_closed(generation, &sink, None), None);
        assert_eq!(s.diagnostics_for(Path::new("old")).len(), 1);
        assert!(s.begin_start().is_none());
        s.end_stop(generation, &sink);
        assert!(s.diagnostics_for(Path::new("old")).is_empty());
        let next = s.begin_start().unwrap();
        assert!(s.starting_status(next, &sink).is_some());
        assert_eq!(s.on_closed(generation, &sink, None), None);
        assert_eq!(*s.phase.borrow(), Phase::Starting);
        assert_eq!(*s.crashes.lock(), 0);
    }

    #[test]
    fn crash_excerpt_keeps_the_exception_line() {
        // Node.js 24 crash of vue-language-server (issue #25), verbatim shape.
        let node = [
            "C:\\tools\\node_modules\\@vue\\language-server\\lib\\server.js:40",
            "                        projectInfoPromise = sendTsServerRequest('_vue:' + ts.server.protocol.CommandTypes.ProjectInfo, {",
            "                                                                                     ^",
            "",
            "TypeError: Cannot read properties of undefined (reading 'protocol')",
            "    at Object.getLanguageService (C:\\tools\\node_modules\\@vue\\language-server\\lib\\server.js:40:86)",
            "    at Immediate.<anonymous> (C:\\tools\\node_modules\\@volar\\language-server\\lib\\features\\languageFeatures.js:744:62)",
            "    at process.processImmediate (node:internal/timers:504:21)",
            "",
            "Node.js v24.12.0",
        ];
        let out = crash_excerpt(&node, 5);
        assert!(out.starts_with("TypeError: Cannot read properties of undefined (reading 'protocol')"), "{out}");
        assert!(out.ends_with("Node.js v24.12.0"));

        let python = [
            "Traceback (most recent call last):",
            "  File \"x.py\", line 1",
            "ModuleNotFoundError: No module named 'jedi'",
        ];
        assert_eq!(crash_excerpt(&python, 5), python.join("\n"));

        let mut long_stack = vec!["Exception in thread \"main\" java.lang.IllegalStateException: boom"];
        long_stack.extend(std::iter::repeat_n("\tat a.b.C.d(C.java:1)", 30));
        let out = crash_excerpt(&long_stack, 5);
        assert!(out.starts_with("Exception in thread \"main\""), "{out}");
        assert_eq!(out.lines().count(), 7);

        let plain = ["starting", "listening", "bye"];
        assert_eq!(crash_excerpt(&plain, 2), "listening\nbye");
        // "Error" in prose is not a headline.
        assert_eq!(crash_excerpt(&["No Error here: fine", "a", "b"], 2), "a\nb");
    }

    #[test]
    fn a_release_from_a_retired_generation_does_not_drop_the_current_hold() {
        let s = server();
        let path = PathBuf::from("/p/f.mk");
        assert!(s.hold_transient(&path, 1));
        assert!(s.hold_transient(&path, 2));
        assert!(!s.release_transient(&path, 1), "a retired generation must not close the current copy");
        assert!(s.suppresses_diagnostics(&path), "the current generation still holds the file");
        assert!(s.holds_transient(&path));
        assert!(s.release_transient(&path, 2));
        assert!(!s.holds_transient(&path));
    }

    #[test]
    fn a_hold_from_a_retired_generation_does_not_replace_the_current_hold() {
        let s = server();
        let path = PathBuf::from("/p/f.mk");
        assert!(s.hold_transient(&path, 2));
        assert!(!s.hold_transient(&path, 1), "an older generation must not take the file over");
        assert!(s.holds_transient(&path));
        assert!(s.suppresses_diagnostics(&path));
        assert!(!s.release_transient(&path, 1));
        assert!(s.holds_transient(&path), "the current generation still holds the file");
        assert!(s.release_transient(&path, 2));
    }

    #[test]
    fn diagnostics_matching_keeps_only_the_accepted_diagnostics_in_stored_order() {
        let s = server();
        let path = PathBuf::from("/p/a.mk");
        let diag = |line: u32| lsp::Diagnostic {
            range: lsp::Range::new(lsp::Position::new(line, 0), lsp::Position::new(line, 5)),
            ..Default::default()
        };
        s.set_diagnostics(path.clone(), vec![diag(1), diag(5), diag(10)]);
        let kept = s.diagnostics_matching(&path, |d| d.range.start.line >= 5);
        let lines: Vec<u32> = kept.iter().map(|d| d.range.start.line).collect();
        assert_eq!(lines, [5, 10], "the matching diagnostics keep their stored order");
        assert!(s.diagnostics_matching(Path::new("/p/missing.mk"), |_| true).is_empty());
    }
}
