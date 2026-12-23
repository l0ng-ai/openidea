//! One debug session: the adapter connection, its capabilities, the event
//! loop translating DAP events into `IdeEvent::Debug`, and reverse requests.

use crate::adapter::AdapterSpec;
use crate::connection::{Connection, DapError, Incoming};
use crate::exception_classes::Unsupported;
use crate::kotlin_lsp;
use crate::{
    Breakpoint, BreakpointState, DataBreakpoint, DebugManager, ExceptionClassBreakpoint, FunctionBreakpoint,
    SessionOwner,
};
use ide_core::event::DebugEvent;
#[cfg(unix)]
use ide_core::process::process_tree;
use ide_core::{DebugSessionId, IdeEvent, RunId, TaskId};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::sync::Weak;
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicI64, Ordering};
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Child;
use tokio::sync::{mpsc, watch};

/// What has to be re-sent on the next stop.
#[derive(Default)]
pub(crate) struct PendingRestore {
    pub files: BTreeSet<PathBuf>,
    pub functions: bool,
    pub data: bool,
}

pub(crate) enum MetricsTarget {
    Launched,
    Requested(u32),
    Unavailable,
}

pub(crate) struct Session {
    pub id: DebugSessionId,
    /// Who started the session (inherited by child sessions); all its events go to the owner's sink.
    pub owner: SessionOwner,
    pub name: String,
    pub adapter: String,
    pub parent: Option<DebugSessionId>,
    pub request: String,
    pub conn: Connection,
    pub spec: AdapterSpec,
    /// TCP port of a server-mode adapter (for `startDebugging` child sessions).
    pub port: Option<u16>,
    pub caps: Mutex<Value>,
    pub adapter_process: Mutex<Option<Child>>,
    /// The administrator helper running the adapter and its program (elevated sessions).
    pub elevated: Mutex<Option<Arc<ide_core::elevated::ElevatedProcess>>>,
    /// Processes started for `runInTerminal`.
    pub debuggees: Mutex<Vec<Child>>,
    /// The terminal a `runInTerminal` program runs in: typed input goes to it.
    pub program: Mutex<Option<ProgramTerminal>>,
    /// The job object over the adapter and everything it started: the program an adapter
    /// like java-debug launches is its child, so a forced stop (and the session's
    /// cleanup) ends the whole tree even when the adapter exited first and the reported
    /// pid no longer names it. `None` when the assignment failed; the kill then falls
    /// back to the captured process tree.
    #[cfg(windows)]
    pub job: Mutex<Option<ide_core::process::Job>>,
    /// Set once `configurationDone` was sent; breakpoint updates go out live after that.
    pub configured: AtomicBool,
    /// Set once the adapter answered `launch` / `attach`, after the configuration.
    pub launched: watch::Sender<bool>,
    pub initialized: watch::Sender<bool>,
    pub startup_cancel: ide_core::CancellationToken,
    pub output_drained: watch::Sender<bool>,
    pub terminated: AtomicBool,
    /// Set when the adapter reported the program's exit, so a Stop does not report it twice.
    pub exited: AtomicBool,
    /// Set by a second Stop: the one waiting for the program kills it instead.
    pub stop_force: AtomicBool,
    /// Exit code and signal a Stop of this session's own program ended it with, for adapters
    /// (java-debug) that send `terminated` without `exited` when their program is signalled.
    pub stop_exit_code: AtomicI32,
    pub stop_signal: AtomicI32,
    /// `systemProcessId` from the adapter's `process` event: the program being debugged.
    pub debuggee_pid: AtomicI64,
    pub local_adapter: bool,
    pub launch_rooted: bool,
    pub metrics_target: MetricsTarget,
    /// Positive for a local target, zero while unknown, negative when the adapter
    /// reports a non-local process and its descendants must also be excluded.
    pub metrics_pid: AtomicI64,
    /// The JVM an app-launched (Kotlin) session started, or the local JVM an attach session
    /// found by its JDWP port. Separate from `debuggee_pid`, which decides how Stop signals the
    /// program and is 0 for Kotlin.
    pub jvm_pid: AtomicI64,
    /// JDWP port of an attach to a local JVM, to look the JVM up again; unset for a remote one.
    pub jdwp_port: std::sync::OnceLock<u16>,
    /// The attach goes through the listen-mode relay of [`crate::jdwp::listen_for_jvm`].
    pub listen_relay: AtomicBool,
    /// A Python Debug Server session whose program's debugpy version is checked on its first stop.
    pub(crate) debugpy_version_unchecked: AtomicBool,
    pub suspended: Suspension,
    pub frame_sources: crate::frame_source::Sources,
    pub java_evaluate_frames: Mutex<crate::java_evaluate::Frames>,
    /// Pids signalled for the current stop: the reported pid and everything it started (an
    /// adapter may report the launcher shell, whose child is the program).
    #[cfg_attr(not(unix), allow(dead_code))]
    pub stop_pids: parking_lot::Mutex<Vec<i32>>,
    #[cfg(windows)]
    pub stop_tree: Mutex<Option<ide_core::process::ProcessTree>>,
    /// Breakpoints replaced for run to cursor / force stepping, restored on the next stop.
    pub pending_restore: Mutex<PendingRestore>,
    /// Adapter breakpoint id → (file, index in the stored list).
    pub breakpoint_ids: Mutex<HashMap<i64, (PathBuf, usize)>>,
    /// Adapter breakpoint id, index in the stored list and name of each method breakpoint.
    /// java-debug gives overloads (the same name) one id.
    function_ids: Mutex<Vec<(i64, usize, String)>>,
    /// The same for field watchpoints, with their data id.
    data_ids: Mutex<Vec<(i64, usize, String)>>,
    /// Resolved path → the path as the IDE knows it, for adapters given resolved paths.
    resolved_paths: Mutex<HashMap<PathBuf, PathBuf>>,
    progress: Mutex<HashMap<String, TaskId>>,
    /// Relay between a Kotlin adapter and its JVM. Dropping it closes both sockets.
    pub jdwp_link: parking_lot::Mutex<Option<ide_jdwp::JdwpLink>>,
    /// The `type` of the launch or attach request (js-debug's `pwa-node`, `pwa-chrome`); a child
    /// session's comes from the configuration the adapter started it with.
    pub launch_type: std::sync::OnceLock<String>,
    /// The response rules of a page once a connection applies them (`js_cdp::serve`).
    /// Dropped with the session, which switches the browser's interception off.
    pub js_overrides: tokio::sync::Mutex<Option<tokio::sync::watch::Sender<Vec<crate::JsResponseRule>>>>,
    /// The file js-debug records the page's CPU profile into, while one is being recorded.
    pub js_profile: parking_lot::Mutex<Option<std::path::PathBuf>>,
    /// The device of the app `flutter debug_adapter` announced, once it did: the Dart adapter
    /// sends the same `dart.*` events.
    pub flutter_app: std::sync::OnceLock<Option<String>>,
    pub jvm_inspector: parking_lot::Mutex<Option<Arc<dyn ide_jvm_inspect::JvmInspector>>>,
    /// One inspector request per session at a time.
    pub inspect_lock: tokio::sync::Mutex<()>,
    /// Cancelled when the session ends, so a request still waiting on the inspector lets go of
    /// it (and of the JDWP link it holds).
    pub ended: ide_core::CancellationToken,
    /// `hostName` (empty when absent) and `port` of the session's `attach` request, as the IDE
    /// was given them: Kotlin then replaces them with the link's. Unlike `jdwp_port`, also set
    /// for a remote JVM.
    pub attach_target: std::sync::OnceLock<(String, u16)>,
    /// Set once `configure` has recorded where the program's JVM is (the fields above, the
    /// Kotlin link), just before the `launch`/`attach` request goes out.
    pub jvm_located: watch::Sender<bool>,
    pub kotlin_mirror: Mutex<Option<crate::kotlin::SourceMirror>>,
    pub(crate) dotnet: Mutex<crate::dotnet_symbols::DotnetState>,
    pub jvm_memory: tokio::sync::Mutex<crate::JvmMemoryState>,
    /// The run whose JVM this session attached to (Debug of a build tool's run, Attach to
    /// Process on a run): that run's thread dumps go through this session.
    pub run: Option<RunId>,
    /// Delve's `core` mode: the session shows a crashed program's memory, nothing runs.
    pub core_dump: bool,
    pub stream_tracer: parking_lot::Mutex<Option<Arc<dyn ide_jvm_inspect::StreamTracer>>>,
    pub(crate) class_redefiner: parking_lot::Mutex<Option<Arc<dyn ide_jvm_inspect::ClassRedefiner>>>,
    pub(crate) hot_swap: Arc<tokio::sync::Mutex<crate::hot_swap::HotSwap>>,
    /// Given at start: the class breakpoints must be armed before `configurationDone`.
    pub(crate) exception_classes: Option<Arc<dyn ide_jvm_inspect::ExceptionClassBreakpoints>>,
    /// A notebook kernel's session: the prefix of its notebook's cell URIs (`…/a.ipynb#`).
    pub(crate) notebook_cells: Option<String>,
    /// Held from `setExceptionBreakpoints`, which drops the class breakpoints, until they are
    /// armed again, so that the last list armed is the manager's.
    pub(crate) exception_turn: tokio::sync::Mutex<()>,
    /// The startup's exception breakpoints are out: a later list needs a request of its own.
    pub(crate) exceptions_sent: AtomicBool,
    /// What the Debug console has said about exception breakpoints on a class.
    pub(crate) exception_notes: Mutex<Vec<(Unsupported, ExceptionClassBreakpoint)>>,
    pub(crate) stream_trace: parking_lot::Mutex<Option<crate::stream_trace::ActiveTrace>>,
    /// The last trace that finished, until the stop its records were read in ends.
    pub(crate) stream_trace_done: parking_lot::Mutex<Option<crate::stream_trace::DoneTrace>>,
    /// Used only by a kotlin-lsp session: see [`Session::kotlin_lsp_quirks`].
    pub(crate) quirks: kotlin_lsp::Quirks,
    pub(crate) unity_startup_activity: Mutex<Instant>,
    /// Temporary pathing jars / argfiles created for this session; removed on stop/drop.
    temp_files: Mutex<Vec<TempFile>>,
    /// The command line the console shows for a JVM the IDE itself starts (java-analyzer's
    /// `runInTerminal`, Kotlin), held back until then: the console shows the line actually run,
    /// with its shortened classpath, as Run's does. See [`Session::print_launch_echo`].
    pub(crate) launch_echo: Mutex<Option<String>>,
}

struct TempFile(PathBuf);

impl Drop for TempFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// Which threads of the program are suspended: each from its `stopped` event until a
/// `continued` event or a successful resume/step request for it. Never cleared elsewhere, since
/// a stale "suspended" only makes a later check refuse. fwcd and java-debug stop a breakpoint's
/// thread alone, so a thread can run while another stays stopped.
///
/// A resume reply ends only the stops taken before the request was sent: a thread's next
/// `stopped` event can overtake the reply. The check and the removal happen under one lock, so
/// no stop can land between them and be lost.
#[derive(Default)]
pub(crate) struct Suspension(Mutex<Stops>);

#[derive(Default)]
struct Stops {
    /// Counts stops, and moves back to an earlier stopped thread: an object read under one
    /// ticket is stale under another.
    ticket: u64,
    /// Threads stopped alone by their event, oldest first, with the ticket of that stop.
    threads: Vec<(i64, u64)>,
    /// The ticket of a stop of every thread (`allThreadsStopped`, or no thread id): any resume
    /// ends it.
    all: Option<u64>,
}

impl Stops {
    fn latest(&self) -> Option<u64> {
        self.threads.last().map(|&(_, ticket)| ticket).max(self.all)
    }

    fn thread_ticket(&self, thread: i64) -> Option<u64> {
        self.threads.iter().find(|&&(id, _)| id == thread).map(|&(_, ticket)| ticket).max(self.all)
    }

    /// Ends the stops taken by ticket `upto` of `thread`, or of every thread.
    /// Returns whether any stop was removed.
    fn release(&mut self, thread: Option<i64>, every: bool, upto: u64) -> bool {
        let latest = self.latest();
        let before = (self.all, self.threads.len());
        if every || thread.is_none() || self.all.is_some_and(|t| t <= upto) {
            self.all = self.all.filter(|&t| t > upto);
            self.threads.retain(|&(_, t)| t > upto);
        } else {
            self.threads.retain(|&(id, t)| Some(id) != thread || t > upto);
        }
        let changed = (self.all, self.threads.len()) != before;
        // Back on an earlier thread's stop, as the JDWP link moves to it with a new generation.
        let now = self.latest();
        if now.is_some() && now != latest {
            self.ticket += 1;
        }
        changed
    }

    /// Whether a stop taken after `after` would be undone by a synthetic `continued` event for
    /// `thread` (or for every thread when `every` is set).
    fn superseded(&self, thread: i64, every: bool, after: u64) -> bool {
        if self.all.is_some_and(|t| t > after) {
            return true;
        }
        if every {
            self.threads.iter().any(|&(_, t)| t > after)
        } else {
            self.threads.iter().any(|&(id, t)| id == thread && t > after)
        }
    }
}

impl Suspension {
    /// Whether some thread is stopped.
    pub fn get(&self) -> bool {
        let stops = self.0.lock();
        stops.all.is_some() || !stops.threads.is_empty()
    }

    /// The most recently stopped individual thread, when the stop named one. A stop of every
    /// thread (`allThreadsStopped`) names none, so callers fall back to the adapter's first thread.
    pub fn stopped_thread(&self) -> Option<i64> {
        let stops = self.0.lock();
        let latest = stops.latest()?;
        stops.threads.iter().find(|&&(_, ticket)| ticket == latest).map(|&(id, _)| id)
    }

    /// A `stopped` event; `all`: its `allThreadsStopped`.
    pub fn stopped(&self, thread: Option<i64>, all: bool) {
        let mut stops = self.0.lock();
        stops.ticket += 1;
        let ticket = stops.ticket;
        match thread.filter(|_| !all) {
            Some(thread) => {
                stops.threads.retain(|&(id, _)| id != thread);
                stops.threads.push((thread, ticket));
            }
            None => stops.all = Some(ticket),
        }
    }

    /// Runs `emit` under the suspension lock so a synthetic `continued` from a resume reply cannot
    /// be emitted after a `stopped` event once that stop has been recorded.
    pub fn emit_synced(&self, emit: impl FnOnce()) {
        let _stops = self.0.lock();
        emit();
    }

    /// A `continued` event; `all`: its `allThreadsContinued`. Runs `emit` under the same lock so
    /// synthetic `continued` events from resume replies stay ordered against it.
    pub fn continued_and_emit(&self, thread: Option<i64>, all: bool, emit: impl FnOnce()) {
        let mut stops = self.0.lock();
        stops.release(thread, all, u64::MAX);
        emit();
    }

    #[cfg(test)]
    pub fn continued(&self, thread: Option<i64>, all: bool) {
        self.continued_and_emit(thread, all, || {});
    }

    /// Take before sending a resume-like request and pass to [`Self::resumed_and_emit`].
    pub fn ticket(&self) -> u64 {
        self.0.lock().ticket
    }

    /// The suspension that owns this thread's stack and variable references.
    pub fn thread_ticket(&self, thread: i64) -> Option<u64> {
        let stops = self.0.lock();
        stops.thread_ticket(thread)
    }

    /// The ticket of a stop of `thread` (its own or every thread's) taken after ticket `after`.
    pub fn stopped_since(&self, thread: i64, after: u64) -> Option<u64> {
        let stops = self.0.lock();
        stops.thread_ticket(thread).filter(|&ticket| ticket > after)
    }

    /// After a successful resume-like request for `thread`; `all`: every thread ran.
    /// Runs `emit` under the lock only when a prior stop was ended and no newer stop superseded it.
    pub fn resumed_and_emit(&self, ticket: u64, thread: i64, all: bool, emit: impl FnOnce()) {
        let mut stops = self.0.lock();
        let superseded = stops.superseded(thread, all, ticket);
        let released = stops.release(Some(thread), all, ticket);
        if released && !superseded {
            emit();
        }
    }

    #[cfg(test)]
    pub fn resumed(&self, ticket: u64, thread: i64, all: bool) {
        self.resumed_and_emit(ticket, thread, all, || {});
    }
}

/// Adapters that only match files by their resolved path: Godot maps a script to
/// `res://` by prefix and silently never stops at a breakpoint set through a
/// symlinked path (`/tmp/game` while the editor has `/private/tmp/game`).
const RESOLVES_PATHS: &[&str] = &["godot"];

/// LLDB answers a breakpoint it can't bind yet with no reason: the code may simply not be loaded.
const NATIVE_ADAPTERS: &[&str] = &["lldb-dap", "codelldb"];
/// One literal: the UI looks it up in the text catalogs to translate it.
pub(crate) const UNBOUND_NATIVE: &str = "No loaded code at this line yet. If it stays unbound after its module loads, the debug info may record this file under another path (through a symlink, or /tmp for /private/tmp): set a source map from that path to this one";

impl Session {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        id: DebugSessionId,
        owner: SessionOwner,
        name: String,
        adapter: String,
        parent: Option<DebugSessionId>,
        request: String,
        conn: Connection,
        spec: AdapterSpec,
        port: Option<u16>,
        child: Option<Child>,
        elevated: Option<Arc<ide_core::elevated::ElevatedProcess>>,
    ) -> Self {
        // Before `child` moves into the session: the adapter is the root of the job, so
        // everything it starts (java-debug's JVM) is in there by inheritance.
        #[cfg(windows)]
        let job = child.as_ref().and_then(tokio::process::Child::id).and_then(ide_core::process::Job::for_pid);
        Self {
            id,
            owner,
            name,
            adapter,
            parent,
            request,
            conn,
            spec,
            port,
            caps: Mutex::new(Value::Null),
            adapter_process: Mutex::new(child),
            elevated: Mutex::new(elevated),
            debuggees: Mutex::new(Vec::new()),
            program: Mutex::new(None),
            #[cfg(windows)]
            job: Mutex::new(job),
            configured: AtomicBool::new(false),
            launched: watch::channel(false).0,
            initialized: watch::channel(false).0,
            startup_cancel: ide_core::CancellationToken::new(),
            output_drained: watch::channel(true).0,
            terminated: AtomicBool::new(false),
            exited: AtomicBool::new(false),
            stop_force: AtomicBool::new(false),
            stop_exit_code: AtomicI32::new(0),
            stop_signal: AtomicI32::new(0),
            debuggee_pid: AtomicI64::new(0),
            local_adapter: false,
            launch_rooted: false,
            metrics_target: MetricsTarget::Unavailable,
            metrics_pid: AtomicI64::new(0),
            jvm_pid: AtomicI64::new(0),
            jdwp_port: std::sync::OnceLock::new(),
            listen_relay: AtomicBool::new(false),
            debugpy_version_unchecked: AtomicBool::new(false),
            suspended: Suspension::default(),
            frame_sources: Default::default(),
            java_evaluate_frames: Mutex::default(),
            stop_pids: parking_lot::Mutex::new(Vec::new()),
            #[cfg(windows)]
            stop_tree: Mutex::new(None),
            pending_restore: Mutex::default(),
            breakpoint_ids: Mutex::new(HashMap::new()),
            function_ids: Mutex::default(),
            data_ids: Mutex::default(),
            resolved_paths: Mutex::new(HashMap::new()),
            progress: Mutex::new(HashMap::new()),
            jdwp_link: parking_lot::Mutex::new(None),
            launch_type: std::sync::OnceLock::new(),
            js_overrides: tokio::sync::Mutex::new(None),
            js_profile: parking_lot::Mutex::new(None),
            flutter_app: std::sync::OnceLock::new(),
            jvm_inspector: parking_lot::Mutex::new(None),
            inspect_lock: tokio::sync::Mutex::default(),
            ended: ide_core::CancellationToken::new(),
            attach_target: std::sync::OnceLock::new(),
            jvm_located: watch::channel(false).0,
            kotlin_mirror: Mutex::new(None),
            dotnet: Mutex::default(),
            jvm_memory: tokio::sync::Mutex::default(),
            run: None,
            core_dump: false,
            stream_tracer: parking_lot::Mutex::new(None),
            class_redefiner: parking_lot::Mutex::new(None),
            hot_swap: Arc::default(),
            exception_classes: None,
            notebook_cells: None,
            exception_turn: tokio::sync::Mutex::default(),
            exceptions_sent: AtomicBool::new(false),
            exception_notes: Mutex::default(),
            stream_trace: parking_lot::Mutex::new(None),
            stream_trace_done: parking_lot::Mutex::new(None),
            quirks: kotlin_lsp::Quirks::default(),
            unity_startup_activity: Mutex::new(Instant::now()),
            temp_files: Mutex::new(Vec::new()),
            launch_echo: Mutex::new(None),
        }
    }

    /// Prints the command line held back in `launch_echo`, once: `actual`, the line the IDE
    /// runs, when it starts the program itself, else the one the launch planned.
    pub(crate) fn print_launch_echo(&self, actual: Option<(&str, &[String])>) {
        let Some(planned) = self.launch_echo.lock().take() else { return };
        let line = actual.map_or(planned, |(program, args)| command_line_text(program, args));
        self.emit(DebugEvent::Output { category: "console".into(), output: format!("{line}\n") });
    }

    pub fn kotlin_lsp_quirks(&self) -> Option<&kotlin_lsp::Quirks> {
        (self.adapter == kotlin_lsp::ADAPTER).then_some(&self.quirks)
    }

    /// Call before sending a request for thread `id`.
    pub fn check_thread(&self, id: i64) -> ide_core::IdeResult<()> {
        match self.kotlin_lsp_quirks() {
            Some(quirks) => quirks.check_thread(self.suspended.ticket(), self.suspended.get(), id),
            None => Ok(()),
        }
    }

    pub fn record_process(&self, body: &Value) {
        let int = |key: &str| body.get(key).and_then(Value::as_i64);
        let pid = int("systemProcessId").or_else(|| int("processId")).filter(|p| *p > 0);
        let local = matches!(body.get("isLocalProcess"), None | Some(Value::Bool(true)));
        self.record_debuggee_pid(pid, local);
    }

    pub fn record_debuggee_pid(&self, pid: Option<i64>, local: bool) {
        let metrics = if !local || !self.local_adapter {
            -1
        } else {
            match self.metrics_target {
                MetricsTarget::Launched => pid.unwrap_or(0),
                MetricsTarget::Requested(expected) => pid.filter(|&p| p == i64::from(expected)).unwrap_or(0),
                MetricsTarget::Unavailable => 0,
            }
        };
        self.metrics_pid.store(metrics, Ordering::Release);
        if let Some(pid) = pid {
            self.debuggee_pid.store(pid, Ordering::Release);
        }
    }

    pub fn emit(&self, event: DebugEvent) {
        self.owner.sink.emit(IdeEvent::Debug { session: self.id, event });
    }

    /// Completes a successful resume or step reply (`ticket` taken before the request): ends the
    /// prior stops and emits a synthetic `continued` event unless an adapter event already ended
    /// them or a newer `stopped` event superseded it.
    pub(crate) fn finish_resume(&self, ticket: u64, thread_id: i64, all: bool) {
        self.suspended.resumed_and_emit(ticket, thread_id, all, || {
            self.emit(DebugEvent::Continued { thread_id, all_threads_continued: all });
        });
        crate::stream_trace::release_done(self);
    }

    /// `path` as sent to the adapter (resolved for [`RESOLVES_PATHS`] adapters).
    pub fn adapter_path(&self, path: &Path) -> PathBuf {
        if let Some(path) = self.kotlin_mirror.lock().as_ref().and_then(|m| m.adapter_path(path)) {
            return path;
        }
        if self.adapter == crate::dotnet_symbols::ADAPTER
            && let Some(doc) = crate::dotnet_symbols::breakpoint_document(path)
        {
            return doc;
        }
        if self.adapter == "java-debug" || (cfg!(windows) && self.adapter == "netcoredbg") {
            let native = windows_source_path(&path.to_string_lossy());
            self.resolved_paths.lock().insert(native.clone(), path.to_path_buf());
            return native;
        }
        if !RESOLVES_PATHS.contains(&self.adapter.as_str()) {
            return path.to_path_buf();
        }
        match std::fs::canonicalize(path) {
            Ok(real) if real != path => {
                self.resolved_paths.lock().insert(real.clone(), path.to_path_buf());
                real
            }
            _ => path.to_path_buf(),
        }
    }

    /// A path from the adapter as the IDE knows it (undoes [`Session::adapter_path`]).
    pub fn client_path(&self, path: &str) -> Option<PathBuf> {
        if self.adapter == kotlin_lsp::ADAPTER
            && let Some(path) = kotlin_lsp::source_path(path)
        {
            return Some(path);
        }
        if let Some(real) = self.kotlin_mirror.lock().as_ref().and_then(|m| m.client_path(Path::new(path))) {
            return Some(real);
        }
        let key = if self.adapter == "java-debug" || (cfg!(windows) && self.adapter == "netcoredbg") {
            windows_source_path(path)
        } else {
            PathBuf::from(path)
        };
        self.resolved_paths.lock().get(&key).cloned().or_else(|| {
            (self.adapter == "java-debug" && is_windows_source_path(path))
                .then(|| PathBuf::from(path.replace('\\', "/")))
        })
    }

    pub fn supports(&self, cap: &str) -> bool {
        self.caps.lock().get(cap).and_then(Value::as_bool).unwrap_or(false)
    }

    /// Sends the breakpoints of one file (disabled ones omitted, plus an optional
    /// temporary line) and returns verification states aligned with `breakpoints`.
    /// Whether this session gets the breakpoints of `path`: a notebook cell's go only to the
    /// session of that notebook's kernel, which knows the cell's code. A core dump gets none.
    pub(crate) fn takes(&self, path: &Path) -> bool {
        if self.core_dump {
            return false;
        }
        let path = path.to_string_lossy();
        !path.starts_with(crate::NOTEBOOK_CELL_SCHEME)
            || self.notebook_cells.as_deref().is_some_and(|cells| path.starts_with(cells))
    }

    pub async fn send_breakpoints(
        &self,
        path: &Path,
        breakpoints: &[Breakpoint],
        temp_line: Option<u32>,
    ) -> Result<Vec<BreakpointState>, DapError> {
        let enabled: Vec<usize> = (0..breakpoints.len()).filter(|&i| breakpoints[i].enabled).collect();
        let mut source_bps: Vec<Value> = enabled
            .iter()
            .map(|&i| {
                let b = &breakpoints[i];
                let mut v = json!({ "line": b.line + 1 });
                if let Some(c) = b.condition.as_deref().filter(|c| !c.trim().is_empty()) {
                    v["condition"] = c.into();
                }
                if let Some(c) = b.hit_condition.as_deref().filter(|c| !c.trim().is_empty()) {
                    v["hitCondition"] = c.into();
                }
                if let Some(m) = b.log_message.as_deref().filter(|m| !m.is_empty()) {
                    v["logMessage"] = m.into();
                }
                if b.suspend_thread {
                    v["suspendPolicy"] = "thread".into();
                }
                v
            })
            .collect();
        if let Some(line) = temp_line
            && !enabled.iter().any(|&i| breakpoints[i].line == line)
        {
            source_bps.push(json!({ "line": line + 1 }));
        }
        let name = path.file_name().map(|n| n.to_string_lossy().into_owned());
        let body = self
            .conn
            .request_timeout(
                "setBreakpoints",
                json!({
                    "source": { "path": self.adapter_path(path), "name": name },
                    "breakpoints": source_bps,
                    "sourceModified": false,
                }),
                Duration::from_secs(10),
            )
            .await?;
        let returned = body.get("breakpoints").and_then(Value::as_array).cloned().unwrap_or_default();
        let mut ids = self.breakpoint_ids.lock();
        ids.retain(|_, (p, _)| p != path);
        let mut states: Vec<BreakpointState> = breakpoints
            .iter()
            .map(|b| BreakpointState {
                line: b.line,
                verified: false,
                message: (!b.enabled).then(|| "Disabled".to_owned()),
            })
            .collect();
        for (k, &i) in enabled.iter().enumerate() {
            let Some(r) = returned.get(k) else { continue };
            if let Some(id) = r.get("id").and_then(Value::as_i64) {
                ids.insert(id, (path.to_path_buf(), i));
            }
            states[i] = state_from(r, breakpoints[i].line);
            if !states[i].verified && states[i].message.is_none() && NATIVE_ADAPTERS.contains(&self.adapter.as_str()) {
                states[i].message = Some(UNBOUND_NATIVE.to_owned());
            }
        }
        Ok(states)
    }

    /// Sends method breakpoints (disabled ones omitted); states aligned with `list`.
    pub async fn send_function_breakpoints(
        &self,
        list: &[FunctionBreakpoint],
    ) -> Result<Vec<BreakpointState>, DapError> {
        let enabled: Vec<usize> = (0..list.len()).filter(|&i| list[i].enabled).collect();
        let sent: Vec<Value> = enabled
            .iter()
            .map(|&i| {
                let b = &list[i];
                let mut v = json!({ "name": b.name });
                with_conditions(&mut v, b.condition.as_deref(), b.hit_condition.as_deref());
                v
            })
            .collect();
        let body = self
            .conn
            .request_timeout("setFunctionBreakpoints", json!({ "breakpoints": sent }), Duration::from_secs(10))
            .await?;
        *self.function_ids.lock() = returned_ids(&body, enabled.iter().map(|&i| (i, &list[i].name)));
        Ok(align_states(list.iter().map(|b| b.enabled), &enabled, &body))
    }

    /// Sends field watchpoints (disabled ones omitted); states aligned with `list`.
    pub async fn send_data_breakpoints(&self, list: &[DataBreakpoint]) -> Result<Vec<BreakpointState>, DapError> {
        let enabled: Vec<usize> = (0..list.len()).filter(|&i| list[i].enabled).collect();
        let sent: Vec<Value> = enabled
            .iter()
            .map(|&i| {
                let b = &list[i];
                let mut v = json!({ "dataId": b.data_id });
                if let Some(a) = b.access_type.as_deref().filter(|a| !a.is_empty()) {
                    v["accessType"] = a.into();
                }
                with_conditions(&mut v, b.condition.as_deref(), b.hit_condition.as_deref());
                v
            })
            .collect();
        let body = self
            .conn
            .request_timeout("setDataBreakpoints", json!({ "breakpoints": sent }), Duration::from_secs(10))
            .await?;
        *self.data_ids.lock() = returned_ids(&body, enabled.iter().map(|&i| (i, &list[i].data_id)));
        Ok(align_states(list.iter().map(|b| b.enabled), &enabled, &body))
    }

    /// Kills the adapter and every debuggee we started.
    pub fn kill_processes(&self) {
        self.ended.cancel();
        // The inspector holds a clone of the link, so both go.
        self.jvm_inspector.lock().take();
        self.jdwp_link.lock().take();
        #[cfg(unix)]
        if self.request == "launch" {
            for group in launch_groups(self) {
                ide_core::process::kill_tree_of(group as u32);
            }
        }
        // The job first: it ends the adapter and everything it started (the program
        // java-debug launched is its child), members included that the stop's captured
        // tree never saw. An empty job is unaffected, and whatever survives this session
        // dies when the handle closes (`KILL_ON_JOB_CLOSE`).
        #[cfg(windows)]
        if let Some(job) = self.job.lock().as_ref() {
            job.terminate();
        }
        #[cfg(windows)]
        if let Some(tree) = self.stop_tree.lock().as_ref() {
            tree.terminate();
        }
        if let Some(mut c) = self.adapter_process.lock().take() {
            if self.adapter == "rdbg"
                && let Some(pid) = c.id()
            {
                ide_core::process::kill_tree_of(pid);
            }
            let _ = c.start_kill();
        }
        if let Some(elevated) = self.elevated.lock().take() {
            elevated.kill();
        }
        for mut c in std::mem::take(&mut *self.debuggees.lock()) {
            let _ = c.start_kill();
        }
        if let Some(mut program) = self.program.lock().take() {
            program.kill();
        }
        self.temp_files.lock().clear();
    }
}

/// How long Stop waits for a launched program to exit before reporting the session ended.
pub(crate) const DEBUGGEE_EXIT_WAIT: Duration = Duration::from_secs(10);
/// How long a stop waits for a killed program to be gone (Windows ends processes asynchronously).
#[cfg(windows)]
const DEBUGGEE_KILL_WAIT: Duration = Duration::from_secs(5);

pub(crate) async fn remember_debuggee(s: &Arc<Session>) {
    if s.elevated.lock().is_some() {
        return;
    }
    #[cfg(windows)]
    {
        let Ok(pid) = u32::try_from(s.debuggee_pid.load(Ordering::Acquire)) else { return };
        if s.request != "launch" || pid == 0 || s.stop_tree.lock().is_some() {
            return;
        }
        if let Ok(tree) = tokio::task::spawn_blocking(move || ide_core::process::ProcessTree::capture(pid)).await {
            s.stop_tree.lock().get_or_insert(tree);
        }
    }
    #[cfg(not(windows))]
    let _ = s;
}

/// Asks the program itself to exit (`force` = SIGKILL) without ending the adapter session:
/// its output keeps flowing over DAP while it shuts down. The first call remembers the pid
/// tree, because the reported pid may die before its program does.
pub(crate) async fn signal_debuggee(s: &Arc<Session>, force: bool) {
    if s.request != "launch" {
        return;
    }
    if let Some(elevated) = s.elevated.lock().clone() {
        #[cfg(unix)]
        if force {
            elevated.kill();
        } else {
            elevated.terminate();
        }
        #[cfg(not(unix))]
        {
            let _ = force;
            elevated.kill();
        }
        s.stop_exit_code.store(if force { 1 } else { 143 }, Ordering::Release);
        return;
    }
    #[cfg(not(windows))]
    let pid = s.debuggee_pid.load(Ordering::Acquire);
    #[cfg(unix)]
    {
        let needs_tree = pid > 0 && s.stop_pids.lock().is_empty();
        if needs_tree {
            let tree = tokio::task::spawn_blocking(move || process_tree(pid as i32)).await.unwrap_or_default();
            *s.stop_pids.lock() = tree;
        }
        let known = s.stop_pids.lock();
        let signal = if force { libc::SIGKILL } else { libc::SIGTERM };
        if pid > 0 {
            s.stop_signal.store(signal, Ordering::Release);
            s.stop_exit_code.store(128 + signal, Ordering::Release);
        }
        if force {
            // A forced stop kills the launch: every root the session spawned leads its own
            // process group (`own_group` at spawn), so one signal reaches the program and
            // everything it started, even processes born after the snapshot below was
            // taken — the adapter's program is in the adapter's group. The session's own
            // JVM roots (Kotlin) and `runInTerminal` programs lead groups of their own.
            // The roots are unreaped until the session drops them, so their ids (and the
            // groups named by them) cannot have been reused yet.
            for group in launch_groups(s) {
                // SAFETY: plain syscalls on the processes this session started.
                if unsafe { libc::kill(-group, libc::SIGKILL) } != 0 {
                    unsafe { libc::kill(group, libc::SIGKILL) };
                }
            }
        }
        // Children first: the shell that started the program would otherwise reparent it.
        for p in known.iter().rev() {
            // SAFETY: plain syscall on the processes this session started.
            unsafe {
                libc::kill(*p, signal);
            }
        }
    }
    #[cfg(windows)]
    {
        // The graceful path (`windows_console::interrupt`) has already asked the program
        // itself to exit; a forced stop has no external signal left, so the job ends the
        // program and everything it started, members included that the captured tree
        // never saw.
        if force {
            s.stop_exit_code.store(1, Ordering::Release);
            if let Some(job) = s.job.lock().as_ref() {
                job.terminate();
            }
            // A separately spawned program may have rejected assignment to the adapter's job.
            if let Some(tree) = s.stop_tree.lock().as_ref() {
                tree.terminate();
            }
        }
    }
    #[cfg(not(any(unix, windows)))]
    let _ = (pid, force);
}

/// Reports how the IDE's Stop ended a launched program when its adapter sends `terminated`
/// without `exited` (java-debug after a signal). An adapter-reported exit is never duplicated.
pub(crate) fn report_stop_exit(s: &Arc<Session>) {
    let code = s.stop_exit_code.load(Ordering::Acquire);
    if code <= 0 || s.exited.swap(true, Ordering::AcqRel) {
        return;
    }
    let signal = s.stop_signal.load(Ordering::Acquire);
    s.emit(DebugEvent::Exited { code, signal: (signal > 0).then_some(signal) });
}

/// The process groups the session spawned roots for: the adapter's (the program it
/// launched is in it), the JVMs the session started itself, the `runInTerminal` program.
#[cfg(unix)]
fn launch_groups(s: &Session) -> Vec<libc::pid_t> {
    let mut groups = Vec::new();
    let mut push = |id: Option<u32>| {
        if let Ok(pid) = libc::pid_t::try_from(id.unwrap_or(0)) {
            groups.push(pid);
        }
    };
    push(s.adapter_process.lock().as_ref().and_then(tokio::process::Child::id));
    for child in s.debuggees.lock().iter() {
        push(child.id());
    }
    push(s.program.lock().as_ref().and_then(ProgramTerminal::process_id));
    groups.retain(|g| *g > 0);
    groups
}

/// Whether the launch is still running: the stop's captured tree when there is one,
/// otherwise the session's job (the adapter and everything it started).
#[cfg(windows)]
fn launch_running(s: &Arc<Session>) -> bool {
    if let Some(elevated) = s.elevated.lock().as_ref() {
        return elevated.try_exit_code().is_none();
    }
    if let Some(tree) = s.stop_tree.lock().as_ref() {
        tree.is_running()
    } else {
        s.job.lock().as_ref().is_some_and(|job| job.is_running())
    }
}

/// Waits until the program a `launch` session started is gone; a second Stop kills it.
pub(crate) async fn wait_for_debuggee(s: &Arc<Session>, terminate: bool) {
    if !terminate || s.request != "launch" {
        return;
    }
    let pid = s.debuggee_pid.load(Ordering::Acquire);
    if pid <= 0 {
        return;
    }
    tracing::info!(session = s.id.0, pid, "stop: waiting for the debugged program to exit");
    #[cfg(unix)]
    {
        use std::time::Instant;
        let mut targets = s.stop_pids.lock().clone();
        if targets.is_empty() {
            targets = tokio::task::spawn_blocking(move || process_tree(pid as i32)).await.unwrap_or_default();
        }
        let alive = || targets.iter().any(|p| unsafe { libc::kill(*p, 0) } == 0);
        let deadline = Instant::now() + DEBUGGEE_EXIT_WAIT;
        while alive() {
            if s.stop_force.swap(false, Ordering::AcqRel) {
                signal_debuggee(s, true).await;
            }
            if Instant::now() >= deadline {
                // The program ignored the terminate: do not leave it running.
                signal_debuggee(s, true).await;
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }
    #[cfg(windows)]
    {
        use std::time::Instant;
        remember_debuggee(s).await;
        // A console program can run its signal handlers if asked nicely first: send
        // Ctrl+C the way Run does (`windows_console::interrupt`), and the loop below
        // forces the job only when the program ignores it or the wait runs out. A program
        // suspended at a breakpoint cannot handle the interrupt, so it keeps the old
        // behaviour: the force below ends it.
        if !s.suspended.get()
            && let Ok(pid) = u32::try_from(pid)
            && pid > 0
        {
            // `interrupt` spawns a helper process and waits for it: run that wait off the
            // async threads, taking the job lock inside the blocking task.
            let session = s.clone();
            let _ = tokio::task::spawn_blocking(move || {
                if let Some(job) = session.job.lock().as_ref() {
                    let _ = ide_run::interrupt(job, pid);
                }
            })
            .await;
        }
        let deadline = Instant::now() + DEBUGGEE_EXIT_WAIT;
        let mut killed: Option<Instant> = None;
        // The captured tree is the oracle when it was captured; otherwise the job (every
        // process the launch started) is, so a failed capture can no longer end the wait
        // while the program still holds its port.
        while launch_running(s) {
            let now = Instant::now();
            if s.stop_force.swap(false, Ordering::AcqRel) || (killed.is_none() && now >= deadline) {
                signal_debuggee(s, true).await;
                killed.get_or_insert(now);
            }
            // Termination is asynchronous, and a process TerminateProcess can't end (stuck in
            // the kernel) would hold the stop forever: give up on it, as on Unix.
            if killed.is_some_and(|at| now.duration_since(at) >= DEBUGGEE_KILL_WAIT) {
                tracing::warn!(session = s.id.0, pid, "stop: the debugged program did not exit after it was killed");
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = pid;
    }
}

// java-debug and Windows netcoredbg need native separators for source lookup.
// Keep DAP path mode, but normalize Windows drive and UNC paths.
fn is_windows_source_path(path: &str) -> bool {
    let bytes = path.as_bytes();
    (bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && matches!(bytes[2], b'/' | b'\\'))
        || path.starts_with("//")
        || path.starts_with(r"\\")
}

fn windows_source_path(path: &str) -> PathBuf {
    if is_windows_source_path(path) { PathBuf::from(path.replace('/', r"\")) } else { PathBuf::from(path) }
}

fn with_conditions(v: &mut Value, condition: Option<&str>, hit_condition: Option<&str>) {
    if let Some(c) = condition.filter(|c| !c.trim().is_empty()) {
        v["condition"] = c.into();
    }
    if let Some(c) = hit_condition.filter(|c| !c.trim().is_empty()) {
        v["hitCondition"] = c.into();
    }
}

/// The ids of the breakpoints in a `set…Breakpoints` response, each with the index and name it was sent for.
fn returned_ids<'a>(body: &Value, sent: impl Iterator<Item = (usize, &'a String)>) -> Vec<(i64, usize, String)> {
    let returned = body.get("breakpoints").and_then(Value::as_array).into_iter().flatten();
    returned.zip(sent).filter_map(|(r, (i, name))| Some((r.get("id")?.as_i64()?, i, name.clone()))).collect()
}

/// States for a list whose enabled entries (`sent`, by index) went out in order.
fn align_states(all: impl Iterator<Item = bool>, sent: &[usize], body: &Value) -> Vec<BreakpointState> {
    let returned = body.get("breakpoints").and_then(Value::as_array).cloned().unwrap_or_default();
    let mut states: Vec<BreakpointState> = all
        .map(|e| BreakpointState { line: 0, verified: false, message: (!e).then(|| "Disabled".to_owned()) })
        .collect();
    for (k, &i) in sent.iter().enumerate() {
        if let Some(r) = returned.get(k) {
            states[i] = state_from(r, 0);
        }
    }
    states
}

pub(crate) fn state_from(r: &Value, fallback_line: u32) -> BreakpointState {
    BreakpointState {
        line: r.get("line").and_then(Value::as_u64).map(|l| (l as u32).saturating_sub(1)).unwrap_or(fallback_line),
        verified: r.get("verified").and_then(Value::as_bool).unwrap_or(false),
        message: r.get("message").and_then(Value::as_str).map(str::to_owned),
    }
}

/// Processes adapter traffic until the connection closes.
pub(crate) async fn event_loop(
    manager: Weak<DebugManager>,
    session: Arc<Session>,
    mut incoming: mpsc::UnboundedReceiver<Incoming>,
) {
    while let Some(msg) = incoming.recv().await {
        let Some(mgr) = manager.upgrade() else { break };
        match msg {
            Incoming::Event { event, body } => on_event(&mgr, &session, &event, body).await,
            Incoming::Request { seq, command, arguments } => {
                on_reverse_request(&mgr, &session, seq, &command, arguments)
            }
            Incoming::Closed => break,
        }
    }
    // rdbg closes DAP before Ruby's remaining at_exit handlers print the test summary.
    if session.adapter == "rdbg" && session.request == "launch" {
        let mut drained = session.output_drained.subscribe();
        let _ = tokio::time::timeout(DEBUGGEE_EXIT_WAIT, drained.wait_for(|done| *done)).await;
    }
    if let Some(mgr) = manager.upgrade() {
        mgr.session_closed(&session);
    }
}

async fn on_event(mgr: &Arc<DebugManager>, s: &Arc<Session>, event: &str, mut body: Value) {
    if s.adapter == "unity"
        && event == "output"
        && body
            .get("output")
            .and_then(Value::as_str)
            .is_some_and(|text| text.starts_with("Loaded assembly:") || text.starts_with("Resolved pending breakpoint"))
    {
        *s.unity_startup_activity.lock() = Instant::now();
    }
    if let Some(mirror) = s.kotlin_mirror.lock().as_ref() {
        mirror.translate(&mut body);
    }
    let int = |k: &str| body.get(k).and_then(Value::as_i64);
    let str_ = |k: &str| body.get(k).and_then(Value::as_str).map(str::to_owned);
    match event {
        "initialized" => {
            s.initialized.send_replace(true);
            if s.adapter != "unity" {
                s.emit(DebugEvent::Initialized);
            }
        }
        "stopped" => {
            let all = body.get("allThreadsStopped").and_then(Value::as_bool).unwrap_or(false);
            if crate::stream_trace::resume_traced_stop(s, int("threadId"), all) {
                return;
            }
            s.suspended.stopped(int("threadId"), all);
            s.frame_sources.stopped(s, &body);
            if s.adapter == crate::adapter::JAVA_ANALYZER {
                let stop = s.suspended.ticket();
                s.java_evaluate_frames.lock().stopped(int("threadId"), stop);
            }
            let mut reason = str_("reason").unwrap_or_else(|| "pause".into());
            if let Some(quirks) = s.kotlin_lsp_quirks() {
                quirks.saw_threads(s.suspended.ticket(), int("threadId"));
                reason = quirks.stop_reason(reason);
            }
            let mut description = str_("description").or_else(|| str_("text"));
            // Delve stops on the thread that crashed by failing to continue: "runtime error".
            if s.core_dump {
                reason = "core dump".into();
                description = None;
            }
            mgr.restore_breakpoints(s).await;
            s.suspended.emit_synced(|| {
                s.emit(DebugEvent::Stopped {
                    thread_id: int("threadId").unwrap_or(0),
                    reason,
                    description,
                    all_threads_stopped: all,
                });
            });
            if let Some(thread) = int("threadId")
                && s.debugpy_version_unchecked.swap(false, Ordering::AcqRel)
            {
                tokio::spawn(crate::debugpy::check_version(s.clone(), thread));
            }
        }
        "continued" => {
            let all = body.get("allThreadsContinued").and_then(Value::as_bool);
            // DAP: an event without the flag continues its thread alone. The UI keeps treating
            // it as all threads; the suspension, which holds only threads that stopped, need not.
            s.suspended.continued_and_emit(int("threadId"), all.unwrap_or(false), || {
                s.emit(DebugEvent::Continued {
                    thread_id: int("threadId").unwrap_or(0),
                    all_threads_continued: all.unwrap_or(true),
                });
            });
            crate::stream_trace::release_done(s);
        }
        "output" => {
            let category = str_("category").unwrap_or_else(|| "console".into());
            if category == "telemetry" {
                return;
            }
            let output = str_("output").unwrap_or_default();
            if tracing::enabled!(tracing::Level::DEBUG) && mgr.stopping.lock().contains_key(&s.id) {
                tracing::debug!(session = ?s.id, bytes = output.len(), "output during stop");
            }
            s.emit(DebugEvent::Output { category, output });
        }
        // The program the adapter started: Stop must wait for it, not for the adapter's reply.
        // `process` is the DAP event; java-debug announces the same thing as `processid`.
        // A core dump's pid is the crashed program's: here it may be any other process.
        "process" | "processid" if !s.core_dump => s.record_process(&body),
        "module" if s.adapter == crate::dotnet_symbols::ADAPTER => crate::dotnet_symbols::on_module_event(s, &body),
        "thread" => s.emit(DebugEvent::Thread {
            thread_id: int("threadId").unwrap_or(0),
            started: body.get("reason").and_then(Value::as_str) != Some("exited"),
        }),
        "breakpoint" => {
            let Some(bp) = body.get("breakpoint") else { return };
            let Some(id) = bp.get("id").and_then(Value::as_i64) else { return };
            let line = s.breakpoint_ids.lock().get(&id).cloned();
            if let Some((path, index)) = line {
                if mgr.update_breakpoint_state(&path, index, bp) {
                    s.emit(DebugEvent::BreakpointsChanged { path: path.into() });
                }
                return;
            }
            // GDB describes a deleted breakpoint as it was before.
            if body.get("reason").and_then(Value::as_str) == Some("removed") {
                return;
            }
            let BreakpointState { verified, message, .. } = state_from(bp, 0);
            let of_id = |ids: &Mutex<Vec<(i64, usize, String)>>| -> Vec<(u32, String)> {
                ids.lock()
                    .iter()
                    .filter(|(i, ..)| *i == id)
                    .map(|(_, index, name)| (*index as u32, name.clone()))
                    .collect()
            };
            for (index, name) in of_id(&s.function_ids) {
                s.emit(DebugEvent::FunctionBreakpointChanged { index, name, verified, message: message.clone() });
            }
            for (index, data_id) in of_id(&s.data_ids) {
                s.emit(DebugEvent::DataBreakpointChanged { index, data_id, verified, message: message.clone() });
            }
        }
        // Godot repeats `exited` / `terminated` when the client disconnects afterwards.
        "exited" if !s.terminated.load(Ordering::Acquire) => {
            s.exited.store(true, Ordering::Release);
            s.emit(DebugEvent::Exited { code: int("exitCode").unwrap_or(0) as i32, signal: None })
        }
        "exited" => {}
        "terminated" => {
            let first = !s.terminated.swap(true, Ordering::AcqRel);
            let mgr = mgr.clone();
            let s = s.clone();
            // Waiting here would stop reading the adapter: it keeps sending the program's last
            // output while the program exits. Wait off the reader task, then report the end.
            tokio::spawn(async move {
                if first {
                    wait_for_debuggee(&s, true).await;
                    report_program_exit(&s).await;
                    report_stop_exit(&s);
                    s.emit(DebugEvent::Terminated);
                }
                mgr.shutdown(&s, false).await;
            });
        }
        "capabilities" => {
            if let Some(new) = body.get("capabilities").and_then(Value::as_object) {
                let mut caps = s.caps.lock();
                if !caps.is_object() {
                    *caps = json!({});
                }
                if let Some(obj) = caps.as_object_mut() {
                    obj.extend(new.clone());
                }
            }
        }
        "progressStart" | "progressUpdate" | "progressEnd" => {
            let Some(pid) = str_("progressId") else { return };
            let done = event == "progressEnd";
            let (id, title) = {
                let mut progress = s.progress.lock();
                let id =
                    if done { progress.remove(&pid) } else { Some(*progress.entry(pid).or_insert_with(TaskId::next)) };
                (id, str_("title").map(|t| ide_core::task::display_title(&t)).unwrap_or_else(|| s.name.clone()))
            };
            let Some(id) = id else { return };
            s.owner.sink.emit(IdeEvent::Task {
                id,
                title,
                message: str_("message"),
                fraction: body.get("percentage").and_then(Value::as_f64).map(|p| (p / 100.0) as f32),
                done,
                cancellable: false,
            });
        }
        "hotcodereplace" => s.emit(DebugEvent::HotCodeReplace {
            change_type: crate::hot_code_replace_type(body.get("changeType")),
            message: str_("message").unwrap_or_default(),
        }),
        "flutter.appStarted" => s.emit(DebugEvent::FlutterAppStarted),
        // Sent only by adapters told `supportsInvalidatedEvent` (kotlin-lsp).
        "invalidated" => s.emit(DebugEvent::Invalidated {
            areas: body
                .get("areas")
                .and_then(Value::as_array)
                .map(|a| a.iter().filter_map(Value::as_str).map(str::to_owned).collect())
                .unwrap_or_default(),
        }),
        // js-debug, after `enableNetworking`.
        "networkEvent" => {
            if let Some(event) = crate::js_debug::network_event(&body) {
                s.emit(DebugEvent::JsNetwork { event });
            }
        }
        // js-debug, after `startProfile`: where it records the profile.
        "profileStarted" => {
            *s.js_profile.lock() = str_("file").map(std::path::PathBuf::from);
        }
        // Sent before `dart.debuggerUris`, for `launch` and `attach` alike.
        "flutter.appStart" => {
            let _ = s.flutter_app.set(str_("deviceId"));
        }
        "dart.debuggerUris" => {
            if let (Some(device), Some(uri)) = (s.flutter_app.get(), str_("vmServiceUri")) {
                s.emit(DebugEvent::FlutterVmService { uri, device: device.clone() });
            }
        }
        "dart.toolEvent" if s.flutter_app.get().is_some() => {
            if let Some(event) = crate::flutter_navigation(&body) {
                s.emit(event);
            }
        }
        _ => tracing::trace!("dap: ignored event {event}"),
    }
}

fn on_reverse_request(mgr: &Arc<DebugManager>, s: &Arc<Session>, seq: i64, command: &str, args: Value) {
    match command {
        "runInTerminal" => {
            let result = run_in_terminal(s, &args);
            let conn = s.conn.clone();
            let command = command.to_owned();
            tokio::spawn(async move {
                let _ = conn.respond(seq, &command, result).await;
            });
        }
        "startDebugging" => {
            let mgr = mgr.clone();
            let s = s.clone();
            tokio::spawn(async move {
                let request = args.get("request").and_then(Value::as_str).unwrap_or("launch").to_owned();
                let configuration = args.get("configuration").cloned().unwrap_or_else(|| json!({}));
                let result = mgr.start_child(&s, request, configuration).await;
                let _ = s.conn.respond(seq, "startDebugging", result.map(|_| Value::Null).map_err(|e| e.message)).await;
            });
        }
        _ => {
            let conn = s.conn.clone();
            let command = command.to_owned();
            tokio::spawn(async move {
                let _ = conn.respond(seq, &command, Err(format!("unsupported reverse request {command}"))).await;
            });
        }
    }
}

/// `text` as a terminal sends it when typed: Enter is CR. A Unix terminal turns CR into the
/// newline a line read waits for, but Windows' ConPTY reads LF as Ctrl+J, so a program blocked
/// in `input()` never sees its line end (#6041).
fn as_typed(text: &str) -> std::borrow::Cow<'_, str> {
    if text.contains('\n') { text.replace("\r\n", "\r").replace('\n', "\r").into() } else { text.into() }
}

/// A `runInTerminal` program and the pseudo-terminal (or the pipes, see [`on_pipes`]) it runs on.
pub(crate) struct ProgramTerminal {
    writer: Arc<ide_core::input::InputWriter>,
    killer: Box<dyn portable_pty::ChildKiller + Send + Sync>,
    #[cfg_attr(not(unix), allow(dead_code))]
    pid: Option<u32>,
    /// The exit code and signal, set once the program has exited and been reaped.
    exit: ProgramExit,
    /// `None` when the program runs on pipes.
    master: Option<Box<dyn portable_pty::MasterPty + Send>>,
}

impl ProgramTerminal {
    pub(crate) fn write(&mut self, text: &str) -> std::io::Result<()> {
        if self.master.is_some() {
            self.writer.write(as_typed(text).as_bytes())
        } else {
            self.writer.write(text.as_bytes())
        }
    }

    /// Whether what is typed shows up in the program's output by itself.
    pub(crate) fn echoes(&self) -> bool {
        self.master.is_some()
    }

    /// The program's process id while it runs.
    #[cfg_attr(not(unix), allow(dead_code))]
    pub(crate) fn process_id(&self) -> Option<u32> {
        if self.exit.get().is_some() { None } else { self.pid }
    }

    pub(crate) fn kill(&mut self) {
        // After the reap the pid may belong to another process.
        if self.exit.get().is_none() {
            let _ = self.killer.kill();
        }
    }
}

/// Reaps the program as soon as it exits. Until then it stays a zombie that `kill(pid, 0)` still
/// finds: js-debug polls the `processId` it was given and keeps the session (and its terminal)
/// open while that process looks alive, and Stop would wait for it as for a running program.
fn reap_on_exit(mut child: Box<dyn portable_pty::Child + Send + Sync>, exit: ProgramExit) {
    let _ = std::thread::Builder::new().name("openidea-debug-reap".into()).spawn(move || {
        let status = child.wait();
        let _ = exit.set(status.map_or((1, None), |status| exit_of(&status)));
    });
}

/// Exit code and signal of a `runInTerminal` program, once it has been reaped.
type ProgramExit = Arc<std::sync::OnceLock<(i32, Option<i32>)>>;

/// Exit code and signal as the Run console reports them: a signalled program exits with 128 + signal.
fn exit_of(status: &portable_pty::ExitStatus) -> (i32, Option<i32>) {
    #[cfg(unix)]
    if let Some(sig) = status.signal().and_then(signal_number) {
        return (128 + sig, Some(sig));
    }
    (status.exit_code() as i32, None)
}

/// The number of a signal from the `strsignal` description portable-pty reports.
#[cfg(unix)]
fn signal_number(description: &str) -> Option<i32> {
    (1..32).find(|&sig| {
        // SAFETY: `strsignal` returns a NUL-terminated C string valid until the next call on this
        // thread; it is copied before that.
        let name = unsafe { libc::strsignal(sig) };
        !name.is_null() && unsafe { std::ffi::CStr::from_ptr(name) }.to_string_lossy() == description
    })
}

/// How long the end of a session waits for the `runInTerminal` program to exit by itself: the
/// adapter may report `terminated` as soon as its debug connection to the program closes.
const PROGRAM_EXIT_WAIT: Duration = Duration::from_secs(2);

/// Waits briefly for the `runInTerminal` program to exit, unless the adapter reported its exit;
/// returns its exit code and signal once it has.
pub(crate) async fn wait_for_program(s: &Arc<Session>) -> Option<(i32, Option<i32>)> {
    let exit = s.program.lock().as_ref().map(|p| p.exit.clone())?;
    let deadline = tokio::time::Instant::now() + PROGRAM_EXIT_WAIT;
    while exit.get().is_none() && !s.exited.load(Ordering::Acquire) && tokio::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    exit.get().copied()
}

/// Reports how the `runInTerminal` program exited when its adapter sends `terminated` without
/// `exited` (java-analyzer runs the JVM this way and never reports its exit). The IDE started that
/// program, so its real exit status is known. An adapter-reported exit is never duplicated.
pub(crate) async fn report_program_exit(s: &Arc<Session>) {
    if let Some((code, signal)) = wait_for_program(s).await
        && !s.exited.swap(true, Ordering::AcqRel)
    {
        s.emit(DebugEvent::Exited { code, signal });
    }
}

/// Whether the debuggee runs on pipes, as the Run console starts it, instead of a pseudo-terminal.
/// ConPTY re-renders what a JVM prints as a 200-column screen: long lines come back wrapped, with
/// stray repaint characters, and are decoded in the system code page (#12072, #9059). Tests cover
/// this path on every platform.
fn on_pipes(adapter: &str) -> bool {
    adapter == crate::adapter::JAVA_ANALYZER && (cfg!(windows) || cfg!(test))
}

/// The charset the JVM started by `argv` writes `stream` in: java-analyzer sets UTF-8 unless the
/// user chose another. The last occurrence wins, as it does for the JVM.
pub(crate) fn java_stream_encoding<'a>(argv: &'a [String], stream: &str) -> Option<&'a str> {
    let options = [format!("-D{stream}.encoding="), format!("-Dsun.{stream}.encoding=")];
    options.iter().find_map(|option| argv.iter().rev().find_map(|a| a.strip_prefix(option.as_str())))
}

/// The names `env` of a launch or `runInTerminal` request sets or removes: a map, or the
/// `NAME=value` list lldb-dap also takes.
pub(crate) fn launch_env_names(args: &Value) -> Vec<String> {
    match args.get("env") {
        Some(Value::Object(env)) => env.keys().cloned().collect(),
        Some(Value::Array(env)) => {
            let names = env.iter().filter_map(|v| v.as_str()?.split('=').next());
            names.map(str::to_owned).collect()
        }
        _ => Vec::new(),
    }
}

/// `runInTerminal`: starts the debuggee on a pseudo-terminal, as an IDE terminal would (CodeLLDB
/// starts a launcher that gives the program its terminal, and the program reads input only from
/// a terminal), forwards its output to the console, and keeps the terminal for typed input.
pub(crate) fn run_in_terminal(s: &Arc<Session>, args: &Value) -> Result<Value, String> {
    use ide_core::pty::native_pty_system;
    use portable_pty::{CommandBuilder, PtySize};
    let argv: Vec<String> = args
        .get("args")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_owned)).collect())
        .unwrap_or_default();
    let Some((program, rest)) = argv.split_first() else {
        return Err("runInTerminal without args".into());
    };
    s.print_launch_echo(Some((program, rest)));
    let mut cmd = CommandBuilder::new(program);
    // CodeLLDB's launcher clears the terminal first; the console keeps the session's earlier output.
    cmd.args(rest.iter().filter(|a| s.adapter == crate::adapter::JAVA_ANALYZER || *a != "--clear-screen"));
    let cwd = args.get("cwd").and_then(Value::as_str).filter(|c| !c.is_empty()).map_or(s.spec.cwd.as_path(), Path::new);
    // See #6806: do not inherit portable-pty's registry-built Windows env block.
    cmd.env_clear();
    // debugpy's launcher merges the launch request's `env` itself, over the one it is started with.
    let names = launch_env_names(args);
    let names = names.iter().map(String::as_str).chain(s.spec.program_env());
    let shell: Vec<_> = ide_core::process::shell_env_in(cwd).collect();
    for (k, v) in ide_core::process::spawnable_launch_vars_in(cwd, names) {
        cmd.env(k, v);
    }
    for (k, v) in shell {
        if ide_core::process::is_spawnable_env_pair(&k, &v) {
            cmd.env(k, v);
        }
    }
    if !on_pipes(&s.adapter) {
        cmd.env("TERM", "xterm-256color");
    }
    cmd.cwd(cwd);
    if let Some(env) = args.get("env").and_then(Value::as_object) {
        for (k, v) in env {
            match v.as_str() {
                Some(v)
                    if ide_core::process::is_spawnable_env_pair(std::ffi::OsStr::new(k), std::ffi::OsStr::new(v)) =>
                {
                    cmd.env(k, v)
                }
                Some(_) => {}
                None => cmd.env_remove(k),
            };
        }
    }
    #[cfg(windows)]
    if let Some(path) = cmd.get_env("PATH").and_then(ide_core::process::windows_run_path) {
        cmd.env("PATH", path);
    }
    if on_pipes(&s.adapter) {
        return run_on_pipes(s, &argv, &cmd);
    }
    let pair = native_pty_system()
        .openpty(PtySize { rows: 24, cols: 200, pixel_width: 0, pixel_height: 0 })
        .map_err(|e| format!("cannot open a terminal for {program}: {e}"))?;
    #[cfg(unix)]
    let wait_writable = ide_core::input::nonblocking(
        pair.master.as_raw_fd().ok_or_else(|| format!("terminal of {program}: PTY has no file descriptor"))?,
    )
    .map_err(|e| format!("terminal of {program}: {e}"))?;
    #[cfg(unix)]
    let wait_readable = ide_core::input::readable(
        pair.master.as_raw_fd().ok_or_else(|| format!("terminal of {program}: PTY has no file descriptor"))?,
    )
    .map_err(|e| format!("terminal of {program}: {e}"))?;
    let reader = pair.master.try_clone_reader().map_err(|e| format!("terminal of {program}: {e}"))?;
    let writer = pair.master.take_writer().map_err(|e| format!("terminal of {program}: {e}"))?;
    let writer = ide_core::input::InputWriter::new(
        format!("openidea-debug-input-{}", s.id.0),
        writer,
        #[cfg(unix)]
        wait_writable,
        |e| {
            tracing::warn!("debug input: {e}");
        },
    )
    .map_err(|e| format!("terminal input worker: {e}"))?;
    let writer = Arc::new(writer);
    forward_terminal_output(
        s,
        reader,
        writer.clone(),
        #[cfg(unix)]
        wait_readable,
    );
    let child = pair.slave.spawn_command(cmd).map_err(|e| format!("failed to start {program}: {e}"))?;
    drop(pair.slave);
    Ok(program_started(s, writer, child, Some(pair.master)))
}

/// Starts `argv` with the directory and environment of `cmd` on pipes, as the Run console does.
fn run_on_pipes(s: &Arc<Session>, argv: &[String], cmd: &portable_pty::CommandBuilder) -> Result<Value, String> {
    use std::process::{Command, Stdio};
    let program = &argv[0];
    let mut command = Command::new(program);
    command.args(&argv[1..]).env_clear().envs(cmd.iter_full_env_as_str());
    if let Some(cwd) = cmd.get_cwd() {
        command.current_dir(cwd);
    }
    command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    ide_core::process::own_group(&mut command);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(ide_core::process::CREATE_NO_WINDOW);
    }
    let mut child = command.spawn().map_err(|e| format!("failed to start {program}: {e}"))?;
    let started = (|| {
        let stdin = child.stdin.take().ok_or_else(|| std::io::Error::other("no input pipe"))?;
        #[cfg(unix)]
        let wait_writable = ide_core::input::nonblocking(std::os::fd::AsRawFd::as_raw_fd(&stdin))?;
        let writer = ide_core::input::InputWriter::new(
            format!("openidea-debug-input-{}", s.id.0),
            Box::new(stdin),
            #[cfg(unix)]
            wait_writable,
            |e| {
                tracing::warn!("debug input: {e}");
            },
        )?;
        if let Some(out) = child.stdout.take() {
            forward_piped_output(s, out, "stdout", java_stream_encoding(argv, "stdout"))?;
        }
        if let Some(err) = child.stderr.take() {
            forward_piped_output(s, err, "stderr", java_stream_encoding(argv, "stderr"))?;
        }
        Ok(writer)
    })();
    match started {
        Ok(writer) => Ok(program_started(s, Arc::new(writer), Box::new(child), None)),
        Err(e) => {
            let e: std::io::Error = e;
            let _ = child.kill();
            let _ = child.wait();
            Err(format!("output of {program}: {e}"))
        }
    }
}

/// Keeps the started program in the session and reports that it reads typed input.
fn program_started(
    s: &Session,
    writer: Arc<ide_core::input::InputWriter>,
    child: Box<dyn portable_pty::Child + Send + Sync>,
    master: Option<Box<dyn portable_pty::MasterPty + Send>>,
) -> Value {
    let pid = child.process_id();
    // The program joins the session's job, so Stop reaches what it starts (its children),
    // though only the program itself is the session's child.
    #[cfg(windows)]
    if let Some(pid) = pid
        && let Some(job) = s.job.lock().as_ref()
    {
        job.assign_pid(pid);
    }
    let killer = child.clone_killer();
    let exit = ProgramExit::default();
    reap_on_exit(child, exit.clone());
    let program = ProgramTerminal { writer, killer, pid, exit, master };
    if let Some(mut previous) = s.program.lock().replace(program) {
        previous.kill();
    }
    s.owner.sink.emit(IdeEvent::Debug { session: s.id, event: DebugEvent::ProgramInput });
    json!({ "processId": pid })
}

/// How long part of a line whose encoding is not known yet waits for the rest of the line.
const HELD_LINE: Duration = Duration::from_millis(30);

/// One output pipe of the program, decoded as the Run console decodes it: as `encoding`, on
/// Windows with the system's code page for lines that are not UTF-8 (`\r\n` as `\n`; colours are
/// kept).
fn forward_piped_output(
    s: &Session,
    mut reader: impl std::io::Read + Send + 'static,
    category: &'static str,
    encoding: Option<&str>,
) -> std::io::Result<()> {
    let session = s.id;
    let sink = s.owner.sink.clone();
    let decoder = ide_run::OutputDecoder::for_pipes(encoding);
    let (tx, rx) = std::sync::mpsc::sync_channel::<Vec<u8>>(16);
    std::thread::Builder::new().name(format!("openidea-debuggee-{category}-{}", session.0)).spawn(move || {
        decode_piped_output(&rx, decoder, |output| {
            sink.emit(IdeEvent::Debug { session, event: DebugEvent::Output { category: category.into(), output } });
        });
    })?;
    std::thread::Builder::new().name(format!("openidea-debuggee-{category}-read-{}", session.0)).spawn(move || {
        let mut buf = vec![0u8; 8192];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if tx.send(buf[..n].to_vec()).is_err() {
                        break;
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
                Err(e) => {
                    tracing::warn!(%session, "debuggee {category}: {e}");
                    break;
                }
            }
        }
    })?;
    Ok(())
}

/// Emits what arrives on `rx` as text until its sender is gone.
pub(crate) fn decode_piped_output(
    rx: &std::sync::mpsc::Receiver<Vec<u8>>,
    mut decoder: ide_run::OutputDecoder,
    emit: impl Fn(String),
) {
    use std::sync::mpsc::RecvTimeoutError;
    let emit = |text: String| {
        let text = text.replace("\r\n", "\n");
        if !text.is_empty() {
            emit(text);
        }
    };
    let mut text = String::new();
    loop {
        let bytes = if decoder.holds() {
            rx.recv_timeout(HELD_LINE)
        } else {
            rx.recv().map_err(|_| RecvTimeoutError::Disconnected)
        };
        match bytes {
            Ok(bytes) => decoder.decode_into(&bytes, &mut text),
            // Nothing more came: show a held prompt.
            Err(RecvTimeoutError::Timeout) => decoder.release(&mut text),
            Err(RecvTimeoutError::Disconnected) => break,
        }
        // A `\r` at the end may start a `\r\n`.
        let rest = if text.ends_with('\r') { text.split_off(text.len() - 1) } else { String::new() };
        emit(std::mem::replace(&mut text, rest));
    }
    text.push_str(&decoder.finish());
    emit(text);
}

/// A terminal's cursor position query (DSR). ConPTY sends one when it starts and runs the program
/// only once the terminal answers; programs that lay out a prompt ask it too.
const CURSOR_QUERY: &[u8] = b"\x1b[6n";

/// `chunk` without its cursor position queries, and how many there were.
pub(crate) fn take_cursor_queries(chunk: &[u8]) -> (Vec<u8>, usize) {
    let mut out = Vec::with_capacity(chunk.len());
    let mut queries = 0;
    let mut rest = chunk;
    while let Some(at) = rest.windows(CURSOR_QUERY.len()).position(|w| w == CURSOR_QUERY) {
        out.extend_from_slice(&rest[..at]);
        rest = &rest[at + CURSOR_QUERY.len()..];
        queries += 1;
    }
    out.extend_from_slice(rest);
    (out, queries)
}

/// Length of the end of `pending` that may begin a cursor position query the next read completes.
pub(crate) fn partial_cursor_query(pending: &[u8]) -> usize {
    (1..CURSOR_QUERY.len()).rev().find(|&n| pending.ends_with(&CURSOR_QUERY[..n])).unwrap_or(0)
}

/// The program's terminal output, as stdout lines (`\r\n` as `\n`; colours are kept). The debug
/// console is no terminal, so cursor position queries are answered here (top-left corner).
fn forward_terminal_output(
    s: &Session,
    mut reader: Box<dyn std::io::Read + Send>,
    answer: Arc<ide_core::input::InputWriter>,
    #[cfg(unix)] mut wait_readable: impl FnMut() -> std::io::Result<()> + Send + 'static,
) {
    let session = s.id;
    let sink = s.owner.sink.clone();
    let _ = std::thread::Builder::new().name(format!("openidea-debuggee-{}", session.0)).spawn(move || {
        let mut buf = vec![0u8; 8192];
        let mut pending: Vec<u8> = Vec::new();
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => pending.extend_from_slice(&buf[..n]),
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    #[cfg(unix)]
                    if let Err(e) = wait_readable()
                        && e.kind() != std::io::ErrorKind::Interrupted
                    {
                        tracing::warn!(%session, "debug terminal read: {e}");
                        break;
                    }
                    #[cfg(not(unix))]
                    std::thread::sleep(std::time::Duration::from_millis(4));
                    continue;
                }
                #[cfg(unix)]
                Err(e) if e.raw_os_error() == Some(libc::EIO) => break,
                Err(e) => {
                    tracing::warn!(%session, "debug terminal read: {e}");
                    break;
                }
            }
            let (rest, queries) = take_cursor_queries(&pending);
            pending = rest;
            for _ in 0..queries {
                if let Err(e) = answer.write(b"\x1b[1;1R") {
                    tracing::warn!(%session, "debug terminal cursor position: {e}");
                }
            }
            // Keep incomplete UTF-8 sequences, a `\r` that may start a `\r\n`, and the start of
            // a cursor position query for the next chunk.
            let keep = partial_cursor_query(&pending);
            let mut valid = match std::str::from_utf8(&pending[..pending.len() - keep]) {
                Ok(_) => pending.len() - keep,
                Err(e) if e.error_len().is_none() => e.valid_up_to(),
                Err(_) => pending.len() - keep,
            };
            if valid > 0 && pending[valid - 1] == b'\r' {
                valid -= 1;
            }
            let output = String::from_utf8_lossy(&pending[..valid]).replace("\r\n", "\n");
            pending.drain(..valid);
            if !output.is_empty() {
                sink.emit(IdeEvent::Debug { session, event: DebugEvent::Output { category: "stdout".into(), output } });
            }
        }
        if !pending.is_empty() {
            let output = String::from_utf8_lossy(&pending).replace("\r\n", "\n");
            sink.emit(IdeEvent::Debug { session, event: DebugEvent::Output { category: "stdout".into(), output } });
        }
    });
}

fn forward_output<R: AsyncRead + Unpin + Send + 'static>(s: &Session, mut stream: R, category: &'static str) {
    let session = s.id;
    let sink = s.owner.sink.clone();
    tokio::spawn(async move {
        let mut buf = vec![0u8; 8192];
        let mut pending: Vec<u8> = Vec::new();
        loop {
            match stream.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    pending.extend_from_slice(&buf[..n]);
                    // Keep incomplete UTF-8 sequences for the next chunk.
                    let valid = match std::str::from_utf8(&pending) {
                        Ok(_) => pending.len(),
                        Err(e) if e.error_len().is_none() => e.valid_up_to(),
                        Err(_) => pending.len(),
                    };
                    let text = String::from_utf8_lossy(&pending[..valid]).into_owned();
                    pending.drain(..valid);
                    if !text.is_empty() {
                        sink.emit(IdeEvent::Debug {
                            session,
                            event: DebugEvent::Output { category: category.into(), output: text },
                        });
                    }
                }
            }
        }
        if !pending.is_empty() {
            let output = String::from_utf8_lossy(&pending).into_owned();
            sink.emit(IdeEvent::Debug { session, event: DebugEvent::Output { category: category.into(), output } });
        }
    });
}

/// The attach listener must be on the command line before the user's arguments, which may
/// override it; the memory view needs it because the JVM is started by the IDE, not attached to.
/// Not on Windows (`windows`), which the memory view does not support.
fn kotlin_jvm_args(user: Vec<String>, windows: bool) -> Vec<String> {
    if windows || !ide_jvm_attach::wants_listener_flag(&user.join(" ")) {
        return user;
    }
    let mut args = Vec::with_capacity(user.len() + 1);
    args.push(ide_jvm_attach::START_LISTENER_FLAG.to_owned());
    args.extend(user);
    args
}

/// `program args…` as the console shows a launch: an argument with a space or a quote quoted,
/// its quotes and backslashes escaped (the frontend's `joinJavaArgs`).
pub(crate) fn command_line_text(program: &str, args: &[String]) -> String {
    let quote = |a: &str| {
        if a.is_empty() {
            "\"\"".to_owned()
        } else if a.contains(char::is_whitespace) || a.contains('"') {
            let mut q = String::from('"');
            for c in a.chars() {
                if matches!(c, '"' | '\\') {
                    q.push('\\');
                }
                q.push(c);
            }
            q.push('"');
            q
        } else {
            a.to_owned()
        }
    };
    std::iter::once(program).chain(args.iter().map(String::as_str)).map(quote).collect::<Vec<_>>().join(" ")
}

fn json_string_list(args: &Value, key: &str) -> Vec<String> {
    args.get(key)
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(str::to_owned).collect())
        .unwrap_or_default()
}

fn json_args_len(args: &Value, key: &str) -> usize {
    match args.get(key) {
        Some(Value::String(s)) => s.len() + 3,
        Some(Value::Array(a)) => a.iter().filter_map(Value::as_str).map(|s| s.len() + 3).sum(),
        _ => 0,
    }
}

/// Ask java-analyzer to write an argfile or prepare a pathing jar for long classpaths.
pub(crate) fn shorten_java_analyzer_classpath(s: &Arc<Session>, args: &mut Value) -> ide_core::IdeResult<()> {
    let cwd = args.get("cwd").and_then(Value::as_str).map(PathBuf::from).unwrap_or_else(|| s.spec.cwd.clone());
    if let Some(jar) =
        shorten_java_analyzer_classpath_with(args, &cwd, cfg!(windows), &ide_run::java_cmdline::default_temp_dir()?)?
    {
        s.temp_files.lock().push(TempFile(jar));
    }
    Ok(())
}

/// What java-analyzer adds to the `java` line it launches, at most: `-Dfile.encoding=…`, the four
/// `-D…encoding=UTF-8` output properties and `-agentlib:jdwp=…,address=<host:port>` (about 250).
const JAVA_ANALYZER_ADDED_ARGS_LEN: usize = 512;

fn shorten_java_analyzer_classpath_with(
    args: &mut Value,
    cwd: &Path,
    windows: bool,
    temp_dir: &Path,
) -> ide_core::IdeResult<Option<PathBuf>> {
    use ide_run::java_cmdline::{self, Shortening};
    let requested = args.get("shortenCommandLine").and_then(Value::as_str).and_then(Shortening::parse);
    if matches!(requested, Some(Shortening::None | Shortening::ArgFile)) {
        return Ok(None);
    }
    let class_paths = json_string_list(args, "classPaths");
    if class_paths.is_empty() {
        return Ok(None);
    }
    if requested.is_none() {
        let java = Path::new(args.get("javaExec").and_then(Value::as_str).unwrap_or("java"));
        let module_paths = json_string_list(args, "modulePaths");
        // The same line java-analyzer measures before it shortens on its own (`auto`), so Debug
        // shortens exactly when Run does instead of a 4 KiB reserve earlier.
        let extra_len = json_args_len(args, "vmArgs")
            + json_args_len(args, "args")
            + args.get("mainClass").and_then(Value::as_str).map_or(0, |s| s.len() + 3)
            + JAVA_ANALYZER_ADDED_ARGS_LEN;
        if !java_cmdline::paths_too_long(java, &class_paths, &module_paths, extra_len, windows) {
            return Ok(None);
        }
        let paths = class_paths.iter().chain(&module_paths).map(String::as_str).collect::<String>();
        if java_cmdline::choose(true, java_cmdline::java_feature_version(java), &paths) == Shortening::ArgFile {
            args["shortenCommandLine"] = json!("argfile");
            return Ok(None);
        }
    }
    let jar = java_cmdline::pathing_jar(&class_paths, cwd, windows, temp_dir)?;
    args["classPaths"] = json!([jar.to_string_lossy()]);
    // Newer adapters also implement jarmanifest. Don't wrap the jar a second time.
    args["shortenCommandLine"] = json!("none");
    Ok(Some(jar))
}

/// Launch with the IDE's resolved runtime and classpath; the adapter only attaches.
pub(crate) async fn start_kotlin_debuggee(s: &Arc<Session>, args: &mut Value) -> ide_core::IdeResult<()> {
    use tokio::io::{AsyncBufReadExt, BufReader};
    let java = args.get("javaExec").and_then(Value::as_str).unwrap_or("java");
    let classpath = std::env::join_paths(json_string_list(args, "classPaths"))
        .map_err(|e| ide_core::IdeError::invalid(e.to_string()))?
        .to_string_lossy()
        .into_owned();
    let mut java_args = kotlin_jvm_args(json_string_list(args, "vmArguments"), cfg!(windows));
    // Let the JVM pick its own port (`:0`) and report it below: pre-picking a free
    // port here races with other processes that may take it before the JVM binds.
    java_args.push("-agentlib:jdwp=transport=dt_socket,server=y,suspend=y,address=127.0.0.1:0".to_owned());
    java_args.push("-cp".to_owned());
    java_args.push(classpath);
    let modules = json_string_list(args, "modulePaths");
    if !modules.is_empty() {
        java_args.push("--module-path".to_owned());
        java_args.push(
            std::env::join_paths(modules)
                .map_err(|e| ide_core::IdeError::invalid(e.to_string()))?
                .to_string_lossy()
                .into_owned(),
        );
    }
    java_args.push(
        args.get("mainClass")
            .and_then(Value::as_str)
            .ok_or_else(|| ide_core::IdeError::invalid("Missing Kotlin main class"))?
            .to_owned(),
    );
    java_args.extend(json_string_list(args, "programArgs"));
    if let Some(shortened) = ide_run::java_cmdline::shorten(
        Path::new(java),
        &java_args,
        &s.spec.cwd,
        cfg!(windows),
        &ide_run::java_cmdline::default_temp_dir()?,
    )? {
        java_args = shortened.args;
        s.temp_files.lock().push(TempFile(shortened.file));
    }
    s.print_launch_echo(Some((java, &java_args)));
    let mut cmd = tokio::process::Command::new(java);
    cmd.current_dir(&s.spec.cwd);
    let shell: Vec<_> = ide_core::process::shell_env_in(&s.spec.cwd).collect();
    ide_core::process::prepare_with(cmd.as_std_mut(), s.spec.program_env());
    cmd.args(&java_args)
        .envs(shell)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if let Some(env) = args.get("env").and_then(Value::as_object) {
        for (k, v) in env {
            if let Some(v) = v.as_str() {
                cmd.env(k, v);
            }
        }
    }
    // A root the session spawns itself: its own process group on Unix (`kill(-pgid)` in a
    // forced stop), the session's job on Windows, so a stop reaches what it forks.
    ide_core::process::own_group(cmd.as_std_mut());
    let mut child = cmd.spawn()?;
    if let Some(pid) = child.id() {
        s.jvm_pid.store(i64::from(pid), Ordering::Release);
        #[cfg(windows)]
        if let Some(job) = s.job.lock().as_ref() {
            job.assign_pid(pid);
        }
    }
    if let Some(err) = child.stderr.take() {
        forward_output(s, err, "stderr");
    }
    let mut stdout =
        BufReader::new(child.stdout.take().ok_or_else(|| ide_core::IdeError::internal("Missing JVM stdout"))?);
    // The JVM chose the port (`:0` above) and reports it here; reading it back removes
    // the free-port race window entirely.
    let port = tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            let mut line = String::new();
            if stdout.read_line(&mut line).await? == 0 {
                return Err(ide_core::IdeError::unavailable("JVM exited before starting its debug listener"));
            }
            if line.contains("Listening for transport dt_socket") {
                return parse_jdwp_port(&line).ok_or_else(|| {
                    ide_core::IdeError::unavailable(format!("JVM reported an unreadable debug port: {}", line.trim()))
                });
            }
            s.emit(DebugEvent::Output { category: "stdout".into(), output: line });
        }
    })
    .await
    .map_err(|_| ide_core::IdeError::unavailable("JVM did not start its debug listener"))??;
    forward_output(s, stdout, "stdout");
    s.debuggees.lock().push(child);
    args["hostName"] = json!("127.0.0.1");
    args["port"] = json!(port);
    args["timeout"] = json!(10000);
    Ok(())
}

/// The port a JVM chose, from `Listening for transport dt_socket at address: <port>`
/// (some JVMs print `host:port` or `[::1]:port`, so take what follows the last colon).
fn parse_jdwp_port(line: &str) -> Option<u16> {
    line.rsplit_once("address:")?.1.trim().rsplit(':').next()?.trim().parse().ok()
}

#[cfg(test)]
mod tests {
    #[test]
    fn typed_input_ends_lines_with_enter() {
        assert_eq!(super::as_typed("42\n"), "42\r");
        assert_eq!(super::as_typed("a\r\nb\n"), "a\rb\r");
        assert_eq!(super::as_typed("no newline"), "no newline");
    }

    use super::{Suspension, kotlin_jvm_args, parse_jdwp_port};

    #[test]
    fn a_resume_reply_clears_the_stop_it_was_sent_for() {
        let s = Suspension::default();
        assert!(!s.get());
        s.stopped(Some(1), true);
        let ticket = s.ticket();
        s.resumed(ticket, 1, true);
        assert!(!s.get());
    }

    #[test]
    fn a_stop_after_the_resume_request_keeps_the_session_suspended() {
        let s = Suspension::default();
        s.stopped(Some(1), true);
        let ticket = s.ticket();
        // The next breakpoint's `stopped` event overtakes the reply to `continue`.
        s.continued(Some(1), true);
        s.stopped(Some(1), true);
        s.resumed(ticket, 1, true);
        assert!(s.get());
        // A reply for the new stop still clears it.
        s.resumed(s.ticket(), 1, true);
        assert!(!s.get());
    }

    #[test]
    fn a_reply_after_a_continued_event_changes_nothing() {
        let s = Suspension::default();
        s.stopped(Some(1), true);
        let ticket = s.ticket();
        s.continued(Some(1), true);
        s.resumed(ticket, 1, true);
        assert!(!s.get());
        s.stopped(Some(1), true);
        assert!(s.get());
    }

    #[test]
    fn concurrent_stops_are_never_lost() {
        let s = std::sync::Arc::new(Suspension::default());
        s.stopped(Some(1), true);
        let ticket = s.ticket();
        let stopping = {
            let s = s.clone();
            std::thread::spawn(move || (0..10_000).for_each(|_| s.stopped(Some(1), true)))
        };
        for _ in 0..10_000 {
            s.resumed(ticket, 1, true);
        }
        stopping.join().unwrap();
        // However they interleave, a resume for the old ticket never clears a later stop.
        assert!(s.get());
        assert_eq!(s.ticket(), ticket + 10_000);
    }

    /// fwcd and java-debug stop a breakpoint's thread alone (`SUSPEND_EVENT_THREAD`): 7, then 8.
    fn two_threads_stopped() -> Suspension {
        let s = Suspension::default();
        s.stopped(Some(7), false);
        s.stopped(Some(8), false);
        s
    }

    #[test]
    fn continuing_the_latest_stopped_thread_keeps_the_other_as_a_new_stop() {
        let s = two_threads_stopped();
        let ticket = s.ticket();
        s.continued(Some(8), false);
        assert!(s.get());
        // Objects read on thread 8's stop are stale.
        assert_eq!(s.ticket(), ticket + 1);
        s.continued(Some(7), false);
        assert!(!s.get());
    }

    #[test]
    fn continuing_an_earlier_stopped_thread_keeps_the_latest_stop() {
        let s = two_threads_stopped();
        let ticket = s.ticket();
        s.continued(Some(7), false);
        assert!(s.get());
        assert_eq!(s.ticket(), ticket);
    }

    #[test]
    fn continuing_all_threads_ends_every_stop() {
        let s = two_threads_stopped();
        s.continued(Some(7), true);
        assert!(!s.get());
        let s = two_threads_stopped();
        s.continued(None, false);
        assert!(!s.get());
    }

    #[test]
    fn continuing_a_thread_that_did_not_stop_changes_nothing() {
        let s = two_threads_stopped();
        let ticket = s.ticket();
        s.continued(Some(5), false);
        assert!(s.get());
        assert_eq!(s.ticket(), ticket);
    }

    #[test]
    fn a_step_reply_resumes_its_thread_alone() {
        let s = two_threads_stopped();
        let ticket = s.ticket();
        s.resumed(ticket, 8, false);
        assert!(s.get());
        assert_eq!(s.ticket(), ticket + 1);
        s.resumed(s.ticket(), 7, true);
        assert!(!s.get());
    }

    #[test]
    fn a_thread_stopping_again_before_its_resume_reply_stays_stopped() {
        let s = two_threads_stopped();
        let ticket = s.ticket();
        // Thread 7's step ends, and its `stopped` event overtakes the reply to `next`.
        s.stopped(Some(7), false);
        s.resumed(ticket, 7, false);
        s.continued(Some(8), false);
        assert!(s.get());
    }

    #[test]
    fn a_stop_of_every_thread_ends_with_any_resume() {
        let s = Suspension::default();
        s.stopped(Some(7), false);
        s.stopped(Some(8), true);
        s.continued(Some(8), false);
        assert!(!s.get());
        // A stop without a thread.
        s.stopped(None, false);
        s.resumed(s.ticket(), 5, false);
        assert!(!s.get());
    }

    #[test]
    fn synthetic_continued_is_suppressed_when_a_newer_stop_or_continued_already_landed() {
        let emit_if_resumed = |s: &Suspension, ticket, thread, all| {
            let mut emitted = false;
            s.resumed_and_emit(ticket, thread, all, || emitted = true);
            emitted
        };

        // Normal step without an adapter `continued` event emits a synthetic one.
        let s = Suspension::default();
        s.stopped(Some(1), true);
        assert!(emit_if_resumed(&s, s.ticket(), 1, false));

        // Next `stopped` (all-threads or single-thread) overtakes the reply: no synthetic `continued`.
        for next_all in [true, false] {
            let s = Suspension::default();
            s.stopped(Some(1), true);
            let ticket = s.ticket();
            s.stopped(Some(1), next_all);
            assert!(!emit_if_resumed(&s, ticket, 1, false), "next_all={next_all}");
            assert!(s.get());
        }

        // Adapter's own `continued` event already ended the stop: no duplicate synthetic `continued`.
        let s = Suspension::default();
        s.stopped(Some(1), true);
        let ticket = s.ticket();
        s.continued(Some(1), true);
        assert!(!emit_if_resumed(&s, ticket, 1, true));

        // Multi-thread: thread 7 steps while thread 9 stops alone -> thread 7 still emits `continued(all=false)`.
        let s = two_threads_stopped();
        let ticket = s.ticket();
        s.stopped(Some(9), false);
        assert!(emit_if_resumed(&s, ticket, 7, false));
        assert!(s.get());

        // Multi-thread: `continue(all=true)` while thread 9 stops alone -> suppressed so thread 9 stays paused.
        let s = two_threads_stopped();
        let ticket = s.ticket();
        s.stopped(Some(9), false);
        assert!(!emit_if_resumed(&s, ticket, 7, true));
        assert!(s.get());
    }

    #[test]
    fn concurrent_stop_and_resume_never_emit_continued_after_the_new_stop() {
        for _ in 0..200 {
            let s = std::sync::Arc::new(Suspension::default());
            let log = std::sync::Arc::new(parking_lot::Mutex::new(Vec::<&'static str>::new()));
            s.stopped(Some(1), true);
            let ticket = s.ticket();
            let s2 = s.clone();
            let log2 = log.clone();
            let stop = std::thread::spawn(move || {
                s2.stopped(Some(1), false);
                s2.emit_synced(|| log2.lock().push("stopped"));
            });
            s.resumed_and_emit(ticket, 1, false, || log.lock().push("continued"));
            stop.join().unwrap();
            let events = log.lock().clone();
            assert!(events == ["continued", "stopped"] || events == ["stopped"], "unexpected order: {events:?}");
        }
    }

    #[test]
    fn kotlin_launch_starts_attach_listener_first() {
        assert_eq!(
            kotlin_jvm_args(vec!["-Xmx1g".into()], false),
            vec!["-XX:+StartAttachListener".to_string(), "-Xmx1g".into()]
        );
        assert_eq!(
            kotlin_jvm_args(vec!["-XX:+DisableAttachMechanism".into()], false),
            vec!["-XX:+DisableAttachMechanism".to_string()]
        );
    }

    #[test]
    fn kotlin_launch_on_windows_gets_no_attach_listener() {
        assert_eq!(kotlin_jvm_args(vec!["-Xmx1g".into()], true), vec!["-Xmx1g".to_string()]);
    }

    #[test]
    fn reads_the_port_the_jvm_chose() {
        assert_eq!(parse_jdwp_port("Listening for transport dt_socket at address: 51234"), Some(51234));
        assert_eq!(parse_jdwp_port("Listening for transport dt_socket at address: 127.0.0.1:51234"), Some(51234));
        assert_eq!(parse_jdwp_port("Listening for transport dt_socket at address: [::1]:51234"), Some(51234));
        assert_eq!(parse_jdwp_port("unrelated output"), None);
    }

    /// js-debug polls the `runInTerminal` pid with `kill(pid, 0)`; an unreaped zombie answers it as
    /// a live process and keeps the session open after the program ends.
    #[cfg(unix)]
    #[test]
    fn a_terminal_program_is_reaped_when_it_exits() {
        use ide_core::pty::native_pty_system;
        use portable_pty::{CommandBuilder, PtySize};
        let pair =
            native_pty_system().openpty(PtySize { rows: 24, cols: 80, pixel_width: 0, pixel_height: 0 }).unwrap();
        let mut cmd = CommandBuilder::new("/bin/sh");
        cmd.args(["-c", "exit 0"]);
        let child = pair.slave.spawn_command(cmd).unwrap();
        let pid = child.process_id().unwrap() as libc::pid_t;
        let exit = super::ProgramExit::default();
        super::reap_on_exit(child, exit.clone());
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while exit.get().is_none() {
            assert!(std::time::Instant::now() < deadline, "program was not reaped");
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        // SAFETY: signal 0 only checks whether the process exists.
        assert_eq!(unsafe { libc::kill(pid, 0) }, -1);
    }

    #[test]
    fn java_analyzer_long_windows_classpath_is_shortened_to_pathing_jar() {
        let dir = tempfile::tempdir().unwrap();
        let short_cp = vec![r"C:\app\target\classes".to_owned()];
        let mut short_args = serde_json::json!({
            "javaExec": r"E:\software\Java\jdk1.8.0_431\bin\java.exe",
            "mainClass": "com.example.App",
            "classPaths": short_cp,
            "vmArgs": ["-Dspring.output.ansi.enabled=always"],
            "args": [],
        });
        assert!(
            super::shorten_java_analyzer_classpath_with(&mut short_args, dir.path(), true, dir.path())
                .unwrap()
                .is_none()
        );
        assert_eq!(short_args["classPaths"].as_array().unwrap().len(), 1);

        let many: Vec<String> = (0..500)
            .map(|i| format!(r"C:\Users\dev\.m2\repository\org\springframework\boot\dep-{i:04}\dep-{i:04}.jar"))
            .collect();
        let mut long_args = serde_json::json!({
            "javaExec": r"E:\software\Java\jdk1.8.0_431\bin\java.exe",
            "mainClass": "com.example.App",
            "classPaths": many,
            "vmArgs": ["-Dspring.output.ansi.enabled=always"],
            "args": [],
        });
        let jar = super::shorten_java_analyzer_classpath_with(&mut long_args, dir.path(), true, dir.path())
            .unwrap()
            .expect("long Windows classpath must be shortened into a pathing jar");
        assert!(jar.is_file());
        let replaced = long_args["classPaths"].as_array().unwrap();
        assert_eq!(replaced.len(), 1);
        assert_eq!(replaced[0].as_str().unwrap(), jar.to_string_lossy());

        // On JDK 9+ the line goes to an @argfile java-analyzer writes, as Run's does.
        let jdk = dir.path().join("jdk-21");
        std::fs::create_dir_all(jdk.join("bin")).unwrap();
        std::fs::write(jdk.join("release"), "JAVA_VERSION=\"21.0.3\"\n").unwrap();
        std::fs::write(jdk.join("bin/java.exe"), "").unwrap();
        let mut modern = serde_json::json!({
            "javaExec": jdk.join("bin/java.exe").to_string_lossy(),
            "mainClass": "com.example.App",
            "classPaths": many,
        });
        let jar = super::shorten_java_analyzer_classpath_with(&mut modern, dir.path(), true, dir.path()).unwrap();
        assert!(jar.is_none());
        assert_eq!(modern["shortenCommandLine"], "argfile");
        assert_eq!(modern["classPaths"].as_array().unwrap().len(), many.len());

        // A line that fits, as Run measures it, isn't shortened for Debug either: a 30,000-character
        // classpath with the arguments java-analyzer adds stays under Windows' 32,000.
        let mut fits: Vec<String> = Vec::new();
        while fits.join(";").len() < 30_000 {
            fits.push(format!(r"C:\Users\dev\.m2\repository\org\example\lib-{0:04}\lib-{0:04}.jar", fits.len()));
        }
        let mut near_limit = serde_json::json!({
            "javaExec": jdk.join("bin/java.exe").to_string_lossy(),
            "mainClass": "com.example.App",
            "classPaths": fits,
            "vmArgs": ["-Dspring.output.ansi.enabled=always"],
            "args": ["--spring.profiles.active=dev"],
        });
        let jar = super::shorten_java_analyzer_classpath_with(&mut near_limit, dir.path(), true, dir.path()).unwrap();
        assert!(jar.is_none());
        assert!(near_limit.get("shortenCommandLine").is_none());

        for key in ["classPaths", "modulePaths"] {
            let mut unicode = modern.clone();
            unicode.as_object_mut().unwrap().remove("shortenCommandLine");
            unicode["modulePaths"] = serde_json::json!([]);
            unicode[key].as_array_mut().unwrap().push(serde_json::json!(r"C:\用户\lib.jar"));
            let jar = super::shorten_java_analyzer_classpath_with(&mut unicode, dir.path(), true, dir.path()).unwrap();
            assert!(jar.unwrap().is_file());
            assert_eq!(unicode["shortenCommandLine"], "none");
        }

        // The configuration's choice: None and @argfile leave the line to java-analyzer, a JAR
        // manifest is made even for a short classpath.
        for (choice, shortened) in [("none", false), ("argfile", false), ("jarmanifest", true)] {
            let classpath = if shortened { short_cp.clone() } else { many.clone() };
            let mut args = serde_json::json!({ "mainClass": "com.example.App", "classPaths": classpath, "shortenCommandLine": choice });
            let jar = super::shorten_java_analyzer_classpath_with(&mut args, dir.path(), true, dir.path()).unwrap();
            assert_eq!(jar.is_some(), shortened, "{choice}");
            assert_eq!(args["shortenCommandLine"], if shortened { "none" } else { choice });
            assert_eq!(
                args["classPaths"].as_array().unwrap().len() == 1,
                shortened || classpath.len() == 1,
                "{choice}"
            );
        }
    }
}
