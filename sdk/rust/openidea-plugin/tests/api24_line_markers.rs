use openidea_plugin::{host, mock::MockHost};

#[test]
fn refreshes_a_file_or_the_invoking_project_without_reading_it() {
    let mock = MockHost::install().with_capabilities(&[]);
    mock.set_project_root(Some("/repo"));
    let project = host::invoking_project().unwrap();
    project.refresh_line_markers(Some("src/main.rs")).unwrap();
    project.refresh_line_markers(None).unwrap();
    assert_eq!(mock.line_marker_refreshes(), [("/repo".into(), Some("src/main.rs".into())), ("/repo".into(), None)]);
}
