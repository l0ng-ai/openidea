//! The Codex shim against codex transcripts: frames recorded from the real
//! `codex app-server` (`record_codex_fixtures`, ignored) or written by hand where a
//! recording isn't possible, played back by a fake codex.
//!
//! A transcript is JSONL: a `{"type":"meta",…}` line, then `{"dir":"out","frame":…}` for
//! each frame the shim sent and `{"dir":"in","frame":…}` for each frame codex sent.

use super::translate::*;
use super::*;
use crate::{AgentEntry, AgentToolStatus};
use std::collections::VecDeque;
use std::path::PathBuf;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};

struct ModelPages {
    pages: Mutex<VecDeque<Result<Value, (i64, String)>>>,
    cursors: Mutex<Vec<Value>>,
}

impl Handler for ModelPages {
    fn on_notification(&self, _: &str, _: Value) {}

    fn on_request(&self, method: &str, params: Value) -> Result<Value, (i64, String)> {
        assert_eq!(method, "model/list", "listing models must never start a thread or turn");
        self.cursors.lock().push(params["cursor"].clone());
        self.pages.lock().pop_front().expect("another expected page")
    }
}

fn model_peer(pages: Arc<ModelPages>) -> (Peer, Peer) {
    let (ours, theirs) = tokio::io::duplex(1 << 16);
    let (read, write) = tokio::io::split(theirs);
    let server = Peer::connect_framed(read, write, pages, Framing::Lines);
    let (read, write) = tokio::io::split(ours);
    (Peer::connect_framed(read, write, Arc::new(ide_jsonrpc::NoopHandler), Framing::Lines), server)
}

#[tokio::test]
async fn model_pagination_failure_does_not_cache_an_incomplete_catalog() {
    let first = json!({ "data": [{ "id": "first" }], "nextCursor": "next" });
    let pages = Arc::new(ModelPages {
        pages: Mutex::new(VecDeque::from([
            Ok(first.clone()),
            Err((-32000, "authentication expired".into())),
            Ok(first),
            Ok(json!({ "data": [{ "id": "second" }], "nextCursor": null })),
        ])),
        cursors: Mutex::default(),
    });
    let (peer, server) = model_peer(pages.clone());
    let shim = CodexShim {
        runtime: tokio::runtime::Handle::current(),
        codex: OnceLock::from(peer.clone()),
        client: OnceLock::new(),
        state: Mutex::default(),
        models: tokio::sync::Mutex::new(None),
        skills: tokio::sync::Mutex::new(()),
    };
    assert_eq!(shim.models().await.unwrap_err().message, "authentication expired");
    let models = shim.models().await.unwrap();
    assert_eq!(models.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), ["first", "second"]);
    assert_eq!(shim.models().await.unwrap().len(), 2);
    assert_eq!(*pages.cursors.lock(), [Value::Null, json!("next"), Value::Null, json!("next")]);
    peer.kill();
    server.kill();
}

#[tokio::test]
async fn repeated_or_invalid_model_cursors_and_malformed_pages_are_failures() {
    for pages in [
        vec![json!({ "data": [], "nextCursor": "a" }), json!({ "data": [], "nextCursor": "a" })],
        vec![
            json!({ "data": [], "nextCursor": "a" }),
            json!({ "data": [], "nextCursor": "b" }),
            json!({ "data": [], "nextCursor": "a" }),
        ],
        vec![json!({ "data": [], "nextCursor": 7 })],
        vec![json!({ "nextCursor": null })],
        vec![json!({ "data": [{}], "nextCursor": null })],
    ] {
        let pages =
            Arc::new(ModelPages { pages: Mutex::new(pages.into_iter().map(Ok).collect()), cursors: Mutex::default() });
        let (peer, server) = model_peer(pages);
        assert!(list_models(&peer).await.is_err());
        peer.kill();
        server.kill();
    }
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn native_discovery_only_initializes_and_pages_models_then_stops_the_process() {
    use std::os::unix::fs::PermissionsExt;
    let tmp = tempfile::tempdir().unwrap();
    let script = tmp.path().join("fake-codex");
    std::fs::write(
        &script,
        r#"#!/usr/bin/env python3
import json, os, pathlib, sys
pathlib.Path('pid').write_text(str(os.getpid()))
for line in sys.stdin:
    request = json.loads(line)
    with pathlib.Path('requests').open('a') as f:
        f.write(json.dumps(request) + '\n')
    method = request['method']
    if method == 'initialized':
        continue
    if method == 'initialize':
        result = {}
    elif method == 'config/read':
        result = {'config': {'model': 'one', 'model_reasoning_effort': 'high',
            'approval_policy': 'never', 'sandbox_mode': 'danger-full-access'}}
    elif method == 'configRequirements/read':
        result = {'requirements': {'allowedSandboxModes': ['workspace-write', 'read-only'],
            'allowedApprovalPolicies': ['on-request', 'untrusted']}}
    elif method == 'model/list':
        cursor = request['params']['cursor']
        model = 'one' if cursor is None else 'two'
        result = {'data': [{'id': model, 'isDefault': cursor is None,
            'defaultReasoningEffort': 'low',
            'supportedReasoningEfforts': [{'reasoningEffort': 'low'}, {'reasoningEffort': 'high'}],
            'serviceTiers': [{'id': 'fast', 'name': 'Fast', 'description': ''}] if cursor is None else []}],
            'nextCursor': 'second-page' if cursor is None else None}
    else:
        raise RuntimeError('must not create a thread or prompt: ' + method)
    print(json.dumps({'jsonrpc': '2.0', 'id': request['id'], 'result': result}), flush=True)
"#,
    )
    .unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    let spec = ProviderSpec {
        id: "codex".into(),
        name: "Codex".into(),
        driver: crate::provider::Driver::Codex,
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
    let models: Vec<_> = found
        .config
        .iter()
        .filter(|o| o.category.as_deref() == Some("model"))
        .flat_map(|o| o.values.iter().map(|v| v.value.as_str()))
        .collect();
    assert_eq!(models, ["one", "two"]);
    assert_eq!(found.levels.keys().map(String::as_str).collect::<Vec<_>>(), ["one", "two"]);
    // The configured values, not the catalog defaults: the user's model and effort, and
    // the mode its approval/sandbox config spells.
    let current = |id: &str| {
        found
            .config
            .iter()
            .find(|o| o.id == id)
            .unwrap_or_else(|| panic!("no {id} option"))
            .current
            .clone()
            .unwrap_or_default()
    };
    assert_eq!(current("model"), "one");
    assert_eq!(current(EFFORT), "high");
    // `config/read` spells full access, but the managed baseline does not allow it: the
    // mode falls back to the closest one the requirements permit.
    assert_eq!(current(MODE), "auto");
    assert!(found.config.iter().any(|o| o.id == SERVICE_TIER));
    assert!(found.levels["one"].iter().any(|o| o.id == SERVICE_TIER));
    assert!(found.levels["two"].iter().all(|o| o.id != SERVICE_TIER));
    let requests = std::fs::read_to_string(tmp.path().join("requests")).unwrap();
    let requests: Vec<Value> = requests.lines().map(|line| serde_json::from_str(line).unwrap()).collect();
    assert_eq!(
        requests.iter().map(|r| r["method"].as_str().unwrap()).collect::<Vec<_>>(),
        ["initialize", "initialized", "configRequirements/read", "model/list", "model/list", "config/read"]
    );
    assert_eq!(requests[3]["params"]["cursor"], Value::Null);
    assert_eq!(requests[4]["params"]["cursor"], "second-page");
    assert_eq!(requests[5]["params"]["cwd"], tmp.path().to_string_lossy().into_owned());
    let pid = std::fs::read_to_string(tmp.path().join("pid")).unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let alive = std::process::Command::new("kill").args(["-0", pid.trim()]).output().unwrap().status.success();
            if !alive {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("discovery must kill and reap its child");
}

// ---- Pure translations -------------------------------------------------------------

#[test]
fn fast_is_offered_only_when_the_model_advertises_it() {
    for capability in [
        json!({ "additionalSpeedTiers": ["fast"] }),
        json!({ "serviceTiers": [{ "id": "fast", "name": "Fast", "description": "" }] }),
        json!({ "serviceTiers": [{ "id": "priority", "name": "Fast", "description": "" }] }),
    ] {
        let mut model = json!({ "id": "supported", "isDefault": true });
        model.as_object_mut().unwrap().extend(capability.as_object().unwrap().clone());
        let models = models_of(&json!({ "data": [model, { "id": "unsupported" }] }));
        let mut settings = Settings::of(&json!({}), &models);
        let options = config_options_allowed(&models, &settings, None);
        let fast = options.as_array().unwrap().iter().find(|o| o["id"] == "service_tier").expect("Fast option");
        assert_eq!(fast["category"], "model_config");
        assert_eq!(fast["currentValue"], "false");
        assert!(settings.set_allowed(&models, "service_tier", "true", None).is_ok());
        assert!(settings.set_allowed(&models, "service_tier", "invalid", None).is_err());
        let selected = settings.service_tier_override(&models).map(str::to_owned);
        settings.set_allowed(&models, "model", "unsupported", None).unwrap();
        assert!(
            config_options_allowed(&models, &settings, None)
                .as_array()
                .unwrap()
                .iter()
                .all(|o| o["id"] != "service_tier")
        );
        assert!(settings.set_allowed(&models, "service_tier", "true", None).is_err());
        assert_eq!(settings.service_tier_override(&models), Some("default"));
        settings.set_allowed(&models, "model", "supported", None).unwrap();
        assert_eq!(settings.service_tier_override(&models), selected.as_deref());
        let options = config_options_allowed(&models, &settings, None);
        assert_eq!(
            options.as_array().unwrap().iter().find(|o| o["id"] == SERVICE_TIER).unwrap()["currentValue"],
            "true"
        );
    }
    for capability in [json!({}), json!({ "additionalSpeedTiers": [] }), json!({ "serviceTiers": [] })] {
        let mut model = json!({ "id": "old", "isDefault": true });
        model.as_object_mut().unwrap().extend(capability.as_object().unwrap().clone());
        let models = models_of(&json!({ "data": [model] }));
        let settings = Settings::of(&json!({}), &models);
        assert!(
            config_options_allowed(&models, &settings, None)
                .as_array()
                .unwrap()
                .iter()
                .all(|o| o["id"] != "service_tier")
        );
    }
}

#[test]
fn fast_defaults_do_not_become_user_overrides() {
    let models = models_of(&json!({ "data": [{
        "id": "m", "isDefault": true, "defaultServiceTier": "fast",
        "serviceTiers": [{ "id": "fast", "name": "Fast", "description": "" }]
    }] }));
    for (reported, current) in [
        (json!({}), "true"),
        (json!({ "serviceTier": null }), "false"),
        (json!({ "serviceTier": "fast" }), "true"),
        (json!({ "serviceTier": "priority" }), "true"),
        (json!({ "serviceTier": "default" }), "false"),
    ] {
        let mut settings = Settings::of(&reported, &models);
        let options = config_options_allowed(&models, &settings, None);
        assert_eq!(
            options.as_array().unwrap().iter().find(|o| o["id"] == SERVICE_TIER).unwrap()["currentValue"],
            current
        );
        assert_eq!(settings.service_tier_override(&models), None);
        settings.set_allowed(&models, SERVICE_TIER, "true", None).unwrap();
        assert_eq!(settings.service_tier_override(&models), Some("fast"));
        settings.set_allowed(&models, SERVICE_TIER, "false", None).unwrap();
        assert_eq!(settings.service_tier_override(&models), Some("default"));
    }
}

#[test]
fn configured_values_fill_the_discovery_defaults() {
    let models = models();
    let read = |config: Value| Settings::of(&config_as_thread_result(&config), &models);

    let s = read(json!({
        "model": "big", "model_reasoning_effort": "xhigh",
        "approval_policy": "never", "sandbox_mode": "danger-full-access",
    }));
    assert_eq!(s.model, "big");
    assert_eq!(s.effort.as_deref(), Some("xhigh"));
    assert_eq!(s.mode, Mode::FullAccess);
    assert_eq!(s.service_tier, None);
    assert!(!s.reports_reviewer);
    let s = read(json!({"service_tier": "priority"}));
    assert_eq!(s.service_tier.as_deref(), Some("priority"));

    // A model the catalog doesn't list stays verbatim, keeping its configured effort.
    let s = read(json!({"model": "custom-sol", "model_reasoning_effort": "xhigh"}));
    assert_eq!(s.model, "custom-sol");
    assert_eq!(s.effort.as_deref(), Some("xhigh"));

    // The IDE's model service overrides; an unsupported effort goes back to the default.
    let mut result = config_as_thread_result(&json!({"model": "custom-sol", "model_reasoning_effort": "max"}));
    result["model"] = json!("big");
    let s = Settings::of(&result, &models);
    assert_eq!(s.model, "big");
    assert_eq!(s.effort.as_deref(), Some("low"));

    // Nulls and empty strings mean unset: the catalog defaults stand, unreported reviewer.
    let s = read(json!({
        "model": null, "model_reasoning_effort": null, "service_tier": null,
        "approval_policy": null, "sandbox_mode": null, "approvals_reviewer": null,
    }));
    assert_eq!(s.model, "big");
    assert_eq!(s.effort.as_deref(), Some("low"));
    assert_eq!(s.mode, Mode::Auto);
    assert_eq!(s.service_tier, None);
    assert!(!s.reports_reviewer);
}

fn modes_of(options: &Value) -> Vec<String> {
    options
        .as_array()
        .unwrap()
        .iter()
        .find(|o| o["id"] == MODE)
        .unwrap()
        .pointer("/options")
        .unwrap()
        .as_array()
        .unwrap()
        .iter()
        .map(|o| o["value"].as_str().unwrap().to_owned())
        .collect()
}

#[test]
fn enterprise_requirements_hide_forbidden_modes() {
    // What a configRequirements/read reply carries on an enterprise-managed baseline.
    let enterprise = Requirements::of(&json!({"requirements": {
        "allowedSandboxModes": ["workspace-write", "read-only"],
        "allowedApprovalPolicies": ["on-request", "untrusted"]
    }}));
    assert_eq!(
        enterprise,
        Requirements {
            sandbox_modes: Some(["workspace-write".into(), "read-only".into()].into()),
            approval_policies: Some(["on-request".into(), "untrusted".into()].into()),
        }
    );
    for mode in [Mode::ReadOnly, Mode::Ask, Mode::Auto] {
        assert!(enterprise.allows(mode));
    }
    assert!(!enterprise.allows(Mode::FullAccess));

    let models = models();
    let mut s = Settings::of(&json!({"sandbox": {"type": "dangerFullAccess"}, "approvalPolicy": "never"}), &models);
    assert_eq!(s.mode, Mode::FullAccess);
    assert!(s.set_allowed(&models, MODE, "full-access", Some(&enterprise)).is_err());
    s.fit_mode(&enterprise);
    assert_eq!(s.mode, Mode::Auto, "a forbidden mode falls back to the closest allowed one");
    let options = config_options_allowed(&models, &s, Some(&enterprise));
    assert_eq!(modes_of(&options), ["read-only", "ask", "auto", "auto-review"], "Full Access is hidden");
    assert_eq!(options.as_array().unwrap().iter().find(|o| o["id"] == MODE).unwrap()["currentValue"], "auto");
}

#[test]
fn a_forbidden_mode_falls_back_to_a_stricter_one_first() {
    let fitted = |mode: Mode, sandbox: &[&str], approval: &[&str]| {
        let r = Requirements::of(&json!({"requirements": {
            "allowedSandboxModes": sandbox, "allowedApprovalPolicies": approval
        }}));
        let mut s = Settings { mode, ..Settings::of(&json!({}), &models()) };
        s.fit_mode(&r);
        s.mode
    };
    let workspace = ["workspace-write"];
    assert_eq!(fitted(Mode::AutoReview, &workspace, &["untrusted"]), Mode::Ask);
    assert_eq!(fitted(Mode::Auto, &["read-only", "danger-full-access"], &["on-request", "never"]), Mode::ReadOnly);
    assert_eq!(fitted(Mode::ReadOnly, &workspace, &["on-request", "untrusted"]), Mode::Ask, "the strictest one left");
}

#[test]
fn missing_or_null_requirements_leave_modes_unrestricted() {
    let models = models();
    let mut s = Settings::of(&json!({}), &models);
    for reply in [
        json!({"requirements": null}),
        json!({}),
        // Null lists inside the requirements object are not restrictions either.
        json!({"requirements": {"allowedSandboxModes": null, "allowedApprovalPolicies": null}}),
        json!({"error": {"code": -32601, "message": "unsupported"}}),
    ] {
        let r = Requirements::of(&reply);
        assert!(r.allows(Mode::FullAccess), "{reply}");
        s.set_allowed(&models, MODE, "full-access", None).unwrap();
        s.fit_mode(&r);
        assert_eq!(s.mode, Mode::FullAccess, "{reply}");
        let options = config_options_allowed(&models, &s, Some(&r));
        assert_eq!(modes_of(&options), ["read-only", "ask", "auto", "auto-review", "full-access"], "{reply}");
        assert!(!s.set_allowed(&models, MODE, "full-access", Some(&r)).is_err(), "{reply}");
    }
}

#[test]
fn partial_requirements_restrict_only_the_dimension_they_name() {
    let models = models();
    let mut s = Settings::of(&json!({}), &models);
    // Only the sandbox list is set: the approval dimension stays unrestricted.
    let sandbox_only = Requirements::of(&json!({"requirements": {"allowedSandboxModes": ["read-only"]}}));
    let options = config_options_allowed(&models, &s, Some(&sandbox_only));
    assert_eq!(modes_of(&options), ["read-only"], "only read-only's sandbox is allowed");
    assert!(s.set_allowed(&models, MODE, "full-access", Some(&sandbox_only)).is_err());
    // Only the approval list is set: the sandbox dimension stays unrestricted.
    let approval_only = Requirements::of(&json!({"requirements": {"allowedApprovalPolicies": ["never"]}}));
    let options = config_options_allowed(&models, &s, Some(&approval_only));
    assert_eq!(modes_of(&options), ["full-access"], "only never's approvals are allowed");
}

#[test]
fn an_allowed_set_without_modes_keeps_the_picker_full() {
    let models = models();
    // Empty-but-nonnull lists allow nothing; the picker must never end up empty.
    let none = Requirements::of(&json!({"requirements": {"allowedSandboxModes": [], "allowedApprovalPolicies": []}}));
    assert!(!none.allows(Mode::ReadOnly));
    let mut s = Settings::of(&json!({}), &models);
    s.set_allowed(&models, MODE, "auto", None).unwrap();
    s.fit_mode(&none);
    assert_eq!(s.mode, Mode::Auto, "nothing allowed keeps the current mode");
    let options = config_options_allowed(&models, &s, Some(&none));
    assert_eq!(modes_of(&options), ["read-only", "ask", "auto", "auto-review", "full-access"]);
    // Unknown wire values are ignored: only modes named by the lists are offered.
    let unknown = Requirements::of(&json!({"requirements": {
        "allowedSandboxModes": ["read-only", "made-up"],
        "allowedApprovalPolicies": ["never", "on-request", "untrusted"]
    }}));
    let options = config_options_allowed(&models, &s, Some(&unknown));
    assert_eq!(modes_of(&options), ["read-only"]);
    assert!(s.set_allowed(&models, MODE, "full-access", Some(&unknown)).is_err());
    s.set_allowed(&models, MODE, "read-only", Some(&unknown)).unwrap();
}

fn models() -> Vec<ModelInfo> {
    models_of(&json!({"data": [
        {"id": "big", "model": "big", "displayName": "Big", "description": "d", "hidden": false, "isDefault": true,
         "defaultReasoningEffort": "low",
         "supportedReasoningEfforts": [{"reasoningEffort": "low", "description": "fast"}, {"reasoningEffort": "xhigh", "description": ""}]},
        {"id": "plain", "model": "plain-slug", "displayName": "", "description": "", "hidden": false, "isDefault": false,
         "supportedReasoningEfforts": []},
        {"id": "secret", "model": "secret", "displayName": "S", "description": "", "hidden": true, "isDefault": false,
         "supportedReasoningEfforts": []}
    ]}))
}

#[test]
fn settings_follow_the_thread_and_the_models() {
    let models = models();
    let result = json!({"model": "big", "reasoningEffort": null, "approvalPolicy": "untrusted",
        "sandbox": {"type": "workspaceWrite"}});
    let mut s = Settings::of(&result, &models);
    assert_eq!(
        s,
        Settings {
            model: "big".into(),
            effort: Some("low".into()),
            service_tier: None,
            fast_override: None,
            mode: Mode::Ask,
            reports_reviewer: false,
            collaboration_mode: DEFAULT_COLLABORATION_MODE.into(),
            collaboration_mode_override: None,
        }
    );

    let options = config_options_allowed(&models, &s, None);
    let ids: Vec<&str> = options.as_array().unwrap().iter().map(|o| o["id"].as_str().unwrap()).collect();
    assert_eq!(ids, [MODEL, EFFORT, MODE, COLLABORATION_MODE]);
    // The modes carry the names IntelliJ IDEA gives Codex's modes; their ids are what tasks store.
    let modes: Vec<(&str, &str)> = options[2]["options"]
        .as_array()
        .unwrap()
        .iter()
        .map(|o| (o["value"].as_str().unwrap(), o["name"].as_str().unwrap()))
        .collect();
    assert_eq!(
        modes,
        [
            ("read-only", "Read-only"),
            ("ask", "Ask"),
            ("auto", "Workspace access"),
            ("auto-review", "Auto review"),
            ("full-access", "Full access"),
        ]
    );
    assert_eq!(options[0]["options"].as_array().unwrap().len(), 2, "hidden models are left out");
    assert_eq!(options[1]["category"], "thought_level");
    assert_eq!(options[1]["options"][1]["name"], "Extra high");
    assert_eq!(options[2]["currentValue"], "ask");
    assert_eq!(options[3]["currentValue"], "default");

    // A model without efforts drops the option; its slug is what codex gets.
    s.set_allowed(&models, MODEL, "plain", None).unwrap();
    assert_eq!((s.effort.as_deref(), s.model_slug(&models).as_str()), (None, "plain-slug"));
    assert_eq!(config_options_allowed(&models, &s, None).as_array().unwrap().len(), 3);
    assert!(s.set_allowed(&models, EFFORT, "low", None).is_err());
    assert!(s.set_allowed(&models, MODEL, "nope", None).is_err());
    // A typed model codex doesn't list (a relay's) is sent as written, without another model's effort.
    let mut relay = Settings::of(&result, &models);
    relay.set_unlisted_model("relay/glm-6");
    assert_eq!((relay.effort.as_deref(), relay.model_slug(&models).as_str()), (None, "relay/glm-6"));
    let options = config_options_allowed(&models, &relay, None);
    assert_eq!(options[0]["currentValue"], "relay/glm-6");
    assert_eq!(options[0]["options"][2], json!({"value": "relay/glm-6", "name": "relay/glm-6"}));
    assert_eq!(options[1]["id"], MODE, "no effort is made up for it");
    s.set_allowed(&models, MODE, "full-access", None).unwrap();
    assert_eq!((s.mode.approval_policy(), s.mode.sandbox_policy()), ("never", json!({"type": "dangerFullAccess"})));
    s.set_allowed(&models, COLLABORATION_MODE, PLAN_COLLABORATION_MODE, None).unwrap();
    assert_eq!(collaboration_mode(&s, &models)["mode"], PLAN_COLLABORATION_MODE);
    s.set_allowed(&models, COLLABORATION_MODE, DEFAULT_COLLABORATION_MODE, None).unwrap();
    assert_eq!(collaboration_mode(&s, &models)["mode"], DEFAULT_COLLABORATION_MODE);

    // A model codex runs that it doesn't list is still offered.
    let s = Settings::of(&json!({"model": "custom", "sandbox": {"type": "readOnly"}}), &models);
    assert_eq!(s.mode, Mode::ReadOnly);
    let options = config_options_allowed(&models, &s, None);
    assert_eq!(options[0]["options"][2], json!({"value": "custom", "name": "custom"}));
}

#[test]
fn prompts_become_user_input() {
    let input = user_input(&json!([
        {"type": "text", "text": "fix it"},
        {"type": "resource", "resource": {"uri": "file:///p/a%20b.rs", "text": "fn x() {}"}},
        {"type": "resource_link", "uri": "file:///p/big.bin", "name": "big.bin"},
        {"type": "image", "mimeType": "image/jpeg", "data": "AAA"},
        {"type": "audio", "data": "x"}
    ]));
    assert_eq!(
        input,
        vec![
            json!({"type": "text", "text": "fix it"}),
            json!({"type": "text", "text": "<file path=\"/p/a b.rs\">\nfn x() {}\n</file>"}),
            json!({"type": "text", "text": "/p/big.bin"}),
            json!({"type": "image", "url": "data:image/jpeg;base64,AAA"}),
        ]
    );

    // Blob resources fall back to their file path rather than being dropped.
    let blob_input = user_input(&json!([
        {"type": "resource", "resource": {"uri": "file:///p/my%20spec.pdf", "mimeType": "application/pdf", "blob": "JVBERi0="}},
    ]));
    assert_eq!(blob_input, vec![json!({"type": "text", "text": "/p/my spec.pdf"})]);
}

#[test]
fn native_codex_passes_the_editor_context_block_as_text() {
    let input = user_input(&json!([
        {"type": "text", "text": "fix it"},
        {"type": "text", "text": "<ide-context>\nThe user has a.rs open in the editor.\n</ide-context>",
         "_meta": {"openidea": {"editorContext": true}}},
    ]));
    assert_eq!(
        input,
        vec![
            json!({"type": "text", "text": "fix it"}),
            json!({"type": "text", "text": "<ide-context>\nThe user has a.rs open in the editor.\n</ide-context>"}),
        ]
    );
}

#[test]
fn compact_is_recognized_with_completion_whitespace_and_attachments() {
    // Completion leaves trailing whitespace and images can remain in the prompt. The first
    // text block still names the command; unknown slash-shaped text continues normally.
    assert_eq!(commands::parse(&text("/compact")).unwrap().command, BuiltinCommand::Compact);
    assert_eq!(commands::parse(&text("  /compact \n")).unwrap().command, BuiltinCommand::Compact);
    assert_eq!(commands::parse(&text("/compact now")).unwrap().rest, "now");
    let prompt = json!([{"type": "text", "text": "/compact"}, {"type": "image", "data": "AA=="}]);
    assert_eq!(commands::parse(&prompt).unwrap().command, BuiltinCommand::Compact);
    assert!(commands::parse(&text("x/compact")).is_none());
}

#[test]
fn commands_are_titled_by_what_they_do() {
    let cmd = |actions: Value| {
        json!({"id": "c", "type": "commandExecution", "command": "/bin/zsh -lc 'x'", "cwd": "/p",
            "status": "inProgress", "commandActions": actions})
    };
    let call = tool_call(
        &cmd(json!([{"type": "read", "command": "cat a.rs", "name": "a.rs", "path": "/p/a.rs"}])),
        false,
        Some("/p"),
        None,
    )
    .unwrap();
    assert_eq!((call["title"].as_str(), call["kind"].as_str()), (Some("Read a.rs"), Some("read")));
    assert_eq!(call["locations"], json!([{"path": "/p/a.rs"}]));
    let call = tool_call(
        &cmd(json!([{"type": "search", "command": "rg x src", "query": "x", "path": "/p/src"}])),
        false,
        Some("/p"),
        None,
    )
    .unwrap();
    assert_eq!(call["title"], "Search x in src");
    let call = tool_call(&cmd(json!([{"type": "unknown", "command": "cargo test"}])), false, None, Some("ok")).unwrap();
    assert_eq!(
        (call["title"].as_str(), call["kind"].as_str(), call["status"].as_str()),
        (Some("cargo test"), Some("execute"), Some("in_progress"))
    );
    assert_eq!(call["content"][0]["content"]["text"], "ok");

    let mut done = cmd(json!([]));
    done["status"] = json!("declined");
    done["exitCode"] = json!(1);
    let call = tool_call(&done, true, None, None).unwrap();
    assert_eq!((call["sessionUpdate"].as_str(), call["status"].as_str()), (Some("tool_call_update"), Some("failed")));
    assert_eq!(call["title"], "/bin/zsh -lc 'x'");
    assert_eq!(call["rawOutput"], json!({"exitCode": 1}));
}

#[test]
fn a_windows_powershell_command_keeps_its_raw_line_and_an_unwrapped_title() {
    let raw = r#""C:\Program Files\PowerShell\7\pwsh.exe" -Command 'git status --short'"#;
    let item = json!({"id": "c", "type": "commandExecution", "command": raw, "cwd": "C:\\repo",
        "status": "inProgress", "commandActions": [{"type": "unknown", "command": "git status --short"}]});
    let call = tool_call(&item, false, Some("C:\\repo"), None).unwrap();
    assert_eq!(call["title"], "git status --short");
    assert_eq!(call["kind"], "execute");
    // The structured input keeps the whole PowerShell line; the timeline unwraps it for display.
    assert_eq!(call["rawInput"]["command"], raw);
}

#[test]
fn an_unclassified_powershell_read_is_titled_by_what_it_does() {
    let call = |actions: Value, script: &str| {
        let raw = format!(r#""C:\Program Files\PowerShell\7\pwsh.exe" -NoProfile -Command '{script}'"#);
        let item = json!({"id": "c", "type": "commandExecution", "command": raw, "cwd": "C:\\repo",
            "status": "inProgress", "commandActions": actions});
        (tool_call(&item, false, Some("C:\\repo"), None).unwrap(), raw)
    };
    for actions in [json!([]), json!([{"type": "unknown", "command": "Get-Content README.md"}])] {
        let (call, raw) = call(actions, "Get-Content README.md");
        assert_eq!((call["title"].as_str(), call["kind"].as_str()), (Some("Read README.md"), Some("read")));
        assert_eq!(call["locations"], json!([{"path": "C:\\repo\\README.md"}]));
        assert_eq!(call["rawInput"]["command"], raw);
    }
    let script = "Get-Content a.txt; Remove-Item a.txt";
    let (call, _) = call(json!([{"type": "unknown", "command": script}]), script);
    assert_eq!((call["title"].as_str(), call["kind"].as_str()), (Some(script), Some("execute")));
    // Only in PowerShell do these words mean its cmdlets.
    let item = json!({"id": "c", "type": "commandExecution", "command": "/bin/zsh -lc 'type ls'", "cwd": "/p",
        "status": "inProgress", "commandActions": [{"type": "unknown", "command": "type ls"}]});
    assert_eq!(tool_call(&item, false, Some("/p"), None).unwrap()["title"], "type ls");
}

#[test]
fn file_changes_carry_diffs() {
    let item = json!({"id": "f", "type": "fileChange", "status": "completed", "changes": [
        {"path": "/p/new.txt", "kind": {"type": "add"}, "diff": "hello\n"},
        {"path": "/p/a.rs", "kind": {"type": "update", "move_path": null},
         "diff": "@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n@@ -9 +9,2 @@\n-z\n+y\n+w\n\\ No newline at end of file\n"},
        {"path": "/p/old.rs", "kind": {"type": "delete"}, "diff": "gone\n"}
    ]});
    let call = tool_call(&item, true, Some("/p"), None).unwrap();
    assert_eq!(
        (call["title"].as_str(), call["kind"].as_str(), call["status"].as_str()),
        (Some("Edit 3 files"), Some("edit"), Some("completed"))
    );
    assert_eq!(
        call["content"],
        json!([
            {"type": "diff", "path": "/p/new.txt", "oldText": "", "newText": "hello\n", "wholeFile": true},
            {"type": "diff", "path": "/p/a.rs", "oldText": "a\nb\nc\nz\n", "newText": "a\nB\nc\ny\nw\n", "unifiedDiff": item["changes"][1]["diff"]},
            {"type": "diff", "path": "/p/old.rs", "oldText": "gone\n", "newText": "", "wholeFile": true}
        ])
    );
    let one = json!({"id": "f", "type": "fileChange", "status": "inProgress", "changes": [
        {"path": "/p/a.rs", "kind": {"type": "update", "move_path": "/p/b.rs"}, "diff": "@@ -1 +1 @@\n-x\n+y\n"}]});
    let call = tool_call(&one, false, Some("/p"), None).unwrap();
    assert_eq!((call["title"].as_str(), call["kind"].as_str()), (Some("Move a.rs to b.rs"), Some("move")));
    assert_eq!(call["content"][0]["path"], "/p/b.rs");
    assert_eq!(file_approval_title(Some(&one), Some("/p")), "Move a.rs to b.rs");
}

#[test]
fn other_items() {
    let search = json!({"id": "w", "type": "webSearch", "query": "", "action": null});
    assert_eq!(tool_call(&search, false, None, None).unwrap()["title"], "Search the web");
    let search =
        json!({"id": "w", "type": "webSearch", "query": "rust", "action": {"type": "search", "query": "rust"}});
    let call = tool_call(&search, true, None, None).unwrap();
    assert_eq!(
        (call["title"].as_str(), call["status"].as_str(), call["kind"].as_str()),
        (Some("Search the web: rust"), Some("completed"), Some("fetch"))
    );
    let mcp = json!({"id": "m", "type": "mcpToolCall", "server": "gh", "tool": "issue", "status": "failed",
        "arguments": {"n": 1}, "result": {"content": [{"type": "text", "text": "partial"}]}, "error": {"message": "boom"}});
    let call = tool_call(&mcp, true, None, None).unwrap();
    assert_eq!(call["title"], "gh: issue");
    assert_eq!(call["content"][1]["content"]["text"], "boom");
    assert_eq!(call["rawInput"], json!({"n": 1}));
    for skipped in ["agentMessage", "reasoning", "userMessage", "subAgentActivity"] {
        assert!(tool_call(&json!({"id": "x", "type": skipped}), false, None, None).is_none());
    }
    let spawn = json!({"id": "x", "type": "collabAgentToolCall", "tool": "spawnAgent", "status": "completed"});
    assert!(tool_call(&spawn, true, None, None).is_none());

    let update = plan(&json!({"plan": [{"step": "a", "status": "completed"}, {"step": "b", "status": "inProgress"}]}));
    assert_eq!(update["entries"][1], json!({"content": "b", "priority": "medium", "status": "in_progress"}));
    assert!(update.get("explanation").is_none());
    let explained =
        plan(&json!({"explanation": " Ship the goal view ", "plan": [{"step": "a", "status": "completed"}]}));
    assert_eq!(explained["explanation"], "Ship the goal view");
    let blank = plan(&json!({"explanation": "  ", "plan": [{"step": "a", "status": "completed"}]}));
    assert!(blank.get("explanation").is_none());
    let u = usage(
        &json!({"tokenUsage": {"last": {"totalTokens": 20}, "total": {"totalTokens": 99}, "modelContextWindow": 1000}}),
    );
    assert_eq!(u, Some(json!({"sessionUpdate": "usage_update", "used": 20, "size": 1000})));
    assert!(usage(&json!({"tokenUsage": {"last": {"totalTokens": 20}, "modelContextWindow": null}})).is_none());
    assert_eq!(reasoning_text(&json!({"summary": ["a", "b"], "content": ["raw"]})), "a\n\nb");
    assert!(tail(&"é".repeat(MAX_OUTPUT)).starts_with('…'));
}

#[test]
fn failures_are_classified() {
    let limits = json!({"primary": {"usedPercent": 100, "resetsAt": 1_800_000_000}, "secondary": {"usedPercent": 40, "resetsAt": 1_900_000_000}});
    let e = json!({"message": "You've hit your usage limit.", "codexErrorInfo": "usageLimitExceeded"});
    assert_eq!(classify(&e, Some(&limits)), Failure::UsageLimit(Some(1.8e12)));
    assert_eq!(classify(&e, None), Failure::UsageLimit(None));
    let e = json!({"message": "x", "codexErrorInfo": {"responseTooManyFailedAttempts": {"httpStatusCode": 429}}});
    assert_eq!(classify(&e, None), Failure::UsageLimit(None));
    assert_eq!(classify(&json!({"message": "x", "codexErrorInfo": "unauthorized"}), None), Failure::Auth);
    let e = json!({"message": "unexpected status 401 Unauthorized: Missing bearer", "codexErrorInfo": "other"});
    assert_eq!(classify(&e, None), Failure::Auth);
    assert_eq!(classify(&json!({"message": "no", "codexErrorInfo": "cyberPolicy"}), None), Failure::Refusal);
    assert_eq!(
        classify(&json!({"message": "too long", "codexErrorInfo": "contextWindowExceeded"}), None),
        Failure::Other
    );
    assert_eq!(error_message(&json!({"message": "Failed", "additionalDetails": "because"})), "Failed\nbecause");

    let usage_limit = stop_reason(
        &json!({"status": "failed", "error": null}),
        Some(json!({"message": "limit", "codexErrorInfo": "usageLimitExceeded"})),
        Some(&limits),
    )
    .unwrap_err();
    assert_eq!(usage_limit.data, Some(json!({"openidea": {"usageLimit": {"resetsAtMs": 1.8e12}}})));
    assert_eq!(stop_reason(&json!({"status": "interrupted"}), None, None).unwrap(), json!({"stopReason": "cancelled"}));
}

#[test]
fn failed_turns_preserve_codex_error_diagnostics() {
    let policy = json!({
        "message": "This content was flagged for possible cybersecurity risk.",
        "additionalDetails": "Contact support if this is unexpected.",
        "codexErrorInfo": "cyberPolicy"
    });
    let expected = "This content was flagged for possible cybersecurity risk.\nContact support if this is unexpected.\nCodex error: cyberPolicy";
    for (turn_error, last_error) in [(policy.clone(), None), (Value::Null, Some(policy.clone()))] {
        let failure = stop_reason(&json!({ "status": "failed", "error": turn_error }), last_error, None).unwrap_err();
        assert_eq!(failure.code, codes::INTERNAL_ERROR);
        assert_eq!(failure.message, expected);
    }
    // A completed turn's own error wins over an older error notification.
    let failure = stop_reason(
        &json!({ "status": "failed", "error": policy }),
        Some(json!({ "message": "An earlier retry failed.", "codexErrorInfo": "other" })),
        None,
    )
    .unwrap_err();
    assert_eq!(failure.message, expected);
}

#[test]
fn failed_turn_diagnostics_include_string_and_structured_error_codes() {
    for (value, expected) in [
        (
            json!({ "message": "Context is full.", "codexErrorInfo": "contextWindowExceeded" }),
            "Context is full.\nCodex error: contextWindowExceeded",
        ),
        (
            json!({ "message": "The stream disconnected.", "codexErrorInfo": { "responseStreamDisconnected": { "httpStatusCode": 502 } } }),
            "The stream disconnected.\nCodex error: responseStreamDisconnected (HTTP 502)",
        ),
        (
            json!({ "message": "Failed\nbecause", "additionalDetails": "because", "codexErrorInfo": null }),
            "Failed\nbecause",
        ),
        (
            json!({ "message": "  ", "additionalDetails": "  Details  ", "codexErrorInfo": "cyberPolicy" }),
            "Codex failed\nDetails\nCodex error: cyberPolicy",
        ),
        (json!({ "message": "Failed", "codexErrorInfo": "" }), "Failed"),
        (json!({}), "Codex failed"),
    ] {
        assert_eq!(error_message(&value), expected);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn policy_failure_is_forwarded_over_acp_with_its_original_diagnostics() {
    for notification_only in [false, true] {
        let mut transcript = load(Scenario::UsageLimit.file());
        let policy = json!({
            "message": "This content was flagged for possible cybersecurity risk.",
            "additionalDetails": "Contact support if this is unexpected.",
            "codexErrorInfo": "cyberPolicy"
        });
        for (out, frame) in &mut transcript.frames {
            if *out {
                continue;
            }
            match frame["method"].as_str() {
                Some("error") => frame["params"]["error"] = policy.clone(),
                Some("turn/completed") => {
                    frame["params"]["turn"]["error"] = if notification_only { Value::Null } else { policy.clone() }
                }
                _ => {}
            }
        }
        let (results, _client, _frames, _meta, _codex) = replay_transcript(Scenario::Simple, transcript).await;
        match result(&results, "prompt") {
            Err(RpcError::Server { code, message, .. }) => {
                assert_eq!(*code, codes::INTERNAL_ERROR);
                assert_eq!(
                    message,
                    "This content was flagged for possible cybersecurity risk.\nContact support if this is unexpected.\nCodex error: cyberPolicy"
                );
            }
            response => panic!("the failed turn must reach the task as an error, got {response:?}"),
        }
    }
}

#[test]
fn approvals_offer_what_codex_offers_and_always_a_decline() {
    let params = json!({"availableDecisions": ["accept",
        {"acceptWithExecpolicyAmendment": {"execpolicy_amendment": ["/bin/bash", "-lc", "make"]}},
        {"applyNetworkPolicyAmendment": {"network_policy_amendment": {"host": "crates.io", "action": "allow"}}},
        "cancel"]});
    let choices = decisions(&params, true);
    let options: Vec<(&str, &str, &str)> = choices
        .iter()
        .map(|c| {
            (
                c.option["optionId"].as_str().unwrap(),
                c.option["name"].as_str().unwrap(),
                c.option["kind"].as_str().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        options,
        [
            ("accept", "Allow once", "allow_once"),
            ("acceptWithExecpolicyAmendment", "Always allow `make`", "allow_always"),
            ("applyNetworkPolicyAmendment:allow:crates.io", "Always allow crates.io", "allow_always"),
            ("decline", "Decline", "reject_once"),
            ("cancel", "Decline and stop", "reject_once"),
        ]
    );
    let selected = |id: &str| json!({"outcome": {"outcome": "selected", "optionId": id}});
    let decline = json!({"decision": "decline"});
    assert_eq!(
        answer_of(&choices, &selected("acceptWithExecpolicyAmendment"), decline.clone()),
        json!({"decision": params["availableDecisions"][1]})
    );
    assert_eq!(answer_of(&choices, &json!({"outcome": {"outcome": "cancelled"}}), decline.clone()), decline);
    assert_eq!(answer_of(&choices, &selected("zzz"), decline.clone()), decline);
    let ids: Vec<Value> = decisions(&json!({}), false).iter().map(|c| c.option["optionId"].clone()).collect();
    assert_eq!(ids, [json!("accept"), json!("acceptForSession"), json!("decline"), json!("cancel")]);
    assert_eq!(
        command_approval_title(
            &json!({"command": "/bin/zsh -lc 'ls'", "commandActions": [{"type": "unknown", "command": "touch b"}]}),
            None
        ),
        "Run ls"
    );
}

#[test]
fn approval_title_shows_the_script_inside_a_shell_wrapper() {
    let title = |command: &str| command_approval_title(&json!({ "command": command }), None);
    assert_eq!(
        title(r#"/bin/zsh -lc "python3 -c 'import pathlib\np = pathlib.Path(\"a.txt\")'""#),
        "Run python3 -c 'import pathlib\\np = pathlib.Path(\"a.txt\")'"
    );
    assert_eq!(title(r#"bash -lc 'echo '\''hi'\'''"#), "Run echo 'hi'");
    assert_eq!(title("/bin/zsh -lc ls"), "Run /bin/zsh -lc ls");
    assert_eq!(title("/bin/zsh -lc 'ls' && rm x"), "Run /bin/zsh -lc 'ls' && rm x");
    assert_eq!(title("python3 -c 'print(1)'"), "Run python3 -c 'print(1)'");
}

#[test]
fn approval_command_uses_its_request_and_matching_item_only() {
    let command = "python3 -c 'import pathlib\np = pathlib.Path(\"note.txt\")\np.write_text(\"hi\\n\")'";
    let pending_read = json!({"id": "read", "type": "commandExecution", "command": "ls",
        "commandActions": [{"type": "listFiles", "path": "."}]});
    let request = json!({"itemId": "write", "command": command});
    assert_eq!(command_approval_title(&request, Some(&pending_read)), format!("Run {command}"));
    let item = json!({"id": "write", "command": command});
    let request = json!({"itemId": "write"});
    assert_eq!(command_approval_title(&request, Some(&item)), format!("Run {command}"));
    assert_eq!(command_approval_title(&request, Some(&pending_read)), "Run a command");
    assert_eq!(command_approval_title(&request, None), "Run a command");
}

#[test]
fn history_replays_turns() {
    let thread = json!({"turns": [{"id": "t", "status": "completed", "items": [
        {"type": "userMessage", "id": "u", "content": [{"type": "text", "text": "hi"}]},
        {"type": "reasoning", "id": "r", "summary": ["think"]},
        {"type": "agentMessage", "id": "a", "text": "hello"},
        {"type": "commandExecution", "id": "c", "command": "ls", "cwd": "/p", "status": "completed",
         "commandActions": [], "aggregatedOutput": "a.txt\n", "exitCode": 0}
    ]}]});
    let updates = history(&thread, Some("/p"));
    let kinds: Vec<&str> = updates.iter().map(|u| u["sessionUpdate"].as_str().unwrap()).collect();
    assert_eq!(
        kinds,
        ["user_message_chunk", "agent_thought_chunk", "agent_message_chunk", "tool_call", "tool_call_update"]
    );
    assert_eq!(updates[4]["status"], "completed");
}

#[test]
fn a_compaction_in_history_is_one_finished_call_without_a_duration() {
    let thread =
        json!({"turns": [{"id": "t", "status": "completed", "items": [{"type": "contextCompaction", "id": "k"}]}]});
    let updates = history(&thread, None);
    assert_eq!(updates.len(), 1);
    let mut timeline = crate::timeline::Timeline::default();
    timeline.apply(&updates[0]);
    assert!(matches!(&timeline.entries[..], [AgentEntry::Tool {
        status: AgentToolStatus::Completed, started_ms: None, compaction: Some(c), .. }] if !c.stopped));
}

#[test]
fn viewed_generated_and_attached_images_carry_their_pixels() {
    let dir = tempfile::tempdir().unwrap();
    let png = dir.path().join("shot.png");
    std::fs::write(&png, b"\x89PNG\r\n").unwrap();
    let png_path = png.to_str().unwrap();
    let encoded = "iVBORw0K";
    let view = json!({"id": "v", "type": "imageView", "path": png_path});
    assert!(tool_call(&view, false, None, None).unwrap().get("content").is_none());
    let image = &tool_call(&view, true, None, None).unwrap()["content"][0]["content"];
    assert_eq!((image["type"].as_str(), image["data"].as_str()), (Some("image"), Some(encoded)));
    let missing = json!({"id": "v", "type": "imageView", "path": dir.path().join("gone.png")});
    assert!(tool_call(&missing, true, None, None).unwrap().get("content").is_none());
    let inline = json!({"id": "g", "type": "imageGeneration", "status": "completed", "result": encoded});
    let image = &tool_call(&inline, true, None, None).unwrap()["content"][0]["content"];
    assert_eq!((image["mimeType"].as_str(), image["data"].as_str()), (Some("image/png"), Some(encoded)));
    let saved =
        json!({"id": "g", "type": "imageGeneration", "status": "completed", "fileId": "f", "savedPath": png_path});
    assert_eq!(tool_call(&saved, true, None, None).unwrap()["content"][0]["content"]["data"], encoded);

    let thread = json!({"turns": [{"items": [{"type": "userMessage", "id": "u", "content": [
        {"type": "image", "url": "data:image/jpeg;base64,/9j/"},
        {"type": "image", "url": "https://example.com/a.png"},
        {"type": "localImage", "path": png_path},
        {"type": "localImage", "path": "/gone.png"}
    ]}]}]});
    let contents: Vec<Value> = history(&thread, None).into_iter().map(|u| u["content"].clone()).collect();
    assert_eq!(contents[0], json!({"type": "image", "mimeType": "image/jpeg", "data": "/9j/"}));
    assert_eq!(contents[1]["type"], "resource_link");
    assert_eq!(contents[2], json!({"type": "image", "mimeType": "image/png", "data": encoded}));
    assert_eq!(contents[3], json!({"type": "text", "text": "/gone.png"}));
}

#[test]
fn history_preserves_async_questions_with_stable_answer_ids() {
    let updates = history(
        &json!({"turns": [{"items": [{
            "type": "agentMessage", "id": "call-1", "text": "Which?",
            "questions": [{"title": "Which?", "options": ["One", "Two"]}, {"title": "Why?"}]
        }]}]}),
        None,
    );
    let asked = updates.iter().find(|u| u["sessionUpdate"] == "user_question").expect("question update");
    assert_eq!(asked["id"], "call-1");
    assert_eq!(asked["questions"][0]["answerKey"], r#"["request_user_input_async","call-1",0]"#);
    assert_eq!(asked["questions"][0]["options"][1]["label"], "Two");
    assert_eq!(asked["questions"][1]["options"], json!([]));
}

#[tokio::test]
async fn completing_a_streamed_message_still_delivers_its_async_questions() {
    let shim = Arc::new(CodexShim {
        runtime: tokio::runtime::Handle::current(),
        codex: OnceLock::new(),
        client: OnceLock::new(),
        state: Mutex::default(),
        models: tokio::sync::Mutex::new(None),
        skills: tokio::sync::Mutex::new(()),
    });
    shim.state.lock().threads.insert("thread".into(), Thread::default());
    let client = Arc::new(Client::default());
    let peer = crate::native::serve(shim.clone(), client.clone());
    shim.text("thread", &json!({"itemId":"call-1","delta":"Which?"}), "agent_message_chunk", false);
    shim.item(
        "thread",
        &json!({"type":"agentMessage","id":"call-1","text":"Which?",
        "questions":[{"title":"Which?","options":["One","Two"]}]}),
        true,
    );
    tokio::time::timeout(Duration::from_secs(2), async {
        while client.of("thread").len() < 2 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(client.text("thread", "agent_message_chunk"), "Which?");
    assert!(client.of("thread").iter().any(|u| u["sessionUpdate"] == "user_question"));
    assert!(client.asked.lock().is_empty(), "an asynchronous question must not block on a permission response");
    peer.kill();
    shim.client.get().unwrap().kill();
}

// ---- Transcripts ---------------------------------------------------------------------

/// The ACP client: records updates and answers permission requests in order.
#[derive(Default)]
struct Client {
    updates: Mutex<Vec<Value>>,
    warnings: Mutex<Vec<Value>>,
    asked: Mutex<Vec<Value>>,
    /// Option ids to choose; `None` (or none left) cancels.
    answers: Mutex<VecDeque<Option<&'static str>>>,
}

impl Handler for Client {
    fn on_notification(&self, method: &str, params: Value) {
        if method == "session/update" {
            self.updates.lock().push(params);
        } else if method == "_openidea/warning" {
            self.warnings.lock().push(params);
        }
    }

    fn on_request(&self, method: &str, params: Value) -> Result<Value, (i64, String)> {
        assert_eq!(method, "session/request_permission");
        self.asked.lock().push(params);
        Ok(match self.answers.lock().pop_front().flatten() {
            Some(id) => json!({ "outcome": { "outcome": "selected", "optionId": id } }),
            None => json!({ "outcome": { "outcome": "cancelled" } }),
        })
    }
}

impl Client {
    /// The updates of `session`, as `(sessionUpdate, update)`.
    fn of(&self, session: &str) -> Vec<Value> {
        self.updates.lock().iter().filter(|u| u["sessionId"] == session).map(|u| u["update"].clone()).collect()
    }

    /// The text of the `kind` chunks of `session`.
    fn text(&self, session: &str, kind: &str) -> String {
        self.of(session)
            .iter()
            .filter(|u| u["sessionUpdate"] == kind)
            .filter_map(|u| u.pointer("/content/text").and_then(Value::as_str).map(str::to_owned))
            .collect()
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn questions_share_one_card_and_keep_their_ids() {
    let client = Arc::new(Client::default());
    client.answers.lock().extend([Some(r#"{"first":["One"],"second":["Two","Custom"]}"#), None, Some("invalid")]);
    let (ours, theirs) = tokio::io::duplex(1 << 16);
    let (read, write) = tokio::io::split(theirs);
    let codex = Peer::connect_framed(read, write, Arc::new(ide_jsonrpc::NoopHandler), Framing::Lines);
    let acp = attach(client.clone(), |events| {
        let (read, write) = tokio::io::split(ours);
        Ok(Peer::connect_framed(read, write, events, Framing::Lines))
    })
    .unwrap();
    let params = json!({"threadId": "s", "itemId": "q", "questions": [
        {"id": "first", "question": "Which?", "options": [{"label": "One", "description": "First"}]},
        {"id": "second", "question": "Which?", "multiSelect": true, "options": [{"label": "Two"}]}
    ]});
    for expected in
        [json!({"first": {"answers": ["One"]}, "second": {"answers": ["Two", "Custom"]}}), json!({}), json!({})]
    {
        let reply: Value = codex.request("item/tool/requestUserInput", params.clone(), None).await.unwrap();
        assert_eq!(reply, json!({"answers": expected}));
    }
    let asked = client.asked.lock();
    assert_eq!(asked.len(), 3);
    let questions = &asked[0]["toolCall"]["_meta"]["questions"];
    assert_eq!(questions.as_array().unwrap().len(), 2);
    assert_eq!(questions[0]["answerKey"], "first");
    assert_eq!(questions[1]["answerKey"], "second");
    assert_eq!(questions[0]["options"][0]["description"], "First");
    acp.kill();
    codex.kill();
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Scenario {
    AuthFailure,
    Command(&'static str),
    Compact,
    PlanThenPrompt,
    PlanToggleThenPrompt,
    Interrupt,
    Resume,
    Steer,
    Simple,
    MultiTurn,
    ServiceTier {
        first: Option<bool>,
        second: Option<bool>,
    },
    Approvals,
    UsageLimit,
    Subagent,
    SubagentRollback,
    /// Chooses the mode, then sends one prompt.
    Mode(&'static str),
}

impl Scenario {
    fn file(self) -> &'static str {
        match self {
            Scenario::AuthFailure => "auth_failure",
            Scenario::Command(_) => "simple",
            Scenario::Compact => "simple",
            Scenario::PlanThenPrompt => "simple",
            Scenario::PlanToggleThenPrompt => "simple",
            Scenario::Interrupt => "interrupt",
            Scenario::Resume => "resume",
            Scenario::Steer => "steer",
            Scenario::Simple => "simple",
            Scenario::MultiTurn => "multi_turn",
            Scenario::ServiceTier { .. } => "multi_turn",
            Scenario::Approvals => "approvals",
            Scenario::UsageLimit => "usage_limit",
            Scenario::Subagent => "subagent",
            Scenario::SubagentRollback => "subagent_rollback",
            Scenario::Mode(_) => "simple",
        }
    }
}

/// What a scenario's ACP requests returned, by label.
type Results = Vec<(&'static str, Result<Value, RpcError>)>;

fn result<'a>(results: &'a Results, label: &str) -> &'a Result<Value, RpcError> {
    &results.iter().find(|(l, _)| *l == label).unwrap_or_else(|| panic!("no {label}")).1
}

async fn request(acp: &Peer, method: &str, params: Value) -> Result<Value, RpcError> {
    acp.request(method, params, None).await
}

fn text(t: &str) -> Value {
    json!([{ "type": "text", "text": t }])
}

/// Drives the shim over ACP. `thread` is the thread a resume loads.
async fn drive(scenario: Scenario, acp: &Peer, client: &Client, cwd: &str, thread: Option<&str>) -> Results {
    let mut out: Results = Vec::new();
    out.push((
        "initialize",
        request(acp, "initialize", json!({ "protocolVersion": 1, "clientCapabilities": {} })).await,
    ));
    if scenario == Scenario::Resume {
        let thread = thread.expect("a thread to resume");
        out.push((
            "load",
            request(acp, "session/load", json!({ "sessionId": thread, "cwd": cwd, "mcpServers": [] })).await,
        ));
        out.push((
            "fork",
            request(acp, "session/fork", json!({ "sessionId": thread, "cwd": cwd, "mcpServers": [] })).await,
        ));
        out.push(("rollback", request(acp, "_openidea/rollback", json!({ "sessionId": thread, "turns": 1 })).await));
        out.push(("close", request(acp, "session/close", json!({ "sessionId": thread })).await));
        return out;
    }
    let new = request(acp, "session/new", json!({ "cwd": cwd, "mcpServers": [] })).await;
    let session = new.as_ref().ok().and_then(|v| v["sessionId"].as_str()).unwrap_or_default().to_owned();
    out.push(("new", new));
    let prompt = |t: &str| json!({ "sessionId": session, "prompt": text(t) });
    let set = |id: &str, value: &str| json!({ "sessionId": session, "configId": id, "value": value });
    match scenario {
        Scenario::AuthFailure | Scenario::Simple | Scenario::UsageLimit | Scenario::Subagent => {
            out.push(("prompt", request(acp, "session/prompt", prompt("Reply with the single word: hi")).await));
        }
        Scenario::SubagentRollback => {
            out.push(("prompt", request(acp, "session/prompt", prompt("Spawn a worker")).await));
            out.push((
                "rollback",
                request(acp, "_openidea/rollback", rollback_child(&session, &load(scenario.file()).meta["child"]))
                    .await,
            ));
        }
        Scenario::Compact => {
            out.push(("prompt", request(acp, "session/prompt", prompt("/compact")).await));
        }
        Scenario::Command(command) => {
            out.push(("prompt", request(acp, "session/prompt", prompt(command)).await));
        }
        Scenario::PlanThenPrompt => {
            out.push(("plan", request(acp, "session/prompt", prompt("/plan")).await));
            out.push(("prompt", request(acp, "session/prompt", prompt("Reply with the single word: hi")).await));
        }
        Scenario::PlanToggleThenPrompt => {
            out.push(("plan", request(acp, "session/prompt", prompt("/plan")).await));
            out.push(("default", request(acp, "session/prompt", prompt("/plan")).await));
            out.push(("prompt", request(acp, "session/prompt", prompt("Reply with the single word: hi")).await));
        }
        Scenario::Interrupt => {
            out.push(("mode", request(acp, "session/set_config_option", set(MODE, "read-only")).await));
            let running = {
                let (acp, p) = (acp.clone(), prompt("Count to five."));
                tokio::spawn(async move { request(&acp, "session/prompt", p).await })
            };
            acp.notify("session/cancel", json!({ "sessionId": session })).unwrap();
            out.push(("prompt", running.await.unwrap()));
        }
        Scenario::Steer => {
            let running = {
                let (acp, p) = (acp.clone(), prompt("Count to five."));
                tokio::spawn(async move { request(&acp, "session/prompt", p).await })
            };
            let mut steered = Err(RpcError::Timeout);
            for _ in 0..200 {
                steered = request(
                    acp,
                    "_openidea/steer",
                    json!({ "sessionId": session, "prompt": text("Count to three instead.") }),
                )
                .await;
                match &steered {
                    Err(RpcError::Server { message, .. }) if message.contains("no turn") => {
                        tokio::time::sleep(Duration::from_millis(20)).await;
                    }
                    _ => break,
                }
            }
            out.push(("steer", steered));
            acp.notify("session/cancel", json!({ "sessionId": session })).unwrap();
            out.push(("prompt", running.await.unwrap()));
        }
        Scenario::MultiTurn => {
            out.push(("first", request(acp, "session/prompt", prompt("Reply with: one")).await));
            out.push(("model", request(acp, "session/set_config_option", set(MODEL, "gpt-5.5")).await));
            out.push(("effort", request(acp, "session/set_config_option", set(EFFORT, "high")).await));
            out.push(("second", request(acp, "session/prompt", prompt("Reply with: two")).await));
        }
        Scenario::ServiceTier { first, second } => {
            for (label, choice) in [("first", first), ("second", second)] {
                if let Some(fast) = choice {
                    request(acp, "session/set_config_option", set(SERVICE_TIER, if fast { "true" } else { "false" }))
                        .await
                        .expect("the model advertises Fast");
                }
                out.push((label, request(acp, "session/prompt", prompt("Reply with: hi")).await));
            }
        }
        Scenario::Approvals => {
            client.answers.lock().extend([Some("accept"), None]);
            out.push(("prompt", request(acp, "session/prompt", prompt("Run `touch b.txt`, then write a.txt.")).await));
        }
        Scenario::Mode(mode) => {
            out.push(("mode", request(acp, "session/set_config_option", set(MODE, mode)).await));
            out.push(("prompt", request(acp, "session/prompt", prompt("Reply with the single word: hi")).await));
        }
        Scenario::Resume => unreachable!(),
    }
    out
}

struct Transcript {
    meta: Value,
    /// `(sent by the shim, frame)`.
    frames: Vec<(bool, Value)>,
}

fn fixture_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/codex")
}

fn load(name: &str) -> Transcript {
    let text = std::fs::read_to_string(fixture_dir().join(format!("{name}.jsonl"))).unwrap();
    let mut lines = text.lines().filter(|l| !l.trim().is_empty()).map(|l| serde_json::from_str::<Value>(l).unwrap());
    let meta = lines.next().unwrap();
    assert_eq!(meta["type"], "meta");
    let frames = lines.map(|l| (l["dir"] == "out", l["frame"].clone())).collect();
    Transcript { meta, frames }
}

/// The simple fixture through session setup. Local commands add only the app-server calls
/// they need after it; turn commands keep the fixture's turn notifications.
fn command_transcript(calls: &[(&'static str, Value)]) -> Transcript {
    let mut transcript = load(Scenario::Simple.file());
    let prompt = transcript
        .frames
        .iter()
        .position(|(out, frame)| *out && frame["method"] == "turn/start")
        .expect("the scenario starts a turn");
    transcript.frames.truncate(prompt);
    transcript.frames.push((true, json!({ "id": 4, "method": "skills/list" })));
    transcript.frames.push((false, json!({ "id": 4, "result": { "data": [] } })));
    for (index, (method, result)) in calls.iter().enumerate() {
        let id = 10 + index;
        transcript.frames.push((true, json!({ "id": id, "method": method })));
        transcript.frames.push((false, json!({ "id": id, "result": result })));
    }
    transcript
}

fn turn_command_transcript(method: &str) -> Transcript {
    let mut transcript = load(Scenario::Simple.file());
    let start = transcript
        .frames
        .iter_mut()
        .find(|(out, frame)| *out && frame["method"] == "turn/start")
        .expect("the scenario starts a turn");
    start.1["method"] = json!(method);
    transcript
}

/// Plays codex: waits for each frame the shim should send, sends what codex sent.
/// Returns the frames the shim sent.
async fn play<R: AsyncRead + Unpin, W: AsyncWrite + Unpin>(
    t: &Transcript,
    read: R,
    mut write: W,
) -> (Vec<Value>, R, W) {
    let mut lines = BufReader::new(read).lines();
    let mut ids: HashMap<String, Value> = HashMap::new();
    let mut sent = Vec::new();
    for (out, frame) in &t.frames {
        if *out {
            let actual: Value = loop {
                let line = tokio::time::timeout(Duration::from_secs(10), lines.next_line())
                    .await
                    .unwrap_or_else(|_| panic!("the shim didn't send {frame}"))
                    .unwrap()
                    .unwrap_or_else(|| panic!("the shim closed before {frame}"));
                let actual: Value = serde_json::from_str(&line).unwrap();
                // Older recordings predate config inspection, skill discovery, thread naming and
                // background terminals; play an unsupported server.
                let method = actual["method"].as_str().unwrap_or_default();
                let unrecorded =
                    matches!(method, "config/read" | "configRequirements/read" | "skills/list" | "thread/sample")
                        || method.starts_with("thread/backgroundTerminals/");
                if unrecorded && frame["method"] != method {
                    let reply = json!({ "id": actual["id"], "error": { "code": -32601, "message": "unsupported" } });
                    write.write_all(format!("{reply}\n").as_bytes()).await.unwrap();
                    continue;
                }
                break actual;
            };
            match frame.get("method") {
                Some(method) => {
                    assert_eq!(actual.get("method"), Some(method), "expected {frame}, got {actual}");
                    if let Some(id) = frame.get("id") {
                        ids.insert(id.to_string(), actual["id"].clone());
                    }
                }
                None => {
                    assert_eq!(actual.get("id"), frame.get("id"), "expected {frame}, got {actual}");
                    assert_eq!(actual.get("result"), frame.get("result"), "expected {frame}, got {actual}");
                }
            }
            sent.push(actual);
        } else {
            let mut frame = frame.clone();
            if frame.get("method").is_none()
                && let Some(id) = frame.get("id").and_then(|id| ids.get(&id.to_string()))
            {
                frame["id"] = id.clone();
            }
            let mut line = serde_json::to_vec(&frame).unwrap();
            line.push(b'\n');
            write.write_all(&line).await.unwrap();
        }
    }
    (sent, lines.into_inner().into_inner(), write)
}

/// Runs `scenario` against its transcript; returns the ACP results, the client and
/// the frames the shim sent.
async fn replay(scenario: Scenario) -> (Results, Arc<Client>, Vec<Value>, Value) {
    let (results, client, sent, meta, _codex) = replay_transcript(scenario, load(scenario.file())).await;
    (results, client, sent, meta)
}

/// Both connections of a replay, which stay open while it is held.
type CodexEnd = Box<dyn std::any::Any>;

async fn replay_transcript(scenario: Scenario, t: Transcript) -> (Results, Arc<Client>, Vec<Value>, Value, CodexEnd) {
    let (ours, theirs) = tokio::io::duplex(1 << 20);
    let (tr, tw) = tokio::io::split(theirs);
    let client = Arc::new(Client::default());
    let acp = attach(client.clone(), |events| {
        let (or, ow) = tokio::io::split(ours);
        Ok(Peer::connect_framed(or, ow, events, Framing::Lines))
    })
    .unwrap();
    let meta = t.meta.clone();
    let player = tokio::spawn(async move { play(&t, tr, tw).await });
    let thread = meta["thread"].as_str();
    let results = tokio::time::timeout(Duration::from_secs(20), drive(scenario, &acp, &client, "/work", thread))
        .await
        .expect("the scenario finished");
    // Codex stays up until the scenario is over.
    let (sent, read, write) = player.await.unwrap();
    (results, client, sent, meta, Box::new((acp, read, write)))
}

fn sent<'a>(frames: &'a [Value], method: &str) -> Vec<&'a Value> {
    frames.iter().filter(|f| f["method"] == method).collect()
}

fn session_of(results: &Results, label: &str) -> String {
    result(results, label).as_ref().unwrap()["sessionId"].as_str().unwrap().to_owned()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_forbidden_mode_falls_back_with_a_notice() {
    let transcript = Transcript {
        meta: Value::Null,
        frames: vec![
            (true, json!({"id": 1, "method": "initialize"})),
            (false, json!({"id": 1, "result": {}})),
            (true, json!({"method": "initialized"})),
            (true, json!({"id": 2, "method": "configRequirements/read"})),
            (
                false,
                json!({"id": 2, "result": {"requirements": {
                    "allowedSandboxModes": ["workspace-write", "read-only"],
                    "allowedApprovalPolicies": ["on-request", "untrusted"]
                }}}),
            ),
            (true, json!({"id": 3, "method": "model/list"})),
            (false, json!({"id": 3, "result": {"data": []}})),
            (true, json!({"id": 4, "method": "thread/resume"})),
            (
                false,
                json!({"id": 4, "result": {"thread": {"id": "s", "cwd": "/work", "turns": []}, "cwd": "/work",
                    "approvalPolicy": "never", "sandbox": {"type": "dangerFullAccess"}}}),
            ),
        ],
    };
    let (ours, theirs) = tokio::io::duplex(1 << 16);
    let client = Arc::new(Client::default());
    let acp = attach(client.clone(), |events| {
        let (read, write) = tokio::io::split(ours);
        Ok(Peer::connect_framed(read, write, events, Framing::Lines))
    })
    .unwrap();
    let (read, write) = tokio::io::split(theirs);
    let player = tokio::spawn(async move { play(&transcript, read, write).await });
    request(&acp, "initialize", json!({})).await.unwrap();
    let loaded =
        request(&acp, "session/load", json!({"sessionId": "s", "cwd": "/work", "mcpServers": []})).await.unwrap();
    let mode = loaded["configOptions"].as_array().unwrap().iter().find(|o| o["id"] == MODE).unwrap();
    assert_eq!(mode["currentValue"], "auto");
    assert!(!mode["options"].as_array().unwrap().iter().any(|o| o["value"] == "full-access"));
    let (frames, _read, _write) = player.await.unwrap();
    assert!(sent(&frames, "configRequirements/read").len() == 1);
    assert_eq!(
        client.text("s", "agent_message_chunk"),
        "Mode changed to Workspace access: Full access is not allowed on this machine"
    );
    acp.kill();
}

#[tokio::test(flavor = "multi_thread")]
async fn reports_the_signed_in_account() {
    for (account, expected) in [
        (json!({ "type": "chatgpt", "email": "dev@example.com", "planType": "plus" }), json!("dev@example.com")),
        (json!({ "type": "apiKey" }), Value::Null),
    ] {
        let transcript = Transcript {
            meta: Value::Null,
            frames: vec![
                (true, json!({"id": 1, "method": "initialize"})),
                (false, json!({"id": 1, "result": {}})),
                (true, json!({"method": "initialized"})),
                (true, json!({"id": 2, "method": "configRequirements/read"})),
                (false, json!({"id": 2, "result": {}})),
                (true, json!({"id": 3, "method": "account/read"})),
                (false, json!({"id": 3, "result": {"account": account, "requiresOpenaiAuth": true}})),
            ],
        };
        let (ours, theirs) = tokio::io::duplex(1 << 16);
        let acp = attach(Arc::new(Client::default()), |events| {
            let (read, write) = tokio::io::split(ours);
            Ok(Peer::connect_framed(read, write, events, Framing::Lines))
        })
        .unwrap();
        let (read, write) = tokio::io::split(theirs);
        let player = tokio::spawn(async move { play(&transcript, read, write).await });
        request(&acp, "initialize", json!({})).await.unwrap();
        assert_eq!(request(&acp, "_openidea/account", json!({ "sessionId": "s" })).await.unwrap(), expected);
        let (_frames, _read, _write) = player.await.unwrap();
        acp.kill();
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn configuration_warnings_before_a_session_and_runtime_warnings_reach_the_client() {
    let mut transcript = load(Scenario::Simple.file());
    transcript.frames.insert(
        0,
        (
            false,
            json!({"method": "configWarning", "params": {
                "summary": "Project-local config is disabled until the project is trusted.",
                "details": "Update the project's trust setting.", "path": "/work/.codex/config.toml"
            }}),
        ),
    );
    let at = transcript.frames.iter().position(|(out, f)| *out && f["method"] == "turn/start").unwrap();
    transcript
        .frames
        .insert(at, (false, json!({"method": "warning", "params": {"message": "MCP server unavailable"}})));
    let (results, client, frames, _, _codex) = replay_transcript(Scenario::Simple, transcript).await;
    assert!(result(&results, "new").is_ok());
    assert_eq!(
        *client.warnings.lock(),
        [
            json!({"message": "Project-local config is disabled until the project is trusted.\n\nUpdate the project's trust setting.\n\n/work/.codex/config.toml"}),
            json!({"message": "MCP server unavailable"}),
        ]
    );
    assert!(sent(&frames, "config/value/write").is_empty());
    assert!(sent(&frames, "config/batchWrite").is_empty());
}

struct TrustServer {
    cwd: String,
    disabled: bool,
    other_project: bool,
    write_error: bool,
    overridden: bool,
    calls: Mutex<Vec<(String, Value)>>,
}

impl Handler for TrustServer {
    fn on_notification(&self, _: &str, _: Value) {}

    fn on_request(&self, method: &str, params: Value) -> Result<Value, (i64, String)> {
        self.calls.lock().push((method.to_owned(), params));
        match method {
            "initialize" => Ok(json!({})),
            "model/list" => Ok(json!({"data": []})),
            "config/read" => {
                let cwd =
                    if self.other_project { Path::new(&self.cwd).join("other") } else { PathBuf::from(&self.cwd) };
                Ok(json!({"layers": [
                    {"name": {"type": "user", "profile": null}, "version": "original"},
                    {"name": {"type": "project", "dotCodexFolder": cwd.join(".codex")},
                        "disabledReason": self.disabled.then_some("Project config is disabled until trusted.")}
                ]}))
            }
            "config/value/write" if self.write_error => Err((-32001, "Config changed concurrently".into())),
            "config/value/write" => Ok(json!({"status": if self.overridden {"okOverridden"} else {"ok"}})),
            "thread/start" | "thread/resume" | "thread/fork" => {
                Ok(json!({"thread": {"id": "s", "turns": []}, "cwd": self.cwd}))
            }
            "skills/list" => Ok(json!({"data": []})),
            _ => Err((codes::METHOD_NOT_FOUND, method.to_owned())),
        }
    }
}

/// Forks a thread holding two finished turns and one cut off by the fork.
#[derive(Default)]
struct ForkServer {
    calls: Mutex<Vec<(String, Value)>>,
}

impl Handler for ForkServer {
    fn on_notification(&self, _: &str, _: Value) {}

    fn on_request(&self, method: &str, params: Value) -> Result<Value, (i64, String)> {
        self.calls.lock().push((method.to_owned(), params));
        match method {
            "initialize" | "thread/rollback" => Ok(json!({})),
            "model/list" | "skills/list" => Ok(json!({"data": []})),
            "config/read" => Ok(json!({"layers": []})),
            "thread/fork" => Ok(json!({"thread": {"id": "copy", "turns": [
                {"id": "t1", "status": "completed"},
                {"id": "t2", "status": "completed"},
                {"id": "t3", "status": "interrupted"},
            ]}})),
            _ => Err((codes::METHOD_NOT_FOUND, method.to_owned())),
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn fork_keeps_the_asked_turns_of_what_the_fork_holds() {
    for (turns, rolled_back, kept) in [(Some(2), Some(1), Some(2)), (Some(3), None, Some(3)), (Some(4), None, None)] {
        let server = Arc::new(ForkServer::default());
        let (ours, theirs) = tokio::io::duplex(1 << 16);
        let (read, write) = tokio::io::split(theirs);
        let native = Peer::connect_framed(read, write, server.clone(), Framing::Lines);
        let acp = attach(Arc::new(Client::default()), |events| {
            let (read, write) = tokio::io::split(ours);
            Ok(Peer::connect_framed(read, write, events, Framing::Lines))
        })
        .unwrap();
        request(&acp, "initialize", json!({})).await.unwrap();
        let params = json!({"cwd": "/tmp", "sessionId": "source", "mcpServers": [],
            "_meta": {"openidea": {"forkTurns": turns}}});
        let reply = request(&acp, "session/fork", params).await.unwrap();
        assert_eq!(reply["sessionId"], "copy");
        assert_eq!(reply.pointer("/_meta/openidea/forkTurns").and_then(Value::as_u64), kept);
        let rollbacks: Vec<Value> =
            server.calls.lock().iter().filter(|(m, _)| m == "thread/rollback").map(|(_, p)| p.clone()).collect();
        assert_eq!(
            rollbacks,
            rolled_back.map(|n| json!({"threadId": "copy", "numTurns": n})).into_iter().collect::<Vec<_>>()
        );
        acp.kill();
        native.kill();
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn project_trust_is_confirmed_before_new_resumed_and_forked_sessions() {
    for method in ["session/new", "session/load", "session/fork"] {
        for (answer, disabled, other_project, write_error, overridden) in [
            (Some("codex-trust-project"), true, false, false, false),
            (Some("codex-keep-untrusted"), true, false, false, false),
            (None, true, false, false, false),
            (Some("codex-trust-project"), false, false, false, false),
            (Some("codex-trust-project"), true, true, false, false),
            (Some("codex-trust-project"), true, false, true, false),
            (Some("codex-trust-project"), true, false, false, true),
        ] {
            let tmp = tempfile::tempdir().unwrap();
            let cwd = tmp.path().join("project.with.dots-项目").to_string_lossy().into_owned();
            let server = Arc::new(TrustServer {
                cwd: cwd.clone(),
                disabled,
                other_project,
                write_error,
                overridden,
                calls: Mutex::default(),
            });
            let client = Arc::new(Client::default());
            client.answers.lock().push_back(answer);
            let (ours, theirs) = tokio::io::duplex(1 << 16);
            let (read, write) = tokio::io::split(theirs);
            let native = Peer::connect_framed(read, write, server.clone(), Framing::Lines);
            let acp = attach(client.clone(), |events| {
                let (read, write) = tokio::io::split(ours);
                Ok(Peer::connect_framed(read, write, events, Framing::Lines))
            })
            .unwrap();
            request(&acp, "initialize", json!({})).await.unwrap();
            let params = json!({"cwd": cwd, "sessionId": "source", "mcpServers": []});
            request(&acp, method, params.clone()).await.unwrap();
            // The same connection must not ask repeatedly after a decline.
            request(&acp, method, params).await.unwrap();
            let approved = answer == Some("codex-trust-project") && disabled && !other_project;
            {
                let asked = client.asked.lock();
                assert_eq!(asked.len(), usize::from(disabled && !other_project));
                if let Some(permission) = asked.first() {
                    assert!(permission["toolCall"]["title"].as_str().unwrap().contains(&cwd));
                    assert_eq!(
                        permission["toolCall"]["kind"], "edit",
                        "side conversations must deny persistent trust changes"
                    );
                    assert_eq!(
                        permission["options"][0]["kind"], "allow_always",
                        "task bypass must not grant permanent trust"
                    );
                }
                let calls = server.calls.lock();
                let writes: Vec<_> = calls.iter().filter(|(m, _)| m == "config/value/write").collect();
                assert_eq!(writes.len(), usize::from(approved));
                if let Some((_, write)) = writes.first() {
                    assert_eq!(
                        *write,
                        json!({"keyPath": format!("projects.{}.trust_level", json!(cwd)), "value": "trusted", "mergeStrategy": "replace", "expectedVersion": "original"})
                    );
                    let written = calls.iter().position(|(m, _)| m == "config/value/write").unwrap();
                    let started = calls.iter().position(|(m, _)| m.starts_with("thread/")).unwrap();
                    assert!(written < started, "the session must load config after the write");
                }
            }
            // Drain notifications sent before the last response.
            tokio::time::sleep(Duration::from_millis(20)).await;
            if approved && (write_error || overridden) {
                assert!(!client.warnings.lock().is_empty());
            }
            acp.kill();
            native.kill();
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn auth_failure_names_auth() {
    let (results, _client, frames, _) = replay(Scenario::AuthFailure).await;
    let init = result(&results, "initialize").as_ref().unwrap();
    assert_eq!(init["agentCapabilities"]["loadSession"], true);
    assert_eq!(
        init["agentCapabilities"]["_meta"]["openidea"],
        json!({"rollback": true, "steer": true, "backgroundTasks": true})
    );
    assert!(init["agentCapabilities"]["sessionCapabilities"]["fork"].is_object());
    let new = result(&results, "new").as_ref().unwrap();
    let categories: Vec<&str> =
        new["configOptions"].as_array().unwrap().iter().map(|o| o["category"].as_str().unwrap()).collect();
    // The model the user's codex config names; codex doesn't list it, so its efforts are unknown.
    assert_eq!(categories, ["model", "mode", "collaboration_mode"]);
    let model = new["configOptions"][0]["currentValue"].as_str().unwrap();
    assert_eq!(model, "gpt-6-luna");
    assert!(new["configOptions"][0]["options"].as_array().unwrap().iter().any(|o| o["value"] == model));

    match result(&results, "prompt") {
        Err(RpcError::Server { code, message, .. }) => {
            assert_eq!(*code, AUTH_REQUIRED);
            assert!(message.to_lowercase().contains("auth"), "{message}");
        }
        r => panic!("expected an auth failure, got {r:?}"),
    }
    let start = sent(&frames, "turn/start")[0];
    assert_eq!(start["params"]["model"], model);
    assert!(start["params"]["approvalPolicy"].is_string() && start["params"]["sandboxPolicy"].is_object());
    assert_eq!(start["params"]["input"], json!([{"type": "text", "text": "Reply with the single word: hi"}]));
    assert!(start.get("jsonrpc").is_some(), "codex accepts the jsonrpc field");
}

#[test]
fn request_errors_classify_authentication_without_matching_author_or_protocol_errors() {
    for (code, message, expected) in [
        (codes::INTERNAL_ERROR, "Missing author field", codes::INTERNAL_ERROR),
        (codes::INTERNAL_ERROR, "Unknown authority", codes::INTERNAL_ERROR),
        (codes::INTERNAL_ERROR, "Authentication failed: expired token", AUTH_REQUIRED),
        (codes::INTERNAL_ERROR, "Unauthorized", AUTH_REQUIRED),
        (codes::METHOD_NOT_FOUND, "authentication method not found", codes::METHOD_NOT_FOUND),
        (AUTH_REQUIRED, "Account is not eligible", AUTH_REQUIRED),
    ] {
        let response = from_codex(RpcError::Server { code, message: message.into(), data: Some(json!({"detail": 1})) });
        assert_eq!(response.code, expected, "{message}");
        assert_eq!(response.message, message);
        assert_eq!(response.data, Some(json!({"detail": 1})));
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stop_sent_right_after_the_prompt_interrupts_the_turn() {
    let (results, _client, frames, _) = replay(Scenario::Interrupt).await;
    let options = result(&results, "mode").as_ref().unwrap()["configOptions"].as_array().unwrap().clone();
    assert_eq!(options.iter().find(|o| o["id"] == MODE).unwrap()["currentValue"], "read-only");
    assert_eq!(result(&results, "prompt").as_ref().unwrap(), &json!({"stopReason": "cancelled"}));
    let start = sent(&frames, "turn/start")[0];
    assert_eq!(
        (start["params"]["approvalPolicy"].as_str(), &start["params"]["sandboxPolicy"]),
        (Some("on-request"), &json!({"type": "readOnly"}))
    );
    let interrupt = sent(&frames, "turn/interrupt");
    assert_eq!(interrupt.len(), 1);
    assert!(interrupt[0]["params"]["turnId"].as_str().is_some_and(|t| !t.is_empty()));
}

#[tokio::test(flavor = "multi_thread")]
async fn resume_replays_history_then_forks_and_rolls_back() {
    let (results, client, frames, meta) = replay(Scenario::Resume).await;
    let thread = meta["thread"].as_str().unwrap();
    assert!(result(&results, "load").as_ref().unwrap()["configOptions"].is_array());
    assert_eq!(client.text(thread, "user_message_chunk"), meta["prompt"].as_str().unwrap());
    let fork = session_of(&results, "fork");
    assert_ne!(fork, thread);
    assert_eq!(result(&results, "rollback").as_ref().unwrap(), &json!({}));
    assert_eq!(sent(&frames, "thread/rollback")[0]["params"], json!({"threadId": thread, "numTurns": 1}));
    assert_eq!(sent(&frames, "thread/unsubscribe")[0]["params"], json!({"threadId": thread}));
}

async fn rollback_replies(turns: u32, replies: Vec<(&str, Value)>) -> (Result<Value, RpcError>, Vec<Value>) {
    let frames = replies
        .into_iter()
        .enumerate()
        .flat_map(|(i, (method, mut reply))| {
            let id = i + 1;
            reply["id"] = json!(id);
            [(true, json!({ "id": id, "method": method })), (false, reply)]
        })
        .collect();
    let transcript = Transcript { meta: Value::Null, frames };
    let (ours, theirs) = tokio::io::duplex(1 << 16);
    let acp = attach(Arc::new(Client::default()), |events| {
        let (read, write) = tokio::io::split(ours);
        Ok(Peer::connect_framed(read, write, events, Framing::Lines))
    })
    .unwrap();
    let (read, write) = tokio::io::split(theirs);
    let player = tokio::spawn(async move { play(&transcript, read, write).await });
    let result = request(&acp, "_openidea/rollback", json!({ "sessionId": "s", "turns": turns })).await;
    let (sent, _read, _write) = player.await.unwrap();
    acp.kill();
    (result, sent)
}

fn removed_rollback() -> Value {
    json!({ "error": { "code": -32600, "message": "Invalid request: unknown variant `thread/rollback`, expected one of `thread/revert`, `account/gatewayOAuth/read`, `getAuthStatus`" } })
}

#[tokio::test(flavor = "multi_thread")]
async fn removed_rollback_reverts_before_the_target_turn_across_pages() {
    let (result, frames) = rollback_replies(
        3,
        vec![
            ("thread/rollback", removed_rollback()),
            (
                "thread/turns/list",
                json!({ "result": { "data": [{ "id": "last" }, { "id": "middle" }], "nextCursor": "older" } }),
            ),
            (
                "thread/turns/list",
                json!({ "result": { "data": [{ "id": "edited" }, { "id": "retained" }], "nextCursor": null } }),
            ),
            ("thread/revert", json!({ "result": { "thread": { "id": "s", "turns": [] } } })),
        ],
    )
    .await;
    assert_eq!(result.unwrap(), json!({}));
    let pages = sent(&frames, "thread/turns/list");
    assert_eq!(pages[0]["params"], json!({ "threadId": "s", "sortDirection": "desc", "limit": 3, "cursor": null }));
    assert_eq!(pages[1]["params"]["cursor"], "older");
    assert_eq!(pages[1]["params"]["limit"], 1);
    assert_eq!(sent(&frames, "thread/revert")[0]["params"], json!({ "threadId": "s", "beforeTurnId": "edited" }));
}

#[tokio::test(flavor = "multi_thread")]
async fn method_not_found_reverts_the_latest_turn() {
    let (result, frames) = rollback_replies(
        1,
        vec![
            ("thread/rollback", json!({ "error": { "code": -32601, "message": "Method not found" } })),
            ("thread/turns/list", json!({ "result": { "data": [{ "id": "last" }], "nextCursor": null } })),
            ("thread/revert", json!({ "result": {} })),
        ],
    )
    .await;
    assert_eq!(result.unwrap(), json!({}));
    assert_eq!(sent(&frames, "thread/revert")[0]["params"]["beforeTurnId"], "last");
}

#[tokio::test(flavor = "multi_thread")]
async fn rollback_refusals_are_not_retried_as_revert() {
    let (result, frames) = rollback_replies(
        1,
        vec![("thread/rollback", json!({ "error": { "code": -32600, "message": "a turn is still running" } }))],
    )
    .await;
    assert!(result.unwrap_err().to_string().contains("a turn is still running"));
    assert_eq!(frames.len(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn incomplete_or_repeated_history_pages_do_not_revert_the_wrong_turn() {
    for next in [Value::Null, json!("older")] {
        let (result, frames) = rollback_replies(
            3,
            vec![
                ("thread/rollback", removed_rollback()),
                ("thread/turns/list", json!({ "result": { "data": [{ "id": "last" }], "nextCursor": "older" } })),
                ("thread/turns/list", json!({ "result": { "data": [], "nextCursor": next } })),
            ],
        )
        .await;
        assert!(result.unwrap_err().to_string().contains("reload the task"));
        assert!(sent(&frames, "thread/revert").is_empty());
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn steering_adds_to_the_running_turn() {
    let (results, _client, frames, _) = replay(Scenario::Steer).await;
    let steer = sent(&frames, "turn/steer");
    assert_eq!(steer.len(), 1);
    assert_eq!(steer[0]["params"]["input"], text("Count to three instead."));
    assert_eq!(steer[0]["params"]["expectedTurnId"], sent(&frames, "turn/interrupt")[0]["params"]["turnId"]);
    assert!(result(&results, "steer").is_ok(), "{:?}", result(&results, "steer"));
    assert_eq!(result(&results, "prompt").as_ref().unwrap(), &json!({"stopReason": "cancelled"}));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_simple_turn_streams_reasoning_text_and_usage() {
    let (results, client, _frames, _) = replay(Scenario::Simple).await;
    let session = session_of(&results, "new");
    assert_eq!(result(&results, "prompt").as_ref().unwrap(), &json!({"stopReason": "end_turn"}));
    assert_eq!(client.text(&session, "agent_thought_chunk"), "**Answering**\n\nShort reply.");
    assert_eq!(client.text(&session, "agent_message_chunk"), "hi");
    let kinds: Vec<String> =
        client.of(&session).iter().map(|u| u["sessionUpdate"].as_str().unwrap().to_owned()).collect();
    assert!(kinds.contains(&"usage_update".to_owned()));
    let tokens = client.of(&session).into_iter().find(|u| u["sessionUpdate"] == crate::TOKENS_UPDATE).unwrap();
    assert_eq!(tokens["tokens"], json!({"input": 12000, "cached": 0, "output": 200}));
    let info = client.of(&session).into_iter().find(|u| u["sessionUpdate"] == "session_info_update").unwrap();
    assert_eq!(info["title"], "Say hi");
}

/// The input tokens reported on the session when its thread and its subagent's send
/// `reports`: whether it is the subagent's, its turn, and `total` and `last`.
async fn input_tokens(reports: &[(bool, &str, u32, u32)]) -> Vec<u64> {
    let mut t = load(Scenario::Subagent.file());
    let (main, child) = ("01a18300-0000-7000-8000-000000000001", "01a18300-0000-7000-8000-0000000000c1");
    let counts = |n: u32| json!({"totalTokens": n, "inputTokens": n, "cachedInputTokens": 0, "outputTokens": 0});
    let at = t.frames.iter().position(|(_, f)| f["method"] == "turn/completed").unwrap();
    let frames = reports.iter().map(|&(sub, turn, total, last)| {
        let usage = json!({"total": counts(total), "last": counts(last), "modelContextWindow": 258_400});
        let params = json!({"threadId": if sub { child } else { main }, "turnId": turn, "tokenUsage": usage});
        (false, json!({"method": "thread/tokenUsage/updated", "params": params}))
    });
    t.frames.splice(at..at, frames);
    let (results, client, ..) = replay_transcript(Scenario::Subagent, t).await;
    let updates = client.of(&session_of(&results, "new"));
    let tokens = updates.iter().filter(|u| u["sessionUpdate"] == crate::TOKENS_UPDATE);
    tokens.map(|u| u["tokens"]["input"].as_u64().unwrap()).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn every_request_is_counted_once() {
    const TURN: &str = "01a18300-0000-7000-8000-000000000001";
    const CHILD: &str = "01a18300-0000-7000-8000-00000000c0c1";
    // Codex repeats a report when only the rate limits changed.
    assert_eq!(
        input_tokens(&[(false, TURN, 100, 100), (false, TURN, 250, 150), (false, TURN, 250, 150)]).await,
        [100, 150, 0]
    );
    // A resumed thread's total has its earlier turns, and its last request is one of theirs.
    assert_eq!(input_tokens(&[(false, "old", 9000, 3000), (false, TURN, 9100, 100)]).await, [100]);
    assert_eq!(input_tokens(&[(false, TURN, 9100, 100)]).await, [100]);
    // A total that starts over adds its last request.
    assert_eq!(input_tokens(&[(false, TURN, 100, 100), (false, TURN, 30, 30)]).await, [100, 30]);
    // A subagent works for the session that started it.
    assert_eq!(
        input_tokens(&[(false, TURN, 100, 100), (true, CHILD, 40, 40), (true, CHILD, 60, 20)]).await,
        [100, 40, 20]
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn an_unnamed_thread_is_named_after_its_first_turn() {
    let mut t = load(Scenario::Simple.file());
    t.frames.retain(|(_, f)| f["method"] != "thread/name/updated");
    let thread = "01a18300-0000-7000-8000-000000000001";
    t.frames.extend([
        (true, json!({"id": 90, "method": "thread/sample"})),
        (false, json!({"id": 90, "result": {"responseId": "r", "sourceTurnId": thread, "text": "\"Say hi.\"\n"}})),
        (true, json!({"id": 91, "method": "thread/name/set"})),
        (false, json!({"id": 91, "result": {}})),
        (false, json!({"method": "thread/name/updated", "params": {"threadId": thread, "threadName": "Say hi"}})),
    ]);
    let (results, client, frames, _, _codex) = replay_transcript(Scenario::Simple, t).await;
    let session = session_of(&results, "new");
    let sample = &sent(&frames, "thread/sample")[0]["params"];
    assert_eq!((sample["threadId"].as_str(), sample["expectedTurnId"].as_str()), (Some(thread), Some(thread)));
    assert_eq!(sent(&frames, "thread/name/set")[0]["params"], json!({"threadId": thread, "name": "Say hi"}));
    let mut info = Vec::new();
    for _ in 0..100 {
        info = client.of(&session).into_iter().filter(|u| u["sessionUpdate"] == "session_info_update").collect();
        if !info.is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(info.iter().map(|u| u["title"].clone()).collect::<Vec<_>>(), [json!("Say hi")]);
}

#[test]
fn thread_names_are_the_first_line_of_the_reply() {
    assert_eq!(thread_name("  \n“修复登录表单。”\nmore").as_deref(), Some("修复登录表单"));
    assert_eq!(thread_name("**Fix the login form.**").as_deref(), Some("Fix the login form"));
    assert_eq!(thread_name(" \n\"\" "), None);
    assert_eq!(thread_name(&"x".repeat(100)).map(|n| n.chars().count()), Some(80));
}

#[tokio::test(flavor = "multi_thread")]
async fn fast_selection_reaches_the_first_and_next_turn_and_standard_clears_it() {
    for (first, second, expected) in [
        (Some(true), Some(false), [Some("fast"), Some("default")]),
        (Some(false), Some(true), [Some("default"), Some("fast")]),
        (Some(true), None, [Some("fast"), Some("fast")]),
        (None, None, [None, None]),
    ] {
        let scenario = Scenario::ServiceTier { first, second };
        let mut transcript = load(scenario.file());
        for (out, frame) in &mut transcript.frames {
            if *out {
                continue;
            }
            if let Some(models) = frame.pointer_mut("/result/data").and_then(Value::as_array_mut) {
                for model in models {
                    model["serviceTiers"] = json!([{ "id": "fast", "name": "Fast", "description": "" }]);
                    model["defaultServiceTier"] = json!("fast");
                }
            }
            if frame.pointer("/result/thread").is_some() {
                frame["result"]["serviceTier"] = json!("fast");
            }
        }
        let (results, _client, frames, _meta, _codex) = replay_transcript(scenario, transcript).await;
        assert!(result(&results, "first").is_ok());
        assert!(result(&results, "second").is_ok());
        let starts = sent(&frames, "turn/start");
        assert_eq!(starts.len(), 2);
        for (start, expected) in starts.iter().zip(expected) {
            assert_eq!(start["params"].get("serviceTier"), expected.map(|value| json!(value)).as_ref());
            assert!(start["params"].get("serviceTierForTurn").is_none());
        }
        assert!(sent(&frames, "turn/settings/update").is_empty());
        assert!(sent(&frames, "config/value/write").is_empty());
    }
}

#[test]
fn a_thread_is_auto_review_only_when_it_asks_on_request_through_the_reviewer() {
    let workspace = json!({"type": "workspaceWrite"});
    for (approval, sandbox, reviewer, expected) in [
        (json!("on-request"), &workspace, Some("auto_review"), Mode::AutoReview),
        (json!("on-request"), &workspace, Some("guardian_subagent"), Mode::AutoReview),
        (json!("on-request"), &workspace, Some("user"), Mode::Auto),
        (json!("on-request"), &workspace, None, Mode::Auto),
        (json!("never"), &workspace, Some("auto_review"), Mode::Auto),
        (json!({"granular": {}}), &workspace, Some("auto_review"), Mode::Auto),
        (json!("untrusted"), &workspace, Some("auto_review"), Mode::Ask),
        (json!("on-request"), &json!({"type": "readOnly"}), Some("auto_review"), Mode::ReadOnly),
        (json!("on-request"), &json!({"type": "dangerFullAccess"}), Some("auto_review"), Mode::FullAccess),
    ] {
        assert_eq!(Mode::of(&approval, sandbox, reviewer), expected, "{approval} {sandbox} {reviewer:?}");
    }
}

#[test]
fn status_names_the_reviewer_codex_is_told_about() {
    let models = models();
    let thread = |reviewer: Option<&str>| {
        let mut result = json!({"model": "big", "approvalPolicy": "on-request", "sandbox": {"type": "workspaceWrite"}});
        if let Some(reviewer) = reviewer {
            result["approvalsReviewer"] = json!(reviewer);
        }
        Settings::of(&result, &models)
    };
    let status = |settings: &Settings| status_text("s", Some(settings), None, None, None);
    assert!(status(&thread(Some("user"))).contains("**Reviewer:** user"));
    // An app-server that never reported a reviewer is told none, and keeps its own default.
    assert!(!status(&thread(None)).contains("Reviewer"));
    let mut review = thread(None);
    review.set_allowed(&models, MODE, "auto-review", None).unwrap();
    assert!(status(&review).contains("**Reviewer:** auto_review"));
}

/// The simple recording, with what its thread reported about who reviews escalations replaced.
fn reviewer_transcript(reported: Option<&str>) -> Transcript {
    let mut transcript = load(Scenario::Simple.file());
    let thread = transcript
        .frames
        .iter_mut()
        .find_map(|(out, frame)| (!*out && frame["result"].get("approvalsReviewer").is_some()).then_some(frame))
        .expect("the thread reports its reviewer");
    match reported {
        Some(reviewer) => thread["result"]["approvalsReviewer"] = json!(reviewer),
        None => {
            thread["result"].as_object_mut().unwrap().remove("approvalsReviewer");
        }
    }
    transcript
}

#[tokio::test(flavor = "multi_thread")]
async fn each_mode_tells_codex_who_answers_its_escalations() {
    // `None` reported: an app-server that predates the field only gets it for Auto review.
    for (mode, reported, expected) in [
        ("auto-review", Some("user"), Some("auto_review")),
        ("auto-review", None, Some("auto_review")),
        ("auto", Some("user"), Some("user")),
        ("auto", Some("auto_review"), Some("user")),
        ("auto", None, None),
        ("read-only", Some("auto_review"), Some("user")),
        ("ask", Some("user"), Some("user")),
        ("full-access", Some("auto_review"), None),
    ] {
        let (results, _client, frames, _, _codex) =
            replay_transcript(Scenario::Mode(mode), reviewer_transcript(reported)).await;
        assert!(result(&results, "mode").is_ok(), "{mode}");
        assert!(result(&results, "prompt").is_ok(), "{mode}");
        let start = &sent(&frames, "turn/start")[0]["params"];
        assert_eq!(start.get("approvalsReviewer").and_then(Value::as_str), expected, "{mode} after {reported:?}");
        if mode == "auto-review" {
            assert_eq!(
                (start["approvalPolicy"].as_str(), &start["sandboxPolicy"]),
                (Some("on-request"), &json!({"type": "workspaceWrite"})),
                "Auto review keeps Workspace access's approvals and sandbox"
            );
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_thread_codex_reviews_itself_opens_in_auto_review() {
    for reported in ["auto_review", "guardian_subagent"] {
        let (results, _client, frames, _, _codex) =
            replay_transcript(Scenario::Simple, reviewer_transcript(Some(reported))).await;
        let options = result(&results, "new").as_ref().unwrap()["configOptions"].as_array().unwrap().clone();
        assert_eq!(options.iter().find(|o| o["id"] == MODE).unwrap()["currentValue"], "auto-review", "{reported}");
        assert_eq!(sent(&frames, "turn/start")[0]["params"]["approvalsReviewer"], "auto_review", "{reported}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_resumed_auto_review_thread_stays_in_auto_review_and_so_does_its_fork() {
    let mut transcript = load(Scenario::Resume.file());
    let resumed = transcript
        .frames
        .iter_mut()
        .find_map(|(out, frame)| (!*out && frame["id"] == 3 && frame.get("result").is_some()).then_some(frame))
        .expect("thread/resume answers");
    resumed["result"]["sandbox"] = json!({"type": "workspaceWrite", "writableRoots": [], "networkAccess": false});
    resumed["result"]["approvalsReviewer"] = json!("auto_review");
    let (results, _client, frames, _, _codex) = replay_transcript(Scenario::Resume, transcript).await;
    let options = result(&results, "load").as_ref().unwrap()["configOptions"].as_array().unwrap().clone();
    assert_eq!(options.iter().find(|o| o["id"] == MODE).unwrap()["currentValue"], "auto-review");
    let fork = &sent(&frames, "thread/fork")[0]["params"];
    assert_eq!(
        (fork["approvalsReviewer"].as_str(), fork["sandbox"].as_str(), fork["approvalPolicy"].as_str()),
        (Some("auto_review"), Some("workspace-write"), Some("on-request"))
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_reviewer_warning_reaches_the_client() {
    let mut transcript = load(Scenario::Simple.file());
    let at = transcript.frames.iter().position(|(out, f)| *out && f["method"] == "turn/start").unwrap();
    transcript.frames.insert(
        at,
        (
            false,
            json!({"method": "guardianWarning", "params": {
                "threadId": "01a18300-0000-7000-8000-000000000001",
                "message": "Automatic approval review is unavailable"
            }}),
        ),
    );
    let (results, client, _frames, _, _codex) = replay_transcript(Scenario::Simple, transcript).await;
    assert!(result(&results, "prompt").is_ok());
    assert_eq!(*client.warnings.lock(), [json!({"message": "Automatic approval review is unavailable"})]);
}

#[tokio::test(flavor = "multi_thread")]
async fn settings_apply_to_the_next_turn() {
    let (results, client, frames, _) = replay(Scenario::MultiTurn).await;
    let session = session_of(&results, "new");
    assert_eq!(result(&results, "first").as_ref().unwrap(), &json!({"stopReason": "end_turn"}));
    assert_eq!(result(&results, "second").as_ref().unwrap(), &json!({"stopReason": "end_turn"}));
    let options = &result(&results, "effort").as_ref().unwrap()["configOptions"];
    assert_eq!(
        (options[0]["currentValue"].as_str(), options[1]["currentValue"].as_str()),
        (Some("gpt-5.5"), Some("high"))
    );
    let starts = sent(&frames, "turn/start");
    assert_eq!(
        (starts[0]["params"]["model"].as_str(), starts[0]["params"]["effort"].as_str()),
        (Some("gpt-5.6-luna"), Some("medium"))
    );
    assert!(starts[0]["params"].get("collaborationMode").is_none());
    assert_eq!(
        (starts[1]["params"]["model"].as_str(), starts[1]["params"]["effort"].as_str()),
        (Some("gpt-5.5"), Some("high"))
    );
    // Two messages of one turn are two paragraphs.
    assert_eq!(client.text(&session, "agent_message_chunk"), "oneOn it.\n\ntwo");
}

#[tokio::test(flavor = "multi_thread")]
async fn compact_is_started_through_its_app_server_method() {
    // Play the ordinary-turn fixture with the request swapped: the notifications are the
    // same, while this pins the user-visible command to `thread/compact/start`, not a prompt.
    let mut transcript = load(Scenario::Simple.file());
    let start = transcript
        .frames
        .iter_mut()
        .find(|(out, frame)| *out && frame["method"] == "turn/start")
        .expect("the scenario starts a turn");
    start.1["method"] = json!("thread/compact/start");
    let (results, _client, frames, _meta, _codex) = replay_transcript(Scenario::Compact, transcript).await;

    assert_eq!(result(&results, "prompt").as_ref().unwrap(), &json!({"stopReason": "end_turn"}));
    assert!(sent(&frames, "turn/start").is_empty());
    assert_eq!(sent(&frames, "thread/compact/start").len(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn review_commands_start_the_matching_review_target() {
    for (prompt, target) in [
        ("/review", json!({ "type": "uncommittedChanges" })),
        ("/review focus on errors", json!({ "type": "custom", "instructions": "focus on errors" })),
        ("/review-branch origin/main", json!({ "type": "baseBranch", "branch": "origin/main" })),
        ("/review-commit abc123", json!({ "type": "commit", "sha": "abc123", "title": null })),
    ] {
        let (results, _client, frames, _meta, _codex) =
            replay_transcript(Scenario::Command(prompt), turn_command_transcript("review/start")).await;
        assert_eq!(result(&results, "prompt").as_ref().unwrap(), &json!({ "stopReason": "end_turn" }), "{prompt}");
        assert!(sent(&frames, "turn/start").is_empty(), "{prompt}");
        assert_eq!(sent(&frames, "review/start")[0]["params"]["target"], target, "{prompt}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn plan_toggles_collaboration_mode_and_updates_the_composer() {
    let (results, client, _frames, _meta, _codex) =
        replay_transcript(Scenario::Command("/plan"), command_transcript(&[])).await;
    let session = session_of(&results, "new");
    assert_eq!(result(&results, "prompt").as_ref().unwrap(), &json!({ "stopReason": "end_turn" }));
    let update = client.of(&session).into_iter().find(|u| u["sessionUpdate"] == "config_option_update").unwrap();
    let plan =
        update["configOptions"].as_array().unwrap().iter().find(|o| o["category"] == "collaboration_mode").unwrap();
    assert_eq!(plan["currentValue"], "plan");
}

#[tokio::test(flavor = "multi_thread")]
async fn plan_applies_to_the_next_normal_turn() {
    let (results, client, frames, _meta, _codex) =
        replay_transcript(Scenario::PlanThenPrompt, load(Scenario::Simple.file())).await;
    assert_eq!(result(&results, "plan").as_ref().unwrap(), &json!({ "stopReason": "end_turn" }));
    // The command is a turn of its own that used nothing.
    let updates = client.of(&session_of(&results, "new"));
    let tokens: Vec<&Value> = updates.iter().filter(|u| u["sessionUpdate"] == crate::TOKENS_UPDATE).collect();
    assert_eq!((tokens[0]["tokens"]["input"].as_u64(), tokens[1]["tokens"]["input"].as_u64()), (Some(0), Some(12000)));
    assert_eq!(result(&results, "prompt").as_ref().unwrap(), &json!({ "stopReason": "end_turn" }));
    let start = sent(&frames, "turn/start")[0];
    assert_eq!(start["params"]["collaborationMode"]["mode"], "plan");
    assert_eq!(start["params"]["collaborationMode"]["settings"]["model"], "gpt-5.6-luna");
}

#[tokio::test(flavor = "multi_thread")]
async fn toggling_plan_off_sends_an_explicit_default_once() {
    let (results, _client, frames, _meta, _codex) =
        replay_transcript(Scenario::PlanToggleThenPrompt, load(Scenario::Simple.file())).await;
    assert_eq!(result(&results, "default").as_ref().unwrap(), &json!({ "stopReason": "end_turn" }));
    let start = sent(&frames, "turn/start")[0];
    assert_eq!(start["params"]["collaborationMode"]["mode"], "default");
}

#[tokio::test(flavor = "multi_thread")]
async fn informational_commands_report_skills_mcp_and_status() {
    let skills = json!({ "data": [{ "skills": [
        { "name": "review", "enabled": true, "description": "Review changes" },
        { "name": "hidden", "enabled": false, "description": "Hidden" }
    ] }] });
    let servers = json!({ "data": [
        { "name": "github", "runtimeStatus": "connected", "authStatus": "oAuth", "tools": { "search": {} } },
        { "name": "docs", "runtimeStatus": "failed", "authStatus": "unknown", "tools": {} }
    ] });
    for (prompt, method, response, expected) in [
        ("/skills", "skills/list", skills, "Available skills:\n- review: Review changes"),
        (
            "/mcp",
            "mcpServerStatus/list",
            servers,
            "MCP servers:\n- github: connected, 1 tools\n- docs: failed, 0 tools",
        ),
        ("/status", "", Value::Null, "**Session:**"),
        ("/status", "", Value::Null, "**Reviewer:** user"),
    ] {
        let calls: &[(&str, Value)] = if method.is_empty() { &[] } else { &[(method, response)] };
        let calls: Vec<(&'static str, Value)> = calls
            .iter()
            .map(|(method, response)| {
                let method = match *method {
                    "skills/list" => "skills/list",
                    "mcpServerStatus/list" => "mcpServerStatus/list",
                    other => panic!("unexpected method {other}"),
                };
                (method, response.clone())
            })
            .collect();
        let (results, client, _frames, _meta, _codex) =
            replay_transcript(Scenario::Command(prompt), command_transcript(&calls)).await;
        let session = session_of(&results, "new");
        assert_eq!(result(&results, "prompt").as_ref().unwrap(), &json!({ "stopReason": "end_turn" }));
        assert!(client.text(&session, "agent_message_chunk").contains(expected), "{prompt}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn rename_and_logout_use_their_app_server_actions() {
    let (results, client, frames, _meta, _codex) = replay_transcript(
        Scenario::Command("/rename Better name"),
        command_transcript(&[("thread/name/set", json!({}))]),
    )
    .await;
    let session = session_of(&results, "new");
    assert_eq!(sent(&frames, "thread/name/set")[0]["params"], json!({ "threadId": session, "name": "Better name" }));
    let info = client.of(&session).into_iter().find(|u| u["sessionUpdate"] == "session_info_update").unwrap();
    assert_eq!((info["title"].as_str(), info["userNamed"].as_bool()), (Some("Better name"), Some(true)));

    let (results, client, frames, _meta, _codex) =
        replay_transcript(Scenario::Command("/logout"), command_transcript(&[("account/logout", json!({}))])).await;
    let session = session_of(&results, "new");
    assert_eq!(sent(&frames, "account/logout").len(), 1);
    assert!(client.of(&session).iter().any(|u| u["sessionUpdate"] == crate::LIMITS_UPDATE && u["signedOut"] == true));
    assert_eq!(client.text(&session, "agent_message_chunk"), "Logged out from Codex account.");
}

#[tokio::test(flavor = "multi_thread")]
async fn goal_commands_set_pause_resume_and_clear_through_app_server() {
    for (prompt, method, params, result) in [
        (
            "/goal fix the failing tests",
            "thread/goal/set",
            json!({ "threadId": "s", "objective": "fix the failing tests", "status": "active", "origin": "user" }),
            json!({ "goal": { "status": "active" } }),
        ),
        (
            "/goal pause",
            "thread/goal/set",
            json!({ "threadId": "s", "status": "paused", "origin": "user" }),
            json!({ "goal": { "status": "paused" } }),
        ),
        (
            "/goal resume",
            "thread/goal/set",
            json!({ "threadId": "s", "status": "active", "origin": "user" }),
            json!({ "goal": { "status": "active" } }),
        ),
        ("/goal clear", "thread/goal/clear", json!({ "threadId": "s" }), json!({ "cleared": true })),
    ] {
        let (results, _client, frames, _meta, _codex) =
            replay_transcript(Scenario::Command(prompt), command_transcript(&[(method, result)])).await;
        let session = session_of(&results, "new");
        let sent = sent(&frames, method);
        assert_eq!(sent.len(), 1, "{prompt}");
        let mut expected = params;
        expected["threadId"] = json!(session);
        assert_eq!(sent[0]["params"], expected, "{prompt}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn memories_commands_read_toggle_and_reset_through_app_server() {
    for (prompt, method, has_thread_id, expected_params, result, expected_text) in [
        (
            "/memories",
            "thread/memory/read",
            true,
            json!({ "threadId": "s" }),
            json!({ "summary": "Remembered: run targeted tests first." }),
            "Remembered: run targeted tests first.",
        ),
        (
            "/memories show",
            "thread/memory/read",
            true,
            json!({ "threadId": "s" }),
            json!({ "summary": null }),
            "No consolidated memories for this thread yet.",
        ),
        (
            "/memories on",
            "thread/memoryMode/set",
            true,
            json!({ "threadId": "s", "mode": "enabled" }),
            json!({}),
            "Memory generation enabled for this thread.",
        ),
        (
            "/memories off",
            "thread/memoryMode/set",
            true,
            json!({ "threadId": "s", "mode": "disabled" }),
            json!({}),
            "Memory generation disabled for this thread.",
        ),
        ("/memories reset", "memory/reset", false, Value::Null, json!({}), "Reset local Codex memories."),
    ] {
        let (results, client, frames, _meta, _codex) =
            replay_transcript(Scenario::Command(prompt), command_transcript(&[(method, result)])).await;
        let session = session_of(&results, "new");
        let sent = sent(&frames, method);
        assert_eq!(sent.len(), 1, "{prompt}");
        let mut expected = expected_params;
        if has_thread_id {
            expected["threadId"] = json!(session);
            assert_eq!(sent[0]["params"], expected, "{prompt}");
        }
        assert_eq!(client.text(&session, "agent_message_chunk"), expected_text, "{prompt}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn missing_review_arguments_print_usage_without_starting_a_turn() {
    for prompt in ["/review-branch", "/review-commit", "/rename", "/goal"] {
        let (results, client, frames, _meta, _codex) =
            replay_transcript(Scenario::Command(prompt), command_transcript(&[])).await;
        let session = session_of(&results, "new");
        assert_eq!(result(&results, "prompt").as_ref().unwrap(), &json!({ "stopReason": "end_turn" }));
        assert!(sent(&frames, "turn/start").is_empty());
        assert!(client.text(&session, "agent_message_chunk").starts_with("Command \""), "{prompt}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn mcp_reconnect_reloads_before_reporting_status() {
    let servers =
        json!({ "data": [{ "name": "github", "runtimeStatus": "connected", "authStatus": "oAuth", "tools": {} }] });
    let (results, client, frames, _meta, _codex) = replay_transcript(
        Scenario::Command("/mcp reconnect"),
        command_transcript(&[("config/mcpServer/reload", json!({})), ("mcpServerStatus/list", servers)]),
    )
    .await;
    let session = session_of(&results, "new");
    assert_eq!(sent(&frames, "config/mcpServer/reload").len(), 1);
    assert_eq!(sent(&frames, "mcpServerStatus/list").len(), 1);
    assert!(client.text(&session, "agent_message_chunk").contains("github: connected"));
}

#[tokio::test(flavor = "multi_thread")]
async fn approvals_are_asked_and_answered() {
    let (results, client, frames, _) = replay(Scenario::Approvals).await;
    let session = session_of(&results, "new");
    assert_eq!(result(&results, "prompt").as_ref().unwrap(), &json!({"stopReason": "end_turn"}));
    let asked = client.asked.lock().clone();
    assert_eq!(asked.len(), 2);
    assert_eq!(asked[0]["toolCall"]["title"], "Run touch b.txt");
    let ids: Vec<&str> =
        asked[0]["options"].as_array().unwrap().iter().map(|o| o["optionId"].as_str().unwrap()).collect();
    assert_eq!(ids, ["accept", "acceptWithExecpolicyAmendment", "decline", "cancel"]);
    assert_eq!(asked[1]["toolCall"]["title"], "Create a.txt");
    assert_eq!(asked[1]["toolCall"]["content"][0]["newText"], "one\n");
    // Allowed once, then the cancelled one declined (the fixture checks the answers codex got).
    let answers: Vec<&Value> = frames.iter().filter(|f| f.get("method").is_none()).map(|f| &f["result"]).collect();
    assert_eq!(answers, [&json!({"decision": "accept"}), &json!({"decision": "decline"})]);

    let updates = client.of(&session);
    let tool = |id: &str| updates.iter().filter(|u| u["toolCallId"] == id).cloned().collect::<Vec<_>>();
    let cmd = tool("call_cmd");
    assert_eq!(cmd[0]["sessionUpdate"], "tool_call");
    assert!(cmd.iter().any(|u| u.pointer("/content/0/content/text") == Some(&json!("touched\n"))));
    assert_eq!(cmd.last().unwrap()["status"], "completed");
    let edit = tool("call_edit");
    assert_eq!(edit.last().unwrap()["status"], "failed");
    let plan = updates.iter().find(|u| u["sessionUpdate"] == "plan").unwrap();
    assert_eq!(plan["entries"][0]["status"], "completed");
}

#[tokio::test(flavor = "multi_thread")]
async fn usage_limits_fail_with_their_reset_time() {
    let (results, client, _frames, _) = replay(Scenario::UsageLimit).await;
    let updates = client.of(&session_of(&results, "new"));
    let update = updates.iter().find(|u| u["sessionUpdate"] == crate::LIMITS_UPDATE).expect("account limits");
    let limits = crate::config::limits_of(update);
    assert_eq!(limits.len(), 2);
    assert_eq!(limits[0].window, "five_hour");
    assert_eq!(limits[0].resets_ms, Some(1_793_200_000_000.0));
    assert_eq!(limits[1].window, "seven_day");
    assert_eq!(limits[1].used_percent, 61.0);
    match result(&results, "prompt") {
        Err(RpcError::Server { message, data, .. }) => {
            assert!(message.contains("usage limit"), "{message}");
            assert_eq!(data, &Some(json!({"openidea": {"usageLimit": {"resetsAtMs": 1_793_200_000_000.0}}})));
        }
        r => panic!("expected a usage limit, got {r:?}"),
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn subagents_are_sessions_of_their_own() {
    let (results, client, _frames, meta) = replay(Scenario::Subagent).await;
    let session = session_of(&results, "new");
    let child = meta["child"].as_str().unwrap();
    assert_eq!(result(&results, "prompt").as_ref().unwrap(), &json!({"stopReason": "end_turn"}));
    let parent = client.of(&session);
    let cards: Vec<&Value> = parent.iter().filter(|u| u["sessionUpdate"] == "subagent_update").collect();
    assert_eq!(cards[0]["sessionId"], child);
    assert_eq!(cards[0]["title"], "say_hello");
    assert_eq!(cards.last().unwrap()["state"], json!({"state": "idle", "stopReason": "end_turn"}));
    let messages: Vec<&Value> = parent.iter().filter(|u| u["sessionUpdate"] == "session_message").collect();
    assert_eq!(
        (messages[0]["recipientSessionId"].as_str(), messages[0]["content"][0]["text"].as_str()),
        (Some(child), Some("Reply with: Hello"))
    );
    assert_eq!(
        (messages[1]["senderSessionId"].as_str(), messages[1]["content"][0]["text"].as_str()),
        (Some(child), Some("Hello."))
    );
    assert_eq!(client.text(child, "agent_message_chunk"), "Hello.");
    assert_eq!(client.text(&session, "agent_message_chunk"), "Hello.");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_client_going_away_stops_codex_and_codex_exiting_closes_the_client() {
    let (ours, theirs) = tokio::io::duplex(1 << 16);
    let codex_side = Arc::new(Mutex::new(None::<Peer>));
    let acp = attach(Arc::new(Client::default()), |events| {
        let (or, ow) = tokio::io::split(ours);
        let peer = Peer::connect_framed(or, ow, events, Framing::Lines);
        *codex_side.lock() = Some(peer.clone());
        Ok(peer)
    })
    .unwrap();
    let codex = codex_side.lock().clone().unwrap();
    acp.kill();
    tokio::time::timeout(Duration::from_secs(5), codex.closed()).await.expect("codex is stopped");
    drop(theirs);

    let (ours, theirs) = tokio::io::duplex(1 << 16);
    let acp = attach(Arc::new(Client::default()), |events| {
        let (or, ow) = tokio::io::split(ours);
        Ok(Peer::connect_framed(or, ow, events, Framing::Lines))
    })
    .unwrap();
    drop(theirs);
    tokio::time::timeout(Duration::from_secs(5), acp.closed()).await.expect("the client sees codex exit");
}

// ---- Recording -------------------------------------------------------------------------

/// Records the scenarios codex can run here against the real `codex app-server`:
/// `cargo test -p ide-agent record_codex_fixtures -- --ignored --nocapture`.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "runs the real codex"]
async fn record_codex_fixtures() {
    let only = std::env::var("CODEX_SCENARIO").ok();
    let version = std::process::Command::new("codex").arg("--version").output().unwrap();
    let version = String::from_utf8_lossy(&version.stdout).trim().to_owned();
    for scenario in [Scenario::AuthFailure, Scenario::Interrupt, Scenario::Steer, Scenario::Resume] {
        if only.as_deref().is_some_and(|o| o != scenario.file()) {
            continue;
        }
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().canonicalize().unwrap();
        let cwd_s = cwd.to_string_lossy().into_owned();
        let mut meta =
            json!({ "type": "meta", "scenario": scenario.file(), "source": format!("recorded from {version}") });
        let thread = if scenario == Scenario::Resume {
            // A thread with one (stopped) turn, made by another codex process.
            let prompt = "Count to five.";
            let (client, acp, _log) = live(&cwd);
            request(&acp, "initialize", json!({ "protocolVersion": 1 })).await.unwrap();
            let new = request(&acp, "session/new", json!({ "cwd": cwd_s, "mcpServers": [] })).await.unwrap();
            let id = new["sessionId"].as_str().unwrap().to_owned();
            let running = {
                let (acp, p) = (acp.clone(), json!({ "sessionId": id, "prompt": text(prompt) }));
                tokio::spawn(async move { request(&acp, "session/prompt", p).await })
            };
            tokio::time::sleep(Duration::from_secs(2)).await;
            acp.notify("session/cancel", json!({ "sessionId": id })).unwrap();
            let _ = running.await;
            drop(client);
            acp.kill();
            meta["thread"] = json!(id);
            meta["prompt"] = json!(prompt);
            Some(id)
        } else {
            None
        };
        let (client, acp, log) = live(&cwd);
        let results = drive(scenario, &acp, &client, &cwd_s, thread.as_deref()).await;
        println!(
            "{}: {:?}",
            scenario.file(),
            results.iter().map(|(l, r)| (l, r.as_ref().map(|_| ()))).collect::<Vec<_>>()
        );
        tokio::time::sleep(Duration::from_millis(300)).await;
        acp.kill();
        let home = std::env::var("HOME").unwrap_or_default();
        let mut out = serde_json::to_string(&meta).unwrap() + "\n";
        for line in log.lock().iter() {
            out.push_str(&scrub(line, &[(&cwd_s, "<workspace>"), (&home, "<home>")]));
            out.push('\n');
        }
        std::fs::write(fixture_dir().join(format!("{}.jsonl", scenario.file())), out).unwrap();
        let fork = results.iter().find(|(l, _)| *l == "fork").and_then(|(_, r)| r.as_ref().ok());
        if let Some(fork) = fork.and_then(|f| f["sessionId"].as_str()) {
            // A fork is loaded by a fresh process.
            let (client, acp, _log) = live(&cwd);
            request(&acp, "initialize", json!({ "protocolVersion": 1 })).await.unwrap();
            let loaded =
                request(&acp, "session/load", json!({ "sessionId": fork, "cwd": cwd_s, "mcpServers": [] })).await;
            println!("fork {fork} loaded from a fresh process: {:?}", loaded.map(|_| client.of(fork).len()));
            acp.kill();
        }
    }
}

/// The shim over a real codex, with a tap writing each frame to the returned log.
fn live(cwd: &Path) -> (Arc<Client>, Peer, Arc<Mutex<Vec<String>>>) {
    let log = Arc::new(Mutex::new(Vec::new()));
    let client = Arc::new(Client::default());
    let cwd = cwd.to_path_buf();
    let tap = log.clone();
    let acp = attach(client.clone(), move |events| {
        let mut child = tokio::process::Command::new("codex")
            .arg("app-server")
            .current_dir(&cwd)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(true)
            .spawn()?;
        let (mut stdin, stdout) = (child.stdin.take().unwrap(), child.stdout.take().unwrap());
        let (ours, theirs) = tokio::io::duplex(1 << 20);
        let (tr, mut tw) = tokio::io::split(theirs);
        let out_log = tap.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(tr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                out_log.lock().push(format!("{{\"dir\":\"out\",\"frame\":{line}}}"));
                if stdin.write_all(format!("{line}\n").as_bytes()).await.is_err() {
                    break;
                }
            }
            let _ = child.kill().await;
        });
        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                tap.lock().push(format!("{{\"dir\":\"in\",\"frame\":{line}}}"));
                if tw.write_all(format!("{line}\n").as_bytes()).await.is_err() {
                    break;
                }
            }
        });
        let (or, ow) = tokio::io::split(ours);
        Ok(Peer::connect_framed(or, ow, events, Framing::Lines))
    })
    .unwrap();
    (client, acp, log)
}

/// A transcript line without local paths or machine identifiers.
fn scrub(line: &str, paths: &[(&str, &str)]) -> String {
    let mut v: Value = serde_json::from_str(line).unwrap();
    if let Some(p) = v.pointer_mut("/frame/params").and_then(Value::as_object_mut)
        && v_method(line) == Some("remoteControl/status/changed")
    {
        p.insert("serverName".into(), json!("<host>"));
        p.insert("installationId".into(), json!("<installation>"));
    }
    let mut s = v.to_string();
    for (from, to) in paths {
        if !from.is_empty() {
            s = s.replace(from, to);
        }
    }
    s
}

fn v_method(line: &str) -> Option<&str> {
    let at = line.find("\"method\":\"")? + 10;
    line[at..].split('"').next()
}

#[tokio::test(flavor = "multi_thread")]
async fn configured_http_mcp_server_reaches_codex_thread_config() {
    let (results, _, _, _) = replay(Scenario::Simple).await;
    let init = crate::acp::Negotiated::from_initialize(result(&results, "initialize").as_ref().unwrap());
    let server = crate::AgentMcpServer {
        transport: crate::McpTransport::Http,
        url: Some("https://example.com/mcp".into()),
        headers: [("X-Project".into(), "demo".into())].into(),
        agents: vec!["codex".into()],
        ..Default::default()
    };
    let configured = crate::mcp::servers_from_settings(&[("docs".into(), server)].into(), &Default::default());
    let servers = crate::mcp::acp_mcp_servers(&configured, "codex", &init, &Default::default());
    assert_eq!(
        mcp_config_with_external(&json!({"mcpServers": servers}), &Default::default()),
        Some(
            json!({"mcp_servers": {"docs": {"url": "https://example.com/mcp", "http_headers": {"X-Project": "demo"}}}})
        )
    );
}

#[test]
fn session_mcp_servers_become_thread_configuration() {
    assert!(mcp_config(&json!({"mcpServers":[]})).is_none());
    assert_eq!(
        mcp_config(&json!({"mcpServers":[{"name":"OpenIDEA","command":"/app/openidea",
        "args":["--mcp-stdio","--project","/project"],"env":[{"name":"K","value":"V"}]}]})),
        Some(
            json!({"mcp_servers":{"OpenIDEA":{"command":"/app/openidea","args":["--mcp-stdio","--project","/project"],"env":{"K":"V"}}}})
        )
    );
    assert_eq!(
        mcp_config(&json!({"mcpServers":[{"type":"http","name":"OpenIDEA","url":"http://127.0.0.1:41873/mcp",
        "headers":[{"name":"Authorization","value":"Bearer t"}]}]})),
        Some(
            json!({"mcp_servers":{"OpenIDEA":{"url":"http://127.0.0.1:41873/mcp","http_headers":{"Authorization":"Bearer t"}}}})
        ),
        "the built-in server for codex on another machine"
    );
    let external = std::collections::BTreeSet::from(["linear".to_owned()]);
    assert_eq!(
        super::translate::mcp_config_with_external(
            &json!({
                "mcpServers": [],
                "_meta": { "openidea": { "mcpServersOff": ["linear", "not-in-codex"] } }
            }),
            &external,
        ),
        Some(json!({ "mcp_servers": { "linear": { "enabled": false } } }))
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn skills_are_listed_for_sessions_and_refreshed_on_change() {
    for (method, native) in
        [("session/new", "thread/start"), ("session/load", "thread/resume"), ("session/fork", "thread/fork")]
    {
        for initial in [
            json!({"result": {"data": [{"cwd": "/work", "errors": [], "skills": [
                {"name": "review", "enabled": true, "description": "Review", "path": "/work/SKILL.md", "scope": "repo"}
            ]}]}}),
            json!({"error": {"code": -32601, "message": "unsupported"}}),
            json!({"result": {}}),
        ] {
            let listed = initial.pointer("/result/data").is_some();
            let mut initial = initial;
            initial["id"] = json!(4);
            let transcript = Transcript {
                meta: Value::Null,
                frames: vec![
                    (true, json!({"id": 1, "method": "initialize"})),
                    (false, json!({"id": 1, "result": {}})),
                    (true, json!({"method": "initialized"})),
                    (true, json!({"id": 2, "method": "model/list"})),
                    (false, json!({"id": 2, "result": {"data": []}})),
                    (true, json!({"id": 3, "method": native})),
                    (
                        false,
                        json!({"id": 3, "result": {"thread": {"id": "s", "cwd": "/work", "turns": []}, "cwd": "/work"}}),
                    ),
                    (true, json!({"id": 4, "method": "skills/list"})),
                    (false, initial),
                    (true, json!({"id": 5, "method": "turn/start"})),
                    (false, json!({"id": 5, "error": {"code": -32602, "message": "no model in this test"}})),
                    (false, json!({"method": "skills/changed", "params": {}})),
                    (true, json!({"id": 6, "method": "skills/list"})),
                    (false, json!({"id": 6, "result": {"data": [{"cwd": "/work", "skills": [], "errors": []}]}})),
                    (false, json!({"method": "skills/changed", "params": {}})),
                    (true, json!({"id": 7, "method": "skills/list"})),
                    (false, json!({"id": 7, "error": {"code": -32603, "message": "listing failed"}})),
                    (false, json!({"method": "skills/changed", "params": {}})),
                    (true, json!({"id": 8, "method": "skills/list"})),
                    (false, json!({"id": 8, "result": {"data": []}})),
                ],
            };
            let (ours, theirs) = tokio::io::duplex(1 << 16);
            let client = Arc::new(Client::default());
            let acp = attach(client.clone(), |events| {
                let (read, write) = tokio::io::split(ours);
                Ok(Peer::connect_framed(read, write, events, Framing::Lines))
            })
            .unwrap();
            let (read, write) = tokio::io::split(theirs);
            let player = tokio::spawn(async move { play(&transcript, read, write).await });
            request(&acp, "initialize", json!({})).await.unwrap();
            request(&acp, method, json!({"sessionId": "s", "cwd": "/work"})).await.unwrap();
            let initial_updates = client.of("s");
            assert_eq!(initial_updates.len(), usize::from(listed), "{method}");
            if listed {
                assert_eq!(initial_updates[0]["availableCommands"][0]["name"], "$review");
                assert_eq!(initial_updates[0]["availableCommands"][0]["source"], "skill");
            }
            assert!(
                request(&acp, "session/prompt", json!({"sessionId": "s", "prompt": text("/$review check this")}))
                    .await
                    .is_err()
            );
            let (frames, _read, _write) = player.await.unwrap();
            for frame in sent(&frames, "skills/list") {
                assert_eq!(frame["params"], json!({"cwds": ["/work"]}));
            }
            assert_eq!(
                sent(&frames, "turn/start")[0]["params"]["input"],
                json!([{"type": "text", "text": "/$review check this"}])
            );
            tokio::time::timeout(Duration::from_secs(5), async {
                while client.of("s").len() < usize::from(listed) + 2 {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
            let updates = client.of("s");
            assert_eq!(updates.len(), usize::from(listed) + 2);
            assert_eq!(updates.last().unwrap()["availableCommands"], json!([]));
            acp.kill();
        }
    }
}

#[test]
fn skills_become_commands_with_their_invocation_names() {
    let update = skill_commands(&json!({"data": [{"skills": [
        {"name": "review", "enabled": true, "description": "Long", "shortDescription": "Short"},
        {"name": "review", "enabled": true, "description": "Duplicate"},
        {"name": "hidden", "enabled": false, "description": "Disabled"},
        {"name": "modern", "enabled": true, "description": "Long", "interface": {"shortDescription": "Modern"}},
        {"name": "full", "enabled": true, "description": "Full description"},
        {"name": "", "enabled": true}, {"description": "No name"}
    ]}]}))
    .unwrap();
    assert_eq!(
        update,
        json!({"sessionUpdate": "available_commands_update", "availableCommands": [
            {"name": "$review", "description": "Short", "source": "skill", "input": null},
            {"name": "$modern", "description": "Modern", "source": "skill", "input": null},
            {"name": "$full", "description": "Full description", "source": "skill", "input": null}
        ]})
    );
    let commands = crate::config::commands_of(&update, "codex");
    assert!(commands.iter().all(|c| c.source == crate::AgentCommandSource::Skill));
    assert_eq!(commands[0].name, "$review");
    let builtins = builtin_commands();
    let goal = builtins.iter().find(|c| c.name == "goal").unwrap();
    assert_eq!(goal.choices.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), ["clear", "pause", "resume"]);
    let memories = builtins.iter().find(|c| c.name == "memories").unwrap();
    assert_eq!(memories.choices.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), ["show", "on", "off", "reset"]);
    let mcp = builtins.iter().find(|c| c.name == "mcp").unwrap();
    assert_eq!(mcp.choices.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), ["reconnect"]);
    assert!(skill_commands(&json!({"data": []})).unwrap()["availableCommands"].as_array().unwrap().is_empty());
    assert!(skill_commands(&json!({})).is_none());
}

#[test]
fn workspace_roots_join_the_thread_roots() {
    let params = json!({ "cwd": "/w/api", "mcpServers": [], "additionalDirectories": ["/w/web"] });
    let mut request = json!({});
    apply_thread_config(&params, &mut request);
    assert_eq!(request["runtimeWorkspaceRoots"], json!(["/w/api", "/w/web"]));
    let mut request = json!({});
    apply_thread_config(&json!({ "cwd": "/w/api", "mcpServers": [] }), &mut request);
    assert!(request.get("runtimeWorkspaceRoots").is_none());

    let mut mem_req = json!({});
    apply_thread_config(
        &json!({
            "cwd": "/w/api",
            "mcpServers": [],
            "_meta": {
                "openidea": {
                    "skills": { "codexOff": [["noisy", "/repo/.agents/skills/noisy/SKILL.md"]] },
                    "memory": {
                        "codexUseMemories": true,
                        "codexGenerateMemories": false
                    }
                }
            }
        }),
        &mut mem_req,
    );
    assert_eq!(mem_req["config"]["memories"], json!({ "use_memories": true, "generate_memories": false }));
    assert_eq!(mem_req["config"]["features"]["memories"], true);
    assert_eq!(mem_req["config"]["skills"]["config"][0]["enabled"], false);

    let mut off_req = json!({});
    apply_thread_config(
        &json!({
            "cwd": "/w/api",
            "mcpServers": [],
            "_meta": {
                "openidea": {
                    "memory": {
                        "codexUseMemories": false,
                        "codexGenerateMemories": false
                    }
                }
            }
        }),
        &mut off_req,
    );
    assert_eq!(off_req["config"]["memories"], json!({ "use_memories": false, "generate_memories": false }));
    assert!(off_req["config"].get("features").is_none());
}

#[tokio::test(flavor = "multi_thread")]
async fn an_ephemeral_session_starts_an_ephemeral_thread() {
    for ephemeral in [true, false] {
        let tmp = tempfile::tempdir().unwrap();
        let cwd = tmp.path().to_string_lossy().into_owned();
        let server = Arc::new(TrustServer {
            cwd: cwd.clone(),
            disabled: false,
            other_project: false,
            write_error: false,
            overridden: false,
            calls: Mutex::default(),
        });
        let client = Arc::new(Client::default());
        let (ours, theirs) = tokio::io::duplex(1 << 16);
        let (read, write) = tokio::io::split(theirs);
        let native = Peer::connect_framed(read, write, server.clone(), Framing::Lines);
        let acp = attach(client.clone(), |events| {
            let (read, write) = tokio::io::split(ours);
            Ok(Peer::connect_framed(read, write, events, Framing::Lines))
        })
        .unwrap();
        request(&acp, "initialize", json!({})).await.unwrap();
        let mut params = json!({"cwd": cwd, "mcpServers": []});
        if ephemeral {
            params["_meta"] = json!({"openidea": {"ephemeral": true}});
        }
        request(&acp, "session/new", params).await.unwrap();
        let calls = server.calls.lock();
        let (_, start) = calls.iter().find(|(m, _)| m == "thread/start").unwrap();
        assert_eq!(start.get("ephemeral"), ephemeral.then_some(&Value::Bool(true)), "{start}");
        drop(calls);
        acp.kill();
        native.kill();
    }
}

/// A codex whose background terminals listings come from `pages` (an empty list after
/// them); `None` answers like a codex without the method.
struct TerminalServer {
    pages: Mutex<VecDeque<Value>>,
    supported: bool,
    calls: Mutex<Vec<(String, Value)>>,
}

impl TerminalServer {
    fn new(pages: Vec<Value>, supported: bool) -> Arc<Self> {
        Arc::new(Self { pages: Mutex::new(pages.into()), supported, calls: Mutex::default() })
    }

    fn calls_of(&self, method: &str) -> Vec<Value> {
        self.calls.lock().iter().filter(|(m, _)| m == method).map(|(_, p)| p.clone()).collect()
    }
}

impl Handler for TerminalServer {
    fn on_notification(&self, _: &str, _: Value) {}

    fn on_request(&self, method: &str, params: Value) -> Result<Value, (i64, String)> {
        self.calls.lock().push((method.to_owned(), params));
        match method {
            "initialize" => Ok(json!({})),
            "model/list" => Ok(json!({"data": []})),
            "config/read" => Ok(json!({"layers": []})),
            "thread/start" => Ok(json!({"thread": {"id": "s", "turns": []}, "cwd": "/w"})),
            "skills/list" => Ok(json!({"data": []})),
            "turn/interrupt" => Ok(json!({})),
            "thread/unsubscribe" => Ok(json!({})),
            m if m.starts_with("thread/backgroundTerminals/") && !self.supported => {
                Err((codes::INVALID_REQUEST, format!("Invalid request: unknown variant `{m}`")))
            }
            "thread/backgroundTerminals/list" => {
                Ok(self.pages.lock().pop_front().unwrap_or_else(|| json!({"data": [], "nextCursor": null})))
            }
            "thread/backgroundTerminals/terminate" => Ok(json!({"terminated": true})),
            "thread/backgroundTerminals/clean" => Ok(json!({})),
            _ => Err((codes::METHOD_NOT_FOUND, method.to_owned())),
        }
    }
}

fn terminal(process: &str, command: &str) -> Value {
    json!({"itemId": format!("item-{process}"), "processId": process, "command": command, "cwd": "/w", "osPid": 4242})
}

/// A session over a codex playing `server`; the codex peer and the ACP peer.
async fn terminal_session(server: Arc<dyn Handler>, client: Arc<Client>) -> (Peer, Peer) {
    let (ours, theirs) = tokio::io::duplex(1 << 16);
    let (read, write) = tokio::io::split(theirs);
    let native = Peer::connect_framed(read, write, server, Framing::Lines);
    let acp = attach(client, |events| {
        let (read, write) = tokio::io::split(ours);
        Ok(Peer::connect_framed(read, write, events, Framing::Lines))
    })
    .unwrap();
    let init = request(&acp, "initialize", json!({})).await.unwrap();
    assert_eq!(init["agentCapabilities"]["_meta"]["openidea"]["backgroundTasks"], true);
    request(&acp, "session/new", json!({"cwd": "/w", "mcpServers": []})).await.unwrap();
    (native, acp)
}

fn rollback_child(session: &str, child: &Value) -> Value {
    json!({"sessionId": session, "turns": 1, "_meta": {"openidea": {"droppedSubagents": [child]}}})
}

#[tokio::test(flavor = "multi_thread")]
async fn a_recorded_rollback_stops_the_subagent_first() {
    let scenario = Scenario::SubagentRollback;
    let (results, _, frames, _) = replay(scenario).await;
    result(&results, "prompt").as_ref().unwrap();
    result(&results, "rollback").as_ref().unwrap();
    let expected = load(scenario.file())
        .frames
        .into_iter()
        .filter(|(out, frame)| *out && frame.get("params").is_some())
        .map(|(_, frame)| (frame["method"].clone(), frame["params"].clone()))
        .collect::<Vec<_>>();
    let actual = &frames[frames.len() - expected.len()..];
    assert_eq!(actual.iter().map(|f| (f["method"].clone(), f["params"].clone())).collect::<Vec<_>>(), expected);
}

struct RollbackServer {
    terminals: Arc<TerminalServer>,
    notify_completion: Mutex<Option<Peer>>,
}

impl Handler for RollbackServer {
    fn on_notification(&self, _: &str, _: Value) {}

    fn on_request(&self, method: &str, params: Value) -> Result<Value, (i64, String)> {
        if method == "thread/rollback" {
            self.terminals.calls.lock().push((method.into(), params));
            return Ok(json!({}));
        }
        let reply = self.terminals.on_request(method, params.clone());
        if method == "turn/interrupt"
            && let Some(peer) = self.notify_completion.lock().as_ref()
        {
            peer.notify(
                "turn/completed",
                json!({"threadId": params["threadId"],
                "turn": {"id": params["turnId"], "status": "interrupted"}}),
            )
            .unwrap();
        }
        reply
    }
}

async fn rollback_with_running_children(complete: bool) -> (Result<Value, RpcError>, Vec<(String, Value)>) {
    let terminals = TerminalServer::new(vec![], true);
    let server = Arc::new(RollbackServer { terminals: terminals.clone(), notify_completion: Mutex::default() });
    let client = Arc::new(Client::default());
    let (native, acp) = terminal_session(server.clone(), client.clone()).await;
    if complete {
        *server.notify_completion.lock() = Some(native.clone());
    }
    for (id, parent) in [("s", None), ("kept", Some("s")), ("child", Some("s")), ("nested", Some("child"))] {
        native.notify("thread/started", json!({"thread": {"id": id, "parentThreadId": parent}})).unwrap();
        native.notify("turn/started", json!({"threadId": id, "turn": {"id": format!("turn-{id}")}})).unwrap();
    }
    until("the nested turn to start", || {
        client
            .of("child")
            .iter()
            .any(|u| u["sessionId"] == "nested" && u["state"]["state"] == "running" && u.get("capabilities").is_none())
    })
    .await;
    let reply = tokio::time::timeout(
        Duration::from_secs(10),
        request(&acp, "_openidea/rollback", rollback_child("s", &json!("child"))),
    )
    .await
    .unwrap();
    server.notify_completion.lock().take();
    let calls = terminals
        .calls
        .lock()
        .iter()
        .filter(|(m, _)| {
            matches!(m.as_str(), "turn/interrupt" | "thread/backgroundTerminals/clean" | "thread/rollback")
        })
        .cloned()
        .collect();
    native.kill();
    acp.kill();
    (reply, calls)
}

#[tokio::test(flavor = "multi_thread")]
async fn a_rollback_interrupts_the_subagents_it_drops() {
    let (reply, mut calls) = rollback_with_running_children(true).await;
    reply.unwrap();
    assert_eq!(calls.pop(), Some(("thread/rollback".into(), json!({"threadId": "s", "numTurns": 1}))));
    assert_eq!(calls.len(), 4);
    assert!(calls[..2].iter().all(|(method, _)| method == "turn/interrupt"));
    for id in ["child", "nested"] {
        let own: Vec<_> = calls.iter().filter(|(_, p)| p["threadId"] == id).cloned().collect();
        assert_eq!(
            own,
            [
                ("turn/interrupt".into(), json!({"threadId": id, "turnId": format!("turn-{id}")})),
                ("thread/backgroundTerminals/clean".into(), json!({"threadId": id})),
            ]
        );
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_rollback_fails_while_a_dropped_subagent_works_on() {
    let (reply, calls) = rollback_with_running_children(false).await;
    reply.unwrap_err();
    assert!(calls.iter().any(|(m, _)| m == "turn/interrupt"));
    assert!(!calls.iter().any(|(m, _)| m == "thread/rollback"));
}

fn shown_tasks(client: &Client) -> Vec<Value> {
    client
        .of("s")
        .into_iter()
        .filter(|u| u["sessionUpdate"] == crate::BACKGROUND_TASKS_UPDATE)
        .map(|u| u["tasks"].clone())
        .collect()
}

async fn until(what: &str, mut done: impl FnMut() -> bool) {
    for _ in 0..200 {
        if done() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("timed out waiting for {what}");
}

#[tokio::test(flavor = "multi_thread")]
async fn an_autonomous_codex_turn_is_running_and_stoppable() {
    let server = TerminalServer::new(Vec::new(), true);
    let client = Arc::new(Client::default());
    let (native, acp) = terminal_session(server.clone(), client.clone()).await;
    native.notify("turn/started", json!({"threadId": "s", "turn": {"id": "t1"}})).unwrap();
    until("the autonomous turn to start", || {
        client.of("s").iter().any(|u| u["sessionUpdate"] == crate::SESSION_STATE_UPDATE && u["state"] == "running")
    })
    .await;
    acp.notify("session/cancel", json!({"sessionId": "s"})).unwrap();
    until("an interrupt for the autonomous turn", || {
        server.calls_of("turn/interrupt") == [json!({"threadId": "s", "turnId": "t1"})]
    })
    .await;
    native.notify("turn/completed", json!({"threadId": "s", "turn": {"id": "t1", "status": "interrupted"}})).unwrap();
    until("the autonomous turn to end", || {
        client.of("s").iter().any(|u| u["sessionUpdate"] == crate::SESSION_STATE_UPDATE && u["state"] == "idle")
    })
    .await;
    acp.kill();
    native.kill();
}

#[tokio::test(flavor = "multi_thread")]
async fn background_terminals_outlive_their_turn_as_background_tasks_until_they_end() {
    let running = json!({"data": [terminal("p1", "/bin/zsh -lc 'sleep 600; echo done'")], "nextCursor": null});
    let server = TerminalServer::new(vec![running.clone(), running.clone(), running], true);
    let client = Arc::new(Client::default());
    let (native, acp) = terminal_session(server.clone(), client.clone()).await;
    native.notify("turn/completed", json!({"threadId": "s", "turn": {"id": "t1", "status": "interrupted"}})).unwrap();
    until("the terminal to end", || shown_tasks(&client).len() == 2).await;
    assert_eq!(
        shown_tasks(&client),
        [json!([{"task_id": "p1", "task_type": "local_bash", "description": "sleep 600; echo done"}]), json!([])]
    );
    let listed = server.calls_of("thread/backgroundTerminals/list").len();
    assert!(listed >= 4, "listed until none ran, got {listed}");
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(server.calls_of("thread/backgroundTerminals/list").len(), listed, "stops listing once none runs");
    acp.kill();
    native.kill();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_background_terminal_stops_on_request_and_all_stop_with_the_connection() {
    let running = json!({"data": [terminal("p1", "cargo nextest run")], "nextCursor": null});
    let server = TerminalServer::new(vec![running; 1000], true);
    let client = Arc::new(Client::default());
    let (native, acp) = terminal_session(server.clone(), client.clone()).await;
    native.notify("turn/completed", json!({"threadId": "s", "turn": {"id": "t1", "status": "interrupted"}})).unwrap();
    until("the terminal to show", || !shown_tasks(&client).is_empty()).await;
    request(&acp, "_openidea/stop_task", json!({"sessionId": "s", "taskId": "p1"})).await.unwrap();
    assert_eq!(server.calls_of("thread/backgroundTerminals/terminate"), [json!({"threadId": "s", "processId": "p1"})]);
    assert!(server.calls_of("thread/backgroundTerminals/clean").is_empty());
    acp.kill();
    until("the terminals to be cleaned", || !server.calls_of("thread/backgroundTerminals/clean").is_empty()).await;
    assert_eq!(server.calls_of("thread/backgroundTerminals/clean"), [json!({"threadId": "s"})]);
    native.kill();
}

#[tokio::test(flavor = "multi_thread")]
async fn closing_a_session_stops_its_background_terminals() {
    let server = TerminalServer::new(Vec::new(), true);
    let client = Arc::new(Client::default());
    let (native, acp) = terminal_session(server.clone(), client).await;
    request(&acp, "session/close", json!({"sessionId": "s"})).await.unwrap();
    let calls: Vec<String> = server.calls.lock().iter().map(|(m, _)| m.clone()).collect();
    let clean = calls.iter().position(|m| m == "thread/backgroundTerminals/clean").expect("cleaned");
    let unsubscribe = calls.iter().position(|m| m == "thread/unsubscribe").expect("unsubscribed");
    assert!(clean < unsubscribe);
    acp.kill();
    native.kill();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_codex_without_background_terminals_reports_none() {
    let server = TerminalServer::new(Vec::new(), false);
    let client = Arc::new(Client::default());
    let (native, acp) = terminal_session(server.clone(), client.clone()).await;
    native.notify("turn/completed", json!({"threadId": "s", "turn": {"id": "t1", "status": "interrupted"}})).unwrap();
    until("the listing", || !server.calls_of("thread/backgroundTerminals/list").is_empty()).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(server.calls_of("thread/backgroundTerminals/list").len(), 1);
    assert!(shown_tasks(&client).is_empty());
    assert!(request(&acp, "_openidea/stop_task", json!({"sessionId": "s", "taskId": "p1"})).await.is_err());
    acp.kill();
    native.kill();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_command_left_running_by_a_completed_turn_is_not_a_failure() {
    for (status, settled) in [("completed", true), ("interrupted", false)] {
        let server = TerminalServer::new(Vec::new(), true);
        let client = Arc::new(Client::default());
        let (native, acp) = terminal_session(server, client.clone()).await;
        let item = json!({"type": "commandExecution", "id": "call_1", "command": "/bin/zsh -lc 'sleep 240'",
            "cwd": "/w", "status": "inProgress", "commandActions": []});
        native.notify("item/started", json!({"threadId": "s", "turnId": "t1", "item": item})).unwrap();
        native.notify("turn/completed", json!({"threadId": "s", "turn": {"id": "t1", "status": status}})).unwrap();
        until("the command card", || client.of("s").iter().any(|u| u["sessionUpdate"] == "tool_call")).await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        let updates: Vec<Value> = client
            .of("s")
            .into_iter()
            .filter(|u| u["sessionUpdate"] == "tool_call_update" && u["toolCallId"] == "call_1")
            .collect();
        let expected = if settled {
            vec![json!({"sessionUpdate": "tool_call_update", "toolCallId": "call_1", "status": "completed"})]
        } else {
            Vec::new()
        };
        assert_eq!(updates, expected, "turn {status}");
        acp.kill();
        native.kill();
    }
}

/// How a compaction's row ends when its item completes, and when its turn ends without that.
#[tokio::test(flavor = "multi_thread")]
async fn a_compaction_ends_with_its_item_or_its_turn() {
    let failed = json!({"id": "t1", "status": "failed", "error": {"message": "Stream disconnected"}});
    for (completes, turn, expected) in [
        (true, json!({"id": "t1", "status": "completed"}), (AgentToolStatus::Completed, false, None)),
        (false, json!({"id": "t1", "status": "completed"}), (AgentToolStatus::Completed, false, None)),
        (false, json!({"id": "t1", "status": "interrupted"}), (AgentToolStatus::Failed, true, None)),
        (false, failed, (AgentToolStatus::Failed, false, Some("Stream disconnected".to_owned()))),
    ] {
        let client = Arc::new(Client::default());
        let (native, acp) = terminal_session(TerminalServer::new(Vec::new(), true), client.clone()).await;
        let item = json!({"threadId": "s", "turnId": "t1", "item": {"type": "contextCompaction", "id": "k"}});
        native.notify("item/started", item.clone()).unwrap();
        if completes {
            native.notify("item/completed", item).unwrap();
        }
        native.notify("turn/completed", json!({"threadId": "s", "turn": turn})).unwrap();
        until("the compaction to end", || client.of("s").iter().any(|u| u["sessionUpdate"] == "tool_call_update"))
            .await;
        let mut timeline = crate::timeline::Timeline::default();
        client.of("s").iter().for_each(|u| drop(timeline.apply(u)));
        let [AgentEntry::Tool { status, output, compaction: Some(c), started_ms, ended_ms, .. }] =
            &timeline.entries[..]
        else {
            panic!("{:?}", timeline.entries)
        };
        assert_eq!((*status, c.stopped, output.clone()), expected, "{turn}");
        assert!(started_ms.is_some() && ended_ms.is_some());
        acp.kill();
        native.kill();
    }
}

#[test]
fn usage_limits_merge_main_windows_and_ignore_model_pools() {
    let mut state = State::default();
    let initial = json!({"planType":"pro","primary":{"usedPercent":46, "windowDurationMins":300},"secondary":{"usedPercent":71,"windowDurationMins":10080}});
    state.update_limits(&initial, false).unwrap();
    assert!(state.update_limits(&json!({"limitId":"model", "primary":{"usedPercent":100}}), true).is_none());
    let update =
        state.update_limits(&json!({"secondary":{"usedPercent":80,"windowDurationMins":10080}}), true).unwrap();
    assert_eq!(update["plan"], "pro");
    let windows = crate::config::limits_of(&update);
    assert_eq!((windows[0].used_percent, windows[1].used_percent), (46., 80.));
    let monthly =
        state.update_limits(&json!({"primary":{"usedPercent":11,"windowDurationMins":43200}}), false).unwrap();
    assert_eq!(crate::config::limits_of(&monthly)[0].window, "monthly");
}
