//! Issue #7433: an unversioned folder is listed with what it holds, as IntelliJ's Changes view
//! does (`SvnRecursiveStatusWalker`), not as the one row `svn status` prints.

use crate::common;

use ide_svn::{Settings, SvnContext, WorkingCopy};
use ide_vcs::{Backend, ChangeKind, FileStatus};
use std::path::PathBuf;
use std::sync::Arc;

/// `(path, is a folder)` of the unversioned rows, sorted.
fn untracked(rows: Vec<FileStatus>) -> Vec<(String, bool)> {
    let mut rows: Vec<_> =
        rows.into_iter().filter(|f| f.unstaged == Some(ChangeKind::Untracked)).map(|f| (f.rel_path, f.dir)).collect();
    rows.sort();
    rows
}

fn rows(expected: &[(&str, bool)]) -> Vec<(String, bool)> {
    expected.iter().map(|(p, d)| ((*p).to_owned(), *d)).collect()
}

/// What the repository holds under trunk after the commits.
fn in_repository(repo: &common::Repo) -> Vec<String> {
    let mut list: Vec<String> =
        repo.svn(&repo.base, &["list", "-R", &format!("{}/trunk", repo.url)]).lines().map(str::to_owned).collect();
    list.sort();
    list
}

#[test]
fn lists_every_file_and_empty_folder_of_a_new_folder() {
    let Some(r) = common::repo() else { return };
    let wc = r.checkout("wc");
    common::write(&wc, "WEB-INF/pages-app/sys/login/theme01/Login.jsp", "x");
    common::write(&wc, "WEB-INF/pages-app/sys/login/classic/a b@2.jsp", "x");
    common::write(&wc, "WEB-INF/pages-app/sys/login/index.jsp", "x");
    std::fs::create_dir_all(wc.root().join("WEB-INF/pages-app/sys/login/empty")).unwrap();

    assert_eq!(
        untracked(wc.status().unwrap()),
        rows(&[
            ("WEB-INF/pages-app/sys/login/classic/a b@2.jsp", false),
            ("WEB-INF/pages-app/sys/login/empty", true),
            ("WEB-INF/pages-app/sys/login/index.jsp", false),
            ("WEB-INF/pages-app/sys/login/theme01/Login.jsp", false),
        ])
    );
}

#[test]
fn leaves_out_what_svn_add_would_not_take() {
    let Some(r) = common::repo() else { return };
    let wc = r.checkout("wc");
    // svn:global-ignores is inherited by everything below; svn:ignore covers only the folder it
    // is set on, so inside the new folder it hides nothing.
    r.svn(wc.root(), &["propset", "-q", "svn:global-ignores", "*.log\nbuild", "."]);
    r.svn(wc.root(), &["propset", "-q", "svn:ignore", "*.txt\nskipped", "."]);
    common::write(&wc, "app/a.java", "x");
    common::write(&wc, "app/notes.txt", "x");
    common::write(&wc, "app/trace.log", "x");
    common::write(&wc, "app/build/out.java", "x");
    common::write(&wc, "app/A.o", "x");
    common::write(&wc, "app/__pycache__/m.py", "x");
    common::write(&wc, "app/deep/.DS_Store", "x");
    common::write(&wc, "app/deep/b.java", "x");
    // A folder that svn:ignore covers is not listed at all.
    common::write(&wc, "skipped/c.java", "x");

    assert_eq!(
        untracked(wc.status().unwrap()),
        rows(&[("app/a.java", false), ("app/deep/b.java", false), ("app/notes.txt", false)])
    );
}

#[test]
fn follows_the_global_ignores_of_a_custom_configuration() {
    let Some(r) = common::repo() else { return };
    let config = r.base.join("config");
    std::fs::create_dir_all(&config).unwrap();
    std::fs::write(config.join("config"), "[miscellany]\nglobal-ignores = *.class\n  node_modules\n").unwrap();
    let wc = r.checkout("wc");
    let wc = WorkingCopy::discover(
        wc.root(),
        Arc::new(SvnContext::new(Settings { config_dir: Some(config), ..Settings::default() })),
    )
    .unwrap()
    .expect("a working copy");
    common::write(&wc, "app/A.class", "x");
    common::write(&wc, "app/node_modules/m/index.js", "x");
    // The default list is replaced, not added to.
    common::write(&wc, "app/B.o", "x");

    assert_eq!(untracked(wc.status().unwrap()), rows(&[("app/B.o", false)]));
}

#[test]
fn keeps_one_row_for_a_folder_with_nothing_to_list_and_skips_other_checkouts() {
    let Some(r) = common::repo() else { return };
    let wc = r.checkout("wc");
    std::fs::create_dir_all(wc.root().join("empty")).unwrap();
    common::write(&wc, "ignored-only/a.o", "x");
    common::write(&wc, "app/a.java", "x");
    std::fs::create_dir_all(wc.root().join("app/vendored/.git")).unwrap();
    common::write(&wc, "app/vendored/lib.java", "x");
    // A new folder that is another repository's checkout itself stays one row.
    std::fs::create_dir_all(wc.root().join("tool/.git")).unwrap();
    common::write(&wc, "tool/main.go", "x");

    assert_eq!(
        untracked(wc.status().unwrap()),
        rows(&[("app/a.java", false), ("empty", true), ("ignored-only", true), ("tool", true)])
    );
}

#[cfg(unix)]
#[test]
fn lists_a_symbolic_link_without_following_it() {
    let Some(r) = common::repo() else { return };
    let wc = r.checkout("wc");
    common::write(&wc, "app/a.java", "x");
    std::os::unix::fs::symlink("..", wc.root().join("app/up")).unwrap();

    assert_eq!(untracked(wc.status().unwrap()), rows(&[("app/a.java", false), ("app/up", false)]));
}

#[test]
fn a_status_of_changed_paths_finds_files_in_a_new_folder() {
    let Some(r) = common::repo() else { return };
    let wc = r.checkout("wc");
    r.svn(wc.root(), &["propset", "-q", "svn:ignore", "skipped", "."]);
    let file = common::write(&wc, "app/deep/a.java", "x");
    let folder = common::write(&wc, "app/more/b.java", "x").parent().unwrap().to_path_buf();
    let object = common::write(&wc, "app/deep/a.o", "x");
    let skipped = common::write(&wc, "skipped/c.java", "x");

    assert_eq!(
        untracked(wc.status_paths(&[file, folder, object, skipped]).unwrap()),
        rows(&[("app/deep/a.java", false), ("app/more/b.java", false)])
    );
}

#[test]
fn committing_some_files_of_a_new_folder_adds_their_parents_only() {
    let Some(r) = common::repo() else { return };
    let wc = r.checkout("wc");
    let chosen = common::write(&wc, "sys/login/theme01/Login.jsp", "x");
    common::write(&wc, "sys/login/theme01/other.jsp", "x");
    common::write(&wc, "sys/login/classic/Old.jsp", "x");

    common::commit(&wc, std::slice::from_ref(&chosen), "login");
    assert_eq!(in_repository(&r), ["sys/", "sys/login/", "sys/login/theme01/", "sys/login/theme01/Login.jsp"]);
    assert_eq!(
        untracked(wc.status().unwrap()),
        rows(&[("sys/login/classic/Old.jsp", false), ("sys/login/theme01/other.jsp", false)])
    );
}

#[test]
fn commits_an_empty_new_folder_and_adds_one_deep_file_to_vcs() {
    let Some(r) = common::repo() else { return };
    let wc = r.checkout("wc");
    let empty: PathBuf = wc.root().join("app/empty");
    std::fs::create_dir_all(&empty).unwrap();
    let file = common::write(&wc, "app/deep/er/a.java", "x");

    // Add to VCS of one file in the new folder.
    wc.stage(std::slice::from_ref(&file)).unwrap();
    assert_eq!(untracked(wc.status().unwrap()), rows(&[("app/empty", true)]));
    common::commit(&wc, &[file, empty], "both");
    assert_eq!(in_repository(&r), ["app/", "app/deep/", "app/deep/er/", "app/deep/er/a.java", "app/empty/"]);
    assert!(wc.status().unwrap().is_empty(), "{:?}", wc.status().unwrap());
}

#[test]
fn discarding_the_files_of_a_new_folder_removes_the_folders_left_empty() {
    let Some(r) = common::repo() else { return };
    let wc = r.checkout("wc");
    let a = common::write(&wc, "app/deep/er/a.java", "x");
    let b = common::write(&wc, "app/b.java", "x");
    let object = common::write(&wc, "keep/c.java", "x").with_file_name("c.o");
    std::fs::write(&object, "x").unwrap();

    wc.discard(&[a, b, wc.root().join("keep/c.java")]).unwrap();
    assert!(!wc.root().join("app").exists());
    // An ignored file was not listed, so it stays, and with it its folder.
    assert!(object.is_file());
    assert_eq!(untracked(wc.status().unwrap()), rows(&[("keep", true)]));
}
