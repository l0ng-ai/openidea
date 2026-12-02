//! Built-in loopback HTTP `/api/file/<path>:<line>[:<column>]` endpoint,
//! matching IntelliJ IDEA's Built-in Server file-open API.
//!
//! Only accepts loopback connections and verifies `Host` against DNS rebinding.
//! Requests carrying an external `Origin` or `Referer` (e.g. from a browser)
//! ask the user for confirmation before opening a file.

use ide_core::{IdeError, IdeResult};
use percent_encoding::percent_decode_str;
use std::collections::{HashSet, VecDeque};
use std::future::Future;
use std::path::{Component, Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Mutex, watch};

/// Default starting port of the built-in server (matching IntelliJ IDEA).
pub const DEFAULT_PORT: u16 = 63342;
/// Number of consecutive ports tried when the preferred port is already in use.
pub const PORT_FALLBACK_RANGE: u16 = 20;

const MAX_HEAD: usize = 16 * 1024;
const READ_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_SCAN_ENTRIES: usize = 10_000;

/// Common source roots checked before falling back to a bounded project tree scan.
const SOURCE_ROOT_PREFIXES: &[&str] = &[
    "src/main/java",
    "src/test/java",
    "src/main/kotlin",
    "src/test/kotlin",
    "src/main/scala",
    "src/main/groovy",
    "src/main/resources",
    "src/test/resources",
    "src",
    "app",
    "lib",
];

const IGNORED_DIRS: &[&str] = &[
    ".git",
    ".hg",
    ".svn",
    ".idea",
    ".gradle",
    ".mvn",
    "node_modules",
    "target",
    "build",
    "dist",
    "out",
    "__pycache__",
    ".venv",
    "venv",
];

/// Parsed `/api/file/...` request (1-based line and column).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FileApiRequest {
    pub path: String,
    pub line: Option<u32>,
    pub column: Option<u32>,
}

/// Callbacks bridging [`FileApiServer`] to the desktop shell's open project windows and dialogs.
pub trait FileApiHandler: Send + Sync + 'static {
    /// Local roots of currently open projects, focused window first.
    fn open_projects(&self) -> Vec<PathBuf>;

    /// Prompts the user to confirm opening `file` requested by an untrusted external `source`.
    fn confirm_untrusted(
        &self,
        source: String,
        file: PathBuf,
        line: Option<u32>,
    ) -> Pin<Box<dyn Future<Output = bool> + Send>>;

    /// Focuses the window holding `project_root` and opens `file` at 1-based `line` / `column`.
    fn open_file(&self, project_root: PathBuf, file: PathBuf, line: Option<u32>, column: Option<u32>) -> IdeResult<()>;
}

/// Running loopback HTTP server serving `/api/file/...`.
pub struct FileApiServer {
    port: u16,
    shutdown: watch::Sender<bool>,
}

impl FileApiServer {
    /// Binds on `127.0.0.1` starting at `preferred_port` (falling back across
    /// [`PORT_FALLBACK_RANGE`] consecutive ports) and spawns its accept loop on the current
    /// Tokio runtime.
    pub async fn start(preferred_port: u16, handler: Arc<dyn FileApiHandler>) -> IdeResult<Self> {
        let base = normalize_port(preferred_port);
        let listener = bind_loopback(base).await?;
        let port = listener.local_addr().map_err(|e| IdeError::internal(e.to_string()))?.port();
        let (shutdown, mut shutdown_rx) = watch::channel(false);
        let state = Arc::new(ServerState {
            port,
            handler,
            trusted_origins: Mutex::new(HashSet::new()),
            confirm_lock: Mutex::new(()),
        });
        tokio::spawn(async move {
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
                            Ok((stream, peer)) => {
                                if !peer.ip().is_loopback() {
                                    continue;
                                }
                                let state = state.clone();
                                tokio::spawn(async move {
                                    let _ = handle_connection(stream, state).await;
                                });
                            }
                            Err(error) => {
                                tracing::warn!(%error, "built-in file API server accept failed");
                                break;
                            }
                        }
                    }
                }
            }
        });
        tracing::info!(port, "built-in file API server listening on 127.0.0.1");
        Ok(Self { port, shutdown })
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn shutdown(&self) {
        let _ = self.shutdown.send(true);
    }
}

impl Drop for FileApiServer {
    fn drop(&mut self) {
        self.shutdown();
    }
}

struct ServerState {
    port: u16,
    handler: Arc<dyn FileApiHandler>,
    trusted_origins: Mutex<HashSet<String>>,
    confirm_lock: Mutex<()>,
}

/// Normalizes user-configured port numbers: values below 1024 fall back to [`DEFAULT_PORT`].
pub fn normalize_port(port: u16) -> u16 {
    if port < 1024 { DEFAULT_PORT } else { port }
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
    Err(IdeError::internal(format!("built-in server failed to bind near port {start_port}: {detail}")))
}

async fn handle_connection(stream: TcpStream, state: Arc<ServerState>) -> std::io::Result<()> {
    let mut reader = BufReader::new(stream);
    let head = match tokio::time::timeout(READ_TIMEOUT, read_head(&mut reader)).await {
        Ok(Ok(Some(head))) => head,
        _ => return Ok(()),
    };
    let mut stream = reader.into_inner();
    let Some(ParsedRequest { method, target, headers }) = parse_request(&head) else {
        write_response(&mut stream, "400 Bad Request", "Bad Request").await?;
        return Ok(());
    };
    if !valid_host(&headers, state.port) {
        write_response(&mut stream, "403 Forbidden", "Forbidden host").await?;
        return Ok(());
    }
    if method.eq_ignore_ascii_case("OPTIONS") {
        write_response(&mut stream, "204 No Content", "").await?;
        return Ok(());
    }
    if !method.eq_ignore_ascii_case("GET") && !method.eq_ignore_ascii_case("POST") {
        write_response(&mut stream, "405 Method Not Allowed", "Method Not Allowed").await?;
        return Ok(());
    }

    let req = match parse_api_file_target(&target) {
        Ok(Some(req)) => req,
        Ok(None) => {
            write_response(&mut stream, "404 Not Found", "Not Found").await?;
            return Ok(());
        }
        Err(msg) => {
            write_response(&mut stream, "400 Bad Request", msg).await?;
            return Ok(());
        }
    };

    let projects = state.handler.open_projects();
    if projects.is_empty() {
        write_response(&mut stream, "404 Not Found", "No open project").await?;
        return Ok(());
    }

    let query_path = req.path.clone();
    let resolved =
        tokio::task::spawn_blocking(move || resolve_file_in_projects(&projects, &query_path)).await.ok().flatten();
    let Some((project_root, file_path)) = resolved else {
        write_response(&mut stream, "404 Not Found", "File not found in open projects").await?;
        return Ok(());
    };

    if let Some(source) = untrusted_origin(&headers) {
        let already_trusted = state.trusted_origins.lock().await.contains(&source);
        if !already_trusted {
            let _guard = state.confirm_lock.lock().await;
            let recheck = state.trusted_origins.lock().await.contains(&source);
            if !recheck {
                let allowed = state.handler.confirm_untrusted(source.clone(), file_path.clone(), req.line).await;
                if !allowed {
                    write_response(&mut stream, "403 Forbidden", "Request denied by user").await?;
                    return Ok(());
                }
                if source != ANONYMOUS_EXTERNAL_SOURCE {
                    state.trusted_origins.lock().await.insert(source);
                }
            }
        }
    }

    match state.handler.open_file(project_root, file_path, req.line, req.column) {
        Ok(()) => write_response(&mut stream, "200 OK", "OK").await?,
        Err(err) => {
            tracing::warn!(%err, "built-in file API failed to open file");
            write_response(&mut stream, "500 Internal Server Error", "Failed to open file").await?;
        }
    }
    Ok(())
}

async fn read_head(reader: &mut BufReader<TcpStream>) -> std::io::Result<Option<String>> {
    let mut head = String::new();
    loop {
        let mut line = String::new();
        let n = reader.read_line(&mut line).await?;
        if n == 0 {
            return Ok(None);
        }
        if head.len() + line.len() > MAX_HEAD {
            return Ok(None);
        }
        head.push_str(&line);
        if line == "\r\n" || line == "\n" {
            return Ok(Some(head));
        }
    }
}

struct ParsedRequest {
    method: String,
    target: String,
    headers: Vec<(String, String)>,
}

fn parse_request(head: &str) -> Option<ParsedRequest> {
    let mut lines = head.lines();
    let request_line = lines.next()?;
    let mut parts = request_line.split_whitespace();
    let method = parts.next()?.to_owned();
    let target = parts.next()?.to_owned();
    let _version = parts.next()?;
    let mut headers = Vec::new();
    for line in lines {
        if line.is_empty() {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            headers.push((k.trim().to_ascii_lowercase(), v.trim().to_owned()));
        }
    }
    Some(ParsedRequest { method, target, headers })
}

/// Refuses requests whose `Host` header is not a loopback address for this server (DNS rebinding).
pub fn valid_host(headers: &[(String, String)], port: u16) -> bool {
    let Some((_, host)) = headers.iter().find(|(k, _)| k.eq_ignore_ascii_case("host")) else {
        return false;
    };
    let host = host.trim();
    let expected = [
        format!("localhost:{port}"),
        format!("127.0.0.1:{port}"),
        format!("[::1]:{port}"),
        "localhost".to_owned(),
        "127.0.0.1".to_owned(),
        "[::1]".to_owned(),
    ];
    expected.iter().any(|e| host.eq_ignore_ascii_case(e))
}

const ANONYMOUS_EXTERNAL_SOURCE: &str = "an external web page";

/// Returns a display label for the untrusted external source if the request appears to originate
/// from a browser or external web page (`Origin`, `Referer`, or cross-site `Sec-Fetch-Site`).
pub fn untrusted_origin(headers: &[(String, String)]) -> Option<String> {
    if let Some((_, origin)) = headers.iter().find(|(k, _)| k.eq_ignore_ascii_case("origin")) {
        let trimmed = origin.trim();
        if !trimmed.is_empty() && !trimmed.eq_ignore_ascii_case("null") {
            return Some(trimmed.to_owned());
        }
        if trimmed.eq_ignore_ascii_case("null") {
            return Some(ANONYMOUS_EXTERNAL_SOURCE.to_owned());
        }
    }
    if let Some((_, referer)) = headers.iter().find(|(k, _)| k.eq_ignore_ascii_case("referer")) {
        let trimmed = referer.trim();
        if !trimmed.is_empty() {
            return Some(extract_origin_prefix(trimmed));
        }
    }
    if let Some((_, fetch_site)) = headers.iter().find(|(k, _)| k.eq_ignore_ascii_case("sec-fetch-site")) {
        let site = fetch_site.trim();
        if site.eq_ignore_ascii_case("cross-site") || site.eq_ignore_ascii_case("same-site") {
            return Some(ANONYMOUS_EXTERNAL_SOURCE.to_owned());
        }
    }
    None
}

fn extract_origin_prefix(url: &str) -> String {
    if let Some(scheme_end) = url.find("://") {
        let rest = &url[scheme_end + 3..];
        let host_end = rest.find('/').unwrap_or(rest.len());
        return url[..scheme_end + 3 + host_end].to_owned();
    }
    url.to_owned()
}

/// Parses an HTTP request target for `/api/file/<path>[:<line>[:<column>]]` or
/// `/api/file?file=<path>&line=<line>&column=<column>`.
///
/// Returns `Ok(None)` for paths outside `/api/file`, `Err(...)` for malformed `/api/file` requests.
pub fn parse_api_file_target(target: &str) -> Result<Option<FileApiRequest>, &'static str> {
    let (raw_path, raw_query) = match target.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (target, None),
    };

    let path_suffix = if let Some(rest) = raw_path.strip_prefix("/api/file/") {
        Some(rest)
    } else if raw_path == "/api/file" {
        Some("")
    } else {
        return Ok(None);
    };

    let mut query_file: Option<String> = None;
    let mut query_line: Option<u32> = None;
    let mut query_col: Option<u32> = None;

    if let Some(query) = raw_query {
        for pair in query.split('&').filter(|s| !s.is_empty()) {
            let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
            let decoded_v = percent_decode_str(v).decode_utf8().map_err(|_| "Invalid UTF-8 in query")?;
            match k {
                "file" => query_file = Some(decoded_v.into_owned()),
                "line" => query_line = decoded_v.parse::<u32>().ok().filter(|&n| n > 0),
                "column" | "col" => query_col = decoded_v.parse::<u32>().ok().filter(|&n| n > 0),
                _ => {}
            }
        }
    }

    let raw_spec = match (path_suffix.filter(|s| !s.is_empty()), query_file) {
        (Some(suffix), _) => {
            percent_decode_str(suffix).decode_utf8().map_err(|_| "Invalid UTF-8 in path")?.into_owned()
        }
        (None, Some(file)) => file,
        (None, None) => return Err("Missing file path"),
    };

    let (clean_path, suffix_line, suffix_col) = split_trailing_line_col(&raw_spec);
    let clean_path = clean_path.trim();
    if clean_path.is_empty() {
        return Err("Missing file path");
    }
    if clean_path.contains('\0') {
        return Err("Invalid file path");
    }

    let normalized = clean_path.replace('\\', "/");
    if Path::new(&normalized).components().any(|c| matches!(c, Component::ParentDir)) {
        return Err("Parent directory traversal is not allowed");
    }

    Ok(Some(FileApiRequest { path: normalized, line: suffix_line.or(query_line), column: suffix_col.or(query_col) }))
}

/// Splits trailing `:line` or `:line:column` (1-based positive integers) from `spec`,
/// preserving Windows drive letters like `C:/foo/Bar.java`.
fn split_trailing_line_col(spec: &str) -> (&str, Option<u32>, Option<u32>) {
    let Some((prefix1, last)) = spec.rsplit_once(':') else {
        return (spec, None, None);
    };
    let Ok(n1) = last.parse::<u32>() else {
        return (spec, None, None);
    };
    if n1 == 0 || prefix1.is_empty() || is_windows_drive_prefix(prefix1) {
        return (spec, None, None);
    }
    if let Some((prefix2, prev)) = prefix1.rsplit_once(':')
        && let Ok(n2) = prev.parse::<u32>()
        && n2 > 0
        && !prefix2.is_empty()
        && !is_windows_drive_prefix(prefix2)
    {
        return (prefix2, Some(n2), Some(n1));
    }
    (prefix1, Some(n1), None)
}

fn is_windows_drive_prefix(prefix: &str) -> bool {
    prefix.len() == 1 && prefix.as_bytes()[0].is_ascii_alphabetic()
}

/// Resolves `query` inside the list of currently open project roots (focused project first).
///
/// Supports:
/// - Absolute paths inside an open project root;
/// - Project-relative paths (e.g. `src/main/java/com/example/UserService.java`);
/// - Source-root relative / package paths (e.g. `com/example/service/UserService.java`),
///   including multi-module subdirectories via a bounded tree search.
pub fn resolve_file_in_projects(projects: &[PathBuf], query: &str) -> Option<(PathBuf, PathBuf)> {
    let query_path = Path::new(query);
    if query_path.is_absolute() {
        let canon_file = std::fs::canonicalize(query_path).ok()?;
        if !canon_file.is_file() {
            return None;
        }
        for root in projects {
            let Ok(canon_root) = std::fs::canonicalize(root) else { continue };
            if canon_file.starts_with(&canon_root) {
                return Some((root.clone(), canon_file));
            }
        }
        return None;
    }

    let rel_components: Vec<&str> = query.split('/').filter(|s| !s.is_empty()).collect();
    if rel_components.is_empty() {
        return None;
    }
    let rel_path: PathBuf = rel_components.iter().collect();

    // Pass 1: direct root-relative match or common source-root prefix across open projects.
    for root in projects {
        let Ok(canon_root) = std::fs::canonicalize(root) else { continue };
        if let Some(found) = check_within_root(&canon_root, &root.join(&rel_path)) {
            return Some((root.clone(), found));
        }
        for prefix in SOURCE_ROOT_PREFIXES {
            if let Some(found) = check_within_root(&canon_root, &root.join(prefix).join(&rel_path)) {
                return Some((root.clone(), found));
            }
        }
    }

    // Pass 2: bounded BFS suffix match (handles multi-module layouts like `<mod>/src/main/java/...`).
    let target_name = *rel_components.last()?;
    for root in projects {
        let Ok(canon_root) = std::fs::canonicalize(root) else { continue };
        if let Some(found) = find_by_suffix(&canon_root, target_name, &rel_components) {
            return Some((root.clone(), found));
        }
    }
    None
}

fn check_within_root(canon_root: &Path, candidate: &Path) -> Option<PathBuf> {
    if !candidate.is_file() {
        return None;
    }
    let canon = std::fs::canonicalize(candidate).ok()?;
    (canon.is_file() && canon.starts_with(canon_root)).then_some(canon)
}

fn find_by_suffix(canon_root: &Path, target_name: &str, rel_components: &[&str]) -> Option<PathBuf> {
    let mut queue = VecDeque::new();
    queue.push_back(canon_root.to_path_buf());
    let mut visited = 0usize;

    while let Some(dir) = queue.pop_front() {
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        let mut subdirs = Vec::new();
        for entry in entries.flatten() {
            visited += 1;
            if visited > MAX_SCAN_ENTRIES {
                return None;
            }
            let Ok(ft) = entry.file_type() else { continue };
            if ft.is_symlink() {
                continue;
            }
            let name_os = entry.file_name();
            let Some(name) = name_os.to_str() else { continue };
            if ft.is_dir() {
                if name.starts_with('.') || IGNORED_DIRS.contains(&name) {
                    continue;
                }
                subdirs.push(entry.path());
            } else if ft.is_file() && name == target_name {
                let path = entry.path();
                if path_ends_with_components(&path, rel_components)
                    && let Some(canon) = check_within_root(canon_root, &path)
                {
                    return Some(canon);
                }
            }
        }
        subdirs.sort();
        queue.extend(subdirs);
    }
    None
}

fn path_ends_with_components(path: &Path, suffix: &[&str]) -> bool {
    let parts: Vec<String> = path
        .components()
        .filter_map(|c| match c {
            Component::Normal(s) => Some(s.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect();
    if parts.len() < suffix.len() {
        return false;
    }
    let tail = &parts[parts.len() - suffix.len()..];
    tail.iter().zip(suffix.iter()).all(|(a, b)| a == b)
}

async fn write_response(stream: &mut TcpStream, status: &str, body: &str) -> std::io::Result<()> {
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(response.as_bytes()).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use tokio::io::AsyncReadExt;

    #[test]
    fn parses_api_file_targets_with_line_column_and_query() {
        assert_eq!(
            parse_api_file_target("/api/file/com/example/service/UserService.java:123").unwrap(),
            Some(FileApiRequest { path: "com/example/service/UserService.java".into(), line: Some(123), column: None })
        );
        assert_eq!(
            parse_api_file_target("/api/file/src/main.rs:42:7").unwrap(),
            Some(FileApiRequest { path: "src/main.rs".into(), line: Some(42), column: Some(7) })
        );
        assert_eq!(
            parse_api_file_target("/api/file/src/My%20File.java:9").unwrap(),
            Some(FileApiRequest { path: "src/My File.java".into(), line: Some(9), column: None })
        );
        assert_eq!(
            parse_api_file_target("/api/file?file=com/example/App.java&line=15&column=3").unwrap(),
            Some(FileApiRequest { path: "com/example/App.java".into(), line: Some(15), column: Some(3) })
        );
        assert_eq!(
            parse_api_file_target("/api/file/C:/repo/App.java:12").unwrap(),
            Some(FileApiRequest { path: "C:/repo/App.java".into(), line: Some(12), column: None })
        );
        assert_eq!(parse_api_file_target("/other/path").unwrap(), None);
        assert!(parse_api_file_target("/api/file/../secret.txt").is_err());
        assert!(parse_api_file_target("/api/file/").is_err());
    }

    #[test]
    fn resolves_project_relative_source_root_and_multimodule_paths() {
        let dir = tempfile::tempdir().unwrap();
        let proj_a = dir.path().join("proj-a");
        let proj_b = dir.path().join("proj-b");
        let file_a = proj_a.join("src/main/java/com/example/service/UserService.java");
        let file_b = proj_b.join("module-order/src/main/java/com/acme/Order.java");
        std::fs::create_dir_all(file_a.parent().unwrap()).unwrap();
        std::fs::create_dir_all(file_b.parent().unwrap()).unwrap();
        std::fs::write(&file_a, "class UserService {}").unwrap();
        std::fs::write(&file_b, "class Order {}").unwrap();

        let projects = vec![proj_a.clone(), proj_b.clone()];
        let (root_a, found_a) = resolve_file_in_projects(&projects, "com/example/service/UserService.java").unwrap();
        assert_eq!(root_a, proj_a);
        assert_eq!(found_a, std::fs::canonicalize(&file_a).unwrap());

        let (root_b, found_b) = resolve_file_in_projects(&projects, "com/acme/Order.java").unwrap();
        assert_eq!(root_b, proj_b);
        assert_eq!(found_b, std::fs::canonicalize(&file_b).unwrap());

        // Outside open projects is rejected even by absolute path.
        let outside = dir.path().join("outside.txt");
        std::fs::write(&outside, "secret").unwrap();
        assert!(resolve_file_in_projects(&projects, &outside.to_string_lossy()).is_none());
    }

    #[test]
    fn detects_untrusted_origins_and_validates_host() {
        assert_eq!(untrusted_origin(&[("host".into(), "localhost:63342".into())]), None);
        assert_eq!(
            untrusted_origin(&[("origin".into(), "https://evil.example".into())]),
            Some("https://evil.example".into())
        );
        assert_eq!(
            untrusted_origin(&[("referer".into(), "https://tracker.internal/issue/1".into())]),
            Some("https://tracker.internal".into())
        );
        assert_eq!(
            untrusted_origin(&[("sec-fetch-site".into(), "cross-site".into())]),
            Some(ANONYMOUS_EXTERNAL_SOURCE.into())
        );
        assert!(valid_host(&[("host".into(), "localhost:63342".into())], 63342));
        assert!(valid_host(&[("host".into(), "127.0.0.1:63342".into())], 63342));
        assert!(!valid_host(&[("host".into(), "evil.example:63342".into())], 63342));
    }

    type OpenedEntry = (PathBuf, PathBuf, Option<u32>, Option<u32>);

    struct TestHandler {
        projects: Vec<PathBuf>,
        allow_untrusted: AtomicBool,
        confirm_calls: AtomicUsize,
        opened: std::sync::Mutex<Vec<OpenedEntry>>,
    }

    impl FileApiHandler for TestHandler {
        fn open_projects(&self) -> Vec<PathBuf> {
            self.projects.clone()
        }

        fn confirm_untrusted(
            &self,
            _source: String,
            _file: PathBuf,
            _line: Option<u32>,
        ) -> Pin<Box<dyn Future<Output = bool> + Send>> {
            self.confirm_calls.fetch_add(1, Ordering::SeqCst);
            let ok = self.allow_untrusted.load(Ordering::SeqCst);
            Box::pin(async move { ok })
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

    async fn send_raw(port: u16, req: &str) -> String {
        let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        s.write_all(req.as_bytes()).await.unwrap();
        let mut resp = String::new();
        s.read_to_string(&mut resp).await.unwrap();
        resp
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn server_opens_files_and_gates_untrusted_origins() {
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("demo");
        let file = proj.join("src/main/java/com/example/UserService.java");
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, "class UserService {}").unwrap();

        let handler = Arc::new(TestHandler {
            projects: vec![proj.clone()],
            allow_untrusted: AtomicBool::new(false),
            confirm_calls: AtomicUsize::new(0),
            opened: std::sync::Mutex::new(Vec::new()),
        });
        let server = FileApiServer::start(59342, handler.clone()).await.unwrap();
        let port = server.port();

        // Direct loopback request without Origin/Referer opens immediately.
        let r1 = send_raw(
            port,
            &format!("GET /api/file/com/example/UserService.java:123 HTTP/1.1\r\nHost: localhost:{port}\r\n\r\n"),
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

        server.shutdown();
    }
}
