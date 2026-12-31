//! Child processes for installers: streamed output, cancellation, timeouts,
//! and `curl`-based downloads with progress.

use crate::InstallEvent;
use ide_core::error::ErrorKind;
use ide_core::output_encoding::{decode_console_tool_output, decode_tool_output};
use ide_core::process::{kill_tree, own_group};
use ide_core::{CancellationToken, IdeError, IdeResult};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex, mpsc};
use std::time::{Duration, Instant};

pub type Emit<'a> = &'a dyn Fn(InstallEvent);

fn describe(cmd: &Command) -> String {
    let mut s = Path::new(cmd.get_program()).file_name().unwrap_or_default().to_string_lossy().into_owned();
    for a in cmd.get_args() {
        s.push(' ');
        s.push_str(&a.to_string_lossy());
    }
    s
}

pub const PUBLIC_NPM_REGISTRY: &str = "https://registry.npmjs.org/";

fn failed_command(label: &str, output: &str, status: &str) -> IdeError {
    let tail: Vec<&str> = output.lines().rev().filter(|l| !l.trim().is_empty()).take(3).collect();
    let tail: Vec<&str> = tail.into_iter().rev().collect();
    failed_with(label, &tail, status)
}

fn failed_with(label: &str, lines: &[impl AsRef<str>], status: &str) -> IdeError {
    let lines: Vec<&str> = lines.iter().map(AsRef::as_ref).collect();
    IdeError::new(
        ErrorKind::Io,
        format!(
            "`{label}` failed ({status}){}",
            if lines.is_empty() { String::new() } else { format!(": {}", lines.join(" / ")) }
        ),
    )
}

/// CLI flags forcing `npm` / `pnpm` onto [`PUBLIC_NPM_REGISTRY`], including `@scope:registry`
/// overrides that otherwise take precedence over `--registry` in `~/.npmrc` for scoped packages.
pub fn npm_public_registry_args<'a>(specs: impl IntoIterator<Item = &'a str>, pnpm: bool) -> Vec<String> {
    let mut args = vec![format!("--registry={PUBLIC_NPM_REGISTRY}")];
    if !pnpm {
        for spec in specs {
            if let Some((scope, _)) = spec.split_once('/').filter(|(s, _)| s.starts_with('@') && s.len() > 1) {
                let flag = format!("--{scope}:registry={PUBLIC_NPM_REGISTRY}");
                if !args.contains(&flag) {
                    args.push(flag);
                }
            }
        }
    }
    args
}

/// The version `npm view <package> version` (or pnpm's) printed. The output carries stderr
/// after stdout, so a warning such as `npm warn Unknown user config "…"` can be the last line.
pub(crate) fn npm_view_version(output: &str) -> Option<String> {
    output
        .lines()
        .map(str::trim)
        .rfind(|l| l.starts_with(|c: char| c.is_ascii_digit()) && !l.contains(char::is_whitespace))
        .map(String::from)
}

/// Whether `npm` / `pnpm` output indicates a mirror miss or private-registry auth rejection
/// (`ETARGET`, `E404`, `E401`, `ENEEDAUTH`, `E403`).
pub fn is_npm_registry_miss(output: &str) -> bool {
    const CODES: &[&str] = &[
        "ETARGET",
        "notarget",
        "No matching version found",
        "ERR_PNPM_NO_MATCHING_VERSION",
        "E404",
        "404 Not Found",
        "ERR_PNPM_FETCH_404",
        "E401",
        "ENEEDAUTH",
        "ERR_PNPM_FETCH_401",
        "E403",
        "ERR_PNPM_FETCH_403",
    ];
    CODES.iter().any(|code| output.contains(code))
}

/// Runs `cmd`, forwarding each stdout/stderr line as [`InstallEvent::Line`].
/// Returns the collected output; fails on non-zero exit or cancellation.
pub fn run_streamed(cmd: Command, cancel: &CancellationToken, emit: Emit) -> IdeResult<String> {
    let label = describe(&cmd);
    let (ok, output, status) = run_collect(cmd, cancel, emit)?;
    if !ok {
        return Err(failed_command(&label, &output, &status));
    }
    Ok(output)
}

/// Like [`run_streamed`], but a failure quotes the lines `pick` finds in the output instead of
/// the last three, when it finds any.
pub fn run_streamed_picking(
    cmd: Command,
    cancel: &CancellationToken,
    emit: Emit,
    pick: fn(&str) -> Vec<String>,
) -> IdeResult<String> {
    let label = describe(&cmd);
    let (ok, output, status) = run_collect(cmd, cancel, emit)?;
    if ok {
        return Ok(output);
    }
    match pick(&output) {
        picked if picked.is_empty() => Err(failed_command(&label, &output, &status)),
        picked => Err(failed_with(&label, &picked, &status)),
    }
}

/// Runs an `npm` / `pnpm` command against the user's configured registry first (preserving
/// corporate mirrors, proxies, and CAs), and with `public_fallback` retries once against
/// [`PUBLIC_NPM_REGISTRY`] when the configured registry misses the package/version or rejects
/// auth. Preserves the primary error if the public registry is unreachable. Without
/// `public_fallback` (Settings › Tools › Download Mirrors) the configured registry's error stands.
pub fn run_npm_with_public_fallback(
    mut build: impl FnMut(&[String]) -> Command,
    specs: &[String],
    pnpm: bool,
    public_fallback: bool,
    cancel: &CancellationToken,
    emit: Emit,
) -> IdeResult<String> {
    let primary = build(&[]);
    let label = describe(&primary);
    let (ok, output, status) = run_collect(primary, cancel, emit)?;
    if ok {
        return Ok(output);
    }
    let err = failed_command(&label, &output, &status);
    if !public_fallback || cancel.is_cancelled() || !is_npm_registry_miss(&output) {
        return Err(err);
    }
    emit(InstallEvent::Line {
        text: format!("Configured npm registry missed package; retrying against {PUBLIC_NPM_REGISTRY}…"),
    });
    let extra = npm_public_registry_args(specs.iter().map(String::as_str), pnpm);
    match run_collect(build(&extra), cancel, emit) {
        Ok((true, retry_out, _)) => Ok(retry_out),
        Ok((false, _, _)) => Err(err),
        Err(e) if e.kind == ErrorKind::Cancelled => Err(e),
        Err(_) => Err(err),
    }
}

/// Like [`run_streamed`] but returns `(success, output, status text)` instead of failing on a non-zero exit.
pub fn run_collect(mut cmd: Command, cancel: &CancellationToken, emit: Emit) -> IdeResult<(bool, String, String)> {
    emit(InstallEvent::Line { text: format!("$ {}", describe(&cmd)) });
    ide_core::process::prepare_tool(&mut cmd, Some(cancel));
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    own_group(&mut cmd).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| IdeError::unavailable(format!("cannot run {}: {e}", describe(&cmd))))?;
    let (tx, rx) = mpsc::channel::<String>();
    let pipes: [Option<Box<dyn Read + Send>>; 2] = [
        child.stdout.take().map(|p| Box::new(p) as Box<dyn Read + Send>),
        child.stderr.take().map(|p| Box::new(p) as Box<dyn Read + Send>),
    ];
    for pipe in pipes.into_iter().flatten() {
        let tx = tx.clone();
        std::thread::spawn(move || {
            for line in BufReader::new(pipe).split(b'\n') {
                let Ok(line) = line else { break };
                let line = decode_tool_output(&line).trim_end_matches('\r').to_owned();
                if tx.send(line).is_err() {
                    break;
                }
            }
        });
    }
    drop(tx);
    let mut output = String::new();
    let mut exited: Option<(std::process::ExitStatus, Instant)> = None;
    let status = loop {
        if cancel.is_cancelled() {
            kill_tree(&mut child);
            return Err(IdeError::cancelled());
        }
        if exited.is_none()
            && let Some(status) = child.try_wait()?
        {
            exited = Some((status, Instant::now()));
        }
        if exited.as_ref().is_some_and(|(_, at)| at.elapsed() >= OUTPUT_AFTER_EXIT) {
            while let Ok(line) = rx.try_recv() {
                take_collect_line(&line, emit, &mut output);
            }
            break exited.expect("drain deadline only after exit").0;
        }
        let wait = match &exited {
            Some((_, at)) => Duration::from_millis(100).min(OUTPUT_AFTER_EXIT.saturating_sub(at.elapsed())),
            None => Duration::from_millis(100),
        };
        match rx.recv_timeout(wait) {
            Ok(line) => take_collect_line(&line, emit, &mut output),
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => match exited {
                Some((status, _)) => break status,
                None => match child.try_wait()? {
                    Some(s) => break s,
                    None => std::thread::sleep(Duration::from_millis(50)),
                },
            },
        }
    };
    Ok((status.success(), output, status.to_string()))
}

/// How long output may keep arriving after the child exits before a run stops reading it.
/// Absolute: a descendant that keeps writing must not hold the call open.
const OUTPUT_AFTER_EXIT: Duration = Duration::from_secs(1);

fn take_collect_line(line: &str, emit: Emit, output: &mut String) {
    let line = strip_ansi(line);
    if !line.trim().is_empty() {
        emit(InstallEvent::Line { text: line.clone() });
    }
    output.push_str(&line);
    output.push('\n');
}

type SharedPipe = (Arc<Mutex<Vec<u8>>>, mpsc::Receiver<()>);

fn read_shared(mut pipe: impl Read + Send + 'static) -> SharedPipe {
    let buf = Arc::new(Mutex::new(Vec::new()));
    let out = buf.clone();
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut tmp = [0u8; 8192];
        loop {
            match pipe.read(&mut tmp) {
                Ok(0) | Err(_) => break,
                Ok(n) => out.lock().unwrap_or_else(|e| e.into_inner()).extend_from_slice(&tmp[..n]),
            }
        }
        let _ = tx.send(());
    });
    (buf, rx)
}

fn collect_shared(buf: &Arc<Mutex<Vec<u8>>>, done: &mpsc::Receiver<()>, deadline: Instant) -> String {
    let left = deadline.saturating_duration_since(Instant::now());
    if left.is_zero() {
        let _ = done.try_recv();
    } else {
        let _ = done.recv_timeout(left);
    }
    let bytes = buf.lock().unwrap_or_else(|e| e.into_inner()).clone();
    decode_tool_output(&bytes)
}

/// Runs `cmd` to completion within `timeout`; returns (success, stdout + stderr).
pub fn run_quiet(mut cmd: Command, timeout: Duration) -> Option<(bool, String)> {
    ide_core::process::prepare_tool(&mut cmd, None);
    own_group(&mut cmd).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd.spawn().ok()?;
    let stdout = child.stdout.take()?;
    let stderr = child.stderr.take()?;
    let (out_buf, out_done) = read_shared(stdout);
    let (err_buf, err_done) = read_shared(stderr);
    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(s)) => break s,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(15)),
            _ => {
                kill_tree(&mut child);
                return None;
            }
        }
    };
    let drain_until = Instant::now() + OUTPUT_AFTER_EXIT;
    let mut text = collect_shared(&out_buf, &out_done, drain_until);
    text.push_str(&collect_shared(&err_buf, &err_done, drain_until));
    Some((status.success(), text))
}

fn strip_ansi(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            if chars.peek() == Some(&'[') {
                chars.next();
                for c in chars.by_ref() {
                    if c.is_ascii_alphabetic() {
                        break;
                    }
                }
            }
        } else if c == '\r' {
            out.clear();
        } else {
            out.push(c);
        }
    }
    out
}

const MAX_GITHUB_TOKEN: usize = 4096;

fn valid_github_token(value: String) -> Option<String> {
    let value = value.trim();
    (!value.is_empty() && value.len() <= MAX_GITHUB_TOKEN && value.bytes().all(|b| b.is_ascii_graphic()))
        .then(|| value.to_owned())
}

fn environment_github_token(read: impl Fn(&str) -> Option<String>) -> Option<String> {
    ["GITHUB_TOKEN", "GH_TOKEN"].into_iter().find_map(|key| read(key).and_then(valid_github_token))
}

/// Ask gh for the active github.com account on each request, so switching or
/// logging out takes effect without persisting a second copy of the credential.
fn read_gh_token(gh: &Path, cancel: &CancellationToken, timeout: Duration) -> IdeResult<Option<String>> {
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    let mut cmd = Command::new(gh);
    own_group(ide_core::process::prepare(&mut cmd));
    cmd.args(["auth", "token", "--hostname", "github.com"])
        .env("GH_PROMPT_DISABLED", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let Ok(mut child) = cmd.spawn() else { return Ok(None) };
    let stdout = child.stdout.take().expect("piped");
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = stdout.take((MAX_GITHUB_TOKEN + 2) as u64).read_to_end(&mut bytes);
        let _ = tx.send(bytes);
    });
    let started = Instant::now();
    let mut status = None;
    let mut output = None;
    let bytes = loop {
        if cancel.is_cancelled() || started.elapsed() >= timeout {
            kill_tree(&mut child);
            return if cancel.is_cancelled() { Err(IdeError::cancelled()) } else { Ok(None) };
        }
        if status.is_none() {
            match child.try_wait() {
                Ok(value) => status = value,
                Err(_) => {
                    kill_tree(&mut child);
                    return Ok(None);
                }
            }
        }
        if let Some(status) = status {
            if !status.success() {
                kill_tree(&mut child);
                return Ok(None);
            }
            if let Some(bytes) = output.take() {
                break bytes;
            }
        }
        match rx.recv_timeout(Duration::from_millis(15)) {
            Ok(bytes) => output = Some(bytes),
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => std::thread::sleep(Duration::from_millis(15)),
        }
    };
    if bytes.len() > MAX_GITHUB_TOKEN + 1 {
        return Ok(None);
    }
    Ok(String::from_utf8(bytes).ok().and_then(valid_github_token))
}

fn send_auth(child: &mut Child, token: Option<&str>) -> IdeResult<()> {
    if let Some(token) = token {
        let result = child
            .stdin
            .take()
            .expect("authenticated request has piped stdin")
            .write_all(format!("Authorization: Bearer {token}\n").as_bytes());
        if let Err(error) = result {
            kill_tree(child);
            return Err(IdeError::unavailable(format!("cannot pass download credentials to curl: {error}")));
        }
    }
    Ok(())
}

fn redact_auth(message: &str, token: Option<&str>) -> String {
    match token {
        Some(token) => message.replace(token, "[redacted]"),
        None => message.to_owned(),
    }
}

/// Whether `curl` checks certificate revocation with Schannel and takes
/// `--ssl-revoke-best-effort` (7.70+). Schannel fails the whole download with
/// CRYPT_E_REVOCATION_OFFLINE when the CRL/OCSP servers are unreachable (corporate
/// proxies, firewalls); best effort skips only that check, and still rejects
/// certificates that are actually revoked.
fn revoke_best_effort(curl: &Path) -> bool {
    curl_version(curl).is_some_and(|version| curl_takes_revoke_best_effort(&version))
}

/// Whether `curl` still exits non-zero for a failed transfer when given `--retry`. curl 8.14.0
/// and 8.14.1 exit 0 when a transfer fails without being retried (curl/curl#17554, fixed in 8.15.0),
/// which turns a cut-off download or an HTTP error into a success; macOS 27 ships 8.14.1.
fn retry_reports_failures(curl: &Path) -> bool {
    !curl_version(curl).is_some_and(|version| curl_retry_hides_failures(&version))
}

/// Reads `curl --version` for [`retry_reports_failures`].
fn curl_retry_hides_failures(version: &str) -> bool {
    curl_release(version).is_some_and(|(release, _)| release == (8, 14))
}

/// `curl --version`'s output, read once per binary.
fn curl_version(curl: &Path) -> Option<String> {
    static CHECKED: parking_lot::Mutex<Vec<(std::path::PathBuf, Option<String>)>> = parking_lot::Mutex::new(Vec::new());
    if let Some((_, version)) = CHECKED.lock().iter().find(|(path, _)| path == curl) {
        return version.clone();
    }
    let mut cmd = Command::new(curl);
    cmd.arg("--version");
    let version = run_quiet(cmd, Duration::from_secs(5)).and_then(|(success, out)| success.then_some(out));
    CHECKED.lock().push((curl.to_path_buf(), version.clone()));
    version
}

/// Whether the environment names a proxy, which curl then follows on its own.
fn environment_names_proxy() -> bool {
    environment_proxy().is_some()
}

/// The proxy the environment names (`HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`), if any.
fn environment_proxy() -> Option<String> {
    ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY"]
        .iter()
        .flat_map(|name| [name.to_string(), name.to_ascii_lowercase()])
        .find_map(|name| std::env::var(name).ok().filter(|v| !v.is_empty()))
}

/// The proxy curl goes through for `url`, as [`Http`] sets it up: the manual one, else the
/// environment's, else the one `system` reads from the system settings; `None` when direct.
fn curl_proxy(url: &str, system: impl FnOnce() -> Option<String>) -> Option<String> {
    match ide_core::proxy_settings::proxy().route_for_url(url) {
        ide_core::proxy_settings::ProxyRoute::Via(proxy) => Some(proxy),
        ide_core::proxy_settings::ProxyRoute::Direct => None,
        ide_core::proxy_settings::ProxyRoute::System => environment_proxy().or_else(system),
    }
}

/// The proxy the system settings (a macOS PAC script, macOS / Windows proxy settings) give for
/// `url`, which curl doesn't read itself.
fn system_proxy(url: &str) -> Option<String> {
    #[cfg(target_os = "macos")]
    let pac = ide_http::system_route(url);
    #[cfg(not(target_os = "macos"))]
    let pac = None;
    system_proxy_args(url, pac, &hyper_util::client::proxy::matcher::Matcher::from_system()).into_iter().nth(1)
}

/// `proxy` for a message: without credentials or a trailing `/`.
fn shown_proxy(proxy: &str) -> String {
    let proxy = proxy.trim_end_matches('/');
    match proxy.rsplit_once('@') {
        Some((before, host)) => match before.split_once("://") {
            Some((scheme, _)) => format!("{scheme}://{host}"),
            None => host.to_owned(),
        },
        None => proxy.to_owned(),
    }
}

/// `--proxy` for `url` from the system proxy `matcher` reads (macOS and Windows settings),
/// which the IDE's HTTP client follows in Auto mode but curl doesn't read: without it a proxy
/// app's system proxy reaches every request but the tool downloads. A macOS PAC `pac` route
/// comes first, as in the HTTP client.
fn system_proxy_args(
    url: &str,
    pac: Option<ide_core::proxy_settings::ProxyRoute>,
    matcher: &hyper_util::client::proxy::matcher::Matcher,
) -> Vec<String> {
    match pac {
        Some(ide_core::proxy_settings::ProxyRoute::Via(proxy)) => return vec!["--proxy".into(), proxy],
        Some(_) => return Vec::new(),
        None => {}
    }
    let Ok(uri) = url.parse::<http::Uri>() else { return Vec::new() };
    match matcher.intercept(&uri) {
        Some(proxy) => vec!["--proxy".into(), proxy.uri().to_string()],
        None => Vec::new(),
    }
}

/// Reads `curl --version`: `curl 8.9.1 (Windows) libcurl/8.9.1 Schannel …`.
fn curl_takes_revoke_best_effort(version: &str) -> bool {
    let Some((release, first)) = curl_release(version) else { return false };
    release >= (7, 70) && first.split_whitespace().any(|w| w.eq_ignore_ascii_case("schannel"))
}

/// The major and minor release and the whole first line of `curl --version`.
fn curl_release(version: &str) -> Option<((u32, u32), &str)> {
    let first = version.lines().find(|l| l.starts_with("curl "))?;
    let mut parts = first.split_whitespace().nth(1).unwrap_or("").split('.').map(|n| n.parse::<u32>().ok());
    let (Some(Some(major)), Some(Some(minor))) = (parts.next(), parts.next()) else { return None };
    Some(((major, minor), first))
}

/// curl's own exit 43 ("A libcurl function was given a bad argument") never reaches the
/// server: for an HTTPS URL the transfer dies inside the tunnel setup — almost always the
/// HTTP proxy in front of it, whose CONNECT reply is not a proper HTTP response
/// (curl/curl#17330), or a curl build that rejects one of the options the IDE passes
/// (TLS revocation, proxy, redirects). Neither is fixable by retrying, so the bare
/// `curl: (43)` is turned into what the user can actually act on. `proxy` is the one curl went
/// through ([`curl_proxy`]), including a system proxy the user may not know is set.
fn explain_curl_bad_argument(message: &str, proxy: Option<&str>) -> String {
    let why = match proxy {
        Some(proxy) => format!(
            "the HTTP proxy {} in front of this download answered its tunnel (CONNECT) request with \
             something that is not a proper HTTP response, so the server was never reached",
            shown_proxy(proxy)
        ),
        None => "this curl build rejected one of the options the IDE passes (TLS revocation, proxy, \
                 redirects) before the server was reached"
            .to_owned(),
    };
    format!(
        "{message} (curl exited 43 before the server answered: {why} — check the proxy in \
         Settings › Appearance & Behavior › System Settings › HTTP Proxy and the system's \
         proxy settings, or try again without a proxy)"
    )
}

/// How [`Http::fetch`] runs curl: `resume` continues the partial file, `write_out` reports the
/// HTTP code (left out for a curl that rejects `--write-out`).
#[derive(Clone, Copy)]
struct Fetch {
    resume: bool,
    write_out: bool,
}

/// curl's "failed writing received data" exit, usually a full disk.
const CURL_WRITE_ERROR: i32 = 23;

/// curl's "a libcurl function was given a bad argument" exit.
const CURL_BAD_ARGUMENT: i32 = 43;

/// Whether a curl run with `--retry 0` failed the way `--retry` would have retried it: a timeout
/// or a host or proxy name that did not resolve (28, 6, 5), or HTTP 408, 429, 500, 502, 503 or 504
/// under `-f` (curl's `retrycheck`; its FTP cases never come up here).
fn curl_would_retry(status: std::process::ExitStatus, stderr: &str) -> bool {
    match status.code() {
        Some(5 | 6 | 28) => true,
        Some(22) => stderr.lines().any(|line| {
            let line = line.trim_end();
            ["408", "429", "500", "502", "503", "504"]
                .iter()
                .any(|code| line.ends_with(&format!("returned error: {code}")))
        }),
        _ => false,
    }
}

/// The pause before the next of the two retries `--retry 2` would make (1 s, then 2 s, as curl
/// waits), or `None` when curl would not retry the failure or both are used up.
/// shortcut: ignores `Retry-After`, which curl honours.
fn next_retry(retried: &mut u32, status: std::process::ExitStatus, stderr: &str) -> Option<Duration> {
    if *retried >= 2 || !curl_would_retry(status, stderr) {
        return None;
    }
    *retried += 1;
    Some(Duration::from_secs(1 << (*retried - 1)))
}

/// Waits `pause`, or until `cancel` fires; the next attempt then reports the cancellation.
fn pause(pause: Duration, cancel: &CancellationToken) {
    let until = Instant::now() + pause;
    while Instant::now() < until && !cancel.is_cancelled() {
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// Whether curl's `-f` message reports an HTTP 404 ("The requested URL returned error: 404").
fn is_http_404(stderr: &str) -> bool {
    stderr.lines().any(|line| line.trim_end().ends_with("returned error: 404"))
}

/// Where a `curl --head --location` run for `url` ended: the last `Location` header, resolved
/// against the URL before it, or `url` when nothing redirected.
fn redirected_url(url: &str, headers: &str) -> String {
    let mut current = url.to_owned();
    for line in headers.lines() {
        let Some((name, value)) = line.split_once(':') else { continue };
        if !name.trim().eq_ignore_ascii_case("location") {
            continue;
        }
        let target = value.trim();
        current = if target.contains("://") {
            target.to_owned()
        } else {
            let (scheme, rest) = current.split_once("://").unwrap_or(("https", current.as_str()));
            let host = rest.split(['/', '?', '#']).next().unwrap_or(rest);
            if let Some(path) = target.strip_prefix("//") {
                format!("{scheme}://{path}")
            } else if target.starts_with('/') {
                format!("{scheme}://{host}{target}")
            } else {
                let path = rest.split(['?', '#']).next().unwrap_or(rest);
                let dir = path.rfind('/').map_or(host, |i| &path[..i]);
                format!("{scheme}://{dir}/{target}")
            }
        };
    }
    current
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Request {
    Get,
    /// Adoptium uses 404 as well as an empty array for absent platform builds.
    GetOrEmptyOn404,
    /// Headers, then the URL redirects ended at.
    Head,
}

/// HTTP via the system `curl` (shipped with macOS, Windows 10+ and every
/// mainstream Linux), so the IDE carries no TLS stack of its own.
pub struct Http {
    curl: std::path::PathBuf,
    gh: Option<std::path::PathBuf>,
    explicit_github_token: Option<String>,
    https_only: bool,
    follow_redirects: bool,
    revoke_best_effort: bool,
    /// Pass `--retry 2`, not `--retry 0` (which also overrides a curlrc `retry`); off for a curl
    /// whose exit status `--retry` breaks ([`retry_reports_failures`]).
    retry: bool,
    accept: Option<&'static str>,
    compressed: bool,
}

impl Http {
    pub fn new(search_path: &std::ffi::OsStr) -> IdeResult<Self> {
        let curl = which::which_in("curl", Some(search_path), ".")
            .map_err(|_| IdeError::unavailable("`curl` is required to download tools"))?;
        let gh = which::which_in("gh", Some(search_path), ".").ok();
        let explicit_github_token = environment_github_token(|key| std::env::var(key).ok());
        let revoke_best_effort = cfg!(windows) && revoke_best_effort(&curl);
        let retry = retry_reports_failures(&curl);
        Ok(Self {
            curl,
            gh,
            explicit_github_token,
            https_only: true,
            follow_redirects: true,
            revoke_best_effort,
            retry,
            accept: None,
            compressed: false,
        })
    }

    /// [`next_retry`] for a curl run with `--retry 0` ([`retry_reports_failures`]); `None` when curl
    /// retries by itself.
    fn retry_pause(&self, retried: &mut u32, status: std::process::ExitStatus, stderr: &str) -> Option<Duration> {
        if self.retry { None } else { next_retry(retried, status, stderr) }
    }

    /// Refuses every protocol but HTTPS, redirects included (this is the default).
    pub fn https_only(mut self) -> Self {
        self.https_only = true;
        self
    }

    /// Permits non-HTTPS URLs (e.g. loopback development registries or test fixtures).
    pub fn allow_insecure(mut self) -> Self {
        self.https_only = false;
        self
    }

    /// Disables following HTTP redirects so requests only contact the initial host.
    pub fn no_redirects(mut self) -> Self {
        self.follow_redirects = false;
        self
    }

    /// Sends `Accept: <mime>` (e.g. the npm registry's abbreviated metadata).
    pub fn accept(mut self, mime: &'static str) -> Self {
        self.accept = Some(mime);
        self
    }

    /// Asks for a compressed response and decodes it (large JSON documents).
    pub fn compressed(mut self) -> Self {
        self.compressed = true;
        self
    }

    /// Looks up `gh` on `search_path` (e.g. a path that includes IDE-managed tools).
    pub(crate) fn with_gh_from(mut self, search_path: &std::ffi::OsStr) -> Self {
        self.gh = which::which_in("gh", Some(search_path), ".").ok();
        self
    }

    #[cfg(all(test, unix))]
    pub(crate) fn gh_path(&self) -> Option<&Path> {
        self.gh.as_deref()
    }

    /// Skips `GITHUB_TOKEN` / `GH_TOKEN` / `gh auth token` (e.g. retrying a public GitHub endpoint after HTTP 401).
    pub fn without_github_auth(mut self) -> Self {
        self.gh = None;
        self.explicit_github_token = None;
        self
    }

    fn base(&self, url: &str, cancel: &CancellationToken) -> IdeResult<(Command, Option<String>)> {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        if self.https_only && !url.to_ascii_lowercase().starts_with("https://") {
            return Err(IdeError::invalid("download requires an HTTPS URL"));
        }
        let github = url.starts_with("https://api.github.com/");
        let token = if github {
            match &self.explicit_github_token {
                Some(token) => Some(token.clone()),
                None => match &self.gh {
                    Some(gh) => read_gh_token(gh, cancel, Duration::from_secs(5))?,
                    None => None,
                },
            }
        } else {
            None
        };
        let mut cmd = Command::new(&self.curl);
        // A user curlrc must not enable verbose token logging or forwarding
        // Authorization across origins on authenticated API requests.
        if token.is_some() {
            cmd.arg("-q");
        }
        own_group(ide_core::process::prepare(&mut cmd));
        cmd.args([
            if self.follow_redirects { "-fsSL" } else { "-fsS" },
            "--retry",
            if self.retry { "2" } else { "0" },
            "--connect-timeout",
            "20",
            "-A",
            "openidea",
        ]);
        if !self.follow_redirects {
            // Overrides `location` if set in a user's curlrc while keeping proxy/TLS settings.
            cmd.args(["--max-redirs", "0"]);
        }
        // A connection that stops delivering (a stalled proxy or mirror) fails and is retried
        // instead of leaving the request waiting forever.
        cmd.args(["--speed-limit", "1", "--speed-time", "30"]);
        // System Settings › HTTP Proxy (a manual proxy comes in through `prepare`'s environment).
        let proxy = ide_core::proxy_settings::proxy();
        cmd.args(proxy.curl_args(url));
        // macOS PAC, which the matcher doesn't read; a script still loading answers with the matcher's route.
        if proxy.route_for_url(url) == ide_core::proxy_settings::ProxyRoute::System
            && !environment_names_proxy()
            && let Some(system) = system_proxy(url)
        {
            cmd.arg("--proxy").arg(system);
        }
        if self.https_only {
            cmd.args(["--proto", "=https", "--proto-redir", "=https"]);
        }
        if self.revoke_best_effort {
            cmd.arg("--ssl-revoke-best-effort");
        }
        if let Some(mime) = self.accept {
            cmd.arg("--header").arg(format!("Accept: {mime}"));
        }
        if self.compressed {
            cmd.arg("--compressed");
        }
        cmd.stdin(Stdio::null());
        if token.is_some() {
            // Keep credentials out of process arguments, inherited environment,
            // and files. curl strips Authorization on cross-origin redirects.
            cmd.args(["--header", "@-", "--proto-redir", "=https"]);
            cmd.env_remove("GH_TOKEN").env_remove("GITHUB_TOKEN").stdin(Stdio::piped());
        }
        Ok((cmd, token))
    }

    /// GETs `url` as text.
    pub fn get_text(&self, url: &str, cancel: &CancellationToken) -> IdeResult<String> {
        self.get_text_limited(url, None, cancel)
    }

    /// Where `url` ends up after redirects (a HEAD request).
    pub fn effective_url(&self, url: &str, cancel: &CancellationToken) -> IdeResult<String> {
        let out = self.get_text_response(url, None, Request::Head, cancel)?;
        Ok(out.trim_end().rsplit('\n').next().unwrap_or_default().trim().to_owned())
    }

    /// GETs `url` as text, failing when the response is larger than `max_bytes`.
    pub fn get_text_limited(&self, url: &str, max_bytes: Option<u64>, cancel: &CancellationToken) -> IdeResult<String> {
        self.get_text_response(url, max_bytes, Request::Get, cancel)
    }

    /// Adoptium uses 404 as well as an empty array for absent platform builds.
    pub fn get_text_or_empty_on_404(&self, url: &str, cancel: &CancellationToken) -> IdeResult<String> {
        self.get_text_response(url, None, Request::GetOrEmptyOn404, cancel)
    }

    /// [`Self::get_text_or_empty_on_404`], failing when the response is larger than `max_bytes`.
    pub fn get_text_limited_or_empty_on_404(
        &self,
        url: &str,
        max_bytes: u64,
        cancel: &CancellationToken,
    ) -> IdeResult<String> {
        self.get_text_response(url, Some(max_bytes), Request::GetOrEmptyOn404, cancel)
    }

    fn get_text_response(
        &self,
        url: &str,
        max_bytes: Option<u64>,
        request: Request,
        cancel: &CancellationToken,
    ) -> IdeResult<String> {
        let mut write_out = request != Request::Get;
        let mut retried = 0;
        let (status, mut body, token, err) = loop {
            let attempt = self.get_text_attempt(url, max_bytes, request, write_out, cancel)?;
            if write_out && attempt.0.code() == Some(CURL_BAD_ARGUMENT) {
                // curl 8.8.0 rejects `--write-out` on HTTPS transfers (curl/curl#13845): ask again
                // without it and read the same answer from the response and curl's message.
                write_out = false;
                continue;
            }
            if let Some(wait) = self.retry_pause(&mut retried, attempt.0, &attempt.3) {
                pause(wait, cancel);
                continue;
            }
            break attempt;
        };
        match request {
            Request::GetOrEmptyOn404 if write_out => {
                if let Some(split) = body.iter().rposition(|b| *b == b'\n') {
                    if &body[split + 1..] == b"404" {
                        return Ok("[]".into());
                    }
                    body.truncate(split);
                }
            }
            Request::GetOrEmptyOn404 if !status.success() && is_http_404(&err) => return Ok("[]".into()),
            Request::Head if !write_out && status.success() => {
                let effective = redirected_url(url, &String::from_utf8_lossy(&body));
                body.extend_from_slice(format!("\n{effective}").as_bytes());
            }
            _ => {}
        }
        if let Some(max) = max_bytes
            && body.len() as u64 > max
        {
            return Err(IdeError::new(ErrorKind::Io, format!("{url}: response is larger than {max} bytes")));
        }
        if !status.success() {
            let message = format!("GET {url} failed: {}", redact_auth(err.trim(), token.as_deref()));
            return Err(IdeError::new(
                ErrorKind::Io,
                if status.code() == Some(CURL_BAD_ARGUMENT) {
                    explain_curl_bad_argument(&message, curl_proxy(url, || system_proxy(url)).as_deref())
                } else {
                    message
                },
            ));
        }
        String::from_utf8(body).map_err(|_| IdeError::new(ErrorKind::Protocol, format!("{url}: response is not UTF-8")))
    }

    /// One curl run for [`Self::get_text_response`]: exit status, body (cut past `max_bytes`), token
    /// and stderr. `write_out` appends what the request needs after the body (HTTP code, final URL).
    fn get_text_attempt(
        &self,
        url: &str,
        max_bytes: Option<u64>,
        request: Request,
        write_out: bool,
        cancel: &CancellationToken,
    ) -> IdeResult<(std::process::ExitStatus, Vec<u8>, Option<String>, String)> {
        let (mut cmd, token) = self.base(url, cancel)?;
        match request {
            Request::Get => {}
            Request::GetOrEmptyOn404 => {
                if write_out {
                    cmd.args(["--write-out", "\n%{http_code}"]);
                }
            }
            Request::Head => {
                cmd.arg("--head");
                if write_out {
                    cmd.args(["--write-out", "\n%{url_effective}"]);
                }
            }
        }
        if let Some(max) = max_bytes {
            cmd.arg("--max-filesize").arg(max.to_string());
        }
        cmd.arg("--").arg(url).stdout(Stdio::piped()).stderr(Stdio::piped());
        let mut child = cmd.spawn().map_err(|e| IdeError::unavailable(format!("cannot run curl: {e}")))?;
        send_auth(&mut child, token.as_deref())?;
        let stdout = child.stdout.take().expect("piped");
        let mut stderr = child.stderr.take().expect("piped");
        // Past the limit the pipe closes, which stops curl.
        let limit = max_bytes.map_or(u64::MAX, |m| m + 1);
        let out_t = std::thread::spawn(move || {
            let mut s = Vec::new();
            let _ = stdout.take(limit).read_to_end(&mut s);
            s
        });
        let status = loop {
            if cancel.is_cancelled() {
                kill_tree(&mut child);
                return Err(IdeError::cancelled());
            }
            match child.try_wait()? {
                Some(s) => break s,
                None => std::thread::sleep(Duration::from_millis(30)),
            }
        };
        let body = out_t.join().unwrap_or_default();
        let mut err = Vec::new();
        if !status.success() {
            let _ = stderr.read_to_end(&mut err);
        }
        Ok((status, body, token, decode_tool_output(&err)))
    }

    /// Downloads `url` to `dest`, reporting progress against `size` when known.
    /// A `.url` sidecar ties partial bytes to their source. Matching partials
    /// resume with `-C -`; untracked files or a changed URL start from zero.
    /// Rejected ranges (curl exit 33 or HTTP 416) also restart from zero.
    pub fn download(
        &self,
        url: &str,
        dest: &Path,
        size: Option<u64>,
        cancel: &CancellationToken,
        emit: Emit,
    ) -> IdeResult<()> {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let url_path = url_sidecar(dest);
        if !std::fs::read_to_string(&url_path).is_ok_and(|previous| previous == url) {
            match std::fs::remove_file(dest) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(e.into()),
            }
        }
        std::fs::write(&url_path, url)?;
        let mut had_partial = std::fs::metadata(dest).map(|m| m.len()).unwrap_or(0) > 0;
        let mut resume = true;
        let mut write_out = true;
        let mut retried = 0;
        loop {
            let attempt = self.fetch(url, dest, size, cancel, emit, Fetch { resume, write_out });
            if cancel.is_cancelled() {
                let _ = std::fs::remove_file(&url_path);
            }
            let (status, http_code, stderr, token) = attempt?;
            if write_out && status.code() == Some(CURL_BAD_ARGUMENT) {
                // curl 8.8.0 rejects `--write-out` on HTTPS transfers (curl/curl#13845); `-f` still
                // turns HTTP errors into a failed exit.
                write_out = false;
                continue;
            }
            if let Some(wait) = next_retry(&mut retried, status, &stderr) {
                pause(wait, cancel);
                had_partial = std::fs::metadata(dest).map(|m| m.len()).unwrap_or(0) > 0;
                continue;
            }
            // Some curl versions return success for 416 even for oversized partials.
            if resume && had_partial && (status.code() == Some(33) || http_code == 416) {
                resume = false;
                std::fs::remove_file(dest)?;
                continue;
            }
            if status.success() && http_code != 416 {
                break;
            }
            if status.code() == Some(CURL_WRITE_ERROR) {
                // Bytes to continue from are not worth keeping the disk full.
                let _ = std::fs::remove_file(dest);
            }
            let message = format!("download of {url} failed: {}", redact_auth(stderr.trim(), token.as_deref()));
            return Err(IdeError::new(
                ErrorKind::Io,
                if status.code() == Some(CURL_BAD_ARGUMENT) {
                    explain_curl_bad_argument(&message, curl_proxy(url, || system_proxy(url)).as_deref())
                } else {
                    message
                },
            ));
        }
        std::fs::remove_file(url_path)?;
        let bytes = std::fs::metadata(dest).map(|m| m.len()).unwrap_or(0);
        emit(progress_event(bytes, size.or(Some(bytes))));
        Ok(())
    }

    /// One curl download attempt: with `resume` it continues `dest`'s bytes,
    /// without it starts over. Returns curl's exit status, HTTP code, stderr,
    /// and auth token for redacting failures; spawn and cancellation failures
    /// are errors.
    fn fetch(
        &self,
        url: &str,
        dest: &Path,
        size: Option<u64>,
        cancel: &CancellationToken,
        emit: Emit,
        Fetch { resume, write_out }: Fetch,
    ) -> IdeResult<(std::process::ExitStatus, u16, String, Option<String>)> {
        let (mut cmd, token) = self.base(url, cancel)?;
        if resume {
            cmd.args(["-C", "-"]);
        }
        if write_out {
            cmd.args(["--write-out", "%{http_code}"]);
        }
        // `download` retries: curl's own retry first throws away what the attempt received.
        cmd.args(["--retry", "0"]);
        cmd.arg("-o").arg(dest).arg("--").arg(url);
        cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
        let mut child = cmd.spawn().map_err(|e| IdeError::unavailable(format!("cannot run curl: {e}")))?;
        send_auth(&mut child, token.as_deref())?;
        let mut stderr = child.stderr.take().expect("piped");
        let err_t = std::thread::spawn(move || {
            let mut s = Vec::new();
            let _ = stderr.read_to_end(&mut s);
            decode_tool_output(&s)
        });
        let mut last = Instant::now();
        let mut last_bytes = 0;
        let status = loop {
            if cancel.is_cancelled() {
                kill_tree(&mut child);
                let _ = std::fs::remove_file(dest);
                return Err(IdeError::cancelled());
            }
            if let Some(s) = child.try_wait()? {
                break s;
            }
            std::thread::sleep(Duration::from_millis(50));
            if last.elapsed() >= Duration::from_millis(250) {
                last = Instant::now();
                let bytes = std::fs::metadata(dest).map(|m| m.len()).unwrap_or(0);
                if bytes != last_bytes {
                    last_bytes = bytes;
                    emit(progress_event(bytes, size));
                }
            }
        };
        let mut http_code = String::new();
        child.stdout.take().expect("piped").read_to_string(&mut http_code)?;
        Ok((status, http_code.trim().parse().unwrap_or(0), err_t.join().unwrap_or_default(), token))
    }
}

/// The file next to a partial `dest` that names the URL its bytes came from.
pub(crate) fn url_sidecar(dest: &Path) -> std::path::PathBuf {
    let mut path = dest.as_os_str().to_owned();
    path.push(".url");
    path.into()
}

pub fn progress_event(bytes: u64, size: Option<u64>) -> InstallEvent {
    let mb = |b: u64| b as f64 / 1_048_576.0;
    match size.filter(|s| *s > 0) {
        Some(total) => InstallEvent::Progress {
            fraction: Some((bytes as f64 / total as f64).min(1.0)),
            message: format!("Downloaded {:.1} of {:.1} MB", mb(bytes), mb(total)),
        },
        None => InstallEvent::Progress { fraction: None, message: format!("Downloaded {:.1} MB", mb(bytes)) },
    }
}

/// Runs a formatter with separate pipes so diagnostics can never become document text.
pub(crate) fn run_input(
    cmd: &mut Command,
    input: &str,
    timeout: Duration,
    cancel: &CancellationToken,
) -> IdeResult<String> {
    let run = collect_input(cmd, input, timeout, cancel)?;
    if !run.status.success() {
        let diagnostics = decode_console_tool_output(&run.stderr);
        return Err(IdeError::invalid(if diagnostics.trim().is_empty() {
            format!("Formatter exited with {}", run.status)
        } else {
            diagnostics
        }));
    }
    run.written?;
    String::from_utf8(run.stdout).map_err(|e| IdeError::invalid(e.to_string()))
}

/// What a [`collect_input`] run left: its exit status, its output, and whether all the input
/// reached it (a tool that fails may exit before reading it).
pub(crate) struct InputRun {
    pub status: std::process::ExitStatus,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub written: std::io::Result<()>,
}

/// Runs `cmd` with `input` on stdin to its end within `timeout`, whatever its exit status.
pub(crate) fn collect_input(
    cmd: &mut Command,
    input: &str,
    timeout: Duration,
    cancel: &CancellationToken,
) -> IdeResult<InputRun> {
    use std::io::Write;
    ide_core::process::prepare_tool(cmd, Some(cancel));
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    let mut child = own_group(cmd).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn()?;
    let mut stdin = child.stdin.take().unwrap();
    let input = input.to_owned();
    // All pipes drain concurrently, including stdin: large documents cannot deadlock or bypass the timeout.
    enum Pipe {
        Written(std::io::Result<()>),
        Read(bool, std::io::Result<Vec<u8>>),
    }
    let (tx, rx) = mpsc::channel();
    let writer = tx.clone();
    std::thread::spawn(move || {
        let _ = writer.send(Pipe::Written(stdin.write_all(input.as_bytes())));
    });
    for (is_stderr, mut pipe) in [
        (false, Box::new(child.stdout.take().unwrap()) as Box<dyn Read + Send>),
        (true, Box::new(child.stderr.take().unwrap()) as Box<dyn Read + Send>),
    ] {
        let tx = tx.clone();
        std::thread::spawn(move || {
            let mut bytes = Vec::new();
            let _ = tx.send(Pipe::Read(is_stderr, pipe.read_to_end(&mut bytes).map(|_| bytes)));
        });
    }
    drop(tx);
    let started = Instant::now();
    let (mut status, mut output, mut errors, mut written) = (None, None, None, None);
    let result = loop {
        if cancel.is_cancelled() {
            break Err(IdeError::cancelled());
        }
        if started.elapsed() >= timeout {
            break Err(IdeError::new(ErrorKind::TimedOut, "Formatting timed out"));
        }
        if status.is_none() {
            match child.try_wait() {
                Ok(s) => status = s,
                Err(e) => break Err(e.into()),
            }
        }
        if status.is_some() && output.is_some() && errors.is_some() && written.is_some() {
            break Ok(());
        }
        match rx.recv_timeout(Duration::from_millis(10)) {
            Ok(Pipe::Written(result)) => written = Some(result),
            Ok(Pipe::Read(true, result)) => errors = Some(result),
            Ok(Pipe::Read(false, result)) => output = Some(result),
            Err(mpsc::RecvTimeoutError::Disconnected) if output.is_some() && errors.is_some() && written.is_some() => {
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => break Err(IdeError::internal("formatter pipe reader failed")),
            Err(mpsc::RecvTimeoutError::Timeout) => {}
        }
    };
    if result.is_err() {
        kill_tree(&mut child);
    }
    result?;
    let stdout = output.unwrap()?;
    let stderr = errors.unwrap()?;
    Ok(InputRun { status: status.unwrap(), stdout, stderr, written: written.unwrap() })
}

#[cfg(test)]
mod download_tests;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn npm_view_version_skips_npm_warnings() {
        let out = "0.3.0\nnpm warn Unknown user config \"safe-delete\". This will stop working in the next major version of npm.\n";
        assert_eq!(npm_view_version(out).as_deref(), Some("0.3.0"));
        assert_eq!(npm_view_version("npm warn config\n1.96.0\n").as_deref(), Some("1.96.0"));
        assert_eq!(npm_view_version("npm warn only a warning\n"), None);
    }

    #[test]
    fn curl_gets_the_system_proxy_it_cannot_read() {
        use hyper_util::client::proxy::matcher::Matcher;
        let system = Matcher::builder().http("127.0.0.1:7890").https("127.0.0.1:7890").no("internal.test").build();
        assert_eq!(
            system_proxy_args("https://github.com/o/r/releases/download/v1/x.zip", None, &system),
            ["--proxy", "http://127.0.0.1:7890/"]
        );
        assert!(system_proxy_args("https://internal.test/x.zip", None, &system).is_empty());
        assert!(system_proxy_args("https://github.com/x", None, &Matcher::builder().build()).is_empty());
    }

    #[test]
    fn curl_follows_the_pac_route_over_the_manual_proxy() {
        use hyper_util::client::proxy::matcher::Matcher;
        use ide_core::proxy_settings::ProxyRoute;
        let system = Matcher::builder().http("127.0.0.1:7890").https("127.0.0.1:7890").build();
        let url = "https://github.com/o/r/releases/download/v1/x.zip";
        assert_eq!(
            system_proxy_args(url, Some(ProxyRoute::Via("http://127.0.0.1:3128".into())), &system),
            ["--proxy", "http://127.0.0.1:3128"]
        );
        // The PAC route already applied the manual proxy fallback and NO_PROXY.
        assert!(system_proxy_args(url, Some(ProxyRoute::Direct), &system).is_empty());
    }

    #[test]
    fn ansi_and_carriage_returns_are_cleaned() {
        assert_eq!(strip_ansi("\u{1b}[32mok\u{1b}[0m"), "ok");
        assert_eq!(strip_ansi("10%\r50%\r100%"), "100%");
    }

    #[test]
    fn progress_fraction() {
        match progress_event(512 * 1024, Some(1024 * 1024)) {
            InstallEvent::Progress { fraction: Some(f), message } => {
                assert!((f - 0.5).abs() < 1e-9);
                assert_eq!(message, "Downloaded 0.5 of 1.0 MB");
            }
            e => panic!("unexpected {e:?}"),
        }
        assert!(matches!(progress_event(10, None), InstallEvent::Progress { fraction: None, .. }));
    }

    #[cfg(unix)]
    #[test]
    fn streams_lines_and_reports_failure() {
        let lines = std::sync::Mutex::new(Vec::new());
        let emit = |e: InstallEvent| {
            if let InstallEvent::Line { text } = e {
                lines.lock().unwrap().push(text);
            }
        };
        let mut cmd = Command::new("sh");
        cmd.args(["-c", "echo one; echo two >&2; exit 3"]);
        let err = run_streamed(cmd, &CancellationToken::new(), &emit).unwrap_err();
        assert!(err.message.contains("failed"), "{}", err.message);
        let lines = lines.into_inner().unwrap();
        assert!(lines.contains(&"one".to_string()) && lines.contains(&"two".to_string()), "{lines:?}");
    }

    #[test]
    fn a_curl_43_names_the_proxy_it_died_in() {
        use ide_core::proxy_settings::{ProxyMode, ProxySettings};
        let url =
            "https://github.com/microsoft/vscode-js-debug/releases/download/v1.140.1/js-debug-dap-v1.140.1.tar.gz";
        let message = format!("download of {url} failed: curl: (43) A libcurl function was given a bad argument");
        // A manual proxy is in front of the download: the CONNECT reply was not HTTP, the server was never reached.
        ide_core::proxy_settings::set_proxy(ProxySettings {
            mode: ProxyMode::Manual,
            host: "proxy.example".into(),
            port: 3128,
            ..Default::default()
        });
        let explained = explain_curl_bad_argument(&message, curl_proxy(url, || None).as_deref());
        assert!(explained.contains("curl exited 43"), "{explained}");
        assert!(
            explained.contains("proxy proxy.example:3128 in front")
                || explained.contains("://proxy.example:3128 in front"),
            "{explained}"
        );
        assert!(explained.contains("CONNECT"), "{explained}");
        assert!(explained.contains("HTTP Proxy"), "{explained}");
        // Without a proxy, a 43 is this curl build refusing one of the IDE's options.
        ide_core::proxy_settings::set_proxy(ProxySettings { mode: ProxyMode::None, ..Default::default() });
        let explained =
            explain_curl_bad_argument(&message, curl_proxy(url, || Some("http://10.0.0.1:1/".into())).as_deref());
        assert!(explained.contains("rejected one of the options"), "{explained}");
        // Following the system settings, a proxy from them (the Windows registry, macOS settings)
        // is named, since curl went through it although it doesn't read those settings itself (#9170).
        ide_core::proxy_settings::set_proxy(ProxySettings::default());
        let explained =
            explain_curl_bad_argument(&message, curl_proxy(url, || Some("http://127.0.0.1:7890/".into())).as_deref());
        assert!(explained.contains("the HTTP proxy http://127.0.0.1:7890 in front"), "{explained}");
    }

    #[test]
    fn proxies_are_shown_without_credentials() {
        assert_eq!(shown_proxy("http://user:secret@proxy.example:3128/"), "http://proxy.example:3128");
        assert_eq!(shown_proxy("user:pw@10.0.0.1:8080"), "10.0.0.1:8080");
        assert_eq!(shown_proxy("socks5h://127.0.0.1:1080"), "socks5h://127.0.0.1:1080");
    }

    #[test]
    fn revoke_best_effort_needs_schannel_curl_7_70() {
        let schannel = "curl 8.9.1 (Windows) libcurl/8.9.1 Schannel zlib/1.3 WinIDN\nRelease-Date: 2024-07-31\n";
        assert!(curl_takes_revoke_best_effort(schannel));
        assert!(curl_takes_revoke_best_effort("curl 7.70.0 (x86_64-pc-win32) libcurl/7.70.0 Schannel\n"));
        // Windows 10 1803 shipped 7.55, which rejects the unknown option.
        assert!(!curl_takes_revoke_best_effort("curl 7.55.1 (Windows) libcurl/7.55.1 WinSSL\n"));
        // OpenSSL never checks revocation this way; Schannel in parentheses is not the active backend.
        assert!(!curl_takes_revoke_best_effort(
            "curl 8.10.1 (x86_64-w64-mingw32) libcurl/8.10.1 OpenSSL/3.2.3 (Schannel)\n"
        ));
        assert!(!curl_takes_revoke_best_effort("WARNING: this libcurl is Debug-enabled\n"));
        assert!(curl_takes_revoke_best_effort(&format!("WARNING: this libcurl is Debug-enabled\n\n{schannel}")));
    }

    #[test]
    fn only_curl_8_14_loses_its_exit_status_to_retry() {
        assert!(curl_retry_hides_failures("curl 8.14.1 (x86_64-apple-darwin26.0) libcurl/8.14.1 LibreSSL/3.3.6\n"));
        assert!(curl_retry_hides_failures("WARNING: this libcurl is Debug-enabled\n\ncurl 8.14.0 (Linux)\n"));
        for version in ["curl 8.13.0 (Linux)\n", "curl 8.15.0 (Linux)\n", "curl 7.88.1 (Linux)\n", "not curl\n"] {
            assert!(!curl_retry_hides_failures(version), "{version}");
        }
    }

    #[test]
    fn redirected_url_follows_absolute_and_relative_locations() {
        assert_eq!(redirected_url("https://a.test/x", "HTTP/2 200\r\n"), "https://a.test/x");
        assert_eq!(redirected_url("https://a.test/x/y", "Location: z\r\n"), "https://a.test/x/z");
        assert_eq!(redirected_url("https://a.test/x", "Location: //b.test/q\r\n"), "https://b.test/q");
        assert_eq!(redirected_url("https://a.test/x?q=1", "location: /p\r\n"), "https://a.test/p");
    }

    #[cfg(unix)]
    #[test]
    fn absent_build_is_empty_but_http_failures_are_not() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let curl = tmp.path().join("curl");
        let http = Http {
            curl: curl.clone(),
            gh: None,
            explicit_github_token: None,
            https_only: false,
            follow_redirects: true,
            revoke_best_effort: false,
            retry: true,
            accept: None,
            compressed: false,
        };
        for (code, exit, expected) in [(404, 22, Some("[]")), (200, 0, Some("payload")), (403, 22, None), (0, 7, None)]
        {
            std::fs::write(&curl, format!("#!/bin/sh\nprintf 'payload\\n{code:03}'\nexit {exit}\n")).unwrap();
            std::fs::set_permissions(&curl, std::fs::Permissions::from_mode(0o755)).unwrap();
            let result = http.get_text_or_empty_on_404("https://example.test/build", &CancellationToken::new());
            match expected {
                Some(body) => assert_eq!(result.unwrap(), body),
                None => assert!(result.is_err()),
            }
        }
    }

    /// A stand-in for curl 8.14.1: after a failure it exits 0 unless given `--retry 0` (curl/curl#17554).
    /// `fail` runs before each request; an HTTP code it prints fails the request with it under `-f`.
    /// It writes `payload` to `-o`'s file (printing the HTTP code, as `download`'s `--write-out`) or stdout.
    #[cfg(unix)]
    fn curl_8_14(dir: &Path, fail: &str) -> Http {
        use std::os::unix::fs::PermissionsExt;
        let curl = dir.join("curl");
        let script = format!(
            "#!/bin/sh\n[ \"$1\" = --version ] && {{ echo 'curl 8.14.1 (test) libcurl/8.14.1'; exit 0; }}\n\
             out=''; retry=''; for a in \"$@\"; do [ \"$prev\" = -o ] && out=$a; [ \"$prev\" = --retry ] && retry=$a; prev=$a; done\n\
             code=$({fail})\nif [ -n \"$code\" ]; then\n  echo \"curl: (22) The requested URL returned error: $code\" >&2\n\
             [ \"$retry\" = 0 ] && exit 22\n  exit 0\nfi\n\
             if [ -n \"$out\" ]; then printf payload > \"$out\"; printf 200; else printf payload; fi\n"
        );
        std::fs::write(&curl, script).unwrap();
        std::fs::set_permissions(&curl, std::fs::Permissions::from_mode(0o755)).unwrap();
        Http::new(dir.as_os_str()).unwrap()
    }

    #[cfg(unix)]
    #[test]
    fn a_failed_request_fails_on_curl_8_14() {
        let tmp = tempfile::tempdir().unwrap();
        let http = curl_8_14(tmp.path(), "echo 404");
        assert!(http.get_text("https://example.test/x", &CancellationToken::new()).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn curl_8_14_still_retries_a_transient_failure() {
        let tmp = tempfile::tempdir().unwrap();
        let count = tmp.path().join("count");
        let count = count.display();
        let http = curl_8_14(tmp.path(), &format!("echo x >> '{count}'; [ $(wc -l < '{count}') -gt 1 ] || echo 503"));
        assert_eq!(http.get_text("https://example.test/x", &CancellationToken::new()).unwrap(), "payload");
        assert_eq!(std::fs::read_to_string(tmp.path().join("count")).unwrap().lines().count(), 2);
    }

    #[cfg(unix)]
    #[test]
    fn curl_8_14_still_retries_a_download() {
        let tmp = tempfile::tempdir().unwrap();
        let count = tmp.path().join("count");
        let count = count.display();
        let http = curl_8_14(tmp.path(), &format!("echo x >> '{count}'; [ $(wc -l < '{count}') -gt 1 ] || echo 503"));
        let dest = tmp.path().join("archive");
        http.download("https://example.test/archive", &dest, None, &CancellationToken::new(), &|_| {}).unwrap();
        assert_eq!(std::fs::read_to_string(&dest).unwrap(), "payload");
        assert_eq!(std::fs::read_to_string(tmp.path().join("count")).unwrap().lines().count(), 2);
    }

    #[cfg(unix)]
    #[test]
    fn cancellation_kills_the_child() {
        let cancel = CancellationToken::new();
        let c2 = cancel.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(150));
            c2.cancel();
        });
        let mut cmd = Command::new("sh");
        cmd.args(["-c", "sleep 10"]);
        let started = Instant::now();
        let err = run_streamed(cmd, &cancel, &|_| {}).unwrap_err();
        assert_eq!(err.kind, ErrorKind::Cancelled);
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    /// `npm` / `go` / `pip` run the real work in children of their own: cancelling
    /// kills those too, not only the process the installer started.
    #[cfg(unix)]
    #[test]
    fn cancellation_kills_what_the_child_started() {
        let dir = tempfile::tempdir().unwrap();
        let pid_file = dir.path().join("pid");
        let cancel = CancellationToken::new();
        let c2 = cancel.clone();
        let watch = pid_file.clone();
        std::thread::spawn(move || {
            while !watch.exists() {
                std::thread::sleep(Duration::from_millis(10));
            }
            std::thread::sleep(Duration::from_millis(50));
            c2.cancel();
        });
        let mut cmd = Command::new("sh");
        cmd.arg("-c").arg(format!("sleep 30 & echo $! > '{}'; wait", pid_file.display()));
        let err = run_streamed(cmd, &cancel, &|_| {}).unwrap_err();
        assert_eq!(err.kind, ErrorKind::Cancelled);
        let pid: i32 = std::fs::read_to_string(&pid_file).unwrap().trim().parse().unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        // SAFETY: signal 0 only checks that the process exists.
        while unsafe { libc::kill(pid, 0) } == 0 {
            assert!(Instant::now() < deadline, "the grandchild {pid} survived the cancel");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    #[cfg(unix)]
    #[test]
    fn quiet_run_times_out() {
        let mut cmd = Command::new("sh");
        cmd.args(["-c", "sleep 5"]);
        assert!(run_quiet(cmd, Duration::from_millis(100)).is_none());
        let mut cmd = Command::new("sh");
        cmd.args(["-c", "echo v1.2.3"]);
        assert_eq!(run_quiet(cmd, Duration::from_secs(5)), Some((true, "v1.2.3\n".into())));
    }

    /// Runs `work` on another thread and fails if it does not finish within `limit`, so a
    /// hang on pipe EOF cannot stall `cargo test`.
    #[cfg(unix)]
    fn finish_within<T: Send + 'static>(limit: Duration, work: impl FnOnce() -> T + Send + 'static) -> T {
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            let _ = tx.send(work());
        });
        rx.recv_timeout(limit).unwrap_or_else(|_| panic!("did not return within {limit:?}"))
    }

    #[cfg(unix)]
    fn kill_recorded_pid(pid_file: &Path) {
        if let Ok(text) = std::fs::read_to_string(pid_file)
            && let Ok(pid) = text.trim().parse::<i32>()
        {
            // SAFETY: SIGKILL of the leftover descendant this test started.
            unsafe {
                libc::kill(pid, libc::SIGKILL);
            }
        }
    }

    #[cfg(unix)]
    struct KillRecordedPid(std::path::PathBuf);
    #[cfg(unix)]
    impl Drop for KillRecordedPid {
        fn drop(&mut self) {
            kill_recorded_pid(&self.0);
        }
    }

    /// The tool prints, leaves a descendant holding stdout, and exits. The call must return
    /// without waiting for that descendant.
    #[cfg(unix)]
    #[test]
    fn streamed_run_returns_when_a_descendant_holds_the_pipe() {
        let dir = tempfile::tempdir().unwrap();
        let pid_file = dir.path().join("pid");
        let mut cmd = Command::new("sh");
        cmd.args(["-c", &format!("echo hi; (sleep 30 & echo $! > '{}'); exit 0", pid_file.display())]);
        let _cleanup = KillRecordedPid(pid_file.clone());
        let started = Instant::now();
        let output = finish_within(Duration::from_secs(3), move || {
            run_streamed(cmd, &CancellationToken::new(), &|_| {}).unwrap()
        });
        assert!(output.contains("hi"), "{output:?}");
        assert!(started.elapsed() < Duration::from_secs(3), "{:?}", started.elapsed());
    }

    /// A descendant that keeps writing after the tool exits must not hold the install open.
    #[cfg(unix)]
    #[test]
    fn streamed_run_returns_when_a_descendant_keeps_writing() {
        let dir = tempfile::tempdir().unwrap();
        let pid_file = dir.path().join("pid");
        let mut cmd = Command::new("sh");
        cmd.args([
            "-c",
            &format!("echo hi; (while :; do echo y; sleep 0.05; done & echo $! > '{}'); exit 0", pid_file.display()),
        ]);
        let _cleanup = KillRecordedPid(pid_file);
        let started = Instant::now();
        let output = finish_within(Duration::from_secs(3), move || {
            run_streamed(cmd, &CancellationToken::new(), &|_| {}).unwrap()
        });
        assert!(output.contains("hi"), "{output:?}");
        assert!(started.elapsed() < Duration::from_secs(3), "{:?}", started.elapsed());
    }

    #[cfg(unix)]
    #[test]
    fn quiet_run_returns_when_a_descendant_holds_the_pipe() {
        let dir = tempfile::tempdir().unwrap();
        let pid_file = dir.path().join("pid");
        let mut cmd = Command::new("sh");
        cmd.args(["-c", &format!("echo hi; (sleep 30 & echo $! > '{}'); exit 0", pid_file.display())]);
        let _cleanup = KillRecordedPid(pid_file);
        let started = Instant::now();
        let result = finish_within(Duration::from_secs(3), move || run_quiet(cmd, Duration::from_secs(1)));
        assert_eq!(result, Some((true, "hi\n".into())));
        assert!(started.elapsed() < Duration::from_secs(3), "{:?}", started.elapsed());
    }

    #[cfg(unix)]
    #[test]
    fn quiet_run_timeout_kills_what_the_child_started() {
        let dir = tempfile::tempdir().unwrap();
        let pid_file = dir.path().join("pid");
        let mut cmd = Command::new("sh");
        cmd.args(["-c", &format!("sleep 30 & echo $! > '{}'; wait", pid_file.display())]);
        let started = Instant::now();
        assert!(finish_within(Duration::from_secs(3), move || run_quiet(cmd, Duration::from_millis(200))).is_none());
        assert!(started.elapsed() < Duration::from_secs(3), "{:?}", started.elapsed());
        let deadline = Instant::now() + Duration::from_secs(2);
        while !pid_file.exists() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        let pid: i32 = std::fs::read_to_string(&pid_file).unwrap().trim().parse().unwrap();
        let gone_by = Instant::now() + Duration::from_secs(5);
        // SAFETY: signal 0 only checks that the process exists.
        while unsafe { libc::kill(pid, 0) } == 0 {
            if Instant::now() >= gone_by {
                kill_recorded_pid(&pid_file);
                panic!("the grandchild {pid} survived the timeout");
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

#[cfg(all(test, unix))]
mod input_tests {
    use super::*;

    #[test]
    fn separate_diagnostics_and_never_return_failed_output() {
        let mut command = Command::new("sh");
        command.args(["-c", "cat; printf warning >&2"]);
        assert_eq!(run_input(&mut command, "a😀\n", Duration::from_secs(2), &Default::default()).unwrap(), "a😀\n");
        let mut command = Command::new("sh");
        command.args(["-c", "printf broken; printf 'invalid syntax' >&2; exit 1"]);
        let e = run_input(&mut command, "", Duration::from_secs(2), &Default::default()).unwrap_err();
        assert_eq!(e.message, "invalid syntax");
    }

    #[test]
    fn timeout_kills_formatter_and_cancellation_prevents_start() {
        let mut command = Command::new("sh");
        command.args(["-c", "sleep 10 &"]);
        let start = Instant::now();
        assert_eq!(
            run_input(&mut command, "", Duration::from_millis(50), &Default::default()).unwrap_err().kind,
            ErrorKind::TimedOut
        );
        assert!(start.elapsed() < Duration::from_secs(2));
        let cancel = CancellationToken::new();
        cancel.cancel();
        assert_eq!(
            run_input(&mut Command::new("does-not-exist"), "", Duration::from_secs(2), &cancel).unwrap_err().kind,
            ErrorKind::Cancelled
        );
    }
}

#[cfg(test)]
mod github_auth_tests {
    use super::*;

    #[test]
    fn explicit_tokens_keep_precedence_and_reject_header_injection() {
        let read = |key: &str| Some(if key == "GITHUB_TOKEN" { "first" } else { "second" }.to_owned());
        assert_eq!(environment_github_token(read).as_deref(), Some("first"));
        assert_eq!(
            environment_github_token(|key| Some(if key == "GITHUB_TOKEN" { "" } else { "second" }.into())).as_deref(),
            Some("second")
        );
        for bad in ["", "two words", "token\r\nX-Injected: yes", "token\0"] {
            assert!(valid_github_token(bad.into()).is_none());
        }
        assert!(valid_github_token("a".repeat(MAX_GITHUB_TOKEN + 1)).is_none());
        assert_eq!(valid_github_token("gho_example\n".into()).as_deref(), Some("gho_example"));
    }

    #[cfg(unix)]
    mod unix {
        use super::*;
        use std::fs;
        use std::os::unix::fs::PermissionsExt;
        use std::path::PathBuf;

        fn quote(path: &Path) -> String {
            format!("'{}'", path.display().to_string().replace('\'', "'\\''"))
        }
        struct Fixture {
            dir: tempfile::TempDir,
            http: Http,
        }
        impl Fixture {
            fn new() -> Self {
                let dir = tempfile::tempdir().unwrap();
                let curl = dir.path().join("curl");
                let gh = dir.path().join("gh");
                let fixture = Self {
                    dir,
                    http: Http {
                        curl,
                        gh: Some(gh),
                        explicit_github_token: None,
                        https_only: false,
                        follow_redirects: true,
                        revoke_best_effort: false,
                        retry: true,
                        accept: None,
                        compressed: false,
                    },
                };
                fixture.script(
                    "gh",
                    &format!(
                        "printf '%s\\n' \"$@\" >> {}\n/bin/cat {}",
                        quote(&fixture.path("gh-args")),
                        quote(&fixture.path("token"))
                    ),
                );
                fs::write(fixture.path("token"), "gho_fake_first\n").unwrap();
                fixture.curl("printf '{\"ok\":true}'");
                fixture
            }
            fn path(&self, name: &str) -> PathBuf {
                self.dir.path().join(name)
            }
            fn script(&self, name: &str, body: &str) {
                let path = self.path(name);
                fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
                fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
            }
            fn curl(&self, body: &str) {
                self.script(
                    "curl",
                    &format!(
                        "printf '%s\\n' \"$@\" > {}\n/bin/cat > {}\n{body}",
                        quote(&self.path("curl-args")),
                        quote(&self.path("headers"))
                    ),
                );
            }
            fn get(&self, url: &str) -> IdeResult<String> {
                self.http.get_text(url, &CancellationToken::new())
            }
        }
        const API: &str = "https://api.github.com/repos/example/project/releases/latest";

        #[test]
        fn active_gh_account_is_read_per_request_and_token_is_not_an_argument() {
            let f = Fixture::new();
            assert_eq!(f.get(API).unwrap(), "{\"ok\":true}");
            assert_eq!(fs::read_to_string(f.path("headers")).unwrap(), "Authorization: Bearer gho_fake_first\n");
            let args = fs::read_to_string(f.path("curl-args")).unwrap();
            assert!(!args.contains("gho_fake"));
            assert!(args.starts_with("-q\n"));
            assert!(args.contains("--header\n@-\n--proto-redir\n=https\n"));
            assert!(!args.contains("--location-trusted"));
            assert_eq!(fs::read_to_string(f.path("gh-args")).unwrap(), "auth\ntoken\n--hostname\ngithub.com\n");
            fs::write(f.path("token"), "gho_fake_second\n").unwrap();
            f.get(API).unwrap();
            assert_eq!(fs::read_to_string(f.path("headers")).unwrap(), "Authorization: Bearer gho_fake_second\n");
        }

        #[test]
        fn a_stalled_transfer_times_out_instead_of_hanging() {
            let f = Fixture::new();
            f.get(API).unwrap();
            let args = fs::read_to_string(f.path("curl-args")).unwrap();
            assert!(args.contains("--speed-limit\n1\n--speed-time\n30\n"), "{args}");
        }

        #[test]
        fn explicit_token_avoids_gh_and_non_github_urls_receive_no_credentials() {
            let mut f = Fixture::new();
            f.http.explicit_github_token = Some("explicit_fake".into());
            f.get(API).unwrap();
            assert!(!f.path("gh-args").exists());
            assert_eq!(fs::read_to_string(f.path("headers")).unwrap(), "Authorization: Bearer explicit_fake\n");
            f.http.explicit_github_token = None;
            for url in [
                "https://example.com/file",
                "http://api.github.com/repos/x",
                "https://api.github.com.evil.example/file",
                "https://api.github.com@evil.example/file",
                "https://github.com/example/project/releases/download/v1/file",
            ] {
                f.get(url).unwrap();
                assert_eq!(fs::read_to_string(f.path("headers")).unwrap(), "");
                assert!(!f.path("gh-args").exists());
            }
        }

        #[test]
        fn missing_logged_out_or_malformed_gh_falls_back_to_anonymous() {
            let mut f = Fixture::new();
            for body in ["exit 1", "printf 'fake\\nX-Injected: yes\\n'", "printf ''", "printf 'fake'; exit 1"] {
                f.script("gh", body);
                f.get(API).unwrap();
                assert_eq!(fs::read_to_string(f.path("headers")).unwrap(), "");
            }
            f.http.gh = None;
            f.get(API).unwrap();
            assert_eq!(fs::read_to_string(f.path("headers")).unwrap(), "");
        }

        #[test]
        fn download_auth_and_errors_do_not_expose_the_token() {
            let f = Fixture::new();
            let dest = f.path("download");
            f.curl(&format!("printf downloaded > {}", quote(&dest)));
            f.http.download(API, &dest, None, &CancellationToken::new(), &|_| {}).unwrap();
            assert_eq!(fs::read_to_string(&dest).unwrap(), "downloaded");
            assert!(fs::read_to_string(f.path("headers")).unwrap().contains("gho_fake_first"));
            f.curl(&format!("/bin/cat {} >&2; exit 22", quote(&f.path("headers"))));
            let error = f.get(API).unwrap_err().to_string();
            assert!(error.contains("[redacted]"));
            assert!(!error.contains("gho_fake_first"));
            let error = f.http.download(API, &dest, None, &CancellationToken::new(), &|_| {}).unwrap_err().to_string();
            assert!(!error.contains("gho_fake_first"));
        }

        /// curl 8.8.0 exits 43 whenever `--write-out` is given on an HTTPS transfer (#9170).
        const REJECTS_WRITE_OUT: &str = "case \" $* \" in *' --write-out '*) echo 'curl: (43) A libcurl function was given a bad argument' >&2; exit 43;; esac";

        #[test]
        fn a_curl_that_rejects_write_out_still_downloads() {
            let f = Fixture::new();
            let dest = f.path("download");
            f.curl(&format!("{REJECTS_WRITE_OUT}\nprintf downloaded > {}", quote(&dest)));
            f.http.download("https://example.test/file", &dest, None, &CancellationToken::new(), &|_| {}).unwrap();
            assert_eq!(fs::read_to_string(&dest).unwrap(), "downloaded");
            assert!(!fs::read_to_string(f.path("curl-args")).unwrap().contains("--write-out"));
            // An HTTP error still fails the download (`-f`).
            f.curl(&format!(
                "{REJECTS_WRITE_OUT}\necho 'curl: (22) The requested URL returned error: 403' >&2; exit 22"
            ));
            let error = f.http.download("https://example.test/file", &dest, None, &CancellationToken::new(), &|_| {});
            assert!(error.unwrap_err().to_string().contains("403"));
        }

        #[test]
        fn a_curl_that_rejects_write_out_still_reads_404s_and_redirects() {
            let f = Fixture::new();
            let cancel = CancellationToken::new();
            f.curl(&format!(
                "{REJECTS_WRITE_OUT}\necho 'curl: (22) The requested URL returned error: 404' >&2; exit 22"
            ));
            assert_eq!(f.http.get_text_or_empty_on_404("https://example.test/build", &cancel).unwrap(), "[]");
            f.curl(&format!(
                "{REJECTS_WRITE_OUT}\necho 'curl: (22) The requested URL returned error: 500' >&2; exit 22"
            ));
            assert!(f.http.get_text_or_empty_on_404("https://example.test/build", &cancel).is_err());
            f.curl(&format!("{REJECTS_WRITE_OUT}\nprintf '[1]'"));
            assert_eq!(f.http.get_text_or_empty_on_404("https://example.test/build", &cancel).unwrap(), "[1]");
            f.curl(&format!(
                "{REJECTS_WRITE_OUT}\nprintf 'HTTP/2 302\\r\\nLocation: https://cdn.example.test/r/v2\\r\\n\\r\\n\
                 HTTP/2 301\\r\\nlocation: /r/v3/file\\r\\n\\r\\nHTTP/2 200\\r\\ncontent-length: 1\\r\\n\\r\\n'"
            ));
            assert_eq!(
                f.http.effective_url("https://example.test/latest", &cancel).unwrap(),
                "https://cdn.example.test/r/v3/file"
            );
        }

        #[test]
        fn download_resumes_the_partial_file() {
            let f = Fixture::new();
            let dest = f.path("download");
            fs::write(&dest, "partial").unwrap();
            fs::write(f.path("download.url"), "https://example.test/file").unwrap();
            f.curl(&format!("printf done > {}", quote(&dest)));
            f.http.download("https://example.test/file", &dest, None, &CancellationToken::new(), &|_| {}).unwrap();
            assert!(
                fs::read_to_string(f.path("curl-args")).unwrap().contains("-C\n-\n"),
                "curl resumes the partial file with `-C -`"
            );
        }

        #[test]
        fn download_restarts_when_the_server_has_no_byte_ranges() {
            let f = Fixture::new();
            let dest = f.path("download");
            let count = f.path("attempts");
            fs::write(&dest, "partial").unwrap();
            fs::write(f.path("download.url"), "https://example.test/file").unwrap();
            // First attempt: curl reports it cannot resume (exit 33). Second:
            // a plain download from zero, which succeeds.
            f.curl(&format!(
                "n=$(cat {} 2>/dev/null || echo 0); echo $((n + 1)) > {}; \
                 if [ \"$n\" = 0 ]; then echo 'curl: (33) no byte ranges' >&2; exit 33; fi; \
                 printf done > {}",
                quote(&count),
                quote(&count),
                quote(&dest)
            ));
            f.http.download("https://example.test/file", &dest, None, &CancellationToken::new(), &|_| {}).unwrap();
            assert_eq!(fs::read_to_string(&dest).unwrap(), "done");
            assert_eq!(fs::read_to_string(&count).unwrap().trim(), "2");
            assert!(
                !fs::read_to_string(f.path("curl-args")).unwrap().contains("-C\n-\n"),
                "the restart downloads from zero, without `-C -`"
            );
        }

        #[test]
        fn credential_lookup_is_bounded_and_cancellable_even_with_inherited_stdout() {
            let f = Fixture::new();
            // The parent exits but a child keeps stdout open: joining a reader
            // without checking the deadline would hang here.
            f.script("gh", "/bin/sleep 5 &\nexit 0");
            let started = Instant::now();
            assert!(
                read_gh_token(f.http.gh.as_ref().unwrap(), &CancellationToken::new(), Duration::from_millis(60))
                    .unwrap()
                    .is_none()
            );
            assert!(started.elapsed() < Duration::from_secs(3));
            f.script("gh", "/bin/sleep 5");
            let cancel = CancellationToken::new();
            let trigger = cancel.clone();
            let thread = std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(50));
                trigger.cancel();
            });
            assert_eq!(f.http.get_text(API, &cancel).unwrap_err().kind, ErrorKind::Cancelled);
            thread.join().unwrap();
            assert!(!f.path("curl-args").exists());
        }

        #[test]
        #[ignore = "requires an active gh github.com login and network access"]
        fn live_github_release_uses_authenticated_quota() {
            let http = Http::new(&std::env::var_os("PATH").unwrap()).unwrap();
            assert!(http.gh.is_some());
            let cancel = CancellationToken::new();
            let body = http.get_text_limited("https://api.github.com/rate_limit", Some(64 * 1024), &cancel).unwrap();
            let response: serde_json::Value = serde_json::from_str(&body).unwrap();
            assert!(response["resources"]["core"]["limit"].as_u64().unwrap() > 60);
            let body = http
                .get_text_limited(
                    "https://api.github.com/repos/redhat-developer/vscode-xml/releases/latest",
                    Some(1024 * 1024),
                    &cancel,
                )
                .unwrap();
            let response: serde_json::Value = serde_json::from_str(&body).unwrap();
            assert!(response["tag_name"].is_string());
        }
    }
}
