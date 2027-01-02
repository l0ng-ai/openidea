//! Claude Code driven natively: `claude -p` in stream-json mode, the protocol the Claude
//! Agent SDK speaks to it, behind an in-process ACP endpoint.
//!
//! Each ACP session runs its own `claude` process, whose session id is the ACP one.
//! The CLI writes a session's transcript only once it has a message, so a fork or an
//! undo that has not been prompted yet is kept as a pending start (`claude/<id>.json` in this
//! user's temporary folder, `ide_core::private_temp`): loading that session, from this
//! connection or a fresh one, starts it that way.

pub(crate) mod cli;
pub(crate) mod history;
mod settings;
mod tools;
mod translate;

#[cfg(test)]
mod tests;

use cli::{Cli, Launch, OnStderr, Start};
use ide_core::CancellationToken;
use ide_jsonrpc::{Handler, Peer, RpcError, codes};
use parking_lot::Mutex;
use serde_json::{Value, json};
use settings::Settings;
use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, OnceLock, Weak};
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, oneshot};
use translate::{Translator, Update};

use crate::provider::ProviderSpec;
use crate::security;
use crate::{AgentSubagentType, SESSION_STATE_UPDATE, SUBAGENT_TYPES_UPDATE};

/// How long the CLI gets to answer a control request.
const CONTROL_TIMEOUT: Duration = Duration::from_secs(60);
/// How long command and model discovery may take. Claude Code loads its plugins, hooks and
/// settings before it answers `initialize`, which takes well over five seconds on some setups.
const DISCOVER_TIMEOUT: Duration = if cfg!(test) { Duration::from_secs(15) } else { Duration::from_secs(60) };
/// A stop that arrives this long before its prompt (the two race) still stops it.
const EARLY_CANCEL: Duration = Duration::from_secs(2);

/// Texts with which Claude Code reports a spent usage limit (the Agent SDK's
/// `USAGE_LIMIT_ERROR_PREFIXES`).
const USAGE_LIMIT_PREFIXES: &[&str] = &[
    "You've hit your",
    "You've reached your",
    "You're out of usage credits",
    "Your org is out of usage",
    "Your seat type doesn't include",
    "Your usage allocation has been disabled",
    "Your group's usage limit is set to $0",
    "You're out of extra usage",
];

pub(crate) fn connect(
    spec: &ProviderSpec,
    cwd: &Path,
    client: Arc<dyn Handler>,
    on_stderr: Box<dyn Fn(String) + Send + Sync>,
) -> std::io::Result<Peer> {
    let config = Config {
        program: spec.executable().to_owned(),
        args: spec.args.clone(),
        env: spec.env.clone(),
        config_dir: cli::config_dir(&spec.env),
        pending_dir: ide_core::private_temp::dir("claude")?,
        cwd: cwd.to_path_buf(),
        remote: false,
    };
    let shim = Shim::new(config, Arc::new(cli::Process), Arc::from(on_stderr));
    let pid = shim.pid.clone();
    Ok(super::serve_with_pid(shim, client, pid))
}

/// [`connect`] to `claude` on another machine, started in `cwd` there by `start`.
pub(crate) fn connect_remote(
    spec: &ProviderSpec,
    cwd: &str,
    client: Arc<dyn Handler>,
    on_stderr: Box<dyn Fn(String) + Send + Sync>,
    start: cli::StartRemote,
) -> std::io::Result<Peer> {
    let config = Config {
        program: spec.executable().to_owned(),
        args: spec.args.clone(),
        env: spec.env.clone(),
        // Its transcripts are on that machine.
        config_dir: None,
        pending_dir: ide_core::private_temp::dir("claude")?,
        cwd: PathBuf::from(cwd),
        remote: true,
    };
    let shim = Shim::new(config, Arc::new(cli::Remote(start)), Arc::from(on_stderr));
    Ok(super::serve(shim, client))
}

/// What discovery found: ACP `availableCommands`, the subagents, `configOptions` for the
/// configured model, and each model's settings (effort, ultracode) by model value.
pub(crate) struct Discovered {
    pub commands: Vec<Value>,
    pub subagent_types: Vec<AgentSubagentType>,
    pub options: Value,
    pub settings: Vec<(String, Vec<Value>)>,
}

/// Discover the slash commands, the subagents and the model, mode, effort and ultracode options
/// without a prompt, ACP session, or pending session file.
pub(crate) async fn discover(spec: ProviderSpec, cwd: PathBuf) -> Result<Discovered, String> {
    tokio::time::timeout(DISCOVER_TIMEOUT, async move {
        let spec = tokio::task::spawn_blocking(move || {
            let spec = spec.resolve_for_launch(&cwd).prepare_node(&cwd)?;
            Ok::<_, ide_core::IdeError>((spec, cwd))
        });
        let (spec, cwd) = spec.await.map_err(|e| e.to_string())?.map_err(|e| e.message)?;
        let mut args = spec.args;
        args.extend(Start::New { id: uuid::Uuid::new_v4().to_string() }.args());
        // Metadata discovery must not launch project-configured MCP servers.
        args.extend(["--strict-mcp-config".into(), "--mcp-config".into(), "{\"mcpServers\":{}}".into()]);
        let mut launch = Launch { program: spec.command, args, cwd, env: spec.env };
        let mut no_bypass = false;
        let (init, mut stdin, _stop, mut reader, mut line_buf) = loop {
            let output = Arc::new(Mutex::new(VecDeque::new()));
            let on_stderr: OnStderr = {
                let output = output.clone();
                Arc::new(move |line: String| keep_output(&output, &line))
            };
            let mut io = cli::Process.launch(&launch, on_stderr.clone()).map_err(|e| e.to_string())?;
            let stop = io.kill.clone().drop_guard();
            let mut reader = BufReader::new(io.stdout);
            let mut line_buf = Vec::new();
            let init = control(
                &mut io.stdin,
                &mut reader,
                &mut line_buf,
                "commands",
                json!({ "subtype": "initialize", "perTaskStopAffordance": true }),
                Some(&on_stderr),
            )
            .await;
            match init {
                Err(_) if !no_bypass && refused_root(&output).await => {
                    no_bypass = true;
                    launch.args.retain(|a| a != cli::ALLOW_BYPASS);
                }
                init => {
                    let init = init?.ok_or("Claude Code did not initialize")?;
                    break (init, io.stdin, stop, reader, line_buf);
                }
            }
        };
        // The effort and model the user configured; without them the options show the defaults.
        let applied = tokio::time::timeout(
            Duration::from_secs(2),
            control(&mut stdin, &mut reader, &mut line_buf, "settings", json!({ "subtype": "get_settings" }), None),
        )
        .await
        .ok()
        .and_then(Result::ok)
        .flatten()
        .unwrap_or_default();
        let mut settings = Settings::from_cli(&init, &applied);
        settings.no_bypass = no_bypass;
        Ok(Discovered {
            commands: settings.commands.clone(),
            subagent_types: settings.subagent_types.clone(),
            options: settings.options(),
            settings: settings.settings_by_model(),
        })
    })
    .await
    .map_err(|_| "Claude Code command discovery timed out".to_owned())?
}

/// Sends one control request and waits for its response; `None` when the CLI answered with an error.
async fn control<R: AsyncRead + Unpin>(
    stdin: &mut (impl AsyncWriteExt + Unpin),
    reader: &mut BufReader<R>,
    line_buf: &mut Vec<u8>,
    id: &str,
    request: Value,
    log: Option<&OnStderr>,
) -> Result<Option<Value>, String> {
    let line = json!({ "type": "control_request", "request_id": id, "request": request });
    stdin.write_all(format!("{line}\n").as_bytes()).await.map_err(|e| e.to_string())?;
    stdin.flush().await.map_err(|e| e.to_string())?;
    while read_stdout_line(reader, line_buf).await {
        let Ok(msg) = serde_json::from_slice::<Value>(line_buf) else {
            if let Some(on_stderr) = log {
                emit_stdout_diagnostic(line_buf, on_stderr);
            }
            continue;
        };
        if msg["type"] == "control_response" && msg["response"]["request_id"] == id {
            let response = &msg["response"];
            return Ok((response["subtype"] == "success").then(|| response["response"].clone()));
        }
    }
    Err("Claude Code exited".into())
}

/// Arguments before the claude entry script when the program is `node`.
fn node_version_prefix(program: &str, args: &[String]) -> Vec<String> {
    if Path::new(program).file_stem().is_some_and(|stem| stem.eq_ignore_ascii_case("node")) {
        let prefix_len = args.iter().take_while(|arg| arg.starts_with('-')).count();
        args.get(..=prefix_len).map(<[String]>::to_vec).unwrap_or_default()
    } else {
        Vec::new()
    }
}

fn version_probe_env(cwd: &Path, extra: &[(String, String)]) -> Vec<(String, String)> {
    let mut env: HashMap<String, String> = ide_core::process::shell_env_in(cwd)
        .map(|(k, v)| (k.to_string_lossy().into_owned(), v.to_string_lossy().into_owned()))
        .collect();
    for (k, v) in extra {
        env.insert(k.clone(), v.clone());
    }
    let mut pairs: Vec<_> = env.into_iter().collect();
    pairs.sort();
    pairs
}

struct Config {
    pub program: String,
    /// Extra arguments (a custom agent's), before the session's own.
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
    /// Claude Code's configuration directory, where transcripts live.
    pub config_dir: Option<PathBuf>,
    /// Pending starts of sessions not written yet.
    pub pending_dir: PathBuf,
    pub cwd: PathBuf,
    /// `true` when the CLI runs on another machine ([`connect_remote`]).
    pub remote: bool,
}

pub(super) struct Shim {
    me: Weak<Shim>,
    /// Notifications arrive on a thread of their own, outside the runtime.
    rt: tokio::runtime::Handle,
    config: Config,
    cli: Arc<dyn Cli>,
    on_stderr: OnStderr,
    client: OnceLock<Peer>,
    /// Live local OS PID of the active `claude` CLI process (`0` = none / remote).
    pid: Arc<AtomicU32>,
    sessions: Mutex<HashMap<String, Arc<Session>>>,
    /// The client shows subagents as sessions (`clientCapabilities.subagents`).
    subagents: AtomicBool,
    closed: AtomicBool,
    /// Claude Code refused `--allow-dangerously-skip-permissions` (it runs as root): later
    /// processes start without it.
    no_bypass: AtomicBool,
}

struct Session {
    id: String,
    cwd: PathBuf,
    mcp_config: Option<tempfile::TempPath>,
    /// MCP servers switched off for this session (`--disallowedTools`), its own config's too.
    mcp_off: Vec<String>,
    /// The staged skills folder passed as `--add-dir` (its `.claude/skills` holds the copies).
    skills_add_dir: Option<PathBuf>,
    /// The workspace's other roots, each passed as `--add-dir`.
    additional_dirs: Vec<String>,
    /// Combined `--settings` JSON (`skillOverrides`, `autoMemoryEnabled`).
    cli_settings: Option<String>,
    /// `_meta.openidea.ephemeral`: `--no-session-persistence`, nothing saved under `~/.claude`.
    ephemeral: bool,
    shim: Weak<Shim>,
    st: Mutex<State>,
    /// Serializes (re)starting the process.
    starting: tokio::sync::Mutex<()>,
}

struct State {
    proc: Option<Arc<Proc>>,
    /// How the process starts next time.
    start: Start,
    /// `start` is saved as a pending start.
    pending: bool,
    settings: Settings,
    /// The user's choices, re-applied when the process restarts.
    chosen: Vec<(String, String)>,
    tr: Translator,
    turn: Option<Turn>,
    /// Claude is working without a client prompt to own the turn.
    autonomous: bool,
    /// A stop that came while no turn ran.
    cancel_at: Option<Instant>,
    /// When the usage limit the CLI last reported as reached resets.
    limit_resets_ms: Option<f64>,
    subscription: Option<String>,
    account: Option<String>,
    terminal_only: Vec<String>,
    titled: bool,
    /// A title is being read or generated.
    titling: bool,
    /// The CLI reports when a queued message starts (`msg_lifecycle_v1`).
    tracks_steers: bool,
    /// The CLI runs a queued message at once when asked (`interrupt_send_now_v1`).
    sends_now: bool,
}

struct Turn {
    /// The uuids of its messages: the prompt, then steers.
    uuids: Vec<String>,
    /// The uuids of the messages the CLI finished.
    finished: Vec<String>,
    /// Steers the CLI has not started yet.
    waiting: Vec<Waiting>,
    done: Option<oneshot::Sender<TurnEnd>>,
    cancelled: bool,
    failure: Option<TurnEnd>,
}

struct Waiting {
    uuid: String,
    /// The client's id for it.
    id: String,
    /// The CLI was asked to run it at once.
    now: bool,
}

impl Turn {
    /// Whether the turn is over once message `uuid` is done: every steer started (unless the
    /// turn was stopped), and the messages sent after it are done too.
    fn over_after(&self, uuid: &str) -> bool {
        let Some(i) = self.uuids.iter().position(|u| u == uuid) else { return false };
        (self.cancelled || self.waiting.is_empty()) && self.uuids[i + 1..].iter().all(|u| self.finished.contains(u))
    }
}

#[derive(Debug, Clone, PartialEq)]
enum TurnEnd {
    Stop(&'static str),
    Fail { message: String, data: Option<Value> },
}

struct Proc {
    tx: mpsc::UnboundedSender<String>,
    /// The process's last lines of output that aren't protocol messages (stderr, a crash).
    output: Arc<Mutex<VecDeque<String>>>,
    pending: Mutex<HashMap<String, oneshot::Sender<Result<Value, String>>>>,
    /// Client permission requests in flight, by the CLI's request id.
    asks: Mutex<HashMap<String, CancellationToken>>,
    kill: CancellationToken,
    stop_with_commands: Option<mpsc::Sender<oneshot::Sender<()>>>,
    pid: Option<u32>,
    shim_pid: Arc<AtomicU32>,
    next: AtomicU64,
    gone: AtomicBool,
}

/// Lines of the process's own output kept for the message when it exits.
const OUTPUT_TAIL: usize = 20;

fn keep_output(output: &Mutex<VecDeque<String>>, line: &str) {
    let mut output = output.lock();
    if output.len() == OUTPUT_TAIL {
        output.pop_front();
    }
    output.push_back(line.trim_end().to_owned());
}

/// One stdout line as raw bytes. `false` on EOF or I/O error (not on invalid UTF-8).
async fn read_stdout_line<R: AsyncRead + Unpin>(reader: &mut BufReader<R>, buf: &mut Vec<u8>) -> bool {
    buf.clear();
    match reader.read_until(b'\n', buf).await {
        Ok(0) => false,
        Ok(_) => true,
        Err(_) => false,
    }
}

fn stdout_diagnostic(line: &[u8]) -> Option<String> {
    let text = ide_jsonrpc::output::decode(ide_jsonrpc::output::trim_line_end(line));
    if text.trim().is_empty() { None } else { Some(text) }
}

fn emit_stdout_diagnostic(line: &[u8], on_stderr: &OnStderr) {
    if let Some(text) = stdout_diagnostic(line) {
        on_stderr(text);
    }
}

/// Whether the exited process said it refuses bypass mode as root. Its stderr is read apart from
/// stdout, so the line may arrive just after stdout ended.
async fn refused_root(output: &Mutex<VecDeque<String>>) -> bool {
    for _ in 0..10 {
        if cli::refuses_root(output.lock().iter()) {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    false
}

/// "Claude Code exited.", with its last lines of output when it printed any (why it stopped:
/// not signed in, a crash, a missing dependency).
fn exit_message(output: &VecDeque<String>) -> String {
    if output.is_empty() {
        "Claude Code exited.".into()
    } else {
        format!("Claude Code exited:\n{}", output.iter().map(String::as_str).collect::<Vec<_>>().join("\n"))
    }
}

type RpcResult = Result<Value, (i64, String, Option<Value>)>;

fn invalid(message: impl Into<String>) -> (i64, String, Option<Value>) {
    (codes::INVALID_PARAMS, message.into(), None)
}

fn internal(message: impl Into<String>) -> (i64, String, Option<Value>) {
    (codes::INTERNAL_ERROR, message.into(), None)
}

/// Kills a process started in [`Session::launch`] when the handshake fails before it is stored.
struct LaunchGuard {
    proc: Arc<Proc>,
    kill: CancellationToken,
    armed: bool,
}

impl LaunchGuard {
    fn new(proc: Arc<Proc>, kill: CancellationToken) -> Self {
        Self { proc, kill, armed: true }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for LaunchGuard {
    fn drop(&mut self) {
        if self.armed {
            self.kill.cancel();
            self.proc.end();
        }
    }
}

impl Proc {
    fn send(&self, msg: &Value) -> bool {
        !self.gone.load(Ordering::Acquire) && self.tx.send(msg.to_string()).is_ok()
    }

    async fn control(&self, request: Value) -> Result<Value, String> {
        let id = format!("req_{}", self.next.fetch_add(1, Ordering::Relaxed));
        let (tx, rx) = oneshot::channel();
        self.pending.lock().insert(id.clone(), tx);
        if !self.send(&json!({ "type": "control_request", "request_id": id, "request": request })) {
            self.pending.lock().remove(&id);
            return Err("Claude Code is not running".into());
        }
        match tokio::time::timeout(CONTROL_TIMEOUT, rx).await {
            Ok(Ok(r)) => r,
            Ok(Err(_)) => Err("Claude Code exited".into()),
            Err(_) => {
                self.pending.lock().remove(&id);
                Err("Claude Code did not answer".into())
            }
        }
    }

    fn end(&self) {
        self.gone.store(true, Ordering::Release);
        if let Some(pid) = self.pid {
            let _ = self.shim_pid.compare_exchange(pid, 0, Ordering::Release, Ordering::Relaxed);
        }
        for (_, tx) in self.pending.lock().drain() {
            let _ = tx.send(Err("Claude Code exited".into()));
        }
        for (_, t) in self.asks.lock().drain() {
            t.cancel();
        }
    }
}

impl Shim {
    fn new(config: Config, cli: Arc<dyn Cli>, on_stderr: OnStderr) -> Arc<Self> {
        Arc::new_cyclic(|me| Self {
            me: me.clone(),
            rt: tokio::runtime::Handle::current(),
            config,
            cli,
            on_stderr,
            client: OnceLock::new(),
            pid: Arc::new(AtomicU32::new(0)),
            sessions: Mutex::new(HashMap::new()),
            subagents: AtomicBool::new(false),
            closed: AtomicBool::new(false),
            no_bypass: AtomicBool::new(false),
        })
    }

    fn notify(&self, updates: Vec<Update>) {
        let Some(client) = self.client.get() else { return };
        for u in updates {
            let _ = client.notify("session/update", json!({ "sessionId": u.session, "update": u.update }));
        }
    }

    /// Tells the client that the CLI took (or dropped) the steer it sent as `id`.
    fn notify_steer(&self, session: &str, taken: bool, id: &str) {
        let Some(client) = self.client.get() else { return };
        let method = if taken { crate::STEER_TAKEN_NOTIFICATION } else { crate::STEER_DROPPED_NOTIFICATION };
        let _ = client.notify(method, json!({ "sessionId": session, "id": id }));
    }

    fn session(&self, params: &Value) -> Result<Arc<Session>, (i64, String, Option<Value>)> {
        let id = params.get("sessionId").and_then(Value::as_str).unwrap_or_default();
        self.sessions.lock().get(id).cloned().ok_or_else(|| invalid(format!("unknown session {id}")))
    }

    fn cwd_of(&self, params: &Value) -> PathBuf {
        let cwd = params.get("cwd").and_then(Value::as_str).map_or_else(|| self.config.cwd.clone(), PathBuf::from);
        // The CLI works in the real directory (macOS /tmp is /private/tmp): its transcripts too.
        std::fs::canonicalize(&cwd).unwrap_or(cwd)
    }

    fn pending_path(&self, id: &str) -> PathBuf {
        let name: String =
            id.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' }).collect();
        self.config.pending_dir.join(format!("{name}.json"))
    }

    fn save_pending(&self, id: &str, start: Option<&Start>) {
        let path = self.pending_path(id);
        let result = match start {
            Some(s) => create_private_dir(&self.config.pending_dir)
                .and_then(|()| std::fs::write(&path, serde_json::to_vec(&start_json(s)).unwrap_or_default())),
            None => std::fs::remove_file(&path).or_else(|e| match e.kind() {
                std::io::ErrorKind::NotFound => Ok(()),
                _ => Err(e),
            }),
        };
        if let Err(e) = result {
            tracing::warn!("claude session {id}: saving its pending start: {e}");
        }
    }

    fn load_pending(&self, id: &str) -> Option<Start> {
        let bytes = std::fs::read(self.pending_path(id)).ok()?;
        start_from_json(&serde_json::from_slice(&bytes).ok()?)
    }

    fn transcript(&self, cwd: &Path, id: &str) -> Option<PathBuf> {
        Some(history::transcript(self.config.config_dir.as_deref()?, cwd, id))
    }

    /// Whether session `id` is in the configuration directory, copied there from another one
    /// if need be (see [`history::adopt`]).
    fn adopt(&self, cwd: &Path, id: &str) -> bool {
        self.config.config_dir.as_deref().is_some_and(|dir| history::adopt(dir, cwd, id))
    }

    /// The conversation a session started with `start` begins with.
    /// `start` (a fork's) cut after the source's first `turns` turns; `None` when the
    /// transcript can't be read or has fewer turns.
    fn pin_fork(&self, cwd: &Path, start: &Start, id: &str, turns: usize) -> Option<Start> {
        let chain = match self.base_chain(cwd, start) {
            Ok(chain) => chain,
            Err(e) => {
                tracing::debug!("Claude Code fork {id}: can't read the source transcript: {e}");
                return None;
            }
        };
        let refs: Vec<&Value> = chain.iter().collect();
        Some(match (start, history::keep(&refs, turns)?) {
            (_, None) => Start::New { id: id.to_owned() },
            (Start::Fork { from, .. }, Some(at)) => Start::Fork { from: from.clone(), id: id.to_owned(), at: Some(at) },
            _ => return None,
        })
    }

    fn base_chain(&self, cwd: &Path, start: &Start) -> Result<Vec<Value>, String> {
        let (id, at) = match start {
            Start::New { .. } => return Ok(Vec::new()),
            Start::Resume { id, at } => (id, at),
            Start::Fork { from, at, .. } => (from, at),
        };
        let path = self.transcript(cwd, id).ok_or("no Claude Code configuration directory")?;
        let entries = history::read(&path).map_err(|e| format!("reading {}: {e}", path.display()))?;
        Ok(history::chain(&entries, at.as_deref()).into_iter().cloned().collect())
    }

    fn add_session(
        self: &Arc<Self>,
        id: &str,
        cwd: PathBuf,
        start: Start,
        pending: bool,
        params: &Value,
    ) -> Arc<Session> {
        let mcp_off = mcp_off(params);
        let mcp_config = mcp_config(params).and_then(|json| match write_mcp_config(&json) {
            Ok(path) => Some(path),
            Err(e) => {
                tracing::warn!("Claude Code session {id}: cannot write its MCP configuration: {e}");
                None
            }
        });
        let skills = params.pointer("/_meta/openidea/skills");
        let memory = params.pointer("/_meta/openidea/memory");
        let cli_settings = build_cli_settings(skills, memory);
        let mut tr = Translator::new(id, cwd.clone(), self.subagents.load(Ordering::Acquire));
        tr.seed_subagents(params);
        let session = Arc::new(Session {
            id: id.to_owned(),
            mcp_config,
            mcp_off,
            skills_add_dir: skills.and_then(|s| s.get("claudeAddDir")).and_then(Value::as_str).map(PathBuf::from),
            additional_dirs: additional_dirs(params),
            cli_settings,
            ephemeral: params.pointer("/_meta/openidea/ephemeral").and_then(Value::as_bool).unwrap_or(false),
            shim: Arc::downgrade(self),
            st: Mutex::new(State {
                proc: None,
                start,
                pending,
                settings: Settings::default(),
                chosen: Vec::new(),
                tr,
                turn: None,
                autonomous: false,
                cancel_at: None,
                limit_resets_ms: None,
                subscription: None,
                account: None,
                terminal_only: Vec::new(),
                titled: false,
                titling: false,
                tracks_steers: false,
                sends_now: false,
            }),
            cwd,
            starting: tokio::sync::Mutex::new(()),
        });
        if let Some(old) = self.sessions.lock().insert(id.to_owned(), session.clone()) {
            old.stop();
        }
        session
    }

    /// `claude --version`: "2.1.312 (Claude Code)" → "2.1.312". Sessions start their own
    /// processes later, so `initialize` asks the CLI directly.
    fn version(&self) -> Option<String> {
        let key = super::TextVersionCacheKey::new(
            self.config.remote,
            self.config.program.clone(),
            node_version_prefix(&self.config.program, &self.config.args),
            self.config.cwd.clone(),
            version_probe_env(&self.config.cwd, &self.config.env),
        );
        super::cached_text_version(key, || self.probe_version())
    }

    fn probe_version(&self) -> Option<String> {
        let mut cmd = std::process::Command::new(&self.config.program);
        cmd.args(node_version_prefix(&self.config.program, &self.config.args))
            .current_dir(&self.config.cwd)
            .envs(ide_core::process::shell_env_in(&self.config.cwd))
            .envs(self.config.env.iter().map(|(key, value)| (key, value)));
        ide_core::process::prepare_tool(&mut cmd, None);
        let out = super::bounded_command_output(
            ide_core::process::own_group(&mut cmd)
                .arg("--version")
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped()),
        )?;
        let text = ide_core::output_encoding::decode_tool_output(&out.stdout);
        text.split_whitespace().next().filter(|v| out.status.success() && !v.is_empty()).map(str::to_owned)
    }

    fn handle(self: &Arc<Self>, method: &str, params: Value) -> RpcResult {
        let rt = &self.rt;
        match method {
            "initialize" => {
                let subagents = params.pointer("/clientCapabilities/subagents").is_some_and(Value::is_object);
                self.subagents.store(subagents, Ordering::Release);
                Ok(json!({
                    "protocolVersion": 1,
                    "agentCapabilities": {
                        "loadSession": true,
                        "promptCapabilities": { "image": true, "embeddedContext": true },
                        "sessionCapabilities": { "fork": {}, "additionalDirectories": {} },
                        "mcpCapabilities": { "stdio": true, "http": true, "sse": true },
                        "_meta": { "openidea": { "rollback": true, "steer": true, "steerWaits": true, "backgroundTasks": true, "contextUsage": true, "documents": true } },
                    },
                    "agentInfo": { "name": "claude", "title": "Claude Code", "version": self.version() },
                    "authMethods": [],
                }))
            }
            "session/new" => {
                let id = new_uuid(false);
                let session =
                    self.add_session(&id, self.cwd_of(&params), Start::New { id: id.clone() }, false, &params);
                rt.block_on(session.ensure()).map_err(|e| self.start_error(&session, e))?;
                session.announce_commands();
                Ok(json!({ "sessionId": id, "configOptions": session.st.lock().settings.options() }))
            }
            "session/load" | "session/resume" => {
                let id = params.get("sessionId").and_then(Value::as_str).ok_or_else(|| invalid("no sessionId"))?;
                let cwd = self.cwd_of(&params);
                let (start, pending) = match self.load_pending(id) {
                    Some(s) => {
                        if let Start::Resume { id: from, .. } | Start::Fork { from, .. } = &s {
                            self.adopt(&cwd, from);
                        }
                        (s, true)
                    }
                    None if self.adopt(&cwd, id) => (Start::Resume { id: id.to_owned(), at: None }, false),
                    None => return Err(invalid(format!("no Claude Code session {id} in {}", cwd.display()))),
                };
                let chain = self.base_chain(&cwd, &start).map_err(internal)?;
                let session = self.add_session(id, cwd, start, pending, &params);
                rt.block_on(session.ensure()).map_err(|e| self.start_error(&session, e))?;
                if method == "session/load" {
                    session.replay(&chain);
                }
                session.announce_commands();
                Ok(json!({ "configOptions": session.st.lock().settings.options() }))
            }
            "session/fork" => {
                let source_id =
                    params.get("sessionId").and_then(Value::as_str).ok_or_else(|| invalid("no sessionId"))?;
                let source = self.sessions.lock().get(source_id).cloned();
                // The host names the fork's session id so the task knows it before the CLI
                // starts; only a canonical UUID is accepted.
                let requested = params.pointer("/_meta/openidea/forkSessionId").and_then(Value::as_str);
                if let Some(target) = requested
                    && !crate::canonical_uuid(target)
                {
                    return Err(invalid("A fork session id must be a canonical UUID"));
                }
                let id = requested.map_or_else(|| new_uuid(false), str::to_owned);
                if self.sessions.lock().contains_key(&id) {
                    return Err(invalid(format!("session {id} is already open")));
                }
                let cwd = source.as_ref().map_or_else(|| self.cwd_of(&params), |session| session.cwd.clone());
                let (start, settings) = match &source {
                    Some(source) => {
                        let st = source.st.lock();
                        let start = match &st.start {
                            Start::New { .. } if !st.pending && st.titled_or_prompted() => {
                                Start::Fork { from: source.id.clone(), id: id.clone(), at: None }
                            }
                            Start::New { .. } => Start::New { id: id.clone() },
                            Start::Resume { id: from, at } | Start::Fork { from, at, .. } if st.pending => {
                                Start::Fork { from: from.clone(), id: id.clone(), at: at.clone() }
                            }
                            _ => Start::Fork { from: source.id.clone(), id: id.clone(), at: None },
                        };
                        (start, st.settings.clone())
                    }
                    // A recorded session is not open in this connection: the CLI forks it
                    // from its transcript on disk when the task's first prompt starts it.
                    None => (Start::Fork { from: source_id.to_owned(), id: id.clone(), at: None }, Settings::default()),
                };
                // Pinned now: the source may go on (or be running a turn) before the fork starts.
                let wanted = params.pointer("/_meta/openidea/forkTurns").and_then(Value::as_u64);
                let mut kept = None;
                let start = match wanted {
                    Some(turns) => match self.pin_fork(&cwd, &start, &id, turns as usize) {
                        Some(pinned) => {
                            kept = Some(turns);
                            pinned
                        }
                        None => start,
                    },
                    None => start,
                };
                self.save_pending(&id, Some(&start));
                let session = self.add_session(&id, cwd, start, true, &params);
                session.st.lock().settings = settings;
                let options = session.st.lock().settings.options();
                let mut reply = json!({ "sessionId": id, "configOptions": options });
                if let Some(turns) = kept {
                    reply["_meta"] = json!({ "openidea": { "forkTurns": turns } });
                }
                Ok(reply)
            }
            "session/set_config_option" | "session/set_mode" => {
                let session = self.session(&params)?;
                let (option, value) = match method {
                    "session/set_mode" => (settings::MODE.to_owned(), params.get("modeId")),
                    _ => (
                        params.get("configId").and_then(Value::as_str).unwrap_or_default().to_owned(),
                        params.get("value"),
                    ),
                };
                // A boolean option arrives as a JSON bool (ACP v2), or as its two value strings.
                let value = match value {
                    Some(Value::Bool(b)) if option == settings::ULTRACODE => b.to_string(),
                    Some(Value::String(s)) => s.clone(),
                    _ => return Err(invalid("no value")),
                };
                let unlisted_model = crate::config::asks_for_unlisted_model(&params);
                rt.block_on(session.set(&option, &value, unlisted_model)).map_err(internal)?;
                Ok(match method {
                    "session/set_mode" => json!({}),
                    _ => json!({ "configOptions": session.st.lock().settings.options() }),
                })
            }
            "session/prompt" => {
                let session = self.session(&params)?;
                let prompt = params.get("prompt").cloned().unwrap_or_default();
                match rt.block_on(session.prompt(&prompt))? {
                    TurnEnd::Stop(reason) => Ok(json!({ "stopReason": reason })),
                    TurnEnd::Fail { message, data } => Err((codes::INTERNAL_ERROR, message, data)),
                }
            }
            "_openidea/steer" => {
                let session = self.session(&params)?;
                let id = params.get("id").and_then(Value::as_str).map(str::to_owned);
                let now = params.get("now").and_then(Value::as_bool) == Some(true);
                let waits =
                    session.steer(params.get("prompt").cloned().unwrap_or_default(), id, now).map_err(invalid)?;
                Ok(json!({ "waits": waits }))
            }
            "_openidea/steer_now" => {
                let session = self.session(&params)?;
                let id = params.get("id").and_then(Value::as_str).ok_or_else(|| invalid("no id"))?;
                // Taken, dropped or asked for already: the client hears how it settles.
                let Some((proc, uuid)) = session.send_now(id).map_err(invalid)? else { return Ok(json!({})) };
                rt.block_on(proc.control(json!({ "subtype": "interrupt", "send_now": true, "message_uuid": uuid })))
                    .map_err(internal)
            }
            "_openidea/usage_limits" => {
                let session = self.session(&params)?;
                let proc = session.st.lock().proc.clone().ok_or_else(|| internal("Claude Code is not running"))?;
                let response = rt
                    .block_on(proc.control(json!({"subtype": "get_usage", "skip_behaviors": true})))
                    .map_err(internal)?;
                let mut update = translate::usage_limits(&response);
                update["plan"] = json!(session.st.lock().subscription);
                Ok(update)
            }
            "_openidea/account" => Ok(json!(self.session(&params)?.st.lock().account)),
            "_openidea/context_usage" => {
                let session = self.session(&params)?;
                let proc = session.st.lock().proc.clone().ok_or_else(|| internal("Claude Code is not running"))?;
                let usage = rt.block_on(proc.control(json!({ "subtype": "get_context_usage" }))).map_err(internal)?;
                // The meter shows the same numbers as these details from now on.
                let n = |k: &str| usage.get(k).and_then(Value::as_u64);
                if let (Some(used), Some(size)) = (n("totalTokens"), n("maxTokens").filter(|m| *m > 0)) {
                    let update = session.st.lock().tr.on_context_usage(used, size);
                    if let Some(shim) = session.shim() {
                        shim.notify(vec![update]);
                    }
                }
                Ok(usage)
            }
            "_openidea/stop_task" => {
                let session = self.session(&params)?;
                let task = params.get("taskId").and_then(Value::as_str).ok_or_else(|| invalid("no taskId"))?;
                let proc = session.st.lock().proc.clone().ok_or_else(|| internal("Claude Code is not running"))?;
                rt.block_on(proc.control(json!({ "subtype": "stop_task", "task_id": task }))).map_err(internal)?;
                Ok(json!({}))
            }
            "_openidea/stop_with_commands" => {
                let session = self.session(&params)?;
                rt.block_on(async {
                    let _guard = session.starting.lock().await;
                    session.stop_with_commands().await;
                });
                Ok(json!({}))
            }
            "_openidea/rollback" => {
                let session = self.session(&params)?;
                let turns = params.get("turns").and_then(Value::as_u64).unwrap_or(0) as usize;
                rt.block_on(session.rollback(turns, &params)).map_err(internal)?;
                Ok(json!({}))
            }
            "session/close" => {
                if let Ok(s) = self.session(&params) {
                    self.sessions.lock().remove(&s.id);
                    s.stop();
                }
                Ok(json!({}))
            }
            _ => Err((codes::METHOD_NOT_FOUND, format!("unsupported method {method}"), None)),
        }
    }

    /// Why a session could not start; it is dropped.
    fn start_error(&self, session: &Session, e: String) -> (i64, String, Option<Value>) {
        self.sessions.lock().remove(&session.id);
        let message = if e.to_lowercase().contains("login") || e.contains("401") {
            format!("Claude Code authentication failed: {e}")
        } else {
            e
        };
        internal(message)
    }

    fn cancel(self: &Arc<Self>, params: &Value) {
        let id = params.get("sessionId").and_then(Value::as_str).unwrap_or_default();
        let sessions = self.sessions.lock().clone();
        if let Some(s) = sessions.get(id) {
            s.cancel();
            return;
        }
        // A subagent: stop its task.
        for s in sessions.values() {
            let (agent, proc) = {
                let st = s.st.lock();
                (st.tr.agent_of(id), st.proc.clone())
            };
            if let (Some(task), Some(proc)) = (agent, proc) {
                self.rt.spawn(async move {
                    if let Err(e) = proc.control(json!({ "subtype": "stop_task", "task_id": task })).await {
                        tracing::debug!("stopping subagent {task}: {e}");
                    }
                });
                return;
            }
        }
    }
}

impl State {
    /// Whether the process ever ran a turn (its transcript exists).
    fn titled_or_prompted(&self) -> bool {
        self.titled || self.tr.used.is_some()
    }
}

impl Handler for Shim {
    fn on_notification(&self, method: &str, params: Value) {
        if method == "session/cancel"
            && let Some(me) = self.self_arc()
        {
            me.cancel(&params);
        }
    }

    fn on_request(&self, method: &str, params: Value) -> Result<Value, (i64, String)> {
        self.on_request_with_data(method, params).map_err(|(c, m, _)| (c, m))
    }

    fn on_request_with_data(&self, method: &str, params: Value) -> RpcResult {
        let me = self.self_arc().ok_or_else(|| internal("closed"))?;
        me.handle(method, params)
    }
}

impl Shim {
    fn self_arc(&self) -> Option<Arc<Self>> {
        self.me.upgrade()
    }
}

impl super::Shim for Shim {
    fn attach(&self, client: Peer) {
        let _ = self.client.set(client.clone());
        // The client went away: so do the processes. Held until then: the connection drops
        // its handler (this shim) as it closes, and the sessions would go without stopping.
        let me = self.me.upgrade();
        tokio::spawn(async move {
            client.closed().await;
            if let Some(me) = me {
                me.closed.store(true, Ordering::Release);
                let sessions: Vec<Arc<Session>> = me.sessions.lock().drain().map(|(_, s)| s).collect();
                for s in sessions {
                    s.stop();
                }
            }
        });
    }
}

impl Drop for Session {
    /// A session dropped without being stopped (the shim went away) takes its process along.
    fn drop(&mut self) {
        if let Some(p) = self.st.get_mut().proc.take() {
            p.kill.cancel();
        }
    }
}

impl Session {
    fn shim(&self) -> Option<Arc<Shim>> {
        self.shim.upgrade()
    }

    fn proc(&self) -> Option<Arc<Proc>> {
        self.st.lock().proc.clone().filter(|p| !p.gone.load(Ordering::Acquire))
    }

    /// Kills the process (on purpose: the client stays).
    fn stop(&self) {
        let proc = self.st.lock().proc.take();
        if let Some(p) = proc {
            p.kill.cancel();
            p.end();
        }
        self.fail_turn("Claude Code was stopped.");
    }

    fn fail_turn(&self, message: &str) {
        let turn = self.st.lock().turn.take();
        if let Some(t) = &turn
            && let Some(shim) = self.shim()
        {
            for w in &t.waiting {
                shim.notify_steer(&self.id, false, &w.id);
            }
        }
        if let Some(mut t) = turn
            && let Some(done) = t.done.take()
        {
            let end = if t.cancelled {
                TurnEnd::Stop("cancelled")
            } else {
                TurnEnd::Fail { message: message.into(), data: None }
            };
            let _ = done.send(end);
        }
    }

    /// Starts the process when it is not running.
    async fn ensure(self: &Arc<Self>) -> Result<Arc<Proc>, String> {
        let _guard = self.starting.lock().await;
        if let Some(p) = self.proc() {
            return Ok(p);
        }
        let start = self.st.lock().start.clone();
        self.launch(start).await
    }

    async fn launch(self: &Arc<Self>, start: Start) -> Result<Arc<Proc>, String> {
        let shim = self.shim().ok_or("closed")?;
        if let Some(old) = self.st.lock().proc.take() {
            old.kill.cancel();
            old.end();
        }
        let saved = match &start {
            Start::New { .. } => None,
            Start::Resume { id, .. } | Start::Fork { from: id, .. } => {
                shim.transcript(&self.cwd, id).and_then(|path| history::saved_tokens(&path))
            }
        };
        let mut args = shim.config.args.clone();
        if let Some(config) = &self.mcp_config {
            args.extend(["--mcp-config".to_owned(), config.to_string_lossy().into_owned()]);
        }
        if !self.mcp_off.is_empty() {
            args.extend(["--disallowedTools".to_owned(), self.mcp_off.join(",")]);
        }
        // The staged skills: `.claude/skills` of the added directory is discovered like the
        // project's own, and the settings hold the modes of the skills it sees natively too.
        if let Some(dir) = &self.skills_add_dir {
            args.extend(["--add-dir".to_owned(), dir.to_string_lossy().into_owned()]);
        }
        for dir in &self.additional_dirs {
            args.extend(["--add-dir".to_owned(), dir.clone()]);
        }
        if let Some(settings) = &self.cli_settings {
            args.extend(["--settings".to_owned(), settings.clone()]);
        }
        if self.ephemeral {
            args.push("--no-session-persistence".to_owned());
        }
        args.extend(start.args());
        let no_bypass = shim.no_bypass.load(Ordering::Acquire);
        if no_bypass {
            args.retain(|a| a != cli::ALLOW_BYPASS);
        }
        let env = shim.config.env.clone();
        let launch = Launch { program: shim.config.program.clone(), args, cwd: self.cwd.clone(), env };
        let output = Arc::new(Mutex::new(VecDeque::new()));
        let on_stderr: OnStderr = {
            let (output, forward) = (output.clone(), shim.on_stderr.clone());
            Arc::new(move |line: String| {
                keep_output(&output, &line);
                forward(line);
            })
        };
        let io = shim
            .cli
            .launch(&launch, on_stderr)
            .map_err(|e| format!("Couldn't start Claude Code (`{}`): {e}", shim.config.program))?;
        let (tx, mut rx) = mpsc::unbounded_channel::<String>();
        let proc = Arc::new(Proc {
            tx,
            output,
            pending: Mutex::new(HashMap::new()),
            asks: Mutex::new(HashMap::new()),
            kill: io.kill.clone(),
            stop_with_commands: io.stop_with_commands,
            pid: io.pid,
            shim_pid: shim.pid.clone(),
            next: AtomicU64::new(1),
            gone: AtomicBool::new(false),
        });
        if let Some(pid) = io.pid {
            shim.pid.store(pid, Ordering::Release);
        }
        let mut guard = LaunchGuard::new(proc.clone(), io.kill.clone());
        let mut stdin = io.stdin;
        let kill = io.kill.clone();
        tokio::spawn(async move {
            loop {
                let line = tokio::select! {
                    l = rx.recv() => l,
                    _ = kill.cancelled() => None,
                };
                let Some(line) = line else { break };
                let ok = stdin.write_all(line.as_bytes()).await.is_ok()
                    && stdin.write_all(b"\n").await.is_ok()
                    && stdin.flush().await.is_ok();
                if !ok {
                    break;
                }
            }
            let _ = stdin.shutdown().await;
        });
        let weak = Arc::downgrade(self);
        let reader_proc = proc.clone();
        let stdout = io.stdout;
        let kill = io.kill.clone();
        tokio::spawn(async move {
            let mut reader = BufReader::new(stdout);
            let mut line_buf = Vec::new();
            loop {
                let read = tokio::select! {
                    r = read_stdout_line(&mut reader, &mut line_buf) => r,
                    _ = kill.cancelled() => false,
                };
                if !read {
                    break;
                }
                let Ok(msg) = serde_json::from_slice::<Value>(&line_buf) else {
                    if let Some(text) = stdout_diagnostic(&line_buf) {
                        keep_output(&reader_proc.output, &text);
                        if let Some(s) = weak.upgrade().and_then(|s| s.shim()) {
                            (s.on_stderr)(text);
                        }
                    }
                    continue;
                };
                let Some(session) = weak.upgrade() else { break };
                session.on_cli(&reader_proc, msg);
            }
            reader_proc.end();
            if let Some(session) = weak.upgrade() {
                session.on_exit(&reader_proc);
            }
        });
        // Stop ends the turn only: the client stops background tasks one by one.
        // Prompt suggestions stay off when the user's own Claude Code settings turn them off.
        let hello =
            json!({ "subtype": "initialize", "perTaskStopAffordance": true, "promptSuggestions": !self.ephemeral });
        let init = match proc.control(hello).await {
            Ok(init) => init,
            Err(_) if !no_bypass && refused_root(&proc.output).await => {
                tracing::info!("claude session {}: Claude Code runs as root; starting it without bypass mode", self.id);
                shim.no_bypass.store(true, Ordering::Release);
                drop(guard);
                return Box::pin(self.launch(start)).await;
            }
            Err(e) => return Err(e),
        };
        let applied = proc.control(json!({ "subtype": "get_settings" })).await.unwrap_or_default();
        let chosen = {
            let mut st = self.st.lock();
            st.subscription = init.pointer("/account/subscriptionType").and_then(Value::as_str).map(str::to_owned);
            st.account = init.pointer("/account/email").and_then(Value::as_str).map(str::to_owned);
            st.settings = Settings::from_cli(&init, &applied);
            st.settings.no_bypass = no_bypass;
            st.proc = Some(proc.clone());
            st.tr.new_process(saved.unwrap_or_default());
            st.start = start;
            st.chosen.clone()
        };
        guard.disarm();
        for (option, value) in chosen {
            if let Err(e) = self.apply(&proc, &option, &value).await {
                tracing::warn!("claude session {}: setting {option} to {value}: {e}", self.id);
            }
        }
        Ok(proc)
    }

    async fn apply(&self, proc: &Proc, option: &str, value: &str) -> Result<(), String> {
        let request = match option {
            settings::MODE => json!({ "subtype": "set_permission_mode", "mode": value }),
            settings::MODEL => json!({ "subtype": "set_model", "model": value }),
            settings::EFFORT => {
                let level = if value == "default" { Value::Null } else { json!(value) };
                json!({ "subtype": "apply_flag_settings", "settings": { "effortLevel": level } })
            }
            settings::ULTRACODE => json!({
                "subtype": "apply_flag_settings",
                "settings": { settings::ULTRACODE: value == "true" }
            }),
            _ => return Err(format!("no setting {option}")),
        };
        proc.control(request).await?;
        let mut st = self.st.lock();
        match option {
            settings::MODE => st.settings.mode = value.to_owned(),
            settings::MODEL => st.settings.set_model(value),
            settings::ULTRACODE => {
                if let Some(u) = st.settings.ultracode.as_mut() {
                    u.on = value == "true";
                }
            }
            _ => st.settings.effort = value.to_owned(),
        }
        Ok(())
    }

    async fn set(self: &Arc<Self>, option: &str, value: &str, unlisted_model: bool) -> Result<(), String> {
        let proc = self.ensure().await?;
        // Claude Code also runs models it doesn't list, and answers for itself when it can't.
        if !(unlisted_model && option == settings::MODEL) && !self.st.lock().settings.valid(option, value) {
            return Err(format!("{option} has no value {value}"));
        }
        self.apply(&proc, option, value).await?;
        let mut st = self.st.lock();
        st.chosen.retain(|(o, _)| o != option);
        st.chosen.push((option.to_owned(), value.to_owned()));
        Ok(())
    }

    /// Reports the slash commands and the subagents.
    fn announce_commands(self: &Arc<Self>) {
        let me = self.clone();
        // After the response that makes the session known.
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(20)).await;
            let (commands, subagent_types) = {
                let st = me.st.lock();
                (st.settings.commands.clone(), st.settings.subagent_types.clone())
            };
            if let Some(shim) = me.shim() {
                shim.notify(vec![
                    Update {
                        session: me.id.clone(),
                        update: json!({ "sessionUpdate": "available_commands_update", "availableCommands": commands }),
                    },
                    Update {
                        session: me.id.clone(),
                        update: json!({ "sessionUpdate": SUBAGENT_TYPES_UPDATE, "subagentTypes": subagent_types }),
                    },
                ]);
            }
        });
    }

    /// Sends the history of a loaded session.
    fn replay(&self, chain: &[Value]) {
        let mut updates = Vec::new();
        {
            let mut st = self.st.lock();
            for e in chain {
                match e.get("type").and_then(Value::as_str) {
                    Some("user") if history::is_turn_start(e) || e.pointer("/message/content").is_some() => {
                        let is_prompt = history::is_turn_start(e);
                        let msg = json!({ "type": "user", "message": e.get("message"), "cwd": e.get("cwd"),
                            "parent_tool_use_id": Value::Null, "tool_use_result": e.get("toolUseResult") });
                        updates.extend(if is_prompt { st.tr.on_history_user(&msg) } else { st.tr.on_message(&msg) });
                    }
                    Some("assistant") => {
                        let msg = json!({ "type": "assistant", "message": e.get("message"), "cwd": e.get("cwd"),
                            "parent_tool_use_id": Value::Null });
                        updates.extend(st.tr.on_message(&msg));
                    }
                    Some("system") if e.get("subtype").and_then(Value::as_str) == Some("compact_boundary") => {
                        let n = |k: &str| e.pointer(&format!("/compactMetadata/{k}"));
                        let msg = json!({ "type": "system", "subtype": "compact_boundary", "uuid": e.get("uuid"),
                            "compact_metadata": { "pre_tokens": n("preTokens"), "post_tokens": n("postTokens"),
                                "duration_ms": n("durationMs") } });
                        updates.extend(st.tr.on_message(&msg));
                    }
                    _ => {}
                }
            }
            // Background subagents of the old process are gone.
            updates.extend(st.tr.stop_children());
            if let Some(title) = chain_title(self) {
                st.titled = true;
                updates.push(Update {
                    session: self.id.clone(),
                    update: json!({ "sessionUpdate": "session_info_update", "title": title }),
                });
            }
        }
        if let Some(shim) = self.shim() {
            shim.notify(updates);
        }
    }

    async fn prompt(self: &Arc<Self>, prompt: &Value) -> Result<TurnEnd, (i64, String, Option<Value>)> {
        let proc = self.ensure().await.map_err(internal)?;
        let uuid = new_uuid(false);
        let message = user_message(prompt, &uuid, false);
        let rx = {
            let mut st = self.st.lock();
            if st.turn.is_some() {
                return Err(invalid("a turn is already running"));
            }
            // Stopped before it got here.
            if st.cancel_at.take().is_some_and(|t| t.elapsed() < EARLY_CANCEL) {
                return Ok(TurnEnd::Stop("cancelled"));
            }
            st.tr.new_turn();
            let (tx, rx) = oneshot::channel();
            st.turn = Some(Turn {
                uuids: vec![uuid],
                finished: Vec::new(),
                waiting: Vec::new(),
                done: Some(tx),
                cancelled: false,
                failure: None,
            });
            if !proc.send(&message) {
                st.turn = None;
                return Err(internal("Claude Code is not running"));
            }
            rx
        };
        Ok(rx.await.unwrap_or_else(|_| TurnEnd::Fail { message: "Claude Code exited.".into(), data: None }))
    }

    /// Sends `prompt` into the running turn: at Claude's next step, or `now`. Whether the
    /// client hears (by `id`) when the CLI takes or drops it.
    fn steer(&self, prompt: Value, id: Option<String>, now: bool) -> Result<bool, String> {
        let uuid = new_uuid(true);
        let mut message = user_message(&prompt, &uuid, true);
        message["priority"] = json!(if now { "now" } else { "next" });
        let mut st = self.st.lock();
        let st = &mut *st;
        let proc = st.proc.clone().ok_or("Claude Code is not running")?;
        let turn = st.turn.as_mut().filter(|t| !t.cancelled).ok_or("no turn is running")?;
        let id = id.filter(|_| st.tracks_steers);
        turn.uuids.push(uuid.clone());
        if !proc.send(&message) {
            return Err("Claude Code is not running".into());
        }
        let waits = id.is_some();
        turn.waiting.extend(id.map(|id| Waiting { uuid, id, now: false }));
        Ok(waits)
    }

    /// The process and the uuid to run steer `id` at once, when it still waits and the CLI
    /// was not asked yet.
    fn send_now(&self, id: &str) -> Result<Option<(Arc<Proc>, String)>, String> {
        let mut st = self.st.lock();
        if !st.sends_now {
            return Err("Claude Code can't take a waiting message at once".into());
        }
        let proc = st.proc.clone().ok_or("Claude Code is not running")?;
        let waiting = st.turn.as_mut().and_then(|t| t.waiting.iter_mut().find(|w| w.id == id && !w.now));
        Ok(waiting.map(|w| {
            w.now = true;
            (proc, w.uuid.clone())
        }))
    }

    fn cancel(&self) {
        let proc = {
            let mut st = self.st.lock();
            if let Some(turn) = st.turn.as_mut() {
                turn.cancelled = true;
            } else if !st.autonomous {
                st.cancel_at = Some(Instant::now());
                return;
            }
            st.proc.clone()
        };
        if let (Some(proc), Some(shim)) = (proc, self.shim()) {
            shim.rt.spawn(async move {
                if let Err(e) = proc.control(json!({ "subtype": "interrupt", "cancel_queued": true })).await {
                    tracing::debug!("interrupting claude: {e}");
                }
            });
        }
    }

    async fn stop_with_commands(&self) {
        // Take the process out of the session first so its exit isn't reported as a crash.
        let old = self.st.lock().proc.take();
        if let Some(proc) = old {
            if let Some(stop) = &proc.stop_with_commands {
                let (done, answer) = oneshot::channel();
                if stop.send(done).await.is_ok() {
                    let _ = answer.await;
                }
            }
            proc.kill.cancel();
            proc.end();
        }
    }

    async fn rollback(self: &Arc<Self>, turns: usize, params: &Value) -> Result<(), String> {
        let shim = self.shim().ok_or("closed")?;
        let _guard = self.starting.lock().await;
        let (start, pending) = {
            let st = self.st.lock();
            if st.turn.is_some() {
                return Err("stop the agent first".into());
            }
            (st.start.clone(), st.pending)
        };
        let base = if pending || !matches!(start, Start::New { .. }) {
            start.clone()
        } else {
            Start::Resume { id: self.id.clone(), at: None }
        };
        let chain = shim.base_chain(&self.cwd, &base)?;
        let refs: Vec<&Value> = chain.iter().collect();
        let cut = history::cut(&refs, turns)?;
        let next = match (&base, cut) {
            (Start::Fork { from, .. }, Some(at)) => {
                Start::Fork { from: from.clone(), id: self.id.clone(), at: Some(at) }
            }
            (Start::Fork { .. } | Start::New { .. }, None) => Start::New { id: self.id.clone() },
            (Start::Resume { .. }, Some(at)) => Start::Resume { id: self.id.clone(), at: Some(at) },
            (Start::Resume { .. }, None) => return Err("Claude Code can't drop every turn of a saved session".into()),
            (Start::New { .. }, Some(_)) => return Ok(()),
        };
        if turns == 0 && next == start {
            return Ok(());
        }
        self.stop_with_commands().await;
        shim.save_pending(&self.id, Some(&next));
        {
            let mut st = self.st.lock();
            st.pending = true;
            st.tr = Translator::new(&self.id, self.cwd.clone(), shim.subagents.load(Ordering::Acquire));
            st.tr.seed_subagents(params);
        }
        self.launch(next).await.map(|_| ())
    }

    /// The process ended. Unless it was stopped on purpose the client's connection goes
    /// too: its next turn starts over and loads the session.
    fn on_exit(&self, proc: &Arc<Proc>) {
        let current = self.st.lock().proc.as_ref().is_some_and(|p| Arc::ptr_eq(p, proc));
        if proc.kill.is_cancelled() || !current {
            return;
        }
        let updates = {
            let mut st = self.st.lock();
            let mut updates = st.tr.stop_children();
            updates.extend(st.tr.stop_compaction());
            updates
        };
        let Some(shim) = self.shim() else { return };
        shim.notify(updates);
        self.fail_turn(&exit_message(&proc.output.lock()));
        if !shim.closed.load(Ordering::Acquire)
            && let Some(client) = shim.client.get()
        {
            client.kill();
        }
    }

    fn on_cli(self: &Arc<Self>, proc: &Arc<Proc>, msg: Value) {
        let kind = msg.get("type").and_then(Value::as_str).unwrap_or_default();
        match kind {
            "control_response" => {
                let r = msg.get("response").cloned().unwrap_or_default();
                let id = r.get("request_id").and_then(Value::as_str).unwrap_or_default();
                if let Some(tx) = proc.pending.lock().remove(id) {
                    let _ = tx.send(match r.get("subtype").and_then(Value::as_str) {
                        Some("success") => Ok(r.get("response").cloned().unwrap_or(Value::Null)),
                        _ => Err(r.get("error").and_then(Value::as_str).unwrap_or("failed").to_owned()),
                    });
                }
                return;
            }
            "control_request" => {
                let me = self.clone();
                let proc = proc.clone();
                tokio::spawn(async move { me.on_cli_request(&proc, msg).await });
                return;
            }
            "control_cancel_request" => {
                if let Some(t) =
                    msg.get("request_id").and_then(Value::as_str).and_then(|id| proc.asks.lock().remove(id))
                {
                    t.cancel();
                }
                return;
            }
            _ => {}
        }
        let mut updates = Vec::new();
        let mut steers = Vec::new();
        let mut finished = None;
        let mut read_title = false;
        let mut refresh_usage = false;
        {
            let mut st = self.st.lock();
            let st = &mut *st;
            if st.turn.is_none()
                && let Some(running) = autonomous_state(&msg)
                && running != st.autonomous
            {
                st.autonomous = running;
                let state = if running { "running" } else { "idle" };
                updates.push(Update {
                    session: self.id.clone(),
                    update: json!({ "sessionUpdate": SESSION_STATE_UPDATE, "state": state }),
                });
            }
            match kind {
                "system" => match msg.get("subtype").and_then(Value::as_str) {
                    Some("compact_boundary") => {
                        refresh_usage = msg.pointer("/compact_metadata/post_tokens").is_none_or(Value::is_null);
                        updates.extend(st.tr.on_message(&msg));
                    }
                    Some("init") => {
                        st.terminal_only = strings(msg.get("terminal_slash_commands"));
                        let capabilities = strings(msg.get("capabilities"));
                        st.tracks_steers = capabilities.iter().any(|c| c == "msg_lifecycle_v1");
                        st.sends_now = capabilities.iter().any(|c| c == "interrupt_send_now_v1");
                    }
                    Some("status") => {
                        let cancelled = st.turn.as_ref().is_some_and(|t| t.cancelled);
                        updates.extend(st.tr.on_compact_status(&msg, cancelled));
                        if let Some(mode) = msg.get("permissionMode").and_then(Value::as_str)
                            && mode != st.settings.mode
                        {
                            st.settings.mode = mode.to_owned();
                            updates.push(Update {
                                session: self.id.clone(),
                                update: json!({ "sessionUpdate": "current_mode_update", "currentModeId": mode }),
                            });
                            updates.push(Update {
                                session: self.id.clone(),
                                update: json!({ "sessionUpdate": "config_option_update", "configOptions": st.settings.options() }),
                            });
                        }
                    }
                    Some("commands_changed") => {
                        st.settings.commands = settings::commands(msg.get("commands"), &st.terminal_only);
                        updates.push(Update {
                            session: self.id.clone(),
                            update: json!({ "sessionUpdate": "available_commands_update", "availableCommands": st.settings.commands }),
                        });
                    }
                    Some("session_state_changed") => {
                        let state = msg.get("state").and_then(Value::as_str);
                        if state == Some("idle") && st.turn.as_ref().is_some_and(|t| t.cancelled) {
                            // A stopped turn whose result never came (stopped before it started).
                            finished = st.turn.take().map(|t| (t, TurnEnd::Stop("cancelled")));
                        }
                    }
                    _ => updates.extend(st.tr.on_message(&msg)),
                },
                "rate_limit_event" => {
                    let info = msg.get("rate_limit_info").cloned().unwrap_or_default();
                    if info.get("status").and_then(Value::as_str) == Some("rejected") {
                        st.limit_resets_ms = info.get("resetsAt").and_then(Value::as_f64).map(|s| s * 1000.0);
                    }
                    if let Some(mut report) = st.tr.on_rate_limit(&info) {
                        report.update["plan"] = json!(st.subscription);
                        updates.push(report);
                    }
                }
                // Generated after the turn; it is about the conversation as it was then.
                "prompt_suggestion" => {
                    if st.turn.is_none()
                        && let Some(text) = msg.get("suggestion").and_then(Value::as_str)
                    {
                        updates.push(Update {
                            session: self.id.clone(),
                            update: json!({ "sessionUpdate": "prompt_suggestions_update",
                                "suggestions": [{ "prompt": [{ "type": "text", "text": text }] }] }),
                        });
                    }
                }
                "command_lifecycle" => {
                    let uuid = msg.get("command_uuid").and_then(Value::as_str);
                    let state = msg.get("state").and_then(Value::as_str);
                    let taken = match state {
                        Some("started" | "completed") => Some(true),
                        Some("cancelled") => Some(false),
                        _ => None,
                    };
                    let done = matches!(state, Some("completed" | "cancelled"));
                    if let (Some(uuid), Some(turn)) = (uuid, st.turn.as_mut()) {
                        if let Some(taken) = taken
                            && let Some(i) = turn.waiting.iter().position(|w| w.uuid == uuid)
                        {
                            steers.push((taken, turn.waiting.remove(i).id));
                        }
                        if done && turn.uuids.iter().any(|u| u == uuid) {
                            turn.finished.push(uuid.to_owned());
                        }
                    }
                    if done && uuid.is_some_and(|uuid| st.turn.as_ref().is_some_and(|t| t.over_after(uuid))) {
                        let stop = if state == Some("cancelled") || st.turn.as_ref().is_some_and(|t| t.cancelled) {
                            "cancelled"
                        } else {
                            "end_turn"
                        };
                        finished = st.turn.take().map(|mut t| {
                            // Claude Code reports a turn that failed as cancelled here.
                            let failure = t.failure.take().filter(|_| !t.cancelled);
                            (t, failure.unwrap_or(TurnEnd::Stop(stop)))
                        });
                    }
                }
                "assistant" if msg.get("parent_tool_use_id").is_none_or(Value::is_null) => {
                    match failure_of(&msg, st.limit_resets_ms) {
                        Some(f) if st.turn.is_some() => {
                            if let Some(t) = st.turn.as_mut() {
                                t.failure = Some(f);
                            }
                        }
                        _ => updates.extend(st.tr.on_message(&msg)),
                    }
                }
                "result" => {
                    // Before the end of a turn of Claude's own, after which a queued prompt may
                    // start: its tokens aren't that prompt's.
                    updates.splice(0..0, st.tr.on_result(&msg));
                    if st.pending {
                        // The CLI wrote the session: it resumes as it is from now on.
                        st.pending = false;
                        st.start = Start::Resume { id: self.id.clone(), at: None };
                        if let Some(shim) = self.shim() {
                            shim.save_pending(&self.id, None);
                        }
                    } else if matches!(st.start, Start::New { .. }) {
                        st.start = Start::Resume { id: self.id.clone(), at: None };
                    }
                    read_title = !st.titled && !st.titling;
                    st.titling |= read_title;
                    if let Some(turn) = st.turn.as_ref()
                        && belongs(turn, &msg)
                    {
                        let turn = st.turn.take().unwrap_or_else(|| unreachable!());
                        let end = turn_end(&turn, &msg, st.limit_resets_ms);
                        finished = Some((turn, end));
                    }
                }
                _ => updates.extend(st.tr.on_message(&msg)),
            }
        }
        // Steers the CLI still holds when the turn ends must not run on their own later.
        let left = finished.as_mut().map(|(turn, _): &mut (Turn, TurnEnd)| std::mem::take(&mut turn.waiting));
        for Waiting { uuid, id, .. } in left.into_iter().flatten() {
            let proc = proc.clone();
            tokio::spawn(async move {
                if let Err(e) = proc.control(json!({ "subtype": "cancel_async_message", "message_uuid": uuid })).await {
                    tracing::debug!("cancelling a steer claude did not take: {e}");
                }
            });
            steers.push((false, id));
        }
        if let Some(shim) = self.shim() {
            shim.notify(updates);
            for (taken, id) in steers {
                shim.notify_steer(&self.id, taken, &id);
            }
        }
        if let Some((mut turn, end)) = finished
            && let Some(done) = turn.done.take()
        {
            let _ = done.send(end);
        }
        if read_title {
            self.read_title();
        }
        if refresh_usage {
            self.refresh_usage();
        }
    }

    /// Sends what the context holds after a compaction that didn't report it, as Claude Code
    /// counts it (`get_context_usage`); until then the meter would show the count from before.
    fn refresh_usage(self: &Arc<Self>) {
        let me = self.clone();
        tokio::spawn(async move {
            let Some(proc) = me.st.lock().proc.clone() else { return };
            let usage = match proc.control(json!({ "subtype": "get_context_usage" })).await {
                Ok(usage) => usage,
                Err(e) => {
                    tracing::debug!("reading claude context usage after compaction: {e}");
                    return;
                }
            };
            let n = |k: &str| usage.get(k).and_then(Value::as_u64);
            let (Some(used), Some(size)) = (n("totalTokens"), n("maxTokens").filter(|m| *m > 0)) else { return };
            let updates = {
                let mut st = me.st.lock();
                let usage = st.tr.on_context_usage(used, size);
                std::iter::once(usage).chain(st.tr.on_compacted_usage(used)).collect()
            };
            if let Some(shim) = me.shim() {
                shim.notify(updates);
            }
        });
    }

    /// Sends the session's title once it has one: the one in its transcript, or else one
    /// Claude Code is asked for, as it titles no session run the way the Agent SDK runs it.
    /// Without a title the next turn tries again.
    fn read_title(self: &Arc<Self>) {
        let me = self.clone();
        tokio::spawn(async move {
            let reader = me.clone();
            let entries = tokio::task::spawn_blocking(move || transcript_entries(&reader)).await.ok().flatten();
            let mut title = entries.as_deref().and_then(history::title);
            if title.is_none()
                && let Some(source) = entries.as_deref().and_then(history::title_source)
            {
                title = me.generate_title(source).await;
            }
            {
                let mut st = me.st.lock();
                st.titling = false;
                if title.is_none() {
                    return;
                }
                st.titled = true;
            }
            if let (Some(title), Some(shim)) = (title, me.shim()) {
                shim.notify(vec![Update {
                    session: me.id.clone(),
                    update: json!({ "sessionUpdate": "session_info_update", "title": title }),
                }]);
            }
        });
    }

    /// A title Claude Code generates from `source`, also written to the transcript.
    async fn generate_title(&self, source: String) -> Option<String> {
        let proc = self.st.lock().proc.clone()?;
        let request = json!({ "subtype": "generate_session_title", "description": source, "persist": true });
        match proc.control(request).await {
            Ok(r) => r.get("title").and_then(Value::as_str).map(str::trim).filter(|t| !t.is_empty()).map(str::to_owned),
            Err(e) => {
                tracing::debug!("generating a claude session title: {e}");
                None
            }
        }
    }

    async fn on_cli_request(self: &Arc<Self>, proc: &Arc<Proc>, msg: Value) {
        let id = msg.get("request_id").and_then(Value::as_str).unwrap_or_default().to_owned();
        let request = msg.get("request").cloned().unwrap_or_default();
        let result = match request.get("subtype").and_then(Value::as_str) {
            Some("can_use_tool") => Ok(self.can_use_tool(proc, &id, &request).await),
            Some(other) => Err(format!("unsupported request {other}")),
            None => Err("no subtype".to_owned()),
        };
        let response = match result {
            Ok(r) => json!({ "subtype": "success", "request_id": id, "response": r }),
            Err(e) => json!({ "subtype": "error", "request_id": id, "error": e }),
        };
        proc.send(&json!({ "type": "control_response", "response": response }));
    }

    /// Asks the client whether a tool may run; answers as a `PermissionResult`.
    async fn can_use_tool(self: &Arc<Self>, proc: &Arc<Proc>, request_id: &str, req: &Value) -> Value {
        let name = req.get("tool_name").and_then(Value::as_str).unwrap_or_default().to_owned();
        let input = req.get("input").cloned().unwrap_or_else(|| json!({}));
        let tool_use = req.get("tool_use_id").and_then(Value::as_str).unwrap_or_default().to_owned();
        let deny = |message: &str| json!({ "behavior": "deny", "message": message, "toolUseID": tool_use });
        let Some(shim) = self.shim() else { return deny("The session closed.") };
        let Some(client) = shim.client.get().cloned() else { return deny("The session closed.") };
        let (session, mut updates) = {
            let mut st = self.st.lock();
            let session = st.tr.session_of_agent(req.get("agent_id").and_then(Value::as_str));
            let mut updates = st.tr.ensure_call(&tool_use, &name, &input, &session);
            updates.extend(st.tr.child_state(&session, true));
            (session, updates)
        };
        let call = self.st.lock().tr.tool_call_in(&session, &tool_use, &name, &input);
        shim.notify(std::mem::take(&mut updates));
        let token = CancellationToken::new();
        proc.asks.lock().insert(request_id.to_owned(), token.clone());
        let explicit = explicit_ask(req);
        let ask = |call: Value, options: Value| {
            let mut params = json!({ "sessionId": session, "toolCall": call, "options": options });
            if let Some(explicit) = &explicit {
                params["_meta"] = json!({ security::EXPLICIT_ASK: explicit });
            }
            let client = client.clone();
            let token = token.clone();
            async move {
                let r: Result<Value, RpcError> =
                    client.request("session/request_permission", params, Some(token)).await;
                r.ok()
                    .filter(|v| v.pointer("/outcome/outcome").and_then(Value::as_str) == Some("selected"))
                    .and_then(|v| v.pointer("/outcome/optionId").and_then(Value::as_str).map(str::to_owned))
            }
        };
        let answer = if name == "AskUserQuestion" {
            ask_questions(&input, &call, ask).await.map_or_else(
                || deny("The user didn't answer."),
                |answers| {
                    let mut updated = input.clone();
                    updated["answers"] = answers;
                    json!({ "behavior": "allow", "updatedInput": updated, "toolUseID": tool_use })
                },
            )
        } else {
            let updates = session_updates(&name, req.get("permission_suggestions"));
            let options = permission_options(&name, explicit.is_some(), updates.as_deref());
            let chosen = ask(call, options).await;
            permission_result(&input, &tool_use, updates, chosen.as_deref())
        };
        proc.asks.lock().remove(request_id);
        let back = self.st.lock().tr.child_state(&session, false);
        shim.notify(back.into_iter().collect());
        answer
    }
}

/// Set when a hook or an `ask` rule of the user's Claude Code settings wants this call
/// confirmed, which holds in every permission mode; with the reason the hook gives.
fn explicit_ask(req: &Value) -> Option<Value> {
    let kind = req.get("decision_reason_type").and_then(Value::as_str)?;
    matches!(kind, "hook" | "rule").then(|| json!({ "reason": req.get("decision_reason") }))
}

/// What "Allow for this session" changes: what Claude Code suggests remembering, for this session
/// only. It suggests nothing for a command it cannot check, and a rule for all of Bash would allow
/// far more than the request shows, so only a tool of an MCP server is then allowed as a whole.
fn session_updates(name: &str, suggestions: Option<&Value>) -> Option<Vec<Value>> {
    let mut updates = suggestions.and_then(Value::as_array).cloned().unwrap_or_default();
    if updates.is_empty() && name.starts_with("mcp__") {
        updates.push(json!({ "type": "addRules", "rules": [{ "toolName": name }], "behavior": "allow" }));
    }
    for update in &mut updates {
        update["destination"] = json!("session");
    }
    (!updates.is_empty()).then_some(updates)
}

/// What `updates` allow, as the option's tooltip names it.
fn describe_updates(updates: &[Value]) -> String {
    const MAX_CHARS: usize = 300;
    let text = |v: &Value| v.as_str().unwrap_or_default().to_owned();
    let mut parts = Vec::new();
    for update in updates {
        match update["type"].as_str().unwrap_or_default() {
            "addRules" | "replaceRules" => {
                for rule in update["rules"].as_array().into_iter().flatten() {
                    let tool = text(&rule["toolName"]);
                    parts.push(match rule["ruleContent"].as_str() {
                        Some(content) => format!("{tool}({content})"),
                        None => tool,
                    });
                }
            }
            "addDirectories" => {
                parts.extend(
                    update["directories"].as_array().into_iter().flatten().map(|d| format!("access to {}", text(d))),
                );
            }
            "setMode" => parts.push(format!("{} mode", text(&update["mode"]))),
            other => parts.push(other.to_owned()),
        }
    }
    let all = parts.join(", ");
    match all.char_indices().nth(MAX_CHARS) {
        Some((end, _)) => format!("{}…", &all[..end]),
        None => all,
    }
}

/// The options of a permission request for tool `name`, `updates` being its [`session_updates`].
/// An `explicit` ask comes again for every call, whatever the session allows.
fn permission_options(name: &str, explicit: bool, updates: Option<&[Value]>) -> Value {
    if name == "ExitPlanMode" {
        return json!([
            { "optionId": "plan-accept-edits", "name": "Yes, and accept edits", "kind": "allow_always" },
            { "optionId": "plan-default", "name": "Yes, and ask before edits", "kind": "allow_once" },
            { "optionId": "reject", "name": "No, keep planning", "kind": "reject_once" },
        ]);
    }
    let mut options = vec![json!({ "optionId": "allow", "name": "Allow", "kind": "allow_once" })];
    if let Some(updates) = updates.filter(|_| !explicit) {
        let name = format!("Allow for this session: {}", describe_updates(updates));
        options.push(json!({ "optionId": "allow-always", "name": name, "kind": "allow_always" }));
    }
    options.push(json!({ "optionId": "reject", "name": "Reject", "kind": "reject_once" }));
    Value::Array(options)
}

/// The CLI's `PermissionResult` for the option the user chose (`None`: cancelled).
fn permission_result(input: &Value, tool_use: &str, updates: Option<Vec<Value>>, chosen: Option<&str>) -> Value {
    let allow = |updates: Option<Value>| {
        let mut r = json!({ "behavior": "allow", "updatedInput": input, "toolUseID": tool_use });
        if let Some(u) = updates {
            r["updatedPermissions"] = u;
        }
        r
    };
    let set_mode = |mode: &str| json!([{ "type": "setMode", "mode": mode, "destination": "session" }]);
    match chosen {
        Some("allow") => allow(None),
        Some("allow-always") => allow(updates.map(Value::Array)),
        Some("plan-accept-edits") => allow(Some(set_mode("acceptEdits"))),
        Some("plan-default") => allow(Some(set_mode("default"))),
        Some(_) => json!({ "behavior": "deny", "message": "The user declined this.", "toolUseID": tool_use }),
        None => json!({ "behavior": "deny", "message": "The user cancelled this request.", "toolUseID": tool_use }),
    }
}

/// `AskUserQuestion`: one permission request carrying all its questions, answered with a
/// JSON object of question to the chosen labels and typed text; `None` when skipped.
async fn ask_questions<F, Fut>(input: &Value, call: &Value, ask: F) -> Option<Value>
where
    F: Fn(Value, Value) -> Fut,
    Fut: std::future::Future<Output = Option<String>>,
{
    let questions = input.get("questions")?;
    let mut call = call.clone();
    call["title"] = questions.pointer("/0/question").cloned().unwrap_or_else(|| json!("Claude has a question"));
    call["_meta"] = json!({ "questions": questions });
    let options = json!([{ "optionId": "reject", "name": "Skip", "kind": "reject_once" }]);
    let chosen = ask(call, options).await?;
    let chosen: serde_json::Map<String, Value> = serde_json::from_str(&chosen).ok()?;
    let answers = questions
        .as_array()?
        .iter()
        .filter_map(|entry| {
            let question = entry.get("question")?.as_str()?;
            let items: Vec<&str> = chosen.get(question)?.as_array()?.iter().filter_map(Value::as_str).collect();
            let multi = entry.get("multiSelect").and_then(Value::as_bool) == Some(true);
            let answer = if multi { join_answers(&items) } else { items.first()?.to_string() };
            Some((question.to_owned(), json!(answer)))
        })
        .collect();
    Some(Value::Object(answers))
}

/// A multi-select answer as Claude Code's own question UI writes it: comma-joined, with an
/// item that holds the separator or a quote JSON-quoted so it reads back as one item.
fn join_answers(items: &[&str]) -> String {
    items
        .iter()
        .map(
            |item| if item.contains(", ") || item.contains('"') { json!(item).to_string() } else { (*item).to_owned() },
        )
        .collect::<Vec<_>>()
        .join(", ")
}

/// Some CLI versions omit `session_state_changed`. A background notification alone
/// needn't wake Claude, but a new model request does. Its result also ends a stopped turn.
fn autonomous_state(msg: &Value) -> Option<bool> {
    if msg.get("parent_tool_use_id").is_some_and(|id| !id.is_null()) {
        return None;
    }
    match (msg["type"].as_str()?, msg["subtype"].as_str()) {
        ("system", Some("session_state_changed")) => match msg["state"].as_str()? {
            "running" => Some(true),
            "idle" => Some(false),
            _ => None,
        },
        ("system", Some("status")) if msg["status"] == "requesting" => Some(true),
        ("result", _) if msg["origin"]["kind"] != "human" => Some(false),
        _ => None,
    }
}

/// Whether `result` ends `turn`: it answers a message after which the turn is over, or
/// (stopped) any of its messages, or names none (the CLI's own error before the turn began).
fn belongs(turn: &Turn, result: &Value) -> bool {
    // Prompts are sent with the origin `human`, and their results echo it.
    if result.get("origin").is_some_and(|o| !o.is_null() && o.get("kind").and_then(Value::as_str) != Some("human")) {
        return false;
    }
    let mut uuids = strings(result.get("user_message_uuids"));
    uuids.extend(result.get("user_message_uuid").and_then(Value::as_str).map(str::to_owned));
    if uuids.is_empty() {
        return true;
    }
    uuids.iter().any(|u| turn.over_after(u)) || turn.cancelled && uuids.iter().any(|u| turn.uuids.contains(u))
}

/// How `result` ends `turn`.
fn turn_end(turn: &Turn, result: &Value, limit_resets_ms: Option<f64>) -> TurnEnd {
    let s = |k: &str| result.get(k).and_then(Value::as_str);
    let aborted = s("terminal_reason").is_some_and(|r| r.starts_with("aborted"));
    if turn.cancelled || aborted {
        return TurnEnd::Stop("cancelled");
    }
    if let Some(f) = &turn.failure {
        return f.clone();
    }
    let status = result.get("api_error_status").and_then(Value::as_i64);
    let text = s("result").unwrap_or_default().trim().to_owned();
    if status == Some(429) || USAGE_LIMIT_PREFIXES.iter().any(|p| text.starts_with(p)) {
        return usage_limit(if text.is_empty() { "You've hit your usage limit." } else { &text }, limit_resets_ms);
    }
    if matches!(status, Some(401 | 403)) {
        return TurnEnd::Fail { message: format!("Claude Code authentication failed: {text}"), data: None };
    }
    let failed =
        result.get("is_error").and_then(Value::as_bool) == Some(true) || s("subtype").is_some_and(|t| t != "success");
    if failed {
        let errors: Vec<String> =
            strings(result.get("errors")).into_iter().filter(|e| !e.starts_with("[ede_diagnostic]")).collect();
        let message = if !text.is_empty() {
            text
        } else if !errors.is_empty() {
            errors.join("\n")
        } else {
            format!("Claude Code failed ({}).", s("subtype").unwrap_or("error"))
        };
        return TurnEnd::Fail { message, data: None };
    }
    TurnEnd::Stop(match s("stop_reason") {
        Some("max_tokens") => "max_tokens",
        Some("refusal") => "refusal",
        _ => "end_turn",
    })
}

/// A main-conversation assistant message that reports a failure instead of answering.
fn failure_of(msg: &Value, limit_resets_ms: Option<f64>) -> Option<TurnEnd> {
    let message = msg.get("message")?;
    let text: String = message
        .get("content")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|b| b.get("text").and_then(Value::as_str))
        .collect::<Vec<_>>()
        .join("\n");
    let synthetic = message.get("model").and_then(Value::as_str) == Some("<synthetic>");
    let error = msg.get("error").and_then(Value::as_str);
    if error == Some("rate_limit") || synthetic && USAGE_LIMIT_PREFIXES.iter().any(|p| text.starts_with(p)) {
        let resets = msg
            .pointer("/api_error_params/rate_limit_info/resetsAt")
            .and_then(Value::as_f64)
            .map(|s| s * 1000.0)
            .or(limit_resets_ms);
        return Some(usage_limit(if text.is_empty() { "You've hit your usage limit." } else { &text }, resets));
    }
    if matches!(error, Some("authentication_failed" | "oauth_org_not_allowed"))
        || synthetic && text.contains("Please run /login")
    {
        return Some(TurnEnd::Fail { message: format!("Claude Code authentication failed: {text}"), data: None });
    }
    if let Some(e) = error.filter(|_| synthetic) {
        return Some(TurnEnd::Fail {
            message: if text.is_empty() { format!("Claude Code failed: {e}") } else { text },
            data: None,
        });
    }
    None
}

fn usage_limit(text: &str, resets_ms: Option<f64>) -> TurnEnd {
    TurnEnd::Fail {
        message: text.to_owned(),
        data: Some(json!({ "openidea": { "usageLimit": { "resetsAtMs": resets_ms } } })),
    }
}

/// The CLI's user message for ACP content blocks, as the Agent SDK sends a prompt.
fn user_message(prompt: &Value, uuid: &str, steer: bool) -> Value {
    let mut content = Vec::new();
    let mut context = Vec::new();
    for block in prompt.as_array().into_iter().flatten() {
        let s = |k: &str| block.get(k).and_then(Value::as_str).unwrap_or_default();
        match s("type") {
            "text" => content.push(json!({ "type": "text", "text": s("text") })),
            "resource_link" => content.push(json!({ "type": "text", "text": link(s("uri")) })),
            "resource" => {
                let r = block.get("resource").cloned().unwrap_or_default();
                let uri = r.get("uri").and_then(Value::as_str).unwrap_or_default();
                if let Some(blob) = r.get("blob").and_then(Value::as_str).filter(|b| !b.is_empty())
                    && r.get("mimeType").and_then(Value::as_str) == Some("application/pdf")
                {
                    let mut doc = json!({
                        "type": "document",
                        "source": { "type": "base64", "media_type": "application/pdf", "data": blob },
                    });
                    let decoded = crate::images::uri_path(uri);
                    if let Some(title) =
                        Path::new(&decoded).file_name().and_then(|n| n.to_str()).filter(|t| !t.is_empty())
                    {
                        doc["title"] = json!(title);
                    }
                    content.push(doc);
                } else if let Some(text) = r.get("text").and_then(Value::as_str) {
                    content.push(json!({ "type": "text", "text": link(uri) }));
                    context.push(
                        json!({ "type": "text", "text": format!("\n<context ref=\"{uri}\">\n{text}\n</context>") }),
                    );
                } else if !uri.is_empty() {
                    content.push(json!({ "type": "text", "text": link(uri) }));
                }
            }
            "image" if !s("data").is_empty() => content.push(json!({
                "type": "image", "source": { "type": "base64", "data": s("data"), "media_type": s("mimeType") },
            })),
            "image" if s("uri").starts_with("http") => {
                content.push(json!({ "type": "image", "source": { "type": "url", "url": s("uri") } }))
            }
            _ => {}
        }
    }
    content.extend(context);
    let _ = steer;
    json!({
        "type": "user",
        "uuid": uuid,
        "session_id": "",
        "parent_tool_use_id": Value::Null,
        "origin": { "kind": "human" },
        "message": { "role": "user", "content": content },
    })
}

/// A file reference as Claude Code's `@` mention.
fn link(uri: &str) -> String {
    match uri.strip_prefix("file://") {
        Some(path) => format!("[@{}]({uri})", path.rsplit('/').next().unwrap_or(path)),
        None => uri.to_owned(),
    }
}

/// A fresh message or session uuid; steers end with [`history::STEER_MARK`], others never.
fn new_uuid(steer: bool) -> String {
    loop {
        let mut id = uuid::Uuid::new_v4().to_string();
        if steer {
            id.replace_range(id.len() - history::STEER_MARK.len().., history::STEER_MARK);
            return id;
        }
        if !id.ends_with(history::STEER_MARK) {
            return id;
        }
    }
}

fn strings(v: Option<&Value>) -> Vec<String> {
    v.and_then(Value::as_array).into_iter().flatten().filter_map(|s| s.as_str().map(str::to_owned)).collect()
}

/// The title in a session's transcript (or that of the session it continues).
fn chain_title(session: &Session) -> Option<String> {
    history::title(&transcript_entries(session)?)
}

fn transcript_entries(session: &Session) -> Option<Vec<Value>> {
    let shim = session.shim()?;
    let path = shim.transcript(&session.cwd, &session.id).filter(|p| p.exists())?;
    history::read(&path).ok()
}

fn start_json(start: &Start) -> Value {
    match start {
        Start::New { id } => json!({ "new": id }),
        Start::Resume { id, at } => json!({ "resume": id, "at": at }),
        Start::Fork { from, id, at } => json!({ "fork": from, "id": id, "at": at }),
    }
}

fn start_from_json(v: &Value) -> Option<Start> {
    let s = |k: &str| v.get(k).and_then(Value::as_str).map(str::to_owned);
    if let Some(id) = s("new") {
        return Some(Start::New { id });
    }
    if let Some(id) = s("resume") {
        return Some(Start::Resume { id, at: s("at") });
    }
    Some(Start::Fork { from: s("fork")?, id: s("id")?, at: s("at") })
}

/// Writes `json` to a new file only this user can read (removed when the path is dropped).
fn write_mcp_config(json: &str) -> std::io::Result<tempfile::TempPath> {
    let mut file = tempfile::Builder::new().prefix("openidea-mcp-").suffix(".json").tempfile()?;
    std::io::Write::write_all(&mut file, json.as_bytes())?;
    Ok(file.into_temp_path())
}

/// The servers switched off for the session (`_meta.openidea.mcpServersOff`) as Claude Code
/// permission rules that deny all of a server's tools (`mcp__<server>`), so a server of
/// Claude Code's own configuration stays off too.
/// Combines `skillOverrides` from `_meta.openidea.skills.claudeSettings` with
/// `autoMemoryEnabled` from `_meta.openidea.memory` into one `--settings` JSON.
fn build_cli_settings(skills: Option<&Value>, memory: Option<&Value>) -> Option<String> {
    let mut root = skills
        .and_then(|s| s.get("claudeSettings"))
        .and_then(Value::as_str)
        .and_then(|raw| serde_json::from_str::<serde_json::Map<String, Value>>(raw).ok())
        .unwrap_or_default();

    if let Some(auto) = memory.and_then(|m| m.get("claudeAutoMemory")).and_then(Value::as_bool) {
        root.insert("autoMemoryEnabled".into(), json!(auto));
    }

    (!root.is_empty()).then(|| serde_json::to_string(&Value::Object(root)).expect("settings serialize"))
}

/// The session's `additionalDirectories`: the workspace's other roots.
fn additional_dirs(params: &Value) -> Vec<String> {
    let dirs = params.get("additionalDirectories").and_then(Value::as_array);
    dirs.into_iter().flatten().filter_map(Value::as_str).map(str::to_owned).collect()
}

fn mcp_off(params: &Value) -> Vec<String> {
    params
        .pointer("/_meta/openidea/mcpServersOff")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(|name| {
            let name: String =
                name.chars().map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' }).collect();
            format!("mcp__{name}")
        })
        .collect()
}

/// ACP `mcpServers` as Claude Code's `--mcp-config` JSON (`None` when there are none).
fn mcp_config(params: &Value) -> Option<String> {
    let servers = params.get("mcpServers")?.as_array()?;
    let pairs = |v: Option<&Value>| -> serde_json::Map<String, Value> {
        v.and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|p| Some((p.get("name")?.as_str()?.to_owned(), p.get("value")?.clone())))
            .collect()
    };
    let mut out = serde_json::Map::new();
    for server in servers {
        let Some(name) = server.get("name").and_then(Value::as_str) else { continue };
        let entry = match server.get("type").and_then(Value::as_str) {
            Some(kind @ ("http" | "sse")) => {
                json!({ "type": kind, "url": server.get("url"), "headers": pairs(server.get("headers")) })
            }
            _ => json!({
                "command": server.get("command"),
                "args": server.get("args").cloned().unwrap_or_else(|| json!([])),
                "env": pairs(server.get("env")),
            }),
        };
        out.insert(name.to_owned(), entry);
    }
    (!out.is_empty()).then(|| json!({ "mcpServers": out }).to_string())
}

fn create_private_dir(dir: &Path) -> std::io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(dir)
}
