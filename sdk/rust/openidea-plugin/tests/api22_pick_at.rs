//! API 1.22: `ui.pick-at` shows `pick` as a native list anchored at a line of
//! `path` when that file's editor is visible, and falls back to the centred
//! `pick` elsewhere. It reuses `pick-item` and `pick`'s rules: the chosen key
//! is returned, waiting is outside the call's budget, and it is `invalid`
//! outside a window.

use openidea_plugin::mock::{MockHost, PickAtCall};
use openidea_plugin::{Error, PickItem, host};

fn items() -> Vec<PickItem> {
    vec![PickItem::new("open", "Open").description("in a new tab"), PickItem::new("copy", "Copy path")]
}

#[test]
fn pick_at_records_anchor_and_returns_chosen_key() {
    let mock = MockHost::install();
    mock.answer_next_prompt(Some(&["copy"]));
    assert_eq!(host::pick_at("Actions", "C:/work/a.txt", 3, &items()).unwrap(), Some("copy".into()));
    assert_eq!(
        mock.pick_at_calls(),
        vec![PickAtCall { title: "Actions".into(), path: "C:/work/a.txt".into(), line: 3, keys: vec!["copy".into()] }]
    );
}

#[test]
fn pick_at_returns_none_when_dismissed() {
    let mock = MockHost::install();
    mock.answer_next_prompt(None);
    assert_eq!(host::pick_at("t", "C:/work/a.txt", 0, &items()).unwrap(), None);
    assert_eq!(mock.pick_at_calls().len(), 1);
}

#[test]
fn pick_at_validates_path_and_items() {
    let mock = MockHost::install();
    // A relative path is invalid, like every UI path.
    assert!(matches!(host::pick_at("t", "relative.txt", 0, &items()), Err(Error::Invalid(_))));
    assert!(mock.pick_at_calls().is_empty());

    mock.answer_next_prompt(None);
    assert!(host::pick_at("t", "C:/work/a.txt", 0, &[]).is_ok(), "an empty list is allowed");
}

#[test]
fn pick_at_rejects_a_key_not_in_the_items() {
    let mock = MockHost::install();
    mock.answer_next_prompt(Some(&["unknown"]));
    assert!(matches!(host::pick_at("t", "C:/work/a.txt", 0, &items()), Err(Error::Invalid(_))));
}
