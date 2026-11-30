use crate::cli::{Output, capture_command};
use ide_core::error::ErrorKind;
use ide_core::process::{own_group, terminate_tree};
use ide_core::{CancellationToken, IdeError, IdeResult};
use std::ffi::{OsStr, OsString};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, OnceLock, RwLock, mpsc};
use std::time::Duration;

const KILL_GRACE: Duration = Duration::from_millis(20);
const MAX_STREAMED_LINES: usize = 10_000;

/// Default `svn` executable from global settings (`None` = auto-detect).
static DEFAULT_SVN: RwLock<Option<PathBuf>> = RwLock::new(None);

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SvnCliConfig {
    pub config_dir: Option<PathBuf>,
    pub trust_server_cert: bool,
    pub http_timeout: Option<u32>,
}

static DEFAULT_SVN_CONFIG: RwLock<SvnCliConfig> =
    RwLock::new(SvnCliConfig { config_dir: None, trust_server_cert: false, http_timeout: None });

/// Sets (or clears) the default `svn` executable from global settings.
pub fn set_default_svn_executable(path: Option<&Path>) {
    let path = path.filter(|p| !p.as_os_str().is_empty()).map(Path::to_path_buf);
    *DEFAULT_SVN.write().unwrap_or_else(|e| e.into_inner()) = path;
}

/// Updates the global SVN CLI options (`--config-dir`, SSL trust, HTTP timeout).
pub fn set_default_svn_config(config: SvnCliConfig) {
    *DEFAULT_SVN_CONFIG.write().unwrap_or_else(|e| e.into_inner()) = config;
}

/// Default Subversion user configuration directory (`~/.subversion` or `%APPDATA%\Subversion`).
pub fn default_svn_config_dir() -> PathBuf {
    #[cfg(windows)]
    if let Some(appdata) = std::env::var_os("APPDATA").filter(|s| !s.is_empty()) {
        return PathBuf::from(appdata).join("Subversion");
    }
    if let Some(home) = std::env::var_os("HOME").filter(|s| !s.is_empty()) {
        return PathBuf::from(home).join(".subversion");
    }
    PathBuf::from(".subversion")
}

/// Clears cached SVN authentication files under `<config_dir>/auth/*`, returning removed count.
pub fn clear_auth_cache(config_dir: Option<&Path>) -> IdeResult<u32> {
    let base = match config_dir.filter(|p| !p.as_os_str().is_empty()) {
        Some(p) => p.to_path_buf(),
        None => {
            let configured = DEFAULT_SVN_CONFIG.read().unwrap_or_else(|e| e.into_inner()).config_dir.clone();
            configured.unwrap_or_else(default_svn_config_dir)
        }
    };
    let auth_dir = base.join("auth");
    if !auth_dir.is_dir() {
        return Ok(0);
    }
    let mut removed = 0u32;
    for sub in ["svn.simple", "svn.ssl.server", "svn.ssl.client-passphrase", "svn.username"] {
        let dir = auth_dir.join(sub);
        if !dir.is_dir() {
            continue;
        }
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = std::fs::symlink_metadata(&path) else { continue };
            if meta.is_file() && !meta.file_type().is_symlink() && std::fs::remove_file(&path).is_ok() {
                removed += 1;
            }
        }
    }
    Ok(removed)
}

thread_local! {
    static OPENING_SVN: std::cell::RefCell<Option<Arc<Path>>> = const { std::cell::RefCell::new(None) };
}

/// Runs `f` with `svn` as the opening Subversion executable on this thread.
pub fn with_svn_executable<T>(svn: Option<&Path>, f: impl FnOnce() -> T) -> T {
    struct Restore(Option<Arc<Path>>);
    impl Drop for Restore {
        fn drop(&mut self) {
            OPENING_SVN.with(|opening| *opening.borrow_mut() = self.0.take());
        }
    }
    let svn = svn.filter(|p| !p.as_os_str().is_empty()).map(Arc::from);
    let _restore = Restore(OPENING_SVN.with(|opening| opening.replace(svn)));
    f()
}

pub(crate) fn opening_svn_executable() -> Option<Arc<Path>> {
    OPENING_SVN.with(|opening| opening.borrow().clone())
}

/// Locates the auto-detected `svn` executable once per process.
pub(crate) fn detected_svn() -> Option<&'static Path> {
    static SVN: OnceLock<Option<PathBuf>> = OnceLock::new();
    SVN.get_or_init(|| {
        if let Some(explicit) = std::env::var_os("OPENIDEA_SVN").map(PathBuf::from).filter(|p| p.is_file()) {
            return Some(explicit);
        }
        if let Ok(found) = which::which("svn") {
            return Some(found);
        }
        let candidates: &[&str] = if cfg!(windows) {
            &[
                r"C:\Program Files\TortoiseSVN\bin\svn.exe",
                r"C:\Program Files\SlikSvn\bin\svn.exe",
                r"C:\Program Files\Subversion\bin\svn.exe",
                r"C:\Program Files (x86)\Subversion\bin\svn.exe",
            ]
        } else {
            &["/opt/homebrew/bin/svn", "/usr/local/bin/svn", "/usr/bin/svn", "/bin/svn"]
        };
        candidates.iter().map(PathBuf::from).find(|p| p.is_file())
    })
    .as_deref()
}

/// The auto-detected `svn` executable, if any.
pub fn detected_svn_executable() -> Option<PathBuf> {
    detected_svn().map(Path::to_path_buf)
}

pub(crate) fn resolve_svn_binary(explicit: Option<&Path>, execution_allowed: bool) -> IdeResult<PathBuf> {
    if execution_allowed {
        if let Some(p) = explicit.filter(|p| !p.as_os_str().is_empty()) {
            return Ok(p.to_path_buf());
        }
        if let Some(p) = opening_svn_executable() {
            return Ok(p.to_path_buf());
        }
        if let Some(p) = DEFAULT_SVN.read().unwrap_or_else(|e| e.into_inner()).clone() {
            return Ok(p);
        }
    }
    detected_svn().map(Path::to_path_buf).ok_or_else(|| {
        IdeError::unavailable("svn executable not found; install Subversion and make sure it is on PATH")
    })
}

/// `svn --version --quiet` of `executable` (or the default / detected one), e.g. `1.14.3`.
pub fn svn_version(executable: Option<&Path>) -> IdeResult<String> {
    let exe = match executable.filter(|p| !p.as_os_str().is_empty()) {
        Some(p) => p.to_path_buf(),
        None => resolve_svn_binary(None, true)?,
    };
    let mut cmd = Command::new(&exe);
    cmd.args(["--version", "--quiet"]).stdin(Stdio::null()).env("LC_ALL", "C").env("LANG", "C");
    ide_core::process::prepare(&mut cmd);
    let out = cmd.output().map_err(|e| IdeError::unavailable(format!("cannot run {}: {e}", exe.display())))?;
    let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if !out.status.success() || text.is_empty() || !text.chars().next().is_some_and(|c| c.is_ascii_digit()) {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(IdeError::invalid(format!(
            "{} is not an svn executable{}",
            exe.display(),
            if err.is_empty() { String::new() } else { format!(": {err}") }
        )));
    }
    Ok(text)
}

/// Appends a trailing `@` when `path` contains `@` so SVN does not interpret `@` in
/// filenames (like `icon@2x.png`) as a peg revision. Never use for `svn checkout` / `switch` /
/// `merge` / `relocate` working-copy destination arguments.
pub(crate) fn svn_target(path: &Path) -> OsString {
    let mut s = OsString::from(path.as_os_str());
    if path.to_string_lossy().contains('@') {
        s.push("@");
    }
    s
}

/// Percent-encodes a repository-relative path and joins it onto `base_url`.
pub(crate) fn svn_url_for_rel(base_url: &str, rel_path: &str) -> String {
    let base = base_url.trim_end_matches('/');
    if rel_path.is_empty() {
        return base.to_owned();
    }
    let mut out = String::with_capacity(base.len() + rel_path.len() + 16);
    out.push_str(base);
    for seg in rel_path.split('/').filter(|s| !s.is_empty()) {
        out.push('/');
        encode_segment(seg, &mut out);
    }
    out
}

fn encode_segment(seg: &str, out: &mut String) {
    for &b in seg.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push('%');
            out.push(hex_upper(b >> 4));
            out.push(hex_upper(b & 0x0f));
        }
    }
}

fn hex_upper(nibble: u8) -> char {
    match nibble {
        0..=9 => (b'0' + nibble) as char,
        _ => (b'A' + (nibble - 10)) as char,
    }
}

/// Formats `<url>@<rev>` for peg-revision queries.
pub(crate) fn svn_url_peg(url: &str, rev: &str) -> String {
    format!("{url}@{rev}")
}

/// Writes `message` to a temporary UTF-8 file so multiline/CJK commit messages pass via `-F`.
pub(crate) fn write_temp_message(message: &str) -> IdeResult<tempfile::NamedTempFile> {
    let mut file = tempfile::NamedTempFile::new()?;
    file.write_all(message.as_bytes())?;
    file.flush()?;
    Ok(file)
}

fn build_command(root: &Path, explicit_exe: Option<&Path>, execution_allowed: bool) -> IdeResult<Command> {
    let binary = resolve_svn_binary(explicit_exe, execution_allowed)?;
    let mut cmd = Command::new(binary);
    cmd.current_dir(root).env("LC_ALL", "C").env("LANG", "C").env("SVN_EDITOR", "true");
    ide_core::process::prepare(&mut cmd);
    Ok(cmd)
}

fn is_network_subcommand(sub: &str) -> bool {
    matches!(
        sub,
        "checkout"
            | "co"
            | "update"
            | "up"
            | "switch"
            | "sw"
            | "copy"
            | "cp"
            | "merge"
            | "commit"
            | "ci"
            | "log"
            | "list"
            | "ls"
            | "cat"
            | "diff"
            | "di"
            | "info"
            | "status"
            | "st"
            | "lock"
            | "unlock"
            | "export"
            | "mkdir"
            | "delete"
            | "del"
            | "rm"
            | "mergeinfo"
            | "relocate"
            | "blame"
            | "praise"
            | "annotate"
            | "ann"
    )
}

fn prepare_args<I, S>(args: I, execution_allowed: bool) -> Vec<OsString>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let raw: Vec<OsString> = args.into_iter().map(|s| s.as_ref().to_os_string()).collect();
    if !execution_allowed {
        return raw;
    }
    if raw.iter().any(|a| a == "--version") {
        return raw;
    }
    let Some(sub_idx) = raw.iter().position(|a| !a.to_string_lossy().starts_with('-')) else {
        return raw;
    };
    let sub = raw[sub_idx].to_string_lossy().to_string();
    let cfg = DEFAULT_SVN_CONFIG.read().unwrap_or_else(|e| e.into_inner()).clone();
    let mut injected: Vec<OsString> = Vec::new();
    if let Some(dir) = cfg.config_dir.filter(|p| !p.as_os_str().is_empty())
        && !raw.iter().any(|a| a == "--config-dir")
    {
        injected.push("--config-dir".into());
        injected.push(dir.into_os_string());
    }
    let network = is_network_subcommand(&sub);
    if network {
        if let Some(timeout) = cfg.http_timeout {
            let clamped = timeout.clamp(5, 600);
            injected.push("--config-option".into());
            injected.push(format!("servers:global:http-timeout={clamped}").into());
        }
        if cfg.trust_server_cert && !raw.iter().any(|a| a == "--trust-server-cert-failures") {
            if !raw.iter().any(|a| a == "--non-interactive") {
                injected.push("--non-interactive".into());
            }
            injected.push("--trust-server-cert-failures=unknown-ca,cn-mismatch,expired,not-yet-valid,other".into());
        }
    }
    if injected.is_empty() {
        return raw;
    }
    let mut out = Vec::with_capacity(raw.len() + injected.len());
    out.extend_from_slice(&raw[..=sub_idx]);
    out.extend(injected);
    out.extend_from_slice(&raw[sub_idx + 1..]);
    out
}

pub(crate) fn run_raw<I, S>(
    root: &Path,
    args: I,
    explicit_exe: Option<&Path>,
    execution_allowed: bool,
) -> IdeResult<Output>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let mut cmd = build_command(root, explicit_exe, execution_allowed)?;
    let args_vec = prepare_args(args, execution_allowed);
    cmd.args(&args_vec).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let child = cmd.spawn().map_err(spawn_error)?;
    let out = child.wait_with_output()?;
    Ok(Output { stdout: out.stdout, stderr: out.stderr, code: out.status.code() })
}

pub(crate) fn run<I, S>(root: &Path, args: I, explicit_exe: Option<&Path>, execution_allowed: bool) -> IdeResult<Output>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let args_vec = prepare_args(args, execution_allowed);
    let mut cmd = build_command(root, explicit_exe, execution_allowed)?;
    cmd.args(&args_vec).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let child = cmd.spawn().map_err(spawn_error)?;
    let out = child.wait_with_output()?;
    let out = Output { stdout: out.stdout, stderr: out.stderr, code: out.status.code() };
    if out.code == Some(0) { Ok(out) } else { Err(failure(&args_vec, &out.stderr, &out.stdout, out.code)) }
}

pub(crate) fn run_cancellable<I, S>(
    root: &Path,
    args: I,
    explicit_exe: Option<&Path>,
    execution_allowed: bool,
    cancel: &CancellationToken,
) -> IdeResult<Output>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    run_bounded(root, args, explicit_exe, execution_allowed, cancel, usize::MAX)
}

pub(crate) fn run_bounded<I, S>(
    root: &Path,
    args: I,
    explicit_exe: Option<&Path>,
    execution_allowed: bool,
    cancel: &CancellationToken,
    max: usize,
) -> IdeResult<Output>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    let args_vec = prepare_args(args, execution_allowed);
    let mut cmd = build_command(root, explicit_exe, execution_allowed)?;
    cmd.args(&args_vec);
    let out = capture_command(cmd, None, cancel, max, "svn")?;
    if out.code == Some(0) { Ok(out) } else { Err(failure(&args_vec, &out.stderr, &out.stdout, out.code)) }
}

pub(crate) fn run_streaming<I, S>(
    root: &Path,
    args: I,
    explicit_exe: Option<&Path>,
    execution_allowed: bool,
    cancel: &CancellationToken,
    on_output: &dyn Fn(String),
) -> IdeResult<Vec<String>>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    use std::io::Read;
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    let args_vec = prepare_args(args, execution_allowed);
    let mut cmd = build_command(root, explicit_exe, execution_allowed)?;
    cmd.args(&args_vec).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    own_group(&mut cmd);
    let mut child = cmd.spawn().map_err(spawn_error)?;

    #[derive(Clone, Copy, PartialEq, Eq)]
    enum Stream {
        Stdout,
        Stderr,
    }
    enum Event {
        Line(Stream, String),
        Closed,
    }

    fn spawn_reader(
        mut pipe: impl Read + Send + 'static,
        tx: mpsc::Sender<Event>,
        stream: Stream,
    ) -> std::thread::JoinHandle<()> {
        std::thread::spawn(move || {
            let mut buf = [0u8; 4096];
            let mut line = Vec::new();
            loop {
                match pipe.read(&mut buf) {
                    Ok(0) | Err(_) => {
                        if !line.is_empty() {
                            let _ = tx.send(Event::Line(stream, String::from_utf8_lossy(&line).into_owned()));
                        }
                        let _ = tx.send(Event::Closed);
                        break;
                    }
                    Ok(n) => {
                        for &b in &buf[..n] {
                            if b == b'\n' || b == b'\r' {
                                if !line.is_empty() {
                                    let _ = tx.send(Event::Line(stream, String::from_utf8_lossy(&line).into_owned()));
                                    line.clear();
                                }
                            } else {
                                line.push(b);
                            }
                        }
                    }
                }
            }
        })
    }

    let (tx, rx) = mpsc::channel();
    let mut readers = Vec::new();
    if let Some(out) = child.stdout.take() {
        readers.push(spawn_reader(out, tx.clone(), Stream::Stdout));
    }
    if let Some(err) = child.stderr.take() {
        readers.push(spawn_reader(err, tx.clone(), Stream::Stderr));
    }
    drop(tx);

    let mut stdout_lines = Vec::new();
    let mut stderr_tail = Vec::new();
    let mut open = readers.len();
    while open > 0 {
        if cancel.is_cancelled() {
            terminate_tree(&mut child, KILL_GRACE);
            for r in readers {
                let _ = r.join();
            }
            return Err(IdeError::cancelled());
        }
        match rx.recv_timeout(Duration::from_millis(40)) {
            Ok(Event::Line(stream, line)) => {
                if stream == Stream::Stdout {
                    if stdout_lines.len() >= MAX_STREAMED_LINES {
                        stdout_lines.remove(0);
                    }
                    stdout_lines.push(line.clone());
                } else {
                    stderr_tail.push(line.clone());
                    if stderr_tail.len() > 40 {
                        stderr_tail.remove(0);
                    }
                }
                on_output(line);
            }
            Ok(Event::Closed) => open -= 1,
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if cancel.is_cancelled() {
            terminate_tree(&mut child, KILL_GRACE);
            return Err(IdeError::cancelled());
        }
        std::thread::sleep(Duration::from_millis(10));
    };
    for r in readers {
        let _ = r.join();
    }
    if status.success() {
        Ok(stdout_lines)
    } else {
        let msg = stderr_tail.join("\n");
        Err(failure(&args_vec, msg.as_bytes(), b"", status.code()))
    }
}

fn spawn_error(e: std::io::Error) -> IdeError {
    if e.kind() == std::io::ErrorKind::NotFound {
        IdeError::unavailable(format!("could not run svn: {e}"))
    } else {
        e.into()
    }
}

pub(crate) fn failure(args: &[OsString], stderr: &[u8], stdout: &[u8], code: Option<i32>) -> IdeError {
    let stderr = String::from_utf8_lossy(stderr).trim().to_string();
    let stdout = String::from_utf8_lossy(stdout).trim().to_string();
    let mut msg = if stderr.is_empty() { stdout } else { stderr };
    if msg.is_empty() {
        let sub = args.iter().find_map(|a| {
            let s = a.to_string_lossy();
            (!s.starts_with('-')).then(|| s.into_owned())
        });
        let sub = sub.as_deref().unwrap_or("svn");
        msg = match code {
            Some(c) => format!("svn {sub} failed with exit code {c}"),
            None => format!("svn {sub} was terminated"),
        };
    }
    IdeError::new(classify(&msg), msg)
}

fn classify(msg: &str) -> ErrorKind {
    let lower = msg.to_ascii_lowercase();
    if lower.contains("e155010")
        || lower.contains("e160013")
        || lower.contains("e200009")
        || lower.contains("was not found")
        || lower.contains("does not exist")
        || lower.contains("not a working copy")
    {
        ErrorKind::NotFound
    } else if lower.contains("already exists") || lower.contains("e160020") {
        ErrorKind::AlreadyExists
    } else if lower.contains("authorization failed")
        || lower.contains("authentication")
        || lower.contains("e170001")
        || lower.contains("e215004")
        || lower.contains("permission denied")
    {
        ErrorKind::PermissionDenied
    } else {
        ErrorKind::Internal
    }
}
