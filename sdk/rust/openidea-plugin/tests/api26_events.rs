use openidea_plugin::Error;
use openidea_plugin::{
    ActivationReason, Event, EventKind, FocusContextChangedEvent, InputMethodChangedEvent, SurfaceId, host,
    mock::MockHost,
};

#[test]
fn focus_context_changed_subscribes_under_events_and_decodes() {
    let _mock = MockHost::install().with_capabilities(&["events"]);
    host::subscribe(EventKind::FocusContextChanged).unwrap();
    assert_eq!(EventKind::FocusContextChanged.name(), "focus-context-changed");
    let payload = r#"{"seq":12,"focus_epoch":3,"context_epoch":"ctx-7","activation_reason":"activated","focused":true,"surface":{"path":"/p/a.txt","editor_id":"ed-1","window_id":"main","view_id":"view-2"}}"#;
    let event = Event::from_other("focus-context-changed".into(), payload.into());
    let Event::FocusContextChanged(context) = event else { panic!("expected focus context event") };
    assert_eq!(context.seq, 12);
    assert_eq!(context.focus_epoch, 3);
    assert_eq!(context.activation_reason, ActivationReason::Activated);
    assert!(context.focused);
    assert_eq!(context.surface.as_ref().unwrap().editor_id.as_deref(), Some("ed-1"));

    let empty = Event::from_other(
        "focus-context-changed".into(),
        r#"{"seq":1,"focus_epoch":1,"activation_reason":"idle","focused":false}"#.into(),
    );
    assert!(matches!(
        empty,
        Event::FocusContextChanged(FocusContextChangedEvent { focused: false, surface: None, .. })
    ));
    let malformed = Event::from_other("focus-context-changed".into(), "not json".into());
    assert!(matches!(malformed, Event::Other { kind, data } if kind == "focus-context-changed" && data == "not json"));

    let denied = MockHost::install().with_capabilities(&[]);
    assert_eq!(host::subscribe(EventKind::FocusContextChanged), Err(Error::Denied("events".into())));
    let _ = denied;
}

#[test]
fn input_method_payload_keeps_v1_fields_and_adds_snake_case_metadata() {
    let old =
        InputMethodChangedEvent { language: "CN".into(), hkl: "08040804".into(), ime_open: true, ..Default::default() };
    assert_eq!(serde_json::to_string(&old).unwrap(), r#"{"language":"CN","hkl":"08040804","imeOpen":true}"#);
    let extended = InputMethodChangedEvent {
        seq: Some(2),
        focus_epoch: Some(1),
        context_epoch: Some("ctx-1".into()),
        activation_reason: Some(ActivationReason::Activated),
        surface: Some(SurfaceId {
            path: "/p/a.txt".into(),
            editor_id: Some("ed-1".into()),
            window_id: Some("main".into()),
            view_id: None,
        }),
        ..old
    };
    let json = serde_json::to_string(&extended).unwrap();
    assert!(json.contains(r#""imeOpen":true"#));
    assert!(json.contains(r#""seq":2"#));
    assert!(json.contains(r#""focus_epoch":1"#));
    assert!(json.contains(r#""context_epoch":"ctx-1""#));
    assert!(json.contains(r#""activation_reason":"activated""#));
    assert!(json.contains(r#""editor_id":"ed-1""#));
    // Old payload still parses with omitted metadata.
    let parsed: InputMethodChangedEvent =
        serde_json::from_str(r#"{"language":"EN","hkl":"04090409","imeOpen":false}"#).unwrap();
    assert_eq!(parsed.seq, None);
}
