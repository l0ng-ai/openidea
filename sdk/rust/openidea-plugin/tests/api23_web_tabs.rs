//! API 1.23 `views.open-web-tab`, `update-web-tab`, `close-web-tab`, `post-tab-message`
//! and `ViewEvent` web-tab event decoders against `MockHost`.
use openidea_plugin::mock::MockHost;
use openidea_plugin::views::{TabBadge, TabMessage, TabPlacement, TabVisibility, ViewEvent, WebTab, WebTabPatch};
use openidea_plugin::{Error, host};

#[test]
fn mock_host_records_web_tab_lifecycle_and_patches() {
    let host = MockHost::install();

    let mut ch = WebTab::new("conversation", "ch:C123", "#backend-alerts");
    ch.icon = Some("hash".into());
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
            params: Some(r#"{"muted":true}"#.into()),
            badge: Some(TabBadge::None),
            badge_tooltip: Some(String::new()),
        },
    )
    .unwrap();

    let updated = host.web_tabs().get(&("conversation".into(), "ch:C123".into())).cloned().unwrap();
    assert_eq!(updated.title, "#backend-alerts (muted)");
    assert_eq!(updated.icon, None);
    assert_eq!(updated.params.as_deref(), Some(r#"{"muted":true}"#));
    assert_eq!(updated.badge, Some(TabBadge::None));
    assert_eq!(updated.badge_tooltip, None);
    assert_eq!(host.web_tab_updates().len(), 1);

    host::post_tab_message("conversation", "ch:C123", r#"{"type":"messages"}"#).unwrap();
    assert_eq!(host.tab_messages(), vec![("conversation".into(), "ch:C123".into(), r#"{"type":"messages"}"#.into())]);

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
