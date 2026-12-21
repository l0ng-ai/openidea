use ide_core::error::ErrorKind;
use ide_vcs::Repo;
use std::{fs, path::Path, process::Command};

fn git(root: &Path, args: &[&str]) {
    let result = Command::new("git").current_dir(root).args(args).output().unwrap();
    assert!(result.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&result.stderr));
}

#[test]
fn reads_lfs_content_of_a_revision_and_the_index() {
    let temp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(temp.path()).unwrap();
    let global = root.join("gitconfig");
    fs::write(&global, "[user]\n\tname = LFS fixture\n\temail = test@example.com\n").unwrap();
    // SAFETY: this test binary has a single test, so no other thread reads the environment.
    unsafe {
        std::env::set_var("GIT_CONFIG_GLOBAL", &global);
        std::env::set_var("GIT_CONFIG_NOSYSTEM", "1");
    }
    let work = root.join("work");
    git(&root, &["init", "-q", "-b", "main", "work"]);
    if !Command::new("git").args(["lfs", "version"]).output().unwrap().status.success() {
        let pointer = format!("version https://git-lfs.github.com/spec/v1\noid sha256:{}\nsize 42\n", "a".repeat(64));
        fs::write(work.join("icon.png"), pointer).unwrap();
        git(&work, &["add", "icon.png"]);
        let repo = Repo::discover(&work).unwrap().unwrap();
        repo.set_execution_allowed(true);
        let error = repo.file_bytes_at_bounded(Path::new("icon.png"), ":0", 1024).unwrap_err();
        assert_eq!(error.kind, ErrorKind::Unavailable);
        return;
    }
    git(&work, &["lfs", "install", "--local"]);
    git(&work, &["lfs", "track", "*.png"]);
    git(&work, &["add", ".gitattributes"]);
    git(&work, &["commit", "--no-gpg-sign", "-qm", "attributes"]);
    let committed: Vec<u8> = (0..20_000u32).map(|i| (i % 251) as u8).collect();
    let staged: Vec<u8> = (0..30_000u32).map(|i| (i % 241) as u8).collect();
    let plain = b"plain bytes".to_vec();
    fs::write(work.join("icon.png"), &committed).unwrap();
    fs::write(work.join("plain.bin"), &plain).unwrap();
    git(&work, &["add", "-A"]);
    git(&work, &["commit", "--no-gpg-sign", "-qm", "files"]);
    fs::write(work.join("icon.png"), &staged).unwrap();
    git(&work, &["add", "icon.png"]);

    let repo = Repo::discover(&work).unwrap().unwrap();
    repo.set_execution_allowed(true);
    let icon = Path::new("icon.png");
    let big = 1 << 20;
    assert_eq!(repo.file_bytes_at_bounded(icon, "HEAD", big).unwrap(), Some(committed.clone()));
    assert_eq!(repo.file_bytes_at_bounded(icon, ":0", big).unwrap(), Some(staged.clone()));
    let too_small = repo.file_bytes_at_bounded(icon, "HEAD", committed.len() - 1).unwrap_err();
    assert_eq!(too_small.kind, ErrorKind::InvalidInput);
    assert_eq!(too_small.message, "icon.png is too large to preview");
    assert_eq!(repo.file_bytes_at_bounded(Path::new("plain.bin"), "HEAD", big).unwrap(), Some(plain.clone()));

    // A skip inherited from the environment doesn't stop the explicit read.
    unsafe { std::env::set_var("GIT_LFS_SKIP_SMUDGE", "1") };
    assert_eq!(repo.file_bytes_at_bounded(icon, "HEAD", big).unwrap(), Some(committed.clone()));
    unsafe { std::env::remove_var("GIT_LFS_SKIP_SMUDGE") };

    let untrusted = Repo::discover(&work).unwrap().unwrap();
    let blocked = untrusted.file_bytes_at_bounded(icon, "HEAD", big).unwrap_err();
    assert_eq!(blocked.kind, ErrorKind::Unavailable);
    assert_eq!(blocked.message, "Git LFS content is not loaded in an untrusted repository");
    assert_eq!(untrusted.file_bytes_at_bounded(Path::new("plain.bin"), "HEAD", big).unwrap(), Some(plain));

    // Both revisions should still render after the current checkout stops tracking PNGs.
    git(&work, &["commit", "--no-gpg-sign", "-qm", "new icon"]);
    fs::write(work.join(".gitattributes"), "").unwrap();
    git(&work, &["lfs", "uninstall", "--local"]);
    assert_eq!(repo.file_bytes_at_bounded(icon, "HEAD~1", big).unwrap(), Some(committed));
    assert_eq!(repo.file_bytes_at_bounded(icon, "HEAD", big).unwrap(), Some(staged));

    // No local object and no remote. Never return the pointer as image bytes.
    fs::rename(work.join(".git/lfs/objects"), root.join("objects")).unwrap();
    let missing = repo.file_bytes_at_bounded(icon, "HEAD", big).unwrap_err();
    assert_eq!(missing.kind, ErrorKind::Unavailable);
}
