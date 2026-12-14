//! API 1.23 `views.open-web-tab`, `update-web-tab`, `close-web-tab`, `post-tab-message`
//! and `ViewEvent` web-tab event decoders against `MockHost`.
use openidea_plugin::mock::MockHost;
use openidea_plugin::views::{TabBadge, TabMessage, TabPlacement, TabVisibility, ViewEvent, WebTab, WebTabPatch};
use openidea_plugin::{Error, host};

const VALID_PNG: &str = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
const VALID_GIF: &str = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
const VALID_WEBP: &str = "data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=";
const VALID_JPEG: &str = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBD/wAALCAABAAEBAREA/8QAFAAAAQAAAAAAAAAAAAAAAAAAAP/EABQQAAEAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8Af//Z";

#[test]
fn mock_host_records_web_tab_lifecycle_and_patches() {
    let host = MockHost::install();

    let mut ch = WebTab::new("conversation", "ch:C123", "#backend-alerts");
    ch.icon = Some("web/icons/brand.svg".into());
    ch.icon_data = Some(VALID_PNG.into());
    ch.params = Some(r#"{"kind":"channel","id":"C123"}"#.into());
    ch.badge = Some(TabBadge::Accent);
    ch.badge_tooltip = Some("3 mentions".into());
    ch.focus = false;
    ch.placement = TabPlacement::SplitRight;
    host::open_web_tab(&ch).unwrap();

    assert_eq!(host.web_tabs().get(&("conversation".into(), "ch:C123".into())), Some(&ch));

    host::update_web_tab(
        "conversation",
        "ch:C123",
        &WebTabPatch {
            title: Some("#backend-alerts (muted)".into()),
            icon: Some(String::new()),
            icon_data: Some(String::new()),
            params: Some(r#"{"muted":true}"#.into()),
            badge: Some(TabBadge::None),
            badge_tooltip: Some(String::new()),
        },
    )
    .unwrap();

    let updated = host.web_tabs().get(&("conversation".into(), "ch:C123".into())).cloned().unwrap();
    assert_eq!(updated.title, "#backend-alerts (muted)");
    assert_eq!(updated.icon, None);
    assert_eq!(updated.icon_data, None);
    assert_eq!(updated.params.as_deref(), Some(r#"{"muted":true}"#));
    assert_eq!(updated.badge, Some(TabBadge::None));
    assert_eq!(updated.badge_tooltip, None);
    assert_eq!(host.web_tab_updates().len(), 1);

    // Updating icon_data to GIF / WebP / JPEG works cleanly.
    for raster in [VALID_GIF, VALID_WEBP, VALID_JPEG] {
        host::update_web_tab(
            "conversation",
            "ch:C123",
            &WebTabPatch { icon_data: Some(raster.into()), ..Default::default() },
        )
        .unwrap();
        assert_eq!(
            host.web_tabs().get(&("conversation".into(), "ch:C123".into())).and_then(|t| t.icon_data.as_deref()),
            Some(raster)
        );
    }

    host::post_tab_message("conversation", "ch:C123", r#"{"type":"messages"}"#).unwrap();
    assert_eq!(host.tab_messages(), vec![("conversation".into(), "ch:C123".into(), r#"{"type":"messages"}"#.into())]);

    // API 1.24 `set_web_tab_badge`: pill count, 99+ cap, dot fallback, "0" / None clear.
    host::set_web_tab_badge("conversation", "ch:C123", TabBadge::Accent, Some("3"), Some("3 unread")).unwrap();
    assert_eq!(
        host.web_tab_badge_texts().get(&("conversation".into(), "ch:C123".into())).map(String::as_str),
        Some("3")
    );
    assert_eq!(
        host.web_tabs().get(&("conversation".into(), "ch:C123".into())).and_then(|t| t.badge),
        Some(TabBadge::Accent)
    );
    host::set_web_tab_badge("conversation", "ch:C123", TabBadge::Danger, Some("150"), Some("150 mentions")).unwrap();
    assert_eq!(
        host.web_tab_badge_texts().get(&("conversation".into(), "ch:C123".into())).map(String::as_str),
        Some("99+")
    );
    host::set_web_tab_badge("conversation", "ch:C123", TabBadge::Accent, None, Some("Unread")).unwrap();
    assert!(!host.web_tab_badge_texts().contains_key(&("conversation".into(), "ch:C123".into())));
    assert_eq!(
        host.web_tabs().get(&("conversation".into(), "ch:C123".into())).and_then(|t| t.badge),
        Some(TabBadge::Accent)
    );
    host::set_web_tab_badge("conversation", "ch:C123", TabBadge::Accent, Some("0"), None).unwrap();
    assert_eq!(
        host.web_tabs().get(&("conversation".into(), "ch:C123".into())).and_then(|t| t.badge),
        Some(TabBadge::None)
    );

    host::close_web_tab("conversation", "ch:C123").unwrap();
    assert!(host.web_tabs().is_empty());
    assert_eq!(host.closed_web_tabs(), vec![("conversation".into(), "ch:C123".into())]);
}

#[test]
fn mock_host_rejects_invalid_web_tab_arguments() {
    let _host = MockHost::install();

    assert!(matches!(host::open_web_tab(&WebTab::new("", "k", "t")), Err(Error::Invalid(_))));
    assert!(matches!(host::open_web_tab(&WebTab::new("conv", "", "t")), Err(Error::Invalid(_))));
    assert!(matches!(host::open_web_tab(&WebTab::new("conv", "k\nb", "t")), Err(Error::Invalid(_))));
    assert!(matches!(host::open_web_tab(&WebTab::new("conv", "k", " ")), Err(Error::Invalid(_))));
    assert!(matches!(host::close_web_tab("conv", ""), Err(Error::Invalid(_))));
    assert!(matches!(host::post_tab_message("conv", "", "hi"), Err(Error::Invalid(_))));
    assert!(matches!(
        host::update_web_tab("conv", "k", &WebTabPatch { title: Some("bad\ntitle".into()), ..Default::default() }),
        Err(Error::Invalid(_))
    ));
    assert!(matches!(
        host::set_web_tab_badge("conv", "k", TabBadge::Accent, Some("12345"), None),
        Err(Error::Invalid(_))
    ));
    assert!(matches!(
        host::set_web_tab_badge("conv", "k", TabBadge::Accent, Some("a\nb"), None),
        Err(Error::Invalid(_))
    ));

    // Unsafe paths, non-SVG paths, and URLs are rejected on `icon`.
    for bad_icon in ["", "../evil.svg", "/etc/a.svg", "icons/a.png", "https://example.com/a.svg", VALID_PNG] {
        let mut tab = WebTab::new("conv", "k", "t");
        tab.icon = Some(bad_icon.into());
        assert!(matches!(host::open_web_tab(&tab), Err(Error::Invalid(_))), "icon: {bad_icon}");
    }

    // Mislabeled MIME types, SVG, URLs, paths, bad base64 and empty strings on open are rejected (the host also
    // decodes the image; the mock only checks its shape and signature).
    let mislabeled = VALID_JPEG.replacen("image/jpeg", "image/png", 1);
    for bad_data in [
        "",
        &mislabeled,
        "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
        "https://example.com/a.png",
        "icons/a.png",
        "data:image/png;base64,not base64!",
    ] {
        let mut tab = WebTab::new("conv", "k", "t");
        tab.icon_data = Some(bad_data.into());
        assert!(matches!(host::open_web_tab(&tab), Err(Error::Invalid(_))), "icon_data: {bad_data}");
    }
}

#[test]
fn view_event_decodes_web_tab_events_losslessly() {
    let msg = ViewEvent::from_tab_message("th:C1:1700.1", "line1\n\"quoted\" 🚀");
    assert_eq!(msg.tab_message(), Some(TabMessage { key: "th:C1:1700.1".into(), text: "line1\n\"quoted\" 🚀".into() }));
    assert_eq!(msg.tab_visibility(), None);
    assert_eq!(msg.tab_closed(), None);

    let vis = ViewEvent::from_tab_visibility("dm:D9", false);
    assert_eq!(vis.tab_visibility(), Some(TabVisibility { key: "dm:D9".into(), visible: false }));
    assert_eq!(vis.tab_message(), None);

    let closed = ViewEvent::from_tab_closed("ch:C1");
    assert_eq!(closed.tab_closed().as_deref(), Some("ch:C1"));
    assert_eq!(closed.tab_visibility(), None);

    // Malformed / unrelated extension events return None.
    assert_eq!(ViewEvent::Other { kind: "tab-message".into(), data: "{bad".into() }.tab_message(), None);
    assert_eq!(ViewEvent::Message("hi".into()).tab_message(), None);
}
