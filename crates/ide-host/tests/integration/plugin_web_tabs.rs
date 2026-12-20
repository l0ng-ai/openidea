//! API 1.23 `[[contributes.webTabs]]` and `views.{open,update,close}-web-tab` /
//! `views.post-tab-message` end-to-end tests against a real Wasm component.
use ide_core::error::ErrorKind;
use ide_host::plugins::{Consent, PluginEvent, PluginHost, remote_host};
use ide_plugin::{Invocation, Limits, TabBadge, TabPlacement, ViewEvent};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};

type WindowEvent = (Option<String>, PluginEvent);

const ID: &str = "test.web-tabs";

fn fixture() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/web-tabs")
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

const VALID_1X1_PNG: &str = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";

#[test]
fn web_tabs_open_update_message_events_close_and_serve_page() {
    let tmp = tempfile::tempdir().unwrap();
    let (host, events) = new_host(&tmp.path().join("plugins"));
    host.install_from_dir(&fixture(), &Consent::default()).unwrap();

    // 1. Package page is served through the standard web_page / web_file pipeline.
    let page = host.web_page(ID, "conversation").unwrap();
    assert!(page.path.ends_with("/web/chat.html"), "{}", page.path);
    let rest = page.path.strip_prefix(&format!("{ID}/")).unwrap();
    let file = host.web_file(ID, rest).unwrap();
    assert_eq!(file.mime, "text/html; charset=utf-8");
    assert!(String::from_utf8_lossy(&file.bytes).contains("Conversation Tab"));

    // 2. Opening a keyed web tab emits OpenWebTab scoped to the invoking window.
    events.lock().unwrap().clear();
    host.run_command(ID, "open", Some("ch:C123=#backend"), win("main")).unwrap();
    let opened = events.lock().unwrap().iter().find_map(|(w, e)| match e {
        PluginEvent::OpenWebTab { plugin_id, tab, icon_svg } if w.as_deref() == Some("main") && plugin_id == ID => {
            Some((tab.clone(), icon_svg.clone()))
        }
        _ => None,
    });
    let (opened, opened_svg) = opened.expect("OpenWebTab emitted");
    assert_eq!(opened.tab_id, "conversation");
    assert_eq!(opened.key, "ch:C123");
    assert_eq!(opened.title, "#backend");
    assert_eq!(opened.icon.as_deref(), Some("comment"));
    assert_eq!(opened.icon_data, None);
    assert_eq!(opened_svg, None);
    assert_eq!(opened.badge, Some(TabBadge::Accent));
    assert_eq!(opened.badge_tooltip.as_deref(), Some("2 mentions"));
    assert!(opened.focus);
    assert_eq!(opened.placement, TabPlacement::Active);

    // 2b. Opening with a package `.svg` path resolves and sanitizes the SVG on the host.
    events.lock().unwrap().clear();
    host.run_command(ID, "open-icon", Some("ch:brand|#brand|web/icons/brand.svg"), win("main")).unwrap();
    let (svg_tab, svg_markup) = events
        .lock()
        .unwrap()
        .iter()
        .find_map(|(w, e)| match e {
            PluginEvent::OpenWebTab { plugin_id, tab, icon_svg } if w.as_deref() == Some("main") && plugin_id == ID => {
                Some((tab.clone(), icon_svg.clone()))
            }
            _ => None,
        })
        .expect("package SVG OpenWebTab emitted");
    assert_eq!(svg_tab.icon.as_deref(), Some("web/icons/brand.svg"));
    assert_eq!(svg_tab.icon_data, None);
    assert!(svg_markup.as_deref().is_some_and(|s| s.starts_with("<svg") && s.contains("#4A154B")));

    // 2c. Opening with a valid leading raster `icon_data` passes binary validation and emits both fields.
    events.lock().unwrap().clear();
    host.run_command(ID, "open-raster", Some("dm:alex|@alex"), win("main")).unwrap();
    let (raster_tab, raster_svg) = events
        .lock()
        .unwrap()
        .iter()
        .find_map(|(w, e)| match e {
            PluginEvent::OpenWebTab { plugin_id, tab, icon_svg } if w.as_deref() == Some("main") && plugin_id == ID => {
                Some((tab.clone(), icon_svg.clone()))
            }
            _ => None,
        })
        .expect("raster OpenWebTab emitted");
    assert_eq!(raster_tab.title, "@alex");
    assert_eq!(raster_tab.icon.as_deref(), Some("web/icons/brand.svg"));
    assert_eq!(raster_tab.icon_data.as_deref(), Some(VALID_1X1_PNG));
    assert!(raster_svg.as_deref().is_some_and(|s| s.starts_with("<svg")));

    // 3. Split placement + preview (`focus = false`) works as requested.
    events.lock().unwrap().clear();
    host.run_command(ID, "open-split", Some("th:C123:1700.1=Thread: NPE"), win("main")).unwrap();
    let split = events.lock().unwrap().iter().find_map(|(w, e)| match e {
        PluginEvent::OpenWebTab { tab, .. } if w.as_deref() == Some("main") => Some(tab.clone()),
        _ => None,
    });
    let split = split.expect("split OpenWebTab emitted");
    assert!(!split.focus);
    assert_eq!(split.placement, TabPlacement::SplitRight);

    // 3b. SplitLeft and BesideRight placements round-trip cleanly through WIT to host events.
    events.lock().unwrap().clear();
    host.run_command(ID, "open-split-left", Some("ch:left=#left"), win("main")).unwrap();
    let split_left = events.lock().unwrap().iter().find_map(|(w, e)| match e {
        PluginEvent::OpenWebTab { tab, .. } if w.as_deref() == Some("main") => Some(tab.clone()),
        _ => None,
    });
    let split_left = split_left.expect("split-left OpenWebTab emitted");
    assert!(split_left.focus);
    assert_eq!(split_left.placement, TabPlacement::SplitLeft);

    events.lock().unwrap().clear();
    host.run_command(ID, "open-beside-right", Some("th:C123:1700.2=Thread Beside"), win("main")).unwrap();
    let beside_right = events.lock().unwrap().iter().find_map(|(w, e)| match e {
        PluginEvent::OpenWebTab { tab, .. } if w.as_deref() == Some("main") => Some(tab.clone()),
        _ => None,
    });
    let beside_right = beside_right.expect("beside-right OpenWebTab emitted");
    assert!(!beside_right.focus);
    assert_eq!(beside_right.placement, TabPlacement::BesideRight);

    // 4. Updating a tab works both inside a window and from a windowless background call.
    events.lock().unwrap().clear();
    host.run_command(ID, "update", Some("ch:C123=#backend (read)"), Invocation::default()).unwrap();
    let updated = events.lock().unwrap().iter().find_map(|(w, e)| match e {
        PluginEvent::UpdateWebTab { plugin_id, tab_id, key, patch, icon_svg }
            if w.is_none() && plugin_id == ID && tab_id == "conversation" && key == "ch:C123" =>
        {
            Some((patch.clone(), icon_svg.clone()))
        }
        _ => None,
    });
    let (updated, updated_svg) = updated.expect("broadcast UpdateWebTab emitted");
    assert_eq!(updated.title.as_deref(), Some("#backend (read)"));
    assert_eq!(updated.badge, Some(TabBadge::None));
    assert_eq!(updated.badge_tooltip.as_deref(), Some(""));
    assert_eq!(updated_svg, None);

    // 4b. Updating `icon` to a package SVG and `icon_data` to a raster PNG, then clearing both with "".
    events.lock().unwrap().clear();
    host.run_command(ID, "update-icon", Some("ch:C123|web/icons/brand.svg|PNG"), win("main")).unwrap();
    let (icon_patch, icon_patch_svg) = events
        .lock()
        .unwrap()
        .iter()
        .find_map(|(w, e)| match e {
            PluginEvent::UpdateWebTab { plugin_id, key, patch, icon_svg, .. }
                if w.as_deref() == Some("main") && plugin_id == ID && key == "ch:C123" =>
            {
                Some((patch.clone(), icon_svg.clone()))
            }
            _ => None,
        })
        .expect("icon UpdateWebTab emitted");
    assert_eq!(icon_patch.icon.as_deref(), Some("web/icons/brand.svg"));
    assert_eq!(icon_patch.icon_data.as_deref(), Some(VALID_1X1_PNG));
    assert!(icon_patch_svg.as_deref().is_some_and(|s| s.starts_with("<svg")));

    events.lock().unwrap().clear();
    host.run_command(ID, "update-icon", Some("ch:C123||"), win("main")).unwrap();
    let (clear_patch, clear_svg) = events
        .lock()
        .unwrap()
        .iter()
        .find_map(|(w, e)| match e {
            PluginEvent::UpdateWebTab { plugin_id, key, patch, icon_svg, .. }
                if w.as_deref() == Some("main") && plugin_id == ID && key == "ch:C123" =>
            {
                Some((patch.clone(), icon_svg.clone()))
            }
            _ => None,
        })
        .expect("clear icon UpdateWebTab emitted");
    assert_eq!(clear_patch.icon.as_deref(), Some(""));
    assert_eq!(clear_patch.icon_data.as_deref(), Some(""));
    assert_eq!(clear_svg, None);

    // 4c. API 1.24 `views.set-web-tab-badge` sets numeric pill counts (capped at 99+), dot fallback, and clears.
    events.lock().unwrap().clear();
    host.run_command(ID, "set-badge", Some("ch:C123|accent|4|4 unread messages"), Invocation::default()).unwrap();
    let badge_patch = events
        .lock()
        .unwrap()
        .iter()
        .find_map(|(w, e)| match e {
            PluginEvent::UpdateWebTab { plugin_id, key, patch, .. }
                if w.is_none() && plugin_id == ID && key == "ch:C123" =>
            {
                Some(patch.clone())
            }
            _ => None,
        })
        .expect("set-badge UpdateWebTab emitted");
    assert_eq!(badge_patch.badge, Some(TabBadge::Accent));
    assert_eq!(badge_patch.badge_text.as_deref(), Some("4"));
    assert_eq!(badge_patch.badge_tooltip.as_deref(), Some("4 unread messages"));

    events.lock().unwrap().clear();
    host.run_command(ID, "set-badge", Some("ch:C123|accent|150|150 unread"), win("main")).unwrap();
    let capped_patch = events
        .lock()
        .unwrap()
        .iter()
        .find_map(|(w, e)| match e {
            PluginEvent::UpdateWebTab { plugin_id, key, patch, .. }
                if w.as_deref() == Some("main") && plugin_id == ID && key == "ch:C123" =>
            {
                Some(patch.clone())
            }
            _ => None,
        })
        .expect("capped set-badge UpdateWebTab emitted");
    assert_eq!(capped_patch.badge, Some(TabBadge::Accent));
    assert_eq!(capped_patch.badge_text.as_deref(), Some("99+"));

    // "0" clears the badge entirely; >4 chars is rejected with InvalidInput.
    events.lock().unwrap().clear();
    host.run_command(ID, "set-badge", Some("ch:C123|accent|0|-"), win("main")).unwrap();
    let zero_patch = events
        .lock()
        .unwrap()
        .iter()
        .find_map(|(_, e)| match e {
            PluginEvent::UpdateWebTab { plugin_id, key, patch, .. } if plugin_id == ID && key == "ch:C123" => {
                Some(patch.clone())
            }
            _ => None,
        })
        .expect("zero clear UpdateWebTab emitted");
    assert_eq!(zero_patch.badge, Some(TabBadge::None));
    assert_eq!(zero_patch.badge_text.as_deref(), Some(""));
    assert_eq!(zero_patch.badge_tooltip.as_deref(), Some(""));

    let bad_badge = host.run_command(ID, "set-badge", Some("ch:C123|accent|12345|-"), win("main")).unwrap_err();
    assert_eq!(bad_badge.kind, ErrorKind::InvalidInput);

    // 5. Per-tab messaging works in both directions (post_tab_message + TabMessage/TabVisibility/TabClosed).
    events.lock().unwrap().clear();
    host.run_command(ID, "post", Some("ch:C123=hello-tab"), win("main")).unwrap();
    assert!(events.lock().unwrap().iter().any(|(w, e)| {
        w.as_deref() == Some("main")
            && matches!(
                e,
                PluginEvent::WebTabMessage { plugin_id, tab_id, key, message }
                if plugin_id == ID && tab_id == "conversation" && key == "ch:C123" && message == "hello-tab"
            )
    }));

    events.lock().unwrap().clear();
    host.view_event(
        ID,
        "conversation",
        ViewEvent::TabMessage { key: "ch:C123".into(), text: "send-reply".into() },
        win("main"),
    )
    .unwrap();
    assert!(events.lock().unwrap().iter().any(|(w, e)| {
        w.as_deref() == Some("main")
            && matches!(
                e,
                PluginEvent::WebTabMessage { key, message, .. }
                if key == "ch:C123" && message == "echo:send-reply"
            )
    }));

    host.view_event(
        ID,
        "conversation",
        ViewEvent::TabVisibility { key: "ch:C123".into(), visible: false },
        win("main"),
    )
    .unwrap();
    host.view_event(ID, "conversation", ViewEvent::TabClosed { key: "ch:C123".into() }, win("main")).unwrap();

    let recorded = host.run_command(ID, "events", None, win("main")).unwrap().unwrap_or_default();
    assert_eq!(
        recorded,
        "conversation:msg:ch:C123:send-reply\nconversation:vis:ch:C123:false\nconversation:closed:ch:C123"
    );

    // 6. Close emits CloseWebTab scoped to the invoking window.
    events.lock().unwrap().clear();
    host.run_command(ID, "close", Some("th:C123:1700.1"), win("main")).unwrap();
    assert!(events.lock().unwrap().iter().any(|(w, e)| {
        w.as_deref() == Some("main")
            && matches!(
                e,
                PluginEvent::CloseWebTab { plugin_id, tab_id, key }
                if plugin_id == ID && tab_id == "conversation" && key == "th:C123:1700.1"
            )
    }));

    // 7. Error checks: undeclared tab_id, invalid key, windowless open/close, bad icon paths & raster payloads.
    assert_eq!(host.run_command(ID, "open-undeclared", None, win("main")).unwrap_err().kind, ErrorKind::NotFound);
    assert_eq!(
        host.run_command(ID, "open", Some("ch:1=#a"), Invocation::default()).unwrap_err().kind,
        ErrorKind::InvalidInput
    );
    assert_eq!(
        host.run_command(ID, "close", Some("ch:1"), Invocation::default()).unwrap_err().kind,
        ErrorKind::InvalidInput
    );
    assert_eq!(host.run_command(ID, "close", Some(""), win("main")).unwrap_err().kind, ErrorKind::InvalidInput);
    for bad_icon in
        ["web/icons/missing.svg", "../escape.svg", "/etc/passwd.svg", "web/icons/a.png", "https://a.test/x.svg"]
    {
        assert_eq!(
            host.run_command(ID, "open-icon", Some(&format!("ch:bad|#bad|{bad_icon}")), win("main")).unwrap_err().kind,
            ErrorKind::InvalidInput,
            "open-icon should reject {bad_icon}"
        );
    }
    for bad_raster in [
        "data:image/png;base64,iVBORw0KGgo=",
        "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
        "https://example.com/a.png",
        "web/icons/brand.svg",
        "data:image/gif;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
    ] {
        assert_eq!(
            host.run_command(ID, "open-raster", Some(&format!("dm:bad|@bad|{bad_raster}")), win("main"))
                .unwrap_err()
                .kind,
            ErrorKind::InvalidInput,
            "open-raster should reject {bad_raster}"
        );
    }
}

#[test]
fn web_tabs_reject_unsanitized_package_svg_icon() {
    let tmp = tempfile::tempdir().unwrap();
    let src = tmp.path().join("evil-svg");
    std::fs::create_dir_all(src.join("dist")).unwrap();
    std::fs::create_dir_all(src.join("web/icons")).unwrap();
    std::fs::copy(fixture().join("plugin.toml"), src.join("plugin.toml")).unwrap();
    std::fs::copy(fixture().join("dist/plugin.wasm"), src.join("dist/plugin.wasm")).unwrap();
    std::fs::copy(fixture().join("web/chat.html"), src.join("web/chat.html")).unwrap();
    std::fs::write(
        src.join("web/icons/evil.svg"),
        r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><script>alert(1)</script></svg>"#,
    )
    .unwrap();
    // 12,000 `"` chars inside a single-quoted `data-x` attribute is ~12 KiB on disk (< 64 KiB),
    // but escaping each `"` to `&quot;` expands the sanitized SVG past 64 KiB.
    std::fs::write(
        src.join("web/icons/expanded.svg"),
        format!(r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" data-x='{}'/>"#, "\"".repeat(12_000)),
    )
    .unwrap();
    let (host, _) = new_host(&tmp.path().join("plugins"));
    host.install_from_dir(&src, &Consent::default()).unwrap();
    let err = host.run_command(ID, "open-icon", Some("ch:evil|#evil|web/icons/evil.svg"), win("main")).unwrap_err();
    assert_eq!(err.kind, ErrorKind::InvalidInput);
    assert!(err.message.contains("<script>"), "{}", err.message);

    let err = host.run_command(ID, "open-icon", Some("ch:big|#big|web/icons/expanded.svg"), win("main")).unwrap_err();
    assert_eq!(err.kind, ErrorKind::InvalidInput);
    assert!(err.message.contains("64 KiB"), "{}", err.message);
    let err = host.run_command(ID, "update-icon", Some("ch:big|web/icons/expanded.svg|-"), win("main")).unwrap_err();
    assert_eq!(err.kind, ErrorKind::InvalidInput);
    assert!(err.message.contains("64 KiB"), "{}", err.message);
}

#[test]
fn web_tab_events_are_forwarded_for_remote_projects() {
    let tab = ide_plugin::WebTab {
        tab_id: "conversation".into(),
        key: "ch:C1".into(),
        title: "#general".into(),
        icon: Some("web/icons/brand.svg".into()),
        icon_data: Some(VALID_1X1_PNG.into()),
        params: None,
        badge: None,
        badge_tooltip: None,
        focus: true,
        placement: TabPlacement::Active,
    };
    let clean_svg =
        r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="5"/></svg>"#;
    assert!(remote_host::forwarded(&PluginEvent::OpenWebTab {
        plugin_id: ID.into(),
        tab: tab.clone(),
        icon_svg: Some(clean_svg.into()),
    }));
    // Remote SVG carrying stripped metadata (`<desc><style>...`) MUST be replaced with sanitized output.
    let sneaky_svg = "<svg><desc><style>html{display:none}</style></desc></svg>";
    let sanitized_open = remote_host::sanitize_forwarded(PluginEvent::OpenWebTab {
        plugin_id: ID.into(),
        tab: tab.clone(),
        icon_svg: Some(sneaky_svg.into()),
    })
    .expect("sneaky OpenWebTab sanitized");
    let PluginEvent::OpenWebTab { icon_svg: open_svg, .. } = sanitized_open else {
        panic!("expected OpenWebTab");
    };
    assert_eq!(open_svg.as_deref(), Some("<svg></svg>"));
    assert!(!open_svg.as_deref().unwrap().contains("<style>"));
    assert!(!open_svg.as_deref().unwrap().contains("<desc>"));

    let sanitized_update = remote_host::sanitize_forwarded(PluginEvent::UpdateWebTab {
        plugin_id: ID.into(),
        tab_id: "conversation".into(),
        key: "ch:C1".into(),
        patch: ide_plugin::WebTabPatch { icon: Some("web/icons/brand.svg".into()), ..Default::default() },
        icon_svg: Some(sneaky_svg.into()),
    })
    .expect("sneaky UpdateWebTab sanitized");
    let PluginEvent::UpdateWebTab { icon_svg: update_svg, .. } = sanitized_update else {
        panic!("expected UpdateWebTab");
    };
    assert_eq!(update_svg.as_deref(), Some("<svg></svg>"));

    // Expanding past 64 KiB during re-sanitization is refused.
    let expanding_svg = format!(r#"<svg data-x='{}'/>"#, "\"".repeat(12_000));
    assert!(
        remote_host::sanitize_forwarded(PluginEvent::OpenWebTab {
            plugin_id: ID.into(),
            tab: tab.clone(),
            icon_svg: Some(expanding_svg),
        })
        .is_none()
    );

    // Unsanitized SVG or mislabeled raster data from a remote server is refused.
    assert!(!remote_host::forwarded(&PluginEvent::OpenWebTab {
        plugin_id: ID.into(),
        tab: tab.clone(),
        icon_svg: Some("<svg><script>alert(1)</script></svg>".into()),
    }));
    assert!(!remote_host::forwarded(&PluginEvent::OpenWebTab {
        plugin_id: ID.into(),
        tab: ide_plugin::WebTab { icon_data: Some("data:image/png;base64,iVBORw0KGgo=".into()), ..tab.clone() },
        icon_svg: None,
    }));
    assert!(remote_host::forwarded(&PluginEvent::UpdateWebTab {
        plugin_id: ID.into(),
        tab_id: "conversation".into(),
        key: "ch:C1".into(),
        patch: ide_plugin::WebTabPatch::default(),
        icon_svg: None,
    }));
    assert!(!remote_host::forwarded(&PluginEvent::UpdateWebTab {
        plugin_id: ID.into(),
        tab_id: "conversation".into(),
        key: "ch:C1".into(),
        patch: ide_plugin::WebTabPatch { icon: Some("web/icons/brand.svg".into()), ..Default::default() },
        icon_svg: Some("<svg><script>alert(1)</script></svg>".into()),
    }));
    assert!(!remote_host::forwarded(&PluginEvent::UpdateWebTab {
        plugin_id: ID.into(),
        tab_id: "conversation".into(),
        key: "ch:C1".into(),
        patch: ide_plugin::WebTabPatch { badge_text: Some("12345".into()), ..Default::default() },
        icon_svg: None,
    }));
    assert!(remote_host::forwarded(&PluginEvent::UpdateWebTab {
        plugin_id: ID.into(),
        tab_id: "conversation".into(),
        key: "ch:C1".into(),
        patch: ide_plugin::WebTabPatch {
            badge: Some(TabBadge::Accent),
            badge_text: Some("3".into()),
            ..Default::default()
        },
        icon_svg: None,
    }));
    assert!(remote_host::forwarded(&PluginEvent::CloseWebTab {
        plugin_id: ID.into(),
        tab_id: "conversation".into(),
        key: "ch:C1".into(),
    }));
    assert!(remote_host::forwarded(&PluginEvent::WebTabMessage {
        plugin_id: ID.into(),
        tab_id: "conversation".into(),
        key: "ch:C1".into(),
        message: "hi".into(),
    }));
}

#[test]
fn web_tabs_calls_require_api_1_23() {
    let tmp = tempfile::tempdir().unwrap();
    let src = tmp.path().join("older");
    let copy_dir = |from: &Path, to: &Path| {
        std::fs::create_dir_all(to.join("dist")).unwrap();
        std::fs::create_dir_all(to.join("web")).unwrap();
        std::fs::copy(from.join("dist/plugin.wasm"), to.join("dist/plugin.wasm")).unwrap();
        std::fs::copy(from.join("web/chat.html"), to.join("web/chat.html")).unwrap();
    };
    copy_dir(&fixture(), &src);
    // Keep only the commands (not [[contributes.webTabs]]) on an API 1.22 manifest,
    // so install succeeds and calling views.open-web-tab hits the API 1.23 gate.
    std::fs::write(
        src.join("plugin.toml"),
        r#"id = "test.web-tabs-old"
name = "Old"
version = "0.1.0"
engines.openidea = "^1.22"
wasm = "dist/plugin.wasm"
activation = ["on-command:*"]

[[contributes.commands]]
id = "open"
title = "Open"
"#,
    )
    .unwrap();
    let (host, _) = new_host(&tmp.path().join("plugins"));
    host.install_from_dir(&src, &Consent::default()).unwrap();
    let err = host.run_command("test.web-tabs-old", "open", Some("ch:1=#a"), win("main")).unwrap_err();
    assert_eq!(err.kind, ErrorKind::InvalidInput);
    assert!(err.message.contains("1.23"), "{}", err.message);

    // An API 1.23 manifest allows webTabs but rejects API 1.24 `views.set-web-tab-badge`.
    let src23 = tmp.path().join("api23");
    copy_dir(&fixture(), &src23);
    std::fs::write(
        src23.join("plugin.toml"),
        r#"id = "test.web-tabs-23"
name = "API 1.23"
version = "0.1.0"
engines.openidea = "^1.23"
wasm = "dist/plugin.wasm"
activation = ["on-command:*"]

[[contributes.webTabs]]
id = "conversation"
title = "Conversation"
icon = "comment"
web = "web/chat.html"

[[contributes.commands]]
id = "set-badge"
title = "Set Badge"
"#,
    )
    .unwrap();
    host.install_from_dir(&src23, &Consent::default()).unwrap();
    let err24 = host.run_command("test.web-tabs-23", "set-badge", Some("ch:1|accent|3|-"), win("main")).unwrap_err();
    assert_eq!(err24.kind, ErrorKind::InvalidInput);
    assert!(err24.message.contains("1.24"), "{}", err24.message);
}
