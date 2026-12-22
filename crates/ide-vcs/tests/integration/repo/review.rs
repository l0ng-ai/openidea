//! Branch review against local Git repositories.
use super::*;

#[test]
fn oldest_first_pages_are_pinned_to_the_requested_tip() {
    use std::io::Write;
    use std::process::Stdio;

    let fx = Fixture::new();
    let mut importer = Command::new("git")
        .current_dir(&fx.dir)
        .args(["fast-import", "--quiet"])
        .stdin(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = importer.stdin.take().unwrap();
    for i in 1..=301 {
        writeln!(input, "commit refs/heads/main\ncommitter Test <test@example.com> {i} +0000\ndata 3\n{i:03}\n")
            .unwrap();
    }
    drop(input);
    assert!(importer.wait().unwrap().success());
    let repos = Repos::discover(&fx.dir, &|_| false).unwrap();
    let cancel = CancellationToken::new();
    for n in 299u32..=301 {
        let tip = fx.git(&["rev-parse", &format!("HEAD~{}", 301 - n)]);
        let range = ReviewRange { tip, exclude: vec![] };
        let page = repos.review_commits(&fx.dir, &range, 0, &cancel).unwrap();
        assert_eq!(page.total, n);
        assert_eq!(page.commits.len(), n.min(300) as usize);
        assert_eq!(page.commits[0].subject, "001");
        assert_eq!(page.commits.last().unwrap().subject, n.min(300).to_string());
        let rest = repos.review_commits(&fx.dir, &range, 300, &cancel).unwrap();
        assert_eq!(rest.commits.len(), n.saturating_sub(300) as usize);
        if n == 301 {
            assert_eq!(rest.commits[0].id, range.tip);
            assert_eq!(rest.commits[0].parents, [page.commits[299].id.clone()]);
        }
    }
}

#[test]
fn net_worktree_uses_git_content_even_beyond_the_preview_limit() {
    let fx = Fixture::new();
    fx.write(".gitattributes", "*.txt text eol=crlf\n");
    fx.write("file.txt", "base\r\n");
    let large = std::fs::File::create(fx.path("large")).unwrap();
    large.set_len((10 << 20) + 1).unwrap();
    fx.commit_all("base");
    fx.write("file.txt", "staged\r\n");
    fx.git(&["add", "file.txt"]);
    fx.write("file.txt", "base\r\n");
    fx.git(&["rm", "--cached", "large"]);
    let repos = Repos::discover(&fx.dir, &|_| false).unwrap();
    let cancel = CancellationToken::new();
    let count =
        || repos.review_summary(&fx.dir, &BranchReviewTarget::Uncommitted, ReviewDetail::Count, &cancel).unwrap().total;
    assert_eq!(count(), 0);
    let result = repos.compare_paths(std::slice::from_ref(&fx.dir), "HEAD", None, &cancel).unwrap();
    assert!(result.repositories[0].error.is_none() && result.repositories[0].files.is_empty());
    fx.write("file.txt", "changed\r\n");
    large.set_len((10 << 20) + 2).unwrap();
    assert_eq!(count(), 2);
}

#[test]
fn all_and_uncommitted_compare_the_net_worktree_and_respect_nested_roots() {
    let fx = Fixture::new();
    fx.write(".gitignore", "ignored\n");
    fx.write("a", "base\n");
    fx.write("before", "original\n");
    let base = fx.commit_all("base");
    fx.git(&["switch", "-qc", "feature"]);
    fx.git(&["mv", "before", "after"]);
    fx.write("a", "commit\n");
    let head = fx.commit_all("rename");
    fx.write("a", "staged\n");
    fx.git(&["add", "a"]);
    fx.write("a", "base\n");
    fx.write("new", "new\n");
    fx.write("ignored", "excluded\n");
    fx.write("nested/local", "nested\n");
    fx.git(&["init", "-q", "nested"]);
    let repos = Repos::discover(&fx.dir, &|_| false).unwrap();
    let cancel = CancellationToken::new();
    let target = BranchReviewTarget::All { base: None };
    let all = repos.review_summary(&fx.dir, &target, ReviewDetail::Files, &cancel).unwrap();
    assert_eq!(all.head.as_ref(), Some(&head));
    assert_eq!(all.branch.as_deref(), Some("feature"));
    assert_eq!(all.base.as_deref(), Some("main"));
    assert_eq!(all.merge_base.as_ref(), Some(&base));
    assert_eq!(all.endpoints.from, Some(base));
    assert_eq!(all.total, 2);
    let files = all.files.unwrap();
    assert_eq!(files[0].path, "after");
    assert_eq!(files[0].old_path.as_deref(), Some("before"));
    assert_eq!(files[1].path, "new");
    assert_eq!(files[1].kind, ChangeKind::Untracked);
    let count = repos.review_summary(&fx.dir, &target, ReviewDetail::Count, &cancel).unwrap();
    assert_eq!(count.total, all.total);
    assert!(count.files.is_none());
    let local = repos.review_summary(&fx.dir, &BranchReviewTarget::Uncommitted, ReviewDetail::Files, &cancel).unwrap();
    assert_eq!(local.endpoints.from, Some(head));
    assert_eq!(local.total, 2);
    assert_eq!(local.files.unwrap()[0].path, "a");
}

fn details(fx: &Fixture, repos: &Repos, target: BranchReviewTarget) -> Vec<ReviewFileDetail> {
    let cancel = CancellationToken::new();
    let summary = repos.review_summary(&fx.dir, &target, ReviewDetail::Files, &cancel).unwrap();
    repos.review_details(&fx.dir, &summary.endpoints, &summary.files.unwrap(), &cancel).unwrap()
}

#[cfg(unix)]
#[test]
fn review_uses_trusted_project_git_without_running_repository_programs() {
    use std::os::unix::fs::PermissionsExt;
    let fx = Fixture::new();
    fx.write(".gitattributes", "file filter=marker\n");
    fx.write("file", "one\n");
    let id = fx.commit_all("initial");
    fx.write("file", "two\n");
    fx.git(&["config", "filter.marker.clean", "touch .git/filtered; cat"]);
    let wrapper = fx.path(".git/git-wrapper");
    fx.write(".git/git-wrapper", "#!/bin/sh\ntouch .git/called\nexec git \"$@\"\n");
    std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o755)).unwrap();
    let repos = Repos::discover(&fx.dir, &|_| false).unwrap();
    let repo = repos.at_root(&fx.dir).unwrap();
    repo.set_git_executable(Some(&wrapper));
    let cancel = CancellationToken::new();
    let summary =
        || repos.review_summary(&fx.dir, &BranchReviewTarget::Uncommitted, ReviewDetail::Files, &cancel).unwrap();
    let called = fx.path(".git/called");
    summary();
    assert!(!called.exists());
    repo.set_execution_allowed(true);
    let files = repos
        .review_summary(
            &fx.dir,
            &BranchReviewTarget::Range { oldest: id.clone(), newest: Some(id.clone()) },
            ReviewDetail::Files,
            &cancel,
        )
        .unwrap()
        .files
        .unwrap();
    summary();
    assert!(called.exists() && !fx.path(".git/filtered").exists());
    std::fs::remove_file(&called).unwrap();
    repos.review_commits(&fx.dir, &ReviewRange { tip: id.clone(), exclude: vec![] }, 0, &cancel).unwrap();
    assert!(called.exists());
    std::fs::remove_file(&called).unwrap();
    repos.review_details(&fx.dir, &ReviewEndpoints { from: None, to: Some(id) }, &files, &cancel).unwrap();
    assert!(called.exists());
}

#[test]
fn review_preserves_the_index_mode_when_git_ignores_physical_permissions() {
    let fx = Fixture::new();
    fx.git(&["config", "core.fileMode", "false"]);
    fx.write("script", "base\n");
    fx.git(&["add", "--chmod=+x", "script"]);
    fx.commit_all("executable");
    let repos = Repos::discover(&fx.dir, &|_| false).unwrap();
    let local = || details(&fx, &repos, BranchReviewTarget::Uncommitted);
    assert!(local().is_empty());
    fx.git(&["update-index", "--chmod=-x", "script"]);
    assert_eq!(local().len(), 1);
    fx.git(&["update-index", "--chmod=+x", "script"]);
    fx.write("script", "updated\n");
    let before = local();
    let id = fx.commit_all("edit");
    let after = details(&fx, &repos, BranchReviewTarget::Range { oldest: id.clone(), newest: Some(id) });
    assert!(before[0].viewed.is_some() && before[0].snapshot.is_some());
    assert_eq!(before[0].viewed, after[0].viewed);
    assert_eq!(before[0].snapshot, after[0].snapshot);
}

#[test]
fn viewed_tracks_patch_context_but_snapshots_require_every_byte() {
    let fx = Fixture::new();
    fx.write("a", "1\n2\n3\n4\nbefore\n");
    fx.commit_all("base");
    fx.write("a", "1\n2\n3\n4\nafter\n");
    fx.write("new", "added\n");
    let repos = Repos::discover(&fx.dir, &|_| false).unwrap();
    let before = details(&fx, &repos, BranchReviewTarget::Uncommitted);
    let id = fx.commit_all("edit");
    let after = details(&fx, &repos, BranchReviewTarget::Range { oldest: id.clone(), newest: Some(id) });
    assert_eq!(before.len(), 2);
    for (before, after) in before.iter().zip(&after) {
        assert!(before.snapshot.is_some() && before.viewed.is_some());
        assert_eq!(before.snapshot, after.snapshot);
        assert_eq!(before.viewed, after.viewed);
    }
    assert_eq!((after[0].added, after[0].removed), (Some(1), Some(1)));
    assert_eq!((after[1].added, after[1].removed), (Some(1), Some(0)));
    fx.write("a", "prefix\n1\n2\n3\n4\nbefore\n");
    fx.commit_all("shift");
    fx.write("a", "prefix\n1\n2\n3\n4\nafter\n");
    let shifted = details(&fx, &repos, BranchReviewTarget::Uncommitted);
    assert_eq!(before[0].viewed, shifted[0].viewed);
    assert_ne!(before[0].snapshot, shifted[0].snapshot);
    fx.write("a", "1\n2\n3\ncontext\nbefore\n");
    fx.commit_all("change context");
    fx.write("a", "1\n2\n3\ncontext\nafter\n");
    let changed = details(&fx, &repos, BranchReviewTarget::Uncommitted);
    assert_ne!(before[0].viewed, changed[0].viewed);
}

#[test]
fn review_details_are_bounded_and_never_read_outside_the_checkout() {
    let fx = Fixture::new();
    fx.write("file", "base\n");
    fx.commit_all("initial");
    fx.write("file", "update\n");
    let large = std::fs::File::create(fx.path("large")).unwrap();
    large.set_len((10 << 20) + 1).unwrap();
    std::fs::write(fx.path("lines"), vec![b'\n'; 10 << 20]).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(fx._tmp.path(), fx.path("alias")).unwrap();
    let repos = Repos::discover(&fx.dir, &|_| false).unwrap();
    let cancel = CancellationToken::new();
    let summary =
        repos.review_summary(&fx.dir, &BranchReviewTarget::Uncommitted, ReviewDetail::Files, &cancel).unwrap();
    let files = summary.files.unwrap();
    let read = |paths: &[ChangedFile]| repos.review_details(&fx.dir, &summary.endpoints, paths, &cancel);
    let changes = read(&files).unwrap();
    for change in changes {
        if change.path == "file" {
            assert_eq!(change.added, Some(1));
            continue;
        }
        assert_eq!((change.added, change.removed), (None, None), "{}", change.path);
        assert!(change.viewed.is_none() && change.snapshot.is_none());
    }
    let mut file = files.into_iter().find(|file| file.path == "file").unwrap();
    assert_eq!(read(&vec![file.clone(); 100]).unwrap().len(), 100);
    assert!(read(&vec![file.clone(); 101]).is_err());
    for invalid in ["../test", ".git/config", "src/../../file", "/tmp/not-a-file"] {
        file.path = invalid.into();
        assert!(read(&[file.clone()]).is_err());
    }
    cancel.cancel();
    assert_eq!(read(&[]).unwrap_err().kind, ErrorKind::Cancelled);
    assert_eq!(
        repos.review_summary(&fx.dir, &BranchReviewTarget::Uncommitted, ReviewDetail::Count, &cancel).unwrap_err().kind,
        ErrorKind::Cancelled
    );
    let range = ReviewRange { tip: summary.head.unwrap(), exclude: vec![] };
    assert_eq!(repos.review_commits(&fx.dir, &range, 0, &cancel).unwrap_err().kind, ErrorKind::Cancelled);
}

#[test]
fn review_falls_back_to_local_refs_and_explains_local_only_comparisons() {
    let fx = Fixture::new();
    let repos = Repos::discover(&fx.dir, &|_| false).unwrap();
    let all = |base: Option<&str>| {
        repos
            .review_summary(
                &fx.dir,
                &BranchReviewTarget::All { base: base.map(str::to_owned) },
                ReviewDetail::Files,
                &CancellationToken::new(),
            )
            .unwrap()
    };
    fx.write("first", "one\n");
    fx.git(&["add", "first"]);
    let unborn = all(None);
    assert_eq!(unborn.reason, Some(ReviewReason::Unborn));
    assert_eq!(unborn.total, 1);
    let first = fx.commit_all("initial");
    assert_eq!(all(None).reason, Some(ReviewReason::OnBase));
    fx.git(&["switch", "-qc", "work"]);
    fx.write("local", "two\n");
    let second = fx.commit_all("work");
    fx.git(&["update-ref", "refs/remotes/origin/main", &first]);
    fx.git(&["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
    fx.git(&["update-ref", "refs/remotes/upstream/trunk", &second]);
    fx.git(&["symbolic-ref", "refs/remotes/upstream/HEAD", "refs/remotes/upstream/trunk"]);
    assert_eq!(all(Some("main")).merge_base.as_ref(), Some(&first));
    assert_eq!(all(Some("origin/main")).base.as_deref(), Some("origin/main"));
    let fallback = all(Some("removed"));
    assert_eq!(fallback.base.as_deref(), Some("upstream/trunk"));
    assert_eq!(fallback.merge_base.as_ref(), Some(&second));
    fx.git(&["update-ref", "-d", "refs/remotes/upstream/trunk"]);
    assert_eq!(all(None).base.as_deref(), Some("origin/main"));
    fx.git(&["switch", "-q", "--detach"]);
    assert_eq!(all(None).reason, Some(ReviewReason::Detached));
    fx.git(&["switch", "-q", "--orphan", "other"]);
    fx.write("other", "new history");
    let other = fx.commit_all("other");
    fx.write("other", "local");
    let unrelated = all(None);
    assert_eq!(unrelated.reason, Some(ReviewReason::NoCommonAncestor));
    assert_eq!(unrelated.endpoints.from, Some(other));
    assert_eq!(unrelated.total, 1);
    fx.git(&["branch", "-D", "main"]);
    fx.git(&["update-ref", "-d", "refs/remotes/origin/main"]);
    assert_eq!(all(None).reason, Some(ReviewReason::MissingBase));
}

#[test]
fn review_uses_real_merge_parents_and_the_empty_tree_for_a_root() {
    let fx = Fixture::new();
    fx.write("base", "base\n");
    let base = fx.commit_all("initial");
    fx.git(&["switch", "-qc", "side"]);
    fx.write("side", "side\n");
    let side = fx.commit_all("side");
    fx.git(&["switch", "-q", "main"]);
    fx.write("main", "main\n");
    let main = fx.commit_all("main");
    fx.git(&["merge", "--no-ff", "-qm", "merge", "side"]);
    let head = fx.git(&["rev-parse", "HEAD"]);
    let repos = Repos::discover(&fx.dir, &|_| false).unwrap();
    let cancel = CancellationToken::new();
    let walk = |tip: &str, exclude: Vec<String>| {
        repos.review_commits(&fx.dir, &ReviewRange { tip: tip.into(), exclude }, 0, &cancel).unwrap().commits
    };
    let page = walk(&head, vec![base.clone()]);
    assert_eq!(page.len(), 2);
    assert_eq!(page[1].parents, [main.clone(), side.clone()]);
    let child = walk(&side, vec![base.clone(), main.clone()]);
    assert_eq!(child.len(), 1);
    assert_eq!(child[0].id, side);
    assert!(walk(&side, vec![main.clone(), side.clone()]).is_empty());
    let files = |first: &str, last: &str| {
        details(&fx, &repos, BranchReviewTarget::Range { oldest: first.into(), newest: Some(last.into()) })
    };
    let root = files(&base, &base);
    assert_eq!(root[0].path, "base");
    assert_eq!(root[0].added, Some(1));
    let merge = files(&head, &head);
    assert_eq!(merge.len(), 1);
    assert_eq!(merge[0].path, "side");
    assert_eq!(files(&main, &head).len(), 2);
}

#[test]
fn a_reappeared_deletion_cannot_prove_an_exact_match_with_a_commit() {
    let fx = Fixture::new();
    fx.write("entry", "original\n");
    fx.commit_all("base");
    fx.git(&["rm", "entry"]);
    let repos = Repos::discover(&fx.dir, &|_| false).unwrap();
    let cancel = CancellationToken::new();
    let local = repos.review_summary(&fx.dir, &BranchReviewTarget::Uncommitted, ReviewDetail::Files, &cancel).unwrap();
    let files = local.files.unwrap();
    let read = || repos.review_details(&fx.dir, &local.endpoints, &files, &cancel).unwrap().pop().unwrap();
    assert!(read().snapshot.is_some());
    fx.write("entry", "a different file\n");
    assert!(read().snapshot.is_none());
    let net = details(&fx, &repos, BranchReviewTarget::Uncommitted);
    assert_eq!(net.len(), 1);
    assert_eq!(net[0].removed, Some(1));
    fx.write("entry", "original\n");
    assert!(details(&fx, &repos, BranchReviewTarget::Uncommitted).is_empty());
}

#[test]
fn review_distinguishes_binary_content_modes_and_rename_destinations() {
    let fx = Fixture::new();
    fx.write("text", "first\n");
    fx.write("move", "unchanged\n");
    fx.write("binary", "a\0b");
    fx.commit_all("base");
    let repos = Repos::discover(&fx.dir, &|_| false).unwrap();
    fx.git(&["mv", "move", "renamed"]);
    fx.write("text", "second\n");
    fx.write("binary", "a\0c");
    let local = || details(&fx, &repos, BranchReviewTarget::Uncommitted);
    let first = local();
    assert_eq!(first.iter().map(|d| d.path.as_str()).collect::<Vec<_>>(), ["binary", "renamed", "text"]);
    assert!(first.iter().all(|d| d.viewed.is_some() && d.snapshot.is_some()));
    assert_eq!(first[0].added, Some(0));
    assert_eq!(first[1].added, Some(0));
    fx.git(&["mv", "renamed", "renamed-again"]);
    fx.write("text", "second\r\n");
    fx.write("binary", "a\0d");
    let changed = local();
    assert_ne!(first[0].viewed, changed[0].viewed);
    assert_ne!(first[1].viewed, changed[1].viewed);
    assert_eq!(first[2].viewed, changed[2].viewed);
    assert_ne!(first[2].snapshot, changed[2].snapshot);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(fx.path("text"), std::fs::Permissions::from_mode(0o755)).unwrap();
        let executable = local();
        assert_ne!(changed[2].viewed, executable[2].viewed);
        assert_ne!(changed[2].snapshot, executable[2].snapshot);
    }
}
