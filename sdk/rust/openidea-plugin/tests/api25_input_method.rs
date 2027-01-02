use openidea_plugin::{Error, EventKind, InputMethodChangedEvent, host, mock::MockHost};

#[test]
fn input_method_changed_requires_events_input_and_describes_its_payload() {
    let mock = MockHost::install().with_capabilities(&[]);
    assert!(matches!(
        host::subscribe(EventKind::InputMethodChanged),
        Err(Error::Denied(c)) if c == "events.input"
    ));

    let _mock = mock.with_capabilities(&["events.input"]);
    host::subscribe(EventKind::InputMethodChanged).unwrap();
    assert_eq!(EventKind::InputMethodChanged.name(), "input-method-changed");

    let event = InputMethodChangedEvent { language: "CN".into(), hkl: "08040804".into(), ime_open: true };
    let json = serde_json::to_string(&event).unwrap();
    assert_eq!(json, r#"{"language":"CN","hkl":"08040804","imeOpen":true}"#);
    assert_eq!(serde_json::from_str::<InputMethodChangedEvent>(&json).unwrap(), event);
}

#[test]
fn a_snapshot_is_read_only_optional_and_does_not_require_a_subscription() {
    let mock = MockHost::install().with_capabilities(&["events"]);
    assert!(matches!(host::current_input_method(), Err(Error::Denied(cap)) if cap == "events.input"));
    let mock = mock.with_capabilities(&["events.input"]);
    assert_eq!(host::current_input_method().unwrap(), None);
    let observed = openidea_plugin::InputMethodSnapshot {
        source_id: "com.apple.keylayout.ABC".into(),
        language: Some("en".into()),
        ime_open: None,
    };
    mock.set_input_method(Some(observed.clone()));
    assert_eq!(host::current_input_method().unwrap(), Some(observed));
}
