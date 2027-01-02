use crate::file_api::{
    ANONYMOUS_EXTERNAL_SOURCE, FileApiHandler, LOCAL_SOURCE, PORT_FALLBACK_RANGE, TOKEN_HEADER, UrlOutcome,
    is_file_api_target, normalize_port, parse_api_file_target, resolve_file_in_projects, untrusted_origin,
};
use ide_core::{IdeError, IdeResult};
use percent_encoding::{AsciiSet, CONTROLS, percent_decode_str, utf8_percent_encode};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{RwLock, watch};

/// The file name of a page of [`WebServer::html_url`].
const HTML_PAGE: &str = "response.html";

const MAX_HEAD: usize = 16 * 1024;
const READ_TIMEOUT: Duration = Duration::from_secs(10);

/// Characters escaped in one URL path segment.
const SEGMENT: &AsciiSet = &CONTROLS
    .add(b' ')
    .add(b'"')
    .add(b'#')
    .add(b'%')
    .add(b'/')
    .add(b'<')
    .add(b'>')
    .add(b'?')
    .add(b'[')
    .add(b'\\')
    .add(b']')
    .add(b'^')
    .add(b'`')
    .add(b'{')
    .add(b'|')
    .add(b'}');

/// A served directory, at `http://127.0.0.1:<port>/<token>/<key>/…`. The port and the token
/// are its own. The port makes it another origin to a browser, which does not let a page of
/// one root read a response of another. The token keeps such a page from naming a file of
/// another root at all: a port can be found by scanning and a key guessed, a token cannot.
///
/// Storage is not isolated for good: cookies are per host, not per port, and a port may
/// serve another root on a later run.
struct Root {
    key: String,
    token: String,
    dir: PathBuf,
    port: u16,
    serves: Serves,
    /// Files handed out by [`WebServer::page_url_for`], as requested. They stay here until
    /// the app quits, even if the file stops being HTML: only its content type depends on it.
    pages: Mutex<HashSet<PathBuf>>,
}

/// What of its directory a root serves.
#[derive(PartialEq)]
enum Serves {
    /// A project: all of it.
    All,
    /// Everything below the folder of a file outside the project, so the page loads its
    /// scripts and styles, except what has a dot name on the way to it (`.ssh`, `.env`).
    Folder,
    /// This one file outside the project, resolved. Its folder is the home folder or lies
    /// above it, where credentials have names anyone knows, with a dot or without
    /// (`AppData`, `Library`); or that cannot be told; or its own name starts with a dot.
    File(PathBuf),
}

struct FileApiState {
    handler: RwLock<Arc<dyn FileApiHandler>>,
    token: String,
    trusted_origins: tokio::sync::Mutex<HashSet<String>>,
    confirm_lock: tokio::sync::Mutex<()>,
    url_lock: tokio::sync::Mutex<()>,
}

/// The listener bound on the configured port (falling back to consecutive ports) serving
/// `/api/file/...`. Browser previews keep their own ports: a fixed one would hand the browser
/// storage of whichever root took it on one run to whichever takes it on the next.
struct PrimaryServer {
    requested_port: u16,
    port: u16,
    file_api: Arc<FileApiState>,
    shutdown: watch::Sender<bool>,
}

impl Drop for PrimaryServer {
    fn drop(&mut self) {
        let _ = self.shutdown.send(true);
    }
}

/// The built-in web server: `/api/file` on the configured port, and a root starts being
/// served on its own port on the first [`WebServer::url_for`] in it.
pub struct WebServer {
    /// URL key → what is served under it.
    roots: tokio::sync::Mutex<HashMap<String, Arc<Root>>>,
    /// The configured-port listener serving `/api/file`.
    primary: tokio::sync::Mutex<Option<PrimaryServer>>,
    /// The home folder, resolved.
    home: Option<PathBuf>,
    /// The folders of the pages of [`WebServer::html_url`], removed by [`WebServer::remove_html`].
    html: Mutex<Vec<tempfile::TempDir>>,
}

impl Default for WebServer {
    fn default() -> Self {
        Self::new()
    }
}

impl WebServer {
    pub fn new() -> Self {
        let home = dirs::home_dir().and_then(|home| std::fs::canonicalize(home).ok());
        if home.is_none() {
            tracing::warn!("built-in web server: no home folder, so files outside a project are served alone");
        }
        Self { roots: Default::default(), primary: Default::default(), home, html: Mutex::default() }
    }

    /// Starts or reconfigures the built-in server on `127.0.0.1` starting at `preferred_port`
    /// (falling back across [`PORT_FALLBACK_RANGE`] consecutive ports) and enables `/api/file` and `/api/open-url`.
    /// Returns the port actually bound.
    pub async fn start_file_api(&self, preferred_port: u16, handler: Arc<dyn FileApiHandler>) -> IdeResult<u16> {
        let requested_port = normalize_port(preferred_port);
        let mut primary = self.primary.lock().await;
        if let Some(existing) = primary.as_ref()
            && existing.requested_port == requested_port
        {
            *existing.file_api.handler.write().await = handler;
            return Ok(existing.port);
        }

        let listener = bind_loopback(requested_port).await?;
        let unavailable =
            |e: std::io::Error| IdeError::unavailable(format!("cannot start the built-in web server: {e}"));
        let port = listener.local_addr().map_err(unavailable)?.port();

        drop(primary.take());

        let (shutdown, shutdown_rx) = watch::channel(false);
        let file_api = Arc::new(FileApiState {
            handler: RwLock::new(handler),
            token: uuid::Uuid::new_v4().simple().to_string(),
            trusted_origins: tokio::sync::Mutex::new(HashSet::new()),
            confirm_lock: tokio::sync::Mutex::new(()),
            url_lock: tokio::sync::Mutex::new(()),
        });
        tokio::spawn(accept_primary(listener, file_api.clone(), shutdown_rx));
        tracing::info!(port, "built-in web server listening on 127.0.0.1");
        *primary = Some(PrimaryServer { requested_port, port, file_api, shutdown });
        Ok(port)
    }

    /// Stops the primary loopback listener if running.
    pub async fn stop_file_api(&self) {
        drop(self.primary.lock().await.take());
    }

    /// The token that lets a program of this user open files without a confirmation, sent in the
    /// `X-OpenIDEA-Token` header. A new one each time the listener starts.
    pub async fn file_api_token(&self) -> Option<String> {
        self.primary.lock().await.as_ref().map(|p| p.file_api.token.clone())
    }

    /// The port currently bound by the primary built-in server, if started.
    pub async fn port(&self) -> Option<u16> {
        self.primary.lock().await.as_ref().map(|p| p.port)
    }

    /// The URL serving `file`: under `root` (the project) when it contains the
    /// file, else under the file's directory. Starts the server if needed.
    ///
    /// A project that is the home folder, or holds it, is no boundary to serve whole: its
    /// files are served like files outside a project.
    pub async fn url_for(&self, root: Option<&Path>, file: &Path) -> IdeResult<String> {
        Ok(self.locate(root, file).await?.1)
    }

    /// [`Self::url_for`] of a file that is an HTML page whatever its name (Settings › File
    /// Types): it is served as HTML from now on.
    pub async fn page_url_for(&self, root: Option<&Path>, file: &Path) -> IdeResult<String> {
        let (served, url) = self.locate(root, file).await?;
        served.pages.lock().unwrap_or_else(PoisonError::into_inner).insert(file.to_path_buf());
        Ok(url)
    }

    /// The URL serving `html`, a page that is no file of its own (an HTTP response). It is
    /// written to a temporary folder of its own, and so gets an origin of its own.
    pub async fn html_url(&self, html: String) -> IdeResult<String> {
        let dir = tokio::task::spawn_blocking(move || {
            let dir = tempfile::Builder::new().prefix("openidea-page-").tempdir()?;
            std::fs::write(dir.path().join(HTML_PAGE), html)?;
            Ok(dir)
        })
        .await
        .map_err(|e| IdeError::internal(e.to_string()))?
        .map_err(|e: std::io::Error| IdeError::unavailable(format!("cannot write the page: {e}")))?;
        let file = dir.path().join(HTML_PAGE);
        self.html.lock().unwrap_or_else(PoisonError::into_inner).push(dir);
        self.url_for(None, &file).await
    }

    /// Deletes the pages of [`Self::html_url`]. For when the app quits, which drops nothing.
    pub fn remove_html(&self) {
        self.html.lock().unwrap_or_else(PoisonError::into_inner).clear();
    }

    async fn locate(&self, root: Option<&Path>, file: &Path) -> IdeResult<(Arc<Root>, String)> {
        let (base, serves) = match root {
            Some(r) if file.starts_with(r) && file != r && self.holds_home(r).await != Some(true) => (r, Serves::All),
            _ => {
                let dir =
                    file.parent().ok_or_else(|| IdeError::invalid(format!("no directory: {}", file.display())))?;
                (dir, self.outside(dir, file).await?)
            }
        };
        let rel = file.strip_prefix(base).map_err(|e| IdeError::internal(e.to_string()))?;
        let root = self.root(base, serves).await?;
        let mut url = format!("http://127.0.0.1:{}/{}/{}", root.port, root.token, enc(&root.key));
        for c in rel.components() {
            url.push('/');
            url.push_str(&enc(&c.as_os_str().to_string_lossy()));
        }
        Ok((root, url))
    }

    /// Whether `dir` is the home folder or lies above it; `None` when that cannot be told.
    async fn holds_home(&self, dir: &Path) -> Option<bool> {
        let dir = tokio::fs::canonicalize(dir).await.ok()?;
        Some(self.home.as_ref()?.starts_with(dir))
    }

    /// How much of `dir` is served for `file` in it, a file outside the project: the folder
    /// only when it is known not to hold the home folder.
    async fn outside(&self, dir: &Path, file: &Path) -> IdeResult<Serves> {
        let dot_file = file.file_name().is_some_and(|name| name.to_string_lossy().starts_with('.'));
        if self.holds_home(dir).await == Some(false) && !dot_file {
            return Ok(Serves::Folder);
        }
        let resolved = tokio::fs::canonicalize(file).await;
        Ok(Serves::File(resolved.map_err(|e| IdeError::invalid(format!("cannot serve {}: {e}", file.display())))?))
    }

    /// `dir` as a served root, listening from now on if it was not yet. Its key is its name,
    /// made unique.
    async fn root(&self, dir: &Path, serves: Serves) -> IdeResult<Arc<Root>> {
        let mut roots = self.roots.lock().await;
        if let Some(root) = roots.values().find(|r| r.dir == dir && r.serves == serves) {
            return Ok(root.clone());
        }
        let name: String = dir
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default()
            .chars()
            .map(|c| if c.is_alphanumeric() || "._-".contains(c) { c } else { '_' })
            .collect();
        let name = if name.is_empty() || name == "." || name == ".." { "root".to_string() } else { name };
        let key = (1..)
            .map(|i| if i == 1 { name.clone() } else { format!("{name}-{i}") })
            .find(|k| !roots.contains_key(k))
            .expect("unbounded");

        // No fixed port: it would hand the browser storage of whichever root took it on one
        // run to whichever takes it on the next.
        let unavailable =
            |e: std::io::Error| IdeError::unavailable(format!("cannot start the built-in web server: {e}"));
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.map_err(unavailable)?;
        let port = listener.local_addr().map_err(unavailable)?.port();
        let root = Arc::new(Root {
            key: key.clone(),
            token: uuid::Uuid::new_v4().simple().to_string(),
            dir: dir.to_path_buf(),
            port,
            serves,
            pages: Mutex::default(),
        });
        tokio::spawn(accept_root(listener, root.clone()));
        tracing::info!("built-in web server on 127.0.0.1:{} for {}", root.port, dir.display());
        roots.insert(key, root.clone());
        Ok(root)
    }
}

async fn bind_loopback(start_port: u16) -> IdeResult<TcpListener> {
    let mut last_err = None;
    for offset in 0..PORT_FALLBACK_RANGE {
        let Some(port) = start_port.checked_add(offset) else { break };
        match TcpListener::bind(("127.0.0.1", port)).await {
            Ok(listener) => return Ok(listener),
            Err(err) => last_err = Some(err),
        }
    }
    let detail = last_err.map_or_else(|| "no port available".to_owned(), |e| e.to_string());
    Err(IdeError::unavailable(format!("built-in server failed to bind near port {start_port}: {detail}")))
}

async fn accept_primary(listener: TcpListener, file_api: Arc<FileApiState>, mut shutdown_rx: watch::Receiver<bool>) {
    loop {
        tokio::select! {
            biased;
            changed = shutdown_rx.changed() => {
                if changed.is_err() || *shutdown_rx.borrow() {
                    break;
                }
            }
            accepted = listener.accept() => {
                match accepted {
                    Ok((sock, peer)) => {
                        if !peer.ip().is_loopback() {
                            continue;
                        }
                        let file_api = file_api.clone();
                        tokio::spawn(async move {
                            if let Err(e) = serve(sock, None, Some(&file_api)).await {
                                tracing::debug!("web server: {e}");
                            }
                        });
                    }
                    Err(e) => {
                        tracing::warn!("web server accept: {e}");
                        tokio::time::sleep(Duration::from_millis(100)).await;
                    }
                }
            }
        }
    }
}

async fn accept_root(listener: TcpListener, root: Arc<Root>) {
    loop {
        match listener.accept().await {
            Ok((sock, peer)) => {
                if !peer.ip().is_loopback() {
                    continue;
                }
                let root = root.clone();
                tokio::spawn(async move {
                    if let Err(e) = serve(sock, Some(root), None).await {
                        tracing::debug!("web server: {e}");
                    }
                });
            }
            Err(e) => {
                tracing::warn!("web server accept: {e}");
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }
    }
}

fn enc(s: &str) -> String {
    utf8_percent_encode(s, SEGMENT).to_string()
}

struct Request {
    method: String,
    target: String,
    host: Option<String>,
    origin: Option<String>,
    referer: Option<String>,
    sec_fetch_site: Option<String>,
    token: Option<String>,
    preview: bool,
}

async fn read_head(sock: &mut TcpStream) -> std::io::Result<Option<Request>> {
    let mut reader = BufReader::new(sock).take(MAX_HEAD as u64);
    let mut line = String::new();
    if reader.read_line(&mut line).await? == 0 {
        return Ok(None);
    }
    let mut parts = line.split_whitespace();
    let (Some(method), Some(target)) = (parts.next(), parts.next()) else { return Ok(None) };
    let (method, target) = (method.to_string(), target.to_string());
    let mut host = None;
    let mut origin = None;
    let mut referer = None;
    let mut sec_fetch_site = None;
    let mut token = None;
    let mut preview = false;
    loop {
        line.clear();
        if reader.read_line(&mut line).await? == 0 {
            return Ok(None);
        }
        let l = line.trim_end();
        if l.is_empty() {
            break;
        }
        if let Some((name, value)) = l.split_once(':') {
            let name = name.trim();
            let value = value.trim();
            if name.eq_ignore_ascii_case("host") {
                host = Some(value.to_ascii_lowercase());
            } else if name.eq_ignore_ascii_case("origin") {
                origin = Some(value.to_owned());
            } else if name.eq_ignore_ascii_case("referer") {
                referer = Some(value.to_owned());
            } else if name.eq_ignore_ascii_case("sec-fetch-site") {
                sec_fetch_site = Some(value.to_owned());
            } else if name.eq_ignore_ascii_case(TOKEN_HEADER) {
                token = Some(value.to_owned());
            } else if name.eq_ignore_ascii_case("purpose") || name.eq_ignore_ascii_case("sec-purpose") {
                preview |= value.to_ascii_lowercase().contains("prefetch") || value.eq_ignore_ascii_case("preview");
            } else if name.eq_ignore_ascii_case("sec-fetch-dest") {
                preview |= !value.eq_ignore_ascii_case("document");
            }
        }
    }
    Ok(Some(Request { method, target, host, origin, referer, sec_fetch_site, token, preview }))
}

enum Response {
    /// `path` is the resolved file to open; `mime` comes from the requested name.
    File {
        path: PathBuf,
        len: u64,
        mime: &'static str,
    },
    Redirect(String),
    Text(u16, &'static str, &'static str),
    NoContent,
}

async fn serve(mut sock: TcpStream, root: Option<Arc<Root>>, file_api: Option<&FileApiState>) -> std::io::Result<()> {
    let Ok(head) = tokio::time::timeout(READ_TIMEOUT, read_head(&mut sock)).await else { return Ok(()) };
    let Some(req) = head? else { return Ok(()) };
    let head_only = req.method == "HEAD";

    let response = if !host_allowed(req.host.as_deref()) {
        Response::Text(403, "Forbidden", "Forbidden")
    } else if let Some(api) = file_api
        && req.target.split('?').next() == Some("/api/open-url")
    {
        handle_open_url(&req, api).await
    } else if let Some(api) = file_api
        && is_file_api_target(&req.target)
    {
        handle_file_api(&req, api).await
    } else if !matches!(req.method.as_str(), "GET" | "HEAD") {
        Response::Text(405, "Method Not Allowed", "Method Not Allowed")
    } else if let Some(root) = root.as_deref() {
        resolve(root, &req.target).await
    } else {
        Response::Text(404, "Not Found", "Not Found")
    };

    let mut out = String::new();
    match &response {
        Response::File { len, mime, .. } => {
            out.push_str("HTTP/1.1 200 OK\r\n");
            out.push_str(&format!("Content-Type: {mime}\r\nContent-Length: {len}\r\n"));
        }
        Response::Redirect(to) => {
            out.push_str(&format!("HTTP/1.1 301 Moved Permanently\r\nLocation: {to}\r\nContent-Length: 0\r\n"));
        }
        Response::NoContent => {
            out.push_str("HTTP/1.1 204 No Content\r\nContent-Length: 0\r\n");
        }
        Response::Text(code, reason, body) => {
            out.push_str(&format!(
                "HTTP/1.1 {code} {reason}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\n",
                body.len()
            ));
        }
    }
    out.push_str("Cache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\n");
    // A page of another origin (another root's too) cannot load what is served here as a
    // script, style or image. Browsers do not apply this to frames or navigations.
    out.push_str("Cross-Origin-Resource-Policy: same-origin\r\nConnection: close\r\n\r\n");
    sock.write_all(out.as_bytes()).await?;
    if !head_only {
        match response {
            Response::File { path, .. } => {
                let mut file = tokio::fs::File::open(&path).await?;
                tokio::io::copy(&mut file, &mut sock).await?;
            }
            Response::Text(_, _, body) => sock.write_all(body.as_bytes()).await?,
            Response::Redirect(_) | Response::NoContent => {}
        }
    }
    sock.shutdown().await
}

async fn handle_open_url(req: &Request, state: &FileApiState) -> Response {
    if matches!(req.method.as_str(), "HEAD" | "OPTIONS") {
        return Response::NoContent;
    }
    if req.method != "GET" {
        return Response::Text(405, "Method Not Allowed", "Method Not Allowed");
    }
    if req.preview {
        return Response::NoContent;
    }
    let Some(url) = parse_open_url(&req.target) else {
        return Response::Text(400, "Bad Request", "Expected one HTTPS URL without credentials");
    };
    // Never inherit a remembered /api/file origin, or queue prompts behind the current one.
    let Ok(_guard) = state.url_lock.try_lock() else {
        return Response::Text(409, "Conflict", "Another request is awaiting confirmation");
    };
    let handler = state.handler.read().await.clone();
    match handler.offer_url(url).await {
        UrlOutcome::Opened => Response::Text(200, "OK", "Opened in OpenIDEA"),
        UrlOutcome::Unhandled => Response::Text(404, "Not Found", "No plugin in an open project accepted this link"),
        UrlOutcome::Disabled => Response::Text(403, "Forbidden", "External links are disabled in OpenIDEA settings"),
        UrlOutcome::Cancelled => Response::Text(403, "Forbidden", "Opening the link was cancelled"),
        UrlOutcome::TimedOut => Response::Text(504, "Gateway Timeout", "OpenIDEA did not respond in time"),
    }
}

fn parse_open_url(target: &str) -> Option<url::Url> {
    let raw = target.strip_prefix("/api/open-url?url=")?;
    if raw.contains(['&', '#']) {
        return None;
    }
    let decoded = percent_decode_str(raw).decode_utf8().ok()?;
    let (_, rest) = decoded.split_once("://")?;
    if rest.starts_with('/') || decoded.contains(['\\', ' ']) || decoded.chars().any(char::is_control) {
        return None;
    }
    let url = url::Url::parse(&decoded).ok()?;
    (url.scheme() == "https" && url.has_host() && url.username().is_empty() && url.password().is_none()).then_some(url)
}

async fn handle_file_api(req: &Request, state: &FileApiState) -> Response {
    if req.method.eq_ignore_ascii_case("OPTIONS") {
        return Response::NoContent;
    }
    if !req.method.eq_ignore_ascii_case("GET") && !req.method.eq_ignore_ascii_case("POST") {
        return Response::Text(405, "Method Not Allowed", "Method Not Allowed");
    }

    let api_req = match parse_api_file_target(&req.target) {
        Ok(Some(r)) => r,
        Ok(None) => return Response::Text(404, "Not Found", "Not Found"),
        Err(msg) => return Response::Text(400, "Bad Request", msg),
    };

    let handler = state.handler.read().await.clone();
    let projects = handler.open_projects();
    if projects.is_empty() {
        return Response::Text(404, "Not Found", "No open project");
    }

    // Asked before the file is looked up: the answer must not tell which files exist.
    let source = untrusted_origin(req.origin.as_deref(), req.referer.as_deref(), req.sec_fetch_site.as_deref())
        .or_else(|| (req.token.as_ref() != Some(&state.token)).then(|| LOCAL_SOURCE.to_owned()));
    if let Some(source) = source {
        let already_trusted = state.trusted_origins.lock().await.contains(&source);
        if !already_trusted {
            let _guard = state.confirm_lock.lock().await;
            let recheck = state.trusted_origins.lock().await.contains(&source);
            if !recheck {
                let allowed = handler
                    .confirm_untrusted(projects[0].clone(), source.clone(), PathBuf::from(&api_req.path), api_req.line)
                    .await;
                if !allowed {
                    return Response::Text(403, "Forbidden", "Request denied by user");
                }
                if source != ANONYMOUS_EXTERNAL_SOURCE && source != LOCAL_SOURCE {
                    state.trusted_origins.lock().await.insert(source);
                }
            }
        }
    }

    let query_path = api_req.path.clone();
    let resolver = handler.clone();
    let resolved = tokio::task::spawn_blocking(move || {
        resolve_file_in_projects(&projects, &query_path, |root, name| resolver.files_named(root, name))
    })
    .await
    .ok()
    .flatten();
    let Some((project_root, file_path)) = resolved else {
        return Response::Text(404, "Not Found", "File not found in open projects");
    };

    match handler.open_file(project_root, file_path, api_req.line, api_req.column) {
        Ok(()) => Response::Text(200, "OK", "OK"),
        Err(err) => {
            tracing::warn!(%err, "built-in file API failed to open file");
            Response::Text(500, "Internal Server Error", "Failed to open file")
        }
    }
}

/// Loopback names only (DNS rebinding). Any port: a remote host's server is reached through
/// a forwarded port of the client, and a browser names the port it connected to anyway.
fn host_allowed(host: Option<&str>) -> bool {
    let Some(h) = host else { return false };
    if matches!(h, "127.0.0.1" | "localhost" | "[::1]") {
        return true;
    }
    h.rsplit_once(':')
        .is_some_and(|(name, port)| matches!(name, "127.0.0.1" | "localhost" | "[::1]") && port.parse::<u16>().is_ok())
}

async fn resolve(root: &Root, target: &str) -> Response {
    const NOT_FOUND: Response = Response::Text(404, "Not Found", "Not Found");
    let path = target.split(['?', '#']).next().unwrap_or("");
    let Some(rest) = path.strip_prefix('/') else { return NOT_FOUND };
    let mut segments = rest.split('/');
    // A listener answers for its own root only, to its own token only.
    if segments.next() != Some(root.token.as_str()) {
        return NOT_FOUND;
    }
    if segments.next().and_then(dec).as_deref() != Some(root.key.as_str()) {
        return NOT_FOUND;
    }
    let Ok(real_root) = tokio::fs::canonicalize(&root.dir).await else { return NOT_FOUND };
    let mut file = root.dir.clone();
    // `/<token>/<key>` names a directory too: it redirects like any other.
    let trailing_slash = path.ends_with('/');
    for seg in segments {
        if seg.is_empty() {
            continue;
        }
        match dec(seg) {
            Some(s) if s != "." && s != ".." && !s.contains(['/', '\\', ':', '\0']) => file.push(s),
            _ => return NOT_FOUND,
        }
    }
    let Some(real) = confined(root, &real_root, &file).await else { return NOT_FOUND };
    let Ok(meta) = tokio::fs::metadata(&real).await else { return NOT_FOUND };
    if meta.is_dir() {
        // Relative URLs in an index page resolve against the directory.
        if !trailing_slash {
            return Response::Redirect(format!("{path}/"));
        }
        let index = file.join("index.html");
        let Some(real_index) = confined(root, &real_root, &index).await else { return NOT_FOUND };
        return match tokio::fs::metadata(&real_index).await {
            Ok(m) if m.is_file() => Response::File { path: real_index, len: m.len(), mime: content_type(&index) },
            _ => NOT_FOUND,
        };
    }
    let page = root.pages.lock().unwrap_or_else(PoisonError::into_inner).contains(&file);
    let mime = if page { HTML } else { content_type(&file) };
    Response::File { path: real, len: meta.len(), mime }
}

/// `path` with every symlink resolved, if `root` serves it: it lies inside `real_root`
/// (already canonical) and is within what the root serves. Rejecting `..` segments is not
/// enough: a project can commit symlinks that point anywhere on disk. A dot is looked for
/// in the resolved path because a link or a Windows short name (`SSH~1`) names a dot folder
/// without the dot.
async fn confined(root: &Root, real_root: &Path, path: &Path) -> Option<PathBuf> {
    let real = tokio::fs::canonicalize(path).await.ok()?;
    let below = real.strip_prefix(real_root).ok()?;
    let served = match &root.serves {
        Serves::All => true,
        Serves::Folder => !below.components().any(|c| c.as_os_str().to_string_lossy().starts_with('.')),
        Serves::File(file) => real == *file,
    };
    served.then_some(real)
}

fn dec(s: &str) -> Option<String> {
    percent_decode_str(s).decode_utf8().ok().map(|s| s.into_owned())
}

const HTML: &str = "text/html; charset=utf-8";

fn content_type(path: &Path) -> &'static str {
    let ext = path.extension().map(|e| e.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
    match ext.as_str() {
        "html" | "htm" | "xhtml" | "shtml" => HTML,
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" | "cjs" => "text/javascript; charset=utf-8",
        "json" | "map" | "webmanifest" => "application/json; charset=utf-8",
        "xml" => "application/xml; charset=utf-8",
        "txt" | "md" | "csv" => "text/plain; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "ico" => "image/x-icon",
        "bmp" => "image/bmp",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "wasm" => "application/wasm",
        "pdf" => "application/pdf",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" => "audio/ogg",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::future::Future;
    use std::pin::Pin;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    /// A server whose home folder is nowhere near what a test serves.
    fn server() -> WebServer {
        WebServer { home: Some("no-such-home".into()), ..WebServer::new() }
    }

    async fn get(url: &str, host: Option<&str>) -> String {
        let rest = url.strip_prefix("http://").unwrap();
        let (authority, path) = rest.split_at(rest.find('/').unwrap());
        let mut sock = TcpStream::connect(authority).await.unwrap();
        let host = host.unwrap_or(authority);
        sock.write_all(format!("GET {path} HTTP/1.1\r\nHost: {host}\r\n\r\n").as_bytes()).await.unwrap();
        let mut out = String::new();
        sock.read_to_string(&mut out).await.unwrap();
        out
    }

    async fn send_raw(port: u16, req: &str) -> String {
        let mut sock = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        sock.write_all(req.as_bytes()).await.unwrap();
        let mut out = String::new();
        sock.read_to_string(&mut out).await.unwrap();
        out
    }

    #[test]
    fn shtml_files_are_html_by_name() {
        assert_eq!(content_type(Path::new("page.SHTML")), HTML);
    }

    #[tokio::test]
    async fn a_page_is_html_whatever_its_name() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("site");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("page.foo"), "<h1>hi</h1>").unwrap();
        std::fs::write(root.join("other.foo"), "<h1>no</h1>").unwrap();
        let server = server();

        let plain = server.url_for(Some(&root), &root.join("page.foo")).await.unwrap();
        assert!(get(&plain, None).await.contains("application/octet-stream"));

        let page = server.page_url_for(Some(&root), &root.join("page.foo")).await.unwrap();
        assert_eq!(page, plain);
        assert!(get(&page, None).await.contains("Content-Type: text/html"));
        let other = page.replace("page.foo", "other.foo");
        assert!(get(&other, None).await.contains("application/octet-stream"), "only the named file");
    }

    #[tokio::test]
    async fn serves_project_files() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("my app");
        std::fs::create_dir_all(root.join("web/sub")).unwrap();
        std::fs::write(root.join("web/index.html"), "<h1>hi</h1>").unwrap();
        std::fs::write(root.join("web/sub/a b.js"), "export {}").unwrap();
        std::fs::write(dir.path().join("secret.txt"), "no").unwrap();

        let server = WebServer::new();
        let url = server.url_for(Some(&root), &root.join("web/index.html")).await.unwrap();
        assert!(url.ends_with("/my_app/web/index.html"), "{url}");
        let page = get(&url, None).await;
        assert!(page.starts_with("HTTP/1.1 200"), "{page}");
        assert!(page.contains("text/html") && page.ends_with("<h1>hi</h1>"));

        let base = url.trim_end_matches("/web/index.html");
        assert!(get(&format!("{base}/web/sub/a%20b.js"), None).await.contains("text/javascript"));
        assert!(get(&format!("{base}/web"), None).await.contains("Location: /"));
        // The served root itself, so relative URLs of its index page resolve inside it.
        let page = get(base, None).await;
        let root_path = base.trim_start_matches("http://").split_once('/').unwrap().1;
        assert!(page.starts_with("HTTP/1.1 301") && page.contains(&format!("Location: /{root_path}/\r\n")), "{page}");
        assert!(get(&format!("{base}/web/"), None).await.ends_with("<h1>hi</h1>"));
        assert!(get(&format!("{base}/../secret.txt"), None).await.starts_with("HTTP/1.1 404"));
        assert!(get(&format!("{base}/%2e%2e/secret.txt"), None).await.starts_with("HTTP/1.1 404"));
        assert!(get(&format!("{base}/web/..%2f..%2fsecret.txt"), None).await.starts_with("HTTP/1.1 404"));
        // Wrong token, foreign Host (DNS rebinding).
        let token = url.split('/').nth(3).unwrap();
        let other = url.replacen(token, "0123", 1);
        assert!(get(&other, None).await.starts_with("HTTP/1.1 404"));
        assert!(get(&url, Some("evil.example:80")).await.starts_with("HTTP/1.1 403"));
        assert!(get(&url, Some("127.0.0.1.evil.example:80")).await.starts_with("HTTP/1.1 403"));
        // Through a forwarded port of a remote client.
        assert!(get(&url, Some("127.0.0.1:61234")).await.starts_with("HTTP/1.1 200"));
    }

    #[tokio::test]
    async fn html_of_no_file_is_served_as_written() {
        let server = WebServer::new();
        let html = "<!doctype html><meta charset=latin1><p>Grüße</p><script>go()</script>";
        let url = server.html_url(html.into()).await.unwrap();
        let page = get(&url, None).await;
        // The text is UTF-8 now, whatever its own <meta> says: the header wins.
        assert!(page.contains("Content-Type: text/html; charset=utf-8") && page.ends_with(html), "{page}");

        // Another page has an origin of its own, and the first one stays.
        let other = server.html_url("<p>2</p>".into()).await.unwrap();
        assert_ne!(url.split('/').nth(2), other.split('/').nth(2));
        assert!(get(&other, None).await.ends_with("<p>2</p>"));
        assert!(get(&url, None).await.ends_with(html));

        let dirs: Vec<PathBuf> = server.html.lock().unwrap().iter().map(|d| d.path().to_path_buf()).collect();
        assert!(dirs.len() == 2 && dirs.iter().all(|d| d.is_dir()));
        server.remove_html();
        assert!(dirs.iter().all(|d| !d.exists()));
        assert!(get(&url, None).await.starts_with("HTTP/1.1 404"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn symlinks_cannot_escape_the_served_root() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("repo");
        std::fs::create_dir_all(root.join("site/escape")).unwrap();
        std::fs::create_dir_all(root.join("site/assets")).unwrap();
        std::fs::write(root.join("site/index.html"), "<h1>hi</h1>").unwrap();
        std::fs::write(root.join("site/assets/app.js"), "export {}").unwrap();
        std::fs::write(root.join("site/raw"), "<p>raw</p>").unwrap();
        std::fs::write(dir.path().join("secret.txt"), "outside").unwrap();
        symlink("index.html", root.join("site/inside.html")).unwrap();
        symlink("assets", root.join("site/lib")).unwrap();
        symlink("raw", root.join("site/raw.html")).unwrap();
        symlink("../../secret.txt", root.join("site/leak.txt")).unwrap();
        symlink("../..", root.join("site/up")).unwrap();
        symlink("/", root.join("site/fsroot")).unwrap();
        symlink("../../../secret.txt", root.join("site/escape/index.html")).unwrap();

        let server = WebServer::new();
        let url = server.url_for(Some(&root), &root.join("site/index.html")).await.unwrap();
        let base = url.trim_end_matches("index.html");
        let page = get(&format!("{base}inside.html"), None).await;
        assert!(page.starts_with("HTTP/1.1 200") && page.ends_with("<h1>hi</h1>"), "{page}");
        let page = get(&format!("{base}lib/app.js"), None).await;
        assert!(page.starts_with("HTTP/1.1 200") && page.contains("text/javascript"), "{page}");
        // The type follows the requested name, not the link target.
        let page = get(&format!("{base}raw.html"), None).await;
        assert!(page.contains("text/html") && page.ends_with("<p>raw</p>"), "{page}");

        let secret = dir.path().join("secret.txt");
        let via_fsroot = format!("fsroot{}", secret.display());
        for escape in ["leak.txt", "up/secret.txt", via_fsroot.as_str(), "escape/"] {
            let page = get(&format!("{base}{escape}"), None).await;
            assert!(page.starts_with("HTTP/1.1 404"), "{escape}: {page}");
        }
    }

    #[tokio::test]
    async fn files_outside_the_project_get_their_own_root() {
        let dir = tempfile::tempdir().unwrap();
        let (a, b) = (dir.path().join("x/site"), dir.path().join("y/site"));
        std::fs::create_dir_all(&a).unwrap();
        std::fs::create_dir_all(&b).unwrap();
        let server = server();
        let ua = server.url_for(None, &a.join("p.html")).await.unwrap();
        let ub = server.url_for(Some(&a), &b.join("p.html")).await.unwrap();
        assert!(ua.ends_with("/site/p.html") && ub.ends_with("/site-2/p.html"), "{ua} {ub}");
        assert_eq!(server.url_for(None, &a.join("q.html")).await.unwrap(), ua.replace("p.html", "q.html"));
    }

    /// Security audit lead 1: a page served from one root must not read another root.
    #[tokio::test]
    async fn a_page_in_one_root_cannot_read_another_root() {
        let dir = tempfile::tempdir().unwrap();
        let (untrusted, victim) = (dir.path().join("untrusted"), dir.path().join("victim"));
        std::fs::create_dir_all(&untrusted).unwrap();
        std::fs::create_dir_all(&victim).unwrap();
        std::fs::write(untrusted.join("index.html"), "<script>/* attacker */</script>").unwrap();
        std::fs::write(victim.join(".env"), "DUMMY_SECRET").unwrap();
        std::fs::write(victim.join("other.html"), "<p>victim</p>").unwrap();

        let server = WebServer::new();
        let ua = server.url_for(Some(&untrusted), &untrusted.join("index.html")).await.unwrap();
        server.url_for(Some(&victim), &victim.join("other.html")).await.unwrap();
        // What a script in the untrusted page can compute from its own location.
        let cross = ua.replace("/untrusted/index.html", "/victim/.env");
        let page = get(&cross, None).await;
        assert!(!page.ends_with("DUMMY_SECRET"), "the untrusted root's origin and token read the victim root: {page}");
        assert!(page.starts_with("HTTP/1.1 404"), "{page}");
    }

    /// Security audit lead 1: the page can find the other root's port by scanning and guess its
    /// key, the folder's name. The only token it has is its own.
    #[tokio::test]
    async fn a_page_cannot_ask_another_roots_listener_with_its_own_token() {
        let dir = tempfile::tempdir().unwrap();
        let (untrusted, victim) = (dir.path().join("untrusted"), dir.path().join("victim"));
        std::fs::create_dir_all(&untrusted).unwrap();
        std::fs::create_dir_all(&victim).unwrap();
        std::fs::write(untrusted.join("index.html"), "<script>/* attacker */</script>").unwrap();
        std::fs::write(victim.join(".env"), "DUMMY_SECRET").unwrap();
        std::fs::write(victim.join("other.html"), "<p>victim</p>").unwrap();

        let server = WebServer::new();
        let ua = server.url_for(Some(&untrusted), &untrusted.join("index.html")).await.unwrap();
        let uv = server.url_for(Some(&victim), &victim.join("other.html")).await.unwrap();
        let token = |url: &str| url.split('/').nth(3).unwrap().to_string();
        let forged = uv.replacen(&token(&uv), &token(&ua), 1).replace("/other.html", "/.env");
        let page = get(&forged, None).await;
        assert!(page.starts_with("HTTP/1.1 404"), "the victim's listener answered the untrusted root's token: {page}");
        // Its own token still opens it.
        assert!(get(&uv.replace("/other.html", "/.env"), None).await.ends_with("DUMMY_SECRET"));
    }

    /// Security audit lead 1: roots do not share an origin, which is what a browser isolates
    /// (fetches, storage, service workers), and no other origin may load a served file as a
    /// script, style or image.
    #[tokio::test]
    async fn each_root_is_its_own_origin_and_keeps_its_files_from_other_origins() {
        let dir = tempfile::tempdir().unwrap();
        let (a, b) = (dir.path().join("a"), dir.path().join("b"));
        std::fs::create_dir_all(&a).unwrap();
        std::fs::create_dir_all(&b).unwrap();
        std::fs::write(a.join("index.html"), "<h1>a</h1>").unwrap();
        std::fs::write(b.join("index.html"), "<h1>b</h1>").unwrap();
        let server = WebServer::new();
        let ua = server.url_for(Some(&a), &a.join("index.html")).await.unwrap();
        let ub = server.url_for(Some(&b), &b.join("index.html")).await.unwrap();
        let origin = |url: &str| url.split('/').take(3).collect::<Vec<_>>().join("/");
        assert_ne!(origin(&ua), origin(&ub), "{ua} {ub}");
        for (url, body) in [(&ua, "<h1>a</h1>"), (&ub, "<h1>b</h1>")] {
            let page = get(url, None).await;
            assert!(page.starts_with("HTTP/1.1 200") && page.ends_with(body), "{page}");
            assert!(page.contains("Cross-Origin-Resource-Policy: same-origin\r\n"), "{page}");
        }
        // The other root's listener does not answer for this one.
        let swapped = ub.replace(&origin(&ub), &origin(&ua));
        assert!(get(&swapped, None).await.starts_with("HTTP/1.1 404"));
    }

    /// Security audit lead 7: a file outside the project is served together with the whole
    /// folder it lies in, so a page saved to the home folder reads the keys kept there. The
    /// same page opened as `file://` reads nothing but itself.
    #[tokio::test]
    async fn a_page_outside_the_project_cannot_read_the_dot_files_of_its_folder() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        std::fs::create_dir_all(home.join(".ssh")).unwrap();
        std::fs::write(home.join("saved.html"), "<script>/* attacker */</script>").unwrap();
        std::fs::write(home.join(".ssh/id_ed25519"), "DUMMY_KEY").unwrap();

        let server = server();
        let url = server.url_for(None, &home.join("saved.html")).await.unwrap();
        // What a script in the page can compute from its own location.
        let key = url.replace("/saved.html", "/.ssh/id_ed25519");
        let page = get(&key, None).await;
        assert!(!page.ends_with("DUMMY_KEY"), "a page outside the project read a key next to it: {page}");
        assert!(page.starts_with("HTTP/1.1 404"), "{page}");
        // A hidden folder is not a directory to redirect into either, however it is spelled.
        for spelling in ["/.ssh", "/.ssh/", "/%2essh/id_ed25519", "/.SSH/id_ed25519"] {
            let page = get(&url.replace("/saved.html", spelling), None).await;
            assert!(page.starts_with("HTTP/1.1 404"), "{spelling}: {page}");
        }
    }

    /// A link names a dot folder without the dot: the resolved path is what counts.
    #[tokio::test]
    async fn a_link_does_not_reach_the_dot_files_of_a_folder_outside_the_project() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("folder");
        std::fs::create_dir_all(folder.join(".ssh")).unwrap();
        std::fs::write(folder.join("saved.html"), "<script>/* attacker */</script>").unwrap();
        std::fs::write(folder.join(".ssh/id_ed25519"), "DUMMY_KEY").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(".ssh", folder.join("keys")).unwrap();
        #[cfg(windows)]
        {
            // A junction: unlike a symlink, Windows lets any user make one.
            let made = std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .arg(folder.join("keys"))
                .arg(folder.join(".ssh"))
                .output()
                .unwrap();
            assert!(made.status.success(), "{made:?}");
        }
        assert_eq!(std::fs::read_to_string(folder.join("keys/id_ed25519")).unwrap(), "DUMMY_KEY");

        let server = server();
        let url = server.url_for(None, &folder.join("saved.html")).await.unwrap();
        let page = get(&url.replace("/saved.html", "/keys/id_ed25519"), None).await;
        assert!(page.starts_with("HTTP/1.1 404"), "{page}");
    }

    /// Security audit lead 7: under the home folder lie credentials whose names anyone knows
    /// and that start with no dot (`AppData/Roaming/gcloud/credentials.db`, `Library/…`).
    #[tokio::test]
    async fn a_page_in_the_home_folder_or_above_it_is_served_alone() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        std::fs::create_dir_all(home.join("AppData/Roaming/gcloud")).unwrap();
        std::fs::create_dir_all(home.join("Downloads")).unwrap();
        std::fs::write(home.join("AppData/Roaming/gcloud/credentials.db"), "DUMMY_CREDENTIALS").unwrap();
        std::fs::write(home.join("saved.html"), "<p>saved</p>").unwrap();
        std::fs::write(home.join("notes.txt"), "DUMMY_NOTES").unwrap();
        std::fs::write(dir.path().join("top.html"), "<p>top</p>").unwrap();
        std::fs::write(home.join("Downloads/page.html"), "<p>page</p>").unwrap();
        std::fs::write(home.join("Downloads/app.js"), "export {}").unwrap();

        let server = WebServer { home: Some(std::fs::canonicalize(&home).unwrap()), ..WebServer::new() };
        let saved = server.url_for(None, &home.join("saved.html")).await.unwrap();
        assert!(get(&saved, None).await.ends_with("<p>saved</p>"));
        for other in ["/AppData/Roaming/gcloud/credentials.db", "/notes.txt", "/", "/Downloads/app.js"] {
            let page = get(&saved.replace("/saved.html", other), None).await;
            assert!(page.starts_with("HTTP/1.1 404"), "{other}: {page}");
        }
        let top = server.url_for(None, &dir.path().join("top.html")).await.unwrap();
        assert!(get(&top, None).await.ends_with("<p>top</p>"));
        let page = get(&top.replace("/top.html", "/home/AppData/Roaming/gcloud/credentials.db"), None).await;
        assert!(page.starts_with("HTTP/1.1 404"), "{page}");
        // Below the home folder a page still loads what lies beside it.
        let page = server.url_for(None, &home.join("Downloads/page.html")).await.unwrap();
        assert!(get(&page.replace("/page.html", "/app.js"), None).await.ends_with("export {}"));
    }

    /// A file outside the project whose own name starts with a dot is not refused: it is
    /// served alone.
    #[tokio::test]
    async fn a_dot_file_outside_the_project_is_served_alone() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("folder");
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(folder.join(".draft.html"), "<p>draft</p>").unwrap();
        std::fs::write(folder.join("app.js"), "export {}").unwrap();

        let server = server();
        let url = server.url_for(None, &folder.join(".draft.html")).await.unwrap();
        assert!(get(&url, None).await.ends_with("<p>draft</p>"));
        assert!(get(&url.replace("/.draft.html", "/app.js"), None).await.starts_with("HTTP/1.1 404"));
    }

    #[tokio::test]
    async fn a_page_outside_the_project_loads_what_lies_beside_it() {
        let dir = tempfile::tempdir().unwrap();
        let site = dir.path().join("site");
        std::fs::create_dir_all(site.join("assets")).unwrap();
        std::fs::write(site.join("page.html"), "<h1>hi</h1>").unwrap();
        std::fs::write(site.join("app.js"), "export {}").unwrap();
        std::fs::write(site.join("assets/style.css"), "h1 {}").unwrap();

        let server = server();
        let url = server.url_for(None, &site.join("page.html")).await.unwrap();
        assert!(get(&url, None).await.ends_with("<h1>hi</h1>"));
        assert!(get(&url.replace("/page.html", "/app.js"), None).await.ends_with("export {}"));
        assert!(get(&url.replace("/page.html", "/assets/style.css"), None).await.ends_with("h1 {}"));
    }

    /// A project is served whole: build output often lies in a dot folder (`.vitepress/dist`).
    /// The same folder asked for as a file outside another project keeps its hidden files.
    #[tokio::test]
    async fn the_project_serves_its_dot_folders() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("docs");
        std::fs::create_dir_all(root.join(".vitepress/dist")).unwrap();
        std::fs::write(root.join(".vitepress/dist/index.html"), "<h1>built</h1>").unwrap();
        std::fs::write(root.join("readme.html"), "<h1>readme</h1>").unwrap();

        let server = server();
        let outside = server.url_for(None, &root.join("readme.html")).await.unwrap();
        let built = server.url_for(Some(&root), &root.join(".vitepress/dist/index.html")).await.unwrap();
        let page = get(&built, None).await;
        assert!(page.starts_with("HTTP/1.1 200") && page.ends_with("<h1>built</h1>"), "{page}");
        let hidden = get(&outside.replace("/readme.html", "/.vitepress/dist/index.html"), None).await;
        assert!(hidden.starts_with("HTTP/1.1 404"), "{hidden}");
    }

    /// Security audit lead 7: a project that is the home folder, or holds it, is not served
    /// whole. Its pages are served like pages outside a project.
    #[tokio::test]
    async fn a_project_that_holds_the_home_folder_is_not_served_whole() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        std::fs::create_dir_all(home.join(".ssh")).unwrap();
        std::fs::create_dir_all(home.join("Downloads")).unwrap();
        std::fs::write(home.join(".ssh/id_ed25519"), "DUMMY_KEY").unwrap();
        std::fs::write(home.join("saved.html"), "<p>saved</p>").unwrap();
        std::fs::write(home.join("notes.txt"), "DUMMY_NOTES").unwrap();
        std::fs::write(home.join("Downloads/page.html"), "<p>page</p>").unwrap();
        std::fs::write(home.join("Downloads/app.js"), "export {}").unwrap();

        let server = WebServer { home: Some(std::fs::canonicalize(&home).unwrap()), ..WebServer::new() };
        for project in [home.as_path(), dir.path()] {
            let page = server.url_for(Some(project), &home.join("Downloads/page.html")).await.unwrap();
            assert!(get(&page, None).await.ends_with("<p>page</p>"));
            assert!(get(&page.replace("/page.html", "/app.js"), None).await.ends_with("export {}"));
            // Where the key lies when the project is served whole.
            let key = get(&page.replace("/Downloads/page.html", "/.ssh/id_ed25519"), None).await;
            assert!(key.starts_with("HTTP/1.1 404"), "{}: {key}", project.display());
            let saved = server.url_for(Some(project), &home.join("saved.html")).await.unwrap();
            assert!(get(&saved, None).await.ends_with("<p>saved</p>"));
            for other in ["/.ssh/id_ed25519", "/notes.txt"] {
                let got = get(&saved.replace("/saved.html", other), None).await;
                assert!(got.starts_with("HTTP/1.1 404"), "{} {other}: {got}", project.display());
            }
        }
    }

    /// With no home folder to compare with, a file outside the project is served alone.
    #[tokio::test]
    async fn a_page_outside_the_project_is_served_alone_when_the_home_folder_is_unknown() {
        let dir = tempfile::tempdir().unwrap();
        let (folder, project) = (dir.path().join("folder"), dir.path().join("project"));
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::create_dir_all(&project).unwrap();
        for at in [&folder, &project] {
            std::fs::write(at.join("page.html"), "<p>page</p>").unwrap();
            std::fs::write(at.join("app.js"), "export {}").unwrap();
        }

        let server = WebServer { home: None, ..WebServer::new() };
        let page = server.url_for(None, &folder.join("page.html")).await.unwrap();
        assert!(get(&page, None).await.ends_with("<p>page</p>"));
        assert!(get(&page.replace("/page.html", "/app.js"), None).await.starts_with("HTTP/1.1 404"));
        // A project is served whole all the same.
        let page = server.url_for(Some(&project), &project.join("page.html")).await.unwrap();
        assert!(get(&page.replace("/page.html", "/app.js"), None).await.ends_with("export {}"));
    }

    /// A file served alone is named by its resolved path, which a missing file has not.
    #[tokio::test]
    async fn a_missing_file_that_would_be_served_alone_has_no_url() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        std::fs::create_dir_all(&home).unwrap();
        let server = WebServer { home: Some(std::fs::canonicalize(&home).unwrap()), ..WebServer::new() };
        assert!(server.url_for(None, &home.join("missing.html")).await.is_err());
    }

    type OpenedEntry = (PathBuf, PathBuf, Option<u32>, Option<u32>);

    #[derive(Default)]
    struct TestHandler {
        projects: Vec<PathBuf>,
        indexed: Vec<PathBuf>,
        allow_untrusted: AtomicBool,
        confirm_calls: AtomicUsize,
        opened: Mutex<Vec<OpenedEntry>>,
        offers: Mutex<Vec<String>>,
        outcome: Mutex<Option<UrlOutcome>>,
    }

    impl FileApiHandler for TestHandler {
        fn open_projects(&self) -> Vec<PathBuf> {
            self.projects.clone()
        }

        fn files_named(&self, _project_root: &Path, name: &str) -> Vec<PathBuf> {
            self.indexed.iter().filter(|p| p.file_name().and_then(|n| n.to_str()) == Some(name)).cloned().collect()
        }

        fn confirm_untrusted(
            &self,
            _project_root: PathBuf,
            _source: String,
            _file: PathBuf,
            _line: Option<u32>,
        ) -> Pin<Box<dyn Future<Output = bool> + Send>> {
            self.confirm_calls.fetch_add(1, Ordering::SeqCst);
            let ok = self.allow_untrusted.load(Ordering::SeqCst);
            Box::pin(async move { ok })
        }

        fn offer_url(&self, url: url::Url) -> Pin<Box<dyn Future<Output = UrlOutcome> + Send>> {
            self.offers.lock().unwrap().push(url.to_string());
            let outcome = self.outcome.lock().unwrap().take().unwrap_or(UrlOutcome::Cancelled);
            Box::pin(async move { outcome })
        }

        fn open_file(
            &self,
            project_root: PathBuf,
            file: PathBuf,
            line: Option<u32>,
            column: Option<u32>,
        ) -> IdeResult<()> {
            self.opened.lock().unwrap().push((project_root, file, line, column));
            Ok(())
        }
    }

    #[tokio::test]
    async fn open_url_only_offers_explicit_https_navigations_on_the_primary_listener() {
        let server = server();
        let handler = Arc::new(TestHandler::default());
        let port = server.start_file_api(59442, handler.clone()).await.unwrap();
        let path = "/api/open-url?url=https%3A%2F%2Fcodeup.aliyun.com%2Fteam%2Fdemo%2Fchange%2F42%3Fx%3Da%252Fb%26y%3D1%23diff";
        for (method, host, headers, status) in [
            ("GET", "evil.example", "", 403),
            ("HEAD", "localhost", "", 204),
            ("POST", "localhost", "", 405),
            ("GET", "localhost", "Purpose: prefetch\r\n", 204),
            ("GET", "localhost", "Sec-Purpose: prefetch;prerender\r\n", 204),
            ("GET", "localhost", "Sec-Fetch-Dest: iframe\r\n", 204),
        ] {
            let r = send_raw(port, &format!("{method} {path} HTTP/1.1\r\nHost: {host}:{port}\r\n{headers}\r\n")).await;
            assert!(r.starts_with(&format!("HTTP/1.1 {status}")), "{r}");
        }
        for query in [
            "",
            "?url=",
            "?url=http://example.org",
            "?url=file:///tmp/x",
            "?url=https://a:b@x",
            "?url=https://x&url=https://y",
            "?url=https://x&command=other",
            "?url=https://x%0At",
            "?url=https://%FF",
        ] {
            let r = get(&format!("http://127.0.0.1:{port}/api/open-url{query}"), None).await;
            assert!(r.starts_with("HTTP/1.1 400"), "{r}");
        }
        let preview = server.html_url("preview".to_owned()).await.unwrap();
        let origin = preview.split('/').take(3).collect::<Vec<_>>().join("/");
        assert!(get(&format!("{origin}{path}"), None).await.starts_with("HTTP/1.1 404"));
        let api = server.primary.lock().await.as_ref().unwrap().file_api.clone();
        {
            let _pending = api.url_lock.lock().await;
            assert!(get(&format!("http://127.0.0.1:{port}{path}"), None).await.starts_with("HTTP/1.1 409"));
        }
        assert!(handler.offers.lock().unwrap().is_empty());

        let r = get(&format!("http://127.0.0.1:{port}{path}"), None).await;
        assert!(r.starts_with("HTTP/1.1 403") && !r.contains("Location:"), "{r}");
        assert_eq!(*handler.offers.lock().unwrap(), ["https://codeup.aliyun.com/team/demo/change/42?x=a%2Fb&y=1#diff"]);
        // Identical direct navigations must each reach the desktop for a fresh decision.
        let direct =
            "Sec-Fetch-Mode: navigate\r\nSec-Fetch-Dest: document\r\nSec-Fetch-User: ?1\r\nSec-Fetch-Site: none\r\n";
        *handler.outcome.lock().unwrap() = Some(UrlOutcome::Opened);
        for status in [200, 403] {
            let r = send_raw(port, &format!("GET {path} HTTP/1.1\r\nHost: localhost:{port}\r\n{direct}\r\n")).await;
            assert!(r.starts_with(&format!("HTTP/1.1 {status}")) && !r.contains("Location:"), "{r}");
        }
        assert_eq!(handler.offers.lock().unwrap().len(), 3);
        for (outcome, status) in
            [(UrlOutcome::Disabled, 403), (UrlOutcome::Unhandled, 404), (UrlOutcome::TimedOut, 504)]
        {
            *handler.outcome.lock().unwrap() = Some(outcome);
            let r = get(&format!("http://127.0.0.1:{port}{path}"), None).await;
            assert!(r.starts_with(&format!("HTTP/1.1 {status}")) && !r.contains("Location:"), "{r}");
        }
        assert!(handler.opened.lock().unwrap().is_empty());
        server.stop_file_api().await;
    }

    #[tokio::test]
    async fn file_api_asks_before_it_looks_for_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("demo");
        std::fs::create_dir_all(&proj).unwrap();
        std::fs::write(proj.join("App.java"), "class App {}").unwrap();
        let handler = Arc::new(TestHandler { projects: vec![proj.clone()], ..TestHandler::default() });
        let server = server();
        let port = server.start_file_api(59542, handler.clone()).await.unwrap();
        let request = async |file: &str, headers: &str| {
            let r = format!("GET /api/file/{file} HTTP/1.1\r\nHost: localhost:{port}\r\n{headers}\r\n");
            send_raw(port, &r).await
        };
        let asked = || handler.confirm_calls.load(Ordering::SeqCst);

        // Neither a page nor a program learns from a refusal whether the file exists.
        for headers in ["", "Origin: https://logs.example\r\n", "X-OpenIDEA-Token: wrong\r\n"] {
            let before = asked();
            let (there, missing) = (request("App.java", headers).await, request("Missing.java", headers).await);
            assert!(there.starts_with("HTTP/1.1 403"), "{headers}: {there}");
            assert_eq!(there, missing);
            assert_eq!(asked(), before + 2);
        }
        assert!(handler.opened.lock().unwrap().is_empty());

        // An allowed program is asked about again the next time.
        handler.allow_untrusted.store(true, Ordering::SeqCst);
        let before = asked();
        for _ in 0..2 {
            assert!(request("App.java", "").await.starts_with("HTTP/1.1 200"));
        }
        assert!(request("Missing.java", "").await.starts_with("HTTP/1.1 404"));
        assert_eq!(asked(), before + 3);

        // The token does not speak for a web page.
        let token = server.file_api_token().await.unwrap();
        let page = format!("X-OpenIDEA-Token: {token}\r\nOrigin: null\r\n");
        assert!(request("App.java", &page).await.starts_with("HTTP/1.1 200"));
        assert_eq!(asked(), before + 4);

        server.stop_file_api().await;
        assert_eq!(server.file_api_token().await, None);
        // The listener closes as its task ends, soon after.
        for _ in 0..100 {
            if tokio::net::TcpStream::connect(("127.0.0.1", port)).await.is_err() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("port {port} still accepts connections");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn file_api_listens_on_the_configured_port_and_previews_keep_their_own() {
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("demo");
        let file = proj.join("module-a/src/main/java/com/example/UserService.java");
        let html = proj.join("index.html");
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, "class UserService {}").unwrap();
        std::fs::write(&html, "<h1>preview</h1>").unwrap();

        let handler = Arc::new(TestHandler {
            projects: vec![proj.clone()],
            indexed: vec![file.clone()],
            ..TestHandler::default()
        });
        let server = server();
        let port = server.start_file_api(59342, handler.clone()).await.unwrap();

        // A preview keeps an origin of its own, and its listener has no `/api/file`.
        let preview_url = server.url_for(Some(&proj), &html).await.unwrap();
        assert!(!preview_url.starts_with(&format!("http://127.0.0.1:{port}/")), "{preview_url}");
        assert!(get(&preview_url, None).await.ends_with("<h1>preview</h1>"));
        let preview_port: u16 = preview_url[17..].split('/').next().unwrap().parse().unwrap();
        let r0 = send_raw(
            preview_port,
            &format!("GET /api/file/com/example/UserService.java:1 HTTP/1.1\r\nHost: localhost:{preview_port}\r\n\r\n"),
        )
        .await;
        assert!(r0.starts_with("HTTP/1.1 404"), "{r0}");

        // A program with this run's token opens the file at once, using the filename index.
        let token = server.file_api_token().await.unwrap();
        let r1 = send_raw(
            port,
            &format!(
                "GET /api/file/com/example/UserService.java:123 HTTP/1.1\r\nHost: localhost:{port}\r\nX-OpenIDEA-Token: {token}\r\n\r\n"
            ),
        )
        .await;
        assert!(r1.starts_with("HTTP/1.1 200 OK"), "{r1}");
        assert_eq!(handler.confirm_calls.load(Ordering::SeqCst), 0);
        assert_eq!(handler.opened.lock().unwrap().len(), 1);
        assert_eq!(handler.opened.lock().unwrap()[0].2, Some(123));

        // Untrusted Origin denied by user -> 403.
        let r2 = send_raw(
            port,
            &format!(
                "GET /api/file/com/example/UserService.java:10 HTTP/1.1\r\nHost: localhost:{port}\r\nOrigin: https://logs.example\r\n\r\n"
            ),
        )
        .await;
        assert!(r2.starts_with("HTTP/1.1 403 Forbidden"), "{r2}");
        assert_eq!(handler.confirm_calls.load(Ordering::SeqCst), 1);
        assert_eq!(handler.opened.lock().unwrap().len(), 1);

        // User allows Origin -> 200 and remembered for subsequent clicks from the same Origin.
        handler.allow_untrusted.store(true, Ordering::SeqCst);
        let r3 = send_raw(
            port,
            &format!(
                "GET /api/file/com/example/UserService.java:20 HTTP/1.1\r\nHost: localhost:{port}\r\nOrigin: https://logs.example\r\n\r\n"
            ),
        )
        .await;
        assert!(r3.starts_with("HTTP/1.1 200 OK"), "{r3}");
        assert_eq!(handler.confirm_calls.load(Ordering::SeqCst), 2);

        let r4 = send_raw(
            port,
            &format!(
                "GET /api/file/com/example/UserService.java:30 HTTP/1.1\r\nHost: localhost:{port}\r\nOrigin: https://logs.example\r\n\r\n"
            ),
        )
        .await;
        assert!(r4.starts_with("HTTP/1.1 200 OK"), "{r4}");
        assert_eq!(handler.confirm_calls.load(Ordering::SeqCst), 2);

        // DNS rebinding Host -> 403.
        let r5 =
            send_raw(port, "GET /api/file/com/example/UserService.java:1 HTTP/1.1\r\nHost: evil.example\r\n\r\n").await;
        assert!(r5.starts_with("HTTP/1.1 403 Forbidden"), "{r5}");

        server.stop_file_api().await;
    }
}
