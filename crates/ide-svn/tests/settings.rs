//! The run modes of Settings › Version Control › Subversion, against a
//! throwaway `svnserve` with a password database. One test: the settings and
//! the prompt handler are process-wide. Skipped when `svn`, `svnadmin` or
//! `svnserve` is not installed.

use ide_core::CancellationToken;
use ide_core::error::ErrorKind;
use ide_svn::{Depth, Prompt, PromptHandler, Settings, WorkingCopy};
use parking_lot::Mutex;
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command};
use std::sync::Arc;
use std::time::{Duration, Instant};

fn which(name: &str) -> Option<PathBuf> {
    std::env::split_paths(&std::env::var_os("PATH")?).map(|dir| dir.join(name)).find(|p| p.is_file())
}

struct Server(Child);

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// `svnserve` on a free port, serving `repo` to `alice` / `secret` only.
fn serve(repo: &Path) -> (Server, String) {
    std::fs::write(
        repo.join("conf/svnserve.conf"),
        "[general]\nanon-access = none\nauth-access = write\npassword-db = passwd\nrealm = Test\n",
    )
    .unwrap();
    std::fs::write(repo.join("conf/passwd"), "[users]\nalice = secret\n").unwrap();
    let port = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let child = Command::new("svnserve")
        .args(["-d", "--foreground", "--listen-host", "127.0.0.1", "--listen-port", &port.to_string(), "-r"])
        .arg(repo)
        .spawn()
        .unwrap();
    let started = Instant::now();
    while TcpStream::connect(("127.0.0.1", port)).is_err() {
        assert!(started.elapsed() < Duration::from_secs(10), "svnserve did not start");
        std::thread::sleep(Duration::from_millis(50));
    }
    (Server(child), format!("svn://127.0.0.1:{port}"))
}

/// Answers like a user who types the wrong password first.
#[derive(Default)]
struct User(Mutex<Vec<Prompt>>);

impl PromptHandler for User {
    fn answer(&self, prompt: &Prompt) -> Option<String> {
        self.0.lock().push(prompt.clone());
        match prompt {
            Prompt::Username { .. } => Some("alice".into()),
            Prompt::Password { username, .. } if username == "alice" => Some("secret".into()),
            Prompt::Password { .. } => Some("wrong".into()),
            _ => None,
        }
    }
}

/// Cancels every prompt.
struct Nobody;

impl PromptHandler for Nobody {
    fn answer(&self, _: &Prompt) -> Option<String> {
        None
    }
}

#[test]
fn interactive_and_non_interactive_logins() {
    if which("svn").is_none() || which("svnadmin").is_none() || which("svnserve").is_none() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(dir.path()).unwrap();
    // Logins are never stored: nothing reaches the keychain or ~/.subversion.
    let config = base.join("config");
    std::fs::create_dir(&config).unwrap();
    std::fs::write(config.join("config"), "[auth]\npassword-stores =\n").unwrap();
    std::fs::write(config.join("servers"), "[global]\nstore-passwords = no\nstore-auth-creds = no\n").unwrap();
    let repo = base.join("repo");
    assert!(Command::new("svnadmin").arg("create").arg(&repo).status().unwrap().success());
    let (_server, url) = serve(&repo);
    let cancel = CancellationToken::new();
    let settings = Settings { config_dir: Some(config), ..Settings::default() };
    assert!(settings.interactive, "interactive mode is the default");
    ide_svn::set_settings(settings.clone());

    // Interactive: svn's own prompts reach the handler over plain pipes.
    let user = Arc::new(User::default());
    ide_svn::set_prompt_handler(Some(user.clone()));
    let wc = WorkingCopy::checkout(&url, None, &base.join("wc"), Depth::Infinity, &cancel).unwrap();
    let prompts = user.0.lock().clone();
    assert!(prompts.iter().any(|p| matches!(p, Prompt::Username { realm } if realm.ends_with("Test"))), "{prompts:?}");
    assert!(
        prompts.iter().any(|p| matches!(p, Prompt::Password { username, .. } if username == "alice")),
        "{prompts:?}"
    );
    assert_eq!(wc.repository().root_url, url);

    // A cancelled prompt cancels the command.
    ide_svn::set_prompt_handler(Some(Arc::new(Nobody)));
    let err = WorkingCopy::checkout(&url, None, &base.join("cancelled"), Depth::Infinity, &cancel).unwrap_err();
    assert_eq!(err.kind, ErrorKind::Cancelled);

    // Non-interactive: the login failure is reported, and a retry with credentials succeeds.
    ide_svn::set_settings(Settings { interactive: false, ..settings.clone() });
    let err = WorkingCopy::checkout(&url, None, &base.join("wc2"), Depth::Infinity, &cancel).unwrap_err();
    assert!(ide_svn::is_login_required(&err), "{err:?}");
    let wc2 = ide_svn::with_credentials("alice", "secret", || {
        WorkingCopy::checkout(&url, None, &base.join("wc2"), Depth::Infinity, &cancel)
    })
    .unwrap();
    assert_eq!(wc2.repository().uuid, wc.repository().uuid);
    let err = ide_svn::with_credentials("alice", "nope", || wc2.update(&[], None, &cancel)).unwrap_err();
    assert!(ide_svn::is_login_required(&err), "{err:?}");
    ide_svn::set_prompt_handler(None);

    // Unreachable server.
    let err =
        WorkingCopy::checkout("svn://127.0.0.1:1/x", None, &base.join("none"), Depth::Infinity, &cancel).unwrap_err();
    assert!(err.message.starts_with("Subversion server is unreachable"), "{err:?}");

    // A configured executable that does not exist: the tool is missing, not the path.
    ide_svn::set_settings(Settings { executable: Some(base.join("no-svn")), ..settings });
    let err = WorkingCopy::discover(wc.root()).expect_err("svn is missing");
    assert_eq!(err.kind, ErrorKind::NotFound);
    assert!(err.data.is_some(), "{err:?}");
}
