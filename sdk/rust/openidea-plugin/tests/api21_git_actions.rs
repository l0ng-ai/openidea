use openidea_plugin::{
    Error, GitActionBranch, GitActionContext, RevisionComparison, RevisionComparisonLocation, host, mock::MockHost,
};

#[test]
fn opens_a_native_comparison_with_immutable_revisions() {
    let mut comparison = RevisionComparison {
        repository: "/repo".into(),
        left: "a".repeat(40),
        right: "b".repeat(40),
        left_label: Some("Merge base".into()),
        right_label: None,
    };
    {
        let _mock = MockHost::install().with_capabilities(&[]);
        assert_eq!(host::open_revision_comparison(&comparison), Err(Error::Denied("vcs.read".into())));
    }

    let mock = MockHost::install().with_capabilities(&["vcs.read"]);
    host::open_revision_comparison(&comparison).unwrap();
    assert_eq!(mock.revision_comparisons(), [comparison.clone()]);
    comparison.left = "HEAD~1".into();
    assert!(matches!(host::open_revision_comparison(&comparison), Err(Error::Invalid(_))));
    assert_eq!(mock.revision_comparisons().len(), 1);
}

#[test]
fn opens_a_native_comparison_in_an_editor_with_vcs_read() {
    let mut comparison = RevisionComparison {
        repository: "/repo".into(),
        left: "a".repeat(40),
        right: "b".repeat(40),
        left_label: Some("Merge base".into()),
        right_label: None,
    };
    {
        let _mock = MockHost::install().with_capabilities(&[]);
        assert_eq!(host::open_revision_comparison_in_editor(&comparison), Err(Error::Denied("vcs.read".into())));
    }

    let mock = MockHost::install().with_capabilities(&["vcs.read"]);
    host::open_revision_comparison_in_editor(&comparison).unwrap();
    assert_eq!(mock.editor_revision_comparisons(), [comparison.clone()]);
    assert!(mock.revision_comparisons().is_empty());
    comparison.left = "HEAD~1".into();
    assert!(matches!(host::open_revision_comparison_in_editor(&comparison), Err(Error::Invalid(_))));
    assert_eq!(mock.editor_revision_comparisons().len(), 1);
}

#[test]
fn opens_a_native_comparison_at_each_location_with_vcs_read() {
    let comparison = RevisionComparison {
        repository: "/repo".into(),
        left: "a".repeat(40),
        right: "b".repeat(40),
        left_label: Some("Merge base".into()),
        right_label: None,
    };
    let locations =
        [RevisionComparisonLocation::Window, RevisionComparisonLocation::Editor, RevisionComparisonLocation::Sidebar];
    {
        let _mock = MockHost::install().with_capabilities(&[]);
        for location in locations {
            assert_eq!(host::open_revision_comparison_at(&comparison, location), Err(Error::Denied("vcs.read".into())));
        }
    }

    let mock = MockHost::install().with_capabilities(&["vcs.read"]);
    let invalid = RevisionComparison { left: "HEAD~1".into(), ..comparison.clone() };
    for location in locations {
        host::open_revision_comparison_at(&comparison, location).unwrap();
        assert!(matches!(host::open_revision_comparison_at(&invalid, location), Err(Error::Invalid(_))));
    }
    assert_eq!(mock.revision_comparisons(), [comparison.clone()]);
    assert_eq!(mock.editor_revision_comparisons(), [comparison.clone()]);
    assert_eq!(mock.sidebar_revision_comparisons(), [comparison]);
}

#[test]
fn exposes_a_git_branch_snapshot_only_with_vcs_read() {
    let context = GitActionContext {
        repositories: vec!["/repo".into(), "/repo-two".into()],
        branch: Some(GitActionBranch {
            name: "origin/release".into(),
            full_ref: "refs/remotes/origin/release".into(),
            remote: true,
        }),
    };
    {
        let mock = MockHost::install().with_capabilities(&[]).with_git_action_context(context.clone());
        assert_eq!(mock.invocation().git_action_context(), None);
    }
    let mock = MockHost::install().with_capabilities(&["vcs.read"]).with_git_action_context(context.clone());
    assert_eq!(mock.invocation().git_action_context(), Some(context));
}
