//! Shared by the integration tests (each declares `mod common;`).
#![allow(dead_code)]

use ide_core::CancellationToken;
use ide_svn::{Settings, SvnContext, WorkingCopy};
use ide_vcs::{Backend, ChangeKind, CommitOptions, LogQuery, TextEncoding};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, OnceLock};

/// `name` on `PATH` (with `.exe` on Windows).
pub fn which(name: &str) -> Option<PathBuf> {
    let names = [name.to_owned(), format!("{name}.exe")];
    std::env::split_paths(&std::env::var_os("PATH")?)
        .flat_map(|dir| names.iter().map(move |n| dir.join(n)))
        .find(|p| p.is_file())
}

/// Whether `tools` (`svn`, `svnadmin`, `svnserve`) are installed. Locally a test without
/// them is skipped; in CI (`CI` set) it fails, so a runner without svn cannot pass silently.
pub fn have(tools: &[&str]) -> bool {
    let missing: Vec<&str> = tools.iter().copied().filter(|t| which(t).is_none()).collect();
    if missing.is_empty() {
        return true;
    }
    // Windows CI runners have no Subversion from a trusted source: the tests skip there.
    if !cfg!(windows) && std::env::var_os("CI").is_some_and(|v| !v.is_empty() && v != "false") {
        panic!("CI must install {missing:?} for the Subversion tests");
    }
    false
}

/// `path` as a `file://` URL: `file:///srv/repo`, `file:///C:/srv/repo` on Windows.
pub fn file_url(path: &Path) -> String {
    let text = path.to_string_lossy().replace('\\', "/");
    let text = text.strip_prefix("//?/").unwrap_or(&text);
    if text.starts_with('/') { format!("file://{text}") } else { format!("file:///{text}") }
}

/// Copies the folder `from` to `to` with everything in it.
pub fn copy_dir(from: &Path, to: &Path) {
    std::fs::create_dir_all(to).unwrap();
    for entry in std::fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        let target = to.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            copy_dir(&entry.path(), &target);
        } else {
            std::fs::copy(entry.path(), target).unwrap();
        }
    }
}

/// A configuration folder of the tests' own, so nothing reads or writes `~/.subversion`. In
/// cargo's temporary folder for integration tests (inside `target/`), not the system's: a
/// static is never dropped, so a temporary folder there would be left behind by each run.
pub fn config_dir() -> &'static Path {
    static DIR: OnceLock<PathBuf> = OnceLock::new();
    DIR.get_or_init(|| {
        let dir = Path::new(env!("CARGO_TARGET_TMPDIR")).join("svn-test-config");
        std::fs::create_dir_all(&dir).unwrap();
        // Each test binary writes them: whole files put in place, never one half written.
        let put = |name: &str, text: &str| {
            let temp = dir.join(format!("{name}.{}", std::process::id()));
            std::fs::write(&temp, text).unwrap();
            std::fs::rename(&temp, dir.join(name)).unwrap();
        };
        put("config", "[auth]\npassword-stores =\n");
        put("servers", "[global]\nstore-passwords = no\nstore-auth-creds = no\n");
        dir
    })
}

pub fn ctx() -> Arc<SvnContext> {
    Arc::new(SvnContext::new(Settings { config_dir: Some(config_dir().to_path_buf()), ..Settings::default() }))
}

pub struct Repo {
    _dir: tempfile::TempDir,
    pub base: PathBuf,
    pub url: String,
}

pub fn repo() -> Option<Repo> {
    if !have(&["svn", "svnadmin"]) {
        return None;
    }
    let dir = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(dir.path()).unwrap();
    let status = Command::new("svnadmin").arg("create").arg(base.join("repo")).status().unwrap();
    assert!(status.success());
    let url = file_url(&base.join("repo"));
    let repo = Repo { _dir: dir, base, url };
    repo.svn(
        &repo.base,
        &["mkdir", "-q", "-m", "init", &format!("{}/trunk", repo.url), &format!("{}/branches", repo.url)],
    );
    Some(repo)
}

impl Repo {
    /// Runs svn for setup, the way a user in a terminal would.
    pub fn svn(&self, cwd: &Path, args: &[&str]) -> String {
        let out = Command::new("svn")
            .args(args)
            .arg("--non-interactive")
            .arg("--config-dir")
            .arg(config_dir())
            .current_dir(cwd)
            .env_remove("LC_ALL")
            .env("LC_MESSAGES", "C")
            .output()
            .unwrap();
        assert!(out.status.success(), "svn {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        let text = String::from_utf8_lossy(&out.stdout).into_owned();
        // svn on Windows ends its output lines in CRLF (text mode).
        if cfg!(windows) { text.replace("\r\n", "\n") } else { text }
    }

    pub fn checkout(&self, name: &str) -> WorkingCopy {
        let dest = self.base.join(name);
        self.svn(&self.base, &["checkout", "-q", &format!("{}/trunk", self.url), dest.to_str().unwrap()]);
        let wc = WorkingCopy::discover(&dest, ctx()).unwrap().expect("a working copy");
        assert_eq!(wc.root(), dest);
        wc
    }
}

pub fn utf8() -> TextEncoding {
    TextEncoding::from(encoding_rs::UTF_8)
}

pub fn write(wc: &WorkingCopy, rel: &str, text: &str) -> PathBuf {
    let path = wc.root().join(rel);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(&path, text).unwrap();
    path
}

/// Commits `paths`; none = every versioned change the Changes view lists, as when the user
/// checks them all (a commit always names its paths: nothing chosen commits nothing).
pub fn commit(wc: &WorkingCopy, paths: &[PathBuf], message: &str) -> String {
    wc.commit(message, &chosen(wc, paths), &|_: &Path| Ok(utf8())).unwrap()
}

/// Commit options for `paths`, or for every versioned change listed when `paths` is empty.
pub fn chosen(wc: &WorkingCopy, paths: &[PathBuf]) -> CommitOptions {
    let stage = if paths.is_empty() { all_changes(wc) } else { paths.to_vec() };
    CommitOptions { stage: stage.into_iter().map(Into::into).collect(), ..Default::default() }
}

/// The paths of the Changes view's versioned rows (unversioned files aside).
pub fn all_changes(wc: &WorkingCopy) -> Vec<PathBuf> {
    wc.status().unwrap().into_iter().filter(|f| f.unstaged != Some(ChangeKind::Untracked)).map(|f| f.path.0).collect()
}

pub fn kinds(wc: &WorkingCopy) -> Vec<(String, ChangeKind)> {
    wc.status().unwrap().into_iter().map(|f| (f.rel_path, f.unstaged.unwrap())).collect()
}

pub fn log(wc: &WorkingCopy, query: LogQuery) -> Vec<String> {
    wc.log(&LogQuery { limit: 50, ..query }, &CancellationToken::new()).unwrap().into_iter().map(|c| c.id).collect()
}

/// What `svn status` says about the working copy, as `XYZ path` lines (the first 7 columns).
/// `svn status` as svn prints it, with `/` between folders on Windows too (svn writes `\`).
pub fn svn_status(repo: &Repo, wc: &WorkingCopy) -> String {
    let out = repo.svn(wc.root(), &["status"]);
    if cfg!(windows) { out.replace('\\', "/") } else { out }
}

/// `kinds` of the Changes view, as `path:kind` strings, sorted.
pub fn rows(wc: &WorkingCopy) -> Vec<String> {
    let mut rows: Vec<String> = kinds(wc).into_iter().map(|(p, k)| format!("{p}:{k:?}")).collect();
    rows.sort();
    rows
}

/// A running `svnserve`, ended when dropped (also when a test fails).
pub struct Svnserve(pub std::process::Child);

impl Drop for Svnserve {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// svnserve in threads, not forks; Windows' svnserve (SlikSVN) has only threads and no option.
pub const SVNSERVE_THREADS: &[&str] = if cfg!(windows) { &[] } else { &["--threads"] };

/// `svnserve` serving `repo` on a free port of 127.0.0.1, and its `svn://` URL. Threads, not
/// forks (a forked svnserve can crash in the repository's SQLite cache on macOS). A port taken
/// between looking it up and listening is tried again with another. It has started when it
/// writes its pid file, which it does once it listens (another process answering on the port
/// does not count).
pub fn svnserve(repo: &Path) -> (Svnserve, String) {
    let pids = tempfile::tempdir().unwrap();
    for attempt in 0..5 {
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let pid_file = pids.path().join(format!("{attempt}.pid"));
        let mut child = Svnserve(
            Command::new("svnserve")
                .args(SVNSERVE_THREADS)
                .args([
                    "-d",
                    "--foreground",
                    "--listen-host",
                    "127.0.0.1",
                    "--listen-port",
                    &port.to_string(),
                    "--pid-file",
                ])
                .arg(&pid_file)
                .arg("-r")
                .arg(repo)
                .spawn()
                .unwrap(),
        );
        let started = std::time::Instant::now();
        loop {
            if pid_file.is_file() {
                return (child, format!("svn://127.0.0.1:{port}"));
            }
            if child.0.try_wait().unwrap().is_some() {
                break; // The port was taken: try another.
            }
            assert!(started.elapsed() < std::time::Duration::from_secs(10), "svnserve did not start");
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
    }
    panic!("svnserve could not listen on a free port");
}

/// `name`, or `fallback` where svn cannot be given it: on Windows svn takes names in the system
/// code page only (cp1252 on the CI runners), so `fallback` keeps to it.
pub fn named(name: &'static str, fallback: &'static str) -> &'static str {
    if ide_svn::svn_can_name(name) { name } else { fallback }
}
