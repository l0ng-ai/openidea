use openidea_plugin::{host, mock::MockHost};

#[test]
fn refreshes_a_file_or_the_invoking_project_without_reading_it() {
    let mock = MockHost::install().with_capabilities(&[]);
    mock.set_project_root(Some("/repo"));
    let project = host::invoking_project().unwrap();
    project.refresh_inlay_hints(Some("app/module.yaml")).unwrap();
    project.refresh_inlay_hints(None).unwrap();
    assert_eq!(mock.inlay_hint_refreshes(), [("/repo".into(), Some("app/module.yaml".into())), ("/repo".into(), None)]);
}
