//! The IDE side of Claude Code's IDE integration, for `claude` in a terminal: MCP over a local
//! WebSocket that `~/.claude/ide/<port>.lock` announces. Claude shows its edits in the window's diff
//! viewer, follows the editor's selection and can open files. Each project window has its own server.
//!
//! The protocol has no public specification; the names and answers below are the ones the CLI uses.

use super::reports::{FocusedEditor, Reports};
use super::requests::Answer;
use super::tool::Call;
use crate::Host;
use futures::{SinkExt, StreamExt};
use ide_core::event::McpUiRequest;
use ide_core::{CancellationToken, Diagnostic, IdeError, IdeResult, Pos, Severity};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::net::Ipv4Addr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::http::{HeaderValue, StatusCode};

const NAME: &str = "OpenIDEA";
const TOKEN_HEADER: &str = "x-claude-code-ide-authorization";
const PROTOCOL_HEADER: &str = "sec-websocket-protocol";
/// Before a connection has shown the token.
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_CLIENTS: usize = 16;
/// A larger text is no diff to review by hand; Claude then asks in the terminal.
const MAX_REVIEWED_BYTES: usize = 5 * 1024 * 1024;

/// The servers of the open windows.
#[derive(Default)]
pub struct ClaudeIde {
    /// Claude Code's configuration folder; `None` keeps the integration off (tests, tools).
    config_dir: Mutex<Option<PathBuf>>,
    windows: Mutex<HashMap<String, Arc<Server>>>,
}

struct Server {
    window: String,
    port: u16,
    token: String,
    lock_file: PathBuf,
    stop: CancellationToken,
    clients: Mutex<HashMap<u64, mpsc::UnboundedSender<Message>>>,
    next_client: AtomicU64,
    /// The file whose selection the clients hold.
    selected: Mutex<Option<PathBuf>>,
}

impl Drop for Server {
    fn drop(&mut self) {
        self.stop.cancel();
        let _ = std::fs::remove_file(&self.lock_file);
    }
}

impl ClaudeIde {
    /// Lets windows announce themselves in Claude Code's own folder: `CLAUDE_CONFIG_DIR`, or `~/.claude`.
    pub fn enable(&self, host: &Host) {
        let custom = std::env::var_os("CLAUDE_CONFIG_DIR").filter(|dir| !dir.is_empty()).map(PathBuf::from);
        *self.config_dir.lock() = custom.or_else(|| host.home_dir().map(|home| home.join(".claude")));
    }

    /// Starts or stops the servers of the open windows to match the `mcpServer.claudeCodeIde` setting.
    pub(crate) fn apply(&self, host: &Arc<Host>) {
        if !host.global_settings.effective().mcp_server.claude_code_ide {
            self.windows.lock().clear();
            return;
        }
        let windows: Vec<String> = host.projects.read().keys().cloned().collect();
        for window in windows.iter().filter(|w| host.mcp_requests.window_ready(w)) {
            self.start(host, window);
        }
    }

    /// `window` can show requests now: Claude Code may connect to it.
    pub(crate) fn start(&self, host: &Arc<Host>, window: &str) {
        let Some(dir) = self.config_dir.lock().clone().filter(|dir| dir.is_dir()) else { return };
        let Ok(project) = host.project(window) else { return };
        if !host.global_settings.effective().mcp_server.claude_code_ide || project.light || !project.is_trusted() {
            return;
        }
        let mut windows = self.windows.lock();
        if windows.contains_key(window) {
            return;
        }
        let folders = folders(&project);
        match Server::start(host, window, &folders, &dir.join("ide")) {
            Ok(server) => {
                windows.insert(window.to_owned(), server);
            }
            Err(e) => tracing::warn!("Claude Code IDE integration: {e}"),
        }
    }

    pub(crate) fn stop(&self, window: &str) {
        self.windows.lock().remove(window);
    }

    /// The variables that make `claude` in a terminal of `window` connect by itself.
    pub(crate) fn terminal_env(&self, window: &str) -> Vec<(String, String)> {
        self.windows.lock().get(window).map_or_else(Vec::new, |server| {
            vec![
                ("CLAUDE_CODE_SSE_PORT".into(), server.port.to_string()),
                ("ENABLE_IDE_INTEGRATION".into(), "true".into()),
            ]
        })
    }

    /// Tells Claude the selection of `window`'s current editor.
    pub(crate) fn selection_changed(&self, window: &str, reports: &Reports) {
        let Some(server) = self.windows.lock().get(window).cloned() else { return };
        if let Some(editor) = reports.current(window) {
            server.send_selection(&editor);
        }
    }

    /// Claude keeps a selection until the next one and adds it to the user's message. One whose file
    /// was closed is taken back, unless another editor is current and sends its own.
    pub(crate) fn drop_closed_selection(&self, window: &str, reports: &Reports) {
        let Some(server) = self.windows.lock().get(window).cloned() else { return };
        if reports.current(window).is_some() {
            return;
        }
        let open = reports.editors(&[window.to_owned()]);
        let mut selected = server.selected.lock();
        if selected.take_if(|path| !open.contains(path)).is_some() {
            server.send_to_clients(&no_selection_message());
        }
    }
}

impl Server {
    fn start(host: &Arc<Host>, window: &str, folders: &[PathBuf], dir: &Path) -> std::io::Result<Arc<Self>> {
        let listener = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        listener.set_nonblocking(true)?;
        let port = listener.local_addr()?.port();
        let token = ide_mcp::new_token()?;
        remove_stale_locks(dir);
        let lock_file = dir.join(format!("{port}.lock"));
        let lock = json!({
            "pid": std::process::id(),
            "workspaceFolders": folders,
            "ideName": NAME,
            "transport": "ws",
            "runningInWindows": cfg!(windows),
            "authToken": token,
        });
        std::fs::create_dir_all(dir)?;
        ide_core::private_temp::write_private(&lock_file, lock.to_string().as_bytes())?;
        let server = Arc::new(Self {
            window: window.to_owned(),
            port,
            token,
            lock_file,
            stop: CancellationToken::new(),
            clients: Mutex::default(),
            next_client: AtomicU64::new(0),
            selected: Mutex::default(),
        });
        let (stop, weak, host_weak) = (server.stop.clone(), Arc::downgrade(&server), Arc::downgrade(host));
        host.runtime.spawn(async move {
            let Ok(listener) = TcpListener::from_std(listener) else { return };
            loop {
                let stream = tokio::select! {
                    () = stop.cancelled() => return,
                    accepted = listener.accept() => match accepted {
                        Ok((stream, _)) => stream,
                        Err(_) => {
                            tokio::time::sleep(Duration::from_millis(100)).await;
                            continue;
                        }
                    },
                };
                let (Some(server), Some(host)) = (weak.upgrade(), host_weak.upgrade()) else { return };
                if server.clients.lock().len() < MAX_CLIENTS {
                    tokio::spawn(serve(
                        stream,
                        server.token.clone(),
                        Arc::downgrade(&server),
                        Arc::downgrade(&host),
                        stop.clone(),
                    ));
                }
            }
        });
        Ok(server)
    }

    fn send_selection(&self, editor: &FocusedEditor) {
        let mut selected = self.selected.lock();
        *selected = Some(editor.path.clone().into());
        self.send_to_clients(&selection_message(editor));
    }

    fn send_to_clients(&self, message: &Message) {
        for client in self.clients.lock().values() {
            let _ = client.send(message.clone());
        }
    }
}

fn folders(project: &crate::project::Project) -> Vec<PathBuf> {
    std::iter::once(project.root.clone()).chain(project.content_roots()).collect()
}

/// Lock files of OpenIDEA processes that ended without removing them.
fn remove_stale_locks(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for path in entries.flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|e| e == "lock")) {
        let Some(lock) = std::fs::read(&path).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()) else {
            continue;
        };
        let pid = lock["pid"].as_u64().and_then(|pid| u32::try_from(pid).ok());
        if lock["ideName"] == NAME && pid.is_some_and(|pid| !ide_core::process::process_alive(pid)) {
            let _ = std::fs::remove_file(&path);
        }
    }
}

/// Lets a client in that sent the lock file's token, which a web page can't.
#[allow(clippy::result_large_err)]
fn authorize(token: &str, request: &Request, mut response: Response) -> Result<Response, ErrorResponse> {
    let sent = request.headers().get(TOKEN_HEADER).and_then(|v| v.to_str().ok()).unwrap_or_default();
    if !crate::web_server::constant_time_eq(sent, token) {
        let mut refused = ErrorResponse::new(None);
        *refused.status_mut() = StatusCode::UNAUTHORIZED;
        return Err(refused);
    }
    let asked = request.headers().get(PROTOCOL_HEADER).and_then(|v| v.to_str().ok()).unwrap_or_default();
    if asked.split(',').any(|p| p.trim() == "mcp") {
        response.headers_mut().insert(PROTOCOL_HEADER, HeaderValue::from_static("mcp"));
    }
    Ok(response)
}

/// What a client's calls need after their connection may have closed.
struct Client {
    id: u64,
    out: mpsc::UnboundedSender<Message>,
    /// Cancelled when the connection closes.
    closed: CancellationToken,
    calls: Mutex<HashMap<String, CancellationToken>>,
    /// The diffs under review by the tab name Claude gave them.
    diffs: Mutex<HashMap<String, CancellationToken>>,
}

#[allow(clippy::result_large_err)]
async fn serve(
    stream: TcpStream,
    token: String,
    server: std::sync::Weak<Server>,
    host: std::sync::Weak<Host>,
    stop: CancellationToken,
) {
    let accept = tokio_tungstenite::accept_hdr_async(stream, |request: &Request, response: Response| {
        authorize(&token, request, response)
    });
    let Ok(Ok(socket)) = tokio::time::timeout(HANDSHAKE_TIMEOUT, accept).await else { return };
    let (mut write, mut read) = socket.split();
    let (out, mut queued) = mpsc::unbounded_channel::<Message>();
    let closed = stop.child_token();
    let client = {
        let Some(server) = server.upgrade() else { return };
        let id = server.next_client.fetch_add(1, Ordering::Relaxed);
        server.clients.lock().insert(id, out.clone());
        Arc::new(Client { id, out, closed: closed.clone(), calls: Mutex::default(), diffs: Mutex::default() })
    };
    loop {
        let message = tokio::select! {
            () = closed.cancelled() => break,
            Some(message) = queued.recv() => {
                if write.send(message).await.is_err() {
                    break;
                }
                continue;
            }
            message = read.next() => message,
        };
        match message {
            Some(Ok(Message::Text(text))) => {
                if let Ok(message) = serde_json::from_str::<Value>(&text) {
                    receive(message, &client, &server, &host);
                }
            }
            Some(Ok(Message::Close(_)) | Err(_)) | None => break,
            Some(Ok(_)) => {}
        }
    }
    closed.cancel();
    if let Some(server) = server.upgrade() {
        server.clients.lock().remove(&client.id);
    }
}

fn receive(message: Value, client: &Arc<Client>, server: &std::sync::Weak<Server>, host: &std::sync::Weak<Host>) {
    let (Some(server), Some(host)) = (server.upgrade(), host.upgrade()) else { return };
    let method = message["method"].as_str().unwrap_or_default().to_owned();
    let id = message.get("id").filter(|id| !id.is_null()).cloned();
    let Some(id) = id else {
        match method.as_str() {
            // The CLI starts to listen for the selection a moment after it sent this.
            "ide_connected" => {
                let (client, server) = (client.clone(), Arc::downgrade(&server));
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(500)).await;
                    let Some(server) = server.upgrade() else { return };
                    let mut selected = server.selected.lock();
                    if let Some(editor) = host.mcp_reports.current(&server.window) {
                        let _ = client.out.send(selection_message(&editor));
                        *selected = Some(editor.path.into());
                    }
                });
            }
            "notifications/cancelled" => {
                if let Some(call) = client.calls.lock().remove(&message["params"]["requestId"].to_string()) {
                    call.cancel();
                }
            }
            _ => {}
        }
        return;
    };
    let reply = |result: Result<Value, (i64, String)>| {
        let message = match result {
            Ok(result) => json!({ "jsonrpc": "2.0", "id": id, "result": result }),
            Err((code, message)) => {
                json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
            }
        };
        Message::text(message.to_string())
    };
    let answer = match method.as_str() {
        "initialize" => Ok(json!({
            "protocolVersion": message["params"]["protocolVersion"].as_str().unwrap_or("2025-03-26"),
            "capabilities": { "tools": {} },
            "serverInfo": { "name": NAME, "version": env!("CARGO_PKG_VERSION") },
        })),
        "ping" => Ok(json!({})),
        "tools/list" => Ok(json!({ "tools": tools() })),
        "tools/call" => {
            let call = client.closed.child_token();
            client.calls.lock().insert(id.to_string(), call.clone());
            let (client, id_key) = (client.clone(), id.to_string());
            let name = message["params"]["name"].as_str().unwrap_or_default().to_owned();
            let args = message["params"]["arguments"].clone();
            let window = server.window.clone();
            let error_id = id.clone();
            tokio::spawn(async move {
                let result = call_tool(&host, &window, &client, &name, args, call).await;
                client.calls.lock().remove(&id_key);
                let message = match result {
                    Ok(texts) => {
                        let content: Vec<Value> = texts.iter().map(|t| json!({ "type": "text", "text": t })).collect();
                        json!({ "jsonrpc": "2.0", "id": error_id, "result": { "content": content } })
                    }
                    Err(e) => {
                        json!({ "jsonrpc": "2.0", "id": error_id, "error": { "code": -32000, "message": e.message } })
                    }
                };
                let _ = client.out.send(Message::text(message.to_string()));
            });
            return;
        }
        _ => Err((-32601, format!("unknown method {method}"))),
    };
    let _ = client.out.send(reply(answer));
}

fn tools() -> Value {
    let tool = |name: &str, description: &str, properties: Value, required: &[&str]| {
        json!({ "name": name, "description": description,
            "inputSchema": { "type": "object", "properties": properties, "required": required } })
    };
    let (string, boolean) = (json!({ "type": "string" }), json!({ "type": "boolean" }));
    json!([
        tool(
            "openDiff",
            "Shows a proposed edit in the IDE's diff viewer and waits until the user accepts or rejects it",
            json!({ "old_file_path": string, "new_file_path": string, "new_file_contents": string, "tab_name": string }),
            &["old_file_path", "new_file_path", "new_file_contents", "tab_name"]
        ),
        tool("close_tab", "Closes a diff that openDiff opened", json!({ "tab_name": string }), &["tab_name"]),
        tool("closeAllDiffTabs", "Closes the diffs that openDiff opened", json!({}), &[]),
        tool(
            "openFile",
            "Opens a file in the editor and optionally selects a range of text",
            json!({ "filePath": string, "preview": boolean, "startText": string, "endText": string,
                "selectToEndOfLine": boolean, "makeFrontmost": boolean }),
            &["filePath"]
        ),
        tool("getCurrentSelection", "Returns the selection of the active editor", json!({}), &[]),
        tool("getLatestSelection", "Returns the most recent selection", json!({}), &[]),
        tool("getOpenEditors", "Returns the files open in the editor", json!({}), &[]),
        tool("getWorkspaceFolders", "Returns the folders of the open project", json!({}), &[]),
        tool(
            "checkDocumentDirty",
            "Whether an open file has unsaved changes",
            json!({ "filePath": string }),
            &["filePath"]
        ),
        tool("saveDocument", "Saves an open file", json!({ "filePath": string }), &["filePath"]),
        tool(
            "getDiagnostics",
            "Returns the problems the IDE shows for a file (errors, warnings and hints of language servers, \
             linters and inspections), or for every file with problems. Lines and characters are zero-based",
            json!({ "uri": { "type": "string", "description": "The file, as file:///absolute/path; all files without it" } }),
            &[]
        ),
    ])
}

async fn call_tool(
    host: &Arc<Host>,
    window: &str,
    client: &Client,
    name: &str,
    args: Value,
    cancel: CancellationToken,
) -> IdeResult<Vec<String>> {
    let project = host.project(window)?;
    if !project.is_trusted() {
        return Err(IdeError::unavailable("the project is in Restricted Mode"));
    }
    let call = Call {
        client: "Claude Code".into(),
        caller_session: None,
        tool: name.into(),
        host: host.clone(),
        root: project.root.clone(),
        project,
        window: window.into(),
        args,
        cancel,
        confirm_wait_ms: Arc::new(AtomicU64::new(0)),
    };
    let one = |text: String| Ok(vec![text]);
    match name {
        "openDiff" => open_diff(&call, client).await,
        "close_tab" => {
            if let Some(diff) = client.diffs.lock().remove(&call.str("tab_name")?) {
                diff.cancel();
            }
            one("TAB_CLOSED".into())
        }
        "closeAllDiffTabs" => {
            let diffs = std::mem::take(&mut *client.diffs.lock());
            diffs.values().for_each(CancellationToken::cancel);
            one(format!("CLOSED_{}_DIFF_TABS", diffs.len()))
        }
        "openFile" => open_file(&call).await,
        "getCurrentSelection" | "getLatestSelection" => one(match host.mcp_reports.current(window) {
            Some(editor) => {
                let mut selection = selection_params(&editor);
                selection["success"] = json!(true);
                selection.to_string()
            }
            None => json!({ "success": false, "message": "No active editor found" }).to_string(),
        }),
        "getOpenEditors" => {
            let active = host.mcp_reports.current(window).map(|e| PathBuf::from(e.path));
            let tabs: Vec<Value> = host
                .mcp_reports
                .editors(&[window.to_owned()])
                .iter()
                .map(|path| {
                    json!({ "uri": file_url(path), "label": path.file_name().map(|n| n.to_string_lossy()),
                        "isActive": active.as_ref() == Some(path), "isDirty": dirty(&call, path).unwrap_or(false) })
                })
                .collect();
            one(json!({ "tabs": tabs }).to_string())
        }
        "getWorkspaceFolders" => {
            let folders: Vec<Value> = folders(&call.project)
                .iter()
                .map(|path| json!({ "name": path.file_name().map(|n| n.to_string_lossy()), "uri": file_url(path), "path": path }))
                .collect();
            one(json!({ "success": true, "folders": folders, "rootPath": call.root }).to_string())
        }
        "checkDocumentDirty" => {
            let path = absolute(&call, &call.str("filePath")?);
            one(match dirty(&call, &path) {
                Some(dirty) => json!({ "success": true, "filePath": path, "isDirty": dirty, "isUntitled": false }),
                None => json!({ "success": false, "message": format!("Document not open: {}", path.display()) }),
            }
            .to_string())
        }
        "saveDocument" => {
            let path = absolute(&call, &call.str("filePath")?);
            let documents = call.project.documents.clone();
            let saved = {
                let path = path.clone();
                host.blocking(move || documents.by_path(&path).map(|doc| documents.save(doc)).transpose()).await?
            };
            one(match saved {
                Some(()) => json!({ "success": true, "filePath": path, "saved": true, "message": "Document saved successfully" }),
                None => json!({ "success": false, "message": format!("Document not open: {}", path.display()) }),
            }
            .to_string())
        }
        "getDiagnostics" => {
            let mut files = host.mcp_reports.problems(&[window.to_owned()]);
            // Claude matches the answers before and after its edit by their URI, so it gets back the one it sent.
            one(match call.opt_str("uri")?.filter(|uri| !uri.is_empty()) {
                Some(uri) => {
                    let path = uri_path(&call, &uri);
                    files.retain(|file| file.path.0 == path);
                    let items: Vec<Value> = files.iter().flat_map(|file| &file.items).map(diagnostic).collect();
                    json!([{ "uri": uri, "diagnostics": items }])
                }
                None => files
                    .iter()
                    .filter(|file| file.path.0.is_absolute())
                    .map(|file| {
                        let items: Vec<Value> = file.items.iter().map(diagnostic).collect();
                        json!({ "uri": plain_file_uri(&file.path.0), "diagnostics": items })
                    })
                    .collect(),
            }
            .to_string())
        }
        _ => Err(IdeError::invalid(format!("unknown tool {name}"))),
    }
}

/// How Claude Code itself names a file it asks about: not percent-encoded. It ignores the problems
/// of a file it can't match by this text.
fn plain_file_uri(path: &Path) -> String {
    format!("file://{}", path.display())
}

fn uri_path(call: &Call, uri: &str) -> PathBuf {
    let plain = absolute(call, uri.strip_prefix("file://").unwrap_or(uri));
    if plain.exists() {
        return plain;
    }
    // The model may percent-encode it.
    let decoded = url::Url::parse(uri).ok().and_then(|url| url.to_file_path().ok());
    decoded.map_or(plain, |path| ide_core::canonicalize(&path).unwrap_or(path))
}

fn diagnostic(problem: &Diagnostic) -> Value {
    let severity = match problem.severity {
        Severity::Error => "Error",
        Severity::Warning => "Warning",
        Severity::Info => "Info",
        Severity::Hint => "Hint",
    };
    let mut item = json!({ "message": problem.message, "severity": severity, "range": {
        "start": position(problem.range.start), "end": position(problem.range.end) } });
    for (key, value) in [("source", &problem.source), ("code", &problem.code)] {
        if let Some(value) = value {
            item[key] = json!(value);
        }
    }
    item
}

fn position(at: Pos) -> Value {
    json!({ "line": at.line, "character": at.col })
}

/// Shows the edit and waits for the user. Whatever ends the review without a decision counts as a
/// rejection: Claude writes the file itself once the answer is `FILE_SAVED`.
async fn open_diff(call: &Call, client: &Client) -> IdeResult<Vec<String>> {
    let path = absolute(call, &call.str("new_file_path")?);
    let (old, new_text) = (absolute(call, &call.str("old_file_path")?), call.str("new_file_contents")?);
    let tab = call.str("tab_name")?;
    let documents = call.project.documents.clone();
    let old_text = call
        .host
        .blocking(move || {
            if let Some(text) = documents.text_of(&old) {
                return Ok(Some(text));
            }
            match std::fs::metadata(&old) {
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
                Err(e) => return Err(IdeError::unavailable(format!("cannot read {}: {e}", old.display()))),
                Ok(meta) if meta.len() > MAX_REVIEWED_BYTES as u64 => {
                    return Err(IdeError::unavailable(format!("{} is too large to review", old.display())));
                }
                Ok(_) => {}
            }
            std::fs::read_to_string(&old)
                .map(Some)
                .map_err(|e| IdeError::unavailable(format!("cannot read {}: {e}", old.display())))
        })
        .await?;
    if new_text.len() > MAX_REVIEWED_BYTES {
        return Err(IdeError::unavailable("the proposed text is too large to review"));
    }
    let review = call.cancel.child_token();
    if let Some(replaced) = client.diffs.lock().insert(tab.clone(), review.clone()) {
        replaced.cancel();
    }
    let request = McpUiRequest::ReviewEdit { path: path.into(), old_text, new_text: new_text.clone() };
    let answer = tokio::select! {
        () = review.cancelled() => Ok(Answer::Denied),
        answer = call.host.mcp_requests.review(call, request) => answer,
    };
    // A later diff may have taken the name.
    client.diffs.lock().retain(|_, open| !open.is_cancelled());
    if !review.is_cancelled() {
        client.diffs.lock().remove(&tab);
    }
    Ok(match answer? {
        Answer::Allowed(_) => vec!["FILE_SAVED".into(), new_text],
        Answer::Denied => vec!["DIFF_REJECTED".into()],
    })
}

async fn open_file(call: &Call) -> IdeResult<Vec<String>> {
    let path = absolute(call, &call.str("filePath")?);
    let (start, end) = (call.opt_str("startText")?, call.opt_str("endText")?);
    let front = call.opt_bool("makeFrontmost")?.unwrap_or(true);
    let to_line_end = call.opt_bool("selectToEndOfLine")?.unwrap_or(false);
    let documents = call.project.documents.clone();
    let text = {
        let path = path.clone();
        call.host
            .blocking(move || {
                documents.text_of(&path).map_or_else(
                    || {
                        std::fs::read_to_string(&path)
                            .map_err(|e| IdeError::not_found(format!("cannot read {}: {e}", path.display())))
                    },
                    Ok,
                )
            })
            .await?
    };
    let range = start.and_then(|start| text_range(&text, &start, end.as_deref(), to_line_end));
    let (line, column) = range.map_or((None, None), |(from, _)| (Some(from.0), Some(from.1)));
    let (end_line, end_column) = range.map_or((None, None), |(_, to)| (Some(to.0), Some(to.1)));
    let request = McpUiRequest::OpenFile {
        path: path.clone().into(),
        line,
        column,
        end_line,
        end_column,
        focus: Some(false),
        preview: call.opt_bool("preview")?,
    };
    call.host.mcp_requests.ask(call, request).await?;
    Ok(vec![if front {
        format!("Opened file: {}", path.display())
    } else {
        json!({ "success": true, "filePath": path, "lineCount": text.lines().count() }).to_string()
    }])
}

type Position = (u32, u32);

/// 1-based lines and UTF-16 columns from the first `start` to the `end` after it.
fn text_range(text: &str, start: &str, end: Option<&str>, to_line_end: bool) -> Option<(Position, Position)> {
    let from = text.find(start)?;
    let mut to = from + start.len();
    if let Some(end) = end.filter(|end| !end.is_empty()) {
        to = text[to..].find(end).map_or(to, |at| to + at + end.len());
    }
    if to_line_end {
        to = text[to..].find('\n').map_or(text.len(), |at| to + at);
    }
    let position = |at: usize| {
        let line_start = text[..at].rfind('\n').map_or(0, |i| i + 1);
        let line = text[..at].matches('\n').count() as u32 + 1;
        (line, text[line_start..at].encode_utf16().count() as u32 + 1)
    };
    Some((position(from), position(to)))
}

fn absolute(call: &Call, path: &str) -> PathBuf {
    let path = call.root.join(path);
    ide_core::canonicalize(&path).unwrap_or(path)
}

/// `None` for a file that is not open.
fn dirty(call: &Call, path: &Path) -> Option<bool> {
    let documents = &call.project.documents;
    documents.by_path(path).and_then(|doc| documents.is_dirty(doc).ok())
}

fn file_url(path: &Path) -> Option<String> {
    url::Url::from_file_path(path).ok().map(|url| url.to_string())
}

fn selection_params(editor: &FocusedEditor) -> Value {
    let path = Path::new(&editor.path.0);
    json!({
        "text": editor.selected_text,
        "filePath": path,
        "fileUrl": file_url(path),
        "selection": {
            "start": position(editor.selection.start),
            "end": position(editor.selection.end),
            "isEmpty": editor.selection.start == editor.selection.end,
        },
    })
}

/// Without a path Claude forgets the last selection; with one it takes the file for the open one.
fn no_selection_message() -> Message {
    let start = json!({ "line": 0, "character": 0 });
    let params = json!({ "text": "", "filePath": "", "selection": { "start": start, "end": start, "isEmpty": true } });
    Message::text(json!({ "jsonrpc": "2.0", "method": "selection_changed", "params": params }).to_string())
}

fn selection_message(editor: &FocusedEditor) -> Message {
    let params = selection_params(editor);
    Message::text(json!({ "jsonrpc": "2.0", "method": "selection_changed", "params": params }).to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::HostConfig;
    use crate::mcp::service::mcp_ui_ready;
    use ide_core::{IdeEvent, Range};
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;

    type Events = Arc<Mutex<Vec<IdeEvent>>>;
    type Socket = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<TcpStream>>;

    /// A trusted project open in the ready window `main`, announced to Claude Code.
    struct Fixture {
        host: Arc<Host>,
        root: PathBuf,
        locks: PathBuf,
        events: Events,
        _temp: tempfile::TempDir,
    }

    impl Fixture {
        async fn new() -> Self {
            let temp = tempfile::tempdir().unwrap();
            let base = ide_core::canonicalize(temp.path()).unwrap();
            let (root, claude) = (base.join("project"), base.join("claude"));
            std::fs::create_dir_all(&root).unwrap();
            std::fs::create_dir_all(&claude).unwrap();
            let events = Events::default();
            let sink = events.clone();
            let host = Arc::new(Host::new(HostConfig {
                local_data_dir: base.join("local"),
                sink_for: Box::new(move |_| {
                    let events = sink.clone();
                    Arc::new(move |e| events.lock().push(e))
                }),
                ..HostConfig::for_test(&base)
            }));
            host.open_project("main", &root).unwrap();
            host.set_project_trust(&root, true, false).await.unwrap();
            *host.claude_ide.config_dir.lock() = Some(claude.clone());
            mcp_ui_ready(&host, "main", true).unwrap();
            Self { host, root, locks: claude.join("ide"), events, _temp: temp }
        }

        fn lock_files(&self) -> Vec<PathBuf> {
            std::fs::read_dir(&self.locks).map_or_else(|_| vec![], |d| d.flatten().map(|e| e.path()).collect())
        }

        /// Connects like the CLI does, with `token` or the lock file's.
        async fn connect(&self, token: Option<&str>) -> Result<Socket, tokio_tungstenite::tungstenite::Error> {
            let file = self.lock_files().pop().unwrap();
            let lock: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
            assert_eq!(lock["workspaceFolders"][0], json!(self.root));
            let port = file.file_stem().unwrap().to_str().unwrap();
            let mut request = format!("ws://127.0.0.1:{port}").into_client_request().unwrap();
            let token = token.unwrap_or_else(|| lock["authToken"].as_str().unwrap());
            request.headers_mut().insert(TOKEN_HEADER, HeaderValue::from_str(token).unwrap());
            request.headers_mut().insert(PROTOCOL_HEADER, HeaderValue::from_static("mcp"));
            tokio_tungstenite::connect_async(request).await.map(|(socket, _)| socket)
        }

        /// The edit the window was asked to show.
        async fn shown_edit(&self) -> (u32, Option<String>, String) {
            loop {
                let found = self.events.lock().iter().rev().find_map(|e| match e {
                    IdeEvent::McpRequest { id, request: McpUiRequest::ReviewEdit { old_text, new_text, .. } } => {
                        Some((*id, old_text.clone(), new_text.clone()))
                    }
                    _ => None,
                });
                if let Some(found) = found {
                    self.events.lock().clear();
                    return found;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        }
    }

    async fn send(socket: &mut Socket, message: Value) {
        socket.send(Message::text(message.to_string())).await.unwrap();
    }

    async fn next(socket: &mut Socket) -> Value {
        let message = tokio::time::timeout(Duration::from_secs(20), socket.next()).await.unwrap().unwrap().unwrap();
        serde_json::from_str(message.to_text().unwrap()).unwrap()
    }

    fn open_diff_call(id: u32, path: &Path, text: &str) -> Value {
        json!({ "jsonrpc": "2.0", "id": id, "method": "tools/call", "params": { "name": "openDiff", "arguments": {
            "old_file_path": path, "new_file_path": path, "new_file_contents": text, "tab_name": format!("tab {id}") } } })
    }

    async fn call(socket: &mut Socket, name: &str, arguments: Value) -> Value {
        let params = json!({ "name": name, "arguments": arguments });
        send(socket, json!({ "jsonrpc": "2.0", "id": 9, "method": "tools/call", "params": params })).await;
        serde_json::from_str(texts(&next(socket).await)[0]).unwrap()
    }

    fn texts(answer: &Value) -> Vec<&str> {
        answer["result"]["content"].as_array().unwrap().iter().map(|c| c["text"].as_str().unwrap()).collect()
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn only_a_client_with_the_token_gets_in() {
        let f = Fixture::new().await;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&f.lock_files()[0]).unwrap().permissions().mode();
            assert_eq!(mode & 0o077, 0, "others can read the token");
        }
        assert!(f.connect(Some("wrong")).await.is_err());
        assert!(f.connect(Some("")).await.is_err());
        let mut socket = f.connect(None).await.unwrap();
        send(
            &mut socket,
            json!({ "jsonrpc": "2.0", "id": 0, "method": "initialize", "params": { "protocolVersion": "2025-06-18" } }),
        )
        .await;
        let answer = next(&mut socket).await;
        assert_eq!(answer["result"]["protocolVersion"], "2025-06-18");
        assert_eq!(answer["result"]["serverInfo"]["name"], NAME);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn the_user_decides_on_a_proposed_edit() {
        let f = Fixture::new().await;
        let file = f.root.join("a.txt");
        std::fs::write(&file, "one\n").unwrap();
        let mut socket = f.connect(None).await.unwrap();

        send(&mut socket, open_diff_call(1, &file, "two\n")).await;
        let (id, old, new) = f.shown_edit().await;
        assert_eq!((old.as_deref(), new.as_str()), (Some("one\n"), "two\n"));
        f.host.mcp_requests.answer("main", id, true, None).unwrap();
        assert_eq!(texts(&next(&mut socket).await), ["FILE_SAVED", "two\n"]);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "one\n", "Claude writes the file");

        send(&mut socket, open_diff_call(2, &f.root.join("new.txt"), "x")).await;
        let (id, old, _) = f.shown_edit().await;
        assert_eq!(old, None);
        f.host.mcp_requests.answer("main", id, false, None).unwrap();
        assert_eq!(texts(&next(&mut socket).await), ["DIFF_REJECTED"]);

        // Answered in the terminal: Claude closes the tab.
        send(&mut socket, open_diff_call(3, &file, "three\n")).await;
        let (id, ..) = f.shown_edit().await;
        send(
            &mut socket,
            json!({ "jsonrpc": "2.0", "id": 4, "method": "tools/call",
            "params": { "name": "close_tab", "arguments": { "tab_name": "tab 3" } } }),
        )
        .await;
        let mut answers = [next(&mut socket).await, next(&mut socket).await];
        answers.sort_by_key(|a| a["id"].as_u64());
        assert_eq!(texts(&answers[0]), ["DIFF_REJECTED"]);
        assert_eq!(texts(&answers[1]), ["TAB_CLOSED"]);
        assert!(
            f.events.lock().iter().any(|e| matches!(e, IdeEvent::McpRequestClosed { id: closed } if *closed == id))
        );
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn an_edit_is_withdrawn_when_claude_disconnects() {
        let f = Fixture::new().await;
        let mut socket = f.connect(None).await.unwrap();
        send(&mut socket, open_diff_call(1, &f.root.join("a.txt"), "x")).await;
        let (id, ..) = f.shown_edit().await;
        drop(socket);
        tokio::time::timeout(Duration::from_secs(20), async {
            while !f
                .events
                .lock()
                .iter()
                .any(|e| matches!(e, IdeEvent::McpRequestClosed { id: closed } if *closed == id))
            {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn the_selection_reaches_claude() {
        let f = Fixture::new().await;
        let mut socket = f.connect(None).await.unwrap();
        send(&mut socket, json!({ "jsonrpc": "2.0", "id": 0, "method": "ping" })).await;
        next(&mut socket).await;
        let editor = FocusedEditor {
            path: f.root.join("a.txt").into(),
            selection: Range { start: Pos { line: 1, col: 0 }, end: Pos { line: 1, col: 3 } },
            selected_text: "two".into(),
            agent_fallback: false,
        };
        super::super::mcp_set_focused_editor(&f.host, "main", Some(editor), true).unwrap();
        let sent = next(&mut socket).await;
        assert_eq!(sent["method"], "selection_changed");
        assert_eq!(sent["params"]["text"], "two");
        assert_eq!(sent["params"]["selection"]["end"], json!({ "line": 1, "character": 3 }));

        // What was selected before Claude connected.
        let mut later = f.connect(None).await.unwrap();
        send(&mut later, json!({ "jsonrpc": "2.0", "method": "ide_connected", "params": { "pid": 1 } })).await;
        assert_eq!(next(&mut later).await, sent);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_closed_file_takes_its_selection_along() {
        let f = Fixture::new().await;
        let mut socket = f.connect(None).await.unwrap();
        send(&mut socket, json!({ "jsonrpc": "2.0", "id": 0, "method": "ping" })).await;
        next(&mut socket).await;
        let path = f.root.join("a.txt");
        let editor = FocusedEditor {
            path: path.clone().into(),
            selection: Range { start: Pos { line: 0, col: 0 }, end: Pos { line: 0, col: 3 } },
            selected_text: "one".into(),
            agent_fallback: false,
        };
        let open = |paths: Vec<PathBuf>| {
            let paths = paths.into_iter().map(Into::into).collect();
            super::super::mcp_set_open_editors(&f.host, "main", paths).unwrap();
        };
        let focus = |editor| super::super::mcp_set_focused_editor(&f.host, "main", editor, true).unwrap();

        let ping = json!({ "jsonrpc": "2.0", "id": 1, "method": "ping" });

        // The two reports of a closed file arrive in either order.
        for focus_first in [true, false] {
            open(vec![path.clone()]);
            focus(Some(editor.clone()));
            assert_eq!(next(&mut socket).await["params"]["text"], "one");
            if focus_first {
                // Another kind of tab is in front at first, such as the diff of Claude's own edit.
                focus(None);
                send(&mut socket, ping.clone()).await;
                assert_eq!(next(&mut socket).await["id"], 1, "the file is still open");
                open(vec![]);
            } else {
                open(vec![]);
                focus(None);
            }
            let sent = next(&mut socket).await;
            assert_eq!(sent["method"], "selection_changed");
            assert_eq!((&sent["params"]["text"], &sent["params"]["filePath"]), (&json!(""), &json!("")));
            assert_eq!(sent["params"]["selection"]["isEmpty"], true);
        }
        focus(None);
        send(&mut socket, ping).await;
        assert_eq!(next(&mut socket).await["id"], 1, "it is told once");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_window_is_announced_only_while_it_may_connect() {
        let f = Fixture::new().await;
        assert_eq!(f.lock_files().len(), 1);
        assert_eq!(f.host.claude_ide.terminal_env("main").len(), 2);
        let mut socket = f.connect(None).await.unwrap();
        f.host.set_project_trust(&f.root, false, false).await.unwrap();
        assert!(f.lock_files().is_empty());
        assert!(f.host.claude_ide.terminal_env("main").is_empty());
        let closed = tokio::time::timeout(Duration::from_secs(20), socket.next()).await.unwrap();
        assert!(!matches!(closed, Some(Ok(Message::Text(_)))));

        f.host.set_project_trust(&f.root, true, false).await.unwrap();
        mcp_ui_ready(&f.host, "main", true).unwrap();
        assert_eq!(f.lock_files().len(), 1);
        let off = json!(false);
        f.host.global_settings.set(ide_workspace::SettingsScope::Global, "mcpServer.claudeCodeIde", off).unwrap();
        f.host.claude_ide.apply(&f.host);
        assert!(f.lock_files().is_empty());
    }

    #[test]
    fn only_dead_locks_of_this_ide_are_removed() {
        let dir = tempfile::tempdir().unwrap();
        let lock = |name: &str, ide: &str, pid: u32| {
            std::fs::write(dir.path().join(name), json!({ "ideName": ide, "pid": pid }).to_string()).unwrap();
        };
        lock("1.lock", NAME, u32::MAX / 4);
        lock("2.lock", NAME, std::process::id());
        lock("3.lock", "Other", u32::MAX / 4);
        remove_stale_locks(dir.path());
        let mut left: Vec<_> = std::fs::read_dir(dir.path()).unwrap().flatten().map(|e| e.file_name()).collect();
        left.sort();
        assert_eq!(left, ["2.lock", "3.lock"]);
    }

    #[test]
    fn a_text_range_counts_utf16_columns_from_one() {
        let text = "a\n😀 let x = 1;\nend\n";
        assert_eq!(text_range(text, "let", None, false), Some(((2, 4), (2, 7))));
        assert_eq!(text_range(text, "let", Some("end"), false), Some(((2, 4), (3, 4))));
        assert_eq!(text_range(text, "let", None, true), Some(((2, 4), (2, 14))));
        assert_eq!(text_range(text, "missing", None, false), None);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn claude_reads_the_problems_of_the_window() {
        let f = Fixture::new().await;
        let mut socket = f.connect(None).await.unwrap();
        let problem = |message: &str, severity, line| Diagnostic {
            range: Range { start: Pos { line, col: 4 }, end: Pos { line, col: 7 } },
            severity,
            message: message.into(),
            source: Some("tsc".into()),
            code: None,
            unnecessary: false,
            deprecated: false,
            server: None,
        };
        let [clean, spaced] = ["a.txt", "b %20 ж.txt"].map(|name| f.root.join(name));
        std::fs::write(&clean, "").unwrap();
        std::fs::write(&spaced, "").unwrap();
        let items = vec![problem("no such name", Severity::Error, 2), problem("unused", Severity::Hint, 5)];
        let files = vec![super::super::FileProblems { path: spaced.clone().into(), items }];
        super::super::mcp_report_problems(&f.host, "main", true, files).unwrap();

        let error = json!({ "message": "no such name", "severity": "Error", "source": "tsc", "range": {
            "start": { "line": 2, "character": 4 }, "end": { "line": 2, "character": 7 } } });
        // Claude Code sends and expects plain paths; the model may encode them.
        let plain = format!("file://{}", spaced.display());
        let encoded = file_url(&spaced).unwrap();
        for (arguments, uri) in
            [(json!({}), &plain), (json!({ "uri": plain }), &plain), (json!({ "uri": encoded }), &encoded)]
        {
            let answer = call(&mut socket, "getDiagnostics", arguments).await;
            assert_eq!(answer.as_array().unwrap().len(), 1);
            assert_eq!(answer[0]["uri"], json!(uri));
            assert_eq!(answer[0]["diagnostics"][0], error);
            assert_eq!(answer[0]["diagnostics"][1]["severity"], "Hint");
        }
        let uri = format!("file://{}", clean.display());
        let answer = call(&mut socket, "getDiagnostics", json!({ "uri": uri })).await;
        assert_eq!(answer, json!([{ "uri": uri, "diagnostics": [] }]));
    }
}
