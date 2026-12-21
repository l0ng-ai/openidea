use openidea_plugin::{Error, host, mock::MockHost};
use std::collections::BTreeMap;

#[test]
fn set_view_badge_validates_normalizes_and_clears() {
    let mock = MockHost::install();
    assert!(mock.view_badges().is_empty());

    // No capability required.
    host::set_view_badge("findings", Some("12")).unwrap();
    host::set_view_badge("alerts", Some("!")).unwrap();
    assert_eq!(mock.view_badges(), BTreeMap::from([("alerts".into(), "!".into()), ("findings".into(), "12".into())]));

    // Numeric strings above 99 normalize to "99+".
    host::set_view_badge("findings", Some("100")).unwrap();
    assert_eq!(mock.view_badges().get("findings").map(String::as_str), Some("99+"));
    host::set_view_badge("findings", Some("9999")).unwrap();
    assert_eq!(mock.view_badges().get("findings").map(String::as_str), Some("99+"));

    // Short text up to 4 characters is kept.
    host::set_view_badge("findings", Some("BETA")).unwrap();
    assert_eq!(mock.view_badges().get("findings").map(String::as_str), Some("BETA"));

    // Longer than 4 characters or control characters fail with Invalid and keep the prior badge.
    assert!(matches!(host::set_view_badge("findings", Some("hello")), Err(Error::Invalid(_))));
    assert!(matches!(host::set_view_badge("findings", Some("12345")), Err(Error::Invalid(_))));
    assert!(matches!(host::set_view_badge("findings", Some("a\nb")), Err(Error::Invalid(_))));
    assert_eq!(mock.view_badges().get("findings").map(String::as_str), Some("BETA"));

    // "0", "", and None all clear the badge.
    host::set_view_badge("findings", Some("0")).unwrap();
    assert!(!mock.view_badges().contains_key("findings"));

    host::set_view_badge("findings", Some("7")).unwrap();
    host::set_view_badge("findings", Some("")).unwrap();
    assert!(!mock.view_badges().contains_key("findings"));

    host::set_view_badge("findings", Some("3")).unwrap();
    host::set_view_badge("findings", None).unwrap();
    assert!(!mock.view_badges().contains_key("findings"));
    assert_eq!(mock.view_badges().get("alerts").map(String::as_str), Some("!"));
}
