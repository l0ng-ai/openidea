//! A link to a folder is one item. What is behind it is not in the working copy, so it is
//! neither listed nor written or removed through the link.

use crate::common;

use common::*;
use ide_core::error::ErrorKind;
use ide_vcs::{Backend, ChangeKind};
use std::os::unix::fs::symlink;
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// A folder outside the working copy holding `x.txt`.
fn outside(r: &Repo) -> PathBuf {
    let dir = r.base.join("outside");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("x.txt"), "outside\n").unwrap();
    dir
}

fn kept(dir: &Path) -> bool {
    std::fs::read_to_string(dir.join("x.txt")).is_ok_and(|text| text == "outside\n")
}

fn listed(wc: &ide_svn::WorkingCopy) -> Vec<(String, ChangeKind, bool)> {
    wc.status().unwrap().into_iter().map(|f| (f.rel_path, f.unstaged.unwrap(), f.dir)).collect()
}

#[track_caller]
fn assert_refused(result: ide_core::IdeResult<()>) {
    let error = result.unwrap_err();
    assert_eq!(error.kind, ErrorKind::InvalidInput, "{}", error.message);
}

#[test]
fn an_unversioned_link_to_a_folder_is_one_file_and_nothing_goes_through_it() {
    for place in ["outside", "another checkout", "a versioned folder", "an unversioned folder"] {
        let Some(r) = common::repo() else { return };
        let wc = r.checkout("wc");
        let target = match place {
            "outside" => outside(&r),
            "another checkout" => r.checkout("other").root().to_path_buf(),
            _ => wc.root().join("app"),
        };
        std::fs::create_dir_all(&target).unwrap();
        if place == "a versioned folder" {
            r.svn(wc.root(), &["add", "-q", "app"]);
            r.svn(wc.root(), &["commit", "-q", "-m", "add app", "app"]);
        }
        std::fs::write(target.join("x.txt"), "outside\n").unwrap();
        let link = wc.root().join("link");
        symlink(&target, &link).unwrap();

        let rows: Vec<_> = listed(&wc).into_iter().filter(|(path, ..)| path.starts_with("link")).collect();
        assert_eq!(rows, [("link".to_owned(), ChangeKind::Untracked, false)], "{place}");

        let through = link.join("x.txt");
        assert_refused(wc.discard(std::slice::from_ref(&through)));
        assert_refused(wc.stage(std::slice::from_ref(&through)));
        assert!(kept(&target), "{place}");

        wc.discard(std::slice::from_ref(&link)).unwrap();
        assert!(link.symlink_metadata().is_err(), "{place}: the link goes");
        assert!(kept(&target), "{place}: what it points to stays");
    }
}

#[test]
fn links_to_a_file_to_nowhere_and_inside_a_new_folder_are_discarded_alone() {
    let Some(r) = common::repo() else { return };
    let wc = r.checkout("wc");
    let out = outside(&r);
    let root = wc.root();
    std::fs::create_dir_all(root.join("new")).unwrap();
    symlink(out.join("x.txt"), root.join("to-file")).unwrap();
    symlink(r.base.join("nowhere"), root.join("to-nowhere")).unwrap();
    symlink(&out, root.join("new/to-folder")).unwrap();
    let row = |path: &str| (path.to_owned(), ChangeKind::Untracked, false);
    assert_eq!(listed(&wc), [row("new/to-folder"), row("to-file"), row("to-nowhere")]);

    let paths: Vec<PathBuf> = wc.status().unwrap().into_iter().map(|f| f.path.0).collect();
    wc.discard(&paths).unwrap();
    assert!(kept(&out));
    assert_eq!(svn_status(&r, &wc), "");
    assert!(!root.join("new").exists(), "the new folder left empty goes too");
}

#[test]
fn a_versioned_folder_replaced_by_a_link_is_restored_without_writing_through_it() {
    for (place, chosen) in [("outside", "lib"), ("outside", ""), ("inside", "lib"), ("nowhere", "lib")] {
        let Some(r) = common::repo() else { return };
        let wc = r.checkout("wc");
        let file = common::write(&wc, "lib/x.txt", "base\n");
        r.svn(wc.root(), &["add", "-q", "lib"]);
        r.svn(wc.root(), &["commit", "-q", "-m", "add lib"]);
        let target = match place {
            "outside" => outside(&r),
            "inside" => {
                let dir = wc.root().join("copy");
                std::fs::create_dir_all(&dir).unwrap();
                std::fs::write(dir.join("x.txt"), "outside\n").unwrap();
                dir
            }
            _ => r.base.join("nowhere"),
        };
        std::fs::remove_file(&file).unwrap();
        let lib = wc.root().join("lib");
        std::fs::remove_dir(&lib).unwrap();
        symlink(&target, &lib).unwrap();

        let rows: Vec<_> = listed(&wc).into_iter().filter(|(path, ..)| path.starts_with("lib")).collect();
        assert_eq!(rows, [("lib".to_owned(), ChangeKind::Modified, false)], "{place}");
        if place != "nowhere" {
            assert_refused(wc.discard(std::slice::from_ref(&file)));
            assert!(kept(&target), "{place}");
        }

        let path = if chosen.is_empty() { wc.root().to_path_buf() } else { wc.root().join(chosen) };
        wc.discard(&[path]).unwrap();
        assert!(!lib.is_symlink() && lib.is_dir(), "{place} {chosen}");
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "base\n", "{place} {chosen}");
        if place != "nowhere" {
            assert!(kept(&target), "{place} {chosen}: written through the link");
        }
    }
}

#[test]
fn cleaning_up_unversioned_files_removes_the_link_alone() {
    let Some(r) = common::repo() else { return };
    let wc = r.checkout("wc");
    let out = outside(&r);
    symlink(&out, wc.root().join("link")).unwrap();
    wc.cleanup_with_options(
        &ide_svn::CleanupOptions { remove_unversioned: true, ..Default::default() },
        &ide_core::CancellationToken::new(),
    )
    .unwrap();
    assert!(wc.root().join("link").symlink_metadata().is_err());
    assert!(kept(&out));
}

/// Staging, unstaging, committing and rolling back the link itself, never what it points to.
#[test]
fn a_link_to_a_folder_can_be_added_committed_and_rolled_back() {
    for place in ["outside", "inside"] {
        let Some(r) = common::repo() else { return };
        let wc = r.checkout("wc");
        let target = if place == "outside" {
            outside(&r)
        } else {
            let file = common::write(&wc, "app/x.txt", "outside\n");
            r.svn(wc.root(), &["add", "-q", "app"]);
            r.svn(wc.root(), &["commit", "-q", "-m", "add app"]);
            file.parent().unwrap().to_path_buf()
        };
        let link = wc.root().join("link");
        symlink(&target, &link).unwrap();
        let only = std::slice::from_ref(&link);
        let row = |kind| vec![("link".to_owned(), kind, false)];

        wc.stage(only).unwrap();
        assert_eq!(listed(&wc), row(ChangeKind::Added), "{place}");
        wc.unstage(only).unwrap();
        assert_eq!(listed(&wc), row(ChangeKind::Untracked), "{place}");
        wc.stage(only).unwrap();
        wc.discard(only).unwrap();
        assert!(link.symlink_metadata().is_err() && kept(&target), "{place}: an added link goes alone");

        symlink(&target, &link).unwrap();
        common::commit(&wc, only, "add link");
        assert_eq!(listed(&wc), [], "{place}");
        std::fs::remove_file(&link).unwrap();
        symlink(r.base.join("nowhere"), &link).unwrap();
        wc.discard(only).unwrap();
        assert_eq!(std::fs::read_link(&link).unwrap(), target, "{place}: the old target is back");
        assert!(kept(&target), "{place}");
    }
}

#[test]
fn a_refused_rollback_leaves_the_link_in_place() {
    use std::os::unix::fs::PermissionsExt;
    let Some(r) = common::repo() else { return };
    let wc = r.checkout("wc");
    let file = common::write(&wc, "lib/x.txt", "base\n");
    r.svn(wc.root(), &["add", "-q", "lib"]);
    r.svn(wc.root(), &["commit", "-q", "-m", "add lib"]);
    let out = outside(&r);
    std::fs::remove_file(&file).unwrap();
    let lib = wc.root().join("lib");
    std::fs::remove_dir(&lib).unwrap();
    symlink(&out, &lib).unwrap();
    // svn, except that it refuses to revert.
    let wrapper = r.base.join("svn-wrapper");
    let real = which("svn").unwrap();
    std::fs::write(
        &wrapper,
        format!(
            "#!/bin/sh\nif [ \"$1\" = revert ]; then echo 'svn: E155004: locked' >&2; exit 1; fi\nexec '{}' \"$@\"\n",
            real.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o755)).unwrap();
    let ctx = Arc::new(ide_svn::SvnContext::new(ide_svn::Settings {
        executable: Some(wrapper),
        config_dir: Some(config_dir().to_path_buf()),
        ..ide_svn::Settings::default()
    }));
    let refusing = ide_svn::WorkingCopy::discover(wc.root(), ctx).unwrap().unwrap();

    assert!(refusing.discard(std::slice::from_ref(&lib)).is_err());
    assert_eq!(std::fs::read_link(&lib).unwrap(), out);
    assert!(kept(&out));
    let left: Vec<_> = std::fs::read_dir(wc.root()).unwrap().map(|e| e.unwrap().file_name()).collect();
    assert!(!left.iter().any(|name| name.to_string_lossy().starts_with(".openidea")), "{left:?}");
}
