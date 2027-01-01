//! API 1.28: `ui.read-key` waits for the next key pressed in the focused editor
//! and returns its DOM `KeyboardEvent.key`, or `none` when the editor loses
//! focus or the prompt is dismissed. It requires `events.input`.

use openidea_plugin::mock::MockHost;
use openidea_plugin::{Error, host};

#[test]
fn read_key_returns_the_pressed_key() {
    let mock = MockHost::install();
    mock.answer_next_prompt(Some(&["Escape"]));
    assert_eq!(host::read_key().unwrap().as_deref(), Some("Escape"));
    mock.answer_next_prompt(Some(&["Enter"]));
    assert_eq!(host::read_key().unwrap().as_deref(), Some("Enter"));
}

#[test]
fn read_key_returns_none_when_dismissed() {
    let mock = MockHost::install();
    mock.answer_next_prompt(None);
    assert_eq!(host::read_key().unwrap(), None);
}

#[test]
fn read_key_requires_events_input() {
    let mock = MockHost::install().with_capabilities(&[]);
    assert_eq!(host::read_key(), Err(Error::Denied("events.input".into())));
    mock.answer_next_prompt(None);
    assert_eq!(host::read_key(), Err(Error::Denied("events.input".into())));
}
