use openidea_plugin::{Error, host, mock::MockHost};

#[test]
fn refresh_run_configurations_tracks_scope_and_enforces_trust_in_mock() {
    let mock = MockHost::install();
    let project = mock.invocation().project().unwrap();

    host::refresh_run_configurations(None).unwrap();
    host::refresh_run_configurations(Some(&project)).unwrap();
    assert_eq!(mock.refreshed_run_configurations(), vec![None, Some(project.root().unwrap())]);

    mock.set_restricted(true);
    assert!(matches!(host::refresh_run_configurations(None), Err(Error::Denied(_))));
    assert!(matches!(host::refresh_run_configurations(Some(&project)), Err(Error::Denied(_))));
    assert_eq!(mock.refreshed_run_configurations().len(), 2);
}
