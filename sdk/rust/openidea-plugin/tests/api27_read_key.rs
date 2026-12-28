//! API 1.27: `ui.read-key` waits for the next key pressed in the focused editor
//! and returns its DOM `KeyboardEvent.key`, or `none` when the editor loses
//! focus or the prompt is dismissed.

use openidea_plugin::host;
use openidea_plugin::mock::MockHost;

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
