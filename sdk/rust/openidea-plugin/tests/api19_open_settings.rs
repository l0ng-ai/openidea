use openidea_plugin::{host, mock::MockHost};

/// A plugin's notice can take the user to its own settings or permissions.
#[test]
fn settings_pages_and_permissions_open_in_order() {
    let mock = MockHost::install();
    host::open_settings(None).unwrap();
    host::open_settings(Some("network")).unwrap();
    host::open_permissions().unwrap();
    assert_eq!(mock.opened_settings(), [None, Some("network".to_owned())]);
    assert_eq!(mock.opened_permissions(), 1);
}
