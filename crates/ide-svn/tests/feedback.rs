mod common;

use common::*;
use ide_core::CancellationToken;
use ide_vcs::{Backend, LogQuery};

fn workspace(repo: &Repo) -> (ide_svn::WorkingCopy, ide_svn::WorkingCopy) {
    let all = repo.base.join("all");
    repo.svn(&repo.base, &["checkout", "-q", &repo.url, all.to_str().unwrap()]);
    let a = all.join("trunk/projA/MainA.java");
    let b = all.join("trunk/projB/MainB.java");
    for (path, text) in [(&a, "class A { int x = 1; }\n"), (&b, "class B { int x = 1; }\n// B\n")] {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }
    repo.svn(&all, &["add", "-q", "trunk/projA", "trunk/projB"]);
    repo.svn(&all, &["commit", "-q", "--username", "alice", "-m", "add the projects"]);
    std::fs::write(&b, "class B { int x = 2; }\n// B\n").unwrap();
    repo.svn(&all, &["commit", "-q", "-m", "change only B"]);
    repo.svn(&all, &["mkdir", "-q", "-m", "unrelated", &format!("{}/tags", repo.url)]);
    std::fs::write(&a, "class A { int x = 2; }\n").unwrap();
    std::fs::write(&b, "class B { int x = 3; }\n// B\n").unwrap();
    repo.svn(&all, &["commit", "-q", "--username", "bob", "-m", "change both projects"]);

    let checkout = |name: &str| {
        let local = repo.base.join(name);
        repo.svn(&repo.base, &["checkout", "-q", &format!("{}/trunk/{name}", repo.url), local.to_str().unwrap()]);
        ide_svn::WorkingCopy::discover(&local, ctx()).unwrap().unwrap()
    };
    (checkout("projA"), checkout("projB"))
}

#[test]
fn annotation_details_look_up_the_older_revision_by_id() {
    let Some(repo) = repo() else { return };
    let (_, b) = workspace(&repo);
    let lines = b.blame(&b.root().join("MainB.java"), None, None, utf8()).unwrap();
    assert_eq!(lines.iter().map(|line| line.commit.as_str()).collect::<Vec<_>>(), ["5", "2"]);
    let lookup = |revision: &str| {
        b.log(&LogQuery { branch: Some(revision.into()), limit: 1, ..Default::default() }, &CancellationToken::new())
            .unwrap()
            .remove(0)
    };
    let older = lookup("2");
    let latest = lookup("5");
    assert_eq!((older.id.as_str(), older.author.as_str(), older.message.as_str()), ("2", "alice", "add the projects"));
    assert_eq!((latest.author.as_str(), latest.message.as_str()), ("bob", "change both projects"));
    assert!(latest.time_ms > older.time_ms);
    assert_eq!(latest.time_ms, lines[0].time_ms);
    assert_eq!(
        (older.author.as_str(), older.time_ms, older.summary.as_str()),
        (lines[1].author.as_str(), lines[1].time_ms, lines[1].summary.as_str()),
    );
}

#[test]
fn file_history_diff_has_both_sides_of_the_one_character_change() {
    let Some(repo) = repo() else { return };
    let (a, _) = workspace(&repo);
    let path = a.root().join("MainA.java");
    let revisions = log(&a, LogQuery { path: Some(path.clone().into()), ..Default::default() });
    assert_eq!(revisions, ["5", "2"]);
    let changes = a.commits_changes(&revisions[..1]).unwrap();
    let change = changes.iter().find(|c| c.path == "MainA.java").unwrap();
    assert_eq!(change.before.as_deref(), Some("2"));
    assert_eq!(change.after.as_deref(), Some("5"));
    assert_eq!(
        a.file_at(&path, change.before.as_deref(), utf8()).unwrap().as_deref(),
        Some("class A { int x = 1; }\n")
    );
    assert_eq!(a.file_at(&path, change.after.as_deref(), utf8()).unwrap().as_deref(), Some("class A { int x = 2; }\n"));
}

#[test]
fn project_log_uses_each_files_previous_revision_across_working_copies() {
    let Some(repo) = repo() else { return };
    let (_, proj_b) = workspace(&repo);
    let revisions = log(&proj_b, LogQuery::default());
    let changes = proj_b.commits_changes(&revisions[..1]).unwrap();
    let a = changes.iter().find(|c| c.path == "/trunk/projA/MainA.java").unwrap();
    let b = changes.iter().find(|c| c.path == "MainB.java").unwrap();
    assert_eq!((a.before.as_deref(), a.after.as_deref()), (Some("2"), Some("5")));
    assert_eq!((b.before.as_deref(), b.after.as_deref()), (Some("3"), Some("5")));
    for (revision, text) in
        [(a.before.as_deref().unwrap(), "class A { int x = 1; }\n"), ("5", "class A { int x = 2; }\n")]
    {
        assert_eq!(proj_b.repository_text_at(&a.path, revision, |_| utf8()).unwrap().as_deref(), Some(text));
    }
    let path = proj_b.root().join(&b.path);
    for (revision, text) in [
        (b.before.as_deref(), "class B { int x = 2; }\n// B\n"),
        (b.after.as_deref(), "class B { int x = 3; }\n// B\n"),
    ] {
        assert_eq!(proj_b.file_at(&path, revision, utf8()).unwrap().as_deref(), Some(text));
    }
}
