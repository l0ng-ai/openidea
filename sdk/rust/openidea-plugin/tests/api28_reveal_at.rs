//! API 1.28: `views.reveal-at` opens a declared `popup = true` dialog anchored to an editor range.
use openidea_plugin::mock::{MockHost, RevealViewAtCall};
use openidea_plugin::{Error, Position, Range, host};

#[test]
fn reveal_view_at_records_the_view_path_and_range() {
    let mock = MockHost::install();
    let range = Range::new(Position::new(4, 2), Position::new(4, 10));
    host::reveal_view_at("card", "C:/work/a.txt", range).unwrap();
    host::reveal_view_at("card", "/work/b.rs", range).unwrap();
    assert_eq!(
        mock.reveal_view_at_calls(),
        vec![
            RevealViewAtCall { view: "card".into(), path: "C:/work/a.txt".into(), range },
            RevealViewAtCall { view: "card".into(), path: "/work/b.rs".into(), range },
        ]
    );
}

#[test]
fn reveal_view_at_rejects_relative_and_control_paths() {
    let mock = MockHost::install();
    let range = Range::new(Position::new(0, 0), Position::new(0, 4));
    assert!(matches!(host::reveal_view_at("card", "relative.txt", range), Err(Error::Invalid(_))));
    assert!(matches!(host::reveal_view_at("card", "/work/a\nb.txt", range), Err(Error::Invalid(_))));
    assert!(mock.reveal_view_at_calls().is_empty());
}
