//! Process lifecycle for run configurations: spawn (on pipes, or on a pseudo-terminal
//! for "Emulate terminal in output console"), stream output, stdin, stop.

use crate::junit::{ReportSnapshot, TestCaseReport};
use crate::launchers::{RunLaunch, pick_launch};
use crate::ruby_reporter::RecordFilter;
use crate::utf8::OutputDecoder;
use crate::{OutputChunk, RunAttach, RunConfig, RunInfo};
use ide_core::process::Ownership;
use ide_core::pty::native_pty_system;
use ide_core::{IdeError, IdeEvent, IdeResult, RunId, SharedSink};
use parking_lot::Mutex;
use portable_pty::{CommandBuilder, MasterPty, PtySize};
use std::collections::{BTreeMap, VecDeque};
use std::ffi::OsStr;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, ExitStatus, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError, SyncSender};
use std::time::{Duration, Instant, SystemTime};

const BATCH_INTERVAL: Duration = Duration::from_millis(8);

/// The batch interval at the current Max FPS setting (`ide_core::output_rate`).
fn batch_interval() -> Duration {
    ide_core::output_rate::batch_interval(BATCH_INTERVAL)
}
const BATCH_BYTES: usize = 64 * 1024;
/// Size of one pipe read, so the most one queued [`Msg::Data`] holds.
const READ_BUF: usize = 16 * 1024;
/// Chunks the readers may queue ahead of the pump (at most `OUTPUT_QUEUE_CHUNKS * READ_BUF`,
/// 2 MiB). A process printing faster than the console takes its output waits on its full
/// pipe, as it would on a terminal, instead of piling the flood up in memory here.
const OUTPUT_QUEUE_CHUNKS: usize = 128;
/// After the main process exits, how long to wait for pipes still held by
/// orphaned descendants before reporting the exit.
const EXIT_DRAIN: Duration = Duration::from_millis(500);
/// Delay between SIGINT and SIGKILL on [`ProcessManager::stop`].
const STOP_GRACE: Duration = Duration::from_secs(10);
/// Longest a configuration's stop command (e.g. `docker stop`) may take before signals follow.
const STOP_COMMAND_TIMEOUT: Duration = Duration::from_secs(60);
/// Finished runs kept for [`ProcessManager::list`].
const MAX_FINISHED: usize = 20;
/// Bounded console scrollback retained per run for reattaching across window reconnects.
const MAX_BUFFERED_OUTPUT: usize = 256 * 1024;
/// PTY size until the console reports its own.
const DEFAULT_PTY: (u16, u16) = (120, 30);

type OutputFn = Arc<dyn Fn(OutputChunk) + Send + Sync>;

/// Replaceable client endpoints for a run. The processing chain calls these;
/// [`ProcessManager::reattach`] and [`ProcessManager::detach_output`] swap only this client.
#[derive(Clone)]
pub struct RunClient {
    output: Arc<Mutex<OutputFn>>,
    sink: Arc<Mutex<SharedSink>>,
}

impl RunClient {
    pub fn new(sink: SharedSink, on_output: impl Fn(OutputChunk) + Send + Sync + 'static) -> Self {
        Self { output: Arc::new(Mutex::new(Arc::new(on_output))), sink: Arc::new(Mutex::new(sink)) }
    }

    pub fn emit_output(&self, chunk: OutputChunk) {
        let on_output = self.output.lock().clone();
        on_output(chunk);
    }

    pub fn emit_event(&self, event: IdeEvent) {
        let sink = self.sink.lock().clone();
        sink.emit(event);
    }

    pub fn shared_sink(&self) -> SharedSink {
        let client = self.clone();
        Arc::new(move |event| client.emit_event(event))
    }

    fn replace_output(&self, on_output: OutputFn) {
        *self.output.lock() = on_output;
    }

    fn replace_sink(&self, sink: SharedSink) {
        *self.sink.lock() = sink;
    }

    fn detach_output(&self) {
        self.replace_output(Arc::new(|_| {}));
    }
}

struct RunOutputState {
    buffered: VecDeque<OutputChunk>,
    buffered_bytes: usize,
    handler: OutputFn,
}

impl RunOutputState {
    fn new(handler: OutputFn) -> Self {
        Self { buffered: VecDeque::new(), buffered_bytes: 0, handler }
    }

    fn emit(&mut self, chunk: OutputChunk) {
        let len = chunk_len(&chunk);
        self.buffered_bytes += len;
        self.buffered.push_back(chunk.clone());
        while self.buffered_bytes > MAX_BUFFERED_OUTPUT && self.buffered.len() > 1 {
            if let Some(removed) = self.buffered.pop_front() {
                self.buffered_bytes = self.buffered_bytes.saturating_sub(chunk_len(&removed));
            }
        }
        (self.handler)(chunk);
    }
}

fn chunk_len(chunk: &OutputChunk) -> usize {
    match chunk {
        OutputChunk::Stdout { text } | OutputChunk::Stderr { text } | OutputChunk::System { text } => text.len(),
    }
}

/// Environment of a launched process: the inherited one (unless cleared) plus `vars`.
#[derive(Clone, Debug, Default)]
struct LaunchEnv {
    clear: bool,
    vars: BTreeMap<String, String>,
    /// Never the Auto mode's proxy: for a container tool, started through a shell or not
    /// ([`ide_core::process::is_container_cli`]), or text that is kept.
    no_auto_proxy: bool,
}

impl LaunchEnv {
    /// The names that decide whether the program gets the Auto mode's proxy.
    fn names(&self) -> impl Iterator<Item = &str> {
        self.vars.keys().map(String::as_str).chain(self.no_auto_proxy.then_some(ide_core::process::NO_AUTO_PROXY))
    }
}

impl LaunchEnv {
    fn var(&self, cwd: &Path, key: &str) -> Option<String> {
        let value = if cfg!(windows) {
            self.vars.iter().rev().find(|(k, _)| k.eq_ignore_ascii_case(key)).map(|(_, v)| v)
        } else {
            self.vars.get(key)
        };
        value.cloned().or_else(|| {
            if self.clear {
                return None;
            }
            ide_core::process::host_var_os_in(cwd, key)?.into_string().ok()
        })
    }
}

/// A shell-free stop command (executable + argv) authorized by the host.
#[derive(Clone)]
pub struct DirectStop {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub display: String,
    /// Re-verified right before executing the stop command (e.g. plugin `process:` grant & pin).
    pub verify: Option<Arc<dyn Fn() -> Result<PathBuf, String> + Send + Sync>>,
}

impl std::fmt::Debug for DirectStop {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DirectStop")
            .field("program", &self.program)
            .field("args", &self.args)
            .field("display", &self.display)
            .field("verify", &self.verify.is_some())
            .finish()
    }
}

enum StopKind {
    Shell(String),
    Direct(DirectStop),
}

/// A configuration's stop command and where it runs.
struct StopCommand {
    kind: StopKind,
    cwd: PathBuf,
    env: LaunchEnv,
}

struct RunningProcess {
    pid: Option<u32>,
    launch: Arc<RunLaunch>,
}

impl RunningProcess {
    fn new(pid: Option<u32>, launch: RunLaunch) -> Self {
        Self { pid, launch: Arc::new(launch) }
    }
}

struct Entry {
    project_root: PathBuf,
    test_reports: Option<Arc<ReportSnapshot>>,
    id: RunId,
    config: RunConfig,
    config_id: String,
    name: String,
    process: Mutex<RunningProcess>,
    stdin: Mutex<Option<ide_core::input::InputWriter>>,
    /// The PTY master of a terminal-emulated run (resize; dropped on exit).
    pty: Option<Mutex<Option<Box<dyn MasterPty + Send>>>>,
    /// The administrator helper running this launch (elevated runs only).
    elevated: Mutex<Option<Arc<ide_core::elevated::ElevatedProcess>>>,
    /// The Windows job over the launch: everything it starts joins the job, so a Stop
    /// reaches the tree even when the launcher exited first (and took the tracked pid's
    /// meaning along). `None` when the assignment failed; the kill then falls back to
    /// `taskkill /T /F` from the pid.
    #[cfg(windows)]
    job: Option<ide_core::process::Job>,
    stop: Option<StopCommand>,
    output: Mutex<RunOutputState>,
    sink: Mutex<SharedSink>,
    client: RunClient,
    exited: AtomicBool,
    code: Mutex<Option<i32>>,
    stopping: AtomicBool,
    stop_done: Mutex<Option<std::sync::mpsc::Receiver<()>>>,
    #[cfg(unix)]
    daemon_app: DaemonApp,
}

/// The application a Gradle daemon forked for a run. It is outside the run's process group, which
/// holds only the Gradle client.
#[cfg(unix)]
#[derive(Default)]
struct DaemonApp {
    /// Found when the run is stopped.
    jvm: Mutex<Option<ide_jvm_attach::DaemonJvm>>,
    /// A second Stop or a kill came: the run no longer waits for `jvm`.
    forced: AtomicBool,
    /// Another run of the configuration was active beside this one: the token names both.
    shares_token: AtomicBool,
}

impl Entry {
    // Register before spawning: the main process can exit before the stop thread starts.
    // Dropping the sender also releases the waiter on early return or spawn failure.
    fn begin_stop(&self) -> (bool, Option<std::sync::mpsc::Sender<()>>) {
        let mut done = self.stop_done.lock();
        let already_stopping = self.stopping.swap(true, Ordering::AcqRel);
        let guard = (!already_stopping && self.stop.is_some()).then(|| {
            let (tx, rx) = std::sync::mpsc::channel();
            *done = Some(rx);
            tx
        });
        (already_stopping, guard)
    }

    #[cfg(unix)]
    fn waits_for_daemon_app(&self) -> bool {
        !self.daemon_app.forced.load(Ordering::Acquire)
            && self.daemon_app.jvm.lock().as_ref().is_some_and(|jvm| jvm.is_running())
    }

    fn stop_waiting_for_daemon_app(&self) {
        #[cfg(unix)]
        self.daemon_app.forced.store(true, Ordering::Release);
    }

    /// Set for a run delegated to a Gradle daemon; the same for every run of the configuration.
    #[cfg(unix)]
    fn run_token(&self) -> Option<&str> {
        self.config.args.iter().find_map(|arg| arg.strip_prefix(ide_jvm_attach::RUN_TOKEN_PROPERTY))
    }

    fn emit_output(&self, chunk: OutputChunk) {
        self.output.lock().emit(chunk);
    }

    fn info(&self) -> RunInfo {
        RunInfo {
            id: self.id,
            config_id: self.config_id.clone(),
            name: self.name.clone(),
            pid: self.process.lock().pid,
            running: !self.exited.load(Ordering::Acquire),
            pty: self.pty.is_some(),
        }
    }
}

/// The selected Python executable and the conda environment to activate for it.
#[derive(Clone, Debug)]
pub struct CondaEnvironment {
    pub interpreter: PathBuf,
    pub prefix: PathBuf,
}

/// Per-start options taken from settings.
#[derive(Clone, Debug, Default)]
pub struct StartOptions {
    /// Output encoding label (`UTF-8`, `GBK`, `windows-1252`…); `None` = UTF-8.
    pub encoding: Option<String>,
    /// Project content and source roots added to Python launch environments.
    pub python_paths: Vec<PathBuf>,
    /// Where the Ruby test reporter is installed (see [`crate::ruby_reporter`]); Ruby test runs load it.
    pub ruby_reporter: Option<PathBuf>,
    /// Python and R hooks for the Plots tool window (see [`crate::plots`]).
    pub plots: Option<crate::plots::Plots>,
    /// JUnit XML snapshot captured before this test run starts.
    pub junit_report_snapshot: Option<Arc<ReportSnapshot>>,
    /// The conda environment of a Python run's interpreter, activated for the run.
    pub conda: Option<CondaEnvironment>,
    /// Shell-free stop command (argv) authorized by the host (used for plugin-owned configs).
    pub direct_stop: Option<DirectStop>,
    /// Set by `ide-host` after authorizing a plugin-owned run configuration.
    pub plugin_authorized: bool,
    /// One-shot remote sudo password for an elevated launch.
    pub elevation_password: Option<ide_core::elevated::ElevationPassword>,
}

/// Owns the run process trees and kills any remaining processes on drop.
#[derive(Default)]
pub struct ProcessManager {
    runs: Mutex<BTreeMap<RunId, Arc<Entry>>>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Stream {
    Stdout,
    Stderr,
}

enum Exit {
    Pipes(std::io::Result<ExitStatus>),
    Pty(std::io::Result<portable_pty::ExitStatus>),
    /// Exit code reported by the elevation helper.
    Code(i32),
}

enum Msg {
    Data(Stream, Vec<u8>),
    Exited(Exit),
}

/// The queue from the readers (and the waiter) to the pump: bounded, so the readers wait
/// while the pump is behind.
fn output_queue() -> (SyncSender<Msg>, mpsc::Receiver<Msg>) {
    mpsc::sync_channel(OUTPUT_QUEUE_CHUNKS)
}

/// The program and arguments actually executed, plus the echoed command line.
pub(crate) struct Invocation {
    pub program: PathBuf,
    pub args: Vec<String>,
    /// Passed verbatim (Windows `cmd /S /C "…"`: cmd does not parse C runtime quoting).
    pub raw_args: bool,
    /// A command line run by the platform shell (`display` is the line).
    pub shell: bool,
    pub display: String,
}

const SHELL_CHARS: &[char] = &[
    '|', '&', ';', '<', '>', '(', ')', '$', '`', '\\', '"', '\'', '*', '?', '[', ']', '#', '~', '=', '%', '{', '}',
    '\n',
];

fn needs_quoting(s: &str, windows: bool) -> bool {
    s.is_empty()
        || s.contains(char::is_whitespace)
        || s.chars().any(|c| SHELL_CHARS.contains(&c) && !(windows && c == '\\'))
}

fn quote_for(s: &str, windows: bool) -> String {
    if !needs_quoting(s, windows) {
        s.to_owned()
    } else if windows {
        format!("\"{}\"", s.replace('"', "\\\""))
    } else {
        format!("'{}'", s.replace('\'', "'\\''"))
    }
}

fn quote(s: &str) -> String {
    quote_for(s, cfg!(windows))
}

pub(crate) fn invocation(config: &RunConfig, cwd: &Path) -> Invocation {
    invocation_in(config, cwd, None, None)
}

/// Whether the command is one line for the shell (`mvn clean package`), not a program to start.
fn is_shell_line(config: &RunConfig, cwd: &Path) -> bool {
    let command = config.command.trim();
    let looks_like_shell = command.contains(char::is_whitespace) || command.contains(SHELL_CHARS);
    let profile_executable =
        config.kind == "dotnet" && config.extras.params.get("profileExecutable").is_some_and(|host| host == command);
    !profile_executable && config.args.is_empty() && looks_like_shell && !cwd.join(command).is_file()
}

/// `search` is the PATH the child will actually have. Program resolution must use it:
/// activation can put a different interpreter's folders first (see [`crate::python_path::activate_conda`]).
fn invocation_in(
    config: &RunConfig,
    cwd: &Path,
    search: Option<&OsStr>,
    conda_interpreter: Option<&Path>,
) -> Invocation {
    let windows = cfg!(windows);
    let command = config.command.trim();
    if is_shell_line(config, cwd) {
        return shell_invocation(command, windows, std::env::var("COMSPEC").ok());
    }
    let mut args = config.args.clone();
    let conda_launcher = conda_interpreter.and_then(|python| {
        let lower;
        let name = if windows {
            lower = command.to_ascii_lowercase();
            lower.strip_suffix(".exe").unwrap_or(&lower)
        } else {
            command
        };
        let pytest = matches!(name, "pytest" | "py.test");
        (pytest || matches!(name, "python" | "python3")).then_some((python, pytest))
    });
    let (program, display_command) = if let Some((python, pytest)) = conda_launcher {
        if pytest {
            args.splice(..0, ["-m".into(), "pytest".into()]);
        }
        (python.to_path_buf(), python.to_string_lossy())
    } else {
        (resolve_program_in(command, cwd, config, windows, search), command.into())
    };
    let sensitive = config.kind == "external" && config.extras.params.contains_key("sensitiveArguments");
    if !sensitive && config.extras.display.is_some() {
        tracing::debug!(command = %display_command, ?args, "the console shows a shorter command line");
    }
    let display =
        sensitive.then(|| config.name.clone()).or_else(|| config.extras.display.clone()).unwrap_or_else(|| {
            let mut display = quote(&display_command);
            for a in &args {
                display.push(' ');
                display.push_str(&quote(a));
            }
            display
        });
    Invocation { program, args, raw_args: false, shell: false, display }
}

/// "Shorten command line" for a `java` launch too long for the platform (see
/// [`crate::java_cmdline`]): rewrites `inv` and returns the temporary file to delete on exit.
fn shorten_java(inv: &mut Invocation, config: &RunConfig, cwd: &Path) -> IdeResult<TempFile> {
    if inv.raw_args || !crate::java_cmdline::is_java_launcher(&inv.program) {
        return Ok(TempFile(None));
    }
    let java = if inv.program.components().count() == 1 {
        ide_core::process::find_executable(&inv.program.to_string_lossy(), &crate::wrap::search_path_in(config, cwd))
            .unwrap_or_else(|| inv.program.clone())
    } else {
        inv.program.clone()
    };
    let dir = crate::java_cmdline::default_temp_dir()
        .map_err(|e| IdeError::internal(format!("cannot shorten the command line: {e}")))?;
    let requested =
        config.extras.params.get("shortenCommandLine").and_then(|v| crate::java_cmdline::Shortening::parse(v));
    let shortened = crate::java_cmdline::shorten_as(&java, &inv.args, cwd, cfg!(windows), &dir, requested)
        .map_err(|e| IdeError::internal(format!("cannot shorten the command line: {e}")))?;
    let Some(s) = shortened else { return Ok(TempFile(None)) };
    tracing::debug!(how = s.how.as_str(), file = %s.file.display(), "java command line shortened");
    let mut display = quote(config.command.trim());
    for a in &s.args {
        display.push(' ');
        display.push_str(&quote(a));
    }
    inv.args = s.args;
    inv.display = display;
    Ok(TempFile(Some(s.file)))
}

/// Tells JVM and Python processes to write the encoding the console decodes (see
/// [`ide_core::output_encoding`]); returns the notice line to hide from the output.
fn match_console_encoding(
    inv: &mut Invocation,
    env: &mut LaunchEnv,
    config: &RunConfig,
    options: &StartOptions,
) -> Option<String> {
    use ide_core::output_encoding;
    let inherit = !env.clear;
    let inherited = |key: &str| if inherit { std::env::var(key).ok() } else { None };
    let encoding = options.encoding.as_deref().unwrap_or("UTF-8");
    let fix = if inv.shell {
        output_encoding::fix_command_line(&inv.display, &env.vars, inherited, encoding, cfg!(windows))
    } else {
        let program = inv.program.to_string_lossy();
        output_encoding::fix(&program, &inv.args, &env.vars, inherited, encoding, cfg!(windows))
    };
    env.vars.extend(fix.env);
    let mut prepend = fix.java_args;
    if fix.gradle_init_script {
        match crate::gradle_jvm::default_dir().and_then(|dir| {
            crate::gradle_jvm::write_script(&dir, "file-encoding", output_encoding::GRADLE_FILE_ENCODING_SCRIPT)
        }) {
            Ok(script) => prepend.extend(["--init-script".to_owned(), script.to_string_lossy().into_owned()]),
            Err(e) => tracing::warn!("cannot write the Gradle file.encoding init script: {e}"),
        }
    }
    let changed = fix.args.is_some() || !prepend.is_empty();
    if changed && !inv.raw_args {
        inv.args = fix.args.unwrap_or_else(|| std::mem::take(&mut inv.args));
        inv.args.splice(0..0, prepend);
        let mut display = quote(config.command.trim());
        for a in &inv.args {
            display.push(' ');
            display.push_str(&quote(a));
        }
        inv.display = display;
    }
    fix.notice
}

/// A script without the execute bit as `/bin/sh <script>` (see [`ide_core::process::needs_sh`]).
/// Applied last, so the encoding and Java fixes above still see the script itself.
fn sh_for_unexecutable(inv: &mut Invocation) {
    if !inv.shell && ide_core::process::needs_sh(&inv.program) {
        let script = std::mem::replace(&mut inv.program, "/bin/sh".into());
        inv.args.insert(0, script.to_string_lossy().into_owned());
    }
}

/// A launch's pathing jar / argfile, deleted when dropped (the process exited, or never started).
struct TempFile(Option<PathBuf>);

impl Drop for TempFile {
    fn drop(&mut self) {
        if let Some(f) = self.0.take() {
            let _ = std::fs::remove_file(f);
        }
    }
}

/// `command` as one line for the platform shell: `/bin/sh -c`, or `cmd /D /S /C "…"`
/// (`/S` strips exactly the outer quotes, so the line's own quoting survives).
fn shell_invocation(command: &str, windows: bool, comspec: Option<String>) -> Invocation {
    if windows {
        return Invocation {
            program: comspec.filter(|c| !c.is_empty()).unwrap_or_else(|| "cmd.exe".into()).into(),
            args: vec!["/D".into(), "/S".into(), "/C".into(), format!("\"{command}\"")],
            raw_args: true,
            shell: true,
            display: command.into(),
        };
    }
    Invocation {
        program: "/bin/sh".into(),
        args: vec!["-c".into(), command.into()],
        raw_args: false,
        shell: true,
        display: command.into(),
    }
}

/// The program to spawn: relative paths like `./gradlew` or `.venv/bin/python`
/// against the run directory; a bare name through the configuration's search path
/// (on Windows, first the run directory, also with `PATHEXT`: `kotlinc` → `kotlinc.bat`), so launchers installed
/// outside the app's own `PATH` (`mvn` in a version manager's shims) still start.
#[cfg(test)]
fn resolve_program(command: &str, cwd: &Path, config: &RunConfig, windows: bool) -> PathBuf {
    resolve_program_in(command, cwd, config, windows, None)
}

fn resolve_program_in(command: &str, cwd: &Path, config: &RunConfig, windows: bool, search: Option<&OsStr>) -> PathBuf {
    let path = Path::new(command);
    if path.is_relative() && path.components().count() > 1 {
        return cwd.join(path);
    }
    if path.components().count() == 1 && path.is_relative() {
        let pathext = std::env::var("PATHEXT").ok();
        let find = |search: &std::ffi::OsStr| {
            ide_core::process::find_executable_in(command, search, windows, pathext.as_deref())
        };
        // An activated search path takes precedence over Windows' working-directory lookup.
        if let Some(found) = search.and_then(find) {
            return found;
        }
        if windows {
            // As cmd.exe does: the run directory first, a name with an extension as is,
            // an extensionless one only through PATHEXT (a POSIX `gradlew` script is not runnable).
            let local = cwd.join(path);
            if path.extension().is_some() && local.is_file() {
                return local;
            }
            if path.extension().is_none()
                && let Some(found) = ide_core::process::executable_names(command, true, pathext.as_deref())
                    .iter()
                    .map(|name| cwd.join(name))
                    .find(|p| p.is_file())
            {
                return found;
            }
        }
        if search.is_none()
            && let Some(found) = find(&crate::wrap::search_path_in(config, cwd))
        {
            return found;
        }
    }
    path.to_path_buf()
}

pub(crate) fn resolve_launch_executable(root: &Path, config: &RunConfig, command: &str) -> IdeResult<PathBuf> {
    let cwd = resolve_cwd(root, config.cwd.as_deref());
    let env = launch_env(root, config)?;
    let search = env.vars.get("PATH").map(String::as_str).unwrap_or_default();
    let search = std::env::join_paths(
        std::env::split_paths(OsStr::new(search)).filter(|dir| !dir.as_os_str().is_empty()).map(|dir| cwd.join(dir)),
    )
    .map_err(|err| IdeError::invalid(err.to_string()))?;
    let program = resolve_program_in(command, &cwd, config, cfg!(windows), Some(&search));
    if program == Path::new(command) {
        return Err(IdeError::not_found(format!("command not found: {command}")));
    }
    Ok(program)
}

/// "Save console output to file": everything shown in the console is also written to `path`. `records`
/// takes out those of the IDE's Ruby test reporter.
fn tee_output(path: &Path, mut records: Option<RecordFilter>, on_output: OutputFn) -> IdeResult<OutputFn> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let file = std::fs::File::create(path)
        .map_err(|e| IdeError::invalid(format!("cannot write console output to {}: {e}", path.display())))?;
    let mut file = std::io::LineWriter::new(file);
    let write = Mutex::new(move |chunk: &OutputChunk| {
        let mut keep = |chunk: &OutputChunk| {
            let (OutputChunk::Stdout { text } | OutputChunk::Stderr { text } | OutputChunk::System { text }) = chunk;
            let _ = file.write_all(text.as_bytes());
        };
        match &mut records {
            Some(records) => records.chunks(chunk).iter().for_each(keep),
            None => keep(chunk),
        }
    });
    Ok(Arc::new(move |chunk: OutputChunk| {
        (write.lock())(&chunk);
        on_output(chunk);
    }))
}

fn resolve_cwd(root: &Path, cwd: Option<&Path>) -> PathBuf {
    match cwd {
        Some(c) if c.is_absolute() => c.to_path_buf(),
        Some(c) if !c.as_os_str().is_empty() => root.join(c),
        _ => root.to_path_buf(),
    }
}

impl ProcessManager {
    pub fn new() -> Self {
        Self::default()
    }

    /// Starts a run; its `IdeEvent::RunExited` goes to `sink` (the starter's) only.
    pub fn start(
        &self,
        root: &Path,
        config: &RunConfig,
        options: &StartOptions,
        sink: SharedSink,
        on_output: Box<dyn Fn(OutputChunk) + Send + Sync>,
    ) -> IdeResult<RunInfo> {
        let client = RunClient::new(sink, on_output);
        let sink = client.shared_sink();
        let on_output = {
            let client = client.clone();
            Box::new(move |chunk| client.emit_output(chunk))
        };
        self.start_tapped(root, config, options, client, sink, on_output)
    }

    /// Starts a run whose processing chain (`sink`, `on_output`) stays for the life of the
    /// run. [`Self::reattach`] and [`Self::detach_output`] replace only `client`.
    pub fn start_tapped(
        &self,
        root: &Path,
        config: &RunConfig,
        options: &StartOptions,
        client: RunClient,
        sink: SharedSink,
        on_output: Box<dyn Fn(OutputChunk) + Send + Sync>,
    ) -> IdeResult<RunInfo> {
        if config.command.trim().is_empty() {
            return Err(IdeError::invalid("run configuration has no command"));
        }
        let approved = if crate::external::is_plugin_owned(config) {
            if options.plugin_authorized {
                None
            } else if config.detected && config.id.starts_with(crate::external::EXTERNAL_PREFIX) {
                if config.extras.stop_command.as_deref().is_some_and(|s| !s.trim().is_empty()) {
                    return Err(IdeError::new(
                        ide_core::error::ErrorKind::PermissionDenied,
                        "plugin stop commands must be authorized by the plugin host",
                    ));
                }
                match crate::external::approved(config) {
                    Some(Ok(c)) => Some(c),
                    Some(Err(e)) => return Err(IdeError::new(ide_core::error::ErrorKind::PermissionDenied, e)),
                    None => None,
                }
            } else {
                return Err(IdeError::new(
                    ide_core::error::ErrorKind::PermissionDenied,
                    "plugin run configurations must be authorized by the plugin host",
                ));
            }
        } else {
            None
        };
        let config = approved.as_ref().unwrap_or(config);
        let plan = crate::go::plan(root, config)?;
        let followup = plan.as_ref().and_then(|p| p.run.as_ref()).map(|run| {
            let cwd = resolve_cwd(root, run.cwd.as_deref());
            (run.clone(), cwd)
        });
        let config = plan.as_ref().map_or(config, |p| &p.build);
        let cwd = resolve_cwd(root, config.cwd.as_deref());
        if !cwd.is_dir() {
            return Err(IdeError::not_found(format!("working directory does not exist: {}", cwd.display())));
        }
        crate::detect::cmake::prepare(config, &cwd)?;
        let extras = &config.extras;
        if extras.emulate_terminal && extras.stdin_file.is_some() {
            return Err(IdeError::invalid("input cannot be redirected from a file when emulating a terminal"));
        }
        if extras.elevated && extras.emulate_terminal {
            return Err(IdeError::invalid(
                "elevated launches need the output console; turn off \"Emulate terminal in output console\"",
            ));
        }
        let mut env = launch_env(root, config)?;
        let python = crate::is_python_kind(&config.kind);
        let conda = options.conda.as_ref().filter(|_| python);
        if python {
            crate::python_path::extend(&mut env.vars, &options.python_paths, !env.clear)?;
            if let Some(conda) = conda {
                let user_set = |key: &str| config.env.contains_key(key);
                crate::python_path::activate_conda(&mut env.vars, &conda.prefix, !env.clear, user_set)?;
            }
        }
        if let Some(plots) = &options.plots {
            let inherit_in = (!env.clear).then_some(cwd.as_path());
            if python {
                crate::plots::add(&mut env.vars, plots, inherit_in)?;
            } else if config.kind == "r" {
                crate::plots::add_r(&mut env.vars, plots, inherit_in);
            }
        }
        if let Some(dir) = options.ruby_reporter.as_deref().filter(|_| crate::ruby_reporter::applies(config)) {
            crate::ruby_preload::add(&mut env.vars, dir, crate::ruby_reporter::FEATURE, !env.clear);
            env.vars.insert("OPENIDEA_TEST_REPORT".into(), "1".into());
        }
        let mut inv = if let Some(conda) = conda {
            let search = env.vars.get("PATH").map(OsStr::new);
            invocation_in(config, &cwd, search, Some(&conda.interpreter))
        } else {
            invocation(config, &cwd)
        };
        if (options.plugin_authorized || approved.is_some()) && inv.shell {
            return Err(IdeError::invalid("plugin run configurations must launch an executable directly"));
        }
        let on_output: OutputFn = Arc::from(on_output);
        let on_output = match extras.output_file.as_deref() {
            Some(file) => {
                let records = crate::ruby_reporter::applies(config).then(RecordFilter::default);
                tee_output(&resolve_cwd(root, Some(Path::new(file))), records, on_output)?
            }
            None => on_output,
        };
        let stop = if let Some(direct) = options.direct_stop.clone() {
            Some(StopCommand { kind: StopKind::Direct(direct), cwd: cwd.clone(), env: env.clone() })
        } else {
            extras.stop_command.as_deref().map(str::trim).filter(|l| !l.is_empty()).map(|line| StopCommand {
                kind: StopKind::Shell(line.to_owned()),
                cwd: cwd.clone(),
                env: LaunchEnv {
                    no_auto_proxy: ide_core::process::is_container_cli(ide_core::output_encoding::first_word(line)),
                    ..env.clone()
                },
            })
        };
        // A terminal re-encodes output itself; pipes carry the process's bytes as they are.
        let notice =
            if extras.emulate_terminal { None } else { match_console_encoding(&mut inv, &mut env, config, options) };
        let temp = shorten_java(&mut inv, config, &cwd)?;
        sh_for_unexecutable(&mut inv);
        #[cfg(windows)]
        let mut resolved = None;
        #[cfg(windows)]
        if !env.clear && !inv.shell && !options.plugin_authorized && approved.is_none() {
            let mut command = Command::new(&inv.program);
            command.current_dir(&cwd).envs(&env.vars);
            if let Some((program, expanded)) = ide_core::process::resolve_mise_shim(&command, None) {
                resolved = Some(program);
                for (key, value) in expanded {
                    env.vars.retain(|k, _| !k.eq_ignore_ascii_case(&key));
                    env.vars.insert(key, value);
                }
            }
        }
        let launch = pick_launch(&inv, config, &cwd, root, &|key| env.var(&cwd, key));
        #[cfg(windows)]
        let launch = if let Some(program) = resolved {
            inv.program = program.prepend_to(&mut inv.args);
            launch.bypassed()
        } else {
            launch
        };
        if extras.emulate_terminal && followup.is_some() {
            return Err(IdeError::invalid("Go build and run requires the output console"));
        }
        if extras.elevated && followup.is_some() {
            return Err(IdeError::invalid("Go build and run cannot elevate the build step"));
        }
        if extras.emulate_terminal {
            return self
                .start_pty(root, config, &inv, launch, &cwd, &env, stop, options, sink, on_output, client, temp);
        }
        if extras.elevated {
            return self.start_elevated(
                root, config, &inv, launch, &cwd, &env, stop, options, sink, on_output, client, temp, notice,
            );
        }

        let mut cmd = Command::new(&inv.program);
        if inv.raw_args {
            add_raw_args(&mut cmd, &inv.args);
        } else {
            cmd.args(&inv.args);
        }
        cmd.current_dir(&cwd).stdout(Stdio::piped()).stderr(Stdio::piped());
        let redirected = match extras.stdin_file.as_deref() {
            Some(file) => {
                let path = resolve_cwd(root, Some(Path::new(file)));
                let f = std::fs::File::open(&path)
                    .map_err(|e| IdeError::not_found(format!("cannot redirect input from {}: {e}", path.display())))?;
                cmd.stdin(Stdio::from(f));
                true
            }
            None => {
                cmd.stdin(Stdio::piped());
                false
            }
        };
        apply_env(&mut cmd, &env);
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.process_group(0);
            deliver_interrupt(&mut cmd);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            // A private hidden console isolates Ctrl+C. CREATE_NEW_PROCESS_GROUP
            // would disable Ctrl+C in the child and its descendants.
            cmd.creation_flags(ide_core::process::CREATE_NO_WINDOW);
        }

        let test_reports = options.junit_report_snapshot.clone();
        let mut child = cmd.spawn().map_err(|e| match e.kind() {
            std::io::ErrorKind::NotFound => IdeError::unavailable(format!("command not found: {}", config.command)),
            _ => IdeError::from(e),
        })?;
        // The job follows the launch's tree kernel-side; Stop reaches what the launcher
        // started even after the launcher itself is gone.
        #[cfg(windows)]
        let job = ide_core::process::Job::for_child(&child);

        let id = RunId::next();
        let stdin = (|| -> std::io::Result<_> {
            Ok(match child.stdin.take() {
                Some(pipe) if !redirected => {
                    #[cfg(unix)]
                    let wait_writable = {
                        use std::os::fd::AsRawFd;
                        ide_core::input::nonblocking(pipe.as_raw_fd())?
                    };
                    Some(input_writer(
                        id,
                        Box::new(pipe),
                        #[cfg(unix)]
                        wait_writable,
                    )?)
                }
                _ => None,
            })
        })()
        .inspect_err(|_| {
            let _ = child.kill();
            let _ = child.wait();
        })?;
        let entry = Arc::new(Entry {
            project_root: root.to_path_buf(),
            id,
            test_reports,
            config: config.clone(),
            config_id: config.id.clone(),
            name: config.name.clone(),
            process: Mutex::new(RunningProcess::new(Some(child.id()), launch)),
            stdin: Mutex::new(stdin),
            pty: None,
            elevated: Mutex::new(None),
            #[cfg(windows)]
            job,
            stop,
            output: Mutex::new(RunOutputState::new(on_output)),
            sink: Mutex::new(sink),
            client,
            exited: AtomicBool::new(false),
            code: Mutex::new(None),
            stopping: AtomicBool::new(false),
            stop_done: Mutex::new(None),
            #[cfg(unix)]
            daemon_app: DaemonApp::default(),
        });
        self.register(entry.clone());

        entry.emit_output(OutputChunk::System { text: format!("{}\n", inv.display) });

        let (tx, rx) = output_queue();
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let result = (|| -> std::io::Result<()> {
            if let Some(out) = stdout {
                spawn_reader(
                    id,
                    Stream::Stdout,
                    out,
                    tx.clone(),
                    #[cfg(unix)]
                    None,
                )?;
            }
            if let Some(err) = stderr {
                spawn_reader(
                    id,
                    Stream::Stderr,
                    err,
                    tx.clone(),
                    #[cfg(unix)]
                    None,
                )?;
            }
            let decoder = || OutputDecoder::for_pipes(options.encoding.as_deref());
            spawn_pump(rx, entry.clone(), [decoder(), decoder()], notice)?;
            Ok(())
        })();
        if let Err(e) = result {
            let _ = child.kill();
            let _ = child.wait();
            entry.exited.store(true, Ordering::Release);
            return Err(IdeError::internal(format!("failed to start output threads: {e}")));
        }
        // The waiter owns the child; it must exist for the pump to ever finish.
        let waiter_tx = tx;
        let waiter_entry = entry.clone();
        let run_root = root.to_path_buf();
        let followup_password = options.elevation_password.clone();
        std::thread::Builder::new()
            .name(format!("openidea-run-wait-{}", id.0))
            .spawn(move || {
                let mut exit = Exit::Pipes(child.wait());
                let succeeded = matches!(&exit, Exit::Pipes(Ok(status)) if status.success());
                if succeeded && let Some((run, cwd)) = followup {
                    exit = match run_followup(
                        &run_root,
                        &run,
                        &cwd,
                        &waiter_entry,
                        &waiter_tx,
                        followup_password.as_ref(),
                    ) {
                        Ok(exit) => exit,
                        Err(e) => Exit::Pipes(Err(e)),
                    };
                }
                drop(temp);
                let _ = waiter_tx.send(Msg::Exited(exit));
            })
            .map_err(|e| IdeError::internal(format!("failed to start waiter thread: {e}")))?;

        tracing::debug!(%id, config = %config.id, pid = ?entry.process.lock().pid, "run started");
        Ok(entry.info())
    }

    /// [`Self::start`] on a pseudo-terminal: one merged output stream of raw terminal data.
    #[allow(clippy::too_many_arguments)]
    fn start_pty(
        &self,
        root: &Path,
        config: &RunConfig,
        inv: &Invocation,
        launch: RunLaunch,
        cwd: &Path,
        env: &LaunchEnv,
        stop: Option<StopCommand>,
        options: &StartOptions,
        sink: SharedSink,
        on_output: OutputFn,
        client: RunClient,
        temp: TempFile,
    ) -> IdeResult<RunInfo> {
        let pair = native_pty_system()
            .openpty(pty_size(DEFAULT_PTY.0, DEFAULT_PTY.1))
            .map_err(|e| IdeError::internal(format!("openpty failed: {e}")))?;
        let mut cmd = CommandBuilder::new(&inv.program);
        cmd.args(&inv.args);
        cmd.cwd(cwd);
        // See #6806: do not inherit portable-pty's registry-built Windows env block.
        cmd.env_clear();
        if !env.clear {
            let shell: Vec<_> = ide_core::process::shell_env_in(cwd).collect();
            for (k, v) in ide_core::process::spawnable_launch_vars_in(cwd, env.names()) {
                cmd.env(k, v);
            }
            for (k, v) in shell {
                if ide_core::process::is_spawnable_env_pair(&k, &v) {
                    cmd.env(k, v);
                }
            }
        }
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        for (k, v) in &env.vars {
            if ide_core::process::is_spawnable_env_pair(std::ffi::OsStr::new(k), std::ffi::OsStr::new(v)) {
                cmd.env(k, v);
            }
        }
        #[cfg(windows)]
        if let Some(path) = cmd.get_env("PATH").and_then(ide_core::process::windows_run_path) {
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
        let test_reports = options.junit_report_snapshot.clone();
        let mut child = pair.slave.spawn_command(cmd).map_err(|e| {
            let text = e.to_string();
            if text.contains("No such file") || text.contains("not found") {
                IdeError::unavailable(format!("command not found: {}", config.command))
            } else {
                IdeError::unavailable(format!("failed to start `{}`: {text}", config.command))
            }
        })?;
        // The child holds its own copy of the slave; dropping ours lets reads hit EOF on exit.
        drop(pair.slave);
        let reader = pair.master.try_clone_reader().map_err(|e| IdeError::internal(format!("pty reader: {e}")))?;
        let writer = pair.master.take_writer().map_err(|e| IdeError::internal(format!("pty writer: {e}")))?;

        let id = RunId::next();
        let writer = input_writer(
            id,
            writer,
            #[cfg(unix)]
            wait_writable,
        )
        .inspect_err(|_| {
            let _ = child.kill();
            let _ = child.wait();
        })?;
        let entry = Arc::new(Entry {
            project_root: root.to_path_buf(),
            id,
            test_reports,
            config: config.clone(),
            config_id: config.id.clone(),
            name: config.name.clone(),
            process: Mutex::new(RunningProcess::new(child.process_id(), launch)),
            stdin: Mutex::new(Some(writer)),
            pty: Some(Mutex::new(Some(pair.master))),
            elevated: Mutex::new(None),
            // By pid, not by handle: the PTY's child exposes its id only.
            #[cfg(windows)]
            job: child.process_id().and_then(ide_core::process::Job::for_pid),
            stop,
            output: Mutex::new(RunOutputState::new(on_output)),
            sink: Mutex::new(sink),
            client,
            exited: AtomicBool::new(false),
            code: Mutex::new(None),
            stopping: AtomicBool::new(false),
            stop_done: Mutex::new(None),
            #[cfg(unix)]
            daemon_app: DaemonApp::default(),
        });
        self.register(entry.clone());
        entry.emit_output(OutputChunk::System { text: format!("{}\n", inv.display) });

        let (tx, rx) = output_queue();
        let result = spawn_reader(
            id,
            Stream::Stdout,
            reader,
            tx.clone(),
            #[cfg(unix)]
            Some(Box::new(wait_readable)),
        )
        .and_then(|_| {
            let decoder = || OutputDecoder::for_label(options.encoding.as_deref());
            spawn_pump(rx, entry.clone(), [decoder(), decoder()], None)
        });
        if let Err(e) = result {
            let _ = child.kill();
            let _ = child.wait();
            entry.exited.store(true, Ordering::Release);
            return Err(IdeError::internal(format!("failed to start output threads: {e}")));
        }
        std::thread::Builder::new()
            .name(format!("openidea-run-wait-{}", id.0))
            .spawn(move || {
                let status = child.wait();
                drop(temp);
                let _ = tx.send(Msg::Exited(Exit::Pty(status)));
            })
            .map_err(|e| IdeError::internal(format!("failed to start waiter thread: {e}")))?;
        tracing::debug!(%id, config = %config.id, pid = ?entry.process.lock().pid, "run started on a pty");
        Ok(entry.info())
    }

    /// Starts a run as administrator through the elevation helper (pipes, not a PTY).
    #[allow(clippy::too_many_arguments)]
    fn start_elevated(
        &self,
        root: &Path,
        config: &RunConfig,
        inv: &Invocation,
        launch: RunLaunch,
        cwd: &Path,
        env: &LaunchEnv,
        stop: Option<StopCommand>,
        options: &StartOptions,
        sink: SharedSink,
        on_output: OutputFn,
        client: RunClient,
        temp: TempFile,
        notice: Option<String>,
    ) -> IdeResult<RunInfo> {
        let proc = Arc::new(spawn_elevated(
            root,
            inv,
            cwd,
            env,
            config.extras.stdin_file.as_deref(),
            options.elevation_password.as_ref(),
        )?);
        let id = RunId::next();
        let test_reports = options.junit_report_snapshot.clone();
        let redirected = config.extras.stdin_file.is_some();
        let stdin = if redirected {
            None
        } else {
            Some(input_writer(
                id,
                Box::new(proc.stdin()),
                #[cfg(unix)]
                || Ok(()),
            )?)
        };
        let entry = Arc::new(Entry {
            project_root: root.to_path_buf(),
            id,
            test_reports,
            config: config.clone(),
            config_id: config.id.clone(),
            name: config.name.clone(),
            process: Mutex::new(RunningProcess::new(Some(proc.pid()), launch)),
            stdin: Mutex::new(stdin),
            pty: None,
            elevated: Mutex::new(Some(proc.clone())),
            #[cfg(windows)]
            job: None,
            stop,
            output: Mutex::new(RunOutputState::new(on_output)),
            sink: Mutex::new(sink),
            client,
            exited: AtomicBool::new(false),
            code: Mutex::new(None),
            stopping: AtomicBool::new(false),
            stop_done: Mutex::new(None),
            #[cfg(unix)]
            daemon_app: DaemonApp::default(),
        });
        self.register(entry.clone());
        entry.emit_output(OutputChunk::System { text: format!("{}\n", inv.display) });

        let (tx, rx) = output_queue();
        let result = (|| -> std::io::Result<()> {
            if let Some(out) = proc.stdout() {
                spawn_reader(
                    id,
                    Stream::Stdout,
                    out,
                    tx.clone(),
                    #[cfg(unix)]
                    None,
                )?;
            }
            if let Some(err) = proc.stderr() {
                spawn_reader(
                    id,
                    Stream::Stderr,
                    err,
                    tx.clone(),
                    #[cfg(unix)]
                    None,
                )?;
            }
            let decoder = || OutputDecoder::for_pipes(options.encoding.as_deref());
            spawn_pump(rx, entry.clone(), [decoder(), decoder()], notice)?;
            Ok(())
        })();
        if let Err(e) = result {
            proc.kill();
            entry.exited.store(true, Ordering::Release);
            return Err(IdeError::internal(format!("failed to start output threads: {e}")));
        }
        let waiter_tx = tx;
        let waiter_proc = proc.clone();
        std::thread::Builder::new()
            .name(format!("openidea-run-wait-{}", id.0))
            .spawn(move || {
                let code = waiter_proc.wait_code();
                drop(temp);
                let _ = waiter_tx.send(Msg::Exited(Exit::Code(code)));
            })
            .map_err(|e| IdeError::internal(format!("failed to start waiter thread: {e}")))?;
        tracing::debug!(%id, config = %config.id, pid = ?entry.process.lock().pid, "elevated run started");
        Ok(entry.info())
    }

    /// Resizes the pseudo-terminal of a terminal-emulated run.
    pub fn resize(&self, id: RunId, cols: u16, rows: u16) -> IdeResult<()> {
        let entry = self.entry(id)?;
        let Some(pty) = &entry.pty else { return Err(IdeError::invalid("the process does not run in a terminal")) };
        match pty.lock().as_ref() {
            Some(master) => {
                master.resize(pty_size(cols, rows)).map_err(|e| IdeError::internal(format!("resize failed: {e}")))
            }
            None => Ok(()),
        }
    }

    fn register(&self, entry: Arc<Entry>) {
        let mut runs = self.runs.lock();
        runs.retain(|_, e| !(e.config_id == entry.config_id && e.exited.load(Ordering::Acquire)));
        #[cfg(unix)]
        if let Some(token) = entry.run_token() {
            for other in runs.values().filter(|e| !e.exited.load(Ordering::Acquire) && e.run_token() == Some(token)) {
                other.daemon_app.shares_token.store(true, Ordering::Release);
                entry.daemon_app.shares_token.store(true, Ordering::Release);
            }
        }
        let finished: Vec<RunId> = runs.values().filter(|e| e.exited.load(Ordering::Acquire)).map(|e| e.id).collect();
        if finished.len() >= MAX_FINISHED {
            for id in &finished[..=finished.len() - MAX_FINISHED] {
                runs.remove(id);
            }
        }
        runs.insert(entry.id, entry);
    }

    fn entry(&self, id: RunId) -> IdeResult<Arc<Entry>> {
        self.runs.lock().get(&id).cloned().ok_or_else(|| IdeError::not_found(format!("no such run: {id}")))
    }

    /// Reads reports in the completed run's report folders for the same project.
    pub fn test_reports(&self, id: RunId, root: &Path, since: SystemTime) -> Vec<TestCaseReport> {
        let Ok(entry) = self.entry(id) else { return Vec::new() };
        if entry.project_root != root || !entry.exited.load(Ordering::Acquire) {
            return Vec::new();
        }
        let reports = match &entry.test_reports {
            Some(snapshot) => snapshot.read(),
            None => {
                // A client without snapshot support may have started this run before reattaching.
                let cwd = resolve_cwd(root, entry.config.cwd.as_deref());
                crate::junit::read_reports(&crate::junit::report_dirs(&cwd), since)
            }
        };
        // Starting the same configuration can replace the completed entry while the XML is read.
        if self.runs.lock().contains_key(&id) { reports } else { Vec::new() }
    }

    pub fn write_stdin(&self, id: RunId, data: &str) -> IdeResult<()> {
        let entry = self.entry(id)?;
        if entry.exited.load(Ordering::Acquire) {
            return Err(IdeError::invalid("process has exited"));
        }
        let stdin = entry.stdin.lock();
        let pipe = stdin.as_ref().ok_or_else(|| IdeError::invalid("stdin is closed"))?;
        pipe.write(data.as_bytes()).map_err(Into::into)
    }

    /// Closes the process's stdin (sends EOF; on a terminal, types ^D).
    pub fn close_stdin(&self, id: RunId) -> IdeResult<()> {
        let entry = self.entry(id)?;
        if entry.pty.is_some() {
            return self.write_stdin(id, "\u{4}");
        }
        if let Some(stdin) = entry.stdin.lock().as_ref() {
            stdin.finish();
        }
        Ok(())
    }

    /// Requests a graceful shutdown of the whole launch. A second Stop forces exit.
    pub fn stop(&self, id: RunId) -> IdeResult<()> {
        self.stop_with_grace(id, STOP_GRACE)
    }

    /// [`Self::stop`] with an explicit grace period for the configured stop command
    /// and, on Windows, for the console interrupt before terminating the job.
    pub fn stop_with_grace(&self, id: RunId, grace: Duration) -> IdeResult<()> {
        let entry = self.entry(id)?;
        let (already_stopping, stop_guard) = entry.begin_stop();
        if already_stopping {
            entry.stop_waiting_for_daemon_app();
        }
        if entry.process.lock().pid.is_none() {
            return Ok(());
        }
        // A run that ended by itself can leave members of its group behind: a Stop must
        // still be able to reach them.
        if entry.exited.load(Ordering::Acquire) && !current_group_alive(&entry) {
            return Ok(());
        }
        let entry = entry.clone();
        std::thread::Builder::new()
            .name(format!("openidea-run-stop-{}", id.0))
            .spawn(move || {
                if already_stopping {
                    kill_tree(&entry, true);
                    return;
                }
                let exits_within = |limit: Duration| {
                    let deadline = Instant::now() + limit;
                    while Instant::now() < deadline {
                        if !current_group_alive(&entry) {
                            return true;
                        }
                        std::thread::sleep(Duration::from_millis(50));
                    }
                    !current_group_alive(&entry)
                };
                if let Some(stop) = &entry.stop {
                    run_stop_command(stop, &entry);
                    drop(stop_guard);
                    if exits_within(grace) {
                        return;
                    }
                }
                #[cfg(windows)]
                {
                    // Read the pid on its own: a guard held through the chain would deadlock
                    // `exits_within`, which locks the pid again.
                    let pid = entry.process.lock().pid;
                    let interrupted = if entry.pty.is_some() {
                        // Typed into the terminal, ^C reaches the program as Ctrl+C.
                        entry.stdin.lock().as_ref().is_some_and(|stdin| stdin.write(b"\x03").is_ok())
                    } else {
                        pid.is_some_and(|pid| {
                            entry.job.as_ref().is_some_and(|job| crate::windows_console::interrupt(job, pid))
                        })
                    };
                    if interrupted && exits_within(grace) {
                        return;
                    }
                    if current_group_alive(&entry) {
                        kill_tree(&entry, true);
                    }
                }
                #[cfg(unix)]
                {
                    // Looked up while the client still runs: the daemon ends the application with it.
                    let client = entry.process.lock().pid;
                    if entry.stop.is_none()
                        && let (Some(token), Some(client)) = (entry.run_token(), client)
                    {
                        let jvm = ide_jvm_attach::DaemonJvm::find(token, client);
                        *entry.daemon_app.jvm.lock() =
                            jvm.filter(|_| !entry.daemon_app.shares_token.load(Ordering::Acquire));
                    }
                    kill_tree(&entry, false);
                }
                // On Unix a first Stop only asks the process tree to exit, as IDEA does: it waits for
                // the shutdown to finish (a Spring Boot app can take seconds) and a second Stop
                // is what kills. Killing on a timer here cut shutdown logs off with SIGKILL.
                #[cfg(unix)]
                while current_group_alive(&entry) {
                    std::thread::sleep(Duration::from_millis(50));
                }
            })
            .map_err(|e| IdeError::internal(format!("failed to start stop thread: {e}")))?;
        Ok(())
    }

    /// The launched process's pid while it runs; `None` for an unknown or exited run, whose pid
    /// the system may already have given to something else.
    pub fn pid(&self, id: RunId) -> Option<u32> {
        let entry = self.entry(id).ok()?;
        if entry.exited.load(Ordering::Acquire) {
            return None;
        }
        entry.process.lock().pid
    }

    /// Processes owned by the current run, including after a build hands off to its program.
    pub fn ownership(&self, id: RunId) -> Option<Ownership> {
        let root = self.pid(id)?;
        #[cfg(windows)]
        if let Some(job) = &self.entry(id).ok()?.job {
            let (members, partial) = job.process_ids();
            return Some(Ownership::Job { root, members, partial });
        }
        #[cfg(unix)]
        return Some(Ownership::Tree { root });
        #[cfg(not(unix))]
        Some(Ownership::Root { root })
    }

    /// Read the PID and launch together, including after a build hands off to its program.
    pub fn measured(&self, id: RunId) -> Option<(u32, Arc<RunLaunch>)> {
        let entry = self.entry(id).ok()?;
        let process = entry.process.lock();
        if entry.exited.load(Ordering::Acquire) {
            return None;
        }
        Some((process.pid?, Arc::clone(&process.launch)))
    }

    /// Returns `None` while running, or the exit code once output has drained.
    pub fn exit_code(&self, id: RunId) -> IdeResult<Option<Option<i32>>> {
        let entry = self.entry(id)?;
        if !entry.exited.load(Ordering::Acquire) {
            return Ok(None);
        }
        Ok(Some(*entry.code.lock()))
    }

    pub fn list(&self) -> Vec<RunInfo> {
        self.runs.lock().values().map(|e| e.info()).collect()
    }

    /// The runs started for the project at `root` (that root exactly) that have not exited.
    pub fn running_in(&self, root: &Path) -> Vec<RunInfo> {
        let runs = self.runs.lock();
        let live = runs.values().filter(|e| e.project_root == root && !e.exited.load(Ordering::Acquire));
        live.map(|e| e.info()).collect()
    }

    pub fn has_live_runs(&self) -> bool {
        self.runs.lock().values().any(|entry| !entry.exited.load(Ordering::Acquire) || current_group_alive(entry))
    }

    /// Rebinds `id`'s output stream to `on_output`, returning its buffered console chunks
    /// and configuration without dropping or duplicating output.
    pub fn reattach(
        &self,
        id: RunId,
        sink: SharedSink,
        on_output: Box<dyn Fn(OutputChunk) + Send + Sync>,
    ) -> IdeResult<RunAttach> {
        let entry = self.entry(id)?;
        entry.client.replace_sink(sink);
        let buffered = {
            let out = entry.output.lock();
            let chunks: Vec<OutputChunk> = out.buffered.iter().cloned().collect();
            entry.client.replace_output(Arc::from(on_output));
            chunks
        };
        Ok(RunAttach { info: entry.info(), config: entry.config.clone(), buffered })
    }

    /// Drops live client output callbacks when a remote window disconnects, keeping
    /// running processes, their processing chain and console ring buffers alive.
    pub fn detach_output(&self) {
        let entries: Vec<Arc<Entry>> = self.runs.lock().values().cloned().collect();
        for entry in entries {
            entry.client.detach_output();
        }
    }

    /// Collects every running process tree for `root` and marks it stopping so the actual
    /// termination can run on a background thread without blocking the UI thread or racing
    /// processes started later.
    pub fn detach_project_kills(&self, root: &Path) -> DetachedProcessKills {
        let mut targets = Vec::new();
        for entry in self.runs.lock().values().filter(|e| e.project_root == root) {
            entry.stop_waiting_for_daemon_app();
            if !entry.exited.load(Ordering::Acquire) && entry.process.lock().pid.is_some() {
                entry.stopping.store(true, Ordering::Release);
                targets.push(entry.clone());
            }
        }
        DetachedProcessKills(targets)
    }

    /// Kills every running process tree at once (shutting down).
    pub fn kill_project(&self, root: &Path) {
        self.detach_project_kills(root).kill();
    }

    pub fn kill_all(&self) {
        for entry in self.runs.lock().values() {
            entry.stopping.store(true, Ordering::Release);
            entry.stop_waiting_for_daemon_app();
            if !entry.exited.load(Ordering::Acquire) && entry.process.lock().pid.is_some() {
                kill_tree(entry, true);
            }
        }
    }

    /// Honor external service stop actions (for example `docker compose down`) before
    /// forcing run processes to exit.
    pub async fn shutdown(&self) {
        let entries: Vec<_> = self.runs.lock().values().cloned().collect();
        let mut stops = tokio::task::JoinSet::new();
        for entry in entries {
            entry.stop_waiting_for_daemon_app();
            if entry.process.lock().pid.is_none() {
                continue;
            }
            if entry.exited.load(Ordering::Acquire) && !current_group_alive(&entry) {
                continue;
            }
            stops.spawn_blocking(move || {
                let (already_stopping, stop_guard) = entry.begin_stop();
                if !already_stopping && let Some(stop) = &entry.stop {
                    run_stop_command(stop, &entry);
                }
                drop(stop_guard);
                if current_group_alive(&entry) {
                    kill_tree(&entry, true);
                }
            });
        }
        while let Some(result) = stops.join_next().await {
            if let Err(e) = result {
                tracing::warn!("could not stop a run during shutdown: {e}");
            }
        }
    }
}

/// Running process trees snapshotted from [`ProcessManager`] to be killed off the caller's thread.
pub struct DetachedProcessKills(Vec<Arc<Entry>>);

impl DetachedProcessKills {
    pub fn kill(self) {
        for entry in self.0 {
            if !entry.exited.load(Ordering::Acquire) {
                kill_tree(&entry, true);
            }
        }
    }
}

impl Drop for ProcessManager {
    fn drop(&mut self) {
        self.kill_all();
    }
}

/// The environment a configuration's process gets on top of the inherited one: `.env`
/// files, then the configured variables (later wins).
fn run_followup(
    root: &Path,
    config: &RunConfig,
    cwd: &Path,
    entry: &Entry,
    tx: &SyncSender<Msg>,
    elevation_password: Option<&ide_core::elevated::ElevationPassword>,
) -> std::io::Result<Exit> {
    if entry.stopping.load(Ordering::Acquire) {
        return Err(std::io::Error::other("run stopped after build"));
    }
    let inv = invocation(config, cwd);
    let env = launch_env(root, config).map_err(|e| std::io::Error::other(e.to_string()))?;
    if config.extras.elevated {
        entry.emit_output(OutputChunk::System { text: format!("{}\n", inv.display) });
        let proc = Arc::new(
            spawn_elevated(root, &inv, cwd, &env, config.extras.stdin_file.as_deref(), elevation_password)
                .map_err(std::io::Error::other)?,
        );
        let mut process = entry.process.lock();
        if entry.stopping.load(Ordering::Acquire) {
            drop(process);
            proc.kill();
            return Err(std::io::Error::other("run stopped after build"));
        }
        *entry.elevated.lock() = Some(proc.clone());
        *process =
            RunningProcess::new(Some(proc.pid()), pick_launch(&inv, config, cwd, root, &|key| env.var(cwd, key)));
        let redirected = config.extras.stdin_file.is_some();
        let stdin = if redirected {
            Ok(None)
        } else {
            input_writer(
                entry.id,
                Box::new(proc.stdin()),
                #[cfg(unix)]
                || Ok(()),
            )
            .map(Some)
        };
        let stdin = match stdin {
            Ok(stdin) => stdin,
            Err(e) => {
                proc.kill();
                *entry.elevated.lock() = None;
                return Err(e);
            }
        };
        *entry.stdin.lock() = stdin;
        drop(process);
        let readers = (|| -> std::io::Result<()> {
            if let Some(out) = proc.stdout() {
                spawn_reader(
                    entry.id,
                    Stream::Stdout,
                    out,
                    tx.clone(),
                    #[cfg(unix)]
                    None,
                )?;
            }
            if let Some(err) = proc.stderr() {
                spawn_reader(
                    entry.id,
                    Stream::Stderr,
                    err,
                    tx.clone(),
                    #[cfg(unix)]
                    None,
                )?;
            }
            Ok(())
        })();
        if let Err(e) = readers {
            proc.kill();
            *entry.elevated.lock() = None;
            return Err(e);
        }
        let code = proc.wait_code();
        return Ok(Exit::Code(code));
    }
    let mut cmd = Command::new(&inv.program);
    cmd.args(&inv.args).current_dir(cwd).stdout(Stdio::piped()).stderr(Stdio::piped());
    match config.extras.stdin_file.as_deref() {
        Some(file) => {
            cmd.stdin(std::fs::File::open(resolve_cwd(root, Some(Path::new(file))))?);
        }
        None => {
            cmd.stdin(Stdio::piped());
        }
    }
    apply_env(&mut cmd, &env);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
        deliver_interrupt(&mut cmd);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(ide_core::process::CREATE_NO_WINDOW);
    }
    entry.emit_output(OutputChunk::System { text: format!("{}\n", inv.display) });
    let mut child = cmd.spawn()?;
    let mut process = entry.process.lock();
    if entry.stopping.load(Ordering::Acquire) {
        drop(process);
        let _ = child.kill();
        let _ = child.wait();
        return Err(std::io::Error::other("run stopped after build"));
    }
    // The follow-up run continues the same launch: it joins the run's job, so a Stop
    // reaches its tree too.
    #[cfg(windows)]
    if let Some(job) = entry.job.as_ref() {
        job.assign_pid(child.id());
    }
    *process = RunningProcess::new(Some(child.id()), pick_launch(&inv, config, cwd, root, &|key| env.var(cwd, key)));
    *entry.stdin.lock() = (|| -> std::io::Result<_> {
        Ok(match child.stdin.take() {
            Some(pipe) => {
                #[cfg(unix)]
                let wait_writable = {
                    use std::os::fd::AsRawFd;
                    ide_core::input::nonblocking(pipe.as_raw_fd())?
                };
                Some(input_writer(
                    entry.id,
                    Box::new(pipe),
                    #[cfg(unix)]
                    wait_writable,
                )?)
            }
            None => None,
        })
    })()
    .inspect_err(|_| {
        let _ = child.kill();
        let _ = child.wait();
    })?;
    drop(process);
    let readers = (|| {
        if let Some(out) = child.stdout.take() {
            spawn_reader(
                entry.id,
                Stream::Stdout,
                out,
                tx.clone(),
                #[cfg(unix)]
                None,
            )?;
        }
        if let Some(err) = child.stderr.take() {
            spawn_reader(
                entry.id,
                Stream::Stderr,
                err,
                tx.clone(),
                #[cfg(unix)]
                None,
            )?;
        }
        Ok::<_, std::io::Error>(())
    })();
    if let Err(e) = readers {
        let _ = child.kill();
        let _ = child.wait();
        return Err(e);
    }
    Ok(Exit::Pipes(child.wait()))
}

pub(crate) fn configure_environment(command: &mut Command, root: &Path, config: &RunConfig) -> IdeResult<()> {
    let env = launch_env(root, config)?;
    apply_env(command, &env);
    #[cfg(windows)]
    if !env.clear {
        ide_core::process::prepare_tool(command, None);
    }
    Ok(())
}

fn launch_env(root: &Path, config: &RunConfig) -> IdeResult<LaunchEnv> {
    let extras = &config.extras;
    let mut vars = if extras.env_files.is_empty() {
        BTreeMap::new()
    } else {
        let base: BTreeMap<String, String> =
            if extras.include_system_env { crate::system_env_in(root) } else { BTreeMap::new() };
        let paths: Vec<PathBuf> = extras.env_files.iter().map(|f| resolve_cwd(root, Some(Path::new(f)))).collect();
        crate::envfile::load_for_launch(&paths, &base)
            .map_err(|e| IdeError::not_found(format!("cannot read .env file: {e}")))?
    };
    if crate::is_python_kind(&config.kind) {
        for (key, value) in crate::PYTHON_ENV {
            vars.entry(key.into()).or_insert_with(|| value.into());
        }
    }
    vars.extend(config.env.iter().map(|(k, v)| (crate::envfile::path_key(k).to_owned(), v.clone())));
    let mut env = LaunchEnv { clear: !extras.include_system_env, vars, no_auto_proxy: false };
    // `npm.cmd` is found on the login-shell and Windows user PATH, then started by its
    // full path. The script it runs (`node …`) only sees this process's PATH, which
    // does not include that directory, so `node` is not recognized.
    let cwd = resolve_cwd(root, config.cwd.as_deref());
    if !env.clear && !env.vars.keys().any(|k| k.eq_ignore_ascii_case("PATH")) {
        let path = crate::wrap::search_path_in(config, &cwd);
        if let Some(text) = path.to_str().filter(|s| !s.is_empty()) {
            env.vars.insert("PATH".into(), text.to_owned());
        }
    }
    let command = config.command.trim();
    let program = if is_shell_line(config, &cwd) { ide_core::output_encoding::first_word(command) } else { command };
    env.no_auto_proxy = ide_core::process::is_container_cli(program);
    let var = |key: &str| match env.vars.get(key) {
        Some(value) => Some(value.into()),
        None if env.clear => None,
        None => ide_core::process::host_var_os_in(&cwd, key),
    };
    if let Some(home) = env.vars.get("JAVA_HOME")
        && let Some(java) = ide_core::version_managers::shim_java_version(program, OsStr::new(home), &cwd, &var)
    {
        env.vars.insert(ide_core::version_managers::MISE_JAVA_VERSION.into(), java);
    }
    Ok(env)
}

/// What a run in the project at `root` inherits with "Include system environment variables"
/// on: this process's variables, the login shell's ones it lacks and the project's own.
pub(crate) fn inherited_env(root: &Path) -> BTreeMap<String, String> {
    let mut vars = crate::system_env_in(root);
    vars.extend(
        ide_core::process::shell_env_in(root).filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?))),
    );
    vars
}

/// The variables a run adds to the ones it inherits.
pub(crate) fn configured_env(root: &Path, config: &RunConfig) -> IdeResult<BTreeMap<String, String>> {
    Ok(launch_env(root, config)?.vars)
}

pub(crate) fn resolved_env(root: &Path, config: &RunConfig) -> IdeResult<BTreeMap<String, String>> {
    Ok(resolve_env(root, launch_env(root, config)?))
}

/// [`resolved_env`] for expanding a configuration's text, which is kept.
pub(crate) fn expansion_env(root: &Path, config: &RunConfig) -> IdeResult<BTreeMap<String, String>> {
    Ok(resolve_env(root, LaunchEnv { no_auto_proxy: true, ..launch_env(root, config)? }))
}

fn resolve_env(root: &Path, env: LaunchEnv) -> BTreeMap<String, String> {
    let mut vars = if env.clear {
        BTreeMap::new()
    } else {
        let shell: Vec<_> = ide_core::process::shell_env_in(root).collect();
        let mut vars = crate::strings(ide_core::process::launch_vars_in(root, env.names()));
        vars.extend(crate::strings(shell.into_iter()));
        vars
    };
    if cfg!(windows) && env.vars.contains_key("PATH") {
        vars.retain(|key, _| !key.eq_ignore_ascii_case("PATH"));
    }
    vars.extend(env.vars);
    vars
}

fn apply_env(cmd: &mut Command, env: &LaunchEnv) {
    if env.clear {
        cmd.env_clear();
    } else {
        // `host_env` picks the project's environment from the working directory, set by now.
        let shell: Vec<_> = match cmd.get_current_dir() {
            Some(dir) => ide_core::process::shell_env_in(dir).collect(),
            None => ide_core::process::shell_env().collect(),
        };
        ide_core::process::host_env_with(cmd, env.names()).envs(shell);
    }
    cmd.envs(&env.vars);
    #[cfg(windows)]
    ide_core::process::prepare_windows_run_path(cmd, !env.clear);
}

fn same_env_key(a: &str, b: &str) -> bool {
    if cfg!(windows) { a.eq_ignore_ascii_case(b) } else { a == b }
}

fn insert_env_var(vars: &mut BTreeMap<String, String>, key: String, value: String) {
    if cfg!(windows) {
        vars.retain(|k, _| !k.eq_ignore_ascii_case(&key));
    }
    vars.insert(key, value);
}

/// The complete environment an elevated child gets: the helper's own environment is
/// replaced, so the inherited part must be spelled out here.
fn elevated_env(cwd: &Path, env: &LaunchEnv) -> Vec<(String, String)> {
    let mut vars: BTreeMap<String, String> = BTreeMap::new();
    if !env.clear {
        let shell: Vec<_> = ide_core::process::shell_env_in(cwd).collect();
        for (key, value) in ide_core::process::launch_vars_in(cwd, env.names()) {
            if ide_core::process::is_spawnable_env_pair(&key, &value)
                && let (Ok(key), Ok(value)) = (key.into_string(), value.into_string())
            {
                insert_env_var(&mut vars, key, value);
            }
        }
        for (key, value) in shell {
            if ide_core::process::is_spawnable_env_pair(&key, &value)
                && let (Ok(key), Ok(value)) = (key.into_string(), value.into_string())
                && !vars.keys().any(|k| same_env_key(k, &key))
            {
                vars.insert(key, value);
            }
        }
    }
    for (key, value) in &env.vars {
        insert_env_var(&mut vars, key.clone(), value.clone());
    }
    #[cfg(windows)]
    if let Some(key) = vars.keys().find(|k| same_env_key(k, "PATH")).cloned()
        && let Some(path) = vars.get(&key).and_then(|p| ide_core::process::windows_run_path(OsStr::new(p)))
        && let Some(path) = path.to_str()
    {
        insert_env_var(&mut vars, key, path.to_owned());
    }
    vars.into_iter().collect()
}

fn spawn_elevated(
    root: &Path,
    inv: &Invocation,
    cwd: &Path,
    env: &LaunchEnv,
    stdin_file: Option<&str>,
    elevation_password: Option<&ide_core::elevated::ElevationPassword>,
) -> IdeResult<ide_core::elevated::ElevatedProcess> {
    let stdin_file = match stdin_file {
        Some(file) => {
            let path = resolve_cwd(root, Some(Path::new(file)));
            std::fs::File::open(&path)
                .map_err(|e| IdeError::not_found(format!("cannot redirect input from {}: {e}", path.display())))?;
            Some(path.to_string_lossy().into_owned())
        }
        None => None,
    };
    let request = ide_core::elevated::LaunchRequest {
        program: inv.program.to_string_lossy().into_owned(),
        args: inv.args.clone(),
        cwd: Some(cwd.to_string_lossy().into_owned()),
        env: elevated_env(cwd, env),
        clear_env: true,
        raw_args: inv.raw_args,
        stdin_file,
        tcp_target: None,
    };
    let exe = std::env::current_exe()
        .map_err(|e| IdeError::internal(format!("cannot locate the elevation helper executable: {e}")))?;
    ide_core::elevated::ElevatedProcess::spawn_with_password(&exe, request, elevation_password)
}

/// Runs `stop` and waits for it (bounded), echoing it and any error output to the console.
fn run_stop_command(stop: &StopCommand, entry: &Entry) {
    let (inv, display) = match &stop.kind {
        StopKind::Shell(line) => (shell_invocation(line, cfg!(windows), std::env::var("COMSPEC").ok()), line.clone()),
        StopKind::Direct(direct) => {
            let program = match &direct.verify {
                Some(verify) => match verify() {
                    Ok(pinned) => pinned,
                    Err(reason) => {
                        entry.emit_output(OutputChunk::Stderr { text: format!("Stop command refused: {reason}\n") });
                        return;
                    }
                },
                None => direct.program.clone(),
            };
            (
                Invocation {
                    program,
                    args: direct.args.clone(),
                    raw_args: false,
                    shell: false,
                    display: direct.display.clone(),
                },
                direct.display.clone(),
            )
        }
    };
    entry.emit_output(OutputChunk::System { text: format!("{display}\n") });
    let mut cmd = Command::new(&inv.program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(ide_core::process::CREATE_NO_WINDOW);
    }
    ide_core::process::own_group(&mut cmd);
    if inv.raw_args {
        add_raw_args(&mut cmd, &inv.args);
    } else {
        cmd.args(&inv.args);
    }
    cmd.current_dir(&stop.cwd).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped());
    apply_env(&mut cmd, &stop.env);
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            entry.emit_output(OutputChunk::Stderr { text: format!("Cannot run the stop command: {e}\n") });
            return;
        }
    };
    let stderr = child.stderr.take().map(|mut pipe| {
        let (send, receive) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = pipe.read_to_end(&mut buf);
            let _ = send.send(String::from_utf8_lossy(&buf).into_owned());
        });
        receive
    });
    let deadline = Instant::now() + STOP_COMMAND_TIMEOUT;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(50)),
            _ => {
                ide_core::process::kill_tree(&mut child);
                let _ = child.wait();
                break None;
            }
        }
    };
    if !status.is_some_and(|s| s.success()) {
        let err = stderr.and_then(|r| r.recv_timeout(Duration::from_millis(100)).ok()).unwrap_or_default();
        let detail = status.map_or_else(|| "timed out".to_string(), |s| s.to_string());
        tracing::warn!("run stop command failed: {detail}");
        entry.emit_output(OutputChunk::Stderr { text: format!("Stop command failed ({detail})\n{err}") });
    }
}

fn pty_size(cols: u16, rows: u16) -> PtySize {
    PtySize {
        cols: if cols == 0 { DEFAULT_PTY.0 } else { cols },
        rows: if rows == 0 { DEFAULT_PTY.1 } else { rows },
        pixel_width: 0,
        pixel_height: 0,
    }
}

fn current_group_alive(entry: &Entry) -> bool {
    match entry.process.lock().pid {
        Some(pid) => group_alive(pid, entry),
        None => false,
    }
}

#[cfg(unix)]
fn group_alive(pid: u32, entry: &Entry) -> bool {
    if let Some(elevated) = entry.elevated.lock().as_ref() {
        return elevated.try_exit_code().is_none();
    }
    // Signal 0 probes the group; it fails with ESRCH once every member is gone.
    unsafe { libc::kill(-(pid as libc::pid_t), 0) == 0 }
}

#[cfg(windows)]
fn group_alive(_pid: u32, entry: &Entry) -> bool {
    if let Some(elevated) = entry.elevated.lock().as_ref() {
        return elevated.try_exit_code().is_none();
    }
    // The job sees what an exited launcher left behind; without one (the assignment
    // failed), a run is over when the launcher itself is.
    match entry.job.as_ref() {
        Some(job) => job.is_running(),
        None => !entry.exited.load(Ordering::Acquire),
    }
}

#[cfg(not(any(unix, windows)))]
fn group_alive(_pid: u32, entry: &Entry) -> bool {
    !entry.exited.load(Ordering::Acquire)
}

#[cfg(unix)]
fn unix_kill(pid: libc::pid_t, sig: libc::c_int) -> libc::c_int {
    #[cfg(test)]
    tests::record_kill(pid, sig);
    // SAFETY: plain syscall; a stale pid yields ESRCH rather than affecting this process.
    unsafe { libc::kill(pid, sig) }
}

/// Lets the SIGINT of a first Stop reach the program although the IDE was started with it ignored
/// (in the background of a script, say): programs inherit that, and a JVM leaves it so.
#[cfg(unix)]
fn deliver_interrupt(cmd: &mut Command) {
    use std::os::unix::process::CommandExt;
    let mut current = std::mem::MaybeUninit::<libc::sigaction>::uninit();
    // SAFETY: a null new action only reads the current one into `current`.
    let ignored = unsafe {
        libc::sigaction(libc::SIGINT, std::ptr::null(), current.as_mut_ptr()) == 0
            && current.assume_init().sa_sigaction == libc::SIG_IGN
    };
    if ignored {
        // SAFETY: `signal` is async-signal-safe.
        unsafe {
            cmd.pre_exec(|| {
                libc::signal(libc::SIGINT, libc::SIG_DFL);
                Ok(())
            });
        }
    }
}

#[cfg(unix)]
fn kill_tree(entry: &Entry, force: bool) {
    if let Some(elevated) = entry.elevated.lock().as_ref() {
        if force {
            elevated.kill();
        } else {
            elevated.terminate();
        }
        return;
    }
    let sig = if force { libc::SIGKILL } else { libc::SIGINT };
    // Hold the pid lock so `run_followup` cannot swap in a new leader between the
    // read and the signal. Only the process group is signaled: once it is gone the
    // bare pid may already belong to another process. `process_group(0)` makes the
    // child a group leader before exec, so a live unreaped leader still has a group.
    let process = entry.process.lock();
    let Some(pid) = process.pid else { return };
    let pid = pid as libc::pid_t;
    if pid <= 0 {
        return;
    }
    unix_kill(-pid, sig);
}

#[cfg(windows)]
fn add_raw_args(cmd: &mut Command, args: &[String]) {
    use std::os::windows::process::CommandExt;
    for a in args {
        cmd.raw_arg(a);
    }
}

#[cfg(not(windows))]
fn add_raw_args(cmd: &mut Command, args: &[String]) {
    cmd.args(args);
}

#[cfg(windows)]
fn kill_tree(entry: &Entry, _force: bool) {
    use std::os::windows::process::CommandExt;
    if let Some(elevated) = entry.elevated.lock().as_ref() {
        elevated.kill();
        return;
    }
    // The job ends the whole launch kernel-side, members included that the launcher
    // started after any snapshot would have been taken.
    if entry.job.as_ref().is_some_and(|job| job.terminate()) {
        return;
    }
    // Without a job the tree can only be found from the tracked root's pid.
    let Some(pid) = entry.process.lock().pid else { return };
    let _ = Command::new("taskkill")
        .args(["/T", "/F", "/PID", &pid.to_string()])
        .creation_flags(ide_core::process::CREATE_NO_WINDOW)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

/// Reads `pipe` into `tx` until EOF. It waits in `send` while the pump is a full queue behind
/// (the process then waits on its pipe). The pump dropping its receiver fails the `send`
/// and ends the reader, so no reader stays blocked once the pump is gone.
fn spawn_reader(
    id: RunId,
    stream: Stream,
    mut pipe: impl Read + Send + 'static,
    tx: SyncSender<Msg>,
    #[cfg(unix)] mut wait_readable: Option<Box<dyn FnMut() -> std::io::Result<()> + Send>>,
) -> std::io::Result<()> {
    let label = if stream == Stream::Stdout { "out" } else { "err" };
    std::thread::Builder::new().name(format!("openidea-run-{label}-{}", id.0)).spawn(move || {
        let mut buf = vec![0u8; READ_BUF];
        loop {
            match pipe.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if tx.send(Msg::Data(stream, buf[..n].to_vec())).is_err() {
                        break;
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    #[cfg(unix)]
                    if let Some(wait) = &mut wait_readable {
                        if let Err(e) = wait()
                            && e.kind() != std::io::ErrorKind::Interrupted
                        {
                            tracing::warn!(%id, "run read: {e}");
                            break;
                        }
                        continue;
                    }
                    std::thread::sleep(BATCH_INTERVAL);
                }
                #[cfg(unix)]
                Err(e) if e.raw_os_error() == Some(libc::EIO) => break,
                Err(e) => {
                    tracing::warn!(%id, "run read: {e}");
                    break;
                }
            }
        }
    })?;
    Ok(())
}

fn chunk(stream: Stream, text: String) -> OutputChunk {
    match stream {
        Stream::Stdout => OutputChunk::Stdout { text },
        Stream::Stderr => OutputChunk::Stderr { text },
    }
}

/// Appends what `decode` writes to `pending`, through the notice filter when there is one.
fn emit(
    decode: impl FnOnce(&mut String),
    notice: &mut Option<ide_core::output_encoding::NoticeFilter>,
    decoded: &mut String,
    pending: &mut String,
) {
    match notice {
        Some(filter) => {
            decode(decoded);
            filter.filter(decoded, pending);
            decoded.clear();
        }
        None => decode(pending),
    }
}

/// Merges both streams in arrival order, batching consecutive output of the same stream.
/// `decoders` decode stdout and stderr.
fn spawn_pump(
    rx: mpsc::Receiver<Msg>,
    entry: Arc<Entry>,
    decoders: [OutputDecoder; 2],
    notice: Option<String>,
) -> std::io::Result<()> {
    std::thread::Builder::new().name(format!("openidea-run-pump-{}", entry.id.0)).spawn(move || {
        let [mut out_dec, mut err_dec] = decoders;
        // "Picked up JAVA_TOOL_OPTIONS: …" from every JVM given the console encoding, on
        // either stream (`spring-boot:run` copies its fork's stderr to Maven's stdout).
        let filter = || notice.clone().map(ide_core::output_encoding::NoticeFilter::new);
        let (mut out_notice, mut err_notice) = (filter(), filter());
        let mut decoded = String::new();
        let mut pending = String::new();
        let mut pending_stream = Stream::Stdout;
        let mut batch_started: Option<Instant> = None;
        // Since when a decoder holds part of a line back to tell its encoding.
        let mut held_since: Option<Instant> = None;
        let mut status: Option<Exit> = None;
        let mut drain_deadline: Option<Instant> = None;

        let flush = |pending: &mut String, stream: Stream, started: &mut Option<Instant>| {
            if !pending.is_empty() {
                entry.emit_output(chunk(stream, std::mem::take(pending)));
            }
            *started = None;
        };

        loop {
            let now = Instant::now();
            if drain_deadline.is_some_and(|d| now >= d) {
                break;
            }
            let wait = [
                batch_started.map(|t| (t + batch_interval()).saturating_duration_since(now)),
                held_since.map(|t| (t + batch_interval()).saturating_duration_since(now)),
                drain_deadline.map(|t| t.saturating_duration_since(now)),
            ]
            .into_iter()
            .flatten()
            .min()
            .unwrap_or(Duration::from_secs(3600));
            match rx.recv_timeout(wait) {
                Ok(Msg::Data(stream, bytes)) => {
                    if stream != pending_stream {
                        flush(&mut pending, pending_stream, &mut batch_started);
                        pending_stream = stream;
                    }
                    let (dec, notice) = match stream {
                        Stream::Stdout => (&mut out_dec, &mut out_notice),
                        Stream::Stderr => (&mut err_dec, &mut err_notice),
                    };
                    emit(|out| dec.decode_into(&bytes, out), notice, &mut decoded, &mut pending);
                    held_since = if out_dec.holds() || err_dec.holds() { held_since.or(Some(now)) } else { None };
                    if !pending.is_empty() && batch_started.is_none() {
                        batch_started = Some(Instant::now());
                    }
                    if pending.len() >= BATCH_BYTES {
                        flush(&mut pending, pending_stream, &mut batch_started);
                    }
                }
                Ok(Msg::Exited(s)) => {
                    status = Some(s);
                    drain_deadline = Some(Instant::now() + EXIT_DRAIN);
                }
                Err(RecvTimeoutError::Timeout) => {
                    if drain_deadline.is_some_and(|d| Instant::now() >= d) {
                        break;
                    }
                    // Nothing more came: show a held prompt.
                    if held_since.is_some_and(|t| t.elapsed() >= batch_interval()) {
                        held_since = None;
                        for (stream, dec, notice) in [
                            (Stream::Stdout, &mut out_dec, &mut out_notice),
                            (Stream::Stderr, &mut err_dec, &mut err_notice),
                        ] {
                            if dec.holds() {
                                if stream != pending_stream {
                                    flush(&mut pending, pending_stream, &mut batch_started);
                                    pending_stream = stream;
                                }
                                emit(|out| dec.release(out), notice, &mut decoded, &mut pending);
                            }
                        }
                        if !pending.is_empty() && batch_started.is_none() {
                            batch_started = Some(Instant::now());
                        }
                    }
                    if batch_started.is_some_and(|t| t.elapsed() >= batch_interval()) {
                        flush(&mut pending, pending_stream, &mut batch_started);
                    }
                }
                Err(RecvTimeoutError::Disconnected) => break,
            }
        }
        flush(&mut pending, pending_stream, &mut batch_started);
        for (stream, dec, notice) in
            [(Stream::Stdout, &mut out_dec, &mut out_notice), (Stream::Stderr, &mut err_dec, &mut err_notice)]
        {
            let mut rest = dec.finish();
            if let Some(filter) = notice {
                let tail = std::mem::take(&mut rest);
                filter.filter(&tail, &mut rest);
                rest.push_str(&filter.finish());
            }
            if !rest.is_empty() {
                entry.emit_output(chunk(stream, rest));
            }
        }

        let (code, message) = describe_exit(status);
        entry.emit_output(OutputChunk::System { text: format!("\n{message}\n") });
        entry.stdin.lock().take();
        if let Some(pty) = &entry.pty {
            pty.lock().take();
        }
        // A stopped run is over when the whole process group (Unix) or the whole job
        // (Windows) is gone, not when the child we spawned exits: a shell or `mvn` can
        // end while the application it started keeps its port, and reporting "finished"
        // then would let Run start into an occupied port. A second Stop kills the group
        // or the job, which ends this wait.
        #[cfg(unix)]
        {
            if entry.stopping.load(Ordering::Acquire) {
                while current_group_alive(&entry) {
                    std::thread::sleep(Duration::from_millis(50));
                }
                if entry.waits_for_daemon_app() {
                    // The group is gone, so its id may go to another process while this waits.
                    entry.process.lock().pid = None;
                    while entry.waits_for_daemon_app() {
                        std::thread::sleep(Duration::from_millis(50));
                    }
                }
            }
        }
        // Without a job the exited flag is the only probe, and it always reads "alive"
        // here: this thread is the one that sets it.
        #[cfg(windows)]
        if entry.stopping.load(Ordering::Acquire) && entry.job.is_some() {
            while group_alive(0, &entry) {
                std::thread::sleep(Duration::from_millis(50));
            }
        }
        // A separate stop command (e.g. compose down) can outlive the launch group.
        // Release the lock while waiting so a second Stop can still force the group down.
        let mut done = entry.stop_done.lock();
        if let Some(rx) = done.take() {
            drop(done);
            let _ = rx.recv();
            done = entry.stop_done.lock();
        }
        *entry.code.lock() = code;
        entry.exited.store(true, Ordering::Release);
        drop(done);
        tracing::debug!(id = %entry.id, ?code, "run exited");
        let target_sink = entry.sink.lock().clone();
        target_sink.emit(IdeEvent::RunExited { run: entry.id, code });
    })?;
    Ok(())
}

#[cfg(unix)]
fn signal_name(sig: i32) -> &'static str {
    match sig {
        libc::SIGHUP => "SIGHUP",
        libc::SIGINT => "SIGINT",
        libc::SIGQUIT => "SIGQUIT",
        libc::SIGILL => "SIGILL",
        libc::SIGTRAP => "SIGTRAP",
        libc::SIGABRT => "SIGABRT",
        libc::SIGBUS => "SIGBUS",
        libc::SIGFPE => "SIGFPE",
        libc::SIGKILL => "SIGKILL",
        libc::SIGUSR1 => "SIGUSR1",
        libc::SIGSEGV => "SIGSEGV",
        libc::SIGUSR2 => "SIGUSR2",
        libc::SIGPIPE => "SIGPIPE",
        libc::SIGALRM => "SIGALRM",
        libc::SIGTERM => "SIGTERM",
        _ => "signal",
    }
}

/// IDEA wording: `Process finished with exit code 130 (interrupted by signal 2:SIGINT)`.
fn describe_exit(status: Option<Exit>) -> (Option<i32>, String) {
    match status {
        Some(Exit::Pipes(Ok(s))) => {
            if let Some(code) = s.code() {
                return (Some(code), format!("Process finished with exit code {code}"));
            }
            #[cfg(unix)]
            {
                use std::os::unix::process::ExitStatusExt;
                if let Some(sig) = s.signal() {
                    return signalled(sig);
                }
            }
            (None, "Process finished".to_owned())
        }
        Some(Exit::Pty(Ok(s))) => match s.signal() {
            None => {
                let code = s.exit_code() as i32;
                (Some(code), format!("Process finished with exit code {code}"))
            }
            Some(name) => match signal_number(name) {
                Some(sig) => signalled(sig),
                None => (None, format!("Process finished ({name})")),
            },
        },
        Some(Exit::Code(code)) => (Some(code), format!("Process finished with exit code {code}")),
        Some(Exit::Pipes(Err(e)) | Exit::Pty(Err(e))) => {
            (None, format!("Process finished with unknown exit status: {e}"))
        }
        None => (None, "Process finished".to_owned()),
    }
}

#[cfg(unix)]
fn signalled(sig: i32) -> (Option<i32>, String) {
    let code = 128 + sig;
    (Some(code), format!("Process finished with exit code {code} (interrupted by signal {sig}:{})", signal_name(sig)))
}

#[cfg(not(unix))]
fn signalled(sig: i32) -> (Option<i32>, String) {
    (Some(128 + sig), format!("Process finished with exit code {}", 128 + sig))
}

/// The number of a signal from the `strsignal` description portable-pty reports.
#[cfg(unix)]
fn signal_number(description: &str) -> Option<i32> {
    (1..32).find(|&sig| {
        // SAFETY: `strsignal` returns a pointer to a NUL-terminated C string that stays
        // valid until the next call on this thread; it is copied before that.
        let name = unsafe { libc::strsignal(sig) };
        !name.is_null() && unsafe { std::ffi::CStr::from_ptr(name) }.to_string_lossy() == description
    })
}

#[cfg(not(unix))]
fn signal_number(_description: &str) -> Option<i32> {
    None
}

fn input_writer(
    id: RunId,
    writer: Box<dyn std::io::Write + Send>,
    #[cfg(unix)] wait_writable: impl FnMut() -> std::io::Result<()> + Send + 'static,
) -> std::io::Result<ide_core::input::InputWriter> {
    ide_core::input::InputWriter::new(
        format!("openidea-run-input-{}", id.0),
        writer,
        #[cfg(unix)]
        wait_writable,
        move |e| {
            tracing::warn!(%id, "run input: {e}");
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    #[cfg(unix)]
    static KILL_TRACE: Mutex<Vec<(libc::pid_t, libc::c_int)>> = Mutex::new(Vec::new());
    #[cfg(unix)]
    static KILL_TRACE_LOCK: Mutex<()> = Mutex::new(());

    #[cfg(unix)]
    pub(super) fn record_kill(pid: libc::pid_t, sig: libc::c_int) {
        KILL_TRACE.lock().push((pid, sig));
    }

    #[cfg(unix)]
    fn take_kill_trace() -> Vec<(libc::pid_t, libc::c_int)> {
        std::mem::take(&mut *KILL_TRACE.lock())
    }

    #[test]
    fn ownership_follows_the_go_build_then_run_swap() {
        let pm = ProcessManager::new();
        let entry = test_entry(Some(7));
        pm.register(entry.clone());
        let build = pm.ownership(entry.id);
        entry.process.lock().pid = Some(8);
        let run = pm.ownership(entry.id);
        entry.exited.store(true, Ordering::Release);
        #[cfg(unix)]
        let expected = |root| Ownership::Tree { root };
        #[cfg(not(unix))]
        let expected = |root| Ownership::Root { root };
        assert_eq!(build, Some(expected(7)));
        assert_eq!(run, Some(expected(8)));
    }

    #[test]
    fn ownership_is_none_after_exit() {
        let pm = ProcessManager::new();
        let entry = test_entry(Some(7));
        entry.exited.store(true, Ordering::Release);
        pm.register(entry.clone());
        assert_eq!(pm.ownership(entry.id), None);
        assert_eq!(pm.ownership(RunId::next()), None);
    }

    #[cfg(unix)]
    #[test]
    fn ownership_of_a_shell_line_lists_both_children() {
        let _guard = KILL_TRACE_LOCK.lock();
        let dir = tempfile::tempdir().unwrap();
        let config = crate::import::config("test", "shell", "sleep 30 & sleep 30; wait".into(), vec![], None);
        let pm = ProcessManager::new();
        let info = pm.start(dir.path(), &config, &StartOptions::default(), Arc::new(|_| {}), Box::new(|_| {})).unwrap();
        let root = info.pid.unwrap();
        let owner = pm.ownership(info.id).unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let table = ide_workspace::memory::ProcessTable::snapshot();
            let children = table.children(root);
            if children.len() == 2 {
                assert_eq!(table.owned_tree(&owner), [root, children[0], children[1]]);
                break;
            }
            assert!(Instant::now() < deadline, "shell children: {children:?}");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    #[cfg(windows)]
    #[test]
    fn an_elevated_run_owns_its_root_alone() {
        let pm = ProcessManager::new();
        let entry = test_entry(Some(7));
        assert!(entry.job.is_none());
        pm.register(entry.clone());
        let owner = pm.ownership(entry.id);
        entry.exited.store(true, Ordering::Release);
        assert_eq!(owner, Some(Ownership::Root { root: 7 }));
    }

    #[test]
    fn measured_follows_the_go_build_then_run_swap() {
        let pm = ProcessManager::new();
        let entry = test_entry(Some(7));
        pm.register(entry.clone());
        let launch = |command: &str| {
            let config = crate::import::config("test", "go", command.into(), vec![], None);
            RunLaunch::for_config(&config, Path::new("."))
        };
        *entry.process.lock() = RunningProcess::new(Some(7), launch("go"));
        let (pid, build) = pm.measured(entry.id).unwrap();
        assert_eq!(pid, 7);
        *entry.process.lock() = RunningProcess::new(Some(8), launch("app"));
        let (pid, run) = pm.measured(entry.id).unwrap();
        assert_eq!(pid, 8);
        assert!(!Arc::ptr_eq(&build, &run));
        assert_eq!(pm.pid(entry.id), Some(pid));
    }

    #[test]
    fn measured_is_none_after_exit() {
        let pm = ProcessManager::new();
        let entry = test_entry(Some(7));
        pm.register(entry.clone());
        assert!(pm.measured(entry.id).is_some());
        entry.exited.store(true, Ordering::Release);
        assert!(pm.measured(entry.id).is_none());
        assert!(pm.measured(RunId::next()).is_none());
    }

    #[test]
    fn a_shell_line_records_its_first_word() {
        use crate::launchers::{LaunchedTarget, ProcessView, launched_target};
        use ide_workspace::memory::{ProcEntry, ProcessTable};
        let config = crate::import::config("test", "shell", "cargo run".into(), vec![], None);
        let root = Path::new("/work");
        let launch = RunLaunch::for_config(&config, root);
        let table = ProcessTable::from_entries([ProcEntry { pid: 7, ppid: 1, name: "sh".into() }]);
        let view = ProcessView::new(&table, &|_| Some("/bin/sh".into()));
        assert_eq!(launched_target(&view, 7, &launch, &mut Default::default()), LaunchedTarget::Pending);
    }

    fn test_entry(pid: Option<u32>) -> Arc<Entry> {
        Arc::new(Entry {
            project_root: PathBuf::from("."),
            test_reports: None,
            id: RunId::next(),
            config: bare_config(BTreeMap::new()),
            config_id: "t".into(),
            name: "t".into(),
            process: Mutex::new(RunningProcess::new(
                pid,
                RunLaunch::for_config(&bare_config(BTreeMap::new()), Path::new(".")),
            )),
            stdin: Mutex::new(None),
            pty: None,
            elevated: Mutex::new(None),
            #[cfg(windows)]
            job: None,
            stop: None,
            output: Mutex::new(RunOutputState::new(Arc::new(|_| {}))),
            sink: Mutex::new(Arc::new(|_| {})),
            client: RunClient::new(Arc::new(|_| {}), |_| {}),
            exited: AtomicBool::new(false),
            code: Mutex::new(None),
            stopping: AtomicBool::new(false),
            stop_done: Mutex::new(None),
            #[cfg(unix)]
            daemon_app: DaemonApp::default(),
        })
    }

    #[cfg(unix)]
    fn spawn_group_leader(program: &str, args: &[&str]) -> std::process::Child {
        use std::os::unix::process::CommandExt;
        let mut cmd = Command::new(program);
        cmd.args(args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        cmd.process_group(0);
        cmd.spawn().expect(program)
    }

    #[test]
    fn executable_profile_host_is_not_a_shell_line_even_if_the_file_disappears() {
        let dir = tempfile::tempdir().unwrap();
        let host = dir.path().join("Host App.exe");
        let command = host.to_string_lossy().into_owned();
        let mut config = RunConfig {
            id: "profile".into(),
            name: "Profile".into(),
            kind: "dotnet".into(),
            command: command.clone(),
            args: Vec::new(),
            cwd: None,
            env: BTreeMap::new(),
            detected: true,
            is_test: false,
            debug_adapter: Some("netcoredbg".into()),
            allow_parallel: false,
            extras: Default::default(),
        };
        config.extras.params.insert("profileExecutable".into(), command);
        let invocation = invocation(&config, dir.path());
        assert_eq!(invocation.program, host);
        assert!(!invocation.shell);
    }

    #[cfg(unix)]
    #[test]
    fn scripts_without_the_execute_bit_run_through_sh() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("gradlew");
        std::fs::write(&script, "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o644)).unwrap();
        let inv = || Invocation {
            program: script.clone(),
            args: vec!["build".into()],
            raw_args: false,
            shell: false,
            display: "./gradlew build".into(),
        };
        let mut plain = inv();
        sh_for_unexecutable(&mut plain);
        assert_eq!(plain.program, PathBuf::from("/bin/sh"));
        assert_eq!(plain.args, [script.to_string_lossy().as_ref(), "build"]);
        assert_eq!(plain.display, "./gradlew build");
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        let mut executable = inv();
        sh_for_unexecutable(&mut executable);
        assert_eq!(executable.program, script);
        // Not a `#!` script (a binary that lost its mode): left to fail as it is.
        std::fs::write(&script, b"\x7fELF").unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o644)).unwrap();
        let mut binary = inv();
        sh_for_unexecutable(&mut binary);
        assert_eq!(binary.program, script);
    }

    fn bare_config(env: BTreeMap<String, String>) -> RunConfig {
        RunConfig {
            id: "c".into(),
            name: "c".into(),
            kind: "npm".into(),
            command: "npm".into(),
            args: vec!["run".into(), "start".into()],
            cwd: None,
            env,
            detected: true,
            is_test: false,
            debug_adapter: None,
            allow_parallel: false,
            extras: Default::default(),
        }
    }

    #[test]
    fn quote_leaves_plain_windows_paths_unquoted() {
        let win_python = r"C:\project\.venv\Scripts\python.exe";
        assert_eq!(quote_for(win_python, true), win_python);
        assert_eq!(quote_for(win_python, false), format!("'{win_python}'"));
        assert_eq!(quote_for(r"C:\Program Files\Python\python.exe", true), r#""C:\Program Files\Python\python.exe""#);
        assert_eq!(quote_for("a|b", true), r#""a|b""#);
        assert_eq!(quote_for("", true), r#""""#);
    }

    #[test]
    fn external_password_is_not_echoed() {
        let mut config = bare_config(BTreeMap::new());
        config.kind = "external".into();
        config.extras.params.insert("sensitiveArguments".into(), "true".into());
        config.args = vec!["private-value".into()];
        let inv = invocation(&config, Path::new("."));
        assert_eq!(inv.display, config.name);
    }

    #[test]
    fn a_run_inherits_the_path_used_to_resolve_its_program() {
        let dir = tempfile::tempdir().unwrap();
        let config = bare_config(BTreeMap::new());
        let env = launch_env(dir.path(), &config).unwrap();
        let path = env.vars.get("PATH").expect("child PATH");
        let search = crate::wrap::search_path_in(&config, dir.path());
        assert_eq!(path, search.to_str().unwrap());
    }

    #[test]
    fn an_explicit_path_override_is_kept() {
        let dir = tempfile::tempdir().unwrap();
        let config = bare_config(BTreeMap::from([("Path".into(), r"C:\tools".into())]));
        let env = launch_env(dir.path(), &config).unwrap();
        assert_eq!(env.vars.get(crate::envfile::path_key("Path")).map(String::as_str), Some(r"C:\tools"));
        assert_eq!(env.vars.keys().filter(|k| k.eq_ignore_ascii_case("PATH")).count(), 1);
    }

    #[cfg(windows)]
    #[test]
    fn conda_uses_one_windows_path_for_lookup_and_the_child() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let custom = root.join("tools");
        let prefix = root.join("envs").join("chosen");
        let python = prefix.join("python.exe");
        std::fs::create_dir(&custom).unwrap();
        std::fs::write(custom.join("uv.exe"), "").unwrap();
        std::fs::write(root.join(".env"), "PATH=old-tools\nPath=new-tools\nREAD_BACK=${path}\n").unwrap();
        let mut config = bare_config(BTreeMap::from([("Path".into(), custom.to_string_lossy().into_owned())]));
        config.kind = "pytest".into();
        config.command = "uv.exe".into();
        config.args = vec!["run".into(), "pytest".into()];
        config.extras.env_files = vec![".env".into()];
        config.extras.include_system_env = false;

        let mut env = launch_env(root, &config).unwrap();
        assert_eq!(env.vars["READ_BACK"], "new-tools");
        crate::python_path::activate_conda(&mut env.vars, &prefix, false, |_| false).unwrap();
        let search = OsStr::new(&env.vars["PATH"]);
        let paths: Vec<_> = std::env::split_paths(search).collect();
        assert!(paths.contains(&prefix.join("Library").join("bin")));
        assert_eq!(paths.first(), Some(&prefix));
        assert_eq!(paths.last(), Some(&custom));
        assert!(!paths.iter().any(|p| p == Path::new("old-tools") || p == Path::new("new-tools")));

        let wrapper = invocation_in(&config, root, Some(search), Some(&python));
        assert_eq!(wrapper.program, custom.join("uv.exe"));
        assert_eq!(wrapper.args, ["run", "pytest"]);
        let mut command = Command::new(wrapper.program);
        apply_env(&mut command, &env);
        let path: Vec<_> = command.get_envs().filter(|(key, _)| key.eq_ignore_ascii_case("PATH")).collect();
        assert_eq!(path, [(OsStr::new("PATH"), Some(search))]);

        config.command = "PyTest.EXE".into();
        config.args = vec!["tests".into()];
        let pytest = invocation_in(&config, root, Some(search), Some(&python));
        assert_eq!(pytest.program, python);
        assert_eq!(pytest.args, ["-m", "pytest", "tests"]);
    }

    #[test]
    fn shell_lines_use_cmd_verbatim_on_windows() {
        let line = r#"(if not exist "C:\T\openidea-run" mkdir "C:\T\openidea-run") && "C:\Program Files\rustc.exe" -o "C:\T\openidea-run\hi.exe" hi.rs"#;
        let inv = shell_invocation(line, true, Some(r"C:\Windows\system32\cmd.exe".into()));
        assert_eq!(inv.program, PathBuf::from(r"C:\Windows\system32\cmd.exe"));
        assert_eq!(inv.args, ["/D", "/S", "/C", &format!("\"{line}\"")]);
        assert!(inv.raw_args);
        assert_eq!(inv.display, line);
        assert_eq!(shell_invocation("dir", true, None).program, PathBuf::from("cmd.exe"));
        assert_eq!(shell_invocation("dir", true, Some(String::new())).program, PathBuf::from("cmd.exe"));

        let unix = shell_invocation("mkdir -p /tmp/x && cc -o /tmp/x/a a.c", false, None);
        assert_eq!(unix.program, PathBuf::from("/bin/sh"));
        assert_eq!(unix.args, ["-c", "mkdir -p /tmp/x && cc -o /tmp/x/a a.c"]);
        assert!(!unix.raw_args);
    }

    #[test]
    fn resolves_bare_names_through_pathext_on_windows() {
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::write(bin.join("kotlinc.bat"), "@echo off\n").unwrap();
        let cwd = dir.path();
        let path = std::env::join_paths([&bin]).unwrap().to_string_lossy().into_owned();
        // Windows environment keys are case-insensitive (`Path`).
        let config = |env: BTreeMap<String, String>| RunConfig {
            id: "c".into(),
            name: "c".into(),
            kind: "maven".into(),
            command: String::new(),
            args: Vec::new(),
            cwd: None,
            env,
            detected: false,
            is_test: false,
            debug_adapter: None,
            allow_parallel: false,
            extras: Default::default(),
        };
        let config = config(BTreeMap::from([("Path".to_owned(), path)]));
        assert_eq!(resolve_program("kotlinc", cwd, &config, true), bin.join("kotlinc.bat"));
        // An activated Conda environment still wins when the working directory contains a Python.
        for dir in [cwd, bin.as_path()] {
            std::fs::write(dir.join("python.exe"), "").unwrap();
        }
        let activated = std::env::join_paths([&bin]).unwrap();
        assert_eq!(resolve_program("python.exe", cwd, &config, true), cwd.join("python.exe"));
        assert_eq!(resolve_program_in("python.exe", cwd, &config, true, Some(&activated)), bin.join("python.exe"));
        assert_eq!(resolve_program_in("python", cwd, &config, true, Some(&activated)), bin.join("python.exe"));
        // Project wrappers win over an identically named launcher on PATH on Windows only.
        for name in ["gradlew.bat", "mvnw.cmd"] {
            std::fs::write(cwd.join(name), "@echo off\n").unwrap();
            std::fs::write(bin.join(name), "@echo off\n").unwrap();
            assert_eq!(resolve_program(name, cwd, &config, true), cwd.join(name));
            assert_eq!(resolve_program(name, cwd, &config, false), bin.join(name));
            let bare = name.split('.').next().unwrap();
            assert_eq!(resolve_program(bare, cwd, &config, true), cwd.join(name));
            assert_eq!(resolve_program(bare, cwd, &config, false), PathBuf::from(bare));
            std::fs::remove_file(cwd.join(name)).unwrap();
            std::fs::create_dir(cwd.join(name)).unwrap();
            assert_eq!(resolve_program(name, cwd, &config, true), bin.join(name));
            assert_eq!(resolve_program(bare, cwd, &config, true), bin.join(name));
        }
        // An extensionless file is not runnable on Windows: only PATHEXT candidates count,
        // and directories are ignored.
        std::fs::write(cwd.join("local-tool"), "tool").unwrap();
        std::fs::write(cwd.join("local-tool.exe"), "tool").unwrap();
        assert_eq!(resolve_program("local-tool", cwd, &config, true), cwd.join("local-tool.exe"));
        assert_eq!(resolve_program("local-tool", cwd, &config, false), PathBuf::from("local-tool"));
        std::fs::remove_file(cwd.join("local-tool")).unwrap();
        assert_eq!(resolve_program("local-tool", cwd, &config, true), cwd.join("local-tool.exe"));
        std::fs::remove_file(cwd.join("local-tool.exe")).unwrap();
        std::fs::create_dir(cwd.join("local-tool")).unwrap();
        std::fs::create_dir(cwd.join("local-tool.exe")).unwrap();
        assert_eq!(resolve_program("local-tool", cwd, &config, true), PathBuf::from("local-tool"));
        // Not found: left to the OS (`command not found` at spawn).
        assert_eq!(resolve_program("nope", cwd, &config, true), PathBuf::from("nope"));
        // Unix: extensionless names only (`kotlinc.bat` does not match `kotlinc`).
        assert_eq!(resolve_program("kotlinc", cwd, &config, false), PathBuf::from("kotlinc"));
        // Relative paths resolve against the run directory on every platform.
        assert_eq!(resolve_program("./gradlew", cwd, &config, true), cwd.join("./gradlew"));
        assert_eq!(resolve_program(".venv/bin/python", cwd, &config, false), cwd.join(".venv/bin/python"));
    }

    /// A pipe stand-in that counts the bytes taken from it.
    #[cfg(unix)]
    struct Counted<R> {
        inner: R,
        taken: Arc<AtomicUsize>,
    }

    #[cfg(unix)]
    impl<R: Read> Read for Counted<R> {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            let n = self.inner.read(buf)?;
            self.taken.fetch_add(n, Ordering::SeqCst);
            Ok(n)
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_slow_pump_holds_a_flooding_process_back_instead_of_queueing_its_output() {
        const LINES: usize = 2_000_000;
        // (Not `seq`: macOS prints large numbers in exponent form.)
        let mut child = Command::new("awk")
            .arg(format!("BEGIN{{for(i=1;i<={LINES};i++)print i}}"))
            .stdout(Stdio::piped())
            .spawn()
            .expect("awk");
        let taken = Arc::new(AtomicUsize::new(0));
        let pipe = Counted { inner: child.stdout.take().unwrap(), taken: taken.clone() };
        let (tx, rx) = output_queue();
        spawn_reader(RunId::next(), Stream::Stdout, pipe, tx, None).unwrap();
        let (mut received, mut peak, mut all) = (0usize, 0usize, Vec::new());
        loop {
            match rx.recv_timeout(Duration::from_secs(60)) {
                Ok(Msg::Data(stream, bytes)) => {
                    assert!(stream == Stream::Stdout);
                    // Read from the pipe but not yet handled: the queue, plus the chunk the
                    // reader holds while it waits for room, plus the one just received.
                    peak = peak.max(taken.load(Ordering::SeqCst) - received);
                    received += bytes.len();
                    all.extend_from_slice(&bytes);
                    // A console that cannot keep up with the process.
                    std::thread::sleep(Duration::from_millis(1));
                }
                Ok(Msg::Exited(_)) => unreachable!("only the waiter sends the exit"),
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
                Err(mpsc::RecvTimeoutError::Timeout) => panic!("the reader stalled"),
            }
        }
        assert!(child.wait().unwrap().success());
        let bound = (OUTPUT_QUEUE_CHUNKS + 2) * READ_BUF;
        assert!(peak <= bound, "{peak} bytes queued ahead of the pump, more than {bound}");
        let expected: String = (1..=LINES).map(|n| format!("{n}\n")).collect();
        assert!(all == expected.as_bytes(), "the output arrived incomplete or out of order");
    }

    /// Endless output (cut at a size an unbounded queue could still hold in a test) that
    /// reports when it is dropped, which is when the reader thread owning it ends.
    struct Endless {
        served: Arc<AtomicUsize>,
        gone: mpsc::Sender<()>,
    }

    impl Read for Endless {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            if self.served.load(Ordering::SeqCst) >= 8 * OUTPUT_QUEUE_CHUNKS {
                return Ok(0);
            }
            self.served.fetch_add(1, Ordering::SeqCst);
            buf.fill(b'x');
            Ok(buf.len())
        }
    }

    impl Drop for Endless {
        fn drop(&mut self) {
            let _ = self.gone.send(());
        }
    }

    #[test]
    fn a_reader_blocked_on_a_full_queue_ends_when_the_pump_is_gone() {
        let served = Arc::new(AtomicUsize::new(0));
        let (gone_tx, gone) = mpsc::channel();
        let (tx, rx) = output_queue();
        spawn_reader(
            RunId::next(),
            Stream::Stdout,
            Endless { served: served.clone(), gone: gone_tx },
            tx,
            #[cfg(unix)]
            None,
        )
        .unwrap();
        // A pump that takes nothing: the queue fills and the reader holds one more chunk.
        let deadline = Instant::now() + Duration::from_secs(30);
        while served.load(Ordering::SeqCst) < OUTPUT_QUEUE_CHUNKS + 1 {
            assert!(Instant::now() < deadline, "the reader never filled the queue");
            std::thread::sleep(Duration::from_millis(1));
        }
        // Time for a reader that does not wait to run ahead.
        std::thread::sleep(Duration::from_millis(100));
        assert_eq!(served.load(Ordering::SeqCst), OUTPUT_QUEUE_CHUNKS + 1, "the reader ran past the full queue");
        assert!(gone.try_recv().is_err(), "the reader ended while its pump was still there");
        drop(rx);
        gone.recv_timeout(Duration::from_secs(30)).expect("the reader stayed blocked after the pump was gone");
    }

    fn successful_child_status() -> std::process::ExitStatus {
        if cfg!(windows) {
            std::process::Command::new("cmd").args(["/C", "exit", "0"]).status().expect("exit 0")
        } else {
            std::process::Command::new("true").status().expect("true")
        }
    }

    /// A descendant that keeps filling the queue after exit must not hold the run past
    /// [`EXIT_DRAIN`]. Mirrors `sh -c '(yes) & exit 0'` when the writer outlives the shell.
    #[test]
    fn drain_deadline_finishes_the_pump_while_output_keeps_arriving() {
        use ide_core::{IdeEvent, SharedSink};
        use std::sync::atomic::AtomicBool;
        use std::sync::mpsc;

        let (events_tx, events_rx) = mpsc::channel();
        let sink: SharedSink = Arc::new(move |e: IdeEvent| {
            let _ = events_tx.send(e);
        });
        let id = RunId::next();
        let dir = tempfile::tempdir().unwrap();
        let entry = Arc::new(Entry {
            project_root: dir.path().to_path_buf(),
            test_reports: None,
            id,
            config: bare_config(BTreeMap::new()),
            config_id: "t".into(),
            name: "t".into(),
            process: Mutex::new(RunningProcess::new(
                None,
                RunLaunch::for_config(&bare_config(BTreeMap::new()), dir.path()),
            )),
            stdin: Mutex::new(None),
            pty: None,
            elevated: Mutex::new(None),
            #[cfg(windows)]
            job: None,
            stop: None,
            output: Mutex::new(RunOutputState::new(Arc::new(|_| {}))),
            sink: Mutex::new(sink.clone()),
            client: RunClient::new(sink, |_| {}),
            exited: AtomicBool::new(false),
            code: Mutex::new(None),
            stopping: AtomicBool::new(false),
            stop_done: Mutex::new(None),
            #[cfg(unix)]
            daemon_app: DaemonApp::default(),
        });
        // Use a deeper queue than production so Exited can sit ahead of a flood of output.
        let (tx, rx) = mpsc::sync_channel(10_000);
        let chunk = vec![b'y'; READ_BUF];
        std::thread::spawn(move || {
            for _ in 0..5_000 {
                tx.send(Msg::Data(Stream::Stdout, chunk.clone())).expect("data");
            }
            let status = successful_child_status();
            tx.send(Msg::Exited(Exit::Pipes(Ok(status)))).expect("exited");
            loop {
                let _ = tx.send(Msg::Data(Stream::Stdout, chunk.clone()));
            }
        });
        spawn_pump(rx, entry.clone(), [OutputDecoder::for_pipes(None), OutputDecoder::for_pipes(None)], None).unwrap();
        // Without the deadline the pump never finishes. The bound leaves room for working through
        // the output queued ahead of Exited (80 MB), which takes seconds on a slow CI runner.
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            match events_rx.recv_timeout(left) {
                Ok(IdeEvent::RunExited { run, code }) if run == id => {
                    assert_eq!(code, Some(0));
                    return;
                }
                Ok(_) => {}
                Err(mpsc::RecvTimeoutError::Timeout) => panic!("RunExited did not arrive within 30s"),
                Err(mpsc::RecvTimeoutError::Disconnected) => panic!("event channel disconnected"),
            }
        }
    }

    /// After the leader is reaped the process group is gone. A kill must not fall back
    /// to the bare pid: that id may already belong to another process.
    #[cfg(unix)]
    #[test]
    fn kill_tree_does_not_signal_a_pid_after_its_group_is_gone() {
        let mut child = spawn_group_leader("true", &[]);
        let pid = child.id();
        child.wait().expect("reap group leader");
        let entry = test_entry(Some(pid));
        let _trace_guard = KILL_TRACE_LOCK.lock();
        let _ = take_kill_trace();
        kill_tree(&entry, true);
        let trace = take_kill_trace();
        let bare: Vec<_> = trace.iter().copied().filter(|(target, _)| *target == pid as libc::pid_t).collect();
        assert!(bare.is_empty(), "kill_tree signaled pid {pid} after its process group was gone: {trace:?}");
        assert!(
            trace.iter().any(|(target, sig)| *target == -(pid as libc::pid_t) && *sig == libc::SIGKILL),
            "kill_tree should still probe the process group: {trace:?}"
        );
    }

    /// `run_followup` replaces the build pid. A kill that still uses the reaped id
    /// misses the live follow-up and may hit a reused pid.
    #[cfg(unix)]
    #[test]
    fn kill_tree_uses_the_pid_run_followup_stored() {
        let mut first = spawn_group_leader("true", &[]);
        let stale = first.id();
        first.wait().expect("reap build");
        let mut live = spawn_group_leader("sleep", &["30"]);
        let current = live.id();
        let entry = test_entry(Some(stale));
        entry.process.lock().pid = Some(current);
        let _trace_guard = KILL_TRACE_LOCK.lock();
        let _ = take_kill_trace();
        kill_tree(&entry, true);
        let trace = take_kill_trace();
        let _ = live.kill();
        let _ = live.wait();
        let signaled_stale = trace.iter().any(|(target, _)| target.abs() == stale as libc::pid_t);
        let signaled_current = trace.iter().any(|(target, _)| *target == -(current as libc::pid_t));
        assert!(!signaled_stale, "kill_tree signaled the reaped build pid {stale}: {trace:?}");
        assert!(signaled_current, "kill_tree did not signal the follow-up pid {current}: {trace:?}");
    }

    /// mise's shims set the `JAVA_HOME` of the Java they select, not the one they are given.
    #[test]
    fn maven_and_gradle_give_the_jdk_of_the_configuration_to_mise() {
        let dir = tempfile::tempdir().unwrap();
        let jdk = dir.path().join("jdk17");
        std::fs::create_dir_all(jdk.join("bin")).unwrap();
        std::fs::write(jdk.join("bin").join(if cfg!(windows) { "java.exe" } else { "java" }), "").unwrap();
        ide_core::project_env::set(
            dir.path(),
            vec![("MISE_DATA_DIR".into(), Some("mise".into())), ("MISE_JAVA_VERSION".into(), None)],
        );
        let selected = |command: &str, args: &[&str], env: &[(&str, &str)]| {
            let mut config = bare_config(env.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect());
            config.command = command.into();
            config.args = args.iter().map(|a| (*a).to_owned()).collect();
            launch_env(dir.path(), &config).unwrap().vars.remove("MISE_JAVA_VERSION")
        };
        let home = jdk.to_string_lossy();
        let java_home = [("JAVA_HOME", &*home)];
        assert_eq!(selected("mvn", &["-version"], &java_home), None, "without mise");
        std::fs::create_dir(dir.path().join("mise")).unwrap();
        let chosen = Some(format!("path:{}", if cfg!(windows) { home.replace('\\', "/") } else { home.to_string() }));
        assert_eq!(selected("mvn", &["-version"], &java_home), chosen);
        assert_eq!(selected("gradle", &["build"], &java_home), chosen);
        assert_eq!(selected("mvn -version", &[], &java_home), chosen, "one shell line");
        assert_eq!(selected("\"mvn\" -version", &[], &java_home), chosen, "a quoted program");
        assert_eq!(selected("mvn", &["-version"], &[("JAVA_HOME", "jdk17")]), chosen, "relative to the project");
        // Nothing changes for another tool, without a JDK, or for a folder that is none.
        assert_eq!(selected("java", &["-version"], &java_home), None);
        assert_eq!(selected("mvn-report", &["-version"], &java_home), None);
        assert_eq!(selected("mvn", &["-version"], &[]), None);
        assert_eq!(selected("mvn", &["-version"], &[("JAVA_HOME", "jdk17/bin")]), None);
        let own = [("JAVA_HOME", &*home), ("MISE_JAVA_VERSION", "21")];
        assert_eq!(selected("mvn", &["-version"], &own).as_deref(), Some("21"), "the user's own choice stays");
        ide_core::project_env::set(dir.path(), Vec::new());
    }
}
