//! HTTP Client: IntelliJ-style `.http` request files.
//!
//! [`parse`] splits a file into requests, [`env`] resolves `{{variables}}` from
//! `http-client(.private).env.json`, [`exec`] sends a request (cancellable,
//! timed), [`grpc`] sends the `GRPC` ones, [`cookies`] keeps cookies between requests and [`history`] keeps the
//! responses. [`auth`] gets OAuth 2.0 tokens for them. [`client`] builds every HTTP client
//! of the backend, with the proxy of System Settings › HTTP Proxy.
//! [`oauth`] has the common parts of a sign-in in the web browser.

pub mod auth;
mod body;
mod budget;
mod charset;
pub mod client;
pub mod cookies;
mod crypto;
pub mod curl;
pub mod env;
pub mod exec;
pub mod grpc;
pub mod history;
mod import_run;
#[cfg(target_os = "macos")]
mod pac;
#[cfg(target_os = "macos")]
mod pac_proxy;
#[cfg(target_os = "macos")]
pub use pac::system_route;
#[cfg(target_os = "macos")]
pub use pac_proxy::child_proxy_url;
pub mod oauth;
pub mod parse;
mod script;
pub mod tunnel;

pub use auth::{AuthConfiguration, AuthTokens, HttpSignIn, HttpSignInAnswer, TokenStore};
pub use body::RequestBody;
pub use cookies::{CookieJar, HttpCookie};
pub use env::{EnvSearch, Environments, HttpEnvironmentSource};
pub use exec::{HttpResponse, HttpStreamEvent, PreparedRedirect, PreparedRequest, RequestTags};
pub use history::{History, HistoryEntry, HttpExchange};
pub use import_run::{RunStep, resolve_run, resolve_run_cancellable};
pub use parse::HttpRequestBlock;
pub use script::{GlobalsDelta, HttpPreScriptResult, HttpScriptResult, HttpScriptTest};

use cookies::RequestCookies;
use ide_core::{CancellationToken, IdeError, IdeResult, IpcPath};
use std::cell::RefCell;
use std::collections::HashMap;
use std::path::Path;
use std::rc::Rc;
use std::sync::Arc;

/// Where a request comes from and how to resolve it.
pub struct RunInput<'a> {
    pub text: &'a str,
    pub index: u32,
    /// The request file (`None` for an unsaved buffer). Body files, `< script.js`
    /// and `> file.js` resolve from this file's folder.
    pub file: Option<&'a Path>,
    pub root: Option<&'a Path>,
    pub env: Option<&'a str>,
    /// `(@name=value)` from `run`, closest to the user first. Looked up before every other layer.
    pub overrides: &'a [(String, String)],
    /// Folder whose environment files apply. `None` means [`Self::file`].
    pub env_file: Option<&'a Path>,
    /// Scratch or attached content-root mount bounding environment lookup, when the request
    /// (or [`Self::env_file`]) lives outside [`Self::root`].
    pub env_mount: Option<&'a Path>,
    /// Explicitly selected environment directory (must lie on the request's search path).
    pub env_dir: Option<&'a Path>,
    /// Saved cookies, for pre-request scripts to read those of the request's URL.
    pub cookies: Option<&'a Arc<CookieJar>>,
    /// The tokens of [`auth::plan`], for `$auth.token("id")` and `$auth.idToken("id")`.
    pub auth: Option<&'a AuthTokens>,
}

impl<'a> RunInput<'a> {
    /// No `run` overrides and no saved cookies; environments load from `file`.
    pub fn new(
        text: &'a str,
        index: u32,
        file: Option<&'a Path>,
        root: Option<&'a Path>,
        env: Option<&'a str>,
    ) -> Self {
        Self {
            text,
            index,
            file,
            root,
            env,
            overrides: &[],
            env_file: None,
            env_mount: None,
            env_dir: None,
            cookies: None,
            auth: None,
        }
    }
}

/// Prepared request plus response-handler sources to run after the exchange.
pub struct PreparedRun {
    pub request: PreparedRequest,
    pub handlers: Vec<parse::Script>,
    /// Resolved `>>` / `>>!` response redirect, validated to stay inside the project/mount root.
    pub response_redirect: Option<PreparedRedirect>,
    /// What relative `> file.js` paths resolve against, both when checked and when read.
    pub base_dir: Option<std::path::PathBuf>,
    /// `client.global` changes from the pre-request scripts, applied before handlers run.
    pub pre_globals: GlobalsDelta,
    /// Logs of the pre-request scripts. `None` when the request has none.
    pub pre_result: Option<HttpPreScriptResult>,
    /// `# @no-cookie-jar`: received cookies are not saved.
    pub no_cookie_jar: bool,
    /// Off when the environment sets `SSLConfiguration.verifyHostCertificate` to `false`.
    pub verify_certificate: bool,
    pub tags: RequestTags,
    /// The project, whose `.proto` files describe a gRPC server without reflection.
    pub root: Option<std::path::PathBuf>,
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
    // Prepare on the blocking pool. A current-thread test runtime cannot deliver
    // cancellation while `prepare_run` occupies its only worker.
    let text = input.text.to_owned();
    let index = input.index;
    let file = input.file.map(Path::to_path_buf);
    let root = input.root.map(Path::to_path_buf);
    let env = input.env.map(str::to_owned);
    let overrides = input.overrides.to_vec();
    let env_file = input.env_file.map(Path::to_path_buf);
    let env_mount = input.env_mount.map(Path::to_path_buf);
    let env_dir = input.env_dir.map(Path::to_path_buf);
    let jar = input.cookies.cloned();
    let cookies = jar.clone();
    let auth = input.auth.cloned();
    let globals_prepare = globals.clone();
    let cancel_prepare = cancel.clone();
    let prepared = tokio::task::spawn_blocking(move || {
        prepare_run(
            &RunInput {
                text: &text,
                index,
                file: file.as_deref(),
                root: root.as_deref(),
                env: env.as_deref(),
                overrides: &overrides,
                env_file: env_file.as_deref(),
                env_mount: env_mount.as_deref(),
                env_dir: env_dir.as_deref(),
                cookies: cookies.as_ref(),
                auth: auth.as_ref(),
            },
            &globals_prepare,
            &cancel_prepare,
        )
    })
    .await
    .map_err(|e| IdeError::internal(e.to_string()))??;
    execute_prepared(prepared, input.file, globals, jar, cancel).await
}

/// Sends an already prepared request (one the user approved as shown); `file` is the
/// request file it came from, for the history. Runs response handlers against a copy of
/// `globals` and returns what they changed. Cookies come from `jar` and are saved there
/// before the exchange returns, so the next request of a `run` has them.
pub async fn execute_prepared(
    prepared: PreparedRun,
    file: Option<&Path>,
    globals: &HashMap<String, String>,
    jar: Option<Arc<CookieJar>>,
    cancel: &CancellationToken,
) -> IdeResult<(HttpExchange, GlobalsDelta)> {
    execute_prepared_inner(prepared, file, globals, jar, None, cancel, None).await
}

/// Like [`execute_prepared`], also persisting raw binary or truncated responses under
/// `history_dir` (`<id>.bin`) so the viewer can save them later without re-sending.
pub async fn execute_prepared_with_history(
    prepared: PreparedRun,
    file: Option<&Path>,
    globals: &HashMap<String, String>,
    jar: Option<Arc<CookieJar>>,
    history_dir: &Path,
    cancel: &CancellationToken,
) -> IdeResult<(HttpExchange, GlobalsDelta)> {
    execute_prepared_inner(prepared, file, globals, jar, Some(history_dir), cancel, None).await
}

/// Like [`execute_prepared_with_history`], streaming response headers and body chunks through
/// `on_event` as they arrive. Stopping after headers have arrived keeps the partial response in
/// the returned exchange without running response-handler scripts; a `>>` file or raw history
/// body is only kept when the response arrived in full. Without `>>` / `>>!`, reading stops
/// once the body passes the 256 MiB history cap.
pub async fn execute_prepared_stream<F>(
    prepared: PreparedRun,
    file: Option<&Path>,
    globals: &HashMap<String, String>,
    jar: Option<Arc<CookieJar>>,
    history_dir: Option<&Path>,
    cancel: &CancellationToken,
    on_event: F,
) -> IdeResult<(HttpExchange, GlobalsDelta)>
where
    F: Fn(HttpStreamEvent) + Send + Sync,
{
    execute_prepared_inner(prepared, file, globals, jar, history_dir, cancel, Some(&on_event)).await
}

async fn execute_prepared_inner(
    prepared: PreparedRun,
    file: Option<&Path>,
    globals: &HashMap<String, String>,
    jar: Option<Arc<CookieJar>>,
    history_dir: Option<&Path>,
    cancel: &CancellationToken,
    on_event: Option<&(dyn Fn(HttpStreamEvent) + Send + Sync)>,
) -> IdeResult<(HttpExchange, GlobalsDelta)> {
    // A request that cannot be built is a preparation error: it stops a `run`, leaves no history
    // entry and applies nothing its pre-request script set.
    let is_grpc = prepared.request.method == grpc::METHOD;
    if is_grpc {
        grpc::check_sendable(&prepared.request)?;
    } else {
        exec::check_sendable(&prepared.request)?;
    }
    let blocking = |e: tokio::task::JoinError| IdeError::internal(e.to_string());
    let mut cookies = match jar.clone() {
        Some(jar) => tokio::task::spawn_blocking(move || jar.for_request()).await.map_err(blocking)?,
        None => RequestCookies::default(),
    };
    let mut exchange = if is_grpc {
        let mut result =
            grpc::execute(&prepared.request, prepared.root.as_deref(), prepared.verify_certificate, cancel)
                .await
                .map(|response| exec::StreamedResponse { response, error: None });
        if let Some(redirect) = &prepared.response_redirect
            && let Ok(exec::StreamedResponse { response, error }) = &mut result
            && response.grpc.as_ref().is_some_and(grpc::GrpcStatus::is_ok)
            && let Some(body) = &response.body
        {
            match exec::save_body(redirect, body).await {
                Ok(path) => response.saved_to = Some(path),
                Err(e) => *error = Some(e.message),
            }
        }
        exchange_of(prepared.request, file, new_id(), now_ms(), result)?
    } else {
        send_inner(
            prepared.request,
            file,
            &mut cookies,
            prepared.verify_certificate,
            &prepared.tags,
            prepared.response_redirect.as_ref(),
            history_dir,
            cancel,
            on_event,
        )
        .await?
    };
    if let Some(jar) = jar.filter(|_| !prepared.no_cookie_jar) {
        let saved = tokio::task::spawn_blocking(move || jar.save(cookies)).await.map_err(blocking)?;
        if let Err(e) = saved {
            tracing::warn!("http cookies: {}", e.message);
        }
    }
    let mut after = globals.clone();
    prepared.pre_globals.apply(&mut after);
    if !exchange.response.as_ref().is_some_and(|r| r.stopped) {
        let handler_response = exchange.response.as_ref().filter(|_| exchange.entry.error.is_none());
        exchange.script = script::run_handlers(
            &prepared.handlers,
            handler_response,
            &exchange.request.url,
            &mut after,
            prepared.base_dir.as_deref(),
        );
    }
    exchange.pre_script = prepared.pre_result;
    Ok((exchange, GlobalsDelta::between(globals, &after)))
}

/// Sends without running handlers (prefer [`execute_prepared`] / [`run`]).
pub async fn send(
    request: PreparedRequest,
    file: Option<&Path>,
    cookies: &mut RequestCookies,
    verify_certificate: bool,
    tags: &RequestTags,
    cancel: &CancellationToken,
) -> IdeResult<HttpExchange> {
    send_inner(request, file, cookies, verify_certificate, tags, None, None, cancel, None).await
}

#[allow(clippy::too_many_arguments)]
async fn send_inner(
    mut request: PreparedRequest,
    file: Option<&Path>,
    cookies: &mut RequestCookies,
    verify_certificate: bool,
    tags: &RequestTags,
    redirect: Option<&PreparedRedirect>,
    history_dir: Option<&Path>,
    cancel: &CancellationToken,
    on_event: Option<&(dyn Fn(HttpStreamEvent) + Send + Sync)>,
) -> IdeResult<HttpExchange> {
    let time_ms = now_ms();
    let id = new_id();
    let sent_headers = exec::sent_headers(&request, cookies);
    let sink = exec::ResponseSink { redirect, history_raw: history_dir.map(|dir| (dir, id.as_str())) };
    let stream = on_event.map(|emit| {
        let mut sent_request = request.clone();
        sent_request.headers = sent_headers.clone();
        (sent_request, emit)
    });
    let stream = stream.as_ref().map(|(sent, emit)| (sent, *emit));
    let result = exec::execute_with_sink(&request, cookies, verify_certificate, tags, cancel, sink, stream).await;
    request.headers = sent_headers;
    exchange_of(request, file, id, time_ms, result)
}

fn new_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

fn now_ms() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or_default()
}

/// The exchange `id` of `request`, started at `time_ms`, with what sending it gave. A transport
/// error is part of the exchange; a cancellation is not one.
fn exchange_of(
    request: PreparedRequest,
    file: Option<&Path>,
    id: String,
    time_ms: f64,
    result: IdeResult<exec::StreamedResponse>,
) -> IdeResult<HttpExchange> {
    if let Err(e) = &result
        && e.kind == ide_core::error::ErrorKind::Cancelled
    {
        return Err(e.clone());
    }
    let (response, error) = match result {
        Ok(outcome) => (Some(outcome.response), outcome.error),
        Err(e) => (None, Some(e.message)),
    };
    Ok(HttpExchange {
        entry: HistoryEntry {
            id,
            time_ms,
            name: request.name.clone(),
            method: request.method.clone(),
            url: request.url.clone(),
            status: response.as_ref().map(|r| r.status),
            total_ms: response.as_ref().map(|r| r.total_ms),
            grpc_status: response.as_ref().and_then(|r| r.grpc.as_ref()).map(|s| s.name.clone()),
            file: file.map(IpcPath::from),
            error,
        },
        request,
        response,
        script: None,
        pre_script: None,
    })
}

/// Request `index` of `text` with its variables substituted and includes read.
pub fn prepare(input: &RunInput<'_>, globals: &HashMap<String, String>) -> IdeResult<PreparedRequest> {
    Ok(prepare_unchecked(input, globals, &CancellationToken::new())?.0.request)
}

/// Like [`prepare`], also returning response-handler sources and validated `>>` / `>>!` targets
/// for [`execute_prepared`]. Handler files and response redirects outside the project/mount fail.
pub fn prepare_run(
    input: &RunInput<'_>,
    globals: &HashMap<String, String>,
    cancel: &CancellationToken,
) -> IdeResult<PreparedRun> {
    let (mut run, tags, redirect) = prepare_unchecked(input, globals, cancel)?;
    run.tags = tags?;
    let files: Vec<String> = run
        .handlers
        .iter()
        .filter_map(|h| match h {
            parse::Script::File(f) => Some(f.clone()),
            parse::Script::Inline(_) => None,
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
    if let Some((written, overwrite)) = redirect {
        let boundary = input.env_mount.or(input.root).or(run.base_dir.as_deref());
        let resolved = resolve_redirect_path(&written, run.base_dir.as_deref(), boundary)?;
        run.response_redirect = Some(PreparedRedirect { path: resolved, overwrite });
    }
    Ok(run)
}

/// Resolves a `>>` / `>>!` destination path relative to `base_dir` and ensures it stays inside
/// `boundary` (project root or scratch/content mount), even when the file or parent folders do
/// not yet exist. Rejects symlink escapes and existing directories.
fn resolve_redirect_path(
    written: &str,
    base_dir: Option<&Path>,
    boundary: Option<&Path>,
) -> IdeResult<std::path::PathBuf> {
    let trimmed = written.trim();
    if trimmed.is_empty() || trimmed.ends_with('/') || trimmed.ends_with('\\') {
        return Err(IdeError::invalid(format!("invalid response redirect path `{written}`")));
    }
    let Some(boundary) = boundary else {
        return Err(IdeError::invalid(format!(
            "response redirect `{written}` requires a saved request file or an open project"
        )));
    };
    let canonical_boundary = ide_core::canonicalize(boundary).unwrap_or_else(|_| boundary.to_path_buf());
    let candidate = if Path::new(trimmed).is_absolute() {
        std::path::PathBuf::from(trimmed)
    } else {
        let Some(base) = base_dir else {
            return Err(IdeError::invalid(format!("response redirect `{written}` has no base folder")));
        };
        base.join(trimmed)
    };
    let normalized = normalize_lexical(&candidate)
        .ok_or_else(|| IdeError::invalid(format!("response redirect `{written}` is outside the project")))?;

    if let Ok(meta) = std::fs::symlink_metadata(&normalized) {
        if meta.file_type().is_symlink() {
            let resolved = ide_core::canonicalize(&normalized)
                .map_err(|_| IdeError::invalid(format!("response redirect `{written}` is outside the project")))?;
            if !resolved.starts_with(&canonical_boundary) {
                return Err(IdeError::invalid(format!("response redirect `{written}` is outside the project")));
            }
            if resolved.is_dir() {
                return Err(IdeError::invalid(format!("response redirect `{written}` is a directory")));
            }
            return Ok(resolved);
        }
        if meta.is_dir() {
            return Err(IdeError::invalid(format!("response redirect `{written}` is a directory")));
        }
    }

    // Walk up to the deepest existing ancestor, canonicalize it (catching symlinked parent dirs),
    // and ensure it lies within the canonical boundary before re-appending the non-existing tail.
    let mut existing = normalized.as_path();
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    while !existing.exists() {
        let Some(name) = existing.file_name() else {
            return Err(IdeError::invalid(format!("response redirect `{written}` is outside the project")));
        };
        tail.push(name.to_os_string());
        let Some(parent) = existing.parent() else {
            return Err(IdeError::invalid(format!("response redirect `{written}` is outside the project")));
        };
        existing = parent;
    }
    let mut resolved = ide_core::canonicalize(existing)
        .map_err(|_| IdeError::invalid(format!("response redirect `{written}` is outside the project")))?;
    if !resolved.starts_with(&canonical_boundary) {
        return Err(IdeError::invalid(format!("response redirect `{written}` is outside the project")));
    }
    for part in tail.into_iter().rev() {
        resolved.push(part);
    }
    Ok(resolved)
}

/// Resolves `.` and `..` lexically without touching the filesystem; returns `None` if `..`
/// escapes above root.
fn normalize_lexical(path: &Path) -> Option<std::path::PathBuf> {
    use std::path::Component;
    let mut out = std::path::PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::Prefix(p) => out.push(p.as_os_str()),
            Component::RootDir => out.push(comp.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    return None;
                }
            }
            Component::Normal(part) => out.push(part),
        }
    }
    Some(out)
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

/// The run without its tags, the tags, and the substituted `>>` / `>>!` target: only sending the
/// request validates tags and resolves the redirect path.
type UncheckedRun = (PreparedRun, IdeResult<RequestTags>, Option<(String, bool)>);

fn prepare_unchecked(
    input: &RunInput<'_>,
    globals: &HashMap<String, String>,
    cancel: &CancellationToken,
) -> IdeResult<UncheckedRun> {
    let budget = Rc::new(budget::Budget::unlimited(cancel));
    budget.check()?;
    let parsed = parse::parse_cancellable(input.text, cancel)?;
    let entry = parsed
        .entries
        .get(input.index as usize)
        .ok_or_else(|| IdeError::not_found(format!("no request #{}", input.index + 1)))?;
    let raw = match entry {
        parse::Entry::Run(run) => {
            return Err(IdeError::invalid(format!("line {} is a run directive, not a request", run.block.line + 1)));
        }
        parse::Entry::Request(raw) => raw,
    };
    let envs = Environments::load_for_with_budget(
        input.env_file.or(input.file),
        EnvSearch { project_root: input.root, mount_root: input.env_mount, env_dir: input.env_dir },
        &budget,
    )?;
    let file_dir = input.file.and_then(Path::parent);
    // An unsaved buffer has no folder of its own: its relative paths start at the project root.
    let base_dir = file_dir.or(input.root).map(Path::to_path_buf);
    let env_vars = envs.variables(input.env);
    let dynamic = Rc::new(RefCell::new(HashMap::new()));
    let mut request_globals = globals.clone();
    let (request_vars, pre_globals, pre_result, cookies_read) = if raw.pre_scripts.is_empty() {
        (HashMap::new(), GlobalsDelta::default(), None, Vec::new())
    } else {
        let budget = Rc::new(budget::Budget::new(cancel));
        let scripts = load_pre_scripts(&raw.pre_scripts, base_dir.as_deref(), input.root, &budget)?;
        let outcome = script::run_pre_request(&script::PreRequestInput {
            scripts: &scripts,
            method: &raw.block.method,
            url: &raw.block.url,
            headers: &raw.headers,
            body: &raw.body,
            file_vars: &parsed.variables,
            env: &env_vars,
            env_first: input.env.is_some(),
            globals,
            dynamic: &dynamic,
            base_dir: base_dir.as_deref(),
            overrides: input.overrides,
            cookies: input.cookies,
            auth: input.auth,
            budget: Rc::clone(&budget),
        })
        .map_err(|error| match error {
            script::PreRequestError::Cancelled => IdeError::cancelled(),
            script::PreRequestError::Failed(message) => IdeError::invalid(message),
        })?;
        let delta = GlobalsDelta::between(globals, &outcome.globals);
        delta.apply(&mut request_globals);
        (outcome.request_vars, delta, Some(HttpPreScriptResult { logs: outcome.logs }), outcome.cookies_read)
    };
    let (request, redirect) = exec::prepare_with(
        raw,
        &exec::Substitution {
            budget: Rc::clone(&budget),
            file_vars: &parsed.variables,
            envs: &envs,
            env: input.env,
            globals: &request_globals,
            base_dir: base_dir.as_deref(),
            request_vars: &request_vars,
            dynamic: &dynamic,
            overrides: input.overrides,
            auth: input.auth,
        },
    )?;
    budget.check()?;
    // Otherwise a script could collect the cookies of any site by changing the variables of the URL,
    // and send them to another one.
    if !cookies_read.is_empty()
        && !request
            .url
            .parse::<reqwest::Url>()
            .is_ok_and(|url| cookies_read.iter().all(|cookie| cookie.belongs_to(&url)))
    {
        return Err(IdeError::invalid(
            "pre-request script: the request URL changed after request.cookiesByName() read its cookies",
        ));
    }
    let run = PreparedRun {
        request,
        handlers: raw.handlers.clone(),
        response_redirect: None,
        base_dir,
        pre_globals,
        pre_result,
        no_cookie_jar: raw.no_cookie_jar,
        verify_certificate: envs.verifies_certificate(input.env),
        tags: RequestTags::default(),
        root: input.root.map(Path::to_path_buf),
    };
    Ok((run, RequestTags::of(raw), redirect))
}

struct ScriptSource {
    text: String,
    remaining: std::time::Duration,
}

/// The sources of the pre-request scripts, all read before any of them runs. A file is checked
/// against the project and read through one resolved path, so it cannot be swapped in between.
fn load_pre_scripts(
    scripts: &[parse::Script],
    base_dir: Option<&Path>,
    root: Option<&Path>,
    budget: &budget::Budget,
) -> IdeResult<Vec<ScriptSource>> {
    let boundary = root.or(base_dir).map(|dir| std::fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf()));
    scripts
        .iter()
        .map(|source| {
            let deadline = std::time::Instant::now() + script::HANDLER_BUDGET;
            budget.deadline.set(Some(deadline));
            let full = || IdeError::invalid("pre-request script: out of memory loading sources");
            if !budget.charge(size_of::<ScriptSource>()) {
                return Err(if budget.cancel.is_cancelled() { IdeError::cancelled() } else { full() });
            }
            let text = match source {
                parse::Script::Inline(source) => {
                    if !budget.charge(source.len()) {
                        return Err(full());
                    }
                    source.clone()
                }
                parse::Script::File(written) => {
                    let refused = || {
                        IdeError::invalid(format!(
                            "pre-request script file `{written}` is outside the project or not found"
                        ))
                    };
                    if Path::new(written).has_root() || Path::new(written).is_absolute() {
                        return Err(IdeError::invalid(format!(
                            "pre-request script file `{written}`: absolute paths are not supported"
                        )));
                    }
                    let Some(boundary) = boundary.as_deref().filter(|_| !written.contains("{{")) else {
                        return Err(refused());
                    };
                    let resolved =
                        std::fs::canonicalize(base_dir.unwrap_or(boundary).join(written)).map_err(|_| refused())?;
                    if !resolved.starts_with(boundary) {
                        return Err(refused());
                    }
                    let bytes = budget.read(&resolved).map_err(|e| {
                        if budget.cancel.is_cancelled() || std::time::Instant::now() >= deadline {
                            e
                        } else if budget.active() {
                            refused()
                        } else {
                            full()
                        }
                    })?;
                    String::from_utf8(bytes).map_err(|_| refused())?
                }
            };
            budget.check()?;
            budget.deadline.set(None);
            Ok(ScriptSource { text, remaining: deadline.saturating_duration_since(std::time::Instant::now()) })
        })
        .collect()
}

/// Raw `< file` and `<@ file` include paths of request `index` of `text`, as written (unsubstituted).
pub fn body_files(text: &str, index: u32) -> Vec<String> {
    let Ok(parsed) = parse::parse(text) else { return Vec::new() };
    match parsed.entries.get(index as usize) {
        Some(parse::Entry::Request(request)) => request
            .body
            .iter()
            .filter_map(|part| match part {
                parse::BodyPart::File(file) | parse::BodyPart::Template(file) => Some(file.clone()),
                parse::BodyPart::Text(_) => None,
            })
            .collect(),
        _ => Vec::new(),
    }
}

/// Convert to cURL and Copy: request `index` of `text`, resolved, as a cURL command.
pub fn curl(input: &RunInput<'_>, globals: &HashMap<String, String>) -> IdeResult<String> {
    let (run, _, _) = prepare_unchecked(input, globals, &CancellationToken::new())?;
    Ok(curl::to_curl(&run.request, run.verify_certificate))
}

/// Environment names available to `file`.
pub fn environments(file: Option<&Path>, root: Option<&Path>) -> IdeResult<Vec<String>> {
    Ok(Environments::load(file, root)?.names())
}

/// Environment names available to `file` within `search`.
pub fn environments_for(file: Option<&Path>, search: EnvSearch<'_>) -> IdeResult<Vec<String>> {
    Ok(Environments::load_for(file, search)?.names())
}

/// Environment sources discovered along `file`'s ancestor chain up to its bounding root,
/// nearest first.
pub fn environment_sources(file: Option<&Path>, search: EnvSearch<'_>) -> Vec<HttpEnvironmentSource> {
    env::environment_sources(file, search)
}
