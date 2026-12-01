//! Runs the `svn` executable.
//!
//! Two modes, as in IDEA's Settings › Version Control › Subversion:
//!
//! - **Interactive** (the default): svn runs with `--force-interactive`, so it
//!   asks for a user name, a password or whether to trust a server certificate
//!   even without a terminal. Those prompts arrive on stderr (svn falls back to
//!   stdin/stderr when there is no controlling terminal); each one goes to the
//!   [`PromptHandler`] of the [`SvnContext`] and its answer is written to svn's stdin. Plain pipes are
//!   enough: no pseudo-terminal is involved. An `svn+ssh://` passphrase or
//!   host-key question comes from `ssh`, not svn, and goes through the
//!   `SSH_ASKPASS` environment the host passes in [`Settings::env`].
//! - **Non-interactive**: `--non-interactive`; a missing login fails the command
//!   ([`is_login_required`]) and the caller may retry it inside
//!   [`with_credentials`].
//!
//! Settings and the prompt handler belong to an [`SvnContext`], which a project
//! owns: another project's svn path or mode does not apply, and a prompt opens
//! where the command was started.
//!
//! Output is read with `LC_MESSAGES=C` (svn's English messages are matched
//! below; error codes are matched where svn has them) and a UTF-8 `LC_CTYPE`, so
//! non-ASCII paths are neither escaped nor rejected.

use ide_core::process::{own_group, own_session, prepare, terminate_tree};
use ide_core::{CancellationToken, IdeError, IdeResult, error::ErrorKind};
use parking_lot::{Mutex, RwLock};
use std::cell::RefCell;
use std::ffi::{OsStr, OsString};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, OnceLock, mpsc};
use std::time::{Duration, Instant};

/// The oldest client supported: one `.svn` folder at the working-copy root, moves in `status --xml`.
pub const MIN_VERSION: (u32, u32) = (1, 8);
/// `--password-from-stdin` is newer than [`MIN_VERSION`].
const PASSWORD_FROM_STDIN: (u32, u32) = (1, 10);

/// Commands that only read or write the working copy.
pub(crate) const LOCAL: Duration = Duration::from_secs(120);
/// Commands that may talk to the repository (log, blame, commit, update…). Time
/// spent waiting for the user to answer a prompt does not count.
pub(crate) const REMOTE: Duration = Duration::from_secs(30 * 60);

/// How long svn may sit on an unfinished line of stderr that is no known prompt before the
/// command fails with it.
const UNKNOWN_PROMPT: Duration = Duration::from_secs(5);

/// How long a cancelled or timed-out svn gets to release its working-copy lock on `SIGTERM`.
const KILL_GRACE: Duration = Duration::from_millis(500);

/// How svn runs, from Settings › Version Control › Subversion.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Settings {
    /// "Path to Subversion executable"; `None` finds `svn` on `PATH` or in a usual install folder.
    pub executable: Option<PathBuf>,
    /// "Enable interactive mode": svn's prompts go to the [`PromptHandler`].
    pub interactive: bool,
    /// "Use custom configuration directory": `--config-dir` on every command.
    pub config_dir: Option<PathBuf>,
    /// Extra environment, such as the app's `SSH_ASKPASS` for `svn+ssh://` URLs.
    pub env: Vec<(String, String)>,
}

impl Default for Settings {
    fn default() -> Self {
        Self { executable: None, interactive: true, config_dir: None, env: Vec::new() }
    }
}

/// A question svn asks while a command runs.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Prompt {
    /// `Username: `
    Username { realm: String },
    /// `Password for 'name': `
    Password { realm: String, username: String },
    /// The server's certificate is not trusted. Answer `t` to accept it for this
    /// command, `p` to store it (only when `permanent` is offered), `R` to reject.
    ServerCertificate { url: String, details: String, permanent: bool },
    /// `Client certificate filename: `
    ClientCertificate { realm: String },
    /// `Passphrase for '…': ` of a client certificate.
    ClientCertificatePassphrase { realm: String, file: String },
    /// `Store password unencrypted (yes/no)? ` (Linux without a keyring). Answer `yes` or `no`.
    StorePlaintext { details: String },
}

/// Answers svn's prompts; the host implements it with a dialog.
pub trait PromptHandler: Send + Sync {
    /// The answer, without a line break; `None` cancels the command.
    fn answer(&self, prompt: &Prompt) -> Option<String>;

    /// [`answer`](Self::answer), given up (`None`) once `cancel` is cancelled: a handler that
    /// waits for a person should stop waiting when the command is cancelled.
    fn answer_until(&self, prompt: &Prompt, cancel: &CancellationToken) -> Option<String> {
        let _ = cancel;
        self.answer(prompt)
    }
}

/// Whether svn runs interactively (answering its own prompts). Not on Windows: svn there asks on
/// a console, not on its pipes, and a command waits for an answer that never comes (seen in CI);
/// a rejected login opens the login dialog instead.
fn interactive(settings: &Settings) -> bool {
    settings.interactive && !cfg!(windows)
}

/// What svn reads its arguments and `--targets` files in. On Windows that is the ANSI code page
/// (svn converts its arguments to it: a name it cannot hold arrives as `?`); elsewhere UTF-8.
pub(crate) fn native_encoding() -> &'static encoding_rs::Encoding {
    #[cfg(windows)]
    {
        // SAFETY: GetACP takes no arguments and only reads the process's code page.
        let page = unsafe { windows_sys::Win32::Globalization::GetACP() };
        let label = match page {
            874 => "windows-874".to_owned(),
            932 => "shift_jis".to_owned(),
            936 => "gbk".to_owned(),
            949 => "euc-kr".to_owned(),
            950 => "big5".to_owned(),
            1250..=1258 => format!("windows-{page}"),
            _ => "utf-8".to_owned(),
        };
        encoding_rs::Encoding::for_label(label.as_bytes()).unwrap_or(encoding_rs::UTF_8)
    }
    #[cfg(not(windows))]
    encoding_rs::UTF_8
}

/// `text` in [`native_encoding`], or an error naming the characters svn could not be given.
pub(crate) fn native_bytes(text: &str) -> IdeResult<Vec<u8>> {
    native_bytes_in(text, native_encoding())
}

fn native_bytes_in(text: &str, encoding: &'static encoding_rs::Encoding) -> IdeResult<Vec<u8>> {
    let (bytes, _, unmappable) = encoding.encode(text);
    if unmappable {
        return Err(IdeError::invalid(format!(
            "svn on Windows reads names in the system code page ({}), which cannot hold {text:?}. \
             Turn on \"Use Unicode UTF-8 for worldwide language support\" in Windows' region \
             settings, or rename it",
            encoding.name()
        ))
        .with_tool("svn"));
    }
    Ok(bytes.into_owned())
}

/// svn on Windows writes its text and XML output in text mode: each line ends in `\r\n`
/// (a log message, a property value would keep the `\r`). `svn cat` and `svn diff` write their
/// bytes as they are, and are not passed through this.
fn lf_lines(out: Vec<u8>) -> Vec<u8> {
    if !out.windows(2).any(|w| w == b"\r\n") {
        return out;
    }
    let mut lf = Vec::with_capacity(out.len());
    let mut bytes = out.iter().peekable();
    while let Some(&b) = bytes.next() {
        if b == b'\r' && bytes.peek() == Some(&&b'\n') {
            continue;
        }
        lf.push(b);
    }
    lf
}

/// `svn --version --quiet` per executable.
static VERSIONS: Mutex<Vec<(PathBuf, (u32, u32))>> = Mutex::new(Vec::new());

thread_local! {
    static CREDENTIALS: RefCell<Option<(String, String)>> = const { RefCell::new(None) };
    /// The last svn this thread stopped had to be killed: it could not release a working-copy
    /// lock it held. Read (and cleared) by [`take_killed`].
    static KILLED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Whether the last svn command this thread stopped (cancelled, timed out) was killed before
/// it could finish on its own; cleared by reading.
pub(crate) fn take_killed() -> bool {
    KILLED.with(|k| k.replace(false))
}

/// Stops svn: `SIGTERM` (svn cancels cleanly and releases its locks), then the whole tree.
/// Records whether it ended killed (`SIGKILL`; always on Windows, which has no gentler stop).
fn stop(child: &mut std::process::Child) {
    terminate_tree(child, KILL_GRACE);
    #[cfg(unix)]
    let killed = {
        use std::os::unix::process::ExitStatusExt;
        // 9: SIGKILL.
        child.wait().map_or(true, |status| status.signal() == Some(9))
    };
    #[cfg(not(unix))]
    let killed = true;
    KILLED.with(|k| k.set(killed));
}

/// How the svn commands of one project run: its settings and who answers
/// svn's prompts. Every [`WorkingCopy`](crate::WorkingCopy) of the project
/// shares it; changes apply to the next command.
#[derive(Default)]
pub struct SvnContext {
    settings: RwLock<Settings>,
    prompts: RwLock<Option<Arc<dyn PromptHandler>>>,
    /// Logins the user cancelled, by realm, and when: see [`Declined`].
    declined: Arc<parking_lot::Mutex<Vec<(String, Instant)>>>,
}

/// How long a cancelled login is not asked for again: the background reads (status, the branch
/// list) would otherwise ask once more on every refresh.
const DECLINED_FOR: Duration = Duration::from_secs(120);

/// The context's prompt handler. It notes the logins the user cancels; a command the user did
/// not start ([`in_background`]: the branch list) cancels a user name or password prompt of such
/// a server at once for [`DECLINED_FOR`], without asking.
struct Declined {
    inner: Arc<dyn PromptHandler>,
    declined: Arc<parking_lot::Mutex<Vec<(String, Instant)>>>,
    background: bool,
}

/// The server a realm names: svn's `<svn://h:3690> Test` gives `svn://h:3690`, the login
/// dialog's URL `svn://h:3690/repo/trunk` too (each command names its own URL).
fn server_of(realm: &str) -> String {
    let realm = realm.strip_prefix('<').and_then(|r| r.split_once('>')).map_or(realm, |(inner, _)| inner);
    match realm.split_once("://") {
        Some((scheme, rest)) => format!("{scheme}://{}", rest.split('/').next().unwrap_or_default()),
        None => realm.to_owned(),
    }
}

impl PromptHandler for Declined {
    fn answer(&self, prompt: &Prompt) -> Option<String> {
        self.answer_until(prompt, &CancellationToken::new())
    }

    fn answer_until(&self, prompt: &Prompt, cancel: &CancellationToken) -> Option<String> {
        let realm = match prompt {
            Prompt::Username { realm } | Prompt::Password { realm, .. } => Some(server_of(realm)),
            _ => None,
        };
        if let Some(realm) = realm.as_ref().filter(|_| self.background) {
            let mut declined = self.declined.lock();
            declined.retain(|(_, at)| at.elapsed() < DECLINED_FOR);
            if declined.iter().any(|(r, _)| r == realm) {
                return None;
            }
        }
        let answer = self.inner.answer_until(prompt, cancel);
        if let (None, Some(realm)) = (&answer, realm) {
            self.declined.lock().push((realm, Instant::now()));
        }
        answer
    }
}

impl std::fmt::Debug for SvnContext {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SvnContext")
            .field("settings", &*self.settings.read())
            .field("prompts", &self.prompts.read().is_some())
            .finish()
    }
}

impl SvnContext {
    pub fn new(settings: Settings) -> Self {
        Self { settings: RwLock::new(settings), prompts: RwLock::new(None), declined: Default::default() }
    }

    /// The prompt handler, remembering cancelled logins ([`Declined`]).
    fn prompter(&self) -> Option<Arc<dyn PromptHandler>> {
        let inner = self.prompts.read().clone()?;
        let background = BACKGROUND.with(std::cell::Cell::get);
        Some(Arc::new(Declined { inner, declined: self.declined.clone(), background }))
    }

    pub fn settings(&self) -> Settings {
        self.settings.read().clone()
    }

    pub fn set_settings(&self, settings: Settings) {
        *self.settings.write() = settings;
    }

    /// The handler of interactive mode; without one, svn runs non-interactively.
    pub fn set_prompt_handler(&self, handler: Option<Arc<dyn PromptHandler>>) {
        *self.prompts.write() = handler;
    }

    /// The configured `svn`, else the one on `PATH` or in a usual install folder.
    pub fn executable(&self) -> IdeResult<PathBuf> {
        executable(&self.settings.read())
    }

    /// Major and minor version of the configured `svn`.
    pub fn version(&self) -> IdeResult<(u32, u32)> {
        version_of(&self.executable()?)
    }
}

thread_local! {
    static BACKGROUND: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Runs `f` as a read the user did not start (the branch widget's list): it does not ask again
/// for a login the user cancelled a moment ago ([`Declined`]). Everything else is the user's.
pub fn in_background<T>(f: impl FnOnce() -> T) -> T {
    struct Restore(bool);
    impl Drop for Restore {
        fn drop(&mut self) {
            BACKGROUND.with(|b| b.set(self.0));
        }
    }
    let _restore = Restore(BACKGROUND.with(|b| b.replace(true)));
    f()
}

/// Runs `f` with every svn command of this thread signing in as `username`
/// (`--username`, `--password-from-stdin`): the retry after a login failure in
/// non-interactive mode. svn stores the login as it does in a terminal.
pub fn with_credentials<T>(username: &str, password: &str, f: impl FnOnce() -> T) -> T {
    /// Puts the previous login back, also when `f` panics.
    struct Restore(Option<(String, String)>);
    impl Drop for Restore {
        fn drop(&mut self) {
            CREDENTIALS.with(|c| *c.borrow_mut() = self.0.take());
        }
    }
    let _restore = Restore(CREDENTIALS.with(|c| c.replace(Some((username.to_owned(), password.to_owned())))));
    f()
}

fn executable(settings: &Settings) -> IdeResult<PathBuf> {
    match settings.executable.clone().filter(|p| !p.as_os_str().is_empty()) {
        Some(path) => Ok(path),
        None => detect().ok_or_else(|| IdeError::missing_tool("svn")),
    }
}

pub fn detect() -> Option<PathBuf> {
    which::which("svn").ok().or_else(|| {
        [
            r"C:\Program Files\TortoiseSVN\bin\svn.exe",
            r"C:\Program Files\SlikSvn\bin\svn.exe",
            r"C:\Program Files\VisualSVN Server\bin\svn.exe",
            "/opt/homebrew/bin/svn",
            "/usr/local/bin/svn",
            "/opt/local/bin/svn",
            "/usr/bin/svn",
        ]
        .iter()
        .map(PathBuf::from)
        .find(|p| p.is_file())
    })
}

/// `svn --version --quiet` of `exe` as (major, minor), cached.
pub(crate) fn version_of(exe: &Path) -> IdeResult<(u32, u32)> {
    if let Some((_, v)) = VERSIONS.lock().iter().find(|(p, _)| p == exe) {
        return Ok(*v);
    }
    let mut cmd = Command::new(exe);
    cmd.current_dir(std::env::temp_dir()).args(["--version", "--quiet"]);
    locale(&mut cmd);
    let out = exec(cmd, None, None, LOCAL, None, None)?;
    let text = String::from_utf8_lossy(&out);
    let version = parse_version(&text)
        .ok_or_else(|| IdeError::internal(format!("unexpected `svn --version` output: {}", text.trim())))?;
    VERSIONS.lock().push((exe.to_path_buf(), version));
    Ok(version)
}

pub(crate) fn parse_version(text: &str) -> Option<(u32, u32)> {
    let mut parts = text.trim().split('.');
    Some((parts.next()?.parse().ok()?, parts.next()?.parse().ok()?))
}

pub fn args<I: IntoIterator<Item = S>, S: AsRef<OsStr>>(items: I) -> Vec<OsString> {
    items.into_iter().map(|s| s.as_ref().to_owned()).collect()
}

/// A path as a command argument. The last `@` of an argument starts a peg
/// revision, so `a@b.txt` must be written `a@b.txt@`; adding the `@` to every
/// path keeps that case from being special.
pub fn target(path: &Path) -> OsString {
    let mut arg = path.as_os_str().to_owned();
    arg.push("@");
    arg
}

/// A URL as a command argument: with the `@` that ends it, so an `@` inside the
/// URL is not read as a peg revision. (`svn relocate` takes its URLs as written.)
pub fn url_target(url: &str) -> OsString {
    format!("{url}@").into()
}

/// `path` pegged at `rev` (`a.txt@BASE`).
pub fn pegged(path: &Path, rev: &str) -> OsString {
    let mut arg = target(path);
    arg.push(rev);
    arg
}

/// The svn of one working copy (or of a command outside any, such as checkout).
#[derive(Clone, Debug)]
pub(crate) struct Svn {
    pub ctx: Arc<SvnContext>,
    pub cwd: PathBuf,
}

/// The configured svn, after checking it is recent enough.
fn checked_executable(settings: &Settings) -> IdeResult<PathBuf> {
    let exe = executable(settings)?;
    let (major, minor) = version_of(&exe)?;
    if (major, minor) < MIN_VERSION {
        return Err(IdeError::unavailable(format!(
            "Subversion {major}.{minor} is too old; OpenIDEA needs {}.{} or later",
            MIN_VERSION.0, MIN_VERSION.1
        ))
        .with_tool("svn"));
    }
    Ok(exe)
}

impl Svn {
    /// Fails when the context's svn is missing or too old.
    pub fn new(ctx: Arc<SvnContext>, cwd: &Path) -> IdeResult<Self> {
        checked_executable(&ctx.settings())?;
        Ok(Self { ctx, cwd: cwd.to_path_buf() })
    }

    /// Runs `svn <args>` with the context's settings and mode; its stdout on success.
    ///
    /// In non-interactive mode a rejected login is the login dialog's turn: the
    /// prompt handler is asked for a user name and password once, and the
    /// command runs again with them.
    pub fn run(&self, args: &[OsString], timeout: Duration, cancel: Option<&CancellationToken>) -> IdeResult<Vec<u8>> {
        let out = self.run_streaming(args, timeout, cancel, None)?;
        Ok(if cfg!(windows) && args.iter().any(|a| a == "--xml") { lf_lines(out) } else { out })
    }

    /// [`run`](Self::run), with each line svn writes to its output passed to `on_line` as it
    /// comes (a checkout's progress).
    pub fn run_streaming(
        &self,
        args: &[OsString],
        timeout: Duration,
        cancel: Option<&CancellationToken>,
        on_line: Option<&dyn Fn(String)>,
    ) -> IdeResult<Vec<u8>> {
        let error = match self.run_once(args, timeout, cancel, on_line) {
            Err(e) if is_login_required(&e) => e,
            result => return result,
        };
        let handler = self.ctx.prompter();
        let signing_in = CREDENTIALS.with(|c| c.borrow().is_some());
        let (Some(handler), false, false) = (handler, interactive(&self.ctx.settings()), signing_in) else {
            return Err(error);
        };
        // The repository URL svn names, if any, tells the user which login this is.
        let realm = error.message.split('\'').nth(1).unwrap_or_default().to_owned();
        let never = CancellationToken::new();
        let until = cancel.unwrap_or(&never);
        let Some(username) = handler.answer_until(&Prompt::Username { realm: realm.clone() }, until) else {
            return Err(IdeError::cancelled());
        };
        let Some(password) = handler.answer_until(&Prompt::Password { realm, username: username.clone() }, until)
        else {
            return Err(IdeError::cancelled());
        };
        with_credentials(&username, &password, || self.run_once(args, timeout, cancel, on_line))
    }

    fn run_once(
        &self,
        args: &[OsString],
        timeout: Duration,
        cancel: Option<&CancellationToken>,
        on_line: Option<&dyn Fn(String)>,
    ) -> IdeResult<Vec<u8>> {
        let settings = self.ctx.settings();
        let exe = checked_executable(&settings)?;
        // Options of every command go right after the subcommand, ahead of a `--` in `args`.
        let mut argv: Vec<OsString> = Vec::new();
        if let Some(dir) = &settings.config_dir {
            argv.push("--config-dir".into());
            argv.push(dir.into());
        }
        let mut stdin = None;
        if let Some((username, password)) = CREDENTIALS.with(|c| c.borrow().clone()) {
            if version_of(&exe)? < PASSWORD_FROM_STDIN {
                return Err(IdeError::unavailable(format!(
                    "signing in from OpenIDEA needs Subversion {}.{} or later",
                    PASSWORD_FROM_STDIN.0, PASSWORD_FROM_STDIN.1
                ))
                .with_tool("svn"));
            }
            argv.extend(crate::cli::args(["--username", &username, "--password-from-stdin"]));
            // svn reads the line up to APR's line end, CRLF on Windows (an LF would stay in it).
            stdin = Some(format!("{password}{}", if cfg!(windows) { "\r\n" } else { "\n" }));
        }
        let prompts = self.ctx.prompter().filter(|_| interactive(&settings) && stdin.is_none());
        argv.push(if prompts.is_some() { "--force-interactive" } else { "--non-interactive" }.into());
        let split = args.len().min(1);
        let argv: Vec<OsString> =
            args[..split].iter().cloned().chain(argv).chain(args[split..].iter().cloned()).collect();
        // A name svn would get as `?` fails here, saying why, not in svn as "not found": the
        // command's own and the options added here (configuration folder, user name). The
        // password is checked too, without being repeated in the message.
        if native_encoding() != encoding_rs::UTF_8 {
            for arg in &argv {
                native_bytes(&arg.to_string_lossy())?;
            }
        }
        let input = stdin.as_deref().map(|password| password_input(password, native_encoding())).transpose()?;
        let mut cmd = Command::new(&exe);
        cmd.current_dir(&self.cwd).args(&argv);
        for (key, value) in &settings.env {
            cmd.env(key, value);
        }
        locale(&mut cmd);
        exec(cmd, input.as_deref(), prompts, timeout, cancel, on_line)
    }
}

/// What svn reads for `password` (with its line end): the bytes of the code page svn reads its
/// input in (the system's on Windows), the very ones checked; refused, without repeating it,
/// when the code page cannot hold it.
fn password_input(password: &str, encoding: &'static encoding_rs::Encoding) -> IdeResult<Vec<u8>> {
    native_bytes_in(password, encoding).map_err(|_| {
        IdeError::invalid(format!(
            "svn on Windows reads the password in the system code page ({}), which cannot hold it",
            encoding.name()
        ))
        .with_tool("svn")
    })
}

fn exec(
    mut cmd: Command,
    input: Option<&[u8]>,
    prompts: Option<Arc<dyn PromptHandler>>,
    timeout: Duration,
    cancel: Option<&CancellationToken>,
    on_line: Option<&dyn Fn(String)>,
) -> IdeResult<Vec<u8>> {
    // Only what this command does counts: a kill before (a checkout, a discovery) is no news.
    KILLED.with(|k| k.set(false));
    let piped_stdin = input.is_some() || prompts.is_some();
    cmd.stdin(if piped_stdin { Stdio::piped() } else { Stdio::null() }).stdout(Stdio::piped()).stderr(Stdio::piped());
    // Interactive svn must not find the app's terminal: it would prompt there, not on its pipes.
    prepare(if prompts.is_some() { own_session(&mut cmd) } else { own_group(&mut cmd) });
    let mut child = cmd.spawn().map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound { IdeError::missing_tool("svn") } else { IdeError::from(e) }
    })?;
    let mut stdin = child.stdin.take();
    if let (Some(text), Some(pipe)) = (input, stdin.as_mut()) {
        // A command that fails early closes its end; its message is the error then.
        let _ = pipe.write_all(text);
    }
    if prompts.is_none() {
        stdin = None;
    }
    // Output as it comes: it keeps the command alive (the timeout counts silence, so a long
    // checkout that keeps reporting is never cut off) and reaches `on_line`.
    let (out_tx, out_rx) = mpsc::channel::<Vec<u8>>();
    let stdout = child.stdout.take().map(|mut pipe| {
        std::thread::spawn(move || {
            let mut buf = [0u8; 8192];
            while let Ok(n) = pipe.read(&mut buf) {
                if n == 0 || out_tx.send(buf[..n].to_vec()).is_err() {
                    break;
                }
            }
        })
    });
    let mut out = Vec::new();
    let mut line_start = 0;
    let take_output = |chunk: Vec<u8>, out: &mut Vec<u8>, line_start: &mut usize| {
        out.extend_from_slice(&chunk);
        if let Some(on_line) = on_line {
            while let Some(end) = out[*line_start..].iter().position(|b| *b == b'\n') {
                let line = String::from_utf8_lossy(&out[*line_start..*line_start + end]).trim_end().to_owned();
                *line_start += end + 1;
                if !line.is_empty() {
                    on_line(line);
                }
            }
        }
    };
    let (tx, rx) = mpsc::channel::<Vec<u8>>();
    if let Some(mut pipe) = child.stderr.take() {
        std::thread::spawn(move || {
            let mut buf = [0u8; 4096];
            while let Ok(n) = pipe.read(&mut buf) {
                if n == 0 || tx.send(buf[..n].to_vec()).is_err() {
                    break;
                }
            }
        });
    }
    let mut stderr = Prompter::default();
    let mut deadline = Instant::now() + timeout;
    let mut heard = Instant::now();
    let status = loop {
        while let Ok(chunk) = out_rx.try_recv() {
            take_output(chunk, &mut out, &mut line_start);
            deadline = deadline.max(Instant::now() + timeout);
        }
        while let Ok(chunk) = rx.try_recv() {
            stderr.push(&chunk);
            heard = Instant::now();
            deadline = deadline.max(Instant::now() + timeout);
            let Some(prompt) = stderr.prompt() else { continue };
            let asked = Instant::now();
            let never = CancellationToken::new();
            let answer = prompts.as_ref().and_then(|handler| handler.answer_until(&prompt, cancel.unwrap_or(&never)));
            deadline += asked.elapsed();
            match (answer, stdin.as_mut()) {
                (Some(answer), Some(pipe)) => {
                    let _ = pipe.write_all(format!("{answer}\n").as_bytes()).and_then(|_| pipe.flush());
                }
                // Cancelled at a prompt: svn reads the end of its input and stops by itself
                // (no lock is taken while it asks); stopped only if it does not.
                _ => {
                    drop(stdin.take());
                    let asked_to_end = Instant::now();
                    while child.try_wait()?.is_none() {
                        if asked_to_end.elapsed() >= KILL_GRACE {
                            stop(&mut child);
                            break;
                        }
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    return Err(IdeError::cancelled());
                }
            }
        }
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if cancel.is_some_and(CancellationToken::is_cancelled) {
            stop(&mut child);
            return Err(IdeError::cancelled());
        }
        if Instant::now() >= deadline {
            stop(&mut child);
            return Err(IdeError::new(ErrorKind::TimedOut, "svn wrote nothing for too long").with_tool("svn"));
        }
        // A question nobody here can answer (a keyring's own prompt): fail with its text
        // instead of waiting for the timeout.
        if prompts.is_some()
            && heard.elapsed() >= UNKNOWN_PROMPT
            && let Some(question) = stderr.unanswered()
        {
            stop(&mut child);
            return Err(IdeError::unavailable(format!("svn asks something OpenIDEA cannot answer: {question}"))
                .with_tool("svn"));
        }
        std::thread::sleep(Duration::from_millis(10));
    };
    drop(stdin);
    if let Some(reader) = stdout {
        let _ = reader.join();
    }
    while let Ok(chunk) = out_rx.try_recv() {
        take_output(chunk, &mut out, &mut line_start);
    }
    let stdout = out;
    // The reader thread ends with the pipe; whatever it has not sent yet is the error's tail.
    while let Ok(chunk) = rx.recv_timeout(Duration::from_millis(200)) {
        stderr.push(&chunk);
    }
    // The error is what svn said after the last prompt it asked: the answered prompts are no part of it.
    if status.success() { Ok(stdout) } else { Err(classify(&String::from_utf8_lossy(&stderr.all[stderr.seen..]))) }
}

/// English messages for matching, a UTF-8 character set for paths.
fn locale(cmd: &mut Command) {
    cmd.env_remove("LC_ALL").env_remove("LANGUAGE").env("LC_MESSAGES", "C").env("LC_CTYPE", utf8_locale());
}

/// A UTF-8 locale this machine has: the user's own when it is one, else one of `locale -a`.
fn utf8_locale() -> &'static str {
    static LOCALE: OnceLock<String> = OnceLock::new();
    LOCALE.get_or_init(|| {
        let utf8 = |name: &str| {
            let name = name.to_ascii_lowercase();
            name.contains("utf-8") || name.contains("utf8")
        };
        if let Some(own) = ["LC_ALL", "LC_CTYPE", "LANG"].iter().filter_map(|k| std::env::var(k).ok()).find(|v| utf8(v))
        {
            return own;
        }
        if cfg!(target_os = "macos") {
            return "en_US.UTF-8".into();
        }
        // `C.UTF-8` is missing from older glibc: take what is installed.
        let installed =
            Command::new("locale").arg("-a").output().map(|o| String::from_utf8_lossy(&o.stdout).into_owned());
        pick_utf8_locale(&installed.unwrap_or_default()).unwrap_or_else(|| "C.UTF-8".into())
    })
}

/// The preferred UTF-8 locale among the lines of `locale -a`.
fn pick_utf8_locale(installed: &str) -> Option<String> {
    let names: Vec<&str> = installed.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
    let find = |wanted: &str| {
        names.iter().find(|n| n.to_ascii_lowercase().replace('-', "") == wanted.to_ascii_lowercase().replace('-', ""))
    };
    find("C.UTF-8")
        .or_else(|| find("en_US.UTF-8"))
        .or_else(|| names.iter().find(|n| n.to_ascii_lowercase().replace('-', "").ends_with("utf8")))
        .map(|n| (*n).to_owned())
}

/// svn's stderr as it arrives, and the prompt its unfinished last line is.
#[derive(Default)]
struct Prompter {
    all: Vec<u8>,
    /// Where the text not yet looked at for a prompt starts.
    seen: usize,
    /// The last `Authentication realm:` svn printed: a password prompt after a user name
    /// prompt belongs to it without repeating it.
    realm: String,
}

impl Prompter {
    fn push(&mut self, chunk: &[u8]) {
        self.all.extend_from_slice(chunk);
    }

    /// The unfinished last line of stderr that [`prompt`](Self::prompt) did not recognize.
    fn unanswered(&self) -> Option<String> {
        let text = String::from_utf8_lossy(&self.all[self.seen..]);
        let last = text.rsplit('\n').next().unwrap_or_default();
        (!last.trim().is_empty()).then(|| last.trim().to_owned())
    }

    /// The prompt svn is waiting on, once per prompt.
    fn prompt(&mut self) -> Option<Prompt> {
        let text = String::from_utf8_lossy(&self.all[self.seen..]).into_owned();
        let mut prompt = parse_prompt(&text)?;
        self.seen = self.all.len();
        match &mut prompt {
            Prompt::Username { realm }
            | Prompt::Password { realm, .. }
            | Prompt::ClientCertificate { realm }
            | Prompt::ClientCertificatePassphrase { realm, .. } => {
                if realm.is_empty() {
                    realm.clone_from(&self.realm);
                } else {
                    self.realm.clone_from(realm);
                }
            }
            Prompt::ServerCertificate { .. } | Prompt::StorePlaintext { .. } => {}
        }
        Some(prompt)
    }
}

/// The prompt `text` (stderr since the last prompt) ends with: svn prints a
/// prompt without a line break and waits.
pub(crate) fn parse_prompt(text: &str) -> Option<Prompt> {
    let (before, last) = text.rsplit_once('\n').unwrap_or(("", text));
    let realm =
        before.lines().rev().find_map(|l| l.strip_prefix("Authentication realm: ")).unwrap_or_default().to_owned();
    let quoted = |prefix: &str| last.strip_prefix(prefix)?.strip_suffix("': ").map(str::to_owned);
    if last == "Username: " {
        return Some(Prompt::Username { realm });
    }
    if let Some(username) = quoted("Password for '") {
        return Some(Prompt::Password { realm, username });
    }
    if let Some(file) = quoted("Passphrase for '") {
        return Some(Prompt::ClientCertificatePassphrase { realm, file });
    }
    if last == "Client certificate filename: " {
        return Some(Prompt::ClientCertificate { realm });
    }
    if last.starts_with("(R)eject") && last.ends_with("? ") {
        let start = before.rfind("Error validating server certificate for '")?;
        let details = &before[start..];
        let url = details.split('\'').nth(1).unwrap_or_default().to_owned();
        return Some(Prompt::ServerCertificate {
            url,
            details: details.trim_end().to_owned(),
            permanent: last.contains("(p)ermanently"),
        });
    }
    if (last.starts_with("Store ") && last.ends_with("(yes/no)? ")) || last == "Please type 'yes' or 'no': " {
        return Some(Prompt::StorePlaintext { details: before.trim().to_owned() });
    }
    None
}

// svn error codes (`svn: E170001: …`), from subversion/include/svn_error_codes.h and APR.
const AUTH: &[u32] = &[170001, 215004];
/// The login worked; the server refuses this path to it.
const FORBIDDEN: &[u32] = &[175013, 220001];
const CERTIFICATE: &[u32] = &[230001];
/// Connection failures; 7300xx and 731001 are how svn on Windows reports refused, reset,
/// unreachable and unknown hosts (without an E170013 line in svn 1.8).
const UNREACHABLE: &[u32] =
    &[170013, 175012, 210002, 670002, 670008, 120108, 60, 61, 51, 54, 65, 730054, 730061, 730065, 731001];
const NOT_WORKING_COPY: &[u32] = &[155007];
const FORMAT: &[u32] = &[155021, 155036];
const WC_LOCKED: &[u32] = &[155004, 155037];
const FILE_LOCKED: &[u32] = &[160035, 160037, 160038, 160039, 195022];
const CONFLICT: &[u32] = &[155015];
const OUT_OF_DATE: &[u32] = &[155011, 160024, 160028, 170004];
/// The path does not exist there: unversioned, not found at that revision, no pristine yet.
/// E200009 ("some targets don't exist", but also "illegal target") and E170000 (a URL
/// "non-existent in revision", but also an illegal URL) are not enough on their own.
const ABSENT: &[u32] = &[200005, 155010, 160013, 195012];

/// The `E`/`W` codes of svn's stderr, in order.
pub(crate) fn codes(stderr: &str) -> Vec<u32> {
    stderr
        .lines()
        .filter_map(|line| {
            let rest = line.trim().strip_prefix("svn: ")?;
            let rest = rest.strip_prefix("warning: ").unwrap_or(rest);
            let (code, _) = rest.split_once(':')?;
            let digits = code.strip_prefix('E').or_else(|| code.strip_prefix('W'))?;
            (digits.len() == 6).then(|| digits.parse().ok()).flatten()
        })
        .collect()
}

pub(crate) fn classify(stderr: &str) -> IdeError {
    let codes = codes(stderr);
    let message = stderr
        .lines()
        .map(|l| l.trim().trim_start_matches("svn: "))
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    let any = |list: &[u32]| codes.iter().any(|c| list.contains(c));
    let tool = |kind: ErrorKind, text: String| IdeError::new(kind, text).with_tool("svn");
    if any(CERTIFICATE) {
        return tool(ErrorKind::Unavailable, format!("Subversion server certificate is not trusted: {message}"));
    }
    if any(AUTH) {
        return tool(ErrorKind::Unavailable, format!("{LOGIN_REQUIRED}: {message}"));
    }
    if any(FORBIDDEN) {
        return tool(ErrorKind::PermissionDenied, format!("the Subversion server denies access: {message}"));
    }
    if any(UNREACHABLE) {
        return tool(ErrorKind::Unavailable, format!("Subversion server is unreachable: {message}"));
    }
    if any(NOT_WORKING_COPY) {
        // A path outside every working copy: a failure, not an absent file.
        return IdeError::not_found(format!("not a Subversion working copy: {message}")).with_tool("svn");
    }
    if any(FORMAT) {
        return tool(
            ErrorKind::Unavailable,
            format!("the working copy format does not match this svn client (run `svn upgrade`): {message}"),
        );
    }
    if any(WC_LOCKED) {
        return tool(
            ErrorKind::Unavailable,
            format!(
                "the working copy is locked: another svn command is using it (try again when it is done), \
                 or one was interrupted (run Cleanup): {message}"
            ),
        );
    }
    if any(FILE_LOCKED) {
        return tool(ErrorKind::PermissionDenied, message);
    }
    if any(CONFLICT) {
        return tool(ErrorKind::InvalidInput, format!("resolve the conflicts first: {message}"));
    }
    if any(OUT_OF_DATE) {
        return tool(ErrorKind::InvalidInput, format!("out of date; update the working copy first: {message}"));
    }
    // Messages are read with LC_MESSAGES=C.
    let absent_text =
        ["non-existent", "doesn't exist", "don't exist", "no pristine version"].iter().any(|t| message.contains(t));
    if any(ABSENT) || (any(&[170000, 200009]) && absent_text) {
        return IdeError::not_found(message);
    }
    tool(ErrorKind::Internal, message)
}

const LOGIN_REQUIRED: &str = "Subversion login required";

/// True when [`classify`] reported a missing or rejected login: show a login
/// dialog and retry inside [`with_credentials`].
pub fn is_login_required(error: &IdeError) -> bool {
    error.message.starts_with(LOGIN_REQUIRED)
}

/// True for "that path is not there" (as opposed to a missing `svn`).
pub(crate) fn is_absent(error: &IdeError) -> bool {
    error.kind == ErrorKind::NotFound && error.data.is_none()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_password_is_sent_in_the_code_page_it_was_checked_in() {
        let western = encoding_rs::WINDOWS_1252;
        assert_eq!(password_input("café\r\n", western).unwrap(), b"caf\xe9\r\n");
        assert_eq!(password_input("café\n", encoding_rs::UTF_8).unwrap(), "café\n".as_bytes());
        let err = password_input("密码\r\n", western).unwrap_err();
        assert!(!err.message.contains("密码"), "{err:?}");
    }

    #[test]
    fn realms_name_their_server() {
        assert_eq!(server_of("<svn://h:3690> Test"), "svn://h:3690");
        assert_eq!(server_of("svn://h:3690/repo/trunk"), "svn://h:3690");
        assert_eq!(server_of("<https://h:443> Realm"), "https://h:443");
        assert_eq!(server_of("plain"), "plain");
    }

    #[test]
    fn names_outside_the_code_page_svn_reads_in_are_refused() {
        let western = encoding_rs::WINDOWS_1252;
        assert_eq!(native_bytes_in("café.txt", western).unwrap(), b"caf\xe9.txt");
        let err = native_bytes_in("中文 名字.txt", western).unwrap_err();
        assert!(err.message.contains("windows-1252") && err.message.contains("UTF-8"), "{err:?}");
        assert_eq!(native_bytes_in("中文 名字.txt", encoding_rs::GBK).unwrap().len(), 13);
        assert!(native_bytes_in("emoji 🚀", encoding_rs::GBK).is_err());
        assert_eq!(native_bytes_in("中文", encoding_rs::UTF_8).unwrap(), "中文".as_bytes());
    }

    #[test]
    fn windows_text_output_ends_lines_in_lf() {
        assert_eq!(lf_lines(b"<msg>subject\r\n\r\nbody</msg>\r\n".to_vec()), b"<msg>subject\n\nbody</msg>\n");
        assert_eq!(lf_lines(b"a\rb\n".to_vec()), b"a\rb\n", "a lone CR stays");
    }

    /// A kill recorded for an earlier command is not this one's. (Review N6.)
    #[cfg(unix)]
    #[test]
    fn a_command_that_ends_on_its_own_was_not_killed() {
        KILLED.with(|k| k.set(true));
        exec(Command::new("true"), None, None, Duration::from_secs(10), None, None).unwrap();
        assert!(!take_killed());
    }

    #[test]
    fn classifies_real_failures() {
        let auth = "svn: E215004: Authentication failed and interactive prompting is disabled; see the --force-interactive option\nsvn: E215004: No more credentials or we tried too many times.\nAuthentication failed\n";
        assert!(is_login_required(&classify(auth)));
        let gone = "svn: E170013: Unable to connect to a repository at URL 'svn://nonexistent.invalid/x'\nsvn: E670008: Unknown hostname 'nonexistent.invalid'\n";
        assert!(classify(gone).message.starts_with("Subversion server is unreachable"));
        // svn 1.8 on Windows (IntelliJ's ServerUnavailableCallbackTest lists these).
        for code in ["E730061", "E730054", "E730065", "E731001"] {
            let windows = format!(
                "svn: {code}: Unable to connect to a repository at URL 'http://h/x'\nsvn: {code}: Error running context\n"
            );
            assert!(classify(&windows).message.starts_with("Subversion server is unreachable"), "{code}");
        }
        let locked = "svn: E195022: File '/w/a.txt' is locked in another working copy\nsvn: E160037: Cannot verify lock on path '/trunk/a.txt'; no matching lock-token available\n";
        assert_eq!(classify(locked).kind, ErrorKind::PermissionDenied);
        let conflict = "svn: E155015: Commit failed (details follow):\nsvn: E155015: Aborting commit: '/w/a.txt' remains in conflict\n";
        assert!(classify(conflict).message.starts_with("resolve the conflicts"));
        let stale = "svn: E155011: Commit failed (details follow):\nsvn: E155011: File '/w/a.txt' is out of date\nsvn: E160028: File '/trunk/a.txt' is out of date\n";
        assert!(classify(stale).message.starts_with("out of date"));
        let unversioned = "svn: warning: W200005: '/w/q.txt' is not under version control\nsvn: E200009: Could not cat all targets because some targets are not versioned\n";
        assert!(is_absent(&classify(unversioned)));
        assert_eq!(codes(unversioned), [200005, 200009]);
        assert_eq!(classify("svn: E155007: '/tmp' is not a working copy").kind, ErrorKind::NotFound);
        // Failures that only look like a missing path (review: is_absent too wide).
        assert!(!is_absent(&classify("svn: E155007: '/tmp' is not a working copy")));
        let bad_url = "svn: E200009: Illegal target for the requested operation\nsvn: E170000: Unrecognized URL scheme for 'bogus://x/y'\n";
        assert!(!is_absent(&classify(bad_url)));
        let gone = "svn: warning: W170000: URL 'file:///r/trunk/nope' non-existent in revision 1\n\nsvn: E200009: Could not display info for all targets because some targets don't exist\n";
        assert!(is_absent(&classify(gone)));
        assert!(is_absent(&classify("svn: E160013: File not found: revision 1, path '/nope'")));
        assert!(is_absent(&classify("svn: E200009: '/w/new.txt' has no pristine version until it is committed")));
        assert!(is_absent(&classify("svn: E170000: URL 'svn://h/r/trunk/gone' doesn't exist")));
        assert_eq!(classify("svn: E999999: something else").kind, ErrorKind::Internal);
        // A working copy written by a newer client (svn 1.15 cannot make one to test against).
        let newer = "svn: E155021: This client is too old to work with the working copy at\n'/w' (format 33).\n";
        assert!(classify(newer).message.contains("svn upgrade") || classify(newer).message.contains("does not match"));
        assert_eq!(classify(newer).kind, ErrorKind::Unavailable);
        let locked = "svn: E155004: Run 'svn cleanup' to remove locks\nsvn: E155004: Working copy '/w' locked.\n";
        assert!(classify(locked).message.contains("another svn command"));
    }

    #[test]
    fn a_password_prompt_keeps_the_realm_of_the_user_name_prompt() {
        let mut p = Prompter::default();
        p.push(b"Authentication realm: <svn://h:3690> Test\nUsername: ");
        assert_eq!(p.prompt(), Some(Prompt::Username { realm: "<svn://h:3690> Test".into() }));
        p.push(b"Password for 'alice': ");
        assert_eq!(
            p.prompt(),
            Some(Prompt::Password { realm: "<svn://h:3690> Test".into(), username: "alice".into() })
        );
    }

    #[test]
    fn recognizes_prompts() {
        // Captured from svn 1.15 against svnserve and a self-signed HTTPS server.
        let realm = "<svn://127.0.0.1:39690> TestRealm".to_owned();
        assert_eq!(
            parse_prompt("Authentication realm: <svn://127.0.0.1:39690> TestRealm\nPassword for 'alice': "),
            Some(Prompt::Password { realm: realm.clone(), username: "alice".into() })
        );
        assert_eq!(
            parse_prompt("Authentication realm: <svn://127.0.0.1:39690> TestRealm\nUsername: "),
            Some(Prompt::Username { realm })
        );
        assert_eq!(parse_prompt("Authentication realm: x\nUsern"), None);
        let cert = "Error validating server certificate for 'https://localhost:39691':\n - The certificate is not issued by a trusted authority. Use the\n   fingerprint to validate the certificate manually!\nCertificate information:\n - Hostname: localhost\n - Fingerprint: EF:48:DD\n(R)eject, accept (t)emporarily or accept (p)ermanently? ";
        let Some(Prompt::ServerCertificate { url, details, permanent }) = parse_prompt(cert) else { panic!() };
        assert_eq!(url, "https://localhost:39691");
        assert!(permanent && details.contains("Fingerprint: EF:48:DD"));
        let temporary = cert
            .replace("(R)eject, accept (t)emporarily or accept (p)ermanently? ", "(R)eject or accept (t)emporarily? ");
        assert!(matches!(parse_prompt(&temporary), Some(Prompt::ServerCertificate { permanent: false, .. })));
        assert!(matches!(
            parse_prompt("ATTENTION! …\nStore password unencrypted (yes/no)? "),
            Some(Prompt::StorePlaintext { .. })
        ));
        assert_eq!(parse_prompt("svn: E170013: Unable to connect\n"), None);
    }

    #[cfg(unix)]
    #[test]
    fn the_timeout_counts_silence_and_lines_come_as_written() {
        // 1.2 s of work that reports every 0.1 s, with a 0.4 s timeout: never silent that long.
        let mut cmd = Command::new("sh");
        cmd.arg("-c").arg("i=0; while [ $i -lt 12 ]; do echo \"A    file$i\"; sleep 0.1; i=$((i+1)); done");
        let lines = std::sync::Mutex::new(Vec::new());
        let on_line = |line: String| lines.lock().unwrap().push(line);
        exec(cmd, None, None, Duration::from_millis(400), None, Some(&on_line)).unwrap();
        let lines = lines.into_inner().unwrap();
        assert_eq!(lines.len(), 12);
        assert_eq!(lines[0], "A    file0");
    }

    #[cfg(unix)]
    #[test]
    fn a_command_past_its_time_is_stopped_with_its_children() {
        let dir = tempfile::tempdir().unwrap();
        let pid_file = dir.path().join("child.pid");
        let mut cmd = Command::new("sh");
        cmd.arg("-c").arg(format!("sleep 30 & echo $! > '{}'; wait", pid_file.display()));
        let started = Instant::now();
        let err = exec(cmd, None, None, Duration::from_millis(300), None, None).unwrap_err();
        assert_eq!(err.kind, ErrorKind::TimedOut, "{err:?}");
        assert!(started.elapsed() < Duration::from_secs(5), "{:?}", started.elapsed());
        let pid = std::fs::read_to_string(&pid_file).unwrap();
        std::thread::sleep(Duration::from_millis(200));
        let alive = Command::new("kill").args(["-0", pid.trim()]).status().unwrap().success();
        assert!(!alive, "the child svn started (ssh) is stopped too");
    }

    #[test]
    fn pegs_every_path() {
        assert_eq!(target(Path::new("/w/a@b.txt")), "/w/a@b.txt@");
        assert_eq!(pegged(Path::new("/w/a.txt"), "BASE"), "/w/a.txt@BASE");
        assert_eq!(parse_version("1.15.0\n"), Some((1, 15)));
        assert_eq!(url_target("svn+ssh://ann@host/repo/a@b"), "svn+ssh://ann@host/repo/a@b@");
    }

    #[test]
    fn picks_an_installed_utf8_locale() {
        assert_eq!(pick_utf8_locale("C\nC.utf8\nPOSIX\nen_US.utf8\n").as_deref(), Some("C.utf8"));
        assert_eq!(pick_utf8_locale("C\nPOSIX\nen_US.utf8\nde_DE.UTF-8\n").as_deref(), Some("en_US.utf8"));
        assert_eq!(pick_utf8_locale("C\nPOSIX\nja_JP.UTF-8\n").as_deref(), Some("ja_JP.UTF-8"));
        assert_eq!(pick_utf8_locale("C\nPOSIX\n"), None);
    }

    #[test]
    fn restores_the_login_after_a_panic() {
        let caught = std::panic::catch_unwind(|| with_credentials("ann", "secret", || panic!("boom")));
        assert!(caught.is_err());
        assert!(CREDENTIALS.with(|c| c.borrow().is_none()));
        let forbidden = classify("svn: E175013: Access to '/svn/x' forbidden");
        assert_eq!(forbidden.kind, ErrorKind::PermissionDenied);
        assert!(!is_login_required(&forbidden));
    }
}
