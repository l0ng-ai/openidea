//! A long file history walk must not hold the log index while Git runs: commit details and
//! one-commit queries (inline blame, the blame popup) share that index.

use ide_vcs::{LogQuery, Repo};
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::process::Command;
use std::time::{Duration, Instant};

fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .current_dir(dir)
        .args([
            "-c",
            "init.defaultBranch=main",
            "-c",
            "user.name=T",
            "-c",
            "user.email=t@e",
            "-c",
            "commit.gpgsign=false",
        ])
        .args(args)
        .output()
        .unwrap();
    assert!(out.status.success(), "{args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

#[test]
fn details_and_one_commit_queries_do_not_wait_for_a_file_history_walk() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path().join("repo");
    std::fs::create_dir(&dir).unwrap();
    git(&dir, &["init", "-q"]);
    for i in 0..3 {
        std::fs::write(dir.join("file"), format!("{i}")).unwrap();
        git(&dir, &["add", "-A"]);
        git(&dir, &["commit", "-qm", &format!("c{i}")]);
    }
    // A git whose path-limited history walks take seconds.
    let real = String::from_utf8(Command::new("sh").args(["-c", "command -v git"]).output().unwrap().stdout).unwrap();
    let started = tmp.path().join("walk-started");
    let wrapper = tmp.path().join("slow-git");
    std::fs::write(
        &wrapper,
        format!(
            "#!/bin/sh\ncase \" $* \" in *\" --full-history \"*) : > '{}'; sleep 3;; esac\nexec '{}' \"$@\"\n",
            started.display(),
            real.trim()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o755)).unwrap();
    let repo = Repo::discover(&dir).unwrap().unwrap();
    repo.set_execution_allowed(true);
    repo.set_git_executable(Some(&wrapper));
    std::thread::scope(|scope| {
        let walk = scope.spawn(|| {
            repo.log(&LogQuery { path: Some("file".into()), follow: true, ..Default::default() }).unwrap().len()
        });
        let deadline = Instant::now() + Duration::from_secs(20);
        while !started.exists() {
            assert!(Instant::now() < deadline, "the history walk never started");
            std::thread::sleep(Duration::from_millis(20));
        }
        let asked = Instant::now();
        let details = repo.log_details("HEAD").unwrap();
        let head = repo.log(&LogQuery { branch: Some("HEAD".into()), limit: 1, ..Default::default() }).unwrap();
        let waited = asked.elapsed();
        println!("queries waited {waited:?}");
        assert_eq!(details.message, "c2");
        assert_eq!(head.len(), 1);
        assert!(!walk.is_finished(), "the walk ended before the queries ran; the test proves nothing");
        assert!(waited < Duration::from_secs(2), "queries waited {waited:?} for the walk");
        assert_eq!(walk.join().unwrap(), 3);
    });
}

/// A git that waits at `--grep` until `release` exists, after creating `started`.
fn paused_git(dir: &Path, started: &Path, release: &Path) -> std::path::PathBuf {
    let real = String::from_utf8(Command::new("sh").args(["-c", "command -v git"]).output().unwrap().stdout).unwrap();
    let wrapper = dir.join("paused-git");
    std::fs::write(
        &wrapper,
        format!(
            "#!/bin/sh\ncase \" $* \" in *\" --grep=\"*) echo >> '{}'; : > '{}'; i=0; while [ ! -e '{}' ] && [ $i -lt 600 ]; do sleep 0.05; i=$((i+1)); done;; esac\nexec '{}' \"$@\"\n",
            dir.join("grep-runs").display(),
            started.display(),
            release.display(),
            real.trim()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o755)).unwrap();
    wrapper
}

type Marks = Vec<(String, Option<bool>)>;

/// The current-branch mark per commit, independent of the walk's order: the indexed summary and
/// the Git CLI walk may each return a valid topological order but pick different ones.
fn marks(log: Vec<ide_vcs::Commit>) -> Marks {
    let mut marks: Marks = log.into_iter().map(|c| (c.id, c.on_current_branch)).collect();
    marks.sort();
    marks
}

/// `main` and `other` diverge after the first commit; `main` is checked out. Returns a
/// text search over both branches, its marks run serially on `main`, and a repository whose
/// Git pauses that search at `--grep`.
fn diverged_repo(tmp: &Path) -> (std::path::PathBuf, LogQuery, Marks, Repo) {
    let dir = tmp.join("repo");
    std::fs::create_dir(&dir).unwrap();
    git(&dir, &["init", "-q"]);
    for (i, branch) in [(0, None), (1, None), (2, Some("other")), (3, Some("main"))] {
        if let Some(branch) = branch {
            git(&dir, &["checkout", "-q", "-B", branch, if branch == "other" { "HEAD~1" } else { "main" }]);
        }
        std::fs::write(dir.join("file"), format!("{i}")).unwrap();
        git(&dir, &["add", "-A"]);
        git(&dir, &["commit", "-qm", &format!("commit {i}")]);
    }
    git(&dir, &["checkout", "-q", "main"]);
    let query = LogQuery {
        branches: vec!["main".into(), "other".into()],
        text: Some("commit".into()),
        summary_only: true,
        ..Default::default()
    };
    let serial = marks(Repo::discover(&dir).unwrap().unwrap().log(&query).unwrap());
    assert!(serial.iter().any(|row| row.1 == Some(false)) && serial.iter().any(|row| row.1 == Some(true)));
    let repo = Repo::discover(&dir).unwrap().unwrap();
    repo.set_execution_allowed(true);
    repo.set_git_executable(Some(&paused_git(tmp, &tmp.join("grep-started"), &tmp.join("grep-release"))));
    (dir, query, serial, repo)
}

/// Runs `query` on `repo` and calls `meanwhile` while its Git waits at `--grep`.
fn search_with(tmp: &Path, repo: &Repo, query: &LogQuery, meanwhile: impl FnOnce()) -> Vec<ide_vcs::Commit> {
    let (started, release) = (tmp.join("grep-started"), tmp.join("grep-release"));
    std::thread::scope(|scope| {
        let search = scope.spawn(|| repo.log(query).unwrap());
        let deadline = Instant::now() + Duration::from_secs(20);
        while !started.exists() {
            assert!(Instant::now() < deadline, "the search never reached --grep");
            std::thread::sleep(Duration::from_millis(20));
        }
        meanwhile();
        assert!(!search.is_finished(), "the search ended before the switch; the test proves nothing");
        std::fs::write(&release, "").unwrap();
        search.join().unwrap()
    })
}

#[test]
fn a_branch_switch_during_a_search_does_not_change_its_current_branch_marks() {
    let tmp = tempfile::tempdir().unwrap();
    let (dir, query, serial, repo) = diverged_repo(tmp.path());
    let concurrent = search_with(tmp.path(), &repo, &query, || {
        git(&dir, &["checkout", "-q", "other"]);
        let head = repo.log(&LogQuery { branch: Some("HEAD".into()), limit: 1, ..Default::default() }).unwrap();
        assert_eq!(head[0].on_current_branch, Some(true));
        git(&dir, &["checkout", "-q", "main"]);
    });
    assert_eq!(marks(concurrent), serial);
}

#[test]
fn a_search_that_ends_on_another_branch_caches_marks_for_the_branch_it_started_on() {
    let tmp = tempfile::tempdir().unwrap();
    let (dir, query, serial, repo) = diverged_repo(tmp.path());
    let concurrent = search_with(tmp.path(), &repo, &query, || {
        git(&dir, &["checkout", "-q", "other"]);
    });
    git(&dir, &["checkout", "-q", "main"]);
    // The search started on `main`: its rows, and the view cached under `main`'s refs, carry `main`'s marks.
    let cached = marks(repo.log(&query).unwrap());
    assert_eq!((marks(concurrent), cached), (serial.clone(), serial));
    // The second query was served from the cache: Git searched once.
    assert_eq!(std::fs::read_to_string(tmp.path().join("grep-runs")).unwrap().lines().count(), 1);
}

#[test]
fn a_full_query_marks_the_head_its_decorations_show() {
    let tmp = tempfile::tempdir().unwrap();
    let (dir, query, serial, repo) = diverged_repo(tmp.path());
    let query = LogQuery { summary_only: false, ..query };
    let concurrent = search_with(tmp.path(), &repo, &query, || {
        git(&dir, &["checkout", "-q", "other"]);
    });
    let head = concurrent.iter().find(|c| c.refs.iter().any(|r| r == "HEAD")).unwrap();
    assert_eq!(head.message.trim(), "commit 3");
    assert_eq!(marks(concurrent), serial);
}
