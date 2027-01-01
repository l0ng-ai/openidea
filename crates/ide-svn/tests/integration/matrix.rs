//! The edge-case matrix (plan §8 of issue #178), one test per row or per
//! group of rows, against throwaway repositories (`svnadmin create`, `file://`).
//! Expected svn behaviour follows Subversion's own command-line tests
//! (`subversion/tests/cmdline/*.py`); scenarios also come from IntelliJ's
//! svn4idea tests. Skipped without `svn` locally; required in CI.

use crate::common::*;
use ide_core::CancellationToken;
use ide_vcs::{Backend, ChangeKind, CommitOptions, LogQuery, TextEncoding};
use std::path::{Path, PathBuf};
use std::process::Command;

fn base_of(wc: &ide_svn::WorkingCopy, path: &Path) -> Option<String> {
    wc.file_at(path, None, utf8()).unwrap()
}

// ---- 1. paths and file names ----

/// Spaces, CJK and Japanese, emoji, `@` (peg revision syntax), a leading `-` (option
/// syntax), `%` and `#` (URL escapes): each name goes through add, status, diff, commit,
/// log, blame, file at a revision, rename and revert.
/// pegrev_parse_tests.py, commit_tests.py (commit_with_unicode / special chars).
#[test]
fn m1_file_names_round_trip() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let all = [
        "with space.txt",
        "café déjà vu.txt",
        "中文 名字.txt",
        "日本語のファイル.txt",
        "emoji 🚀.txt",
        "at@sign.txt",
        "trailing@",
        "@leading.txt",
        "-leading-dash.txt",
        "percent%41.txt",
        "hash#1.txt",
        "dir with space/inner@x/file.txt",
    ];
    // svn on Windows takes names in the system code page only (cp1252 on the CI runners): the
    // others are refused, saying so, instead of reaching svn as `?`s.
    let (names, refused): (Vec<&str>, Vec<&str>) = all.iter().partition(|n| ide_svn::svn_can_name(n));
    for name in &refused {
        let err = wc.stage(&[write(&wc, name, "one\n")]).unwrap_err();
        assert!(err.message.contains("system code page"), "{name}: {err:?}");
        std::fs::remove_file(wc.root().join(name)).unwrap();
    }
    assert!(cfg!(windows) || refused.is_empty());
    let names = names.as_slice();
    let paths: Vec<PathBuf> = names.iter().map(|n| write(&wc, n, "one\n")).collect();
    wc.stage(&paths).unwrap();
    let added = rows(&wc);
    for name in names {
        assert!(added.contains(&format!("{name}:Added")), "{name} in {added:?}");
    }
    let rev = commit(&wc, &[], "names");
    assert!(wc.status().unwrap().is_empty(), "{:?}", rows(&wc));
    let files: Vec<String> = wc.commit_files(&rev).unwrap().into_iter().map(|f| f.path).collect();
    for name in names {
        assert!(files.contains(&name.to_string()), "{name} in {files:?}");
    }
    for (name, path) in names.iter().zip(&paths) {
        std::fs::write(path, "one\ntwo\n").unwrap();
        assert_eq!(base_of(&wc, path).as_deref(), Some("one\n"), "{name}");
        assert_eq!(wc.file_at(path, Some(&rev), utf8()).unwrap().as_deref(), Some("one\n"), "{name}");
        let diff = wc.diff_text(path, false, utf8()).unwrap();
        assert!(diff.contains("+two\n"), "{name}: {diff}");
        assert_eq!(wc.blame(path, None, None, utf8()).unwrap().len(), 2, "{name}");
        let history = wc
            .log(
                &LogQuery { path: Some(path.clone().into()), limit: 5, ..Default::default() },
                &CancellationToken::new(),
            )
            .unwrap();
        assert_eq!(history.len(), 1, "{name}");
    }
    let rev = commit(&wc, &[], "edit them");
    // A rename keeps history, then a revert of the rename brings the name back.
    for (name, path) in names.iter().zip(&paths) {
        // `-`, not a space: Windows' svn cannot move to `renamed @leading.txt` (below).
        let to = path.with_file_name(format!("renamed-{}", path.file_name().unwrap().to_string_lossy()));
        std::fs::rename(path, &to).unwrap();
        wc.file_moved(path, &to).unwrap();
        let status = wc.status_paths(std::slice::from_ref(&to)).unwrap();
        assert_eq!(status.first().and_then(|f| f.unstaged), Some(ChangeKind::Renamed), "{name}: {status:?}");
        wc.discard(std::slice::from_ref(&to)).unwrap();
        assert!(path.exists() && !to.exists(), "{name}");
    }
    assert!(wc.status().unwrap().is_empty(), "{:?}", rows(&wc));
    assert_eq!(wc.file_at(&paths[4], Some(&format!("{rev}^")), utf8()).unwrap().as_deref(), Some("one\n"));
}

/// svn splits a move's destination at its last `@` and tidies the part before: `sub/@a.txt`
/// would become `sub@a.txt` (and on Windows `b @a.txt` would become `b@a.txt`). Such a move is
/// recorded as a deletion and an addition, the file where the IDE put it.
#[test]
fn m1_moves_to_names_svn_would_change() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let p = |n: &str| wc.root().join(n);
    write(&wc, "one.txt", "1\n");
    write(&wc, "two.txt", "2\n");
    write(&wc, "sub/keep.txt", "k\n");
    commit(&wc, &[p("one.txt"), p("two.txt"), p("sub"), p("sub/keep.txt")], "base");
    let mut moves = vec![("one.txt", "sub/@one.txt")];
    if cfg!(windows) {
        moves.push(("two.txt", "b @two.txt"));
    }
    for (from, to) in &moves {
        std::fs::rename(p(from), p(to)).unwrap();
        wc.file_moved(&p(from), &p(to)).unwrap();
        assert!(p(to).is_file() && !p(from).exists(), "{to}");
    }
    let mut want: Vec<String> =
        moves.iter().flat_map(|(from, to)| [format!("{from}:Deleted"), format!("{to}:Added")]).collect();
    want.sort();
    assert_eq!(rows(&wc), want);
    assert!(!p("sub@one.txt").exists() && !p("b@two.txt").exists());
}

/// Paths as the IDE may write them (`/` on Windows, `.` parts): a commit of files in new
/// folders still takes the folders.
#[test]
fn m4_commit_of_paths_written_another_way() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    write(&wc, "new/deeper/f.txt", "f\n");
    let odd = wc.root().join("new/./deeper/f.txt");
    let rev = commit(&wc, &[odd], "odd");
    assert_eq!(wc.commit_files(&rev).unwrap().len(), 1);
    assert!(wc.status().unwrap().is_empty(), "{:?}", rows(&wc));
}

/// Paths longer than 260 characters (Windows' old limit) and folders many levels deep.
#[test]
fn m1_long_paths() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let deep: String = (0..12).map(|i| format!("level-{i:02}-with-a-fairly-long-folder-name/")).collect();
    let path = write(&wc, &format!("{deep}a-file-at-the-bottom-of-it-all.txt"), "x\n");
    assert!(path.as_os_str().len() > 300, "{}", path.display());
    wc.files_added(&[wc.root().join("level-00-with-a-fairly-long-folder-name")]).unwrap();
    commit(&wc, &[], "deep");
    std::fs::write(&path, "y\n").unwrap();
    assert_eq!(rows(&wc).len(), 1);
    assert_eq!(base_of(&wc, &path).as_deref(), Some("x\n"));
    wc.discard(std::slice::from_ref(&path)).unwrap();
    assert!(wc.status().unwrap().is_empty());
}

/// A symbolic link is versioned as `svn:special`; its mode is 120000 and its content the target.
/// special_tests.py (general_symlink, replace_symlink_with_file).
#[cfg(unix)]
#[test]
fn m1_symlink() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let target = write(&wc, "target.txt", "t\n");
    let link = wc.root().join("link");
    std::os::unix::fs::symlink("target.txt", &link).unwrap();
    wc.files_added(&[target, link.clone()]).unwrap();
    commit(&wc, &[], "link");
    assert_eq!(wc.file_mode_at(&link, None).unwrap().as_deref(), Some("120000"));
    assert_eq!(wc.file_mode_at(&link, Some("WT")).unwrap().as_deref(), Some("120000"));
    assert_eq!(base_of(&wc, &link).as_deref(), Some("link target.txt"));
    assert!(wc.status().unwrap().is_empty(), "a link is not a change: {:?}", rows(&wc));
    // Pointed elsewhere: a modification.
    std::fs::remove_file(&link).unwrap();
    std::os::unix::fs::symlink("elsewhere.txt", &link).unwrap();
    assert_eq!(rows(&wc), ["link:Modified"]);
    wc.discard(std::slice::from_ref(&link)).unwrap();
    assert_eq!(std::fs::read_link(&link).unwrap(), Path::new("target.txt"));
}

/// `svn:executable` gives mode 100755 and the executable bit on checkout.
#[test]
fn m1_executable() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let script = write(&wc, "run.sh", "#!/bin/sh\n");
    wc.files_added(std::slice::from_ref(&script)).unwrap();
    wc.set_property(&script, "svn:executable", Some("*")).unwrap();
    assert_eq!(wc.file_mode_at(&script, Some("WT")).unwrap().as_deref(), Some("100755"));
    commit(&wc, &[], "script");
    assert_eq!(wc.file_mode_at(&script, None).unwrap().as_deref(), Some("100755"));
    let other = repo.checkout("other");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(other.root().join("run.sh")).unwrap().permissions().mode();
        assert_ne!(mode & 0o111, 0, "checked out executable");
    }
    let _ = other;
}

/// An empty file, a large file, and a binary file (`svn:mime-type`) through status, diff and commit.
#[test]
fn m1_empty_large_and_binary_files() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let empty = write(&wc, "empty.txt", "");
    let large = wc.root().join("large.txt");
    let line = "a line of a large text file, repeated many times over\n";
    std::fs::write(&large, line.repeat(200_000)).unwrap();
    let binary = wc.root().join("image.png");
    std::fs::write(&binary, [0x89, b'P', b'N', b'G', 0, 1, 2, 3, 0, 255]).unwrap();
    wc.files_added(&[empty.clone(), large.clone(), binary.clone()]).unwrap();
    let props = wc.properties(&binary).unwrap();
    assert!(props.iter().any(|(n, v)| n == "svn:mime-type" && v == "application/octet-stream"), "{props:?}");
    commit(&wc, &[], "files");
    assert_eq!(base_of(&wc, &empty).as_deref(), Some(""));
    assert_eq!(wc.file_at(&large, None, utf8()).unwrap().map(|t| t.len()), Some(line.len() * 200_000));
    std::fs::write(&binary, [0x89, b'P', b'N', b'G', 0, 9, 9, 9]).unwrap();
    std::fs::write(&empty, "now something\n").unwrap();
    let diff = wc.working_tree_patch(None, None, 1 << 20, &CancellationToken::new()).unwrap();
    assert!(diff.contains("Binary files a/image.png and b/image.png differ"), "{diff}");
    assert!(diff.contains("+now something\n"), "{diff}");
    let pending = wc.pending_changes(&chosen(&wc, &[]), 1 << 20, &|_: &Path| Ok(utf8())).unwrap();
    let image = pending.iter().find(|c| c.path == binary).unwrap();
    assert_eq!(image.diff, None, "binary content is not shown as text");
    assert_eq!(wc.file_bytes_at(&binary, None).unwrap().unwrap()[4], 0);
    commit(&wc, &[], "edit");
    assert!(wc.status().unwrap().is_empty());
}

/// Text in GBK reads back in the encoding the editor uses; a BOM is kept.
#[test]
fn m1_gbk_and_bom() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let gbk = TextEncoding::from(encoding_rs::GBK);
    let (bytes, _, _) = encoding_rs::GBK.encode("中文内容\n");
    let path = wc.root().join("gbk.txt");
    std::fs::write(&path, &bytes).unwrap();
    let bom = wc.root().join("bom.txt");
    std::fs::write(&bom, b"\xEF\xBB\xBFwith bom\n").unwrap();
    wc.files_added(&[path.clone(), bom.clone()]).unwrap();
    commit(&wc, &[], "encodings");
    assert_eq!(wc.file_at(&path, None, gbk).unwrap().as_deref(), Some("中文内容\n"));
    // svn's own add takes non-UTF-8 text for binary (svn_io_detect_mimetype); the editor and the
    // diff viewer read both sides as text all the same.
    let props = wc.properties(&path).unwrap();
    assert!(props.iter().any(|(n, v)| n == "svn:mime-type" && v == "application/octet-stream"), "{props:?}");
    let (changed, _, _) = encoding_rs::GBK.encode("中文内容\n第二行\n");
    let changed = changed.into_owned();
    std::fs::write(&path, &changed).unwrap();
    assert_eq!(wc.line_hunks(&path, "中文内容\n第二行\n", false, gbk).unwrap().len(), 1);
    assert_eq!(wc.file_at(&path, Some("WT"), gbk).unwrap().as_deref(), Some("中文内容\n第二行\n"));
    // Marked as text, the unified diff decodes it too.
    wc.set_property(&path, "svn:mime-type", None).unwrap();
    commit(&wc, &[], "text after all");
    let (third, _, _) = encoding_rs::GBK.encode("中文内容\n第二行\n第三行\n");
    std::fs::write(&path, &third).unwrap();
    let diff = wc.diff_text(&path, false, gbk).unwrap();
    assert!(diff.contains("+第三行\n"), "{diff}");
    assert_eq!(wc.file_bytes_at(&bom, None).unwrap().unwrap(), b"\xEF\xBB\xBFwith bom\n");
}

/// `svn:eol-style native` stores LF and writes the platform's line ends: no change shown, the
/// gutter compares like with like. trans_tests.py (eol_change_is_text_mod, update_eol_style).
#[test]
fn m1_eol_style() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let path = write(&wc, "lines.txt", "one\r\ntwo\r\n");
    wc.files_added(std::slice::from_ref(&path)).unwrap();
    wc.set_property(&path, "svn:eol-style", Some("native")).unwrap();
    commit(&wc, &[], "eol");
    let other = repo.checkout("other");
    let checked_out = std::fs::read(other.root().join("lines.txt")).unwrap();
    let native = if cfg!(windows) { b"one\r\ntwo\r\n".to_vec() } else { b"one\ntwo\n".to_vec() };
    assert_eq!(checked_out, native);
    assert!(other.status().unwrap().is_empty(), "{:?}", rows(&other));
    let working = String::from_utf8(checked_out).unwrap();
    assert!(other.line_hunks(&other.root().join("lines.txt"), &working, false, utf8()).unwrap().is_empty());
    // CRLF ends written into an LF-style file are a change only where the text changed.
    let lf = write(&wc, "lf.txt", "a\nb\n");
    wc.files_added(std::slice::from_ref(&lf)).unwrap();
    wc.set_property(&lf, "svn:eol-style", Some("LF")).unwrap();
    commit(&wc, &[], "lf");
    std::fs::write(&lf, "a\nB\n").unwrap();
    assert_eq!(wc.line_hunks(&lf, "a\nB\n", false, utf8()).unwrap().len(), 1);
}

/// `svn:keywords`: an expanded `$Id$` in the working file is no change, and the base svn
/// gives the gutter is expanded the same way. trans_tests.py (keywords_from_birth).
#[test]
fn m1_keywords_are_not_changes() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let path = write(&wc, "kw.txt", "$Id$\nbody\n");
    wc.files_added(std::slice::from_ref(&path)).unwrap();
    wc.set_property(&path, "svn:keywords", Some("Id")).unwrap();
    commit(&wc, &[], "keywords");
    wc.update(&[], None, &CancellationToken::new()).unwrap();
    let working = std::fs::read_to_string(&path).unwrap();
    assert!(working.starts_with("$Id: kw.txt 2 "), "{working}");
    assert!(wc.status().unwrap().is_empty(), "{:?}", rows(&wc));
    assert!(wc.line_hunks(&path, &working, false, utf8()).unwrap().is_empty(), "base {:?}", base_of(&wc, &path));
    let edited = working.replace("body", "body!");
    std::fs::write(&path, &edited).unwrap();
    let hunks = wc.line_hunks(&path, &edited, false, utf8()).unwrap();
    assert_eq!((hunks.len(), hunks[0].start), (1, 1));
}

// ---- 2. working-copy shapes ----

/// An independent checkout inside a working copy is a working copy of its own: the outer
/// one lists it as one unversioned folder and never reaches into it.
#[test]
fn m2_nested_independent_checkout() {
    let Some(repo) = repo() else { return };
    let outer = repo.checkout("outer");
    let a = write(&outer, "a.txt", "a\n");
    outer.files_added(std::slice::from_ref(&a)).unwrap();
    commit(&outer, &[], "a");
    let inner_root = outer.root().join("inner");
    repo.svn(&repo.base, &["checkout", "-q", &format!("{}/branches", repo.url), inner_root.to_str().unwrap()]);
    let inner = ide_svn::WorkingCopy::discover(&inner_root, ctx()).unwrap().unwrap();
    assert_eq!(inner.root(), inner_root);
    let b = write(&inner, "b.txt", "b\n");
    inner.files_added(std::slice::from_ref(&b)).unwrap();
    assert_eq!(rows(&inner), ["b.txt:Added"]);
    assert_eq!(rows(&outer), ["inner:Untracked"], "the outer working copy sees an unversioned folder");
    std::fs::write(&a, "edited\n").unwrap();
    commit(&outer, &[], "outer only");
    assert_eq!(rows(&inner), ["b.txt:Added"], "untouched by the outer commit");
    assert_eq!(WorkingCopyRoot::of(&b), inner_root);
}

struct WorkingCopyRoot;
impl WorkingCopyRoot {
    fn of(path: &Path) -> PathBuf {
        ide_svn::WorkingCopy::discover(path, ctx()).unwrap().unwrap().root().to_path_buf()
    }
}

/// `svn:externals`, a folder and a file: the update brings them; their own changes are
/// not the outer working copy's (status runs with --ignore-externals, a commit leaves them
/// alone). externals_tests.py (checkout_with_externals, update_lose_external,
/// file_externals); IntelliJ SvnExternalTest.
#[test]
fn m2_externals_are_left_to_themselves() {
    let Some(repo) = repo() else { return };
    let cancel = CancellationToken::new();
    let source = repo.base.join("lib-import");
    std::fs::create_dir_all(&source).unwrap();
    std::fs::write(source.join("l.txt"), "lib\n").unwrap();
    repo.svn(
        &repo.base,
        &["import", "-q", "-m", "lib", source.to_str().unwrap(), &format!("{}/branches/lib", repo.url)],
    );
    let wc = repo.checkout("wc");
    let shared = write(&wc, "shared.txt", "shared\n");
    wc.files_added(std::slice::from_ref(&shared)).unwrap();
    commit(&wc, &[], "shared");
    wc.update(&[], None, &cancel).unwrap();
    wc.set_property(wc.root(), "svn:externals", Some("^/branches/lib ext\n^/trunk/shared.txt ext-file.txt\n")).unwrap();
    commit(&wc, &[wc.root().to_path_buf()], "externals");
    wc.update(&[], None, &cancel).unwrap();
    assert_eq!(std::fs::read_to_string(wc.root().join("ext/l.txt")).unwrap(), "lib\n");
    assert_eq!(std::fs::read_to_string(wc.root().join("ext-file.txt")).unwrap(), "shared\n");
    assert!(wc.status().unwrap().is_empty(), "externals are not changes: {:?}", rows(&wc));
    std::fs::write(wc.root().join("ext/l.txt"), "edited in the external\n").unwrap();
    std::fs::write(&shared, "edited here\n").unwrap();
    assert_eq!(rows(&wc), ["shared.txt:Modified"]);
    commit(&wc, &[], "outer");
    // The outer commit left the external's change alone: svn still lists it, in the external.
    let left = repo.svn(wc.root(), &["status"]);
    assert!(left.lines().any(|l| l.starts_with('M') && l.ends_with("l.txt")), "{left}");
    // The external's own working copy still has its change.
    let ext = ide_svn::WorkingCopy::discover(&wc.root().join("ext"), ctx()).unwrap().unwrap();
    assert_eq!(rows(&ext), ["l.txt:Modified"]);
}

/// Sparse checkouts keep their depth: an update does not bring what was left out, status and
/// commit work on what is there. depth_tests.py (depth_empty_checkout, depth_immediates_*).
#[test]
fn m2_sparse_checkouts() {
    let Some(repo) = repo() else { return };
    let cancel = CancellationToken::new();
    let full = repo.checkout("full");
    write(&full, "top.txt", "t\n");
    write(&full, "dir/inside.txt", "i\n");
    write(&full, "dir/deeper/deep.txt", "d\n");
    full.files_added(&[full.root().join("top.txt"), full.root().join("dir")]).unwrap();
    commit(&full, &[], "tree");
    let mut wcs = Vec::new();
    for (depth, expected) in [
        (ide_svn::Depth::Empty, vec![]),
        (ide_svn::Depth::Files, vec!["top.txt"]),
        (ide_svn::Depth::Immediates, vec!["dir", "top.txt"]),
    ] {
        let dest = repo.base.join(format!("{depth:?}"));
        let wc =
            ide_svn::WorkingCopy::checkout(&format!("{}/trunk", repo.url), None, &dest, depth, ctx(), &cancel).unwrap();
        let mut names: Vec<String> = std::fs::read_dir(wc.root())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|n| n != ".svn")
            .collect();
        names.sort();
        assert_eq!(names, expected, "{depth:?}");
        assert!(wc.status().unwrap().is_empty(), "{depth:?}: {:?}", rows(&wc));
        wc.update(&[], None, &cancel).unwrap();
        assert!(!wc.root().join("dir/inside.txt").exists(), "{depth:?}: the depth stays");
        wcs.push(wc);
    }
    for (i, wc) in wcs.iter().enumerate() {
        let new = write(wc, &format!("new-{i}.txt"), "n\n");
        commit(wc, std::slice::from_ref(&new), "from a sparse checkout");
        assert!(wc.status().unwrap().is_empty());
    }
}

/// A subtree switched to a branch shows `S` in svn and commits to the branch; the working
/// copy's label stays the root's line. switch_tests.py (commit_switched_things).
#[test]
fn m2_switched_subtree_and_mixed_revisions() {
    let Some(repo) = repo() else { return };
    let cancel = CancellationToken::new();
    let wc = repo.checkout("wc");
    let f = write(&wc, "sub/f.txt", "trunk\n");
    wc.files_added(&[wc.root().join("sub")]).unwrap();
    commit(&wc, &[], "sub");
    wc.create_line("branches/b", "branch", &cancel).unwrap();
    wc.update(&[], None, &cancel).unwrap();
    repo.svn(wc.root(), &["switch", "-q", &format!("{}/branches/b/sub", repo.url), "sub"]);
    assert!(svn_status(&repo, &wc).contains("S"), "{}", svn_status(&repo, &wc));
    assert!(wc.status().unwrap().is_empty(), "switched is no change: {:?}", rows(&wc));
    assert_eq!(wc.head_label().as_deref(), Some("trunk"));
    std::fs::write(&f, "on the branch\n").unwrap();
    let rev = commit(&wc, &[], "into the switched subtree");
    let files: Vec<String> = wc.commit_files(&rev).unwrap().into_iter().map(|c| c.path).collect();
    assert_eq!(files, ["/branches/b/sub/f.txt"], "outside the working copy's line: the repository path");
    // Mixed revisions: the file is newer than the folder; its base is still its own.
    assert_eq!(wc.file_at(&f, None, utf8()).unwrap().as_deref(), Some("on the branch\n"));
    let entries = wc.entries(&[]).unwrap();
    assert!(entries.iter().any(|e| e.path.ends_with("sub") && e.switched), "{entries:?}");
}

/// A working copy svn has to upgrade (E155036) is an error with that advice; a stale lock (`L`,
/// E155004) asks for Cleanup and Cleanup clears it.
#[test]
fn m2_old_format_and_stale_lock() {
    let Some(repo) = repo() else { return };
    // Writing svn's database needs sqlite3 (a failure in CI without it).
    if !have(&["sqlite3"]) {
        return;
    }
    let sqlite = which("sqlite3").unwrap();
    let sql = |wc: &Path, statement: &str| {
        let status = std::process::Command::new(&sqlite).arg(wc.join(".svn/wc.db")).arg(statement).status().unwrap();
        assert!(status.success());
    };
    let wc = repo.checkout("wc");
    let a = write(&wc, "a.txt", "a\n");
    wc.files_added(std::slice::from_ref(&a)).unwrap();
    commit(&wc, &[], "a");
    sql(wc.root(), "insert into WC_LOCK (wc_id, local_dir_relpath, locked_levels) values (1, '', -1)");
    std::fs::write(&a, "b\n").unwrap();
    let err = wc.commit("locked", &chosen(&wc, &[]), &|_: &Path| Ok(utf8())).unwrap_err();
    assert!(err.message.contains("Cleanup"), "{err:?}");
    wc.cleanup(&CancellationToken::new()).unwrap();
    commit(&wc, &[], "after cleanup");

    let old = repo.checkout("old");
    sql(old.root(), "pragma user_version = 29");
    let err = ide_svn::WorkingCopy::discover(old.root(), ctx()).unwrap_err();
    assert!(err.message.contains("svn upgrade"), "{err:?}");
}

/// A Git repository inside a working copy, and a folder with both `.git` and `.svn`, are
/// routed by the host (crates/ide-host/tests/svn.rs); here: svn lists the Git checkout as an
/// unversioned folder and never touches it.
#[test]
fn m2_git_inside_a_working_copy() {
    let Some(repo) = repo() else { return };
    if !have(&["git"]) {
        return;
    }
    let wc = repo.checkout("wc");
    let git = wc.root().join("tool");
    std::fs::create_dir(&git).unwrap();
    let status = std::process::Command::new("git").arg("init").arg("-q").arg(&git).status();
    assert!(status.is_ok_and(|s| s.success()));
    std::fs::write(git.join("g.txt"), "g\n").unwrap();
    assert_eq!(rows(&wc), ["tool:Untracked"]);
    // Discarding the root, or the Git checkout's own row, never deletes another repository.
    wc.discard(std::slice::from_ref(&wc.root().to_path_buf())).unwrap();
    wc.discard(std::slice::from_ref(&git)).unwrap();
    assert!(git.join(".git").exists() && git.join("g.txt").exists());
    // An unversioned file next to it does go, as an untracked file does in Git.
    let stray = write(&wc, "stray.txt", "s\n");
    wc.discard(std::slice::from_ref(&wc.root().to_path_buf())).unwrap();
    assert!(!stray.exists());
}

// ---- 3. status codes ----

/// A working copy with one file or folder in every state `svn status` reports.
fn every_state(repo: &Repo) -> ide_svn::WorkingCopy {
    let cancel = CancellationToken::new();
    let wc = repo.checkout("wc");
    let names = [
        "modified.txt",
        "deleted.txt",
        "replaced.txt",
        "conflicted.txt",
        "missing.txt",
        "obstructed.txt",
        "props.txt",
        "locked.txt",
        "moved-from.txt",
        "copied-from.txt",
    ];
    for name in names {
        write(&wc, name, "base\n");
    }
    write(&wc, "olddir/child.txt", "c\n");
    write(&wc, "olddir/sub/deeper.txt", "d\n");
    write(&wc, "switched/s.txt", "s\n");
    let mut added: Vec<PathBuf> = names.iter().map(|n| wc.root().join(n)).collect();
    added.extend([wc.root().join("olddir"), wc.root().join("switched")]);
    wc.files_added(&added).unwrap();
    wc.set_property(wc.root(), "svn:ignore", Some("*.log\nignored-dir\n")).unwrap();
    commit(&wc, &[], "base");
    wc.create_line("branches/b", "branch", &cancel).unwrap();
    // The incoming side of a text conflict.
    let other = repo.checkout("other");
    std::fs::write(other.root().join("conflicted.txt"), "theirs\n").unwrap();
    commit(&other, &[], "theirs");
    wc.update(&[], None, &cancel).unwrap();

    let p = |n: &str| wc.root().join(n);
    write(&wc, "added.txt", "new\n");
    wc.files_added(&[p("added.txt")]).unwrap();
    write(&wc, "newdir/a.txt", "a\n");
    write(&wc, "newdir/deep/b.txt", "b\n");
    wc.files_added(&[p("newdir")]).unwrap();
    std::fs::write(p("modified.txt"), "changed\n").unwrap();
    repo.svn(wc.root(), &["delete", "-q", "deleted.txt", "olddir"]);
    repo.svn(wc.root(), &["delete", "-q", "replaced.txt"]);
    write(&wc, "replaced.txt", "anew\n");
    repo.svn(wc.root(), &["add", "-q", "replaced.txt"]);
    std::fs::write(p("conflicted.txt"), "mine\n").unwrap();
    std::fs::remove_file(p("missing.txt")).unwrap();
    std::fs::remove_file(p("obstructed.txt")).unwrap();
    std::fs::create_dir(p("obstructed.txt")).unwrap();
    wc.set_property(&p("props.txt"), "review", Some("yes")).unwrap();
    wc.lock(&[p("locked.txt")], "mine", false, &cancel).unwrap();
    std::fs::rename(p("moved-from.txt"), p("moved-to.txt")).unwrap();
    wc.file_moved(&p("moved-from.txt"), &p("moved-to.txt")).unwrap();
    repo.svn(wc.root(), &["copy", "-q", "copied-from.txt", "copied-to.txt"]);
    repo.svn(wc.root(), &["switch", "-q", &format!("{}/branches/b/switched", repo.url), "switched"]);
    write(&wc, "unversioned.txt", "u\n");
    write(&wc, "build.log", "ignored\n");
    write(&wc, "ignored-dir/inside.txt", "ignored too\n");
    // The conflict: update again with a newer revision on the server.
    let other2 = repo.checkout("other2");
    std::fs::write(other2.root().join("conflicted.txt"), "theirs again\n").unwrap();
    commit(&other2, &[], "theirs again");
    wc.update(&[p("conflicted.txt")], None, &cancel).unwrap();
    wc
}

/// Every state `svn status` reports, and how the Changes view shows it. Columns per
/// `svn help status`; stat_tests.py is svn's own authority.
#[test]
fn m3_status_codes() {
    let Some(repo) = repo() else { return };
    let wc = every_state(&repo);
    let p = |n: &str| wc.root().join(n);
    let svn = svn_status(&repo, &wc);
    for (letters, name) in [
        ("A       added.txt", "added"),
        ("D       deleted.txt", "deleted"),
        ("M       modified.txt", "modified"),
        ("R       replaced.txt", "replaced"),
        ("C       conflicted.txt", "conflicted"),
        ("!       missing.txt", "missing"),
        ("~       obstructed.txt", "obstructed"),
        (" M      props.txt", "props only"),
        ("     K  locked.txt", "own lock"),
        ("A  +    moved-to.txt", "moved, with history"),
        ("A  +    copied-to.txt", "copied, with history"),
        ("    S   switched", "switched"),
        ("?       unversioned.txt", "unversioned"),
    ] {
        assert!(svn.lines().any(|l| l.starts_with(letters)), "{name}: {letters:?} in\n{svn}");
    }
    assert!(!svn.contains("build.log") && !svn.contains("ignored-dir"), "ignored: {svn}");

    let rows = rows(&wc);
    let expected = [
        "added.txt:Added",
        "conflicted.txt:Conflicted",
        "copied-to.txt:Added",
        "deleted.txt:Deleted",
        "missing.txt:Deleted",
        "modified.txt:Modified",
        "moved-to.txt:Renamed",
        "newdir/a.txt:Added",
        "newdir/deep/b.txt:Added",
        "obstructed.txt:Modified",
        "olddir:Deleted",
        "props.txt:Modified",
        "replaced.txt:Modified",
        "unversioned.txt:Untracked",
    ];
    assert_eq!(rows, expected, "svn status:\n{svn}");
    // The source of the move is part of its Renamed row; the lock and the switch are no changes.
    let moved = wc.status().unwrap().into_iter().find(|f| f.rel_path == "moved-to.txt").unwrap();
    assert_eq!(moved.renamed_from.as_deref(), Some("moved-from.txt"));
    let entries = wc.entries(&[]).unwrap();
    let locked = entries.iter().find(|e| e.path.ends_with("locked.txt")).unwrap();
    assert_eq!(locked.lock.as_ref().map(|l| l.comment.as_str()), Some("mine"));
    assert!(entries.iter().any(|e| e.path.ends_with("switched") && e.switched));
    // Conflict files are part of the conflict, not unversioned files.
    assert!(p("conflicted.txt.mine").exists());
    assert!(!rows.iter().any(|r| r.contains(".mine") || r.contains(".r")), "{rows:?}");
}

/// The working copy's own lock (`L`, an interrupted command) is no change of a file.
#[test]
fn m3_locked_working_copy_is_no_change() {
    let Some(repo) = repo() else { return };
    // Writing svn's database needs sqlite3 (a failure in CI without it).
    if !have(&["sqlite3"]) {
        return;
    }
    let sqlite = which("sqlite3").unwrap();
    let wc = repo.checkout("wc");
    let status = std::process::Command::new(&sqlite)
        .arg(wc.root().join(".svn/wc.db"))
        .arg("insert into WC_LOCK (wc_id, local_dir_relpath, locked_levels) values (1, '', -1)")
        .status()
        .unwrap();
    assert!(status.success());
    assert!(svn_status(&repo, &wc).starts_with("  L"));
    assert!(wc.status().unwrap().is_empty(), "{:?}", rows(&wc));
}

// ---- 4. write operations ----

fn message_of(repo: &Repo, revision: &str) -> String {
    let xml = repo.svn(&repo.base, &["log", "--xml", "-r", revision, &repo.url]);
    let start = xml.find("<msg>").map(|i| i + 5);
    start.map(|s| xml[s..xml.find("</msg>").unwrap()].to_owned()).unwrap_or_default()
}

/// Commit shapes: a move (both halves), a copy, a property change, and messages svn and
/// a command line could take apart. commit_tests.py, move_tests.py, copy_tests.py.
#[test]
fn m4_commit_shapes_and_messages() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let p = |n: &str| wc.root().join(n);
    for name in ["a.txt", "b.txt", "c.txt"] {
        write(&wc, name, &format!("{name}\n"));
    }
    wc.files_added(&[p("a.txt"), p("b.txt"), p("c.txt")]).unwrap();
    commit(&wc, &[], "base");

    // The destination of a move alone: its source goes with it.
    std::fs::create_dir(p("dir")).unwrap();
    std::fs::rename(p("a.txt"), p("dir/a2.txt")).unwrap();
    wc.file_moved(&p("a.txt"), &p("dir/a2.txt")).unwrap();
    let r = commit(&wc, &[p("dir/a2.txt")], "move");
    let changed = repo.svn(&repo.base, &["log", "-v", "-q", "-r", &r, &repo.url]);
    assert!(
        changed.contains("D /trunk/a.txt") && changed.contains("A /trunk/dir/a2.txt (from /trunk/a.txt:"),
        "{changed}"
    );
    assert!(wc.status().unwrap().is_empty(), "{:?}", rows(&wc));

    // A copy, with history.
    repo.svn(wc.root(), &["copy", "-q", "b.txt", "b-copy.txt"]);
    let r = commit(&wc, &[p("b-copy.txt")], "copy");
    assert!(
        repo.svn(&repo.base, &["log", "-v", "-q", "-r", &r, &repo.url])
            .contains("A /trunk/b-copy.txt (from /trunk/b.txt:")
    );

    // Properties only.
    wc.set_property(&p("c.txt"), "review", Some("done")).unwrap();
    let r = commit(&wc, &[p("c.txt")], "props");
    assert!(repo.svn(&repo.base, &["log", "-v", "-q", "-r", &r, &repo.url]).contains("M /trunk/c.txt"));
    assert_eq!(std::fs::read_to_string(p("c.txt")).unwrap(), "c.txt\n");

    // Nothing chosen commits nothing: there is no staging area to fall back on.
    std::fs::write(p("b.txt"), "unchosen\n").unwrap();
    let err = wc.commit("all?", &ide_vcs::CommitOptions::default(), &|_: &Path| Ok(utf8())).unwrap_err();
    assert_eq!(err.message, "choose the changes to commit");
    assert_eq!(rows(&wc), ["b.txt:Modified"], "nothing was committed");

    // Messages: each comes back as written (svn stores a message without its trailing newline as is).
    for message in
        ["中文说明 日本語", "emoji 🎉 done", "subject\n\nbody line 1\nbody line 2", "-m --not-an-option", "--", ""]
    {
        std::fs::write(p("b.txt"), format!("{message:?}\n")).unwrap();
        let r = commit(&wc, &[p("b.txt")], message);
        assert_eq!(message_of(&repo, &r), message, "{message:?}");
    }
}

/// A commit svn refuses: the file was deleted or changed on the server, or someone else
/// holds its lock. svn:needs-lock files go back to read-only once committed.
/// commit_tests.py (out-of-date), lock_tests.py.
#[test]
fn m4_commits_svn_refuses() {
    let Some(repo) = repo() else { return };
    let cancel = CancellationToken::new();
    let wc = repo.checkout("wc");
    let p = |n: &str| wc.root().join(n);
    write(&wc, "gone.txt", "g\n");
    write(&wc, "locked.txt", "l\n");
    wc.files_added(&[p("gone.txt"), p("locked.txt")]).unwrap();
    wc.set_property(&p("locked.txt"), "svn:needs-lock", Some("*")).unwrap();
    commit(&wc, &[], "base");
    let other = repo.checkout("other");
    repo.svn(other.root(), &["delete", "-q", "gone.txt"]);
    commit(&other, &[], "delete");

    std::fs::write(p("gone.txt"), "edited\n").unwrap();
    let err = wc.commit("edit", &chosen(&wc, &[]), &|_: &Path| Ok(utf8())).unwrap_err();
    assert!(err.message.starts_with("out of date"), "{err:?}");

    // needs-lock: locked by the other working copy, so this one cannot commit.
    other.lock(&[other.root().join("locked.txt")], "theirs", false, &cancel).unwrap();
    wc.discard(&[p("gone.txt")]).unwrap();
    wc.update(&[], None, &cancel).unwrap();
    assert!(std::fs::metadata(p("locked.txt")).unwrap().permissions().readonly());
    let mut perms = std::fs::metadata(p("locked.txt")).unwrap().permissions();
    #[allow(clippy::permissions_set_readonly_false)]
    perms.set_readonly(false);
    std::fs::set_permissions(p("locked.txt"), perms).unwrap();
    std::fs::write(p("locked.txt"), "mine\n").unwrap();
    let err = wc.commit("edit", &chosen(&wc, &[]), &|_: &Path| Ok(utf8())).unwrap_err();
    assert_eq!(err.kind, ide_core::error::ErrorKind::PermissionDenied, "{err:?}");
    // Stealing the lock, committing, and the file is read-only and unlocked again.
    wc.lock(&[p("locked.txt")], "stolen", true, &cancel).unwrap();
    assert!(repo.svn(other.root(), &["status", "-u"]).contains("     T  "), "the other lock is stolen");
    commit(&wc, &[], "with the lock");
    assert!(std::fs::metadata(p("locked.txt")).unwrap().permissions().readonly());
    assert!(wc.entries(&[p("locked.txt")]).unwrap().iter().all(|e| e.lock.is_none()), "the commit released the lock");
    // Unlock by force of someone else's lock.
    other.update(&[], None, &cancel).unwrap();
    other.lock(&[other.root().join("locked.txt")], "again", false, &cancel).unwrap();
    assert!(wc.unlock(&[p("locked.txt")], false, &cancel).is_err(), "not my lock");
    wc.unlock(&[p("locked.txt")], true, &cancel).unwrap();
    assert!(!repo.svn(&repo.base, &["info", &format!("{}/trunk/locked.txt", repo.url)]).contains("Lock Owner"));
}

/// Discard, unstage and stage of every state `svn status` reports. revert_tests.py.
#[test]
fn m4_discard_unstage_and_stage_every_state() {
    let Some(repo) = repo() else { return };
    let wc = every_state(&repo);
    let p = |n: &str| wc.root().join(n);

    // Stage: unversioned and missing files become additions and deletions.
    wc.stage(&[p("unversioned.txt"), p("missing.txt")]).unwrap();
    let after = rows(&wc);
    assert!(
        after.contains(&"unversioned.txt:Added".to_owned()) && after.contains(&"missing.txt:Deleted".to_owned()),
        "{after:?}"
    );
    // Unstage: additions become unversioned, the disk stays.
    wc.unstage(&[p("unversioned.txt"), p("added.txt"), p("newdir/a.txt")]).unwrap();
    let after = rows(&wc);
    for row in ["unversioned.txt:Untracked", "added.txt:Untracked"] {
        assert!(after.contains(&row.to_owned()), "{row} in {after:?}");
    }
    assert!(p("added.txt").exists() && p("newdir/a.txt").exists());
    wc.unstage(&[p("newdir/deep/b.txt")]).unwrap();
    let after = rows(&wc);
    assert!(
        after.contains(&"newdir/a.txt:Untracked".to_owned())
            && after.contains(&"newdir/deep/b.txt:Untracked".to_owned()),
        "an added folder with nothing added in it is new again: {after:?}"
    );

    // Discard of every row: back to the base revision, new files gone.
    let all: Vec<PathBuf> = wc.status().unwrap().into_iter().map(|f| f.path.into()).collect();
    wc.discard(&all).unwrap();
    assert!(wc.status().unwrap().is_empty(), "{:?}\n{}", rows(&wc), svn_status(&repo, &wc));
    for name in
        ["modified.txt", "deleted.txt", "missing.txt", "obstructed.txt", "props.txt", "moved-from.txt", "replaced.txt"]
    {
        assert!(p(name).is_file(), "{name}");
    }
    assert_eq!(std::fs::read_to_string(p("modified.txt")).unwrap(), "base\n");
    assert_eq!(std::fs::read_to_string(p("replaced.txt")).unwrap(), "base\n");
    assert!(p("olddir/sub/deeper.txt").is_file());
    for gone in ["added.txt", "newdir", "unversioned.txt", "moved-to.txt", "copied-to.txt", "conflicted.txt.mine"] {
        assert!(!p(gone).exists(), "{gone}");
    }
    assert!(wc.properties(&p("props.txt")).unwrap().is_empty());
    // What is no change stays: the lock, the switch, ignored files.
    assert!(wc.entries(&[p("locked.txt")]).unwrap()[0].lock.is_some());
    assert!(svn_status(&repo, &wc).contains("    S   switched"));
    assert!(p("build.log").exists() && p("ignored-dir/inside.txt").exists());
}

/// A folder whose only change is a property: discard and unstage of it leave its files' own
/// changes alone.
#[test]
fn m4_folder_property_change_alone() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let p = |n: &str| wc.root().join(n);
    write(&wc, "d/f.txt", "f\n");
    wc.files_added(&[p("d")]).unwrap();
    commit(&wc, &[], "base");
    wc.set_property(&p("d"), "svn:ignore", Some("*.tmp")).unwrap();
    std::fs::write(p("d/f.txt"), "edited\n").unwrap();
    write(&wc, "d/new.txt", "n\n");
    wc.files_added(&[p("d/new.txt")]).unwrap();
    assert_eq!(rows(&wc), ["d/f.txt:Modified", "d/new.txt:Added", "d:Modified"]);
    wc.unstage(&[p("d")]).unwrap();
    assert_eq!(rows(&wc), ["d/f.txt:Modified", "d/new.txt:Added", "d:Modified"], "a property change is no addition");
    wc.discard(&[p("d")]).unwrap();
    assert_eq!(rows(&wc), ["d/f.txt:Modified", "d/new.txt:Added"]);
    assert_eq!(std::fs::read_to_string(p("d/f.txt")).unwrap(), "edited\n");
}

/// What the project tree does on disk, and what svn records. move_tests.py, IntelliJ
/// SvnAddTest / SvnDeleteTest / SvnRenameTest.
#[test]
fn m4_ide_file_operations() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let p = |n: &str| wc.root().join(n);
    write(&wc, "a/one.txt", "1\n");
    write(&wc, "a/two.txt", "2\n");
    write(&wc, "b/three.txt", "3\n");
    write(&wc, "c/four.txt", "4\n");
    wc.files_added(&[p("a"), p("b"), p("c")]).unwrap();
    wc.set_property(wc.root(), "svn:ignore", Some("build\n*.log")).unwrap();
    commit(&wc, &[], "base");

    // New files where svn:ignore covers them are left unversioned and out of sight.
    write(&wc, "build/out.txt", "o\n");
    write(&wc, "x.log", "l\n");
    write(&wc, "a/fresh.txt", "f\n");
    wc.files_added(&[p("build/out.txt"), p("build"), p("x.log"), p("a/fresh.txt")]).unwrap();
    assert_eq!(rows(&wc), ["a/fresh.txt:Added"]);
    assert!(!svn_status(&repo, &wc).contains("build"));

    // Across folders, and into a folder that is new.
    std::fs::rename(p("a/one.txt"), p("b/one.txt")).unwrap();
    wc.file_moved(&p("a/one.txt"), &p("b/one.txt")).unwrap();
    std::fs::create_dir_all(p("new/deeper")).unwrap();
    std::fs::rename(p("a/two.txt"), p("new/deeper/two.txt")).unwrap();
    wc.file_moved(&p("a/two.txt"), &p("new/deeper/two.txt")).unwrap();
    let status = wc.status().unwrap();
    let renamed: Vec<(&str, Option<&str>)> = status
        .iter()
        .filter(|f| f.unstaged == Some(ChangeKind::Renamed))
        .map(|f| (f.rel_path.as_str(), f.renamed_from.as_deref()))
        .collect();
    assert_eq!(
        renamed,
        [("b/one.txt", Some("a/one.txt")), ("new/deeper/two.txt", Some("a/two.txt"))],
        "{:?}",
        rows(&wc)
    );

    // Out of the working copy: a deletion here.
    let outside = repo.base.join("outside.txt");
    std::fs::rename(p("b/three.txt"), &outside).unwrap();
    wc.file_moved(&p("b/three.txt"), &outside).unwrap();
    assert!(rows(&wc).contains(&"b/three.txt:Deleted".to_owned()), "{:?}", rows(&wc));

    // A folder deleted with its files: one deletion.
    std::fs::remove_dir_all(p("c")).unwrap();
    wc.files_deleted(&[p("c")]).unwrap();
    assert!(rows(&wc).contains(&"c:Deleted".to_owned()), "{:?}", rows(&wc));
    assert!(!rows(&wc).iter().any(|r| r.starts_with("c/")), "{:?}", rows(&wc));

    commit(&wc, &[], "all of it");
    assert!(wc.status().unwrap().is_empty(), "{:?}", rows(&wc));
    let fresh = repo.checkout("fresh");
    let has = |n: &str| fresh.root().join(n).exists();
    assert!(has("b/one.txt") && has("new/deeper/two.txt") && has("a/fresh.txt"));
    assert!(!has("a/one.txt") && !has("b/three.txt") && !has("c") && !has("build"));
}

/// Update to a revision, and a switch to a tag with changes of one's own.
/// update_tests.py, switch_tests.py.
#[test]
fn m4_update_to_a_revision_and_switch_with_changes() {
    let Some(repo) = repo() else { return };
    let cancel = CancellationToken::new();
    let wc = repo.checkout("wc");
    let p = |n: &str| wc.root().join(n);
    write(&wc, "a.txt", "1\n");
    wc.files_added(&[p("a.txt")]).unwrap();
    let r2 = commit(&wc, &[], "one");
    std::fs::write(p("a.txt"), "2\n").unwrap();
    commit(&wc, &[], "two");
    wc.create_line("branches/tag-1", "tag", &cancel).unwrap();

    assert_eq!(wc.update(&[], Some(&r2), &cancel).unwrap().to_string(), r2);
    assert_eq!(std::fs::read_to_string(p("a.txt")).unwrap(), "1\n");
    wc.update(&[], None, &cancel).unwrap();
    assert_eq!(std::fs::read_to_string(p("a.txt")).unwrap(), "2\n");

    write(&wc, "b.txt", "local\n");
    wc.files_added(&[p("b.txt")]).unwrap();
    std::fs::write(p("a.txt"), "2\nlocal\n").unwrap();
    wc.switch_line("branches/tag-1", &cancel).unwrap();
    assert_eq!(wc.repository().path, "/branches/tag-1");
    assert_eq!(rows(&wc), ["a.txt:Modified", "b.txt:Added"], "local changes come along");
    assert_eq!(std::fs::read_to_string(p("a.txt")).unwrap(), "2\nlocal\n");
}

/// One step of a tree-conflict scenario.
#[derive(Clone, Copy)]
enum Op {
    Write(&'static str, &'static str),
    Svn(&'static [&'static str]),
}

/// A row of IntelliJ's TreeConflictData (svn4idea tests, Apache-2.0; see NOTICE), with its
/// name, files and contents: what the other working copy
/// commits, what this one has, the conflicted path, and, after Accept Yours, what `svn
/// status` shows at given paths (`'_'`: nothing; several letters: any of them).
struct TreeRow {
    name: &'static str,
    theirs: &'static [Op],
    mine: &'static [Op],
    victim: &'static str,
    ours: &'static [(&'static str, &'static str)],
    /// Paths Accept Theirs need not bring to the other side's state (the local move's source).
    excluded: &'static [&'static str],
}

fn apply(repo: &Repo, wc: &ide_svn::WorkingCopy, ops: &[Op]) {
    for op in ops {
        match *op {
            Op::Write(rel, text) => {
                write(wc, rel, text);
            }
            Op::Svn(args) => {
                repo.svn(wc.root(), args);
            }
        }
    }
}

/// `path -> first column` of `svn status`, `_` when svn lists nothing there.
fn status_letter(repo: &Repo, wc: &ide_svn::WorkingCopy, rel: &str) -> char {
    let out = repo.svn(wc.root(), &["status", "--depth", "empty", rel]);
    out.lines()
        // svn prints `\` between folders on Windows.
        .find(|l| l.len() > 8 && l[8..].replace('\\', "/") == rel)
        .and_then(|l| l.chars().next())
        .map_or('_', |c| if c == ' ' { '_' } else { c })
}

/// Every file under `dir` (not `.svn`), relative, with its text.
fn files_of(dir: &Path) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        for e in std::fs::read_dir(&d).unwrap() {
            let path = e.unwrap().path();
            if path.file_name().is_some_and(|n| n == ".svn") {
                continue;
            }
            if path.is_dir() {
                stack.push(path);
            } else {
                let rel = path.strip_prefix(dir).unwrap().to_string_lossy().replace('\\', "/");
                out.push((rel, std::fs::read_to_string(&path).unwrap()));
            }
        }
    }
    out.sort();
    out
}

const TREE_ROWS: &[TreeRow] = &[
    TreeRow {
        name: "FileToFile.MINE_UNV_THEIRS_ADD",
        theirs: &[Op::Write("source/added.txt", "added\n"), Op::Svn(&["add", "-q", "source/added.txt"])],
        mine: &[Op::Write("source/added.txt", "unversioned text\n")],
        victim: "source/added.txt",
        ours: &[("source/added.txt", "DMR")],
        excluded: &[],
    },
    TreeRow {
        name: "FileToFile.MINE_EDIT_THEIRS_DELETE",
        theirs: &[Op::Svn(&["delete", "-q", "source/s1.txt"])],
        mine: &[Op::Write("source/s1.txt", "1*2*3\n")],
        victim: "source/s1.txt",
        ours: &[("source/s1.txt", "A")],
        excluded: &[],
    },
    TreeRow {
        name: "FileToFile.MINE_DELETE_THEIRS_EDIT",
        theirs: &[Op::Write("source/s1.txt", "edited\n")],
        mine: &[Op::Svn(&["delete", "-q", "source/s1.txt"])],
        victim: "source/s1.txt",
        ours: &[("source/s1.txt", "D")],
        excluded: &[],
    },
    TreeRow {
        name: "FileToFile.MINE_EDIT_THEIRS_MOVE",
        theirs: &[Op::Svn(&["move", "-q", "source/s1.txt", "source/s1renamed.txt"])],
        mine: &[Op::Write("source/s1.txt", "1*2*3\n")],
        victim: "source/s1.txt",
        ours: &[("source/s1.txt", "A")],
        excluded: &[],
    },
    TreeRow {
        name: "FileToFile.MINE_UNV_THEIRS_MOVE",
        theirs: &[Op::Svn(&["move", "-q", "source/s1.txt", "source/s1renamed.txt"])],
        mine: &[Op::Write("source/s1renamed.txt", "1*2*3\n")],
        victim: "source/s1renamed.txt",
        ours: &[("source/s1renamed.txt", "DMR")],
        excluded: &[],
    },
    TreeRow {
        name: "FileToFile.MINE_MOVE_THEIRS_EDIT",
        theirs: &[Op::Write("source/s1.txt", "edited\n")],
        mine: &[Op::Svn(&["move", "-q", "source/s1.txt", "source/s1moved.txt"])],
        victim: "source/s1.txt",
        ours: &[("source/s1moved.txt", "A"), ("source/s1.txt", "D")],
        excluded: &[],
    },
    TreeRow {
        name: "FileToFile.MINE_MOVE_THEIRS_ADD",
        theirs: &[Op::Write("source/s1moved.txt", "added\n"), Op::Svn(&["add", "-q", "source/s1moved.txt"])],
        mine: &[
            Op::Svn(&["copy", "-q", "source/s1.txt", "source/s1moved.txt"]),
            Op::Svn(&["delete", "-q", "source/s1.txt"]),
        ],
        victim: "source/s1moved.txt",
        ours: &[("source/s1moved.txt", "R"), ("source/s1.txt", "D")],
        excluded: &["source/s1.txt"],
    },
    TreeRow {
        name: "DirToDir.MINE_UNV_THEIRS_ADD",
        theirs: &[Op::Write("source/addedDir/added.txt", "added\n"), Op::Svn(&["add", "-q", "source/addedDir"])],
        mine: &[Op::Write("source/addedDir/unv.txt", "unversioned\n")],
        victim: "source/addedDir",
        ours: &[("source/addedDir", "DMR"), ("source/addedDir/unv.txt", "?")],
        excluded: &[],
    },
    // IntelliJ disabled this row ("not a conflict since svn 1.7.7"); svn 1.15 reports it again.
    TreeRow {
        name: "DirToDir.MINE_EDIT_THEIRS_DELETE",
        theirs: &[Op::Svn(&["delete", "-q", "source"])],
        mine: &[Op::Write("source/s1.txt", "1*2*3\n")],
        victim: "source",
        ours: &[("source", "A"), ("source/s1.txt", "M")],
        excluded: &[],
    },
    TreeRow {
        name: "DirToDir.MINE_DELETE_THEIRS_EDIT",
        theirs: &[Op::Write("source/s1.txt", "edited\n")],
        mine: &[Op::Svn(&["delete", "-q", "source"])],
        victim: "source",
        ours: &[("source", "D")],
        excluded: &[],
    },
    TreeRow {
        name: "DirToDir.MINE_EDIT_THEIRS_MOVE",
        theirs: &[Op::Svn(&["move", "-q", "source", "source1"])],
        mine: &[Op::Write("source/s1.txt", "1*2*3\n")],
        victim: "source",
        ours: &[("source/s1.txt", "AM")],
        excluded: &[],
    },
    TreeRow {
        name: "DirToDir.MINE_UNV_THEIRS_MOVE",
        theirs: &[Op::Svn(&["move", "-q", "source", "source1"])],
        mine: &[Op::Write("source1/unv.txt", "unversioned\n")],
        victim: "source1",
        ours: &[("source1", "DMR"), ("source1/unv.txt", "?")],
        excluded: &[],
    },
    TreeRow {
        name: "DirToDir.MINE_MOVE_THEIRS_EDIT",
        theirs: &[Op::Write("source/s1.txt", "edited\n")],
        mine: &[Op::Svn(&["copy", "-q", "source", "sourceNew"]), Op::Svn(&["delete", "-q", "source"])],
        victim: "source",
        ours: &[("sourceNew", "A"), ("source", "D")],
        // A copy, not a move: a change of its own, which Accept Theirs on `source` keeps.
        excluded: &["sourceNew"],
    },
    TreeRow {
        name: "DirToDir.MINE_MOVE_THEIRS_ADD",
        theirs: &[Op::Write("sourceNew/added.txt", "added\n"), Op::Svn(&["add", "-q", "sourceNew"])],
        mine: &[Op::Svn(&["copy", "-q", "source", "sourceNew"]), Op::Svn(&["delete", "-q", "source"])],
        victim: "sourceNew",
        ours: &[("sourceNew", "R"), ("source", "D")],
        excluded: &["source", "source/s1.txt", "source/s2.txt"],
    },
    TreeRow {
        name: "FileToDir.MINE_UNV_THEIRS_ADD",
        theirs: &[Op::Write("addedDir/added.txt", "added\n"), Op::Svn(&["add", "-q", "addedDir"])],
        mine: &[Op::Write("addedDir", "unversioned\n")],
        victim: "addedDir",
        ours: &[("addedDir", "DMR~")],
        excluded: &[],
    },
    TreeRow {
        name: "FileToDir.MINE_ADD_THEIRS_ADD",
        theirs: &[Op::Write("addedDir/added.txt", "added\n"), Op::Svn(&["add", "-q", "addedDir"])],
        mine: &[Op::Write("addedDir", "unversioned\n"), Op::Svn(&["add", "-q", "addedDir"])],
        victim: "addedDir",
        ours: &[("addedDir", "R")],
        excluded: &[],
    },
    TreeRow {
        name: "FileToDir.MINE_UNV_THEIRS_MOVE",
        theirs: &[Op::Svn(&["move", "-q", "source", "source1"])],
        mine: &[Op::Write("source1", "unversioned\n")],
        victim: "source1",
        ours: &[("source1", "DMR~")],
        excluded: &[],
    },
    TreeRow {
        name: "FileToDir.MINE_ADD_THEIRS_MOVE",
        theirs: &[Op::Svn(&["move", "-q", "source", "source1"])],
        mine: &[Op::Write("source1", "unversioned\n"), Op::Svn(&["add", "-q", "source1"])],
        victim: "source1",
        ours: &[("source1", "R")],
        excluded: &[],
    },
    TreeRow {
        name: "FileToDir.MINE_MOVE_THEIRS_ADD",
        theirs: &[Op::Write("addedDir/added.txt", "added\n"), Op::Svn(&["add", "-q", "addedDir"])],
        mine: &[Op::Svn(&["copy", "-q", "source/s1.txt", "addedDir"]), Op::Svn(&["delete", "-q", "source/s1.txt"])],
        victim: "addedDir",
        ours: &[("addedDir", "R"), ("source/s1.txt", "D")],
        excluded: &["source/s1.txt"],
    },
    TreeRow {
        name: "DirToFile.MINE_UNV_THEIRS_ADD",
        theirs: &[Op::Write("addedDir.txt", "added\n"), Op::Svn(&["add", "-q", "addedDir.txt"])],
        mine: &[Op::Write("addedDir.txt/unv.txt", "unversioned\n")],
        victim: "addedDir.txt",
        ours: &[("addedDir.txt", "DMR~"), ("addedDir.txt/unv.txt", "?")],
        excluded: &[],
    },
    TreeRow {
        name: "DirToFile.MINE_ADD_THEIRS_ADD",
        theirs: &[Op::Write("addedDir.txt", "added\n"), Op::Svn(&["add", "-q", "addedDir.txt"])],
        mine: &[Op::Write("addedDir.txt/unv.txt", "unversioned\n"), Op::Svn(&["add", "-q", "addedDir.txt"])],
        victim: "addedDir.txt",
        ours: &[("addedDir.txt", "R"), ("addedDir.txt/unv.txt", "A")],
        excluded: &[],
    },
    TreeRow {
        name: "DirToFile.MINE_UNV_THEIRS_MOVE",
        theirs: &[Op::Svn(&["move", "-q", "source/s1.txt", "source/s1renamed.txt"])],
        mine: &[Op::Write("source/s1renamed.txt/file.txt", "unversioned\n")],
        victim: "source/s1renamed.txt",
        ours: &[("source/s1renamed.txt", "DMR~"), ("source/s1renamed.txt/file.txt", "?")],
        excluded: &[],
    },
    TreeRow {
        name: "DirToFile.MINE_ADD_THEIRS_MOVE",
        theirs: &[Op::Svn(&["move", "-q", "source/s1.txt", "source/s1renamed.txt"])],
        mine: &[
            Op::Write("source/s1renamed.txt/file.txt", "unversioned\n"),
            Op::Svn(&["add", "-q", "source/s1renamed.txt"]),
        ],
        victim: "source/s1renamed.txt",
        ours: &[("source/s1renamed.txt", "R"), ("source/s1renamed.txt/file.txt", "A")],
        excluded: &[],
    },
    TreeRow {
        name: "DirToFile.MINE_MOVE_THEIRS_ADD",
        theirs: &[Op::Write("addedDir.txt", "added\n"), Op::Svn(&["add", "-q", "addedDir.txt"])],
        mine: &[Op::Svn(&["copy", "-q", "source", "addedDir.txt"]), Op::Svn(&["delete", "-q", "source"])],
        victim: "addedDir.txt",
        ours: &[("addedDir.txt", "R"), ("source", "D")],
        excluded: &["source", "source/s1.txt", "source/s2.txt"],
    },
];

/// Every row of TreeConflictData: the update leaves a tree conflict the Changes view and the
/// conflicts dialog show, which blocks the commit; Accept Yours keeps the working copy as it
/// is (svn's `--accept working`), Accept Theirs brings the other side's state.
/// Cross-checked with tree_conflict_tests.py and update_tests.py.
#[test]
fn m4_tree_conflicts_of_every_kind() {
    let Some(repo) = repo() else { return };
    let seed = repo.checkout("seed");
    write(&seed, "source/s1.txt", "123\n");
    write(&seed, "source/s2.txt", "abc\n");
    for t in ["t10", "t11", "t12"] {
        write(&seed, &format!("target/{t}.txt"), &format!("{t}\n"));
    }
    seed.files_added(&[seed.root().join("source"), seed.root().join("target")]).unwrap();
    let base = commit(&seed, &[], "tree");
    // The rows are independent (a branch each): run them side by side.
    let failures: Vec<String> = std::thread::scope(|s| {
        let handles: Vec<_> = TREE_ROWS
            .iter()
            .enumerate()
            .map(|(i, row)| {
                let (repo, base) = (&repo, &base);
                s.spawn(move || tree_row(repo, base, i, row))
            })
            .collect();
        handles.into_iter().flat_map(|h| h.join().unwrap()).collect()
    });
    assert!(failures.is_empty(), "{} of {} rows:\n{}", failures.len(), TREE_ROWS.len(), failures.join("\n"));
}

/// One TreeConflictData row on a branch of its own; returns what went wrong.
fn tree_row(repo: &Repo, base: &str, i: usize, row: &TreeRow) -> Vec<String> {
    let cancel = CancellationToken::new();
    let mut failures = Vec::new();
    // Each row on a branch of its own, from the same base.
    let line = format!("branches/row{i}");
    repo.svn(
        &repo.base,
        &["copy", "-q", "-m", row.name, &format!("{}/trunk@{base}", repo.url), &format!("{}/{line}", repo.url)],
    );
    let get = |name: &str| {
        let dest = repo.base.join(format!("{name}{i}"));
        repo.svn(&repo.base, &["checkout", "-q", &format!("{}/{line}", repo.url), dest.to_str().unwrap()]);
        ide_svn::WorkingCopy::discover(&dest, ctx()).unwrap().unwrap()
    };
    let (theirs, ours, other) = (get("theirs"), get("ours"), get("other"));
    apply(repo, &theirs, row.theirs);
    repo.svn(theirs.root(), &["commit", "-q", "-m", "theirs"]);
    for wc in [&ours, &other] {
        apply(repo, wc, row.mine);
        wc.update(&[], None, &cancel).unwrap();
    }
    let mut check = |what: &str, ok: bool, detail: String| {
        if !ok {
            failures.push(format!("{}: {what}: {detail}", row.name));
        }
    };
    let victim = ours.root().join(row.victim);
    let shown = rows(&ours);
    check(
        "conflicted row",
        shown.contains(&format!("{}:Conflicted", row.victim)),
        format!("{shown:?}\n{}", svn_status(repo, &ours)),
    );
    let details = ours.conflict_details(&victim).unwrap();
    check(
        "tree detail",
        details.iter().any(|d| d.kind == ide_vcs::ConflictKind::Tree && d.description.ends_with("upon update")),
        format!("{details:?}"),
    );
    // The description says what svn says (`svn info`: "Tree conflict: local file edit, incoming file delete or move upon update").
    let said = repo.svn(ours.root(), &["info", row.victim]);
    let said = said.lines().find_map(|l| l.strip_prefix("Tree conflict: ")).unwrap_or_default().to_owned();
    let tree = details.iter().find(|d| d.kind == ide_vcs::ConflictKind::Tree);
    check(
        "svn's description",
        tree.is_some_and(|d| d.description == said),
        format!("ours {:?}, svn {said:?}", tree.map(|d| &d.description)),
    );
    // Both sides as svn records them (IntelliJ's SvnTreeConflictDataTest): an incoming
    // addition has no left (older) version; every row has the right (incoming) one.
    check(
        "sides",
        tree.is_some_and(|d| d.left.is_none() == said.contains(" add upon") && d.right.is_some()),
        format!("{tree:?} for {said:?}"),
    );
    check("commit refused", ours.commit("x", &chosen(&ours, &[]), &|_: &Path| Ok(utf8())).is_err(), String::new());

    // Accept Yours: the working copy stays as it is, on disk too.
    let before = files_of(ours.root());
    match ours.accept_conflict_side(std::slice::from_ref(&victim), ide_vcs::ConflictSide::Ours) {
        Err(e) => check("accept yours", false, e.message),
        Ok(()) => {
            let after = files_of(ours.root());
            check("yours keeps the files", after == before, format!("before {before:?}\n after {after:?}"));
            let left = svn_status(repo, &ours);
            check(
                "yours resolved",
                !left.lines().any(|l| l.as_bytes().get(6) == Some(&b'C') || l.starts_with('C')),
                left.clone(),
            );
            for (rel, allowed) in row.ours {
                let got = status_letter(repo, &ours, rel);
                check(&format!("yours {rel}"), allowed.contains(got), format!("{got} not in {allowed:?}\n{left}"));
            }
        }
    }
    // Accept Theirs.
    let victim = other.root().join(row.victim);
    match other.accept_conflict_side(&[victim], ide_vcs::ConflictSide::Theirs) {
        Err(e) => check("accept theirs", false, e.message),
        Ok(()) => {
            let left = svn_status(repo, &other);
            check(
                "theirs resolved",
                !left.lines().any(|l| l.as_bytes().get(6) == Some(&b'C') || l.starts_with('C')),
                left.clone(),
            );
            let keep = |files: Vec<(String, String)>| -> Vec<(String, String)> {
                files
                    .into_iter()
                    .filter(|(p, _)| !row.excluded.iter().any(|x| p == x || p.starts_with(&format!("{x}/"))))
                    .collect()
            };
            let (want, got) = (keep(files_of(theirs.root())), keep(files_of(other.root())));
            check("theirs files", want == got, format!("want {want:?}\n got {got:?}\n{left}"));
        }
    }
    failures
}

/// Undo of the project tree's moves: the IDE moves the file back, and svn is where it
/// started. IntelliJ SvnRenameTest (testUndoRename, testUndoMovePackage, testUndoNewMove,
/// testUndoCommittedRenameFile, testDoubleRename, testRollbackRenameWithUnversioned).
#[test]
fn m4_undo_of_ide_moves() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let p = |n: &str| wc.root().join(n);
    let mv = |from: &str, to: &str| {
        std::fs::create_dir_all(p(to).parent().unwrap()).unwrap();
        std::fs::rename(p(from), p(to)).unwrap();
        wc.file_moved(&p(from), &p(to)).unwrap();
    };
    write(&wc, "a.txt", "a\n");
    write(&wc, "d/f.txt", "f\n");
    wc.files_added(&[p("a.txt"), p("d")]).unwrap();
    commit(&wc, &[], "base");

    mv("a.txt", "b.txt");
    mv("b.txt", "a.txt");
    assert!(wc.status().unwrap().is_empty(), "{:?}\n{}", rows(&wc), svn_status(&repo, &wc));

    // a -> b -> c: one move, from a to c.
    mv("a.txt", "b.txt");
    mv("b.txt", "c.txt");
    let moved = wc.status().unwrap();
    assert_eq!(
        moved.iter().map(|f| (f.rel_path.as_str(), f.renamed_from.as_deref())).collect::<Vec<_>>(),
        [("c.txt", Some("a.txt"))],
        "{}",
        svn_status(&repo, &wc)
    );
    mv("c.txt", "a.txt");
    assert!(wc.status().unwrap().is_empty(), "{:?}", rows(&wc));

    // A folder with an unversioned file in it, and back.
    write(&wc, "d/u.txt", "u\n");
    mv("d", "d2");
    mv("d2", "d");
    assert_eq!(rows(&wc), ["d/u.txt:Untracked"], "{}", svn_status(&repo, &wc));
    std::fs::remove_file(p("d/u.txt")).unwrap();

    // A new file, moved and back: still new where it was.
    write(&wc, "n.txt", "n\n");
    wc.files_added(&[p("n.txt")]).unwrap();
    mv("n.txt", "sink/n.txt");
    assert_eq!(rows(&wc), ["sink/n.txt:Added"]);
    mv("sink/n.txt", "n.txt");
    // The folder the move made stays, empty and added, until discarded too.
    assert_eq!(rows(&wc), ["n.txt:Added", "sink:Added"]);
    wc.discard(&[p("n.txt"), p("sink")]).unwrap();
    assert!(!p("sink").exists() && !p("n.txt").exists());
    assert!(wc.status().unwrap().is_empty(), "{:?}\n{}", rows(&wc), svn_status(&repo, &wc));

    // A committed rename undone: a rename the other way.
    mv("a.txt", "b.txt");
    commit(&wc, &[], "rename");
    mv("b.txt", "a.txt");
    let back = wc.status().unwrap();
    assert_eq!(
        back.iter().map(|f| (f.rel_path.as_str(), f.renamed_from.as_deref())).collect::<Vec<_>>(),
        [("a.txt", Some("b.txt"))]
    );
}

/// A binary file in conflict has no `.mine` and no markers; a property conflict leaves a
/// `.prej` report. Neither file is a change of its own. update_tests.py
/// (update_binary_file), move_tests.py (move_conflict_markers).
#[test]
fn m4_binary_and_property_conflicts() {
    let Some(repo) = repo() else { return };
    let cancel = CancellationToken::new();
    let wc = repo.checkout("wc");
    let p = |n: &str| wc.root().join(n);
    std::fs::write(p("img.bin"), [0u8, 1, 2, 3, 0xff]).unwrap();
    write(&wc, "d/f.txt", "f\n");
    wc.files_added(&[p("img.bin"), p("d")]).unwrap();
    commit(&wc, &[], "base");
    let other = repo.checkout("other");
    std::fs::write(other.root().join("img.bin"), [0u8, 9, 9]).unwrap();
    other.set_property(&other.root().join("d"), "color", Some("theirs")).unwrap();
    commit(&other, &[], "theirs");

    std::fs::write(p("img.bin"), [0u8, 7, 7]).unwrap();
    wc.set_property(&p("d"), "color", Some("mine")).unwrap();
    wc.update(&[], None, &cancel).unwrap();
    assert_eq!(rows(&wc), ["d:Conflicted", "img.bin:Conflicted"], "{}", svn_status(&repo, &wc));
    assert!(!p("img.bin.mine").exists() && p("d/dir_conflicts.prej").exists());
    let versions = wc.conflict_versions(&p("img.bin"), utf8()).unwrap();
    assert!(versions.binary, "{versions:?}");
    assert_eq!(std::fs::read(p("img.bin")).unwrap(), [0u8, 7, 7], "no markers in a binary file");

    wc.accept_conflict_side(&[p("img.bin")], ide_vcs::ConflictSide::Theirs).unwrap();
    assert_eq!(std::fs::read(p("img.bin")).unwrap(), [0u8, 9, 9]);
    wc.accept_conflict_side(&[p("d")], ide_vcs::ConflictSide::Ours).unwrap();
    assert_eq!(wc.properties(&p("d")).unwrap(), [("color".to_owned(), "mine".to_owned())]);
    assert!(!p("d/dir_conflicts.prej").exists());
    assert_eq!(rows(&wc), ["d:Modified"]);
}

// ---- 5. changelists ----

fn list_files(wc: &ide_svn::WorkingCopy) -> Vec<(String, Vec<String>)> {
    wc.changelists()
        .unwrap()
        .unwrap()
        .into_iter()
        .map(|l| (l.name, l.files.iter().map(|f| wc.rel(&f.0)).collect()))
        .collect()
}

/// svn's own changelist rules, seen through the backend: names with spaces and other
/// scripts, a move keeps the list, a folder is in no list, a commit empties the list.
/// changelist_tests.py (move_keeps_changelist, add_remove_changelists), IntelliJ
/// SvnNativeListsTest (testMove).
#[test]
fn m5_changelist_rules() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let p = |n: &str| wc.root().join(n);
    write(&wc, "a.txt", "a\n");
    write(&wc, "d/f.txt", "f\n");
    wc.files_added(&[p("a.txt"), p("d")]).unwrap();
    commit(&wc, &[], "base");
    std::fs::write(p("a.txt"), "edited\n").unwrap();
    std::fs::write(p("d/f.txt"), "edited\n").unwrap();

    // "default" too: the IDE's default list is "in no list", a list of that name is not.
    // Other scripts: on Windows, what the system code page holds (svn takes its arguments in it;
    // other names are refused, saying so).
    let other = "my list 列表 🎉";
    let other = if ide_svn::svn_can_name(other) {
        other
    } else {
        let id = wc.create_changelist(other, "").unwrap();
        let err = wc.move_to_changelist(&[p("a.txt")], &id).unwrap_err();
        assert!(err.message.contains("system code page"), "{err:?}");
        "my list déjà"
    };
    for name in [other, "Changes", "default", "-starts-with-dash"] {
        let id = wc.create_changelist(name, "").unwrap();
        wc.move_to_changelist(&[p("a.txt")], &id).unwrap();
        assert_eq!(list_files(&wc), [(name.to_owned(), vec!["a.txt".to_owned()])]);
        // svn's plain output is in the code page on Windows, not UTF-8.
        if name.is_ascii() || !cfg!(windows) {
            assert!(svn_status(&repo, &wc).contains(&format!("--- Changelist '{name}':")));
        }
    }
    // Lock comments and property names that look like options or files.
    let cancel = CancellationToken::new();
    for comment in ["-m", "a.txt", "说明 🎉\nsecond line"] {
        wc.lock(&[p("a.txt")], comment, false, &cancel).unwrap();
        assert_eq!(wc.entries(&[p("a.txt")]).unwrap()[0].lock.as_ref().unwrap().comment, comment);
        wc.unlock(&[p("a.txt")], false, &cancel).unwrap();
    }
    wc.set_property(&p("a.txt"), "-odd", Some("v")).unwrap_err();
    // A folder is in no list (svn has none for folders); asking leaves it out, without failing.
    let id = wc.create_changelist("dirs", "").unwrap();
    wc.move_to_changelist(&[p("d")], &id).unwrap();
    assert!(!list_files(&wc).iter().any(|(n, _)| n == "dirs"), "{:?}", list_files(&wc));

    // A move: the new path is in the list, and so is the deleted source.
    std::fs::rename(p("a.txt"), p("b.txt")).unwrap();
    wc.file_moved(&p("a.txt"), &p("b.txt")).unwrap();
    let files = &list_files(&wc)[0];
    assert_eq!(
        (files.0.as_str(), files.1.clone()),
        ("-starts-with-dash", vec!["a.txt".to_owned(), "b.txt".to_owned()])
    );
    // The commit of the list's files empties it.
    commit(&wc, &[p("b.txt")], "the list");
    assert!(list_files(&wc).is_empty(), "{:?}", list_files(&wc));
    assert_eq!(rows(&wc), ["d/f.txt:Modified"]);
}

// ---- 8. what the UI shows ----

/// A repository without trunk/branches/tags: the branch widget has a label and a list, and
/// does not fail. A brand-new empty repository has an empty log.
#[test]
fn m8_layouts_and_empty_logs() {
    if !have(&["svn", "svnadmin"]) {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(dir.path()).unwrap();
    assert!(Command::new("svnadmin").arg("create").arg(base.join("repo")).status().unwrap().success());
    let url = file_url(&base.join("repo"));
    let checkout = |from: &str, name: &str| {
        let dest = base.join(name);
        let out = Command::new("svn")
            .args(["checkout", "-q", from, dest.to_str().unwrap(), "--non-interactive", "--config-dir"])
            .arg(config_dir())
            .output()
            .unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        ide_svn::WorkingCopy::discover(&dest, ctx()).unwrap().unwrap()
    };
    // Empty: revision 0.
    let wc = checkout(&url, "empty");
    assert!(log(&wc, LogQuery::default()).is_empty());
    assert!(wc.status().unwrap().is_empty());
    // No trunk / branches / tags: no lines to list.
    assert!(wc.branches().unwrap().is_empty());
    // No standard layout: the root itself, named after the repository.
    write(&wc, "src/a.txt", "a\n");
    wc.files_added(&[wc.root().join("src")]).unwrap();
    commit(&wc, &[], "flat");
    assert_eq!(wc.head_label().as_deref(), Some("repo"));
    assert!(wc.branches().unwrap().is_empty());
    // A folder of the flat repository checked out alone: named after the folder.
    let sub = checkout(&format!("{url}/src"), "sub");
    assert_eq!(sub.head_label().as_deref(), Some("src"));
    assert!(sub.branches().unwrap().is_empty());
    let err = sub.switch_to("branches/none").unwrap_err();
    assert!(err.message.contains("layout"), "{err:?}");
}

/// The log of a long history, page by page, and Annotate of a file not committed yet.
#[test]
fn m8_log_paging_and_annotate_of_a_new_file() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    // The history comes from a working copy of its own that nothing reads afterwards, so
    // svn may skip its wait for the next second of file times (a minute for 60 commits).
    let history = repo.checkout("history");
    let a = write(&history, "a.txt", "0\n");
    repo.svn(history.root(), &["add", "-q", "a.txt"]);
    for i in 1..=60 {
        // A size of its own each time: within one second, svn tells changes by size.
        std::fs::write(&a, format!("{}\n", "x".repeat(i))).unwrap();
        let out = Command::new("svn")
            .args(["commit", "-q", "-m", &format!("change {i}"), "--non-interactive", "--config-dir"])
            .arg(config_dir())
            .current_dir(history.root())
            .env("SVN_I_LOVE_CORRUPTED_WORKING_COPIES_SO_DISABLE_SLEEP_FOR_TIMESTAMPS", "yes")
            .output()
            .unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    }
    wc.update(&[], None, &CancellationToken::new()).unwrap();
    let page = |skip: u32, limit: u32| -> Vec<String> {
        wc.log(&LogQuery { skip, limit, ..Default::default() }, &CancellationToken::new())
            .unwrap()
            .into_iter()
            .map(|c| c.id)
            .collect()
    };
    let first = page(0, 25);
    let second = page(25, 25);
    let third = page(50, 25);
    assert_eq!(first.first().map(String::as_str), Some("61"));
    assert_eq!(first.len() + second.len() + third.len(), 61);
    // A revision number, with or without its `r`, finds that revision; a word finds messages.
    let search = |text: &str| -> Vec<String> {
        let query = LogQuery { text: Some(text.into()), limit: 10, ..Default::default() };
        wc.log(&query, &CancellationToken::new()).unwrap().into_iter().map(|c| c.id).collect()
    };
    assert_eq!(search("42"), ["43", "42"], "r42 by number, r43 by its message \"change 42\"");
    assert_eq!(search("r42"), ["42"]);
    assert_eq!(search("R7"), ["7"]);
    assert_eq!(search("change 60"), ["61"]);
    let all: Vec<String> = first.iter().chain(&second).chain(&third).cloned().collect();
    let expected: Vec<String> = (1..=61).rev().map(|r| r.to_string()).collect();
    assert_eq!(all, expected, "no revision twice or missed");

    let new = write(&wc, "new.txt", "x\ny\n");
    wc.files_added(std::slice::from_ref(&new)).unwrap();
    let blame = wc.blame(&new, None, None, utf8()).unwrap();
    assert_eq!(blame.len(), 2);
    assert!(blame.iter().all(|l| l.author == "Not Committed Yet"), "{blame:?}");
}

/// Discard of an added folder removes what svn brought into it and nothing else: another
/// repository's checkout and ignored files stay. Discard of a moved folder puts the files svn
/// never tracked back where the folder came from. (Review A3; IntelliJ SvnRollbackTest
/// testRollbackWithDeepUnversioned / testRollbackDirWithIgnored.)
#[test]
fn m4_discard_of_added_and_moved_folders_keeps_untracked_files() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let p = |n: &str| wc.root().join(n);
    wc.set_property(wc.root(), "svn:ignore", Some("*.cache")).unwrap();
    write(&wc, "lib/one.txt", "one\n");
    wc.files_added(&[p("lib")]).unwrap();
    commit(&wc, &[], "base");

    // An added folder holding a Git checkout and an ignored file.
    write(&wc, "vendor/readme.txt", "r\n");
    write(&wc, "vendor/thing/x.txt", "x\n");
    assert!(std::process::Command::new("git").args(["init", "-q"]).arg(p("vendor/thing")).status().unwrap().success());
    wc.files_added(&[p("vendor/readme.txt")]).unwrap();
    write(&wc, "vendor/sub/build.cache", "c\n");
    repo.svn(wc.root(), &["add", "-q", "--depth", "empty", "vendor/sub"]);
    wc.set_property(&p("vendor/sub"), "svn:ignore", Some("*.cache")).unwrap();
    wc.discard(&[p("vendor")]).unwrap();
    assert!(p("vendor/thing/.git").is_dir(), "another repository's checkout stays");
    assert!(p("vendor/sub/build.cache").is_file(), "an ignored file stays");
    assert!(!p("vendor/readme.txt").exists(), "what svn added goes");
    assert!(!svn_status(&repo, &wc).lines().any(|l| l.starts_with('A')), "{}", svn_status(&repo, &wc));

    // A moved folder with an untracked and an ignored file inside: back to where it came from.
    write(&wc, "lib/notes/draft.txt", "d\n");
    write(&wc, "lib/data.cache", "cached\n");
    std::fs::rename(p("lib"), p("lib2")).unwrap();
    wc.file_moved(&p("lib"), &p("lib2")).unwrap();
    wc.discard(&[p("lib2")]).unwrap();
    assert_eq!(std::fs::read_to_string(p("lib/notes/draft.txt")).unwrap(), "d\n");
    assert_eq!(std::fs::read_to_string(p("lib/data.cache")).unwrap(), "cached\n");
    assert_eq!(std::fs::read_to_string(p("lib/one.txt")).unwrap(), "one\n");
    assert!(!p("lib2").exists(), "nothing is left at the destination");
}

/// A discard or an Undo of Delete that svn refuses (the working copy is locked by another svn)
/// leaves what svn never tracked where it was: nothing waits where Cleanup would delete it.
/// (Review N1.)
#[test]
fn m4_a_refused_revert_keeps_untracked_files() {
    let Some(repo) = repo() else { return };
    // Writing svn's database needs sqlite3 (a failure in CI without it).
    if !have(&["sqlite3"]) {
        return;
    }
    let sqlite = which("sqlite3").unwrap();
    let wc = repo.checkout("wc");
    let p = |n: &str| wc.root().join(n);
    let lock = |sql: &str| {
        let status = std::process::Command::new(&sqlite).arg(p(".svn/wc.db")).arg(sql).status().unwrap();
        assert!(status.success());
    };
    write(&wc, "lib/one.txt", "one\n");
    write(&wc, "gone.txt", "base\n");
    wc.files_added(&[p("lib"), p("gone.txt")]).unwrap();
    commit(&wc, &[], "base");
    let left_over = || {
        let parked = std::fs::read_dir(wc.root()).unwrap().filter_map(Result::ok);
        let hidden: Vec<_> = parked.filter(|e| e.file_name().to_string_lossy().starts_with(".openidea")).collect();
        let tmp = std::fs::read_dir(p(".svn/tmp")).map(|d| d.count()).unwrap_or(0);
        (hidden.len(), tmp)
    };

    // A moved folder with a file svn never tracked; an Undo of Delete with new content on disk.
    write(&wc, "lib/notes.txt", "mine\n");
    std::fs::rename(p("lib"), p("lib2")).unwrap();
    wc.file_moved(&p("lib"), &p("lib2")).unwrap();
    std::fs::remove_file(p("gone.txt")).unwrap();
    wc.files_deleted(&[p("gone.txt")]).unwrap();
    write(&wc, "gone.txt", "restored\n");

    lock("insert into WC_LOCK (wc_id, local_dir_relpath, locked_levels) values (1, '', -1)");
    // An unversioned file discarded with them stays too (review #2: it went before svn ran).
    write(&wc, "stray.txt", "stray\n");
    assert!(wc.discard(&[p("lib2"), p("stray.txt")]).is_err());
    assert_eq!(std::fs::read_to_string(p("lib2/notes.txt")).unwrap(), "mine\n");
    assert!(p("stray.txt").is_file());
    assert!(wc.unstage(&[p("gone.txt")]).is_err());
    assert_eq!(std::fs::read_to_string(p("gone.txt")).unwrap(), "restored\n");
    assert_eq!(left_over(), (0, 0), "nothing stays parked");

    // Once the lock is gone, both go through as usual.
    lock("delete from WC_LOCK");
    wc.discard(&[p("lib2")]).unwrap();
    assert_eq!(std::fs::read_to_string(p("lib/notes.txt")).unwrap(), "mine\n");
    wc.unstage(&[p("gone.txt")]).unwrap();
    assert_eq!(std::fs::read_to_string(p("gone.txt")).unwrap(), "restored\n");
    assert_eq!(left_over(), (0, 0));
}

/// A folder renamed in the IDE, then a file in it edited: the move has its row, and a commit of
/// the file alone takes the move with it. (Review A5.)
#[test]
fn m4_a_renamed_folder_with_an_edit_inside_commits() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let p = |n: &str| wc.root().join(n);
    write(&wc, "dir/c.txt", "c\n");
    write(&wc, "dir/d.txt", "d\n");
    wc.files_added(&[p("dir")]).unwrap();
    commit(&wc, &[], "base");
    std::fs::rename(p("dir"), p("dir2")).unwrap();
    wc.file_moved(&p("dir"), &p("dir2")).unwrap();
    std::fs::write(p("dir2/c.txt"), "edited\n").unwrap();
    assert_eq!(rows(&wc), ["dir2/c.txt:Modified", "dir2:Renamed"]);
    let r = commit(&wc, &[p("dir2/c.txt")], "the file only");
    let changed = repo.svn(&repo.base, &["log", "-v", "-q", "-r", &r, &repo.url]);
    assert!(changed.contains("D /trunk/dir") && changed.contains("A /trunk/dir2 (from /trunk/dir:"), "{changed}");
    assert!(wc.status().unwrap().is_empty(), "{:?}", rows(&wc));
}

/// Rows of folders gone from disk: a new folder's files, a moved folder's files. Discarding the
/// rows leaves no stray folder row, and a moved folder ends as its source's deletion, as when
/// its own row is discarded. (IntelliJ SvnRollbackTest testRollbackAddedLocallyDeleted,
/// testRollbackMovedDirectoryLocallyDeleted.)
#[test]
fn m4_discard_of_rows_of_folders_gone_from_disk() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let p = |n: &str| wc.root().join(n);
    write(&wc, "lib/one.txt", "1\n");
    wc.files_added(&[p("lib")]).unwrap();
    commit(&wc, &[], "base");

    write(&wc, "fresh/f.txt", "f\n");
    wc.files_added(&[p("fresh")]).unwrap();
    std::fs::remove_dir_all(p("fresh")).unwrap();
    assert_eq!(rows(&wc), ["fresh/f.txt:Deleted"]);
    wc.discard(&[p("fresh/f.txt")]).unwrap();
    assert!(wc.status().unwrap().is_empty(), "{:?}\n{}", rows(&wc), svn_status(&repo, &wc));

    std::fs::create_dir(p("vendor")).unwrap();
    std::fs::rename(p("lib"), p("vendor/lib")).unwrap();
    wc.file_moved(&p("lib"), &p("vendor/lib")).unwrap();
    std::fs::remove_dir_all(p("vendor/lib")).unwrap();
    let gone: Vec<PathBuf> =
        wc.status().unwrap().into_iter().filter(|f| f.rel_path.starts_with("vendor/lib")).map(|f| f.path.0).collect();
    assert!(!gone.is_empty(), "{:?}", rows(&wc));
    wc.discard(&gone).unwrap();
    assert!(rows(&wc).contains(&"lib:Deleted".to_owned()), "{:?}\n{}", rows(&wc), svn_status(&repo, &wc));
    assert!(!rows(&wc).iter().any(|r| r.starts_with("vendor/lib")), "{:?}", rows(&wc));
}

/// The log of several paths, one named like an option and one with `@` in it. (Review A11.)
#[test]
fn m8_log_of_several_odd_paths() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let p = |n: &str| wc.root().join(n);
    for name in ["-x.txt", "p@q.txt", "plain.txt"] {
        write(&wc, name, "1\n");
    }
    wc.files_added(&[p("-x.txt"), p("p@q.txt"), p("plain.txt")]).unwrap();
    commit(&wc, &[], "all three");
    std::fs::write(p("p@q.txt"), "2\n").unwrap();
    commit(&wc, &[p("p@q.txt")], "at only");
    std::fs::write(p("-x.txt"), "2\n").unwrap();
    commit(&wc, &[p("-x.txt")], "dash only");
    let query = LogQuery { paths: vec![p("-x.txt").into(), p("p@q.txt").into()], limit: 10, ..Default::default() };
    let found: Vec<String> =
        wc.log(&query, &CancellationToken::new()).unwrap().into_iter().map(|c| c.summary).collect();
    assert_eq!(found, ["dash only", "at only", "all three"]);
}

/// Commit with paths left out (`exclude`): what is excluded stays, also below a chosen new
/// folder. (Review T10.)
#[test]
fn m4_commit_leaves_excluded_paths() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let p = |n: &str| wc.root().join(n);
    write(&wc, "a.txt", "a\n");
    write(&wc, "b.txt", "b\n");
    write(&wc, "new/keep.txt", "k\n");
    write(&wc, "new/later.txt", "l\n");
    wc.files_added(&[p("a.txt"), p("b.txt"), p("new")]).unwrap();
    let options = ide_vcs::CommitOptions {
        stage: [p("a.txt"), p("b.txt"), p("new/keep.txt"), p("new/later.txt")].into_iter().map(Into::into).collect(),
        exclude: [p("b.txt"), p("new/later.txt")].into_iter().map(Into::into).collect(),
        ..Default::default()
    };
    let r = wc.commit("some", &options, &|_: &Path| Ok(utf8())).unwrap();
    let changed = repo.svn(&repo.base, &["log", "-v", "-q", "-r", &r, &repo.url]);
    assert!(changed.contains("/trunk/a.txt") && changed.contains("/trunk/new/keep.txt"), "{changed}");
    assert!(!changed.contains("b.txt") && !changed.contains("later.txt"), "{changed}");
    assert_eq!(rows(&wc), ["b.txt:Added", "new/later.txt:Added"]);

    // A new, unversioned folder chosen as a whole, one file in it left out.
    write(&wc, "fresh/x.txt", "x\n");
    write(&wc, "fresh/y.txt", "y\n");
    let options = ide_vcs::CommitOptions {
        stage: vec![p("fresh").into()],
        exclude: vec![p("fresh/y.txt").into()],
        ..Default::default()
    };
    let r = wc.commit("folder", &options, &|_: &Path| Ok(utf8())).unwrap();
    let changed = repo.svn(&repo.base, &["log", "-v", "-q", "-r", &r, &repo.url]);
    assert!(changed.contains("/trunk/fresh/x.txt") && !changed.contains("y.txt"), "{changed}");
    assert!(rows(&wc).contains(&"fresh/y.txt:Untracked".to_owned()), "{:?}", rows(&wc));
}

/// Review #2 P0-1: `svn status` of several targets lists changelist members after them all, and
/// a move's other half is relative to the member's own target, not the last one. A rollback of
/// a moved file in a changelist, together with another folder's file, put back the moved file
/// and left the other folder's file of the same name alone.
#[test]
fn m4_rollback_of_a_move_in_a_changelist_with_another_target() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let p = |n: &str| wc.root().join(n);
    write(&wc, "sub/c.txt", "c\n");
    write(&wc, "other/x.txt", "x\n");
    write(&wc, "other/c.txt", "oc\n");
    commit(&wc, &[p("sub"), p("sub/c.txt"), p("other"), p("other/x.txt"), p("other/c.txt")], "base");
    repo.svn(wc.root(), &["move", "-q", "sub/c.txt", "sub/d.txt"]);
    repo.svn(wc.root(), &["changelist", "-q", "ui", "sub/d.txt"]);
    std::fs::write(p("other/c.txt"), "oc\nmine\n").unwrap();
    std::fs::write(p("other/x.txt"), "x\nmine\n").unwrap();
    wc.discard(&[p("sub/d.txt"), p("other/x.txt")]).unwrap();
    assert!(p("sub/c.txt").is_file() && !p("sub/d.txt").exists());
    assert_eq!(std::fs::read_to_string(p("other/c.txt")).unwrap(), "oc\nmine\n", "another folder's c.txt kept");
    assert_eq!(rows(&wc), ["other/c.txt:Modified"]);
}

/// Review #2 P0-2 and #3 High-1: a rollback of a file gone from a moved or copied folder puts
/// that file back and nothing else: svn cannot revert it alone, and reverting the folder lost
/// every other change in it (edited, added and untracked files).
#[test]
fn m4_rollback_of_a_missing_file_in_a_moved_or_copied_folder_keeps_the_rest() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let p = |n: &str| wc.root().join(n);
    write(&wc, "dir1/f.txt", "f\n");
    write(&wc, "dir1/a.txt", "a\n");
    commit(&wc, &[p("dir1"), p("dir1/f.txt"), p("dir1/a.txt")], "base");
    for (how, to) in [("move", "moved"), ("copy", "copied")] {
        repo.svn(wc.root(), &[how, "-q", "dir1", to]);
        let q = |n: &str| p(&format!("{to}/{n}"));
        std::fs::write(q("a.txt"), "a\nedited\n").unwrap();
        std::fs::write(q("new.txt"), "new\n").unwrap();
        repo.svn(wc.root(), &["add", "-q", &format!("{to}/new.txt")]);
        std::fs::write(q("secret.txt"), "keep me\n").unwrap();
        std::fs::remove_file(q("f.txt")).unwrap();
        wc.discard(&[q("f.txt")]).unwrap();
        assert_eq!(std::fs::read_to_string(q("f.txt")).unwrap(), "f\n", "{how}");
        assert_eq!(std::fs::read_to_string(q("a.txt")).unwrap(), "a\nedited\n", "{how}");
        assert_eq!(std::fs::read_to_string(q("secret.txt")).unwrap(), "keep me\n", "{how}");
        let status = svn_status(&repo, &wc);
        assert!(status.contains(&format!("A  +    {to}\n")), "{how}: {status}");
        assert!(status.contains(&format!("M  +    {to}/a.txt")), "{how}: {status}");
        assert!(status.contains(&format!("A       {to}/new.txt")), "{how}: {status}");
        assert!(status.contains(&format!("?       {to}/secret.txt")), "{how}: {status}");
        assert!(!status.contains(&format!("{to}/f.txt")), "{how}: {status}");
        // Back to the committed state for the next round.
        repo.svn(wc.root(), &["revert", "-q", "-R", "."]);
        std::fs::remove_dir_all(p(to)).unwrap();
    }
}

/// Review #2 P0-3: adding a new folder (Add, a commit of it, a file the IDE creates) leaves out
/// another repository's checkout inside it, as Git leaves out a nested repository: svn would
/// schedule its `.git` folder as files. Ignored files stay out too.
#[test]
fn m4_adding_a_folder_leaves_a_nested_git_repository_out() {
    let Some(repo) = repo() else { return };
    if !have(&["git"]) {
        return;
    }
    let wc = repo.checkout("wc");
    let p = |n: &str| wc.root().join(n);
    write(&wc, "new/normal.txt", "n\n");
    write(&wc, "new/deeper/x.txt", "x\n");
    // Ignored by svn's default global-ignores (`*.pyc`).
    write(&wc, "new/deeper/cache.pyc", "c\n");
    write(&wc, "new/deeper/subgit/inner.txt", "i\n");
    let git = Command::new("git").args(["init", "-q"]).current_dir(p("new/deeper/subgit")).status().unwrap();
    assert!(git.success());
    // Add, as the project tree's Add and the Commit tool window's checked unversioned folder.
    wc.stage(&[p("new")]).unwrap();
    let status = svn_status(&repo, &wc);
    assert!(!status.contains(".git") && !status.contains("inner.txt") && !status.contains("cache.pyc"), "{status}");
    assert!(status.contains("?       new/deeper/subgit"), "{status}");
    assert!(rows(&wc).contains(&"new/deeper/x.txt:Added".to_owned()), "{:?}", rows(&wc));
    assert!(rows(&wc).contains(&"new/normal.txt:Added".to_owned()), "{:?}", rows(&wc));
    // A file the IDE creates in such a folder.
    write(&wc, "other/a.txt", "a\n");
    write(&wc, "other/sub/.git/HEAD", "ref: refs/heads/main\n");
    wc.files_added(&[p("other")]).unwrap();
    let status = svn_status(&repo, &wc);
    assert!(status.contains("A       other/a.txt") && status.contains("?       other/sub\n"), "{status}");
    assert!(!status.contains("other/sub/"), "{status}");
}

/// Review #3 High-4: Delete then Undo of a file just moved or added keeps its schedule; the
/// Delete dropped it (`svn delete`), so a commit of everything then deleted the move's source on
/// the server.
#[test]
fn m4_undo_of_a_delete_of_a_moved_or_added_file_keeps_its_schedule() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let p = |n: &str| wc.root().join(n);
    write(&wc, "a.txt", "a\n");
    commit(&wc, &[p("a.txt")], "base");
    std::fs::rename(p("a.txt"), p("b.txt")).unwrap();
    wc.file_moved(&p("a.txt"), &p("b.txt")).unwrap();
    write(&wc, "n.txt", "n\n");
    wc.files_added(&[p("n.txt")]).unwrap();
    let before = rows(&wc);
    assert_eq!(before, ["b.txt:Renamed", "n.txt:Added"]);
    // The project tree's Delete, then its Undo (the files back on disk, then unstaged).
    for name in ["b.txt", "n.txt"] {
        std::fs::remove_file(p(name)).unwrap();
    }
    wc.files_deleted(&[p("b.txt"), p("n.txt")]).unwrap();
    // Back on disk, nothing for the Undo to take back (it unstages rows shown as deleted only).
    write(&wc, "b.txt", "a\n");
    write(&wc, "n.txt", "n\n");
    assert_eq!(rows(&wc), before, "{}", svn_status(&repo, &wc));
}

/// Review #3 Medium-6: a file moved back where it was moved from (the Undo of a move in the
/// project tree) ends as an edit of the original, keeping what is in it now.
#[test]
fn m4_a_move_back_takes_the_move_back() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let p = |n: &str| wc.root().join(n);
    write(&wc, "a.txt", "a\n");
    commit(&wc, &[p("a.txt")], "base");
    std::fs::rename(p("a.txt"), p("b.txt")).unwrap();
    wc.file_moved(&p("a.txt"), &p("b.txt")).unwrap();
    assert_eq!(rows(&wc), ["b.txt:Renamed"]);
    std::fs::write(p("b.txt"), "a\nedited\n").unwrap();
    std::fs::rename(p("b.txt"), p("a.txt")).unwrap();
    wc.file_moved(&p("b.txt"), &p("a.txt")).unwrap();
    assert_eq!(rows(&wc), ["a.txt:Modified"], "{}", svn_status(&repo, &wc));
    assert_eq!(std::fs::read_to_string(p("a.txt")).unwrap(), "a\nedited\n");
}

/// Review #3 (High-2's Rollback, keeping the file): unstaging a copied file takes the copy back
/// and leaves the file on disk, unversioned, as for an added one; it was left as it was.
#[test]
fn m4_unstage_of_a_copy_keeps_the_file() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let p = |n: &str| wc.root().join(n);
    write(&wc, "a.txt", "a\n");
    commit(&wc, &[p("a.txt")], "base");
    repo.svn(wc.root(), &["copy", "-q", "a.txt", "c.txt"]);
    std::fs::write(p("c.txt"), "a\nmine\n").unwrap();
    assert_eq!(rows(&wc), ["c.txt:Added"]);
    wc.unstage(&[p("c.txt")]).unwrap();
    assert_eq!(rows(&wc), ["c.txt:Untracked"]);
    assert_eq!(std::fs::read_to_string(p("c.txt")).unwrap(), "a\nmine\n");
}

/// Review #3 Medium-7: a file deleted and created again under its name (the IDE's overwrite) is
/// an edit of the file, not a replacement (`R`).
#[test]
fn m4_delete_then_create_is_an_edit() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let p = |n: &str| wc.root().join(n);
    write(&wc, "a.txt", "a\n");
    commit(&wc, &[p("a.txt")], "base");
    std::fs::remove_file(p("a.txt")).unwrap();
    wc.files_deleted(&[p("a.txt")]).unwrap();
    write(&wc, "a.txt", "new content\n");
    wc.files_added(&[p("a.txt")]).unwrap();
    assert_eq!(svn_status(&repo, &wc), "M       a.txt\n");
    assert_eq!(std::fs::read_to_string(p("a.txt")).unwrap(), "new content\n");
}

/// Review of #7266: a file put back in a moved folder is put back as svn has it: a link as a
/// link, an executable file executable (they came back as plain files).
#[cfg(unix)]
#[test]
fn m4_rollback_in_a_moved_folder_restores_links_and_executables() {
    use std::os::unix::fs::PermissionsExt;
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let p = |n: &str| wc.root().join(n);
    write(&wc, "dir1/run.sh", "#!/bin/sh\n");
    std::fs::set_permissions(p("dir1/run.sh"), std::fs::Permissions::from_mode(0o755)).unwrap();
    write(&wc, "dir1/target.txt", "t\n");
    write(&wc, "dir1/locked.txt", "l\n");
    std::os::unix::fs::symlink("target.txt", p("dir1/link")).unwrap();
    repo.svn(wc.root(), &["add", "-q", "dir1"]);
    repo.svn(wc.root(), &["propset", "-q", "svn:needs-lock", "*", "dir1/locked.txt"]);
    repo.svn(wc.root(), &["commit", "-q", "-m", "base"]);
    repo.svn(wc.root(), &["move", "-q", "dir1", "dir2"]);
    std::fs::remove_file(p("dir2/run.sh")).unwrap();
    std::fs::remove_file(p("dir2/link")).unwrap();
    std::fs::remove_file(p("dir2/locked.txt")).unwrap();
    wc.discard(&[p("dir2/run.sh"), p("dir2/link"), p("dir2/locked.txt")]).unwrap();
    let mode = std::fs::metadata(p("dir2/run.sh")).unwrap().permissions().mode();
    assert_eq!(mode & 0o111, 0o111, "{mode:o}");
    // A `svn:needs-lock` file comes back read-only (an edit locks it first); it came back writable.
    assert!(std::fs::metadata(p("dir2/locked.txt")).unwrap().permissions().readonly());
    assert_eq!(std::fs::read_link(p("dir2/link")).unwrap(), Path::new("target.txt"));
    let status = svn_status(&repo, &wc);
    assert!(!status.contains("dir2/link") && !status.contains("dir2/run.sh"), "{status}");
}

/// Review of #7266, point 3: a new folder committed with a file left out schedules its files one
/// by one; another repository's checkout in it is not among them (it went in, `.git` and all).
#[test]
fn m4_commit_of_a_folder_with_exclusions_leaves_a_nested_repository_out() {
    let Some(repo) = repo() else { return };
    if !have(&["git"]) {
        return;
    }
    let wc = repo.checkout("wc");
    let p = |n: &str| wc.root().join(n);
    write(&wc, "new/a.txt", "a\n");
    write(&wc, "new/b.txt", "b\n");
    write(&wc, "new/sub/x.txt", "x\n");
    assert!(Command::new("git").args(["init", "-q"]).current_dir(p("new/sub")).status().unwrap().success());
    let options =
        CommitOptions { stage: vec![p("new").into()], exclude: vec![p("new/b.txt").into()], ..Default::default() };
    let rev = wc.commit("new", &options, &|_: &Path| Ok(utf8())).unwrap();
    let files: Vec<String> = wc.commit_files(&rev).unwrap().into_iter().map(|f| f.path).collect();
    assert_eq!(files, ["new/a.txt"], "{files:?}");
    let status = svn_status(&repo, &wc);
    assert!(status.contains("?       new/sub\n") && status.contains("?       new/b.txt"), "{status}");
}

/// Review of #7266, point 3: a commit the server turns away (a pre-commit hook) takes back what it
/// scheduled: new files are unversioned again, as before the commit.
#[cfg(unix)]
#[test]
fn m4_a_rejected_commit_takes_back_what_it_scheduled() {
    use std::os::unix::fs::PermissionsExt;
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let hook = repo.base.join("repo/hooks/pre-commit");
    std::fs::write(&hook, "#!/bin/sh\necho 'not today' >&2\nexit 1\n").unwrap();
    std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
    let fresh = write(&wc, "fresh.txt", "f\n");
    let err = wc.commit("fresh", &chosen(&wc, std::slice::from_ref(&fresh)), &|_: &Path| Ok(utf8())).unwrap_err();
    assert!(err.message.contains("not today"), "{err:?}");
    assert_eq!(rows(&wc), ["fresh.txt:Untracked"]);
}

/// Review of #7266, point 3: a commit whose new files svn refuses to add part-way (a name with a
/// line break) takes back the ones it did add.
#[cfg(unix)]
#[test]
fn m4_a_refused_add_takes_back_the_files_added_before_it() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let fresh = write(&wc, "a-fresh.txt", "f\n");
    let bad = write(&wc, "z\nbad.txt", "b\n");
    let options = chosen(&wc, &[fresh.clone(), bad]);
    assert!(wc.commit("both", &options, &|_: &Path| Ok(utf8())).is_err());
    let status = svn_status(&repo, &wc);
    assert!(status.contains("?       a-fresh.txt"), "{status}");
}

/// Second review of #7266, item 3: a commit that fails takes back only what it scheduled itself;
/// a folder added before it (`svn add --depth empty`) stays added. It became unversioned.
#[cfg(unix)]
#[test]
fn m4_a_failed_commit_keeps_what_was_scheduled_before_it() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let p = |n: &str| wc.root().join(n);
    std::fs::create_dir(p("dir")).unwrap();
    repo.svn(wc.root(), &["add", "-q", "--depth", "empty", "dir"]);
    let fresh = write(&wc, "dir/a-fresh.txt", "f\n");
    let bad = write(&wc, "dir/z\nbad.txt", "b\n");
    let options = chosen(&wc, &[fresh, bad]);
    assert!(wc.commit("both", &options, &|_: &Path| Ok(utf8())).is_err());
    let status = svn_status(&repo, &wc);
    assert!(status.contains("A       dir\n"), "{status}");
    assert!(status.contains("?       dir/a-fresh.txt"), "{status}");
}

// ---- thousands of files (issue #7433) ----

/// Above a few dozen paths svn is asked about the whole working copy once, not about each:
/// the changes and their diffs are the chosen files' alone, as asked file by file.
#[test]
fn many_chosen_files_read_like_each_one_alone() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    let tracked: Vec<PathBuf> = (0..60).map(|i| write(&wc, &format!("tracked/{i}.txt"), "one\n")).collect();
    let doomed = write(&wc, "doomed/inner.txt", "bye\n");
    wc.stage(&[wc.root().join("tracked"), wc.root().join("doomed")]).unwrap();
    commit(&wc, &[], "base");

    for path in &tracked {
        std::fs::write(path, "one\ntwo\n").unwrap();
    }
    let added: Vec<PathBuf> = (0..60).map(|i| write(&wc, &format!("added/中文 {i}.txt"), "new\n")).collect();
    wc.stage(&[wc.root().join("added")]).unwrap();
    let new: Vec<PathBuf> = (0..60).map(|i| write(&wc, &format!("new/deep/{i}.txt"), "fresh\n")).collect();
    wc.files_deleted(&{
        std::fs::remove_file(&doomed).unwrap();
        [doomed.clone()]
    })
    .unwrap();

    // One file of each group is left unchosen.
    let chosen_paths: Vec<PathBuf> = [&tracked[1..], &added[1..], &new[1..], std::slice::from_ref(&doomed)].concat();
    let options = chosen(&wc, &chosen_paths);
    let pending = wc.pending_changes(&options, 1 << 20, &|_: &Path| Ok(utf8())).unwrap();
    let mut listed: Vec<&PathBuf> = pending.iter().map(|c| &c.path).collect();
    listed.sort();
    let mut expected: Vec<&PathBuf> = chosen_paths.iter().collect();
    expected.sort();
    assert_eq!(listed, expected);
    for change in &pending {
        let diff = change.diff.as_deref().unwrap();
        if change.path.starts_with(wc.root().join("new")) {
            assert!(diff.contains("+fresh\n"), "{diff}");
        } else {
            assert_eq!(diff, wc.diff_text(&change.path, false, utf8()).unwrap(), "{:?}", change.path);
        }
    }

    let rev = wc.commit("many", &options, &|_: &Path| Ok(utf8())).unwrap();
    assert_eq!(wc.commit_files(&rev).unwrap().len(), chosen_paths.len());
}
