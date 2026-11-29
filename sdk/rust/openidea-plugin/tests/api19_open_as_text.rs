use openidea_plugin::{Error, host, mock::MockHost};

/// A custom editor's "view source" opens its file in the text editor, under `open`'s rules.
#[test]
fn a_project_file_opens_as_text() {
    let mock = MockHost::install().with_capabilities(&[]);
    mock.add_file("diagram.bpmn", "<definitions/>");
    assert!(matches!(host::open_editor_as_text("diagram.bpmn", None), Err(Error::Denied(c)) if c == "project.read"));
    let mock = mock.with_capabilities(&["project.read"]);
    host::open_editor_as_text("diagram.bpmn", None).unwrap();
    assert!(host::open_editor_as_text("../outside", None).is_err());
    assert_eq!(mock.opened_as_text(), ["diagram.bpmn"]);
}
