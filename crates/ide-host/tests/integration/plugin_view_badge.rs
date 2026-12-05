//! API 1.21 `views.set-badge`: declared views, per-window scoping, normalization,
//! invalid/undeclared rejection, render-time updates, lifecycle clearing, and API gating.
use ide_core::error::ErrorKind;
use ide_host::plugins::{Consent, PluginEvent, PluginHost, PluginViewBadge};
use ide_plugin::{Invocation, Limits};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};

type WindowEvent = (Option<String>, PluginEvent);

const ID: &str = "test.view-badge";

fn fixture() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/view-badge")
}

fn new_host(dir: &Path) -> (Arc<PluginHost>, Arc<Mutex<Vec<WindowEvent>>>) {
    let events: Arc<Mutex<Vec<WindowEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let sink_events = events.clone();
    let host = Arc::new(
        PluginHost::new(
            dir.to_path_buf(),
            Arc::new(move |w: Option<&str>, ev| {
                sink_events.lock().unwrap().push((w.map(str::to_owned), ev));
            }),
            Limits { timeout: Duration::from_secs(5), ..Default::default() },
        )
        .unwrap(),
    );
    (host, events)
}

fn win(client: &str) -> Invocation {
    Invocation { client: Some(client.into()), ..Default::default() }
}

#[test]
fn set_view_badge_validates_scopes_per_window_and_clears_on_lifecycle() {
    let tmp = tempfile::tempdir().unwrap();
    let (host, events) = new_host(&tmp.path().join("plugins"));
    host.install_from_dir(&fixture(), &Consent::default()).unwrap();

    // 1. Declared view succeeds with no capabilities; scoped to invoking window.
    host.run_command(ID, "set", Some("findings=12"), win("main")).unwrap();
    assert_eq!(
        host.view_badges_snapshot("main"),
        vec![PluginViewBadge { plugin_id: ID.into(), view: "findings".into(), badge: "12".into() }]
    );
    assert!(host.view_badges_snapshot("other").is_empty());
    assert!(events.lock().unwrap().iter().any(|(w, e)| {
        w.as_deref() == Some("main")
            && matches!(
                e,
                PluginEvent::ViewBadgeChanged { plugin_id, view, badge }
                if plugin_id == ID && view == "findings" && badge.as_deref() == Some("12")
            )
    }));

    // 2. Numeric > 99 normalizes to "99+", and another window stays isolated.
    host.run_command(ID, "set", Some("findings=150"), win("main")).unwrap();
    host.run_command(ID, "set", Some("findings=3"), win("other")).unwrap();
    assert_eq!(
        host.view_badges_snapshot("main"),
        vec![PluginViewBadge { plugin_id: ID.into(), view: "findings".into(), badge: "99+".into() }]
    );
    assert_eq!(
        host.view_badges_snapshot("other"),
        vec![PluginViewBadge { plugin_id: ID.into(), view: "findings".into(), badge: "3".into() }]
    );

    // 3. Invalid (> 4 chars or control chars) returns Invalid and leaves existing badge intact.
    let too_long = host.run_command(ID, "set", Some("findings=hello"), win("main")).unwrap_err();
    assert_eq!(too_long.kind, ErrorKind::InvalidInput);
    let too_long_num = host.run_command(ID, "set", Some("findings=12345"), win("main")).unwrap_err();
    assert_eq!(too_long_num.kind, ErrorKind::InvalidInput);
    let control = host.run_command(ID, "set", Some("findings=a\nb"), win("main")).unwrap_err();
    assert_eq!(control.kind, ErrorKind::InvalidInput);
    assert_eq!(host.view_badges_snapshot("main")[0].badge, "99+");

    // 4. Undeclared view returns NotFound.
    let undeclared = host.run_command(ID, "set-undeclared", None, win("main")).unwrap_err();
    assert_eq!(undeclared.kind, ErrorKind::NotFound);

    // 5. Calling outside an invoking window returns Invalid.
    let no_window = host.run_command(ID, "set", Some("findings=5"), Invocation::default()).unwrap_err();
    assert_eq!(no_window.kind, ErrorKind::InvalidInput);

    // 6. Clearing via "0", "", and None removes the badge and emits badge: None.
    events.lock().unwrap().clear();
    host.run_command(ID, "set", Some("findings=0"), win("main")).unwrap();
    assert!(host.view_badges_snapshot("main").is_empty());
    assert!(events.lock().unwrap().iter().any(|(w, e)| {
        w.as_deref() == Some("main")
            && matches!(
                e,
                PluginEvent::ViewBadgeChanged { plugin_id, view, badge: None }
                if plugin_id == ID && view == "findings"
            )
    }));

    host.run_command(ID, "set", Some("findings=!"), win("main")).unwrap();
    assert_eq!(host.view_badges_snapshot("main")[0].badge, "!");
    host.run_command(ID, "set", Some("findings="), win("main")).unwrap();
    assert!(host.view_badges_snapshot("main").is_empty());

    host.run_command(ID, "set", Some("findings=BETA"), win("main")).unwrap();
    assert_eq!(host.view_badges_snapshot("main")[0].badge, "BETA");
    host.run_command(ID, "set", Some("findings"), win("main")).unwrap();
    assert!(host.view_badges_snapshot("main").is_empty());

    // 7. Callable from Views::render too.
    host.render_view(ID, "errors", None, win("main")).unwrap();
    assert_eq!(
        host.view_badges_snapshot("main"),
        vec![PluginViewBadge { plugin_id: ID.into(), view: "errors".into(), badge: "4".into() }]
    );

    // 8. Reload clears badges in every window and emits ViewBadgeChanged { badge: None }.
    events.lock().unwrap().clear();
    host.reload(ID).unwrap();
    assert!(host.view_badges_snapshot("main").is_empty());
    assert!(host.view_badges_snapshot("other").is_empty());
    assert!(events.lock().unwrap().iter().any(|(w, e)| {
        w.as_deref() == Some("main")
            && matches!(e, PluginEvent::ViewBadgeChanged { plugin_id, view, badge: None } if plugin_id == ID && view == "errors")
    }));
    assert!(events.lock().unwrap().iter().any(|(w, e)| {
        w.as_deref() == Some("other")
            && matches!(e, PluginEvent::ViewBadgeChanged { plugin_id, view, badge: None } if plugin_id == ID && view == "findings")
    }));

    // 9. Disable clears badges.
    host.run_command(ID, "set", Some("findings=8"), win("main")).unwrap();
    assert_eq!(host.view_badges_snapshot("main").len(), 1);
    events.lock().unwrap().clear();
    host.set_enabled(ID, false).unwrap();
    assert!(host.view_badges_snapshot("main").is_empty());
    assert!(events.lock().unwrap().iter().any(|(w, e)| {
        w.as_deref() == Some("main")
            && matches!(e, PluginEvent::ViewBadgeChanged { plugin_id, view, badge: None } if plugin_id == ID && view == "findings")
    }));

    // 10. Closing a window drops only that window's badges; uninstall clears the rest.
    host.set_enabled(ID, true).unwrap();
    host.run_command(ID, "set", Some("findings=2"), win("main")).unwrap();
    host.run_command(ID, "set", Some("warnings=5"), win("other")).unwrap();
    host.forget_client("main");
    assert!(host.view_badges_snapshot("main").is_empty());
    assert_eq!(host.view_badges_snapshot("other").len(), 1);

    events.lock().unwrap().clear();
    host.uninstall(ID).unwrap();
    assert!(host.view_badges_snapshot("other").is_empty());
    assert!(events.lock().unwrap().iter().any(|(w, e)| {
        w.as_deref() == Some("other")
            && matches!(e, PluginEvent::ViewBadgeChanged { plugin_id, view, badge: None } if plugin_id == ID && view == "warnings")
    }));
}

#[test]
fn set_view_badge_requires_api_1_21() {
    let tmp = tempfile::tempdir().unwrap();
    let copy = tmp.path().join("old-plugin");
    std::fs::create_dir_all(copy.join("dist")).unwrap();
    let manifest = std::fs::read_to_string(fixture().join("plugin.toml"))
        .unwrap()
        .replace("engines.openidea = \"^1.21\"", "engines.openidea = \"^1.20\"");
    std::fs::write(copy.join("plugin.toml"), manifest).unwrap();
    std::fs::copy(fixture().join("dist/plugin.wasm"), copy.join("dist/plugin.wasm")).unwrap();

    let (host, _) = new_host(&tmp.path().join("plugins"));
    host.install_from_dir(&copy, &Consent::default()).unwrap();

    let err = host.run_command(ID, "set", Some("findings=1"), win("main")).unwrap_err();
    assert_eq!(err.kind, ErrorKind::InvalidInput);
    assert!(err.message.contains("1.21"), "unexpected error: {}", err.message);
}
