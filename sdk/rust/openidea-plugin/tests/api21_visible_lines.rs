use openidea_plugin::{Error, mock::MockHost};

#[test]
fn visible_lines_need_editor_read_and_follow_the_mock_viewport() {
    let mock = MockHost::install().with_capabilities(&[]);
    mock.open_editor("/project/a.txt", "text", "one\ntwo\nthree\n", &[]);
    let ctx = mock.invocation();
    let editor = ctx.editor().unwrap();
    assert!(matches!(editor.visible_lines(), Err(Error::Denied(c)) if c == "editor.read"));
    let mock = mock.with_capabilities(&["editor.read"]);
    assert_eq!(editor.visible_lines().unwrap(), None);
    mock.set_visible_lines(1, 2);
    assert_eq!(editor.visible_lines().unwrap(), Some((1, 2)));
}
