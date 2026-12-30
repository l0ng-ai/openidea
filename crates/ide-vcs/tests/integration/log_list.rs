//! `LogQuery::list_only` returns what the Log query returns, without the graph's fields.

use ide_vcs::{Commit, LogOrder, LogQuery, Repo};
use std::fmt::Write as _;
use std::io::Write as _;
use std::path::Path;
use std::process::{Command, Stdio};

fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .current_dir(dir)
        .args(["-c", "init.defaultBranch=main", "-c", "user.name=T", "-c", "user.email=t@e"])
        .args(args)
        .output()
        .unwrap();
    assert!(out.status.success(), "{args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

/// `main` with `published` commits on `origin/main` and `outgoing` more; with `merges`, every
/// third commit is a side branch from an older commit that the next one merges.
fn history(dir: &Path, published: usize, outgoing: usize, merges: bool) {
    std::fs::create_dir(dir).unwrap();
    git(dir, &["init", "-q"]);
    let mut stream = String::new();
    let (mut main, mut side) = (Vec::new(), None);
    for i in 1..=published + outgoing {
        let author = ["Variant <variant@example.com>", "Other <other@example.com>"][i % 2];
        let message = format!("commit {i}\n\nbody of {i}\n");
        // Several commits share a second, so the order does not follow from the dates.
        let date = 1_700_000_000 + i / 4;
        let on_side = merges && i % 3 == 0 && i != published && i != published + outgoing;
        let branch = if on_side { "side" } else { "main" };
        writeln!(stream, "commit refs/heads/{branch}\nmark :{i}\nauthor {author} {date} +0000").unwrap();
        writeln!(stream, "committer {author} {date} +0000\ndata {}\n{message}", message.len()).unwrap();
        let parent = if on_side { main.iter().rev().nth(5).or(main.first()) } else { main.last() };
        if let Some(parent) = parent {
            writeln!(stream, "from :{parent}").unwrap();
        }
        if on_side {
            side = Some(i);
        } else {
            if let Some(side) = side.take() {
                writeln!(stream, "merge :{side}").unwrap();
            }
            main.push(i);
        }
        writeln!(stream, "M 100644 inline f{}\ndata 2\n{}\n", i % 7, i % 10).unwrap();
        if i == published {
            writeln!(stream, "reset refs/remotes/origin/main\nfrom :{i}\n").unwrap();
        }
    }
    let mut import = Command::new("git")
        .current_dir(dir)
        .args(["fast-import", "--quiet", "--force"])
        .stdin(Stdio::piped())
        .spawn()
        .unwrap();
    import.stdin.take().unwrap().write_all(stream.as_bytes()).unwrap();
    assert!(import.wait().unwrap().success());
    git(dir, &["reset", "-q", "--hard"]);
    track(dir);
}

fn track(dir: &Path) {
    for (key, value) in [
        ("remote.origin.url", "../origin"),
        ("remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"),
        ("branch.main.remote", "origin"),
        ("branch.main.merge", "refs/heads/main"),
    ] {
        git(dir, &["config", key, value]);
    }
}

fn range(range: &str) -> LogQuery {
    LogQuery { branch: Some("HEAD".into()), range: Some(range.into()), limit: 1000, ..Default::default() }
}

fn recent(limit: u32) -> LogQuery {
    LogQuery { branch: Some("HEAD".into()), limit, ..Default::default() }
}

/// The list equals the Log's rows once the graph's fields are left out of those.
fn same_commits(dir: &Path, query: &LogQuery) -> Vec<Commit> {
    let open = || Repo::discover(dir).unwrap().unwrap();
    let mut log = open().log(query).unwrap();
    assert!(log.iter().all(|c| c.graph_parents.is_some() && c.on_current_branch.is_some()));
    for commit in &mut log {
        commit.graph_parents = None;
        commit.graph_dashed.clear();
        commit.dashed.clear();
        commit.graph_boundary_parents.clear();
        commit.on_current_branch = None;
        commit.containing_branches.clear();
    }
    let list = open().log(&LogQuery { list_only: true, ..query.clone() }).unwrap();
    let json = |commits: &[Commit]| commits.iter().map(|c| serde_json::to_value(c).unwrap()).collect::<Vec<_>>();
    assert_eq!(json(&list), json(&log), "{query:?}");
    list
}

#[test]
fn a_list_has_the_commits_of_the_log() {
    let tmp = tempfile::tempdir().unwrap();
    for (name, outgoing, merges) in
        [("one", 1, false), ("fifty", 50, false), ("many", 1000, false), ("merges", 200, true)]
    {
        let dir = tmp.path().join(name);
        history(&dir, 100, outgoing, merges);
        std::fs::write(dir.join(".mailmap"), "Canonical <canonical@example.com> <variant@example.com>\n").unwrap();
        let list = same_commits(&dir, &range("@{u}..HEAD"));
        assert_eq!(list.len(), outgoing);
        assert_eq!(list.iter().any(|c| c.parents.len() > 1), merges);
        assert!(list.iter().all(|c| c.message.contains("body of")));
        assert!(
            list.iter().all(|c| c.author != "Variant")
                && (outgoing == 1 || list.iter().any(|c| c.author == "Canonical"))
        );
        let ids: Vec<_> = list.iter().map(|c| c.id.as_str()).collect();
        assert_eq!(ids.join("\n"), git(&dir, &["rev-list", "--topo-order", "@{u}..HEAD"]));
        same_commits(&dir, &range("HEAD ^refs/remotes/origin/main"));
        for limit in [1, 50] {
            assert_eq!(same_commits(&dir, &recent(limit)).len(), limit as usize);
        }
        for order in [LogOrder::Date, LogOrder::Standard] {
            same_commits(&dir, &LogQuery { order, ..range("@{u}..HEAD") });
        }
    }
}

#[test]
fn a_list_has_the_commits_of_the_log_without_remote_branches() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path().join("repo");
    history(&dir, 40, 40, true);
    git(&dir, &["update-ref", "-d", "refs/remotes/origin/main"]);
    assert_eq!(same_commits(&dir, &recent(50)).len(), 50);
    for query in [range("@{u}..HEAD"), LogQuery { list_only: true, ..range("@{u}..HEAD") }] {
        assert!(Repo::discover(&dir).unwrap().unwrap().log(&query).is_err());
    }
}

#[test]
fn a_list_has_the_commits_of_the_log_in_a_shallow_clone() {
    let tmp = tempfile::tempdir().unwrap();
    let origin = tmp.path().join("origin");
    history(&origin, 60, 0, true);
    let dir = tmp.path().join("clone");
    let url = format!("file://{}", origin.to_str().unwrap().replace('\\', "/"));
    git(tmp.path(), &["clone", "-q", "--depth", "3", &url, "clone"]);
    for i in 0..3 {
        git(&dir, &["-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", &format!("local {i}")]);
    }
    assert_eq!(same_commits(&dir, &range("@{u}..HEAD")).len(), 3);
    same_commits(&dir, &recent(1));
    same_commits(&dir, &LogQuery { branch: Some("origin/main~2".into()), ..recent(1) });
    let all = same_commits(&dir, &recent(50));
    assert!(all.len() > 5 && all.len() < 60, "{}", all.len());
}

#[test]
fn a_list_has_the_commits_of_the_log_with_replaced_and_grafted_parents() {
    let tmp = tempfile::tempdir().unwrap();
    for grafts in [false, true] {
        let dir = tmp.path().join(if grafts { "grafts" } else { "replace" });
        history(&dir, 20, 10, false);
        // One outgoing commit loses three of the commits before it.
        let (child, parent) = (git(&dir, &["rev-parse", "HEAD~3"]), git(&dir, &["rev-parse", "HEAD~7"]));
        if grafts {
            std::fs::create_dir_all(dir.join(".git/info")).unwrap();
            std::fs::write(dir.join(".git/info/grafts"), format!("{child} {parent}\n")).unwrap();
        } else {
            git(&dir, &["replace", "--graft", &child, &parent]);
        }
        assert_eq!(same_commits(&dir, &range("@{u}..HEAD")).len(), 7);
        same_commits(&dir, &recent(50));
        same_commits(&dir, &LogQuery { branch: Some(child), ..recent(1) });
    }
}

#[test]
fn one_commit_is_listed_without_reading_the_history_before_it() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path().join("repo");
    std::fs::create_dir(&dir).unwrap();
    git(&dir, &["init", "-q"]);
    let one = LogQuery { list_only: true, ..recent(1) };
    let log = |query: &LogQuery| Repo::discover(&dir).unwrap().unwrap().log(query);
    // Before the first commit both queries fail alike.
    assert_eq!(log(&one).unwrap_err().message, log(&recent(1)).unwrap_err().message);
    for i in 0..5 {
        git(&dir, &["-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", &format!("commit {i}")]);
    }
    same_commits(&dir, &recent(1));
    let early = git(&dir, &["rev-parse", "HEAD~3"]);
    std::fs::remove_file(dir.join(".git/objects").join(&early[..2]).join(&early[2..])).unwrap();
    assert!(log(&recent(1)).is_err());
    assert_eq!(log(&one).unwrap()[0].message, "commit 4");
}
