//! API 1.22: `ui.show-popup` shows a native anchored list whose rows run the
//! plugin's own declared commands. Host-side validation fails the call; showing
//! an emitted popup is best effort (the host/frontend show nothing without a
//! focused editor or for an out-of-range line).

use openidea_plugin::mock::{MockHost, Popup};
use openidea_plugin::{Error, PopupItem, host};

#[test]
fn show_popup_is_recorded_with_its_items() {
    let mock = MockHost::install();
    mock.set_declared_commands(&["open", "copy"]);
    let items = vec![
        PopupItem::new("Open", "open").detail("in a new tab"),
        PopupItem::new("Copy path", "copy").argument("/p/a.txt"),
    ];
    host::show_popup("Actions", 3, &items).unwrap();
    assert_eq!(mock.popups(), vec![Popup { title: "Actions".into(), line: 3, items }]);
}

#[test]
fn show_popup_is_best_effort_past_validation() {
    let mock = MockHost::install();
    mock.set_declared_commands(&["run"]);
    // A valid invoking window with an out-of-range line still emits the popup
    // and returns Ok: whether a row is shown is decided by the frontend.
    assert!(matches!(host::show_popup("t", u32::MAX, &[PopupItem::new("x", "run")]), Ok(())));
    assert_eq!(mock.popups().len(), 1);
}

#[test]
fn show_popup_validates_items() {
    let mock = MockHost::install();
    mock.set_declared_commands(&["run"]);

    assert!(matches!(host::show_popup("t", 0, &[]), Ok(())));
    assert!(matches!(host::show_popup("t", 0, &[PopupItem::new("x", "undeclared")]), Err(Error::Invalid(_))));
    assert!(matches!(host::show_popup("t", 0, &[PopupItem::new("", "run")]), Err(Error::Invalid(_))));
    let long = "a".repeat(257);
    assert!(matches!(host::show_popup("t", 0, &[PopupItem::new(long, "run")]), Err(Error::Invalid(_))));
    let long_detail = "a".repeat(257);
    assert!(matches!(
        host::show_popup("t", 0, &[PopupItem::new("x", "run").detail(long_detail)]),
        Err(Error::Invalid(_))
    ));
    let long_arg = "a".repeat((64 << 10) + 1);
    assert!(matches!(
        host::show_popup("t", 0, &[PopupItem::new("x", "run").argument(long_arg)]),
        Err(Error::Invalid(_))
    ));
    let too_many: Vec<_> = (0..101).map(|i| PopupItem::new(format!("{i}"), "run")).collect();
    assert!(matches!(host::show_popup("t", 0, &too_many), Err(Error::Invalid(_))));
    assert_eq!(mock.popups().len(), 1, "only the empty popup was emitted");
}

#[test]
fn show_popup_is_denied_unattended() {
    let mock = MockHost::install();
    mock.set_declared_commands(&["run"]);
    mock.set_unattended(true);
    assert!(matches!(host::show_popup("t", 0, &[PopupItem::new("x", "run")]), Err(Error::Denied(_))));
    assert!(mock.popups().is_empty());
}
