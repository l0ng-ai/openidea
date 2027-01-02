//! The pipeline client against a mock loopback HTTP server and the compiler error parser.
use super::*;
use base64::engine::general_purpose::STANDARD;
use ide_core::EventSink;
use ide_core::event::{UnityConsoleEntry, UnityConsoleLevel, UnityScreenshotView};
use std::collections::VecDeque;
use std::net::{Shutdown, TcpListener};

const TINY_PNG: &str =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

struct MockState {
    token: String,
    status: Value,
    recompile_trigger: Value,
    recompile_statuses: VecDeque<Value>,
    last_recompile_status: Value,
    test_trigger: Value,
    test_statuses: VecDeque<Value>,
    last_test_status: Value,
    console_responses: VecDeque<Value>,
    last_console_response: Value,
    capture_responses: VecDeque<Value>,
    last_capture_response: Value,
    capture_delay: Duration,
    requests: Vec<Value>,
    authorizations: Vec<String>,
    drop_trigger: bool,
    drop_status_responses: usize,
    drop_test_status_responses: usize,
    chunked: bool,
}

struct MockServer {
    port: u16,
    token: String,
    state: Arc<Mutex<MockState>>,
    stop: CancellationToken,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl MockServer {
    fn start(root: &Path) -> Self {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        listener.set_nonblocking(true).unwrap();
        let token = "secret-token".to_owned();
        let state = Arc::new(Mutex::new(MockState {
            token: token.clone(),
            status: json!({
                "status": "ready",
                "compiling": false,
                "domainReloadInProgress": false,
                "playMode": "stopped",
                "projectPath": root.to_string_lossy(),
            }),
            recompile_trigger: json!({"success": true, "result": {"status": "compiling"}}),
            recompile_statuses: VecDeque::from([json!({
                "status": "completed", "failed": false, "errors": [], "compilationFailed": false
            })]),
            last_recompile_status: json!({
                "status": "completed", "failed": false, "errors": [], "compilationFailed": false
            }),
            test_trigger: json!({
                "success": true,
                "result": "running",
                "statusPath": "Temp/pipeline_test_status.json",
            }),
            test_statuses: VecDeque::from([json!({
                "status": "completed",
                "duration": 0.0,
                "summary": {"total": 0, "passed": 0, "failed": 0, "skipped": 0, "inconclusive": 0},
                "results": [],
            })]),
            last_test_status: json!({
                "status": "completed",
                "duration": 0.0,
                "summary": {"total": 0, "passed": 0, "failed": 0, "skipped": 0, "inconclusive": 0},
                "results": [],
            }),
            console_responses: VecDeque::new(),
            last_console_response: json!({
                "entries": [],
                "cursor": 0,
                "session": "console-session",
                "returned": 0,
                "dropped": false,
                "reset": false,
                "counts": {"error": 0, "warn": 0, "log": 0},
            }),
            capture_responses: VecDeque::new(),
            last_capture_response: json!({
                "success": true,
                "result": {
                    "width": 1280,
                    "height": 720,
                    "encoding": "png",
                    "base64": TINY_PNG,
                    "bytes": 68,
                    "source": "screen",
                },
            }),
            capture_delay: Duration::ZERO,
            requests: Vec::new(),
            authorizations: Vec::new(),
            drop_trigger: false,
            drop_status_responses: 0,
            drop_test_status_responses: 0,
            chunked: false,
        }));
        let stop = CancellationToken::new();
        let thread = {
            let (state, stop) = (state.clone(), stop.clone());
            std::thread::spawn(move || {
                while !stop.is_cancelled() {
                    match listener.accept() {
                        Ok((mut stream, _)) => {
                            // Windows hands out accepted sockets non-blocking like the listener:
                            // a request not yet arrived read as WouldBlock and the connection was dropped.
                            let _ = stream.set_nonblocking(false);
                            let _ = handle_connection(&mut stream, &state);
                        }
                        Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                            std::thread::sleep(Duration::from_millis(5));
                        }
                        // A client cancelled mid-request on Windows (e.g. a test run stop)
                        // can abort its pending connection; that must not stop the server.
                        Err(error)
                            if matches!(
                                error.kind(),
                                io::ErrorKind::ConnectionAborted
                                    | io::ErrorKind::ConnectionReset
                                    | io::ErrorKind::Interrupted
                            ) =>
                        {
                            if stop.is_cancelled() {
                                break;
                            }
                            std::thread::sleep(Duration::from_millis(1));
                        }
                        Err(_) => break,
                    }
                }
            })
        };
        Self { port, token, state, stop, thread: Some(thread) }
    }
}

impl Drop for MockServer {
    fn drop(&mut self) {
        self.stop.cancel();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

fn handle_connection(stream: &mut TcpStream, state: &Arc<Mutex<MockState>>) -> io::Result<()> {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let mut buffer = Vec::new();
    let mut chunk = [0u8; 4096];
    let header_end = loop {
        if let Some(position) = buffer.windows(4).position(|bytes| bytes == b"\r\n\r\n") {
            break position;
        }
        let read = stream.read(&mut chunk)?;
        if read == 0 {
            return Ok(());
        }
        buffer.extend_from_slice(&chunk[..read]);
    };
    let head = String::from_utf8_lossy(&buffer[..header_end]).into_owned();
    let mut lines = head.split("\r\n");
    let request_line = lines.next().unwrap_or_default();
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or_default().to_owned();
    let path = parts.next().unwrap_or_default().to_owned();
    let mut authorization = None;
    let mut content_length = 0usize;
    for line in lines {
        let Some((name, value)) = line.split_once(':') else { continue };
        match name.trim().to_ascii_lowercase().as_str() {
            "authorization" => authorization = Some(value.trim().to_owned()),
            "content-length" => content_length = value.trim().parse().unwrap_or(0),
            _ => {}
        }
    }
    let mut body = buffer[header_end + 4..].to_vec();
    while body.len() < content_length {
        let read = stream.read(&mut chunk)?;
        if read == 0 {
            break;
        }
        body.extend_from_slice(&chunk[..read]);
    }
    body.truncate(content_length);

    let authorized = {
        let mut state = state.lock();
        state.authorizations.push(authorization.clone().unwrap_or_default());
        authorization.as_deref() == Some(&format!("Bearer {}", state.token))
    };
    if !authorized {
        return respond(stream, 401, json!({"error": "Unauthorized"}).to_string().as_bytes(), false);
    }
    match (method.as_str(), path.as_str()) {
        ("GET", "/api/editor_status") => {
            let (body, chunked) = {
                let state = state.lock();
                (state.status.to_string(), state.chunked)
            };
            respond(stream, 200, body.as_bytes(), chunked)
        }
        ("POST", "/api/exec") => {
            let request: Value = match serde_json::from_slice(&body) {
                Ok(value) => value,
                Err(_) => return respond(stream, 400, b"{\"error\":\"Invalid JSON\"}", false),
            };
            let command = request.get("command").and_then(Value::as_str).unwrap_or_default().to_owned();
            let (response, drop, delay) = {
                let mut state = state.lock();
                state.requests.push(request);
                let delay = if matches!(command.as_str(), "capture game_view" | "capture scene_view") {
                    state.capture_delay
                } else {
                    Duration::ZERO
                };
                let (response, drop) = match command.as_str() {
                    "script recompile" => {
                        if state.drop_trigger {
                            state.drop_trigger = false;
                            (None, true)
                        } else {
                            (Some(state.recompile_trigger.clone()), false)
                        }
                    }
                    "script recompile_status" => {
                        if state.drop_status_responses > 0 {
                            state.drop_status_responses -= 1;
                            (None, true)
                        } else {
                            let value = state
                                .recompile_statuses
                                .pop_front()
                                .unwrap_or_else(|| state.last_recompile_status.clone());
                            if state.recompile_statuses.is_empty() {
                                state.last_recompile_status = value.clone();
                            }
                            (Some(json!({"success": true, "result": value})), false)
                        }
                    }
                    "script run_tests" | "run_tests" => (Some(state.test_trigger.clone()), false),
                    "script test_status" | "test_status" => {
                        if state.drop_test_status_responses > 0 {
                            state.drop_test_status_responses -= 1;
                            (None, true)
                        } else {
                            let value =
                                state.test_statuses.pop_front().unwrap_or_else(|| state.last_test_status.clone());
                            if state.test_statuses.is_empty() {
                                state.last_test_status = value.clone();
                            }
                            (Some(json!({"success": true, "result": value})), false)
                        }
                    }
                    "console get" => {
                        let value =
                            state.console_responses.pop_front().unwrap_or_else(|| state.last_console_response.clone());
                        if state.console_responses.is_empty() {
                            state.last_console_response = value.clone();
                        }
                        (Some(json!({"success": true, "result": value})), false)
                    }
                    "capture game_view" | "capture scene_view" => {
                        let value =
                            state.capture_responses.pop_front().unwrap_or_else(|| state.last_capture_response.clone());
                        if state.capture_responses.is_empty() {
                            state.last_capture_response = value.clone();
                        }
                        (Some(value), false)
                    }
                    _ => (Some(json!({"success": false, "error": "Command not found"})), false),
                };
                (response, drop, delay)
            };
            if drop {
                let _ = stream.shutdown(Shutdown::Both);
                return Ok(());
            }
            if !delay.is_zero() {
                std::thread::sleep(delay);
            }
            respond(stream, 200, response.unwrap().to_string().as_bytes(), false)
        }
        _ => respond(stream, 404, b"{\"error\":\"Not Found\"}", false),
    }
}

fn respond(stream: &mut TcpStream, status: u16, body: &[u8], chunked: bool) -> io::Result<()> {
    let reason = match status {
        200 => "OK",
        401 => "Unauthorized",
        404 => "Not Found",
        _ => "Error",
    };
    let head = if chunked {
        format!(
            "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n"
        )
    } else {
        format!(
            "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        )
    };
    stream.write_all(head.as_bytes())?;
    if chunked {
        if !body.is_empty() {
            stream.write_all(format!("{:x}\r\n", body.len()).as_bytes())?;
            stream.write_all(body)?;
            stream.write_all(b"\r\n")?;
        }
        stream.write_all(b"0\r\n\r\n")?;
    } else {
        stream.write_all(body)?;
    }
    stream.flush()
}

fn project() -> tempfile::TempDir {
    let temp = tempfile::tempdir().unwrap();
    for dir in ["Assets/Scripts", "ProjectSettings", "Library/Pipeline"] {
        std::fs::create_dir_all(temp.path().join(dir)).unwrap();
    }
    std::fs::write(temp.path().join(super::super::VERSION_FILE), "m_EditorVersion: 6000.7.0f1\n").unwrap();
    temp
}

fn write_descriptor(root: &Path, port: u16, token: &str, project_path: &str) {
    let descriptor = json!({
        "pid": std::process::id(),
        "port": port,
        "projectPath": project_path,
        "evalToken": token,
        "mode": "editor",
    });
    std::fs::write(root.join(DESCRIPTOR), descriptor.to_string()).unwrap();
}

#[test]
fn reads_and_validates_the_descriptor() {
    let temp = project();
    let root = temp.path();
    assert!(PipelineClient::for_project(root).is_none());
    write_descriptor(root, 7800, "token", &root.to_string_lossy());
    assert!(PipelineClient::for_project(root).is_some());
    // A canonical path still names the same project.
    let canonical = ide_core::canonicalize(root).unwrap();
    write_descriptor(root, 7800, "token", &canonical.to_string_lossy());
    assert!(PipelineClient::for_project(root).is_some());

    write_descriptor(root, 7800, "token", "/somewhere/else");
    assert!(PipelineClient::for_project(root).is_none());
    write_descriptor(root, 7800, "", &root.to_string_lossy());
    assert!(PipelineClient::for_project(root).is_none());
    write_descriptor(root, 0, "token", &root.to_string_lossy());
    assert!(PipelineClient::for_project(root).is_none());
    std::fs::write(root.join(DESCRIPTOR), "{ not json").unwrap();
    assert!(PipelineClient::for_project(root).is_none());

    // Newer descriptors may carry the endpoint list instead of a top-level port.
    let descriptor = json!({
        "port": 0,
        "projectPath": root.to_string_lossy(),
        "evalToken": "token",
        "endpoints": [{"type": "http", "port": "7801"}],
    });
    std::fs::write(root.join(DESCRIPTOR), descriptor.to_string()).unwrap();
    let client = PipelineClient::for_project(root).unwrap();
    assert_eq!(client.port, 7801);
}

#[test]
fn calls_the_authenticated_status_and_exec_endpoints() {
    let temp = project();
    let root = temp.path();
    let server = MockServer::start(root);
    write_descriptor(root, server.port, &server.token, &root.to_string_lossy());
    {
        let mut state = server.state.lock();
        state.status = json!({
            "status": "playing",
            "compiling": true,
            "domainReloadInProgress": true,
            "playMode": "paused",
            "projectPath": root.to_string_lossy(),
        });
        state.chunked = true;
    }
    let client = PipelineClient::for_project(root).unwrap();
    let status = client.status().unwrap();
    assert_eq!(
        status,
        EditorStatus {
            play_mode: UnityPlayMode::Paused,
            compiling: true,
            domain_reload: true,
            project_path: Some(root.to_string_lossy().into_owned()),
        }
    );

    let response = client.exec("script recompile_status", json!({})).unwrap();
    assert!(response.success);
    assert_eq!(response.result["status"], "completed");
    {
        let state = server.state.lock();
        assert_eq!(state.authorizations.len(), 2);
        assert!(state.authorizations.iter().all(|value| value == "Bearer secret-token"));
        assert_eq!(state.requests.len(), 1);
        assert_eq!(state.requests[0]["command"], "script recompile_status");
        assert_eq!(state.requests[0]["parameters"], json!({}));
    }

    // A rotated or wrong token is reported as Unauthorized.
    write_descriptor(root, server.port, "wrong", &root.to_string_lossy());
    let client = PipelineClient::for_project(root).unwrap();
    assert!(matches!(client.status(), Err(PipelineError::Unauthorized)));
}

#[test]
fn reads_string_results_and_command_errors() {
    let temp = project();
    let root = temp.path();
    let server = MockServer::start(root);
    write_descriptor(root, server.port, &server.token, &root.to_string_lossy());
    {
        let mut state = server.state.lock();
        state.recompile_statuses = VecDeque::from([json!(
            "{\"status\":\"completed\",\"failed\":true,\"errors\":[\"Assets/Scripts/Player.cs(1,1): error CS0001: broken\"]}"
        )]);
    }
    let client = PipelineClient::for_project(root).unwrap();
    let status = client.recompile_status().unwrap();
    assert_eq!(status.status, "completed");
    assert!(status.failed);
    assert_eq!(status.errors.len(), 1);

    let response = client.exec("unknown", json!({})).unwrap();
    assert!(!response.success);
    assert_eq!(response.message(), "Command not found");
}

#[test]
fn parses_compiler_messages_into_problems_diagnostics() {
    let temp = project();
    let root = temp.path();
    let messages = vec![
        "Assets/Scripts/Player.cs(12,5): error CS1002: ; expected".to_owned(),
        "Assets/Scripts/Player.cs(14,1): warning CS0168: The variable 'x' is declared but never used".to_owned(),
        format!("{}/Assets/Scripts/Absolute.cs(3, 9): error CS0103: Missing name", root.display()),
        "Assets/Scripts/NoCode.cs(2,2): error: Something broke: badly".to_owned(),
        "C:\\Game\\Assets\\Win.cs(7,2): error CS0246: Type not found".to_owned(),
        "not a compiler message".to_owned(),
        "Assets/Scripts/Empty.cs(1,1): error CS0001: ".to_owned(),
    ];
    let files = compiler_diagnostics(root, &messages);
    let player = root.join("Assets/Scripts/Player.cs");
    let player_items = &files[&player];
    assert_eq!(player_items.len(), 2);
    assert_eq!(player_items[0].range, Range::new(Pos::new(11, 4), Pos::new(11, 5)));
    assert_eq!(player_items[0].severity, Severity::Error);
    assert_eq!(player_items[0].code.as_deref(), Some("CS1002"));
    assert_eq!(player_items[0].message, "; expected");
    assert_eq!(player_items[0].source.as_deref(), Some(DIAGNOSTICS_SOURCE));
    assert_eq!(player_items[1].severity, Severity::Warning);
    assert_eq!(player_items[1].code.as_deref(), Some("CS0168"));

    let absolute = root.join("Assets/Scripts/Absolute.cs");
    assert_eq!(
        files[&absolute][0].range,
        Range::new(Pos::new(2, 8), Pos::new(2, 9)),
        "absolute Unity paths resolve to the same file"
    );
    let no_code = &files[&root.join("Assets/Scripts/NoCode.cs")][0];
    assert_eq!(no_code.code, None);
    assert_eq!(no_code.message, "Something broke: badly");
    assert_eq!(files[&PathBuf::from("C:\\Game\\Assets\\Win.cs")][0].code.as_deref(), Some("CS0246"));
    assert!(!files.contains_key(&root.join("Assets/Scripts/Empty.cs")));
}

#[derive(Default)]
struct Events {
    states: Mutex<Vec<UnityPipelineState>>,
    diagnostics: Mutex<Vec<(PathBuf, String, Vec<Diagnostic>)>>,
    tests: Mutex<Vec<UnityTestRun>>,
    console: Mutex<Vec<UnityConsoleEntry>>,
}

impl EventSink for Events {
    fn emit(&self, event: IdeEvent) {
        match event {
            IdeEvent::UnityPipeline { state } => self.states.lock().push(state),
            IdeEvent::Diagnostics { path, source, items } => {
                self.diagnostics.lock().push((path.to_path_buf(), source, items));
            }
            IdeEvent::UnityTests { run } => self.tests.lock().push(run),
            IdeEvent::UnityConsole { entries } => self.console.lock().extend(entries),
            _ => {}
        }
    }
}

struct Opened {
    pipeline: Arc<UnityPipeline>,
    events: Arc<Events>,
    trusted: Arc<AtomicBool>,
    closed: CancellationToken,
}

impl Opened {
    fn new(root: &Path) -> Self {
        let events = Arc::new(Events::default());
        let trusted = Arc::new(AtomicBool::new(true));
        let closed = CancellationToken::new();
        let pipeline = UnityPipeline::new(root.to_path_buf(), events.clone(), trusted.clone(), closed.clone());
        pipeline.follow();
        Self { pipeline, events, trusted, closed }
    }

    #[track_caller]
    fn wait_for(&self, expected: UnityPipelineState) {
        eventually(|| self.pipeline.follow() == expected, || format!("{expected:?}, got {:?}", self.pipeline.follow()));
    }
}

impl Drop for Opened {
    fn drop(&mut self) {
        self.closed.cancel();
    }
}

#[track_caller]
fn eventually(mut done: impl FnMut() -> bool, what: impl Fn() -> String) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !done() {
        assert!(Instant::now() < deadline, "expected {}", what());
        std::thread::sleep(Duration::from_millis(20));
    }
}

fn connected(play_mode: UnityPlayMode, compiling: bool, domain_reload: bool) -> UnityPipelineState {
    UnityPipelineState::Connected { play_mode, compiling, domain_reload }
}

#[test]
fn reconnects_after_a_domain_reload() {
    let temp = project();
    let root = temp.path();
    let server = MockServer::start(root);
    write_descriptor(root, server.port, &server.token, &root.to_string_lossy());
    {
        let mut state = server.state.lock();
        state.status["playMode"] = json!("playing");
    }
    let opened = Opened::new(root);
    opened.wait_for(connected(UnityPlayMode::Playing, false, false));
    eventually(|| !opened.events.states.lock().is_empty(), || "a state event".into());

    // Unity removes the descriptor and stops the server before reloading the domain.
    drop(server);
    std::fs::remove_file(root.join(DESCRIPTOR)).unwrap();
    opened.wait_for(UnityPipelineState::Reconnecting);

    // The reloaded Editor starts a new server, possibly on another port or token.
    let server = MockServer::start(root);
    write_descriptor(root, server.port, &server.token, &root.to_string_lossy());
    {
        let mut state = server.state.lock();
        state.status["playMode"] = json!("paused");
        state.status["domainReloadInProgress"] = json!(true);
    }
    opened.wait_for(connected(UnityPlayMode::Paused, false, true));
    // And back to edit mode, not stuck in reloading.
    {
        let mut state = server.state.lock();
        state.status["playMode"] = json!("stopped");
        state.status["compiling"] = json!(true);
        state.status["domainReloadInProgress"] = json!(false);
    }
    opened.wait_for(connected(UnityPlayMode::Stopped, true, false));
}

#[test]
fn ignores_another_projects_descriptor_and_stops_when_untrusted() {
    let temp = project();
    let root = temp.path();
    let server = MockServer::start(root);
    write_descriptor(root, server.port, &server.token, "/another/project");
    let opened = Opened::new(root);
    assert_eq!(opened.pipeline.follow(), UnityPipelineState::NotConnected);
    std::thread::sleep(POLL_FAST * 2);
    assert_eq!(opened.pipeline.follow(), UnityPipelineState::NotConnected);
    assert!(server.state.lock().authorizations.is_empty());

    write_descriptor(root, server.port, &server.token, &root.to_string_lossy());
    opened.wait_for(connected(UnityPlayMode::Stopped, false, false));
    opened.trusted.store(false, Ordering::Release);
    opened.wait_for(UnityPipelineState::NotConnected);
}

#[test]
fn recompile_survives_disconnects_and_publishes_compiler_errors() {
    let temp = project();
    let root = temp.path();
    let server = MockServer::start(root);
    write_descriptor(root, server.port, &server.token, &root.to_string_lossy());
    {
        let mut state = server.state.lock();
        state.drop_trigger = true;
        state.drop_status_responses = 1;
        state.recompile_statuses = VecDeque::from([
            json!({"status": "compiling", "failed": false, "errors": [], "compilationFailed": false}),
            json!({
                "status": "completed",
                "failed": true,
                "errors": ["Assets/Scripts/Player.cs(12,5): error CS1002: ; expected"],
                "compilationFailed": true,
            }),
        ]);
    }
    let events = Arc::new(Events::default());
    let trusted = Arc::new(AtomicBool::new(true));
    let closed = CancellationToken::new();
    let pipeline = UnityPipeline::new(root.to_path_buf(), events.clone(), trusted, closed.clone());
    let result = pipeline.recompile_scripts(&CancellationToken::new()).unwrap();
    assert_eq!(result, UnityRecompileResult::Failed { errors: 1 });

    let diagnostics = events.diagnostics.lock();
    assert_eq!(diagnostics.len(), 1);
    let (path, source, items) = &diagnostics[0];
    assert_eq!(path, &root.join("Assets/Scripts/Player.cs"));
    assert_eq!(source, DIAGNOSTICS_SOURCE);
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].code.as_deref(), Some("CS1002"));
    assert_eq!(items[0].message, "; expected");
    drop(diagnostics);

    // The next successful compile clears the stale problems.
    {
        let mut state = server.state.lock();
        state.requests.clear();
        state.recompile_trigger = json!({"success": true, "result": {"status": "compiling"}});
        state.recompile_statuses = VecDeque::from([json!({
            "status": "completed", "failed": false, "errors": [], "compilationFailed": false
        })]);
    }
    assert_eq!(pipeline.recompile_scripts(&CancellationToken::new()).unwrap(), UnityRecompileResult::Completed);
    let diagnostics = events.diagnostics.lock();
    assert_eq!(diagnostics.len(), 2);
    assert_eq!(diagnostics[1].0, root.join("Assets/Scripts/Player.cs"));
    assert!(diagnostics[1].2.is_empty());
    let requests = server.state.lock().requests.clone();
    assert_eq!(requests[0]["command"], "script recompile");
    assert_eq!(requests[0]["parameters"], json!({}));
}

#[test]
fn reads_chunked_once_and_rejects_oversized_or_truncated_responses() {
    let chunked = |body: &str| {
        let response = format!("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n{body}");
        read_http_response(response.as_bytes(), READ_LIMIT)
    };
    assert_eq!(chunked("4\r\nWiki\r\n5\r\npedia\r\n0\r\n\r\n").unwrap().body, b"Wikipedia");
    assert!(chunked("4\r\nWi").is_err());
    assert!(chunked("ffffffffffffffff\r\n").is_err());
    assert!(read_http_response(&b"HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\n{}"[..], READ_LIMIT).is_err());
}

#[test]
fn retries_back_off_to_a_limit() {
    let mut retry = POLL_FAST;
    assert_eq!(backoff(&mut retry), POLL_FAST);
    assert_eq!(backoff(&mut retry), POLL_FAST * 2);
    for _ in 0..10 {
        backoff(&mut retry);
    }
    assert_eq!(retry, MAX_BACKOFF);
}

#[test]
fn cancelling_while_waiting_does_not_publish_results() {
    let temp = project();
    let root = temp.path();
    let server = MockServer::start(root);
    write_descriptor(root, server.port, &server.token, &root.to_string_lossy());
    server.state.lock().recompile_statuses = VecDeque::from([json!({"status":"compiling"})]);
    let opened = Opened::new(root);
    let cancel = CancellationToken::new();
    let worker = {
        let pipeline = opened.pipeline.clone();
        let token = cancel.clone();
        std::thread::spawn(move || pipeline.recompile_scripts(&token))
    };
    eventually(|| server.state.lock().requests.len() >= 2, || "recompile status request".into());
    cancel.cancel();
    assert_eq!(worker.join().unwrap().unwrap_err().kind, ErrorKind::Cancelled);
    assert!(opened.events.diagnostics.lock().is_empty());
}

#[test]
fn runs_unity_tests_with_filters_and_publishes_failed_tests() {
    let temp = project();
    let root = temp.path();
    let server = MockServer::start(root);
    write_descriptor(root, server.port, &server.token, &root.to_string_lossy());
    {
        let mut state = server.state.lock();
        state.test_statuses = VecDeque::from([
            json!({"status": "running"}),
            json!(
                r#"{"status":"completed","duration":2.5,"summary":{"total":2,"passed":1,"failed":1,"skipped":0,"inconclusive":0},"results":[{"FullName":"Game.Tests.PlayerTests.PlayerMoves","Status":"Passed","Duration":0.5},{"FullName":"Game.Tests.PlayerTests.EnemyDies","Status":"Failed","Duration":2.0,"Message":"Expected true\nExpected: True","StackTrace":"Game.Tests.PlayerTests.EnemyDies () (at Assets/Tests/PlayerTests.cs:42)\n"}]}"#
            ),
        ]);
    }
    let events = Arc::new(Events::default());
    let trusted = Arc::new(AtomicBool::new(true));
    let closed = CancellationToken::new();
    let pipeline = UnityPipeline::new(root.to_path_buf(), events.clone(), trusted, closed.clone());

    let run = pipeline.run_tests(UnityTestMode::EditMode, Some(" Player ".into())).unwrap();
    assert_eq!(run.mode, UnityTestMode::EditMode);
    assert_eq!(run.filter.as_deref(), Some("Player"));
    assert_eq!(run.status, UnityTestRunStatus::Completed);
    assert_eq!(run.summary, UnityTestSummary { total: 2, passed: 1, failed: 1, skipped: 0, inconclusive: 0 });
    assert_eq!(run.duration_ms, 2500);
    assert_eq!(run.results.len(), 2);
    assert_eq!(run.results[0].full_name, "Game.Tests.PlayerTests.PlayerMoves");
    assert_eq!(run.results[0].status, UnityTestOutcome::Passed);
    assert_eq!(run.results[0].duration_ms, 500);
    assert_eq!(run.results[1].full_name, "Game.Tests.PlayerTests.EnemyDies");
    assert_eq!(run.results[1].status, UnityTestOutcome::Failed);
    assert_eq!(run.results[1].message.as_deref(), Some("Expected true\nExpected: True"));
    assert_eq!(
        run.results[1].location,
        Some(UnityTestLocation {
            file: root.join("Assets/Tests/PlayerTests.cs").to_string_lossy().into_owned(),
            line: 42,
            column: 1,
        })
    );

    let test_events = events.tests.lock();
    assert_eq!(test_events.len(), 2);
    assert_eq!(test_events[0].status, UnityTestRunStatus::Running);
    assert_eq!(test_events[1].status, UnityTestRunStatus::Completed);
    drop(test_events);

    let diagnostics = events.diagnostics.lock();
    assert_eq!(diagnostics.len(), 1);
    let (path, source, items) = &diagnostics[0];
    assert_eq!(path, &root.join("Assets/Tests/PlayerTests.cs"));
    assert_eq!(source, TEST_DIAGNOSTICS_SOURCE);
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].severity, Severity::Error);
    assert_eq!(items[0].range, Range::new(Pos::new(41, 0), Pos::new(41, 1)));
    assert_eq!(items[0].message, "Game.Tests.PlayerTests.EnemyDies: Expected true");
    assert_eq!(items[0].source.as_deref(), Some(TEST_DIAGNOSTICS_SOURCE));
    drop(diagnostics);

    let requests = server.state.lock().requests.clone();
    assert_eq!(requests[0]["command"], "script run_tests");
    assert_eq!(
        requests[0]["parameters"],
        json!({
            "mode": "editor",
            "filter": "Player",
            "filter_type": "testName",
            "include_explicit": false,
            "async_tests": true,
            "timeout": 300,
        })
    );
    assert_eq!(requests[1]["command"], "script test_status");
    assert_eq!(requests[1]["parameters"], json!({}));

    // A passing run without a filter omits the filter and clears the old problems.
    {
        let mut state = server.state.lock();
        state.requests.clear();
        state.test_statuses = VecDeque::from([json!({
            "status": "completed",
            "duration": 0.25,
            "summary": {"total": 1, "passed": 1, "failed": 0, "skipped": 0, "inconclusive": 0},
            "results": [{
                "fullName": "Game.Tests.PlayerTests.PlayerMoves",
                "status": "Passed",
                "duration": 0.25,
            }],
        })]);
    }
    let run = pipeline.run_tests(UnityTestMode::PlayMode, None).unwrap();
    assert_eq!(run.mode, UnityTestMode::PlayMode);
    assert_eq!(run.filter, None);
    assert_eq!(run.status, UnityTestRunStatus::Completed);
    assert_eq!(run.summary.passed, 1);
    assert_eq!(run.duration_ms, 250);
    let requests = server.state.lock().requests.clone();
    assert_eq!(requests[0]["parameters"]["mode"], "playmode");
    assert!(requests[0]["parameters"].get("filter").is_none());

    let diagnostics = events.diagnostics.lock();
    assert_eq!(diagnostics.len(), 2);
    assert_eq!(diagnostics[1].0, root.join("Assets/Tests/PlayerTests.cs"));
    assert!(diagnostics[1].2.is_empty());
}

#[test]
fn reconnects_to_test_status_after_a_dropped_response() {
    let temp = project();
    let root = temp.path();
    let server = MockServer::start(root);
    write_descriptor(root, server.port, &server.token, &root.to_string_lossy());
    {
        let mut state = server.state.lock();
        state.drop_test_status_responses = 1;
        state.test_statuses = VecDeque::from([
            json!({"status": "running"}),
            json!({
                "status": "completed",
                "duration": 0.5,
                "summary": {"total": 1, "passed": 1, "failed": 0, "skipped": 0, "inconclusive": 0},
                "results": [{"fullName": "Game.Tests.PlayModeTest", "status": "Passed", "duration": 0.5}],
            }),
        ]);
    }
    let events = Arc::new(Events::default());
    let trusted = Arc::new(AtomicBool::new(true));
    let closed = CancellationToken::new();
    let pipeline = UnityPipeline::new(root.to_path_buf(), events.clone(), trusted, closed.clone());
    let run = pipeline.run_tests(UnityTestMode::PlayMode, None).unwrap();
    assert_eq!(run.status, UnityTestRunStatus::Completed);
    assert_eq!(run.summary.passed, 1);
    assert_eq!(run.duration_ms, 500);
    assert_eq!(events.tests.lock().last().unwrap().status, UnityTestRunStatus::Completed);
}

#[test]
fn reports_a_disconnect_while_polling_tests_and_recovers_for_the_next_run() {
    let temp = project();
    let root = temp.path();
    let server = MockServer::start(root);
    write_descriptor(root, server.port, &server.token, &root.to_string_lossy());
    {
        let mut state = server.state.lock();
        state.drop_test_status_responses = usize::MAX;
    }
    let events = Arc::new(Events::default());
    let trusted = Arc::new(AtomicBool::new(true));
    let closed = CancellationToken::new();
    let pipeline = UnityPipeline::new(root.to_path_buf(), events.clone(), trusted, closed.clone());
    let error = pipeline
        .run_tests_until(
            UnityTestMode::PlayMode,
            None,
            &CancellationToken::new(),
            Duration::from_secs(2),
            Duration::from_millis(150),
        )
        .unwrap_err();
    assert_eq!(error.kind, ErrorKind::Unavailable);
    assert_eq!(error.message, "The Unity Editor disconnected before the tests finished");
    let test_events = events.tests.lock();
    assert_eq!(test_events.first().unwrap().status, UnityTestRunStatus::Running);
    assert_eq!(test_events.last().unwrap().status, UnityTestRunStatus::Failed);
    assert_eq!(test_events.last().unwrap().message.as_deref(), Some(error.message.as_str()));
    drop(test_events);

    {
        let mut state = server.state.lock();
        state.drop_test_status_responses = 0;
        state.requests.clear();
        state.test_statuses = VecDeque::from([json!({
            "status": "completed",
            "duration": 0.1,
            "summary": {"total": 1, "passed": 1, "failed": 0, "skipped": 0, "inconclusive": 0},
            "results": [{"fullName": "Game.Tests.PlayModeTest", "status": "Passed", "duration": 0.1}],
        })]);
    }
    let run = pipeline.run_tests(UnityTestMode::PlayMode, None).unwrap();
    assert_eq!(run.status, UnityTestRunStatus::Completed);
    let requests = server.state.lock().requests.clone();
    assert_eq!(requests[0]["parameters"]["mode"], "playmode");
}

#[test]
fn follows_console_entries_deduplicates_and_clears_diagnostics() {
    let temp = project();
    let root = temp.path();
    std::fs::create_dir_all(root.join("Assets/Scripts")).unwrap();
    let server = MockServer::start(root);
    write_descriptor(root, server.port, &server.token, &root.to_string_lossy());
    let error_entry = json!({
        "seq": 1,
        "timestampUtc": "2026-01-02T03:04:05Z",
        "level": "error",
        "logType": "Error",
        "message": "NullReferenceException: Object reference not set",
        "stackTrace": "UnityEngine.Debug:LogError (object)\nPlayer.Update () (at Assets/Scripts/Player.cs:25)",
        "seeded": false,
    });
    {
        let mut state = server.state.lock();
        state.console_responses = VecDeque::from([
            json!({
                "entries": [error_entry],
                "cursor": 1,
                "session": "session-1",
                "returned": 1,
                "dropped": false,
                "reset": false,
                "counts": {"error": 1, "warn": 0, "log": 0},
            }),
            // The same entry returned again is deduplicated.
            json!({
                "entries": [error_entry],
                "cursor": 1,
                "session": "session-1",
                "returned": 1,
                "dropped": false,
                "reset": false,
                "counts": {"error": 1, "warn": 0, "log": 0},
            }),
            // Clearing the Console makes the next poll clean.
            json!({
                "entries": [],
                "cursor": 1,
                "session": "session-1",
                "returned": 0,
                "dropped": false,
                "reset": false,
                "counts": {"error": 0, "warn": 0, "log": 0},
            }),
        ]);
    }
    let opened = Opened::new(root);
    opened.wait_for(connected(UnityPlayMode::Stopped, false, false));
    eventually(
        || opened.events.console.lock().iter().any(|entry| entry.message.contains("NullReferenceException")),
        || "a console entry event".into(),
    );
    {
        let entries = opened.events.console.lock();
        assert_eq!(entries.len(), 1, "a repeated poll of the same seq is deduplicated");
        let entry = &entries[0];
        assert_eq!(entry.seq, 1);
        assert_eq!(entry.level, UnityConsoleLevel::Error);
        assert_eq!(entry.timestamp.as_deref(), Some("2026-01-02T03:04:05Z"));
        assert!(entry.stack_trace.as_deref().unwrap().contains("Player.Update"));
        let location = entry.location.as_ref().unwrap();
        assert_eq!(location.file, root.join("Assets/Scripts/Player.cs").to_string_lossy());
        assert_eq!((location.line, location.column), (25, 1));
    }
    let player = root.join("Assets/Scripts/Player.cs");
    eventually(
        || {
            let diagnostics = opened.events.diagnostics.lock();
            diagnostics.iter().any(|(path, source, items)| {
                source == CONSOLE_DIAGNOSTICS_SOURCE
                    && path == &player
                    && items.len() == 1
                    && items[0].severity == Severity::Error
                    && items[0].range == Range::new(Pos::new(24, 0), Pos::new(24, 1))
                    && items[0].source.as_deref() == Some(CONSOLE_DIAGNOSTICS_SOURCE)
            })
        },
        || "console diagnostics".into(),
    );
    eventually(
        || {
            let diagnostics = opened.events.diagnostics.lock();
            diagnostics.iter().any(|(path, source, items)| {
                source == CONSOLE_DIAGNOSTICS_SOURCE && path == &player && items.is_empty()
            })
        },
        || "cleared console diagnostics".into(),
    );
    let requests: Vec<Value> =
        server.state.lock().requests.iter().filter(|request| request["command"] == "console get").cloned().collect();
    assert!(requests.len() >= 3);
    assert_eq!(requests[0]["parameters"]["level"], "log");
    assert_eq!(requests[0]["parameters"]["tail"], CONSOLE_TAIL);
    assert!(requests[0]["parameters"].get("since").is_none());
    assert_eq!(requests[1]["parameters"]["since"], 1);
    assert_eq!(requests[1]["parameters"]["since-session"], "session-1");
}

fn capture_envelope(width: u32, height: u32, source: &str) -> Value {
    json!({
        "success": true,
        "result": {
            "width": width,
            "height": height,
            "encoding": "png",
            "base64": TINY_PNG,
            "bytes": STANDARD.decode(TINY_PNG).unwrap().len(),
            "source": source,
        },
    })
}

fn pipeline_for(root: &Path, trusted: Arc<AtomicBool>) -> Arc<UnityPipeline> {
    UnityPipeline::new(root.to_path_buf(), Arc::new(Events::default()), trusted, CancellationToken::new())
}

#[test]
fn captures_game_and_scene_views_into_ide_temp_files() {
    let temp = project();
    let root = temp.path();
    let server = MockServer::start(root);
    write_descriptor(root, server.port, &server.token, &root.to_string_lossy());
    {
        let mut state = server.state.lock();
        state.capture_responses = VecDeque::from([
            capture_envelope(1280, 720, "screen"),
            json!({
                "success": true,
                "result": serde_json::to_string(&capture_envelope(800, 600, "sceneView")["result"]).unwrap(),
            }),
        ]);
    }
    let pipeline = pipeline_for(root, Arc::new(AtomicBool::new(true)));
    let temp_dir = ide_core::private_temp::dir(SCREENSHOT_DIR).unwrap();
    let game = pipeline.capture_screenshot(UnityScreenshotView::Game).unwrap();
    assert_eq!(game.view, UnityScreenshotView::Game);
    assert_eq!((game.width, game.height), (1280, 720));
    let game_path = game.path.into_path_buf();
    assert!(game_path.starts_with(&temp_dir), "{}", game_path.display());
    assert!(!game_path.starts_with(root), "{}", game_path.display());
    assert!(!root.join("Temp").exists(), "captures never write into the project");
    let expected = STANDARD.decode(TINY_PNG).unwrap();
    assert_eq!(std::fs::read(&game_path).unwrap(), expected);

    let scene = pipeline.capture_screenshot(UnityScreenshotView::Scene).unwrap();
    assert_eq!(scene.view, UnityScreenshotView::Scene);
    assert_eq!((scene.width, scene.height), (800, 600));
    let scene_path = scene.path.into_path_buf();
    assert!(scene_path.starts_with(&temp_dir));
    assert!(!scene_path.starts_with(root));
    assert_ne!(game_path, scene_path);
    assert_eq!(std::fs::read(&scene_path).unwrap(), expected);
    let _ = std::fs::remove_file(&game_path);
    let _ = std::fs::remove_file(&scene_path);

    let requests = server.state.lock().requests.clone();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0]["command"], "capture game_view");
    assert_eq!(requests[0]["parameters"], json!({}));
    assert_eq!(requests[1]["command"], "capture scene_view");
    assert_eq!(requests[1]["parameters"], json!({}));
}

#[test]
fn reports_missing_connection_and_invalid_capture_responses() {
    let temp = project();
    let root = temp.path();
    let trusted = Arc::new(AtomicBool::new(true));
    let pipeline = pipeline_for(root, trusted.clone());
    let missing = pipeline.capture_screenshot(UnityScreenshotView::Game).unwrap_err();
    assert_eq!(missing.kind, ErrorKind::Unavailable);
    assert_eq!(missing.message, "No Unity Editor Pipeline service has this project open");

    trusted.store(false, Ordering::Release);
    let restricted = pipeline.capture_screenshot(UnityScreenshotView::Game).unwrap_err();
    assert_eq!(restricted.kind, ErrorKind::Unavailable);
    assert_eq!(restricted.message, "Open this project in the Unity Editor");
    trusted.store(true, Ordering::Release);

    let server = MockServer::start(root);
    write_descriptor(root, server.port, &server.token, &root.to_string_lossy());
    {
        let mut state = server.state.lock();
        state.capture_responses = VecDeque::from([
            json!({"success": false, "error": "No active Scene View to capture."}),
            json!({"success": true, "result": {"width": 1280, "height": 720, "encoding": "png"}}),
            json!({"success": true, "result": {"width": 1280, "height": 720, "encoding": "png", "base64": "not base64!"}}),
            json!({
                "success": true,
                "result": {"width": 1280, "height": 720, "encoding": "png", "base64": STANDARD.encode(b"GIF89a")},
            }),
            json!({
                "success": true,
                "result": {"width": 1280, "height": 720, "encoding": "jpeg", "base64": TINY_PNG},
            }),
            json!({"success": true, "result": {"success": false, "error": "Capture failed"}}),
        ]);
    }
    let command_error = pipeline.capture_screenshot(UnityScreenshotView::Scene).unwrap_err();
    assert_eq!(command_error.kind, ErrorKind::Unavailable);
    assert_eq!(command_error.message, "No active Scene View to capture.");

    let no_image = pipeline.capture_screenshot(UnityScreenshotView::Game).unwrap_err();
    assert_eq!(no_image.kind, ErrorKind::Protocol);
    assert_eq!(no_image.message, "the Game view capture response contained no image");

    let invalid_base64 = pipeline.capture_screenshot(UnityScreenshotView::Game).unwrap_err();
    assert_eq!(invalid_base64.kind, ErrorKind::Protocol);
    assert!(invalid_base64.message.starts_with("invalid Game view screenshot image data:"));

    let not_png = pipeline.capture_screenshot(UnityScreenshotView::Game).unwrap_err();
    assert_eq!(not_png.kind, ErrorKind::Protocol);
    assert_eq!(not_png.message, "the Game view screenshot is not a valid PNG image");

    let unsupported = pipeline.capture_screenshot(UnityScreenshotView::Game).unwrap_err();
    assert_eq!(unsupported.kind, ErrorKind::Protocol);
    assert!(unsupported.message.contains("unsupported Game view screenshot encoding"));

    let inner_failure = pipeline.capture_screenshot(UnityScreenshotView::Game).unwrap_err();
    assert_eq!(inner_failure.kind, ErrorKind::Unavailable);
    assert_eq!(inner_failure.message, "Capture failed");
    assert!(!root.join("Temp").exists(), "failed captures write no screenshot or project folder");

    // A descriptor whose server is no longer listening is reported as a clear disconnect.
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let port = listener.local_addr().unwrap().port();
    drop(listener);
    write_descriptor(root, port, &server.token, &root.to_string_lossy());
    let unreachable = pipeline.capture_screenshot(UnityScreenshotView::Game).unwrap_err();
    assert_eq!(unreachable.kind, ErrorKind::Unavailable);
    assert_eq!(unreachable.message, "The Unity Editor is not running or its Pipeline service is not reachable");
}

#[test]
fn times_out_a_hung_capture() {
    let temp = project();
    let root = temp.path();
    let server = MockServer::start(root);
    write_descriptor(root, server.port, &server.token, &root.to_string_lossy());
    server.state.lock().capture_delay = Duration::from_millis(200);
    let client = PipelineClient::for_project(root).unwrap();
    let error = client.capture_with_timeout(UnityScreenshotView::Game, Duration::from_millis(40)).unwrap_err();
    assert!(matches!(error, PipelineError::Timeout(_)));
    let ide = error.into_ide();
    assert_eq!(ide.kind, ErrorKind::TimedOut);
    assert_eq!(ide.message, "Unity did not finish capturing the Game view in time");
}

#[test]
fn cancelling_a_capture_stops_the_request_and_writes_no_file() {
    let temp = project();
    let root = temp.path();
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let port = listener.local_addr().unwrap().port();
    write_descriptor(root, port, "token", &root.to_string_lossy());
    let accepted = Arc::new(AtomicBool::new(false));
    let server = {
        let accepted = accepted.clone();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0u8; 4096];
            let read = stream.read(&mut request).unwrap();
            assert!(read > 0);
            accepted.store(true, Ordering::Release);
            // Wait until the cancelled client closes the connection before answering.
            while let Ok(read) = stream.read(&mut request) {
                if read == 0 {
                    break;
                }
            }
        })
    };
    let pipeline = pipeline_for(root, Arc::new(AtomicBool::new(true)));
    let cancel = CancellationToken::new();
    let worker = {
        let pipeline = pipeline.clone();
        let token = cancel.clone();
        std::thread::spawn(move || pipeline.capture_screenshot_with_cancel(UnityScreenshotView::Game, &token))
    };
    eventually(|| accepted.load(Ordering::Acquire), || "capture request".into());
    cancel.cancel();
    let error = worker.join().unwrap().unwrap_err();
    assert_eq!(error.kind, ErrorKind::Cancelled);
    server.join().unwrap();

    // A pre-cancelled request returns before trying the (now closed) server.
    let pre_cancelled = CancellationToken::new();
    pre_cancelled.cancel();
    let error = pipeline.capture_screenshot_with_cancel(UnityScreenshotView::Scene, &pre_cancelled).unwrap_err();
    assert_eq!(error.kind, ErrorKind::Cancelled);
    assert!(!root.join("Temp").exists());
}

#[test]
fn captures_screenshot_responses_larger_than_the_standard_body_limit() {
    let temp = project();
    let root = temp.path();
    let server = MockServer::start(root);
    write_descriptor(root, server.port, &server.token, &root.to_string_lossy());
    let mut png = PNG_SIGNATURE.to_vec();
    png.resize(13 * 1024 * 1024, 0);
    let encoded = STANDARD.encode(&png);
    assert!(encoded.len() > READ_LIMIT, "encoded screenshot must exceed the standard body limit");
    assert!(encoded.len() < CAPTURE_READ_LIMIT);
    {
        let mut state = server.state.lock();
        state.capture_responses = VecDeque::from([json!({
            "success": true,
            "result": {
                "width": 3840,
                "height": 2160,
                "encoding": "png",
                "base64": encoded,
                "bytes": png.len(),
                "source": "screen",
            },
        })]);
    }
    let pipeline = pipeline_for(root, Arc::new(AtomicBool::new(true)));
    let screenshot = pipeline.capture_screenshot(UnityScreenshotView::Game).unwrap();
    assert_eq!(screenshot.view, UnityScreenshotView::Game);
    assert_eq!((screenshot.width, screenshot.height), (3840, 2160));
    let path = screenshot.path.into_path_buf();
    assert!(path.starts_with(ide_core::private_temp::dir(SCREENSHOT_DIR).unwrap()));
    assert!(!path.starts_with(root));
    assert_eq!(std::fs::read(&path).unwrap(), png);
    let _ = std::fs::remove_file(path);
}

fn read_full_http_request(stream: &mut TcpStream) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let mut buffer = Vec::new();
    let mut chunk = [0u8; 4096];
    let header_end = loop {
        if let Some(position) = buffer.windows(4).position(|bytes| bytes == b"\r\n\r\n") {
            break position;
        }
        let read = stream.read(&mut chunk).unwrap_or(0);
        if read == 0 {
            return;
        }
        buffer.extend_from_slice(&chunk[..read]);
    };
    let head = String::from_utf8_lossy(&buffer[..header_end]);
    let content_length = head
        .split("\r\n")
        .skip(1)
        .filter_map(|line| line.split_once(':'))
        .find(|(name, _)| name.trim().eq_ignore_ascii_case("content-length"))
        .and_then(|(_, value)| value.trim().parse::<usize>().ok())
        .unwrap_or(0);
    let total = header_end + 4 + content_length;
    while buffer.len() < total {
        let read = stream.read(&mut chunk).unwrap_or(0);
        if read == 0 {
            break;
        }
        buffer.extend_from_slice(&chunk[..read]);
    }
}

#[test]
fn reports_an_oversized_capture_response_as_invalid_protocol_data() {
    let temp = project();
    let root = temp.path();
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let port = listener.local_addr().unwrap().port();
    write_descriptor(root, port, "token", &root.to_string_lossy());
    let server = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        read_full_http_request(&mut stream);
        let head = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            CAPTURE_READ_LIMIT + 1
        );
        stream.write_all(head.as_bytes()).unwrap();
        stream.flush().unwrap();
        let _ = stream.shutdown(Shutdown::Write);
    });
    let pipeline = pipeline_for(root, Arc::new(AtomicBool::new(true)));
    let error = pipeline.capture_screenshot(UnityScreenshotView::Game).unwrap_err();
    assert_eq!(error.kind, ErrorKind::Protocol);
    assert_eq!(error.message, "response body is too large");
    server.join().unwrap();
}

#[test]
fn rejects_screenshots_over_the_configured_size_limit() {
    let value = json!({"encoding": "png", "base64": TINY_PNG, "width": 1, "height": 1});
    let error = parse_capture_response_with_limit(UnityScreenshotView::Game, &value, 16).unwrap_err();
    assert!(matches!(error, PipelineError::Protocol(message) if message == "the Game view screenshot is too large"));
    assert!(parse_capture_response_with_limit(UnityScreenshotView::Game, &value, MAX_SCREENSHOT_BYTES).is_ok());
    assert!(CAPTURE_READ_LIMIT >= MAX_SCREENSHOT_BYTES.div_ceil(3) * 4);
}

#[test]
fn reports_a_server_side_capture_timeout() {
    let temp = project();
    let root = temp.path();
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let port = listener.local_addr().unwrap().port();
    write_descriptor(root, port, "token", &root.to_string_lossy());
    let server = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        read_full_http_request(&mut stream);
        let body = br#"{"success":false,"error":"Request Timed Out"}"#;
        let head = format!(
            "HTTP/1.1 504 Gateway Timeout\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        );
        stream.write_all(head.as_bytes()).unwrap();
        stream.write_all(body).unwrap();
        stream.flush().unwrap();
        let _ = stream.shutdown(Shutdown::Write);
    });
    let pipeline = pipeline_for(root, Arc::new(AtomicBool::new(true)));
    let error = pipeline.capture_screenshot(UnityScreenshotView::Scene).unwrap_err();
    assert_eq!(error.kind, ErrorKind::TimedOut);
    assert_eq!(error.message, "Unity did not finish capturing the Scene view in time");
    server.join().unwrap();
}

#[test]
fn repeated_console_warning_reports_one_diagnostic_and_clears_it() {
    let temp = project();
    let root = temp.path();
    std::fs::create_dir_all(root.join("Assets/Scripts")).unwrap();
    let server = MockServer::start(root);
    write_descriptor(root, server.port, &server.token, &root.to_string_lossy());
    let warnings: Vec<Value> = (1..=200u64)
        .map(|seq| {
            json!({
                "seq": seq,
                "level": "warn",
                "logType": "Warning",
                "message": "Player health is low",
                "stackTrace": "Player.Update () (at Assets/Scripts/Player.cs:12)",
                "seeded": false,
            })
        })
        .collect();
    {
        let mut state = server.state.lock();
        state.console_responses = VecDeque::from([
            json!({
                "entries": warnings,
                "cursor": 200,
                "session": "session-1",
                "dropped": false,
                "reset": false,
                "counts": {"error": 0, "warn": 1, "log": 0},
            }),
            json!({
                "entries": [],
                "cursor": 200,
                "session": "session-1",
                "dropped": false,
                "reset": false,
                "counts": {"error": 0, "warn": 0, "log": 0},
            }),
        ]);
    }
    let opened = Opened::new(root);
    opened.wait_for(connected(UnityPlayMode::Stopped, false, false));
    let player = root.join("Assets/Scripts/Player.cs");
    eventually(
        || {
            let diagnostics = opened.events.diagnostics.lock();
            diagnostics.iter().any(|(path, source, items)| {
                source == CONSOLE_DIAGNOSTICS_SOURCE && path == &player && items.len() == 1
            })
        },
        || "one console diagnostic".into(),
    );
    eventually(
        || {
            let diagnostics = opened.events.diagnostics.lock();
            diagnostics.iter().any(|(path, source, items)| {
                source == CONSOLE_DIAGNOSTICS_SOURCE && path == &player && items.is_empty()
            })
        },
        || "cleared console diagnostic".into(),
    );
}

#[test]
fn stops_sending_after_close() {
    let temp = project();
    let root = temp.path();
    let server = MockServer::start(root);
    write_descriptor(root, server.port, &server.token, &root.to_string_lossy());
    let events = Arc::new(Events::default());
    let trusted = Arc::new(AtomicBool::new(true));
    let closed = CancellationToken::new();
    let pipeline = UnityPipeline::new(root.to_path_buf(), events, trusted, closed.clone());
    closed.cancel();
    let error = pipeline.recompile_scripts(&CancellationToken::new()).unwrap_err();
    assert_eq!(error.message, "Open this project in the Unity Editor");
    assert!(server.state.lock().requests.is_empty());
}

#[test]
fn rejects_malformed_bearer_values() {
    let temp = project();
    let root = temp.path();
    for token in ["bad\r\nvalue", "two words", "bad\0value"] {
        write_descriptor(root, 7800, token, &root.to_string_lossy());
        assert!(PipelineClient::for_project(root).is_none());
    }
}

#[test]
fn does_not_recompile_when_editor_reports_a_different_project() {
    let temp = project();
    let root = temp.path();
    let server = MockServer::start(root);
    write_descriptor(root, server.port, &server.token, &root.to_string_lossy());
    server.state.lock().status["projectPath"] = json!("/another/project");
    let opened = Opened::new(root);
    assert!(opened.pipeline.recompile_scripts(&CancellationToken::new()).is_err());
    assert!(server.state.lock().requests.is_empty());
}

#[test]
fn completed_compile_with_compilation_failed_is_a_failure() {
    let temp = project();
    let root = temp.path();
    let server = MockServer::start(root);
    write_descriptor(root, server.port, &server.token, &root.to_string_lossy());
    server.state.lock().recompile_statuses = VecDeque::from([json!({
        "status": "completed", "compilationFailed": true, "errors": ["Assets/Foo.cs(1,1): error CS1002: broken"]
    })]);
    let opened = Opened::new(root);
    assert_eq!(
        opened.pipeline.recompile_scripts(&CancellationToken::new()).unwrap(),
        UnityRecompileResult::Failed { errors: 1 }
    );
}

#[test]
fn emits_test_progress_incrementally_as_results_arrive() {
    let temp = project();
    let root = temp.path();
    let server = MockServer::start(root);
    write_descriptor(root, server.port, &server.token, &root.to_string_lossy());
    {
        let mut state = server.state.lock();
        state.test_statuses = VecDeque::from([
            json!({
                "status": "running",
                "results": [{"fullName": "Game.Tests.PlayerTests.PlayerMoves", "status": "Passed", "duration": 0.25}],
            }),
            json!({
                "status": "completed",
                "duration": 0.5,
                "summary": {"total": 2, "passed": 1, "failed": 1, "skipped": 0, "inconclusive": 0},
                "results": [
                    {"fullName": "Game.Tests.PlayerTests.PlayerMoves", "status": "Passed", "duration": 0.25},
                    {
                        "fullName": "Game.Tests.PlayerTests.PlayerDies",
                        "status": "Failed",
                        "duration": 0.25,
                        "message": "Expected true",
                    },
                ],
            }),
        ]);
    }
    let events = Arc::new(Events::default());
    let trusted = Arc::new(AtomicBool::new(true));
    let closed = CancellationToken::new();
    let pipeline = UnityPipeline::new(root.to_path_buf(), events.clone(), trusted, closed.clone());
    let run = pipeline.run_tests(UnityTestMode::EditMode, None).unwrap();
    assert_eq!(run.status, UnityTestRunStatus::Completed);
    assert_eq!(run.results.len(), 2);
    let emitted = events.tests.lock();
    assert_eq!(emitted[0].status, UnityTestRunStatus::Running);
    assert!(emitted[0].results.is_empty());
    let partial = emitted
        .iter()
        .find(|run| run.status == UnityTestRunStatus::Running && run.results.len() == 1)
        .expect("the running snapshot with the first result was emitted");
    assert_eq!(partial.results[0].full_name, "Game.Tests.PlayerTests.PlayerMoves");
    assert_eq!(emitted.last().unwrap().status, UnityTestRunStatus::Completed);
    assert_eq!(emitted.last().unwrap().results.len(), 2);
}

#[test]
fn cancelling_a_test_request_emits_cancelled_and_keeps_partial_results() {
    let temp = project();
    let root = temp.path();
    let server = MockServer::start(root);
    write_descriptor(root, server.port, &server.token, &root.to_string_lossy());
    {
        let mut state = server.state.lock();
        let running = json!({
            "status": "running",
            "results": [{"fullName": "Game.Tests.PlayerTests.PlayerMoves", "status": "Passed", "duration": 0.25}],
        });
        state.test_statuses = VecDeque::from([running.clone()]);
        state.last_test_status = running;
    }
    let events = Arc::new(Events::default());
    let trusted = Arc::new(AtomicBool::new(true));
    let closed = CancellationToken::new();
    let pipeline = UnityPipeline::new(root.to_path_buf(), events.clone(), trusted, closed.clone());
    let cancel = CancellationToken::new();
    let worker = {
        let pipeline = pipeline.clone();
        let token = cancel.clone();
        std::thread::spawn(move || pipeline.run_tests_with_cancel(UnityTestMode::EditMode, None, &token))
    };
    eventually(
        || events.tests.lock().iter().any(|run| run.status == UnityTestRunStatus::Running && run.results.len() == 1),
        || "the first test result to arrive".into(),
    );
    cancel.cancel();
    let run = worker.join().unwrap().unwrap();
    assert_eq!(run.status, UnityTestRunStatus::Cancelled);
    assert_eq!(run.results.len(), 1);
    let emitted = events.tests.lock();
    assert_eq!(emitted.last().unwrap().status, UnityTestRunStatus::Cancelled);
    assert!(emitted.iter().all(|run| run.status != UnityTestRunStatus::Failed));
    drop(emitted);

    // The next run is not blocked by the cancelled one.
    {
        let mut state = server.state.lock();
        state.test_statuses = VecDeque::from([json!({
            "status": "completed",
            "duration": 0.1,
            "summary": {"total": 1, "passed": 1, "failed": 0, "skipped": 0, "inconclusive": 0},
            "results": [{"fullName": "Game.Tests.EditModeTest", "status": "Passed", "duration": 0.1}],
        })]);
    }
    let run = pipeline.run_tests(UnityTestMode::EditMode, None).unwrap();
    assert_eq!(run.status, UnityTestRunStatus::Completed);
}

#[test]
fn closing_the_project_during_a_test_run_emits_cancelled() {
    let temp = project();
    let root = temp.path();
    let server = MockServer::start(root);
    write_descriptor(root, server.port, &server.token, &root.to_string_lossy());
    {
        let mut state = server.state.lock();
        state.test_statuses = VecDeque::from([json!({"status": "running"})]);
        state.last_test_status = json!({"status": "running"});
    }
    let events = Arc::new(Events::default());
    let trusted = Arc::new(AtomicBool::new(true));
    let closed = CancellationToken::new();
    let pipeline = UnityPipeline::new(root.to_path_buf(), events.clone(), trusted, closed.clone());
    let worker = {
        let pipeline = pipeline.clone();
        std::thread::spawn(move || pipeline.run_tests(UnityTestMode::EditMode, None))
    };
    eventually(
        || server.state.lock().requests.iter().any(|request| request["command"] == "script test_status"),
        || "the test status poll".into(),
    );
    closed.cancel();
    let run = worker.join().unwrap().unwrap();
    assert_eq!(run.status, UnityTestRunStatus::Cancelled);
    assert_eq!(events.tests.lock().last().unwrap().status, UnityTestRunStatus::Cancelled);
}
