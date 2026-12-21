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

/// Resident memory ceiling (1.5 GiB) after which the worker recycles cleanly.
pub const MAX_RSS_MB_BEFORE_RECYCLE: u64 = 1536;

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

/// Result returned by a single worker render call.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WorkerRenderResult {
    pub png_path: PathBuf,
    pub width: u32,
    pub height: u32,
    pub diagnostics: Vec<PreviewDiagnostic>,
    pub filtered_stub_count: u32,
    pub rss_mb: u64,
}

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

struct WorkerState {
    running: Option<RunningChild>,
    restarts: RestartLimiter,
    next_id: u64,
}

/// Resident JVM worker scoped to one open project.
pub struct PreviewWorker {
    render_lock: Mutex<()>,
    state: Mutex<WorkerState>,
    active_pid: AtomicU32,
    timeout: Duration,
    temp_seq: AtomicU64,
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
    #[serde(default)]
    previews: Vec<ComposePreviewItem>,
    #[serde(default, rename = "rssMb")]
    rss_mb: u64,
}

#[derive(Debug)]
enum RoundTrip {
    Ok(RawWorkerResponse),
    WorkerError(String),
}

impl PreviewWorker {
    pub fn new() -> Self {
        Self::with_timeout(XML_RENDER_TIMEOUT)
    }

    pub fn with_timeout(timeout: Duration) -> Self {
        Self {
            render_lock: Mutex::new(()),
            state: Mutex::new(WorkerState {
                running: None,
                restarts: RestartLimiter::new(RESTART_WINDOW, MAX_RESTARTS_IN_WINDOW),
                next_id: 1,
            }),
            active_pid: AtomicU32::new(0),
            timeout,
            temp_seq: AtomicU64::new(1),
        }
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
        if let Some(mut state) = self.state.try_lock()
            && let Some(running) = state.running.take()
        {
            running.kill_and_reap();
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
                self.state.lock().running = Some(running);
                Ok(resp.previews)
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

    fn take_and_configure(
        &self,
        spec: &WorkerLaunchSpec,
        timeout: Duration,
        allow_restart_reset: bool,
        cancel: &CancellationToken,
    ) -> IdeResult<RunningChild> {
        let spawn_key = SpawnKey {
            java: spec.java.clone(),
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
            Ok(RoundTrip::Ok(resp)) => resp,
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

        let running = spawn_worker_child(spawn_key)?;
        self.active_pid.store(running.pid, Ordering::Release);
        Ok(running)
    }

    fn abort_running(&self, running: RunningChild, err: &IdeError) {
        self.active_pid.store(0, Ordering::Release);
        running.kill_and_reap();
        if err.kind != ErrorKind::Cancelled {
            self.state.lock().restarts.record_failure(Instant::now());
        }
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

        self.state.lock().running = Some(running);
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
                    return Ok(RoundTrip::Ok(resp));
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

fn spawn_worker_child(spec: &SpawnKey) -> IdeResult<RunningChild> {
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
    fn recycle_policy_triggers_at_50_renders_or_over_1536_mb_rss() {
        assert!(!should_recycle(0, 200));
        assert!(!should_recycle(49, 1536));
        assert!(should_recycle(50, 200));
        assert!(should_recycle(1, 1537));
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
        RunningChild {
            pid,
            child,
            stdin,
            stdout_rx: rx,
            stderr_tail: Arc::new(Mutex::new(VecDeque::new())),
            spawn_key: SpawnKey {
                java: PathBuf::from("java"),
                helper_jar: PathBuf::from("helper.jar"),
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
