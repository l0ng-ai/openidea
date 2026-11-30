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
