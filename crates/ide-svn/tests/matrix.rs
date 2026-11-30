//! The edge-case matrix (plan §8 of issue #178), one test per row or per
//! group of rows, against throwaway repositories (`svnadmin create`, `file://`).
//! Expected svn behaviour follows Subversion's own command-line tests
//! (`subversion/tests/cmdline/*.py`); scenarios also come from IntelliJ's
//! svn4idea tests. Skipped without `svn` locally; required in CI.

mod common;

use common::*;
use ide_core::CancellationToken;
use ide_vcs::{Backend, ChangeKind, LogQuery, TextEncoding};
use std::path::{Path, PathBuf};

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
    let names = [
        "with space.txt",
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
        assert!(files.contains(&name.to_owned()), "{name} in {files:?}");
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
        let to = path.with_file_name(format!("renamed {}", path.file_name().unwrap().to_string_lossy()));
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
    let pending = wc.pending_changes(&ide_vcs::CommitOptions::default(), 1 << 20, &|_: &Path| Ok(utf8())).unwrap();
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
    assert!(svn_status(&repo, &wc).contains("ext/l.txt") || svn_status(&repo, &wc).contains("ext"));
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
    let Some(sqlite) =
        std::env::split_paths(&std::env::var_os("PATH").unwrap()).map(|d| d.join("sqlite3")).find(|p| p.is_file())
    else {
        return; // Simulating these needs sqlite3 (not on Windows runners).
    };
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
    let err = wc.commit("locked", &ide_vcs::CommitOptions::default(), &|_: &Path| Ok(utf8())).unwrap_err();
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
    let wc = repo.checkout("wc");
    let git = wc.root().join("tool");
    std::fs::create_dir(&git).unwrap();
    let status = std::process::Command::new("git").arg("init").arg("-q").arg(&git).status();
    if !status.is_ok_and(|s| s.success()) {
        return;
    }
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

/// Every state `svn status` reports, and how the Changes view shows it. Columns per
/// `svn help status`; stat_tests.py is svn's own authority.
#[test]
fn m3_status_codes() {
    let Some(repo) = repo() else { return };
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
    let Some(sqlite) =
        std::env::split_paths(&std::env::var_os("PATH").unwrap()).map(|d| d.join("sqlite3")).find(|p| p.is_file())
    else {
        return;
    };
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
