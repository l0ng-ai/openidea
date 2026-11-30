//! Status after the repository's volume disappears. A stale memory-mapped pack index raises
//! SIGBUS there, which kills the process instead of failing the call.

#![cfg(target_os = "macos")]

use ide_vcs::Repo;
use std::path::Path;
use std::process::Command;

fn run(cmd: &mut Command) {
    let out = cmd.output().unwrap();
    assert!(out.status.success(), "{cmd:?}: {}", String::from_utf8_lossy(&out.stderr));
}

fn git(dir: &Path, args: &[&str]) {
    run(Command::new("git")
        .current_dir(dir)
        .args(["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"])
        .args(args));
}

/// A repository whose objects are all packed, with one staged change so that status has
/// to read the `HEAD` tree.
fn packed_repo(dir: &Path, files: usize) {
    std::fs::create_dir_all(dir).unwrap();
    git(dir, &["init", "-q"]);
    for i in 0..files {
        std::fs::write(dir.join(format!("f{i}")), format!("{i}\n")).unwrap();
    }
    git(dir, &["add", "."]);
    git(dir, &["commit", "-qm", "init"]);
    git(dir, &["repack", "-adq"]);
    git(dir, &["pack-refs", "--all"]);
    std::fs::write(dir.join("f0"), "changed\n").unwrap();
    git(dir, &["add", "f0"]);
}

/// Run with `cargo test -p ide-vcs --test volume_loss -- --ignored`: needs `hdiutil`.
#[test]
#[ignore = "mounts and force-detaches a disk image"]
fn a_force_detached_volume_does_not_crash_status() {
    struct Detach<'a>(&'a Path);
    impl Drop for Detach<'_> {
        fn drop(&mut self) {
            let _ = Command::new("hdiutil").args(["detach", "-force", "-quiet"]).arg(self.0).output();
        }
    }
    let tmp = tempfile::tempdir().unwrap();
    let image = tmp.path().join("t.dmg");
    let mount = tmp.path().join("mnt");
    std::fs::create_dir(&mount).unwrap();
    let attach =
        || run(Command::new("hdiutil").args(["attach", "-nobrowse", "-quiet", "-mountpoint"]).arg(&mount).arg(&image));
    let detach = || run(Command::new("hdiutil").args(["detach", "-force", "-quiet"]).arg(&mount));
    run(Command::new("hdiutil")
        .args(["create", "-quiet", "-size", "200m", "-fs", "APFS", "-volname", "openidea-test"])
        .arg(&image));
    attach();
    let _cleanup = Detach(&mount);
    let root = mount.join("repo");
    packed_repo(&root, 5000);
    // Start with cold pages, as after a real reconnect.
    detach();
    attach();

    let repo = Repo::discover(&root).unwrap().unwrap();
    repo.set_execution_allowed(true);
    assert_eq!(repo.status().unwrap().len(), 1);

    detach();
    for _ in 0..2 {
        assert!(repo.status().is_err());
        assert!(repo.head().is_err());
    }
    attach();
    assert_eq!(repo.status().unwrap().len(), 1);

    // Gone and back between two calls: same path, same modification times.
    detach();
    attach();
    assert_eq!(repo.status().unwrap().len(), 1);
    assert!(repo.head().unwrap().1.is_some());
}
