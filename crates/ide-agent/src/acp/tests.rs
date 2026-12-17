//! The dialect layer against frames captured from `claude-agent-acp` 0.97.0
//! (`tests/fixtures/acp-v2/*.jsonl`: `{ dir, msg }` per line, `in` = agent → client).

use super::normalize::{Normalizer, base64};
use super::*;
use crate::conversation::Conversation;
use crate::model::{AgentEntry, AgentSubagentStatus, AgentToolStatus};
use crate::timeline::Timeline;
use ide_core::IpcPath;
use ide_jsonrpc::Framing;
use std::time::Duration;

pub(crate) const TURN: &str = include_str!("../../tests/fixtures/acp-v2/turn.jsonl");
const SUBAGENT: &str = include_str!("../../tests/fixtures/acp-v2/subagent.jsonl");
const CANCEL: &str = include_str!("../../tests/fixtures/acp-v2/cancel.jsonl");
const RESUME: &str = include_str!("../../tests/fixtures/acp-v2/resume.jsonl");
const INITIALIZE_V1: &str = include_str!("../../tests/fixtures/acp-v2/initialize-v1.jsonl");
const NOTICE: &str = include_str!("../../tests/fixtures/acp-v2/notice.jsonl");

#[test]
fn turn_stats_computes_tokens_per_second_from_sample_deltas() {
    use crate::turn_stats::TurnStats;
    let mut stats = TurnStats::default();
    let mut sample = |at_ms, output| {
        stats.sample(
            &json!({"sessionUpdate": "usage_update", "used": 100 + output, "size": 1000,
                "_meta": {"com.jcode/tokenUsage": {"input": 50, "output": output}}}),
            at_ms,
        )
    };
    // First sample: no interval to measure yet.
    assert_eq!(sample(1000.0, 0).unwrap().tokens_per_s, None);
    // 30 tokens in 1.5 seconds.
    assert_eq!(sample(2500.0, 30).unwrap().tokens_per_s, Some(20.0));
    assert_eq!(sample(3500.0, 80).unwrap().tokens_per_s, Some(50.0));
    // The average spans the whole turn.
    assert_eq!(stats.stats().unwrap().average_tps, Some(80.0 / 2.5));
    // A zero-width interval says nothing.
    let zero = json!({"sessionUpdate": "usage_update", "used": 190, "size": 1000,
        "_meta": {"com.jcode/tokenUsage": {"input": 50, "output": 90}}});
    stats.sample(&zero, 3500.0);
    assert_eq!(stats.stats().unwrap().tokens_per_s, None);
    // A new turn measures afresh.
    stats.reset();
    assert_eq!(stats.stats(), None);
}

#[test]
fn auth_required_matches_authentication_words_and_sign_in_phrases() {
    for (code, message, expected) in [
        (AUTH_REQUIRED, "This account is not eligible.", true),
        (codes::INTERNAL_ERROR, "Auth required", true),
        (codes::INTERNAL_ERROR, "Authentication failed", true),
        (codes::INTERNAL_ERROR, "Failed to authenticate. API Error: 401", true),
        (codes::INTERNAL_ERROR, "Failed to authenticate. API Error: 403", true),
        (codes::INTERNAL_ERROR, "Not authenticated", true),
        (codes::INTERNAL_ERROR, "Authorization failed", true),
        (codes::INTERNAL_ERROR, "Authorize your account", true),
        (codes::INTERNAL_ERROR, "Unauthenticated", true),
        (codes::INTERNAL_ERROR, "Unauthentication error", true),
        (codes::INTERNAL_ERROR, "Unauthorized", true),
        (codes::INTERNAL_ERROR, "Unauthorization error", true),
        (codes::INTERNAL_ERROR, "OAuth token has expired", true),
        (codes::INTERNAL_ERROR, "OAuth2 token has expired", true),
        (codes::INTERNAL_ERROR, "You are not logged in", true),
        (codes::INTERNAL_ERROR, "You are logged out", true),
        (codes::INTERNAL_ERROR, "Please sign in", true),
        (codes::INTERNAL_ERROR, "Please log in", true),
        (codes::INTERNAL_ERROR, "Login required", true),
        (codes::INTERNAL_ERROR, "author", false),
        (codes::INTERNAL_ERROR, "authors", false),
        (codes::INTERNAL_ERROR, "authority", false),
        (codes::INTERNAL_ERROR, "authored", false),
        (codes::INTERNAL_ERROR, "reauthenticate", false),
        (codes::INTERNAL_ERROR, "preauthorized", false),
        (codes::INTERNAL_ERROR, "signal input failed", false),
        (codes::INTERNAL_ERROR, "catalog index failed", false),
        (codes::INTERNAL_ERROR, "login succeeded", false),
    ] {
        assert_eq!(auth_required(code, message), expected, "code={code}, message={message:?}");
    }
}

#[test]
fn service_warming_up_matches_opencode_startup_races_only() {
    for (code, message, data, expected) in [
        (
            codes::INTERNAL_ERROR,
            "Internal error: Internal service failure",
            Some(json!({"errorName": "ServiceUnavailableError"})),
            true,
        ),
        (
            codes::INTERNAL_ERROR,
            "Internal error: OpenCode server is unavailable",
            Some(json!({"errorName": "ServerUnavailable"})),
            true,
        ),
        (codes::INTERNAL_ERROR, "Location plugins did not finish activating", None, true),
        (
            codes::INTERNAL_ERROR,
            "Internal error: Internal service failure",
            Some(json!({"errorName": "SQLiteError"})),
            false,
        ),
        (codes::INTERNAL_ERROR, "Internal error: Internal service failure", None, false),
        (codes::INTERNAL_ERROR, "boom", None, false),
        (AUTH_REQUIRED, "Authentication required", None, false),
    ] {
        assert_eq!(
            service_warming_up(&RpcError::Server { code, message: message.into(), data: data.clone() }),
            expected,
            "code={code}, message={message:?}, data={data:?}"
        );
    }
}

#[test]
fn session_gone_matches_missing_session_ids_in_message_and_data_details() {
    for (code, message, data, expected) in [
        (codes::INVALID_PARAMS, "Unknown session: s1", None, true),
        (codes::INTERNAL_ERROR, "session not found: s1", None, true),
        (codes::INTERNAL_ERROR, "Session is not resumable", None, true),
        // OMP reports a generic message and names the missing session in `data.details`.
        (codes::INTERNAL_ERROR, "Internal error", Some(json!({ "details": "ACP session not found: s1" })), true),
        (codes::INVALID_PARAMS, "Invalid params", Some(json!({ "details": "Unknown session s1" })), true),
        (codes::INTERNAL_ERROR, "Internal error", Some(json!("ACP session not found: s1")), true),
        (-32002, "Resource not found", Some(json!({ "sessionId": "s1" })), true),
        (-32002, "Resource not found", None, true),
        // Qwen reports the missing resource as part of the message.
        (-32002, "Resource not found: session:f1e40400-ad9f-4048-ad08-84adcdbe389d", None, true),
        (-32002, "MCP resource not found", None, false),
        (codes::INTERNAL_ERROR, "Resource not found", None, false),
        (codes::INTERNAL_ERROR, "Internal error", Some(json!({ "errorName": "SessionNotFoundError" })), false),
        (codes::INTERNAL_ERROR, "Internal error: handler panicked", None, false),
        (codes::INTERNAL_ERROR, "Internal error", Some(json!({ "details": "Model catalog is empty" })), false),
        (AUTH_REQUIRED, "session not found: s1", None, false),
    ] {
        assert_eq!(
            discover::session_gone(&RpcError::Server { code, message: message.into(), data: data.clone() }),
            expected,
            "code={code}, message={message:?}, data={data:?}"
        );
    }
}

/// The messages of a fixture going `dir` (`in` or `out`).
pub(crate) fn frames(fixture: &str, dir: &str) -> Vec<Value> {
    fixture
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| serde_json::from_str::<Value>(l).unwrap())
        .filter(|f| f["dir"] == dir)
        .map(|f| f["msg"].clone())
        .collect()
}

/// The result of request `id` in a fixture.
fn result(fixture: &str, id: i64) -> Value {
    frames(fixture, "in").into_iter().find(|m| m["id"] == id && m.get("result").is_some()).unwrap()["result"].clone()
}

/// The `(session id, update)` of each `session/update` the agent sent.
fn updates(fixture: &str) -> Vec<(String, Value)> {
    frames(fixture, "in")
        .into_iter()
        .filter(|m| m["method"] == "session/update")
        .map(|m| (m["params"]["sessionId"].as_str().unwrap().to_owned(), m["params"]["update"].clone()))
        .collect()
}

fn tool(entry: &AgentEntry) -> (&str, AgentToolStatus, Option<&str>) {
    match entry {
        AgentEntry::Tool { title, status, output, .. } => (title.as_str(), *status, output.as_deref()),
        other => panic!("not a tool call: {other:?}"),
    }
}

#[test]
fn the_negotiating_request_carries_both_versions() {
    let p = initialize_params(&json!({ "name": "OpenIDEA", "version": "1.0" }));
    assert_eq!(p["protocolVersion"], 2);
    assert_eq!(p["info"]["name"], "OpenIDEA");
    assert_eq!(p["clientInfo"]["name"], "OpenIDEA");
    assert!(p["capabilities"].is_object());
    assert_eq!(p["clientCapabilities"]["subagents"], json!({}));
    assert_eq!(p["clientCapabilities"]["terminal"], false);
    assert_eq!(
        p["clientCapabilities"]["_meta"]["parameterizedModelPicker"], true,
        "Cursor and similar agents need parameterized model options (e.g. fast on/off)"
    );
    assert_eq!(p["capabilities"]["_meta"]["parameterizedModelPicker"], true);
    assert_eq!(
        p["clientCapabilities"]["_meta"]["jetbrains"]["air"]["capabilities"],
        json!(["modelList", "knownModels", "providerModels"]),
        "Junie only returns the model configOption when JetBrains Air capabilities are advertised"
    );
    assert_eq!(p["capabilities"]["auth"], json!({ "terminal": {} }));
    let elicitation = json!({ "form": {}, "url": {} });
    assert_eq!(p["clientCapabilities"]["elicitation"], elicitation);
    assert_eq!(p["capabilities"]["elicitation"], elicitation);
    // Boolean `type: "boolean"` config options are only sent to a client that says it renders
    // them. The spec nests the flag under `configOptions`; agents whose binding names it flat
    // read `booleanConfig`, so both go out, along with notices and compaction.
    let session = json!({
        "promptSuggestions": {},
        "booleanConfig": true,
        "configOptions": { "boolean": {} },
        "notices": {},
        "compaction": {},
    });
    assert_eq!(p["clientCapabilities"]["session"], session);
    assert_eq!(p["capabilities"]["session"], session);
    // What we sent in the capture is what claude-agent-acp negotiated v2 and v1 from.
    let sent = frames(TURN, "out")[0]["params"]["clientCapabilities"].clone();
    let mut expected = sent;
    expected["_meta"] = json!({
        "parameterizedModelPicker": true,
        "subagents": {},
        "opencode/child-session-updates": true,
        "jetbrains": { "air": { "capabilities": ["modelList", "knownModels", "providerModels"] } },
    });
    expected["elicitation"] = p["clientCapabilities"]["elicitation"].clone();
    expected["session"] = p["clientCapabilities"]["session"].clone();
    assert_eq!(expected, p["clientCapabilities"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn discovery_uses_session_options_without_creating_a_session_when_supported() {
    #[derive(Default)]
    struct OptionsAgent {
        peer: std::sync::OnceLock<Peer>,
        calls: parking_lot::Mutex<Vec<(String, Value)>>,
    }
    impl Handler for OptionsAgent {
        fn on_notification(&self, _: &str, _: Value) {}
        fn on_request(&self, method: &str, params: Value) -> Result<Value, (i64, String)> {
            self.calls.lock().push((method.to_owned(), params));
            match method {
                "initialize" => Ok(json!({
                    "protocolVersion": 2,
                    "info": { "name": "options-agent", "version": "1.0" },
                    "capabilities": { "session": { "options": {} } }
                })),
                "session/options" => Ok(json!({
                    "configOptions": [
                        {"id": "model", "category": "model", "type": "select", "currentValue": "m1",
                         "options": [{"value": "m1", "name": "One"}, {"value": "m2", "name": "Two"}]},
                        {"id": "effort", "type": "select", "currentValue": "high",
                         "options": [{"value": "low"}, {"value": "high"}]}
                    ],
                    "availableCommands": [
                        {"name": "review", "description": "Review changes"}
                    ]
                })),
                _ => Err((codes::METHOD_NOT_FOUND, format!("unexpected {method}"))),
            }
        }
    }
    let agent = Arc::new(OptionsAgent::default());
    let tmp = tempfile::tempdir().unwrap();
    let agent_for_connector = agent.clone();
    let connector: crate::Connector = Arc::new(move |_, _, client, _| {
        let (ca, cb) = tokio::io::duplex(1 << 20);
        let (car, caw) = tokio::io::split(ca);
        let (cbr, cbw) = tokio::io::split(cb);
        let agent_peer = Peer::connect_framed(cbr, cbw, agent_for_connector.clone(), Framing::Lines);
        let _ = agent_for_connector.peer.set(agent_peer);
        Ok(Peer::connect_framed(car, caw, client, Framing::Lines))
    });
    let mgr = crate::AgentManager::with_connector(
        crate::AgentPaths {
            project_root: tmp.path().to_path_buf(),
            store_dir: tmp.path().join("store"),
            worktrees_dir: tmp.path().join("worktrees"),
            models_file: tmp.path().join("models.json"),
            cli_dir: tmp.path().join("agent-cli"),
            custom_agents_dir: None,
            home_dir: None,
            env_secrets: None,
            catalogs: Arc::default(),
        },
        tokio::runtime::Handle::current(),
        connector,
    );
    mgr.commands("cursor", None).await.unwrap();
    let calls = agent.calls.lock();
    assert_eq!(calls.iter().map(|(m, _)| m.as_str()).collect::<Vec<_>>(), ["initialize", "session/options"]);
    let cursor = mgr.providers().into_iter().find(|p| p.id == "cursor").unwrap();
    assert_eq!(cursor.commands.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), ["review"]);
    assert!(cursor.thought_levels["m1"].iter().any(|o| o.id == "effort" && o.current.as_deref() == Some("high")));
}

#[tokio::test(flavor = "multi_thread")]
async fn discovery_reads_effort_and_fast_from_session_new_then_stops_the_agent() {
    #[derive(Default)]
    struct DiscoveryAgent {
        peer: std::sync::OnceLock<Peer>,
        calls: parking_lot::Mutex<Vec<(String, Value)>>,
    }
    impl Handler for DiscoveryAgent {
        fn on_notification(&self, _: &str, _: Value) {}
        fn on_request(&self, method: &str, params: Value) -> Result<Value, (i64, String)> {
            self.calls.lock().push((method.to_owned(), params));
            match method {
                "initialize" => Ok(json!({
                    "protocolVersion": 1,
                    "agentCapabilities": { "loadSession": true, "sessionCapabilities": { "close": {} } }
                })),
                "session/new" => Ok(json!({
                    "sessionId": "discover",
                    "configOptions": [
                        {"id": "model", "category": "model", "type": "select", "currentValue": "m1",
                         "options": [{"value": "m1", "name": "One"}, {"value": "m2", "name": "Two"}]},
                        {"id": "effort", "type": "select", "currentValue": "medium",
                         "options": [{"value": "low"}, {"value": "medium"}, {"value": "high"}]},
                        {"id": "fast", "type": "select", "currentValue": "false",
                         "options": [{"value": "false", "name": "Off"}, {"value": "true", "name": "On"}]}
                    ]
                })),
                _ => Ok(json!({})),
            }
        }
    }
    let agent = Arc::new(DiscoveryAgent::default());
    let tmp = tempfile::tempdir().unwrap();
    let agent_for_connector = agent.clone();
    let connector: crate::Connector = Arc::new(move |_, _, client, _| {
        let (ca, cb) = tokio::io::duplex(1 << 20);
        let (car, caw) = tokio::io::split(ca);
        let (cbr, cbw) = tokio::io::split(cb);
        let agent_peer = Peer::connect_framed(cbr, cbw, agent_for_connector.clone(), Framing::Lines);
        let _ = agent_for_connector.peer.set(agent_peer);
        Ok(Peer::connect_framed(car, caw, client, Framing::Lines))
    });
    let mgr = crate::AgentManager::with_connector(
        crate::AgentPaths {
            project_root: tmp.path().to_path_buf(),
            store_dir: tmp.path().join("store"),
            worktrees_dir: tmp.path().join("worktrees"),
            models_file: tmp.path().join("models.json"),
            cli_dir: tmp.path().join("agent-cli"),
            custom_agents_dir: None,
            home_dir: None,
            env_secrets: None,
            catalogs: Arc::default(),
        },
        tokio::runtime::Handle::current(),
        connector,
    );
    mgr.commands("cursor", None).await.unwrap();
    let calls = agent.calls.lock();
    assert_eq!(
        calls.iter().map(|(m, _)| m.as_str()).collect::<Vec<_>>(),
        ["initialize", "session/new", "session/close"]
    );
    assert_eq!(calls[1].1["mcpServers"], json!([]));
    assert_eq!(calls[1].1["_meta"]["openidea"]["ephemeral"], json!(true));
    assert_eq!(calls[2].1, json!({ "sessionId": "discover" }));
    let cursor = mgr.providers().into_iter().find(|p| p.id == "cursor").unwrap();
    // Per-model options (`effort`, `fast`, `context`) belong to the session's model, not provider-wide config.
    assert!(!cursor.config.iter().any(|o| o.id == "fast"));
    assert_eq!(cursor.thought_levels.keys().collect::<Vec<_>>(), ["m1"]);
    let fast = cursor.thought_levels["m1"].iter().find(|o| o.id == "fast").expect("fast option");
    assert_eq!(fast.category.as_deref(), Some("model_config"));
    assert_eq!(fast.current.as_deref(), Some("false"));
    assert!(cursor.thought_levels["m1"].iter().any(|o| o.category.as_deref() == Some("thought_level")));
}

#[test]
fn a_v2_initialize_response_reads_as_v1_capabilities() {
    let n = Negotiated::from_initialize(&result(TURN, 1));
    assert_eq!(n.generation, 2);
    assert!(!n.resume_instead_of_load(), "v2 maps `session/load` itself");
    assert!(n.load_session());
    assert!(n.prompt("image") && n.prompt("embeddedContext") && !n.prompt("audio"));
    assert!(n.session("fork") && n.session("resume") && n.session("close") && n.session("delete"));
    assert_eq!(n.meta("/claudeCode/promptQueueing"), Some(&json!(true)));
    assert_eq!(n.agent_info.as_ref().unwrap()["name"], "@agentclientprotocol/claude-agent-acp");
    assert_eq!(n.capabilities["mcpCapabilities"]["http"], true);
}

#[test]
fn a_v1_agent_answers_the_same_request_in_v1() {
    let response = result(INITIALIZE_V1, 1);
    let n = Negotiated::from_initialize(&response);
    assert_eq!(n.generation, 1);
    assert_eq!(n.capabilities, response["agentCapabilities"]);
    assert!(n.load_session() && n.prompt("image") && n.session("fork"));
    assert_eq!(n.meta.as_ref().unwrap()["steering"]["supported"], true);
}

#[test]
fn the_shape_decides_the_version_not_the_number() {
    // Reports version 2 in v1 shape (as Antigravity does).
    let n = Negotiated::from_initialize(&json!({ "protocolVersion": 2, "agentInfo": { "name": "x" },
        "agentCapabilities": { "loadSession": true, "promptCapabilities": { "image": true } } }));
    assert_eq!(n.generation, 1);
    assert!(n.load_session() && n.prompt("image"));
    // A bare v1 response.
    let n = Negotiated::from_initialize(&json!({ "protocolVersion": 1 }));
    assert_eq!((n.generation, n.load_session(), n.prompt("image")), (1, false, false));
    // v2 without session capabilities: no resume.
    let n = Negotiated::from_initialize(&json!({ "protocolVersion": 2, "info": { "name": "x", "version": "1" } }));
    assert_eq!((n.generation, n.load_session(), n.session("fork")), (2, false, false));
}

#[test]
fn picks_non_terminal_agent_auth_method() {
    let v1 = Negotiated::from_initialize(&json!({
        "protocolVersion": 1,
        "authMethods": [
            { "id": "cli_login", "_meta": { "terminal-auth": { "command": "copilot", "args": ["login"] } } },
            { "id": "terminal_login", "type": "terminal", "args": ["login"] },
            { "id": "api_key", "type": "env_var" },
            { "id": "github_oauth", "name": "GitHub OAuth" }
        ]
    }));
    assert_eq!(v1.agent_auth_method(), Some("github_oauth"));

    let v2 = Negotiated::from_initialize(&json!({
        "protocolVersion": 2,
        "info": { "name": "x", "version": "1" },
        "authMethods": [
            { "type": "terminal", "methodId": "cli", "name": "CLI", "args": ["login"] },
            { "type": "agent", "methodId": "oauth", "name": "OAuth" }
        ]
    }));
    assert_eq!(v2.agent_auth_method(), Some("oauth"));

    let terminal_only = Negotiated::from_initialize(&json!({
        "protocolVersion": 1,
        "authMethods": [{ "id": "cli", "type": "terminal", "args": ["login"] }]
    }));
    assert_eq!(terminal_only.agent_auth_method(), None);

    let codebuddy = Negotiated::from_initialize(&json!({ "protocolVersion": 1, "authMethods": [
        { "id": "iOA", "name": "Login with iOA" },
        { "id": "external", "name": "Login with Google/Github" },
        { "id": "internal", "name": "Login with WeChat" }
    ] }));
    assert_eq!(codebuddy.agent_auth_method(), None);
}

#[test]
fn meta_and_auth_methods_pass_through() {
    // The native shims advertise their extensions in `agentCapabilities._meta`.
    let shim = Negotiated::from_initialize(&json!({ "protocolVersion": 1, "agentCapabilities": {
        "loadSession": true, "sessionCapabilities": { "fork": {} },
        "_meta": { "openidea": { "rollback": true, "steer": true } } } }));
    assert!(shim.meta("/openidea/rollback").is_some() && shim.meta("/openidea/steer").is_some());
    assert!(shim.session("fork"));

    let v2 = Negotiated::from_initialize(&json!({ "protocolVersion": 2, "info": { "name": "x", "version": "1" },
        "capabilities": { "session": { "fork": null, "prompt": { "image": null } }, "_meta": { "openidea": { "steer": true } } },
        "authMethods": [{ "type": "agent", "methodId": "login", "name": "Log in" },
                        { "type": "terminal", "methodId": "cli", "name": "CLI", "args": ["login"] }] }));
    assert!(v2.meta("/openidea/steer").is_some());
    // `null` is "not supported".
    assert!(!v2.session("fork") && !v2.prompt("image"));
    assert_eq!(v2.auth_methods[0], json!({ "type": "agent", "id": "login", "name": "Log in" }));
    assert_eq!(v2.auth_methods[1]["id"], "cli");
    assert_eq!(v2.auth_methods[1]["args"], json!(["login"]));
}

/// The captured turn (a Bash command on a display terminal, a Write with a git patch, a
/// permission request) folds into the same entries a v1 agent's turn does.
#[test]
fn a_captured_v2_turn_folds_into_the_timeline() {
    let mut n = Normalizer::default();
    let mut t = Timeline::default();
    for (session, update) in updates(TURN) {
        for u in n.normalize(&session, &update) {
            assert_ne!(u["sessionUpdate"], "state_update");
            assert_ne!(u["sessionUpdate"], "terminal_update");
            t.apply(&u);
        }
    }
    let e = &t.entries;
    assert_eq!(e.len(), 4, "{e:#?}");
    assert_eq!(tool(&e[0]), ("ToolSearch", AgentToolStatus::Completed, Some("No matching deferred tools found")));
    let (title, status, output) = tool(&e[1]);
    assert_eq!((title, status), ("echo hello; ls -la /work/proj/note.txt 2>&1", AgentToolStatus::Failed));
    assert!(output.unwrap().starts_with("Exit code 1\nhello\nls: /private/tmp/"), "{output:?}");
    let AgentEntry::Tool { title, status, diffs, kind, .. } = &e[2] else { panic!() };
    assert_eq!(
        (title.as_str(), *status, kind.as_str()),
        ("Write /work/proj/note.txt", AgentToolStatus::Completed, "edit")
    );
    let [diff] = diffs.as_slice() else { panic!() };
    assert_eq!(diff.path, IpcPath("/work/proj/note.txt".into()));
    assert_eq!((diff.added, diff.removed), (1, 0));
    assert!(matches!(&e[3], AgentEntry::Agent { text, sent_ms: Some(_) } if text == "done"), "{:?}", e[3]);
}

/// jcode's memory notices arrive as `notice` updates and fold one muted entry each.
#[test]
fn notice_updates_fold_into_their_own_entries() {
    let mut n = Normalizer::default();
    let mut t = Timeline::default();
    for (session, update) in updates(NOTICE) {
        for u in n.normalize(&session, &update) {
            t.apply(&u);
        }
    }
    let e = &t.entries;
    assert_eq!(
        e[0],
        AgentEntry::Notice {
            title: "Memory injected".into(),
            description: "3 relevant memories injected into context (2100 chars, 50ms old)".into(),
            severity: "info".into(),
            meta: None,
        }
    );
    assert_eq!(
        e[1],
        AgentEntry::Notice {
            title: "Memory activity".into(),
            description: "Stored 1 memory from this turn".into(),
            severity: "info".into(),
            meta: None,
        }
    );
    assert!(matches!(&e[2], AgentEntry::Agent { text, sent_ms: Some(_) } if text == "It is in lexer.rs"), "{:?}", e[2]);
}

#[test]
fn a_captured_subagent_gets_its_card_and_timeline() {
    let mut n = Normalizer::default();
    let mut c = Conversation::default();
    let root = updates(SUBAGENT)[0].0.clone();
    for (session, update) in updates(SUBAGENT) {
        for u in n.normalize(&session, &update) {
            c.apply(Some(&session), &u, 1.0);
        }
    }
    let AgentEntry::Subagent { id, title, status, prompt, reply, tools, .. } = &c.main.entries[2] else {
        panic!("{:#?}", c.main.entries)
    };
    assert_eq!((title.as_deref(), *status, *tools), (Some("general-purpose"), AgentSubagentStatus::Done, 1));
    assert!(prompt.as_deref().unwrap().starts_with("List the files"));
    assert!(reply.as_deref().unwrap().contains("note.txt"));
    let child = c.timeline(&Some(id.clone())).unwrap();
    assert_eq!(tool(&child.entries[1]), ("ls", AgentToolStatus::Completed, Some("note.txt")));
    // The answer's chunks make one message.
    let AgentEntry::Agent { text, .. } = c.main.entries.last().unwrap() else { panic!() };
    assert!(text.starts_with("当前目录里只有一个文件") && text.ends_with("核。"), "{text}");
    assert_eq!(c.owner(Some(&root)), None);
}

#[test]
fn a_replayed_history_clears_each_message_before_its_chunks() {
    let mut n = Normalizer::default();
    let mut t = Timeline::default();
    let replay = updates(RESUME);
    for (session, update) in &replay {
        for u in n.normalize(session, update) {
            t.apply(&u);
        }
    }
    // The resume without a replay sent only its state snapshot; the replay, the history.
    assert_eq!(replay[0].1, json!({ "sessionUpdate": "state_update", "state": "idle" }));
    assert_eq!(t.entries.len(), 5);
    assert!(
        matches!(&t.entries[0], AgentEntry::User { text, steered: true, .. } if text.starts_with("Use the TodoWrite tool"))
    );
    assert!(
        matches!(&t.entries[4], AgentEntry::Agent { text, sent_ms: Some(_) } if text == "done"),
        "{:?}",
        t.entries[4]
    );
}

#[test]
fn whole_messages_add_only_what_their_chunks_did_not_say() {
    let mut n = Normalizer::default();
    let chunk = |id: &str, text: &str| json!({ "sessionUpdate": "agent_message_chunk", "messageId": id, "content": { "type": "text", "text": text } });
    let message = |kind: &str, id: &str, text: &str| json!({ "sessionUpdate": kind, "messageId": id, "content": [{ "type": "text", "text": text }] });
    assert_eq!(n.normalize("s", &chunk("m1", "Hel")).len(), 1);
    let out = n.normalize("s", &message("agent_message", "m1", "Hello"));
    assert_eq!(out, [json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "lo" } })]);
    // Repeated: nothing new.
    assert!(n.normalize("s", &message("agent_message", "m1", "Hello")).is_empty());
    // A message never streamed, and a thought.
    assert_eq!(n.normalize("s", &message("agent_message", "m2", "Hi"))[0]["content"]["text"], "Hi");
    let thought = n.normalize("s", &message("agent_thought", "m3", "hmm"));
    assert_eq!(thought[0]["sessionUpdate"], "agent_thought_chunk");
    // Cleared (replay), then streamed again: the chunks pass.
    assert!(
        n.normalize("s", &json!({ "sessionUpdate": "agent_message", "messageId": "m1", "content": [] })).is_empty()
    );
    assert_eq!(n.normalize("s", &chunk("m1", "Hello"))[0]["content"]["text"], "Hello");
    // The prompt's echo is the client's own entry.
    assert!(n.normalize("s", &message("user_message", "u1", "Fix it")).is_empty());
}

#[test]
fn tool_calls_are_announced_once_and_content_chunks_append() {
    let mut n = Normalizer::default();
    let out = n.normalize(
        "s",
        &json!({ "sessionUpdate": "tool_call_update", "toolCallId": "t", "name": "Read", "status": "pending" }),
    );
    assert_eq!(out[0]["sessionUpdate"], "tool_call");
    assert_eq!(out[0]["title"], "Read", "the name stands in for a missing title");
    let text = |t: &str| json!({ "type": "content", "content": { "type": "text", "text": t } });
    let out = n.normalize(
        "s",
        &json!({ "sessionUpdate": "tool_call_content_chunk", "toolCallId": "t", "content": text("a") }),
    );
    assert_eq!(out[0]["sessionUpdate"], "tool_call_update");
    n.normalize("s", &json!({ "sessionUpdate": "tool_call_content_chunk", "toolCallId": "t", "content": text("b") }));
    let out = n.normalize(
        "s",
        &json!({ "sessionUpdate": "tool_call_update", "toolCallId": "t", "title": null, "status": "completed" }),
    );
    assert_eq!(out[0], json!({ "sessionUpdate": "tool_call_update", "toolCallId": "t", "status": "completed" }));
    let mut t = Timeline::default();
    for u in [
        json!({ "sessionUpdate": "tool_call_update", "toolCallId": "u", "title": "Grep" }),
        json!({ "sessionUpdate": "tool_call_content_chunk", "toolCallId": "u", "content": text("one") }),
        json!({ "sessionUpdate": "tool_call_content_chunk", "toolCallId": "u", "content": text("two") }),
    ] {
        for v in n.normalize("s", &u) {
            t.apply(&v);
        }
    }
    assert_eq!(tool(&t.entries[0]).2, Some("one\ntwo"));
    // Tool calls are per session: a subagent's `t` is another call.
    assert_eq!(
        n.normalize("c", &json!({ "sessionUpdate": "tool_call_update", "toolCallId": "t" }))[0]["sessionUpdate"],
        "tool_call"
    );
}

#[test]
fn terminal_output_reaches_the_tool_calls_that_show_it() {
    let mut n = Normalizer::default();
    let mut t = Timeline::default();
    let data = |s: &str| {
        // `base64` of `s`, by hand: these are short.
        const A: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let mut out = String::new();
        for c in s.as_bytes().chunks(3) {
            let b = [c[0], *c.get(1).unwrap_or(&0), *c.get(2).unwrap_or(&0)];
            let v = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
            for i in 0..4 {
                out.push(if i <= c.len() { A[(v >> (18 - 6 * i) & 63) as usize] as char } else { '=' });
            }
        }
        out
    };
    for u in [
        json!({ "sessionUpdate": "terminal_update", "terminalId": "x" }),
        json!({ "sessionUpdate": "tool_call_update", "toolCallId": "t", "title": "make", "kind": "execute",
            "content": [{ "type": "terminal", "terminalId": "x" }] }),
        json!({ "sessionUpdate": "terminal_output_chunk", "terminalId": "x", "data": data("build") }),
        json!({ "sessionUpdate": "terminal_output_chunk", "terminalId": "x", "data": data("ing…\nok") }),
        json!({ "sessionUpdate": "terminal_update", "terminalId": "x", "exitStatus": { "exitCode": 0 } }),
        json!({ "sessionUpdate": "tool_call_update", "toolCallId": "t", "status": "completed" }),
    ] {
        for v in n.normalize("s", &u) {
            t.apply(&v);
        }
    }
    assert_eq!(tool(&t.entries[0]), ("make", AgentToolStatus::Completed, Some("building…\nok")));
    assert_eq!(base64("aGk="), b"hi");
    assert_eq!(base64("aGk"), b"hi");
}

#[test]
fn item_plans_become_the_plan_and_others_are_left_to_their_tool_call() {
    let mut n = Normalizer::default();
    let items = json!({ "sessionUpdate": "plan_update", "plan": { "type": "items", "planId": "plan",
        "entries": [{ "content": "look", "priority": "medium", "status": "completed" },
                    { "content": "answer", "priority": "medium", "status": "in_progress" }] } });
    let out = n.normalize("s", &items);
    assert_eq!(out, [json!({ "sessionUpdate": "plan", "entries": items["plan"]["entries"] })]);
    let md =
        json!({ "sessionUpdate": "plan_update", "plan": { "type": "markdown", "planId": "p2", "content": "# Plan" } });
    assert!(n.normalize("s", &md).is_empty());
    assert!(n.normalize("s", &json!({ "sessionUpdate": "plan_removed", "planId": "p2" })).is_empty());
    let out = n.normalize("s", &json!({ "sessionUpdate": "plan_removed", "planId": "plan" }));
    assert_eq!(out, [json!({ "sessionUpdate": "plan", "entries": [] })]);
}

#[test]
fn a_compaction_shows_as_a_tool_call() {
    let mut n = Normalizer::default();
    let mut t = Timeline::default();
    for u in [
        json!({ "sessionUpdate": "compaction_update", "compactionId": "c1", "status": "in_progress" }),
        json!({ "sessionUpdate": "compaction_summary_chunk", "compactionId": "c1", "content": { "type": "text", "text": "Fixed " } }),
        json!({ "sessionUpdate": "compaction_summary_chunk", "compactionId": "c1", "content": { "type": "text", "text": "the lexer" } }),
        json!({ "sessionUpdate": "compaction_update", "compactionId": "c1", "status": "completed" }),
    ] {
        for v in n.normalize("s", &u) {
            t.apply(&v);
        }
    }
    assert_eq!(tool(&t.entries[0]), ("Compact conversation", AgentToolStatus::Completed, Some("Fixed the lexer")));
    assert!(matches!(&t.entries[0], AgentEntry::Tool { compaction: Some(c), started_ms: Some(_), .. } if !c.stopped));
}

#[test]
fn a_cancelled_compaction_is_stopped_and_a_failed_one_says_why() {
    let (mut n, mut t) = (Normalizer::default(), Timeline::default());
    for u in [
        json!({ "sessionUpdate": "compaction_update", "compactionId": "c1", "status": "in_progress" }),
        json!({ "sessionUpdate": "compaction_update", "compactionId": "c1", "status": "cancelled" }),
        json!({ "sessionUpdate": "compaction_update", "compactionId": "c2", "status": "failed", "error": "No quota" }),
    ] {
        for v in n.normalize("s", &u) {
            t.apply(&v);
        }
    }
    let stopped = |e: &AgentEntry| matches!(e, AgentEntry::Tool { compaction: Some(c), .. } if c.stopped);
    assert_eq!(tool(&t.entries[0]), ("Compact conversation", AgentToolStatus::Failed, None));
    assert_eq!(tool(&t.entries[1]), ("Compact conversation", AgentToolStatus::Failed, Some("No quota")));
    assert_eq!((stopped(&t.entries[0]), stopped(&t.entries[1])), (true, false));
}

#[test]
fn git_patches_count_their_lines_per_file() {
    let patch = "diff --git a/src/a.rs b/src/a.rs\n--- a/src/a.rs\n+++ b/src/a.rs\n@@ -1,3 +1,3 @@\n fn a() {\n-    1\n+    2\n }\n@@ -10,2 +10,3 @@\n x\n+y\n z\ndiff --git a/old.rs b/old.rs\ndeleted file mode 100644\n--- a/old.rs\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-a\n-b\n";
    let update = json!({ "sessionUpdate": "tool_call_update", "toolCallId": "t", "title": "Edit", "content": [{ "type": "diff",
        "changes": [{ "operation": "modify", "path": "/repo/src/a.rs" }, { "operation": "delete", "path": "/repo/old.rs" },
                    { "operation": "add", "path": "/repo/bin.png", "fileType": "binary" }],
        "patch": { "format": "git_patch", "text": patch } }] });
    let mut t = Timeline::default();
    for v in Normalizer::default().normalize("s", &update) {
        t.apply(&v);
    }
    let AgentEntry::Tool { diffs, .. } = &t.entries[0] else { panic!() };
    let first = diffs[0].preview.as_ref().unwrap();
    assert!(first.numbered && first.patch.contains("@@ -10,2 +10,3 @@"));
    assert!(!first.patch.contains("old.rs"));
    assert!(diffs[1].preview.as_ref().unwrap().patch.ends_with("-a\n-b\n"));
    assert!(diffs[2].preview.is_none());
    let stats: Vec<(&str, u32, u32)> = diffs.iter().map(|d| (d.path.0.to_str().unwrap(), d.added, d.removed)).collect();
    assert_eq!(stats, [("/repo/src/a.rs", 2, 1), ("/repo/old.rs", 0, 2), ("/repo/bin.png", 0, 0)]);
}

/// Records what reaches the task's handler.
#[derive(Default)]
struct Recorder {
    seen: parking_lot::Mutex<Vec<(String, Value)>>,
}

impl Handler for Recorder {
    fn on_notification(&self, method: &str, params: Value) {
        self.seen.lock().push((method.to_owned(), params));
    }
    fn on_request(&self, method: &str, params: Value) -> Result<Value, (i64, String)> {
        self.seen.lock().push((method.to_owned(), params));
        Ok(json!({ "outcome": { "outcome": "selected", "optionId": "allow-once" } }))
    }
}

#[test]
fn air_subagent_updates_reach_the_task_in_both_generations() {
    for generation in [1, 2] {
        let recorder = Arc::new(Recorder::default());
        let dialect = Dialect::wrap(recorder.clone());
        dialect.generation.store(generation, Ordering::Release);
        let translate = |update: Value| {
            dialect.on_notification("session/update", json!({ "sessionId": "parent", "update": update }));
            let mut seen = recorder.seen.lock();
            assert_eq!(seen.len(), 1);
            let (method, params) = seen.pop().unwrap();
            assert_eq!(method, "session/update");
            assert_eq!(params["sessionId"], "parent");
            params["update"].clone()
        };
        let spawn = translate(json!({
            "sessionUpdate": "subagent_spawned", "subagentSessionId": "child.2",
            "name": "Explore", "task": "Find tests", "capabilities": { "cancel": true },
            "_meta": { "cursor": { "toolCallId": "t" } }
        }));
        assert_eq!(
            spawn,
            json!({
                "sessionUpdate": "subagent_update", "sessionId": "child.2",
                "title": "Explore", "description": "Find tests", "capabilities": { "cancel": true },
                "state": { "state": "running" },
                "_meta": { "cursor": { "toolCallId": "t" }, "openidea": { "announce": true } }
            })
        );
        for (state, reason) in
            [("completed", "end_turn"), ("failed", "error"), ("cancelled", "cancelled"), ("disconnected", "cancelled")]
        {
            let done = translate(json!({
                "sessionUpdate": "subagent_state_update", "subagentSessionId": "child.2", "state": state,
                "_meta": { "cursor": { "toolCallId": "t" } }
            }));
            assert_eq!(
                done,
                json!({
                    "sessionUpdate": "subagent_update", "sessionId": "child.2",
                    "state": { "state": "idle", "stopReason": reason },
                    "_meta": { "cursor": { "toolCallId": "t" } }
                })
            );
        }
        let native =
            json!({ "sessionUpdate": "subagent_update", "sessionId": "child", "state": { "state": "running" } });
        assert_eq!(translate(native.clone()), native);
    }
}

#[test]
fn invalid_air_subagent_updates_are_ignored() {
    for generation in [1, 2] {
        let recorder = Arc::new(Recorder::default());
        let dialect = Dialect::wrap(recorder.clone());
        dialect.generation.store(generation, Ordering::Release);
        for update in [
            json!({ "sessionUpdate": "subagent_spawned", "subagentSessionId": "" }),
            json!({ "sessionUpdate": "subagent_spawned", "subagentSessionId": "parent" }),
            json!({ "sessionUpdate": "subagent_state_update", "subagentSessionId": "", "state": "completed" }),
            json!({ "sessionUpdate": "subagent_state_update", "subagentSessionId": "child", "state": "unknown" }),
        ] {
            dialect.on_notification("session/update", json!({ "sessionId": "parent", "update": update }));
        }
        assert!(recorder.seen.lock().is_empty());
    }
}

#[test]
fn opencode_children_get_cards_and_run_as_background_tasks() {
    let recorder = Arc::new(Recorder::default());
    let dialect = Dialect::wrap(recorder.clone());
    dialect.generation.store(1, Ordering::Release);
    let mut c = Conversation::default();
    // Returns the children reported at work.
    let mut report = |parent: &str, child: &str, event: Value| -> Vec<String> {
        let mut params = json!({ "rootSessionId": "root", "parentSessionId": parent, "childSessionId": child });
        params.as_object_mut().unwrap().extend(event.as_object().unwrap().clone());
        dialect.on_notification("opencode/session/child_update", params);
        let mut working = Vec::new();
        for (method, params) in recorder.seen.lock().drain(..) {
            assert_eq!(method, "session/update");
            let update = &params["update"];
            if update["sessionUpdate"] == crate::BACKGROUND_TASKS_UPDATE {
                assert_eq!(params["sessionId"], "root");
                let tasks = update["tasks"].as_array().unwrap();
                assert!(tasks.iter().all(|t| t["task_type"] == "local_agent"));
                working = tasks.iter().map(|t| t["task_id"].as_str().unwrap().to_owned()).collect();
            }
            c.apply(params["sessionId"].as_str(), update, 1.0);
        }
        working
    };
    let status = |status: &str| json!({ "type": "status", "title": "Explore", "status": status });
    assert_eq!(report("root", "a", status("created")), ["a"]);
    assert_eq!(report("a", "b", status("created")), ["a", "b"]);
    let tool = json!({ "sessionUpdate": "tool_call", "toolCallId": "a:t", "title": "Explore: a.rs", "kind": "read",
        "_meta": { "opencode/child-session": { "id": "a", "title": "Explore" } } });
    report("root", "a", json!({ "type": "update", "update": tool }));
    assert_eq!(report("root", "a", status("completed")), ["b"], "a nested child works on");
    let mut failed = status("failed");
    failed["error"] = json!({ "type": "unknown", "message": "offline" });
    assert!(report("a", "b", failed).is_empty());
    assert_eq!(report("root", "a", status("running")), ["a"], "a child can start again");
    assert!(report("root", "a", status("interrupted")).is_empty());

    assert!(matches!(c.main.entries.as_slice(), [AgentEntry::Subagent {
        title: Some(title), status: AgentSubagentStatus::Cancelled, activity: Some(activity), ..
    }] if title == "Explore" && activity == "a.rs"));
    assert!(matches!(c.timeline(&Some("a".into())).unwrap().entries.as_slice(), [
        AgentEntry::Subagent { status: AgentSubagentStatus::Failed, error: Some(error), .. },
        AgentEntry::Tool { title, .. },
    ] if title == "a.rs" && error == "offline"));
}

#[test]
fn v2_permission_requests_reach_the_task_with_their_tool_call() {
    let recorder = Arc::new(Recorder::default());
    let dialect = Dialect::wrap(recorder.clone());
    dialect.generation.store(2, Ordering::Release);
    let request = frames(TURN, "in").into_iter().find(|m| m["method"] == "session/request_permission").unwrap();
    let answer = dialect.on_request("session/request_permission", request["params"].clone()).unwrap();
    assert_eq!(answer["outcome"]["optionId"], "allow-once");
    let seen = recorder.seen.lock();
    let params = &seen[0].1;
    assert_eq!(params["toolCall"]["title"], "Write /work/proj/note.txt");
    assert_eq!(params["toolCall"]["toolCallId"], "toolu_01QuF3wSLUeeMp5QTuiNoTBn");
    assert_eq!(params["toolCall"]["content"][0]["path"], "/work/proj/note.txt");
    assert_eq!(params["options"].as_array().unwrap().len(), request["params"]["options"].as_array().unwrap().len());

    // A v1 dialect leaves both directions alone.
    let recorder = Arc::new(Recorder::default());
    let dialect = Dialect::wrap(recorder.clone());
    dialect.generation.store(1, Ordering::Release);
    let update =
        json!({ "sessionId": "s", "update": { "sessionUpdate": "tool_call", "toolCallId": "t", "title": "x" } });
    dialect.on_notification("session/update", update.clone());
    assert_eq!(recorder.seen.lock()[0].1, update);
}

/// A scripted v2 agent: answers each request from `answers`, and on `session/prompt`
/// answers at once, then (on its own thread) sends `then`.
struct ScriptedAgent {
    peer: std::sync::OnceLock<Peer>,
    then: parking_lot::Mutex<Vec<Value>>,
    prompt: Result<Value, (i64, String)>,
    requests: parking_lot::Mutex<Vec<(String, Value)>>,
}

impl Handler for ScriptedAgent {
    fn on_notification(&self, method: &str, params: Value) {
        self.requests.lock().push((method.to_owned(), params));
    }

    fn on_request(&self, method: &str, params: Value) -> Result<Value, (i64, String)> {
        self.requests.lock().push((method.to_owned(), params.clone()));
        match method {
            "initialize" => Ok(result(TURN, 1)),
            "session/new" => Ok(result(TURN, 2)),
            "session/resume" => Ok(result(RESUME, 2)),
            "session/prompt" => {
                let peer = self.peer.get().unwrap().clone();
                let then = std::mem::take(&mut *self.then.lock());
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_millis(20));
                    for m in then {
                        peer.notify("session/update", &m).unwrap();
                    }
                });
                self.prompt.clone()
            }
            _ => Ok(json!({})),
        }
    }
}

async fn connect(agent: Arc<ScriptedAgent>) -> (Conn, Arc<Recorder>) {
    let (a, b) = tokio::io::duplex(1 << 20);
    let (ar, aw) = tokio::io::split(a);
    let (br, bw) = tokio::io::split(b);
    let _ = agent.peer.set(Peer::connect_framed(br, bw, agent.clone(), Framing::Lines));
    let recorder = Arc::new(Recorder::default());
    let dialect = Dialect::wrap(recorder.clone());
    let conn = Conn::new(Peer::connect_framed(ar, aw, dialect.clone(), Framing::Lines), dialect);
    let n = conn.initialize(&json!({ "name": "OpenIDEA", "version": "0" })).await.unwrap();
    assert_eq!((n.generation, conn.generation()), (2, 2));
    (conn, recorder)
}

fn scripted(prompt: Result<Value, (i64, String)>, then: Vec<Value>) -> Arc<ScriptedAgent> {
    Arc::new(ScriptedAgent {
        peer: Default::default(),
        then: parking_lot::Mutex::new(then),
        prompt,
        requests: Default::default(),
    })
}

fn state(session: &str, state: Value) -> Value {
    let mut update = json!({ "sessionUpdate": "state_update" });
    update.as_object_mut().unwrap().extend(state.as_object().unwrap().clone());
    json!({ "sessionId": session, "update": update })
}

#[tokio::test(flavor = "multi_thread")]
async fn a_v2_prompt_resolves_when_its_session_goes_idle() {
    // The captured cancelled turn: running, a cancel, then `idle` with `cancelled`.
    let session = "caf5db42-df04-40e3-bb8b-e270510e17ca";
    let tail: Vec<Value> = frames(CANCEL, "in")
        .into_iter()
        .skip_while(|m| m["id"] != 4)
        .filter(|m| m["method"] == "session/update")
        .map(|m| m["params"].clone())
        .collect();
    // A stale snapshot and a subagent's own `idle` come first: neither ends the turn.
    let mut then = vec![
        state(session, json!({ "state": "idle" })),
        state("child", json!({ "state": "idle", "stopReason": "end_turn" })),
    ];
    then.extend(tail);
    let agent = scripted(Ok(result(CANCEL, 4)), then);
    let (conn, recorder) = connect(agent.clone()).await;
    let reply: Value =
        conn.request("session/prompt", json!({ "sessionId": session, "prompt": [] }), None).await.unwrap();
    assert_eq!(reply["stopReason"], "cancelled");
    assert!(reply["usage"].is_object());
    // Everything before the `idle` reached the task first; no state updates did.
    let seen = recorder.seen.lock();
    assert!(seen.iter().any(|(_, p)| p["update"]["sessionUpdate"] == "session_info_update"));
    assert!(seen.iter().all(|(_, p)| p["update"]["sessionUpdate"] != "state_update"));
    assert!(conn.dialect.turns.lock().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_failed_v2_turn_is_an_error_and_a_queued_cancel_is_a_cancelled_turn() {
    let failed = state(
        "s",
        json!({ "state": "idle", "stopReason": "error",
        "error": { "code": -32000, "message": "Authentication required" } }),
    );
    let agent = scripted(Ok(json!({ "messageId": "m" })), vec![failed]);
    let (conn, _) = connect(agent).await;
    let err =
        conn.request::<_, Value>("session/prompt", json!({ "sessionId": "s", "prompt": [] }), None).await.unwrap_err();
    assert!(
        matches!(err, RpcError::Server { code: -32000, ref message, .. } if message == "Authentication required"),
        "{err:?}"
    );

    let agent = scripted(Err((codes::REQUEST_CANCELLED, "cancelled".into())), Vec::new());
    let (conn, _) = connect(agent).await;
    let reply: Value = conn.request("session/prompt", json!({ "sessionId": "s", "prompt": [] }), None).await.unwrap();
    assert_eq!(reply["stopReason"], "cancelled");

    // The agent going away fails the turn.
    let agent = scripted(Ok(json!({ "messageId": "m" })), Vec::new());
    let (conn, _) = connect(agent.clone()).await;
    let prompt = conn.request::<_, Value>("session/prompt", json!({ "sessionId": "s", "prompt": [] }), None);
    let killer = async {
        tokio::time::sleep(Duration::from_millis(50)).await;
        agent.peer.get().unwrap().kill();
    };
    let (r, ()) = tokio::join!(prompt, killer);
    assert!(matches!(r, Err(RpcError::Closed)), "{r:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn v1_requests_are_sent_in_v2() {
    let agent = scripted(Ok(json!({})), Vec::new());
    let (conn, recorder) = connect(agent.clone()).await;
    let _: Value = conn.request("session/new", json!({ "cwd": "/p", "mcpServers": [] }), None).await.unwrap();
    let _: Value =
        conn.request("session/load", json!({ "sessionId": "s1", "cwd": "/p", "mcpServers": [] }), None).await.unwrap();
    let _: Value = conn
        .request("session/set_config_option", json!({ "sessionId": "s1", "configId": "model", "value": "haiku" }), None)
        .await
        .unwrap();
    let _: Value = conn.request("authenticate", json!({ "methodId": "x" }), None).await.unwrap();
    let requests = agent.requests.lock().clone();
    let methods: Vec<&str> = requests.iter().map(|(m, _)| m.as_str()).collect();
    assert_eq!(methods, ["initialize", "session/new", "session/resume", "session/set_config_option", "auth/login"]);
    assert!(requests[2].1.get("replayFrom").is_none(), "resumed without a replay");
    assert_eq!(requests[3].1["type"], "id");
    // The commands of both setup responses, as v1 updates.
    let seen = recorder.seen.lock();
    let commands: Vec<&Value> = seen
        .iter()
        .filter(|(_, p)| p["update"]["sessionUpdate"] == "available_commands_update")
        .map(|(_, p)| &p["sessionId"])
        .collect();
    assert_eq!(commands, [&json!("28846a4c-c3e8-4a45-a3d0-c19f10d19d1a"), &json!("s1")]);
}

#[test]
fn stdio_mcp_is_v1_baseline_and_negotiated_in_v2() {
    assert!(super::Negotiated::from_initialize(&json!({"protocolVersion":1,"agentCapabilities":{}})).mcp_stdio());
    assert!(!super::Negotiated::from_initialize(&json!({"info":{},"capabilities":{"session":{}}})).mcp_stdio());
    assert!(
        super::Negotiated::from_initialize(&json!({"info":{},"capabilities":{"session":{"mcp":{"stdio":{}}}}}))
            .mcp_stdio()
    );
}

/// A v1 agent that answers `initialize` with `init` and records every request it gets.
/// Keeps its own `Peer` so the duplex stays open while the client sends.
struct V1Agent {
    init: Value,
    peer: std::sync::OnceLock<Peer>,
    requests: parking_lot::Mutex<Vec<(String, Value)>>,
}

impl Handler for V1Agent {
    fn on_notification(&self, _: &str, _: Value) {}

    fn on_request(&self, method: &str, params: Value) -> Result<Value, (i64, String)> {
        self.requests.lock().push((method.to_owned(), params));
        Ok(if method == "initialize" { self.init.clone() } else { json!({}) })
    }
}

async fn connect_v1(agent: Arc<V1Agent>) -> (Conn, Negotiated) {
    let (a, b) = tokio::io::duplex(1 << 20);
    let (ar, aw) = tokio::io::split(a);
    let (br, bw) = tokio::io::split(b);
    let _ = agent.peer.set(Peer::connect_framed(br, bw, agent.clone(), Framing::Lines));
    let dialect = Dialect::wrap(Arc::new(Recorder::default()));
    let conn = Conn::new(Peer::connect_framed(ar, aw, dialect.clone(), Framing::Lines), dialect);
    let n = conn.initialize(&json!({ "name": "OpenIDEA", "version": "0" })).await.unwrap();
    assert_eq!((n.generation, conn.generation()), (1, 1));
    (conn, n)
}

fn v1_agent(init: Value) -> Arc<V1Agent> {
    Arc::new(V1Agent { init, peer: Default::default(), requests: Default::default() })
}

/// A v1 agent that advertises `sessionCapabilities.resume` instead of `loadSession`
/// (DeepSeek Harness) can reopen a saved session, but only through `session/resume`.
#[tokio::test(flavor = "multi_thread")]
async fn a_v1_agent_with_resume_instead_of_load_reopens_through_session_resume() {
    let agent = v1_agent(json!({
        "protocolVersion": 1,
        "agentInfo": { "name": "deepseek-harness-acp", "version": "0.0.1" },
        "agentCapabilities": { "sessionCapabilities": { "close": {}, "list": {}, "resume": {} } },
    }));
    let (conn, n) = connect_v1(agent.clone()).await;
    assert!(n.load_session(), "a resume-only agent is reloadable");
    assert!(n.resume_instead_of_load());
    assert!(n.session("resume"));

    let params = json!({ "sessionId": "s1", "cwd": "/p", "mcpServers": [] });
    let _: Value = conn.request("session/load", params.clone(), None).await.unwrap();
    let requests = agent.requests.lock().clone();
    assert_eq!(requests.iter().map(|(m, _)| m.as_str()).collect::<Vec<_>>(), ["initialize", "session/resume"]);
    assert_eq!(requests[1].1, params, "same request shape as `session/load`");
}

/// Every other v1 agent is untouched: `loadSession` still sends `session/load`, and an
/// agent advertising neither capability is not treated as loadable.
#[tokio::test(flavor = "multi_thread")]
async fn v1_agents_that_do_not_advertise_resume_keep_session_load() {
    for (init, loadable) in [
        (json!({ "protocolVersion": 1, "agentCapabilities": { "loadSession": true } }), true),
        (json!({ "protocolVersion": 1, "agentCapabilities": { "loadSession": false } }), false),
        (json!({ "protocolVersion": 1, "agentCapabilities": { "sessionCapabilities": { "resume": null } } }), false),
        (json!({ "protocolVersion": 1 }), false),
    ] {
        let agent = v1_agent(init);
        let (conn, n) = connect_v1(agent.clone()).await;
        assert_eq!(n.load_session(), loadable);
        assert!(!n.resume_instead_of_load());
        let _: Value = conn.request("session/load", json!({ "sessionId": "s1" }), None).await.unwrap();
        let methods: Vec<String> = agent.requests.lock().iter().map(|(m, _)| m.clone()).collect();
        assert_eq!(methods, ["initialize", "session/load"]);
    }
    // `loadSession: true` wins over a resume-only advertisement.
    let agent = v1_agent(json!({
        "protocolVersion": 1,
        "agentCapabilities": { "loadSession": true, "sessionCapabilities": { "resume": {} } },
    }));
    let (conn, n) = connect_v1(agent.clone()).await;
    assert!(n.load_session() && !n.resume_instead_of_load());
    let _: Value = conn.request("session/load", json!({ "sessionId": "s1" }), None).await.unwrap();
    let methods: Vec<String> = agent.requests.lock().iter().map(|(m, _)| m.clone()).collect();
    assert_eq!(methods, ["initialize", "session/load"]);
}

/// Regression test for #9682: Junie omits the `model` configOption from `session/new` unless
/// `initialize` advertises `clientCapabilities._meta.jetbrains.air.capabilities`, and when it
/// does include `model`, its options are grouped by provider.
#[tokio::test(flavor = "multi_thread")]
async fn junie_discovery_advertises_jetbrains_air_capabilities_and_flattens_grouped_models() {
    #[derive(Default)]
    struct JunieAgent {
        peer: std::sync::OnceLock<Peer>,
        advertised_air_caps: AtomicBool,
    }
    impl Handler for JunieAgent {
        fn on_notification(&self, _: &str, _: Value) {}
        fn on_request(&self, method: &str, params: Value) -> Result<Value, (i64, String)> {
            match method {
                "initialize" => {
                    let has_caps = params
                        .pointer("/clientCapabilities/_meta/jetbrains/air/capabilities")
                        .and_then(Value::as_array)
                        .is_some_and(|caps| {
                            ["modelList", "knownModels", "providerModels"]
                                .iter()
                                .all(|req| caps.iter().any(|c| c.as_str() == Some(*req)))
                        });
                    self.advertised_air_caps.store(has_caps, Ordering::Release);
                    Ok(json!({
                        "protocolVersion": 1,
                        "agentInfo": { "name": "junie", "version": "26.12.2" },
                        "agentCapabilities": { "loadSession": true, "sessionCapabilities": { "close": {} } }
                    }))
                }
                "session/new" => {
                    let mut config_options = vec![
                        json!({
                            "id": "mode",
                            "category": "mode",
                            "type": "select",
                            "currentValue": "code",
                            "options": [{"value": "code", "name": "Code"}, {"value": "ask", "name": "Ask"}]
                        }),
                        json!({
                            "id": "brave_mode",
                            "type": "boolean",
                            "currentValue": false
                        }),
                    ];
                    if self.advertised_air_caps.load(Ordering::Acquire) {
                        config_options.push(json!({
                            "id": "model",
                            "category": "model",
                            "type": "select",
                            "currentValue": "junie-lite",
                            "options": [
                                {
                                    "group": "jetbrains-ai",
                                    "name": "JetBrains AI",
                                    "options": [
                                        {"value": "junie-lite", "name": "Lite"},
                                        {"value": "junie-pro", "name": "Pro"}
                                    ]
                                }
                            ]
                        }));
                    }
                    Ok(json!({
                        "sessionId": "junie-session",
                        "configOptions": config_options
                    }))
                }
                _ => Ok(json!({})),
            }
        }
    }

    let agent = Arc::new(JunieAgent::default());
    let tmp = tempfile::tempdir().unwrap();
    let custom_agents = tmp.path().join("agents");
    std::fs::create_dir_all(&custom_agents).unwrap();
    std::fs::write(
        custom_agents.join("junie.toml"),
        "name = \"Junie\"\ncommand = \"junie\"\nargs = [\"--acp=true\"]\n",
    )
    .unwrap();
    let agent_for_connector = agent.clone();
    let connector: crate::Connector = Arc::new(move |_, _, client, _| {
        let (ca, cb) = tokio::io::duplex(1 << 20);
        let (car, caw) = tokio::io::split(ca);
        let (cbr, cbw) = tokio::io::split(cb);
        let agent_peer = Peer::connect_framed(cbr, cbw, agent_for_connector.clone(), Framing::Lines);
        let _ = agent_for_connector.peer.set(agent_peer);
        Ok(Peer::connect_framed(car, caw, client, Framing::Lines))
    });
    let mgr = crate::AgentManager::with_connector(
        crate::AgentPaths {
            project_root: tmp.path().to_path_buf(),
            store_dir: tmp.path().join("store"),
            worktrees_dir: tmp.path().join("worktrees"),
            models_file: tmp.path().join("models.json"),
            cli_dir: tmp.path().join("agent-cli"),
            custom_agents_dir: Some(custom_agents),
            home_dir: None,
            env_secrets: None,
            catalogs: Arc::default(),
        },
        tokio::runtime::Handle::current(),
        connector,
    );

    mgr.commands("junie", None).await.unwrap();
    assert!(agent.advertised_air_caps.load(Ordering::Acquire), "initialize must advertise JetBrains Air capabilities");
    let junie = mgr.providers().into_iter().find(|p| p.id == "junie").unwrap();
    let model = junie.config.iter().find(|o| o.category.as_deref() == Some("model")).expect("model configOption");
    assert_eq!(model.current.as_deref(), Some("junie-lite"));
    let values: Vec<(&str, &str)> = model.values.iter().map(|v| (v.value.as_str(), v.name.as_str())).collect();
    assert_eq!(values, [("junie-lite", "Lite"), ("junie-pro", "Pro")]);
}

#[test]
fn turn_stats_cache_hit_ratio_needs_cache_counters() {
    use crate::turn_stats::TurnStats;
    let mut stats = TurnStats::default();
    let cached = json!({"sessionUpdate": "usage_update", "used": 400, "size": 1000,
        "_meta": {"com.jcode/tokenUsage": {"input": 100, "output": 50,
            "cache_read_input": 250, "cache_creation_input": 150}}});
    assert_eq!(stats.sample(&cached, 1000.0).unwrap().cache_hit, Some(0.5));
    // A sample with no cache counters at all: nothing to say.
    let plain = json!({"sessionUpdate": "usage_update", "used": 400, "size": 1000,
        "_meta": {"com.jcode/tokenUsage": {"input": 400, "output": 50}}});
    assert_eq!(stats.sample(&plain, 2000.0).unwrap().cache_hit, None);
    // The latest sample with cache counters decides.
    assert_eq!(stats.sample(&cached, 3000.0).unwrap().cache_hit, Some(0.5));
}

#[test]
fn turn_stats_context_usage_comes_from_the_standard_fields() {
    use crate::turn_stats::TurnStats;
    let mut stats = TurnStats::default();
    let s = stats
        .sample(&json!({"sessionUpdate": "usage_update", "used": 250, "size": 1000, "cost": null}), 1000.0)
        .unwrap();
    assert_eq!(s.context_used, 250);
    assert_eq!(s.context_size, 1000);
    assert_eq!(s.sample, crate::model::AgentSample { used: 250, size: 1000, ..Default::default() });
    // Without `size`, or a zero one, the update is not a usage sample at all.
    assert_eq!(stats.sample(&json!({"sessionUpdate": "usage_update", "used": 250}), 2000.0), None);
    assert_eq!(stats.sample(&json!({"sessionUpdate": "usage_update", "used": 250, "size": 0}), 3000.0), None);
    // The latest sample still stands.
    assert_eq!(stats.stats().unwrap().context_used, 250);
}

#[test]
fn turn_stats_of_sessions_are_independent() {
    use crate::turn_stats::TurnStats;
    use std::collections::HashMap;
    let mut sessions: HashMap<&str, TurnStats> = HashMap::new();
    let root = json!({"sessionUpdate": "usage_update", "used": 100, "size": 1000,
        "_meta": {"com.jcode/tokenUsage": {"output": 40}}});
    let child = json!({"sessionUpdate": "usage_update", "used": 900, "size": 2000,
        "_meta": {"com.jcode/tokenUsage": {"output": 10, "cache_read_input": 90, "cache_creation_input": 10}}});
    sessions.entry("root").or_default().sample(&root, 1000.0);
    sessions.entry("child").or_default().sample(&child, 1000.0);
    sessions.entry("root").or_default().sample(&root, 3000.0);
    let root = sessions["root"].stats().unwrap();
    let child = sessions["child"].stats().unwrap();
    assert_eq!(root.context_size, 1000);
    assert_eq!(root.cache_hit, None);
    assert_eq!(child.context_size, 2000);
    assert_eq!(child.cache_hit, Some(0.9));
}

#[test]
fn updates_without_meta_yield_no_counters_and_no_error() {
    use crate::turn_stats::TurnStats;
    let mut stats = TurnStats::default();
    // An older agent sends the standard fields only: context usage works, nothing else does.
    let s = stats
        .sample(&json!({"sessionUpdate": "usage_update", "used": 500, "size": 1000, "_meta": null}), 1000.0)
        .unwrap();
    assert_eq!((s.context_used, s.context_size), (500, 1000));
    assert_eq!(s.cache_hit, None);
    assert_eq!(s.tokens_per_s, None);
    assert_eq!(s.average_tps, None);
    // A `_meta` that is not the tokenUsage object changes nothing.
    let s = stats
        .sample(
            &json!({"sessionUpdate": "usage_update", "used": 500, "size": 1000,
            "_meta": {"com.jcode/other": {"x": 1}}}),
            2000.0,
        )
        .unwrap();
    assert_eq!(s.sample.output, None);
    assert_eq!(s.tokens_per_s, None);
    // Nulls inside the counters read as absent, not as zero.
    let s = stats
        .sample(
            &json!({"sessionUpdate": "usage_update", "used": 500, "size": 1000,
            "_meta": {"com.jcode/tokenUsage": {"input": null, "output": 7, "cache_read_input": null}}}),
            3000.0,
        )
        .unwrap();
    assert_eq!(s.sample.input, None);
    assert_eq!(s.sample.output, Some(7));
    assert_eq!(s.cache_hit, None);
}
