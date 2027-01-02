//! Integrated terminal sessions over a native PTY, or over a [`TerminalChannel`]
//! such as an SSH shell. Rendering is xterm.js.

mod completion;
mod fish;
mod history;
mod integration;
mod scrollback;

use ide_core::pty::native_pty_system;
use ide_core::utf8::Utf8Decoder;
use ide_core::{IdeError, IdeEvent, IdeResult, SharedSink, TerminalId};
use parking_lot::{Condvar, Mutex};
use portable_pty::{ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::{BTreeMap, HashMap};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::time::{Duration, Instant};

pub use completion::{FishLine, TerminalCompletionRequest, TerminalSuggestion, TerminalSuggestionKind, complete};
pub use history::history;

/// Output is flushed to the UI at most this long after the first unsent byte (Max FPS
/// Unlimited; a lower setting batches longer, see `ide_core::output_rate`).
const BATCH_INTERVAL: Duration = Duration::from_millis(4);

fn batch_interval() -> Duration {
    ide_core::output_rate::batch_interval(BATCH_INTERVAL)
}
/// …or as soon as this much text is pending.
const BATCH_BYTES: usize = 64 * 1024;
/// After the shell exits, how long to keep draining output still in flight.
const EXIT_DRAIN: Duration = Duration::from_millis(250);
/// High-water mark for output not yet consumed by the pump: producers (the PTY reader or a
/// remote channel) block past it, which applies kernel pipe backpressure instead of letting
/// a slow UI accumulate unbounded chunks in memory.
const OUTPUT_HIGH_WATER: usize = 16 * 1024 * 1024;

#[derive(Default)]
struct BudgetState {
    pending: usize,
    closed: bool,
}

/// Byte budget shared by the output producers and the pump that consumes them.
#[derive(Clone, Default)]
struct ByteBudget(Arc<(Mutex<BudgetState>, Condvar)>);

impl ByteBudget {
    /// Reserves `bytes` in the queue, waiting for the pump to catch up. An oversized chunk
    /// is let through (waiting cannot free memory already allocated by its producer).
    fn acquire(&self, bytes: usize) -> bool {
        let (lock, cv) = &*self.0;
        let mut state = lock.lock();
        while !state.closed && bytes < OUTPUT_HIGH_WATER && state.pending + bytes > OUTPUT_HIGH_WATER {
            cv.wait(&mut state);
        }
        if state.closed {
            return false;
        }
        state.pending += bytes;
        true
    }

    fn release(&self, bytes: usize) {
        let (lock, cv) = &*self.0;
        let mut state = lock.lock();
        state.pending = state.pending.saturating_sub(bytes);
        cv.notify_all();
    }

    fn close(&self) {
        let (lock, cv) = &*self.0;
        lock.lock().closed = true;
        cv.notify_all();
    }
}

#[derive(Clone)]
struct OutputSender {
    tx: mpsc::Sender<Msg>,
    budget: ByteBudget,
}

struct OutputReceiver {
    rx: mpsc::Receiver<Msg>,
    budget: ByteBudget,
}

impl Drop for OutputReceiver {
    fn drop(&mut self) {
        // A panicking pump must not leave producers waiting on a budget nobody releases.
        self.budget.close();
    }
}

impl OutputSender {
    fn data(&self, data: &[u8]) -> bool {
        if !self.budget.acquire(data.len()) {
            return false;
        }
        if self.tx.send(Msg::Data(data.to_vec())).is_err() {
            self.budget.release(data.len());
            return false;
        }
        true
    }

    fn exited(&self, code: Option<i32>) {
        let _ = self.tx.send(Msg::Exited(code));
    }
}
/// Grace period between SIGHUP and SIGKILL on [`TerminalManager::kill`].
#[cfg(unix)]
const KILL_GRACE: Duration = Duration::from_millis(1500);

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TerminalOptions {
    pub cwd: ide_core::IpcPath,
    /// Defaults to the user's login shell (passwd entry, then `$SHELL`; PowerShell or `COMSPEC` on Windows).
    pub shell: Option<String>,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub cols: u16,
    pub rows: u16,
    /// Make zsh / bash / fish report their working directory (OSC 7) at every prompt.
    #[serde(default)]
    #[specta(optional)]
    pub shell_integration: bool,
    /// Only interactive project shells opt into the selected local SDKs.
    #[serde(default)]
    #[specta(optional)]
    pub use_project_sdks: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TerminalInfo {
    pub id: TerminalId,
    pub title: String,
    pub pid: Option<u32>,
}

/// Live terminal session state for reattaching across window reconnects.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TerminalSessionInfo {
    pub id: TerminalId,
    pub title: String,
    pub pid: Option<u32>,
    pub cwd: String,
    pub app_title: Option<String>,
    pub command_running: bool,
    /// The window that listed it already shows its output (it opened or attached it); another
    /// window of the same project may adopt the rest.
    #[serde(default)]
    pub shown: bool,
}

/// Snapshot and live binding returned when reattaching to an existing session.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TerminalAttach {
    pub session: TerminalSessionInfo,
    pub buffered: String,
}

/// A terminal whose shell runs elsewhere (an SSH channel). Its output and exit
/// arrive through the [`TerminalFeed`] paired with it by [`feed`].
pub trait TerminalChannel: Send + Sync {
    fn write(&self, data: &[u8]) -> IdeResult<()>;
    fn resize(&self, cols: u16, rows: u16) -> IdeResult<()>;
    /// Hangs up; the exit is still reported through the feed.
    fn close(&self);
}

/// Where a [`TerminalChannel`] reports its output and exit.
#[derive(Clone)]
pub struct TerminalFeed(OutputSender);

impl TerminalFeed {
    pub fn output(&self, data: &[u8]) {
        // A remote feed is called from a Tokio task: tell the runtime to park this worker
        // so the byte-budget wait cannot starve other tasks (it spawns a replacement).
        // Native PTY output comes from a dedicated thread, which blocks directly.
        if matches!(
            tokio::runtime::Handle::try_current(),
            Ok(handle) if handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread
        ) {
            tokio::task::block_in_place(|| self.0.data(data));
        } else {
            self.0.data(data);
        }
    }

    pub fn exited(&self, code: Option<i32>) {
        self.0.exited(code);
    }
}

/// The receiving end of a [`TerminalFeed`], handed to [`TerminalManager::attach`].
pub struct FeedReceiver {
    rx: Option<mpsc::Receiver<Msg>>,
    budget: Option<ByteBudget>,
}

impl FeedReceiver {
    fn into_parts(mut self) -> OutputReceiver {
        OutputReceiver {
            rx: self.rx.take().expect("feed not already attached"),
            budget: self.budget.take().expect("feed not already attached"),
        }
    }
}

impl Drop for FeedReceiver {
    fn drop(&mut self) {
        // A channel that never attached must not leave its producers blocked on the budget.
        if let Some(budget) = self.budget.take() {
            budget.close();
        }
    }
}

/// A feed for a channel that is about to be opened.
pub fn feed() -> (TerminalFeed, FeedReceiver) {
    let (tx, rx) = mpsc::channel();
    let budget = ByteBudget::default();
    (TerminalFeed(OutputSender { tx, budget: budget.clone() }), FeedReceiver { rx: Some(rx), budget: Some(budget) })
}

enum Io {
    Pty {
        // Cancel input before dropping the master (ClosePseudoConsole on Windows).
        writer: ide_core::input::InputWriter,
        master: Mutex<Box<dyn MasterPty + Send>>,
        killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    },
    Channel {
        channel: Box<dyn TerminalChannel>,
        size: Mutex<(u16, u16)>,
    },
}

type OutputFn = Box<dyn Fn(String) + Send>;

struct OutputState {
    scrollback: scrollback::Scrollback,
    /// Where the output goes, by viewer (a window showing the terminal).
    viewers: Vec<(String, OutputFn)>,
}

impl OutputState {
    fn new(cwd: String, viewer: String, on_output: OutputFn) -> Self {
        Self { scrollback: scrollback::Scrollback::new(cwd), viewers: vec![(viewer, on_output)] }
    }

    fn show(&mut self, viewer: &str, on_output: OutputFn) {
        self.viewers.retain(|(v, _)| v != viewer);
        self.viewers.push((viewer.to_owned(), on_output));
    }

    fn shown_to(&self, viewer: &str) -> bool {
        self.viewers.iter().any(|(v, _)| v == viewer)
    }
}

struct Session {
    /// The project (or window without one) it belongs to: closing that project closes it.
    key: String,
    info: TerminalInfo,
    io: Io,
    output: Arc<Mutex<OutputState>>,
    sink: Arc<Mutex<SharedSink>>,
    exited: Arc<AtomicBool>,
    started: Instant,
    /// The first input was logged (startup diagnostics, see `spawn`).
    input_logged: AtomicBool,
    /// The process started is a launcher of the real shell (see [`is_git_launcher`]).
    #[cfg_attr(not(windows), allow(dead_code))]
    launcher: bool,
    /// The fish that was started here, when the shell is fish.
    fish: Option<String>,
}

type Sessions = Arc<Mutex<HashMap<TerminalId, Arc<Session>>>>;

#[derive(Default)]
pub struct TerminalManager {
    sessions: Sessions,
}

enum Msg {
    Data(Vec<u8>),
    Exited(Option<i32>),
}

/// Runs when a PTY exits, before the exit event is forwarded to the current sink.
pub type TerminalExitHook = Arc<dyn Fn(Option<i32>) + Send + Sync>;

enum Launch<'a> {
    Shell(Option<&'a str>),
    Program,
}

impl TerminalManager {
    pub fn new() -> Self {
        Self::default()
    }

    /// Starts a shell; output goes to `on_output` from a reader thread, batched
    /// (~4ms) to limit IPC chatter and always split on UTF-8 boundaries.
    /// Calls `on_exit` if supplied and emits `IdeEvent::TerminalExited` to the current sink.
    /// `key` is what it is filed under ([`Self::list_key`]), `viewer` the window that shows it.
    pub fn spawn(
        &self,
        options: TerminalOptions,
        (key, viewer): (String, String),
        sink: SharedSink,
        on_output: Box<dyn Fn(String) + Send>,
        on_exit: Option<TerminalExitHook>,
    ) -> IdeResult<TerminalInfo> {
        self.spawn_impl(options, (key, viewer), sink, on_output, on_exit, Launch::Shell(None))
    }

    /// Activate a trusted project's environment before the first prompt where the shell supports it.
    /// The command comes from the host, never from the terminal's IPC options.
    pub fn spawn_shell(
        &self,
        options: TerminalOptions,
        activation: Option<&str>,
        owner: (String, String),
        sink: SharedSink,
        on_output: Box<dyn Fn(String) + Send>,
    ) -> IdeResult<TerminalInfo> {
        self.spawn_impl(options, owner, sink, on_output, None, Launch::Shell(activation))
    }

    /// Runs an approved absolute executable with exact arguments and cwd.
    /// A missing project directory fails instead of falling back to the home directory.
    pub fn spawn_program(
        &self,
        options: TerminalOptions,
        (key, viewer): (String, String),
        sink: SharedSink,
        on_output: Box<dyn Fn(String) + Send>,
        on_exit: Option<TerminalExitHook>,
    ) -> IdeResult<TerminalInfo> {
        if !options.shell.as_deref().is_some_and(|p| Path::new(p).is_absolute())
            || !options.cwd.is_absolute()
            || !options.cwd.is_dir()
        {
            return Err(IdeError::invalid("a program PTY requires an absolute executable and an existing cwd"));
        }
        self.spawn_impl(options, (key, viewer), sink, on_output, on_exit, Launch::Program)
    }

    fn spawn_impl(
        &self,
        options: TerminalOptions,
        (key, viewer): (String, String),
        sink: SharedSink,
        on_output: Box<dyn Fn(String) + Send>,
        on_exit: Option<TerminalExitHook>,
        launch: Launch<'_>,
    ) -> IdeResult<TerminalInfo> {
        let (exact, mut activation) = match launch {
            Launch::Shell(line) => (false, line),
            Launch::Program => (true, None),
        };
        let spawn_started = Instant::now();
        let size = pty_size(options.cols, options.rows);
        let pair = native_pty_system().openpty(size).map_err(|e| IdeError::internal(format!("openpty failed: {e}")))?;

        let wsl = if cfg!(windows) && !exact { wsl_shell(&options) } else { None };
        let (shell, mut args) = if exact {
            (options.shell.clone().expect("spawn_program checked the executable"), options.args.clone())
        } else {
            wsl.clone().unwrap_or_else(|| resolve_shell(options.shell.as_deref(), &options.args))
        };
        let mut env = terminal_env(&options.env);
        if let Some(msystem) = default_msystem(&shell, &options.env, std::env::var("MSYSTEM").ok().as_deref()) {
            env.insert("MSYSTEM".to_owned(), msystem.to_owned());
        }
        if default_chere_invoking(&shell, &options.env, std::env::var("CHERE_INVOKING").ok().as_deref()) {
            env.insert("CHERE_INVOKING".to_owned(), "1".to_owned());
        }
        if options.shell_integration && !exact {
            let kind = shell_kind(&shell);
            if integration::apply(&kind, &mut args, &mut env, activation) {
                activation = None;
            }
        }
        let mut cmd = CommandBuilder::new(&shell);
        cmd.args(&args);
        // wsl.exe takes the directory through `--cd`; a UNC share is no valid process cwd.
        let cwd = if exact {
            options.cwd.0.clone()
        } else if wsl.is_some() {
            resolve_cwd(Path::new(""))
        } else {
            resolve_cwd(&options.cwd)
        };
        cmd.cwd(&cwd);
        // portable-pty starts from a base env that re-reads HKCU\Environment on
        // Windows. A REG_MULTI_SZ value's interior NULs split the environment
        // block and CreateProcessW fails with os error 87 (#6806). Build the
        // child's environment from sanitized host vars instead.
        cmd.env_clear();
        for (k, v) in ide_core::process::spawnable_launch_vars_in(&cwd, env.keys()) {
            cmd.env(k, v);
        }
        for (k, v) in env {
            if ide_core::process::is_spawnable_env_pair(std::ffi::OsStr::new(&k), std::ffi::OsStr::new(&v)) {
                cmd.env(k, v);
            }
        }
        apply_powershell_env(&shell, &mut cmd);
        #[cfg(windows)]
        if let Some(path) = cmd
            .get_env("PATH")
            .and_then(|path| ide_core::process::windows_child_path(std::ffi::OsStr::new(&shell), path))
        {
            cmd.env("PATH", path);
        }

        #[cfg(unix)]
        let wait_writable = ide_core::input::nonblocking(
            pair.master.as_raw_fd().ok_or_else(|| std::io::Error::other("PTY has no file descriptor"))?,
        )?;
        #[cfg(unix)]
        let wait_readable = ide_core::input::readable(
            pair.master.as_raw_fd().ok_or_else(|| std::io::Error::other("PTY has no file descriptor"))?,
        )?;

        let mut child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| IdeError::unavailable(format!("failed to start shell `{shell}`: {e}")))?;
        // The child holds its own copy of the slave; dropping ours lets reads hit EOF on exit.
        drop(pair.slave);

        let reader = pair.master.try_clone_reader().map_err(|e| IdeError::internal(format!("pty reader: {e}")))?;
        let writer = pair.master.take_writer().map_err(|e| IdeError::internal(format!("pty writer: {e}")))?;

        let id = TerminalId::next();
        let info = TerminalInfo { id, title: shell_title(&shell), pid: child.process_id() };
        let exited = Arc::new(AtomicBool::new(false));
        let writer = ide_core::input::InputWriter::new(
            format!("openidea-term-write-{}", id.0),
            writer,
            #[cfg(unix)]
            wait_writable,
            move |e| {
                tracing::warn!(%id, "terminal input: {e}");
            },
        )
        .inspect_err(|_| {
            let _ = child.kill();
            let _ = child.wait();
        })?;
        let output = Arc::new(Mutex::new(OutputState::new(cwd.to_string_lossy().into_owned(), viewer, on_output)));
        let sink = Arc::new(Mutex::new(sink));
        let session = Arc::new(Session {
            key,
            info: info.clone(),
            io: Io::Pty { writer, master: Mutex::new(pair.master), killer: Mutex::new(child.clone_killer()) },
            output: output.clone(),
            sink: sink.clone(),
            exited: exited.clone(),
            started: Instant::now(),
            input_logged: AtomicBool::new(false),
            launcher: cfg!(windows) && is_git_launcher(&shell),
            fish: (Path::new(&shell).file_name() == Some("fish".as_ref())).then(|| shell.clone()),
        });
        self.sessions.lock().insert(id, session);

        let (tx, rx) = mpsc::channel::<Msg>();
        let budget = ByteBudget::default();
        let out = OutputSender { tx, budget: budget.clone() };
        let spawned = spawn_reader(
            id,
            reader,
            out.clone(),
            #[cfg(unix)]
            wait_readable,
        )
        .and_then(|_| spawn_waiter(id, child, out))
        .and_then(|_| {
            spawn_pump(
                id,
                OutputReceiver { rx, budget: budget.clone() },
                output,
                exited,
                self.sessions.clone(),
                sink,
                on_exit,
            )
        });
        if let Err(e) = spawned {
            budget.close();
            if let Some(s) = self.sessions.lock().remove(&id) {
                terminate(&s);
            }
            return Err(IdeError::internal(format!("failed to start terminal threads: {e}")));
        }
        // Info level, with the first output and input below: a session that starts but never shows a
        // prompt can then be told apart in a user's log (no output, or no reply to the shell's query).
        // `ms`: the PTY and the shell process (not the shell's own start-up, see "first output").
        let ms = spawn_started.elapsed().as_millis();
        tracing::info!(%id, shell, pid = ?info.pid, cols = size.cols, rows = size.rows, ms, "terminal spawned");
        // Keep the existing input path for shells without startup hooks or with integration disabled.
        if let Some(line) = activation {
            let _ = self.write(id, &format!(" {line}\r"));
        }
        Ok(info)
    }

    /// Registers an opened `channel` as terminal `title`; its output (from `feed`)
    /// is batched and decoded as a PTY's is, and its exit emits `IdeEvent::TerminalExited`.
    #[allow(clippy::too_many_arguments)]
    pub fn attach(
        &self,
        title: String,
        size: (u16, u16),
        channel: Box<dyn TerminalChannel>,
        feed: FeedReceiver,
        (key, viewer): (String, String),
        sink: SharedSink,
        on_output: Box<dyn Fn(String) + Send>,
    ) -> IdeResult<TerminalInfo> {
        let id = TerminalId::next();
        let info = TerminalInfo { id, title, pid: None };
        let exited = Arc::new(AtomicBool::new(false));
        let output = Arc::new(Mutex::new(OutputState::new(String::new(), viewer, on_output)));
        let sink = Arc::new(Mutex::new(sink));
        let session = Arc::new(Session {
            key,
            info: info.clone(),
            io: Io::Channel { channel, size: Mutex::new(size) },
            output: output.clone(),
            sink: sink.clone(),
            exited: exited.clone(),
            started: Instant::now(),
            input_logged: AtomicBool::new(false),
            launcher: false,
            fish: None,
        });
        self.sessions.lock().insert(id, session);
        let receiver = feed.into_parts();
        let budget = receiver.budget.clone();
        if let Err(e) = spawn_pump(id, receiver, output, exited, self.sessions.clone(), sink, None) {
            budget.close();
            if let Some(s) = self.sessions.lock().remove(&id) {
                terminate(&s);
            }
            return Err(IdeError::internal(format!("failed to start terminal threads: {e}")));
        }
        tracing::info!(%id, title = info.title, "terminal attached");
        Ok(info)
    }

    pub fn write(&self, id: TerminalId, data: &str) -> IdeResult<()> {
        let session = self.session(id)?;
        if !session.input_logged.swap(true, Ordering::Relaxed) {
            let cursor_report = data.starts_with("\x1b[") && data.ends_with('R');
            let ms = session.started.elapsed().as_millis();
            tracing::info!(%id, ms, bytes = data.len(), cursor_report, "terminal first input");
        }
        match &session.io {
            Io::Pty { writer, .. } => writer.write(data.as_bytes())?,
            Io::Channel { channel, .. } => channel.write(data.as_bytes())?,
        }
        Ok(())
    }

    pub fn resize(&self, id: TerminalId, cols: u16, rows: u16) -> IdeResult<()> {
        let session = self.session(id)?;
        match &session.io {
            Io::Pty { master, .. } => master
                .lock()
                .resize(pty_size(cols, rows))
                .map_err(|e| IdeError::internal(format!("resize failed: {e}"))),
            Io::Channel { channel, size } => {
                let new = pty_size(cols, rows);
                *size.lock() = (new.cols, new.rows);
                channel.resize(new.cols, new.rows)
            }
        }
    }

    /// Detaches every terminal opened by `key` so it can be terminated on a background thread
    /// without blocking the caller or racing a new project opened in the same window.
    pub fn detach_key(&self, key: &str) -> DetachedTerminals {
        let mut sessions = self.sessions.lock();
        let ids: Vec<TerminalId> = sessions.iter().filter(|(_, s)| s.key == key).map(|(id, _)| *id).collect();
        DetachedTerminals(ids.into_iter().filter_map(|id| sessions.remove(&id)).collect())
    }

    /// Closes the terminals `key` opened: the project of that window is closing.
    pub fn kill_key(&self, key: &str) {
        self.detach_key(key).terminate();
    }

    pub fn kill(&self, id: TerminalId) -> IdeResult<()> {
        let session = self.sessions.lock().remove(&id).ok_or_else(|| not_found(id))?;
        terminate(&session);
        Ok(())
    }

    /// The fish a terminal was started with; none when its shell is another one.
    pub fn fish_program(&self, id: TerminalId) -> Option<String> {
        self.session(id).ok()?.fish.clone()
    }

    /// Whether the shell is running a command, so closing its tab should ask first
    /// (as IDEA does). On Unix: the PTY's foreground process
    /// group isn't the shell's, i.e. a job is in the foreground (background helpers
    /// such as prompt daemons don't count). On Windows: child processes or a Git Bash
    /// command reported by shell integration.
    pub fn is_busy(&self, id: TerminalId) -> IdeResult<bool> {
        let session = self.session(id)?;
        if session.exited.load(Ordering::Acquire) {
            return Ok(false);
        }
        // Git Bash can emit OSC 133;C before the MSYS process appears in the Windows snapshot.
        if session.launcher && session.output.lock().scrollback.command_running {
            return Ok(true);
        }
        Ok(busy_sessions(std::slice::from_ref(&session))[0])
    }

    /// For each live terminal of `key` whose program reads keys itself, which of `pids` run in its
    /// foreground. On Unix: the PTY's foreground process group, while the terminal is out of line
    /// mode (a program that only prints would leave the input to the shell). On Windows: the
    /// shell's descendants, since a console has no foreground group.
    pub fn foreground_jobs(&self, key: &str, pids: &[u32]) -> Vec<ForegroundJob> {
        let sessions: Vec<Arc<Session>> = self
            .sessions
            .lock()
            .values()
            .filter(|s| s.key == key && !s.exited.load(Ordering::Acquire))
            .cloned()
            .collect();
        #[cfg(windows)]
        let processes = win::processes();
        let mut jobs: Vec<ForegroundJob> = sessions
            .iter()
            .filter_map(|session| {
                #[cfg(unix)]
                let pids = foreground_of(session, pids);
                #[cfg(windows)]
                let pids = session.info.pid.map(|shell| descendants_of(&processes, shell, pids)).unwrap_or_default();
                #[cfg(not(any(unix, windows)))]
                let pids: Vec<u32> = Vec::new();
                let cwd = session.output.lock().scrollback.cwd.clone();
                (!pids.is_empty()).then_some(ForegroundJob { id: session.info.id, cwd, pids })
            })
            .collect();
        jobs.sort_by_key(|j| j.id);
        jobs
    }

    /// What terminal `id` is filed under ([`Self::list_key`]).
    pub fn key_of(&self, id: TerminalId) -> Option<String> {
        self.sessions.lock().get(&id).map(|s| s.key.clone())
    }

    /// Whether a terminal session is still registered.
    pub fn contains(&self, id: TerminalId) -> bool {
        self.sessions.lock().contains_key(&id)
    }

    pub fn list(&self) -> Vec<TerminalInfo> {
        let mut out: Vec<TerminalInfo> = self.sessions.lock().values().map(|s| s.info.clone()).collect();
        out.sort_by_key(|i| i.id);
        out
    }

    /// Live sessions belonging to `key`, with their current working directory,
    /// running-program title, busy state and whether `viewer` shows them.
    pub fn list_key(&self, key: &str, viewer: &str) -> Vec<TerminalSessionInfo> {
        let sessions: Vec<Arc<Session>> = self
            .sessions
            .lock()
            .values()
            .filter(|s| s.key == key && !s.exited.load(Ordering::Acquire))
            .cloned()
            .collect();
        let busy = busy_sessions(&sessions);
        let mut out: Vec<TerminalSessionInfo> =
            sessions.iter().zip(busy).map(|(s, busy)| session_info(s, busy, viewer)).collect();
        out.sort_by_key(|i| i.id);
        out
    }

    /// Sends `id`'s output to `viewer`'s `on_output` (instead of its earlier one), returning its
    /// buffered scrollback and current state without dropping or duplicating bytes between them.
    /// Other viewers keep getting it.
    #[allow(clippy::too_many_arguments)]
    pub fn reattach(
        &self,
        id: TerminalId,
        key: &str,
        viewer: &str,
        cols: u16,
        rows: u16,
        sink: SharedSink,
        on_output: Box<dyn Fn(String) + Send>,
    ) -> IdeResult<TerminalAttach> {
        let session = self.session(id)?;
        if session.key != key || session.exited.load(Ordering::Acquire) {
            return Err(not_found(id));
        }
        *session.sink.lock() = sink;
        let (buffered, cwd, app_title, osc_running, alt_screen) = {
            let mut out = session.output.lock();
            let buffered = out.scrollback.snapshot();
            let cwd = out.scrollback.cwd.clone();
            let app_title = out.scrollback.app_title.clone();
            let osc_running = out.scrollback.command_running;
            let alt_screen = out.scrollback.is_alt_screen();
            out.show(viewer, on_output);
            (buffered, cwd, app_title, osc_running, alt_screen)
        };
        if cols > 0 && rows > 0 {
            let _ = self.resize(id, cols, rows);
        }
        #[cfg(unix)]
        if alt_screen
            && let Io::Pty { master, .. } = &session.io
            && let Some(fg) = master.lock().process_group_leader().filter(|&fg| fg > 0)
        {
            // Full-screen TUIs (`watch`, `vim`, `htop`) repaint on SIGWINCH even when cols×rows matched.
            unsafe {
                libc::kill(-fg, libc::SIGWINCH);
            }
        }
        #[cfg(not(unix))]
        let _ = alt_screen;
        let busy = busy_sessions(std::slice::from_ref(&session))[0];
        Ok(TerminalAttach {
            session: TerminalSessionInfo {
                id: session.info.id,
                title: session.info.title.clone(),
                pid: session.info.pid,
                cwd,
                app_title,
                command_running: osc_running || busy,
                shown: true,
            },
            buffered,
        })
    }

    /// Stops sending `id`'s output to `viewer`, keeping the session.
    pub fn drop_viewer_of(&self, id: TerminalId, viewer: &str) {
        if let Ok(session) = self.session(id) {
            session.output.lock().viewers.retain(|(v, _)| v != viewer);
        }
    }

    /// Stops sending output to `viewer` (a window that left the project), keeping the sessions.
    pub fn drop_viewer(&self, viewer: &str) {
        let sessions: Vec<Arc<Session>> = self.sessions.lock().values().cloned().collect();
        for s in sessions {
            s.output.lock().viewers.retain(|(v, _)| v != viewer);
        }
    }

    /// Drops live client output callbacks when a remote window disconnects, while
    /// keeping the PTYs and their scrollback buffers running.
    pub fn detach_output(&self) {
        let sessions: Vec<Arc<Session>> = self.sessions.lock().values().cloned().collect();
        for s in sessions {
            s.output.lock().viewers.clear();
        }
    }

    /// Current PTY size of a session (for diagnostics and tests).
    pub fn size(&self, id: TerminalId) -> IdeResult<(u16, u16)> {
        let session = self.session(id)?;
        match &session.io {
            Io::Pty { master, .. } => {
                let size = master.lock().get_size().map_err(|e| IdeError::internal(e.to_string()))?;
                Ok((size.cols, size.rows))
            }
            Io::Channel { size, .. } => Ok(*size.lock()),
        }
    }

    fn session(&self, id: TerminalId) -> IdeResult<Arc<Session>> {
        self.sessions.lock().get(&id).cloned().ok_or_else(|| not_found(id))
    }

    /// Terminates every session (shutting down).
    pub fn kill_all(&self) {
        let sessions: Vec<_> = self.sessions.lock().drain().map(|(_, s)| s).collect();
        for s in sessions {
            terminate(&s);
        }
    }
}

impl Drop for TerminalManager {
    fn drop(&mut self) {
        self.kill_all();
    }
}

fn not_found(id: TerminalId) -> IdeError {
    IdeError::not_found(format!("no such terminal: {id}"))
}

/// Whether each of `sessions` runs a command (see [`TerminalManager::is_busy`]). On Windows
/// this takes one process snapshot for all of them.
fn busy_sessions(sessions: &[Arc<Session>]) -> Vec<bool> {
    #[cfg(windows)]
    let processes = if sessions.iter().any(|s| s.info.pid.is_some()) { win::processes() } else { Vec::new() };
    sessions
        .iter()
        .map(|session| {
            let Some(pid) = session.info.pid else { return false };
            #[cfg(unix)]
            {
                let Io::Pty { master, .. } = &session.io else { return false };
                let leader = master.lock().process_group_leader();
                leader.is_some_and(|fg| u32::try_from(fg).ok() != Some(pid))
            }
            #[cfg(windows)]
            {
                runs_command(&processes, pid, session.launcher)
            }
            #[cfg(not(any(unix, windows)))]
            {
                let _ = pid;
                false
            }
        })
        .collect()
}

/// The processes in the foreground of one terminal ([`TerminalManager::foreground_jobs`]).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ForegroundJob {
    pub id: TerminalId,
    /// The shell's directory, as it last reported it.
    pub cwd: String,
    pub pids: Vec<u32>,
}

#[cfg(unix)]
fn foreground_of(session: &Session, pids: &[u32]) -> Vec<u32> {
    let Io::Pty { master, .. } = &session.io else { return Vec::new() };
    let master = master.lock();
    let (Some(group), Some(fd)) = (master.process_group_leader(), master.as_raw_fd()) else { return Vec::new() };
    // SAFETY: an all-zero termios is a valid value, filled in by the call; `fd` is the open PTY master.
    let line_mode = unsafe {
        let mut termios: libc::termios = std::mem::zeroed();
        libc::tcgetattr(fd, &mut termios) != 0 || termios.c_lflag & libc::ICANON != 0
    };
    if line_mode {
        return Vec::new();
    }
    // SAFETY: plain libc call; a dead pid returns -1.
    pids.iter().copied().filter(|&pid| unsafe { libc::getpgid(pid as libc::pid_t) } == group).collect()
}

/// Those of `pids` that descend from `root` (or are it), given every process as `(pid, parent pid)`.
#[cfg_attr(not(windows), allow(dead_code))]
fn descendants_of(processes: &[(u32, u32)], root: u32, pids: &[u32]) -> Vec<u32> {
    let parents: HashMap<u32, u32> = processes.iter().copied().collect();
    // Windows reuses pids, so parent links may form a cycle: the walk is bounded.
    let descends = |pid: u32| {
        std::iter::successors(Some(pid), |p| parents.get(p).copied().filter(|&pp| pp != 0)).take(64).any(|p| p == root)
    };
    pids.iter().copied().filter(|&pid| descends(pid)).collect()
}

/// The directory process `pid` works in; `None` where the OS does not tell.
pub fn process_cwd(pid: u32) -> Option<PathBuf> {
    #[cfg(target_os = "linux")]
    {
        std::fs::read_link(format!("/proc/{pid}/cwd")).ok()
    }
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::ffi::OsStrExt;
        // SAFETY: an all-zero proc_vnodepathinfo is a valid value of this plain C struct.
        let mut info: libc::proc_vnodepathinfo = unsafe { std::mem::zeroed() };
        let size = std::mem::size_of_val(&info) as libc::c_int;
        // SAFETY: `info` is a writable buffer of `size` bytes for PROC_PIDVNODEPATHINFO.
        let got = unsafe {
            libc::proc_pidinfo(pid as libc::c_int, libc::PROC_PIDVNODEPATHINFO, 0, (&raw mut info).cast(), size)
        };
        if got != size {
            return None;
        }
        let path: Vec<u8> = info.pvi_cdir.vip_path.iter().flatten().map(|&c| c as u8).take_while(|&b| b != 0).collect();
        (!path.is_empty()).then(|| PathBuf::from(std::ffi::OsStr::from_bytes(&path)))
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = pid;
        None
    }
}

/// Whether the shell `pid` runs a command, given every process as `(pid, parent pid)`: it
/// has a child. A `launcher` runs the real shell as its only child, whose children count.
#[cfg_attr(not(windows), allow(dead_code))]
fn runs_command(processes: &[(u32, u32)], pid: u32, launcher: bool) -> bool {
    let children = |parent: u32| processes.iter().filter(move |&&(p, pp)| pp == parent && p != parent).map(|&(p, _)| p);
    if launcher {
        let mut direct = children(pid);
        if let (Some(shell), None) = (direct.next(), direct.next()) {
            return children(shell).next().is_some();
        }
    }
    children(pid).next().is_some()
}

/// Whether `shell` is Git for Windows' `bin\bash.exe` (or `bin\sh.exe`): a small launcher
/// that runs `usr\bin\bash.exe` as its child, so that child, not the launcher, is the shell
/// whose children mean a command runs. Relative names are looked up on `PATH`.
#[cfg_attr(not(windows), allow(dead_code))]
fn is_git_launcher(shell: &str) -> bool {
    let path = if Path::new(shell).is_absolute() { Some(PathBuf::from(shell)) } else { find_in_path(shell) };
    let Some(path) = path else { return false };
    let (Some(name), Some(bin)) = (path.file_name(), path.parent()) else { return false };
    bin.file_name().is_some_and(|b| b.eq_ignore_ascii_case("bin"))
        && bin.parent().is_some_and(|git| git.join("usr").join("bin").join(name).is_file())
}

#[cfg(windows)]
mod win {
    use std::ffi::c_void;

    const TH32CS_SNAPPROCESS: u32 = 0x2;
    const INVALID_HANDLE_VALUE: isize = -1;

    /// `PROCESSENTRY32W` from `<tlhelp32.h>`.
    #[repr(C)]
    struct ProcessEntry32W {
        dw_size: u32,
        cnt_usage: u32,
        th32_process_id: u32,
        th32_default_heap_id: usize,
        th32_module_id: u32,
        cnt_threads: u32,
        th32_parent_process_id: u32,
        pc_pri_class_base: i32,
        dw_flags: u32,
        sz_exe_file: [u16; 260],
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn CreateToolhelp32Snapshot(flags: u32, pid: u32) -> *mut c_void;
        fn Process32FirstW(snapshot: *mut c_void, entry: *mut ProcessEntry32W) -> i32;
        fn Process32NextW(snapshot: *mut c_void, entry: *mut ProcessEntry32W) -> i32;
        fn CloseHandle(handle: *mut c_void) -> i32;
    }

    /// `(pid, parent pid)` of every running process, from one snapshot.
    pub fn processes() -> Vec<(u32, u32)> {
        let mut out = Vec::new();
        // SAFETY: plain Win32 calls on a locally owned snapshot handle and entry buffer.
        unsafe {
            let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snapshot.is_null() || snapshot as isize == INVALID_HANDLE_VALUE {
                return out;
            }
            let mut entry: ProcessEntry32W = std::mem::zeroed();
            entry.dw_size = std::mem::size_of::<ProcessEntry32W>() as u32;
            let mut ok = Process32FirstW(snapshot, &mut entry);
            while ok != 0 {
                out.push((entry.th32_process_id, entry.th32_parent_process_id));
                ok = Process32NextW(snapshot, &mut entry);
            }
            CloseHandle(snapshot);
        }
        out
    }
}

/// Terminal sessions detached from [`TerminalManager`] to be terminated off the caller's thread.
pub struct DetachedTerminals(Vec<Arc<Session>>);

impl DetachedTerminals {
    pub fn extend(&mut self, other: DetachedTerminals) {
        self.0.extend(other.0);
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub fn terminate(self) {
        for session in self.0 {
            terminate(&session);
        }
    }
}

/// Hangs up the shell (and its process group), escalating to SIGKILL if it lingers.
fn terminate(session: &Session) {
    let (writer, killer) = match &session.io {
        Io::Pty { writer, killer, .. } => (writer, killer),
        Io::Channel { channel, .. } => {
            if !session.exited.load(Ordering::Acquire) {
                channel.close();
            }
            return;
        }
    };
    writer.close();
    if session.exited.load(Ordering::Acquire) {
        return;
    }
    if let Err(e) = killer.lock().kill() {
        tracing::debug!(id = %session.info.id, "terminal kill: {e}");
    }
    #[cfg(unix)]
    if let Some(pid) = session.info.pid.and_then(|p| i32::try_from(p).ok()).filter(|p| *p > 0) {
        // The shell is a session leader, so its pid is also its process group id.
        unsafe {
            libc::kill(-pid, libc::SIGHUP);
        }
        let exited = session.exited.clone();
        let _ = std::thread::Builder::new().name("openidea-term-reaper".into()).spawn(move || {
            let deadline = Instant::now() + KILL_GRACE;
            while Instant::now() < deadline {
                if exited.load(Ordering::Acquire) {
                    return;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            if !exited.load(Ordering::Acquire) {
                force_kill_group(pid);
            }
        });
    }
}

/// SIGKILL the shell's process group. The bare pid is not signaled: after the leader
/// is reaped that id may already belong to another process.
#[cfg(unix)]
fn force_kill_group(pid: i32) {
    unix_kill(-pid, libc::SIGKILL);
}

#[cfg(unix)]
fn unix_kill(pid: libc::pid_t, sig: libc::c_int) {
    #[cfg(test)]
    tests::record_kill(pid, sig);
    // SAFETY: plain syscall; a stale pid yields ESRCH rather than affecting this process.
    unsafe {
        libc::kill(pid, sig);
    }
}

fn spawn_reader(
    id: TerminalId,
    mut reader: Box<dyn Read + Send>,
    tx: OutputSender,
    #[cfg(unix)] mut wait_readable: impl FnMut() -> std::io::Result<()> + Send + 'static,
) -> std::io::Result<()> {
    std::thread::Builder::new().name(format!("openidea-term-read-{}", id.0)).spawn(move || {
        let mut buf = vec![0u8; 16 * 1024];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    // Blocks past the byte high-water mark: a slow consumer stalls the
                    // PTY reader, which lets the kernel pipe backpressure the shell.
                    if !tx.data(&buf[..n]) {
                        break;
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    #[cfg(unix)]
                    if let Err(e) = wait_readable()
                        && e.kind() != std::io::ErrorKind::Interrupted
                    {
                        tracing::warn!(%id, "terminal read: {e}");
                        break;
                    }
                    #[cfg(not(unix))]
                    std::thread::sleep(BATCH_INTERVAL);
                }
                // EIO is how Linux/macOS report "slave side closed".
                #[cfg(unix)]
                Err(e) if e.raw_os_error() == Some(libc::EIO) => break,
                Err(e) => {
                    tracing::warn!(%id, "terminal read: {e}");
                    break;
                }
            }
        }
    })?;
    Ok(())
}

fn spawn_waiter(
    id: TerminalId,
    mut child: Box<dyn portable_pty::Child + Send + Sync>,
    tx: OutputSender,
) -> std::io::Result<()> {
    std::thread::Builder::new().name(format!("openidea-term-wait-{}", id.0)).spawn(move || {
        let code = match child.wait() {
            Ok(status) if status.signal().is_none() => Some(status.exit_code() as i32),
            Ok(_) => None,
            Err(e) => {
                tracing::warn!(%id, "waiting for shell failed: {e}");
                None
            }
        };
        tx.exited(code);
    })?;
    Ok(())
}

fn session_info(session: &Session, busy: bool, viewer: &str) -> TerminalSessionInfo {
    let (cwd, app_title, osc_running, shown) = {
        let out = session.output.lock();
        (
            out.scrollback.cwd.clone(),
            out.scrollback.app_title.clone(),
            out.scrollback.command_running,
            out.shown_to(viewer),
        )
    };
    TerminalSessionInfo {
        id: session.info.id,
        title: session.info.title.clone(),
        pid: session.info.pid,
        cwd,
        app_title,
        command_running: osc_running || busy,
        shown,
    }
}

fn spawn_pump(
    id: TerminalId,
    receiver: OutputReceiver,
    output: Arc<Mutex<OutputState>>,
    exited: Arc<AtomicBool>,
    sessions: Sessions,
    sink: Arc<Mutex<SharedSink>>,
    on_exit: Option<TerminalExitHook>,
) -> std::io::Result<()> {
    let started = Instant::now();
    std::thread::Builder::new().name(format!("openidea-term-pump-{}", id.0)).spawn(move || {
        let first_output = std::cell::Cell::new(true);
        let emit_output = |text: String| {
            if first_output.replace(false) {
                // ConPTY asks for the cursor position (`ESC[6n`) and waits for the answer.
                let cursor_query = text.contains("\x1b[6n");
                let ms = started.elapsed().as_millis();
                tracing::info!(%id, ms, bytes = text.len(), cursor_query, "terminal first output");
            }
            let mut out = output.lock();
            out.scrollback.push(&text);
            if let Some(((_, last), rest)) = out.viewers.split_last() {
                for (_, show) in rest {
                    show(text.clone());
                }
                last(text);
            }
        };
        let mut decoder = Utf8Decoder::new();
        let mut pending = String::new();
        let mut batch_started: Option<Instant> = None;
        let mut exit: Option<Option<i32>> = None;
        let mut drain_deadline: Option<Instant> = None;

        let flush = |pending: &mut String, batch_started: &mut Option<Instant>| {
            if !pending.is_empty() {
                emit_output(std::mem::take(pending));
            }
            *batch_started = None;
        };

        loop {
            let now = Instant::now();
            if drain_deadline.is_some_and(|d| now >= d) {
                break;
            }
            let batch_wait = batch_started.map(|t| (t + batch_interval()).saturating_duration_since(now));
            let drain_wait = drain_deadline.map(|t| t.saturating_duration_since(now));
            let wait = match (batch_wait, drain_wait) {
                (Some(a), Some(b)) => a.min(b),
                (Some(a), None) | (None, Some(a)) => a,
                (None, None) => Duration::from_secs(3600),
            };
            match receiver.rx.recv_timeout(wait) {
                Ok(Msg::Data(bytes)) => {
                    // The pump owns these bytes now; wake any producer waiting on the cap.
                    receiver.budget.release(bytes.len());
                    decoder.decode_into(&bytes, &mut pending);
                    if !pending.is_empty() && batch_started.is_none() {
                        batch_started = Some(Instant::now());
                    }
                    if pending.len() >= BATCH_BYTES {
                        flush(&mut pending, &mut batch_started);
                    }
                }
                Ok(Msg::Exited(code)) => {
                    exit = Some(code);
                    drain_deadline = Some(Instant::now() + EXIT_DRAIN);
                }
                Err(RecvTimeoutError::Timeout) => {
                    if drain_deadline.is_some_and(|d| Instant::now() >= d) {
                        break;
                    }
                    if batch_started.is_some_and(|t| t.elapsed() >= batch_interval()) {
                        flush(&mut pending, &mut batch_started);
                    }
                }
                Err(RecvTimeoutError::Disconnected) => break,
            }
        }
        pending.push_str(&decoder.finish());
        flush(&mut pending, &mut batch_started);
        exited.store(true, Ordering::Release);
        receiver.budget.close();
        sessions.lock().remove(&id);
        let code = exit.flatten();
        tracing::debug!(%id, ?code, "terminal exited");
        let target_sink = sink.lock().clone();
        if let Some(on_exit) = on_exit {
            on_exit(code);
        }
        target_sink.emit(IdeEvent::TerminalExited { terminal: id, code });
    })?;
    Ok(())
}

fn pty_size(cols: u16, rows: u16) -> PtySize {
    PtySize {
        cols: if cols == 0 { 80 } else { cols },
        rows: if rows == 0 { 24 } else { rows },
        pixel_width: 0,
        pixel_height: 0,
    }
}

/// `wsl.exe` in the distro of a `\\wsl.localhost\...` folder, so its terminal is a Linux
/// shell and not PowerShell (#925). An explicitly chosen shell or arguments win.
fn wsl_shell(options: &TerminalOptions) -> Option<(String, Vec<String>)> {
    if options.shell.as_deref().is_some_and(|s| !s.trim().is_empty()) || !options.args.is_empty() {
        return None;
    }
    let w = ide_core::wsl::parse(&options.cwd)?;
    Some((ide_core::wsl::EXE.into(), vec!["-d".into(), w.distro, "--cd".into(), w.path]))
}

fn resolve_cwd(cwd: &Path) -> PathBuf {
    if cwd.is_dir() {
        return cwd.to_path_buf();
    }
    home_dir().filter(|h| h.is_dir()).unwrap_or_else(|| PathBuf::from("/"))
}

fn home_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    let var = "USERPROFILE";
    #[cfg(not(windows))]
    let var = "HOME";
    std::env::var_os(var).filter(|v| !v.is_empty()).map(PathBuf::from)
}

/// The shell a terminal starts with when no shell path is configured.
pub fn default_shell_path() -> String {
    default_shell()
}

/// Installed shells for "New Predefined Session", the login shell first. On
/// Unix: `/etc/shells` plus `$PATH`, so Homebrew shells show up too.
pub fn available_shells() -> Vec<String> {
    let mut found: Vec<PathBuf> = Vec::new();
    let mut add = |p: PathBuf| {
        let key = p.canonicalize().unwrap_or_else(|_| p.clone());
        if p.is_file() && !found.iter().any(|f| f.canonicalize().unwrap_or_else(|_| f.clone()) == key) {
            found.push(p);
        }
    };
    add(PathBuf::from(default_shell()));
    #[cfg(unix)]
    {
        const NAMES: [&str; 5] = ["zsh", "bash", "fish", "nu", "pwsh"];
        let listed = std::fs::read_to_string("/etc/shells").unwrap_or_default();
        for name in NAMES {
            for line in listed.lines().map(str::trim).filter(|l| l.starts_with('/')) {
                if shell_title(line) == name {
                    add(PathBuf::from(line));
                }
            }
            if let Some(p) = find_in_path(name) {
                add(p);
            }
        }
    }
    #[cfg(windows)]
    {
        for exe in ["pwsh.exe", "powershell.exe", "cmd.exe", ide_core::wsl::EXE] {
            if let Some(p) = find_in_path(exe) {
                add(p);
            }
        }
        for var in ["ProgramFiles", "ProgramW6432"] {
            if let Some(dir) = std::env::var_os(var) {
                add(PathBuf::from(dir).join("Git").join("bin").join("bash.exe"));
            }
        }
    }
    found.into_iter().map(|p| p.to_string_lossy().into_owned()).collect()
}

/// Picks the shell binary and its arguments. A default (or explicitly chosen but
/// argument-less) POSIX shell is started as a login shell, like Terminal.app,
/// the Git Bash shortcut and IDEA: login start-up is what loads the completions
/// and prompts users expect (`/etc/profile`, Git for Windows' git-completion).
/// `OPENIDEA_SKIP_SHELL_ENV` disables the implicit login argument; explicit
/// arguments still take precedence, and interactive startup files still run.
pub fn resolve_shell(shell: Option<&str>, args: &[String]) -> (String, Vec<String>) {
    let shell = shell.map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned).unwrap_or_else(default_shell);
    if !args.is_empty() {
        return (shell, args.to_vec());
    }
    let login = std::env::var_os("OPENIDEA_SKIP_SHELL_ENV").is_none()
        && matches!(shell_kind(&shell).as_str(), "zsh" | "bash" | "sh" | "fish" | "ksh" | "dash" | "tcsh" | "csh");
    let args = if login { vec!["-l".to_owned()] } else { Vec::new() };
    (shell, args)
}

/// The account's login shell comes first: `$SHELL` is inherited from whatever
/// launched the app (a terminal running another shell, `tauri dev`), so it may
/// not be the shell the user picked.
#[cfg(unix)]
fn default_shell() -> String {
    let usable = |s: &String| !s.is_empty() && Path::new(s).exists();
    if let Some(shell) = login_shell().filter(usable).or_else(|| std::env::var("SHELL").ok().filter(usable)) {
        return shell;
    }
    ["/bin/zsh", "/bin/bash", "/bin/sh"].into_iter().find(|p| Path::new(p).exists()).unwrap_or("/bin/sh").to_owned()
}

/// `pw_shell` of the current user's passwd entry.
#[cfg(unix)]
fn login_shell() -> Option<String> {
    let mut buf = vec![0 as libc::c_char; 4096];
    let mut pwd: libc::passwd = unsafe { std::mem::zeroed() };
    let mut result: *mut libc::passwd = std::ptr::null_mut();
    // SAFETY: every pointer refers to a live local buffer of the stated size.
    let rc = unsafe { libc::getpwuid_r(libc::getuid(), &mut pwd, buf.as_mut_ptr(), buf.len(), &mut result) };
    if rc != 0 || result.is_null() || pwd.pw_shell.is_null() {
        return None;
    }
    // SAFETY: on success `pw_shell` is a NUL-terminated string inside `buf`.
    let shell = unsafe { std::ffi::CStr::from_ptr(pwd.pw_shell) };
    Some(shell.to_string_lossy().into_owned())
}

#[cfg(windows)]
fn default_shell() -> String {
    for candidate in ["pwsh.exe", "powershell.exe"] {
        if let Some(path) = find_in_path(candidate) {
            return path.to_string_lossy().into_owned();
        }
    }
    std::env::var("COMSPEC").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| "cmd.exe".to_owned())
}

fn find_in_path(exe: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path).map(|dir| dir.join(exe)).find(|p| p.is_file())
}

/// Shell basename without extension, e.g. `zsh`, `pwsh`.
fn shell_title(shell: &str) -> String {
    let name = shell.rsplit(['/', '\\']).next().unwrap_or(shell);
    let name = match name.len().checked_sub(4) {
        Some(stem) if name.is_char_boundary(stem) && name[stem..].eq_ignore_ascii_case(".exe") => &name[..stem],
        _ => name,
    };
    if name.is_empty() { shell.to_owned() } else { name.to_owned() }
}

/// `shell_title` to compare with a known shell's name: Windows file names ignore case
/// (`Bash.exe` is bash).
fn shell_kind(shell: &str) -> String {
    let title = shell_title(shell);
    if cfg!(windows) { title.to_ascii_lowercase() } else { title }
}

/// Variables layered over the inherited process environment.
fn terminal_env(user: &BTreeMap<String, String>) -> BTreeMap<String, String> {
    let mut env = BTreeMap::new();
    env.insert("TERM".to_owned(), "xterm-256color".to_owned());
    env.insert("COLORTERM".to_owned(), "truecolor".to_owned());
    env.insert("TERM_PROGRAM".to_owned(), "OpenIDEA".to_owned());
    env.insert("TERM_PROGRAM_VERSION".to_owned(), env!("CARGO_PKG_VERSION").to_owned());
    let has_lang = user.contains_key("LANG") || std::env::var_os("LANG").is_some_and(|v| !v.is_empty());
    if !has_lang {
        env.insert("LANG".to_owned(), "en_US.UTF-8".to_owned());
    }
    env.extend(user.iter().map(|(k, v)| (k.clone(), v.clone())));
    env
}

/// Older pwsh versions can crash while formatting a localized update banner
/// (PowerShell/PowerShell#28131). Keep explicit preferences in the final environment.
fn apply_powershell_env(shell: &str, cmd: &mut CommandBuilder) {
    let name = shell.rsplit(['/', '\\']).next().unwrap_or(shell);
    if cfg!(windows)
        && (name.eq_ignore_ascii_case("pwsh") || name.eq_ignore_ascii_case("pwsh.exe"))
        && cmd.get_env("POWERSHELL_UPDATECHECK").is_none_or(|v| v.is_empty())
    {
        cmd.env("POWERSHELL_UPDATECHECK", "Off");
    }
}

/// Git Bash's MSYSTEM profile on Windows, when nobody chose one. A bare
/// `bash.exe` would run with the `MSYS` default, whose PATH leaves `git` and
/// the mingw64 tools out unless `<Git>\cmd` happens to be inherited — the Git
/// Bash shortcut instead sets `MSYSTEM=MINGW64`, and that is the environment
/// users expect from a "git bash" terminal (needed for git's Tab completion).
/// `None` for other shells and on Unix, or when the user or the launching
/// process already set `MSYSTEM`.
fn default_msystem(shell: &str, user: &BTreeMap<String, String>, inherited: Option<&str>) -> Option<&'static str> {
    if !cfg!(windows) || !matches!(shell_kind(shell).as_str(), "bash" | "sh") {
        return None;
    }
    let set = |v: Option<&str>| v.is_some_and(|v| !v.is_empty());
    if set(user.get("MSYSTEM").map(String::as_str)) || set(inherited) {
        return None;
    }
    Some("MINGW64")
}

/// MSYS2 login shells `cd "$HOME"` in `/etc/profile` unless `CHERE_INVOKING`
/// is set, so without it a login `bash` / `sh` project terminal (MSYS2's
/// `bash.exe`, Git for Windows included) would open in the home directory
/// instead of the project. `false` for other shells and on Unix, or when the
/// user or the launching process already set it.
fn default_chere_invoking(shell: &str, user: &BTreeMap<String, String>, inherited: Option<&str>) -> bool {
    if !cfg!(windows) || !matches!(shell_kind(shell).as_str(), "bash" | "sh") {
        return false;
    }
    let set = |v: Option<&str>| v.is_some_and(|v| !v.is_empty());
    !set(user.get("CHERE_INVOKING").map(String::as_str)) && !set(inherited)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    static KILL_TRACE: Mutex<Vec<(libc::pid_t, libc::c_int)>> = Mutex::new(Vec::new());
    static KILL_TRACE_LOCK: Mutex<()> = Mutex::new(());

    pub(super) fn record_kill(pid: libc::pid_t, sig: libc::c_int) {
        KILL_TRACE.lock().push((pid, sig));
    }

    fn take_kill_trace() -> Vec<(libc::pid_t, libc::c_int)> {
        std::mem::take(&mut *KILL_TRACE.lock())
    }

    #[test]
    fn output_past_the_byte_budget_blocks_the_producer_until_the_pump_drains() {
        let (feed, receiver) = feed();
        let chunk = vec![b'x'; 16 * 1024];
        let chunk_len = chunk.len();
        let accepted = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let count = accepted.clone();
        let producer = std::thread::spawn(move || {
            // 64 MiB, four times the high-water mark. With no pump draining it, only the
            // budget's worth can be accepted; the producer then blocks.
            for _ in 0..4096 {
                if !feed.0.data(&chunk) {
                    break;
                }
                count.fetch_add(chunk.len(), Ordering::Relaxed);
            }
        });
        // Poll instead of sleeping a fixed time: a loaded CI box may schedule the
        // producer late, but it must eventually fill the budget.
        let deadline = Instant::now() + Duration::from_secs(5);
        let pending = loop {
            let pending = receiver.budget.as_ref().unwrap().0.0.lock().pending;
            if pending >= OUTPUT_HIGH_WATER || Instant::now() >= deadline {
                break pending;
            }
            std::thread::sleep(Duration::from_millis(1));
        };
        assert!(pending <= OUTPUT_HIGH_WATER + chunk_len, "{pending}");
        assert!(pending > OUTPUT_HIGH_WATER - chunk_len, "the producer should have filled the budget: {pending}");
        // Closing the feed releases the blocked producer.
        drop(receiver);
        producer.join().unwrap();
        assert!(accepted.load(Ordering::Relaxed) <= OUTPUT_HIGH_WATER + 2 * chunk_len);
    }

    #[test]
    #[ignore = "prints the peak buffered output bytes; see issue #3936"]
    fn output_backpressure_numbers() {
        let (feed, receiver) = feed();
        let chunk = vec![b'x'; 16 * 1024];
        let accepted = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let count = accepted.clone();
        let producer = std::thread::spawn(move || {
            for _ in 0..4096 {
                if !feed.0.data(&chunk) {
                    break;
                }
                count.fetch_add(chunk.len(), Ordering::Relaxed);
            }
        });
        // No pump (no consumer) for this window: measure how much a fast producer can
        // pile up before the budget stops it.
        std::thread::sleep(Duration::from_millis(300));
        let pending = receiver.budget.as_ref().unwrap().0.0.lock().pending;
        drop(receiver);
        producer.join().unwrap();
        println!(
            "peak pending {} bytes ({} MiB) of {} MiB produced",
            pending,
            pending / (1024 * 1024),
            accepted.load(Ordering::Relaxed) / (1024 * 1024)
        );
    }

    #[cfg(unix)]
    #[test]
    fn login_shell_reads_the_passwd_entry() {
        let shell = login_shell().expect("passwd entry");
        assert!(shell.starts_with('/'), "{shell}");
    }

    #[cfg(unix)]
    #[test]
    fn available_shells_start_with_the_default_and_are_distinct() {
        let shells = available_shells();
        assert_eq!(shells.first(), Some(&default_shell_path()));
        let unique: std::collections::HashSet<_> = shells.iter().collect();
        assert_eq!(unique.len(), shells.len());
    }
    use std::sync::mpsc::Receiver;

    struct Harness {
        manager: TerminalManager,
        sink: SharedSink,
        events: Receiver<IdeEvent>,
    }

    fn channel_sink() -> (SharedSink, Receiver<IdeEvent>) {
        let (tx, events) = mpsc::channel();
        let tx = Mutex::new(tx);
        let sink: SharedSink = Arc::new(move |e: IdeEvent| {
            let _ = tx.lock().send(e);
        });
        (sink, events)
    }

    fn harness() -> Harness {
        let (sink, events) = channel_sink();
        Harness { manager: TerminalManager::new(), sink, events }
    }

    fn sh(script: &str) -> TerminalOptions {
        TerminalOptions {
            cwd: std::env::temp_dir().into(),
            shell: Some("/bin/sh".into()),
            args: vec!["-c".into(), script.into()],
            env: BTreeMap::new(),
            cols: 80,
            rows: 24,
            shell_integration: false,
            use_project_sdks: false,
        }
    }

    fn spawn_collect(h: &Harness, opts: TerminalOptions) -> (TerminalInfo, Receiver<String>) {
        let (tx, rx) = mpsc::channel();
        let info = h
            .manager
            .spawn(
                opts,
                ("test".into(), "test".into()),
                h.sink.clone(),
                Box::new(move |s| {
                    let _ = tx.send(s);
                }),
                None,
            )
            .expect("spawn");
        (info, rx)
    }

    fn wait_exit(h: &Harness, id: TerminalId) -> Option<i32> {
        loop {
            match h.events.recv_timeout(Duration::from_secs(10)).expect("exit event") {
                IdeEvent::TerminalExited { terminal, code } if terminal == id => return code,
                _ => {}
            }
        }
    }

    fn read_until(rx: &Receiver<String>, needle: &str) -> String {
        let deadline = Instant::now() + Duration::from_secs(10);
        let mut all = String::new();
        while !all.contains(needle) {
            let left = deadline.saturating_duration_since(Instant::now());
            match rx.recv_timeout(left) {
                Ok(s) => all.push_str(&s),
                Err(_) => panic!("timed out waiting for {needle:?}; got {all:?}"),
            }
        }
        all
    }

    #[test]
    fn drain_deadline_finishes_the_pump_while_output_keeps_arriving() {
        use std::collections::HashMap;
        use std::sync::atomic::AtomicBool;

        let id = TerminalId::next();
        let (events_tx, events_rx) = mpsc::channel();
        let sink: SharedSink = Arc::new(move |e: IdeEvent| {
            let _ = events_tx.send(e);
        });
        let output = Arc::new(Mutex::new(OutputState::new(String::new(), "test".into(), Box::new(|_| {}))));
        let exited = Arc::new(AtomicBool::new(false));
        let sessions: Sessions = Arc::new(Mutex::new(HashMap::new()));
        let (feed, feed_receiver) = feed();
        spawn_pump(id, feed_receiver.into_parts(), output, exited, sessions, Arc::new(Mutex::new(sink)), None)
            .expect("pump");
        let flood = feed;
        std::thread::spawn(move || {
            flood.exited(Some(0));
            let chunk = vec![b'y'; 16 * 1024];
            // Saturate the feed before output stops fitting, like a noisy descendant.
            for _ in 0..4096 {
                flood.output(&chunk);
            }
            loop {
                flood.output(&chunk);
            }
        });
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            match events_rx.recv_timeout(left) {
                Ok(IdeEvent::TerminalExited { terminal, code }) if terminal == id => {
                    assert_eq!(code, Some(0));
                    assert!(Instant::now() < deadline, "TerminalExited took longer than 2s");
                    return;
                }
                Ok(_) => {}
                Err(RecvTimeoutError::Timeout) => panic!("TerminalExited did not arrive within 2s"),
                Err(RecvTimeoutError::Disconnected) => panic!("event channel disconnected"),
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn descendant_output_after_exit_does_not_hold_terminal_open() {
        let h = harness();
        let (info, _output) = spawn_collect(&h, sh("(yes) & exit 0"));
        let deadline = Instant::now() + Duration::from_secs(2);
        let code = wait_exit_bounded(&h, info.id, deadline);
        assert_eq!(code, Some(0), "TerminalExited did not arrive within 2s");
        assert!(Instant::now() < deadline, "TerminalExited arrived only after the drain deadline window");
    }

    fn wait_exit_bounded(h: &Harness, id: TerminalId, deadline: Instant) -> Option<i32> {
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return None;
            }
            match h.events.recv_timeout(left.min(Duration::from_millis(50))) {
                Ok(IdeEvent::TerminalExited { terminal, code }) if terminal == id => return code,
                Ok(_) => {}
                Err(RecvTimeoutError::Timeout) if Instant::now() >= deadline => return None,
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => return None,
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn blocked_input_returns_promptly_and_kill_does_not_wait_for_it() {
        let h = harness();
        let (info, output) = spawn_collect(&h, sh("stty raw -echo; printf READY; exec sleep 60"));
        read_until(&output, "READY");
        let started = Instant::now();
        h.manager.write(info.id, &"x".repeat(512 * 1024)).unwrap();
        h.manager.write(info.id, "\u{3}").unwrap();
        assert!(started.elapsed() < Duration::from_millis(250));
        std::thread::sleep(Duration::from_millis(50));
        let started = Instant::now();
        h.manager.kill(info.id).unwrap();
        assert!(started.elapsed() < Duration::from_millis(250));
        wait_exit(&h, info.id);
        assert!(h.manager.write(info.id, "later").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn input_keeps_large_pastes_and_following_keystrokes_in_order() {
        let h = harness();
        let (info, output) = spawn_collect(&h, sh("stty raw -echo; printf READY; sleep 1; exec cat"));
        read_until(&output, "READY");
        let paste = "abé".repeat(128 * 1024);
        let started = Instant::now();
        h.manager.write(info.id, &paste).unwrap();
        h.manager.write(info.id, "END-OF-INPUT").unwrap();
        assert!(started.elapsed() < Duration::from_millis(250));
        let actual = read_until(&output, "END-OF-INPUT");
        h.manager.kill(info.id).unwrap();
        assert_eq!(actual, format!("{paste}END-OF-INPUT"));
    }

    #[test]
    fn program_sessions_never_fall_back_to_another_executable_or_cwd() {
        let h = harness();
        let mut options = sh("exit 0");
        options.shell = None;
        assert!(
            h.manager
                .spawn_program(options, ("test".into(), "test".into()), h.sink.clone(), Box::new(|_| {}), None)
                .is_err()
        );
        let mut options = sh("exit 0");
        options.shell = Some("sh".into());
        assert!(
            h.manager
                .spawn_program(options, ("test".into(), "test".into()), h.sink.clone(), Box::new(|_| {}), None)
                .is_err()
        );
        let mut options = sh("exit 0");
        options.cwd = std::env::temp_dir().join(format!("openidea-missing-{}", std::process::id())).into();
        assert!(!options.cwd.exists());
        assert!(
            h.manager
                .spawn_program(options, ("test".into(), "test".into()), h.sink.clone(), Box::new(|_| {}), None)
                .is_err()
        );
        assert!(h.manager.list().is_empty());
    }

    #[test]
    fn output_and_exit_code() {
        let h = harness();
        let (info, rx) = spawn_collect(&h, sh("printf 'hello \\344\\270\\255\\346\\226\\207\\n'; exit 3"));
        assert_eq!(info.title, "sh");
        assert!(info.pid.is_some());
        assert_eq!(wait_exit(&h, info.id), Some(3));
        let out: String = rx.try_iter().collect();
        assert!(out.contains("hello 中文"), "{out:?}");
        assert!(h.manager.list().iter().all(|t| t.id != info.id));
    }

    #[test]
    fn env_is_applied() {
        let h = harness();
        let mut opts = sh("printf '%s|%s|%s' \"$TERM\" \"$TERM_PROGRAM\" \"$OPENIDEA_X\"");
        opts.env.insert("OPENIDEA_X".into(), "42".into());
        let (info, rx) = spawn_collect(&h, opts);
        assert_eq!(wait_exit(&h, info.id), Some(0));
        let out: String = rx.try_iter().collect();
        assert!(out.contains("xterm-256color|OpenIDEA|42"), "{out:?}");
    }

    #[cfg(unix)]
    #[test]
    fn a_profiles_proxy_replaces_the_ides() {
        thread_local! {
            static FORWARDER: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
        }
        // The forwarder is never used where the environment names a proxy.
        let inherited = ide_core::proxy_settings::PROXY_ENV.iter().any(|name| std::env::var_os(name).is_some());
        ide_core::process::set_auto_proxy(|| FORWARDER.get().then(|| "http://127.0.0.1:1".to_owned()));
        FORWARDER.set(true);
        use ide_core::proxy_settings::{ProxyMode, ProxySettings, set_proxy};
        let manual = ProxySettings { mode: ProxyMode::Manual, host: "ours".into(), port: 1, ..Default::default() };
        for (proxy, own, expected) in [
            (ProxySettings::default(), "OPENIDEA_X", "<http://127.0.0.1:1|http://127.0.0.1:1>"),
            (ProxySettings::default(), "HTTPS_PROXY", "<mine|>"),
            (manual.clone(), "OPENIDEA_X", "<http://ours:1|http://ours:1>"),
            (manual.clone(), "HTTPS_PROXY", "<mine|>"),
            (manual, "https_proxy", "<|mine>"),
        ] {
            if inherited && !proxy.manual() {
                continue;
            }
            set_proxy(proxy);
            let h = harness();
            let mut opts = sh("printf '<%s|%s>' \"$HTTPS_PROXY\" \"$https_proxy\"");
            opts.env.insert(own.into(), "mine".into());
            let (info, rx) = spawn_collect(&h, opts);
            assert_eq!(wait_exit(&h, info.id), Some(0));
            let out: String = rx.try_iter().collect();
            set_proxy(ProxySettings::default());
            assert!(out.contains(expected), "{out:?}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn activation_precedes_the_first_prompt_without_echo_or_history() {
        let home = std::env::temp_dir().join(format!("openidea-activation-{}", std::process::id()));
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(home.join("activate me"), "export VIRTUAL_ENV=/test/env\necho activation-output >&2\n").unwrap();
        for shell in ["/bin/bash", "/bin/zsh"] {
            if !Path::new(shell).exists() {
                continue;
            }
            let h = harness();
            let mut opts = sh("");
            opts.shell = Some(shell.into());
            opts.args = vec!["-i".into()];
            opts.cwd = home.clone().into();
            opts.shell_integration = true;
            for key in ["HOME", "ZDOTDIR"] {
                opts.env.insert(key.into(), home.to_string_lossy().into_owned());
            }
            let (tx, rx) = mpsc::channel();
            let info = h
                .manager
                .spawn_shell(
                    opts,
                    Some("source './activate me'"),
                    ("test".into(), "test".into()),
                    h.sink.clone(),
                    Box::new(move |chunk| {
                        let _ = tx.send(chunk);
                    }),
                )
                .unwrap();
            let first = read_until(&rx, "\x1b]133;B\x07");
            h.manager.write(info.id, "history\n").unwrap();
            let history = read_until(&rx, "\x1b]133;B\x07");
            h.manager.write(info.id, "exit\n").unwrap();
            wait_exit(&h, info.id);
            assert!(first.contains("VIRTUAL_ENV=/test/env\x07"), "{shell}: {first:?}");
            assert_eq!(first.matches("activation-output").count(), 1, "{shell}: {first:?}");
            assert!(!first.contains("activate me"), "{shell}: {first:?}");
            assert!(!history.contains("activate me"), "{shell}: {history:?}");
        }
        std::fs::remove_dir_all(home).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn bash_integration_reports_cwd() {
        if !Path::new("/bin/bash").exists() {
            return;
        }
        let h = harness();
        let home = std::env::temp_dir();
        let mut opts = sh("");
        opts.shell = Some("/bin/bash".into());
        opts.args = Vec::new();
        opts.shell_integration = true;
        opts.env.insert("HOME".into(), home.to_string_lossy().into_owned());
        let (info, rx) = spawn_collect(&h, opts);
        h.manager.write(info.id, "cd / && exit\n").unwrap();
        let out = read_until(&rx, "\x1b]7;file://");
        let _ = wait_exit(&h, info.id);
        let rest: String = rx.try_iter().collect();
        assert!(format!("{out}{rest}").contains("\x1b]7;file://"), "{out:?}");
    }

    /// Real shells `cd` into folders whose names hold URL syntax (`#`, `?`, `%`), a space or
    /// non-ASCII letters: the integration prints them percent-encoded in the OSC 7 URL, and the
    /// session's working directory is the folder.
    #[cfg(unix)]
    #[test]
    fn integration_reports_folders_named_with_url_characters() {
        let root = std::env::temp_dir().join(format!("openidea-osc7-test-{}", std::process::id()));
        let home = root.join("home");
        std::fs::create_dir_all(&home).unwrap();
        let folders = [
            ("C#/Demo", "/C%23/Demo"),
            ("what?", "/what%3F"),
            ("100% done", "/100%25%20done"),
            ("caf\u{e9} \u{4e2d}\u{6587}", "/caf%C3%A9%20%E4%B8%AD%E6%96%87"),
        ];
        for (name, _) in folders {
            std::fs::create_dir_all(root.join(name)).unwrap();
        }
        let mut wrong = Vec::new();
        for shell in ["/bin/zsh", "/bin/bash"] {
            if !Path::new(shell).exists() {
                continue;
            }
            let h = harness();
            let mut opts = sh("");
            opts.shell = Some(shell.into());
            opts.args = Vec::new();
            opts.shell_integration = true;
            opts.env.insert("HOME".into(), home.to_string_lossy().into_owned());
            opts.env.insert("ZDOTDIR".into(), home.to_string_lossy().into_owned());
            let (info, rx) = spawn_collect(&h, opts);
            read_until(&rx, "\x1b]133;B\x07");
            for (name, encoded) in folders {
                let dir = root.join(name).to_string_lossy().into_owned();
                h.manager.write(info.id, &format!("cd '{dir}'\n")).unwrap();
                let out = read_until(&rx, "\x1b]133;B\x07");
                let url = out.rsplit_once("\x1b]7;").and_then(|(_, rest)| rest.split_once('\x07')).map(|(url, _)| url);
                let cwd = h.manager.list_key("test", "test").first().map(|s| s.cwd.clone());
                if !url.is_some_and(|url| url.ends_with(encoded)) || cwd.as_deref() != Some(dir.as_str()) {
                    wrong.push(format!("{shell} {name:?}: url {url:?}, session cwd {cwd:?}"));
                }
            }
            h.manager.write(info.id, "exit\n").unwrap();
            let _ = wait_exit(&h, info.id);
        }
        let _ = std::fs::remove_dir_all(&root);
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }

    /// Shell integration in a real shell: OSC 133 B after the prompt, the Python environment at
    /// each prompt, and the key Run Highlighted Command clears the line with, in emacs and vi
    /// command mode (where Ctrl-E Ctrl-U would not), so the next Enter runs nothing.
    #[cfg(unix)]
    fn check_prompt_integration(shell: &str, vi: &str) {
        if !Path::new(shell).exists() {
            return;
        }
        let home = std::env::temp_dir().join(format!("openidea-prompt-test-{}-{}", std::process::id(), vi.len()));
        std::fs::create_dir_all(&home).unwrap();
        for vi_mode in [false, true] {
            let h = harness();
            let mut opts = sh("");
            opts.shell = Some(shell.into());
            opts.args = Vec::new();
            opts.shell_integration = true;
            opts.env.insert("HOME".into(), home.to_string_lossy().into_owned());
            opts.env.insert("ZDOTDIR".into(), home.to_string_lossy().into_owned());
            opts.env.insert("VIRTUAL_ENV".into(), "/tmp/openidea-venv".into());
            let (info, rx) = spawn_collect(&h, opts);
            let mut out = read_until(&rx, "\x1b]133;B\x07");
            if vi_mode {
                h.manager.write(info.id, &format!("{vi}\n")).unwrap();
                out += &read_until(&rx, "\x1b]133;B\x07");
            }
            h.manager.write(info.id, "echo RAN_$((40+2))").unwrap();
            std::thread::sleep(Duration::from_millis(300));
            if vi_mode {
                h.manager.write(info.id, "\x1b").unwrap();
                std::thread::sleep(Duration::from_millis(300));
            }
            h.manager.write(info.id, "\x1b[9999~").unwrap();
            std::thread::sleep(Duration::from_millis(300));
            h.manager.write(info.id, "\n").unwrap();
            std::thread::sleep(Duration::from_millis(300));
            h.manager.write(info.id, "exit\n").unwrap();
            let _ = wait_exit(&h, info.id);
            out.extend(rx.try_iter());
            assert!(out.contains("\x1b]133;OpenIDEA;Env;VIRTUAL_ENV=/tmp/openidea-venv\x07"), "{shell}: {out:?}");
            assert!(!out.contains("RAN_42"), "{shell} (vi: {vi_mode}) ran the cleared line: {out:?}");
        }
        let _ = std::fs::remove_dir_all(&home);
    }

    #[cfg(unix)]
    #[test]
    fn bash_integration_marks_the_prompt_and_clears_the_line() {
        check_prompt_integration("/bin/bash", "set -o vi");
    }

    /// A user `PROMPT_COMMAND` ending in "; " (`history -a; $PROMPT_COMMAND` with the variable
    /// empty) used to leave "; ;" once the integration appended to it: a syntax error at every
    /// prompt, and no OSC 133 B.
    #[cfg(unix)]
    #[test]
    fn bash_integration_survives_a_trailing_semicolon_in_prompt_command() {
        if !Path::new("/bin/bash").exists() {
            return;
        }
        let home = std::env::temp_dir().join(format!("openidea-prompt-command-test-{}", std::process::id()));
        std::fs::create_dir_all(&home).unwrap();
        // Login shells read .bash_profile, the others .bashrc.
        for rc in [".bashrc", ".bash_profile"] {
            std::fs::write(home.join(rc), "PROMPT_COMMAND=\"history -a; \"\n").unwrap();
        }
        let h = harness();
        let mut opts = sh("");
        opts.shell = Some("/bin/bash".into());
        opts.args = Vec::new();
        opts.shell_integration = true;
        opts.env.insert("HOME".into(), home.to_string_lossy().into_owned());
        let (info, rx) = spawn_collect(&h, opts);
        let mut out = read_until(&rx, "\x1b]133;B\x07");
        h.manager.write(info.id, "exit\n").unwrap();
        let _ = wait_exit(&h, info.id);
        out.extend(rx.try_iter());
        assert!(!out.contains("syntax error"), "{out:?}");
        let _ = std::fs::remove_dir_all(&home);
    }

    #[cfg(unix)]
    #[test]
    fn zsh_integration_marks_the_prompt_and_clears_the_line() {
        check_prompt_integration("/bin/zsh", "bindkey -v");
    }

    #[test]
    fn write_echo_round_trip() {
        let h = harness();
        let mut opts = sh("exec cat");
        opts.shell = Some("/bin/sh".into());
        let (info, rx) = spawn_collect(&h, opts);
        h.manager.write(info.id, "ping é\n").unwrap();
        read_until(&rx, "ping é");
        h.manager.write(info.id, "\u{4}").unwrap();
        assert_eq!(wait_exit(&h, info.id), Some(0));
    }

    #[test]
    fn resize_is_visible_to_child() {
        let h = harness();
        let (info, rx) = spawn_collect(&h, sh("read _; stty size"));
        h.manager.resize(info.id, 132, 40).unwrap();
        assert_eq!(h.manager.size(info.id).unwrap(), (132, 40));
        h.manager.write(info.id, "\n").unwrap();
        read_until(&rx, "40 132");
        assert_eq!(wait_exit(&h, info.id), Some(0));
    }

    #[test]
    fn kill_terminates_and_emits_exit() {
        let h = harness();
        let (info, _rx) = spawn_collect(&h, sh("sleep 30"));
        assert!(h.manager.list().iter().any(|t| t.id == info.id));
        h.manager.kill(info.id).unwrap();
        assert!(h.manager.list().iter().all(|t| t.id != info.id));
        let start = Instant::now();
        let _ = wait_exit(&h, info.id);
        assert!(start.elapsed() < Duration::from_secs(5));
        assert!(h.manager.write(info.id, "x").is_err());
        assert!(h.manager.kill(info.id).is_err());
    }

    #[test]
    fn busy_while_a_command_runs_in_the_foreground() {
        let h = harness();
        let mut opts = sh("");
        opts.args = vec!["-i".into()];
        opts.env.insert("PS1".into(), "$ ".into());
        opts.env.insert("ENV".into(), "/dev/null".into());
        let (info, _rx) = spawn_collect(&h, opts);
        let wait_for = |want: bool| {
            let deadline = Instant::now() + Duration::from_secs(10);
            while h.manager.is_busy(info.id).unwrap() != want {
                assert!(Instant::now() < deadline, "is_busy never became {want}");
                std::thread::sleep(Duration::from_millis(20));
            }
        };
        wait_for(false);
        h.manager.write(info.id, "sleep 30\n").unwrap();
        wait_for(true);
        h.manager.write(info.id, "\u{3}").unwrap();
        wait_for(false);
        h.manager.write(info.id, "exit\n").unwrap();
        let _ = wait_exit(&h, info.id);
        assert!(h.manager.is_busy(info.id).is_err());
    }

    /// `foreground_jobs` as `(pids, cwd)` of the test's only terminal, for the test's own children.
    #[cfg(unix)]
    fn foreground_pids(h: &Harness) -> Vec<u32> {
        let out = std::process::Command::new("ps").args(["-x", "-o", "pid="]).output().unwrap();
        let pids: Vec<u32> =
            String::from_utf8_lossy(&out.stdout).lines().filter_map(|l| l.trim().parse().ok()).collect();
        assert!(h.manager.foreground_jobs("other", &pids).is_empty());
        h.manager.foreground_jobs("test", &pids).into_iter().flat_map(|j| j.pids).collect()
    }

    #[cfg(unix)]
    #[test]
    fn foreground_jobs_are_the_programs_that_read_keys() {
        let h = harness();
        let mut opts = sh("");
        opts.args = vec!["-i".into()];
        opts.env.insert("ENV".into(), "/dev/null".into());
        let (info, _rx) = spawn_collect(&h, opts);
        let wait_for = |what: &str, want: &dyn Fn(&[u32]) -> bool| {
            let deadline = Instant::now() + Duration::from_secs(10);
            loop {
                let pids = foreground_pids(&h);
                if want(&pids) {
                    return pids;
                }
                assert!(Instant::now() < deadline, "{what}: {pids:?}");
                std::thread::sleep(Duration::from_millis(30));
            }
        };
        let shell = info.pid.unwrap();
        // A program in line mode (it prints, or reads lines) gets nothing typed into it.
        h.manager.write(info.id, "stty icanon; sleep 30\n").unwrap();
        while !h.manager.is_busy(info.id).unwrap() {
            std::thread::sleep(Duration::from_millis(20));
        }
        wait_for("line mode", &|pids| pids.is_empty());
        h.manager.write(info.id, "\u{3}").unwrap();
        while h.manager.is_busy(info.id).unwrap() {
            std::thread::sleep(Duration::from_millis(20));
        }
        h.manager.write(info.id, "cd / && sh -c 'stty -icanon; sleep 30; :'\n").unwrap();
        let pids = wait_for("key mode", &|pids| !pids.is_empty() && !pids.contains(&shell));
        assert_eq!(process_cwd(pids[0]), Some(PathBuf::from("/")));
        h.manager.kill(info.id).unwrap();
        assert!(foreground_pids(&h).is_empty());
    }

    #[test]
    fn large_output_is_batched_and_complete() {
        let h = harness();
        let (info, rx) = spawn_collect(
            &h,
            sh("i=0; while [ $i -lt 2000 ]; do printf '%05d-\\342\\224\\200\\n' $i; i=$((i+1)); done"),
        );
        assert_eq!(wait_exit(&h, info.id), Some(0));
        let chunks: Vec<String> = rx.try_iter().collect();
        let all: String = chunks.concat();
        assert!(!all.contains('\u{FFFD}'));
        assert!(all.contains("01999-─"), "tail missing");
        assert!(chunks.len() < 2000, "output was not batched: {} chunks", chunks.len());
    }

    #[test]
    fn exit_event_goes_to_the_spawners_sink_only() {
        let h = harness();
        let (other_sink, other_events) = channel_sink();
        let (mine, _rx) = spawn_collect(&h, sh("exit 1"));
        let theirs = h
            .manager
            .spawn(sh("exit 2"), ("other".into(), "other".into()), other_sink, Box::new(|_| {}), None)
            .expect("spawn");
        match h.events.recv_timeout(Duration::from_secs(10)).expect("exit event") {
            IdeEvent::TerminalExited { terminal, code } => assert_eq!((terminal, code), (mine.id, Some(1))),
            e => panic!("unexpected {e:?}"),
        }
        match other_events.recv_timeout(Duration::from_secs(10)).expect("exit event") {
            IdeEvent::TerminalExited { terminal, code } => assert_eq!((terminal, code), (theirs.id, Some(2))),
            e => panic!("unexpected {e:?}"),
        }
        std::thread::sleep(Duration::from_millis(100));
        assert!(h.events.try_recv().is_err() && other_events.try_recv().is_err(), "no cross delivery");
    }

    #[test]
    fn reattach_keeps_the_program_exit_hook_and_rebinds_the_event_sink() {
        let h = harness();
        let (completion, completed) = mpsc::channel();
        let info = h
            .manager
            .spawn_program(
                sh("read _; exit 7"),
                ("test".into(), "test".into()),
                h.sink.clone(),
                Box::new(|_| {}),
                Some(Arc::new(move |code| {
                    let _ = completion.send(code);
                })),
            )
            .unwrap();
        let (sink, events) = channel_sink();
        h.manager.reattach(info.id, "test", "test", 80, 24, sink, Box::new(|_| {})).unwrap();
        h.manager.write(info.id, "\n").unwrap();

        match events.recv_timeout(Duration::from_secs(10)).expect("exit event after reattach") {
            IdeEvent::TerminalExited { terminal, code } => assert_eq!((terminal, code), (info.id, Some(7))),
            e => panic!("unexpected {e:?}"),
        }
        assert_eq!(completed.try_recv(), Ok(Some(7)));
        assert!(h.events.try_recv().is_err(), "exit delivered to the old sink");
    }

    #[test]
    fn every_window_attached_to_a_terminal_sees_its_output() {
        let h = harness();
        let collect = || {
            let (tx, rx) = mpsc::channel::<String>();
            let on_output: OutputFn = Box::new(move |s| {
                let _ = tx.send(s);
            });
            (on_output, rx)
        };
        let until = |rx: &Receiver<String>, needle: &str| {
            let deadline = Instant::now() + Duration::from_secs(10);
            let mut seen = String::new();
            while !seen.contains(needle) {
                let left = deadline.saturating_duration_since(Instant::now());
                seen.push_str(&rx.recv_timeout(left).unwrap_or_else(|_| panic!("no {needle:?} in {seen:?}")));
            }
        };
        let (desktop_out, desktop) = collect();
        let info = h
            .manager
            .spawn(
                sh("read a; echo got-$a; read b; echo got-$b; read _"),
                ("project".into(), "desktop".into()),
                h.sink.clone(),
                desktop_out,
                None,
            )
            .unwrap();
        let listed = h.manager.list_key("project", "phone");
        assert_eq!(listed.iter().map(|s| (s.id, s.shown)).collect::<Vec<_>>(), [(info.id, false)]);
        let (phone_out, phone) = collect();
        let attached = h.manager.reattach(info.id, "project", "phone", 0, 0, h.sink.clone(), phone_out).unwrap();
        assert!(attached.session.shown);
        h.manager.write(info.id, "one\n").unwrap();
        until(&desktop, "got-one");
        until(&phone, "got-one");
        h.manager.drop_viewer("phone");
        assert!(!h.manager.list_key("project", "phone")[0].shown);
        h.manager.write(info.id, "two\n").unwrap();
        until(&desktop, "got-two");
        assert!(phone.try_recv().is_err(), "a window that left still gets output");
        h.manager.kill(info.id).unwrap();
    }

    #[test]
    fn wsl_folder_gets_the_distro_shell_unless_one_is_chosen() {
        let mut o = sh("true");
        o.shell = None;
        o.args = vec![];
        let (distro, linux_path) = ("Debian-12", "/srv/app");
        let want = (ide_core::wsl::EXE.to_owned(), vec!["-d".into(), distro.into(), "--cd".into(), linux_path.into()]);
        for host in ["wsl.localhost", "wsl$"] {
            o.cwd = PathBuf::from(format!(r"\\{host}\{distro}{}", linux_path.replace('/', r"\"))).into();
            assert_eq!(wsl_shell(&o), Some(want.clone()), "{host}");
        }
        o.shell = Some("pwsh.exe".into());
        assert_eq!(wsl_shell(&o), None);
        o.shell = None;
        o.cwd = PathBuf::from("/tmp").into();
        assert_eq!(wsl_shell(&o), None);
    }

    #[test]
    fn shell_resolution() {
        let (shell, args) = resolve_shell(Some("/bin/zsh"), &[]);
        assert_eq!((shell.as_str(), args), ("/bin/zsh", vec!["-l".to_owned()]));
        let (_, args) = resolve_shell(Some("/usr/bin/python3"), &[]);
        assert!(args.is_empty());
        for configured in [None, Some(""), Some(" \t ")] {
            let (shell, args) = resolve_shell(configured, &[]);
            assert_eq!(shell, default_shell_path());
            assert_eq!(args, vec!["-l".to_owned()]);
        }
        assert_eq!(resolve_shell(Some(" /bin/bash "), &["-i".into()]), ("/bin/bash".into(), vec!["-i".into()]));
        assert_eq!(shell_title("C:\\Program Files\\PowerShell\\7\\pwsh.exe"), "pwsh");
        let env = terminal_env(&BTreeMap::from([("TERM".into(), "dumb".into())]));
        assert_eq!(env["TERM"], "dumb");
        assert_eq!(env["COLORTERM"], "truecolor");
    }

    #[derive(Default)]
    struct FakeChannel {
        log: Arc<Mutex<Vec<String>>>,
    }

    impl TerminalChannel for FakeChannel {
        fn write(&self, data: &[u8]) -> IdeResult<()> {
            self.log.lock().push(format!("write {}", String::from_utf8_lossy(data)));
            Ok(())
        }
        fn resize(&self, cols: u16, rows: u16) -> IdeResult<()> {
            self.log.lock().push(format!("resize {cols}x{rows}"));
            Ok(())
        }
        fn close(&self) {
            self.log.lock().push("close".into());
        }
    }

    #[test]
    fn attached_channel_gets_input_and_resizes_and_reports_output_and_exit() {
        let h = harness();
        let channel = FakeChannel::default();
        let log = channel.log.clone();
        let (feed, rx) = feed();
        let (tx, output) = mpsc::channel();
        let info = h
            .manager
            .attach(
                "host".into(),
                (80, 24),
                Box::new(channel),
                rx,
                ("test".into(), "test".into()),
                h.sink.clone(),
                Box::new(move |s| {
                    let _ = tx.send(s);
                }),
            )
            .unwrap();
        assert_eq!((info.title.as_str(), info.pid), ("host", None));
        assert!(!h.manager.is_busy(info.id).unwrap());
        h.manager.write(info.id, "ls\r").unwrap();
        h.manager.resize(info.id, 120, 40).unwrap();
        assert_eq!(h.manager.size(info.id).unwrap(), (120, 40));
        // A character split across two chunks arrives whole.
        feed.output("pr\u{e9}".as_bytes().split_at(3).0);
        feed.output(&"pr\u{e9}mpt".as_bytes()[3..]);
        assert_eq!(read_until(&output, "mpt"), "pr\u{e9}mpt");
        feed.exited(Some(3));
        assert_eq!(wait_exit(&h, info.id), Some(3));
        assert!(!h.manager.contains(info.id));
        assert_eq!(*log.lock(), ["write ls\r", "resize 120x40"]);
    }

    #[test]
    fn killing_an_attached_channel_hangs_it_up() {
        let h = harness();
        let channel = FakeChannel::default();
        let log = channel.log.clone();
        let (feed, rx) = feed();
        let info = h
            .manager
            .attach(
                "host".into(),
                (80, 24),
                Box::new(channel),
                rx,
                ("test".into(), "test".into()),
                h.sink.clone(),
                Box::new(|_| {}),
            )
            .unwrap();
        h.manager.kill(info.id).unwrap();
        assert_eq!(*log.lock(), ["close"]);
        drop(feed);
        assert_eq!(wait_exit(&h, info.id), None);
    }

    /// After the shell is reaped its process group is gone. Escalation must not
    /// SIGKILL the bare pid: that id may already belong to another process.
    #[test]
    fn force_kill_does_not_signal_a_pid_after_its_group_is_gone() {
        use std::os::unix::process::CommandExt;
        let mut cmd = std::process::Command::new("true");
        cmd.stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
        cmd.process_group(0);
        let mut child = cmd.spawn().expect("true");
        let pid = child.id() as i32;
        child.wait().expect("reap group leader");
        let _trace_guard = KILL_TRACE_LOCK.lock();
        let _ = take_kill_trace();
        force_kill_group(pid);
        let trace = take_kill_trace();
        let bare: Vec<_> = trace.iter().copied().filter(|(target, _)| *target == pid).collect();
        assert!(bare.is_empty(), "force_kill_group signaled pid {pid} after its process group was gone: {trace:?}");
        assert!(
            trace.iter().any(|(target, sig)| *target == -pid && *sig == libc::SIGKILL),
            "force_kill_group should still signal the process group: {trace:?}"
        );
    }
}

/// `resolve_shell` / `default_msystem` / `default_chere_invoking` behave the
/// same on every platform, so their Windows side (Git Bash login start-up,
/// MSYSTEM, CHERE_INVOKING) is tested everywhere. So is the process tree that
/// Windows uses in place of a foreground process group.
#[cfg(test)]
mod shell_start_on_every_platform {
    use super::*;

    #[test]
    fn descendants_survive_parent_cycles() {
        let processes = [(10, 1), (11, 10), (12, 11), (20, 1), (30, 31), (31, 30)];
        assert_eq!(descendants_of(&processes, 10, &[10, 12, 20, 30, 99]), [10, 12]);
    }

    #[test]
    fn a_shell_runs_a_command_while_it_has_a_child() {
        // (pid, parent): 10 is an idle shell, 20 runs 21, 30 is a launcher of 31.
        let processes = [(10, 1), (20, 1), (21, 20), (30, 1), (31, 30)];
        assert!(!runs_command(&processes, 10, false));
        assert!(runs_command(&processes, 20, false));
        // The launcher's own shell child is not a command; that shell's children are.
        assert!(runs_command(&processes, 30, false));
        assert!(!runs_command(&processes, 30, true));
        let running = [(30, 1), (31, 30), (32, 31)];
        assert!(runs_command(&running, 30, true));
        // A launcher that started more than its shell runs something.
        assert!(runs_command(&[(30, 1), (31, 30), (33, 30)], 30, true));
        // A process listed as its own parent (the idle process) is not its child.
        assert!(!runs_command(&[(0, 0)], 0, false));
    }

    #[test]
    fn git_for_windows_bash_is_a_launcher() {
        let root = std::env::temp_dir().join(format!("openidea-git-launcher-{}", std::process::id()));
        let exe = |path: &Path| {
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, b"").unwrap();
        };
        exe(&root.join("Git").join("bin").join("bash.exe"));
        exe(&root.join("Git").join("usr").join("bin").join("bash.exe"));
        exe(&root.join("msys64").join("usr").join("bin").join("bash.exe"));
        let text = |p: PathBuf| p.to_string_lossy().into_owned();
        assert!(is_git_launcher(&text(root.join("Git").join("bin").join("bash.exe"))));
        // The real shell, and an MSYS2 bash without a launcher, are shells themselves.
        assert!(!is_git_launcher(&text(root.join("Git").join("usr").join("bin").join("bash.exe"))));
        assert!(!is_git_launcher(&text(root.join("msys64").join("usr").join("bin").join("bash.exe"))));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn powershell_update_notifications_default_to_off_on_windows() {
        for shell in ["pwsh", "pwsh.exe", "PWSH.EXE", "C:\\Program Files\\PowerShell\\7\\PwSh.ExE", "C:/pwsh/pwsh.exe"]
        {
            for value in [None, Some("")] {
                let mut cmd = CommandBuilder::new(shell);
                cmd.env_clear();
                if let Some(value) = value {
                    cmd.env("POWERSHELL_UPDATECHECK", value);
                }
                apply_powershell_env(shell, &mut cmd);
                let want = if cfg!(windows) { Some("Off") } else { value };
                assert_eq!(cmd.get_env("POWERSHELL_UPDATECHECK"), want.map(std::ffi::OsStr::new), "{shell}");
            }
        }
    }

    #[test]
    fn powershell_update_notification_preferences_are_preserved() {
        for value in ["Default", "LTS", "Off"] {
            let mut cmd = CommandBuilder::new("pwsh.exe");
            cmd.env_clear();
            cmd.env("POWERSHELL_UPDATECHECK", value);
            apply_powershell_env("pwsh.exe", &mut cmd);
            assert_eq!(cmd.get_env("POWERSHELL_UPDATECHECK"), Some(std::ffi::OsStr::new(value)));
        }
    }

    #[cfg(windows)]
    #[test]
    fn powershell_update_notification_preferences_ignore_key_case() {
        let mut cmd = CommandBuilder::new("pwsh.exe");
        cmd.env_clear();
        cmd.env("POWERSHELL_UPDATECHECK", "Off");
        cmd.env("powershell_updatecheck", "Default");
        apply_powershell_env("pwsh.exe", &mut cmd);
        assert_eq!(cmd.get_env("POWERSHELL_UPDATECHECK"), Some(std::ffi::OsStr::new("Default")));
        assert_eq!(cmd.iter_full_env_as_str().count(), 1);
    }

    #[test]
    fn other_shells_keep_their_update_notification_environment() {
        for shell in ["powershell.exe", "cmd.exe", "wsl.exe", "bash.exe", "C:\\pwsh.exe\\other.exe", "other-pwsh.exe"] {
            let mut cmd = CommandBuilder::new(shell);
            cmd.env_clear();
            apply_powershell_env(shell, &mut cmd);
            assert_eq!(cmd.get_env("POWERSHELL_UPDATECHECK"), None, "{shell}");
        }
    }

    #[test]
    fn posix_shells_start_as_login_shells_everywhere() {
        let (shell, args) = resolve_shell(Some("C:\\Program Files\\Git\\bin\\bash.exe"), &[]);
        assert_eq!((shell.as_str(), args), ("C:\\Program Files\\Git\\bin\\bash.exe", vec!["-l".to_owned()]));
        let (_, args) = resolve_shell(Some("D:\\msys64\\usr\\bin\\sh.exe"), &[]);
        assert_eq!(args, vec!["-l".to_owned()]);
        // Non-POSIX shells keep their plain start.
        for shell in ["pwsh.exe", "C:\\Windows\\system32\\cmd.exe", "wsl.exe"] {
            assert!(resolve_shell(Some(shell), &[]).1.is_empty(), "{shell} must start without arguments");
        }
    }

    #[test]
    fn windows_bash_defaults_to_the_mingw64_profile() {
        let none: BTreeMap<String, String> = BTreeMap::new();
        let chose = BTreeMap::from([("MSYSTEM".into(), "MSYS".into())]);
        assert_eq!(default_msystem("pwsh.exe", &none, None), None);
        assert_eq!(default_msystem("C:\\Windows\\system32\\cmd.exe", &none, None), None);
        // An MSYSTEM the user (terminal env) or the launching process set wins.
        assert_eq!(default_msystem("bash.exe", &chose, None), None);
        assert_eq!(default_msystem("bash.exe", &none, Some("UCRT64")), None);
        // On Unix there is no MSYSTEM concept: never defaulted.
        let (inherited, want) = if cfg!(windows) { (None, Some("MINGW64")) } else { (Some("MSYS"), None) };
        assert_eq!(default_msystem("bash.exe", &none, inherited), want);
    }

    #[test]
    fn windows_bash_login_starts_in_the_working_directory() {
        let none: BTreeMap<String, String> = BTreeMap::new();
        let chose = BTreeMap::from([("CHERE_INVOKING".into(), "0".into())]);
        assert!(!default_chere_invoking("pwsh.exe", &none, None));
        assert!(!default_chere_invoking("C:\\Windows\\system32\\cmd.exe", &none, None));
        // A CHERE_INVOKING the user (terminal env) or the launching process set wins.
        assert!(!default_chere_invoking("bash.exe", &chose, None));
        assert!(!default_chere_invoking("bash.exe", &none, Some("0")));
        // On Unix there is no MSYS2 login cd: never defaulted.
        let (inherited, want) = if cfg!(windows) { (None, true) } else { (Some("1"), false) };
        assert_eq!(default_chere_invoking("bash.exe", &none, inherited), want);
    }

    /// Windows file names ignore case: a shell path typed as `Bash.EXE` is still bash.
    #[test]
    #[cfg(windows)]
    fn windows_shell_names_ignore_case() {
        let none: BTreeMap<String, String> = BTreeMap::new();
        for shell in [r"C:\Program Files\Git\bin\Bash.EXE", "BASH.exe", r"D:\msys64\usr\bin\SH.Exe"] {
            assert_eq!(resolve_shell(Some(shell), &[]).1, vec!["-l".to_owned()], "{shell}");
            assert_eq!(default_msystem(shell, &none, None), Some("MINGW64"), "{shell}");
            assert!(default_chere_invoking(shell, &none, None), "{shell}");
        }
        assert_eq!(shell_title(r"C:\Program Files\PowerShell\7\PwSh.Exe"), "PwSh");
    }
}

/// Real ConPTY sessions on Windows.
#[cfg(all(test, windows))]
mod windows_sessions {
    use super::*;
    use std::sync::mpsc::Receiver;

    fn options(shell: String, args: Vec<String>, shell_integration: bool) -> TerminalOptions {
        TerminalOptions {
            cwd: std::env::temp_dir().into(),
            shell: Some(shell),
            args,
            env: BTreeMap::new(),
            cols: 120,
            rows: 30,
            shell_integration,
            use_project_sdks: false,
        }
    }

    fn spawn(manager: &TerminalManager, opts: TerminalOptions) -> (TerminalInfo, Receiver<String>) {
        let (tx, rx) = mpsc::channel();
        let sink: SharedSink = Arc::new(|_| {});
        let on_output = Box::new(move |s| {
            let _ = tx.send(s);
        });
        (manager.spawn(opts, ("test".into(), "test".into()), sink, on_output, None).unwrap(), rx)
    }

    /// Output until `needle`, answering ConPTY's start-up queries as xterm.js does: it
    /// waits up to a second for the cursor position and the device attributes.
    fn read_until(
        manager: &TerminalManager,
        id: TerminalId,
        rx: &Receiver<String>,
        needle: &str,
        trace: Option<Instant>,
    ) -> String {
        let deadline = Instant::now() + Duration::from_secs(15);
        let mut out = String::new();
        while !out.contains(needle) && Instant::now() < deadline {
            let Ok(chunk) = rx.recv_timeout(Duration::from_millis(20)) else { continue };
            if chunk.contains("\x1b[6n") {
                let _ = manager.write(id, "\x1b[1;1R");
            }
            if chunk.contains("\x1b[c") {
                let _ = manager.write(id, "\x1b[?1;2c");
            }
            if let Some(started) = trace {
                println!("{:>5}ms {chunk:?}", started.elapsed().as_millis());
            }
            out.push_str(&chunk);
        }
        out
    }

    fn powershell() -> String {
        let root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
        format!(r"{root}\System32\WindowsPowerShell\v1.0\powershell.exe")
    }

    /// `Clear-Host` / `cls` still clear the scrollback with shell integration on.
    #[test]
    fn powershell_clear_host_clears_the_scrollback() {
        let manager = TerminalManager::new();
        // No arguments: explicit ones (`-NoProfile`) would turn the integration off.
        let (info, rx) = spawn(&manager, options(powershell(), Vec::new(), true));
        read_until(&manager, info.id, &rx, "PS ", None);
        manager.write(info.id, "cls\r").unwrap();
        let out = read_until(&manager, info.id, &rx, "OpenIDEA;ClearScrollback", None);
        let _ = manager.kill(info.id);
        assert!(out.contains("\x1b]133;OpenIDEA;ClearScrollback\x07"), "{out:?}");
    }

    /// How long a process's first terminal takes to show its first line (`cmd /c echo`) or,
    /// with `OPENIDEA_PTY_SHELL=powershell.exe`, its prompt. Run in a fresh process each time:
    /// `cargo test -p ide-terminal --lib -- --ignored --nocapture first_terminal_latency`.
    /// `OPENIDEA_PTY_INTEGRATION=1`: with shell integration. `OPENIDEA_PTY_TRACE=1`: each chunk.
    #[test]
    #[ignore = "prints the first terminal's latency"]
    fn first_terminal_latency() {
        let (shell, args, needle) = match std::env::var("OPENIDEA_PTY_SHELL") {
            Ok(shell) => (shell, Vec::new(), "PS "),
            Err(_) => (
                std::env::var("COMSPEC").unwrap_or_else(|_| "cmd.exe".into()),
                vec!["/d".into(), "/c".into(), "echo ready".into()],
                "ready",
            ),
        };
        let integration = std::env::var_os("OPENIDEA_PTY_INTEGRATION").is_some();
        let manager = TerminalManager::new();
        let started = Instant::now();
        let (info, rx) = spawn(&manager, options(shell, args, integration));
        let spawned = started.elapsed();
        let trace = std::env::var_os("OPENIDEA_PTY_TRACE").is_some().then_some(started);
        let out = read_until(&manager, info.id, &rx, needle, trace);
        println!(
            "integration={integration} spawn={}ms until {needle:?}={}ms",
            spawned.as_millis(),
            started.elapsed().as_millis()
        );
        let _ = manager.kill(info.id);
        assert!(out.contains(needle), "{out:?}");
    }
}

/// The environment of real ConPTY sessions on Windows.
#[cfg(all(test, windows))]
mod windows_environment {
    use super::*;
    use std::sync::mpsc::Receiver;

    fn cmd(script: &str) -> TerminalOptions {
        TerminalOptions {
            cwd: std::env::temp_dir().into(),
            shell: Some(std::env::var("COMSPEC").unwrap_or_else(|_| "cmd.exe".into())),
            args: vec!["/d".into(), "/c".into(), script.into()],
            env: BTreeMap::new(),
            cols: 120,
            rows: 30,
            shell_integration: false,
            use_project_sdks: false,
        }
    }

    /// Spawns `opts` and answers ConPTY's cursor-position query, as xterm.js does.
    fn spawn(manager: &TerminalManager, opts: TerminalOptions) -> (TerminalInfo, Receiver<String>) {
        let (tx, rx) = mpsc::channel();
        let sink: SharedSink = Arc::new(|_| {});
        let info = manager
            .spawn(
                opts,
                ("test".into(), "test".into()),
                sink,
                Box::new(move |s| {
                    let _ = tx.send(s);
                }),
                None,
            )
            .unwrap();
        (info, rx)
    }

    fn read_until(manager: &TerminalManager, id: TerminalId, rx: &Receiver<String>, needle: &str) -> String {
        let deadline = Instant::now() + Duration::from_secs(15);
        let mut out = String::new();
        while Instant::now() < deadline && !out.contains(needle) {
            if let Ok(chunk) = rx.recv_timeout(Duration::from_millis(50)) {
                if chunk.contains("\x1b[6n") {
                    let _ = manager.write(id, "\x1b[1;1R");
                }
                out.push_str(&chunk);
            }
        }
        out
    }

    /// Removes a `HKCU\Environment` value when the test ends.
    struct UserVariable(String);

    impl UserVariable {
        fn set(name: &str, value: &str) -> Self {
            let status = std::process::Command::new("reg")
                .args(["add", r"HKCU\Environment", "/v", name, "/t", "REG_SZ", "/d", value, "/f"])
                .stdout(std::process::Stdio::null())
                .status()
                .unwrap();
            assert!(status.success());
            Self(name.to_owned())
        }
    }

    impl Drop for UserVariable {
        fn drop(&mut self) {
            let _ = std::process::Command::new("reg")
                .args(["delete", r"HKCU\Environment", "/v", &self.0, "/f"])
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status();
        }
    }

    /// A program installed while the IDE runs sets its variables in the registry: a new
    /// terminal must see them without restarting the IDE.
    #[test]
    fn a_new_terminal_sees_variables_set_after_the_ide_started() {
        ide_core::process::record_startup_registry_env();
        let name = format!("OPENIDEA_TERMINAL_ENV_TEST_{}", std::process::id());
        let _var = UserVariable::set(&name, "installed-later");
        let manager = TerminalManager::new();
        let (info, rx) = spawn(&manager, cmd(&format!("echo value=%{name}%")));
        let out = read_until(&manager, info.id, &rx, "value=installed-later");
        assert!(out.contains("value=installed-later"), "{out:?}");
    }
}

/// Real ConPTY sessions on Windows.
#[cfg(all(test, windows))]
mod windows_busy {
    use super::*;
    use std::sync::mpsc::Receiver;

    fn spawn(manager: &TerminalManager, shell: &str, shell_integration: bool) -> (TerminalInfo, Receiver<String>) {
        let (tx, rx) = mpsc::channel();
        let opts = TerminalOptions {
            cwd: std::env::temp_dir().into(),
            shell: Some(shell.into()),
            args: Vec::new(),
            env: BTreeMap::new(),
            cols: 120,
            rows: 30,
            shell_integration,
            use_project_sdks: false,
        };
        let on_output = Box::new(move |s| {
            let _ = tx.send(s);
        });
        (manager.spawn(opts, ("test".into(), "test".into()), Arc::new(|_| {}), on_output, None).unwrap(), rx)
    }

    /// Output for `wait`, or until `needle` shows, answering ConPTY's start-up queries as
    /// xterm.js does.
    fn pump(manager: &TerminalManager, id: TerminalId, rx: &Receiver<String>, needle: &str, wait: Duration) -> String {
        let until = Instant::now() + wait;
        let mut out = String::new();
        while Instant::now() < until && (needle.is_empty() || !out.contains(needle)) {
            let Ok(chunk) = rx.recv_timeout(Duration::from_millis(20)) else { continue };
            if chunk.contains("\x1b[6n") {
                let _ = manager.write(id, "\x1b[1;1R");
            }
            if chunk.contains("\x1b[c") {
                let _ = manager.write(id, "\x1b[?1;2c");
            }
            out.push_str(&chunk);
        }
        out
    }

    /// cmd marks its prompt and folder, and follows `cd`.
    #[test]
    fn cmd_integration_marks_the_prompt_and_folder() {
        let manager = TerminalManager::new();
        let (info, rx) = spawn(&manager, "cmd.exe", true);
        let end = "\x1b]133;B\x1b\\";
        let out = pump(&manager, info.id, &rx, end, Duration::from_secs(20));
        assert!(out.contains("\x1b]133;OpenIDEA;History;cmd;\x1b\\") && out.contains(end), "{out:?}");
        manager.write(info.id, "cd /d C:\\Windows\r").unwrap();
        let folder = "\x1b]133;OpenIDEA;Cwd;C:\\Windows\x1b\\";
        let out = pump(&manager, info.id, &rx, folder, Duration::from_secs(20));
        assert!(out.contains(folder), "{out:?}");
        let _ = manager.kill(info.id);
    }

    /// PowerShell's integration marks the prompt and completes the typed line on a key. No command runs:
    /// it would stay in the user's own history.
    #[test]
    fn powershell_integration_marks_the_prompt_and_completes() {
        for shell in ["powershell.exe", "pwsh.exe"] {
            if find_in_path(shell).is_none() {
                eprintln!("{shell} is not installed: skipped");
                continue;
            }
            let manager = TerminalManager::new();
            let (info, rx) = spawn(&manager, shell, true);
            let ready = "\x1b]133;OpenIDEA;History;powershell;";
            let out = pump(&manager, info.id, &rx, ready, Duration::from_secs(30));
            assert!(out.contains("\x1b]133;B\x07") && out.contains(ready), "{shell}: {out:?}");

            manager.write(info.id, "Get-ChildItem -Rec\x1b[21;8~").unwrap();
            // The typed line, the word's place and the match: "Get-ChildItem -Rec\n14\n4\nParameterName\t-Recurs…".
            let reply = "Completion;R2V0LUNoaWxkSXRlbSAtUmVjCjE0CjQKUGFyYW1ldGVyTmFtZQktUmVjdXJz";
            let out = pump(&manager, info.id, &rx, reply, Duration::from_secs(20));
            assert!(out.contains(reply), "{shell}: {out:?}");
            let _ = manager.kill(info.id);
        }
    }

    /// Git for Windows' `bin\bash.exe` runs the real bash as its child: an idle Git Bash
    /// must not count as running a command (closing its tab asked every time).
    #[test]
    fn idle_git_bash_is_not_busy() {
        let Some(bash) = ["ProgramFiles", "ProgramW6432"]
            .iter()
            .filter_map(std::env::var_os)
            .map(|dir| PathBuf::from(dir).join("Git").join("bin").join("bash.exe"))
            .find(|p| p.is_file())
        else {
            eprintln!("Git for Windows is not installed: skipped");
            return;
        };
        let manager = TerminalManager::new();
        let (info, rx) = spawn(&manager, &bash.to_string_lossy(), true);
        let prompt = "\x1b]133;B\x07";
        let out = pump(&manager, info.id, &rx, prompt, Duration::from_secs(20));
        assert!(out.contains(prompt), "no prompt: {out:?}");
        assert!(!manager.is_busy(info.id).unwrap(), "an idle Git Bash counts as busy");
        assert_eq!(manager.list_key("test", "test").iter().map(|s| s.command_running).collect::<Vec<_>>(), [false]);
        // MSYS programs are no Windows children of bash: the integration's marks tell.
        manager.write(info.id, "sleep 2\r").unwrap();
        pump(&manager, info.id, &rx, "\x1b]133;C\x07", Duration::from_secs(5));
        assert!(manager.is_busy(info.id).unwrap(), "`sleep` in Git Bash is a command");
        pump(&manager, info.id, &rx, prompt, Duration::from_secs(10));
        assert!(!manager.is_busy(info.id).unwrap(), "the command finished");
        // Its directory is reported as a Windows path.
        manager.write(info.id, "cd /c/Windows\r").unwrap();
        let out = pump(&manager, info.id, &rx, "file://", Duration::from_secs(5));
        pump(&manager, info.id, &rx, prompt, Duration::from_secs(5));
        assert_eq!(manager.list_key("test", "test")[0].cwd, "C:/Windows", "{out:?}");
        let _ = manager.kill(info.id);
    }

    #[test]
    fn cmd_is_busy_while_a_program_runs() {
        let comspec = std::env::var("COMSPEC").unwrap_or_else(|_| "cmd.exe".into());
        let manager = TerminalManager::new();
        let (info, rx) = spawn(&manager, &comspec, false);
        pump(&manager, info.id, &rx, "", Duration::from_millis(500));
        assert!(!manager.is_busy(info.id).unwrap());
        manager.write(info.id, "ping -n 20 127.0.0.1\r").unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        while !manager.is_busy(info.id).unwrap() {
            assert!(Instant::now() < deadline, "cmd never reported the running ping");
            pump(&manager, info.id, &rx, "", Duration::from_millis(50));
        }
        let _ = manager.kill(info.id);
    }
}
