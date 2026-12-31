//! Scenarios of IntelliJ's svn4idea history, annotation, parser and URL tests
//! (SvnAnnotationIsClosedTest, SvnHistoryTest, CmdStatusClientTest, CmdInfoClientTest,
//! RevisionTest, UrlTest, SvnBranchConfigurationNewTest), run against real
//! repositories through the IDE's operations. The editor side of the annotation
//! scenarios is `src/features/vcs/__tests__/ijAnnotations.test.ts`.

use crate::common::*;
use ide_core::CancellationToken;
use ide_svn::WorkingCopy;
use ide_vcs::{Backend, ChangeKind, LogQuery};
use std::path::{Path, PathBuf};
use std::process::Command;

/// What the annotation gutter shows per line: the revision, or `-` for a line not committed yet.
fn annotated(wc: &WorkingCopy, path: &Path, text: Option<&str>) -> Vec<String> {
    wc.blame(path, text, None, utf8())
        .unwrap()
        .into_iter()
        .map(|l| if l.author == "Not Committed Yet" { "-".to_owned() } else { l.commit })
        .collect()
}

/// The file history the IDE shows for `path`.
fn history(wc: &WorkingCopy, path: &Path) -> Vec<String> {
    log(wc, LogQuery { path: Some(path.to_path_buf().into()), ..Default::default() })
}

/// svn in a terminal, without its wait for the next second after a commit: for building a
/// history in a working copy nothing reads afterwards. Each change needs a size of its own.
fn svn_fast(dir: &Path, args: &[&str]) {
    svn_in(dir, args, true);
}

/// svn in a terminal in `dir`; `fast` skips its wait for the next second of file times.
fn svn_in(dir: &Path, args: &[&str], fast: bool) {
    let mut command = Command::new("svn");
    command.args(args).arg("--non-interactive").arg("--config-dir").arg(config_dir()).current_dir(dir);
    command.env_remove("LC_ALL").env("LC_MESSAGES", "C");
    if fast {
        command.env("SVN_I_LOVE_CORRUPTED_WORKING_COPIES_SO_DISABLE_SLEEP_FOR_TIMESTAMPS", "yes");
    }
    let out = command.output().unwrap();
    assert!(out.status.success(), "svn {args:?}: {}", String::from_utf8_lossy(&out.stderr));
}

fn checkout_url(base: &Path, url: &str, name: &str) -> WorkingCopy {
    let dest = base.join(name);
    svn_in(base, &["checkout", "-q", url, dest.to_str().unwrap()], false);
    WorkingCopy::discover(&dest, ctx()).unwrap().expect("a working copy")
}

fn moved(wc: &WorkingCopy, from: &Path, to: &Path) {
    std::fs::rename(from, to).unwrap();
    wc.file_moved(from, to).unwrap();
}

/// A history of `src/story.txt` (r2 added, edited in r3, r4, r6, r7), `other.txt` (added in
/// r2, edited in r5) and `target/fixed.txt` (added in r2, never changed).
fn story(repo: &Repo) {
    let dir = repo.base.join("history");
    repo.svn(&repo.base, &["checkout", "-q", &format!("{}/trunk", repo.url), dir.to_str().unwrap()]);
    let put = |rel: &str, text: &str| {
        let path = dir.join(rel);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    };
    put("src/story.txt", "once\n");
    put("other.txt", "aside\n");
    put("target/fixed.txt", "fixed\n");
    svn_fast(&dir, &["add", "-q", "src", "other.txt", "target"]);
    svn_fast(&dir, &["commit", "-q", "-m", "start the story"]);
    for (i, line) in ["upon", "a", "time", "the end"].iter().enumerate() {
        if i == 2 {
            put("other.txt", "aside, longer\n");
            svn_fast(&dir, &["commit", "-q", "-m", "only the other file"]);
        }
        let text: String =
            ["once"].iter().chain(&["upon", "a", "time", "the end"][..=i]).map(|l| format!("{l}\n")).collect();
        put("src/story.txt", &text);
        svn_fast(&dir, &["commit", "-q", "-m", &format!("story adds {line}")]);
    }
}

/// SvnAnnotationIsClosedTest: testClosedByCommitFromIdea, testClosedByExternalCommit,
/// testClosedByUpdateInIdea, testClosedChangedByUpdateInIdea, testClosedByExternalUpdate.
/// IntelliJ closes a file's annotations when the file changes in Subversion so that stale
/// revisions are never shown; OpenIDEA annotates again. After each such change, annotating
/// again gives the new revisions: what the gutter must then show.
#[test]
fn annotating_again_after_commits_updates_and_rollback() {
    let Some(repo) = repo() else { return };
    let cancel = CancellationToken::new();
    let wc = repo.checkout("wc");
    let notes = write(&wc, "notes.txt", "alpha\nbeta\ngamma\ndelta\n");
    wc.files_added(std::slice::from_ref(&notes)).unwrap();
    assert_eq!(commit(&wc, std::slice::from_ref(&notes), "four lines"), "2");
    std::fs::write(&notes, "alpha\nbeta\nGAMMA\ndelta\n").unwrap();
    assert_eq!(commit(&wc, std::slice::from_ref(&notes), "third line"), "3");
    assert_eq!(annotated(&wc, &notes, None), ["2", "2", "3", "2"]);

    // Edited in the editor, then committed from the IDE: the edited line has the new revision.
    let edited = "alpha\nbeta\nGAMMA\nDELTA\n";
    std::fs::write(&notes, edited).unwrap();
    assert_eq!(annotated(&wc, &notes, Some(edited)), ["2", "2", "3", "-"]);
    assert_eq!(annotated(&wc, &notes, None), ["2", "2", "3", "-"]);
    assert_eq!(commit(&wc, std::slice::from_ref(&notes), "fourth line"), "4");
    assert_eq!(annotated(&wc, &notes, Some(edited)), ["2", "2", "3", "4"]);
    assert_eq!(annotated(&wc, &notes, None), ["2", "2", "3", "4"]);

    // Committed outside the IDE (svn in a terminal).
    std::fs::write(&notes, "ALPHA\nbeta\nGAMMA\nDELTA\n").unwrap();
    assert_eq!(annotated(&wc, &notes, None), ["-", "2", "3", "4"]);
    repo.svn(wc.root(), &["commit", "-q", "-m", "first line", "notes.txt"]);
    assert_eq!(annotated(&wc, &notes, None), ["5", "2", "3", "4"]);

    // Updated in the IDE to an older revision and back.
    wc.update(&[], Some("2"), &cancel).unwrap();
    assert_eq!(std::fs::read_to_string(&notes).unwrap(), "alpha\nbeta\ngamma\ndelta\n");
    assert_eq!(annotated(&wc, &notes, None), ["2", "2", "2", "2"]);
    wc.update(&[], None, &cancel).unwrap();
    assert_eq!(annotated(&wc, &notes, None), ["5", "2", "3", "4"]);

    // A local change, then an update in the IDE that brings changes of other lines.
    wc.update(&[], Some("3"), &cancel).unwrap();
    std::fs::write(&notes, "alpha\nBETA\nGAMMA\ndelta\n").unwrap();
    assert_eq!(annotated(&wc, &notes, None), ["2", "-", "3", "2"]);
    wc.update(&[], None, &cancel).unwrap();
    assert_eq!(std::fs::read_to_string(&notes).unwrap(), "ALPHA\nBETA\nGAMMA\nDELTA\n");
    assert_eq!(annotated(&wc, &notes, None), ["5", "-", "3", "4"]);
    // Rollback: every line is committed again.
    wc.discard(std::slice::from_ref(&notes)).unwrap();
    assert_eq!(annotated(&wc, &notes, None), ["5", "2", "3", "4"]);

    // The same with an update in a terminal.
    repo.svn(wc.root(), &["update", "-q", "-r", "3"]);
    std::fs::write(&notes, "alpha\nBETA\nGAMMA\ndelta\n").unwrap();
    repo.svn(wc.root(), &["update", "-q"]);
    assert_eq!(annotated(&wc, &notes, None), ["5", "-", "3", "4"]);
    assert_eq!(rows(&wc), ["notes.txt:Modified"]);
}

/// SvnAnnotationIsClosedTest: testAnnotateRenamed (an edited file is annotated and stays a
/// change), testNotClosedByRenaming (renaming the annotated file in the IDE keeps its
/// annotations right: the committed lines keep their revisions under the new name).
#[test]
fn annotating_an_edited_and_renamed_file() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let notes = write(&wc, "notes.txt", "alpha\nbeta\ngamma\ndelta\n");
    wc.files_added(std::slice::from_ref(&notes)).unwrap();
    commit(&wc, std::slice::from_ref(&notes), "four lines");
    std::fs::write(&notes, "alpha\nbeta\nGAMMA\ndelta\n").unwrap();
    commit(&wc, std::slice::from_ref(&notes), "third line");

    let edited = "alpha\nbeta\nGAMMA\nDELTA\n";
    std::fs::write(&notes, edited).unwrap();
    assert_eq!(annotated(&wc, &notes, Some(edited)), ["2", "2", "3", "-"]);
    assert_eq!(rows(&wc), ["notes.txt:Modified"]);

    let renamed = wc.root().join("renamed notes.txt");
    moved(&wc, &notes, &renamed);
    assert_eq!(rows(&wc), ["renamed notes.txt:Renamed"]);
    let row = wc.status().unwrap().into_iter().next().unwrap();
    assert_eq!(row.renamed_from.as_deref(), Some("notes.txt"));
    assert_eq!(annotated(&wc, &renamed, Some(edited)), ["2", "2", "3", "-"]);
    assert_eq!(annotated(&wc, &renamed, None), ["2", "2", "3", "-"]);
    assert_eq!(history(&wc, &renamed), ["3", "2"]);
}

/// SvnAnnotationIsClosedTest: testClosedByUpdateWithExternals. An update of the working copy
/// brings a newer revision of a file in an external: annotating it again gives that revision,
/// while a file of the working copy the update did not change keeps its annotations.
#[test]
fn annotating_files_after_an_update_with_externals() {
    let Some(repo) = repo() else { return };
    let cancel = CancellationToken::new();
    let source = repo.base.join("lib-import");
    std::fs::create_dir_all(&source).unwrap();
    std::fs::write(source.join("lib.txt"), "lib one\nlib two\n").unwrap();
    repo.svn(
        &repo.base,
        &["import", "-q", "-m", "lib", source.to_str().unwrap(), &format!("{}/branches/lib", repo.url)],
    );
    let wc = repo.checkout("wc");
    let main = write(&wc, "main.txt", "main\n");
    wc.files_added(std::slice::from_ref(&main)).unwrap();
    assert_eq!(commit(&wc, std::slice::from_ref(&main), "main"), "3");
    wc.update(&[], None, &cancel).unwrap();
    wc.set_property(wc.root(), "svn:externals", Some("^/branches/lib ext\n")).unwrap();
    commit(&wc, &[wc.root().to_path_buf()], "externals");
    wc.update(&[], None, &cancel).unwrap();
    let ext = WorkingCopy::discover(&wc.root().join("ext"), ctx()).unwrap().unwrap();
    let lib = ext.root().join("lib.txt");
    assert_eq!(annotated(&ext, &lib, None), ["2", "2"]);
    assert_eq!(annotated(&wc, &main, None), ["3"]);

    // Another client changes the external's second line.
    let other = checkout_url(&repo.base, &format!("{}/branches/lib", repo.url), "lib-other");
    std::fs::write(other.root().join("lib.txt"), "lib one\nlib TWO\n").unwrap();
    assert_eq!(commit(&other, &[], "lib change"), "5");

    wc.update(&[], None, &cancel).unwrap();
    assert_eq!(std::fs::read_to_string(&lib).unwrap(), "lib one\nlib TWO\n");
    assert_eq!(annotated(&ext, &lib, None), ["2", "5"]);
    assert_eq!(annotated(&wc, &main, None), ["3"]);
}

/// SvnHistoryTest: testSimpleHistoryLocal (a file's history lists exactly the revisions that
/// changed it), testRepositoryRootHistory (the history of a checkout of the repository root).
/// The revisions' details, files and contents come with them. RevisionTest (parse keyword,
/// parse number, parse date): revisions given as svn keywords, numbers and dates.
#[test]
fn history_of_a_file_and_of_the_repository_root() {
    let Some(repo) = repo() else { return };
    story(&repo);
    let wc = repo.checkout("wc");
    let story = wc.root().join("src/story.txt");
    assert_eq!(history(&wc, &story), ["7", "6", "4", "3", "2"]);
    assert_eq!(history(&wc, &wc.root().join("other.txt")), ["5", "2"]);
    assert_eq!(log(&wc, LogQuery::default()), ["7", "6", "5", "4", "3", "2", "1"]);
    let page = wc
        .log(
            &LogQuery { path: Some(story.clone().into()), skip: 1, limit: 2, ..Default::default() },
            &CancellationToken::new(),
        )
        .unwrap();
    assert_eq!(page.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(), ["6", "4"]);
    assert_eq!(page[0].summary, "story adds time");

    assert_eq!(wc.log_details("5").unwrap().message, "only the other file");
    let files = wc.commit_files("4").unwrap();
    assert_eq!(
        files.iter().map(|f| (f.path.as_str(), f.kind)).collect::<Vec<_>>(),
        [("src/story.txt", ChangeKind::Modified)]
    );
    let files = wc.commit_files("2").unwrap();
    assert_eq!(
        files.iter().map(|f| f.path.as_str()).collect::<Vec<_>>(),
        ["other.txt", "src/story.txt", "target/fixed.txt"]
    );
    assert_eq!(wc.file_at(&story, Some("3"), utf8()).unwrap().as_deref(), Some("once\nupon\n"));
    assert_eq!(wc.file_at(&story, Some("5"), utf8()).unwrap().as_deref(), Some("once\nupon\na\n"));

    // Revisions as svn spells them: keywords, numbers, dates.
    let at = |rev: &str| wc.file_at(&story, Some(rev), utf8());
    let newest = "once\nupon\na\ntime\nthe end\n";
    assert_eq!(at("COMMITTED").unwrap().as_deref(), Some(newest));
    assert_eq!(at("PREV").unwrap().as_deref(), Some("once\nupon\na\ntime\n"));
    assert_eq!(at("BASE").unwrap().as_deref(), Some(newest));
    assert_eq!(at("r2").unwrap().as_deref(), Some("once\n"));
    assert_eq!(at("0").unwrap(), None, "not there in revision 0");
    assert_eq!(at("{2000-01-01}").unwrap(), None, "a date before the file existed");
    assert_eq!(at("{2999-01-01}").unwrap().as_deref(), Some(newest), "a date after the newest revision");
    assert!(!matches!(at("-1"), Ok(Some(_))), "a negative revision is no revision");

    // A checkout of the repository root: every revision.
    let root = checkout_url(&repo.base, &repo.url, "root");
    assert_eq!(root.repository().path, "/");
    assert_eq!(log(&root, LogQuery::default()), ["7", "6", "5", "4", "3", "2", "1"]);
    assert_eq!(history(&root, &root.root().join("trunk/src/story.txt")), ["7", "6", "4", "3", "2"]);
    assert_eq!(root.commit_files("5").unwrap()[0].path, "trunk/other.txt");
}

/// SvnHistoryTest: testLocallyRenamedFileHistory (the history of a file renamed in the IDE,
/// not committed yet, is its history under the old name), testLocallyMovedToRenamedDirectory
/// (a file moved into a folder renamed in the IDE keeps its history; the folder and a file
/// that was always in it have only the revision that added them). After the commit, the
/// history follows the rename back.
#[test]
fn history_follows_local_renames_and_moves() {
    let Some(repo) = repo() else { return };
    story(&repo);
    // Both before anything is committed, while the working copy has the newest revision.
    let wc = repo.checkout("moved");
    let target = wc.root().join("target");
    let target_renamed = wc.root().join("target renamed");
    moved(&wc, &target, &target_renamed);
    let story = wc.root().join("src/story.txt");
    let story_moved = target_renamed.join("story.txt");
    moved(&wc, &story, &story_moved);
    assert_eq!(rows(&wc), ["target renamed/story.txt:Renamed", "target renamed:Renamed"]);
    assert_eq!(history(&wc, &story_moved), ["7", "6", "4", "3", "2"]);
    assert_eq!(history(&wc, &target_renamed), ["2"]);
    assert_eq!(history(&wc, &target_renamed.join("fixed.txt")), ["2"]);

    let wc = repo.checkout("renamed");
    let story = wc.root().join("src/story.txt");
    let renamed = wc.root().join("src/story renamed.txt");
    moved(&wc, &story, &renamed);
    assert_eq!(rows(&wc), ["src/story renamed.txt:Renamed"]);
    assert_eq!(history(&wc, &renamed), ["7", "6", "4", "3", "2"]);
    assert_eq!(commit(&wc, &[], "rename the story"), "8");
    assert_eq!(history(&wc, &renamed), ["8", "7", "6", "4", "3", "2"]);
    let files = wc.commit_files("8").unwrap();
    assert_eq!(files.len(), 1, "{files:?}");
    assert_eq!(
        (files[0].path.as_str(), files[0].kind, files[0].old_path.as_deref()),
        ("src/story renamed.txt", ChangeKind::Renamed, Some("src/story.txt"))
    );
    assert_eq!(wc.file_at(&renamed, Some("3"), utf8()).unwrap().as_deref(), Some("once\nupon\n"));
}

/// CmdStatusClientTest: parse status (a deleted file keeps its revision; property, copy,
/// switch and lock flags), parse status in change list, parse status with undefined revision
/// (a file just added has none). Real `svn status` output of those states, through `entries`.
#[test]
fn status_entries_of_real_states() {
    let Some(repo) = repo() else { return };
    let cancel = CancellationToken::new();
    let wc = repo.checkout("wc");
    let names = ["gone.txt", "props.txt", "listed.txt", "locked.txt", "source.txt"];
    let paths: Vec<PathBuf> = names.iter().map(|n| write(&wc, n, &format!("{n}\n"))).collect();
    write(&wc, "sub/s.txt", "s\n");
    wc.files_added(&[paths.clone(), vec![wc.root().join("sub")]].concat()).unwrap();
    assert_eq!(commit(&wc, &[], "files"), "2");
    wc.create_line("branches/b", "branch", &cancel).unwrap();
    wc.update(&[], None, &cancel).unwrap();

    std::fs::remove_file(&paths[0]).unwrap();
    wc.files_deleted(&paths[0..1]).unwrap();
    wc.set_property(&paths[1], "reviewed", Some("yes")).unwrap();
    std::fs::write(&paths[2], "listed, edited\n").unwrap();
    wc.set_changelist(&paths[2..3], Some("review list")).unwrap();
    wc.lock(&paths[3..4], "held", false, &cancel).unwrap();
    repo.svn(wc.root(), &["copy", "-q", "source.txt", "copy.txt"]);
    repo.svn(wc.root(), &["switch", "-q", &format!("{}/branches/b/sub", repo.url), "sub"]);
    let added = write(&wc, "just added.txt", "new\n");
    wc.files_added(std::slice::from_ref(&added)).unwrap();

    let entries = wc.entries(&[]).unwrap();
    let entry = |name: &str| {
        entries
            .iter()
            .find(|e| e.path == wc.root().join(name).to_string_lossy())
            .unwrap_or_else(|| panic!("{name} in {entries:?}"))
    };
    let gone = entry("gone.txt");
    assert_eq!((gone.item.as_str(), gone.revision, gone.changelist.as_deref()), ("deleted", Some(3), None));
    let props = entry("props.txt");
    assert_eq!((props.item.as_str(), props.props.as_str()), ("normal", "modified"));
    let listed = entry("listed.txt");
    assert_eq!((listed.item.as_str(), listed.changelist.as_deref()), ("modified", Some("review list")));
    assert_eq!(entry("locked.txt").lock.as_ref().map(|l| l.comment.as_str()), Some("held"));
    assert!(entry("copy.txt").copied);
    assert!(entry("sub").switched);
    let new = entry("just added.txt");
    assert_eq!((new.item.as_str(), new.props.as_str(), new.revision), ("added", "none", None));
    assert!(!new.copied && !new.switched && !new.tree_conflicted && new.lock.is_none());

    let lists = wc.changelists().unwrap().unwrap();
    assert_eq!(lists.len(), 1);
    assert_eq!(lists[0].name, "review list");
    assert_eq!(lists[0].files.iter().map(|f| f.0.clone()).collect::<Vec<_>>(), [paths[2].clone()]);
}

/// CmdInfoClientTest: parse info (a working copy's URL, repository root, UUID, path and
/// revision), parse info for just added (a folder just added has a URL and no revision).
#[test]
fn info_of_a_checkout_and_of_a_folder_just_added() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let info = wc.repository();
    assert_eq!(
        (info.url.as_str(), info.root_url.as_str()),
        (format!("{}/trunk", repo.url).as_str(), repo.url.as_str())
    );
    assert_eq!((info.path.as_str(), info.revision), ("/trunk", Some(1)));
    assert_eq!(info.uuid.len(), 36, "{info:?}");

    let name = named("new folder 新", "new folder é");
    let folder = wc.root().join(name);
    std::fs::create_dir(&folder).unwrap();
    wc.files_added(std::slice::from_ref(&folder)).unwrap();
    let added = WorkingCopy::discover(&folder, ctx()).unwrap().unwrap();
    assert_eq!(added.root(), folder);
    let info = added.repository();
    assert_eq!(info.url, format!("{}/trunk/{}", repo.url, escaped(name)));
    assert_eq!((info.path.as_str(), info.revision), (format!("/trunk/{name}").as_str(), None));
    assert_eq!(info.root_url, repo.url);
}

/// UrlTest (parse url, to string encoding, append path, is ancestor relative) and
/// SvnBranchConfigurationNewTest: a repository whose folder has a space and non-ASCII
/// letters, branches named with spaces, `@` and non-ASCII letters, files named so. The
/// URLs svn prints are escaped, the paths the IDE shows are not; a line's URL is the
/// repository root's with the line appended.
#[test]
fn urls_with_spaces_at_signs_and_non_ascii() {
    if !have(&["svn", "svnadmin"]) {
        return;
    }
    let cancel = CancellationToken::new();
    let dir = tempfile::tempdir().unwrap();
    // Other scripts, or on Windows what the system code page holds (svn takes names in it).
    let folder = named("仓库 dir", "dépôt dir");
    let base = ide_core::canonicalize(dir.path()).unwrap().join(folder);
    std::fs::create_dir(&base).unwrap();
    assert!(Command::new("svnadmin").arg("create").arg(base.join("repo")).status().unwrap().success());
    let url = file_url(&base.join("repo"));
    svn_fast(&base, &["mkdir", "-q", "-m", "init", &format!("{url}/trunk"), &format!("{url}/branches")]);
    let wc = checkout_url(&base, &format!("{url}/trunk"), named("工作 copy", "copie à jour"));
    let info = wc.repository();
    assert!(info.root_url.ends_with(&format!("/{}/repo", escaped(folder))), "{info:?}");
    assert_eq!((info.url.clone(), info.path.as_str()), (format!("{}/trunk", info.root_url), "/trunk"));

    let odd_name = named("a b@c 中.txt", "a b@c é.txt");
    let odd = write(&wc, odd_name, "first\n");
    wc.files_added(std::slice::from_ref(&odd)).unwrap();
    assert_eq!(commit(&wc, &[], "odd name"), "2");
    std::fs::write(&odd, "first\nsecond\n").unwrap();
    assert_eq!(commit(&wc, &[], "second line"), "3");
    assert_eq!(history(&wc, &odd), ["3", "2"]);
    assert_eq!(wc.commit_files("2").unwrap()[0].path, odd_name);
    assert_eq!(wc.file_at(&odd, Some("2"), utf8()).unwrap().as_deref(), Some("first\n"));
    assert_eq!(annotated(&wc, &odd, None), ["2", "3"]);

    // A sibling of the working copy's folder whose name starts like it is not inside it.
    let elsewhere = base.join("elsewhere.txt");
    std::fs::write(&elsewhere, "x\n").unwrap();
    svn_fast(&base, &["import", "-q", "-m", "sibling", elsewhere.to_str().unwrap(), &format!("{url}/trunkish/x.txt")]);
    let files = wc.commit_files("4").unwrap();
    assert_eq!(files.iter().map(|f| f.path.as_str()).collect::<Vec<_>>(), ["/trunkish/x.txt"]);

    let other = named("分支", "zéro");
    let names = ["my branch", other, "x@y"];
    for name in names {
        wc.create_line(&format!("branches/{name}"), &format!("create {name}"), &cancel).unwrap();
    }
    let lines: Vec<String> = wc.lines(&cancel).unwrap().into_iter().map(|b| b.name).collect();
    assert_eq!(lines, ["trunk", "branches/my branch", "branches/x@y", &format!("branches/{other}")]);
    for name in names {
        let line = format!("branches/{name}");
        wc.switch_line(&line, &cancel).unwrap();
        assert_eq!(wc.head_label().as_deref(), Some(line.as_str()));
        assert_eq!(wc.repository().path, format!("/{line}"));
        assert_eq!(std::fs::read_to_string(&odd).unwrap(), "first\nsecond\n");
        assert_eq!(history(&wc, &odd)[1..], ["3", "2"], "{line}: the copy, then trunk's history");
        let current: Vec<String> =
            wc.lines(&cancel).unwrap().into_iter().filter(|b| b.current).map(|b| b.name).collect();
        assert_eq!(current, std::slice::from_ref(&line));
    }
    wc.switch_line("trunk", &cancel).unwrap();
    assert_eq!(wc.repository().path, "/trunk");
}

/// UrlTest (to string encoding, append path): a branch whose folder name has `%` in it, such as
/// `a%20b` (a literal percent sign, not an escaped space). The branch list shows its name;
/// switching to it must reach that folder.
#[test]
fn a_branch_named_with_a_percent_sign() {
    let Some(repo) = repo() else { return };
    let cancel = CancellationToken::new();
    let wc = repo.checkout("wc");
    // `%25` is how a URL spells a literal `%`: the folder is named `a%20b`.
    repo.svn(
        &repo.base,
        &["copy", "-q", "-m", "branch", &format!("{}/trunk", repo.url), &format!("{}/branches/a%2520b", repo.url)],
    );
    let lines: Vec<String> = wc.lines(&cancel).unwrap().into_iter().map(|b| b.name).collect();
    assert_eq!(lines, ["trunk", "branches/a%20b"]);
    wc.switch_line("branches/a%20b", &cancel).unwrap();
    assert_eq!(wc.head_label().as_deref(), Some("branches/a%20b"));
}

/// SvnHistoryTest (testSimpleHistoryLocal) with a working copy behind the repository: another
/// client renamed the file after this working copy's revision. The file's history in this
/// working copy is still the revisions that changed it, as `svn log` of the file shows.
#[test]
fn history_of_a_file_the_server_renamed_since_the_checkout() {
    let Some(repo) = repo() else { return };
    story(&repo);
    let wc = repo.checkout("behind");
    let story = wc.root().join("src/story.txt");
    let other = repo.checkout("other");
    moved(&other, &other.root().join("src/story.txt"), &other.root().join("src/renamed.txt"));
    assert_eq!(commit(&other, &[], "rename on the server"), "8");
    let plain = repo.svn(wc.root(), &["log", "-q", "src/story.txt"]);
    assert_eq!(plain.lines().filter(|l| l.starts_with('r')).count(), 5, "{plain}");
    assert_eq!(history(&wc, &story), ["7", "6", "4", "3", "2"]);
}

/// `name` as svn escapes it in a URL: spaces and bytes past ASCII as `%XX`.
fn escaped(name: &str) -> String {
    name.bytes()
        .map(|b| {
            if b.is_ascii_alphanumeric() || b"-_.~@/".contains(&b) {
                (b as char).to_string()
            } else {
                format!("%{b:02X}")
            }
        })
        .collect()
}

/// A filtered log reads a limited number of revisions. Dates and a revision number are still
/// found below that limit, where a long history has most of its revisions.
#[cfg(unix)]
#[test]
fn a_date_or_revision_number_older_than_the_revisions_read() {
    use ide_svn::{Settings, SvnContext};
    use std::os::unix::fs::PermissionsExt;
    use std::sync::Arc;
    let Some(repo) = repo() else { return };
    let checkout = repo.checkout("wc");
    let file = write(&checkout, "a.txt", "0\n");
    repo.svn(checkout.root(), &["add", "-q", "a.txt"]);
    for i in 2..=12 {
        std::fs::write(&file, "x".repeat(i)).unwrap();
        repo.svn(checkout.root(), &["commit", "-q", "-m", "change"]);
    }
    let young = write(&checkout, "young.txt", "y\n");
    repo.svn(checkout.root(), &["add", "-q", "young.txt"]);
    repo.svn(checkout.root(), &["commit", "-q", "-m", "change"]);
    // Revision n is from the n-th of January 2024.
    let date = repo.base.join("date");
    for revision in 0..=13 {
        std::fs::write(&date, format!("2024-01-{:02}T12:00:00.000000Z", revision.max(1))).unwrap();
        let status = Command::new("svnadmin")
            .args(["setrevprop", "-r", &revision.to_string()])
            .arg(repo.base.join("repo"))
            .arg("svn:date")
            .arg(&date)
            .status()
            .unwrap();
        assert!(status.success());
    }

    // An svn that reads 5 revisions where 5000 are asked for.
    let (svn, script) = (which("svn").unwrap(), repo.base.join("short-svn"));
    let text = format!(
        "#!/bin/sh\nfor a; do shift; [ \"$a\" = 5000 ] && a=5; set -- \"$@\" \"$a\"; done\nexec '{}' \"$@\"\n",
        svn.display()
    );
    std::fs::write(&script, text).unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    let settings =
        Settings { executable: Some(script), config_dir: Some(config_dir().to_path_buf()), ..Settings::default() };
    let wc = WorkingCopy::discover(checkout.root(), Arc::new(SvnContext::new(settings))).unwrap().expect("a copy");

    // Midnight at the start of that day of January 2024.
    let day = |n: u32| Some(1_704_067_200_000.0 + f64::from(n - 1) * 86_400_000.0);
    let text = |text: &str| Some(text.to_owned());
    assert_eq!(log(&wc, LogQuery { text: text("change"), ..Default::default() }), ["13", "12", "11", "10", "9"]);
    for path in [None, Some(file.into())] {
        let query = LogQuery { path, ..Default::default() };
        let dates = LogQuery { since_ms: day(3), until_ms: day(6), ..query.clone() };
        assert_eq!(log(&wc, dates.clone()), ["5", "4", "3"]);
        assert_eq!(log(&wc, LogQuery { text: text("r4"), ..dates }), ["4"]);
        assert_eq!(log(&wc, LogQuery { until_ms: day(4), ..query.clone() })[..2], ["3", "2"]);
        assert_eq!(log(&wc, LogQuery { text: text("3"), ..query.clone() }), ["3"]);
        assert_eq!(log(&wc, LogQuery { text: text("r3"), since_ms: day(4), ..query }), [""; 0]);
    }
    // The file came later than what is asked for.
    let query = LogQuery { path: Some(young.into()), ..Default::default() };
    assert_eq!(log(&wc, LogQuery { until_ms: day(6), ..query.clone() }), [""; 0]);
    assert_eq!(log(&wc, LogQuery { text: text("3"), ..query }), [""; 0]);
}
