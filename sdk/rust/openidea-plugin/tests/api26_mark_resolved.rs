use openidea_plugin::{Error, mock::MockHost};

#[test]
fn a_merge_editor_gets_the_conflicted_file_as_its_selected_path() {
    let mock = MockHost::install();
    mock.select_paths(&["/project/src/a.txt"]);
    assert_eq!(mock.invocation().selected_paths(), ["/project/src/a.txt"]);
}

#[test]
fn marks_a_conflict_resolved_inside_a_trusted_project() {
    let mock = MockHost::install();
    mock.set_conflicts(&["src/a.txt"]);
    let project = mock.invocation().project().unwrap();
    for outside in ["/elsewhere/a.txt", "src/../../a.txt"] {
        assert!(matches!(project.vcs_mark_resolved(outside), Err(Error::Invalid(_))), "{outside}");
    }
    assert!(matches!(project.vcs_mark_resolved("src/b.txt"), Err(Error::Invalid(_))), "not in conflict");
    mock.set_restricted(true);
    assert!(matches!(project.vcs_mark_resolved("src/a.txt"), Err(Error::Failed(_))));
    mock.set_restricted(false);

    project.vcs_mark_resolved("/project/src/a.txt").unwrap();
    assert_eq!(mock.resolved_conflicts(), ["src/a.txt"]);
    assert!(matches!(project.vcs_mark_resolved("src/a.txt"), Err(Error::Invalid(_))), "already resolved");
}

#[test]
fn marking_a_conflict_resolved_needs_vcs_write() {
    let mock = MockHost::install().with_capabilities(&["vcs.read"]);
    mock.set_conflicts(&["src/a.txt"]);
    let project = mock.invocation().project().unwrap();
    assert_eq!(project.vcs_mark_resolved("src/a.txt"), Err(Error::Denied("vcs.write".into())));
    assert!(mock.resolved_conflicts().is_empty());
}
