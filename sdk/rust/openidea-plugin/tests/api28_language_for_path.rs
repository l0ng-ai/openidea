use openidea_plugin::{host, mock::MockHost};

#[test]
fn language_for_path_needs_no_capability_and_ignores_folders() {
    let mock = MockHost::install().with_capabilities(&[]);
    assert_eq!(host::language_for_path("app.service"), None);
    mock.set_language_for_path("/a/app.service", Some("ini"));
    assert_eq!(host::language_for_path("app.service").as_deref(), Some("ini"));
    assert_eq!(host::language_for_path("/etc/app.service").as_deref(), Some("ini"));
    mock.set_language_for_path("app.service", None);
    assert_eq!(host::language_for_path("app.service"), None);
}
