//! Tests for Codex `session/load` active-writer conflict recovery (#10893).

use super::*;
use std::sync::atomic::AtomicUsize;
use tokio::io::duplex;

struct ConflictAgent {
    calls: Mutex<Vec<String>>,
    /// Number of remaining `session/load` calls that should fail with `-32600: ... already has an active writer`.
    fail_loads: AtomicUsize,
    /// If set, `session/load` fails with active-writer conflict while this connection is still open.
    blocking_peer: Mutex<Option<acp::Conn>>,
    servers: Mutex<Vec<Peer>>,
}

impl ConflictAgent {
    fn new(fail_loads: usize) -> Arc<Self> {
        Arc::new(Self {
            calls: Mutex::new(Vec::new()),
            fail_loads: AtomicUsize::new(fail_loads),
            blocking_peer: Mutex::new(None),
            servers: Mutex::new(Vec::new()),
        })
    }

    fn connect(self: &Arc<Self>, client: Arc<dyn Handler>) -> std::io::Result<Peer> {
        let (a, b) = duplex(64 * 1024);
        let (ar, aw) = tokio::io::split(a);
        let (br, bw) = tokio::io::split(b);
        let server = Peer::connect_framed(br, bw, self.clone(), Framing::Lines);
        self.servers.lock().push(server);
        Ok(Peer::connect_framed(ar, aw, client, Framing::Lines))
    }

    fn load_count(&self) -> usize {
        self.calls.lock().iter().filter(|c| c.as_str() == "session/load").count()
    }
}

impl Handler for ConflictAgent {
    fn on_notification(&self, _method: &str, _params: Value) {}

    fn on_request(&self, method: &str, params: Value) -> Result<Value, (i64, String)> {
        self.calls.lock().push(method.to_owned());
        match method {
            "initialize" => Ok(json!({
                "protocolVersion": 1,
                "agentCapabilities": {
                    "loadSession": true,
                    "sessionCapabilities": { "fork": {} }
                }
            })),
            "session/new" => Ok(json!({ "sessionId": "s1" })),
            "session/load" => {
                let id = params.get("sessionId").and_then(Value::as_str).unwrap_or("s1");
                if self.blocking_peer.lock().as_ref().is_some_and(|p| !p.is_closed()) {
                    return Err((codes::INVALID_REQUEST, format!("thread {id} already has an active writer")));
                }
                let remaining = self.fail_loads.load(Ordering::Acquire);
                if remaining > 0 {
                    self.fail_loads.fetch_sub(1, Ordering::AcqRel);
                    return Err((codes::INVALID_REQUEST, format!("thread {id} already has an active writer")));
                }
                Ok(json!({}))
            }
            "session/prompt" => Ok(json!({ "stopReason": "end_turn" })),
            _ => Ok(json!({})),
        }
    }
}

fn test_manager(dir: &Path, agent: Arc<ConflictAgent>) -> AgentManager {
    let paths = AgentPaths {
        project_root: dir.to_path_buf(),
        store_dir: dir.join("store"),
        worktrees_dir: dir.join("worktrees"),
        models_file: dir.join("models.json"),
        cli_dir: dir.join("agent-cli"),
        custom_agents_dir: Some(dir.join("agents")),
        home_dir: Some(dir.join("home")),
        env_secrets: None,
        catalogs: Arc::default(),
    };
    let connector: Connector = Arc::new(move |_spec, _cwd, handler, _stderr| agent.connect(handler));
    AgentManager::with_connector(paths, tokio::runtime::Handle::current(), connector)
}

fn prompt_text(text: &str) -> AgentPrompt {
    AgentPrompt { text: text.into(), ..Default::default() }
}

async fn wait_for_status(mgr: &AgentManager, id: &str, status: AgentStatus) {
    for _ in 0..500 {
        let task = mgr.task(id).unwrap();
        let (current, busy) = {
            let s = task.state.lock();
            (s.task.status, s.busy)
        };
        let settled = !matches!(status, AgentStatus::Ready | AgentStatus::Failed | AgentStatus::Limited) || !busy;
        if current == status && settled {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let s = mgr.task(id).unwrap().state.lock().task.status;
    panic!("task never reached {status:?} (is {s:?})");
}

#[test]
fn codex_writer_conflict_detection_is_scoped_to_codex_and_error_message() {
    let conflict_32600 = RpcError::Server {
        code: codes::INVALID_REQUEST,
        message: "thread 01a28290-11e9-71f3-936c-0ff224da6269 already has an active writer".into(),
        data: None,
    };
    let conflict_32602 = RpcError::Server {
        code: codes::INVALID_PARAMS,
        message: "thread s1 already has an active writer".into(),
        data: None,
    };
    let other_server =
        RpcError::Server { code: codes::INVALID_REQUEST, message: "session not found".into(), data: None };

    assert!(is_codex_writer_conflict(provider::Driver::Codex, &conflict_32600));
    assert!(is_codex_writer_conflict(provider::Driver::Codex, &conflict_32602));
    assert!(!is_codex_writer_conflict(provider::Driver::Claude, &conflict_32600));
    assert!(!is_codex_writer_conflict(provider::Driver::Acp, &conflict_32600));
    assert!(!is_codex_writer_conflict(provider::Driver::Codex, &other_server));
    assert!(!is_codex_writer_conflict(provider::Driver::Codex, &RpcError::Timeout));
}

#[tokio::test(flavor = "multi_thread")]
async fn transient_codex_writer_conflict_recovers_on_retry() {
    let tmp = tempfile::tempdir().unwrap();
    let task = {
        let mgr = test_manager(tmp.path(), ConflictAgent::new(0));
        let task = mgr
            .create(NewAgentTask {
                prompt: prompt_text("first"),
                provider: "codex".into(),
                isolation: Isolation::Local,
                ..Default::default()
            })
            .await
            .unwrap();
        wait_for_status(&mgr, &task.id, AgentStatus::Ready).await;
        mgr.shutdown();
        task
    };

    // Fail the first 2 session/load attempts with -32600 active writer, then succeed on the 3rd.
    let agent = ConflictAgent::new(2);
    let mgr = test_manager(tmp.path(), agent.clone());
    mgr.prompt(&task.id, prompt_text("continue"), false).await.unwrap();
    wait_for_status(&mgr, &task.id, AgentStatus::Ready).await;

    assert_eq!(agent.load_count(), 3, "should retry transient active writer conflicts and succeed");
    assert!(!agent.calls.lock().iter().any(|c| c == "session/new"), "should not fall back to session/new");
    assert_eq!(mgr.task(&task.id).unwrap().state.lock().session_id.as_deref(), Some("s1"));
    mgr.shutdown();
}

#[tokio::test(flavor = "multi_thread")]
async fn codex_writer_conflict_releases_idle_local_task_holding_same_session() {
    let tmp = tempfile::tempdir().unwrap();
    let agent = ConflictAgent::new(0);
    let mgr = test_manager(tmp.path(), agent.clone());

    // Task A opens Codex session "s1" and goes idle with its live peer still open.
    let task_a = mgr
        .create(NewAgentTask {
            prompt: prompt_text("a"),
            provider: "codex".into(),
            isolation: Isolation::Local,
            ..Default::default()
        })
        .await
        .unwrap();
    wait_for_status(&mgr, &task_a.id, AgentStatus::Ready).await;
    let peer_a = mgr.task(&task_a.id).unwrap().live.lock().as_ref().expect("task A live").peer.clone();
    assert!(!peer_a.is_closed());

    // Task B starts fresh, finishes a turn, then is pointed at the same saved session "s1" with no live peer.
    let task_b = mgr
        .create(NewAgentTask {
            prompt: prompt_text("b"),
            provider: "codex".into(),
            isolation: Isolation::Local,
            ..Default::default()
        })
        .await
        .unwrap();
    wait_for_status(&mgr, &task_b.id, AgentStatus::Ready).await;
    {
        let b_handle = mgr.task(&task_b.id).unwrap();
        if let Some(live) = b_handle.live.lock().take() {
            live.peer.kill();
        }
        b_handle.state.lock().session_id = Some("s1".into());
    }

    // Simulate Codex rejecting session/load while Task A's peer is still open.
    *agent.blocking_peer.lock() = Some(peer_a.clone());
    agent.calls.lock().clear();

    mgr.prompt(&task_b.id, prompt_text("take over"), false).await.unwrap();
    wait_for_status(&mgr, &task_b.id, AgentStatus::Ready).await;

    assert!(peer_a.is_closed(), "idle peer holding the same Codex session should be released");
    assert!(mgr.task(&task_a.id).unwrap().live.lock().is_none(), "task A live slot should be cleared");
    assert_eq!(agent.load_count(), 2, "first load fails, second succeeds after releasing idle peer");
    mgr.shutdown();
}

#[tokio::test(flavor = "multi_thread")]
async fn codex_writer_conflict_does_not_release_busy_local_task() {
    let tmp = tempfile::tempdir().unwrap();
    let agent = ConflictAgent::new(0);
    let mgr = test_manager(tmp.path(), agent.clone());

    let task_a = mgr
        .create(NewAgentTask {
            prompt: prompt_text("a"),
            provider: "codex".into(),
            isolation: Isolation::Local,
            ..Default::default()
        })
        .await
        .unwrap();
    wait_for_status(&mgr, &task_a.id, AgentStatus::Ready).await;
    let task_b = mgr
        .create(NewAgentTask {
            prompt: prompt_text("b"),
            provider: "codex".into(),
            isolation: Isolation::Local,
            ..Default::default()
        })
        .await
        .unwrap();
    wait_for_status(&mgr, &task_b.id, AgentStatus::Ready).await;

    let a_handle = mgr.task(&task_a.id).unwrap();
    let b_handle = mgr.task(&task_b.id).unwrap();
    a_handle.state.lock().busy = true;

    let released = b_handle.release_idle_codex_writer("s1");
    assert_eq!(released, 0, "must not release a busy task holding the session");
    assert!(a_handle.live.lock().as_ref().is_some_and(|l| !l.peer.is_closed()));

    a_handle.state.lock().busy = false;
    mgr.shutdown();
}

#[tokio::test(flavor = "multi_thread")]
async fn persistent_codex_writer_conflict_preserves_session_and_guides_recovery() {
    let tmp = tempfile::tempdir().unwrap();
    let task = {
        let mgr = test_manager(tmp.path(), ConflictAgent::new(0));
        let task = mgr
            .create(NewAgentTask {
                prompt: prompt_text("first"),
                provider: "codex".into(),
                isolation: Isolation::Local,
                ..Default::default()
            })
            .await
            .unwrap();
        wait_for_status(&mgr, &task.id, AgentStatus::Ready).await;
        mgr.shutdown();
        task
    };

    // Fail every session/load attempt (simulating an external writer holding the lock).
    let agent = ConflictAgent::new(100);
    let mgr = test_manager(tmp.path(), agent.clone());
    mgr.prompt(&task.id, prompt_text("continue"), false).await.unwrap();
    wait_for_status(&mgr, &task.id, AgentStatus::Failed).await;

    let expected_attempts = 1 + WRITER_CONFLICT_RETRY_DELAYS.len();
    assert_eq!(agent.load_count(), expected_attempts, "should exhaust bounded retries before failing");
    assert!(!agent.calls.lock().iter().any(|c| c == "session/new"), "must not silently start a fresh session");

    let handle = mgr.task(&task.id).unwrap();
    assert!(!handle.start_fresh.load(Ordering::Acquire), "must keep saved session for Retry or Fork");
    let error = handle.state.lock().task.error.clone().expect("task error message");
    assert!(
        error.contains("already has an active writer"),
        "error must preserve active-writer marker for UI Retry/Fork buttons: {error}"
    );
    assert!(error.contains("Fork"), "error should guide the user to Retry or Fork: {error}");
    mgr.shutdown();
}
