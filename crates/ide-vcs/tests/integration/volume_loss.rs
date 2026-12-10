//! Status after the repository's volume disappears. A stale memory-mapped pack index raises
//! SIGBUS there, which kills the process instead of failing the call.

use ide_vcs::Repo;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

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

/// An APFS disk image mounted in a temporary directory, detached when dropped.
struct Image {
    tmp: tempfile::TempDir,
}

impl Image {
    fn new() -> Self {
        let image = Self { tmp: tempfile::tempdir().unwrap() };
        std::fs::create_dir(image.mount()).unwrap();
        run(Command::new("hdiutil")
            .args(["create", "-quiet", "-size", "200m", "-fs", "APFS", "-volname", "openidea-test"])
            .arg(image.file()));
        image.attach();
        image
    }

    fn file(&self) -> PathBuf {
        self.tmp.path().join("t.dmg")
    }

    fn mount(&self) -> PathBuf {
        self.tmp.path().join("mnt")
    }

    fn attach(&self) {
        run(Command::new("hdiutil")
            .args(["attach", "-nobrowse", "-quiet", "-mountpoint"])
            .arg(self.mount())
            .arg(self.file()));
    }

    fn force_detach(&self) {
        run(Command::new("hdiutil").args(["detach", "-force", "-quiet"]).arg(self.mount()));
    }

    /// Unmounts like Eject does: refused while a process keeps the volume busy.
    fn unmount(&self) -> Output {
        Command::new("diskutil").arg("unmount").arg(self.mount()).output().unwrap()
    }
}

impl Drop for Image {
    fn drop(&mut self) {
        // After a normal unmount the image is still attached, and only a mounted volume can
        // be detached by its path.
        let _ = Command::new("hdiutil")
            .args(["attach", "-nobrowse", "-quiet", "-mountpoint"])
            .arg(self.mount())
            .arg(self.file())
            .output();
        let _ = Command::new("hdiutil").args(["detach", "-force", "-quiet"]).arg(self.mount()).output();
    }
}

/// Run with `cargo test -p ide-vcs --test volume_loss -- --ignored`: needs `hdiutil`.
#[test]
#[ignore = "mounts and force-detaches a disk image"]
fn a_force_detached_volume_does_not_crash_status() {
    let image = Image::new();
    let root = image.mount().join("repo");
    packed_repo(&root, 5000);
    // Start with cold pages, as after a real reconnect.
    image.force_detach();
    image.attach();

    let repo = Repo::discover(&root).unwrap().unwrap();
    repo.set_execution_allowed(true);
    assert_eq!(repo.status().unwrap().len(), 1);

    image.force_detach();
    for _ in 0..2 {
        assert!(repo.status().is_err());
        assert!(repo.head().is_err());
    }
    image.attach();
    assert_eq!(repo.status().unwrap().len(), 1);

    // Gone and back between two calls: same path, same modification times.
    image.force_detach();
    image.attach();
    assert_eq!(repo.status().unwrap().len(), 1);
    assert!(repo.head().unwrap().1.is_some());
}

/// Only the descriptors: this reads nothing, so gitoxide has not mapped any packs yet.
#[test]
#[ignore = "mounts and unmounts a disk image"]
fn the_directory_descriptors_do_not_block_a_normal_unmount() {
    let image = Image::new();
    let root = image.mount().join("repo");
    packed_repo(&root, 3);
    image.force_detach();
    image.attach();

    let repo = Repo::discover(&root).unwrap().unwrap();
    repo.set_execution_allowed(true);
    repo.metadata_dirs().unwrap();
    let out = image.unmount();
    assert!(out.status.success(), "{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    assert!(repo.status().is_err());
    image.attach();
    assert_eq!(repo.status().unwrap().len(), 1);
}
