use openidea_plugin::{Error, host, mock::MockHost};

#[test]
fn project_view_helpers_require_project_read_and_preserve_window_options() {
    {
        let _mock = MockHost::install().with_capabilities(&[]);
        assert_eq!(host::refresh_project_view("grouped", None), Err(Error::Denied("project.read".into())));
        assert_eq!(host::select_in_project_view("project", "main.go", None), Err(Error::Denied("project.read".into())));
    }
    let mock = MockHost::install().with_capabilities(&["project.read"]);
    host::refresh_project_view("grouped", Some("src")).unwrap();
    host::select_in_project_view("grouped", "src/main.go", None).unwrap();
    host::select_in_project_view("project", "src/main.go", Some(false)).unwrap();
    assert_eq!(mock.project_view_refreshes(), [("grouped".into(), Some("src".into()))]);
    assert_eq!(
        mock.project_view_selections(),
        [("grouped".into(), "src/main.go".into(), true), ("project".into(), "src/main.go".into(), false),]
    );
}
