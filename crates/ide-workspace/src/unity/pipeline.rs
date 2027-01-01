//! The running Unity Editor's `com.unity.pipeline` service.
//!
//! The Editor writes a descriptor to `Library/Pipeline/.unity-pipeline-port` carrying its loopback
//! HTTP port and bearer token. Status polls and commands use that bearer-authenticated API. The
//! token outlives domain reloads, but the server and descriptor disappear while the Editor
//! reloads; clients reconnect by reading the descriptor again.

use super::console::{self, CONSOLE_DIAGNOSTICS_SOURCE, ConsolePoll, ConsoleTracker};
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use ide_core::error::ErrorKind;
use ide_core::event::{
    UnityPipelineState, UnityPlayMode, UnityRecompileResult, UnityScreenshot, UnityScreenshotView, UnityTestCase,
    UnityTestLocation, UnityTestMode, UnityTestOutcome, UnityTestRun, UnityTestRunStatus, UnityTestSummary,
};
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
/// The producer name of failed Unity test diagnostics in Problems.
pub const TEST_DIAGNOSTICS_SOURCE: &str = "unity-tests";
/// Folder under the IDE-managed temporary directory where captured screenshots are kept.
pub const SCREENSHOT_DIR: &str = "unity-screenshots";

const CONNECT: Duration = Duration::from_millis(500);
const STATUS_TIMEOUT: Duration = Duration::from_secs(2);
const EXEC_TIMEOUT: Duration = Duration::from_secs(15);
const IO_SLICE: Duration = Duration::from_millis(150);
const MAX_BACKOFF: Duration = Duration::from_secs(4);
const CAPTURE_TIMEOUT: Duration = Duration::from_secs(30);
const READ_LIMIT: usize = 16 * 1024 * 1024;
const MAX_SCREENSHOT_BYTES: usize = 64 * 1024 * 1024;
/// Enough for the base64-encoded largest screenshot plus the JSON result envelope.
const CAPTURE_READ_LIMIT: usize = MAX_SCREENSHOT_BYTES.div_ceil(3) * 4 + 1024 * 1024;
const PNG_SIGNATURE: &[u8] = b"\x89PNG\r\n\x1a\n";

const POLL: Duration = Duration::from_secs(1);
/// Poll faster after a command and while the Editor reloads.
const POLL_FAST: Duration = Duration::from_millis(250);
const HURRY: Duration = Duration::from_secs(3);
/// A domain reload or Editor restart may take this long before the service is considered gone.
const RECONNECT: Duration = Duration::from_secs(60);
const RECOMPILE_POLL: Duration = Duration::from_millis(100);
const RECOMPILE_TIMEOUT: Duration = Duration::from_secs(120);
const TEST_POLL: Duration = Duration::from_millis(100);
/// How long a test run may take, including the grace window for an Editor reload.
const TEST_RUN_TIMEOUT: Duration = Duration::from_secs(360);
const TEST_COMMAND_TIMEOUT_SECS: u32 = 300;
/// How many recent Console entries the initial poll requests.
const CONSOLE_TAIL: usize = 200;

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

/// Raw PNG bytes captured from the Unity Editor.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CapturedImage {
    pub bytes: Vec<u8>,
    pub width: u32,
    pub height: u32,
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
    Timeout(String),
    Cancelled,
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
            Self::Timeout(message) => write!(f, "{message}"),
            Self::Cancelled => write!(f, "Cancelled"),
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
            Self::Timeout(message) => IdeError::new(ErrorKind::TimedOut, message),
            Self::Cancelled => IdeError::cancelled(),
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
    root: PathBuf,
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
    a == b || matches!((ide_core::canonicalize(a), ide_core::canonicalize(b)), (Ok(a), Ok(b)) if a == b)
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
    Discovery::Ready(PipelineClient { port, token, cancel: CancellationToken::new(), root: root.to_path_buf() })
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
        let response = self.request("GET", "/api/editor_status", None, STATUS_TIMEOUT, READ_LIMIT)?;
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
        self.exec_with_timeout(command, parameters, EXEC_TIMEOUT)
    }

    fn exec_with_timeout(
        &self,
        command: &str,
        parameters: Value,
        timeout: Duration,
    ) -> Result<ExecResponse, PipelineError> {
        self.exec_with_limit(command, parameters, timeout, READ_LIMIT)
    }

    fn exec_with_limit(
        &self,
        command: &str,
        parameters: Value,
        timeout: Duration,
        read_limit: usize,
    ) -> Result<ExecResponse, PipelineError> {
        let body = json!({ "command": command, "parameters": parameters }).to_string();
        let response = self.request("POST", "/api/exec", Some(body.as_bytes()), timeout, read_limit)?;
        if response.status == 401 {
            return Err(PipelineError::Unauthorized);
        }
        if response.status == 504 {
            return Err(PipelineError::Timeout("The Unity Editor did not respond in time".to_owned()));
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

    /// Starts an asynchronous Unity test run and returns its structured start response.
    pub fn start_tests(&self, mode: UnityTestMode, filter: Option<&str>) -> Result<Value, PipelineError> {
        let mut parameters = json!({
            "mode": test_mode_name(mode),
            "filter_type": "testName",
            "include_explicit": false,
            "async_tests": true,
            "timeout": TEST_COMMAND_TIMEOUT_SECS,
        });
        if let Some(filter) = filter.map(str::trim).filter(|filter| !filter.is_empty()) {
            parameters["filter"] = json!(filter);
        }
        let response = self.exec_first(&["script run_tests", "run_tests"], parameters)?;
        checked_result(response)
    }

    /// Reads the current asynchronous test run status.
    pub fn test_status(&self) -> Result<Value, PipelineError> {
        let response = self.exec_first(&["script test_status", "test_status"], json!({}))?;
        checked_result(response)
    }

    /// Reads captured Console entries newer than `since` in `since_session`.
    pub fn console_entries(
        &self,
        since: Option<u64>,
        since_session: Option<&str>,
        tail: usize,
    ) -> Result<ConsolePoll, PipelineError> {
        let mut parameters = json!({ "tail": tail.max(1), "level": "log" });
        if let Some(since) = since {
            parameters["since"] = json!(since);
        }
        if let Some(session) = since_session.filter(|session| !session.is_empty()) {
            parameters["since-session"] = json!(session);
        }
        let response = self.exec("console get", parameters)?;
        let value = checked_result(response)?;
        Ok(console::parse_console_poll(&self.root, &value))
    }

    /// Captures the selected Editor view as a PNG.
    pub fn capture(&self, view: UnityScreenshotView) -> Result<CapturedImage, PipelineError> {
        self.capture_with_timeout(view, CAPTURE_TIMEOUT)
    }

    fn capture_with_timeout(
        &self,
        view: UnityScreenshotView,
        timeout: Duration,
    ) -> Result<CapturedImage, PipelineError> {
        let command = match view {
            UnityScreenshotView::Game => "capture game_view",
            UnityScreenshotView::Scene => "capture scene_view",
        };
        let response =
            self.exec_with_limit(command, json!({}), timeout, CAPTURE_READ_LIMIT).map_err(|error| match error {
                PipelineError::Timeout(_) => PipelineError::Timeout(format!(
                    "Unity did not finish capturing the {} view in time",
                    view_label(view)
                )),
                other => other,
            })?;
        let value = checked_result(response)?;
        parse_capture_response(view, &value)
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
        read_limit: usize,
    ) -> Result<HttpResponse, PipelineError> {
        if self.cancel.is_cancelled() {
            return Err(PipelineError::Cancelled);
        }
        let deadline = Instant::now() + timeout;
        let address = SocketAddr::from((Ipv4Addr::LOCALHOST, self.port));
        let mut stream = TcpStream::connect_timeout(&address, CONNECT).map_err(|error| {
            if self.cancel.is_cancelled() {
                PipelineError::Cancelled
            } else {
                PipelineError::Unavailable(error.to_string())
            }
        })?;
        stream
            .set_read_timeout(Some(IO_SLICE))
            .and_then(|()| stream.set_write_timeout(Some(CONNECT)))
            .map_err(|error| request_error(error, &self.cancel))?;
        if self.cancel.is_cancelled() {
            return Err(PipelineError::Cancelled);
        }
        let mut request = format!(
            "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {}\r\nAccept: application/json\r\nConnection: close\r\n",
            self.port, self.token
        );
        if let Some(body) = body {
            request.push_str("Content-Type: application/json\r\n");
            request.push_str(&format!("Content-Length: {}\r\n", body.len()));
        }
        request.push_str("\r\n");
        let mut payload = request.into_bytes();
        if let Some(body) = body {
            payload.extend_from_slice(body);
        }
        stream.write_all(&payload).map_err(|error| request_error(error, &self.cancel))?;
        stream.flush().map_err(|error| request_error(error, &self.cancel))?;
        read_http_response(DeadlineReader { stream, deadline, cancel: &self.cancel }, read_limit)
            .map_err(|error| request_error(error, &self.cancel))
    }
}

fn request_error(error: io::Error, cancel: &CancellationToken) -> PipelineError {
    if cancel.is_cancelled() {
        PipelineError::Cancelled
    } else if matches!(error.kind(), io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock) {
        PipelineError::Timeout("The Unity Editor did not respond in time".to_owned())
    } else if error.kind() == io::ErrorKind::InvalidData && error.to_string() == "response body is too large" {
        PipelineError::Protocol(error.to_string())
    } else {
        PipelineError::Transport(error.to_string())
    }
}

fn view_label(view: UnityScreenshotView) -> &'static str {
    match view {
        UnityScreenshotView::Game => "Game",
        UnityScreenshotView::Scene => "Scene",
    }
}

fn view_slug(view: UnityScreenshotView) -> &'static str {
    match view {
        UnityScreenshotView::Game => "game",
        UnityScreenshotView::Scene => "scene",
    }
}

fn parse_capture_response(view: UnityScreenshotView, value: &Value) -> Result<CapturedImage, PipelineError> {
    parse_capture_response_with_limit(view, value, MAX_SCREENSHOT_BYTES)
}

fn parse_capture_response_with_limit(
    view: UnityScreenshotView,
    value: &Value,
    max_bytes: usize,
) -> Result<CapturedImage, PipelineError> {
    let label = view_label(view);
    if let Some(encoding) = field_str(value, &["encoding"]).map(str::trim).filter(|encoding| !encoding.is_empty())
        && !encoding.eq_ignore_ascii_case("png")
    {
        return Err(PipelineError::Protocol(format!("unsupported {label} view screenshot encoding {encoding:?}")));
    }
    let base64 = field_str(value, &["base64"])
        .map(str::trim)
        .filter(|data| !data.is_empty())
        .ok_or_else(|| PipelineError::Protocol(format!("the {label} view capture response contained no image")))?;
    let max_encoded = max_bytes.div_ceil(3) * 4;
    if base64.len() > max_encoded {
        return Err(PipelineError::Protocol(format!("the {label} view screenshot is too large")));
    }
    let bytes = STANDARD
        .decode(base64)
        .map_err(|error| PipelineError::Protocol(format!("invalid {label} view screenshot image data: {error}")))?;
    if bytes.is_empty() || !bytes.starts_with(PNG_SIGNATURE) {
        return Err(PipelineError::Protocol(format!("the {label} view screenshot is not a valid PNG image")));
    }
    if bytes.len() > max_bytes {
        return Err(PipelineError::Protocol(format!("the {label} view screenshot is too large")));
    }
    Ok(CapturedImage {
        bytes,
        width: field_u32(value, &["width"]).unwrap_or(0),
        height: field_u32(value, &["height"]).unwrap_or(0),
    })
}

fn save_screenshot(view: UnityScreenshotView, bytes: &[u8]) -> io::Result<PathBuf> {
    let dir = ide_core::private_temp::dir(SCREENSHOT_DIR)?;
    let path = dir.join(format!("unity-{}-{}.png", view_slug(view), uuid::Uuid::new_v4().simple()));
    ide_core::private_temp::write_private(&path, bytes)?;
    Ok(path)
}

fn screenshot_save_error(error: io::Error) -> IdeError {
    let mut error = IdeError::from(error);
    error.message = format!("Cannot save the Unity screenshot: {}", error.message);
    error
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

fn test_mode_name(mode: UnityTestMode) -> &'static str {
    match mode {
        UnityTestMode::EditMode => "editor",
        UnityTestMode::PlayMode => "playmode",
    }
}

fn decode_result(result: &Value) -> Value {
    match result {
        Value::String(text) => serde_json::from_str::<Value>(text).unwrap_or_else(|_| result.clone()),
        other => other.clone(),
    }
}

fn checked_result(response: ExecResponse) -> Result<Value, PipelineError> {
    if !response.success {
        return Err(PipelineError::Command(response.message()));
    }
    let value = decode_result(&response.result);
    if field(&value, &["success"]).and_then(Value::as_bool) == Some(false) {
        let message = field_error_message(&value).unwrap_or_else(|| response.message());
        return Err(PipelineError::Command(message));
    }
    Ok(value)
}

fn field_error_message(value: &Value) -> Option<String> {
    let error = field_str(value, &["error"]).map(str::trim).filter(|error| !error.is_empty());
    let details =
        field_str(value, &["errorDetails", "error_details"]).map(str::trim).filter(|details| !details.is_empty());
    match (error, details) {
        (Some(error), Some(details)) if details != error => Some(format!("{error}: {details}")),
        (Some(error), _) => Some(error.to_owned()),
        (None, Some(details)) => Some(details.to_owned()),
        (None, None) => {
            field_str(value, &["message"]).map(str::trim).filter(|message| !message.is_empty()).map(str::to_owned)
        }
    }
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

fn response_too_large() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "response body is too large")
}

fn read_http_response(stream: impl Read, limit: usize) -> io::Result<HttpResponse> {
    let mut stream = BufReader::new(stream.take(limit.saturating_add(128 * 1024) as u64));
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
            if size > limit.saturating_sub(body.len()) {
                return Err(response_too_large());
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
        if length > limit {
            return Err(response_too_large());
        }
        body.resize(length, 0);
        stream.read_exact(&mut body)?;
    } else {
        stream.by_ref().take(limit as u64 + 1).read_to_end(&mut body)?;
        if body.len() > limit {
            return Err(response_too_large());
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
    reported_tests: Mutex<BTreeMap<PathBuf, Vec<Diagnostic>>>,
    console_tracker: Mutex<ConsoleTracker>,
    reported_console: Mutex<BTreeMap<PathBuf, Vec<Diagnostic>>>,
    test_running: AtomicBool,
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
            reported_tests: Mutex::default(),
            console_tracker: Mutex::default(),
            reported_console: Mutex::default(),
            test_running: AtomicBool::new(false),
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
            Err(PipelineError::Transport(_) | PipelineError::Timeout(_)) => {}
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

    /// Captures the selected Unity Editor view into IDE-managed temporary storage, outside the
    /// project, so the image viewer can open it without writing into the workspace.
    pub fn capture_screenshot(&self, view: UnityScreenshotView) -> IdeResult<UnityScreenshot> {
        self.capture_screenshot_with_cancel(view, &CancellationToken::new())
    }

    /// Like [`capture_screenshot`], stopping the pipeline request when `cancel` is cancelled.
    pub fn capture_screenshot_with_cancel(
        &self,
        view: UnityScreenshotView,
        cancel: &CancellationToken,
    ) -> IdeResult<UnityScreenshot> {
        if !self.allowed() || !super::is_project(&self.root) {
            return Err(IdeError::unavailable("Open this project in the Unity Editor"));
        }
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let mut client = PipelineClient::for_project(&self.root)
            .ok_or_else(|| IdeError::unavailable("No Unity Editor Pipeline service has this project open"))?;
        client.cancel = cancel.clone();
        let image = client.capture(view).map_err(|error| match error {
            PipelineError::Unavailable(_) => {
                IdeError::unavailable("The Unity Editor is not running or its Pipeline service is not reachable")
            }
            other => other.into_ide(),
        })?;
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let path = save_screenshot(view, &image.bytes).map_err(screenshot_save_error)?;
        Ok(UnityScreenshot { view, path: path.into(), width: image.width, height: image.height })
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

    /// Runs the requested Unity test suite asynchronously, follows its progress through Editor
    /// reloads and publishes failed tests to Problems.
    pub fn run_tests(&self, mode: UnityTestMode, filter: Option<String>) -> IdeResult<UnityTestRun> {
        self.run_tests_with_cancel(mode, filter, &CancellationToken::new())
    }

    /// Like [`run_tests`], stopping the Editor run when `cancel` is cancelled.
    pub fn run_tests_with_cancel(
        &self,
        mode: UnityTestMode,
        filter: Option<String>,
        cancel: &CancellationToken,
    ) -> IdeResult<UnityTestRun> {
        self.run_tests_until(mode, filter, cancel, TEST_RUN_TIMEOUT, RECONNECT)
    }

    fn run_tests_until(
        &self,
        mode: UnityTestMode,
        filter: Option<String>,
        cancel: &CancellationToken,
        timeout: Duration,
        reconnect: Duration,
    ) -> IdeResult<UnityTestRun> {
        if !self.allowed() || !super::is_project(&self.root) {
            return Err(IdeError::unavailable("Open this project in the Unity Editor"));
        }
        let filter = filter.map(|filter| filter.trim().to_owned()).filter(|filter| !filter.is_empty());
        if self.test_running.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire).is_err() {
            return Err(IdeError::invalid("Unity tests are already running"));
        }
        struct RunningGuard<'a>(&'a AtomicBool);
        impl Drop for RunningGuard<'_> {
            fn drop(&mut self) {
                self.0.store(false, Ordering::Release);
            }
        }
        let _guard = RunningGuard(&self.test_running);

        let mut client = PipelineClient::for_project(&self.root)
            .ok_or_else(|| IdeError::unavailable("No Unity Editor Pipeline service has this project open"))?;
        client.cancel = cancel.clone();
        let mut run = UnityTestRun {
            mode,
            filter: filter.clone(),
            status: UnityTestRunStatus::Running,
            summary: UnityTestSummary::default(),
            results: Vec::new(),
            duration_ms: 0,
            message: None,
        };
        self.publish_test_errors(&[]);
        self.emit_tests(&run);
        if cancel.is_cancelled() || self.closed.is_cancelled() {
            return self.cancel_test_run(run);
        }

        let started_at = Instant::now();
        let trigger = match client.start_tests(mode, filter.as_deref()) {
            Ok(value) => value,
            Err(error) => {
                if cancel.is_cancelled() || self.closed.is_cancelled() {
                    return self.cancel_test_run(run);
                }
                let message = error.to_string();
                return self.fail_test_run(&run, message.clone(), error.into_ide());
            }
        };
        if let Some(payload) = completed_trigger_payload(&trigger) {
            return self.finish_test_run(run, parse_test_payload(&self.root, &payload));
        }

        let mut last_seen = Instant::now();
        loop {
            if cancel.is_cancelled() || self.closed.is_cancelled() {
                return self.cancel_test_run(run);
            }
            if !self.allowed() || !super::is_project(&self.root) {
                let message = "Unity controls are disabled in Restricted Mode.";
                return self.fail_test_run(&run, message.to_owned(), IdeError::unavailable(message));
            }
            if started_at.elapsed() >= timeout {
                let message = "Unity did not finish running tests";
                return self.fail_test_run(&run, message.to_owned(), IdeError::new(ErrorKind::TimedOut, message));
            }

            let mut status = None;
            if let Some(mut client) = PipelineClient::for_project(&self.root) {
                client.cancel = cancel.clone();
                match client.test_status() {
                    Ok(value) => {
                        last_seen = Instant::now();
                        status = Some(value);
                    }
                    Err(error) => tracing::debug!(%error, "Unity Pipeline test status unavailable"),
                }
            }
            if let Some(value) = status {
                let payload = parse_test_payload(&self.root, &value);
                match payload.status.to_ascii_lowercase().as_str() {
                    "running" | "" => {
                        if apply_test_progress(&mut run, &payload) {
                            self.publish_test_errors(&run.results);
                            self.emit_tests(&run);
                        }
                    }
                    "completed" => return self.finish_test_run(run, payload),
                    "cancelled" | "canceled" => {
                        apply_test_progress(&mut run, &payload);
                        run.status = UnityTestRunStatus::Cancelled;
                        run.message = Some(payload.message.unwrap_or_else(|| "Test run cancelled.".to_owned()));
                        self.publish_test_errors(&run.results);
                        self.emit_tests(&run);
                        return Ok(run);
                    }
                    "error" | "failed" => {
                        let message = payload
                            .message
                            .or_else(|| field_error_message(&value))
                            .unwrap_or_else(|| "Unity tests failed".to_owned());
                        return self.fail_test_run(&run, message.clone(), IdeError::unavailable(message));
                    }
                    "no_tests" => {
                        let message = "Unity did not start the tests".to_owned();
                        return self.fail_test_run(&run, message.clone(), IdeError::unavailable(message));
                    }
                    other => tracing::debug!(status = other, "unknown Unity test status"),
                }
            } else if last_seen.elapsed() >= reconnect {
                let message = "The Unity Editor disconnected before the tests finished".to_owned();
                return self.fail_test_run(&run, message.clone(), IdeError::unavailable(message));
            }
            self.wait_for_test(TEST_POLL, cancel);
        }
    }

    fn finish_test_run(&self, mut run: UnityTestRun, status: TestStatus) -> IdeResult<UnityTestRun> {
        run.status = UnityTestRunStatus::Completed;
        if !status.results.is_empty() || run.results.is_empty() {
            run.summary = status.summary;
            run.results = status.results;
        }
        run.duration_ms = status.duration_ms;
        run.message = status.message;
        self.publish_test_errors(&run.results);
        self.hurry();
        self.emit_tests(&run);
        Ok(run)
    }

    fn cancel_test_run(&self, mut run: UnityTestRun) -> IdeResult<UnityTestRun> {
        run.status = UnityTestRunStatus::Cancelled;
        if run.message.is_none() {
            run.message = Some("Test run cancelled.".to_owned());
        }
        self.hurry();
        self.emit_tests(&run);
        Ok(run)
    }

    fn fail_test_run(&self, run: &UnityTestRun, message: String, error: IdeError) -> IdeResult<UnityTestRun> {
        let mut failed = run.clone();
        failed.status = UnityTestRunStatus::Failed;
        failed.message = Some(message);
        self.emit_tests(&failed);
        Err(error)
    }

    fn emit_tests(&self, run: &UnityTestRun) {
        self.sink.emit(IdeEvent::UnityTests { run: run.clone() });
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

    /// Waits for the next test poll, waking early when the run or the project is cancelled.
    fn wait_for_test(&self, duration: Duration, cancel: &CancellationToken) {
        let end = Instant::now() + duration;
        while Instant::now() < end {
            if cancel.is_cancelled() || self.closed.is_cancelled() {
                break;
            }
            std::thread::sleep(end.saturating_duration_since(Instant::now()).min(Duration::from_millis(20)));
        }
    }

    fn publish_compiler_errors(&self, messages: &[String]) {
        let wanted = compiler_diagnostics(&self.root, messages);
        self.publish_diagnostics(&self.reported, DIAGNOSTICS_SOURCE, wanted);
    }

    fn publish_test_errors(&self, results: &[UnityTestCase]) {
        let wanted = test_diagnostics(&self.root, results);
        self.publish_diagnostics(&self.reported_tests, TEST_DIAGNOSTICS_SOURCE, wanted);
    }

    fn poll_console(&self) {
        let Some(client) = PipelineClient::for_project(&self.root) else { return };
        let (cursor, session) = {
            let tracker = self.console_tracker.lock();
            tracker.request()
        };
        let poll = match client.console_entries(cursor, session.as_deref(), CONSOLE_TAIL) {
            Ok(poll) => poll,
            Err(error) => {
                tracing::debug!(%error, "Unity Pipeline console unavailable");
                return;
            }
        };
        if !self.allowed() {
            return;
        }
        let update = {
            let mut tracker = self.console_tracker.lock();
            tracker.apply(&self.root, poll)
        };
        if !update.entries.is_empty() {
            self.sink.emit(IdeEvent::UnityConsole { entries: update.entries });
        }
        self.publish_diagnostics(&self.reported_console, CONSOLE_DIAGNOSTICS_SOURCE, update.diagnostics);
    }

    fn publish_diagnostics(
        &self,
        reported: &Mutex<BTreeMap<PathBuf, Vec<Diagnostic>>>,
        source: &str,
        wanted: BTreeMap<PathBuf, Vec<Diagnostic>>,
    ) {
        let changes = {
            let mut reported = reported.lock();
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
            self.sink.emit(IdeEvent::Diagnostics { path: path.into(), source: source.to_owned(), items });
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
            let connected = matches!(state, UnityPipelineState::Connected { .. });
            drop(inner);
            if connected && self.allowed() {
                self.poll_console();
            }
            let mut inner = self.inner.lock();
            let hurry = inner.hurry_until.is_some_and(|until| until > Instant::now());
            let wait = if connected {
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

struct TestStatus {
    status: String,
    summary: UnityTestSummary,
    results: Vec<UnityTestCase>,
    duration_ms: u64,
    message: Option<String>,
}

fn field<'a>(value: &'a Value, names: &[&str]) -> Option<&'a Value> {
    let object = value.as_object()?;
    for name in names {
        if let Some(found) = object.get(*name) {
            return Some(found);
        }
    }
    object.iter().find(|(key, _)| names.iter().any(|name| key.eq_ignore_ascii_case(name))).map(|(_, value)| value)
}

fn field_str<'a>(value: &'a Value, names: &[&str]) -> Option<&'a str> {
    field(value, names).and_then(Value::as_str)
}

fn field_u32(value: &Value, names: &[&str]) -> Option<u32> {
    field(value, names).and_then(Value::as_u64).and_then(|number| u32::try_from(number).ok())
}

fn field_f64(value: &Value, names: &[&str]) -> Option<f64> {
    field(value, names).and_then(Value::as_f64)
}

fn seconds_to_ms(seconds: f64) -> u64 {
    (seconds.max(0.0) * 1000.0).round() as u64
}

/// Folds partial results and counts from a running status poll into the run snapshot.
fn apply_test_progress(run: &mut UnityTestRun, progress: &TestStatus) -> bool {
    let before = run.clone();
    if !progress.results.is_empty() && progress.results != run.results {
        run.results.clone_from(&progress.results);
    }
    if progress.summary != UnityTestSummary::default() && progress.summary != run.summary {
        run.summary = progress.summary;
    }
    if progress.duration_ms > 0 && progress.duration_ms != run.duration_ms {
        run.duration_ms = progress.duration_ms;
    }
    if progress.message.is_some() && progress.message != run.message {
        run.message.clone_from(&progress.message);
    }
    *run != before
}

fn completed_trigger_payload(trigger: &Value) -> Option<Value> {
    let nested = field(trigger, &["result"]).filter(|value| value.is_object());
    for candidate in std::iter::once(trigger).chain(nested) {
        let status = field_str(candidate, &["status"])
            .or_else(|| field_str(candidate, &["result"]).filter(|text| !text.trim_start().starts_with('{')));
        if status.is_some_and(|status| status.eq_ignore_ascii_case("completed")) {
            return Some(candidate.clone());
        }
        let has_results =
            field(candidate, &["results"]).and_then(Value::as_array).is_some_and(|items| !items.is_empty());
        let running = status.is_some_and(|status| status.eq_ignore_ascii_case("running"));
        if has_results && !running {
            return Some(candidate.clone());
        }
    }
    None
}

fn parse_test_payload(root: &Path, value: &Value) -> TestStatus {
    let status = match value {
        Value::String(text) => text.clone(),
        _ => field_str(value, &["status"]).or_else(|| field_str(value, &["result"])).unwrap_or_default().to_owned(),
    };
    let results = field(value, &["results"])
        .and_then(Value::as_array)
        .map(|items| items.iter().map(|item| parse_test_case(root, item)).collect::<Vec<_>>())
        .unwrap_or_default();
    let summary = parse_test_summary(value, &results);
    TestStatus {
        status,
        summary,
        results,
        duration_ms: seconds_to_ms(field_f64(value, &["duration"]).unwrap_or(0.0)),
        message: field_str(value, &["message"]).map(str::trim).filter(|message| !message.is_empty()).map(str::to_owned),
    }
}

fn parse_test_summary(value: &Value, results: &[UnityTestCase]) -> UnityTestSummary {
    let Some(summary) = field(value, &["summary"]) else {
        return summary_from_results(results);
    };
    let parsed = UnityTestSummary {
        total: field_u32(summary, &["total"]).unwrap_or(0),
        passed: field_u32(summary, &["passed"]).unwrap_or(0),
        failed: field_u32(summary, &["failed"]).unwrap_or(0),
        skipped: field_u32(summary, &["skipped"]).unwrap_or(0),
        inconclusive: field_u32(summary, &["inconclusive"]).unwrap_or(0),
    };
    if parsed.total == 0
        && parsed.passed == 0
        && parsed.failed == 0
        && parsed.skipped == 0
        && parsed.inconclusive == 0
        && !results.is_empty()
    {
        summary_from_results(results)
    } else {
        parsed
    }
}

fn summary_from_results(results: &[UnityTestCase]) -> UnityTestSummary {
    let mut summary = UnityTestSummary { total: results.len() as u32, ..Default::default() };
    for result in results {
        match result.status {
            UnityTestOutcome::Passed => summary.passed += 1,
            UnityTestOutcome::Failed => summary.failed += 1,
            UnityTestOutcome::Skipped => summary.skipped += 1,
            UnityTestOutcome::Inconclusive => summary.inconclusive += 1,
        }
    }
    summary
}

fn parse_test_case(root: &Path, value: &Value) -> UnityTestCase {
    let full_name = field_str(value, &["fullName", "full_name", "name"])
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .unwrap_or("unnamed test")
        .to_owned();
    let status = match field_str(value, &["status"]).unwrap_or_default().to_ascii_lowercase().as_str() {
        "passed" | "pass" | "success" => UnityTestOutcome::Passed,
        "failed" | "fail" | "error" => UnityTestOutcome::Failed,
        "skipped" | "skip" | "ignored" => UnityTestOutcome::Skipped,
        _ => UnityTestOutcome::Inconclusive,
    };
    let message =
        field_str(value, &["message"]).map(str::trim).filter(|message| !message.is_empty()).map(str::to_owned);
    let stack_trace = field_str(value, &["stackTrace", "stack_trace"])
        .map(str::trim)
        .filter(|trace| !trace.is_empty())
        .map(str::to_owned);
    let location = stack_trace.as_deref().and_then(|trace| test_location(root, trace));
    let location = location.or_else(|| message.as_deref().and_then(|message| test_location(root, message)));
    UnityTestCase {
        full_name,
        status,
        duration_ms: seconds_to_ms(field_f64(value, &["duration"]).unwrap_or(0.0)),
        message,
        stack_trace,
        location,
    }
}

/// Failed tests with a Unity stack frame become per-file Problems diagnostics.
pub fn test_diagnostics(root: &Path, results: &[UnityTestCase]) -> BTreeMap<PathBuf, Vec<Diagnostic>> {
    let mut files: BTreeMap<PathBuf, Vec<Diagnostic>> = BTreeMap::new();
    for result in results {
        if result.status != UnityTestOutcome::Failed {
            continue;
        }
        let Some(location) = &result.location else { continue };
        let detail = result.message.as_deref().unwrap_or_default().lines().next().unwrap_or_default().trim();
        let message =
            if detail.is_empty() { result.full_name.clone() } else { format!("{}: {}", result.full_name, detail) };
        let line = location.line.max(1) - 1;
        let column = location.column.max(1) - 1;
        let range = Range::new(Pos::new(line, column), Pos::new(line, column.saturating_add(1)));
        files.entry(resolve_path(root, &location.file)).or_default().push(Diagnostic {
            range,
            severity: Severity::Error,
            message,
            source: Some(TEST_DIAGNOSTICS_SOURCE.to_owned()),
            code: None,
            unnecessary: false,
            deprecated: false,
            server: Some(TEST_DIAGNOSTICS_SOURCE.to_owned()),
        });
    }
    files
}

fn test_location(root: &Path, text: &str) -> Option<UnityTestLocation> {
    for line in text.lines() {
        let line = line.trim();
        if let Some((_, rest)) = line.split_once("(at ")
            && let Some(location) = parse_location_frame(root, rest.trim_end_matches([')', ' ']))
        {
            return Some(location);
        }
        if let Some((raw_path, line_no, column, _)) = split_location(line) {
            let raw_path = raw_path.trim().trim_matches('"');
            if contains_project_path(raw_path) {
                return Some(UnityTestLocation {
                    file: resolve_path(root, raw_path).to_string_lossy().into_owned(),
                    line: line_no.max(1),
                    column: column.max(1),
                });
            }
        }
        if contains_project_path(line)
            && let Some(location) = parse_location_frame(root, line)
        {
            return Some(location);
        }
    }
    None
}

fn contains_project_path(text: &str) -> bool {
    let text = text.replace('\\', "/");
    text.contains("Assets/") || text.contains("Packages/")
}

fn parse_location_frame(root: &Path, frame: &str) -> Option<UnityTestLocation> {
    let normalized = frame.replace('\\', "/");
    let index = ["Assets/", "Packages/"].iter().filter_map(|marker| normalized.find(marker)).min()?;
    let rest = &normalized[index..];
    let mut parts = rest.split(':');
    let path = parts.next()?.trim();
    if path.is_empty() {
        return None;
    }
    let line: u32 = parts.next()?.trim().parse().ok()?;
    let column = parts.next().and_then(|column| column.trim().parse::<u32>().ok()).unwrap_or(1);
    Some(UnityTestLocation {
        file: resolve_path(root, path).to_string_lossy().into_owned(),
        line: line.max(1),
        column: column.max(1),
    })
}

#[cfg(test)]
mod tests;
