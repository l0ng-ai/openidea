//! A long file history walk must not hold the log index while Git runs: commit details and
//! one-commit queries (inline blame, the blame popup) share that index.
#![cfg(unix)]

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
