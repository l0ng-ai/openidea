//! Issue #7433: a path added here and not committed yet, while the repository has one of the same
//! name, has no revision for `svn -r REV path` (E195002). Its revisions are read as `path@REV`.

use crate::common;

use common::*;
use ide_core::CancellationToken;
use ide_svn::WorkingCopy;
use ide_vcs::{Backend, LogQuery};
use std::path::PathBuf;

/// The repository gets `AGENTS.md` and `docs/a.txt` in the revision returned; `wc`, checked out
/// before that, adds its own `AGENTS.md` and `docs/b.txt`, and with `update` then updates.
fn added_on_both_sides(r: &Repo, update: bool) -> (WorkingCopy, u64) {
    let other = r.checkout("other");
    let wc = r.checkout("wc");
    common::write(&other, "AGENTS.md", "theirs\n");
    common::write(&other, "docs/a.txt", "a\n");
    r.svn(other.root(), &["add", "-q", "AGENTS.md", "docs"]);
    r.svn(other.root(), &["commit", "-q", "-m", "theirs"]);
    common::write(&wc, "AGENTS.md", "mine\n");
    common::write(&wc, "docs/b.txt", "b\n");
    r.svn(wc.root(), &["add", "-q", "AGENTS.md", "docs"]);
    if update {
        r.svn(wc.root(), &["update", "-q", "--accept", "postpone"]);
        assert!(svn_status(r, &wc).contains("incoming file add"), "{}", svn_status(r, &wc));
    }
    let head = r.svn(wc.root(), &["info", "--show-item", "revision", &r.url]).trim().parse().unwrap();
    (wc, head)
}

fn history(wc: &WorkingCopy, path: PathBuf) -> usize {
    let query = LogQuery { limit: 10, path: Some(path.into()), ..Default::default() };
    wc.log(&query, &CancellationToken::new()).unwrap().len()
}

fn patch(wc: &WorkingCopy, path: &std::path::Path, rev: &str) -> String {
    wc.working_tree_patch(Some(path), Some(rev), 4096, &CancellationToken::new()).unwrap()
}

#[test]
fn a_revision_of_a_file_added_here_is_the_repository_s() {
    for update in [false, true] {
        let Some(r) = common::repo() else { return };
        let (wc, head) = added_on_both_sides(&r, update);
        let file = wc.root().join("AGENTS.md");
        let (now, before) = (head.to_string(), (head - 1).to_string());
        let (now, before) = (Some(now.as_str()), Some(before.as_str()));

        assert_eq!(wc.file_at(&file, now, utf8()).unwrap().as_deref(), Some("theirs\n"), "{update}");
        assert_eq!(wc.file_mode_at(&file, now).unwrap().as_deref(), Some("100644"), "{update}");
        assert_eq!(wc.file_size_at(&file, now).unwrap(), Some(7), "{update}");
        // Not there yet: that side of the diff is empty.
        assert_eq!(wc.file_at(&file, before, utf8()).unwrap(), None, "{update}");
        assert_eq!(wc.file_mode_at(&file, before).unwrap(), None, "{update}");
        assert_eq!(wc.file_size_at(&file, before).unwrap(), None, "{update}");
        // Nothing is committed of the file here.
        assert_eq!(wc.file_at(&file, Some("BASE"), utf8()).unwrap(), None, "{update}");
        assert_eq!(wc.file_size_at(&file, Some("BASE")).unwrap(), None, "{update}");
        assert_eq!(history(&wc, file.clone()), 0, "{update}");

        let blame = wc.blame(&file, None, now, utf8()).unwrap();
        assert_eq!(blame.iter().map(|line| line.commit.as_str()).collect::<Vec<_>>(), [now.unwrap()], "{update}");

        let compared = patch(&wc, &file, now.unwrap());
        assert!(compared.contains("-theirs") && compared.contains("+mine"), "{update}: {compared}");
        let compared = patch(&wc, &file, before.unwrap());
        assert!(compared.contains("+mine") && !compared.contains("-theirs"), "{update}: {compared}");
    }
}

#[test]
fn a_revision_of_a_folder_added_here_is_the_repository_s() {
    let Some(r) = common::repo() else { return };
    let (wc, head) = added_on_both_sides(&r, false);
    let folder = wc.root().join("docs");
    let (now, before) = (head.to_string(), (head - 1).to_string());
    assert_eq!(wc.file_at(&folder, Some(&now), utf8()).unwrap().as_deref(), Some(""));
    assert_eq!(wc.file_at(&folder, Some(&before), utf8()).unwrap(), None);
    assert_eq!(history(&wc, folder.clone()), 0);
    // A file below it, which the repository has no namesake of.
    let file = folder.join("b.txt");
    assert_eq!(wc.file_at(&file, Some(&now), utf8()).unwrap(), None);
    assert_eq!(history(&wc, file), 0);
}

/// The unversioned namesake of an incoming add was never affected.
#[test]
fn a_revision_of_an_unversioned_file_in_a_tree_conflict_is_the_repository_s() {
    let Some(r) = common::repo() else { return };
    let other = r.checkout("other");
    let wc = r.checkout("wc");
    common::write(&other, "AGENTS.md", "theirs\n");
    r.svn(other.root(), &["add", "-q", "AGENTS.md"]);
    r.svn(other.root(), &["commit", "-q", "-m", "theirs"]);
    let file = common::write(&wc, "AGENTS.md", "mine\n");
    r.svn(wc.root(), &["update", "-q", "--accept", "postpone"]);
    let head = r.svn(wc.root(), &["info", "--show-item", "revision", &r.url]).trim().to_owned();
    assert_eq!(wc.file_at(&file, Some(&head), utf8()).unwrap().as_deref(), Some("theirs\n"));
    assert_eq!(wc.file_size_at(&file, Some(&head)).unwrap(), Some(7));
}

/// A copy or a move has a history to follow back, and is still read through it.
#[test]
fn a_revision_of_a_copied_or_moved_file_follows_its_history() {
    let Some(r) = common::repo() else { return };
    let wc = r.checkout("wc");
    let file = common::write(&wc, "old.txt", "one\n");
    r.svn(wc.root(), &["add", "-q", "old.txt"]);
    r.svn(wc.root(), &["commit", "-q", "-m", "one"]);
    r.svn(wc.root(), &["update", "-q"]);
    let head = r.svn(wc.root(), &["info", "--show-item", "revision", &r.url]).trim().to_owned();
    r.svn(wc.root(), &["cp", "-q", "old.txt", "copy.txt"]);
    r.svn(wc.root(), &["mv", "-q", "old.txt", "new.txt"]);
    drop(file);
    for name in ["copy.txt", "new.txt"] {
        let path = wc.root().join(name);
        assert_eq!(wc.file_at(&path, Some(&head), utf8()).unwrap().as_deref(), Some("one\n"), "{name}");
        assert_eq!(history(&wc, path), 1, "{name}");
    }
}
