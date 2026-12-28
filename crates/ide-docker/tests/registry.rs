//! #14299: testing a Docker registry with a blank username (anonymous access first, then
//! `docker login <registry>` with the user's own configuration and stdin closed) and the
//! explicit username/password path.
#![cfg(unix)]

use ide_core::error::ErrorKind;
use ide_docker::{DockerEndpoint, RegistryAuth};
use serde_json::json;
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

/// Tests in this file change process-wide variables (`DOCKER_CONFIG`, `DOCKER_HOST`,
/// `OPENIDEA_DOCKER`). Every test holds this lock while changing them.
static ENV_LOCK: Mutex<()> = Mutex::new(());

fn lock_env() -> MutexGuard<'static, ()> {
    ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

struct EnvVar {
    key: &'static str,
    old: Option<std::ffi::OsString>,
}

impl EnvVar {
    fn set(key: &'static str, value: impl AsRef<std::ffi::OsStr>) -> Self {
        let old = std::env::var_os(key);
        // SAFETY: every test in this file holds ENV_LOCK while changing variables.
        unsafe { std::env::set_var(key, value) };
        Self { key, old }
    }
}

impl Drop for EnvVar {
    fn drop(&mut self) {
        // SAFETY: every test in this file holds ENV_LOCK while restoring variables.
        unsafe {
            match &self.old {
                Some(old) => std::env::set_var(self.key, old),
                None => std::env::remove_var(self.key),
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Controlled registry server

struct MockRequest {
    path: String,
    headers: Vec<(String, String)>,
}

impl MockRequest {
    fn authorization(&self) -> Option<&str> {
        self.header("authorization")
    }
    fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str())
    }
}

enum ReplyMode {
    Complete,
    /// Sends headers and part of the body, then waits before closing.
    SlowBody {
        send: usize,
        delay: Duration,
    },
    /// Waits before sending anything.
    Delay(Duration),
}

struct Reply {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
    mode: ReplyMode,
}

impl Reply {
    fn new(status: u16) -> Self {
        Self { status, headers: Vec::new(), body: Vec::new(), mode: ReplyMode::Complete }
    }
    fn json(status: u16, body: serde_json::Value) -> Self {
        let mut r = Self::new(status);
        r.headers.push(("Content-Type".into(), "application/json".into()));
        r.body = body.to_string().into_bytes();
        r
    }
    fn text(status: u16, content_type: &str, body: &str) -> Self {
        let mut r = Self::new(status);
        r.headers.push(("Content-Type".into(), content_type.into()));
        r.body = body.as_bytes().to_vec();
        r
    }
    fn header(mut self, name: &str, value: impl Into<String>) -> Self {
        self.headers.push((name.into(), value.into()));
        self
    }
    fn mode(mut self, mode: ReplyMode) -> Self {
        self.mode = mode;
        self
    }
}

type Handler = Arc<dyn Fn(&MockRequest) -> Reply + Send + Sync>;
type RecordedHits = Arc<Mutex<Vec<(String, Option<String>)>>>;

struct MockServer {
    addr: SocketAddr,
    requests: RecordedHits,
    stop: Arc<AtomicBool>,
    handle: Option<std::thread::JoinHandle<()>>,
}

impl MockServer {
    fn start(handler: impl Fn(&MockRequest) -> Reply + Send + Sync + 'static) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let addr = listener.local_addr().unwrap();
        let requests: RecordedHits = Arc::new(Mutex::new(Vec::new()));
        let stop = Arc::new(AtomicBool::new(false));
        let handler: Handler = Arc::new(handler);
        let (requests2, stop2) = (requests.clone(), stop.clone());
        let handle = std::thread::spawn(move || {
            while !stop2.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((stream, _)) => {
                        let handler = handler.clone();
                        let requests = requests2.clone();
                        std::thread::spawn(move || serve_mock(stream, handler, requests));
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(2))
                    }
                    Err(_) => break,
                }
            }
        });
        Self { addr, requests, stop, handle: Some(handle) }
    }

    fn host(&self) -> String {
        self.addr.to_string()
    }

    fn hits(&self) -> Vec<(String, Option<String>)> {
        self.requests.lock().unwrap().clone()
    }
}

impl Drop for MockServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

fn serve_mock(mut stream: TcpStream, handler: Handler, requests: RecordedHits) {
    use std::io::{Read, Write};
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
    let mut buf = Vec::new();
    let mut chunk = [0u8; 1024];
    loop {
        match stream.read(&mut chunk) {
            Ok(0) => return,
            Ok(n) => {
                buf.extend_from_slice(&chunk[..n]);
                if buf.windows(4).any(|w| w == b"\r\n\r\n") {
                    break;
                }
                if buf.len() > 64 * 1024 {
                    return;
                }
            }
            Err(_) => return,
        }
    }
    let text = String::from_utf8_lossy(&buf);
    let mut lines = text.split("\r\n");
    let Some(first) = lines.next() else { return };
    let mut parts = first.split_whitespace();
    let (Some(method), Some(path)) = (parts.next(), parts.next()) else { return };
    if method != "GET" || !path.starts_with('/') {
        return;
    }
    let headers: Vec<(String, String)> = lines
        .take_while(|l| !l.is_empty())
        .filter_map(|line| {
            let (name, value) = line.split_once(':')?;
            Some((name.trim().to_ascii_lowercase(), value.trim().to_owned()))
        })
        .collect();
    let request = MockRequest { path: path.to_owned(), headers };
    let auth = request.authorization().map(str::to_owned);
    requests.lock().unwrap().push((path.to_owned(), auth));
    let reply = handler(&request);
    match reply.mode {
        ReplyMode::Delay(delay) => {
            std::thread::sleep(delay);
            write_reply(&mut stream, &reply, usize::MAX);
        }
        ReplyMode::SlowBody { send, delay } => {
            write_reply(&mut stream, &reply, send);
            let _ = stream.flush();
            std::thread::sleep(delay);
        }
        ReplyMode::Complete => write_reply(&mut stream, &reply, usize::MAX),
    }
    let _ = stream.flush();
}

fn write_reply(stream: &mut TcpStream, reply: &Reply, body_limit: usize) {
    use std::io::Write;
    let reason = match reply.status {
        200 => "OK",
        302 => "Found",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        410 => "Gone",
        500 => "Internal Server Error",
        503 => "Service Unavailable",
        _ => "Status",
    };
    let mut head = format!("HTTP/1.1 {} {reason}\r\n", reply.status);
    for (name, value) in &reply.headers {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    head.push_str(&format!("Content-Length: {}\r\nConnection: close\r\n\r\n", reply.body.len()));
    let _ = stream.write_all(head.as_bytes());
    let body = &reply.body[..body_limit.min(reply.body.len())];
    let _ = stream.write_all(body);
}

// ---------------------------------------------------------------------------
// Fake Docker CLI

#[derive(Clone, Copy, Default)]
enum FakeOutcome<'a> {
    #[default]
    LoginSucceeded,
    /// Prints `secret` to stderr and exits 1, like a failed/rejected login.
    Rejected(&'a str),
}

struct FakeDocker {
    path: PathBuf,
    log: PathBuf,
    _dir: tempfile::TempDir,
}

impl FakeDocker {
    fn new(outcome: FakeOutcome<'_>) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("docker.log");
        let path = dir.path().join("docker");
        let tail = match outcome {
            FakeOutcome::LoginSucceeded => "printf 'Login Succeeded\\n'\nexit 0\n".to_owned(),
            FakeOutcome::Rejected(secret) => {
                format!("printf '%s\\n' '{secret}' >&2\nexit 1\n")
            }
        };
        let script = format!(
            "#!/bin/sh\n\
             {{\n\
               printf 'args:'\n\
               for a in \"$@\"; do printf ' [%s]' \"$a\"; done\n\
               printf '\\nDOCKER_CONFIG=%s\\n' \"${{DOCKER_CONFIG-<unset>}}\"\n\
               printf 'DOCKER_HOST=%s\\n' \"${{DOCKER_HOST-<unset>}}\"\n\
               printf 'DOCKER_CONTEXT=%s\\n' \"${{DOCKER_CONTEXT-<unset>}}\"\n\
             }} >> '{log}'\n\
             input=$(cat; printf x)\n\
             input=${{input%x}}\n\
             printf 'stdin:%s\\n' \"$input\" >> '{log}'\n\
             {tail}",
            log = log.display()
        );
        std::fs::write(&path, script).unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        Self { path, log, _dir: dir }
    }

    fn env(&self) -> EnvVar {
        EnvVar::set("OPENIDEA_DOCKER", &self.path)
    }

    fn calls(&self) -> Vec<String> {
        std::fs::read_to_string(&self.log).map(|s| s.lines().map(str::to_owned).collect()).unwrap_or_default()
    }

    fn arg_calls(&self) -> Vec<String> {
        self.calls().into_iter().filter(|line| line.starts_with("args:")).collect()
    }

    fn assert_not_called(&self) {
        assert!(!self.log.exists(), "docker CLI must not run: {:?}", self.calls());
    }
}

struct TempConfig {
    dir: tempfile::TempDir,
}

impl TempConfig {
    fn new(value: serde_json::Value) -> Self {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("config.json"), serde_json::to_vec_pretty(&value).unwrap()).unwrap();
        Self { dir }
    }
    fn path(&self) -> &Path {
        self.dir.path()
    }
    fn snapshot(&self) -> Vec<u8> {
        std::fs::read(self.dir.path().join("config.json")).unwrap()
    }
}

fn blank_test(address: &str) -> Result<String, ide_core::IdeError> {
    ide_docker::test_registry_connection(&DockerEndpoint::default(), address, "", None)
}

fn basic_challenge() -> impl Fn(&MockRequest) -> Reply + Send + Sync + 'static {
    |request| {
        if request.path == "/v2/" {
            Reply::new(401).header("WWW-Authenticate", "Basic realm=\"test\"")
        } else {
            Reply::new(404)
        }
    }
}

fn credentials() -> [EnvVar; 2] {
    ["DOCKER_HOST", "DOCKER_CONTEXT"].map(|key| EnvVar::set(key, ""))
}

// ---------------------------------------------------------------------------
// Anonymous path

#[test]
fn anonymous_success_does_not_run_docker_login_or_read_config() {
    let _lock = lock_env();
    let server = MockServer::start(|_| Reply::new(200));
    let config = TempConfig::new(json!({
        "auths": { "127.0.0.1:1": { "auth": "b3RoZXI6c2VjcmV0" } }
    }));
    let before = config.snapshot();
    let _cfg = EnvVar::set("DOCKER_CONFIG", config.path());
    let _env = credentials();
    let fake = FakeDocker::new(FakeOutcome::LoginSucceeded);
    let _docker = fake.env();

    let result = blank_test(&server.host()).unwrap();
    assert_eq!(result, "Connected anonymously");
    assert_eq!(server.hits(), [("/v2/".into(), None)]);
    fake.assert_not_called();
    assert_eq!(config.snapshot(), before);
}

#[test]
fn anonymous_bearer_makes_one_credential_free_token_request_then_verifies_access() {
    let _lock = lock_env();
    let second_tokens = Arc::new(Mutex::new(0usize));
    let second_tokens2 = second_tokens.clone();
    let server = MockServer::start(move |request| {
        if request.path.starts_with("/token1") {
            assert_eq!(request.authorization(), None, "token request must not carry credentials");
            assert!(
                request.path.starts_with("/token1?service=test&scope=repository%3Ateam%2Fapp%3Apull%2Cpush"),
                "{}",
                request.path
            );
            Reply::json(200, json!({"access_token": "anon-token"}))
        } else if request.path.starts_with("/token2") {
            *second_tokens2.lock().unwrap() += 1;
            Reply::json(200, json!({"token": "second-token"}))
        } else if request.path == "/v2/" && request.authorization() == Some("Bearer anon-token") {
            Reply::new(200)
        } else if request.path == "/v2/" {
            let host = request.header("host").unwrap().to_owned();
            Reply::new(401)
                .header(
                    "WWW-Authenticate",
                    format!(
                        "Basic realm=\"local\", Bearer realm=\"http://{host}/token1\",service=\"test\",scope=\"repository:team/app:pull,push\""
                    ),
                )
                .header("WWW-Authenticate", format!("Bearer realm=\"http://{host}/token2\""))
        } else {
            Reply::new(404)
        }
    });
    let config = TempConfig::new(json!({ "auths": {} }));
    let _cfg = EnvVar::set("DOCKER_CONFIG", config.path());
    let _env = credentials();
    let fake = FakeDocker::new(FakeOutcome::LoginSucceeded);
    let _docker = fake.env();

    let result = blank_test(&server.host()).unwrap();
    assert_eq!(result, "Connected anonymously");
    fake.assert_not_called();
    let hits = server.hits();
    assert_eq!(hits.iter().filter(|(path, _)| path.starts_with("/token")).count(), 1, "{hits:?}");
    assert_eq!(*second_tokens.lock().unwrap(), 0, "only one token request may be made: {hits:?}");
    assert_eq!(hits.last(), Some(&("/v2/".into(), Some("Bearer anon-token".into()))), "{hits:?}");
    assert!(hits.iter().all(|(_, auth)| auth.is_none() || auth.as_deref() == Some("Bearer anon-token")));
}

#[test]
fn bearer_probe_makes_only_one_token_request_even_when_the_first_service_fails() {
    let _lock = lock_env();
    let second_hits = Arc::new(Mutex::new(0usize));
    let second_hits2 = second_hits.clone();
    let server = MockServer::start(move |request| {
        if request.path.starts_with("/token1") {
            Reply::new(503)
        } else if request.path.starts_with("/token2") {
            *second_hits2.lock().unwrap() += 1;
            Reply::json(200, json!({"token": "second-token"}))
        } else if request.path == "/v2/" {
            let host = request.header("host").unwrap().to_owned();
            Reply::new(401)
                .header("WWW-Authenticate", format!("Bearer realm=\"http://{host}/token1\""))
                .header("WWW-Authenticate", format!("Bearer realm=\"http://{host}/token2\""))
        } else {
            Reply::new(404)
        }
    });
    let config = TempConfig::new(json!({}));
    let _cfg = EnvVar::set("DOCKER_CONFIG", config.path());
    let _env = credentials();
    let fake = FakeDocker::new(FakeOutcome::LoginSucceeded);
    let _docker = fake.env();

    let result = blank_test(&server.host()).unwrap();
    assert_eq!(result, "Connected with Docker CLI credentials");
    let hits = server.hits();
    assert_eq!(hits.iter().filter(|(path, _)| path.starts_with("/token")).count(), 1, "{hits:?}");
    assert_eq!(*second_hits.lock().unwrap(), 0, "only one token request may be made: {hits:?}");
    assert_eq!(fake.arg_calls(), [format!("args: [login] [{}]", server.host())]);
}

#[test]
fn rejected_anonymous_bearer_token_falls_back_to_docker_login() {
    let _lock = lock_env();
    let server = MockServer::start(|request| {
        if request.path.starts_with("/token") {
            assert_eq!(request.authorization(), None);
            Reply::new(401)
        } else if request.path == "/v2/" {
            let host = request.header("host").unwrap().to_owned();
            Reply::new(401).header("WWW-Authenticate", format!("Bearer realm=\"http://{host}/token\""))
        } else {
            Reply::new(404)
        }
    });
    let config = TempConfig::new(json!({}));
    let _cfg = EnvVar::set("DOCKER_CONFIG", config.path());
    let _env = credentials();
    let fake = FakeDocker::new(FakeOutcome::LoginSucceeded);
    let _docker = fake.env();

    let result = blank_test(&server.host()).unwrap();
    assert_eq!(result, "Connected with Docker CLI credentials");
    let hits = server.hits();
    assert_eq!(hits.iter().filter(|(path, _)| path.starts_with("/token")).count(), 1, "{hits:?}");
    assert!(hits.iter().all(|(_, auth)| auth.is_none()), "{hits:?}");
    assert!(fake.calls()[0].starts_with(&format!("args: [login] [{}]", server.host())), "{:?}", fake.calls());
}

// ---------------------------------------------------------------------------
// Docker CLI fallback

#[test]
fn fallback_uses_docker_login_with_selected_endpoint_and_exact_arguments() {
    let _lock = lock_env();
    let server = MockServer::start(basic_challenge());
    let config = TempConfig::new(json!({ "auths": {} }));
    let _cfg = EnvVar::set("DOCKER_CONFIG", config.path());
    let _host = EnvVar::set("DOCKER_HOST", "unix:///openidea-test-docker.sock");
    let _context = EnvVar::set("DOCKER_CONTEXT", "");
    let address = format!("http://{}/v2/", server.host());

    let before = config.snapshot();
    let run = |endpoint: DockerEndpoint| {
        let fake = FakeDocker::new(FakeOutcome::LoginSucceeded);
        let _docker = fake.env();
        let result = ide_docker::test_registry_connection(&endpoint, &address, "", None).unwrap();
        assert_eq!(result, "Connected with Docker CLI credentials");
        let calls = fake.calls();
        assert!(!calls.iter().any(|line| line.contains("--username") || line.contains("--password-stdin")));
        assert_eq!(calls.iter().filter(|line| line.as_str() == "stdin:").count(), 1, "stdin must be closed: {calls:?}");
        calls
    };

    let calls = run(DockerEndpoint::Default);
    assert_eq!(
        calls,
        [
            format!("args: [login] [{}]", server.host()),
            format!("DOCKER_CONFIG={}", config.path().display()),
            "DOCKER_HOST=unix:///openidea-test-docker.sock".into(),
            "DOCKER_CONTEXT=".into(),
            "stdin:".into(),
        ]
    );

    let calls = run(DockerEndpoint::Context { name: "remote".into() });
    assert_eq!(
        calls,
        [
            format!("args: [--context] [remote] [login] [{}]", server.host()),
            format!("DOCKER_CONFIG={}", config.path().display()),
            "DOCKER_HOST=<unset>".into(),
            "DOCKER_CONTEXT=<unset>".into(),
            "stdin:".into(),
        ]
    );

    let calls = run(DockerEndpoint::Tcp { host: "tcp://192.0.2.1:2376".into(), tls_cert_dir: None });
    assert_eq!(calls[0], format!("args: [--host] [tcp://192.0.2.1:2376] [login] [{}]", server.host()));

    let calls = run(DockerEndpoint::Socket { path: "/var/run/docker.sock".into() });
    assert_eq!(calls[0], format!("args: [--host] [unix:///var/run/docker.sock] [login] [{}]", server.host()));
    assert_eq!(config.snapshot(), before);
}

#[test]
fn fallback_rejected_reports_sign_in_required_and_hides_cli_output() {
    let _lock = lock_env();
    let server = MockServer::start(basic_challenge());
    let config = TempConfig::new(json!({ "auths": {} }));
    let _cfg = EnvVar::set("DOCKER_CONFIG", config.path());
    let _env = credentials();
    let fake = FakeDocker::new(FakeOutcome::Rejected("cli-secret-output"));
    let _docker = fake.env();

    let err = blank_test(&server.host()).unwrap_err();
    assert_eq!(err.kind, ErrorKind::PermissionDenied, "{err:?}");
    assert_eq!(
        err.message,
        format!(
            "Authentication required: {} is reachable but refused an anonymous sign-in. Public images may still be pulled. Run docker login {} or enter a username and password.",
            server.host(),
            server.host()
        )
    );
    assert!(!err.message.contains("cli-secret-output"), "{}", err.message);
    assert_eq!(fake.arg_calls(), [format!("args: [login] [{}]", server.host())]);
    assert_eq!(fake.calls().last().map(String::as_str), Some("stdin:"));
}

#[test]
fn non_auth_probe_failures_still_try_docker_login_and_keep_classification() {
    let _lock = lock_env();
    let config = TempConfig::new(json!({}));
    let _cfg = EnvVar::set("DOCKER_CONFIG", config.path());
    let _env = credentials();

    // A closed loopback port refuses the anonymous probe; a remote/other engine's CLI can
    // still log in there.
    let unused = {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.local_addr().unwrap()
    };
    let fake = FakeDocker::new(FakeOutcome::LoginSucceeded);
    let _docker = fake.env();
    let result = blank_test(&unused.to_string()).unwrap();
    assert_eq!(result, "Connected with Docker CLI credentials");
    assert_eq!(fake.calls()[0], format!("args: [login] [{unused}]"));

    let fake = FakeDocker::new(FakeOutcome::Rejected("secret-from-cli"));
    let _docker = fake.env();
    let err = blank_test(&unused.to_string()).unwrap_err();
    assert_eq!(err.kind, ErrorKind::Unavailable, "{err:?}");
    assert!(err.message.starts_with("Network error:"), "{}", err.message);
    assert!(!err.message.contains("secret-from-cli"), "{}", err.message);
    assert_eq!(fake.arg_calls(), [format!("args: [login] [{unused}]")]);

    // HTTPS against a plain HTTP listener fails during the TLS handshake.
    let plain = MockServer::start(|_| Reply::new(200));
    let fake = FakeDocker::new(FakeOutcome::Rejected("secret-from-cli"));
    let _docker = fake.env();
    let err = blank_test(&format!("https://{}", plain.host())).unwrap_err();
    assert_eq!(err.kind, ErrorKind::Unavailable, "{err:?}");
    assert!(err.message.starts_with("TLS error:"), "{}", err.message);
    assert!(!err.message.contains("secret-from-cli"), "{}", err.message);

    // An HTML page is not a registry; the CLI is still asked, and the classified error remains.
    let html = MockServer::start(|_| Reply::text(200, "text/html", "<html>Sign in</html>"));
    let fake = FakeDocker::new(FakeOutcome::Rejected("secret-from-cli"));
    let _docker = fake.env();
    let err = blank_test(&html.host()).unwrap_err();
    assert_eq!(err.kind, ErrorKind::InvalidInput, "{err:?}");
    assert!(err.message.contains("HTML"), "{}", err.message);
    assert_eq!(fake.arg_calls(), [format!("args: [login] [{}]", html.host())]);
}

// ---------------------------------------------------------------------------
// Cancellation and timeout

#[test]
fn cancellation_during_anonymous_probe_does_not_call_docker_login() {
    let _lock = lock_env();
    let server = MockServer::start(|_| Reply::new(200).mode(ReplyMode::Delay(Duration::from_secs(2))));
    let config = TempConfig::new(json!({}));
    let _cfg = EnvVar::set("DOCKER_CONFIG", config.path());
    let _env = credentials();
    let fake = FakeDocker::new(FakeOutcome::LoginSucceeded);
    let _docker = fake.env();

    let cancel = ide_core::CancellationToken::new();
    let (tx, rx) = std::sync::mpsc::channel();
    let address = server.host();
    let probe_address = address.clone();
    let token = cancel.clone();
    std::thread::spawn(move || {
        let result = ide_docker::test_registry_connection_cancellable(
            &DockerEndpoint::default(),
            &probe_address,
            "",
            None,
            &token,
        );
        let _ = tx.send(result);
    });
    let wait = Instant::now() + Duration::from_secs(5);
    while server.hits().is_empty() {
        assert!(Instant::now() < wait, "the anonymous probe never started");
        std::thread::sleep(Duration::from_millis(10));
    }
    let cancelled_at = Instant::now();
    cancel.cancel();
    let result = rx.recv_timeout(Duration::from_secs(3)).expect("probe ignores cancellation");
    assert_eq!(result.unwrap_err().kind, ErrorKind::Cancelled);
    assert!(cancelled_at.elapsed() < Duration::from_secs(2), "took {:?}", cancelled_at.elapsed());
    fake.assert_not_called();

    // Cancellation before starting also does not fall back.
    cancel.cancel();
    let err = ide_docker::test_registry_connection_cancellable(&DockerEndpoint::default(), &address, "", None, &cancel)
        .unwrap_err();
    assert_eq!(err.kind, ErrorKind::Cancelled);
    fake.assert_not_called();
}

#[test]
fn timeout_during_anonymous_probe_does_not_call_docker_login() {
    let _lock = lock_env();
    let server = MockServer::start(|_| {
        Reply::text(200, "application/json", "{\"a\":1}")
            .mode(ReplyMode::SlowBody { send: 1, delay: Duration::from_secs(15) })
    });
    let config = TempConfig::new(json!({}));
    let _cfg = EnvVar::set("DOCKER_CONFIG", config.path());
    let _env = credentials();
    let fake = FakeDocker::new(FakeOutcome::LoginSucceeded);
    let _docker = fake.env();

    let started = Instant::now();
    let err = blank_test(&server.host()).unwrap_err();
    assert_eq!(err.kind, ErrorKind::TimedOut, "{err:?}");
    assert_eq!(err.message, format!("Network error: timed out contacting {}", server.host()));
    assert!(started.elapsed() < Duration::from_secs(15), "took {:?}", started.elapsed());
    fake.assert_not_called();
}

// ---------------------------------------------------------------------------
// Validation and explicit login

#[test]
fn invalid_addresses_and_secret_markers_are_not_echoed_or_sent_to_login() {
    let _lock = lock_env();
    let config = TempConfig::new(json!({}));
    let _cfg = EnvVar::set("DOCKER_CONFIG", config.path());
    let fake = FakeDocker::new(FakeOutcome::LoginSucceeded);
    let _docker = fake.env();

    let marker = "test-marker-secret";
    for bad in [
        String::new(),
        "not a host".into(),
        "ftp://registry.example.com".into(),
        "http://".into(),
        format!("127.0.0.1:5000?note={marker}"),
        format!("127.0.0.1:5000#note={marker}"),
        format!("http://user:{marker}@127.0.0.1:5000"),
    ] {
        let err = blank_test(&bad).unwrap_err();
        assert_eq!(err.kind, ErrorKind::InvalidInput, "{bad:?}: {err:?}");
        assert!(err.message.to_lowercase().contains("invalid registry"), "{bad:?}: {}", err.message);
        assert!(!err.message.contains(marker), "{bad:?}: {}", err.message);
    }
    fake.assert_not_called();
}

#[test]
fn explicit_username_and_password_use_docker_login_in_a_temporary_config() {
    let _lock = lock_env();
    let config = TempConfig::new(json!({ "auths": {} }));
    let before = config.snapshot();
    let _cfg = EnvVar::set("DOCKER_CONFIG", config.path());
    let _env = credentials();
    let fake = FakeDocker::new(FakeOutcome::LoginSucceeded);
    let _docker = fake.env();

    let result = ide_docker::test_registry_connection(
        &DockerEndpoint::default(),
        "https://registry.example.com/v2/",
        "alice",
        Some("s3cret"),
    )
    .unwrap();
    assert_eq!(result, "Login Succeeded");
    let calls = fake.calls();
    assert_eq!(calls[0], "args: [login] [--username] [alice] [--password-stdin] [registry.example.com]");
    assert!(calls[1].starts_with("DOCKER_CONFIG=/"), "{calls:?}");
    assert_ne!(calls[1], format!("DOCKER_CONFIG={}", config.path().display()), "must use a temporary config");
    assert_eq!(calls[2], "DOCKER_HOST=");
    assert_eq!(calls[3], "DOCKER_CONTEXT=");
    assert_eq!(calls[4], "stdin:s3cret");
    assert!(!calls.iter().any(|line| line.contains("--password ") || line.contains("--password=")));
    assert_eq!(config.snapshot(), before, "the user's Docker config must not change");

    let fake = FakeDocker::new(FakeOutcome::LoginSucceeded);
    let _docker = fake.env();
    let err = ide_docker::test_registry_connection(&DockerEndpoint::default(), "registry.example.com", "alice", None)
        .unwrap_err();
    assert_eq!(err.kind, ErrorKind::InvalidInput, "{err:?}");
    assert_eq!(err.message, "enter the registry password");
    fake.assert_not_called();

    // The explicit credentials are the ones docker receives, regardless of the saved CLI config.
    let fake = FakeDocker::new(FakeOutcome::LoginSucceeded);
    let _docker = fake.env();
    let out = ide_docker::login(
        &DockerEndpoint::default(),
        &RegistryAuth { address: "registry.example.com".into(), username: "bob".into(), password: "pw".into() },
    )
    .unwrap();
    assert_eq!(out, "Login Succeeded");
    assert_eq!(fake.calls()[0], "args: [login] [--username] [bob] [--password-stdin] [registry.example.com]");
}

#[test]
fn redirects_are_not_followed() {
    let _lock = lock_env();
    let other = MockServer::start(|_| Reply::new(200));
    let other_host = other.host();
    let redirect =
        MockServer::start(move |_| Reply::new(302).header("Location", format!("http://{other_host}/external")));
    let config = TempConfig::new(json!({}));
    let _cfg = EnvVar::set("DOCKER_CONFIG", config.path());
    let _env = credentials();
    let fake = FakeDocker::new(FakeOutcome::Rejected("redirected"));
    let _docker = fake.env();

    let err = blank_test(&redirect.host()).unwrap_err();
    assert_eq!(err.kind, ErrorKind::Protocol, "{err:?}");
    assert!(other.hits().is_empty(), "{:?}", other.hits());
    assert_eq!(fake.calls()[0], format!("args: [login] [{}]", redirect.host()));
}

#[test]
fn query_parameters_are_percent_encoded_for_the_token_service() {
    let _lock = lock_env();
    let server = MockServer::start(|request| {
        if request.path.starts_with("/token") {
            assert!(
                request.path.starts_with("/token?existing=yes&service=a%20b&scope=repository%3Ax%2Fy%3Apull"),
                "{}",
                request.path
            );
            Reply::json(200, json!({"token": ""}))
        } else if request.path == "/v2/" {
            let host = request.header("host").unwrap().to_owned();
            Reply::new(401).header(
                "WWW-Authenticate",
                format!(
                    "Bearer realm=\"http://{host}/token?existing=yes\",service=\"a b\",scope=\"repository:x/y:pull\""
                ),
            )
        } else {
            Reply::new(404)
        }
    });
    let config = TempConfig::new(json!({}));
    let _cfg = EnvVar::set("DOCKER_CONFIG", config.path());
    let _env = credentials();
    let fake = FakeDocker::new(FakeOutcome::Rejected("no-token"));
    let _docker = fake.env();

    let err = blank_test(&server.host()).unwrap_err();
    assert_eq!(err.kind, ErrorKind::Protocol, "{err:?}");
    assert!(err.message.contains("returned no token"), "{}", err.message);
    assert_eq!(fake.calls()[0], format!("args: [login] [{}]", server.host()));
}
