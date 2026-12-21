//! Follows IntelliJ svn4idea's SvnNativeClientAuthTest, SvnProtocolsTest,
//! commandLine/UsernamePasswordCallbackTest, commandLine/ServerUnavailableCallbackTest,
//! SvnCommandLineStabilityTest and ParseVersionTest.
//!
//! IntelliJ runs these against an Apache server with `mod_dav_svn`, which is not
//! available here. What each one checks is reached another way: logins against a
//! throwaway `svnserve` with a password database (svn's prompts are the same for
//! `svn://` and `http://`); HTTP Basic authentication and the errors of an unreachable
//! server against small stand-in HTTP servers in this file; certificates and logins
//! together against a self-signed HTTPS stand-in (Python, skipped without it);
//! `svn+ssh://` through a stand-in `SVN_SSH` running `svnserve -t`; version output
//! through stand-in `svn` scripts.

use crate::common::*;
use ide_core::CancellationToken;
use ide_core::error::ErrorKind;
use ide_svn::{Depth, Prompt, PromptHandler, Settings, SvnContext, WorkingCopy};
use ide_vcs::Backend;
use parking_lot::Mutex;
use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};

struct Server(Child);

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn free_port() -> u16 {
    TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port()
}

fn wait_for(port: u16, what: &str) {
    let started = Instant::now();
    while TcpStream::connect(("127.0.0.1", port)).is_err() {
        assert!(started.elapsed() < Duration::from_secs(10), "{what} did not start");
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// `svnserve` on a free port for `repo`: open to anyone, or (`login`) to `alice` with
/// password `secret` only. With threads, not a process per connection: on macOS a forked
/// svnserve can crash opening the repository's SQLite cache, which the client sees as
/// "Network connection closed unexpectedly".
fn serve(repo: &Path, login: bool) -> (Server, String) {
    let conf = if login {
        std::fs::write(repo.join("conf/passwd"), "[users]\nalice = secret\n").unwrap();
        "[general]\nanon-access = none\nauth-access = write\npassword-db = passwd\nrealm = Test\n"
    } else {
        "[general]\nanon-access = write\n"
    };
    std::fs::write(repo.join("conf/svnserve.conf"), conf).unwrap();
    let port = free_port();
    let child = Command::new("svnserve")
        .args(SVNSERVE_THREADS)
        .args(["-d", "--foreground", "--listen-host", "127.0.0.1", "--listen-port", &port.to_string(), "-r"])
        .arg(repo)
        .spawn()
        .unwrap();
    let server = Server(child);
    wait_for(port, "svnserve");
    (server, format!("svn://127.0.0.1:{port}"))
}

/// A configuration folder of its own. `keep` lets svn keep logins (in plain text where
/// the svn build can; never in a keychain), else svn keeps none.
fn config(base: &Path, name: &str, keep: bool) -> PathBuf {
    let dir = base.join(name);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("config"), "[auth]\npassword-stores =\n").unwrap();
    let servers = if keep {
        "[global]\nstore-plaintext-passwords = yes\n"
    } else {
        "[global]\nstore-passwords = no\nstore-auth-creds = no\n"
    };
    std::fs::write(dir.join("servers"), servers).unwrap();
    dir
}

fn context(config: PathBuf, interactive: bool, user: &Arc<User>) -> Arc<SvnContext> {
    let ctx = Arc::new(SvnContext::new(Settings { config_dir: Some(config), interactive, ..Settings::default() }));
    ctx.set_prompt_handler(Some(user.clone()));
    ctx
}

/// The user at svn's prompts (or the login dialog): signs in as `alice`. Each login
/// attempt takes the next entry of `plan`: `Some(password)` types that password, `None`
/// cancels; with the plan used up, the right password. svn's first guess is the user name
/// of the computer: its password is left empty, so svn asks for the user name.
struct User {
    plan: Mutex<VecDeque<Option<&'static str>>>,
    /// The answer to a server certificate question (`None` cancels).
    certificate: Mutex<Option<&'static str>>,
    asked: Mutex<Vec<Prompt>>,
}

impl User {
    fn new(plan: &[Option<&'static str>]) -> Arc<Self> {
        Arc::new(Self {
            plan: Mutex::new(plan.iter().copied().collect()),
            certificate: Mutex::new(None),
            asked: Mutex::default(),
        })
    }

    fn then(&self, plan: &[Option<&'static str>]) {
        self.plan.lock().extend(plan.iter().copied());
    }

    /// Password prompts for `alice` so far: one per login attempt.
    fn logins(&self) -> usize {
        self.asked
            .lock()
            .iter()
            .filter(|p| matches!(p, Prompt::Password { username, .. } if username == "alice"))
            .count()
    }

    fn usernames(&self) -> usize {
        self.asked.lock().iter().filter(|p| matches!(p, Prompt::Username { .. })).count()
    }

    fn certificates(&self) -> usize {
        self.asked.lock().iter().filter(|p| matches!(p, Prompt::ServerCertificate { .. })).count()
    }
}

impl PromptHandler for User {
    fn answer(&self, prompt: &Prompt) -> Option<String> {
        self.asked.lock().push(prompt.clone());
        match prompt {
            Prompt::Username { .. } => {
                let mut plan = self.plan.lock();
                if plan.front() == Some(&None) {
                    plan.pop_front();
                    return None;
                }
                Some("alice".into())
            }
            Prompt::Password { username, .. } if username == "alice" => match self.plan.lock().pop_front() {
                Some(Some(password)) => Some(password.into()),
                Some(None) => None,
                None => Some("secret".into()),
            },
            Prompt::Password { .. } => Some(String::new()),
            Prompt::ServerCertificate { .. } => self.certificate.lock().map(str::to_owned),
            _ => None,
        }
    }
}

/// A file committed by another client over `file://`, for an update to bring.
fn commit_elsewhere(repo: &Repo, name: &str) {
    let wc = repo.base.join(format!("elsewhere-{name}"));
    if !wc.exists() {
        repo.svn(&repo.base, &["checkout", "-q", &format!("{}/trunk", repo.url), wc.to_str().unwrap()]);
    }
    repo.svn(&wc, &["update", "-q"]);
    std::fs::write(wc.join(name), format!("{name}\n")).unwrap();
    repo.svn(&wc, &["add", "-q", name]);
    repo.svn(&wc, &["commit", "-q", "-m", &format!("add {name} elsewhere")]);
}

/// Adds `name` in the IDE and commits it; the new revision.
fn commit_new_file(wc: &WorkingCopy, name: &str) -> String {
    let path = write(wc, name, "text\n");
    wc.files_added(std::slice::from_ref(&path)).unwrap();
    commit(wc, &[path], &format!("add {name}"))
}

fn locked(wc: &WorkingCopy) -> bool {
    let out = Command::new("svn")
        .arg("status")
        .arg("--config-dir")
        .arg(config_dir())
        .current_dir(wc.root())
        .env_remove("LC_ALL")
        .env("LC_MESSAGES", "C")
        .output()
        .unwrap();
    String::from_utf8_lossy(&out.stdout).lines().any(|l| l.as_bytes().get(2) == Some(&b'L'))
}

/// testTmpHttpUpdate, testTmpHttpCommit: a login svn does not keep is asked again by every
/// command that contacts the server, and each of those updates and commits goes through.
#[test]
#[cfg_attr(windows, ignore = "svn's own prompts: interactive mode is not available on Windows")]
fn a_login_svn_does_not_keep_is_asked_by_every_command() {
    if !have(&["svnserve"]) {
        return;
    }
    let Some(repo) = repo() else { return };
    let (_server, url) = serve(&repo.base.join("repo"), true);
    let cancel = CancellationToken::new();
    let user = User::new(&[]);
    let ctx = context(config(&repo.base, "config", false), true, &user);
    let wc = WorkingCopy::checkout(&format!("{url}/trunk"), None, &repo.base.join("wc"), Depth::Infinity, ctx, &cancel)
        .unwrap();
    assert_eq!(user.logins(), 1, "{:?}", user.asked.lock());

    commit_elsewhere(&repo, "theirs.txt");
    wc.update(&[], None, &cancel).unwrap();
    assert!(wc.root().join("theirs.txt").exists());
    assert_eq!((user.logins(), user.usernames()), (2, 2), "asked again, user name too");
    wc.update(&[], None, &cancel).unwrap();
    assert_eq!(user.logins(), 3);

    let before = user.logins();
    assert_eq!(commit_new_file(&wc, "first.txt"), "3");
    assert!(user.logins() > before, "the commit signs in");
    let before = user.logins();
    assert_eq!(commit_new_file(&wc, "second.txt"), "4");
    assert!(user.logins() > before, "and the next commit signs in again");
    assert!(wc.status().unwrap().is_empty());
}

/// Whether this svn build can keep a password in plain text (Linux builds can; Homebrew's
/// leaves that to the keychain, which the tests never touch).
fn keeps_plain_text_passwords() -> bool {
    let out = Command::new("svn").arg("--version").env("LC_ALL", "C").output().unwrap();
    String::from_utf8_lossy(&out.stdout).contains("Plaintext cache")
}

/// testPermanentHttpUpdate, testPermanentHttpCommit: a login svn keeps is not asked again:
/// the user name never, the password neither where the svn build keeps passwords.
#[test]
#[cfg_attr(windows, ignore = "svn's own prompts: interactive mode is not available on Windows")]
fn a_login_svn_keeps_is_not_asked_again() {
    if !have(&["svnserve"]) {
        return;
    }
    let Some(repo) = repo() else { return };
    let (_server, url) = serve(&repo.base.join("repo"), true);
    let cancel = CancellationToken::new();
    let user = User::new(&[]);
    let ctx = context(config(&repo.base, "config", true), true, &user);
    let wc = WorkingCopy::checkout(&format!("{url}/trunk"), None, &repo.base.join("wc"), Depth::Infinity, ctx, &cancel)
        .unwrap();
    assert_eq!((user.logins(), user.usernames()), (1, 1), "{:?}", user.asked.lock());

    commit_elsewhere(&repo, "theirs.txt");
    wc.update(&[], None, &cancel).unwrap();
    wc.update(&[], None, &cancel).unwrap();
    assert!(wc.root().join("theirs.txt").exists());
    assert_eq!(commit_new_file(&wc, "first.txt"), "3");
    assert_eq!(commit_new_file(&wc, "second.txt"), "4");
    assert_eq!(user.usernames(), 1, "the user name is kept: {:?}", user.asked.lock());
    if keeps_plain_text_passwords() {
        assert_eq!(user.logins(), 1, "the password is kept too: {:?}", user.asked.lock());
    }
}

/// testFailedThenSuccessTmpHttpUpdate: a wrong password is asked again and the right one
/// lets the update through. In non-interactive mode the login dialog's wrong password fails
/// the command; the next command asks again and goes through.
#[test]
#[cfg_attr(windows, ignore = "svn's own prompts: interactive mode is not available on Windows")]
fn a_wrong_password_then_the_right_one() {
    if !have(&["svnserve"]) {
        return;
    }
    let Some(repo) = repo() else { return };
    let (_server, url) = serve(&repo.base.join("repo"), true);
    let cancel = CancellationToken::new();
    let user = User::new(&[]);
    let ctx = context(config(&repo.base, "config", false), true, &user);
    let wc = WorkingCopy::checkout(&format!("{url}/trunk"), None, &repo.base.join("wc"), Depth::Infinity, ctx, &cancel)
        .unwrap();

    // Interactive: svn asks again in the same command.
    commit_elsewhere(&repo, "one.txt");
    user.then(&[Some("wrong")]);
    let before = user.logins();
    wc.update(&[], None, &cancel).unwrap();
    assert_eq!(user.logins(), before + 2, "{:?}", user.asked.lock());
    assert!(wc.root().join("one.txt").exists());
    wc.update(&[], None, &cancel).unwrap();

    // Non-interactive: one login dialog per failed command.
    let dialog = User::new(&[Some("wrong")]);
    let other = context(config(&repo.base, "other-config", false), false, &dialog);
    let wc2 = WorkingCopy::discover(wc.root(), other).unwrap().unwrap();
    commit_elsewhere(&repo, "two.txt");
    let err = wc2.update(&[], None, &cancel).unwrap_err();
    assert!(ide_svn::is_login_required(&err), "{err:?}");
    assert!(err.message.contains("Password incorrect"), "{err:?}");
    assert_eq!((dialog.usernames(), dialog.logins()), (1, 1), "{:?}", dialog.asked.lock());
    assert!(!wc.root().join("two.txt").exists());
    assert!(!locked(&wc));
    wc2.update(&[], None, &cancel).unwrap();
    assert_eq!((dialog.usernames(), dialog.logins()), (2, 2));
    assert!(wc.root().join("two.txt").exists());
}

/// testCanceledThenFailedThenSuccessTmpHttpUpdate: a cancelled login cancels the update
/// (and leaves no lock); then a wrong password, then the right one, and it goes through.
#[test]
#[cfg_attr(windows, ignore = "svn's own prompts: interactive mode is not available on Windows")]
fn a_cancelled_login_then_a_wrong_one_then_the_right_one() {
    if !have(&["svnserve"]) {
        return;
    }
    let Some(repo) = repo() else { return };
    let (_server, url) = serve(&repo.base.join("repo"), true);
    let cancel = CancellationToken::new();
    let user = User::new(&[]);
    let ctx = context(config(&repo.base, "config", false), true, &user);
    let wc = WorkingCopy::checkout(&format!("{url}/trunk"), None, &repo.base.join("wc"), Depth::Infinity, ctx, &cancel)
        .unwrap();
    commit_elsewhere(&repo, "theirs.txt");

    user.then(&[None]);
    let err = wc.update(&[], None, &cancel).unwrap_err();
    assert_eq!(err.kind, ErrorKind::Cancelled, "{err:?}");
    assert!(!wc.root().join("theirs.txt").exists());
    assert!(!locked(&wc), "a cancelled login leaves no lock");

    user.then(&[Some("wrong")]);
    wc.update(&[], None, &cancel).unwrap();
    assert!(wc.root().join("theirs.txt").exists());
    assert!(user.plan.lock().is_empty());
    wc.update(&[], None, &cancel).unwrap();
}

/// What an HTTP stand-in answers.
#[derive(Clone, Copy)]
enum Answer {
    /// `401` with a Basic challenge for realm `Test`, to every request.
    Login,
    /// Reads the request and closes the connection.
    Close,
    /// Closes the connection with the request unread: the system resets it.
    Reset,
    /// A reply that is no HTTP.
    Garbage,
}

/// An HTTP server on a free port answering `answer`; its URL and the `Authorization`
/// header of every request (empty when there was none).
fn http_server(answer: Answer) -> (String, Arc<Mutex<Vec<String>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let sent = Arc::new(Mutex::new(Vec::new()));
    let log = sent.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let log = log.clone();
            std::thread::spawn(move || answer_http(stream, answer, &log));
        }
    });
    (url, sent)
}

fn answer_http(mut stream: TcpStream, answer: Answer, log: &Mutex<Vec<String>>) {
    if let Answer::Reset = answer {
        let _ = stream.peek(&mut [0u8; 1]);
        return;
    }
    let mut reader = BufReader::new(stream.try_clone().unwrap());
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).unwrap_or(0) == 0 {
            return;
        }
        let (mut authorization, mut length) = (String::new(), 0);
        loop {
            line.clear();
            if reader.read_line(&mut line).unwrap_or(0) == 0 {
                return;
            }
            let Some((name, value)) = line.trim_end().split_once(':') else { break };
            if name.eq_ignore_ascii_case("authorization") {
                authorization = value.trim().to_owned();
            } else if name.eq_ignore_ascii_case("content-length") {
                length = value.trim().parse().unwrap_or(0);
            }
        }
        let _ = reader.read_exact(&mut vec![0; length]);
        match answer {
            Answer::Close | Answer::Reset => return,
            Answer::Garbage => {
                let _ = stream.write_all(b"nothing to see\r\n\r\n");
                return;
            }
            Answer::Login => {}
        }
        log.lock().push(authorization);
        let reply = "HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm=\"Test\"\r\nContent-Length: 0\r\n\r\n";
        if stream.write_all(reply.as_bytes()).is_err() {
            return;
        }
    }
}

/// `alice:secret` and `alice:wrong` as HTTP Basic credentials.
const ALICE_SECRET: &str = "Basic YWxpY2U6c2VjcmV0";
const ALICE_WRONG: &str = "Basic YWxpY2U6d3Jvbmc=";

/// The HTTP part of SvnNativeClientAuthTest's *Http* tests, and UsernamePasswordCallbackTest
/// (svn 1.9+ "Authentication failed" over HTTP): a server asking for Basic authentication
/// brings svn's login prompts with the server's realm, and what the user types reaches the
/// server. A rejected login is asked again until the user cancels. In non-interactive mode
/// the failure is a login failure (not an unreachable server), and the login dialog's answer
/// is sent once.
#[test]
#[cfg_attr(windows, ignore = "svn's own prompts: interactive mode is not available on Windows")]
fn http_basic_login_reaches_the_server() {
    if !have(&["svn"]) {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(dir.path()).unwrap();
    let (url, sent) = http_server(Answer::Login);
    let cancel = CancellationToken::new();
    let checkout = |ctx: Arc<SvnContext>, name: &str| {
        WorkingCopy::checkout(&format!("{url}/repo"), None, &base.join(name), Depth::Infinity, ctx, &cancel)
            .expect_err("the server turns every login away")
    };

    // Interactive: a wrong password, then the right one (which this server turns away too),
    // until svn has tried as often as it does.
    let user = User::new(&[Some("wrong"), Some("secret")]);
    let err = checkout(context(config(&base, "config", false), true, &user), "wc");
    assert!(ide_svn::is_login_required(&err), "{err:?}");
    let realm = format!("<{url}> Test");
    let asked = user.asked.lock().clone();
    assert!(asked.iter().any(|p| matches!(p, Prompt::Username { realm: r } if *r == realm)), "{asked:?}");
    assert!(asked.iter().all(|p| matches!(p, Prompt::Username { .. } | Prompt::Password { .. })), "{asked:?}");
    let got = sent.lock().clone();
    assert!(got.contains(&ALICE_WRONG.to_owned()) && got.contains(&ALICE_SECRET.to_owned()), "{got:?}");
    // Cancelled at the login prompt: the command is cancelled.
    let user = User::new(&[None]);
    let err = checkout(context(config(&base, "config", false), true, &user), "cancelled");
    assert_eq!(err.kind, ErrorKind::Cancelled, "{err:?}");

    // Non-interactive, no login dialog: svn's own words.
    let nobody = Arc::new(SvnContext::new(Settings {
        config_dir: Some(config(&base, "config", false)),
        interactive: false,
        ..Settings::default()
    }));
    let err = checkout(nobody, "wc2");
    assert!(ide_svn::is_login_required(&err), "{err:?}");
    assert!(err.message.contains(&format!("Unable to connect to a repository at URL '{url}/repo'")), "{err:?}");
    assert!(err.message.contains("Authentication failed"), "{err:?}");

    // Non-interactive with the login dialog: asked once, sent once, still turned away.
    sent.lock().clear();
    let dialog = User::new(&[]);
    let err = checkout(context(config(&base, "config", false), false, &dialog), "wc3");
    assert!(ide_svn::is_login_required(&err), "{err:?}");
    assert_eq!((dialog.usernames(), dialog.logins()), (1, 1), "{:?}", dialog.asked.lock());
    let Some(Prompt::Username { realm }) = dialog.asked.lock().first().cloned() else { panic!() };
    assert!(realm.contains(&url), "the dialog names the server: {realm}");
    assert!(sent.lock().contains(&ALICE_SECRET.to_owned()), "{:?}", sent.lock());
}

/// A self-signed HTTPS server asking for Basic authentication (Python's `http.server`; it
/// turns every login away): its URL, the file listing each request's `Authorization`, and
/// the server. `None` without `python3` or `openssl` locally; CI must have them (`have`).
fn https_server(base: &Path) -> Option<(String, PathBuf, Server)> {
    if !have(&["openssl", "python3"]) {
        return None;
    }
    let made = Command::new("openssl")
        .args(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost", "-keyout"])
        .arg(base.join("key.pem"))
        .arg("-out")
        .arg(base.join("cert.pem"))
        .output()
        .unwrap();
    assert!(made.status.success(), "{}", String::from_utf8_lossy(&made.stderr));
    let script = r#"
import http.server, ssl, sys
cert, key, log = sys.argv[1:4]
class Refuse(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def refuse(self):
        with open(log, "a") as f:
            f.write((self.headers.get("Authorization") or "") + "\n")
        self.rfile.read(int(self.headers.get("Content-Length") or 0))
        self.send_response(401)
        self.send_header("WWW-Authenticate", 'Basic realm="Test"')
        self.send_header("Content-Length", "0")
        self.end_headers()
    do_OPTIONS = do_PROPFIND = do_GET = do_REPORT = do_POST = refuse
    def log_message(self, *args):
        pass
server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Refuse)
tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
tls.load_cert_chain(cert, key)
server.socket = tls.wrap_socket(server.socket, server_side=True)
print(server.server_address[1], flush=True)
server.serve_forever()
"#;
    let log = base.join("authorization.txt");
    let mut child = Command::new("python3")
        .arg("-I")
        .arg("-c")
        .arg(script)
        .arg(base.join("cert.pem"))
        .arg(base.join("key.pem"))
        .arg(&log)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut line = String::new();
    BufReader::new(child.stdout.take().unwrap()).read_line(&mut line).unwrap();
    let server = Server(child);
    let port: u16 = line.trim().parse().expect("the server's port");
    wait_for(port, "the HTTPS server");
    Some((format!("https://127.0.0.1:{port}"), log, server))
}

/// SvnNativeClientAuthTest's *SSL* tests (testCertificateRejectedThenCredentialsFailedThen…,
/// testFailedThenSuccessTmpSSLUpdate, testCanceledThenFailedThenSuccessTmpSSLUpdate,
/// testTmpSSL*, testPermanentSSL*, test2PermanentSSLCommit, testMixedSSLCommit): a rejected
/// certificate stops the command before any login; once it is accepted, the login is asked in
/// the same command and the typed passwords reach the server; a certificate accepted for now
/// is asked again by the next command, one accepted for good is not (the login still is: it
/// was not kept).
#[test]
#[cfg_attr(windows, ignore = "svn's own prompts: interactive mode is not available on Windows")]
fn https_certificate_then_login() {
    if !have(&["svn"]) {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(dir.path()).unwrap();
    let Some((url, log, _server)) = https_server(&base) else { return };
    // Logins are not kept; certificates accepted for good are (the configuration's default).
    let config = base.join("config");
    std::fs::create_dir(&config).unwrap();
    std::fs::write(config.join("config"), "[auth]\npassword-stores =\n").unwrap();
    std::fs::write(config.join("servers"), "[global]\nstore-passwords = no\n").unwrap();
    let cancel = CancellationToken::new();
    let checkout = |certificate: Option<&'static str>, plan: &[Option<&'static str>], name: &str| {
        let user = User::new(plan);
        *user.certificate.lock() = certificate;
        let ctx = context(config.clone(), true, &user);
        let err = WorkingCopy::checkout(&format!("{url}/repo"), None, &base.join(name), Depth::Infinity, ctx, &cancel)
            .expect_err("the server turns every login away");
        (err, user)
    };

    // Rejected certificate: no login asked, nothing sent.
    let (err, user) = checkout(Some("R"), &[], "rejected");
    assert!(err.message.contains("certificate"), "{err:?}");
    assert_eq!((user.certificates(), user.logins()), (1, 0), "{:?}", user.asked.lock());
    assert!(!log.exists() || std::fs::read_to_string(&log).unwrap().trim().is_empty());

    // Accepted for now: a wrong password, then the right one (turned away too), until svn
    // has tried as often as it does.
    let (err, user) = checkout(Some("t"), &[Some("wrong"), Some("secret")], "temporary");
    assert!(ide_svn::is_login_required(&err), "{err:?}");
    assert_eq!(user.certificates(), 1);
    let realm = format!("<{url}> Test");
    assert!(
        user.asked.lock().iter().any(|p| matches!(p, Prompt::Password { realm: r, .. } if *r == realm)),
        "{:?}",
        user.asked.lock()
    );
    let sent = std::fs::read_to_string(&log).unwrap();
    assert!(sent.lines().any(|l| l == ALICE_WRONG) && sent.lines().any(|l| l == ALICE_SECRET), "{sent}");

    // Cancelled at the certificate, or at the login after it.
    let (err, user) = checkout(None, &[], "cancelled");
    assert_eq!(err.kind, ErrorKind::Cancelled, "{err:?}");
    assert_eq!((user.certificates(), user.logins()), (1, 0));
    let (err, user) = checkout(Some("t"), &[None], "cancelled-login");
    assert_eq!(err.kind, ErrorKind::Cancelled, "{err:?}");
    assert_eq!(user.certificates(), 1);

    // The next command asks about the certificate again; accepted for good, it does not.
    let (_, user) = checkout(Some("p"), &[None], "permanent");
    assert_eq!(user.certificates(), 1, "accepted for now only lasts one command");
    let (err, user) = checkout(None, &[Some("wrong"), None], "again");
    assert_eq!(err.kind, ErrorKind::Cancelled, "{err:?}");
    assert_eq!(user.certificates(), 0, "{:?}", user.asked.lock());
    assert!(user.logins() >= 1, "the login is asked: it was not kept");
}

/// ServerUnavailableCallbackTest: a server that cannot be reached (connection refused,
/// closed, reset, a reply that is no HTTP, an unknown host), over `http://` and `svn://`,
/// is reported as unreachable with svn's reason, and a rejected login is not.
#[test]
fn unreachable_servers_and_rejected_logins_are_told_apart() {
    if !have(&["svn"]) {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(dir.path()).unwrap();
    let ctx = Arc::new(SvnContext::new(Settings {
        config_dir: Some(config(&base, "config", false)),
        interactive: false,
        ..Settings::default()
    }));
    let cancel = CancellationToken::new();
    let checkout = |url: &str| {
        let dest = base.join(format!("wc{}", free_port()));
        WorkingCopy::checkout(url, None, &dest, Depth::Infinity, ctx.clone(), &cancel).unwrap_err()
    };
    let closed = free_port();
    // The reason as svn passes it on, in any of the system's words (Windows: Winsock's;
    // a name lookup: APR's E670xxx from getaddrinfo, E731001 on Windows).
    let refused: &[&str] = &["Connection refused", "actively refused"];
    let cases: [(String, &[&str]); 7] = [
        (format!("http://127.0.0.1:{closed}/repo"), &["unexpectedly closed", "refused"]),
        (format!("svn://127.0.0.1:{closed}/repo"), refused),
        (format!("{}/repo", http_server(Answer::Close).0), &["unexpectedly closed"]),
        (format!("{}/repo", http_server(Answer::Reset).0), &["reset by peer", "forcibly closed"]),
        (format!("{}/repo", http_server(Answer::Garbage).0), &["improper HTTP response"]),
        ("http://nonexistent.invalid/repo".to_owned(), &["E670", "E731001"]),
        ("svn://nonexistent.invalid/repo".to_owned(), &["Unknown hostname"]),
    ];
    for (url, reasons) in cases {
        let err = checkout(&url);
        assert_eq!(err.kind, ErrorKind::Unavailable, "{url}: {err:?}");
        assert!(err.message.starts_with("Subversion server is unreachable"), "{url}: {err:?}");
        assert!(err.message.contains(&format!("Unable to connect to a repository at URL '{url}'")), "{err:?}");
        assert!(reasons.iter().any(|r| err.message.contains(r)), "{url} {reasons:?}: {err:?}");
        assert!(!ide_svn::is_login_required(&err), "{url}: {err:?}");
    }
    let err = checkout(&format!("{}/repo", http_server(Answer::Login).0));
    assert!(ide_svn::is_login_required(&err), "{err:?}");
    assert!(!err.message.contains("unreachable"), "{err:?}");
}

/// SvnCommandLineStabilityTest.no_error_on_many_info_calls: many `svn info` runs in a row
/// all answer.
#[test]
fn many_info_calls_in_a_row() {
    let Some(repo) = repo() else { return };
    let wc = repo.checkout("wc");
    for _ in 0..200 {
        wc.refresh().unwrap();
        assert_eq!(wc.repository().root_url, repo.url);
    }
}

/// ParseVersionTest: `svn --version --quiet` as svn builds print it, from stand-in svn
/// scripts: the major and minor version are read, whatever follows them.
#[cfg(unix)]
#[test]
fn version_output_of_svn_builds() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(dir.path()).unwrap();
    // Each stand-in at a path of its own: versions are cached per executable.
    let version = |name: &str, output: &str| {
        let exe = base.join(name);
        std::fs::write(&exe, format!("#!/bin/sh\ncat <<'EOF'\n{output}\nEOF\n")).unwrap();
        std::fs::set_permissions(&exe, std::fs::Permissions::from_mode(0o755)).unwrap();
        SvnContext::new(Settings { executable: Some(exe), ..Settings::default() }).version()
    };
    assert_eq!(version("plain", "1.8.0").unwrap(), (1, 8));
    assert_eq!(version("current", "1.14.5").unwrap(), (1, 14));
    assert_eq!(version("slik", "1.7.8-SlikSvn-1.7.8-WIN32").unwrap(), (1, 7));
    assert_eq!(version("slik64", "1.14.5-SlikSvn-1.14.5-X64").unwrap(), (1, 14));
    assert_eq!(version("dev", "1.15.0-dev").unwrap(), (1, 15));
    assert_eq!(version("two-lines", "10.2.15fdsjkf\n8.10.3").unwrap(), (10, 2));
    let err = version("garbage", "svn, what version?").unwrap_err();
    assert!(err.message.contains("unexpected `svn --version` output"), "{err:?}");
    assert!(version("empty", "").is_err());
    assert!(ide_svn::MIN_VERSION <= (1, 8) && ide_svn::MIN_VERSION > (1, 7));
}

/// SvnProtocolsTest (testCheckout, testHistory, testBrowseRepository, and the commented-out
/// testUpdateAndCommit) over the protocols available here: `file://`, `svn://` and
/// `svn+ssh://` (a stand-in ssh running `svnserve -t`). Each one checks out, lists the
/// repository's lines, shows the history, commits, and updates with the others' commits.
#[cfg(unix)]
#[test]
fn checkout_list_history_commit_and_update_over_each_protocol() {
    use ide_vcs::LogQuery;
    use std::os::unix::fs::PermissionsExt;
    if !have(&["svnserve"]) {
        return;
    }
    let Some(repo) = repo() else { return };
    let repo_dir = repo.base.join("repo");
    repo.svn(
        &repo.base,
        &["copy", "-q", "-m", "branch", &format!("{}/trunk", repo.url), &format!("{}/branches/side", repo.url)],
    );
    let (_server, svn_url) = serve(&repo_dir, false);
    let ssh = repo.base.join("fake-ssh");
    std::fs::write(&ssh, format!("#!/bin/sh\nexec svnserve -t -r '{}'\n", repo_dir.display())).unwrap();
    std::fs::set_permissions(&ssh, std::fs::Permissions::from_mode(0o755)).unwrap();
    let ctx = |env: Vec<(String, String)>| {
        Arc::new(SvnContext::new(Settings { config_dir: Some(config_dir().to_path_buf()), env, ..Settings::default() }))
    };
    let protocols = [
        ("file", format!("{}/trunk", repo.url), ctx(Vec::new())),
        ("svn", format!("{svn_url}/trunk"), ctx(Vec::new())),
        ("ssh", "svn+ssh://localhost/trunk".to_owned(), ctx(vec![("SVN_SSH".into(), ssh.display().to_string())])),
    ];
    let cancel = CancellationToken::new();
    let mut copies = Vec::new();
    for (name, url, ctx) in protocols {
        let wc = WorkingCopy::checkout(&url, None, &repo.base.join(name), Depth::Infinity, ctx, &cancel).unwrap();
        assert_eq!(wc.repository().root_url, url.trim_end_matches("/trunk"), "{name}");
        let lines: Vec<String> = wc.lines(&cancel).unwrap().into_iter().map(|b| b.name).collect();
        assert_eq!(lines, ["trunk", "branches/side"], "{name}");
        let history = wc.log(&LogQuery { limit: 10, ..Default::default() }, &cancel).unwrap();
        assert!(history.iter().any(|c| c.id == "1" && c.summary == "init"), "{name}");
        wc.update(&[], None, &cancel).unwrap();
        commit_new_file(&wc, &format!("{name}.txt"));
        copies.push(wc);
    }
    for wc in &copies {
        wc.update(&[], None, &cancel).unwrap();
        for name in ["file", "svn", "ssh"] {
            assert!(wc.root().join(format!("{name}.txt")).exists(), "{} has {name}.txt", wc.root().display());
        }
        let history = log(wc, LogQuery::default());
        assert!(["3", "4", "5"].iter().all(|r| history.contains(&r.to_string())), "{history:?}");
    }
}

/// The login dialog for the password svn asks right after the user name says which server
/// it is for, like the user name's did: svn prints the realm once, above `Username:`.
/// (SvnNativeClientAuthTest's realm argument of `requestClientAuthentication`.)
#[test]
#[cfg_attr(windows, ignore = "svn's own prompts: interactive mode is not available on Windows")]
fn the_password_prompt_after_the_user_name_names_the_server() {
    if !have(&["svnserve"]) {
        return;
    }
    let Some(repo) = repo() else { return };
    let (_server, url) = serve(&repo.base.join("repo"), true);
    let user = User::new(&[]);
    let ctx = context(config(&repo.base, "config", false), true, &user);
    WorkingCopy::checkout(&url, None, &repo.base.join("wc"), Depth::Infinity, ctx, &CancellationToken::new()).unwrap();
    let realm = format!("<{url}> Test");
    let asked = user.asked.lock().clone();
    assert!(asked.iter().any(|p| matches!(p, Prompt::Username { .. })), "{asked:?}");
    for prompt in &asked {
        if let Prompt::Username { realm: r } | Prompt::Password { realm: r, .. } = prompt {
            assert_eq!(r, &realm, "{asked:?}");
        }
    }
}

/// A server that authorizes by path (issue #7433): the repository root cannot be read, the
/// project's lines can. A revision's details, its files, annotations and the branch list read
/// only what the user may.
#[test]
fn reads_of_a_server_that_refuses_the_repository_root() {
    if !have(&["svnserve"]) {
        return;
    }
    let Some(repo) = repo() else { return };
    let setup = repo.checkout("setup");
    write(&setup, "a.txt", "one\n");
    repo.svn(setup.root(), &["add", "-q", "a.txt"]);
    assert_eq!(commit(&setup, &[], "first line"), "2");
    let (trunk, branch) = (format!("{}/trunk", repo.url), format!("{}/branches/b1", repo.url));
    repo.svn(&repo.base, &["copy", "-q", "-m", "branch", &trunk, &branch]);
    let dir = repo.base.join("repo");
    std::fs::write(dir.join("conf/authz"), "[/]\n* =\n[/trunk]\n* = r\n[/branches]\n* = r\n").unwrap();
    std::fs::write(dir.join("conf/svnserve.conf"), "[general]\nanon-access = read\nauthz-db = authz\n").unwrap();
    let (_server, url) = svnserve(&dir);
    let dest = repo.base.join("wc");
    repo.svn(&repo.base, &["checkout", "-q", &format!("{url}/trunk"), dest.to_str().unwrap()]);
    let wc = WorkingCopy::discover(&dest, ctx()).unwrap().expect("a working copy");

    assert_eq!(wc.log_details("2").unwrap().message, "first line");
    let files: Vec<String> = wc.commit_files("2").unwrap().into_iter().map(|f| f.path).collect();
    assert_eq!(files, ["a.txt"]);
    let blame = wc.blame(&dest.join("a.txt"), None, None, utf8()).unwrap();
    assert_eq!((blame[0].commit.as_str(), blame[0].summary.as_str()), ("2", "first line"));
    let lines: Vec<String> = wc.lines(&CancellationToken::new()).unwrap().into_iter().map(|b| b.name).collect();
    assert_eq!(lines, ["trunk", "branches/b1"]);
}

/// Review of #8212, H6: Incoming read by the IDE on its own (`quietly`) asks for no login, in
/// interactive mode or through the login dialog; the error says a login is needed. A Refresh
/// the user asks for still signs in.
#[test]
fn a_quiet_read_asks_for_no_login() {
    if !have(&["svnserve"]) {
        return;
    }
    let Some(repo) = repo() else { return };
    let (_server, url) = serve(&repo.base.join("repo"), true);
    let cancel = CancellationToken::new();
    for interactive in [true, false] {
        if interactive && cfg!(windows) {
            continue;
        }
        let user = User::new(&[]);
        let ctx = context(config(&repo.base, &format!("config-{interactive}"), false), interactive, &user);
        let dest = repo.base.join(format!("wc-{interactive}"));
        let wc = WorkingCopy::checkout(&format!("{url}/trunk"), None, &dest, Depth::Infinity, ctx, &cancel).unwrap();
        let asked = user.asked.lock().len();
        let err = ide_svn::quietly(|| wc.incoming_revisions(&cancel)).unwrap_err();
        assert!(ide_svn::is_login_required(&err), "{err:?}");
        assert_eq!(user.asked.lock().len(), asked, "nothing asked: {:?}", user.asked.lock());
        wc.incoming_revisions(&cancel).unwrap();
        assert!(user.asked.lock().len() > asked, "a Refresh signs in");
    }
}
