//! API 1.26 host IME queries, focus context events and event metadata.
use ide_core::error::ErrorKind;
use ide_host::plugins::{Consent, PluginHost, PluginWorkspace};
use ide_plugin::{
    ActivationReason, EditorContext, HostError, InputMethodChangedEvent, InputMode, Invocation, Limits, SurfaceId,
    WorkbenchEvent,
};
use parking_lot::Mutex;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

const ID: &str = "test.ime-host";

fn fixture() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/ime-host")
}

struct Workspace {
    roots: Mutex<Vec<(PathBuf, bool)>>,
}

impl Workspace {
    fn new(roots: Vec<(PathBuf, bool)>) -> Arc<Self> {
        Arc::new(Self { roots: Mutex::new(roots) })
    }
}

impl PluginWorkspace for Workspace {
    fn projects(&self) -> Vec<PathBuf> {
        self.roots.lock().iter().map(|(p, _)| p.clone()).collect()
    }
    fn buffer_text(&self, _: &Path) -> Option<String> {
        None
    }
    fn document(&self, _: &Path) -> Option<(u64, String)> {
        None
    }
    fn apply_edits(&self, _: &Path, _: u64, _: &[ide_core::TextEdit], _: bool) -> Result<u64, HostError> {
        Err(HostError::Failed("unused".into()))
    }
    fn trusted(&self, root: &Path) -> bool {
        self.roots.lock().iter().find(|(p, _)| p == root).map(|(_, t)| *t).unwrap_or(false)
    }
    fn project_of(&self, _: &str) -> Option<PathBuf> {
        self.roots.lock().first().map(|(p, _)| p.clone())
    }
    fn publish_diagnostics(&self, _: &str, _: &Path, _: Vec<ide_core::Diagnostic>) -> Result<(), HostError> {
        Ok(())
    }
}

fn host(tmp: &Path, trusted: bool, grant: bool) -> (Arc<PluginHost>, PathBuf) {
    let project = dunce::canonicalize(tmp).unwrap().join("project");
    std::fs::create_dir_all(&project).unwrap();
    let host = Arc::new(
        PluginHost::new(
            tmp.join("plugins"),
            Arc::new(|_: Option<&str>, _| {}),
            Limits { timeout: Duration::from_secs(10), ..Default::default() },
        )
        .unwrap(),
    );
    host.set_workspace(Some(Workspace::new(vec![(project.clone(), trusted)])));
    let consent = if grant { Consent::all() } else { Consent { optional: vec![], signer_change: true } };
    host.install_from_dir(&fixture(), &consent).unwrap();
    (host, project)
}

fn invocation(client: &str, root: &Path, editor: Option<EditorContext>) -> Invocation {
    Invocation {
        client: Some(client.into()),
        workspace_root: Some(root.to_path_buf()),
        editor,
        activation_reason: ActivationReason::Activated,
        ..Default::default()
    }
}

fn editor(root: &Path, rel: &str, editor_id: &str) -> EditorContext {
    EditorContext {
        path: root.join(rel),
        language: "text".into(),
        selections: vec![],
        visible_lines: None,
        editor_id: Some(editor_id.into()),
    }
}

fn run(host: &Arc<PluginHost>, inv: Invocation, command: &str) -> Result<Option<String>, ide_core::IdeError> {
    host.run_command(ID, command, None, inv)
}

fn drain(host: &Arc<PluginHost>, inv: Invocation) -> Vec<(String, serde_json::Value)> {
    let out = run(host, inv, "drain").unwrap().unwrap_or_default();
    out.lines()
        .filter_map(|line| line.split_once(':').map(|(k, d)| (k.to_owned(), serde_json::from_str(d).unwrap())))
        .collect()
}

#[test]
fn ime_host_queries_focus_snapshot_and_attestation_are_host_owned() {
    let tmp = tempfile::tempdir().unwrap();
    let (host, root) = host(tmp.path(), true, true);
    let inv = || invocation("main", &root, Some(editor(&root, "a.txt", "ed-1")));

    let grants: serde_json::Value = serde_json::from_str(&run(&host, inv(), "grants").unwrap().unwrap()).unwrap();
    let ime_host = grants.as_array().unwrap().iter().find(|g| g["capability"] == "ime.host").unwrap();
    assert_eq!(ime_host["declared"], true);
    assert_eq!(ime_host["optional"], true);
    assert_eq!(ime_host["granted"], true);
    assert_eq!(ime_host["consent"], "granted");

    let disclosure: serde_json::Value =
        serde_json::from_str(&run(&host, inv(), "disclosure").unwrap().unwrap()).unwrap();
    assert_eq!(disclosure["kind"], "ime.host");
    assert_eq!(disclosure["required"], true);
    assert_eq!(disclosure["acknowledged"], false);
    assert_eq!(disclosure["version"], ide_extension::DISCLOSURE_VERSION);
    assert!(disclosure["text"].as_str().unwrap().contains("host"));
    let request = run(&host, inv(), "request-disclosure").unwrap_err();
    assert!(request.message.contains("disclosure_ui_unavailable"), "{request:?}");

    let before: serde_json::Value = serde_json::from_str(&run(&host, inv(), "context").unwrap().unwrap()).unwrap();
    assert_eq!(before["seq"], 0);
    assert_eq!(before["focus_epoch"], 0);
    assert_eq!(before["context_epoch"], serde_json::Value::Null);
    assert_eq!(before["activation_reason"], "activated");
    assert_eq!(before["project_trusted"], true);
    assert_eq!(before["workspace_root"], ide_core::ipc_path::to_ipc(&root));
    assert!(run(&host, inv(), "attest").is_err(), "no stream means no host attestation");

    run(&host, inv(), "subscribe-focus").unwrap();
    assert!(host.wait_events(Duration::from_secs(10)), "initial focus snapshot was not delivered");
    let events = drain(&host, inv());
    let (kind, focus) = events.iter().find(|(k, _)| k == "focus-context-changed").expect("focus snapshot");
    assert_eq!(kind, "focus-context-changed");
    let seq = focus["seq"].as_u64().unwrap();
    assert!(seq >= 1);
    assert_eq!(focus["focus_epoch"], 1);
    assert_eq!(focus["focused"], true);
    assert_eq!(focus["activation_reason"], "activated");
    assert!(focus["context_epoch"].as_str().unwrap().starts_with("ctx-"));
    assert_eq!(focus["surface"]["path"], ide_core::ipc_path::to_ipc(&root.join("a.txt")));
    assert_eq!(focus["surface"]["editor_id"], "ed-1");
    assert_eq!(focus["surface"]["window_id"], "main");

    let context: serde_json::Value = serde_json::from_str(&run(&host, inv(), "context").unwrap().unwrap()).unwrap();
    assert_eq!(context["seq"], seq);
    assert_eq!(context["focus_epoch"], 1);
    assert_eq!(context["context_epoch"], focus["context_epoch"]);
    assert_eq!(context["surface"]["editor_id"], "ed-1");
    let attestation: serde_json::Value = serde_json::from_str(&run(&host, inv(), "attest").unwrap().unwrap()).unwrap();
    assert_eq!(attestation["level"], "window");
    assert_eq!(attestation["provenance"], "host_attested");
    assert_eq!(attestation["issuer"], "openidea-host");
    assert_eq!(attestation["verification"], "editor-surface");
    assert_eq!(attestation["seq"], seq);
    assert_eq!(attestation["focus_epoch"], 1);
    assert_eq!(attestation["window_id"], "main");
    assert_eq!(attestation["surface"]["editor_id"], "ed-1");

    // A second editor split on the same path has its own surface id: focus_epoch and context_epoch change.
    run(&host, inv(), "subscribe-mode").unwrap();
    let old_context = context["context_epoch"].clone();
    host.post_window_events(
        "main",
        vec![WorkbenchEvent::InputModeChanged(InputMode {
            path: ide_core::ipc_path::to_ipc(&root.join("a.txt")),
            mode: "normal".into(),
            sub: None,
            seq: Some(999),
            focus_epoch: Some(999),
            context_epoch: Some("spoofed".into()),
            activation_reason: Some(ActivationReason::Disabled),
            surface: Some(SurfaceId {
                path: ide_core::ipc_path::to_ipc(&root.join("a.txt")),
                editor_id: None,
                window_id: Some("evil-window".into()),
                view_id: None,
            }),
        })],
        Some(ide_host::plugins::PluginEditor {
            path: ide_core::ipc_path::to_ipc(&root.join("a.txt")),
            language: "text".into(),
            selections: vec![],
            visible_lines: None,
            editor_id: Some("ed-2".into()),
        }),
    );
    assert!(host.wait_events(Duration::from_secs(10)));
    let events = drain(&host, inv());
    let mode = events.iter().find(|(k, _)| k == "input-mode-changed").expect("input mode event").1.clone();
    assert_eq!(mode["path"], ide_core::ipc_path::to_ipc(&root.join("a.txt")));
    assert_eq!(mode["mode"], "normal");
    assert_eq!(mode["sub"], serde_json::Value::Null);
    let mode_seq = mode["seq"].as_u64().unwrap();
    assert!(mode_seq > seq, "seq must increase");
    assert_ne!(mode_seq, 999, "host owns seq");
    assert_eq!(mode["focus_epoch"], 2, "a new editor surface is a focus transition");
    assert_ne!(mode["focus_epoch"], 999);
    assert_ne!(mode["context_epoch"], old_context);
    assert_ne!(mode["context_epoch"], "spoofed");
    assert_eq!(mode["activation_reason"], "activated");
    assert_eq!(mode["surface"]["path"], ide_core::ipc_path::to_ipc(&root.join("a.txt")));
    assert_eq!(mode["surface"]["editor_id"], "ed-2");
    assert_eq!(mode["surface"]["window_id"], "main");
    let focus = events.iter().find(|(k, _)| k == "focus-context-changed").expect("focus update").1.clone();
    assert_eq!(focus["focus_epoch"], 2);
    assert_eq!(focus["surface"]["editor_id"], "ed-2");
    assert_eq!(focus["window_id"], serde_json::Value::Null);
    assert!(focus["seq"].as_u64().unwrap() > mode_seq);
}

#[test]
fn ime_queries_are_denied_without_ime_host_and_untrusted_context_is_reported_false() {
    let tmp = tempfile::tempdir().unwrap();
    let (denied, root) = host(tmp.path(), true, false);
    let inv = invocation("main", &root, None);
    let err = run(&denied, inv.clone(), "context").unwrap_err();
    assert_eq!(err.kind, ErrorKind::PermissionDenied);
    assert!(run(&denied, inv.clone(), "grants").is_err());
    assert!(run(&denied, inv, "attest").is_err());

    let tmp2 = tempfile::tempdir().unwrap();
    let (untrusted, root) = host(tmp2.path(), false, true);
    let inv = invocation("main", &root, Some(editor(&root, "a.txt", "ed-1")));
    let context: serde_json::Value =
        serde_json::from_str(&run(&untrusted, inv.clone(), "context").unwrap().unwrap()).unwrap();
    assert_eq!(context["project_trusted"], false);
    assert_eq!(context["workspace_root"], ide_core::ipc_path::to_ipc(&root));
    // An untrusted project also makes a windowless (None root) call-context report false.
    let windowless = Invocation {
        client: None,
        workspace_root: None,
        activation_reason: ActivationReason::Idle,
        ..Default::default()
    };
    let context: serde_json::Value =
        serde_json::from_str(&run(&untrusted, windowless, "context").unwrap().unwrap()).unwrap();
    assert_eq!(context["project_trusted"], false);
    assert_eq!(context["activation_reason"], "idle");
}

#[test]
fn multi_window_streams_are_independent_and_old_payloads_still_parse() {
    let tmp = tempfile::tempdir().unwrap();
    let (host, root) = host(tmp.path(), true, true);
    let main = || invocation("main", &root, Some(editor(&root, "a.txt", "ed-main")));
    let other = || invocation("other", &root, Some(editor(&root, "a.txt", "ed-other")));
    run(&host, main(), "subscribe-focus").unwrap();
    run(&host, main(), "subscribe-mode").unwrap();
    // Focus snapshot for main is queued before these events.
    host.wait_events(Duration::from_secs(10));
    let _ = drain(&host, main());

    host.post_window_events(
        "main",
        vec![WorkbenchEvent::InputModeChanged(InputMode {
            path: ide_core::ipc_path::to_ipc(&root.join("a.txt")),
            mode: "insert".into(),
            sub: None,
            ..Default::default()
        })],
        Some(ide_host::plugins::PluginEditor {
            path: ide_core::ipc_path::to_ipc(&root.join("a.txt")),
            language: "text".into(),
            selections: vec![],
            visible_lines: None,
            editor_id: Some("ed-main".into()),
        }),
    );
    host.wait_events(Duration::from_secs(10));
    let main_events = drain(&host, main());
    let main_mode = main_events.iter().find(|(k, _)| k == "input-mode-changed").unwrap().1.clone();
    let main_seq = main_mode["seq"].as_u64().unwrap();

    host.post_window_events(
        "other",
        vec![WorkbenchEvent::InputModeChanged(InputMode {
            path: ide_core::ipc_path::to_ipc(&root.join("a.txt")),
            mode: "normal".into(),
            sub: None,
            ..Default::default()
        })],
        Some(ide_host::plugins::PluginEditor {
            path: ide_core::ipc_path::to_ipc(&root.join("a.txt")),
            language: "text".into(),
            selections: vec![],
            visible_lines: None,
            editor_id: Some("ed-other".into()),
        }),
    );
    host.wait_events(Duration::from_secs(10));
    let other_events = drain(&host, other());
    let other_mode = other_events.iter().find(|(k, _)| k == "input-mode-changed").unwrap().1.clone();
    // The other window has its own stream starting at 1 and its own surface/window identity.
    assert_eq!(other_mode["seq"], 1);
    assert_eq!(other_mode["surface"]["window_id"], "other");
    assert_eq!(other_mode["surface"]["editor_id"], "ed-other");
    assert_eq!(other_mode["focus_epoch"], 1);
    let main_context: serde_json::Value =
        serde_json::from_str(&run(&host, main(), "context").unwrap().unwrap()).unwrap();
    assert_eq!(main_context["seq"], main_seq);
    assert_eq!(main_context["surface"]["editor_id"], "ed-main");
    let other_context: serde_json::Value =
        serde_json::from_str(&run(&host, other(), "context").unwrap().unwrap()).unwrap();
    let other_max_seq = other_events.iter().filter_map(|(_, v)| v["seq"].as_u64()).max().unwrap();
    assert_eq!(other_context["seq"], other_max_seq);
    assert!(other_max_seq > other_mode["seq"].as_u64().unwrap(), "focus update shares the sequence space");
    assert_eq!(other_context["surface"]["window_id"], "other");

    // Old v1 payloads deserialize without the new optional fields and serialize unchanged.
    let old_mode: InputMode = serde_json::from_str(r#"{"path":"/p/a.txt","mode":"normal","sub":null}"#).unwrap();
    assert!(old_mode.seq.is_none() && old_mode.surface.is_none());
    assert_eq!(serde_json::to_string(&old_mode).unwrap(), r#"{"path":"/p/a.txt","mode":"normal","sub":null}"#);
    let old_method: InputMethodChangedEvent =
        serde_json::from_str(r#"{"language":"CN","hkl":"08040804","imeOpen":true}"#).unwrap();
    assert!(old_method.seq.is_none());
    assert_eq!(serde_json::to_string(&old_method).unwrap(), r#"{"language":"CN","hkl":"08040804","imeOpen":true}"#);
    // All activation reasons round-trip as the frozen strings.
    for (reason, text) in [
        (ActivationReason::Activated, "activated"),
        (ActivationReason::Idle, "idle"),
        (ActivationReason::Disabled, "disabled"),
        (ActivationReason::Shutdown, "shutdown"),
        (ActivationReason::Unknown, "unknown"),
    ] {
        assert_eq!(serde_json::to_string(&reason).unwrap(), format!("\"{text}\""));
    }
    let _ = ActivationReason::default();
}

#[test]
fn batched_event_states_keep_per_event_surface_and_never_mismatch_paths() {
    let tmp = tempfile::tempdir().unwrap();
    let (host, root) = host(tmp.path(), true, true);
    let path_a = ide_core::ipc_path::to_ipc(&root.join("a.txt"));
    let path_b = ide_core::ipc_path::to_ipc(&root.join("b.txt"));
    let inv = || invocation("main", &root, Some(editor(&root, "a.txt", "ed-init")));
    run(&host, inv(), "subscribe-focus").unwrap();
    run(&host, inv(), "subscribe-mode").unwrap();
    assert!(host.wait_events(Duration::from_secs(10)));
    let _ = drain(&host, inv());

    // Two metadata events in one batch keep their own host truth, not the batch-final state.
    host.post_window_events(
        "main",
        vec![
            WorkbenchEvent::InputModeChanged(InputMode {
                path: path_a.clone(),
                mode: "normal".into(),
                sub: None,
                surface: Some(SurfaceId {
                    path: path_a.clone(),
                    editor_id: Some("ed-a".into()),
                    window_id: None,
                    view_id: None,
                }),
                ..Default::default()
            }),
            WorkbenchEvent::InputModeChanged(InputMode {
                path: path_a.clone(),
                mode: "insert".into(),
                sub: None,
                surface: Some(SurfaceId {
                    path: path_a.clone(),
                    editor_id: Some("ed-b".into()),
                    window_id: None,
                    view_id: None,
                }),
                ..Default::default()
            }),
        ],
        Some(ide_host::plugins::PluginEditor {
            path: path_a.clone(),
            language: "text".into(),
            selections: vec![],
            visible_lines: None,
            editor_id: Some("ed-b".into()),
        }),
    );
    assert!(host.wait_events(Duration::from_secs(10)));
    let events = drain(&host, inv());
    let modes: Vec<&serde_json::Value> =
        events.iter().filter(|(k, _)| k == "input-mode-changed").map(|(_, v)| v).collect();
    assert_eq!(modes.len(), 2, "{events:?}");
    assert_eq!(modes[0]["mode"], "normal");
    assert_eq!(modes[0]["surface"]["editor_id"], "ed-a");
    assert_eq!(modes[0]["focus_epoch"], 2, "initial snapshot was focus epoch 1");
    assert_eq!(modes[1]["mode"], "insert");
    assert_eq!(modes[1]["surface"]["editor_id"], "ed-b");
    assert_eq!(modes[1]["focus_epoch"], 3);
    assert!(modes[1]["seq"].as_u64().unwrap() > modes[0]["seq"].as_u64().unwrap());
    let context: serde_json::Value = serde_json::from_str(&run(&host, inv(), "context").unwrap().unwrap()).unwrap();
    assert_eq!(context["surface"]["editor_id"], "ed-b");
    assert_eq!(context["focus_epoch"], 3);

    // An active editor snapshot on another path must never lend its editor_id to this event.
    host.post_window_events(
        "main",
        vec![WorkbenchEvent::InputModeChanged(InputMode {
            path: path_a.clone(),
            mode: "normal".into(),
            sub: None,
            ..Default::default()
        })],
        Some(ide_host::plugins::PluginEditor {
            path: path_b,
            language: "text".into(),
            selections: vec![],
            visible_lines: None,
            editor_id: Some("ed-other".into()),
        }),
    );
    assert!(host.wait_events(Duration::from_secs(10)));
    let events = drain(&host, inv());
    let mode = &events.iter().find(|(k, _)| k == "input-mode-changed").expect("input mode event").1;
    assert_eq!(mode["surface"]["path"], path_a);
    assert_eq!(mode["surface"]["window_id"], "main");
    assert!(
        mode["surface"].get("editor_id").is_none_or(|v| v.is_null()),
        "mismatched path must not inherit active editor_id: {mode}"
    );
}
