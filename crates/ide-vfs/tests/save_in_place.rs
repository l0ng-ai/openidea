//! Saving an existing file writes it in place, so what belongs to the file rather than to its
//! contents survives: other hard links, extended attributes, ACLs, group, and a read-only bit.
use ide_core::error::ErrorKind;
use ide_vfs::{save_properties_text, save_text};
use std::fs;
use std::path::Path;

fn save(path: &Path, text: &str) {
    save_text(path, text, "utf-8", false).unwrap();
    assert_eq!(fs::read_to_string(path).unwrap(), text);
}

/// The save leaves nothing next to the file (the backup copy is gone).
fn assert_only(dir: &Path, names: &[&str]) {
    let mut found: Vec<String> =
        fs::read_dir(dir).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
    found.sort();
    assert_eq!(found, names);
}

#[test]
fn a_hard_link_sees_the_saved_text() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("a.txt");
    let twin = dir.path().join("b.txt");
    fs::write(&path, "old\n").unwrap();
    fs::hard_link(&path, &twin).unwrap();
    save(&path, "new\n");
    assert_eq!(fs::read_to_string(&twin).unwrap(), "new\n");
    // `.properties` files with native-to-ascii have a save of their own.
    save_properties_text(&path, "key=\u{fc}ber\n").unwrap();
    assert_eq!(fs::read_to_string(&twin).unwrap(), "key=\\u00FCber\n");
    assert_only(dir.path(), &["a.txt", "b.txt"]);
}

#[test]
fn a_read_only_file_is_not_overwritten() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("locked.txt");
    fs::write(&path, "protected\n").unwrap();
    ide_vfs::set_writable(&path, false).unwrap();
    let error = save_text(&path, "overwritten\n", "utf-8", false).unwrap_err();
    assert_eq!(fs::read_to_string(&path).unwrap(), "protected\n");
    ide_vfs::set_writable(&path, true).unwrap();
    assert_eq!(error.kind, ErrorKind::PermissionDenied);
    assert_only(dir.path(), &["locked.txt"]);
}

#[cfg(unix)]
#[test]
fn the_file_keeps_its_inode_group_and_extended_attributes() {
    use std::os::unix::fs::MetadataExt;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("tagged.txt");
    fs::write(&path, "old\n").unwrap();
    // Another of the user's groups than the one a new file in this folder gets, when there is one.
    let folder_group = fs::metadata(&path).unwrap().gid();
    let other = rustix::process::getgroups().unwrap().into_iter().map(|g| g.as_raw()).find(|g| *g != folder_group);
    if let Some(gid) = other {
        std::os::unix::fs::chown(&path, None, Some(gid)).unwrap();
    }
    // Some filesystems have no user attributes.
    let tagged = rustix::fs::setxattr(&path, "user.openidea-test", b"keep", rustix::fs::XattrFlags::empty()).is_ok();
    let before = fs::metadata(&path).unwrap();
    save(&path, "new\n");
    let after = fs::metadata(&path).unwrap();
    assert_eq!((after.ino(), after.gid()), (before.ino(), before.gid()));
    if tagged {
        let mut value = [0u8; 8];
        let len = rustix::fs::getxattr(&path, "user.openidea-test", &mut value[..]).unwrap();
        assert_eq!(&value[..len], b"keep");
    }
}

#[cfg(target_os = "macos")]
#[test]
fn acl_entries_stay_and_one_that_denies_deleting_does_not_stop_a_save() {
    use std::process::Command;
    let chmod = |args: &[&str], path: &Path| {
        assert!(Command::new("/bin/chmod").args(args).arg(path).status().unwrap().success());
    };
    let acl = |path: &Path| {
        let out = Command::new("/bin/ls").arg("-le").arg(path).output().unwrap();
        String::from_utf8(out.stdout).unwrap().lines().skip(1).collect::<Vec<_>>().join("\n")
    };
    let dir = tempfile::tempdir().unwrap();
    let shared = dir.path().join("shared.txt");
    fs::write(&shared, "old\n").unwrap();
    chmod(&["+a", "group:everyone allow write"], &shared);
    let entries = acl(&shared);
    save(&shared, "new\n");
    assert_eq!(acl(&shared), entries);

    let kept = dir.path().join("kept.txt");
    fs::write(&kept, "old\n").unwrap();
    chmod(&["+a", "everyone deny delete"], &kept);
    let saved = save_text(&kept, "new\n", "utf-8", false);
    chmod(&["-N"], &kept);
    saved.unwrap();
    assert_eq!(fs::read_to_string(&kept).unwrap(), "new\n");
}

#[test]
fn a_properties_save_returns_the_bytes_the_file_holds() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("messages.properties");
    let (_, written) = save_properties_text(&path, "key=\u{fc}ber\n").unwrap();
    assert_eq!(written, b"key=\\u00FCber\n");
    // The same text with other escapes on disk is kept as it is.
    fs::write(&path, "key=\\u00fcber\n").unwrap();
    let (_, kept) = save_properties_text(&path, "key=\u{fc}ber\n").unwrap();
    assert_eq!(kept, b"key=\\u00fcber\n");
    assert_eq!(fs::read(&path).unwrap(), kept);
}
