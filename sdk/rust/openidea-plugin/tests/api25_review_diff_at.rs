use openidea_plugin::{DiffReview, Error, FileDiff, ReviewSide, host, mock::MockHost};

#[test]
fn a_review_diff_can_open_at_a_line() {
    let mock = MockHost::install().with_capabilities(&[]);
    let diff = FileDiff { left: Some("a\nb\n".into()), right: Some("a\nb\nc\n".into()), ..Default::default() };
    let review = DiffReview { can_comment: true, threads: vec![] };

    host::open_review_diff(&diff, "rev-0", "src/plain.rs", &review).unwrap();
    host::open_review_diff_at(&diff, "rev-1", "src/review.rs", &review, 41, ReviewSide::Left).unwrap();

    assert!(mock.opened_diffs().is_empty());
    assert_eq!(
        mock.opened_review_diffs(),
        [
            (diff.clone(), "rev-0".into(), "src/plain.rs".into(), review.clone()),
            (diff, "rev-1".into(), "src/review.rs".into(), review.clone()),
        ]
    );
    assert_eq!(mock.opened_review_diff_positions(), [(1, 41, ReviewSide::Left)]);
    assert!(matches!(
        host::open_review_diff_at(&FileDiff::default(), "rev-2", "empty.rs", &review, 0, ReviewSide::Right),
        Err(Error::Invalid(_))
    ));
}
