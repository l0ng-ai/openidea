//! Parsing of recorded `gh` JSON output.

use ide_github::*;

#[test]
fn pr_list() {
    let prs = parse_list(include_str!("fixtures/pr_list.json")).unwrap();
    assert_eq!(prs.len(), 2);
    assert_eq!(prs[0].number, 14770);
    assert_eq!(prs[0].state, PrState::Merged);
    assert_eq!(prs[0].author, "BagToad");
    assert_eq!(prs[0].review_decision.as_deref(), Some("APPROVED"));
    assert_eq!(prs[1].labels, [PrLabel { name: "dependencies".into(), color: "0366d6".into() }]);
    assert!(prs[1].is_draft);
    assert_eq!(prs[1].state, PrState::Open);
    assert_eq!(prs[1].review_decision, None, "empty decision means none");
}

#[test]
fn repo_view() {
    let r = parse_repo(r#"{"defaultBranchRef":{"name":"main"},"nameWithOwner":"l0ng-ai/openidea","url":"https://github.com/l0ng-ai/openidea"}"#)
        .unwrap();
    assert_eq!(r.name_with_owner, "l0ng-ai/openidea");
    assert_eq!(r.default_branch.as_deref(), Some("main"));
    assert!(r.merge_commit_allowed && r.squash_merge_allowed && r.rebase_merge_allowed, "unknown: allowed");
    assert_eq!(r.viewer_permission, "");

    let r = parse_repo(
        r#"{"mergeCommitAllowed":true,"nameWithOwner":"o/r","url":"","rebaseMergeAllowed":false,"squashMergeAllowed":false,"viewerPermission":"WRITE"}"#,
    )
    .unwrap();
    assert!(r.merge_commit_allowed);
    assert!(!r.squash_merge_allowed && !r.rebase_merge_allowed);
    assert_eq!(r.viewer_permission, "WRITE");
}

#[test]
fn list_arguments() {
    let q = PrListQuery {
        state: PrStateFilter::Merged,
        author_me: true,
        review_requested: true,
        assignee_me: false,
        search: " fix login ".into(),
        limit: 1000,
    };
    let args = list_args(&q);
    let joined = args.join(" ");
    assert!(joined.starts_with("pr list --json number,title"));
    assert!(joined.contains("--limit 500 --state merged --author @me"));
    assert_eq!(args.last().map(String::as_str), Some("review-requested:@me fix login"));
}

#[test]
fn api_arguments() {
    let req = GhApiRequest {
        method: "post".into(),
        endpoint: "graphql".into(),
        body: Some("{}".into()),
        paginate: false,
        host: None,
    };
    assert_eq!(api_args(&req).unwrap(), ["api", "--method", "POST", "graphql", "--input", "-"]);
    let ghe = GhApiRequest { host: Some("ghe.example.com:8443".into()), ..req.clone() };
    assert_eq!(
        api_args(&ghe).unwrap(),
        ["api", "--method", "POST", "graphql", "--hostname", "ghe.example.com:8443", "--input", "-"]
    );
    for bad in ["--x", "evil.example/x", "a b", ".x", "h:", "h:8x"] {
        assert!(api_args(&GhApiRequest { host: Some(bad.into()), ..req.clone() }).is_err(), "{bad}");
    }
    let req = GhApiRequest {
        method: "GET".into(),
        endpoint: "repos/{owner}/{repo}/labels".into(),
        body: None,
        paginate: true,
        host: Some(" ".into()),
    };
    assert_eq!(
        api_args(&req).unwrap(),
        ["api", "--method", "GET", "repos/{owner}/{repo}/labels", "--paginate", "--slurp"]
    );
    for bad in ["--hostname", "https://evil.example/x", ""] {
        assert!(api_args(&GhApiRequest { endpoint: bad.into(), ..req.clone() }).is_err(), "{bad}");
    }
    assert!(api_args(&GhApiRequest { method: "TRACE".into(), ..req }).is_err());
}

#[test]
fn repository_url_hosts() {
    assert_eq!(url_host("https://ghe.example.com/acme/app"), Some("ghe.example.com"));
    assert_eq!(url_host("https://github.com/o/r"), Some("github.com"));
    assert_eq!(url_host("https://user@ghe.example.com:8443/o/r"), Some("ghe.example.com:8443"));
    assert_eq!(url_host("ghe.example.com/o/r"), None);
}
