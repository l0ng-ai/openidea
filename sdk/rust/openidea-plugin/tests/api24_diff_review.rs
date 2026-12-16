use openidea_plugin::{DiffReview, DiffReviewAction, Event, FileDiff, ReviewSide, host, mock::MockHost};

#[test]
fn review_diffs_and_responses_are_separate_from_read_only_diffs() {
    let mock = MockHost::install().with_capabilities(&[]);
    let diff = FileDiff { right: Some("first\nsecond".into()), ..Default::default() };
    let review = DiffReview { can_comment: true, threads: vec![] };
    host::open_review_diff(&diff, "rev", "added.txt", &review).unwrap();
    assert!(mock.opened_diffs().is_empty());
    assert_eq!(mock.opened_review_diffs(), [(diff, "rev".into(), "added.txt".into(), review.clone())]);

    let event = Event::Other {
        kind: "diff-review-action".into(),
        data: r#"{"requestId":"r","key":"rev","path":"added.txt","action":{"kind":"comment","side":"right","start":0,"end":1,"body":"both"}} "#.into(),
    };
    let request = event.diff_review_action().unwrap();
    assert_eq!(
        request.action,
        DiffReviewAction::Comment { side: ReviewSide::Right, start: 0, end: 1, body: "both".into() }
    );
    host::reply_diff_review(&request.request_id, Err("stale revision")).unwrap();
    host::reply_diff_review("next", Ok(&review)).unwrap();
    assert_eq!(mock.diff_review_replies(), [("r".into(), Err("stale revision".into())), ("next".into(), Ok(review))]);
}
