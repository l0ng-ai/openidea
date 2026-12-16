//! The running Unity Editor's `com.unity.pipeline` service.
//!
//! The Editor writes a descriptor to `Library/Pipeline/.unity-pipeline-port` carrying its loopback
//! HTTP port and bearer token. Status polls and commands use that bearer-authenticated API. The
//! token outlives domain reloads, but the server and descriptor disappear while the Editor
//! reloads; clients reconnect by reading the descriptor again.

use ide_core::error::ErrorKind;
use ide_core::event::{UnityPipelineState, UnityPlayMode, UnityRecompileResult};
use ide_core::{CancellationToken, Diagnostic, IdeError, IdeEvent, IdeResult, Pos, Range, Severity, SharedSink};
use parking_lot::{Condvar, Mutex};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

/// The descriptor the Editor publishes for its pipeline service.
pub const DESCRIPTOR: &str = "Library/Pipeline/.unity-pipeline-port";
/// The producer name of C# compiler diagnostics in Problems.
pub const DIAGNOSTICS_SOURCE: &str = "unity";

const CONNECT: Duration = Duration::from_millis(500);
const STATUS_TIMEOUT: Duration = Duration::from_secs(2);
const EXEC_TIMEOUT: Duration = Duration::from_secs(15);
const READ_LIMIT: usize = 4 * 1024 * 1024;
const IO_SLICE: Duration = Duration::from_millis(150);
const MAX_BACKOFF: Duration = Duration::from_secs(4);

const POLL: Duration = Duration::from_secs(1);
/// Poll faster after a command and while the Editor reloads.
const POLL_FAST: Duration = Duration::from_millis(250);
const HURRY: Duration = Duration::from_secs(3);
/// A domain reload or Editor restart may take this long before the service is considered gone.
const RECONNECT: Duration = Duration::from_secs(60);
const RECOMPILE_POLL: Duration = Duration::from_millis(100);
const RECOMPILE_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EditorStatus {
    pub play_mode: UnityPlayMode,
    pub compiling: bool,
    pub domain_reload: bool,
    pub project_path: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RecompileStatus {
    pub status: String,
    pub failed: bool,
    pub errors: Vec<String>,
    pub compilation_failed: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ExecResponse {
    pub success: bool,
    pub result: Value,
    pub error: Option<String>,
    pub error_details: Option<String>,
}

impl ExecResponse {
    pub fn message(&self) -> String {
        match (self.error.as_deref(), self.error_details.as_deref()) {
            (Some(error), Some(details)) if !details.is_empty() && details != error => format!("{error}: {details}"),
            (Some(error), _) => error.to_owned(),
            (None, Some(details)) if !details.is_empty() => details.to_owned(),
            (None, _) => "The Unity Pipeline command failed".to_owned(),
        }
    }
}

#[derive(Debug)]
pub enum PipelineError {
    Unavailable(String),
    Transport(String),
    Unauthorized,
    Http { status: u16, body: String },
    Protocol(String),
    Command(String),
}

impl std::fmt::Display for PipelineError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Unavailable(message) => write!(f, "{message}"),
            Self::Transport(message) => write!(f, "The Unity Editor disconnected: {message}"),
            Self::Unauthorized => write!(f, "The Unity Pipeline service rejected its authentication token"),
            Self::Http { status, body } => write!(f, "Unity Pipeline returned HTTP {status}: {body}"),
            Self::Protocol(message) => write!(f, "Invalid response from Unity Pipeline: {message}"),
            Self::Command(message) => write!(f, "{message}"),
        }
    }
}

impl std::error::Error for PipelineError {}

impl PipelineError {
    pub fn into_ide(self) -> IdeError {
        match self {
            Self::Protocol(message) => IdeError::new(ErrorKind::Protocol, message),
            other => IdeError::unavailable(other.to_string()),
        }
    }
}

/// A client for the pipeline service of one project. Create it with [`PipelineClient::for_project`]
/// so the descriptor is read and its project path validated before any request is sent.
pub struct PipelineClient {
    port: u16,
    token: String,
    cancel: CancellationToken,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DescriptorFile {
    #[serde(default)]
    port: u16,
    #[serde(default)]
    project_path: Option<String>,
    #[serde(default)]
    eval_token: Option<String>,
    #[serde(default)]
    endpoints: Option<Vec<HashMap<String, String>>>,
}

enum Discovery {
    Ready(PipelineClient),
    WrongProject,
    Missing,
}

fn same_folder(a: &Path, b: &Path) -> bool {
    a == b || matches!((dunce::canonicalize(a), dunce::canonicalize(b)), (Ok(a), Ok(b)) if a == b)
}

fn discover(root: &Path) -> Discovery {
    let path = root.join(DESCRIPTOR);
    if !path.symlink_metadata().is_ok_and(|meta| meta.is_file() && meta.len() <= 128 * 1024) {
        return Discovery::Missing;
    }
    let Ok(file) = std::fs::File::open(path) else {
        return Discovery::Missing;
    };
    let Ok(descriptor) = serde_json::from_reader::<_, DescriptorFile>(file.take(128 * 1024)) else {
        return Discovery::Missing;
    };
    let Some(project_path) = descriptor.project_path.as_deref().filter(|path| !path.trim().is_empty()) else {
        return Discovery::Missing;
    };
    if !same_folder(root, Path::new(project_path)) {
        return Discovery::WrongProject;
    }
    let Some(token) = descriptor
        .eval_token
        .filter(|token| !token.is_empty() && token.len() <= 4096 && token.bytes().all(|byte| byte.is_ascii_graphic()))
    else {
        return Discovery::Missing;
    };
    let port = if descriptor.port > 0 {
        descriptor.port
    } else {
        let Some(port) = descriptor
            .endpoints
            .as_deref()
            .unwrap_or_default()
            .iter()
            .find(|endpoint| endpoint.get("type").is_some_and(|kind| kind.eq_ignore_ascii_case("http")))
            .and_then(|endpoint| endpoint.get("port"))
            .and_then(|port| port.parse::<u16>().ok())
        else {
            return Discovery::Missing;
        };
        port
    };
    if port == 0 {
        return Discovery::Missing;
    }
    Discovery::Ready(PipelineClient { port, token, cancel: CancellationToken::new() })
}

impl PipelineClient {
    /// Reads the descriptor for `root`, returning `None` when none exists, is malformed, or names
    /// another project.
    pub fn for_project(root: &Path) -> Option<Self> {
        match discover(root) {
            Discovery::Ready(client) => Some(client),
            Discovery::WrongProject | Discovery::Missing => None,
        }
    }

    pub fn status(&self) -> Result<EditorStatus, PipelineError> {
        let response = self.request("GET", "/api/editor_status", None, STATUS_TIMEOUT)?;
        let body = expected_json(response, "editor status")?;
        let status: StatusResponse =
            serde_json::from_value(body).map_err(|error| PipelineError::Protocol(error.to_string()))?;
        let play_mode = match status.play_mode.as_str() {
            "stopped" => UnityPlayMode::Stopped,
            "playing" => UnityPlayMode::Playing,
            "paused" => UnityPlayMode::Paused,
            other => return Err(PipelineError::Protocol(format!("unknown play mode {other:?}"))),
        };
        Ok(EditorStatus {
            play_mode,
            compiling: status.compiling,
            domain_reload: status.domain_reload_in_progress,
            project_path: status.project_path.filter(|path| !path.is_empty()),
        })
    }

    pub fn exec(&self, command: &str, parameters: Value) -> Result<ExecResponse, PipelineError> {
        let body = json!({ "command": command, "parameters": parameters }).to_string();
        let response = self.request("POST", "/api/exec", Some(body.as_bytes()), EXEC_TIMEOUT)?;
        if response.status == 401 {
            return Err(PipelineError::Unauthorized);
        }
        let json: Value = serde_json::from_slice(&response.body).map_err(|error| {
            if (200..300).contains(&response.status) {
                PipelineError::Protocol(error.to_string())
            } else {
                PipelineError::Http {
                    status: response.status,
                    body: String::from_utf8_lossy(&response.body).into_owned(),
                }
            }
        })?;
        let envelope: ExecEnvelope = serde_json::from_value(json).map_err(|error| {
            if (200..300).contains(&response.status) {
                PipelineError::Protocol(error.to_string())
            } else {
                PipelineError::Http {
                    status: response.status,
                    body: String::from_utf8_lossy(&response.body).into_owned(),
                }
            }
        })?;
        Ok(ExecResponse {
            success: envelope.success,
            result: envelope.result.unwrap_or(Value::Null),
            error: envelope.error,
            error_details: envelope.error_details,
        })
    }

    pub fn recompile_status(&self) -> Result<RecompileStatus, PipelineError> {
        let response = self.exec_first(&["script recompile_status", "recompile_status"], json!({}))?;
        if !response.success {
            return Err(PipelineError::Command(response.message()));
        }
        let value = if let Value::String(text) = &response.result {
            serde_json::from_str::<Value>(text).map_err(|error| PipelineError::Protocol(error.to_string()))?
        } else {
            response.result
        };
        let status: RecompileStatusResponse =
            serde_json::from_value(value).map_err(|error| PipelineError::Protocol(error.to_string()))?;
        Ok(RecompileStatus {
            status: status.status,
            failed: status.failed,
            errors: status.errors.unwrap_or_default(),
            compilation_failed: status.compilation_failed,
        })
    }

    fn exec_first(&self, commands: &[&str], parameters: Value) -> Result<ExecResponse, PipelineError> {
        let mut last = None;
        for command in commands {
            let response = self.exec(command, parameters.clone())?;
            if response.success || !looks_unknown_command(&response) {
                return Ok(response);
            }
            last = Some(response);
        }
        Ok(last.expect("at least one command form"))
    }

    fn request(
        &self,
        method: &str,
        path: &str,
        body: Option<&[u8]>,
        timeout: Duration,
    ) -> Result<HttpResponse, PipelineError> {
        if self.cancel.is_cancelled() {
            return Err(PipelineError::Unavailable("Cancelled".into()));
        }
        let deadline = Instant::now() + timeout;
        let address = SocketAddr::from((Ipv4Addr::LOCALHOST, self.port));
        let mut stream = TcpStream::connect_timeout(&address, CONNECT)
            .map_err(|error| PipelineError::Unavailable(error.to_string()))?;
        stream
            .set_read_timeout(Some(IO_SLICE))
            .and_then(|()| stream.set_write_timeout(Some(CONNECT)))
            .map_err(|error| PipelineError::Transport(error.to_string()))?;
        let mut request = format!(
            "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {}\r\nAccept: application/json\r\nConnection: close\r\n",
            self.port, self.token
        );
        if let Some(body) = body {
            request.push_str("Content-Type: application/json\r\n");
            request.push_str(&format!("Content-Length: {}\r\n", body.len()));
        }
        request.push_str("\r\n");
        stream.write_all(request.as_bytes()).map_err(|error| PipelineError::Transport(error.to_string()))?;
        if let Some(body) = body {
            stream.write_all(body).map_err(|error| PipelineError::Transport(error.to_string()))?;
        }
        stream.flush().map_err(|error| PipelineError::Transport(error.to_string()))?;
        read_http_response(DeadlineReader { stream, deadline, cancel: &self.cancel })
            .map_err(|error| PipelineError::Transport(error.to_string()))
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StatusResponse {
    #[serde(default)]
    compiling: bool,
    #[serde(default)]
    domain_reload_in_progress: bool,
    #[serde(default)]
    play_mode: String,
    #[serde(default)]
    project_path: Option<String>,
}

#[derive(Deserialize)]
struct ExecEnvelope {
    #[serde(default)]
    success: bool,
    #[serde(default)]
    result: Option<Value>,
    #[serde(default)]
    error: Option<String>,
    #[serde(default)]
    error_details: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecompileStatusResponse {
    #[serde(default)]
    status: String,
    #[serde(default)]
    failed: bool,
    #[serde(default)]
    errors: Option<Vec<String>>,
    #[serde(default)]
    compilation_failed: bool,
}

struct HttpResponse {
    status: u16,
    body: Vec<u8>,
}

fn looks_unknown_command(response: &ExecResponse) -> bool {
    let text = format!(
        "{} {}",
        response.error.as_deref().unwrap_or_default(),
        response.error_details.as_deref().unwrap_or_default()
    )
    .to_ascii_lowercase();
    text.contains("not found") || text.contains("unknown command")
}

fn expected_json(response: HttpResponse, what: &str) -> Result<Value, PipelineError> {
    if response.status == 401 {
        return Err(PipelineError::Unauthorized);
    }
    if !(200..300).contains(&response.status) {
        return Err(PipelineError::Http {
            status: response.status,
            body: String::from_utf8_lossy(&response.body).into_owned(),
        });
    }
    serde_json::from_slice(&response.body)
        .map_err(|error| PipelineError::Protocol(format!("unreadable {what}: {error}")))
}

// Keep one deadline for the whole response, even when the peer trickles bytes.
struct DeadlineReader<'a> {
    stream: TcpStream,
    deadline: Instant,
    cancel: &'a CancellationToken,
}

impl Read for DeadlineReader<'_> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        loop {
            if self.cancel.is_cancelled() {
                return Err(io::Error::other("Cancelled"));
            }
            if Instant::now() >= self.deadline {
                return Err(io::ErrorKind::TimedOut.into());
            }
            match self.stream.read(buf) {
                Err(e) if matches!(e.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut) => continue,
                result => return result,
            }
        }
    }
}

fn invalid_response() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "Invalid or oversized Unity Pipeline response")
}

fn read_http_response(stream: impl Read) -> io::Result<HttpResponse> {
    let mut stream = BufReader::new(stream.take((READ_LIMIT + 128 * 1024) as u64));
    let mut buffer = Vec::new();
    while !buffer.ends_with(b"\r\n\r\n") {
        if stream.by_ref().take(64 * 1024).read_until(b'\n', &mut buffer)? == 0 || buffer.len() > 64 * 1024 {
            return Err(invalid_response());
        }
    }
    let head = std::str::from_utf8(&buffer)
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "response headers are not UTF-8"))?;
    let mut lines = head.split("\r\n");
    let status = lines
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "missing response status"))?;
    let mut content_length = None;
    let mut chunked = false;
    for line in lines {
        let Some((name, value)) = line.split_once(':') else { continue };
        let name = name.trim().to_ascii_lowercase();
        if name == "content-length" {
            content_length = Some(value.trim().parse::<usize>().map_err(|_| invalid_response())?);
        } else if name == "transfer-encoding" && value.to_ascii_lowercase().contains("chunked") {
            chunked = true;
        }
    }
    let mut body = Vec::new();
    if chunked {
        let mut line = String::new();
        loop {
            line.clear();
            stream.by_ref().take(1024).read_line(&mut line)?;
            if !line.ends_with("\r\n") {
                return Err(invalid_response());
            }
            let size = usize::from_str_radix(line.split(';').next().unwrap_or_default().trim(), 16)
                .map_err(|_| invalid_response())?;
            if size == 0 {
                break;
            }
            if size > READ_LIMIT - body.len() {
                return Err(invalid_response());
            }
            let start = body.len();
            body.resize(start + size, 0);
            stream.read_exact(&mut body[start..])?;
            let mut end = [0; 2];
            stream.read_exact(&mut end)?;
            if end != *b"\r\n" {
                return Err(invalid_response());
            }
        }
    } else if let Some(length) = content_length {
        if length > READ_LIMIT {
            return Err(invalid_response());
        }
        body.resize(length, 0);
        stream.read_exact(&mut body)?;
    } else {
        stream.take(READ_LIMIT as u64 + 1).read_to_end(&mut body)?;
        if body.len() > READ_LIMIT {
            return Err(invalid_response());
        }
    }
    Ok(HttpResponse { status, body })
}

fn backoff(delay: &mut Duration) -> Duration {
    let current = *delay;
    *delay = (current * 2).min(MAX_BACKOFF);
    current
}

#[derive(Default)]
struct Inner {
    following: bool,
    state: UnityPipelineState,
    last_connected: Option<Instant>,
    hurry_until: Option<Instant>,
}

pub struct UnityPipeline {
    root: PathBuf,
    sink: SharedSink,
    trusted: Arc<AtomicBool>,
    closed: CancellationToken,
    inner: Mutex<Inner>,
    recompiling: Mutex<()>,
    reported: Mutex<BTreeMap<PathBuf, Vec<Diagnostic>>>,
    wake: Condvar,
}

impl UnityPipeline {
    pub fn new(root: PathBuf, sink: SharedSink, trusted: Arc<AtomicBool>, closed: CancellationToken) -> Arc<Self> {
        Arc::new(Self {
            root,
            sink,
            trusted,
            closed,
            inner: Mutex::default(),
            recompiling: Mutex::default(),
            reported: Mutex::default(),
            wake: Condvar::new(),
        })
    }

    fn allowed(&self) -> bool {
        !self.closed.is_cancelled() && self.trusted.load(Ordering::Acquire)
    }

    /// Starts following the project's pipeline service. Changes arrive as `IdeEvent::UnityPipeline`.
    pub fn follow(self: &Arc<Self>) -> UnityPipelineState {
        if !self.allowed() || !super::is_project(&self.root) {
            return UnityPipelineState::NotConnected;
        }
        let mut inner = self.inner.lock();
        if !inner.following {
            let this = self.clone();
            match std::thread::Builder::new().name("unity-pipeline".into()).spawn(move || this.run()) {
                Ok(_) => inner.following = true,
                Err(error) => tracing::warn!(%error, "cannot follow the Unity Pipeline service"),
            }
        }
        inner.state
    }

    /// Triggers a script recompile, waits for Unity to finish (including a domain reload), publishes
    /// compiler errors to Problems and returns the outcome.
    pub fn recompile_scripts(&self, cancel: &CancellationToken) -> IdeResult<UnityRecompileResult> {
        if !self.allowed() || !super::is_project(&self.root) {
            return Err(IdeError::unavailable("Open this project in the Unity Editor"));
        }
        let _guard =
            self.recompiling.try_lock().ok_or_else(|| IdeError::unavailable("Unity is already recompiling scripts"))?;
        self.check_request(cancel)?;
        let mut client = PipelineClient::for_project(&self.root)
            .ok_or_else(|| IdeError::unavailable("Open this project in the Unity Editor"))?;
        client.cancel = cancel.clone();
        let status = client.status();
        self.check_request(cancel)?;
        if status
            .map_err(PipelineError::into_ide)?
            .project_path
            .as_deref()
            .is_some_and(|path| !same_folder(&self.root, Path::new(path)))
        {
            return Err(IdeError::unavailable("Open this project in the Unity Editor"));
        }
        let trigger = client.exec_first(&["script recompile", "recompile"], json!({}));
        self.check_request(cancel)?;
        match trigger {
            Ok(response) => {
                let status = result_status(&response.result);
                if response.success && status.as_deref() == Some("up_to_date") {
                    self.publish_compiler_errors(&[]);
                    self.hurry();
                    return Ok(UnityRecompileResult::UpToDate);
                }
                if !response.success && status.as_deref() != Some("failed") {
                    return Err(PipelineError::Command(response.message()).into_ide());
                }
            }
            // A successful compile reloads the domain before the trigger request can answer.
            Err(PipelineError::Transport(_)) => {}
            Err(error) => return Err(error.into_ide()),
        }
        self.publish_compiler_errors(&[]);
        self.hurry();
        self.poll_recompile(cancel)
    }

    fn check_request(&self, cancel: &CancellationToken) -> IdeResult<()> {
        if cancel.is_cancelled() || !self.allowed() {
            return Err(IdeError::cancelled());
        }
        Ok(())
    }

    fn poll_recompile(&self, cancel: &CancellationToken) -> IdeResult<UnityRecompileResult> {
        let deadline = Instant::now() + RECOMPILE_TIMEOUT;
        let mut retry = RECOMPILE_POLL;
        loop {
            self.check_request(cancel)?;
            if Instant::now() >= deadline {
                return Err(IdeError::new(ErrorKind::TimedOut, "Unity did not finish recompiling scripts"));
            }
            let response = PipelineClient::for_project(&self.root).map(|mut client| {
                client.cancel = cancel.clone();
                client.recompile_status()
            });
            self.check_request(cancel)?;
            let status = match response {
                Some(Ok(status)) => status,
                Some(Err(PipelineError::Unavailable(_) | PipelineError::Transport(_))) | None => {
                    self.wait(backoff(&mut retry), cancel)?;
                    continue;
                }
                Some(Err(error)) => return Err(error.into_ide()),
            };
            retry = RECOMPILE_POLL;
            match status.status.as_str() {
                "completed" | "up_to_date" => {
                    let errors = status.errors;
                    self.publish_compiler_errors(&errors);
                    self.hurry();
                    let failed = status.failed || status.compilation_failed;
                    if failed {
                        return Ok(UnityRecompileResult::Failed { errors: errors.len() as u32 });
                    }
                    return Ok(if status.status == "up_to_date" {
                        UnityRecompileResult::UpToDate
                    } else {
                        UnityRecompileResult::Completed
                    });
                }
                "failed" => {
                    let errors = status.errors;
                    self.publish_compiler_errors(&errors);
                    self.hurry();
                    return Ok(UnityRecompileResult::Failed { errors: errors.len() as u32 });
                }
                "idle" | "triggered" | "compiling" => {}
                other => tracing::debug!(status = other, "unknown Unity recompile status"),
            }
            self.wait(RECOMPILE_POLL, cancel)?;
        }
    }

    fn hurry(&self) {
        let mut inner = self.inner.lock();
        inner.hurry_until = Some(Instant::now() + HURRY);
        self.wake.notify_one();
    }

    fn wait(&self, duration: Duration, cancel: &CancellationToken) -> IdeResult<()> {
        let end = Instant::now() + duration;
        while Instant::now() < end {
            self.check_request(cancel)?;
            std::thread::sleep(end.saturating_duration_since(Instant::now()).min(RECOMPILE_POLL));
        }
        Ok(())
    }

    fn publish_compiler_errors(&self, messages: &[String]) {
        let wanted = compiler_diagnostics(&self.root, messages);
        let changes = {
            let mut reported = self.reported.lock();
            let mut changes = Vec::new();
            for path in reported.keys() {
                if !wanted.contains_key(path) {
                    changes.push((path.clone(), Vec::new()));
                }
            }
            for (path, items) in &wanted {
                if reported.get(path) != Some(items) {
                    changes.push((path.clone(), items.clone()));
                }
            }
            *reported = wanted;
            changes
        };
        for (path, items) in changes {
            self.sink.emit(IdeEvent::Diagnostics { path: path.into(), source: DIAGNOSTICS_SOURCE.into(), items });
        }
    }

    fn probe(root: &Path) -> Probe {
        match discover(root) {
            Discovery::WrongProject => Probe::WrongProject,
            Discovery::Missing => Probe::Unavailable,
            Discovery::Ready(client) => match client.status() {
                Ok(status) => {
                    if let Some(path) = status.project_path.as_deref()
                        && !same_folder(root, Path::new(path))
                    {
                        return Probe::WrongProject;
                    }
                    Probe::Connected(UnityPipelineState::Connected {
                        play_mode: status.play_mode,
                        compiling: status.compiling,
                        domain_reload: status.domain_reload,
                    })
                }
                Err(_) => Probe::Unavailable,
            },
        }
    }

    fn run(&self) {
        let mut retry = POLL_FAST;
        while !self.closed.is_cancelled() {
            if !self.allowed() {
                let mut inner = self.inner.lock();
                let changed = inner.state != UnityPipelineState::NotConnected;
                *inner = Inner::default();
                if changed {
                    parking_lot::MutexGuard::unlocked(&mut inner, || {
                        self.sink.emit(IdeEvent::UnityPipeline { state: UnityPipelineState::NotConnected });
                    });
                }
                return;
            }
            let probe = Self::probe(&self.root);
            let mut inner = self.inner.lock();
            if !self.allowed() {
                let changed = inner.state != UnityPipelineState::NotConnected;
                *inner = Inner::default();
                if changed {
                    parking_lot::MutexGuard::unlocked(&mut inner, || {
                        self.sink.emit(IdeEvent::UnityPipeline { state: UnityPipelineState::NotConnected });
                    });
                }
                return;
            }
            let now = Instant::now();
            let state = match probe {
                Probe::Connected(state) => {
                    inner.last_connected = Some(now);
                    state
                }
                Probe::WrongProject => {
                    inner.last_connected = None;
                    UnityPipelineState::NotConnected
                }
                Probe::Unavailable => {
                    if inner.last_connected.is_some_and(|at| now.duration_since(at) < RECONNECT) {
                        UnityPipelineState::Reconnecting
                    } else {
                        inner.last_connected = None;
                        UnityPipelineState::NotConnected
                    }
                }
            };
            let changed = std::mem::replace(&mut inner.state, state) != state;
            if changed {
                parking_lot::MutexGuard::unlocked(&mut inner, || self.sink.emit(IdeEvent::UnityPipeline { state }));
            }
            let hurry = inner.hurry_until.is_some_and(|until| until > now);
            let wait = if matches!(state, UnityPipelineState::Connected { .. }) {
                retry = POLL_FAST;
                if hurry { POLL_FAST } else { POLL }
            } else {
                backoff(&mut retry)
            };
            self.wake.wait_for(&mut inner, wait);
        }
    }
}

enum Probe {
    Connected(UnityPipelineState),
    WrongProject,
    Unavailable,
}

fn result_status(result: &Value) -> Option<String> {
    let value =
        if let Value::String(text) = result { serde_json::from_str::<Value>(text).ok()? } else { result.clone() };
    value.get("status")?.as_str().map(str::to_owned)
}

/// Parses C# compiler messages from the pipeline into per-file Problems diagnostics.
pub fn compiler_diagnostics(root: &Path, messages: &[String]) -> BTreeMap<PathBuf, Vec<Diagnostic>> {
    let mut files: BTreeMap<PathBuf, Vec<Diagnostic>> = BTreeMap::new();
    for message in messages.iter().take(4096).filter(|message| message.len() <= 16 * 1024) {
        let Some((path, diagnostic)) = parse_compiler_message(root, message) else { continue };
        files.entry(path).or_default().push(diagnostic);
    }
    files
}

fn parse_compiler_message(root: &Path, message: &str) -> Option<(PathBuf, Diagnostic)> {
    let message = message.trim_end_matches(['\r', '\n']);
    let (raw_path, line, column, rest) = split_location(message)?;
    let raw_path = raw_path.trim().trim_matches('"');
    if raw_path.is_empty() {
        return None;
    }
    let (severity, code, text) = parse_message_body(rest)?;
    let path = resolve_path(root, raw_path);
    let line = line.saturating_sub(1);
    let column = column.saturating_sub(1);
    let start = Pos::new(line, column);
    let range = Range::new(start, Pos::new(line, column.saturating_add(1)));
    Some((
        path,
        Diagnostic {
            range,
            severity,
            message: text,
            source: Some(DIAGNOSTICS_SOURCE.to_owned()),
            code,
            unnecessary: false,
            deprecated: false,
            server: Some(DIAGNOSTICS_SOURCE.to_owned()),
        },
    ))
}

fn split_location(message: &str) -> Option<(&str, u32, u32, &str)> {
    for (index, _) in message.match_indices('(').take(32) {
        let rest = &message[index + 1..];
        let Some((coordinates, after)) = rest.split_once("): ") else { continue };
        let Some((line, column)) = coordinates.split_once(',') else { continue };
        let (Ok(line), Ok(column)) = (line.trim().parse::<u32>(), column.trim().parse::<u32>()) else { continue };
        return Some((&message[..index], line, column, after));
    }
    None
}

fn parse_message_body(rest: &str) -> Option<(Severity, Option<String>, String)> {
    let rest = rest.trim_start();
    let word_end = rest.find(|c: char| c.is_whitespace() || c == ':')?;
    let severity = match rest[..word_end].to_ascii_lowercase().as_str() {
        "error" => Severity::Error,
        "warning" => Severity::Warning,
        "info" => Severity::Info,
        _ => return None,
    };
    let rest = rest[word_end..].trim_start();
    let rest = rest.strip_prefix(':').unwrap_or(rest).trim_start();
    let (code, text) = match rest.split_once(':') {
        Some((head, tail)) if looks_like_code(head.trim()) => (Some(head.trim().to_owned()), tail.trim().to_owned()),
        _ => (None, rest.trim().to_owned()),
    };
    (!text.is_empty()).then_some((severity, code, text))
}

fn looks_like_code(text: &str) -> bool {
    !text.is_empty()
        && text.chars().all(|c| c.is_ascii_alphanumeric())
        && text.chars().any(|c| c.is_ascii_digit())
        && text.chars().any(|c| c.is_ascii_alphabetic())
}

fn resolve_path(root: &Path, raw: &str) -> PathBuf {
    let bytes = raw.as_bytes();
    let absolute = bytes.first() == Some(&b'/')
        || (bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && matches!(bytes[2], b'\\' | b'/'));
    if absolute { PathBuf::from(raw) } else { root.join(raw) }
}

#[cfg(test)]
mod tests;
