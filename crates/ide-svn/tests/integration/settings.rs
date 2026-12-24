//! The run modes of Settings › Version Control › Subversion, against a
//! throwaway `svnserve` with a password database, and their scope: one
//! project's context. Skipped when `svn`, `svnadmin` or `svnserve` is not installed.

use crate::common;

use crate::common::{Svnserve, svnserve};
use ide_core::CancellationToken;
use ide_core::error::ErrorKind;
use ide_svn::{Depth, Prompt, PromptHandler, Settings, SvnContext, WorkingCopy};
use parking_lot::Mutex;
use std::path::Path;
use std::process::Command;
use std::sync::Arc;

/// `svnserve` on a free port, serving `repo` to `alice` / `secret` only.
fn serve(repo: &Path) -> (Svnserve, String) {
    std::fs::write(
        repo.join("conf/svnserve.conf"),
        "[general]\nanon-access = none\nauth-access = write\npassword-db = passwd\nrealm = Test\n",
    )
    .unwrap();
    std::fs::write(repo.join("conf/passwd"), "[users]\nalice = secret\n").unwrap();
    svnserve(repo)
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
    if !common::have(&["svn", "svnadmin", "svnserve"]) {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(dir.path()).unwrap();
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
    let ctx = Arc::new(SvnContext::new(settings.clone()));
    let checkout = |dest: &str, ctx: &Arc<SvnContext>| {
        WorkingCopy::checkout(&url, None, &base.join(dest), Depth::Infinity, ctx.clone(), &cancel)
    };

    // Interactive: svn's own prompts reach the handler over plain pipes.
    let user = Arc::new(User::default());
    ctx.set_prompt_handler(Some(user.clone()));
    let wc = checkout("wc", &ctx).unwrap();
    let prompts = user.0.lock().clone();
    // svn names its realm; on Windows svn runs non-interactive and the login dialog asks (for
    // the repository's URL) instead.
    let realm = |realm: &str| if cfg!(windows) { realm.starts_with("svn://") } else { realm.ends_with("Test") };
    assert!(prompts.iter().any(|p| matches!(p, Prompt::Username { realm: r } if realm(r))), "{prompts:?}");
    assert!(
        prompts.iter().any(|p| matches!(p, Prompt::Password { username, .. } if username == "alice")),
        "{prompts:?}"
    );
    assert_eq!(wc.repository().root_url, url);
    assert!(Arc::ptr_eq(wc.context(), &ctx));

    // Another project's context: its own handler, its own mode, its own svn.
    let other = Arc::new(SvnContext::new(Settings { interactive: false, ..settings.clone() }));
    let err = checkout("other", &other).unwrap_err();
    assert!(ide_svn::is_login_required(&err), "{err:?}");
    let asked = user.0.lock().len();
    ctx.set_prompt_handler(Some(Arc::new(Nobody)));
    assert_eq!(user.0.lock().len(), asked, "the other project's command asked nobody here");
    let missing = Arc::new(SvnContext::new(Settings { executable: Some(base.join("no-svn")), ..settings.clone() }));
    let err = WorkingCopy::discover(wc.root(), missing).expect_err("svn is missing");
    assert_eq!(err.kind, ErrorKind::NotFound);
    assert!(err.data.is_some(), "a missing tool, not a missing path: {err:?}");
    assert!(WorkingCopy::discover(wc.root(), ctx.clone()).unwrap().is_some(), "this project's svn still runs");

    // A cancelled prompt cancels the command.
    let err = checkout("cancelled", &ctx).unwrap_err();
    assert_eq!(err.kind, ErrorKind::Cancelled);

    // Non-interactive: the login failure is reported, and a retry with credentials succeeds.
    let wc2 = ide_svn::with_credentials("alice", "secret", || checkout("other", &other)).unwrap();
    assert_eq!(wc2.repository().uuid, wc.repository().uuid);
    let err = ide_svn::with_credentials("alice", "nope", || wc2.update(&[], None, &cancel)).unwrap_err();
    assert!(ide_svn::is_login_required(&err), "{err:?}");
    // Non-interactive with a prompt handler: the login dialog is asked once and the command retried.
    let login = Arc::new(User::default());
    other.set_prompt_handler(Some(login.clone()));
    let wc3 = checkout("wc3", &other).unwrap();
    assert_eq!(wc3.repository().uuid, wc.repository().uuid);
    let asked = login.0.lock().clone();
    assert!(matches!(asked.as_slice(), [Prompt::Username { .. }, Prompt::Password { .. }]), "{asked:?}");
    other.set_prompt_handler(None);
    // Settings changed later apply to the working copies already found.
    other.set_settings(Settings { executable: Some(base.join("no-svn")), ..settings });
    assert!(wc2.update(&[], None, &cancel).unwrap_err().data.is_some(), "the new svn path is used");

    // Unreachable server.
    let err = WorkingCopy::checkout("svn://127.0.0.1:1/x", None, &base.join("none"), Depth::Infinity, ctx, &cancel)
        .unwrap_err();
    assert!(err.message.starts_with("Subversion server is unreachable"), "{err:?}");
}

/// A question no prompt handler knows fails the command with its text instead of
/// waiting for the timeout.
#[cfg(unix)]
#[test]
fn an_unknown_prompt_fails_the_command() {
    use std::os::unix::fs::PermissionsExt;
    use std::time::{Duration, Instant};
    let dir = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(dir.path()).unwrap();
    // A stand-in for svn that asks what a keyring would.
    let fake = base.join("svn");
    std::fs::write(
        &fake,
        "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 1.14.0; exit 0; fi\nprintf \"Password for 'login' GNOME keyring: \" >&2\nsleep 60\n",
    )
    .unwrap();
    std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
    std::fs::create_dir(base.join(".svn")).unwrap();
    let ctx = Arc::new(SvnContext::new(Settings { executable: Some(fake), ..Settings::default() }));
    ctx.set_prompt_handler(Some(Arc::new(Nobody)));
    let started = Instant::now();
    let err = WorkingCopy::discover(&base, ctx).unwrap_err();
    assert!(err.message.contains("GNOME keyring"), "{err:?}");
    assert!(started.elapsed() < Duration::from_secs(30));
}

/// Cancels every prompt, counting them.
#[derive(Default)]
struct Counting(std::sync::atomic::AtomicUsize);

impl PromptHandler for Counting {
    fn answer(&self, _: &Prompt) -> Option<String> {
        self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        None
    }
}

/// After the user cancels a login, the next command the user starts asks again: opening the
/// branch list (review of #7266: it was taken for a background read and refused at once) and a
/// commit, which has no cancellation token. Refreshes never read a working copy's lines.
#[test]
fn a_cancelled_login_is_asked_again_by_the_next_command() {
    if !common::have(&["svn", "svnadmin", "svnserve"]) {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(dir.path()).unwrap();
    let config = base.join("config");
    std::fs::create_dir(&config).unwrap();
    std::fs::write(config.join("config"), "[auth]\npassword-stores =\n").unwrap();
    std::fs::write(config.join("servers"), "[global]\nstore-passwords = no\nstore-auth-creds = no\n").unwrap();
    let repo = base.join("repo");
    assert!(Command::new("svnadmin").arg("create").arg(&repo).status().unwrap().success());
    let local = common::file_url(&repo);
    let layout = Command::new("svn")
        .args(["mkdir", "-q", "-m", "layout", &format!("{local}/trunk"), &format!("{local}/branches")])
        .status()
        .unwrap();
    assert!(layout.success());
    let (_server, url) = serve(&repo);
    let ctx =
        Arc::new(SvnContext::new(Settings { config_dir: Some(config), interactive: false, ..Settings::default() }));
    let cancel = CancellationToken::new();
    let wc = ide_svn::with_credentials("alice", "secret", || {
        WorkingCopy::checkout(&format!("{url}/trunk"), None, &base.join("wc"), Depth::Infinity, ctx.clone(), &cancel)
    })
    .unwrap();
    let asked = Arc::new(Counting::default());
    ctx.set_prompt_handler(Some(asked.clone()));
    let count = || asked.0.load(std::sync::atomic::Ordering::SeqCst);
    use ide_vcs::Backend;
    assert!(wc.log(&ide_vcs::LogQuery { limit: 1, ..Default::default() }, &cancel).is_err());
    let after_first = count();
    assert!(after_first >= 1, "the user's own command asks");
    assert!(wc.branches().is_err(), "the branch list needs the server");
    assert!(count() > after_first, "opening the branch list asks again");
    let after_first = count();
    assert!(wc.log(&ide_vcs::LogQuery { limit: 1, ..Default::default() }, &cancel).is_err());
    assert!(count() > after_first, "a command the user starts asks again");
    // A commit passes no cancellation token and is still the user's (review of #7266).
    let before_commit = count();
    let fresh = base.join("wc/fresh.txt");
    std::fs::write(&fresh, "f\n").unwrap();
    let options = ide_vcs::CommitOptions { stage: vec![fresh.into()], ..Default::default() };
    assert!(wc.commit("fresh", &options, &|_: &Path| Ok(encoding_rs::UTF_8.into())).is_err());
    assert!(count() > before_commit, "a commit asks");
}
