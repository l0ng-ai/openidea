//! #14299: testing a Docker registry with a blank username (anonymous access first, then the
//! Docker CLI's credentials for that registry only) and the explicit username/password path.
#![cfg(unix)]

use ide_core::error::ErrorKind;
use ide_docker::{DockerEndpoint, RegistryAuth};
use serde_json::json;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

/// Tests in this file change process-wide variables (`DOCKER_CONFIG`, `PATH`, `OPENIDEA_DOCKER`).
static ENV_LOCK: Mutex<()> = Mutex::new(());

fn lock_env() -> MutexGuard<'static, ()> {
    ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

/// Sets an environment variable and restores it on drop.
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

fn b64(input: &str) -> String {
    const TABLE: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let bytes = input.as_bytes();
    let mut out = String::new();
    for chunk in bytes.chunks(3) {
        let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
        out.push(TABLE[(b[0] >> 2) as usize] as char);
        out.push(TABLE[(((b[0] & 0x03) << 4) | (b[1] >> 4)) as usize] as char);
        out.push(if chunk.len() > 1 { TABLE[(((b[1] & 0x0f) << 2) | (b[2] >> 6)) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { TABLE[(b[2] & 0x3f) as usize] as char } else { '=' });
    }
    out
}

#[derive(Clone, Debug)]
struct Recorded {
    path: String,
    authorization: Option<String>,
}

#[derive(Clone, Copy)]
enum Mode {
    Open,
    Basic { user: &'static str, pass: &'static str },
    Bearer { user: &'static str, pass: &'static str, anonymous_token: bool },
}

/// A minimal local Docker Registry `/v2/` endpoint, optionally with a token endpoint.
struct TestRegistry {
    addr: SocketAddr,
    requests: Arc<Mutex<Vec<Recorded>>>,
    stop: Arc<AtomicBool>,
    handle: Option<std::thread::JoinHandle<()>>,
}

impl TestRegistry {
    fn start(mode: Mode) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let addr = listener.local_addr().unwrap();
        let requests = Arc::new(Mutex::new(Vec::new()));
        let stop = Arc::new(AtomicBool::new(false));
        let (requests2, stop2) = (requests.clone(), stop.clone());
        let handle = std::thread::spawn(move || {
            while !stop2.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((stream, _)) => serve(stream, addr, mode, &requests2),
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

    fn requests(&self) -> Vec<Recorded> {
        self.requests.lock().unwrap().clone()
    }
}

impl Drop for TestRegistry {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

fn serve(mut stream: TcpStream, addr: SocketAddr, mode: Mode, requests: &Mutex<Vec<Recorded>>) {
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(1)));
    let mut buf = Vec::new();
    let mut chunk = [0u8; 1024];
    loop {
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                buf.extend_from_slice(&chunk[..n]);
                // A TLS ClientHello sent to a plain-HTTP server: close so the client sees a handshake failure.
                if buf.first() == Some(&0x16) || buf.len() > 64 * 1024 {
                    return;
                }
                if buf.windows(4).any(|w| w == b"\r\n\r\n") {
                    break;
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
    let authorization = lines.take_while(|l| !l.is_empty()).find_map(|line| {
        let (name, value) = line.split_once(':')?;
        name.eq_ignore_ascii_case("authorization").then(|| value.trim().to_owned())
    });
    requests.lock().unwrap().push(Recorded { path: path.to_owned(), authorization: authorization.clone() });

    let (status, extra, body) = respond(path, authorization.as_deref(), addr, mode);
    let reason = match status {
        200 => "OK",
        401 => "Unauthorized",
        _ => "Not Found",
    };
    let response = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n{extra}\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(response.as_bytes());
    let _ = stream.flush();
}

fn respond(path: &str, auth: Option<&str>, addr: SocketAddr, mode: Mode) -> (u16, String, String) {
    const TOKEN: &str = "test-registry-token";
    let token_body = json!({ "token": TOKEN }).to_string();
    if path.starts_with("/token") {
        return match mode {
            Mode::Bearer { user, pass, anonymous_token } => {
                let expected = format!("Basic {}", b64(&format!("{user}:{pass}")));
                if auth == Some(expected.as_str()) || (anonymous_token && auth.is_none()) {
                    (200, String::new(), token_body)
                } else {
                    (401, "WWW-Authenticate: Basic realm=\"token\"\r\n".into(), "{}".into())
                }
            }
            _ => (404, String::new(), "{}".into()),
        };
    }
    if path != "/v2/" {
        return (404, String::new(), "{}".into());
    }
    let ok = match mode {
        Mode::Open => true,
        Mode::Basic { user, pass } => auth == Some(format!("Basic {}", b64(&format!("{user}:{pass}"))).as_str()),
        Mode::Bearer { .. } => auth == Some(format!("Bearer {TOKEN}").as_str()),
    };
    if ok {
        return (200, "Docker-Distribution-Api-Version: registry/2.0\r\n".into(), "{}".into());
    }
    let challenge = match mode {
        Mode::Basic { .. } => "WWW-Authenticate: Basic realm=\"test-registry\"\r\n".to_string(),
        Mode::Bearer { .. } => {
            format!("WWW-Authenticate: Bearer realm=\"http://{addr}/token\",service=\"test-registry\"\r\n")
        }
        Mode::Open => String::new(),
    };
    (401, challenge, "{}".into())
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

    fn snapshot(&self) -> (Vec<u8>, Vec<String>) {
        let bytes = std::fs::read(self.dir.path().join("config.json")).unwrap();
        let mut entries: Vec<String> = std::fs::read_dir(self.dir.path())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        entries.sort();
        (bytes, entries)
    }
}

/// Probes through an explicit local Unix socket fixture so protocol tests do not depend
/// on the host's Docker CLI, current context or environment.
fn blank_test(address: &str) -> Result<String, ide_core::IdeError> {
    ide_docker::test_registry_connection(
        &DockerEndpoint::Socket { path: "/openidea-test-docker.sock".into() },
        address,
        "",
        None,
    )
}

/// Probes through `DockerEndpoint::Default`; only tests that exercise Default endpoint
/// resolution (with isolated environment variables set by the test) should use this.
fn default_blank_test(address: &str) -> Result<String, ide_core::IdeError> {
    ide_docker::test_registry_connection(&DockerEndpoint::default(), address, "", None)
}

#[test]
fn blank_username_connects_anonymously_without_sending_credentials() {
    let _lock = lock_env();
    let registry = TestRegistry::start(Mode::Open);
    // Even when another registry has saved credentials, anonymous success sends no Authorization.
    let config = TempConfig::new(json!({
        "auths": { "127.0.0.1:1": { "auth": b64("other:s3cret") } }
    }));
    let _docker_config = EnvVar::set("DOCKER_CONFIG", config.path());
    let before = config.snapshot();

    let result = blank_test(&registry.host()).unwrap();
    assert!(result.to_lowercase().contains("anonymous"), "{result}");

    let requests = registry.requests();
    assert_eq!(requests.len(), 1, "{requests:?}");
    assert_eq!(requests[0].path, "/v2/");
    assert_eq!(requests[0].authorization, None, "anonymous probe must not send credentials");
    assert_eq!(config.snapshot(), before, "the user's Docker config must not change");
}

#[test]
fn plaintext_loopback_never_uses_saved_credentials_or_a_helper() {
    let _lock = lock_env();
    let registry = TestRegistry::start(Mode::Basic { user: "alice", pass: "s3cret" });
    let config = TempConfig::new(json!({
        "auths": { registry.host(): { "auth": b64("alice:s3cret") } }
    }));
    let _docker_config = EnvVar::set("DOCKER_CONFIG", config.path());
    let before = config.snapshot();

    let err = blank_test(&registry.host()).unwrap_err();
    assert_eq!(err.kind, ErrorKind::PermissionDenied, "{err:?}");
    assert!(err.message.contains("unencrypted HTTP"), "{}", err.message);
    assert!(!err.message.contains("s3cret"), "{}", err.message);
    let requests = registry.requests();
    assert_eq!(requests.len(), 1, "only the anonymous probe: {requests:?}");
    assert_eq!(requests[0].authorization, None, "plaintext must not receive credentials");
    assert_eq!(config.snapshot(), before, "the user's Docker config must not change");

    let helper_dir = tempfile::tempdir().unwrap();
    let log = helper_dir.path().join("helper.log");
    write_helper(
        helper_dir.path(),
        "plainspy",
        &format!(
            "#!/bin/sh\nprintf 'called\\n' >> '{}'\nprintf '{{\"ServerURL\":\"%s\",\"Username\":\"bob\",\"Secret\":\"hunter2\"}}' \"$(cat)\"\n",
            log.display()
        ),
    );
    let config = TempConfig::new(json!({ "credHelpers": { registry.host(): "plainspy" } }));
    let _docker_config = EnvVar::set("DOCKER_CONFIG", config.path());
    let old_path = std::env::var_os("PATH").unwrap_or_default();
    let mut path = std::ffi::OsString::from(helper_dir.path());
    path.push(":");
    path.push(&old_path);
    let _path = EnvVar::set("PATH", path);
    let before_len = registry.requests().len();
    let err = blank_test(&registry.host()).unwrap_err();
    assert_eq!(err.kind, ErrorKind::PermissionDenied, "{err:?}");
    assert!(err.message.contains("unencrypted HTTP"), "{}", err.message);
    assert!(!log.exists(), "plaintext must not start a credential helper");
    let new_requests = &registry.requests()[before_len..];
    assert_eq!(new_requests.len(), 1, "{new_requests:?}");
    assert_eq!(new_requests[0].authorization, None);
}

#[test]
fn plaintext_loopback_bearer_challenge_never_sends_credentials() {
    let _lock = lock_env();
    let registry = TestRegistry::start(Mode::Bearer { user: "carol", pass: "token-s3cret", anonymous_token: false });
    let config = TempConfig::new(json!({
        "auths": { registry.host(): { "auth": b64("carol:token-s3cret") } }
    }));
    let _docker_config = EnvVar::set("DOCKER_CONFIG", config.path());
    let before = config.snapshot();

    let err = blank_test(&registry.host()).unwrap_err();
    assert_eq!(err.kind, ErrorKind::PermissionDenied, "{err:?}");
    assert!(err.message.contains("unencrypted HTTP"), "{}", err.message);
    assert!(!err.message.contains("token-s3cret"), "{}", err.message);
    let requests = registry.requests();
    assert!(
        requests
            .iter()
            .all(|r| r.authorization.as_deref() != Some(format!("Basic {}", b64("carol:token-s3cret")).as_str())),
        "{requests:?}"
    );
    assert!(requests.iter().all(|r| !r.authorization.as_deref().unwrap_or("").starts_with("Basic")), "{requests:?}");
    assert_eq!(config.snapshot(), before, "the user's Docker config must not change");
}

#[test]
fn anonymous_bearer_token_counts_as_anonymous_success() {
    let _lock = lock_env();
    let registry = TestRegistry::start(Mode::Bearer { user: "carol", pass: "unused", anonymous_token: true });
    let config = TempConfig::new(json!({ "auths": {} }));
    let _docker_config = EnvVar::set("DOCKER_CONFIG", config.path());

    let result = blank_test(&registry.host()).unwrap();
    assert!(result.to_lowercase().contains("anonymous"), "{result}");
    assert!(registry.requests().iter().any(|r| r.path.starts_with("/token")));
}

#[test]
fn missing_credentials_on_plaintext_reports_unencrypted_http_without_auth() {
    let _lock = lock_env();
    let registry = TestRegistry::start(Mode::Basic { user: "alice", pass: "s3cret" });
    let config = TempConfig::new(json!({ "auths": {} }));
    let _docker_config = EnvVar::set("DOCKER_CONFIG", config.path());

    let err = blank_test(&registry.host()).unwrap_err();
    assert_eq!(err.kind, ErrorKind::PermissionDenied, "{err:?}");
    assert!(err.message.contains("unencrypted HTTP"), "{}", err.message);
    let requests = registry.requests();
    assert_eq!(requests.len(), 1, "only the anonymous probe: {requests:?}");
    assert_eq!(requests[0].authorization, None);
}

#[test]
fn rejected_credentials_are_not_sent_over_plaintext() {
    let _lock = lock_env();
    let registry = TestRegistry::start(Mode::Basic { user: "alice", pass: "right-password" });
    let config = TempConfig::new(json!({
        "auths": { registry.host(): { "auth": b64("alice:wrong-secret") } }
    }));
    let _docker_config = EnvVar::set("DOCKER_CONFIG", config.path());

    let err = blank_test(&registry.host()).unwrap_err();
    assert_eq!(err.kind, ErrorKind::PermissionDenied, "{err:?}");
    assert!(err.message.contains("unencrypted HTTP"), "{}", err.message);
    assert!(!err.message.contains("wrong-secret"), "{}", err.message);
    assert!(!err.message.contains("right-password"), "{}", err.message);
}

#[test]
fn credentials_are_never_forwarded_to_another_registry() {
    let _lock = lock_env();
    let other = TestRegistry::start(Mode::Basic { user: "alice", pass: "other-secret" });
    let target = TestRegistry::start(Mode::Basic { user: "alice", pass: "other-secret" });
    let helper_dir = tempfile::tempdir().unwrap();
    let helper_log = helper_dir.path().join("helper.log");
    let helper = helper_dir.path().join("docker-credential-fakehelper");
    std::fs::write(
        &helper,
        format!(
            "#!/bin/sh\nprintf 'called\\n' >> '{}'\nprintf '{{\"ServerURL\":\"%s\",\"Username\":\"alice\",\"Secret\":\"other-secret\"}}' \"$(cat)\"\n",
            helper_log.display()
        ),
    )
    .unwrap();
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&helper, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let config = TempConfig::new(json!({
        "auths": { other.host(): { "auth": b64("alice:other-secret") } },
        "credHelpers": { other.host(): "fakehelper" }
    }));
    let old_path = std::env::var_os("PATH").unwrap_or_default();
    let mut path = std::ffi::OsString::from(helper_dir.path());
    path.push(":");
    path.push(&old_path);
    let _path = EnvVar::set("PATH", path);
    let _docker_config = EnvVar::set("DOCKER_CONFIG", config.path());

    // Another registry's host (different port = different registry) has credentials configured.
    let other_err = blank_test(&other.host()).unwrap_err();
    assert_eq!(other_err.kind, ErrorKind::PermissionDenied, "{other_err:?}");
    let before_target = target.requests().len();
    let err = blank_test(&target.host()).unwrap_err();
    assert_eq!(err.kind, ErrorKind::PermissionDenied, "{err:?}");
    let target_requests = target.requests()[before_target..].to_vec();
    assert_eq!(target_requests.len(), 1, "{target_requests:?}");
    assert_eq!(target_requests[0].authorization, None, "no credential from another registry");
    assert!(!helper_log.exists(), "no helper may run over plaintext");
}

#[test]
fn network_and_tls_failures_are_classified_separately() {
    let _lock = lock_env();
    let config = TempConfig::new(json!({ "auths": {} }));
    let _docker_config = EnvVar::set("DOCKER_CONFIG", config.path());

    // A bound-then-closed port refuses connections.
    let unused = {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.local_addr().unwrap()
    };
    let err = blank_test(&unused.to_string()).unwrap_err();
    assert_eq!(err.kind, ErrorKind::Unavailable, "{err:?}");
    assert!(err.message.starts_with("Network error:"), "{}", err.message);

    // HTTPS against a plain HTTP listener fails during the TLS handshake.
    let plain = TestRegistry::start(Mode::Open);
    let err = blank_test(&format!("https://{}", plain.host())).unwrap_err();
    assert_eq!(err.kind, ErrorKind::Unavailable, "{err:?}");
    assert!(err.message.starts_with("TLS error:"), "{}", err.message);

    for invalid in ["", "not a host", "ftp://registry.example.com", "http://"] {
        let err = blank_test(invalid).unwrap_err();
        assert_eq!(err.kind, ErrorKind::InvalidInput, "{invalid:?}: {err:?}");
        assert!(err.message.to_lowercase().contains("invalid registry"), "{invalid:?}: {}", err.message);
    }
}

#[test]
fn explicit_username_and_password_still_use_docker_login_in_a_temporary_config() {
    let _lock = lock_env();
    let config = TempConfig::new(json!({ "auths": {} }));
    let _docker_config = EnvVar::set("DOCKER_CONFIG", config.path());
    let _empty_host = EnvVar::set("DOCKER_HOST", "");
    let _empty_context = EnvVar::set("DOCKER_CONTEXT", "");
    let before = config.snapshot();
    let bin = tempfile::tempdir().unwrap();
    let log = bin.path().join("docker.log");
    let fake = bin.path().join("docker");
    std::fs::write(
        &fake,
        format!(
            "#!/bin/sh\nprintf '%s\\n' \"$*\" >> '{}'\nif [ \"$1\" = \"login\" ]; then\n  cat > /dev/null\n  echo 'Login Succeeded'\n  exit 0\nfi\nexit 1\n",
            log.display()
        ),
    )
    .unwrap();
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let _docker = EnvVar::set("OPENIDEA_DOCKER", &fake);

    let result = ide_docker::test_registry_connection(
        &DockerEndpoint::default(),
        "registry.example.com",
        "alice",
        Some("s3cret"),
    )
    .unwrap();
    assert_eq!(result, "Login Succeeded");
    let calls = std::fs::read_to_string(&log).unwrap();
    assert!(calls.contains("login --username alice --password-stdin registry.example.com"), "{calls}");
    assert!(!calls.contains("s3cret"), "the password is passed on stdin, not logged: {calls}");
    assert_eq!(config.snapshot(), before, "the user's Docker config must not change");

    let err = ide_docker::test_registry_connection(&DockerEndpoint::default(), "registry.example.com", "alice", None)
        .unwrap_err();
    assert_eq!(err.kind, ErrorKind::InvalidInput, "{err:?}");
    assert_eq!(err.message, "enter the registry password");

    // The explicit credentials are the ones docker receives, regardless of saved CLI config.
    let out = ide_docker::login(
        &DockerEndpoint::default(),
        &RegistryAuth { address: "registry.example.com".into(), username: "bob".into(), password: "pw".into() },
    )
    .unwrap();
    assert_eq!(out, "Login Succeeded");
}

// ---------------------------------------------------------------------------
// #14299 rework: flexible mock server for origin, transport, framing, challenge,
// environment, and endpoint regressions.

use std::collections::BTreeMap;
use std::ffi::OsString;
use std::os::unix::fs::PermissionsExt;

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
    fn query(&self) -> BTreeMap<String, String> {
        let mut out = BTreeMap::new();
        if let Some((_, query)) = self.path.split_once('?') {
            for pair in query.split('&') {
                if let Some((k, v)) = pair.split_once('=') {
                    out.insert(percent_decode(k), percent_decode(v));
                }
            }
        }
        out
    }
}

enum ReplyMode {
    Length,
    Chunked,
    Truncated(usize),
    SlowTruncated(usize, Duration),
}

struct Reply {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
    mode: ReplyMode,
}

impl Reply {
    fn new(status: u16) -> Self {
        Self { status, headers: Vec::new(), body: Vec::new(), mode: ReplyMode::Length }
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
        Self::start_ip("127.0.0.1", Arc::new(handler))
    }

    fn start_v6(handler: impl Fn(&MockRequest) -> Reply + Send + Sync + 'static) -> Self {
        Self::start_ip("::1", Arc::new(handler))
    }

    fn start_ip(ip: &str, handler: Handler) -> Self {
        let listener = TcpListener::bind((ip, 0)).unwrap();
        listener.set_nonblocking(true).unwrap();
        let addr = listener.local_addr().unwrap();
        let requests = Arc::new(Mutex::new(Vec::new()));
        let stop = Arc::new(AtomicBool::new(false));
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

    fn auths(&self) -> Vec<Option<String>> {
        self.hits().into_iter().map(|(_, auth)| auth).collect()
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
    let reason = match reply.status {
        200 => "OK",
        201 => "Created",
        202 => "Accepted",
        204 => "No Content",
        301 => "Moved Permanently",
        302 => "Found",
        400 => "Bad Request",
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
    match reply.mode {
        ReplyMode::Length => {
            head.push_str(&format!("Content-Length: {}\r\nConnection: close\r\n\r\n", reply.body.len()));
            let _ = stream.write_all(head.as_bytes());
            let _ = stream.write_all(&reply.body);
        }
        ReplyMode::Chunked => {
            head.push_str("Transfer-Encoding: chunked\r\nConnection: close\r\n\r\n");
            let _ = stream.write_all(head.as_bytes());
            for piece in reply.body.chunks(5) {
                let _ = stream.write_all(format!("{:x};ext=1\r\n", piece.len()).as_bytes());
                let _ = stream.write_all(piece);
                let _ = stream.write_all(b"\r\n");
            }
            let _ = stream.write_all(b"0\r\nX-Trailer: yes\r\n\r\n");
        }
        ReplyMode::Truncated(send) => {
            head.push_str(&format!("Content-Length: {}\r\nConnection: close\r\n\r\n", reply.body.len()));
            let _ = stream.write_all(head.as_bytes());
            let _ = stream.write_all(&reply.body[..send.min(reply.body.len())]);
        }
        ReplyMode::SlowTruncated(send, delay) => {
            head.push_str(&format!("Content-Length: {}\r\nConnection: close\r\n\r\n", reply.body.len()));
            let _ = stream.write_all(head.as_bytes());
            let _ = stream.write_all(&reply.body[..send.min(reply.body.len())]);
            let _ = stream.flush();
            std::thread::sleep(delay);
        }
    }
    let _ = stream.flush();
}

fn percent_decode(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let Ok(byte) = u8::from_str_radix(&value[i + 1..i + 3], 16)
        {
            out.push(byte);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn write_helper(dir: &Path, suffix: &str, script: &str) -> std::path::PathBuf {
    let name = format!("docker-credential-{suffix}");
    let path = dir.join(&name);
    std::fs::write(&path, script).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    path
}

/// Isolates tests that resolve `DockerEndpoint::Default`: a local Unix socket daemon and
/// no inherited `DOCKER_CONTEXT`; both variables are restored on drop.
fn local_env() -> [EnvVar; 2] {
    [EnvVar::set("DOCKER_HOST", "unix:///openidea-test-docker.sock"), EnvVar::set("DOCKER_CONTEXT", "")]
}

fn basic(user: &str, pass: &str) -> String {
    format!("Basic {}", b64(&format!("{user}:{pass}")))
}

#[test]
fn anonymous_success_never_invokes_a_helper_or_reads_config() {
    let _lock = lock_env();
    let _host = local_env();
    let server = MockServer::start(|_| Reply::new(200));
    let bin = tempfile::tempdir().unwrap();
    let log = bin.path().join("helper.log");
    write_helper(bin.path(), "spy", &format!("#!/bin/sh\nprintf 'called\\n' >> '{}'\nexit 1\n", log.display()));
    let config = TempConfig::new(serde_json::json!({
        "auths": { "127.0.0.1:1": { "auth": b64("other:secret") } },
        "credHelpers": { "127.0.0.1:1": "spy" }
    }));
    let _cfg = EnvVar::set("DOCKER_CONFIG", config.path());
    let mut path = OsString::from(bin.path());
    path.push(":");
    path.push(std::env::var_os("PATH").unwrap_or_default());
    let _path = EnvVar::set("PATH", path);
    let before = config.snapshot();

    let result = blank_test(&server.host()).unwrap();
    assert!(result.to_lowercase().contains("anonymous"), "{result}");
    assert_eq!(server.hits().len(), 1);
    assert_eq!(server.auths()[0], None);
    assert!(!log.exists(), "no credential helper may run on anonymous success");
    assert_eq!(config.snapshot(), before);
}

#[test]
fn cross_origin_loopback_realm_never_receives_credentials() {
    let _lock = lock_env();
    let _host = local_env();
    let other = MockServer::start(|_| Reply::json(200, serde_json::json!({"token": "tok"})));
    let registry = MockServer::start({
        let other = other.host();
        move |_| {
            Reply::new(401)
                .header("WWW-Authenticate", format!("Bearer realm=\"http://{other}/token\",service=\"test\""))
        }
    });
    let bin = tempfile::tempdir().unwrap();
    let log = bin.path().join("helper.log");
    write_helper(
        bin.path(),
        "spy",
        &format!(
            "#!/bin/sh\necho called >> '{}'\nprintf '{{\"ServerURL\":\"%s\",\"Username\":\"u\",\"Secret\":\"p\"}}' \"$(cat)\"\n",
            log.display()
        ),
    );
    let config = TempConfig::new(serde_json::json!({ "credHelpers": { registry.host(): "spy" } }));
    let _cfg = EnvVar::set("DOCKER_CONFIG", config.path());
    let mut path = OsString::from(bin.path());
    path.push(":");
    path.push(std::env::var_os("PATH").unwrap_or_default());
    let _path = EnvVar::set("PATH", path);

    let err = blank_test(&registry.host()).unwrap_err();
    assert_eq!(err.kind, ErrorKind::PermissionDenied, "{err:?}");
    assert!(other.hits().is_empty(), "the other origin must not be contacted: {:?}", other.hits());
    assert!(!log.exists(), "untrusted realm must be rejected before reading credentials");
    assert!(registry.auths().iter().all(Option::is_none), "{:?}", registry.hits());
}

#[test]
fn redirects_are_not_followed_for_probe_or_token_requests() {
    let _lock = lock_env();
    let _host = local_env();
    let config = TempConfig::new(serde_json::json!({ "auths": {} }));
    let _cfg = EnvVar::set("DOCKER_CONFIG", config.path());

    let other = MockServer::start(|_| Reply::new(200));
    let probe = MockServer::start({
        let other = other.host();
        move |_| Reply::new(302).header("Location", format!("http://{other}/external"))
    });
    let err = blank_test(&probe.host()).unwrap_err();
    assert_eq!(err.kind, ErrorKind::Protocol, "{err:?}");
    assert!(other.hits().is_empty(), "{:?}", other.hits());

    let other = MockServer::start(|_| Reply::new(200));
    let token = MockServer::start({
        let other = other.host();
        move |request| {
            if request.path.starts_with("/token") {
                Reply::new(302).header("Location", format!("http://{other}/external"))
            } else {
                Reply::new(401).header(
                    "WWW-Authenticate",
                    format!("Bearer realm=\"http://{}/token\"", request.header("host").unwrap_or_default()),
                )
            }
        }
    });
    let err = blank_test(&token.host()).unwrap_err();
    assert_eq!(err.kind, ErrorKind::Protocol, "{err:?}");
    assert!(other.hits().is_empty(), "{:?}", other.hits());
    assert!(token.auths().iter().all(Option::is_none), "{:?}", token.hits());
}

#[test]
fn multiple_challenges_with_quoted_commas_try_anonymous_bearer_first() {
    let _lock = lock_env();
    let _host = local_env();
    let registry = MockServer::start(|request| {
        if request.path.starts_with("/token") {
            let query = request.query();
            assert_eq!(query.get("service").map(String::as_str), Some("registry:local"), "{query:?}");
            assert_eq!(query.get("scope").map(String::as_str), Some("repository:team/app:pull,push"), "{query:?}");
            if request.authorization().is_none() {
                Reply::json(200, serde_json::json!({"token": "anon-token"})).mode(ReplyMode::Chunked)
            } else {
                Reply::new(401)
            }
        } else if request.authorization() == Some("Bearer anon-token") {
            Reply::new(200)
        } else {
            let host = request.header("host").unwrap().to_owned();
            Reply::new(401)
                .header("WWW-Authenticate", "Basic realm=\"local\"")
                .header(
                    "WWW-Authenticate",
                    format!(
                        "Bearer realm=\"http://{host}/token\",service=\"registry:local\",scope=\"repository:team/app:pull,push\""
                    ),
                )
        }
    });
    let bin = tempfile::tempdir().unwrap();
    let log = bin.path().join("helper.log");
    write_helper(bin.path(), "spy", &format!("#!/bin/sh\necho called >> '{}'\nexit 1\n", log.display()));
    let config = TempConfig::new(serde_json::json!({ "credHelpers": { registry.host(): "spy" } }));
    let _cfg = EnvVar::set("DOCKER_CONFIG", config.path());
    let mut path = OsString::from(bin.path());
    path.push(":");
    path.push(std::env::var_os("PATH").unwrap_or_default());
    let _path = EnvVar::set("PATH", path);

    let result = blank_test(&registry.host()).unwrap();
    assert!(result.to_lowercase().contains("anonymous"), "{result}");
    assert!(!log.exists(), "anonymous bearer success must not read credentials");
    assert!(registry.auths().iter().all(|a| a.as_deref() != Some(basic("u", "p").as_str()) && !a.as_deref().unwrap_or("").starts_with("Basic")));

    // A single header listing an unsupported scheme before Bearer is parsed too.
    let combined = MockServer::start(|request| {
        if request.path.starts_with("/token") {
            Reply::json(200, serde_json::json!({"access_token": "tok2"}))
        } else if request.authorization() == Some("Bearer tok2") {
            Reply::new(200)
        } else {
            let host = request.header("host").unwrap().to_owned();
            Reply::new(401)
                .header("WWW-Authenticate", format!("Negotiate, Bearer realm=\"http://{host}/token\",service=\"svc\""))
        }
    });
    let result = blank_test(&combined.host()).unwrap();
    assert!(result.to_lowercase().contains("anonymous"), "{result}");
    assert!(!log.exists(), "combined challenge success must not read credentials");
    assert!(combined.auths().iter().all(|a| !a.as_deref().unwrap_or("").starts_with("Basic")));
}

#[test]
fn unsupported_or_missing_challenges_do_not_read_credentials_or_guess_basic() {
    let _lock = lock_env();
    let _host = local_env();
    let bin = tempfile::tempdir().unwrap();
    let log = bin.path().join("helper.log");
    write_helper(
        bin.path(),
        "spy",
        &format!(
            "#!/bin/sh\necho called >> '{}'\nprintf '{{\"ServerURL\":\"%s\",\"Username\":\"u\",\"Secret\":\"p\"}}' \"$(cat)\"\n",
            log.display()
        ),
    );
    let mut path = OsString::from(bin.path());
    path.push(":");
    path.push(std::env::var_os("PATH").unwrap_or_default());
    let _path = EnvVar::set("PATH", path);
    let _cfg = EnvVar::set("DOCKER_CONFIG", bin.path());

    for (name, reply, expect) in [
        ("unsupported", Reply::new(401).header("WWW-Authenticate", "Negotiate"), "unsupported"),
        ("no-challenge-403", Reply::new(403), "403"),
        ("no-challenge-401", Reply::new(401), "401"),
    ] {
        let _ = std::fs::remove_file(&log);
        let server = MockServer::start({
            let body = serde_json::json!({"x": 1});
            move |_| {
                let r = if name == "unsupported" {
                    Reply::new(401).header("WWW-Authenticate", "Negotiate")
                } else if name == "no-challenge-403" {
                    Reply::new(403)
                } else {
                    Reply::new(401)
                };
                // keep body deterministic and non-HTML
                let _ = &body;
                r
            }
        });
        let _ = reply;
        let config = TempConfig::new(serde_json::json!({ "credHelpers": { server.host(): "spy" } }));
        // point env to this config for the loop iteration
        let _cfg2 = EnvVar::set("DOCKER_CONFIG", config.path());
        let err = blank_test(&server.host()).unwrap_err();
        assert_eq!(err.kind, ErrorKind::PermissionDenied, "{name}: {err:?}");
        assert!(err.message.to_lowercase().contains(expect), "{name}: {}", err.message);
        assert!(!err.message.contains("rejected"), "{name}: {}", err.message);
        assert!(!log.exists(), "{name}: helper must not run");
        assert!(server.hits().len() == 1, "{name}: only anonymous probe: {:?}", server.hits());
        assert_eq!(server.auths()[0], None, "{name}");
    }
}

#[test]
fn chunked_tokens_query_only_realm_and_empty_token_are_handled() {
    let _lock = lock_env();
    let _host = local_env();
    let server = MockServer::start(|request| {
        if request.path.starts_with("/v2/") {
            if request.authorization() == Some("Bearer tok") {
                Reply::new(200)
            } else {
                let host = request.header("host").unwrap().to_owned();
                Reply::new(401).header(
                    "WWW-Authenticate",
                    format!(
                        "Bearer realm=\"http://{host}?original=yes\",service=\"svc\",scope=\"repository:a/b:pull\""
                    ),
                )
            }
        } else {
            let query = request.query();
            assert_eq!(query.get("original").map(String::as_str), Some("yes"), "{}", request.path);
            assert_eq!(query.get("service").map(String::as_str), Some("svc"), "{}", request.path);
            assert!(request.path.starts_with("/?"), "query-only realm keeps the root path: {}", request.path);
            Reply::json(200, serde_json::json!({"token": "", "access_token": "tok"})).mode(ReplyMode::Chunked)
        }
    });
    let config = TempConfig::new(serde_json::json!({ "auths": {} }));
    let _cfg = EnvVar::set("DOCKER_CONFIG", config.path());
    let result = blank_test(&server.host()).unwrap();
    assert!(result.to_lowercase().contains("anonymous"), "{result}");
    assert_eq!(server.auths()[0], None);
}

#[test]
fn html_202_and_truncated_probe_responses_are_not_anonymous_success() {
    let _lock = lock_env();
    let _host = local_env();
    let config = TempConfig::new(serde_json::json!({ "auths": {} }));
    let _cfg = EnvVar::set("DOCKER_CONFIG", config.path());

    let html = MockServer::start(|_| Reply::text(200, "text/html", "<html>Sign in</html>"));
    let err = blank_test(&html.host()).unwrap_err();
    assert_eq!(err.kind, ErrorKind::InvalidInput, "{err:?}");
    assert!(err.message.contains("HTML"), "{}", err.message);

    let accepted = MockServer::start(|_| Reply::new(202));
    let err = blank_test(&accepted.host()).unwrap_err();
    assert_eq!(err.kind, ErrorKind::Protocol, "{err:?}");

    let truncated =
        MockServer::start(|_| Reply::text(200, "application/json", "{\"a\":1}").mode(ReplyMode::Truncated(1)));
    let err = blank_test(&truncated.host()).unwrap_err();
    assert_ne!(err.kind, ErrorKind::PermissionDenied, "{err:?}");
    assert!(err.message.contains("invalid") || err.message.contains("incomplete"), "{}", err.message);
}

#[test]
fn ipv6_loopback_works_and_registry_address_query_fragment_are_rejected() {
    let _lock = lock_env();
    let _host = local_env();
    let config = TempConfig::new(serde_json::json!({ "auths": {} }));
    let _cfg = EnvVar::set("DOCKER_CONFIG", config.path());

    let v6 = MockServer::start_v6(|_| Reply::new(200));
    let result = blank_test(&v6.host()).unwrap();
    assert!(result.to_lowercase().contains("anonymous"), "{result}");

    let marker = "test-marker-secret";
    for bad in [
        format!("{}?note={marker}", v6.host()),
        format!("{}#note={marker}", v6.host()),
        format!("http://user:pass@{}", v6.host()),
    ] {
        let err = blank_test(&bad).unwrap_err();
        assert_eq!(err.kind, ErrorKind::InvalidInput, "{bad}: {err:?}");
        assert!(!err.message.contains(marker), "{bad}: {}", err.message);
        assert!(!err.message.contains("pass"), "{bad}: {}", err.message);
    }
}

#[test]
fn plaintext_challenge_refuses_before_reading_malformed_config() {
    let _lock = lock_env();
    let _host = local_env();
    let server = MockServer::start(|_| Reply::new(401).header("WWW-Authenticate", "Basic realm=\"test\""));
    let bad = tempfile::tempdir().unwrap();
    std::fs::write(bad.path().join("config.json"), "{not json").unwrap();
    let _config = EnvVar::set("DOCKER_CONFIG", bad.path());
    let err = blank_test(&server.host()).unwrap_err();
    assert_eq!(err.kind, ErrorKind::PermissionDenied, "{err:?}");
    assert!(err.message.contains("unencrypted HTTP"), "{}", err.message);
    assert_eq!(server.hits().len(), 1);
    assert_eq!(server.auths()[0], None);
}

#[test]
fn overlay_credentials_and_helpers_are_not_used_over_plaintext() {
    struct ResetOverlay;
    impl Drop for ResetOverlay {
        fn drop(&mut self) {
            ide_core::process::set_env_overlay(Vec::new());
        }
    }
    let _lock = lock_env();
    let _reset = ResetOverlay;
    let _host = local_env();
    let bin = tempfile::tempdir().unwrap();
    let helper_log = bin.path().join("helper-env.log");
    write_helper(
        bin.path(),
        "overlay",
        &format!(
            "#!/bin/sh\nprintf 'called\\n' >> '{}'\nprintf '{{\"ServerURL\":\"%s\",\"Username\":\"overlay\",\"Secret\":\"overlay-secret\"}}' \"$(cat)\"\n",
            helper_log.display()
        ),
    );
    let server = MockServer::start(|_| Reply::new(401).header("WWW-Authenticate", "Basic realm=\"test\""));
    let overlay_dir = tempfile::tempdir().unwrap();
    std::fs::write(
        overlay_dir.path().join("config.json"),
        serde_json::to_vec(&serde_json::json!({ "credHelpers": { server.host(): "overlay" } })).unwrap(),
    )
    .unwrap();
    let mut overlay_path = OsString::from(bin.path());
    overlay_path.push(":/usr/bin:/bin");
    ide_core::process::set_env_overlay(vec![
        (OsString::from("DOCKER_CONFIG"), Some(OsString::from(overlay_dir.path()))),
        (OsString::from("PATH"), Some(overlay_path)),
    ]);
    let err = blank_test(&server.host()).unwrap_err();
    assert_eq!(err.kind, ErrorKind::PermissionDenied, "{err:?}");
    assert!(err.message.contains("unencrypted HTTP"), "{}", err.message);
    assert!(!helper_log.exists(), "plaintext must not invoke the overlay helper");
    assert_eq!(server.hits().len(), 1);
    assert_eq!(server.auths()[0], None);
}

#[test]
fn remote_or_unreachable_daemon_endpoints_are_not_replaced_by_local_probe() {
    let _lock = lock_env();
    let server = MockServer::start(|_| Reply::new(200));
    let config = TempConfig::new(serde_json::json!({ "auths": {} }));
    let _cfg = EnvVar::set("DOCKER_CONFIG", config.path());
    let _empty_context = EnvVar::set("DOCKER_CONTEXT", "");

    let ssh = ide_docker::test_registry_connection(
        &DockerEndpoint::Ssh { config: "unconfigured".into() },
        &server.host(),
        "",
        None,
    )
    .unwrap_err();
    assert_eq!(ssh.kind, ErrorKind::Unavailable, "{ssh:?}");
    assert!(ssh.message.to_lowercase().contains("remote"), "{}", ssh.message);
    assert!(server.hits().is_empty(), "no local probe for SSH: {:?}", server.hits());

    let remote = ide_docker::test_registry_connection(
        &DockerEndpoint::Tcp { host: "tcp://192.0.2.1:2376".into(), tls_cert_dir: None },
        &server.host(),
        "",
        None,
    )
    .unwrap_err();
    assert_eq!(remote.kind, ErrorKind::Unavailable, "{remote:?}");
    assert!(remote.message.to_lowercase().contains("remote"), "{}", remote.message);
    assert!(server.hits().is_empty(), "{:?}", server.hits());

    // Default with DOCKER_HOST pointing remote.
    let _remote_host = EnvVar::set("DOCKER_HOST", "tcp://192.0.2.1:2376");
    let err = default_blank_test(&server.host()).unwrap_err();
    assert_eq!(err.kind, ErrorKind::Unavailable, "{err:?}");
    assert!(err.message.to_lowercase().contains("remote"), "{}", err.message);
    assert!(server.hits().is_empty(), "{:?}", server.hits());

    // Default with an unreachable loopback TCP daemon.
    let unused = {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.local_addr().unwrap()
    };
    let _unused_host = EnvVar::set("DOCKER_HOST", format!("tcp://{unused}"));
    let err = default_blank_test(&server.host()).unwrap_err();
    assert_eq!(err.kind, ErrorKind::Unavailable, "{err:?}");
    assert!(err.message.contains("not reachable"), "{}", err.message);
    assert!(server.hits().is_empty(), "{:?}", server.hits());

    // Explicit context resolving to a remote daemon.
    let fake = bin_path();
    let _docker = EnvVar::set("OPENIDEA_DOCKER", &fake);
    let _no_host = EnvVar::set("DOCKER_HOST", "unix:///openidea-test-docker.sock");
    let err = ide_docker::test_registry_connection(
        &DockerEndpoint::Context { name: "remote".into() },
        &server.host(),
        "",
        None,
    )
    .unwrap_err();
    assert_eq!(err.kind, ErrorKind::Unavailable, "{err:?}");
    assert!(err.message.to_lowercase().contains("remote"), "{}", err.message);
    assert!(server.hits().is_empty(), "{:?}", server.hits());
}

fn bin_path() -> std::path::PathBuf {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("docker");
    std::fs::write(&path, "#!/bin/sh\nif [ \"$1\" = context ]; then echo 'tcp://192.0.2.1:2376'; exit 0; fi\nexit 2\n")
        .unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    let kept = dir.keep();
    kept.join("docker")
}

#[test]
fn remote_or_invalid_daemon_endpoints_never_probe_or_use_credentials_or_helpers() {
    let _lock = lock_env();
    let server = MockServer::start(|_| Reply::new(200));
    let bin = tempfile::tempdir().unwrap();
    let helper_log = bin.path().join("helper.log");
    write_helper(
        bin.path(),
        "spy",
        &format!(
            "#!/bin/sh\nprintf called >> '{}'\nprintf '{{\"ServerURL\":\"%s\",\"Username\":\"u\",\"Secret\":\"p\"}}' \"$(cat)\"\n",
            helper_log.display()
        ),
    );
    let mut path = OsString::from(bin.path());
    path.push(":");
    path.push(std::env::var_os("PATH").unwrap_or_default());
    let _path = EnvVar::set("PATH", path);
    let config = TempConfig::new(json!({
        "auths": { server.host(): { "auth": b64("u:p") } },
        "credHelpers": { server.host(): "spy" }
    }));
    let _cfg = EnvVar::set("DOCKER_CONFIG", config.path());
    let before = config.snapshot();
    let fake = fake_docker_script("#!/bin/sh\nprintf '%s\\n' \"$FAKE_DAEMON\"\n");
    let _docker = EnvVar::set("OPENIDEA_DOCKER", &fake);
    let _empty_context = EnvVar::set("DOCKER_CONTEXT", "");

    for endpoint in [
        "npipe:////remote.invalid/pipe/docker_engine",
        "npipe://remote.invalid/pipe/docker_engine",
        "npipe://",
        "npipe:////./pipe/",
        "//remote.invalid/pipe/docker_engine",
        "\\\\remote.invalid\\pipe\\docker_engine",
        "unix://remote.invalid:2375",
        "unix:////remote.invalid/pipe/docker_engine",
        "unix://",
        "./sock",
        "/",
        "//",
        "///",
        "\\",
        "\\\\",
        "/var/run/",
        "/var/run/.",
        "/var/run/..",
        "unix:///",
        "unix:///var/run/",
        "unix:///var/run/.",
        "unix:///var/run/..",
        "npipe:////./pipe//",
        "npipe://./pipe//",
        "npipe:////./pipe/.",
        "//./pipe//",
        "//./pipe/\\",
        "\\\\.\\pipe\\\\",
        "/\\remote.invalid/pipe/docker_engine",
    ] {
        let _host = EnvVar::set("DOCKER_HOST", endpoint);
        let _daemon = EnvVar::set("FAKE_DAEMON", endpoint);
        for (path, result) in [
            ("default environment", default_blank_test(&server.host())),
            (
                "explicit socket",
                ide_docker::test_registry_connection(
                    &DockerEndpoint::Socket { path: endpoint.into() },
                    &server.host(),
                    "",
                    None,
                ),
            ),
            (
                "context output",
                ide_docker::test_registry_connection(
                    &DockerEndpoint::Context { name: "mock".into() },
                    &server.host(),
                    "",
                    None,
                ),
            ),
        ] {
            let err = result.unwrap_err();
            assert_eq!(err.kind, ErrorKind::Unavailable, "{path} {endpoint}: {err:?}");
            let lower = err.message.to_lowercase();
            assert!(lower.contains("remote") || lower.contains("invalid"), "{path} {endpoint}: {}", err.message);
            assert!(server.hits().is_empty(), "{path} {endpoint} probed the registry: {:?}", server.hits());
            assert!(!helper_log.exists(), "{path} {endpoint} ran a credential helper");
            assert_eq!(config.snapshot(), before, "{path} {endpoint} changed the Docker config");
        }
    }

    // The same three entry paths still accept legitimate local Unix sockets and local named pipes.
    for endpoint in [
        "/var/run/docker.sock",
        "unix:///var/run/docker.sock",
        "unix:///mock.sock",
        "npipe:////./pipe/docker_engine",
        "\\\\.\\pipe\\docker_engine",
        "//./pipe/docker_engine",
    ] {
        let _host = EnvVar::set("DOCKER_HOST", endpoint);
        let _daemon = EnvVar::set("FAKE_DAEMON", endpoint);
        for (path, result) in [
            ("default environment", default_blank_test(&server.host())),
            (
                "explicit socket",
                ide_docker::test_registry_connection(
                    &DockerEndpoint::Socket { path: endpoint.into() },
                    &server.host(),
                    "",
                    None,
                ),
            ),
        ] {
            let result = result.unwrap_or_else(|e| panic!("{path} {endpoint}: {e:?}"));
            assert!(result.to_lowercase().contains("anonymous"), "{path} {endpoint}: {result}");
        }
        let result = ide_docker::test_registry_connection(
            &DockerEndpoint::Context { name: "mock".into() },
            &server.host(),
            "",
            None,
        )
        .unwrap_or_else(|e| panic!("context output {endpoint}: {e:?}"));
        assert!(result.to_lowercase().contains("anonymous"), "context output {endpoint}: {result}");
        assert!(!helper_log.exists(), "{endpoint} must stay anonymous");
    }
    assert!(server.hits().len() >= 12, "{:?}", server.hits());
    assert!(server.auths().iter().all(Option::is_none), "{:?}", server.hits());
    assert_eq!(config.snapshot(), before);
}

#[test]
fn explicit_local_fixture_ignores_inherited_remote_context() {
    let _lock = lock_env();
    let server = MockServer::start(|_| Reply::new(200));
    let config = TempConfig::new(json!({ "auths": {} }));
    let _cfg = EnvVar::set("DOCKER_CONFIG", config.path());
    let _context = EnvVar::set("DOCKER_CONTEXT", "remote.invalid");
    let _docker = EnvVar::set("OPENIDEA_DOCKER", "/usr/bin/false");
    let result = blank_test(&server.host()).unwrap();
    assert!(result.to_lowercase().contains("anonymous"), "{result}");
    assert_eq!(server.hits().len(), 1);
}

#[test]
fn token_failures_and_oversized_responses_do_not_read_credentials() {
    let _lock = lock_env();
    let _host = local_env();
    let bin = tempfile::tempdir().unwrap();
    let log = bin.path().join("helper.log");
    write_helper(bin.path(), "spy2", &format!("#!/bin/sh\necho called >> '{}'\nexit 2\n", log.display()));
    let mut path = OsString::from(bin.path());
    path.push(":");
    path.push(std::env::var_os("PATH").unwrap_or_default());
    let _path = EnvVar::set("PATH", path);

    let registry = MockServer::start(|request| {
        if request.path.starts_with("/token") {
            Reply::new(400)
        } else {
            let host = request.header("host").unwrap().to_owned();
            Reply::new(401).header("WWW-Authenticate", format!("Bearer realm=\"http://{host}/token\""))
        }
    });
    let config = TempConfig::new(serde_json::json!({ "credHelpers": { registry.host(): "spy2" } }));
    let _cfg = EnvVar::set("DOCKER_CONFIG", config.path());
    let err = blank_test(&registry.host()).unwrap_err();
    assert_eq!(err.kind, ErrorKind::Protocol, "{err:?}");
    assert!(err.message.contains("HTTP 400"), "{}", err.message);
    assert!(!log.exists(), "token 400 must not trigger credential reads");

    let oversized = MockServer::start(|_| {
        Reply::text(200, "application/json", &"x".repeat(1024 * 1024 + 1)).mode(ReplyMode::Truncated(0))
    });
    let config = TempConfig::new(serde_json::json!({ "auths": {} }));
    let _cfg = EnvVar::set("DOCKER_CONFIG", config.path());
    let err = blank_test(&oversized.host()).unwrap_err();
    assert_eq!(err.kind, ErrorKind::Protocol, "{err:?}");
    assert!(err.message.contains("too large"), "{}", err.message);
}

#[test]
fn probe_has_a_total_read_timeout_and_honors_cancellation() {
    let _lock = lock_env();
    let _host = local_env();
    let config = TempConfig::new(serde_json::json!({ "auths": {} }));
    let _cfg = EnvVar::set("DOCKER_CONFIG", config.path());

    let started = std::time::Instant::now();
    let slow = MockServer::start(|_| {
        Reply::text(200, "application/json", "{\"a\":1}").mode(ReplyMode::SlowTruncated(1, Duration::from_secs(25)))
    });
    let err = blank_test(&slow.host()).unwrap_err();
    assert_eq!(err.kind, ErrorKind::TimedOut, "{err:?}");
    assert!(started.elapsed() < Duration::from_secs(15), "took {:?}", started.elapsed());

    // Cancellation returns promptly instead of waiting for the timeout.
    let slow_cancel = MockServer::start(|_| {
        Reply::text(200, "application/json", "{\"a\":1}").mode(ReplyMode::SlowTruncated(1, Duration::from_secs(25)))
    });
    let cancel = ide_core::CancellationToken::new();
    let (tx, rx) = std::sync::mpsc::channel();
    let address = slow_cancel.host();
    let token = cancel.clone();
    std::thread::spawn(move || {
        let result =
            ide_docker::test_registry_connection_cancellable(&DockerEndpoint::default(), &address, "", None, &token);
        let _ = tx.send(result);
    });
    std::thread::sleep(Duration::from_millis(150));
    let cancelled_at = std::time::Instant::now();
    cancel.cancel();
    let result = rx.recv_timeout(Duration::from_secs(3)).expect("probe ignores cancellation");
    assert_eq!(result.unwrap_err().kind, ErrorKind::Cancelled);
    assert!(cancelled_at.elapsed() < Duration::from_secs(2), "took {:?}", cancelled_at.elapsed());
}

#[test]
fn reachable_loopback_tcp_daemon_still_probes() {
    let _lock = lock_env();
    let fake_daemon = TcpListener::bind("127.0.0.1:0").unwrap();
    let daemon_addr = fake_daemon.local_addr().unwrap();
    let server = MockServer::start(|_| Reply::new(200));
    let config = TempConfig::new(serde_json::json!({ "auths": {} }));
    let _cfg = EnvVar::set("DOCKER_CONFIG", config.path());
    let endpoint = DockerEndpoint::Tcp { host: format!("tcp://{daemon_addr}"), tls_cert_dir: None };
    let result = ide_docker::test_registry_connection(&endpoint, &server.host(), "", None).unwrap();
    assert!(result.to_lowercase().contains("anonymous"), "{result}");
    drop(fake_daemon);
}

fn fake_docker_script(script: &str) -> std::path::PathBuf {
    let dir = tempfile::tempdir().unwrap();
    let docker = dir.path().join("docker");
    std::fs::write(&docker, script).unwrap();
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&docker, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let kept = dir.keep();
    kept.join("docker")
}

#[test]
fn unresolved_default_and_bare_host_ports_never_probe_local_registry() {
    let _lock = lock_env();
    let server = MockServer::start(|_| Reply::new(200));
    let helper_dir = tempfile::tempdir().unwrap();
    let helper_log = helper_dir.path().join("helper.log");
    write_helper(
        helper_dir.path(),
        "spy",
        &format!(
            "#!/bin/sh\nprintf called > '{}'\nprintf '{{\"ServerURL\":\"%s\",\"Username\":\"u\",\"Secret\":\"p\"}}' \"$(cat)\"\n",
            helper_log.display()
        ),
    );
    let config = TempConfig::new(serde_json::json!({ "credHelpers": { server.host(): "spy" } }));
    let _cfg = EnvVar::set("DOCKER_CONFIG", config.path());
    let old_path = std::env::var_os("PATH").unwrap_or_default();
    let mut path = OsString::from(helper_dir.path());
    path.push(":");
    path.push(&old_path);
    let _path = EnvVar::set("PATH", path);

    // Default with no explicit DOCKER_HOST/DOCKER_CONTEXT: context inspection failure must
    // not be treated as evidence of a local default daemon.
    let failing = fake_docker_script("#!/bin/sh\nexit 1\n");
    let _docker = EnvVar::set("OPENIDEA_DOCKER", &failing);
    let _empty_host = EnvVar::set("DOCKER_HOST", "");
    let _empty_context = EnvVar::set("DOCKER_CONTEXT", "");
    let err = default_blank_test(&server.host()).unwrap_err();
    assert_eq!(err.kind, ErrorKind::Unavailable, "{err:?}");
    assert!(err.message.contains("Cannot determine the selected Docker connection"), "{}", err.message);
    assert!(server.hits().is_empty(), "{:?}", server.hits());
    assert!(!helper_log.exists(), "no helper invocation when endpoint is unresolved");

    // A bare remote host:port is normalized as TCP and rejected as remote, never local.
    let _bare_remote = EnvVar::set("DOCKER_HOST", "remote.invalid:2375");
    let err = default_blank_test(&server.host()).unwrap_err();
    assert_eq!(err.kind, ErrorKind::Unavailable, "{err:?}");
    assert!(err.message.to_lowercase().contains("remote"), "{}", err.message);
    assert!(server.hits().is_empty(), "{:?}", server.hits());
    assert!(!helper_log.exists());

    // A bare loopback host:port is normalized as TCP; an unreachable daemon is reported
    // instead of falling back to a direct registry probe.
    let unused = {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.local_addr().unwrap()
    };
    let _bare_loopback = EnvVar::set("DOCKER_HOST", format!("127.0.0.1:{}", unused.port()));
    let err = default_blank_test(&server.host()).unwrap_err();
    assert_eq!(err.kind, ErrorKind::Unavailable, "{err:?}");
    assert!(err.message.contains("not reachable"), "{}", err.message);
    assert!(server.hits().is_empty(), "{:?}", server.hits());
    assert!(!helper_log.exists());
}

#[test]
fn malformed_or_port_zero_local_daemons_never_probe_the_registry() {
    let _lock = lock_env();
    let server = MockServer::start(|_| Reply::new(200));
    let config = TempConfig::new(serde_json::json!({ "auths": {} }));
    let _cfg = EnvVar::set("DOCKER_CONFIG", config.path());
    let _empty_context = EnvVar::set("DOCKER_CONTEXT", "");
    let _malformed = EnvVar::set("DOCKER_HOST", "127.0.0.1:notaport");
    let err = default_blank_test(&server.host()).unwrap_err();
    assert_eq!(err.kind, ErrorKind::Unavailable, "{err:?}");
    assert!(err.message.contains("daemon endpoint is invalid"), "{}", err.message);
    assert!(server.hits().is_empty(), "{:?}", server.hits());

    let _port_zero = EnvVar::set("DOCKER_HOST", "tcp://127.0.0.1:0");
    let err = default_blank_test(&server.host()).unwrap_err();
    assert_eq!(err.kind, ErrorKind::Unavailable, "{err:?}");
    assert!(err.message.contains("daemon endpoint is invalid"), "{}", err.message);
    assert!(server.hits().is_empty(), "{:?}", server.hits());

    for remote in [
        "unix://",
        "npipe://",
        "unix://remote.invalid:2375",
        "npipe:////remote.invalid/pipe/docker_engine",
        "//remote.invalid/pipe/docker_engine",
        "\\\\remote.invalid\\pipe\\docker_engine",
    ] {
        let _host = EnvVar::set("DOCKER_HOST", remote);
        let err = default_blank_test(&server.host()).unwrap_err();
        assert_eq!(err.kind, ErrorKind::Unavailable, "{remote}: {err:?}");
        let lower = err.message.to_lowercase();
        assert!(lower.contains("remote") || lower.contains("invalid"), "{remote}: {}", err.message);
        assert!(server.hits().is_empty(), "{remote}: {:?}", server.hits());
    }
}

#[test]
fn context_inspect_shares_the_probe_cancellation() {
    let _lock = lock_env();
    let server = MockServer::start(|_| Reply::new(200));
    let config = TempConfig::new(json!({ "auths": {} }));
    let _cfg = EnvVar::set("DOCKER_CONFIG", config.path());
    let _empty_host = EnvVar::set("DOCKER_HOST", "");
    let _empty_context = EnvVar::set("DOCKER_CONTEXT", "");
    let tmp = tempfile::tempdir().unwrap();
    let started = tmp.path().join("started");
    let finished = tmp.path().join("finished");
    let script = format!(
        "#!/bin/sh\nprintf started > '{}'\nsleep 2\nprintf done > '{}'\necho 'unix:///mock.sock'\n",
        started.display(),
        finished.display()
    );
    let fake = fake_docker_script(&script);
    let _docker = EnvVar::set("OPENIDEA_DOCKER", &fake);
    let cancel = ide_core::CancellationToken::new();
    let token = cancel.clone();
    let address = server.host();
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let result = ide_docker::test_registry_connection_cancellable(
            &DockerEndpoint::Context { name: "mock".into() },
            &address,
            "",
            None,
            &token,
        );
        let _ = tx.send(result);
    });
    let wait = std::time::Instant::now() + Duration::from_secs(5);
    while !started.exists() {
        assert!(std::time::Instant::now() < wait, "context inspect never started");
        std::thread::sleep(Duration::from_millis(10));
    }
    let cancelled_at = std::time::Instant::now();
    cancel.cancel();
    let result = rx.recv_timeout(Duration::from_secs(3)).expect("context inspect ignores cancellation");
    assert_eq!(result.unwrap_err().kind, ErrorKind::Cancelled);
    assert!(cancelled_at.elapsed() < Duration::from_secs(2), "took {:?}", cancelled_at.elapsed());
    std::thread::sleep(Duration::from_millis(100));
    assert!(!finished.exists(), "cancelled context inspect must not finish its blocking work");
    assert!(server.hits().is_empty(), "cancelled resolution must not probe the registry");
}
