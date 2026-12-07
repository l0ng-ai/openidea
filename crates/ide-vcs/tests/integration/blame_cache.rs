//! Blame of edited text: the revision is blamed once, and the editor's lines are mapped onto
//! that blame with the gutter's line diff.

use ide_vcs::Repo;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

const UTF8: &encoding_rs::Encoding = encoding_rs::UTF_8;

fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .current_dir(dir)
        .args(["-c", "init.defaultBranch=main"])
        .args(args)
        .output()
        .expect("git runs");
    assert!(out.status.success(), "git {args:?} failed: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

struct Fixture {
    _tmp: tempfile::TempDir,
    dir: PathBuf,
    log: PathBuf,
    /// While this file exists, the first `git blame` sleeps it out before running.
    slow: PathBuf,
    wrapper: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let dir = dunce::canonicalize(tmp.path()).unwrap().join("work");
        std::fs::create_dir(&dir).unwrap();
        git(&dir, &["init", "-q"]);
        for (k, v) in [("user.name", "Test User"), ("user.email", "test@example.com"), ("core.autocrlf", "false")] {
            git(&dir, &["config", k, v]);
        }
        let log = tmp.path().join("blames.log");
        let slow = tmp.path().join("slow");
        let wrapper = tmp.path().join("git");
        let real =
            String::from_utf8(Command::new("sh").args(["-c", "command -v git"]).output().unwrap().stdout).unwrap();
        std::fs::write(
            &wrapper,
            format!(
                "#!/bin/sh\ncase \" $* \" in *' blame '*)\n  echo \"$*\" >> '{log}'\n  if [ -f '{slow}' ]; then rm -f '{slow}'; sleep 5; fi;;\nesac\nexec '{real}' \"$@\"\n",
                log = log.display(),
                slow = slow.display(),
                real = real.trim()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o755)).unwrap();
        Self { _tmp: tmp, dir, log, slow, wrapper }
    }

    fn commit(&self, rel: &str, content: &str, message: &str) -> String {
        std::fs::write(self.dir.join(rel), content).unwrap();
        git(&self.dir, &["add", "-A"]);
        git(&self.dir, &["commit", "-q", "-m", message]);
        git(&self.dir, &["rev-parse", "HEAD"])
    }

    fn repo(&self) -> Repo {
        let repo = Repo::discover(&self.dir).unwrap().expect("repository found");
        repo.set_execution_allowed(true);
        repo.set_git_executable(Some(&self.wrapper));
        repo
    }

    /// `git blame` processes started so far.
    fn blames(&self) -> usize {
        std::fs::read_to_string(&self.log).map(|log| log.lines().count()).unwrap_or(0)
    }
}

fn commits(repo: &Repo, path: &Path, text: Option<&str>) -> Vec<String> {
    repo.blame(path, text, None, UTF8).unwrap().into_iter().map(|line| line.commit).collect()
}

fn uncommitted() -> String {
    "0".repeat(40)
}

#[test]
fn pauses_in_typing_reuse_the_revisions_blame() {
    let fx = Fixture::new();
    let first = fx.commit("a.txt", "one\ntwo\nthree\n", "first");
    let second = fx.commit("a.txt", "one\nTWO\nthree\n", "second");
    let repo = fx.repo();
    let path = fx.dir.join("a.txt");

    assert_eq!(commits(&repo, &path, None), [first.as_str(), second.as_str(), first.as_str()]);
    let mut text = String::from("one\nTWO\nthree\n");
    for pause in 0..10 {
        text.push_str(&format!("typed {pause}\n"));
        let lines = commits(&repo, &path, Some(&text));
        assert_eq!(lines[..3], [first.as_str(), second.as_str(), first.as_str()]);
        assert!(lines[3..].iter().all(|c| *c == uncommitted()), "pause {pause}: {lines:?}");
    }
    assert_eq!(fx.blames(), 1, "one git blame for opening the file and 10 pauses");
}

#[test]
fn edited_inserted_and_deleted_lines_map_onto_the_revision() {
    let fx = Fixture::new();
    let first = fx.commit("a.txt", "a\nb\nc\nd\ne\n", "first");
    let second = fx.commit("a.txt", "a\nB\nc\nd\ne\n", "second");
    let repo = fx.repo();
    let path = fx.dir.join("a.txt");
    let none = uncommitted();

    // Edited line.
    assert_eq!(
        commits(&repo, &path, Some("a\nB\nc!\nd\ne\n")),
        [first.as_str(), second.as_str(), none.as_str(), first.as_str(), first.as_str()]
    );
    // Inserted lines, at the top, in the middle and at the end without a final newline.
    assert_eq!(
        commits(&repo, &path, Some("new\na\nB\nx\ny\nc\nd\ne\nend")),
        [
            none.as_str(),
            first.as_str(),
            second.as_str(),
            none.as_str(),
            none.as_str(),
            first.as_str(),
            first.as_str(),
            first.as_str(),
            none.as_str()
        ]
    );
    // Deleted lines keep the commits of the lines around them.
    assert_eq!(commits(&repo, &path, Some("a\nc\ne\n")), [first.as_str(), first.as_str(), first.as_str()]);
    assert_eq!(commits(&repo, &path, Some("")), Vec::<String>::new());
    // Edits and deletes together.
    assert_eq!(
        commits(&repo, &path, Some("a\nB\nC\ne\n")),
        [first.as_str(), second.as_str(), none.as_str(), first.as_str()]
    );
    assert_eq!(fx.blames(), 1);
}

#[test]
fn a_file_not_in_head_is_all_uncommitted_without_git_blame() {
    let fx = Fixture::new();
    fx.commit("a.txt", "a\n", "first");
    let repo = fx.repo();
    std::fs::write(fx.dir.join("new.txt"), "x\ny\n").unwrap();
    git(&fx.dir, &["add", "new.txt"]);
    let lines = repo.blame(&fx.dir.join("new.txt"), Some("x\ny\nz\n"), None, UTF8).unwrap();
    assert_eq!(lines.len(), 3);
    assert!(lines.iter().all(|l| l.commit == uncommitted() && l.author == "Not Committed Yet"));
    assert_eq!(fx.blames(), 0);
}

#[test]
fn a_new_head_blames_again() {
    let fx = Fixture::new();
    let first = fx.commit("a.txt", "one\ntwo\n", "first");
    let repo = fx.repo();
    let path = fx.dir.join("a.txt");
    assert_eq!(
        commits(&repo, &path, Some("one\ntwo\nthree\n")),
        [first.as_str(), first.as_str(), uncommitted().as_str()]
    );
    let second = fx.commit("a.txt", "one\ntwo\nthree\n", "second");
    assert_eq!(commits(&repo, &path, Some("one\ntwo\nthree\n")), [first.as_str(), first.as_str(), second.as_str()]);
    assert_eq!(fx.blames(), 2);
}

#[test]
fn ignoring_a_revision_blames_again() {
    let fx = Fixture::new();
    let first = fx.commit("a.txt", "one\ntwo\n", "first");
    let second = fx.commit("a.txt", "one\nTwo\n", "second");
    let repo = fx.repo();
    let path = fx.dir.join("a.txt");
    assert_eq!(commits(&repo, &path, None), [first.as_str(), second.as_str()]);
    repo.ignore_blame_revision(&second).unwrap();
    assert_eq!(commits(&repo, &path, None), [first.as_str(), first.as_str()]);
}

#[test]
fn concurrent_requests_for_the_same_file_share_one_git_blame() {
    let fx = Fixture::new();
    let first = fx.commit("a.txt", "one\ntwo\n", "first");
    let repo = std::sync::Arc::new(fx.repo());
    let path = fx.dir.join("a.txt");
    std::fs::write(&fx.slow, "").unwrap();
    let threads: Vec<_> = (0..3)
        .map(|i| {
            let (repo, path) = (repo.clone(), path.clone());
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(200 * i));
                commits(&repo, &path, Some(&format!("one\ntwo\nedit {i}\n")))
            })
        })
        .collect();
    for thread in threads {
        assert_eq!(thread.join().unwrap(), [first.as_str(), first.as_str(), uncommitted().as_str()]);
    }
    assert_eq!(fx.blames(), 1);
}

#[test]
fn a_request_for_a_newer_head_cancels_the_running_blame() {
    let fx = Fixture::new();
    fx.commit("a.txt", "one\n", "first");
    let repo = std::sync::Arc::new(fx.repo());
    let path = fx.dir.join("a.txt");
    std::fs::write(&fx.slow, "").unwrap();
    let start = Instant::now();
    let stale = {
        let (repo, path) = (repo.clone(), path.clone());
        std::thread::spawn(move || commits(&repo, &path, Some("one\ntwo\n")))
    };
    while fx.blames() == 0 {
        std::thread::sleep(Duration::from_millis(20));
    }
    let second = fx.commit("a.txt", "one\ntwo\n", "second");
    let first = git(&fx.dir, &["rev-parse", "HEAD~"]);
    assert_eq!(commits(&repo, &path, Some("one\ntwo\n")), [first.as_str(), second.as_str()]);
    // The first caller gets the blame of the HEAD it now has, without waiting out the stale one.
    assert_eq!(stale.join().unwrap(), [first.as_str(), second.as_str()]);
    assert!(start.elapsed() < Duration::from_secs(4), "{:?}", start.elapsed());
}

#[test]
fn the_merge_views_revisions_of_one_file_do_not_cancel_each_other() {
    let fx = Fixture::new();
    let first = fx.commit("a.txt", "one\nthree\n", "first");
    git(&fx.dir, &["checkout", "-q", "-b", "feature"]);
    let feature = fx.commit("a.txt", "one\nfeature\nthree\n", "feature");
    git(&fx.dir, &["checkout", "-q", "main"]);
    let main = fx.commit("a.txt", "one\nmain\nthree\n", "main");
    let repo = std::sync::Arc::new(fx.repo());
    let path = fx.dir.join("a.txt");
    std::fs::write(&fx.slow, "").unwrap();
    let theirs = {
        let (repo, path, feature) = (repo.clone(), path.clone(), feature.clone());
        std::thread::spawn(move || {
            let lines = repo.blame(&path, Some("one\nfeature\nthree\n"), Some(&feature), UTF8).unwrap();
            lines.into_iter().map(|l| l.commit).collect::<Vec<_>>()
        })
    };
    while fx.blames() == 0 {
        std::thread::sleep(Duration::from_millis(20));
    }
    assert_eq!(commits(&repo, &path, Some("one\nmain\nthree\n")), [first.as_str(), main.as_str(), first.as_str()]);
    assert_eq!(theirs.join().unwrap(), [first.as_str(), feature.as_str(), first.as_str()]);
    assert_eq!(fx.blames(), 2);
}

#[test]
fn a_changed_mailmap_drops_the_kept_blame() {
    let fx = Fixture::new();
    fx.commit("a.txt", "one\n", "first");
    let repo = fx.repo();
    let path = fx.dir.join("a.txt");
    let author = |repo: &Repo| repo.blame(&path, Some("one\ntwo\n"), None, UTF8).unwrap()[0].author.clone();
    assert_eq!(author(&repo), "Test User");
    std::fs::write(fx.dir.join(".mailmap"), "Mapped Name <test@example.com>\n").unwrap();
    repo.forget_blames_on_change(&[fx.dir.join("src/other.txt")]);
    assert_eq!(fx.blames(), 1);
    repo.forget_blames_on_change(&[fx.dir.join(".mailmap")]);
    assert_eq!(author(&repo), "Mapped Name");
    assert_eq!(fx.blames(), 2);
    // Git metadata: a config change in the repository's git directory.
    repo.forget_blames_on_change(&[fx.dir.join(".git/config")]);
    author(&repo);
    assert_eq!(fx.blames(), 3);
}

#[test]
fn concurrent_requests_with_other_annotate_options_both_finish() {
    use ide_core::workflow_settings::{GitAnnotateMovement, GitAnnotateSettings};
    let fx = Fixture::new();
    let first = fx.commit("a.txt", "one\ntwo\n", "first");
    let repo = std::sync::Arc::new(fx.repo());
    let path = fx.dir.join("a.txt");
    std::fs::write(&fx.slow, "").unwrap();
    let options = |ignore_whitespace, movement| GitAnnotateSettings { ignore_whitespace, movement };
    let threads: Vec<_> = [options(false, GitAnnotateMovement::None), options(true, GitAnnotateMovement::WithinFile)]
        .into_iter()
        .map(|options| {
            let (repo, path) = (repo.clone(), path.clone());
            std::thread::spawn(move || {
                let lines = repo.blame_with_options(&path, Some("one\ntwo\n"), None, UTF8.into(), options).unwrap();
                lines.into_iter().map(|l| l.commit).collect::<Vec<_>>()
            })
        })
        .collect();
    for thread in threads {
        assert_eq!(thread.join().unwrap(), [first.as_str(), first.as_str()]);
    }
    assert_eq!(fx.blames(), 2);
}

#[test]
fn a_request_after_the_inputs_changed_does_not_share_the_running_blame() {
    let fx = Fixture::new();
    fx.commit("a.txt", "one\n", "first");
    let repo = std::sync::Arc::new(fx.repo());
    let path = fx.dir.join("a.txt");
    std::fs::write(&fx.slow, "").unwrap();
    let stale = {
        let (repo, path) = (repo.clone(), path.clone());
        std::thread::spawn(move || repo.blame(&path, Some("one\n"), None, UTF8).unwrap()[0].author.clone())
    };
    while fx.blames() == 0 {
        std::thread::sleep(Duration::from_millis(20));
    }
    std::fs::write(fx.dir.join(".mailmap"), "Mapped Name <test@example.com>\n").unwrap();
    repo.forget_blames_on_change(&[fx.dir.join(".mailmap")]);
    assert_eq!(repo.blame(&path, Some("one\n"), None, UTF8).unwrap()[0].author, "Mapped Name");
    stale.join().unwrap();
    assert_eq!(fx.blames(), 2);
}

#[test]
fn a_clean_filter_that_changes_the_blob_still_blames_the_revision() {
    let fx = Fixture::new();
    git(&fx.dir, &["config", "filter.mark.clean", "sed 's/^/>/'"]);
    std::fs::write(fx.dir.join(".gitattributes"), "a.txt filter=mark\n").unwrap();
    let first = fx.commit("a.txt", "one\ntwo\n", "first");
    let repo = fx.repo();
    let blob = git(&fx.dir, &["cat-file", "blob", "HEAD:a.txt"]);
    assert_eq!(blob, ">one\n>two");
    let lines = commits(&repo, &fx.dir.join("a.txt"), Some(">one\n>two\nnew\n"));
    assert_eq!(lines, [first.as_str(), first.as_str(), uncommitted().as_str()]);
    // `--contents` with the blob ran the filter again, so the revision itself was blamed.
    assert_eq!(fx.blames(), 2);
}

#[test]
fn a_clean_filter_that_drops_a_line_still_blames_the_revision() {
    let fx = Fixture::new();
    let first = fx.commit("a.txt", "one\n", "first");
    // Set up after the commits, so the blob keeps both lines and only `--contents` loses one.
    let second = fx.commit("a.txt", "one\ntwo\n", "second");
    git(&fx.dir, &["config", "filter.drop.clean", "sed 1d"]);
    std::fs::write(fx.dir.join(".git/info/attributes"), "a.txt filter=drop\n").unwrap();
    let repo = fx.repo();
    let lines = commits(&repo, &fx.dir.join("a.txt"), Some("one\ntwo\n"));
    assert_eq!(lines, [first.as_str(), second.as_str()]);
}

#[test]
fn a_clean_filter_that_rejects_the_blob_still_blames_the_revision() {
    let fx = Fixture::new();
    let first = fx.commit("a.txt", "one\ntwo\n", "first");
    git(&fx.dir, &["config", "filter.strict.clean", "grep -q '^HEADER' && sed 1d"]);
    git(&fx.dir, &["config", "filter.strict.required", "true"]);
    std::fs::write(fx.dir.join(".git/info/attributes"), "a.txt filter=strict\n").unwrap();
    let repo = fx.repo();
    let lines = commits(&repo, &fx.dir.join("a.txt"), Some("one\ntwo\nthree\n"));
    assert_eq!(lines, [first.as_str(), first.as_str(), uncommitted().as_str()]);
}
