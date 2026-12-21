//! Renames that only change letter case, staged on a disk that ignores case: both names are one file.

use ide_vcs::*;
use std::path::{Path, PathBuf};
use std::process::Command;

const HEAD_TEXT: &str = "one\ntwo\nthree\n";
const EDITED: &str = "one\nTWO\nthree\n";

struct Rename {
    old: &'static str,
    new: &'static str,
    edited: bool,
}

const RENAMES: [Rename; 4] = [
    Rename { old: "readme.md", new: "README.md", edited: false },
    Rename { old: "readme.md", new: "README.md", edited: true },
    Rename { old: "top/dir/sub/x.txt", new: "top/DIR/sub/x.txt", edited: false },
    Rename { old: "top/dir/sub/x.txt", new: "top/DIR/sub/x.txt", edited: true },
];

struct Fixture {
    _tmp: tempfile::TempDir,
    base: PathBuf,
    dir: PathBuf,
}

impl Fixture {
    /// `None`, with a message, where the temporary folder is on a case-sensitive disk.
    fn new(rename: &Rename) -> Option<Self> {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        std::fs::write(base.join("probe"), "").unwrap();
        if !base.join("PROBE").exists() {
            eprintln!("the temporary folder is on a case-sensitive disk; skipping");
            return None;
        }
        let dir = base.join("work");
        std::fs::create_dir(&dir).unwrap();
        let fx = Fixture { _tmp: tmp, base, dir };
        fx.git(&["init", "-q", "-b", "main"]);
        for (key, value) in [
            ("user.name", "Test"),
            ("user.email", "test@example.com"),
            ("commit.gpgsign", "false"),
            ("core.autocrlf", "false"),
        ] {
            fx.git(&["config", key, value]);
        }
        fx.write(rename.old, HEAD_TEXT);
        fx.write("other.txt", "other\n");
        fx.git(&["add", "."]);
        fx.git(&["commit", "-q", "-m", "base"]);
        // `git mv dir DIR` fails on such a disk, and a file's rename would keep the folder's spelling.
        let top = |path: &'static str| if path.contains('/') { &path[..7] } else { path };
        fx.git(&["mv", top(rename.old), "moving"]);
        fx.git(&["mv", "moving", top(rename.new)]);
        if rename.edited {
            fx.write(rename.new, EDITED);
        }
        fx.write("other.txt", "changed\n");
        Some(fx)
    }
    fn git(&self, args: &[&str]) -> String {
        let out = Command::new("git").current_dir(&self.dir).args(args).output().unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).trim_end().to_owned()
    }
    fn write(&self, rel: &str, text: &str) {
        std::fs::create_dir_all(self.path(rel).parent().unwrap()).unwrap();
        std::fs::write(self.path(rel), text).unwrap();
    }
    fn path(&self, rel: &str) -> PathBuf {
        self.dir.join(rel)
    }
    fn repo(&self) -> Repo {
        let repo = Repo::discover(&self.dir).unwrap().unwrap();
        repo.set_execution_allowed(true);
        repo
    }
    fn both(&self, rename: &Rename) -> [PathBuf; 2] {
        [self.path(rename.new), self.path(rename.old)]
    }
    fn index(&self) -> Vec<String> {
        self.git(&["ls-files"]).lines().map(str::to_owned).collect()
    }
    fn spelled(&self, rel: &str) -> bool {
        let mut dir = self.dir.clone();
        rel.split('/').all(|part| {
            let found = std::fs::read_dir(&dir).unwrap().any(|entry| entry.unwrap().file_name() == part);
            dir.push(part);
            found
        })
    }
    fn assert_as_in_head(&self, rename: &Rename, step: &str) {
        let Rename { old, edited, .. } = rename;
        assert_eq!(self.git(&["status", "--short"]), " M other.txt", "{step}: {old}, edited {edited}");
        assert_eq!(std::fs::read_to_string(self.path(old)).unwrap(), HEAD_TEXT, "{step}: {old}");
        assert!(self.spelled(old), "{step}: {old} has its old name on disk again");
    }
    fn assert_renamed(&self, rename: &Rename, step: &str) {
        let Rename { old, new, edited } = rename;
        let state = if *edited { "RM" } else { "R " };
        let expected = format!("{state} {old} -> {new}");
        let status = self.git(&["status", "--short"]);
        assert!(status.lines().any(|line| line == expected), "{step}: want {expected:?}, got {status:?}");
        let text = if *edited { EDITED } else { HEAD_TEXT };
        assert_eq!(std::fs::read_to_string(self.path(new)).unwrap(), text, "{step}: {new}");
        assert!(self.spelled(new), "{step}: {new} has its new name on disk");
    }
}

fn for_each(test: impl Fn(&Fixture, &Rename)) {
    for rename in &RENAMES {
        if let Some(fx) = Fixture::new(rename) {
            fx.assert_renamed(rename, "fixture");
            test(&fx, rename);
        }
    }
}

#[test]
fn rollback_restores_the_file_and_its_name() {
    for_each(|fx, rename| {
        let repo = fx.repo();
        let paths = fx.both(rename);
        repo.unstage(&paths).unwrap();
        repo.discard(&paths).unwrap();
        fx.assert_as_in_head(rename, "rollback");
    });
}

#[test]
fn rollback_of_one_file_of_a_renamed_folder_leaves_the_others_renamed() {
    let Some(fx) = Fixture::new(&RENAMES[2]) else { return };
    fx.write("top/DIR/second.txt", "second\n");
    fx.git(&["add", "top/DIR/second.txt", "other.txt"]);
    fx.git(&["commit", "-q", "-m", "second"]);
    fx.git(&["mv", "top/DIR", "moving"]);
    fx.git(&["mv", "moving", "top/dir"]);
    let repo = fx.repo();
    let paths = [fx.path("top/dir/second.txt"), fx.path("top/DIR/second.txt")];
    repo.unstage(&paths).unwrap();
    repo.discard(&paths).unwrap();
    assert_eq!(fx.git(&["status", "--short"]), "R  top/DIR/sub/x.txt -> top/dir/sub/x.txt");
    assert_eq!(std::fs::read_to_string(fx.path("top/dir/second.txt")).unwrap(), "second\n");
    assert_eq!(std::fs::read_to_string(fx.path("top/dir/sub/x.txt")).unwrap(), HEAD_TEXT);
}

#[test]
fn rollback_before_unstaging_never_deletes_the_file() {
    for_each(|fx, rename| {
        fx.repo().discard(&fx.both(rename)).unwrap();
        assert_eq!(std::fs::read_to_string(fx.path(rename.new)).unwrap(), HEAD_TEXT);
        assert_eq!(
            fx.git(&["diff", "--cached", "--name-status", "-M"]),
            format!("R100\t{}\t{}", rename.old, rename.new)
        );
    });
}

#[test]
fn unstage_takes_both_names_back_to_head() {
    for names in [&[0, 1][..], &[0], &[1]] {
        for_each(|fx, rename| {
            let paths: Vec<_> = names.iter().map(|&name| fx.both(rename)[name].clone()).collect();
            fx.repo().unstage(&paths).unwrap();
            assert_eq!(fx.git(&["diff", "--cached", "--name-status"]), "", "{paths:?}");
            let text = if rename.edited { EDITED } else { HEAD_TEXT };
            assert_eq!(std::fs::read_to_string(fx.path(rename.new)).unwrap(), text);
        });
    }
}

#[test]
fn a_commit_without_the_rename_leaves_it_staged() {
    for_each(|fx, rename| {
        for exclude in [fx.both(rename).to_vec(), vec![fx.path(rename.new)]] {
            fx.write("other.txt", &format!("changed {}\n", exclude.len()));
            let options = CommitOptions {
                run_hooks: true,
                stage: vec![fx.path("other.txt").into()],
                exclude: exclude.iter().map(Into::into).collect(),
                ..CommitOptions::default()
            };
            fx.repo().commit_with("other", &options, &|_| Ok(encoding_rs::UTF_8)).unwrap();
            assert_eq!(fx.git(&["show", "--format=", "--name-status", "--no-renames", "HEAD"]), "M\tother.txt");
            assert_eq!(fx.git(&["ls-tree", "-r", "--name-only", "HEAD", rename.old]), rename.old);
            fx.assert_renamed(rename, "commit");
        }
    });
}

#[test]
fn shelve_and_unshelve_take_the_rename_along() {
    for_each(|fx, rename| {
        for paths in [fx.both(rename).to_vec(), vec![fx.path(rename.new)]] {
            let repo = fx.repo();
            let shelf = fx.base.join("shelf");
            let entry = repo.shelve(&shelf, "rename", &paths).unwrap();
            fx.assert_as_in_head(rename, "shelve");
            let outcome = repo.unshelve(&shelf, &entry.id, true).unwrap();
            assert!(outcome.conflicts.is_empty());
            fx.assert_renamed(rename, "unshelve");
            assert!(shelf::list(&shelf).unwrap().is_empty());
            assert_eq!(fx.git(&["diff", "--name-only", "--", "other.txt"]), "other.txt");
        }

        let repo = fx.repo();
        let shelf = fx.base.join("combined");
        let part = shelf::ShelfCapture::capture(&repo, &fx.base, &fx.both(rename)).unwrap();
        let entry = shelf::save_combined(&shelf, &fx.base, "rename", std::slice::from_ref(&part)).unwrap();
        part.revert(&repo).unwrap();
        fx.assert_as_in_head(rename, "combined shelve");
        for selection in shelf::selections(&shelf, &entry.id, None).unwrap() {
            selection.apply(&repo).unwrap();
        }
        fx.assert_renamed(rename, "combined unshelve");
    });
}

#[test]
fn an_unshelve_that_fails_leaves_the_file_and_the_shelf() {
    for_each(|fx, rename| {
        let repo = fx.repo();
        let shelf = fx.base.join("shelf");
        fx.write("new.txt", "shelved\n");
        let mut paths = fx.both(rename).to_vec();
        paths.push(fx.path("new.txt"));
        let entry = repo.shelve(&shelf, "rename", &paths).unwrap();
        fx.write("new.txt", "in the way\n");
        repo.unshelve(&shelf, &entry.id, true).unwrap_err();
        assert_eq!(std::fs::read_to_string(fx.path(rename.old)).unwrap(), HEAD_TEXT);
        assert_eq!(std::fs::read_to_string(fx.path("new.txt")).unwrap(), "in the way\n");
        assert_eq!(shelf::list(&shelf).unwrap().len(), 1);
        assert_eq!(fx.git(&["diff", "--cached", "--name-status"]), "");

        // The file the rename starts from has local edits, so its old content cannot be taken away.
        std::fs::remove_file(fx.path("new.txt")).unwrap();
        fx.write(rename.old, "one\ntwo\nlocal\n");
        repo.unshelve(&shelf, &entry.id, true).unwrap_err();
        assert_eq!(std::fs::read_to_string(fx.path(rename.old)).unwrap(), "one\ntwo\nlocal\n");
        assert_eq!(shelf::list(&shelf).unwrap().len(), 1);
    });
}

#[test]
fn create_patch_has_the_rename_and_its_preview_applies() {
    for_each(|fx, rename| {
        let repo = fx.repo();
        let shelf = fx.base.join("shelf");
        let patch = repo.create_patch(&fx.both(rename), false).unwrap();
        for name in [rename.old, rename.new] {
            assert!(patch.contains(name), "{name}: {patch}");
        }
        let entry = repo.shelve(&shelf, "rename", &fx.both(rename)).unwrap();
        let patch = shelf::patch_of(&shelf, &entry.id).unwrap();
        let preview = repo.patch_preview(&patch).unwrap();
        assert_eq!(preview.len(), 2);
        assert!(preview.iter().all(|file| file.applies), "{preview:#?}");
    });
}

#[test]
fn a_rename_git_has_not_been_told_about_stays_the_file_of_the_index() {
    for_each(|fx, rename| {
        fx.git(&["reset", "-q", "HEAD"]);
        let repo = fx.repo();
        let on_disk = fx.path(rename.new);
        if rename.edited {
            let status = repo.status().unwrap();
            let file = status.iter().find(|file| file.rel_path == rename.old).unwrap();
            assert_eq!((file.path.0.as_path(), file.unstaged), (Path::new(&on_disk), Some(ChangeKind::Modified)));
            repo.discard(&[on_disk]).unwrap();
        }
        assert_eq!(std::fs::read_to_string(fx.path(rename.old)).unwrap(), HEAD_TEXT);
        assert_eq!(fx.git(&["status", "--short"]), " M other.txt");
        assert!(fx.index().contains(&rename.old.to_owned()));
    });
}

#[test]
fn status_paths_finds_modified_file_with_different_disk_case() {
    for_each(|fx, rename| {
        if !rename.edited {
            return;
        }
        fx.git(&["reset", "-q", "HEAD"]);
        let on_disk = fx.path(rename.new);
        let dir_scope = rename.new.contains('/').then(|| {
            fx.write("top/DIR/untracked.txt", "new\n");
            fx.path("top/DIR")
        });
        for cli in [false, true] {
            let repo = fx.repo();
            repo.set_cli_status(cli);
            let scoped = repo.status_paths(std::slice::from_ref(&on_disk)).unwrap();
            let file = scoped
                .iter()
                .find(|file| file.rel_path == rename.old)
                .unwrap_or_else(|| panic!("cli={cli}: status_paths({on_disk:?}) missed {} -> {scoped:?}", rename.old));
            assert_eq!((file.path.0.as_path(), file.unstaged), (on_disk.as_path(), Some(ChangeKind::Modified)));
            if let Some(dir) = &dir_scope {
                let scoped_dir = repo.status_paths(std::slice::from_ref(dir)).unwrap();
                assert!(
                    scoped_dir.iter().any(|f| f.rel_path == rename.old && f.unstaged == Some(ChangeKind::Modified)),
                    "cli={cli}: dir status_paths({dir:?}) missed {} -> {scoped_dir:?}",
                    rename.old
                );
                assert!(
                    scoped_dir
                        .iter()
                        .any(|f| f.path.0 == fx.path("top/DIR/untracked.txt")
                            && f.unstaged == Some(ChangeKind::Untracked)),
                    "cli={cli}: dir status_paths({dir:?}) missed untracked file -> {scoped_dir:?}"
                );
            }
        }
    });
}
