//! Per-project resident JVM worker speaking UTF-8 NDJSON over stdin/stdout.
//!
//! Lifecycle rules (from `OpenIDEA-Android-Preview-Plan-v2.1.md`):
//! - One resident JVM worker per project, lazily spawned on first render.
//! - Uses [`crate::jdk::PREVIEW_JVM_ARGS`] and a resolved JDK 21+ (strictly x64 on Windows ARM64).
//! - XML render timeout (15s) or user cancellation immediately kills the worker process tree
//!   and leaves it ready to restart on the next render.
//! - Automatic crash/timeout restarts are rate-limited to at most 3 within 5 minutes
//!   (manual Refresh can reset the breaker).
//! - Recycles cleanly when idle after 50 renders or when RSS exceeds 1.5 GiB (1536 MiB).
//! - Stops immediately on project close or trust downgrade via [`PreviewWorker::stop`].

use crate::compose::{ComposePreviewItem, ComposeRenderConfig};
use crate::frame_stream::{PreviewFrame, stream_raw_frames_over_loopback};
use crate::jdk::PREVIEW_JVM_ARGS;
use ide_core::error::ErrorKind;
use ide_core::process::{kill_tree_of, own_group, prepare};
use ide_core::{CancellationToken, IdeError, IdeResult};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::time::{Duration, Instant};

/// Default timeout for a single XML layout render.
pub const XML_RENDER_TIMEOUT: Duration = Duration::from_secs(15);

/// Default timeout for Compose preview render (including Gradle compile budget).
pub const COMPOSE_RENDER_TIMEOUT: Duration = Duration::from_secs(60);

/// Number of completed renders after which the worker recycles cleanly.
pub const MAX_RENDERS_BEFORE_RECYCLE: u32 = 50;

/// Resident memory ceiling (1280 MiB) after which the worker recycles cleanly.
pub const MAX_RSS_MB_BEFORE_RECYCLE: u64 = 1280;

/// Idle duration after which a parked resident worker (with no active interactive session)
/// shuts down cleanly so idle RAM drops back to 0 MiB.
pub const IDLE_SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(120);

/// Sliding window for automatic restart rate limiting (5 minutes).
pub const RESTART_WINDOW: Duration = Duration::from_secs(5 * 60);

/// Maximum automatic crash/timeout restarts allowed within [`RESTART_WINDOW`].
pub const MAX_RESTARTS_IN_WINDOW: usize = 3;

const POLL_INTERVAL: Duration = Duration::from_millis(50);
const STDERR_TAIL_LINES: usize = 30;
const SHUTDOWN_GRACE: Duration = Duration::from_millis(400);

/// Render parameters forwarded to `Main.java`'s `render_xml` NDJSON request.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RenderConfig {
    pub width_px: u32,
    pub height_px: u32,
    pub density: u32,
    pub night: bool,
    pub locale: String,
    pub theme: String,
    pub api_level: u32,
}

impl Default for RenderConfig {
    fn default() -> Self {
        Self {
            width_px: 1080,
            height_px: 2400,
            density: 420,
            night: false,
            locale: "en-US".into(),
            theme: crate::res::DEFAULT_FALLBACK_THEME.into(),
            api_level: 35,
        }
    }
}

/// Structured render diagnostic reported by the JVM worker (e.g. `MISSING_CLASS`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PreviewDiagnostic {
    pub level: String,
    pub code: String,
    pub message: String,
}

/// Compose UI tooling `ViewInfo` bounding box and source location for static preview inspection.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PreviewViewInfo {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub file_name: String,
    #[serde(default)]
    pub line_number: u32,
    #[serde(default)]
    pub package_hash: i32,
    /// Resolved workspace file path (populated by the host before returning to the UI).
    #[serde(default)]
    pub file_path: Option<String>,
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
    #[serde(default)]
    pub depth: u32,
}

/// Result returned by a single worker render call.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WorkerRenderResult {
    pub png_path: PathBuf,
    pub width: u32,
    pub height: u32,
    pub diagnostics: Vec<PreviewDiagnostic>,
    pub view_infos: Vec<PreviewViewInfo>,
    pub filtered_stub_count: u32,
    pub rss_mb: u64,
}

/// A Compose animation tracked by `PreviewAnimationClock` inside the resident worker.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TrackedAnimation {
    pub id: String,
    pub label: String,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default)]
    pub states: Vec<String>,
}

/// Snapshot of a running interactive / animation preview session.
///
/// The internal loopback frame endpoint and its bearer token stay private inside
/// [`PreviewWorker`]; clients subscribe via `android_preview_stream_frames` using `session_id`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct InteractiveSessionInfo {
    /// Monotonic host-side session identifier; changes whenever a new live session starts.
    pub session_id: u64,
    pub has_clock: bool,
    pub max_duration_ms: u64,
    pub frames_rendered: u64,
    pub idle_entered: bool,
    pub animations: Vec<TrackedAnimation>,
    pub frame_seq: Option<u64>,
    pub rss_mb: u64,
}

/// Asynchronous animation lifecycle event emitted on the worker's stdout.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum WorkerAnimationEvent {
    Subscribed { animation: TrackedAnimation, max_duration_ms: u64 },
    Unsubscribed { animation_id: String },
}

pub type AnimationEventHandler = Arc<dyn Fn(WorkerAnimationEvent) + Send + Sync>;

/// Launch and `configure` specification for the resident preview JVM.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WorkerLaunchSpec {
    pub java: PathBuf,
    pub helper_jar: PathBuf,
    pub engine_dir: PathBuf,
    pub res_dirs: Vec<PathBuf>,
    pub aar_res_dirs: Vec<PathBuf>,
    pub asset_dirs: Vec<PathBuf>,
    pub classpath: Vec<PathBuf>,
    /// Fingerprint of compiled module `.class` files + jars; changes force a fresh `configure`
    /// so `ProjectClassLoader` reloads updated bytecode without restarting the JVM.
    pub classpath_fingerprint: String,
    pub application_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct SpawnKey {
    java: PathBuf,
    helper_jar: PathBuf,
    helper_jar_mtime: Option<std::time::SystemTime>,
    engine_dir: PathBuf,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct ConfigureKey {
    engine_dir: PathBuf,
    res_dirs: Vec<PathBuf>,
    aar_res_dirs: Vec<PathBuf>,
    asset_dirs: Vec<PathBuf>,
    classpath: Vec<PathBuf>,
    classpath_fingerprint: String,
    application_id: String,
}

/// Sliding-window circuit breaker: at most `max_restarts` automatic restarts within `window`.
#[derive(Clone, Debug)]
pub struct RestartLimiter {
    window: Duration,
    max_restarts: usize,
    failures: VecDeque<Instant>,
}

impl RestartLimiter {
    pub fn new(window: Duration, max_restarts: usize) -> Self {
        Self { window, max_restarts, failures: VecDeque::new() }
    }

    fn prune(&mut self, now: Instant) {
        while let Some(&front) = self.failures.front() {
            if now.saturating_duration_since(front) >= self.window {
                self.failures.pop_front();
            } else {
                break;
            }
        }
    }

    /// Returns whether another automatic restart is allowed at `now`.
    pub fn can_restart(&mut self, now: Instant) -> bool {
        self.prune(now);
        self.failures.len() < self.max_restarts
    }

    /// Records a crash or timeout failure at `now`.
    pub fn record_failure(&mut self, now: Instant) {
        self.prune(now);
        self.failures.push_back(now);
    }

    /// Number of recorded failures currently inside the window.
    pub fn recent_failures(&mut self, now: Instant) -> usize {
        self.prune(now);
        self.failures.len()
    }

    /// Clears recorded failures (used when the user explicitly retries).
    pub fn reset(&mut self) {
        self.failures.clear();
    }
}

/// Decides whether the resident worker should recycle cleanly after a render completes.
pub fn should_recycle(render_count: u32, rss_mb: u64) -> bool {
    render_count >= MAX_RENDERS_BEFORE_RECYCLE || rss_mb > MAX_RSS_MB_BEFORE_RECYCLE
}

struct RunningChild {
    pid: u32,
    child: Child,
    /// Kill-on-close job over the worker's process tree, so the JVM (and the loopback frame
    /// server inside it) cannot outlive a host that is killed instead of exiting normally.
    /// Held only for its `Drop`; reads go through `kill_and_reap`.
    #[cfg(windows)]
    #[allow(dead_code)]
    job: Option<ide_core::process::Job>,
    stdin: ChildStdin,
    stdout_rx: Receiver<std::io::Result<String>>,
    stderr_tail: Arc<Mutex<VecDeque<String>>>,
    spawn_key: SpawnKey,
    configured: Option<ConfigureKey>,
    render_count: u32,
}

impl RunningChild {
    fn kill_and_reap(mut self) {
        kill_tree_of(self.pid);
        let _ = self.child.kill();
        let _ = self.child.wait();
    }

    fn stderr_summary(&self) -> String {
        let lines = self.stderr_tail.lock();
        lines.iter().cloned().collect::<Vec<_>>().join("\n")
    }
}

struct ActiveFrameEndpoint {
    session_id: u64,
    stream_url: String,
    token: String,
    stop_token: CancellationToken,
}

struct WorkerState {
    running: Option<RunningChild>,
    restarts: RestartLimiter,
    next_id: u64,
    next_session_id: u64,
    interactive_active: bool,
    active_session: Option<ActiveFrameEndpoint>,
    idle_deadline: Option<Instant>,
    reaper_running: bool,
}

impl WorkerState {
    fn clear_active_session(&mut self) {
        self.interactive_active = false;
        if let Some(prev) = self.active_session.take() {
            prev.stop_token.cancel();
        }
    }
}

/// Resident JVM worker scoped to one open project.
pub struct PreviewWorker {
    render_lock: Mutex<()>,
    state: Arc<Mutex<WorkerState>>,
    active_pid: Arc<AtomicU32>,
    timeout: Duration,
    temp_seq: AtomicU64,
    event_handler: Arc<Mutex<Option<AnimationEventHandler>>>,
}

impl Default for PreviewWorker {
    fn default() -> Self {
        Self::new()
    }
}

impl Drop for PreviewWorker {
    fn drop(&mut self) {
        self.stop();
    }
}

#[derive(Debug, Deserialize)]
struct RawWorkerResponse {
    id: i64,
    ok: bool,
    #[serde(default)]
    error: Option<String>,
    #[serde(default)]
    width: u32,
    #[serde(default)]
    height: u32,
    #[serde(default, rename = "filteredStubCount")]
    filtered_stub_count: u32,
    #[serde(default)]
    diagnostics: Vec<PreviewDiagnostic>,
    #[serde(default, rename = "viewInfos")]
    view_infos: Vec<PreviewViewInfo>,
    #[serde(default)]
    previews: Vec<ComposePreviewItem>,
    #[serde(default, rename = "streamUrl")]
    stream_url: Option<String>,
    #[serde(default, rename = "frameToken")]
    frame_token: Option<String>,
    #[serde(default, rename = "hasClock")]
    has_clock: bool,
    #[serde(default, rename = "maxDurationMs")]
    max_duration_ms: u64,
    #[serde(default, rename = "framesRendered")]
    frames_rendered: u64,
    #[serde(default, rename = "idleEntered")]
    idle_entered: bool,
    #[serde(default)]
    animations: Vec<TrackedAnimation>,
    #[serde(default, rename = "frameSeq")]
    frame_seq: Option<u64>,
    #[serde(default, rename = "rssMb")]
    rss_mb: u64,
}

impl RawWorkerResponse {
    fn into_session_info(self, session_id: u64) -> InteractiveSessionInfo {
        InteractiveSessionInfo {
            session_id,
            has_clock: self.has_clock,
            max_duration_ms: self.max_duration_ms,
            frames_rendered: self.frames_rendered,
            idle_entered: self.idle_entered,
            animations: self.animations,
            frame_seq: self.frame_seq,
            rss_mb: self.rss_mb,
        }
    }
}

#[derive(Debug)]
enum RoundTrip {
    Ok(Box<RawWorkerResponse>),
    WorkerError(String),
}

impl PreviewWorker {
    pub fn new() -> Self {
        Self::with_timeout(XML_RENDER_TIMEOUT)
    }

    pub fn with_timeout(timeout: Duration) -> Self {
        Self {
            render_lock: Mutex::new(()),
            state: Arc::new(Mutex::new(WorkerState {
                running: None,
                restarts: RestartLimiter::new(RESTART_WINDOW, MAX_RESTARTS_IN_WINDOW),
                next_id: 1,
                next_session_id: 1,
                interactive_active: false,
                active_session: None,
                idle_deadline: None,
                reaper_running: false,
            })),
            active_pid: Arc::new(AtomicU32::new(0)),
            timeout,
            temp_seq: AtomicU64::new(1),
            event_handler: Arc::new(Mutex::new(None)),
        }
    }

    /// Registers (or clears) a listener invoked whenever the worker emits an asynchronous
    /// `animationSubscribed` or `animationUnsubscribed` event.
    pub fn set_animation_event_handler(&self, handler: Option<AnimationEventHandler>) {
        *self.event_handler.lock() = handler;
    }

    /// Immediately kills any running worker process tree.
    ///
    /// Safe to call from project close, trust downgrade, or engine reinstall even while a render
    /// is in flight: killing `active_pid` unblocks the reader loop without deadlocking.
    pub fn stop(&self) {
        let pid = self.active_pid.swap(0, Ordering::AcqRel);
        if pid != 0 {
            kill_tree_of(pid);
        }
        if let Some(mut state) = self.state.try_lock() {
            state.clear_active_session();
            state.idle_deadline = None;
            if let Some(running) = state.running.take() {
                running.kill_and_reap();
            }
        }
    }

    /// Returns whether a worker process is currently alive.
    pub fn is_running(&self) -> bool {
        self.active_pid.load(Ordering::Acquire) != 0
    }

    /// Renders `layout_file` to `out_png` via the resident JVM worker.
    pub fn render_xml(
        &self,
        spec: &WorkerLaunchSpec,
        layout_file: &Path,
        out_png: &Path,
        config: &RenderConfig,
        allow_restart_reset: bool,
        cancel: &CancellationToken,
    ) -> IdeResult<WorkerRenderResult> {
        let _guard = self.render_lock.lock();
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }

        let running = self.take_and_configure(spec, self.timeout, allow_restart_reset, cancel)?;

        if let Some(parent) = out_png.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let seq = self.temp_seq.fetch_add(1, Ordering::Relaxed);
        let tmp_png = out_png.with_extension(format!("tmp-{}-{seq}.png", std::process::id()));

        let id = self.next_id();
        let req = serde_json::json!({
            "id": id,
            "op": "render_xml",
            "filePath": layout_file.to_string_lossy(),
            "outPng": tmp_png.to_string_lossy(),
            "config": config,
        });

        self.finish_render(running, id, &req, &tmp_png, out_png, self.timeout, cancel)
    }

    /// Scans compiled `.class` files via ASM inside the resident JVM worker and returns all
    /// `@Preview` / Multipreview entries for `source_file` (or the whole module when `None`).
    pub fn list_compose_previews(
        &self,
        spec: &WorkerLaunchSpec,
        class_dirs: &[PathBuf],
        source_file: Option<&Path>,
        expected_package: Option<&str>,
        allow_restart_reset: bool,
        cancel: &CancellationToken,
    ) -> IdeResult<Vec<ComposePreviewItem>> {
        let _guard = self.render_lock.lock();
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }

        let spawn_key = SpawnKey {
            java: spec.java.clone(),
            helper_jar_mtime: std::fs::metadata(&spec.helper_jar).and_then(|m| m.modified()).ok(),
            helper_jar: spec.helper_jar.clone(),
            engine_dir: spec.engine_dir.clone(),
        };
        let mut running = self.take_or_spawn(&spawn_key, allow_restart_reset)?;

        let id = self.next_id();
        let mut req = serde_json::json!({
            "id": id,
            "op": "list_compose_previews",
            "classDirs": path_strings(class_dirs),
            "classpath": path_strings(&spec.classpath),
        });
        if let Some(sf) = source_file {
            req["sourceFile"] = serde_json::json!(sf.to_string_lossy());
        }
        if let Some(pkg) = expected_package {
            req["expectedPackage"] = serde_json::json!(pkg);
        }

        match self.round_trip(&mut running, id, &req, self.timeout, cancel) {
            Ok(RoundTrip::Ok(resp)) => {
                self.park_idle(running);
                Ok(resp.previews)
            }
            Ok(RoundTrip::WorkerError(msg)) => {
                self.park_idle(running);
                Err(IdeError::internal(msg))
            }
            Err(err) => {
                self.abort_running(running, &err);
                Err(err)
            }
        }
    }

    /// Renders a Jetpack Compose `@Preview` (`fqcn.method`) to `out_png` via `ComposeViewAdapter`.
    #[allow(clippy::too_many_arguments)]
    pub fn render_compose(
        &self,
        spec: &WorkerLaunchSpec,
        fqcn: &str,
        method: &str,
        out_png: &Path,
        config: &ComposeRenderConfig,
        timeout: Duration,
        allow_restart_reset: bool,
        cancel: &CancellationToken,
    ) -> IdeResult<WorkerRenderResult> {
        let _guard = self.render_lock.lock();
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }

        let effective_timeout = if timeout.is_zero() { COMPOSE_RENDER_TIMEOUT } else { timeout };
        let running = self.take_and_configure(spec, effective_timeout, allow_restart_reset, cancel)?;

        if let Some(parent) = out_png.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let seq = self.temp_seq.fetch_add(1, Ordering::Relaxed);
        let tmp_png = out_png.with_extension(format!("tmp-{}-{seq}.png", std::process::id()));

        let id = self.next_id();
        let req = serde_json::json!({
            "id": id,
            "op": "render_compose",
            "fqcn": fqcn,
            "method": method,
            "outPng": tmp_png.to_string_lossy(),
            "config": config,
        });

        self.finish_render(running, id, &req, &tmp_png, out_png, effective_timeout, cancel)
    }

    /// Starts a live interactive or animation preview session backed by a loopback HTTP frame stream.
    #[allow(clippy::too_many_arguments)]
    pub fn start_interactive_session(
        &self,
        spec: &WorkerLaunchSpec,
        fqcn: &str,
        method: &str,
        config: &ComposeRenderConfig,
        animation_clock: bool,
        auto_pump: bool,
        timeout: Duration,
        allow_restart_reset: bool,
        cancel: &CancellationToken,
    ) -> IdeResult<InteractiveSessionInfo> {
        let _guard = self.render_lock.lock();
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }

        let effective_timeout = if timeout.is_zero() { COMPOSE_RENDER_TIMEOUT } else { timeout };
        let mut running = self.take_and_configure(spec, effective_timeout, allow_restart_reset, cancel)?;

        let mut cfg_json = serde_json::to_value(config).map_err(|e| IdeError::internal(e.to_string()))?;
        if let Some(map) = cfg_json.as_object_mut() {
            map.insert("animationClock".to_owned(), serde_json::Value::Bool(animation_clock));
        }

        let id = self.next_id();
        let req = serde_json::json!({
            "id": id,
            "op": "session_start",
            "fqcn": fqcn,
            "method": method,
            "config": cfg_json,
            "frameStreamPort": 0,
            "autoPump": auto_pump,
        });

        match self.round_trip(&mut running, id, &req, effective_timeout, cancel) {
            Ok(RoundTrip::Ok(resp)) => {
                let Some(stream_url) = resp.stream_url.clone().filter(|s| !s.is_empty()) else {
                    self.park_idle(running);
                    return Err(IdeError::internal("Android preview worker did not return a frame stream endpoint."));
                };
                let token = resp.frame_token.clone().unwrap_or_default();
                let session_id = {
                    let mut state = self.state.lock();
                    state.clear_active_session();
                    let sid = state.next_session_id;
                    state.next_session_id = state.next_session_id.saturating_add(1).max(1);
                    state.interactive_active = true;
                    state.active_session = Some(ActiveFrameEndpoint {
                        session_id: sid,
                        stream_url,
                        token,
                        stop_token: CancellationToken::new(),
                    });
                    state.idle_deadline = None;
                    state.running = Some(running);
                    sid
                };
                Ok(resp.into_session_info(session_id))
            }
            Ok(RoundTrip::WorkerError(msg)) => {
                self.park_idle(running);
                Err(IdeError::internal(msg))
            }
            Err(err) => {
                self.abort_running(running, &err);
                Err(err)
            }
        }
    }

    /// Streams PNG-encoded frames from the active live session's internal loopback server
    /// until `cancel` fires, the session stops/replaces `session_id`, or the worker exits.
    ///
    /// Never holds `render_lock`, so touch, key, and clock commands run concurrently.
    pub fn stream_session_frames(
        &self,
        session_id: u64,
        cancel: &CancellationToken,
        on_frame: impl FnMut(PreviewFrame),
    ) -> IdeResult<()> {
        let endpoint = {
            let state = self.state.lock();
            state.active_session.as_ref().and_then(|ep| {
                (ep.session_id == session_id).then(|| (ep.stream_url.clone(), ep.token.clone(), ep.stop_token.clone()))
            })
        };
        let Some((stream_url, token, stop_token)) = endpoint else {
            return Ok(());
        };
        stream_raw_frames_over_loopback(&stream_url, &token, cancel, &stop_token, on_frame)
    }

    /// Dispatches a pointer touch event (`down` | `move` | `up` | `cancel`) to the active interactive session.
    pub fn send_touch(&self, action: &str, x: i32, y: i32, cancel: &CancellationToken) -> IdeResult<()> {
        let id = self.next_id();
        let req = serde_json::json!({
            "id": id,
            "op": "touch",
            "action": action,
            "x": x,
            "y": y,
        });
        let _ = self.send_active_session_req(id, &req, Duration::from_secs(10), cancel)?;
        Ok(())
    }

    /// Dispatches a key event (e.g. `BACK`, `ENTER`, `TAB`, `DEL`, or single character) to the active session.
    pub fn send_key(&self, key: &str, cancel: &CancellationToken) -> IdeResult<()> {
        let id = self.next_id();
        let req = serde_json::json!({
            "id": id,
            "op": "key",
            "key": key,
        });
        let _ = self.send_active_session_req(id, &req, Duration::from_secs(10), cancel)?;
        Ok(())
    }

    /// Seeks the `PreviewAnimationClock` to `time_ms` (optionally scoped to one animation id).
    pub fn set_clock_time(
        &self,
        animation: Option<&str>,
        time_ms: u64,
        cancel: &CancellationToken,
    ) -> IdeResult<InteractiveSessionInfo> {
        let id = self.next_id();
        let mut req = serde_json::json!({
            "id": id,
            "op": "set_clock_time",
            "timeMs": time_ms,
        });
        if let Some(anim) = animation {
            req["animation"] = serde_json::json!(anim);
        }
        let resp = self.send_active_session_req(id, &req, Duration::from_secs(15), cancel)?;
        Ok(resp.into_session_info(self.current_session_id()))
    }

    /// Updates a tracked animation's from/to states in `PreviewAnimationClock` and re-renders.
    pub fn update_animation_states(
        &self,
        animation: &str,
        from_state: Option<&str>,
        to_state: Option<&str>,
        cancel: &CancellationToken,
    ) -> IdeResult<InteractiveSessionInfo> {
        let id = self.next_id();
        let mut req = serde_json::json!({
            "id": id,
            "op": "update_animation_states",
            "animation": animation,
        });
        if let Some(from) = from_state {
            req["fromState"] = serde_json::json!(from);
        }
        if let Some(to) = to_state {
            req["toState"] = serde_json::json!(to);
        }
        let resp = self.send_active_session_req(id, &req, Duration::from_secs(15), cancel)?;
        Ok(resp.into_session_info(self.current_session_id()))
    }

    /// Queries the current status and tracked animations of the active interactive session.
    pub fn session_info(&self, cancel: &CancellationToken) -> IdeResult<InteractiveSessionInfo> {
        let id = self.next_id();
        let req = serde_json::json!({
            "id": id,
            "op": "session_info",
        });
        let resp = self.send_active_session_req(id, &req, Duration::from_secs(10), cancel)?;
        Ok(resp.into_session_info(self.current_session_id()))
    }

    fn current_session_id(&self) -> u64 {
        self.state.lock().active_session.as_ref().map_or(0, |ep| ep.session_id)
    }

    /// Stops any active interactive/animation session while keeping the resident JVM warm.
    pub fn stop_interactive_session(&self) -> IdeResult<()> {
        let _guard = self.render_lock.lock();
        let existing = {
            let mut state = self.state.lock();
            state.clear_active_session();
            state.running.take()
        };
        let Some(mut running) = existing else {
            return Ok(());
        };
        if !matches!(running.child.try_wait(), Ok(None)) {
            self.active_pid.store(0, Ordering::Release);
            running.kill_and_reap();
            return Ok(());
        }
        let id = self.next_id();
        let req = serde_json::json!({
            "id": id,
            "op": "session_stop",
        });
        let cancel = CancellationToken::new();
        match self.round_trip(&mut running, id, &req, Duration::from_secs(5), &cancel) {
            Ok(RoundTrip::Ok(_)) | Ok(RoundTrip::WorkerError(_)) => {
                self.park_idle(running);
                Ok(())
            }
            Err(err) => {
                self.abort_running(running, &err);
                Ok(())
            }
        }
    }

    fn send_active_session_req(
        &self,
        id: u64,
        req: &serde_json::Value,
        timeout: Duration,
        cancel: &CancellationToken,
    ) -> IdeResult<RawWorkerResponse> {
        let _guard = self.render_lock.lock();
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let existing = self.state.lock().running.take();
        let Some(mut running) = existing else {
            return Err(IdeError::unavailable("No active Android preview session."));
        };
        if !matches!(running.child.try_wait(), Ok(None)) {
            self.active_pid.store(0, Ordering::Release);
            running.kill_and_reap();
            return Err(IdeError::unavailable("Android preview worker is no longer running."));
        }
        match self.round_trip(&mut running, id, req, timeout, cancel) {
            Ok(RoundTrip::Ok(resp)) => {
                self.state.lock().running = Some(running);
                Ok(*resp)
            }
            Ok(RoundTrip::WorkerError(msg)) => {
                self.state.lock().running = Some(running);
                Err(IdeError::internal(msg))
            }
            Err(err) => {
                self.abort_running(running, &err);
                Err(err)
            }
        }
    }

    fn take_and_configure(
        &self,
        spec: &WorkerLaunchSpec,
        timeout: Duration,
        allow_restart_reset: bool,
        cancel: &CancellationToken,
    ) -> IdeResult<RunningChild> {
        let spawn_key = SpawnKey {
            java: spec.java.clone(),
            helper_jar_mtime: std::fs::metadata(&spec.helper_jar).and_then(|m| m.modified()).ok(),
            helper_jar: spec.helper_jar.clone(),
            engine_dir: spec.engine_dir.clone(),
        };
        let configure_key = ConfigureKey {
            engine_dir: spec.engine_dir.clone(),
            res_dirs: spec.res_dirs.clone(),
            aar_res_dirs: spec.aar_res_dirs.clone(),
            asset_dirs: spec.asset_dirs.clone(),
            classpath: spec.classpath.clone(),
            classpath_fingerprint: spec.classpath_fingerprint.clone(),
            application_id: spec.application_id.clone(),
        };

        let mut running = self.take_or_spawn(&spawn_key, allow_restart_reset)?;

        if running.configured.as_ref() != Some(&configure_key) {
            let id = self.next_id();
            let req = serde_json::json!({
                "id": id,
                "op": "configure",
                "engineDir": configure_key.engine_dir.to_string_lossy(),
                "resDirs": path_strings(&configure_key.res_dirs),
                "aarResDirs": path_strings(&configure_key.aar_res_dirs),
                "assetDirs": path_strings(&configure_key.asset_dirs),
                "classpath": path_strings(&configure_key.classpath),
                "applicationId": configure_key.application_id,
            });
            match self.round_trip(&mut running, id, &req, timeout, cancel) {
                Ok(RoundTrip::Ok(_)) => {
                    running.configured = Some(configure_key);
                }
                Ok(RoundTrip::WorkerError(msg)) => {
                    self.state.lock().running = Some(running);
                    return Err(IdeError::internal(msg));
                }
                Err(err) => {
                    self.abort_running(running, &err);
                    return Err(err);
                }
            }
        }
        Ok(running)
    }

    #[allow(clippy::too_many_arguments)]
    fn finish_render(
        &self,
        mut running: RunningChild,
        id: u64,
        req: &serde_json::Value,
        tmp_png: &Path,
        out_png: &Path,
        timeout: Duration,
        cancel: &CancellationToken,
    ) -> IdeResult<WorkerRenderResult> {
        let resp = match self.round_trip(&mut running, id, req, timeout, cancel) {
            Ok(RoundTrip::Ok(resp)) => *resp,
            Ok(RoundTrip::WorkerError(msg)) => {
                let _ = std::fs::remove_file(tmp_png);
                self.state.lock().running = Some(running);
                return Err(IdeError::internal(enrich_preview_error(&msg)));
            }
            Err(err) => {
                let _ = std::fs::remove_file(tmp_png);
                self.abort_running(running, &err);
                return Err(err);
            }
        };

        if let Err(io_err) = replace_png(tmp_png, out_png) {
            let _ = std::fs::remove_file(tmp_png);
            self.park_or_recycle(running, resp.rss_mb);
            return Err(IdeError::from(io_err));
        }

        running.render_count = running.render_count.saturating_add(1);
        let effective_rss_mb = process_rss_mb(running.pid).unwrap_or(0).max(resp.rss_mb);
        let outcome = WorkerRenderResult {
            png_path: out_png.to_path_buf(),
            width: resp.width,
            height: resp.height,
            diagnostics: resp.diagnostics,
            view_infos: resp.view_infos,
            filtered_stub_count: resp.filtered_stub_count,
            rss_mb: effective_rss_mb,
        };

        self.park_or_recycle(running, effective_rss_mb);
        Ok(outcome)
    }

    fn next_id(&self) -> u64 {
        let mut state = self.state.lock();
        let id = state.next_id;
        state.next_id = state.next_id.saturating_add(1);
        id
    }

    fn take_or_spawn(&self, spawn_key: &SpawnKey, allow_restart_reset: bool) -> IdeResult<RunningChild> {
        let existing = {
            let mut state = self.state.lock();
            if allow_restart_reset {
                state.restarts.reset();
            }
            state.running.take()
        };

        if let Some(mut child) = existing {
            let alive = matches!(child.child.try_wait(), Ok(None));
            if alive && child.spawn_key == *spawn_key {
                return Ok(child);
            }
            self.active_pid.store(0, Ordering::Release);
            child.kill_and_reap();
        }

        {
            let mut state = self.state.lock();
            let now = Instant::now();
            if !state.restarts.can_restart(now) {
                return Err(IdeError::unavailable(format!(
                    "Android preview worker restarted {} times within {} minutes; click Refresh to retry.",
                    MAX_RESTARTS_IN_WINDOW,
                    RESTART_WINDOW.as_secs() / 60
                )));
            }
        }

        let running = spawn_worker_child(spawn_key, self.event_handler.clone())?;
        self.active_pid.store(running.pid, Ordering::Release);
        Ok(running)
    }

    fn abort_running(&self, running: RunningChild, err: &IdeError) {
        self.active_pid.store(0, Ordering::Release);
        {
            let mut state = self.state.lock();
            state.clear_active_session();
            if err.kind != ErrorKind::Cancelled {
                state.restarts.record_failure(Instant::now());
            }
        }
        running.kill_and_reap();
    }

    fn park_idle(&self, running: RunningChild) {
        let should_spawn = {
            let mut state = self.state.lock();
            state.clear_active_session();
            state.idle_deadline = Some(Instant::now() + IDLE_SHUTDOWN_TIMEOUT);
            state.running = Some(running);
            if state.reaper_running {
                false
            } else {
                state.reaper_running = true;
                true
            }
        };
        if !should_spawn {
            return;
        }
        let state_arc = self.state.clone();
        let active_pid = self.active_pid.clone();
        let _ = std::thread::Builder::new().name("android-preview-idle-reaper".into()).spawn(move || {
            loop {
                let wait = {
                    let mut state = state_arc.lock();
                    if state.interactive_active || state.running.is_none() {
                        state.reaper_running = false;
                        return;
                    }
                    let Some(deadline) = state.idle_deadline else {
                        state.reaper_running = false;
                        return;
                    };
                    let now = Instant::now();
                    if now >= deadline {
                        let mut child = state.running.take();
                        state.idle_deadline = None;
                        state.reaper_running = false;
                        let shutdown_id = state.next_id;
                        state.next_id = state.next_id.saturating_add(1);
                        drop(state);
                        if let Some(ref mut running) = child {
                            tracing::info!("shutting down idle Android preview worker");
                            let req = serde_json::json!({ "id": shutdown_id, "op": "shutdown" });
                            let _ = write_ndjson(&mut running.stdin, &req);
                            let grace = Instant::now() + SHUTDOWN_GRACE;
                            while Instant::now() < grace {
                                if matches!(running.child.try_wait(), Ok(Some(_))) {
                                    break;
                                }
                                std::thread::sleep(Duration::from_millis(20));
                            }
                            active_pid.store(0, Ordering::Release);
                        }
                        if let Some(running) = child {
                            running.kill_and_reap();
                        }
                        return;
                    }
                    deadline.saturating_duration_since(now).min(Duration::from_secs(5))
                };
                std::thread::sleep(wait);
            }
        });
    }

    fn park_or_recycle(&self, mut running: RunningChild, effective_rss_mb: u64) {
        if should_recycle(running.render_count, effective_rss_mb) {
            tracing::info!(
                renders = running.render_count,
                rss_mb = effective_rss_mb,
                "recycling Android preview worker"
            );
            let shutdown_id = self.next_id();
            let req = serde_json::json!({ "id": shutdown_id, "op": "shutdown" });
            let _ = write_ndjson(&mut running.stdin, &req);
            let deadline = Instant::now() + SHUTDOWN_GRACE;
            while Instant::now() < deadline {
                if matches!(running.child.try_wait(), Ok(Some(_))) {
                    break;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            self.active_pid.store(0, Ordering::Release);
            running.kill_and_reap();
            return;
        }

        self.park_idle(running);
    }

    fn round_trip(
        &self,
        running: &mut RunningChild,
        expected_id: u64,
        req: &serde_json::Value,
        timeout: Duration,
        cancel: &CancellationToken,
    ) -> IdeResult<RoundTrip> {
        write_ndjson(&mut running.stdin, req).map_err(|e| {
            let tail = running.stderr_summary();
            IdeError::internal(format_worker_err(
                "failed to send request to Android preview worker",
                &e.to_string(),
                &tail,
            ))
        })?;

        let started = Instant::now();
        loop {
            if cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            if started.elapsed() >= timeout {
                return Err(IdeError::new(
                    ErrorKind::TimedOut,
                    format!(
                        "Android preview render timed out after {}s; the preview worker was restarted.",
                        timeout.as_secs()
                    ),
                ));
            }
            let remaining = timeout.saturating_sub(started.elapsed());
            let wait = remaining.min(POLL_INTERVAL);
            match running.stdout_rx.recv_timeout(wait) {
                Ok(Ok(line)) => {
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    let resp: RawWorkerResponse = serde_json::from_str(trimmed).map_err(|e| {
                        IdeError::new(
                            ErrorKind::Protocol,
                            format!("invalid NDJSON response from Android preview worker: {e} (line: {trimmed})"),
                        )
                    })?;
                    if resp.id != expected_id as i64 && resp.id != -1 {
                        continue;
                    }
                    if !resp.ok {
                        let msg = resp.error.unwrap_or_else(|| "unknown Android preview render error".into());
                        return Ok(RoundTrip::WorkerError(msg));
                    }
                    return Ok(RoundTrip::Ok(Box::new(resp)));
                }
                Ok(Err(io_err)) => {
                    let tail = running.stderr_summary();
                    return Err(IdeError::internal(format_worker_err(
                        "Android preview worker I/O error",
                        &io_err.to_string(),
                        &tail,
                    )));
                }
                Err(RecvTimeoutError::Timeout) => continue,
                Err(RecvTimeoutError::Disconnected) => {
                    let tail = running.stderr_summary();
                    return Err(IdeError::internal(format_worker_err(
                        "Android preview worker exited unexpectedly",
                        "stdout closed",
                        &tail,
                    )));
                }
            }
        }
    }
}

fn parse_worker_animation_event(line: &str) -> Option<WorkerAnimationEvent> {
    #[derive(Deserialize)]
    struct RawEvent {
        event: String,
        #[serde(default)]
        animation: Option<TrackedAnimation>,
        #[serde(default, rename = "maxDurationMs")]
        max_duration_ms: u64,
        #[serde(default, rename = "animationId")]
        animation_id: Option<String>,
    }
    let parsed: RawEvent = serde_json::from_str(line).ok()?;
    match parsed.event.as_str() {
        "animationSubscribed" => Some(WorkerAnimationEvent::Subscribed {
            animation: parsed.animation?,
            max_duration_ms: parsed.max_duration_ms,
        }),
        "animationUnsubscribed" => Some(WorkerAnimationEvent::Unsubscribed { animation_id: parsed.animation_id? }),
        _ => None,
    }
}

fn spawn_worker_child(
    spec: &SpawnKey,
    event_handler: Arc<Mutex<Option<AnimationEventHandler>>>,
) -> IdeResult<RunningChild> {
    let jars_dir = spec.engine_dir.join("jars");
    let cp_dir = if jars_dir.is_dir() { jars_dir } else { spec.engine_dir.clone() };
    let sep = if cfg!(windows) { ";" } else { ":" };
    let classpath = format!("{}{sep}{}*", spec.helper_jar.display(), cp_dir.join("").display());

    let mut cmd = Command::new(&spec.java);
    prepare(&mut cmd);
    own_group(&mut cmd);
    for arg in PREVIEW_JVM_ARGS {
        cmd.arg(arg);
    }
    cmd.arg("-cp")
        .arg(classpath)
        .arg("ai.openidea.android.preview.Main")
        .arg("--worker")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd.spawn().map_err(|e| {
        IdeError::unavailable(format!("Failed to launch Android preview JVM ({}): {e}", spec.java.display()))
    })?;
    let pid = child.id();
    // On Windows the JVM joins a kill-on-close job: if the host is killed rather than exiting,
    // the job handle closes with it and the worker (plus its frame-server threads) ends too.
    #[cfg(windows)]
    let job = ide_core::process::Job::for_child(&child);
    let stdin = child.stdin.take().ok_or_else(|| IdeError::internal("missing worker stdin pipe"))?;
    let stdout = child.stdout.take().ok_or_else(|| IdeError::internal("missing worker stdout pipe"))?;
    let stderr = child.stderr.take().ok_or_else(|| IdeError::internal("missing worker stderr pipe"))?;

    let (tx, rx) = mpsc::channel();
    std::thread::Builder::new()
        .name(format!("android-preview-stdout-{pid}"))
        .spawn(move || {
            let mut reader = BufReader::new(stdout);
            let mut buf = String::new();
            loop {
                buf.clear();
                match reader.read_line(&mut buf) {
                    Ok(0) => break,
                    Ok(_) => {
                        let trimmed = buf.trim();
                        if let Some(ev) = parse_worker_animation_event(trimmed) {
                            let cb = event_handler.lock().clone();
                            if let Some(cb) = cb {
                                cb(ev);
                            }
                            continue;
                        }
                        if tx.send(Ok(buf.clone())).is_err() {
                            break;
                        }
                    }
                    Err(e) => {
                        let _ = tx.send(Err(e));
                        break;
                    }
                }
            }
        })
        .map_err(|e| IdeError::internal(format!("failed to spawn stdout reader thread: {e}")))?;

    let stderr_tail = Arc::new(Mutex::new(VecDeque::with_capacity(STDERR_TAIL_LINES)));
    let tail_clone = stderr_tail.clone();
    std::thread::Builder::new()
        .name(format!("android-preview-stderr-{pid}"))
        .spawn(move || {
            let reader = BufReader::new(stderr);
            for line in reader.lines().map_while(Result::ok) {
                tracing::debug!(target: "ide_android_preview::worker", "{line}");
                let mut guard = tail_clone.lock();
                if guard.len() >= STDERR_TAIL_LINES {
                    guard.pop_front();
                }
                guard.push_back(line);
            }
        })
        .map_err(|e| IdeError::internal(format!("failed to spawn stderr reader thread: {e}")))?;

    Ok(RunningChild {
        pid,
        child,
        #[cfg(windows)]
        job,
        stdin,
        stdout_rx: rx,
        stderr_tail,
        spawn_key: spec.clone(),
        configured: None,
        render_count: 0,
    })
}

fn write_ndjson(stdin: &mut ChildStdin, req: &serde_json::Value) -> std::io::Result<()> {
    serde_json::to_writer(&mut *stdin, req).map_err(std::io::Error::other)?;
    stdin.write_all(b"\n")?;
    stdin.flush()
}

fn replace_png(src: &Path, dst: &Path) -> std::io::Result<()> {
    if dst.exists() {
        let _ = std::fs::remove_file(dst);
    }
    std::fs::rename(src, dst)
}

fn path_strings(paths: &[PathBuf]) -> Vec<String> {
    paths.iter().map(|p| p.to_string_lossy().into_owned()).collect()
}

/// Prepends a concise, actionable hint for common Compose/layoutlib preview failures while
/// preserving the full original error message for the expandable error banner.
pub fn enrich_preview_error(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains("MISSING_UI_TOOLING") {
        return trimmed.to_owned();
    }
    let lower = trimmed.to_ascii_lowercase();
    let hint = if lower.contains("renderinterruptedexception") || lower.contains("possible infinite loop") {
        Some(
            "Preview timed out due to a possible infinite loop or unbounded recomposition. Check loops, recursion, or state writes during composition.",
        )
    } else if lower.contains("activityresultregistryowner") || lower.contains("rememberlauncherforactivityresult") {
        Some(
            "`rememberLauncherForActivityResult` is unavailable in Preview. Guard it with `LocalInspectionMode.current` or pass a callback parameter.",
        )
    } else if lower.contains("viewmodelstoreowner")
        || lower.contains("hiltviewmodel")
        || lower.contains("koinviewmodel")
        || lower.contains("cannot create an instance of class")
    {
        Some(
            "ViewModel / DI creation is not supported directly in Preview. Pass plain UI state and event lambdas into a stateless composable instead.",
        )
    } else if lower.contains("compositionlocal")
        || lower.contains("no local")
        || (lower.contains("not present") && lower.contains("local"))
    {
        Some(
            "A required `CompositionLocal` is missing in Preview. Provide it via `CompositionLocalProvider(...)` or guard with `LocalInspectionMode.current`.",
        )
    } else if lower.contains("getsystemservice")
        || lower.contains("sqlite")
        || lower.contains("roomdatabase")
        || lower.contains("datastore")
        || lower.contains("sharedpreferences")
        || lower.contains("contentresolver")
    {
        Some(
            "Preview sandbox cannot access Android system services or local storage. Guard with `LocalInspectionMode.current` or pass fake preview data.",
        )
    } else if lower.contains("nosuchmethoderror")
        || lower.contains("nosuchfielderror")
        || lower.contains("noclassdeffounderror")
        || lower.contains("classnotfoundexception")
    {
        Some(
            "Classpath or library version mismatch while loading preview classes. Trigger a full preview rebuild or check Compose/Kotlin dependency versions.",
        )
    } else if lower.contains("inflateexception") {
        Some(
            "Failed to inflate XML layout or custom view. Check custom view constructors and guard runtime-only logic with `isInEditMode`.",
        )
    } else {
        None
    };
    match hint {
        Some(h) => format!("{h}\n{trimmed}"),
        None => trimmed.to_owned(),
    }
}

fn format_worker_err(prefix: &str, detail: &str, stderr_tail: &str) -> String {
    if stderr_tail.trim().is_empty() {
        format!("{prefix}: {detail}")
    } else {
        format!("{prefix}: {detail}\n{stderr_tail}")
    }
}

/// Measures resident set size (MiB) of `pid` from the OS when available.
fn process_rss_mb(pid: u32) -> Option<u64> {
    #[cfg(target_os = "linux")]
    {
        let status = std::fs::read_to_string(format!("/proc/{pid}/status")).ok()?;
        let line = status.lines().find(|l| l.starts_with("VmRSS:"))?;
        let kb: u64 = line.split_whitespace().nth(1)?.parse().ok()?;
        Some(kb / 1024)
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::ProcessStatus::{K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS};
        use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};

        // SAFETY: Win32 handle opened with read-only query rights and closed before return.
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if handle.is_null() {
                return None;
            }
            let mut counters: PROCESS_MEMORY_COUNTERS = std::mem::zeroed();
            counters.cb = std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
            let ok = K32GetProcessMemoryInfo(handle, &mut counters, counters.cb);
            CloseHandle(handle);
            (ok != 0).then_some((counters.WorkingSetSize as u64) / (1024 * 1024))
        }
    }
    #[cfg(target_os = "macos")]
    {
        let out = Command::new("ps").args(["-o", "rss=", "-p", &pid.to_string()]).output().ok()?;
        let kb: u64 = std::str::from_utf8(&out.stdout).ok()?.trim().parse().ok()?;
        Some(kb / 1024)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    {
        let _ = pid;
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_async_animation_events_and_ignores_normal_responses() {
        let sub = r#"{"event":"animationSubscribed","animation":{"id":"anim_1","label":"buttonColor","type":"ANIMATE_X_AS_STATE","states":["Color(0.4, 0.3, 0.6, 1.0)"]},"maxDurationMs":128}"#;
        assert_eq!(
            parse_worker_animation_event(sub),
            Some(WorkerAnimationEvent::Subscribed {
                animation: TrackedAnimation {
                    id: "anim_1".into(),
                    label: "buttonColor".into(),
                    kind: "ANIMATE_X_AS_STATE".into(),
                    states: vec!["Color(0.4, 0.3, 0.6, 1.0)".into()],
                },
                max_duration_ms: 128,
            })
        );

        let unsub = r#"{"event":"animationUnsubscribed","animationId":"anim_1"}"#;
        assert_eq!(
            parse_worker_animation_event(unsub),
            Some(WorkerAnimationEvent::Unsubscribed { animation_id: "anim_1".into() })
        );

        let normal = r#"{"id":1,"ok":true,"hasClock":true,"maxDurationMs":128}"#;
        assert_eq!(parse_worker_animation_event(normal), None);
    }

    #[test]
    fn deserializes_interactive_session_response() {
        let json = r#"{"id":7,"ok":true,"frameUrl":"http://127.0.0.1:54321/frame","streamUrl":"http://127.0.0.1:54321/stream","frameToken":"abc","hasClock":true,"maxDurationMs":250,"framesRendered":12,"idleEntered":false,"animations":[{"id":"anim_1","label":"buttonColor","type":"ANIMATE_X_AS_STATE","states":["A","B"]}],"frameSeq":4,"rssMb":645}"#;
        let raw: RawWorkerResponse = serde_json::from_str(json).unwrap();
        assert_eq!(raw.stream_url.as_deref(), Some("http://127.0.0.1:54321/stream"));
        assert_eq!(raw.frame_token.as_deref(), Some("abc"));
        let info = raw.into_session_info(3);
        assert_eq!(info.session_id, 3);
        assert!(info.has_clock);
        assert_eq!(info.max_duration_ms, 250);
        assert_eq!(info.frames_rendered, 12);
        assert!(!info.idle_entered);
        assert_eq!(info.frame_seq, Some(4));
        assert_eq!(info.animations.len(), 1);
        assert_eq!(info.animations[0].label, "buttonColor");
    }

    #[test]
    fn enriches_common_preview_errors_with_actionable_hints() {
        let loop_err = enrich_preview_error("RenderInterruptedException: Preview render timed out");
        assert!(loop_err.contains("infinite loop"));
        assert!(loop_err.contains("RenderInterruptedException"));

        let vm_err = enrich_preview_error("java.lang.IllegalStateException: No ViewModelStoreOwner was provided");
        assert!(vm_err.contains("stateless composable"));

        let launcher_err =
            enrich_preview_error("No ActivityResultRegistryOwner was provided via LocalActivityResultRegistryOwner");
        assert!(launcher_err.contains("rememberLauncherForActivityResult"));

        let plain = enrich_preview_error("Something completely custom");
        assert_eq!(plain, "Something completely custom");
    }

    #[test]
    fn restart_limiter_allows_three_failures_per_five_minutes_then_blocks() {
        let base = Instant::now();
        let mut limiter = RestartLimiter::new(RESTART_WINDOW, MAX_RESTARTS_IN_WINDOW);
        assert!(limiter.can_restart(base));

        limiter.record_failure(base);
        assert!(limiter.can_restart(base + Duration::from_secs(10)));
        limiter.record_failure(base + Duration::from_secs(10));
        assert!(limiter.can_restart(base + Duration::from_secs(20)));
        limiter.record_failure(base + Duration::from_secs(20));

        // 3 failures within 5 minutes blocks automatic restart.
        assert!(!limiter.can_restart(base + Duration::from_secs(30)));
        assert_eq!(limiter.recent_failures(base + Duration::from_secs(30)), 3);

        // Once the earliest failure ages out of the 5-minute window, restart is allowed again.
        assert!(limiter.can_restart(base + RESTART_WINDOW + Duration::from_secs(1)));

        // Explicit manual reset clears all failures immediately.
        limiter.record_failure(base + RESTART_WINDOW + Duration::from_secs(1));
        limiter.record_failure(base + RESTART_WINDOW + Duration::from_secs(2));
        limiter.reset();
        assert_eq!(limiter.recent_failures(base + RESTART_WINDOW + Duration::from_secs(3)), 0);
        assert!(limiter.can_restart(base + RESTART_WINDOW + Duration::from_secs(3)));
    }

    #[test]
    fn recycle_policy_triggers_at_50_renders_or_over_768_mb_rss() {
        assert!(!should_recycle(0, 200));
        assert!(!should_recycle(49, MAX_RSS_MB_BEFORE_RECYCLE));
        assert!(should_recycle(50, 200));
        assert!(should_recycle(1, MAX_RSS_MB_BEFORE_RECYCLE + 1));
    }

    #[test]
    fn process_rss_reads_current_process() {
        let rss = process_rss_mb(std::process::id());
        assert!(rss.is_some());
    }

    fn spawn_hanging_child() -> RunningChild {
        let mut cmd = if cfg!(windows) {
            let mut c = Command::new("cmd");
            c.args(["/C", "ping -n 30 127.0.0.1 >nul"]);
            c
        } else {
            let mut c = Command::new("sh");
            c.args(["-c", "sleep 30"]);
            c
        };
        prepare(&mut cmd);
        own_group(&mut cmd);
        cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        let mut child = cmd.spawn().unwrap();
        let pid = child.id();
        let stdin = child.stdin.take().unwrap();
        let stdout = child.stdout.take().unwrap();
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            let mut r = BufReader::new(stdout);
            let mut s = String::new();
            let _ = r.read_line(&mut s);
            drop(tx);
        });
        #[cfg(windows)]
        let job = ide_core::process::Job::for_child(&child);
        RunningChild {
            pid,
            child,
            #[cfg(windows)]
            job,
            stdin,
            stdout_rx: rx,
            stderr_tail: Arc::new(Mutex::new(VecDeque::new())),
            spawn_key: SpawnKey {
                java: PathBuf::from("java"),
                helper_jar: PathBuf::from("helper.jar"),
                helper_jar_mtime: None,
                engine_dir: PathBuf::from("engine"),
            },
            configured: None,
            render_count: 0,
        }
    }

    #[test]
    fn timeout_kills_worker_tree_and_records_restart_failure() {
        let worker = PreviewWorker::with_timeout(Duration::from_millis(150));
        let mut child = spawn_hanging_child();
        let pid = child.pid;
        worker.active_pid.store(pid, Ordering::Release);
        assert!(worker.is_running());

        let cancel = CancellationToken::new();
        let req = serde_json::json!({ "id": 1, "op": "render_xml" });
        let err = worker.round_trip(&mut child, 1, &req, Duration::from_millis(150), &cancel).unwrap_err();
        assert_eq!(err.kind, ErrorKind::TimedOut);
        worker.abort_running(child, &err);

        assert!(!worker.is_running());
        assert!(!ide_core::process::process_alive(pid));
        assert_eq!(worker.state.lock().restarts.recent_failures(Instant::now()), 1);
    }

    #[test]
    fn cancel_kills_worker_tree_without_tripping_restart_breaker() {
        let worker = PreviewWorker::with_timeout(Duration::from_secs(15));
        let mut child = spawn_hanging_child();
        let pid = child.pid;
        worker.active_pid.store(pid, Ordering::Release);

        let cancel = CancellationToken::new();
        let cancel_clone = cancel.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(120));
            cancel_clone.cancel();
        });

        let req = serde_json::json!({ "id": 1, "op": "render_xml" });
        let err = worker.round_trip(&mut child, 1, &req, Duration::from_secs(15), &cancel).unwrap_err();
        assert_eq!(err.kind, ErrorKind::Cancelled);
        worker.abort_running(child, &err);

        assert!(!worker.is_running());
        assert!(!ide_core::process::process_alive(pid));
        assert_eq!(worker.state.lock().restarts.recent_failures(Instant::now()), 0);
    }
}
