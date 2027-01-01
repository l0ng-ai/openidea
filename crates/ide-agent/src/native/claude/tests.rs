//! The shim against recorded Claude Code sessions, and its pure translations.
//!
//! Fixtures under `tests/fixtures/claude/` hold what went over the CLI's stdio in a real
//! session driven through the shim: `{"launch": [args]}` starts a process, then
//! `{"from": "shim"|"cli", "msg": …}` frames in order. Replaying plays the CLI's side
//! back, waiting for each frame the shim sends before it sends what followed it.
//! Re-record with `cargo test -p ide-agent record_claude_fixtures -- --ignored` (needs a
//! signed-in `claude`; uses Haiku).

use super::*;
use crate::conversation::Conversation;
use crate::model::{AgentSubagentContext, AgentSubagentStatus};
use crate::{AgentEntry, AgentTokens, AgentToolStatus, timeline::Timeline};
use std::collections::VecDeque;
use std::future::Future;
use std::pin::Pin;
use tokio::io::AsyncBufReadExt;

const FIXTURES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/claude");
const WAIT: Duration = Duration::from_secs(20);

// ---------- the client side ----------

#[derive(Default)]
struct Seen {
    /// `(sessionId, update)`.
    updates: Vec<(String, Value)>,
    /// `session/request_permission` params.
    asked: Vec<Value>,
    /// Steer notifications: `(method, id, how many updates came before it)`.
    steers: Vec<(String, String, usize)>,
}

struct TestClient {
    seen: Arc<Mutex<Seen>>,
    /// Option ids to choose, in order (`None`: cancel).
    answers: Arc<Mutex<VecDeque<Option<&'static str>>>>,
}

impl Handler for TestClient {
    fn on_notification(&self, method: &str, params: Value) {
        let mut seen = self.seen.lock();
        if method == "session/update" {
            let session = params["sessionId"].as_str().unwrap_or_default().to_owned();
            seen.updates.push((session, params["update"].clone()));
        } else if method.starts_with("_openidea/steer_") {
            let at = seen.updates.len();
            seen.steers.push((method.to_owned(), params["id"].as_str().unwrap_or_default().to_owned(), at));
        }
    }

    fn on_request(&self, method: &str, params: Value) -> Result<Value, (i64, String)> {
        assert_eq!(method, "session/request_permission");
        self.seen.lock().asked.push(params);
        Ok(match self.answers.lock().pop_front().flatten() {
            Some(id) => json!({ "outcome": { "outcome": "selected", "optionId": id } }),
            None => json!({ "outcome": { "outcome": "cancelled" } }),
        })
    }
}

struct Harness {
    cli: Arc<dyn Cli>,
    config_dir: PathBuf,
    pending_dir: PathBuf,
    cwd: PathBuf,
    args: Vec<String>,
    client: Peer,
    seen: Arc<Mutex<Seen>>,
    answers: Arc<Mutex<VecDeque<Option<&'static str>>>>,
    /// Against the real CLI.
    recording: bool,
}

impl Harness {
    async fn connect(
        cli: Arc<dyn Cli>,
        config_dir: PathBuf,
        pending_dir: PathBuf,
        cwd: PathBuf,
        args: Vec<String>,
    ) -> Self {
        let seen = Arc::new(Mutex::new(Seen::default()));
        let answers = Arc::new(Mutex::new(VecDeque::new()));
        let config = Config {
            program: "claude".into(),
            args: args.clone(),
            env: Vec::new(),
            config_dir: Some(config_dir.clone()),
            pending_dir: pending_dir.clone(),
            cwd: cwd.clone(),
            remote: false,
        };
        let shim = Shim::new(config, cli.clone(), Arc::new(|line| eprintln!("[claude] {line}")));
        let pid = shim.pid.clone();
        let client = super::super::serve_with_pid(
            shim,
            Arc::new(TestClient { seen: seen.clone(), answers: answers.clone() }),
            pid,
        );
        let init: Value = client
            .request("initialize", json!({ "protocolVersion": 1, "clientCapabilities": { "subagents": {} } }), None)
            .await
            .unwrap();
        assert_eq!(init["agentCapabilities"]["loadSession"], true);
        Self { cli, config_dir, pending_dir, cwd, args, client, seen, answers, recording: false }
    }

    /// A new connection to the same CLI and directories (the app restarted).
    async fn reconnect(&self) -> Self {
        self.client.kill();
        let h = Self::connect(
            self.cli.clone(),
            self.config_dir.clone(),
            self.pending_dir.clone(),
            self.cwd.clone(),
            self.args.clone(),
        )
        .await;
        Self { recording: self.recording, ..h }
    }

    async fn request(&self, method: &str, params: Value) -> Result<Value, RpcError> {
        tokio::time::timeout(Duration::from_secs(180), self.client.request(method, params, None))
            .await
            .unwrap_or(Err(RpcError::Timeout))
    }

    async fn new_session(&self) -> String {
        let r = self.request("session/new", json!({ "cwd": self.cwd, "mcpServers": [] })).await.unwrap();
        r["sessionId"].as_str().unwrap().to_owned()
    }

    async fn prompt(&self, session: &str, text: &str) -> Result<Value, RpcError> {
        self.request("session/prompt", json!({ "sessionId": session, "prompt": [{ "type": "text", "text": text }] }))
            .await
    }

    fn answer(&self, answers: &[Option<&'static str>]) {
        self.answers.lock().extend(answers.iter().copied());
    }

    /// Waits for the trailing updates of a turn (they are delivered on their own thread).
    async fn settle(&self) {
        tokio::time::sleep(Duration::from_millis(150)).await;
    }

    fn updates(&self, session: &str, kind: &str) -> Vec<Value> {
        self.seen
            .lock()
            .updates
            .iter()
            .filter(|(s, u)| s == session && u["sessionUpdate"] == kind)
            .map(|(_, u)| u.clone())
            .collect()
    }

    fn text(&self, session: &str, kind: &str) -> String {
        self.updates(session, kind).iter().filter_map(|u| u["content"]["text"].as_str()).collect()
    }
}

// ---------- scenarios: recorded against the real CLI, replayed in tests ----------

type Outcome = Vec<(String, Result<Value, String>)>;

fn outcome(label: &str, r: Result<Value, RpcError>) -> (String, Result<Value, String>) {
    let r = r.map_err(|e| match e {
        RpcError::Server { message, data, .. } => format!("{message} {}", data.unwrap_or_default()),
        e => e.to_string(),
    });
    (label.to_owned(), r)
}

async fn simple(h: &Harness) -> (Outcome, String) {
    let s = h.new_session().await;
    let r = h.prompt(&s, "Reply with exactly: hello there").await;
    (vec![outcome("prompt", r)], s)
}

async fn multi_turn(h: &Harness) -> (Outcome, String) {
    let s = h.new_session().await;
    let a = h.prompt(&s, "Remember the word PEACH. Reply with just OK.").await;
    let b = h.prompt(&s, "Which word did I ask you to remember? Reply with just the word.").await;
    (vec![outcome("first", a), outcome("second", b)], s)
}

async fn tool_approval(h: &Harness) -> (Outcome, String) {
    let s = h.new_session().await;
    h.answer(&[Some("allow"), Some("reject")]);
    let r = h
        .prompt(
            &s,
            "Use the Write tool to create notes.txt containing exactly 'one'. Then use the Edit tool to \
             replace 'one' with 'two' in it. One tool at a time, no other tools. If a tool is refused, stop \
             and say so in one sentence.",
        )
        .await;
    (vec![outcome("prompt", r)], s)
}

async fn interrupt(h: &Harness) -> (Outcome, String) {
    let s = h.new_session().await;
    let prompt = h.prompt(&s, "Count from 1 to 300, one number per line.");
    let cancel = async {
        tokio::time::sleep(Duration::from_millis(30)).await;
        h.client.notify("session/cancel", json!({ "sessionId": s })).unwrap();
    };
    let (r, ()) = tokio::join!(prompt, cancel);
    // The session still works.
    let again = h.prompt(&s, "Reply with exactly: still here").await;
    (vec![outcome("cancelled", r), outcome("again", again)], s)
}

fn banana(session: &str) -> Value {
    json!({ "sessionId": session, "id": "s1", "prompt": [{ "type": "text", "text": "Also end your answer with the word BANANA." }] })
}

async fn steer(h: &Harness) -> (Outcome, String) {
    let s = h.new_session().await;
    let prompt = h.prompt(&s, "Run the Bash command `sleep 3 && echo done`, then tell me its output in one line.");
    let steer = async {
        tokio::time::sleep(Duration::from_millis(2500)).await;
        h.request("_openidea/steer", banana(&s)).await
    };
    let (r, steered) = tokio::join!(prompt, steer);
    (vec![outcome("prompt", r), outcome("steer", steered)], s)
}

/// Stops the turn while a steered message waits for the running tool.
async fn steer_stop(h: &Harness) -> (Outcome, String) {
    let s = h.new_session().await;
    let prompt = h.prompt(&s, "Run the Bash command `sleep 5 && echo done`, then tell me its output in one line.");
    let steer_and_stop = async {
        tokio::time::sleep(Duration::from_millis(3000)).await;
        let steered = h.request("_openidea/steer", banana(&s)).await;
        tokio::time::sleep(Duration::from_millis(500)).await;
        h.client.notify("session/cancel", json!({ "sessionId": s })).unwrap();
        steered
    };
    let (r, steered) = tokio::join!(prompt, steer_and_stop);
    if h.recording {
        // Long enough for the CLI to run the steered message, had it kept it.
        tokio::time::sleep(Duration::from_secs(8)).await;
    }
    (vec![outcome("prompt", r), outcome("steer", steered)], s)
}

/// Asks Claude to take a steered message at once while it waits for a long tool.
async fn steer_send_now(h: &Harness) -> (Outcome, String) {
    let s = h.new_session().await;
    let prompt = h.prompt(&s, "Run the Bash command `sleep 10 && echo done`, then tell me its output in one line.");
    let steer_then_now = async {
        tokio::time::sleep(Duration::from_millis(3000)).await;
        let steered = h.request("_openidea/steer", banana(&s)).await;
        tokio::time::sleep(Duration::from_millis(500)).await;
        let now = h.request("_openidea/steer_now", json!({ "sessionId": s, "id": "s1" })).await;
        (steered, now)
    };
    let (r, (steered, now)) = tokio::join!(prompt, steer_then_now);
    if h.recording {
        tokio::time::sleep(Duration::from_secs(5)).await;
    }
    (vec![outcome("prompt", r), outcome("steer", steered), outcome("now", now)], s)
}

async fn subagent(h: &Harness) -> (Outcome, String) {
    let s = h.new_session().await;
    h.answer(&[Some("allow"), Some("allow")]);
    let r = h
        .prompt(
            &s,
            "Use the Agent tool exactly once (subagent_type general-purpose, model haiku, run_in_background false) \
             with the prompt: 'Run the Bash command `echo sub` and reply with its output only.' Then tell me \
             what it said.",
        )
        .await;
    if h.recording {
        // A background subagent reports after the turn.
        tokio::time::sleep(Duration::from_secs(8)).await;
    }
    (vec![outcome("prompt", r)], s)
}

/// Prompts, then loads the session in a new connection and prompts again.
async fn resume(h: &Harness) -> (Outcome, String) {
    let s = h.new_session().await;
    let a = h.prompt(&s, "Remember the word MANGO. Reply with just OK.").await;
    h.settle().await;
    let h2 = h.reconnect().await;
    on_reload(&h2, &s);
    let loaded = h2.request("session/load", json!({ "sessionId": s, "cwd": h2.cwd, "mcpServers": [] })).await;
    let b = h2.prompt(&s, "Which word did I ask you to remember? Reply with just the word.").await;
    h2.settle().await;
    // The second connection's updates, for the assertions.
    *h.seen.lock() = std::mem::take(&mut *h2.seen.lock());
    (vec![outcome("first", a), outcome("load", loaded), outcome("second", b)], s)
}

type ScenarioFn = for<'a> fn(&'a Harness) -> Pin<Box<dyn Future<Output = (Outcome, String)> + Send + 'a>>;

const SCENARIOS: &[(&str, ScenarioFn)] = &[
    ("simple", |h| Box::pin(simple(h))),
    ("multi_turn", |h| Box::pin(multi_turn(h))),
    ("tool_approval", |h| Box::pin(tool_approval(h))),
    ("interrupt", |h| Box::pin(interrupt(h))),
    ("steer", |h| Box::pin(steer(h))),
    ("steer_stop", |h| Box::pin(steer_stop(h))),
    ("steer_send_now", |h| Box::pin(steer_send_now(h))),
    ("subagent", |h| Box::pin(subagent(h))),
    ("resume", |h| Box::pin(resume(h))),
];

fn scenario(name: &str) -> ScenarioFn {
    SCENARIOS.iter().find(|(n, _)| *n == name).unwrap().1
}

/// Before a reload in a replay: the session's transcript, as it was recorded.
fn on_reload(h: &Harness, session: &str) {
    let fixture = Path::new(FIXTURES).join("resume.transcript.jsonl");
    if !h.recording && fixture.exists() {
        let dir = h.config_dir.join("projects").join(history::escape(&h.cwd));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::copy(fixture, dir.join(format!("{session}.jsonl"))).unwrap();
    }
}

// ---------- replaying ----------

#[derive(Clone)]
enum Frame {
    Launch(Vec<String>),
    Shim(Value),
    Cli(Value),
}

fn load_fixture(name: &str) -> Vec<Vec<Frame>> {
    let path = Path::new(FIXTURES).join(format!("{name}.jsonl"));
    let text = std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
    let mut out: Vec<Vec<Frame>> = Vec::new();
    for line in text.lines().filter(|l| !l.trim().is_empty()) {
        let v: Value = serde_json::from_str(line).unwrap();
        if let Some(args) = v.get("launch") {
            out.push(vec![Frame::Launch(strings(Some(args)))]);
        } else if let Some(last) = out.last_mut() {
            last.push(match v["from"].as_str() {
                Some("shim") => Frame::Shim(v["msg"].clone()),
                _ => Frame::Cli(v["msg"].clone()),
            });
        }
    }
    out
}

/// What a frame is, for matching the shim's frames to the recorded ones.
fn frame_kind(m: &Value) -> String {
    let sub = m.pointer("/request/subtype").and_then(Value::as_str).unwrap_or_default();
    format!("{}/{sub}", m["type"].as_str().unwrap_or_default())
}

/// Plays the CLI's side of recorded processes.
struct Replay {
    processes: Mutex<VecDeque<Vec<Frame>>>,
    /// What the shim sent, per process.
    sent: Arc<Mutex<Vec<Vec<Value>>>>,
    launched: Mutex<Vec<Vec<String>>>,
    errors: Arc<Mutex<Vec<String>>>,
    /// Each process's kill token.
    kills: Mutex<Vec<CancellationToken>>,
}

impl Cli for Replay {
    fn launch(&self, launch: &Launch, _: OnStderr) -> std::io::Result<cli::CliIo> {
        let mut frames =
            self.processes.lock().pop_front().ok_or_else(|| std::io::Error::other("no more recorded processes"))?;
        if let Some(Frame::Launch(recorded)) = frames.first() {
            // The same flags (the recording passed `--model haiku`; ids differ).
            let flags = |args: &[String]| {
                args.iter().filter(|a| a.starts_with("--") && *a != "--model").cloned().collect::<Vec<_>>()
            };
            if flags(recorded) != flags(&launch.args) {
                self.errors.lock().push(format!("launched with {:?}, recorded {recorded:?}", launch.args));
            }
            frames.remove(0);
        }
        self.launched.lock().push(launch.args.clone());
        let (shim_in, cli_in) = tokio::io::duplex(1 << 20);
        let (mut cli_out, shim_out) = tokio::io::duplex(1 << 20);
        let kill = CancellationToken::new();
        self.kills.lock().push(kill.clone());
        let (sent, errors, token) = (self.sent.clone(), self.errors.clone(), kill.clone());
        sent.lock().push(Vec::new());
        tokio::spawn(async move {
            let mut lines = BufReader::new(cli_in).lines();
            let mut subs: Vec<(String, String)> = Vec::new();
            for frame in frames {
                match frame {
                    Frame::Launch(_) => {}
                    Frame::Cli(msg) => {
                        let mut line = msg.to_string();
                        for (from, to) in &subs {
                            line = line.replace(from.as_str(), to);
                        }
                        if cli_out.write_all(format!("{line}\n").as_bytes()).await.is_err() {
                            return;
                        }
                    }
                    Frame::Shim(expected) => {
                        let got = tokio::select! {
                            l = tokio::time::timeout(WAIT, lines.next_line()) => l,
                            _ = token.cancelled() => return,
                        };
                        let Ok(Ok(Some(line))) = got else {
                            errors.lock().push(format!("the shim never sent {}", frame_kind(&expected)));
                            return;
                        };
                        let got: Value = serde_json::from_str(&line).unwrap();
                        if frame_kind(&got) != frame_kind(&expected) {
                            errors.lock().push(format!("expected {}, the shim sent {line}", frame_kind(&expected)));
                        }
                        for key in ["/request_id", "/uuid"] {
                            if let (Some(from), Some(to)) = (
                                expected.pointer(key).and_then(Value::as_str),
                                got.pointer(key).and_then(Value::as_str),
                            ) && from != to
                            {
                                subs.push((from.to_owned(), to.to_owned()));
                            }
                        }
                        sent.lock().last_mut().unwrap().push(got);
                    }
                }
            }
            // The recorded process lived on until it was stopped.
            loop {
                tokio::select! {
                    l = lines.next_line() => match l {
                        Ok(Some(line)) => {
                            if let Ok(v) = serde_json::from_str::<Value>(&line) {
                                sent.lock().last_mut().unwrap().push(v);
                            }
                        }
                        _ => break,
                    },
                    _ = token.cancelled() => break,
                }
            }
            token.cancelled().await;
            drop(cli_out);
        });
        Ok(cli::CliIo {
            stdin: Box::pin(shim_in),
            stdout: Box::pin(shim_out),
            kill,
            stop_with_commands: None,
            pid: None,
        })
    }
}

struct Replayed {
    h: Harness,
    outcome: Outcome,
    session: String,
    cli: Arc<Replay>,
    _dirs: (tempfile::TempDir, tempfile::TempDir),
}

impl Replayed {
    fn result(&self, label: &str) -> &Result<Value, String> {
        &self.outcome.iter().find(|(l, _)| l == label).unwrap().1
    }

    /// The tokens reported so far: `(input, cached, output)` of every update.
    fn tokens(&self) -> Vec<(u32, u32, u32)> {
        let updates = self.h.updates(&self.session, crate::TOKENS_UPDATE);
        updates.iter().map(tokens_of_update).collect()
    }

    fn stop(&self, label: &str) -> String {
        match self.result(label) {
            Ok(v) => v["stopReason"].as_str().unwrap_or_default().to_owned(),
            Err(e) => panic!("{label} failed: {e}"),
        }
    }

    /// The frames the shim sent to process `n`.
    fn sent(&self, n: usize) -> Vec<Value> {
        self.cli.sent.lock()[n].clone()
    }

    /// The steer notifications, without where they came.
    fn steers(&self) -> Vec<(String, String)> {
        self.h.seen.lock().steers.iter().map(|(method, id, _)| (method.clone(), id.clone())).collect()
    }
}

fn tokens_of_update(update: &Value) -> (u32, u32, u32) {
    let t: AgentTokens = serde_json::from_value(update["tokens"].clone()).unwrap();
    (t.input, t.cached, t.output)
}

fn replay_cli(processes: Vec<Vec<Frame>>) -> Arc<Replay> {
    Arc::new(Replay {
        processes: Mutex::new(processes.into()),
        sent: Arc::default(),
        launched: Mutex::default(),
        errors: Arc::default(),
        kills: Mutex::default(),
    })
}

async fn replay(name: &str) -> Replayed {
    replay_frames(name, load_fixture(name)).await
}

async fn replay_frames(name: &str, processes: Vec<Vec<Frame>>) -> Replayed {
    let cli = replay_cli(processes);
    let (config, cwd) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let cwd_path = std::fs::canonicalize(cwd.path()).unwrap();
    let h =
        Harness::connect(cli.clone(), config.path().into(), config.path().join("pending"), cwd_path, Vec::new()).await;
    let (outcome, session) = scenario(name)(&h).await;
    h.settle().await;
    assert!(cli.errors.lock().is_empty(), "{name}: {:?}", cli.errors.lock());
    Replayed { h, outcome, session, cli, _dirs: (config, cwd) }
}

#[tokio::test(flavor = "multi_thread")]
async fn replay_simple() {
    let r = replay("simple").await;
    assert_eq!(r.stop("prompt"), "end_turn");
    assert!(r.h.text(&r.session, "agent_message_chunk").to_lowercase().contains("hello there"));
    // Streamed as it came, and not again from the whole message.
    assert!(
        r.h.updates(&r.session, "agent_message_chunk").len() > 1
            || r.h.text(&r.session, "agent_message_chunk").len() < 20
    );
    let usage = r.h.updates(&r.session, "usage_update");
    assert!(usage.last().is_some_and(|u| u["used"].as_u64() > Some(0) && u["size"].as_u64() > Some(0)), "{usage:?}");
    let commands = r.h.updates(&r.session, "available_commands_update");
    assert!(commands.iter().any(|c| c["availableCommands"].as_array().is_some_and(|a| !a.is_empty())));
    // The process ran as the Agent SDK runs it, with the session's id.
    let args = r.cli.launched.lock()[0].clone();
    assert!(args.windows(2).any(|w| w == ["--session-id", r.session.as_str()]), "{args:?}");
    assert!(args.contains(&"--permission-prompt-tool".to_owned()));
    assert!(!args.contains(&"--no-session-persistence".to_owned()));
    let user = r.sent(0).into_iter().find(|m| m["type"] == "user").unwrap();
    assert_eq!(user["message"]["content"][0]["text"], "Reply with exactly: hello there");
}

#[tokio::test(flavor = "multi_thread")]
async fn reports_the_subagents_of_the_session() {
    let mut processes = load_fixture("simple");
    for frame in processes.iter_mut().flatten() {
        if let Frame::Cli(message) = frame
            && let Some(init) = message.pointer_mut("/response/response").filter(|r| r.get("commands").is_some())
        {
            init["agents"] = json!([{ "name": "code-reviewer", "description": "Reviews a change", "model": "sonnet" }]);
        }
    }
    let r = replay_frames("simple", processes).await;
    let reported = r.h.updates(&r.session, crate::SUBAGENT_TYPES_UPDATE);
    assert_eq!(
        reported.last().unwrap()["subagentTypes"],
        json!([{ "name": "code-reviewer", "description": "Reviews a change" }])
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn reports_the_account_of_the_session() {
    for (account, expected) in [
        (json!({ "email": "dev@example.com", "organization": "Example" }), json!("dev@example.com")),
        (json!({ "apiKeySource": "ANTHROPIC_API_KEY" }), Value::Null),
    ] {
        let mut processes = load_fixture("simple");
        for frame in processes.iter_mut().flatten() {
            if let Frame::Cli(message) = frame
                && let Some(init) = message.pointer_mut("/response/response").filter(|r| r.get("commands").is_some())
            {
                init["account"] = account.clone();
            }
        }
        let r = replay_frames("simple", processes).await;
        let reported =
            r.h.client.request::<_, Value>("_openidea/account", json!({ "sessionId": r.session }), None).await;
        assert_eq!(reported.unwrap(), expected);
    }
}

/// The app closing the connection (an idle task released, archived or deleted) stops the
/// CLI processes of its sessions, idle ones included.
#[tokio::test(flavor = "multi_thread")]
async fn closing_the_connection_stops_the_processes() {
    let r = replay("simple").await;
    assert!(r.cli.kills.lock().iter().all(|k| !k.is_cancelled()));
    r.h.client.kill();
    let kills = r.cli.kills.lock().clone();
    tokio::time::timeout(Duration::from_secs(5), async {
        for k in kills {
            k.cancelled().await;
        }
    })
    .await
    .expect("every process was stopped");
}

#[tokio::test(flavor = "multi_thread")]
async fn sessions_without_a_title_get_one_generated() {
    let mut processes = load_fixture("simple");
    processes[0].extend([
        Frame::Shim(json!({"type": "control_request", "request_id": "req_3",
            "request": {"subtype": "generate_session_title"}})),
        Frame::Cli(json!({"type": "control_response",
            "response": {"subtype": "success", "request_id": "req_3", "response": {"title": "Say hello"}}})),
    ]);
    let cli = replay_cli(processes);
    let (config, cwd) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let cwd_path = std::fs::canonicalize(cwd.path()).unwrap();
    let h = Harness::connect(
        cli.clone(),
        config.path().into(),
        config.path().join("pending"),
        cwd_path.clone(),
        Vec::new(),
    )
    .await;
    let session = h.new_session().await;
    // The transcript Claude Code writes, without the title it gives sessions in a terminal.
    let dir = config.path().join("projects").join(history::escape(&cwd_path));
    std::fs::create_dir_all(&dir).unwrap();
    let prompt = json!({"type": "user", "uuid": "u1", "parentUuid": null,
        "message": {"role": "user", "content": "Reply with exactly: hello there"}});
    std::fs::write(dir.join(format!("{session}.jsonl")), format!("{prompt}\n")).unwrap();

    h.prompt(&session, "Reply with exactly: hello there").await.unwrap();
    let mut titles = Vec::new();
    for _ in 0..100 {
        titles = h.updates(&session, "session_info_update");
        if !titles.is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(cli.errors.lock().is_empty(), "{:?}", cli.errors.lock());
    assert_eq!(titles.iter().map(|t| t["title"].clone()).collect::<Vec<_>>(), [json!("Say hello")]);
    let sent = cli.sent.lock()[0].clone();
    let request =
        sent.iter().find(|m| m.pointer("/request/subtype") == Some(&json!("generate_session_title"))).unwrap();
    assert_eq!(request["request"]["description"], "Reply with exactly: hello there");
    assert_eq!(request["request"]["persist"], true);
}

/// The summary Claude Code writes after a compaction is a `user` entry the user never typed.
#[tokio::test(flavor = "multi_thread")]
async fn a_loaded_session_hides_its_compaction_summary() {
    let (config, cwd) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let cwd_path = std::fs::canonicalize(cwd.path()).unwrap();
    let id = "11111111-1111-4111-8111-111111111111";
    let dir = config.path().join("projects").join(history::escape(&cwd_path));
    std::fs::create_dir_all(&dir).unwrap();
    let lines = [
        json!({"type": "system", "subtype": "compact_boundary", "uuid": "b1", "parentUuid": null, "content": "Conversation compacted"}),
        json!({"type": "user", "uuid": "s1", "parentUuid": "b1", "isCompactSummary": true, "isVisibleInTranscriptOnly": true,
            "message": {"role": "user", "content": "This session is being continued from a previous conversation."}}),
        json!({"type": "user", "uuid": "u1", "parentUuid": "s1", "message": {"role": "user", "content": "after"}}),
    ];
    std::fs::write(dir.join(format!("{id}.jsonl")), lines.map(|l| l.to_string()).join("\n")).unwrap();
    let h = Harness::connect(
        replay_cli(load_fixture("simple")),
        config.path().into(),
        config.path().join("pending"),
        cwd_path.clone(),
        Vec::new(),
    )
    .await;
    let load = json!({ "sessionId": id, "cwd": cwd_path, "mcpServers": [] });
    let _: Result<Value, _> = h.client.request("session/load", load, None).await;
    let shown: Vec<Value> = h.updates(id, "user_message_chunk").iter().map(|u| u["content"]["text"].clone()).collect();
    assert_eq!(shown, [json!("after")]);
}

/// A compaction that doesn't report what the context holds now (no `post_tokens`): the
/// driver asks Claude Code, and the meter shows that instead of the count from before.
#[tokio::test(flavor = "multi_thread")]
async fn a_compaction_without_its_token_count_reads_the_context_usage() {
    let mut processes = load_fixture("simple");
    processes[0].extend([
        Frame::Cli(json!({"type": "system", "subtype": "compact_boundary",
            "compact_metadata": {"trigger": "manual", "pre_tokens": 120000}})),
        Frame::Shim(json!({"type": "control_request", "request_id": "req_3",
            "request": {"subtype": "get_context_usage"}})),
        Frame::Cli(json!({"type": "control_response", "response": {"subtype": "success", "request_id": "req_3",
            "response": {"categories": [], "totalTokens": 4200, "maxTokens": 200000, "model": "claude"}}})),
    ]);
    let cli = replay_cli(processes);
    let (config, cwd) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let cwd_path = std::fs::canonicalize(cwd.path()).unwrap();
    let h =
        Harness::connect(cli.clone(), config.path().into(), config.path().join("pending"), cwd_path, Vec::new()).await;
    let session = h.new_session().await;
    h.prompt(&session, "Reply with exactly: hello there").await.unwrap();
    let mut usage = Vec::new();
    for _ in 0..100 {
        usage = h.updates(&session, "usage_update");
        // The row's update is a second notification, sent after the usage.
        let row = h.updates(&session, "tool_call_update").pop();
        if usage.last().is_some_and(|u| u["used"] == 4200)
            && row.is_some_and(|r| r["_meta"]["openidea"]["compaction"]["postTokens"] == 4200)
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(cli.errors.lock().is_empty(), "{:?}", cli.errors.lock());
    assert_eq!(usage.last().map(|u| (u["used"].clone(), u["size"].clone())), Some((json!(4200), json!(200000))));
    // The compaction's row learns it too.
    let row = h.updates(&session, "tool_call_update").pop().unwrap();
    assert_eq!(row["_meta"]["openidea"]["compaction"]["postTokens"], 4200);
}

/// A reloaded session shows the compaction its transcript records, once.
#[tokio::test(flavor = "multi_thread")]
async fn a_loaded_session_shows_its_compaction() {
    let (config, cwd) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let cwd_path = std::fs::canonicalize(cwd.path()).unwrap();
    let id = "11111111-1111-4111-8111-111111111111";
    let dir = config.path().join("projects").join(history::escape(&cwd_path));
    std::fs::create_dir_all(&dir).unwrap();
    let lines = [
        json!({"type": "user", "uuid": "u0", "parentUuid": null, "message": {"role": "user", "content": "before"}}),
        json!({"type": "system", "subtype": "compact_boundary", "uuid": "b1", "parentUuid": null, "logicalParentUuid": "u0",
            "content": "Conversation compacted", "level": "info",
            "compactMetadata": {"trigger": "auto", "preTokens": 120000, "postTokens": 32000, "durationMs": 14000}}),
        json!({"type": "user", "uuid": "u1", "parentUuid": "b1", "message": {"role": "user", "content": "after"}}),
    ];
    std::fs::write(dir.join(format!("{id}.jsonl")), lines.map(|l| l.to_string()).join("\n")).unwrap();
    let h = Harness::connect(
        replay_cli(load_fixture("simple")),
        config.path().into(),
        config.path().join("pending"),
        cwd_path.clone(),
        Vec::new(),
    )
    .await;
    let load = json!({ "sessionId": id, "cwd": cwd_path, "mcpServers": [] });
    let _: Result<Value, _> = h.client.request("session/load", load, None).await;
    let rows = h.updates(id, "tool_call");
    assert_eq!(rows.len(), 1, "{rows:?}");
    assert_eq!(
        (rows[0]["toolCallId"].as_str(), rows[0]["status"].as_str()),
        (Some("compaction:b1"), Some("completed"))
    );
    assert_eq!(
        rows[0]["_meta"]["openidea"]["compaction"],
        json!({"preTokens": 120000, "postTokens": 32000, "durationMs": 14000})
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn replay_multi_turn() {
    let r = replay("multi_turn").await;
    assert_eq!((r.stop("first"), r.stop("second")), ("end_turn".into(), "end_turn".into()));
    assert!(r.h.text(&r.session, "agent_message_chunk").contains("PEACH"));
    // `modelUsage` counts the whole process: the second turn is what it grew by.
    assert_eq!(r.tokens(), [(31107, 14824, 103), (32811, 29923, 68)]);
}

/// A session's ultracode switch, as the recorded CLI reports it: listed because the CLI offers
/// it, turned on and off with `apply_flag_settings`, and left as it was when the CLI refuses.
#[tokio::test(flavor = "multi_thread")]
async fn the_ultracode_switch_follows_the_cli() {
    // The recorded start of a session, then the switch turned on, refused, an effort change,
    // and the switch turned off.
    let mut process = load_fixture("simple").remove(0);
    process.truncate(5);
    let request = |id: &str, settings: Value| {
        Frame::Shim(json!({"type": "control_request", "request_id": id,
            "request": {"subtype": "apply_flag_settings", "settings": settings}}))
    };
    let answer = |id: &str| {
        Frame::Cli(
            json!({"type": "control_response", "response": {"subtype": "success", "request_id": id, "response": {}}}),
        )
    };
    process.extend([
        request("req_3", json!({ "ultracode": true })),
        answer("req_3"),
        request("req_4", json!({ "ultracode": false })),
        Frame::Cli(json!({"type": "control_response", "response": {
            "subtype": "error", "request_id": "req_4", "error": "ultracode is not available for this session"}})),
        request("req_5", json!({ "effortLevel": "high" })),
        answer("req_5"),
        request("req_6", json!({ "ultracode": false })),
        answer("req_6"),
    ]);
    let cli = Arc::new(Replay {
        processes: Mutex::new(VecDeque::from([process])),
        sent: Arc::default(),
        launched: Mutex::default(),
        errors: Arc::default(),
        kills: Mutex::default(),
    });
    let (dir, cwd) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let h = Harness::connect(cli.clone(), dir.path().into(), dir.path().join("p"), cwd.path().into(), Vec::new()).await;
    let r = h.request("session/new", json!({ "cwd": h.cwd, "mcpServers": [] })).await.unwrap();
    let session = r["sessionId"].as_str().unwrap().to_owned();
    let switch = |r: &Value| {
        r["configOptions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|o| o["id"] == "ultracode")
            .map(|o| o["currentValue"].clone())
    };
    assert_eq!(switch(&r), Some(json!(false)), "{r}");

    // The IDE sends a boolean option's value as a JSON bool.
    let set = |config_id: &'static str, value: Value| {
        let session = session.clone();
        let h = &h;
        async move {
            h.request(
                "session/set_config_option",
                json!({ "sessionId": session, "configId": config_id, "value": value }),
            )
            .await
        }
    };
    let r = set("ultracode", json!(true)).await.unwrap();
    assert_eq!(switch(&r), Some(json!(true)));

    // Refused by the CLI: an error, and the switch keeps its state.
    let refused = set("ultracode", json!(false)).await;
    assert!(
        matches!(&refused, Err(RpcError::Server { message, .. }) if message.contains("not available")),
        "{refused:?}"
    );
    let r = set("effort", json!("high")).await.unwrap();
    assert_eq!(switch(&r), Some(json!(true)));

    let r = set("ultracode", json!(false)).await.unwrap();
    assert_eq!(switch(&r), Some(json!(false)));
    assert!(cli.errors.lock().is_empty(), "{:?}", cli.errors.lock());
    // What reached the CLI, in order: a JSON bool for the switch, as for the effort level.
    let sent: Vec<(String, Value)> = cli.sent.lock()[0]
        .iter()
        .skip(2)
        .map(|m| (m["request_id"].as_str().unwrap().to_owned(), m["request"]["settings"].clone()))
        .collect();
    assert_eq!(
        sent,
        [
            ("req_3".into(), json!({ "ultracode": true })),
            ("req_4".into(), json!({ "ultracode": false })),
            ("req_5".into(), json!({ "effortLevel": "high" })),
            ("req_6".into(), json!({ "ultracode": false })),
        ]
    );
}

/// Claude Code answers for a model it doesn't list: it runs and stays listed, or its refusal is
/// returned and the session keeps the model it had.
#[tokio::test(flavor = "multi_thread")]
async fn a_model_claude_code_does_not_list_is_sent_as_typed() {
    let mut process = load_fixture("simple").remove(0);
    process.truncate(5);
    let request = |id: &str, model: &str| {
        Frame::Shim(json!({"type": "control_request", "request_id": id,
            "request": {"subtype": "set_model", "model": model}}))
    };
    process.extend([
        request("req_3", "relay/glm-6"),
        Frame::Cli(json!({"type": "control_response", "response": {
            "subtype": "success", "request_id": "req_3", "response": {}}})),
        request("req_4", "typo"),
        Frame::Cli(json!({"type": "control_response", "response": {
            "subtype": "error", "request_id": "req_4", "error": "model typo not found"}})),
        request("req_5", "relay/glm-6"),
        Frame::Cli(json!({"type": "control_response", "response": {
            "subtype": "success", "request_id": "req_5", "response": {}}})),
    ]);
    let cli = replay_cli(vec![process]);
    let (dir, cwd) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let h = Harness::connect(cli.clone(), dir.path().into(), dir.path().join("p"), cwd.path().into(), Vec::new()).await;
    let r = h.request("session/new", json!({ "cwd": h.cwd, "mcpServers": [] })).await.unwrap();
    let session = r["sessionId"].as_str().unwrap().to_owned();
    let set = |model: &'static str| {
        h.request("session/set_config_option", {
            let mut params = json!({ "sessionId": session, "configId": "model", "value": model });
            params["_meta"] = json!({ "openidea": { "unlistedModel": true } });
            params
        })
    };
    for _ in 0..2 {
        let r = set("relay/glm-6").await.unwrap();
        let options = r["configOptions"].as_array().unwrap();
        let model = options.iter().find(|o| o["id"] == "model").unwrap();
        assert_eq!(model["currentValue"], "relay/glm-6");
        let listed = model["options"].as_array().unwrap().iter().filter(|v| v["value"] == "relay/glm-6").count();
        assert_eq!(listed, 1);
        assert!(!options.iter().any(|o| o["id"] == "effort"), "no effort is made up for it");
        if cli.sent.lock()[0].len() < 5 {
            let refused = set("typo").await;
            assert!(
                matches!(&refused, Err(RpcError::Server { message, .. }) if message.contains("model typo not found")),
                "{refused:?}"
            );
        }
    }
    assert!(cli.errors.lock().is_empty(), "{:?}", cli.errors.lock());
}

/// A Claude Code that doesn't offer ultracode for the session lists no switch and refuses the choice.
#[tokio::test(flavor = "multi_thread")]
async fn without_ultracode_the_switch_is_not_listed() {
    let mut process = load_fixture("simple").remove(0);
    process.truncate(5);
    // Claude Code that predates the field, and one that reports it unavailable.
    for applied in [
        json!({ "model": "claude-haiku-5-5", "effort": "medium" }),
        json!({ "model": "claude-haiku-5-5", "ultracode": false, "ultracodeAvailable": false }),
    ] {
        if let Some(Frame::Cli(reply)) = process.get_mut(4) {
            reply["response"]["response"] = json!({ "applied": applied });
        }
        let cli = Arc::new(Replay {
            processes: Mutex::new(VecDeque::from([process.clone()])),
            sent: Arc::default(),
            launched: Mutex::default(),
            errors: Arc::default(),
            kills: Mutex::default(),
        });
        let (dir, cwd) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let h =
            Harness::connect(cli.clone(), dir.path().into(), dir.path().join("p"), cwd.path().into(), Vec::new()).await;
        let r = h.request("session/new", json!({ "cwd": h.cwd, "mcpServers": [] })).await.unwrap();
        assert!(!r["configOptions"].as_array().unwrap().iter().any(|o| o["id"] == "ultracode"), "{applied}: {r}");
        // The choice is refused here, before anything reaches the CLI.
        let refused = h
            .request(
                "session/set_config_option",
                json!({ "sessionId": r["sessionId"].as_str().unwrap(), "configId": "ultracode", "value": true }),
            )
            .await;
        assert!(
            matches!(&refused, Err(RpcError::Server { message, .. }) if message == "ultracode has no value true"),
            "{applied}: {refused:?}"
        );
        assert!(
            cli.sent.lock()[0]
                .iter()
                .all(|m| m.pointer("/request/subtype").and_then(Value::as_str) != Some("apply_flag_settings")),
            "{applied}"
        );
        assert!(cli.errors.lock().is_empty(), "{:?}", cli.errors.lock());
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn replay_tool_approval() {
    let r = replay("tool_approval").await;
    assert_eq!(r.stop("prompt"), "end_turn");
    let asked = r.h.seen.lock().asked.clone();
    assert_eq!(asked.len(), 2, "{asked:?}");
    assert_eq!(asked[0]["toolCall"]["kind"], "edit");
    assert!(asked[0]["toolCall"]["title"].as_str().unwrap().starts_with("Write"));
    let kinds: Vec<&str> =
        asked[0]["options"].as_array().unwrap().iter().map(|o| o["kind"].as_str().unwrap()).collect();
    assert_eq!(kinds, ["allow_once", "allow_always", "reject_once"]);
    let calls = r.h.updates(&r.session, "tool_call");
    let write = calls.iter().find(|c| c["title"].as_str().is_some_and(|t| t.starts_with("Write"))).unwrap();
    let id = write["toolCallId"].as_str().unwrap();
    let done: Vec<Value> =
        r.h.updates(&r.session, "tool_call_update").into_iter().filter(|u| u["toolCallId"] == id).collect();
    assert!(done.iter().any(|u| u["status"] == "completed"
        && u["content"][0]["type"] == "diff"
        && u["content"][0]["newText"] == "one"));
    let edit =
        r.h.updates(&r.session, "tool_call_update")
            .into_iter()
            .find(|u| u["status"] == "failed" && u["toolCallId"] != id);
    assert!(edit.is_some(), "the refused edit failed");
    // The CLI got an allow, then a deny.
    let answers: Vec<Value> = r
        .sent(0)
        .into_iter()
        .filter(|m| m["type"] == "control_response")
        .map(|m| m["response"]["response"]["behavior"].clone())
        .collect();
    assert_eq!(answers, [json!("allow"), json!("deny")]);
}

#[tokio::test(flavor = "multi_thread")]
async fn replay_interrupt() {
    let r = replay("interrupt").await;
    assert_eq!(r.stop("cancelled"), "cancelled");
    assert_eq!(r.stop("again"), "end_turn");
    assert!(r.sent(0).iter().any(|m| m["request"]["subtype"] == "interrupt"));
    // The first turn was stopped before it used anything.
    assert_eq!(r.tokens(), [(0, 0, 0), (31169, 14824, 23)]);
}

const TAKEN: &str = "_openidea/steer_taken";
const DROPPED: &str = "_openidea/steer_dropped";

#[tokio::test(flavor = "multi_thread")]
async fn replay_steer() {
    let r = replay("steer").await;
    assert_eq!(r.result("steer"), &Ok(json!({ "waits": true })));
    assert_eq!(r.stop("prompt"), "end_turn");
    assert!(r.h.text(&r.session, "agent_message_chunk").contains("BANANA"));
    let steer = r.sent(0).into_iter().filter(|m| m["type"] == "user").nth(1).unwrap();
    assert_eq!(steer["priority"], "next");
    assert!(steer["uuid"].as_str().unwrap().ends_with(history::STEER_MARK));
    // Reported although the turn ended with the steer, just before its result.
    assert_eq!(r.tokens(), [(99077, 68953, 233)]);
    // Taken when the tool finished, before the answer that heeds it.
    let seen = r.h.seen.lock();
    let [(method, id, at)] = seen.steers.as_slice() else { panic!("{:?}", seen.steers) };
    assert_eq!((method.as_str(), id.as_str()), (TAKEN, "s1"));
    let (before, after) = seen.updates.split_at(*at);
    assert!(before.iter().any(|(_, u)| u["sessionUpdate"] == "tool_call_update" && u["status"] == "completed"));
    let text = |updates: &[(String, Value)]| -> String {
        updates.iter().filter_map(|(_, u)| u["content"]["text"].as_str()).collect()
    };
    assert!(!text(before).contains("BANANA") && text(after).contains("BANANA"));
}

#[tokio::test(flavor = "multi_thread")]
async fn replay_steer_stop() {
    let r = replay("steer_stop").await;
    assert_eq!(r.result("steer"), &Ok(json!({ "waits": true })));
    assert_eq!(r.stop("prompt"), "cancelled");
    assert!(!r.h.text(&r.session, "agent_message_chunk").contains("BANANA"));
    let interrupt = r.sent(0).into_iter().find(|m| m["request"]["subtype"] == "interrupt").unwrap();
    assert_eq!(interrupt["request"]["cancel_queued"], true);
    assert_eq!(r.steers(), [(DROPPED.to_owned(), "s1".to_owned())]);
}

#[tokio::test(flavor = "multi_thread")]
async fn replay_steer_send_now() {
    let r = replay("steer_send_now").await;
    assert_eq!(r.result("steer"), &Ok(json!({ "waits": true })));
    assert!(r.result("now").as_ref().is_ok_and(|now| now["send_now"] == "delivering"), "{:?}", r.result("now"));
    assert_eq!(r.stop("prompt"), "end_turn");
    let sent = r.sent(0);
    let steer = sent.iter().filter(|m| m["type"] == "user").nth(1).unwrap();
    let interrupt = sent.iter().find(|m| m["request"]["subtype"] == "interrupt").unwrap();
    assert_eq!(interrupt["request"]["send_now"], true);
    assert_eq!(interrupt["request"]["message_uuid"], steer["uuid"]);
    assert_eq!(r.steers(), [(TAKEN.to_owned(), "s1".to_owned())]);
    // The interrupted request, the one that took the steer, and what Claude did on its own
    // when a background task ended.
    assert_eq!(r.tokens(), [(29792, 13631, 90), (68526, 63253, 393), (68874, 68134, 237)]);
    // The last ones come before that run's end, after which a queued prompt may start.
    let seen = r.h.seen.lock();
    let last = |kind: &str| seen.updates.iter().rposition(|(_, u)| u["sessionUpdate"] == kind);
    assert!(last(crate::TOKENS_UPDATE) < last(SESSION_STATE_UPDATE));
}

/// A turn that ends while Claude Code still holds a steer withdraws it, so it can't run on
/// its own later, and the client hears it was dropped.
#[tokio::test(flavor = "multi_thread")]
async fn steers_claude_never_took_are_withdrawn_when_the_turn_ends() {
    let mut process = load_fixture("steer").remove(0);
    let steer = process
        .iter()
        .find_map(|f| match f {
            Frame::Shim(m) if m["priority"] == "next" => m["uuid"].as_str().map(str::to_owned),
            _ => None,
        })
        .unwrap();
    // The CLI never starts it, and its result names no message.
    process.retain(|f| !matches!(f, Frame::Cli(m) if m["command_uuid"] == steer.as_str()));
    let result = process.iter().position(|f| matches!(f, Frame::Cli(m) if m["type"] == "result")).unwrap();
    if let Frame::Cli(m) = &mut process[result] {
        let m = m.as_object_mut().unwrap();
        m.remove("user_message_uuids");
        m.remove("user_message_uuid");
    }
    process.splice(
        result + 1..result + 1,
        [
            Frame::Shim(json!({"type": "control_request", "request_id": "withdraw",
                "request": {"subtype": "cancel_async_message", "message_uuid": steer}})),
            Frame::Cli(
                json!({"type": "control_response", "response": {"subtype": "success", "request_id": "withdraw"}}),
            ),
        ],
    );
    let r = replay_frames("steer", vec![process]).await;
    assert_eq!(r.stop("prompt"), "end_turn");
    let sent = r.sent(0);
    let steer = &sent.iter().filter(|m| m["type"] == "user").nth(1).unwrap()["uuid"];
    let withdraw = sent.iter().find(|m| m["request"]["subtype"] == "cancel_async_message").unwrap();
    assert_eq!(&withdraw["request"]["message_uuid"], steer);
    assert_eq!(r.steers(), [(DROPPED.to_owned(), "s1".to_owned())]);
}

#[tokio::test(flavor = "multi_thread")]
async fn replay_subagent() {
    let r = replay("subagent").await;
    assert_eq!(r.stop("prompt"), "end_turn");
    let subs = r.h.updates(&r.session, "subagent_update");
    let child = subs.first().expect("a subagent")["sessionId"].as_str().unwrap().to_owned();
    assert_eq!(subs[0]["state"]["state"], "running");
    assert!(subs.iter().any(|u| u["state"]["state"] == "idle" && u["state"]["stopReason"] == "end_turn"), "{subs:?}");
    let messages = r.h.updates(&r.session, "session_message");
    assert!(messages.iter().any(|m| m["recipientSessionId"] == child));
    let answer = messages.iter().find(|m| m["senderSessionId"] == child).expect("the answer");
    assert_eq!(answer["content"][0]["text"], "sub");
    // The subagent's tokens are only in `modelUsage`: `usage` has 44,805 cached.
    assert_eq!(r.tokens(), [(115_041, 68501, 450)]);
    // Its own work is in its own session.
    assert!(!r.h.updates(&child, "tool_call").is_empty() || !r.h.updates(&child, "agent_message_chunk").is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_reloaded_session_knows_its_subagents() {
    for status in ["completed", "async_launched"] {
        let mut process = load_fixture("resume").pop().unwrap();
        let at = process.iter().position(|f| matches!(f, Frame::Cli(m) if m["type"] == "result")).unwrap();
        process.splice(
            at..at,
            [
                Frame::Cli(json!({"type": "system", "subtype": "task_started", "task_type": "local_agent",
                "task_id": "a1", "run_id": "second", "tool_use_id": "send", "is_backgrounded": true})),
                Frame::Cli(json!({"type": "control_request", "request_id": "ask", "request": {
                "subtype": "can_use_tool", "agent_id": "a1", "tool_use_id": "bash", "tool_name": "Bash",
                "input": {"command": "sleep 1"},
                "decision_reason": "confirm", "decision_reason_type": "hook"}})),
                Frame::Shim(json!({"type": "control_response"})),
            ],
        );
        let cli = replay_cli(vec![process]);
        let (config, cwd) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let cwd_path = std::fs::canonicalize(cwd.path()).unwrap();
        let dir = config.path().join("projects").join(history::escape(&cwd_path));
        std::fs::create_dir_all(&dir).unwrap();
        let launch = json!({"type": "assistant", "uuid": "u1", "message": {"role": "assistant", "content": [
            {"type": "tool_use", "id": "child", "name": "Agent", "input": {"prompt": "Reply one",
                "run_in_background": status == "async_launched"}}]}});
        let result = json!({"type": "user", "uuid": "u2", "parentUuid": "u1",
            "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "child", "content": "OK"}]},
            "toolUseResult": {"agentId": "a1", "status": status}});
        std::fs::write(dir.join("root.jsonl"), format!("{launch}\n{result}\n")).unwrap();
        let h =
            Harness::connect(cli.clone(), config.path().into(), config.path().join("p"), cwd_path, Vec::new()).await;
        h.request("session/load", json!({"sessionId": "root", "cwd": h.cwd, "mcpServers": []})).await.unwrap();
        h.prompt("root", "Continue").await.unwrap();
        assert!(cli.errors.lock().is_empty());
        let seen = h.seen.lock();
        assert_eq!(seen.asked.len(), 1);
        assert_eq!(seen.asked[0]["sessionId"], "child", "{status}");
        assert_eq!(security::explicit_ask(&seen.asked[0]), Some(&json!({"reason": "confirm"})));
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn replay_resume() {
    let r = replay("resume").await;
    assert_eq!(r.stop("first"), "end_turn");
    assert!(r.result("load").is_ok(), "{:?}", r.result("load"));
    assert_eq!(r.stop("second"), "end_turn");
    // History came back before the load answered, the prompt included.
    assert!(r.h.text(&r.session, "user_message_chunk").contains("MANGO"));
    assert!(r.h.text(&r.session, "agent_message_chunk").contains("MANGO"));
    let args = r.cli.launched.lock()[1].clone();
    assert!(args.windows(2).any(|w| w == ["--resume", r.session.as_str()]), "{args:?}");
    // The resumed process counts from zero.
    assert_eq!(r.tokens().last(), Some(&(30252, 15445, 6)));
}

#[test]
fn a_new_process_counts_its_tokens_from_zero() {
    let mut t = Translator::new("s", PathBuf::from("/w"), true);
    let mut used = |process: bool, input: u32| {
        if process {
            t.new_process([0; 3]);
        }
        let out = t.on_result(&json!({"modelUsage": {"x": {"inputTokens": input, "outputTokens": 1}}}));
        tokens_of_update(&out.last().unwrap().update).0
    };
    assert_eq!((used(true, 100), used(false, 150)), (100, 50));
    // Even when its first result is above the old process's last one.
    assert_eq!(used(true, 500), 500);
    // A process that starts over by itself.
    assert_eq!(used(false, 20), 20);
    assert!(
        t.on_result(&json!({"total_cost_usd": 0.5})).iter().all(|u| u.update["sessionUpdate"] != crate::TOKENS_UPDATE)
    );
}

/// A session used in a terminal and closed there: the resumed process counts on from the totals
/// it saved, and only what is new belongs to the turn.
#[tokio::test(flavor = "multi_thread")]
async fn a_session_resumed_from_a_terminal_counts_only_its_new_tokens() {
    let saved = json!({"claude-haiku-5-5": {"inputTokens": 100_000, "cacheReadInputTokens": 2_000_000,
        "cacheCreationInputTokens": 900_000, "outputTokens": 5_000}});
    let mut process = load_fixture("resume").remove(1);
    for frame in &mut process {
        if let Frame::Cli(msg) = frame
            && let Some(used) = msg.pointer_mut("/modelUsage/claude-haiku-5-5")
        {
            for (key, before) in saved["claude-haiku-5-5"].as_object().unwrap() {
                used[key] = json!(used[key].as_u64().unwrap() + before.as_u64().unwrap());
            }
        }
    }
    let cli = replay_cli(vec![process]);
    let (config, cwd) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let cwd = std::fs::canonicalize(cwd.path()).unwrap();
    let dir = config.path().join("projects").join(history::escape(&cwd));
    std::fs::create_dir_all(&dir).unwrap();
    let transcript = std::fs::read_to_string(Path::new(FIXTURES).join("resume.transcript.jsonl")).unwrap();
    let totals = json!({"type": "cost-state", "sessionId": "root", "modelUsage": saved});
    std::fs::write(dir.join("root.jsonl"), format!("{}\n{totals}\n", transcript.trim_end())).unwrap();

    let h = Harness::connect(cli.clone(), config.path().into(), config.path().join("p"), cwd, Vec::new()).await;
    h.request("session/load", json!({"sessionId": "root", "cwd": h.cwd, "mcpServers": []})).await.unwrap();
    h.prompt("root", "Which word did I ask you to remember? Reply with just the word.").await.unwrap();
    h.settle().await;

    assert!(cli.errors.lock().is_empty(), "{:?}", cli.errors.lock());
    // The same turn as in `replay_resume`.
    let tokens: Vec<_> = h.updates("root", crate::TOKENS_UPDATE).iter().map(tokens_of_update).collect();
    assert_eq!(tokens, [(30252, 15445, 6)]);
}

#[tokio::test(flavor = "multi_thread")]
async fn fork_session_can_start_a_recorded_session_under_the_hosts_id() {
    /// Registering a fork must not start a process: its first prompt does.
    struct NoLaunch;
    impl Cli for NoLaunch {
        fn launch(&self, _: &Launch, _: OnStderr) -> std::io::Result<cli::CliIo> {
            panic!("session/fork must not launch the CLI")
        }
    }

    let config = tempfile::tempdir().unwrap();
    let pending = tempfile::tempdir().unwrap();
    let h = Harness::connect(
        Arc::new(NoLaunch),
        config.path().to_path_buf(),
        pending.path().to_path_buf(),
        std::env::temp_dir(),
        Vec::new(),
    )
    .await;
    let source = "11111111-1111-4111-8111-111111111111";
    let target = "22222222-2222-4222-8222-222222222222";
    let reply = h
        .request(
            "session/fork",
            json!({
                "sessionId": source,
                "cwd": h.cwd,
                "mcpServers": [],
                "_meta": { "openidea": { "forkSessionId": target } }
            }),
        )
        .await
        .unwrap();
    assert_eq!(reply["sessionId"], target);
    // The host chose this id for the fork: the next process must fork the recorded
    // session under exactly it.
    let saved: Value =
        serde_json::from_slice(&std::fs::read(pending.path().join(format!("{target}.json"))).unwrap()).unwrap();
    assert_eq!(saved, json!({ "fork": source, "id": target, "at": null }));
}

#[tokio::test(flavor = "multi_thread")]
async fn fork_session_pins_the_cut_to_the_kept_turns() {
    struct NoLaunch;
    impl Cli for NoLaunch {
        fn launch(&self, _: &Launch, _: OnStderr) -> std::io::Result<cli::CliIo> {
            panic!("session/fork must not launch the CLI")
        }
    }

    let config = tempfile::tempdir().unwrap();
    let pending = tempfile::tempdir().unwrap();
    let h = Harness::connect(
        Arc::new(NoLaunch),
        config.path().to_path_buf(),
        pending.path().to_path_buf(),
        std::env::temp_dir(),
        Vec::new(),
    )
    .await;
    let source = "11111111-1111-4111-8111-111111111111";
    // Two finished turns and a third still running.
    let dir = config.path().join("projects").join(history::escape(&h.cwd));
    std::fs::create_dir_all(&dir).unwrap();
    let mut parent = Value::Null;
    let mut lines = String::new();
    for (uuid, kind, text) in [
        ("u1", "user", "one"),
        ("a1", "assistant", "1"),
        ("u2", "user", "two"),
        ("a2", "assistant", "2"),
        ("u3", "user", "three"),
        ("a3", "assistant", "partial"),
    ] {
        let entry = json!({"type": kind, "uuid": uuid, "parentUuid": parent,
            "message": {"role": kind, "content": [{"type": "text", "text": text}]}});
        lines += &format!("{entry}\n");
        parent = json!(uuid);
    }
    std::fs::write(dir.join(format!("{source}.jsonl")), lines).unwrap();

    let fork = |target: &'static str, turns: u64| {
        h.request(
            "session/fork",
            json!({
                "sessionId": source,
                "cwd": h.cwd,
                "mcpServers": [],
                "_meta": { "openidea": { "forkSessionId": target, "forkTurns": turns } }
            }),
        )
    };
    let saved = |target: &str| -> Value {
        serde_json::from_slice(&std::fs::read(pending.path().join(format!("{target}.json"))).unwrap()).unwrap()
    };

    let target = "22222222-2222-4222-8222-222222222222";
    let reply = fork(target, 2).await.unwrap();
    assert_eq!(reply.pointer("/_meta/openidea/forkTurns"), Some(&json!(2)));
    assert_eq!(saved(target), json!({ "fork": source, "id": target, "at": "a2" }));

    // More turns than the transcript holds: left to the host to settle.
    let target = "33333333-3333-4333-8333-333333333333";
    let reply = fork(target, 4).await.unwrap();
    assert_eq!(reply.pointer("/_meta/openidea/forkTurns"), None);
    assert_eq!(saved(target), json!({ "fork": source, "id": target, "at": null }));
}

#[tokio::test(flavor = "multi_thread")]
async fn fork_session_rejects_a_requested_id_that_is_not_canonical() {
    struct NoLaunch;
    impl Cli for NoLaunch {
        fn launch(&self, _: &Launch, _: OnStderr) -> std::io::Result<cli::CliIo> {
            panic!("no process")
        }
    }

    let config = tempfile::tempdir().unwrap();
    let pending = tempfile::tempdir().unwrap();
    let h = Harness::connect(
        Arc::new(NoLaunch),
        config.path().to_path_buf(),
        pending.path().to_path_buf(),
        std::env::temp_dir(),
        Vec::new(),
    )
    .await;
    for rejected in ["../../x", "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA", ""] {
        let error = h
            .request(
                "session/fork",
                json!({
                    "sessionId": "11111111-1111-4111-8111-111111111111",
                    "cwd": h.cwd,
                    "mcpServers": [],
                    "_meta": { "openidea": { "forkSessionId": rejected } }
                }),
            )
            .await
            .expect_err("only a canonical id may name the fork");
        assert!(error.to_string().contains("canonical"), "{rejected}: {error}");
    }
}

// ---------- recording ----------

/// Passes the real CLI's stdio through, keeping what went over it.
struct Recorder {
    log: Arc<Mutex<Vec<Value>>>,
}

impl Cli for Recorder {
    fn launch(&self, launch: &Launch, on_stderr: OnStderr) -> std::io::Result<cli::CliIo> {
        let real = cli::Process.launch(launch, on_stderr)?;
        self.log.lock().push(json!({ "launch": launch.args }));
        let (shim_in, from_shim) = tokio::io::duplex(1 << 20);
        let (mut to_shim, shim_out) = tokio::io::duplex(1 << 20);
        let (log, mut stdin) = (self.log.clone(), real.stdin);
        tokio::spawn(async move {
            let mut lines = BufReader::new(from_shim).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if let Ok(v) = serde_json::from_str::<Value>(&line) {
                    log.lock().push(json!({ "from": "shim", "msg": v }));
                }
                if stdin.write_all(format!("{line}\n").as_bytes()).await.is_err() {
                    break;
                }
                let _ = stdin.flush().await;
            }
        });
        let log = self.log.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(real.stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if let Ok(v) = serde_json::from_str::<Value>(&line) {
                    log.lock().push(json!({ "from": "cli", "msg": v }));
                }
                if to_shim.write_all(format!("{line}\n").as_bytes()).await.is_err() {
                    break;
                }
            }
        });
        Ok(cli::CliIo {
            stdin: Box::pin(shim_in),
            stdout: Box::pin(shim_out),
            kill: real.kill,
            stop_with_commands: None,
            pid: real.pid,
        })
    }
}

/// Drops what is private or only noise: the account, settings, hooks, the user's skills.
fn scrub(frame: &mut Value) -> bool {
    let Some(msg) = frame.get_mut("msg") else { return true };
    let sub = msg.get("subtype").and_then(Value::as_str).unwrap_or_default().to_owned();
    if msg["type"] == "system" && sub.starts_with("hook_") {
        return false;
    }
    if msg["type"] == "system" && sub == "init" {
        for k in ["tools", "mcp_servers", "slash_commands", "skills", "plugins", "agents", "messaging_socket_path"] {
            if let Some(o) = msg.as_object_mut() {
                o.remove(k);
            }
        }
    }
    if msg["type"] == "system" && sub == "commands_changed" {
        msg["commands"] = json!([{ "name": "review", "description": "Review a pull request", "argumentHint": "" }]);
    }
    if let Some(r) = msg.pointer_mut("/response/response")
        && let Some(o) = r.as_object_mut()
    {
        if o.contains_key("commands") {
            o.insert(
                "commands".into(),
                json!([{ "name": "review", "description": "Review a pull request", "argumentHint": "" },
                       { "name": "init", "description": "Write a CLAUDE.md", "argumentHint": "" }]),
            );
            for k in [
                "agents",
                "account",
                "stored_login_organization_uuid",
                "available_output_styles",
                "user_output_styles_dir",
                "output_style",
            ] {
                o.remove(k);
            }
        }
        if let Some(applied) = o.get("applied").cloned() {
            let model = o.get("effective").and_then(|e| e.get("model")).cloned();
            o.clear();
            o.insert("applied".into(), applied);
            o.insert("effective".into(), json!({ "model": model }));
        }
    }
    strip(msg);
    true
}

/// Signatures, request ids and the like.
fn strip(v: &mut Value) {
    match v {
        Value::Object(o) => {
            o.remove("signature");
            for (_, x) in o.iter_mut() {
                strip(x);
            }
        }
        Value::Array(a) => a.iter_mut().for_each(strip),
        Value::String(s) => {
            if let Some(home) = std::env::var_os("HOME").map(|h| h.to_string_lossy().into_owned())
                && s.contains(&home)
            {
                *s = s.replace(&home, "/home/user");
            }
        }
        _ => {}
    }
}

fn scrub_transcript(path: &Path) -> String {
    let entries = history::read(path).unwrap();
    let mut out = String::new();
    for mut e in entries {
        if !matches!(e["type"].as_str(), Some("user" | "assistant" | "ai-title")) {
            // The chain still needs every link.
            let Some(o) = e.as_object() else { continue };
            if !o.contains_key("uuid") {
                continue;
            }
            e = json!({ "type": e["type"], "uuid": e["uuid"], "parentUuid": e["parentUuid"], "isSidechain": e["isSidechain"] });
        }
        strip(&mut e);
        out.push_str(&e.to_string());
        out.push('\n');
    }
    out
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "drives the real claude CLI (signed in); rewrites the fixtures"]
async fn record_claude_fixtures() {
    let only = std::env::var("CLAUDE_SCENARIO").ok();
    std::fs::create_dir_all(FIXTURES).unwrap();
    for (name, run) in SCENARIOS {
        if only.as_deref().is_some_and(|o| o != *name) {
            continue;
        }
        let log = Arc::new(Mutex::new(Vec::new()));
        let cwd = tempfile::tempdir().unwrap();
        let pending = tempfile::tempdir().unwrap();
        let cwd_path = std::fs::canonicalize(cwd.path()).unwrap();
        let config_dir = cli::config_dir(&[]).unwrap();
        let h = Harness::connect(
            Arc::new(Recorder { log: log.clone() }),
            config_dir.clone(),
            pending.path().into(),
            cwd_path.clone(),
            vec!["--model".into(), "haiku".into()],
        )
        .await;
        let h = Harness { recording: true, ..h };
        let (outcome, session) = run(&h).await;
        h.settle().await;
        h.client.kill();
        tokio::time::sleep(Duration::from_millis(500)).await;
        eprintln!("{name}: {outcome:?}");
        let mut text = String::new();
        for mut frame in log.lock().clone() {
            if scrub(&mut frame) {
                text.push_str(&frame.to_string());
                text.push('\n');
            }
        }
        std::fs::write(Path::new(FIXTURES).join(format!("{name}.jsonl")), text).unwrap();
        if *name == "resume" {
            let path = history::transcript(&config_dir, &cwd_path, &session);
            std::fs::write(Path::new(FIXTURES).join("resume.transcript.jsonl"), scrub_transcript(&path)).unwrap();
        }
    }
}

/// Claude Code 2.1.332 sends init and result without session_state_changed when
/// a background task wakes it. Stop must interrupt that turn, not the next prompt.
#[tokio::test(flavor = "multi_thread")]
async fn a_background_wake_without_session_state_can_be_stopped() {
    let mut process = load_fixture("simple").remove(0);
    process.retain(|f| !matches!(f, Frame::Cli(m) if m["subtype"] == "session_state_changed"));
    let wake = || {
        [
            Frame::Cli(json!({"type": "system", "subtype": "task_notification", "status": "completed"})),
            Frame::Cli(json!({"type": "system", "subtype": "init"})),
            Frame::Cli(json!({"type": "system", "subtype": "status", "status": "requesting"})),
            Frame::Cli(json!({"type": "system", "subtype": "status", "status": "requesting"})),
        ]
    };
    let result = |reason: &str| {
        Frame::Cli(json!({
            "type": "result", "origin": {"kind": "task-notification"}, "terminal_reason": reason,
        }))
    };
    process.extend(wake());
    process.push(result("completed"));
    process.extend(wake());
    process.extend([
        Frame::Shim(json!({"type": "control_request", "request_id": "stop", "request": {"subtype": "interrupt"}})),
        Frame::Cli(json!({"type": "control_response", "response": {"subtype": "success", "request_id": "stop"}})),
        result("aborted_tools"),
        Frame::Shim(json!({"type": "user", "uuid": "next-prompt"})),
        Frame::Cli(json!({"type": "result", "origin": {"kind": "human"}, "user_message_uuid": "next-prompt"})),
    ]);
    let cli = replay_cli(vec![process]);
    let (dir, cwd) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let h = Harness::connect(cli.clone(), dir.path().into(), dir.path().join("p"), cwd.path().into(), Vec::new()).await;
    let s = h.new_session().await;
    let states = || h.updates(&s, SESSION_STATE_UPDATE).into_iter().map(|u| u["state"].clone()).collect::<Vec<_>>();
    h.prompt(&s, "start").await.unwrap();
    h.settle().await;
    assert_eq!(states(), ["running", "idle", "running"]);
    h.client.notify("session/cancel", json!({ "sessionId": s })).unwrap();
    h.settle().await;
    assert_eq!(states(), ["running", "idle", "running", "idle"]);
    assert_eq!(h.prompt(&s, "next").await.unwrap()["stopReason"], "end_turn");
    assert!(cli.errors.lock().is_empty(), "{:?}", cli.errors.lock());
}

/// Claude Code sends its suggestion after the turn; one that comes once the next prompt runs is
/// about the conversation before it.
#[tokio::test(flavor = "multi_thread")]
async fn suggests_the_next_prompt_between_turns() {
    let suggestion = |text: &str| Frame::Cli(json!({ "type": "prompt_suggestion", "suggestion": text }));
    let mut process = load_fixture("simple").remove(0);
    process.extend([
        suggestion("add unit tests for it"),
        Frame::Shim(json!({"type": "user", "uuid": "next-prompt"})),
        suggestion("too late"),
        Frame::Cli(json!({"type": "result", "origin": {"kind": "human"}, "user_message_uuid": "next-prompt"})),
    ]);
    let cli = replay_cli(vec![process]);
    let (dir, cwd) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let h = Harness::connect(cli.clone(), dir.path().into(), dir.path().join("p"), cwd.path().into(), Vec::new()).await;
    let s = h.new_session().await;
    h.prompt(&s, "start").await.unwrap();
    h.settle().await;
    h.prompt(&s, "next").await.unwrap();
    h.settle().await;
    let suggested = h.updates(&s, "prompt_suggestions_update");
    assert_eq!(suggested.len(), 1, "{suggested:?}");
    assert_eq!(suggested[0]["suggestions"][0]["prompt"][0]["text"], "add unit tests for it");
    assert_eq!(cli.sent.lock()[0][0]["request"]["promptSuggestions"], true);
    assert!(cli.errors.lock().is_empty(), "{:?}", cli.errors.lock());
}

/// A stop that reaches the shim before its prompt (they race) still stops the turn.
#[tokio::test(flavor = "multi_thread")]
async fn a_stop_ahead_of_its_prompt_cancels_it() {
    // The recorded start of a session, and nothing more.
    let mut process = load_fixture("simple").remove(0);
    process.truncate(5);
    let cli = Arc::new(Replay {
        processes: Mutex::new(VecDeque::from([process])),
        sent: Arc::default(),
        launched: Mutex::default(),
        errors: Arc::default(),
        kills: Mutex::default(),
    });
    let (dir, cwd) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let h = Harness::connect(cli.clone(), dir.path().into(), dir.path().join("p"), cwd.path().into(), Vec::new()).await;
    let s = h.new_session().await;
    h.client.notify("session/cancel", json!({ "sessionId": s })).unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    let r = h.prompt(&s, "hi").await.unwrap();
    assert_eq!(r["stopReason"], "cancelled");
    assert!(cli.sent.lock()[0].iter().all(|m| m["type"] != "user"), "nothing was sent");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_failed_turn_reports_its_failure() {
    let text = "Failed to authenticate: OAuth session expired and could not be refreshed";
    let lifecycle = |uuid: &str, state: &str| {
        Frame::Cli(json!({ "type": "command_lifecycle", "command_uuid": uuid, "state": state }))
    };
    let result = |uuid: &str| {
        Frame::Cli(json!({
            "type": "result", "subtype": "success", "is_error": true, "result": text, "stop_reason": "stop_sequence",
            "terminal_reason": "api_error", "origin": { "kind": "human" }, "user_message_uuids": [uuid],
        }))
    };
    // As Claude Code sends it, and with the turn's end ahead of its result.
    for lifecycle_first in [false, true] {
        let mut process = load_fixture("simple").remove(0);
        process.truncate(6);
        let Some(Frame::Shim(prompt)) = process.last() else { panic!("the fixture's prompt") };
        let uuid = prompt["uuid"].as_str().unwrap().to_owned();
        process.push(Frame::Cli(json!({
            "type": "assistant", "error": "authentication_failed", "parent_tool_use_id": null,
            "message": { "id": "m", "model": "<synthetic>", "content": [{ "type": "text", "text": text }] },
        })));
        if lifecycle_first {
            process.extend([lifecycle(&uuid, "cancelled"), result(&uuid)]);
        } else {
            process.extend([result(&uuid), lifecycle(&uuid, "cancelled")]);
        }
        let cli = Arc::new(Replay {
            processes: Mutex::new(VecDeque::from([process])),
            sent: Arc::default(),
            launched: Mutex::default(),
            errors: Arc::default(),
            kills: Mutex::default(),
        });
        let (dir, cwd) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let h =
            Harness::connect(cli.clone(), dir.path().into(), dir.path().join("p"), cwd.path().into(), Vec::new()).await;
        let s = h.new_session().await;
        let Err(RpcError::Server { message, .. }) = h.prompt(&s, "hi").await else {
            panic!("the turn should fail (lifecycle first: {lifecycle_first})");
        };
        assert_eq!(message, format!("Claude Code authentication failed: {text}"));
    }
}

struct RollbackCli {
    replay: Arc<Replay>,
    events: Arc<Mutex<Vec<&'static str>>>,
}

impl Cli for RollbackCli {
    fn launch(&self, launch: &Launch, stderr: OnStderr) -> std::io::Result<cli::CliIo> {
        let mut io = self.replay.launch(launch, stderr)?;
        self.events.lock().push("launch");
        let (stop, mut requests) = tokio::sync::mpsc::channel::<oneshot::Sender<()>>(1);
        let events = self.events.clone();
        let kill = io.kill.clone();
        tokio::spawn(async move {
            if let Some(done) = requests.recv().await {
                events.lock().push("stop with commands");
                kill.cancel();
                let _ = done.send(());
            }
        });
        io.stop_with_commands = Some(stop);
        Ok(io)
    }
}

async fn check_command_stop_on_rollback(reject: bool) {
    let events = Arc::new(Mutex::new(Vec::new()));
    let handshake: Vec<_> = ["initialize", "get_settings"].into_iter().flat_map(|request| [
        Frame::Shim(json!({"type": "control_request", "request_id": format!("id-{request}"), "request": {"subtype": request}})),
        Frame::Cli(json!({"type": "control_response", "response": {
            "subtype": "success", "request_id": format!("id-{request}"), "response": {}
        }})),
    ]).collect();
    let cli = Arc::new(RollbackCli { replay: replay_cli(vec![handshake.clone(), handshake]), events: events.clone() });
    let config = tempfile::tempdir().unwrap();
    let cwd = tempfile::tempdir().unwrap();
    let h = Harness::connect(
        cli,
        config.path().into(),
        config.path().join("pending"),
        cwd.path().canonicalize().unwrap(),
        vec![],
    )
    .await;
    let id = h.new_session().await;
    let path = history::transcript(config.path(), &h.cwd, &id);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    let entries = [
        json!({"type":"user","uuid":"u1","message":{"content":"first"}}),
        json!({"type":"user","uuid":"u2","parentUuid":"u1","message":{"content":"second"}}),
    ];
    std::fs::write(path, entries.map(|e| e.to_string()).join("\n")).unwrap();
    assert_eq!(*events.lock(), ["launch"]);
    events.lock().clear();
    let turns = if reject { 3 } else { 1 };
    let answer = h.request("_openidea/rollback", json!({"sessionId":id,"turns":turns})).await;
    events.lock().push("answer");
    if reject {
        assert!(answer.unwrap_err().to_string().contains("the session has only 2 turns"));
        assert_eq!(*events.lock(), ["answer"]);
    } else {
        answer.unwrap();
        assert_eq!(*events.lock(), ["stop with commands", "launch", "answer"]);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_rollback_stops_the_commands_before_it_answers() {
    check_command_stop_on_rollback(false).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_rejected_rollback_leaves_commands_running() {
    check_command_stop_on_rollback(true).await;
}

/// Fork and undo against the real CLI, across connections, in a symlinked directory
/// (macOS `/tmp`).
#[tokio::test(flavor = "multi_thread")]
#[ignore = "drives the real claude CLI (signed in)"]
async fn live_fork_and_rollback() {
    let base = tempfile::Builder::new().prefix("openidea-claude-").tempdir_in("/tmp").unwrap();
    let cwd = base.path().to_path_buf(); // /tmp/…: a symlink on macOS
    let pending = tempfile::tempdir().unwrap();
    let config_dir = cli::config_dir(&[]).unwrap();
    let args = vec!["--model".to_owned(), "haiku".to_owned()];
    let connect = || {
        Harness::connect(Arc::new(cli::Process), config_dir.clone(), pending.path().into(), cwd.clone(), args.clone())
    };
    let words = "List every word I asked you to remember, comma separated, uppercase, nothing else.";
    let last = |h: &Harness, s: &str| h.text(s, "agent_message_chunk");

    let h = connect().await;
    let s = h.new_session().await;
    h.prompt(&s, "Remember the word APPLE. Reply with just OK.").await.unwrap();
    h.prompt(&s, "Remember the word BOAT. Reply with just OK.").await.unwrap();
    let fork: Value = h.request("session/fork", json!({ "sessionId": s, "cwd": cwd, "mcpServers": [] })).await.unwrap();
    let f = fork["sessionId"].as_str().unwrap().to_owned();
    assert_ne!(f, s);

    // The copy, loaded by a fresh connection, its last turn dropped.
    let h2 = connect().await;
    h2.request("session/load", json!({ "sessionId": f, "cwd": cwd, "mcpServers": [] })).await.unwrap();
    assert!(h2.text(&f, "user_message_chunk").contains("BOAT"), "history replayed");
    h2.request("_openidea/rollback", json!({ "sessionId": f, "turns": 1 })).await.unwrap();
    h2.prompt(&f, words).await.unwrap();
    h2.settle().await;
    let answer = last(&h2, &f);
    assert!(answer.contains("APPLE") && !answer.contains("BOAT"), "fork: {answer}");

    // The original still has both.
    h.prompt(&s, words).await.unwrap();
    h.settle().await;
    assert!(last(&h, &s).contains("BOAT"), "original: {}", last(&h, &s));

    // Undo in the original, then reload it elsewhere before prompting: the undo holds.
    h.request("_openidea/rollback", json!({ "sessionId": s, "turns": 2 })).await.unwrap();
    let h3 = connect().await;
    h3.request("session/load", json!({ "sessionId": s, "cwd": cwd, "mcpServers": [] })).await.unwrap();
    assert!(!h3.text(&s, "user_message_chunk").contains("List every"), "the undone turns are gone");
    h3.prompt(&s, words).await.unwrap();
    h3.settle().await;
    let answer = last(&h3, &s);
    assert!(answer.contains("APPLE") && !answer.contains("BOAT"), "rolled back: {answer}");
}

// ---------- version probe ----------

/// A shim connection used only for `initialize` (no session processes).
#[cfg(unix)]
struct VersionOnlyCli;

#[cfg(unix)]
impl Cli for VersionOnlyCli {
    fn launch(&self, _: &Launch, _: OnStderr) -> std::io::Result<cli::CliIo> {
        panic!("version probe tests must not launch a session")
    }
}

#[cfg(unix)]
fn fake_claude_version_script(dir: &Path, log: Option<&Path>) -> PathBuf {
    use std::os::unix::fs::PermissionsExt;

    let script = dir.join("fake-claude");
    let pid_file = dir.join("version.pid");
    let log_line = log.map(|p| format!("printf 'x\\n' >> '{}'\n", p.display())).unwrap_or_default();
    std::fs::write(
        &script,
        format!(
            "#!/bin/sh\n{log_line}if [ \"$1\" = \"--version\" ]; then echo $$ > '{}'; exec sleep 60; fi\n",
            pid_file.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    script
}

#[cfg(unix)]
fn version_probe_pid(dir: &Path) -> u32 {
    std::fs::read_to_string(dir.join("version.pid")).unwrap().trim().parse().unwrap()
}

#[cfg(unix)]
fn assert_version_probe_gone(pid: u32) {
    let gone = (0..50).any(|_| {
        if ide_core::process::process_alive(pid) {
            std::thread::sleep(Duration::from_millis(20));
            false
        } else {
            true
        }
    });
    assert!(gone, "version probe {pid} still running after the timeout");
}

#[cfg(unix)]
async fn initialize_with_program(program: &str, remote: bool) -> (Value, Duration) {
    let seen = Arc::new(Mutex::new(Seen::default()));
    let answers = Arc::new(Mutex::new(VecDeque::new()));
    let cwd = std::fs::canonicalize(std::env::temp_dir()).unwrap();
    let config = Config {
        program: program.into(),
        args: Vec::new(),
        env: Vec::new(),
        config_dir: None,
        pending_dir: tempfile::tempdir().unwrap().keep(),
        cwd: cwd.clone(),
        remote,
    };
    let shim = Shim::new(config, Arc::new(VersionOnlyCli), Arc::new(|_| {}));
    let client = super::super::serve(shim, Arc::new(TestClient { seen, answers }));
    let start = std::time::Instant::now();
    let init = tokio::time::timeout(
        Duration::from_secs(6),
        client.request("initialize", json!({ "protocolVersion": 1, "clientCapabilities": { "subagents": {} } }), None),
    )
    .await
    .expect("initialize must answer within six seconds")
    .unwrap();
    (init, start.elapsed())
}

/// A `claude --version` that never returns must not hold up `initialize` past the probe timeout.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_hanging_version_probe_does_not_delay_initialize() {
    let dir = tempfile::tempdir().unwrap();
    let script = fake_claude_version_script(dir.path(), None);
    let (init, elapsed) = initialize_with_program(&script.to_string_lossy(), false).await;
    assert!(elapsed < Duration::from_secs(6), "initialize took {:?}", elapsed);
    assert!(init["agentInfo"]["version"].is_null());
    assert_version_probe_gone(version_probe_pid(dir.path()));
}

/// Two local connections with the same probe key must reuse one `--version` run.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn version_probe_is_cached_across_connections() {
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("calls");
    let script = fake_claude_version_script(dir.path(), Some(&log));
    let program = script.to_string_lossy().into_owned();
    let (_, first) = initialize_with_program(&program, false).await;
    assert!(first < Duration::from_secs(6));
    let (_, second) = initialize_with_program(&program, false).await;
    assert!(second < Duration::from_millis(500), "cached probe took {:?}", second);
    assert_eq!(std::fs::read_to_string(&log).unwrap().lines().count(), 1);
}

/// A remote launch must not reuse a local cache entry with the same program, cwd and env.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn remote_version_probe_does_not_reuse_the_local_cache() {
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("calls");
    let script = fake_claude_version_script(dir.path(), Some(&log));
    let program = script.to_string_lossy().into_owned();
    initialize_with_program(&program, false).await;
    initialize_with_program(&program, true).await;
    assert_eq!(std::fs::read_to_string(&log).unwrap().lines().count(), 2);
}

// ---------- pure translations ----------

#[test]
fn prompts_become_user_messages() {
    let m = user_message(
        &json!([
            {"type": "text", "text": "look"},
            {"type": "resource", "resource": {"uri": "file:///p/a.rs", "text": "fn a() {}"}},
            {"type": "resource_link", "uri": "file:///p/b.rs", "name": "b.rs"},
            {"type": "image", "mimeType": "image/png", "data": "AAA"}
        ]),
        "u1",
        false,
    );
    assert_eq!(m["uuid"], "u1");
    assert_eq!(m["origin"], json!({"kind": "human"}));
    assert_eq!(
        m["message"]["content"],
        json!([
            {"type": "text", "text": "look"},
            {"type": "text", "text": "[@a.rs](file:///p/a.rs)"},
            {"type": "text", "text": "[@b.rs](file:///p/b.rs)"},
            {"type": "image", "source": {"type": "base64", "data": "AAA", "media_type": "image/png"}},
            {"type": "text", "text": "\n<context ref=\"file:///p/a.rs\">\nfn a() {}\n</context>"}
        ])
    );
    assert!(new_uuid(true).ends_with(history::STEER_MARK));
    assert!(!new_uuid(false).ends_with(history::STEER_MARK));
}

#[test]
fn native_claude_translates_pdf_resource_blobs_to_document_blocks() {
    let m = user_message(
        &json!([
            {"type": "text", "text": "summarize"},
            {"type": "resource", "resource": {"uri": "file:///p/my%20spec.pdf", "mimeType": "application/pdf", "blob": "JVBERi0="}},
            {"type": "resource", "resource": {"uri": "file:///p/other.bin", "mimeType": "application/octet-stream", "blob": "AAAA"}},
        ]),
        "u2",
        false,
    );
    assert_eq!(
        m["message"]["content"],
        json!([
            {"type": "text", "text": "summarize"},
            {
                "type": "document",
                "source": {"type": "base64", "media_type": "application/pdf", "data": "JVBERi0="},
                "title": "my spec.pdf",
            },
            {"type": "text", "text": "[@other.bin](file:///p/other.bin)"},
        ])
    );
}

#[test]
fn native_claude_passes_the_editor_context_block_as_text() {
    let m = user_message(
        &json!([
            {"type": "text", "text": "fix it"},
            {"type": "text", "text": "<ide-context>\nThe user has a.rs open in the editor.\n</ide-context>",
             "_meta": {"openidea": {"editorContext": true}}},
        ]),
        "u1",
        false,
    );
    assert_eq!(
        m["message"]["content"],
        json!([
            {"type": "text", "text": "fix it"},
            {"type": "text", "text": "<ide-context>\nThe user has a.rs open in the editor.\n</ide-context>"},
        ])
    );
}

fn turn(uuids: &[&str], cancelled: bool) -> Turn {
    Turn {
        uuids: uuids.iter().map(|u| (*u).to_owned()).collect(),
        finished: Vec::new(),
        waiting: Vec::new(),
        done: None,
        cancelled,
        failure: None,
    }
}

#[test]
fn which_result_ends_a_turn() {
    let t = turn(&["a", "b"], false);
    assert!(belongs(&t, &json!({"user_message_uuids": ["b"]})));
    assert!(!belongs(&t, &json!({"user_message_uuids": ["a"]})), "a steer superseded it");
    assert!(belongs(&t, &json!({"subtype": "error_during_execution"})), "names no message");
    assert!(!belongs(&t, &json!({"origin": {"kind": "task-notification"}})), "Claude Code's own turn");
    assert!(belongs(&t, &json!({"origin": {"kind": "human"}, "user_message_uuids": ["b"]})), "the prompt's own result");
    assert!(belongs(&turn(&["a", "b"], true), &json!({"user_message_uuids": ["a"]})));
}

#[test]
fn a_turn_waits_for_a_steer_a_later_one_overtook() {
    let waiting = |uuid: &str| Waiting { uuid: uuid.to_owned(), id: format!("id-{uuid}"), now: false };
    let mut t = turn(&["p", "x", "y"], false);
    t.waiting.push(waiting("x"));
    t.finished = vec!["p".into(), "y".into()];
    assert!(!t.over_after("y"), "x still waits");
    assert!(!belongs(&t, &json!({"user_message_uuids": ["y"]})));

    t.waiting.clear();
    t.finished.push("x".into());
    assert!(t.over_after("x"));
    assert!(t.over_after("y"));

    let mut stopped = turn(&["p", "x"], true);
    stopped.waiting.push(waiting("x"));
    stopped.finished.push("x".into());
    assert!(stopped.over_after("p"), "Stop does not wait for steers");
}

#[test]
fn how_results_end_turns() {
    let t = turn(&["a"], false);
    let end = |r: Value| turn_end(&t, &r, Some(1.5e12));
    assert_eq!(end(json!({"subtype": "success", "stop_reason": "end_turn"})), TurnEnd::Stop("end_turn"));
    assert_eq!(end(json!({"subtype": "success", "stop_reason": "max_tokens"})), TurnEnd::Stop("max_tokens"));
    assert_eq!(
        end(json!({"subtype": "error_during_execution", "is_error": true, "terminal_reason": "aborted_streaming"})),
        TurnEnd::Stop("cancelled")
    );
    assert_eq!(turn_end(&turn(&["a"], true), &json!({"subtype": "success"}), None), TurnEnd::Stop("cancelled"));
    assert_eq!(
        end(
            json!({"subtype": "success", "is_error": true, "api_error_status": 429, "result": "You've hit your limit · resets 3pm"})
        ),
        TurnEnd::Fail {
            message: "You've hit your limit · resets 3pm".into(),
            data: Some(json!({"openidea": {"usageLimit": {"resetsAtMs": 1.5e12}}})),
        }
    );
    let TurnEnd::Fail { message, .. } =
        end(json!({"is_error": true, "api_error_status": 403, "result": "API Error: 403"}))
    else {
        panic!()
    };
    assert!(message.contains("authentication"));
    let TurnEnd::Fail { message, .. } =
        end(json!({"subtype": "error_during_execution", "is_error": true, "errors": ["[ede_diagnostic] x", "boom"]}))
    else {
        panic!()
    };
    assert_eq!(message, "boom");
}

#[test]
fn failures_reported_as_assistant_messages() {
    let synthetic = |text: &str, error: Option<&str>| json!({"type": "assistant", "error": error, "message": {"model": "<synthetic>", "content": [{"type": "text", "text": text}]}});
    let limit = failure_of(&synthetic("You've hit your limit · resets 5pm", Some("rate_limit")), Some(7.0)).unwrap();
    assert_eq!(
        limit,
        TurnEnd::Fail {
            message: "You've hit your limit · resets 5pm".into(),
            data: Some(json!({"openidea": {"usageLimit": {"resetsAtMs": 7.0}}})),
        }
    );
    let TurnEnd::Fail { message, data: None } =
        failure_of(&synthetic("Invalid API key · Please run /login", Some("authentication_failed")), None).unwrap()
    else {
        panic!()
    };
    assert!(message.contains("auth"));
    let real = json!({"type": "assistant", "message": {"model": "claude-haiku-5-5", "content": [{"type": "text", "text": "You've hit your stride"}]}});
    assert_eq!(failure_of(&real, None), None);
}

/// What the CLI sends in `bypassPermissions` for a hook's `ask` and for an `ask` rule.
#[test]
fn a_hook_or_rule_that_asks_is_told_from_an_ordinary_request() {
    let hook = json!({"subtype": "can_use_tool", "tool_name": "Bash", "input": {"command": "touch probe-file"},
        "decision_reason": "confirm this command", "decision_reason_type": "hook",
        "decision_reason_hook_event": "PreToolUse", "decision_reason_hook_source": "settings"});
    assert_eq!(explicit_ask(&hook), Some(json!({"reason": "confirm this command"})));
    let rule = json!({"decision_reason_type": "rule", "decision_reason_rule_source": "userSettings"});
    assert_eq!(explicit_ask(&rule), Some(json!({"reason": null})));
    assert_eq!(explicit_ask(&json!({"tool_name": "Bash"})), None);
    let updates = [json!({"type": "addRules", "rules": [{"toolName": "Bash", "ruleContent": "ls"}]})];
    let ids = |explicit| -> Vec<Value> {
        permission_options("Bash", explicit, Some(&updates))
            .as_array()
            .unwrap()
            .iter()
            .map(|o| o["optionId"].clone())
            .collect()
    };
    assert_eq!(ids(false), ["allow", "allow-always", "reject"]);
    assert_eq!(ids(true), ["allow", "reject"]);
}

#[test]
fn permission_answers() {
    let input = json!({"command": "ls"});
    let suggestions = json!([{"type": "addRules", "rules": [{"toolName": "Bash", "ruleContent": "ls"}], "behavior": "allow", "destination": "localSettings"}]);
    let updates = session_updates("Bash", Some(&suggestions));
    let always = permission_result(&input, "t", updates, Some("allow-always"));
    assert_eq!(always["behavior"], "allow");
    assert_eq!(always["updatedPermissions"][0]["destination"], "session");
    assert_eq!(always["updatedInput"], input);
    assert_eq!(permission_result(&input, "t", None, Some("reject"))["behavior"], "deny");
    assert_eq!(permission_result(&input, "t", None, None)["behavior"], "deny");
    let plan = permission_result(&json!({"plan": "p"}), "t", None, Some("plan-accept-edits"));
    assert_eq!(
        plan["updatedPermissions"][0],
        json!({"type": "setMode", "mode": "acceptEdits", "destination": "session"})
    );
}

#[test]
fn allowing_for_the_session_names_what_it_allows() {
    let always = |name: &str, suggestions: Option<&Value>| -> Option<String> {
        let updates = session_updates(name, suggestions);
        let options = permission_options(name, false, updates.as_deref());
        let option = options.as_array().unwrap().iter().find(|o| o["optionId"] == "allow-always")?.clone();
        option["name"].as_str().map(str::to_owned)
    };
    // Nothing to remember: a rule for the whole tool would allow every later command.
    assert_eq!(always("Bash", None), None);
    assert_eq!(always("Bash", Some(&json!([]))), None);
    assert_eq!(always("mcp__db__query", None).as_deref(), Some("Allow for this session: mcp__db__query"));
    let suggestions = json!([
        {"type": "addRules", "rules": [{"toolName": "Bash", "ruleContent": "touch a.txt"}], "behavior": "allow"},
        {"type": "addDirectories", "directories": ["/srv"], "destination": "userSettings"},
        {"type": "setMode", "mode": "acceptEdits", "destination": "localSettings"},
    ]);
    assert_eq!(
        always("Bash", Some(&suggestions)).as_deref(),
        Some("Allow for this session: Bash(touch a.txt), access to /srv, acceptEdits mode")
    );
    let updates = session_updates("Bash", Some(&suggestions)).unwrap();
    assert!(updates.iter().all(|u| u["destination"] == "session"));
}

#[test]
fn pending_starts_round_trip() {
    for s in [
        Start::New { id: "a".into() },
        Start::Resume { id: "a".into(), at: Some("u".into()) },
        Start::Fork { from: "a".into(), id: "b".into(), at: None },
    ] {
        assert_eq!(start_from_json(&start_json(&s)), Some(s));
    }
}

#[test]
fn api_retries_are_announced() {
    let mut t = Translator::new("s", PathBuf::from("/w"), true);
    let out = t.on_message(&json!({"type": "system", "subtype": "api_retry", "attempt": 3, "max_retries": 10,
        "retry_delay_ms": 4000, "error_status": null, "error": "Connection error."}));
    assert_eq!(out.len(), 1);
    assert_eq!(out[0].session, "s");
    assert_eq!(
        out[0].update,
        json!({"sessionUpdate": crate::RETRY_UPDATE, "attempt": 3, "maxRetries": 10, "retryDelayMs": 4000,
            "error": "Connection error."})
    );
}

#[test]
fn a_turnless_session_state_is_autonomous() {
    let state = |state: &str| {
        autonomous_state(&json!({
            "type": "system", "subtype": "session_state_changed", "state": state,
        }))
    };
    assert_eq!(state("running"), Some(true));
    assert_eq!(state("idle"), Some(false));
    assert_eq!(state("requires_action"), None);
    assert_eq!(autonomous_state(&json!({"type": "system", "subtype": "task_notification"})), None);
    assert_eq!(autonomous_state(&json!({"type": "result", "origin": {"kind": "human"}})), None);
    assert_eq!(
        autonomous_state(&json!({
            "type": "system", "subtype": "status", "status": "requesting", "parent_tool_use_id": "child",
        })),
        None
    );
}

#[test]
fn background_tasks_are_announced_wholesale() {
    let mut t = Translator::new("s", PathBuf::from("/w"), true);
    let tasks = json!([{"task_id": "bsh1", "task_type": "local_bash", "description": "sleep 900"}]);
    let out = t.on_message(&json!({"type": "system", "subtype": "background_tasks_changed", "tasks": tasks}));
    assert_eq!(out.len(), 1);
    assert_eq!(out[0].session, "s");
    let mut reported = tasks;
    reported[0][crate::OUTPUT_PATH] = Value::Null;
    assert_eq!(out[0].update, json!({"sessionUpdate": crate::BACKGROUND_TASKS_UPDATE, "tasks": reported}));
    // The list is replaced with every report: an empty one says every task is done.
    let out = t.on_message(&json!({"type": "system", "subtype": "background_tasks_changed", "tasks": []}));
    assert_eq!(out[0].update, json!({"sessionUpdate": crate::BACKGROUND_TASKS_UPDATE, "tasks": []}));
}

#[test]
fn streamed_text_is_not_sent_twice() {
    let mut t = Translator::new("s", PathBuf::from("/w"), true);
    let se = |event: Value| json!({"type": "stream_event", "parent_tool_use_id": null, "event": event});
    let mut out = Vec::new();
    out.extend(t.on_message(&se(
        json!({"type": "message_start", "message": {"id": "m1", "model": "x", "usage": {"input_tokens": 10}}}),
    )));
    out.extend(t.on_message(&se(
        json!({"type": "content_block_start", "index": 0, "content_block": {"type": "thinking", "thinking": ""}}),
    )));
    out.extend(t.on_message(&se(
        json!({"type": "content_block_delta", "index": 0, "delta": {"type": "thinking_delta", "thinking": "hm"}}),
    )));
    out.extend(t.on_message(&se(
        json!({"type": "content_block_start", "index": 1, "content_block": {"type": "text", "text": ""}}),
    )));
    out.extend(t.on_message(&se(
        json!({"type": "content_block_delta", "index": 1, "delta": {"type": "text_delta", "text": "Hel"}}),
    )));
    // The whole message: its thinking, then its text (one more piece than streamed).
    let whole = |content: Value| {
        json!({"type": "assistant", "parent_tool_use_id": null,
        "message": {"id": "m1", "model": "x", "content": content, "usage": {"input_tokens": 10, "output_tokens": 5}}})
    };
    out.extend(t.on_message(&whole(json!([{"type": "thinking", "thinking": "hm"}]))));
    out.extend(t.on_message(&whole(json!([{"type": "text", "text": "Hello"}]))));
    let texts: Vec<(&str, &str)> = out
        .iter()
        .filter_map(|u| Some((u.update["sessionUpdate"].as_str()?, u.update["content"]["text"].as_str()?)))
        .collect();
    assert_eq!(texts, [("agent_thought_chunk", "hm"), ("agent_message_chunk", "Hel"), ("agent_message_chunk", "lo")]);
    // Usage needs the window, which a result reports.
    let usage = t.on_result(&json!({"modelUsage": {"x": {"contextWindow": 1000}}}));
    assert_eq!(usage[0].update, json!({"sessionUpdate": "usage_update", "used": 15, "size": 1000}));
}

#[test]
fn a_compaction_replaces_the_context_usage() {
    let mut t = Translator::new("s", PathBuf::from("/w"), true);
    let assistant = json!({"type": "assistant", "parent_tool_use_id": null,
        "message": {"id": "m1", "model": "x", "content": [], "usage": {"input_tokens": 900, "output_tokens": 50}}});
    t.on_message(&assistant);
    let result = json!({"modelUsage": {"x": {"contextWindow": 1000}}});
    assert_eq!(t.on_result(&result)[0].update["used"], 950);
    let boundary = |meta: Value| json!({"type": "system", "subtype": "compact_boundary", "compact_metadata": meta});
    let out = t.on_message(&boundary(json!({"trigger": "manual", "pre_tokens": 950, "post_tokens": 120})));
    assert_eq!(out[0].update, json!({"sessionUpdate": "usage_update", "used": 120, "size": 1000}));
    // The `/compact` turn's result reports what compaction left, not the count from before.
    assert_eq!(t.on_result(&result)[0].update["used"], 120);
    // Without `post_tokens` nothing is known yet (the driver asks): the stale count stays out.
    let out = t.on_message(&boundary(json!({"trigger": "auto", "pre_tokens": 950})));
    assert!(out.iter().all(|u| u.update["sessionUpdate"] != "usage_update"));
    assert!(t.on_result(&result).is_empty());
}

/// The compaction rows a conversation shows after the updates of `t` for `messages`.
fn compaction_rows(t: &mut Translator, timeline: &mut Timeline, messages: &[Value]) -> Vec<AgentEntry> {
    for msg in messages {
        let updates = match msg["type"].as_str() {
            Some("system") if msg["subtype"] == "status" => t.on_compact_status(msg, false).into_iter().collect(),
            Some("result") => t.on_result(msg),
            _ => t.on_message(msg),
        };
        for u in updates {
            timeline.apply(&u.update);
        }
    }
    timeline.entries.iter().filter(|e| matches!(e, AgentEntry::Tool { compaction: Some(_), .. })).cloned().collect()
}

fn compact_status(status: Value) -> Value {
    let mut msg = json!({"type": "system", "subtype": "status", "status": null, "uuid": "s", "session_id": "s"});
    msg.as_object_mut().unwrap().extend(status.as_object().unwrap().clone());
    msg
}

fn compact_boundary(uuid: &str, meta: Value) -> Value {
    json!({"type": "system", "subtype": "compact_boundary", "uuid": uuid, "session_id": "s", "compact_metadata": meta})
}

/// (status, tokens before, tokens after, stopped, whether its duration is known) of a row.
fn compaction_state(e: &AgentEntry) -> (AgentToolStatus, Option<u32>, Option<u32>, bool, bool) {
    let AgentEntry::Tool { status, compaction: Some(c), started_ms, ended_ms, .. } = e else { panic!("{e:?}") };
    (*status, c.pre_tokens, c.post_tokens, c.stopped, started_ms.is_some() && ended_ms.is_some())
}

#[test]
fn compactions_show_as_one_row_each_with_their_tokens() {
    let (mut t, mut timeline) = (Translator::new("s", PathBuf::from("/w"), true), Timeline::default());
    let start = compact_status(json!({"status": "compacting"}));
    let done = compact_status(json!({"compact_result": "success"}));
    // Claude Code repeats `compacting` while it runs; a mode change meanwhile ends nothing.
    let mode = compact_status(json!({"permissionMode": "plan"}));
    let rows = compaction_rows(&mut t, &mut timeline, &[start.clone(), start.clone(), mode]);
    assert_eq!(
        rows.iter().map(compaction_state).collect::<Vec<_>>(),
        [(AgentToolStatus::Running, None, None, false, false)]
    );
    let first = compact_boundary("b1", json!({"trigger": "manual", "pre_tokens": 120_000, "post_tokens": 32_000}));
    let rows = compaction_rows(&mut t, &mut timeline, &[done.clone(), first]);
    let one = (AgentToolStatus::Completed, Some(120_000), Some(32_000), false, true);
    assert_eq!(rows.iter().map(compaction_state).collect::<Vec<_>>(), [one]);
    // The next one, with its boundary ahead of its result.
    let second = compact_boundary("b2", json!({"trigger": "auto", "pre_tokens": 90_000, "post_tokens": 20_000}));
    let rows = compaction_rows(&mut t, &mut timeline, &[start, second, done]);
    let two = (AgentToolStatus::Completed, Some(90_000), Some(20_000), false, true);
    assert_eq!(rows.iter().map(compaction_state).collect::<Vec<_>>(), [one, two]);
}

#[test]
fn a_compaction_nobody_saw_start_shows_only_a_reported_duration() {
    let (mut t, mut timeline) = (Translator::new("s", PathBuf::from("/w"), true), Timeline::default());
    let rows = compaction_rows(
        &mut t,
        &mut timeline,
        &[
            compact_boundary("b1", json!({"trigger": "auto", "pre_tokens": 90_000})),
            compact_boundary(
                "b2",
                json!({"trigger": "auto", "pre_tokens": 90_000, "post_tokens": 9_000, "duration_ms": 4200}),
            ),
        ],
    );
    assert_eq!(
        rows.iter().map(compaction_state).collect::<Vec<_>>(),
        [
            (AgentToolStatus::Completed, Some(90_000), None, false, false),
            (AgentToolStatus::Completed, Some(90_000), Some(9_000), false, true)
        ]
    );
    let AgentEntry::Tool { started_ms: Some(from), ended_ms: Some(to), .. } = &rows[1] else { panic!() };
    assert_eq!((to - from).round(), 4200.0);
}

#[test]
fn a_failed_compaction_says_why_and_the_next_one_gets_its_own_row() {
    let (mut t, mut timeline) = (Translator::new("s", PathBuf::from("/w"), true), Timeline::default());
    let failed =
        compact_status(json!({"compact_result": "failed", "compact_error": "Not enough messages to compact."}));
    let rows =
        compaction_rows(&mut t, &mut timeline, &[compact_status(json!({"status": "compacting"})), failed.clone()]);
    assert_eq!(rows.len(), 1);
    let AgentEntry::Tool { status, output, compaction: Some(c), .. } = &rows[0] else { panic!() };
    assert_eq!((*status, c.stopped), (AgentToolStatus::Failed, false));
    assert_eq!(output.as_deref(), Some("Not enough messages to compact."));
    // Refused before it started, in a later turn.
    t.new_turn();
    let rows = compaction_rows(&mut t, &mut timeline, &[failed]);
    assert_eq!(rows.len(), 2);
    assert_eq!(compaction_state(&rows[1]).0, AgentToolStatus::Failed);
    // The conversation goes on; a boundary now is another compaction's.
    let said = json!({"type": "assistant", "parent_tool_use_id": null, "message": {"id": "m", "content": [{"type": "text", "text": "ok"}]}});
    let rows = compaction_rows(&mut t, &mut timeline, &[said, compact_boundary("b", json!({"pre_tokens": 9}))]);
    assert_eq!(rows.len(), 3);
}

#[test]
fn a_cut_off_compaction_stops_and_a_late_boundary_completes_it() {
    let start = compact_status(json!({"status": "compacting"}));
    let stopped = (AgentToolStatus::Failed, None, None, true, true);
    // Its turn ends with nothing more about it, or Claude Code gives up, or the user stopped it.
    for end in [
        json!({"type": "result"}),
        compact_status(json!({})),
        compact_status(json!({"compact_result": "failed", "compact_error": "aborted"})),
    ] {
        let (mut t, mut timeline) = (Translator::new("s", PathBuf::from("/w"), true), Timeline::default());
        let rows = compaction_rows(&mut t, &mut timeline, &[start.clone(), end.clone()]);
        assert_eq!(rows.iter().map(compaction_state).collect::<Vec<_>>(), [stopped], "{end}");
        let late = compact_boundary("b", json!({"pre_tokens": 100, "post_tokens": 10}));
        let rows = compaction_rows(&mut t, &mut timeline, &[late]);
        let done = (AgentToolStatus::Completed, Some(100), Some(10), false, true);
        assert_eq!(rows.iter().map(compaction_state).collect::<Vec<_>>(), [done], "{end}");
    }
    let mut t = Translator::new("s", PathBuf::from("/w"), true);
    t.on_compact_status(&start, false);
    let failed = compact_status(json!({"compact_result": "failed", "compact_error": "Request was aborted."}));
    let update = t.on_compact_status(&failed, true).unwrap().update;
    assert_eq!(update["_meta"]["openidea"]["compaction"]["stopped"], true);
    assert_eq!(update.get("content"), None);
}

#[test]
fn claude_codes_own_window_wins_over_the_results_context_window() {
    let mut t = Translator::new("s", PathBuf::from("/w"), true);
    let assistant = |model: &str| {
        json!({"type": "assistant", "parent_tool_use_id": null,
        "message": {"id": "m1", "model": model, "content": [], "usage": {"input_tokens": 900, "output_tokens": 100}}})
    };
    t.on_message(&assistant("x"));
    let result = json!({"modelUsage": {"x": {"contextWindow": 1_000_000}, "y": {"contextWindow": 200_000}}});
    assert_eq!(t.on_result(&result)[0].update["size"], 1_000_000);
    // `get_context_usage` reports the window Claude Code compacts against.
    assert_eq!(t.on_context_usage(1000, 400_000).update["size"], 400_000);
    assert_eq!(t.on_result(&result)[0].update["size"], 400_000);
    // Another model: its own window again until Claude Code reports one for it.
    t.on_message(&assistant("y"));
    assert_eq!(t.on_result(&result)[0].update["size"], 200_000);
}

#[test]
fn rate_limits_and_cost() {
    let mut t = Translator::new("s", PathBuf::from("/w"), false);
    let info = json!({"status": "allowed", "rateLimitType": "five_hour", "unifiedWindows": {
        "five_hour": {"utilization": 0.19, "resetsAt": 100, "status": "allowed"},
        "seven_day": {"utilization": 0.09, "resetsAt": 200, "status": "allowed"},
    }});
    let limits = t.on_rate_limit(&info).unwrap();
    assert_eq!(limits.session, "s");
    assert_eq!(limits.update["sessionUpdate"], crate::LIMITS_UPDATE);
    let windows: Vec<(&str, i64, f64)> = limits.update["limits"]
        .as_array()
        .unwrap()
        .iter()
        .map(|l| {
            (
                l["window"].as_str().unwrap(),
                l["usedPercent"].as_f64().unwrap().round() as i64,
                l["resetsMs"].as_f64().unwrap(),
            )
        })
        .collect();
    assert_eq!(windows, [("five_hour", 19, 100_000.0), ("seven_day", 9, 200_000.0)]);
    // Older versions report the window that applies, alone.
    let single = t.on_rate_limit(&json!({"rateLimitType": "seven_day", "utilization": 0.5})).unwrap();
    assert_eq!(single.update["limits"], json!([{"window": "seven_day", "usedPercent": 50.0, "resetsMs": null}]));
    assert_eq!(t.on_rate_limit(&json!({"status": "allowed", "resetsAt": 100})), None, "no utilization, no update");

    t.used = Some(10);
    let usage = t.on_result(&json!({"total_cost_usd": 0.5, "modelUsage": {"x": {"contextWindow": 1000}}}));
    assert_eq!(usage[0].update["cost"], json!({"amount": 0.5, "currency": "USD"}));
}

fn subagent_messages(name: &str) -> Vec<Value> {
    let path = Path::new(FIXTURES).join(format!("{name}.jsonl"));
    std::fs::read_to_string(path).unwrap().lines().map(|line| serde_json::from_str(line).unwrap()).collect()
}

fn apply_updates(c: &mut Conversation, updates: impl IntoIterator<Item = Update>) {
    for u in updates {
        c.apply(Some(&u.session), &u.update, 1.0);
    }
}

fn cards(c: &Conversation) -> Vec<(AgentSubagentStatus, Option<&str>)> {
    c.main
        .entries
        .iter()
        .filter_map(|e| match e {
            AgentEntry::Subagent { status, reply, .. } => Some((*status, reply.as_deref())),
            _ => None,
        })
        .collect()
}

fn play_subagents(name: &str, mut check: impl FnMut(&Value, &Conversation)) -> Conversation {
    let mut t = Translator::new("s", PathBuf::from("/w"), true);
    let mut c = Conversation::default();
    for msg in subagent_messages(name) {
        apply_updates(&mut c, t.on_message(&msg));
        check(&msg, &c);
    }
    c
}

#[test]
fn a_resumed_subagent_works_again_and_shows_its_new_answer() {
    let mut starts = 0;
    let c = play_subagents("resumed_twice", |msg, c| {
        if msg["subtype"] == "task_started" && msg["task_type"] == "local_agent" {
            starts += 1;
            assert_eq!(cards(c)[0].0, AgentSubagentStatus::Running, "run {starts}");
        }
    });
    assert_eq!(starts, 3);
    assert_eq!(cards(&c), [(AgentSubagentStatus::Done, Some("three"))]);
}

#[test]
fn subagents_resumed_together_finish_on_their_own() {
    use AgentSubagentStatus::{Done, Running};

    let mut b_finished = false;
    let c = play_subagents("resumed_parallel", |msg, c| {
        if msg["subtype"] == "task_notification" && msg["summary"] == "beta2" {
            assert_eq!(cards(c), [(Running, Some("alpha1")), (Done, Some("beta2"))]);
            b_finished = true;
        }
    });
    assert!(b_finished);
    assert_eq!(cards(&c), [(Done, Some("alpha2")), (Done, Some("beta2"))]);
}

#[test]
fn a_subagent_that_resumes_itself_works_again() {
    use AgentSubagentStatus::{Done, Running};

    let mut states = Vec::new();
    let c = play_subagents("resumed_itself", |msg, c| {
        if msg["summary"] == "waiting" {
            assert_eq!(cards(c), [(Done, Some("waiting"))]);
            states.push(Done);
        }
        if msg["subtype"] == "task_started" && msg["task_type"] == "local_agent" {
            states.push(cards(c)[0].0);
        }
    });
    assert_eq!(states, [Running, Done, Running]);
    assert_eq!(cards(&c), [(Done, Some("finished"))]);
}

#[test]
fn a_report_of_another_run_leaves_the_current_one() {
    let messages = subagent_messages("resumed_twice");
    let mut starts = messages.iter().filter(|m| m["subtype"] == "task_started" && m["task_type"] == "local_agent");
    let first = starts.next().unwrap();
    let second = starts.next().unwrap();
    for with_tool in [true, false] {
        let mut t = Translator::new("s", PathBuf::from("/w"), true);
        let mut c = Conversation::default();
        for msg in &messages {
            apply_updates(&mut c, t.on_message(msg));
            if msg == second {
                break;
            }
        }
        let report = |mut fields: Value| {
            fields["type"] = json!("system");
            fields["subtype"] = json!("task_notification");
            fields["task_id"] = second["task_id"].clone();
            fields
        };
        for stale in [
            json!({"status": "completed", "run_id": first["run_id"], "tool_use_id": second["tool_use_id"]}),
            json!({"status": "completed", "tool_use_id": first["tool_use_id"]}),
            json!({"status": "stopped"}),
        ] {
            apply_updates(&mut c, t.on_message(&report(stale.clone())));
            assert_eq!(cards(&c)[0].0, AgentSubagentStatus::Running, "{stale}");
        }
        let mut report = report(json!({"status": "completed"}));
        if with_tool {
            report["tool_use_id"] = second["tool_use_id"].clone();
        }
        apply_updates(&mut c, t.on_message(&report));
        assert_eq!(cards(&c)[0].0, AgentSubagentStatus::Done);
    }
}

#[test]
fn a_resumed_subagent_waits_for_permission() {
    use AgentSubagentStatus::{Done, NeedsInput, Running};

    let messages = subagent_messages("resumed_permission");
    let start = messages.iter().position(|m| m["subtype"] == "task_started" && m["is_backgrounded"] == true).unwrap();
    let ask = messages.iter().find(|m| m["type"] == "control_request").unwrap();
    for early in [false, true] {
        let mut t = Translator::new("s", PathBuf::from("/w"), true);
        let mut c = Conversation::default();
        for msg in &messages[..start] {
            apply_updates(&mut c, t.on_message(msg));
        }
        let session = t.session_of_agent(ask["request"]["agent_id"].as_str());
        if early {
            apply_updates(&mut c, t.child_state(&session, true));
            assert_eq!(cards(&c)[0].0, Done);
        }
        apply_updates(&mut c, t.on_message(&messages[start]));
        if !early {
            apply_updates(&mut c, t.child_state(&session, true));
        }
        assert_eq!(cards(&c)[0].0, NeedsInput);
        apply_updates(&mut c, t.child_state(&session, true));
        apply_updates(&mut c, t.child_state(&session, false));
        assert_eq!(cards(&c)[0].0, NeedsInput);
        apply_updates(&mut c, t.child_state(&session, false));
        assert_eq!(cards(&c)[0].0, Running);
    }
}

/// Claude Code lists a background command before the tool result that names its output file.
#[test]
fn a_background_command_gets_its_output_file_from_the_tool_result() {
    let mut t = Translator::new("root", PathBuf::from("/w"), true);
    let listed = |updates: Vec<Update>| {
        let update = updates.into_iter().find(|u| u.update["sessionUpdate"] == crate::BACKGROUND_TASKS_UPDATE);
        update.map(|u| {
            u.update["tasks"].as_array().unwrap().iter().map(|t| t[crate::OUTPUT_PATH].clone()).collect::<Vec<_>>()
        })
    };
    let list = json!({"type": "system", "subtype": "background_tasks_changed", "tasks": [
        {"task_id": "b1", "task_type": "local_bash", "description": "sleep 900"},
        {"task_id": "a1", "task_type": "local_agent", "description": "Look around"},
    ]});
    let result = |structured: Value| {
        json!({"type": "user", "message": {"content": [
            {"type": "tool_result", "tool_use_id": "t1", "content": "Running in the background"}
        ]}, "tool_use_result": structured})
    };
    assert_eq!(listed(t.on_message(&list)), Some(vec![Value::Null, Value::Null]));
    assert_eq!(listed(t.on_message(&result(json!({"backgroundTaskId": "b1"})))), None, "an older Claude Code");
    let relative = json!({"backgroundTaskId": "b1", "backgroundOutputPath": "b1.output"});
    assert_eq!(listed(t.on_message(&result(relative))), None);
    let named = json!({"backgroundTaskId": "b1", "backgroundOutputPath": "/tmp/b1.output"});
    assert_eq!(listed(t.on_message(&result(named))), Some(vec![json!("/tmp/b1.output"), Value::Null]));
    assert_eq!(listed(t.on_message(&list)), Some(vec![json!("/tmp/b1.output"), Value::Null]));
}

#[test]
fn an_agent_result_reports_only_new_links() {
    for status in ["completed", "async_launched"] {
        for seeded in [false, true] {
            let mut t = Translator::new("root", PathBuf::from("/w"), true);
            if seeded {
                t.seed_subagents(&json!({"_meta": {"openidea": {"subagents": [
                    {"sessionId": "saved", "agentId": "a1", "parent": null}
                ]}}}));
            }
            t.on_message(&agent_launch());
            let updates = t.on_message(&json!({"type": "user", "message": {"content": [
                {"type": "tool_result", "tool_use_id": "child", "content": "OK"}
            ]}, "tool_use_result": {"agentId": "a1", "status": status}}));
            assert_eq!(t.session_of_agent(Some("a1")), if seeded { "saved" } else { "child" });
            assert_eq!(
                updates.iter().any(|u| u.session == "root"
                    && u.update["sessionUpdate"] == "subagent_update"
                    && u.update["sessionId"] == "child"
                    && u.update["_meta"]["openidea"]["agentId"] == "a1"),
                !seeded
            );
        }
    }
}

#[test]
fn replay_without_task_starts_leaves_finished_subagents_closed() {
    let mut t = Translator::new("s", PathBuf::from("/w"), true);
    let mut c = Conversation::default();
    let mut closed = false;
    for msg in subagent_messages("resumed_twice") {
        if !msg["parent_tool_use_id"].is_null() || msg["type"] == "system" {
            continue;
        }
        apply_updates(&mut c, t.on_message(&msg));
        closed |= msg["tool_use_result"]["status"] == "completed";
        if closed {
            assert_eq!(cards(&c), [(AgentSubagentStatus::Done, Some("one"))]);
        }
    }
    assert!(closed);
    assert!(t.stop_children().is_empty());
}

#[test]
fn tool_calls_plans_and_subagents() {
    let mut t = Translator::new("s", PathBuf::from("/w"), true);
    let assistant = |parent: Value, content: Value| json!({"type": "assistant", "parent_tool_use_id": parent, "message": {"id": "m", "model": "x", "content": content}});
    let user = |parent: Value, content: Value, structured: Value| json!({"type": "user", "parent_tool_use_id": parent, "message": {"role": "user", "content": content}, "tool_use_result": structured});
    let todo = t.on_message(&assistant(
        Value::Null,
        json!([{"type": "tool_use", "id": "td", "name": "TodoWrite", "input": {"todos": [{"content": "a", "status": "pending"}]}}]),
    ));
    assert_eq!(todo[0].update["sessionUpdate"], "plan");
    let launch = t.on_message(&assistant(
        Value::Null,
        json!([{"type": "tool_use", "id": "ag", "name": "Agent", "input": {"description": "Look", "subagent_type": "Explore", "prompt": "find it"}}]),
    ));
    let kinds: Vec<(&str, &str)> =
        launch.iter().map(|u| (u.session.as_str(), u.update["sessionUpdate"].as_str().unwrap())).collect();
    assert_eq!(kinds, [("s", "subagent_update"), ("s", "session_message"), ("ag", "session_message")]);
    t.on_message(&json!({"type": "system", "subtype": "task_started", "task_id": "a1", "tool_use_id": "ag", "task_type": "local_agent"}));
    assert_eq!(t.session_of_agent(Some("a1")), "ag");
    assert_eq!(t.agent_of("ag").as_deref(), Some("a1"));
    // The subagent's own tool call goes to its session.
    let inner = t.on_message(&assistant(
        json!("ag"),
        json!([{"type": "tool_use", "id": "b1", "name": "Bash", "input": {"command": "ls"}}]),
    ));
    assert_eq!((inner[0].session.as_str(), inner[0].update["sessionUpdate"].as_str()), ("ag", Some("tool_call")));
    let done = t.on_message(&user(
        json!("ag"),
        json!([{"type": "tool_result", "tool_use_id": "b1", "content": "x"}]),
        json!({"stdout": "x", "stderr": ""}),
    ));
    assert_eq!(done[0].update["status"], "completed");
    t.on_message(&assistant(json!("ag"), json!([{"type": "text", "text": "It is x"}])));
    // Launched in the background: it reports in a task notification.
    let launched = t.on_message(&user(
        Value::Null,
        json!([{"type": "tool_result", "tool_use_id": "ag", "content": "Async agent launched"}]),
        json!({"status": "async_launched"}),
    ));
    assert!(launched.is_empty());
    let finished = t.on_message(
        &json!({"type": "system", "subtype": "task_notification", "tool_use_id": "ag", "status": "completed"}),
    );
    assert_eq!(finished[0].update["state"], json!({"state": "idle", "stopReason": "end_turn"}));
    assert_eq!(finished[1].update["content"][0]["text"], "It is x");
    assert_eq!(finished[1].update["senderSessionId"], "ag");
}

fn subagent_context(c: &Conversation) -> Option<AgentSubagentContext> {
    c.main.entries.iter().find_map(|e| match e {
        AgentEntry::Subagent { context, .. } => *context,
        _ => None,
    })
}

#[test]
fn a_claude_subagent_reports_its_model_and_context_use_without_the_main_window() {
    let mut t = Translator::new("root", PathBuf::from("/w"), true);
    let mut c = Conversation::default();
    apply_updates(&mut c, t.on_message(&agent_launch()));
    let child = json!({"type": "assistant", "parent_tool_use_id": "child",
        "message": {"id": "m1", "model": "claude-haiku-5-5", "content": [{"type": "text", "text": "hi"}],
            "usage": {"input_tokens": 10, "cache_read_input_tokens": 90, "output_tokens": 5}}});
    apply_updates(&mut c, t.on_message(&child));
    let AgentEntry::Subagent { model, .. } = &c.main.entries[0] else { panic!("{:?}", c.main.entries[0]) };
    assert_eq!(model.as_deref(), Some("claude-haiku-5-5"));
    assert_eq!(subagent_context(&c), Some(AgentSubagentContext { used: 105, size: None }));

    // A result that reports only the main session's model learns no window for the subagent's model.
    apply_updates(&mut c, t.on_result(&json!({"modelUsage": {"claude-sonnet-5-5": {"contextWindow": 1_000_000}}})));
    assert_eq!(subagent_context(&c), Some(AgentSubagentContext { used: 105, size: None }));

    // Its own model's window is reported once a result names it.
    apply_updates(&mut c, t.on_result(&json!({"modelUsage": {"claude-haiku-5-5": {"contextWindow": 200_000}}})));
    assert_eq!(subagent_context(&c), Some(AgentSubagentContext { used: 105, size: Some(200_000) }));
}

#[tokio::test]
async fn questions_go_out_as_one_request() {
    let questions = json!([
        {"header": "Files", "question": "Where should they live?", "multiSelect": false,
         "options": [{"label": "Local", "description": "Kept out of git"}, {"label": "Committed", "description": "In the repo"}]},
        {"header": "Checks", "question": "Which checks?", "multiSelect": true,
         "options": [{"label": "Lint", "description": ""}, {"label": "Tests", "description": ""}]},
    ]);
    let input = json!({ "questions": questions });
    let asked = std::sync::Mutex::new(Vec::new());
    let reply = json!({"Where should they live?": ["Local"], "Which checks?": ["Lint", "Tests"]}).to_string();
    let answers = json!({"Where should they live?": "Local", "Which checks?": "Lint, Tests"});
    let result = ask_questions(&input, &json!({"toolCallId": "t"}), |call, options| {
        asked.lock().unwrap().push((call, options));
        let reply = reply.clone();
        async move { Some(reply) }
    })
    .await;
    assert_eq!(result, Some(answers));
    let asked = asked.into_inner().unwrap();
    assert_eq!(asked.len(), 1);
    let (call, options) = &asked[0];
    assert_eq!(call["title"], "Where should they live?");
    assert_eq!(call["_meta"]["questions"], questions);
    assert_eq!(options[0]["optionId"], "reject");
}

#[tokio::test]
async fn answers_keep_claude_codes_format_with_other_text() {
    let input = json!({"questions": [
        {"question": "Which cache?", "multiSelect": false, "options": [{"label": "Redis"}, {"label": "None"}]},
        {"question": "Which checks?", "multiSelect": true, "options": [{"label": "Lint"}, {"label": "Tests"}]},
        {"question": "Which stores?", "multiSelect": true, "options": [{"label": "Disk"}, {"label": "S3"}]},
    ]});
    let reply = json!({
        "Which cache?": ["Memcached, for now"],
        "Which checks?": ["Lint", "Tests"],
        "Which stores?": ["Disk", "Redis, not Memcached", "a \"cold\" tier"],
    })
    .to_string();
    let result = ask_questions(&input, &json!({}), |_, _| {
        let reply = reply.clone();
        async move { Some(reply) }
    })
    .await;
    assert_eq!(
        result,
        Some(json!({
            "Which cache?": "Memcached, for now",
            "Which checks?": "Lint, Tests",
            "Which stores?": "Disk, \"Redis, not Memcached\", \"a \\\"cold\\\" tier\"",
        }))
    );
}

#[tokio::test]
async fn skipped_questions_have_no_answers() {
    let input = json!({"questions": [{"question": "Which?", "options": [{"label": "A"}]}]});
    let skipped = ask_questions(&input, &json!({}), |_, _| async { Some("reject".to_owned()) }).await;
    assert_eq!(skipped, None);
    let cancelled = ask_questions(&input, &json!({}), |_, _| async { None }).await;
    assert_eq!(cancelled, None);
}

#[test]
fn servers_switched_off_become_disallowed_tools() {
    assert!(mcp_off(&json!({})).is_empty());
    let off = mcp_off(&json!({ "_meta": { "openidea": { "mcpServersOff": ["github", "my server.v2"] } } }));
    assert_eq!(off, ["mcp__github", "mcp__my_server_v2"]);
}

#[test]
fn mcp_servers_become_an_mcp_config() {
    assert_eq!(mcp_config(&json!({ "mcpServers": [] })), None);
    assert_eq!(mcp_config(&json!({})), None);
    let config = mcp_config(&json!({ "mcpServers": [
        { "type": "http", "name": "openidea", "url": "http://127.0.0.1:1/mcp",
          "headers": [{ "name": "Authorization", "value": "Bearer t" }] },
        { "name": "local", "command": "srv", "args": ["-x"], "env": [{ "name": "K", "value": "V" }] },
    ] }))
    .unwrap();
    let v: Value = serde_json::from_str(&config).unwrap();
    assert_eq!(
        v["mcpServers"]["openidea"],
        json!({ "type": "http", "url": "http://127.0.0.1:1/mcp", "headers": { "Authorization": "Bearer t" } })
    );
    assert_eq!(v["mcpServers"]["local"], json!({ "command": "srv", "args": ["-x"], "env": { "K": "V" } }));

    let path = write_mcp_config(&config).unwrap();
    assert_eq!(std::fs::read_to_string(&path).unwrap(), config);
    #[cfg(unix)]
    assert_eq!(std::os::unix::fs::PermissionsExt::mode(&std::fs::metadata(&path).unwrap().permissions()) & 0o077, 0);
    let kept = path.to_path_buf();
    drop(path);
    assert!(!kept.exists());
}

#[test]
fn additional_directories_are_read_from_the_session_params() {
    let params = json!({ "cwd": "/w/api", "additionalDirectories": ["/w/web", 3, "/w/docs"] });
    assert_eq!(additional_dirs(&params), ["/w/web", "/w/docs"]);
    assert!(additional_dirs(&json!({ "cwd": "/w/api" })).is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn an_ephemeral_session_is_not_saved() {
    let cli = replay_cli(load_fixture("simple"));
    let (config, cwd) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let cwd_path = std::fs::canonicalize(cwd.path()).unwrap();
    let h =
        Harness::connect(cli.clone(), config.path().into(), config.path().join("pending"), cwd_path, Vec::new()).await;
    let params = json!({ "cwd": h.cwd, "mcpServers": [], "_meta": { "openidea": { "ephemeral": true } } });
    h.request("session/new", params).await.unwrap();
    let args = cli.launched.lock()[0].clone();
    assert!(args.contains(&"--no-session-persistence".to_owned()), "{args:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn session_merges_skills_and_auto_memory_into_claude_settings() {
    let cli = replay_cli(load_fixture("simple"));
    let (config, cwd) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let cwd_path = std::fs::canonicalize(cwd.path()).unwrap();
    let h =
        Harness::connect(cli.clone(), config.path().into(), config.path().join("pending"), cwd_path, Vec::new()).await;
    let params = json!({
        "cwd": h.cwd,
        "mcpServers": [],
        "_meta": {
            "openidea": {
                "skills": {
                    "claudeAddDir": "/tmp/farm-skills",
                    "claudeSettings": "{\"skillOverrides\":{\"tdd\":\"user-invocable-only\"}}"
                },
                "memory": {
                    "autoMemory": "off",
                    "claudeAutoMemory": false
                },
                "plugins": { "activePlugins": ["azure", "linear@mkt"] }
            }
        }
    });
    h.request("session/new", params).await.unwrap();
    let args = cli.launched.lock()[0].clone();
    assert!(args.windows(2).any(|w| w == ["--add-dir", "/tmp/farm-skills"]), "{args:?}");
    assert!(!args.iter().any(|a| a == "--plugin-dir"), "{args:?}");
    let settings_idx = args.iter().position(|a| a == "--settings").expect("--settings flag");
    let parsed: Value = serde_json::from_str(&args[settings_idx + 1]).unwrap();
    assert_eq!(parsed["skillOverrides"]["tdd"], "user-invocable-only");
    assert_eq!(parsed["autoMemoryEnabled"], false);
    assert!(parsed.get("claudeMdExcludes").is_none());
    assert!(parsed.get("pluginConfigs").is_none());
}

#[test]
fn an_exit_says_what_claude_code_printed_last() {
    let output = Mutex::new(VecDeque::new());
    assert_eq!(exit_message(&output.lock()), "Claude Code exited.");
    for i in 0..OUTPUT_TAIL + 5 {
        keep_output(&output, &format!("line {i}\r"));
    }
    keep_output(&output, "Invalid API key · Please run /login");
    let message = exit_message(&output.lock());
    // Only the last lines, newest last, without line endings.
    assert!(message.starts_with("Claude Code exited:\nline 6\n"), "{message}");
    assert!(message.ends_with("line 24\nInvalid API key · Please run /login"), "{message}");
    assert_eq!(message.lines().count(), OUTPUT_TAIL + 1);
}

/// Claude Code as root: it refuses `--allow-dangerously-skip-permissions` and exits, and answers
/// the IDE's control requests once started without it.
struct AsRoot {
    launched: Mutex<Vec<Vec<String>>>,
}

impl Cli for AsRoot {
    fn launch(&self, launch: &Launch, on_stderr: OnStderr) -> std::io::Result<cli::CliIo> {
        self.launched.lock().push(launch.args.clone());
        let (shim_in, cli_in) = tokio::io::duplex(1 << 16);
        let (mut cli_out, shim_out) = tokio::io::duplex(1 << 16);
        let kill = CancellationToken::new();
        if launch.args.iter().any(|a| a == cli::ALLOW_BYPASS) {
            on_stderr(
                "--dangerously-skip-permissions cannot be used with root/sudo privileges for security reasons".into(),
            );
            drop(cli_out);
        } else {
            let token = kill.clone();
            tokio::spawn(async move {
                let mut lines = BufReader::new(cli_in).lines();
                loop {
                    let line = tokio::select! {
                        l = lines.next_line() => l,
                        _ = token.cancelled() => break,
                    };
                    let Ok(Some(line)) = line else { break };
                    let Ok(msg) = serde_json::from_str::<Value>(&line) else { continue };
                    if msg["type"] != "control_request" {
                        continue;
                    }
                    let response = match msg["request"]["subtype"].as_str() {
                        Some("initialize") => json!({ "commands": [], "models": [] }),
                        _ => json!({}),
                    };
                    let reply = json!({ "type": "control_response",
                        "response": { "subtype": "success", "request_id": msg["request_id"], "response": response } });
                    if cli_out.write_all(format!("{reply}\n").as_bytes()).await.is_err() {
                        break;
                    }
                }
            });
        }
        Ok(cli::CliIo {
            stdin: Box::pin(shim_in),
            stdout: Box::pin(shim_out),
            kill,
            stop_with_commands: None,
            pid: None,
        })
    }
}

/// A CLI whose `initialize` handshake fails with `subtype: "error"`.
struct InitHandshakeFails {
    kills: Mutex<Vec<CancellationToken>>,
}

impl Cli for InitHandshakeFails {
    fn launch(&self, _: &Launch, _: OnStderr) -> std::io::Result<cli::CliIo> {
        let (shim_in, cli_in) = tokio::io::duplex(1 << 16);
        let (mut cli_out, shim_out) = tokio::io::duplex(1 << 16);
        let kill = CancellationToken::new();
        self.kills.lock().push(kill.clone());
        let token = kill.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(cli_in).lines();
            loop {
                let line = tokio::select! {
                    l = lines.next_line() => l,
                    _ = token.cancelled() => break,
                };
                let Ok(Some(line)) = line else { break };
                let Ok(msg) = serde_json::from_str::<Value>(&line) else { continue };
                if msg["type"] != "control_request" || msg["request"]["subtype"] != "initialize" {
                    continue;
                }
                let reply = json!({ "type": "control_response",
                    "response": { "subtype": "error", "request_id": msg["request_id"], "error": "init failed" } });
                if cli_out.write_all(format!("{reply}\n").as_bytes()).await.is_err() {
                    break;
                }
            }
        });
        Ok(cli::CliIo {
            stdin: Box::pin(shim_in),
            stdout: Box::pin(shim_out),
            kill,
            stop_with_commands: None,
            pid: None,
        })
    }
}

/// Emits a non-UTF-8 stdout line before answering control requests.
struct NonUtf8Stdout {
    kills: Mutex<Vec<CancellationToken>>,
}

impl Cli for NonUtf8Stdout {
    fn launch(&self, _: &Launch, _: OnStderr) -> std::io::Result<cli::CliIo> {
        let (shim_in, cli_in) = tokio::io::duplex(1 << 16);
        let (mut cli_out, shim_out) = tokio::io::duplex(1 << 16);
        let kill = CancellationToken::new();
        self.kills.lock().push(kill.clone());
        let token = kill.clone();
        tokio::spawn(async move {
            if cli_out.write_all(b"\xff\xfe junk\n").await.is_err() {
                return;
            }
            let mut lines = BufReader::new(cli_in).lines();
            loop {
                let line = tokio::select! {
                    l = lines.next_line() => l,
                    _ = token.cancelled() => break,
                };
                let Ok(Some(line)) = line else { break };
                let Ok(msg) = serde_json::from_str::<Value>(&line) else { continue };
                if msg["type"] != "control_request" {
                    continue;
                }
                let response = match msg["request"]["subtype"].as_str() {
                    Some("initialize") => json!({ "commands": [], "models": [] }),
                    _ => json!({}),
                };
                let reply = json!({ "type": "control_response",
                    "response": { "subtype": "success", "request_id": msg["request_id"], "response": response } });
                if cli_out.write_all(format!("{reply}\n").as_bytes()).await.is_err() {
                    break;
                }
            }
        });
        Ok(cli::CliIo {
            stdin: Box::pin(shim_in),
            stdout: Box::pin(shim_out),
            kill,
            stop_with_commands: None,
            pid: None,
        })
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn non_utf8_stdout_does_not_end_session() {
    let cli = Arc::new(NonUtf8Stdout { kills: Mutex::new(Vec::new()) });
    let config = tempfile::tempdir().unwrap();
    let pending = tempfile::tempdir().unwrap();
    let h = Harness::connect(
        cli.clone(),
        config.path().to_path_buf(),
        pending.path().to_path_buf(),
        std::env::temp_dir(),
        Vec::new(),
    )
    .await;
    let result = h.request("session/new", json!({ "cwd": h.cwd, "mcpServers": [] })).await;
    assert!(result.is_ok(), "session should survive non-UTF-8 stdout: {result:?}");
    let session = result.unwrap()["sessionId"].as_str().unwrap().to_owned();
    let later = h
        .request("session/set_config_option", json!({ "sessionId": session, "configId": "mode", "value": "plan" }))
        .await;
    assert!(later.is_ok(), "stdout reader should still deliver control responses: {later:?}");
    let kills = cli.kills.lock().clone();
    assert_eq!(kills.len(), 1);
    assert!(!kills[0].is_cancelled(), "the CLI process should stay running");
}

#[tokio::test]
async fn stdout_reader_parses_json_after_a_non_utf8_line() {
    let mut input = b"\xff\xfe junk\n".to_vec();
    input.extend_from_slice(br#"{"type":"control_response","pad":""#);
    input.extend(std::iter::repeat_n(b'x', ide_jsonrpc::output::MAX_LINE + 64));
    input.extend_from_slice(b"\"}\n");
    let mut reader = BufReader::new(&input[..]);
    let mut buf = Vec::new();
    assert!(read_stdout_line(&mut reader, &mut buf).await);
    assert!(serde_json::from_slice::<Value>(&buf).is_err());
    let text = stdout_diagnostic(&buf).expect("non-empty diagnostic");
    assert!(text.contains("junk"), "{text}");
    assert!(read_stdout_line(&mut reader, &mut buf).await);
    let msg: Value = serde_json::from_slice(&buf).expect("JSON longer than the stderr line cap");
    assert_eq!(msg["type"], "control_response");
    assert_eq!(msg["pad"].as_str().unwrap().len(), ide_jsonrpc::output::MAX_LINE + 64);
    assert!(!read_stdout_line(&mut reader, &mut buf).await);
}

#[test]
fn discover_records_a_stdout_diagnostic_once() {
    let output = Arc::new(Mutex::new(VecDeque::new()));
    let on_stderr: OnStderr = {
        let output = output.clone();
        Arc::new(move |line: String| keep_output(&output, &line))
    };
    emit_stdout_diagnostic(b"\xff\xfe junk\n", &on_stderr);
    let kept = output.lock();
    assert_eq!(kept.len(), 1, "{kept:?}");
    assert!(kept[0].contains("junk"), "{kept:?}");
}

/// Discovery uses the same stdout reader as a session, and talks to a real process.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn discovery_survives_non_utf8_stdout() {
    use std::os::unix::fs::PermissionsExt;
    let tmp = tempfile::tempdir().unwrap();
    let script = tmp.path().join("fake-claude");
    std::fs::write(
        &script,
        r#"#!/usr/bin/env python3
import json, sys
sys.stdout.buffer.write(b"\xff\xfe junk\n")
sys.stdout.buffer.flush()
for line in sys.stdin:
    request = json.loads(line)
    subtype = request['request']['subtype']
    if subtype == 'initialize':
        response = {'commands': [{'name': 'review', 'description': 'Review', 'argumentHint': ''}],
            'models': [{'value': 'default', 'displayName': 'Default', 'resolvedModel': 'opus'}]}
    else:
        response = {}
    print(json.dumps({'type': 'control_response', 'response': {'subtype': 'success',
        'request_id': request['request_id'], 'response': response}}), flush=True)
"#,
    )
    .unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    let spec = crate::provider::ProviderSpec {
        id: "claude".into(),
        name: "Claude Code".into(),
        driver: crate::provider::Driver::Claude,
        command: script.to_string_lossy().into_owned(),
        managed_cli: None,
        args: Vec::new(),
        additional_args_len: 0,
        service: None,
        env: Vec::new(),
        login_hint: String::new(),
        source: crate::AgentSource::Builtin,
        base: None,
        icon: Default::default(),
    };
    let found = discover(spec, tmp.path().to_path_buf()).await.unwrap();
    assert_eq!(found.commands.len(), 1, "{:?}", found.commands);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_failed_initialize_cancels_the_process() {
    let cli = Arc::new(InitHandshakeFails { kills: Mutex::new(Vec::new()) });
    let config = tempfile::tempdir().unwrap();
    let pending = tempfile::tempdir().unwrap();
    let h = Harness::connect(
        cli.clone(),
        config.path().to_path_buf(),
        pending.path().to_path_buf(),
        std::env::temp_dir(),
        Vec::new(),
    )
    .await;
    let result = h.request("session/new", json!({ "cwd": h.cwd, "mcpServers": [] })).await;
    assert!(matches!(&result, Err(RpcError::Server { message, .. }) if message == "init failed"), "{result:?}");
    let kills = cli.kills.lock().clone();
    assert_eq!(kills.len(), 1, "one process was started");
    tokio::time::timeout(Duration::from_secs(5), kills[0].cancelled())
        .await
        .expect("the process kill token was cancelled after a failed launch");
}

#[tokio::test(flavor = "multi_thread")]
async fn as_root_starts_without_bypass_mode() {
    let cli = Arc::new(AsRoot { launched: Mutex::new(Vec::new()) });
    let config = tempfile::tempdir().unwrap();
    let pending = tempfile::tempdir().unwrap();
    let h = Harness::connect(
        cli.clone(),
        config.path().to_path_buf(),
        pending.path().to_path_buf(),
        std::env::temp_dir(),
        Vec::new(),
    )
    .await;
    let modes = |reply: &Value| -> Vec<String> {
        let options = reply["configOptions"].as_array().unwrap();
        let mode = options.iter().find(|o| o["id"] == "mode").unwrap();
        mode["options"].as_array().unwrap().iter().map(|o| o["value"].as_str().unwrap().to_owned()).collect()
    };
    let first = h.request("session/new", json!({ "cwd": h.cwd, "mcpServers": [] })).await.unwrap();
    assert_eq!(modes(&first), ["default", "acceptEdits", "plan"]);
    {
        let launched = cli.launched.lock();
        assert_eq!(launched.len(), 2, "refused, then started without the flag");
        assert!(launched[0].iter().any(|a| a == cli::ALLOW_BYPASS));
        assert!(!launched[1].iter().any(|a| a == cli::ALLOW_BYPASS));
    }
    // Later sessions start without it right away.
    let second = h.request("session/new", json!({ "cwd": h.cwd, "mcpServers": [] })).await.unwrap();
    assert_eq!(modes(&second), ["default", "acceptEdits", "plan"]);
    assert_eq!(cli.launched.lock().len(), 3);
    let session = second["sessionId"].as_str().unwrap();
    let refused = h
        .request(
            "session/set_config_option",
            json!({ "sessionId": session, "configId": "mode", "value": "bypassPermissions" }),
        )
        .await;
    assert!(refused.is_err(), "{refused:?}");
}

#[test]
fn usage_limits_read_percent_and_iso_reset() {
    let response = json!({"rate_limits":{"five_hour":{"utilization":23.5,"resets_at":"2026-01-01T00:00:00Z"}}});
    let limits = crate::config::limits_of(&translate::usage_limits(&response));
    assert_eq!(limits[0].used_percent, 23.5);
    assert_eq!(limits[0].resets_ms, Some(1767225600000.));
}

/// Claude Code answers `initialize` only after loading its plugins, hooks and settings, which
/// can take several seconds; discovery waits for it rather than reporting a timeout.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn discovery_waits_for_a_slow_initialize() {
    use std::os::unix::fs::PermissionsExt;
    let tmp = tempfile::tempdir().unwrap();
    let script = tmp.path().join("fake-claude");
    std::fs::write(
        &script,
        r#"#!/usr/bin/env python3
import json, sys, time
for line in sys.stdin:
    request = json.loads(line)
    subtype = request['request']['subtype']
    if subtype == 'initialize':
        time.sleep(6)
        response = {'commands': [{'name': 'review', 'description': 'Review', 'argumentHint': ''}],
            'models': [{'value': 'default', 'displayName': 'Default', 'resolvedModel': 'opus'}]}
    else:
        response = {}
    print(json.dumps({'type': 'control_response', 'response': {'subtype': 'success',
        'request_id': request['request_id'], 'response': response}}), flush=True)
"#,
    )
    .unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    let spec = crate::provider::ProviderSpec {
        id: "claude".into(),
        name: "Claude Code".into(),
        driver: crate::provider::Driver::Claude,
        command: script.to_string_lossy().into_owned(),
        managed_cli: None,
        args: Vec::new(),
        additional_args_len: 0,
        service: None,
        env: Vec::new(),
        login_hint: String::new(),
        source: crate::AgentSource::Builtin,
        base: None,
        icon: Default::default(),
    };
    let found = discover(spec, tmp.path().to_path_buf()).await.unwrap();
    assert_eq!(found.commands.len(), 1, "{:?}", found.commands);
    assert!(found.options.to_string().contains("Default (opus)"), "{}", found.options);
}

fn agent_launch() -> Value {
    json!({"type": "assistant", "uuid": "launch", "message": {"role": "assistant", "content": [
        {"type": "tool_use", "id": "child", "name": "Agent", "input": {"prompt": "Explore"}}]}})
}

fn task_start(agent: &str, tool: &str, run: &str) -> Frame {
    Frame::Cli(json!({"type": "system", "subtype": "task_started", "task_type": "local_agent",
        "task_id": agent, "run_id": run, "tool_use_id": tool, "is_backgrounded": true}))
}

fn resumed_process(frames: Vec<Frame>) -> Vec<Frame> {
    let mut process = load_fixture("resume").pop().unwrap();
    let at = process.iter().position(|f| matches!(f, Frame::Cli(m) if m["type"] == "result")).unwrap();
    process.splice(at..at, frames);
    process
}

async fn load_with_links(
    config: &Path,
    cwd: &Path,
    transcript: &[Value],
    links: Value,
    processes: Vec<Vec<Frame>>,
) -> Harness {
    let cwd = std::fs::canonicalize(cwd).unwrap();
    let dir = config.join("projects").join(history::escape(&cwd));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("root.jsonl"), transcript.iter().map(Value::to_string).collect::<Vec<_>>().join("\n"))
        .unwrap();
    let h = Harness::connect(replay_cli(processes), config.into(), config.join("p"), cwd, Vec::new()).await;
    h.request(
        "session/load",
        json!({"sessionId": "root", "cwd": h.cwd, "mcpServers": [],
        "_meta": {"openidea": {"subagents": links}}}),
    )
    .await
    .unwrap();
    h
}

#[tokio::test(flavor = "multi_thread")]
async fn a_subagent_launched_before_a_compaction_is_known_to_a_new_process() {
    let (config, cwd) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let transcript = [
        agent_launch(),
        json!({"type": "user", "uuid": "done", "parentUuid": "launch", "message": {"role": "user",
            "content": [{"type": "tool_result", "tool_use_id": "child", "content": "OK"}]},
            "toolUseResult": {"agentId": "a1", "status": "completed"}}),
        json!({"type": "system", "subtype": "compact_boundary", "uuid": "boundary", "parentUuid": null}),
    ];
    let process = resumed_process(vec![
        task_start("a1", "send", "again"),
        Frame::Cli(json!({"type": "control_request", "request_id": "ask", "request": {"subtype": "can_use_tool",
            "agent_id": "a1", "tool_use_id": "bash", "tool_name": "Bash", "input": {"command": "sleep 1"}}})),
        Frame::Shim(json!({"type": "control_response"})),
    ]);
    let links = json!([{"sessionId": "child", "agentId": "a1", "parent": null}]);
    let h = load_with_links(config.path(), cwd.path(), &transcript, links, vec![process]).await;
    h.settle().await;
    assert!(h.updates("root", "subagent_update").is_empty());
    h.prompt("root", "Continue").await.unwrap();
    h.settle().await;
    let seen = h.seen.lock();
    assert_eq!(seen.asked.len(), 1);
    assert_eq!(seen.asked[0]["sessionId"], "child");
    drop(seen);
    assert!(
        h.updates("root", "subagent_update")
            .iter()
            .any(|u| u["sessionId"] == "child" && u["state"]["state"] == "running")
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_rollback_keeps_the_subagents_it_is_given() {
    let (config, cwd) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let transcript = [
        json!({"type": "user", "uuid": "first", "message": {"role": "user", "content": "First"}}),
        json!({"type": "user", "uuid": "second", "parentUuid": "first", "message": {"role": "user", "content": "Second"}}),
    ];
    let kept = json!({"sessionId": "kept", "agentId": "a1", "parent": null});
    let links = json!([kept, {"sessionId": "dropped", "agentId": "a2", "parent": null}]);
    let process = resumed_process(vec![task_start("a1", "send-one", "one"), task_start("a2", "send-two", "two")]);
    let h =
        load_with_links(config.path(), cwd.path(), &transcript, links, vec![resumed_process(vec![]), process]).await;
    h.request(
        "_openidea/rollback",
        json!({"sessionId": "root", "turns": 1, "_meta": {"openidea": {"subagents": [kept]}}}),
    )
    .await
    .unwrap();
    h.prompt("root", "Continue").await.unwrap();
    h.settle().await;
    let updates = h.updates("root", "subagent_update");
    assert!(updates.iter().any(|u| u["sessionId"] == "kept" && u["state"]["state"] == "running"));
    assert!(updates.iter().all(|u| u["sessionId"] == "kept"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_nested_subagent_is_known_to_a_new_process() {
    let (config, cwd) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let transcript = [json!({"type": "user", "uuid": "first", "message": {"role": "user", "content": "Explore"}})];
    let links = json!([{"sessionId": "child", "agentId": "a1", "parent": null},
        {"sessionId": "nested", "agentId": "a2", "parent": "child"}]);
    let h = load_with_links(
        config.path(),
        cwd.path(),
        &transcript,
        links,
        vec![resumed_process(vec![task_start("a2", "send", "again")])],
    )
    .await;
    h.prompt("root", "Continue").await.unwrap();
    h.settle().await;
    assert!(
        h.updates("child", "subagent_update")
            .iter()
            .any(|u| u["sessionId"] == "nested" && u["state"]["state"] == "running")
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn task_started_reports_the_agent_id() {
    let (config, cwd) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let process = resumed_process(vec![
        Frame::Cli(agent_launch()),
        task_start("a1", "child", "first"),
        Frame::Cli(json!({"type": "system", "subtype": "task_notification", "task_id": "a1",
            "tool_use_id": "child", "run_id": "first", "status": "completed", "summary": "Done"})),
        task_start("a1", "send", "second"),
    ]);
    let h = load_with_links(config.path(), cwd.path(), &[], json!([]), vec![process]).await;
    h.prompt("root", "Explore").await.unwrap();
    h.settle().await;
    let updates = h.updates("root", "subagent_update");
    let done = updates.iter().position(|u| u["sessionId"] == "child" && u["state"]["state"] == "idle").unwrap();
    for run in [&updates[..done], &updates[done + 1..]] {
        assert!(run.iter().any(|u| u["sessionId"] == "child" && u["_meta"]["openidea"]["agentId"] == "a1"));
    }
}

/// `path` with the platform's separators, as a resolved relative tool path is reported.
fn native_path(path: impl AsRef<Path>) -> String {
    path.as_ref().components().collect::<PathBuf>().to_string_lossy().into_owned()
}

#[test]
fn translator_resolves_tool_paths_after_enter_and_exit_worktree() {
    let mut tr = Translator::new("s", PathBuf::from("/repo"), true);
    let wt = "/repo/.claude/worktrees/agent-ae25bd8706bde6c50";

    // EnterWorktree emits a clean title, then its structured result switches active_cwd and emits locations.
    let enter = tr.on_message(&json!({
        "type": "assistant",
        "message": { "id": "m1", "content": [{
            "type": "tool_use", "id": "t-enter", "name": "EnterWorktree", "input": {"name": "fix-tests"}
        }] }
    }));
    assert_eq!(enter[0].update["title"], "Enter worktree fix-tests");
    let entered = tr.on_message(&json!({
        "type": "user",
        "tool_use_result": { "worktreePath": wt, "worktreeBranch": "worktree-fix-tests" },
        "message": { "content": [{
            "type": "tool_result", "tool_use_id": "t-enter", "content": "Entered worktree"
        }] }
    }));
    assert_eq!(entered[0].update["locations"], json!([{"path": wt}]));

    // Subsequent relative Read and Edit paths resolve against the entered worktree without doubling.
    let read = tr.on_message(&json!({
        "type": "assistant",
        "message": { "id": "m2", "content": [{
            "type": "tool_use", "id": "t-read", "name": "Read", "input": {"file_path": "tests/test_web_x.py"}
        }] }
    }));
    assert_eq!(
        read[0].update["locations"],
        json!([{"path": native_path(format!("{wt}/tests/test_web_x.py")), "line": 1}])
    );
    assert_eq!(
        read[0].update["title"],
        format!("Read {}", native_path(".claude/worktrees/agent-ae25bd8706bde6c50/tests/test_web_x.py"))
    );

    // Unscoped Grep after EnterWorktree emits the worktree as its location so relative hits open in the worktree.
    let grep = tr.on_message(&json!({
        "type": "assistant",
        "message": { "id": "m2b", "content": [{
            "type": "tool_use", "id": "t-grep", "name": "Grep", "input": {"pattern": "test_a"}
        }] }
    }));
    assert_eq!(grep[0].update["locations"], json!([{"path": wt}]));

    let edit = tr.on_message(&json!({
        "type": "assistant",
        "message": { "id": "m3", "content": [{
            "type": "tool_use", "id": "t-edit", "name": "Edit",
            "input": {"file_path": "tests/test_web_x.py", "old_string": "a", "new_string": "b"}
        }] }
    }));
    assert_eq!(edit[0].update["content"][0]["path"], native_path(format!("{wt}/tests/test_web_x.py")));
    let edit_done = tr.on_message(&json!({
        "type": "user",
        "message": { "content": [{ "type": "tool_result", "tool_use_id": "t-edit", "content": "ok" }] }
    }));
    assert_eq!(edit_done[0].update["content"][0]["path"], native_path(format!("{wt}/tests/test_web_x.py")));

    // A subagent spawned while the parent is inside EnterWorktree inherits the parent's worktree
    // cwd even if child messages omit `cwd`.
    tr.on_message(&json!({
        "type": "assistant",
        "message": { "id": "m3b", "content": [{
            "type": "tool_use", "id": "child-inherited", "name": "Agent",
            "input": {"description": "Inherit worktree", "prompt": "read"}
        }] }
    }));
    let inherited_read = tr.on_message(&json!({
        "type": "assistant",
        "parent_tool_use_id": "child-inherited",
        "message": { "id": "m3c", "content": [{
            "type": "tool_use", "id": "t-inh", "name": "Read", "input": {"file_path": "tests/inherited.py"}
        }] }
    }));
    assert_eq!(
        inherited_read[0].update["locations"],
        json!([{"path": native_path(format!("{wt}/tests/inherited.py")), "line": 1}])
    );

    // ExitWorktree restores relative path resolution to the session root.
    tr.on_message(&json!({
        "type": "assistant",
        "message": { "id": "m4", "content": [{
            "type": "tool_use", "id": "t-exit", "name": "ExitWorktree", "input": {"action": "keep"}
        }] }
    }));
    tr.on_message(&json!({
        "type": "user",
        "message": { "content": [{ "type": "tool_result", "tool_use_id": "t-exit", "content": "exited" }] }
    }));
    let read_root = tr.on_message(&json!({
        "type": "assistant",
        "message": { "id": "m5", "content": [{
            "type": "tool_use", "id": "t-read-root", "name": "Read", "input": {"file_path": "README.md"}
        }] }
    }));
    assert_eq!(read_root[0].update["locations"], json!([{"path": "README.md", "line": 1}]));

    // A subagent running in its own worktree resolves permission `tool_call_in(&child, ...)` against
    // the subagent's active_cwd rather than the root session's cwd.
    tr.on_message(&json!({
        "type": "assistant",
        "message": { "id": "m6", "content": [{
            "type": "tool_use", "id": "child-1", "name": "Agent",
            "input": {"description": "Run in worktree", "prompt": "edit"}
        }] }
    }));
    tr.on_message(&json!({
        "type": "assistant",
        "parent_tool_use_id": "child-1",
        "cwd": wt,
        "message": { "id": "m7", "content": [] }
    }));
    let perm_call = tr.tool_call_in("child-1", "t-sub-read", "Read", &json!({"file_path": "tests/sub.py"}));
    assert_eq!(perm_call["locations"], json!([{"path": native_path(format!("{wt}/tests/sub.py")), "line": 1}]));
}

#[tokio::test(flavor = "multi_thread")]
async fn replay_forwards_message_cwd_for_relative_worktree_tool_paths() {
    let (config, cwd) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let wt = cwd.path().join(".claude/worktrees/agent-ae25bd8706bde6c50");
    let transcript = [
        json!({
            "type": "user", "uuid": "u1", "parentUuid": null, "cwd": cwd.path(),
            "message": { "role": "user", "content": "Inspect test" }
        }),
        json!({
            "type": "assistant", "uuid": "a1", "parentUuid": "u1", "cwd": wt,
            "message": { "id": "m1", "content": [{
                "type": "tool_use", "id": "t1", "name": "Read",
                "input": { "file_path": "tests/test_web_x.py" }
            }] }
        }),
    ];
    let h = load_with_links(config.path(), cwd.path(), &transcript, json!([]), vec![resumed_process(vec![])]).await;
    let calls = h.updates("root", "tool_call");
    let read = calls.iter().find(|u| u["toolCallId"] == "t1").expect("replayed Read tool_call");
    assert_eq!(read["locations"], json!([{"path": native_path(wt.join("tests/test_web_x.py")), "line": 1}]));
}
