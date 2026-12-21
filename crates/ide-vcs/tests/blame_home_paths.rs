//! Annotate reads `~/` paths in Git configuration as Git does: from the user's home directory.

use ide_vcs::Repo;
use std::path::{Path, PathBuf};
use std::process::Command;

fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git").current_dir(dir).args(args).output().unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}

/// A repository where `second` reformats the line `first` added.
fn reformatted(home: &Path, name: &str) -> (PathBuf, String, String) {
    let dir = home.join(name);
    std::fs::create_dir(&dir).unwrap();
    git(&dir, &["init", "-q", "-b", "main"]);
    for (k, v) in [("user.name", "Test User"), ("user.email", "test@example.com"), ("commit.gpgsign", "false")] {
        git(&dir, &["config", k, v]);
    }
    let commit = |text: &str| {
        std::fs::write(dir.join("a.txt"), text).unwrap();
        git(&dir, &["commit", "-qam", "change"]);
        git(&dir, &["rev-parse", "HEAD"])
    };
    std::fs::write(dir.join("a.txt"), "").unwrap();
    git(&dir, &["add", "a.txt"]);
    let first = commit("one\n");
    let second = commit("  one\n");
    (dir, first, second)
}

fn repo(dir: &Path, trusted: bool) -> Repo {
    let repo = Repo::discover(dir).unwrap().expect("repository found");
    repo.set_execution_allowed(trusted);
    repo
}

fn blamed(repo: &Repo, dir: &Path) -> (String, String) {
    let line = repo.blame(&dir.join("a.txt"), None, None, encoding_rs::UTF_8).unwrap().remove(0);
    (line.commit, line.author)
}

/// The commit and author `git blame` gives the line, for comparison.
fn git_blamed(dir: &Path) -> (String, String) {
    let out = git(dir, &["blame", "--porcelain", "a.txt"]);
    let commit = out.split(' ').next().unwrap().to_owned();
    let author = out.lines().find_map(|l| l.strip_prefix("author ")).unwrap().to_owned();
    (commit, author)
}

#[test]
fn paths_under_the_home_directory_are_read_from_it() {
    let tmp = tempfile::tempdir().unwrap();
    let home = ide_core::canonicalize(tmp.path()).unwrap();
    // SAFETY: this test binary has a single test, so no other thread reads the environment.
    unsafe {
        std::env::set_var("HOME", &home);
        std::env::set_var("GIT_CONFIG_NOSYSTEM", "1");
        std::env::remove_var("GIT_CONFIG_GLOBAL");
        std::env::remove_var("XDG_CONFIG_HOME");
    }

    // `blame.ignoreRevsFile`: the listed commit gives its line back, trusted or not.
    let (dir, first, second) = reformatted(&home, "ignore-revs");
    std::fs::write(home.join("ignore-revs.txt"), format!("{second}\n")).unwrap();
    git(&dir, &["config", "blame.ignoreRevsFile", "~/ignore-revs.txt"]);
    assert_eq!(git_blamed(&dir).0, first);
    assert_eq!(blamed(&repo(&dir, true), &dir).0, first);
    assert_eq!(blamed(&repo(&dir, false), &dir).0, first);
    // Ignoring another commit adds it to that list, not to a `~` directory in the worktree.
    repo(&dir, true).ignore_blame_revision(&first).unwrap();
    assert_eq!(std::fs::read_to_string(home.join("ignore-revs.txt")).unwrap(), format!("{second}\n{first}\n"));
    assert!(!dir.join("~").exists());

    // Git keeps the home directory for `~//`, too.
    let (dir, first, second) = reformatted(&home, "double-slash");
    std::fs::write(home.join("double-slash.txt"), format!("{second}\n")).unwrap();
    git(&dir, &["config", "blame.ignoreRevsFile", "~//double-slash.txt"]);
    assert_eq!(git_blamed(&dir).0, first);
    assert_eq!(blamed(&repo(&dir, true), &dir).0, first);

    // `mailmap.file`: an edit shows on the next blame of the unchanged revision.
    let (dir, ..) = reformatted(&home, "mailmap");
    git(&dir, &["config", "mailmap.file", "~/authors.map"]);
    let repo = repo(&dir, true);
    assert_eq!(blamed(&repo, &dir).1, "Test User");
    std::fs::write(home.join("authors.map"), "Mapped Name <test@example.com>\n").unwrap();
    assert_eq!(git_blamed(&dir).1, "Mapped Name");
    assert_eq!(blamed(&repo, &dir).1, "Mapped Name");
}
