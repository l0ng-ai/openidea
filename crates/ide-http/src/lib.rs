//! HTTP Client: IntelliJ-style `.http` request files.
//!
//! [`parse`] splits a file into requests, [`env`] resolves `{{variables}}` from
//! `http-client(.private).env.json`, [`exec`] sends a request (cancellable,
//! timed) and [`history`] keeps the responses. [`client`] builds every HTTP client
//! of the backend, with the proxy of System Settings › HTTP Proxy.

mod body;
mod charset;
pub mod client;
pub mod curl;
pub mod env;
pub mod exec;
pub mod history;
#[cfg(target_os = "macos")]
mod pac;
#[cfg(target_os = "macos")]
pub use pac::system_pac_route;
pub mod parse;
mod script;
pub mod tunnel;

pub use body::RequestBody;
pub use env::Environments;
pub use exec::{HttpResponse, PreparedRequest};
pub use history::{History, HistoryEntry, HttpExchange};
pub use parse::HttpRequestBlock;
pub use script::{GlobalsDelta, HttpScriptResult, HttpScriptTest};

use ide_core::{CancellationToken, IdeError, IdeResult, IpcPath};
use std::collections::HashMap;
use std::path::Path;

/// Where a request comes from and how to resolve it.
pub struct RunInput<'a> {
    pub text: &'a str,
    pub index: u32,
    /// The request file (`None` for an unsaved buffer).
    pub file: Option<&'a Path>,
    pub root: Option<&'a Path>,
    pub env: Option<&'a str>,
}

/// Prepared request plus response-handler sources to run after the exchange.
pub struct PreparedRun {
    pub request: PreparedRequest,
    pub handlers: Vec<parse::ResponseHandler>,
    /// What relative `> file.js` paths resolve against, both when checked and when read.
    pub base_dir: Option<std::path::PathBuf>,
}

/// Prepares and sends request `index` of `text`. Preparation errors (bad
/// variables, missing includes) fail; transport errors are part of the exchange.
/// `globals` is the snapshot the request starts from; what handlers changed in it comes
/// back as a delta for the caller to apply to the live map.
pub async fn run(
    input: RunInput<'_>,
    globals: &HashMap<String, String>,
    cancel: &CancellationToken,
) -> IdeResult<(HttpExchange, GlobalsDelta)> {
    let prepared = prepare_run(&input, globals)?;
    execute_prepared(prepared, input.file, globals, cancel).await
}

/// Sends an already prepared request (one the user approved as shown); `file` is the
/// request file it came from, for the history. Runs response handlers against a copy of
/// `globals` and returns what they changed.
pub async fn execute_prepared(
    prepared: PreparedRun,
    file: Option<&Path>,
    globals: &HashMap<String, String>,
    cancel: &CancellationToken,
) -> IdeResult<(HttpExchange, GlobalsDelta)> {
    let mut exchange = send(prepared.request, file, cancel).await?;
    let mut after = globals.clone();
    exchange.script =
        script::run_handlers(&prepared.handlers, exchange.response.as_ref(), &mut after, prepared.base_dir.as_deref());
    Ok((exchange, GlobalsDelta::between(globals, &after)))
}

/// Sends without running handlers (prefer [`execute_prepared`] / [`run`]).
pub async fn send(
    request: PreparedRequest,
    file: Option<&Path>,
    cancel: &CancellationToken,
) -> IdeResult<HttpExchange> {
    let time_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or_default();
    let result = exec::execute(&request, cancel).await;
    if let Err(e) = &result
        && e.kind == ide_core::error::ErrorKind::Cancelled
    {
        return Err(e.clone());
    }
    let (response, error) = match result {
        Ok(r) => (Some(r), None),
        Err(e) => (None, Some(e.message)),
    };
    Ok(HttpExchange {
        entry: HistoryEntry {
            id: uuid::Uuid::new_v4().simple().to_string(),
            time_ms,
            name: request.name.clone(),
            method: request.method.clone(),
            url: request.url.clone(),
            status: response.as_ref().map(|r| r.status),
            total_ms: response.as_ref().map(|r| r.total_ms),
            file: file.map(IpcPath::from),
            error,
        },
        request,
        response,
        script: None,
    })
}

/// Request `index` of `text` with its variables substituted and includes read.
pub fn prepare(input: &RunInput<'_>, globals: &HashMap<String, String>) -> IdeResult<PreparedRequest> {
    Ok(prepare_unchecked(input, globals)?.request)
}

/// Like [`prepare`], also returning response-handler sources for [`execute_prepared`].
/// A `> file.js` handler outside the project fails: it would run with the user's rights.
pub fn prepare_run(input: &RunInput<'_>, globals: &HashMap<String, String>) -> IdeResult<PreparedRun> {
    let run = prepare_unchecked(input, globals)?;
    let files: Vec<String> = run
        .handlers
        .iter()
        .filter_map(|h| match h {
            parse::ResponseHandler::File(f) => Some(f.clone()),
            parse::ResponseHandler::Inline(_) => None,
        })
        .collect();
    if !files.is_empty() {
        // Without a project the request file's folder is the boundary; with neither, no
        // path can be vouched for.
        let base = run.base_dir.clone().unwrap_or_default();
        let boundary = input.root.map(Path::to_path_buf).or_else(|| run.base_dir.clone());
        let outside = match &boundary {
            Some(root) => outside_project(&files, &base, root),
            None => files.first().map(String::as_str),
        };
        if let Some(f) = outside {
            return Err(IdeError::invalid(format!("handler file `{f}` is outside the project")));
        }
    }
    Ok(run)
}

/// The first of `paths` (relative to `base`) that does not resolve, symlinks followed, to a
/// file under `root`; a `{{variable}}` path counts as outside since it cannot be checked.
pub fn outside_project<'a>(paths: &'a [String], base: &Path, root: &Path) -> Option<&'a str> {
    let root = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    paths
        .iter()
        .find(|p| {
            p.contains("{{")
                || !std::fs::canonicalize(base.join(p.as_str())).is_ok_and(|resolved| resolved.starts_with(&root))
        })
        .map(String::as_str)
}

fn prepare_unchecked(input: &RunInput<'_>, globals: &HashMap<String, String>) -> IdeResult<PreparedRun> {
    let parsed = parse::parse(input.text);
    let raw = parsed
        .requests
        .get(input.index as usize)
        .ok_or_else(|| IdeError::not_found(format!("no request #{}", input.index + 1)))?;
    let envs = Environments::load(input.file, input.root)?;
    let file_dir = input.file.and_then(Path::parent);
    let request = exec::prepare(raw, &parsed.variables, &envs, input.env, globals, file_dir)?;
    // An unsaved buffer has no folder of its own: its handler files are the project's.
    let base_dir = file_dir.or(input.root).map(Path::to_path_buf);
    Ok(PreparedRun { request, handlers: raw.handlers.clone(), base_dir })
}

/// Raw `< file` include paths of request `index` of `text`, as written (unsubstituted).
pub fn body_files(text: &str, index: u32) -> Vec<String> {
    let parsed = parse::parse(text);
    parsed
        .requests
        .get(index as usize)
        .map(|r| {
            r.body
                .iter()
                .filter_map(|p| match p {
                    parse::BodyPart::File(f) => Some(f.clone()),
                    parse::BodyPart::Text(_) => None,
                })
                .collect()
        })
        .unwrap_or_default()
}

/// Convert to cURL and Copy: request `index` of `text`, resolved, as a cURL command.
pub fn curl(input: &RunInput<'_>, globals: &HashMap<String, String>) -> IdeResult<String> {
    prepare(input, globals).map(|r| curl::to_curl(&r))
}

/// Environment names available to `file`.
pub fn environments(file: Option<&Path>, root: Option<&Path>) -> IdeResult<Vec<String>> {
    Ok(Environments::load(file, root)?.names())
}
