//! Thin wrapper around the `git` executable used for every mutating operation.

use ide_core::process::{own_group, terminate_tree};
use ide_core::{CancellationToken, IdeError, IdeResult};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::OnceLock;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::mpsc;
use std::time::{Duration, Instant};

/// How long a cancelled git's process group (remote helpers, `ssh`, credential helpers) gets
/// to exit on `SIGTERM` before `SIGKILL`: git removes its `index.lock` on `SIGTERM`.
const KILL_GRACE: Duration = Duration::from_millis(20);
/// Longest the wait for a captured child sleeps before it looks at cancellation again.
const POLL: Duration = Duration::from_millis(20);
/// A throwaway index file in the repository's Git directory.
pub(crate) struct TempIndex(PathBuf);

impl TempIndex {
    pub(crate) fn new(repo: &crate::Repo) -> Self {
        static SEQ: AtomicU32 = AtomicU32::new(0);
        let n = SEQ.fetch_add(1, Ordering::Relaxed);
        Self(repo.git_dir.join(format!("openidea-index-{}-{n}", std::process::id())))
    }

    pub(crate) fn env(&self) -> [(&'static str, &std::ffi::OsStr); 1] {
        [("GIT_INDEX_FILE", self.0.as_os_str())]
    }

    pub(crate) fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempIndex {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
        let _ = std::fs::remove_file(self.0.with_extension("lock"));
    }
}

/// Git executable of the user's global settings (`None` = auto-detect). Never a project's: a
/// project's repositories carry their own ([`crate::Repo::set_git_executable`]).
static DEFAULT: std::sync::RwLock<Option<PathBuf>> = std::sync::RwLock::new(None);

/// Sets (or clears, with `None` / an empty path) the git executable of repositories that have
/// none of their own, from the global settings only.
pub fn set_default_git_executable(path: Option<&Path>) {
    let path = path.filter(|p| !p.as_os_str().is_empty()).map(Path::to_path_buf);
    *DEFAULT.write().unwrap_or_else(|e| e.into_inner()) = path;
}

/// Environment that routes credential prompts (`ssh` passphrases and host keys,
/// HTTPS user names and passwords) to the UI; empty = prompts fail.
static ASKPASS: std::sync::RwLock<Vec<(String, String)>> = std::sync::RwLock::new(Vec::new());

pub fn set_askpass_env(env: Vec<(String, String)>) {
    *ASKPASS.write().unwrap_or_else(|e| e.into_inner()) = env;
}

/// The environment [`set_askpass_env`] installed, for other tools that start `ssh`
/// (`svn+ssh://`).
pub fn askpass_env() -> Vec<(String, String)> {
    ASKPASS.read().unwrap_or_else(|e| e.into_inner()).clone()
}

/// Called once per git child with its id, success flag, and stderr.
pub type GitCommandObserver = std::sync::Arc<dyn Fn(u64, bool, &str) + Send + Sync>;

static COMMAND_OBSERVER: std::sync::RwLock<Option<(&'static str, GitCommandObserver)>> = std::sync::RwLock::new(None);

/// Installs the completion observer and the environment variable carrying each
/// child's unique id to its credential helper.
pub fn set_git_command_observer(env_name: &'static str, observer: GitCommandObserver) {
    *COMMAND_OBSERVER.write().unwrap_or_else(|e| e.into_inner()) = Some((env_name, observer));
}

struct CommandSession {
    id: u64,
    observer: Option<GitCommandObserver>,
}

impl CommandSession {
    fn start(cmd: &mut Command) -> Self {
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
        let id = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let hook = COMMAND_OBSERVER.read().unwrap_or_else(|e| e.into_inner()).clone();
        let observer = hook.map(|(env_name, observer)| {
            cmd.env(env_name, id.to_string());
            observer
        });
        Self { id, observer }
    }

    fn finish(&mut self, success: bool, stderr: &str) {
        if let Some(observer) = self.observer.take() {
            observer(self.id, success, stderr);
        }
    }
}

impl Drop for CommandSession {
    fn drop(&mut self) {
        // Cancellation or an I/O error discards only this child's pending answers.
        self.finish(false, "");
    }
}

/// Locates the auto-detected git executable once per process.
///
/// GUI apps on macOS start with a minimal `PATH`, so a few well-known install
/// locations are probed after the `PATH` lookup.
fn detected_git() -> Option<&'static Path> {
    static GIT: OnceLock<Option<PathBuf>> = OnceLock::new();
    GIT.get_or_init(|| {
        if let Some(explicit) = std::env::var_os("OPENIDEA_GIT").map(PathBuf::from).filter(|p| p.is_file()) {
            return Some(explicit);
        }
        #[cfg(windows)]
        let prefer_real = |found: PathBuf| prefer_real_git(found, Path::is_file);
        #[cfg(not(windows))]
        let prefer_real = |found: PathBuf| found;
        if let Ok(found) = which::which("git") {
            return Some(prefer_real(found));
        }
        let candidates: &[&str] = if cfg!(windows) {
            &[r"C:\Program Files\Git\cmd\git.exe", r"C:\Program Files (x86)\Git\cmd\git.exe"]
        } else {
            &["/opt/homebrew/bin/git", "/usr/local/bin/git", "/usr/bin/git", "/bin/git"]
        };
        candidates.iter().map(PathBuf::from).find(|p| p.is_file()).map(prefer_real)
    })
    .as_deref()
}

/// Git for Windows' `cmd\git.exe` is a launcher that sets up PATH and MSYSTEM and then starts the
/// real `mingw64\bin\git.exe`, so every git call pays a second process creation (a large share
/// of a short read on Windows). Prefer the real binary beside the launcher when it exists.
#[cfg(any(windows, test))]
fn prefer_real_git(found: PathBuf, is_file: impl Fn(&Path) -> bool) -> PathBuf {
    let Some(root) = found
        .parent()
        .filter(|dir| dir.file_name().is_some_and(|name| name.eq_ignore_ascii_case("cmd")))
        .and_then(Path::parent)
        .filter(|_| found.file_name().is_some_and(|name| name.eq_ignore_ascii_case("git.exe")))
    else {
        return found;
    };
    ["mingw64/bin/git.exe", "clangarm64/bin/git.exe", "mingw32/bin/git.exe"]
        .into_iter()
        .map(|rel| root.join(rel))
        .find(|candidate| is_file(candidate))
        .unwrap_or(found)
}

/// Directories Git for Windows' launcher puts on the git child's PATH so hooks (`sh`), remotes
/// (`ssh`) and filters (`git-lfs`) resolve; added when git runs from an installation's real
/// binary directory instead of the launcher.
#[cfg(any(windows, test))]
fn git_install_dirs(binary: &Path) -> Option<Vec<PathBuf>> {
    let bin = binary.parent()?;
    if !bin.file_name()?.eq_ignore_ascii_case("bin") {
        return None;
    }
    let arch = bin.parent()?;
    if !arch
        .file_name()
        .is_some_and(|name| ["mingw64", "mingw32", "clangarm64"].iter().any(|a| name.eq_ignore_ascii_case(a)))
    {
        return None;
    }
    let root = arch.parent()?;
    Some(vec![bin.to_path_buf(), root.join("usr/bin"), root.join("bin"), root.join("cmd")])
}

/// The `MSYSTEM` the launcher sets for an installation's real binary: `MINGW64` for `mingw64\bin`.
#[cfg(any(windows, test))]
fn git_msystem(binary: &Path) -> Option<String> {
    git_install_dirs(binary)?;
    Some(binary.parent()?.parent()?.file_name()?.to_string_lossy().to_ascii_uppercase())
}

/// The auto-detected git executable, if any.
pub fn detected_git_executable() -> Option<PathBuf> {
    detected_git().map(Path::to_path_buf)
}

/// The executable of the repository this thread works in, else the default, else the detected one.
pub(crate) fn git_binary() -> IdeResult<PathBuf> {
    if let Some(own) = crate::scoped_git_executable() {
        return Ok(own.to_path_buf());
    }
    if let Some(default) = DEFAULT.read().unwrap_or_else(|e| e.into_inner()).clone() {
        return Ok(default);
    }
    detected_git()
        .map(Path::to_path_buf)
        .ok_or_else(|| IdeError::unavailable("git executable not found; install git and make sure it is on PATH"))
}

/// `git --version` of `executable` (or the default / detected one), e.g. `git version 2.44.0`.
pub fn git_version(executable: Option<&Path>) -> IdeResult<String> {
    let exe = match executable.filter(|p| !p.as_os_str().is_empty()) {
        Some(p) => p.to_path_buf(),
        None => git_binary()?,
    };
    let mut cmd = Command::new(&exe);
    cmd.env("LC_ALL", "C");
    ide_core::process::prepare_tool(&mut cmd, None).arg("--version").stdin(Stdio::null());
    let out = cmd.output().map_err(|e| IdeError::unavailable(format!("cannot run {}: {e}", exe.display())))?;
    let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if !out.status.success() || !text.starts_with("git version") {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(IdeError::invalid(format!(
            "{} is not a git executable{}",
            exe.display(),
            if err.is_empty() { String::new() } else { format!(": {err}") }
        )));
    }
    Ok(text)
}

/// `CreateProcessW` takes at most 32767 chars including the NUL; leave slack for quoting.
/// (The same limits as `ide_run::java_cmdline`'s shortened java command lines.)
pub(crate) const WINDOWS_LIMIT: usize = 32_000;
/// Linux caps one argument at 128 KiB (`MAX_ARG_STRLEN`); macOS the whole `ARG_MAX` (1 MiB, env included).
pub(crate) const UNIX_LIMIT: usize = 120_000;

/// The longest command line this platform's process spawning accepts.
pub(crate) fn command_line_limit() -> usize {
    if cfg!(windows) { WINDOWS_LIMIT } else { UNIX_LIMIT }
}

/// Slack for the program path and the `-c` options [`command`] adds.
const COMMAND_LINE_SLACK: usize = 512;

/// Budget for `base` (two quotes and one separator per argument) plus [`COMMAND_LINE_SLACK`].
pub(crate) fn base_command_line_len(base: &[&str]) -> usize {
    base.iter().map(|a| a.len() + 3).sum::<usize>() + COMMAND_LINE_SLACK
}

/// Splits `paths` into runs whose length (`base_len` plus each path, two quotes, and a separator)
/// stays within `limit`. A path that alone exceeds the remaining room still gets a batch
/// of its own, so every call makes progress; an empty list yields no batches.
pub(crate) fn batch_paths(base_len: usize, paths: &[String], limit: usize) -> Vec<&[String]> {
    let mut batches = Vec::new();
    let mut start = 0;
    while start < paths.len() {
        let mut len = base_len;
        let mut end = start;
        while end < paths.len() {
            // Windows quotes arguments containing spaces or tabs; reserve both quotes on every platform.
            let next = len + paths[end].len() + 3;
            if next > limit && end > start {
                break;
            }
            len = next;
            end += 1;
        }
        batches.push(&paths[start..end]);
        start = end;
    }
    batches
}

/// [`run`] with a list of paths appended after `--`, split into as many invocations as
/// the platform's command-line limit needs (a large rollback would otherwise fail with
/// `os error 206` on Windows). `args` must already carry `--literal-pathspecs` and
/// end with `--`; the output joins every batch's, and the first error stops the rest.
pub(crate) fn run_paths_env(
    root: &Path,
    args: &[&str],
    paths: &[String],
    stdin: Option<&[u8]>,
    env: &[(&str, &std::ffi::OsStr)],
) -> IdeResult<Output> {
    let mut out = Output { stdout: Vec::new(), stderr: Vec::new(), code: Some(0) };
    if paths.is_empty() {
        return Ok(out);
    }
    let base_len = base_command_line_len(args);
    for batch in batch_paths(base_len, paths, command_line_limit()) {
        let mut full: Vec<&str> = args.to_vec();
        full.extend(batch.iter().map(String::as_str));
        let batch = run_env(root, &full, stdin, env)?;
        out.stdout.extend(batch.stdout);
        out.stderr.extend(batch.stderr);
        out.code = batch.code;
    }
    Ok(out)
}

/// [`run_paths_env`] without extra environment variables.
pub(crate) fn run_paths(root: &Path, args: &[&str], paths: &[String]) -> IdeResult<Output> {
    run_paths_env(root, args, paths, None, &[])
}

const RESTRICTED_CONFIG: [&str; 8] = [
    "core.fsmonitor=false",
    // `git diff` writes the index back after refreshing it, and that write runs the hooks a
    // config names for `post-index-change`, which `core.hooksPath` does not reach.
    "diff.autoRefreshIndex=false",
    "hook.post-index-change.enabled=false",
    "diff.external=",
    "core.attributesFile=",
    "submodule.recurse=false",
    "log.showSignature=false",
    "safe.bareRepository=explicit",
];

/// The keys that name a signature verifier; `gpg.openpgp.program` is an alias of `gpg.program`.
const VERIFIER_KEYS: [&str; 4] = ["gpg.program", "gpg.openpgp.program", "gpg.ssh.program", "gpg.x509.program"];

/// A program path git opens directly and cannot find, as nothing exists below a regular file.
/// An empty name is not enough: Git for Windows looks it up on `PATH` and runs a file named `.exe`.
fn no_program() -> &'static std::ffi::OsStr {
    static PATH: OnceLock<std::ffi::OsString> = OnceLock::new();
    PATH.get_or_init(|| match std::env::current_exe() {
        Ok(exe) if exe.is_absolute() => exe.join("no-program").into_os_string(),
        _ => if cfg!(windows) { r"\\.\NUL\no-program" } else { NO_PROGRAM_UNIX }.into(),
    })
}

const NO_PROGRAM_UNIX: &str = "/dev/null/no-program";

/// The setting that keeps this machine's git from running hooks. An empty `core.hooksPath` is not
/// enough: git then looks for them in the root of the file system.
pub(crate) fn no_hooks() -> String {
    format!("core.hooksPath={}", no_program().to_string_lossy())
}

/// [`no_hooks`] for the git of a WSL distro.
#[cfg(windows)]
pub(crate) fn no_hooks_wsl() -> String {
    format!("core.hooksPath={NO_PROGRAM_UNIX}")
}

/// Keeps `cmd`, a git that reads a repository, from running what that repository's config names
/// for a read: the fsmonitor hook, hooks, the external diff, a signature verifier and a lazy
/// fetch. Call it before the subcommand is added. Clean and process filters have a key per
/// driver ([`filter_overrides_from`] empties those); signing, transport and credential helpers
/// are not covered.
pub fn restrict(cmd: &mut Command) {
    restrict_repository_programs(cmd);
    // Older Git versions ignore GIT_NO_LAZY_FETCH. Restricted reads need no transports.
    cmd.env("GIT_ALLOW_PROTOCOL", "");
}

fn restrict_repository_programs(cmd: &mut Command) {
    for setting in RESTRICTED_CONFIG {
        cmd.arg("-c").arg(setting);
    }
    cmd.arg("-c").arg(no_hooks());
    for key in VERIFIER_KEYS {
        let mut setting = std::ffi::OsString::from(format!("{key}="));
        setting.push(no_program());
        cmd.arg("-c").arg(setting);
    }
    cmd.env_remove("GIT_EXTERNAL_DIFF").env("GIT_NO_LAZY_FETCH", "1").env("GIT_OPTIONAL_LOCKS", "0");
}

/// Leading options for a git whose printed commit messages or names the IDE reads: each commit is
/// converted to UTF-8 from the encoding it names, instead of being printed in
/// `i18n.logOutputEncoding`, which defaults to `i18n.commitEncoding`. Not for every git: `git stash`
/// writes HEAD's subject into its own message in that encoding.
pub(crate) const UTF8_LOG_OUTPUT: [&str; 2] = ["-c", "i18n.logOutputEncoding=UTF-8"];

/// Paths relative to the repository root whatever the user's `diff.relative` is. `--no-relative`
/// says the same but needs Git 2.28; an older Git rejects it and prints `git diff`'s usage.
pub(crate) const NO_RELATIVE_DIFF: [&str; 2] = ["-c", "diff.relative=false"];

/// Adds git arguments. On Windows an MSYS2 or Cygwin `git.exe` (`msys64\usr\bin\git.exe`) expands
/// unquoted wildcards, braces and quotes itself, turning `main^{commit}` into `main^commit`,
/// `*.rs` into file names and `don't` into `dont`, so those arguments are always quoted; any
/// other `git.exe` reads them the same.
fn add_args<I, S>(cmd: &mut Command, args: I) -> &mut Command
where
    I: IntoIterator<Item = S>,
    S: AsRef<std::ffi::OsStr>,
{
    for arg in args {
        let arg = arg.as_ref();
        #[cfg(windows)]
        if let Some(quoted) = arg.to_str().and_then(quoted_against_globbing) {
            use std::os::windows::process::CommandExt;
            cmd.raw_arg(quoted);
            continue;
        }
        cmd.arg(arg);
    }
    cmd
}

/// `arg` in double quotes (the Windows command-line rules) when Cygwin would glob it unquoted.
#[cfg_attr(not(windows), allow(dead_code))]
fn quoted_against_globbing(arg: &str) -> Option<String> {
    // The characters that make Cygwin's `globify` rewrite a word.
    if !arg.starts_with('~') && !arg.contains(['?', '*', '[', '"', '\'', '(', ')', '{', '}']) {
        return None;
    }
    let mut out = String::with_capacity(arg.len() + 2);
    out.push('"');
    let mut backslashes = 0;
    for c in arg.chars() {
        match c {
            '\\' => backslashes += 1,
            '"' => {
                out.extend(std::iter::repeat_n('\\', backslashes * 2 + 1));
                backslashes = 0;
            }
            _ => {
                out.extend(std::iter::repeat_n('\\', backslashes));
                backslashes = 0;
            }
        }
        if c != '\\' {
            out.push(c);
        }
    }
    out.extend(std::iter::repeat_n('\\', backslashes * 2));
    out.push('"');
    Some(out)
}

/// Builds a `git` command with the environment every invocation needs.
pub(crate) fn command(root: &Path) -> IdeResult<Command> {
    command_with_transport(root, false)
}

fn command_with_transport(root: &Path, settings_transport: bool) -> IdeResult<Command> {
    let restricted = !crate::execution_allowed();
    let binary = if restricted {
        detected_git().ok_or_else(|| IdeError::unavailable("git executable not found"))?.to_path_buf()
    } else {
        git_binary()?
    };
    let mut cmd = Command::new(&binary);
    if restricted && settings_transport {
        restrict_repository_programs(&mut cmd);
    } else if restricted {
        restrict(&mut cmd);
    }
    cmd.current_dir(root)
        .arg("-c")
        .arg("core.quotepath=off")
        .arg("-c")
        .arg("color.ui=false")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("LC_ALL", "C")
        .env("LANG", "C")
        .env("GIT_PAGER", "cat")
        .env("GIT_EDITOR", "true")
        .env("GIT_SEQUENCE_EDITOR", "true")
        .env_remove(ide_core::process::ASKPASS_SILENT_ENV)
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE");
    for (k, v) in ASKPASS.read().unwrap_or_else(|e| e.into_inner()).iter() {
        cmd.env(k, v);
    }
    if restricted {
        ide_core::process::prepare(&mut cmd);
    } else {
        ide_core::process::prepare_tool(&mut cmd, None);
    }
    #[cfg(windows)]
    prepend_git_install_path(&mut cmd, &binary);
    Ok(cmd)
}

/// Puts Git for Windows' own directories before the inherited PATH when git runs from its real
/// binary, as the `cmd\git.exe` launcher does for the processes it starts.
#[cfg(windows)]
fn prepend_git_install_path(cmd: &mut Command, binary: &Path) {
    let Some(dirs) = git_install_dirs(binary) else { return };
    let current = cmd
        .get_envs()
        .find(|(key, _)| key.to_string_lossy().eq_ignore_ascii_case("PATH"))
        .and_then(|(_, value)| value.map(std::ffi::OsStr::to_owned))
        .or_else(|| std::env::var_os("PATH"))
        .unwrap_or_default();
    let existing: Vec<PathBuf> = std::env::split_paths(&current).collect();
    let mut paths = dirs;
    paths.retain(|dir| {
        let dir = dir.to_string_lossy();
        !existing.iter().any(|have| have.to_string_lossy().eq_ignore_ascii_case(&dir))
    });
    paths.extend(existing);
    if let Ok(joined) = std::env::join_paths(paths) {
        cmd.env("PATH", joined);
    }
    let msystem_set = cmd.get_envs().any(|(key, value)| key.eq_ignore_ascii_case("MSYSTEM") && value.is_some());
    if !msystem_set
        && std::env::var_os("MSYSTEM").is_none()
        && let Some(msystem) = git_msystem(binary)
    {
        cmd.env("MSYSTEM", msystem);
    }
}

pub(crate) struct Output {
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub code: Option<i32>,
}

impl Output {
    pub fn stdout_str(&self) -> String {
        String::from_utf8_lossy(&self.stdout).into_owned()
    }
}

/// Runs git to completion, optionally feeding `stdin`. Never fails on a non-zero exit.
pub(crate) fn run_raw(root: &Path, args: &[&str], stdin: Option<&[u8]>) -> IdeResult<Output> {
    run_raw_env(root, args, stdin, &[])
}

/// [`run_raw`] with extra environment variables (e.g. a temporary `GIT_INDEX_FILE`).
pub(crate) fn run_raw_env(
    root: &Path,
    args: &[&str],
    stdin: Option<&[u8]>,
    env: &[(&str, &std::ffi::OsStr)],
) -> IdeResult<Output> {
    run_raw_env_cancellable(root, args, stdin, env, &CancellationToken::new())
}

/// [`run_raw_env`] that stops git and its process tree when `cancel` is cancelled.
pub(crate) fn run_raw_env_cancellable(
    root: &Path,
    args: &[&str],
    stdin: Option<&[u8]>,
    env: &[(&str, &std::ffi::OsStr)],
    cancel: &CancellationToken,
) -> IdeResult<Output> {
    let first = run_raw_env_once(root, args, stdin, env, cancel)?;
    if !retryable_index_conflict(args, &first) {
        return Ok(first);
    }
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Ok(first);
        }
        std::thread::sleep(remaining.min(Duration::from_millis(50)));
        if Instant::now() >= deadline {
            return Ok(first);
        }
        let out = run_raw_env_once(root, args, stdin, env, cancel)?;
        if !retryable_index_conflict(args, &out) {
            return Ok(out);
        }
    }
}

/// git reporting that it could not replace `.git/index`: on Windows the file cannot be
/// renamed over while another process still has it open, which is no `index.lock` conflict.
const INDEX_WRITE_BLOCKED: &str = "fatal: Could not write new index file.";

fn retryable_index_conflict(args: &[&str], out: &Output) -> bool {
    // These builtins take the index lock before changing the index, worktree or refs.
    // switch folds post-checkout hook failures to exit 1, unlike checkout/restore
    // path operations, whose hooks can return 128 after files have already changed.
    // Keep commit, update-index, merge, rebase, stash and streaming operations out:
    // a lock error there can follow partial work. Interactive modes are excluded too.
    let args = args.strip_prefix(&["--literal-pathspecs"]).unwrap_or(args);
    let Some((sub, options)) = args.split_first() else { return false };
    if !matches!(*sub, "switch" | "add" | "rm" | "reset")
        || options
            .iter()
            .take_while(|arg| **arg != "--")
            .any(|arg| matches!(*arg, "-p" | "--patch" | "-i" | "--interactive" | "-e" | "--edit" | "--soft"))
        || out.code != Some(128)
        || !out.stdout.is_empty()
    {
        return false;
    }
    let stderr = String::from_utf8_lossy(&out.stderr);
    let Some(first) = stderr.lines().next() else { return false };
    if let Some(path) = first.strip_prefix("fatal: Unable to create '") {
        return path
            .strip_suffix("': File exists.")
            .is_some_and(|path| path.ends_with("/index.lock") || path.ends_with("\\index.lock"));
    }
    // `.git/index` keeps its previous entries when the new file could not replace it, so
    // rerunning is safe for the builtins that take the lock before changing anything.
    // switch may already have updated the worktree by then, and `rm` without `--cached`
    // has deleted the files before it writes the index.
    if first == INDEX_WRITE_BLOCKED {
        return match *sub {
            "switch" => false,
            "rm" => options.contains(&"--cached"),
            _ => true,
        };
    }
    false
}

fn run_raw_env_once(
    root: &Path,
    args: &[&str],
    stdin: Option<&[u8]>,
    env: &[(&str, &std::ffi::OsStr)],
    cancel: &CancellationToken,
) -> IdeResult<Output> {
    let mut cmd = command(root)?;
    for (k, v) in env {
        cmd.env(k, v);
    }
    add_args(&mut cmd, args);
    tracing::debug!(?args, "git");
    let refresh = IndexRefresh::before(root, args, env);
    let mut session = CommandSession::start(&mut cmd);
    // Uncapped, as before: a mutating command's output is its result.
    let mut out =
        capture_with_stdout(cmd, stdin, cancel, StdoutSink::Buffer { max: usize::MAX }, usize::MAX, true, "git")?;
    session.finish(out.code == Some(0), &String::from_utf8_lossy(&out.stderr));
    refresh.after();
    if diffs_outside_a_repository(args, &out)
        && let Some(reason) = untrusted(root, env)
    {
        out = Output { stdout: Vec::new(), stderr: reason, code: Some(128) };
    }
    Ok(out)
}

/// `git diff` that found no repository and fell back to comparing two paths (`--no-index`), whose
/// usage then rejects the repository options (`unknown option 'cached'`).
fn diffs_outside_a_repository(args: &[&str], out: &Output) -> bool {
    subcommand(args) == "diff"
        && !args.contains(&"--no-index")
        && out.code == Some(129)
        && String::from_utf8_lossy(&out.stderr).contains("git diff --no-index")
}

/// Git's own explanation when it doesn't trust the repository at `root` (owned by another user,
/// not listed in `safe.directory`): commands that need a repository stop with it, but `git diff`
/// treats the folder as no repository at all.
fn untrusted(root: &Path, env: &[(&str, &std::ffi::OsStr)]) -> Option<Vec<u8>> {
    let mut cmd = command(root).ok()?;
    for (k, v) in env {
        cmd.env(k, v);
    }
    let out = cmd.args(["rev-parse", "--git-dir"]).stdin(Stdio::null()).output().ok()?;
    (!out.status.success() && String::from_utf8_lossy(&out.stderr).contains("dubious ownership")).then_some(out.stderr)
}

/// `git diff` against the working tree rewrites the index when it meets files whose stat data
/// is stale (`diff.autoRefreshIndex`), even under `--no-optional-locks`. Like status's
/// write-back, that is a side effect of reading: recorded as ours, watchers don't report it as
/// a repository change. Otherwise a view that re-reads on repository changes re-triggers itself,
/// endlessly where git and gix disagree on stat data (Windows, #4792).
struct IndexRefresh(Option<(PathBuf, crate::index_writes::Stamp)>);

impl IndexRefresh {
    fn before(root: &Path, args: &[&str], env: &[(&str, &std::ffi::OsStr)]) -> Self {
        let reads_worktree = subcommand(args) == "diff"
            && !args.iter().any(|a| matches!(*a, "--cached" | "--staged" | "--no-index"))
            && !env.iter().any(|(k, _)| *k == "GIT_INDEX_FILE");
        Self(reads_worktree.then(|| index_file(root)).flatten().map(|index| {
            let stamp = crate::index_writes::stamp(&index);
            (index, stamp)
        }))
    }

    fn after(self) {
        if let Some((index, stamp)) = self.0
            && !stamp.still_holds(&index)
        {
            crate::index_writes::lock().record(&index);
        }
    }
}

/// The index of the working tree at `root`: `.git/index`, or a linked worktree's own index
/// in the gitdir its `.git` file names.
fn index_file(root: &Path) -> Option<PathBuf> {
    let dot_git = root.join(".git");
    if dot_git.is_dir() {
        return Some(dot_git.join("index"));
    }
    let text = std::fs::read_to_string(&dot_git).ok()?;
    let dir = Path::new(text.trim().strip_prefix("gitdir:")?.trim());
    Some(root.join(dir).join("index"))
}

/// Captures binary/NUL-delimited read output while allowing cancellation to kill git.
pub(crate) fn run_cancellable(root: &Path, args: &[&str], cancel: &CancellationToken) -> IdeResult<Output> {
    let out = run_cancellable_raw(root, args, cancel)?;
    if out.code == Some(0) { Ok(out) } else { Err(failure(args, &out.stderr, &out.stdout, out.code)) }
}

/// Cancellable capture preserving exit codes for commands with documented non-error states.
pub(crate) fn run_cancellable_raw(root: &Path, args: &[&str], cancel: &CancellationToken) -> IdeResult<Output> {
    run_cancellable_raw_stdin(root, args, None, cancel)
}

/// Like `run_cancellable`, feeding `stdin` to git. Revisions and paths passed through
/// `--stdin` are not bound by the command-line length limit (Windows: ~32K characters).
pub(crate) fn run_cancellable_stdin(
    root: &Path,
    args: &[&str],
    stdin: &[u8],
    cancel: &CancellationToken,
) -> IdeResult<Output> {
    let out = run_cancellable_raw_stdin(root, args, Some(stdin), cancel)?;
    if out.code == Some(0) { Ok(out) } else { Err(failure(args, &out.stderr, &out.stdout, out.code)) }
}

fn run_cancellable_raw_stdin(
    root: &Path,
    args: &[&str],
    stdin: Option<&[u8]>,
    cancel: &CancellationToken,
) -> IdeResult<Output> {
    run_capture(root, args, stdin, cancel, usize::MAX, Credentials::Interactive, &[])
}

/// Options for a `git diff` that reads the working tree in Restricted Mode: git asks a submodule
/// with changes for its own status, and for its own diff when `diff.submodule` says so, and both
/// run under the submodule's config.
pub(crate) fn submodule_guards() -> &'static [&'static str] {
    if crate::execution_allowed() { &[] } else { &["--ignore-submodules=dirty", "--submodule=short"] }
}

/// Neutralizes repository clean/process filters for a read of working-tree bytes.
/// Git still applies them with --no-ext-diff and --no-textconv.
pub(crate) fn filter_overrides(root: &Path, cancel: &CancellationToken) -> IdeResult<Vec<String>> {
    if crate::execution_allowed() {
        return Ok(Vec::new());
    }
    let config = run_bounded(root, &["config", "--null", "--list"], cancel, 4 << 20)?;
    filter_overrides_from(&config.stdout)
}

/// `-c` arguments that empty every clean and process filter in `config`, the output of
/// `git config --null --list`. Fails when one of them cannot be emptied this way: git splits
/// `-c name=value` at the first `=`, and a name that is not UTF-8 does not reach git as it is
/// on every platform.
pub fn filter_overrides_from(config: &[u8]) -> IdeResult<Vec<String>> {
    let mut overrides = Vec::new();
    for record in config.split(|b| *b == 0) {
        let key = record.split(|b| *b == b'\n').next().unwrap_or_default();
        let required = key.ends_with(b".required");
        if !key.starts_with(b"filter.") || !(key.ends_with(b".clean") || key.ends_with(b".process") || required) {
            continue;
        }
        let Some(key) = std::str::from_utf8(key).ok().filter(|key| !key.contains('=')) else {
            let key = String::from_utf8_lossy(key);
            return Err(IdeError::invalid(format!("git cannot be told to skip the filter setting `{key}`")));
        };
        overrides.push("-c".into());
        overrides.push(format!("{key}={}", if required { "false" } else { "" }));
    }
    Ok(overrides)
}

/// Cancellable capture with bounded stdout and stderr; stops git on overflow.
pub(crate) fn run_bounded(root: &Path, args: &[&str], cancel: &CancellationToken, max: usize) -> IdeResult<Output> {
    run_bounded_env(root, args, cancel, max, &[])
}

pub(crate) fn run_bounded_env(
    root: &Path,
    args: &[&str],
    cancel: &CancellationToken,
    max: usize,
    env: &[(&str, &std::ffi::OsStr)],
) -> IdeResult<Output> {
    let out = run_capture(root, args, None, cancel, max, Credentials::Interactive, env)?;
    if out.code == Some(0) { Ok(out) } else { Err(failure(args, &out.stderr, &out.stdout, out.code)) }
}

pub(crate) fn run_bounded_with_input(
    root: &Path,
    args: &[&str],
    input: &[u8],
    max: usize,
    env: &[(&str, &std::ffi::OsStr)],
) -> IdeResult<Output> {
    run_capture(root, args, Some(input), &CancellationToken::new(), max, Credentials::Saved, env)
}

/// Quiet transport that may still obtain credentials from the IDE's saved store.
pub(crate) fn run_with_saved_credentials(root: &Path, args: &[&str], cancel: &CancellationToken) -> IdeResult<Output> {
    let out = run_with_saved_credentials_raw(root, args, cancel)?;
    if out.code == Some(0) { Ok(out) } else { Err(failure(args, &out.stderr, &out.stdout, out.code)) }
}

pub(crate) fn run_with_saved_credentials_raw(
    root: &Path,
    args: &[&str],
    cancel: &CancellationToken,
) -> IdeResult<Output> {
    run_capture(root, args, None, cancel, 1 << 20, Credentials::Saved, &[])
}

/// The askpass program of a dev container, which asks the desktop.
pub const LOGIN_PROGRAM: &str = "openidea-git-askpass";

fn suppress_credential_prompts(cmd: &mut Command) {
    cmd.env("GCM_INTERACTIVE", "never");
    let ide_askpass = cmd.get_envs().any(|(key, value)| key == ide_core::process::ASKPASS_PORT_ENV && value.is_some());
    let program = cmd.get_envs().find(|(key, _)| *key == "GIT_ASKPASS");
    let program = program.map_or_else(|| std::env::var_os("GIT_ASKPASS"), |(_, value)| value.map(Into::into));
    if ide_askpass || program.is_some_and(|program| Path::new(&program).ends_with(LOGIN_PROGRAM)) {
        cmd.env(ide_core::process::ASKPASS_SILENT_ENV, "1");
    } else {
        cmd.args(["-c", "credential.interactive=false"]).env("GIT_ASKPASS", no_program());
    }
    if !ide_askpass {
        cmd.env("SSH_ASKPASS", no_program()).env("SSH_ASKPASS_REQUIRE", "never");
    }
}

pub(crate) fn settings_transport(
    root: &Path,
    args: &[&str],
    cancel: &CancellationToken,
    prompts: bool,
) -> IdeResult<Output> {
    let max = if prompts { usize::MAX } else { 1 << 20 };
    run_capture(root, args, None, cancel, max, Credentials::SettingsSync { prompts }, &[])
}

pub(crate) enum Credentials {
    SettingsSync { prompts: bool },
    Interactive,
    Saved,
}

pub(crate) fn run_capture(
    root: &Path,
    args: &[&str],
    stdin: Option<&[u8]>,
    cancel: &CancellationToken,
    max: usize,
    credentials: Credentials,
    env: &[(&str, &std::ffi::OsStr)],
) -> IdeResult<Output> {
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    let mut cmd = command_with_transport(root, matches!(credentials, Credentials::SettingsSync { .. }))?;
    match credentials {
        Credentials::Interactive | Credentials::SettingsSync { prompts: true } => {}
        Credentials::Saved | Credentials::SettingsSync { prompts: false } => suppress_credential_prompts(&mut cmd),
    }
    add_args(&mut cmd, args).envs(env.iter().copied());
    let refresh = IndexRefresh::before(root, args, env);
    let mut session = CommandSession::start(&mut cmd);
    let out = capture_command(cmd, stdin, cancel, max, "git")?;
    session.finish(out.code == Some(0), &String::from_utf8_lossy(&out.stderr));
    refresh.after();
    Ok(out)
}

enum StdoutSink<'a> {
    Buffer { max: usize },
    Lines(&'a mut (dyn FnMut(&[u8]) + Send)),
}

pub(crate) fn capture_command(
    cmd: Command,
    stdin: Option<&[u8]>,
    cancel: &CancellationToken,
    max: usize,
    program: &str,
) -> IdeResult<Output> {
    capture_with_stdout(cmd, stdin, cancel, StdoutSink::Buffer { max }, max, true, program)
}

fn capture_with_stdout(
    mut cmd: Command,
    stdin: Option<&[u8]>,
    cancel: &CancellationToken,
    stdout_sink: StdoutSink<'_>,
    stderr_max: usize,
    fail_on_stderr_overflow: bool,
    program: &str,
) -> IdeResult<Output> {
    use std::io::BufRead;
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    let overflow = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    own_group(&mut cmd);
    cmd.stdin(if stdin.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            IdeError::unavailable(format!("could not run {program}: {error}"))
        } else {
            error.into()
        }
    })?;
    let stdout_pipe = child.stdout.take().expect("piped stdout");
    let mut stderr_pipe = child.stderr.take().expect("piped stderr");
    let stdin_pipe = child.stdin.take();
    std::thread::scope(|scope| {
        let writer = match (stdin, stdin_pipe) {
            (Some(data), Some(mut pipe)) => Some(scope.spawn(move || {
                // A broken pipe just means git stopped reading early; its exit status tells the story.
                let _ = pipe.write_all(data);
            })),
            _ => None,
        };
        // When both readers finish, their senders disconnect the channel and wake the child wait.
        let (closed_tx, closed) = mpsc::channel::<()>();
        let out_closed = closed_tx.clone();
        let out_overflow = overflow.clone();
        let stdout_max = match stdout_sink {
            StdoutSink::Buffer { max } => max,
            StdoutSink::Lines(_) => stderr_max,
        };
        let stdout = scope.spawn(move || {
            let _closed_tx = out_closed;
            match stdout_sink {
                StdoutSink::Buffer { max } => {
                    let mut pipe = stdout_pipe;
                    let mut bytes = Vec::new();
                    (&mut pipe).take(max.saturating_add(1) as u64).read_to_end(&mut bytes)?;
                    if bytes.len() > max {
                        out_overflow.store(true, std::sync::atomic::Ordering::Release);
                        std::io::copy(&mut pipe, &mut std::io::sink())?;
                    }
                    Ok::<_, std::io::Error>(bytes)
                }
                StdoutSink::Lines(on_line) => {
                    let mut reader = std::io::BufReader::with_capacity(1 << 16, stdout_pipe);
                    let mut carry = Vec::new();
                    loop {
                        if cancel.is_cancelled() {
                            break;
                        }
                        let buf = reader.fill_buf()?;
                        if buf.is_empty() {
                            if !carry.is_empty() {
                                on_line(&carry);
                            }
                            break;
                        }
                        let mut consumed = 0;
                        while let Some(pos) = buf[consumed..].iter().position(|&b| b == b'\n') {
                            let end = consumed + pos + 1;
                            if carry.is_empty() {
                                on_line(&buf[consumed..end]);
                            } else {
                                carry.extend_from_slice(&buf[consumed..end]);
                                on_line(&carry);
                                carry.clear();
                            }
                            consumed = end;
                        }
                        if consumed < buf.len() {
                            carry.extend_from_slice(&buf[consumed..]);
                        }
                        let len = buf.len();
                        reader.consume(len);
                    }
                    Ok(Vec::new())
                }
            }
        });
        let err_overflow = overflow.clone();
        let stderr = scope.spawn(move || {
            let _closed_tx = closed_tx;
            let mut bytes = Vec::new();
            (&mut stderr_pipe).take(stderr_max.saturating_add(1) as u64).read_to_end(&mut bytes)?;
            if bytes.len() > stderr_max {
                if fail_on_stderr_overflow {
                    err_overflow.store(true, std::sync::atomic::Ordering::Release);
                } else {
                    bytes.truncate(stderr_max);
                }
                std::io::copy(&mut stderr_pipe, &mut std::io::sink())?;
            }
            Ok::<_, std::io::Error>(bytes)
        });
        let mut pipes_open = true;
        let mut backoff = Duration::from_micros(100);
        let status = loop {
            if cancel.is_cancelled() || overflow.load(std::sync::atomic::Ordering::Acquire) {
                terminate_tree(&mut child, KILL_GRACE);
                let _ = stdout.join();
                let _ = stderr.join();
                if let Some(w) = writer {
                    let _ = w.join();
                }
                return Err(if cancel.is_cancelled() {
                    IdeError::cancelled()
                } else {
                    IdeError::invalid(format!("{program} output exceeds {stdout_max} bytes"))
                });
            }
            if let Some(status) = child.try_wait()? {
                break status;
            }
            if pipes_open {
                // Cancellation and overflow are only noticed between wake-ups, so wait at most one
                // `POLL` for them; the pipes closing ends the wait at once.
                pipes_open = !matches!(closed.recv_timeout(POLL), Err(mpsc::RecvTimeoutError::Disconnected));
            } else {
                // Reap promptly after EOF, but back off if the child keeps running without its pipes.
                std::thread::sleep(backoff);
                backoff = (backoff * 2).min(POLL);
            }
        };
        if let Some(w) = writer {
            let _ = w.join();
        }
        let join = |thread: std::thread::ScopedJoinHandle<'_, std::io::Result<Vec<u8>>>| {
            thread
                .join()
                .map_err(|_| IdeError::internal(format!("{program} output reader panicked")))?
                .map_err(IdeError::from)
        };
        let out = Output { stdout: join(stdout)?, stderr: join(stderr)?, code: status.code() };
        if out.stdout.len() > stdout_max || (fail_on_stderr_overflow && out.stderr.len() > stderr_max) {
            return Err(IdeError::invalid(format!("{program} output exceeds {stdout_max} bytes")));
        }
        Ok(out)
    })
}

/// Hands git's stdout to `on_line` one line at a time (each with its `\n`, if any) instead
/// of holding it, for output too large to keep; cancellation kills git. Fails like
/// [`run_cancellable`] on a non-zero exit status.
pub(crate) fn run_cancellable_lines(
    root: &Path,
    args: &[&str],
    cancel: &CancellationToken,
    on_line: &mut (dyn FnMut(&[u8]) + Send),
) -> IdeResult<()> {
    const STDERR_MAX: usize = 1 << 20;
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    let mut cmd = command(root)?;
    add_args(&mut cmd, args);
    let mut session = CommandSession::start(&mut cmd);
    let out = capture_with_stdout(cmd, None, cancel, StdoutSink::Lines(on_line), STDERR_MAX, false, "git")?;
    session.finish(out.code == Some(0), &String::from_utf8_lossy(&out.stderr));
    if out.code == Some(0) { Ok(()) } else { Err(failure(args, &out.stderr, b"", out.code)) }
}

/// Runs git and maps a non-zero exit status to an error carrying git's message.
pub(crate) fn run(root: &Path, args: &[&str], stdin: Option<&[u8]>) -> IdeResult<Output> {
    let out = run_raw(root, args, stdin)?;
    if out.code == Some(0) { Ok(out) } else { Err(failure(args, &out.stderr, &out.stdout, out.code)) }
}

/// [`run`] with extra environment variables.
pub(crate) fn run_env(
    root: &Path,
    args: &[&str],
    stdin: Option<&[u8]>,
    env: &[(&str, &std::ffi::OsStr)],
) -> IdeResult<Output> {
    run_env_cancellable(root, args, stdin, env, &CancellationToken::new())
}

/// [`run_env`] that stops git and its process tree when `cancel` is cancelled.
pub(crate) fn run_env_cancellable(
    root: &Path,
    args: &[&str],
    stdin: Option<&[u8]>,
    env: &[(&str, &std::ffi::OsStr)],
    cancel: &CancellationToken,
) -> IdeResult<Output> {
    let out = run_raw_env_cancellable(root, args, stdin, env, cancel)?;
    if out.code == Some(0) { Ok(out) } else { Err(failure(args, &out.stderr, &out.stdout, out.code)) }
}

fn spawn_error(e: std::io::Error) -> IdeError {
    if e.kind() == std::io::ErrorKind::NotFound {
        IdeError::unavailable(format!("could not run git: {e}"))
    } else {
        e.into()
    }
}

pub(crate) fn failure(args: &[&str], stderr: &[u8], stdout: &[u8], code: Option<i32>) -> IdeError {
    let stderr = String::from_utf8_lossy(stderr).trim().to_string();
    let stdout = String::from_utf8_lossy(stdout).trim().to_string();
    let mut msg = if stderr.is_empty() {
        stdout.clone()
    } else {
        // Merge/rebase/stash report conflicts on stdout; keep them next to the error.
        let conflicts: Vec<&str> = stdout.lines().filter(|l| l.starts_with("CONFLICT")).collect();
        if conflicts.is_empty() { stderr } else { format!("{}\n{stderr}", conflicts.join("\n")) }
    };
    if msg.is_empty() {
        let sub = subcommand(args);
        msg = match code {
            Some(c) => format!("git {sub} failed with exit code {c}"),
            None => format!("git {sub} was terminated"),
        };
    }
    IdeError::new(classify(&msg), msg)
}

fn subcommand<'a>(args: &[&'a str]) -> &'a str {
    let mut skip_next = false;
    for a in args {
        if skip_next {
            skip_next = false;
        } else if *a == "-c" {
            skip_next = true;
        } else if !a.starts_with('-') {
            return a;
        }
    }
    "git"
}

fn classify(msg: &str) -> ide_core::error::ErrorKind {
    use ide_core::error::ErrorKind;
    let lower = msg.to_ascii_lowercase();
    if lower.contains("did not match any file")
        || lower.contains("unknown revision")
        || lower.contains("not found")
        || lower.contains("does not exist")
    {
        ErrorKind::NotFound
    } else if lower.contains("already exists") {
        ErrorKind::AlreadyExists
    } else if lower.contains("permission denied") {
        ErrorKind::PermissionDenied
    } else {
        ErrorKind::Internal
    }
}

/// Runs a (network) command, streaming every progress line to `on_output`.
///
/// Lines are split on both `\r` and `\n` so git's in-place progress counters arrive
/// as separate updates. The child (and, on Unix, its whole process group — ssh,
/// remote helpers) is killed promptly once `cancel` fires.
pub(crate) fn run_streaming(
    root: &Path,
    args: &[&str],
    cancel: &CancellationToken,
    on_output: &dyn Fn(String),
) -> IdeResult<()> {
    run_streaming_env(root, args, &[], cancel, on_output)
}

/// Also feeds machine-readable stdout to the caller, separately from progress and stderr.
pub(crate) fn run_streaming_stdout(
    root: &Path,
    args: &[&str],
    cancel: &CancellationToken,
    on_output: &dyn Fn(String),
    stdout: &mut dyn FnMut(&str),
) -> IdeResult<()> {
    run_streaming_command(root, args, &[], &|| cancel.is_cancelled(), on_output, (Stream::Stdout, stdout), false)
}

/// Also feeds Git's ref status lines on stderr to the caller.
pub(crate) fn run_streaming_stderr(
    root: &Path,
    args: &[&str],
    cancel: &CancellationToken,
    on_output: &dyn Fn(String),
    stderr: &mut dyn FnMut(&str),
    silent: bool,
) -> IdeResult<()> {
    run_streaming_command(root, args, &[], &|| cancel.is_cancelled(), on_output, (Stream::Stderr, stderr), silent)
}

/// [`run_streaming`] with extra environment variables (e.g. a sequence editor).
pub(crate) fn run_streaming_env(
    root: &Path,
    args: &[&str],
    env: &[(&str, &std::ffi::OsStr)],
    cancel: &CancellationToken,
    on_output: &dyn Fn(String),
) -> IdeResult<()> {
    run_streaming_env_until(root, args, env, &|| cancel.is_cancelled(), on_output)
}

/// Like `run_streaming_env`, with a predicate for sessions that can stop cooperatively.
pub(crate) fn run_streaming_env_until(
    root: &Path,
    args: &[&str],
    env: &[(&str, &std::ffi::OsStr)],
    should_cancel: &dyn Fn() -> bool,
    on_output: &dyn Fn(String),
) -> IdeResult<()> {
    run_streaming_command(root, args, env, should_cancel, on_output, (Stream::Stdout, &mut |_| {}), false)
}

fn run_streaming_command(
    root: &Path,
    args: &[&str],
    env: &[(&str, &std::ffi::OsStr)],
    should_cancel: &dyn Fn() -> bool,
    on_output: &dyn Fn(String),
    (capture_stream, capture): (Stream, &mut dyn FnMut(&str)),
    silent: bool,
) -> IdeResult<()> {
    if should_cancel() {
        return Err(IdeError::cancelled());
    }
    let mut cmd = command(root)?;
    for (k, v) in env {
        cmd.env(k, v);
    }
    if silent {
        suppress_credential_prompts(&mut cmd);
    }
    add_args(&mut cmd, args);
    stream_command(cmd, args, should_cancel, on_output, (capture_stream, capture))
}

/// The distro's own git through `wsl.exe`, started in `cwd` (a Linux path): a folder inside a WSL
/// distro gets that machine's git, SSH keys and configuration, not the Windows ones.
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn wsl_git_command(distro: &str, cwd: &str) -> Command {
    let mut cmd = Command::new(ide_core::wsl::EXE);
    cmd.args(["-d", distro, "--cd", cwd, "--exec", "git", "-c", "core.quotepath=off", "-c", "color.ui=false"]);
    // `WSL_UTF8`: wsl.exe's own messages (an unknown distro) in UTF-8 rather than UTF-16.
    cmd.env("GIT_TERMINAL_PROMPT", "0").env("LC_ALL", "C").env("LANG", "C").env("WSL_UTF8", "1");
    // Windows variables reach the Linux process only when WSLENV names them.
    let mut shared = std::env::var("WSLENV").unwrap_or_default();
    for name in ["GIT_TERMINAL_PROMPT", "LC_ALL", "LANG"] {
        if !shared.split(':').any(|entry| entry.split('/').next() == Some(name)) {
            if !shared.is_empty() {
                shared.push(':');
            }
            shared.push_str(name);
        }
    }
    cmd.env("WSLENV", shared);
    ide_core::process::prepare(&mut cmd);
    cmd
}

/// Streams a prepared git command (`args` are its git arguments, already added) like [`run_streaming`].
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn run_streaming_prepared(
    cmd: Command,
    args: &[&str],
    cancel: &CancellationToken,
    on_output: &dyn Fn(String),
) -> IdeResult<()> {
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    stream_command(cmd, args, &|| cancel.is_cancelled(), on_output, (Stream::Stdout, &mut |_| {}))
}

fn stream_command(
    mut cmd: Command,
    args: &[&str],
    should_cancel: &dyn Fn() -> bool,
    on_output: &dyn Fn(String),
    (capture_stream, capture): (Stream, &mut dyn FnMut(&str)),
) -> IdeResult<()> {
    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    own_group(&mut cmd);
    tracing::debug!(?args, "git (streaming)");
    let mut session = CommandSession::start(&mut cmd);
    let mut child = cmd.spawn().map_err(spawn_error)?;

    let (tx, rx) = mpsc::channel::<Event>();
    let mut readers = Vec::new();
    if let Some(out) = child.stdout.take() {
        readers.push(spawn_reader(out, tx.clone(), Stream::Stdout));
    }
    if let Some(err) = child.stderr.take() {
        readers.push(spawn_reader(err, tx.clone(), Stream::Stderr));
    }
    drop(tx);

    // Keep the tail of stderr and machine-readable failures from stdout.
    let mut stderr_tail: Vec<String> = Vec::new();
    let mut diagnostics: Vec<String> = Vec::new();
    let mut open = readers.len();
    while open > 0 {
        if should_cancel() {
            terminate_tree(&mut child, KILL_GRACE);
            for r in readers {
                let _ = r.join();
            }
            return Err(IdeError::cancelled());
        }
        match rx.recv_timeout(Duration::from_millis(40)) {
            Ok(Event::Line(stream, line)) => {
                if stream == capture_stream {
                    capture(&line);
                }
                if stream == Stream::Stderr {
                    stderr_tail.push(line.clone());
                    if stderr_tail.len() > 40 {
                        stderr_tail.remove(0);
                    }
                } else if (line.starts_with("CONFLICT") || (args.first() == Some(&"push") && line.starts_with("!\t")))
                    && diagnostics.len() < 40
                {
                    diagnostics.push(line.clone());
                }
                on_output(line);
            }
            Ok(Event::Closed) => open -= 1,
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
    // Pipes are closed; the process is exiting. Still honour cancellation while waiting.
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if should_cancel() {
            terminate_tree(&mut child, KILL_GRACE);
            return Err(IdeError::cancelled());
        }
        std::thread::sleep(Duration::from_millis(10));
    };
    for r in readers {
        let _ = r.join();
    }
    if status.success() {
        session.finish(true, &stderr_tail.join("\n"));
        return Ok(());
    }
    let relevant: Vec<&str> =
        diagnostics.iter().chain(stderr_tail.iter()).map(String::as_str).filter(|l| !is_progress_line(l)).collect();
    let msg = relevant.join("\n");
    session.finish(false, &stderr_tail.join("\n"));
    Err(failure(args, msg.as_bytes(), b"", status.code()))
}

fn is_progress_line(line: &str) -> bool {
    let progress_prefixes = [
        "remote: Counting",
        "remote: Compressing",
        "remote: Enumerating",
        "remote: Total",
        "Counting objects",
        "Compressing objects",
        "Enumerating objects",
        "Receiving objects",
        "Resolving deltas",
        "Writing objects",
        "Delta compression",
        "Unpacking objects",
    ];
    progress_prefixes.iter().any(|p| line.starts_with(p))
}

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
        let mut buf = [0u8; 8192];
        let mut pending: Vec<u8> = Vec::new();
        let flush = |pending: &mut Vec<u8>| {
            if !pending.is_empty() {
                let line = String::from_utf8_lossy(pending).trim_end().to_string();
                pending.clear();
                if !line.is_empty() {
                    let _ = tx.send(Event::Line(stream, line));
                }
            }
        };
        loop {
            match pipe.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    for &b in &buf[..n] {
                        if b == b'\n' || b == b'\r' {
                            flush(&mut pending);
                        } else {
                            pending.push(b);
                        }
                    }
                }
            }
        }
        flush(&mut pending);
        let _ = tx.send(Event::Closed);
    })
}

#[cfg(test)]
mod git_install_tests {
    use super::*;

    fn normalized(path: &Path) -> String {
        path.to_string_lossy().replace('\\', "/")
    }

    #[test]
    fn prefers_the_real_binary_next_to_the_git_for_windows_launcher() {
        let launcher = PathBuf::from("/Git/cmd/git.exe");
        let real = PathBuf::from("/Git/mingw64/bin/git.exe");
        assert_eq!(normalized(&prefer_real_git(launcher.clone(), |p| p == real)), normalized(&real));
        // Without the real binary the launcher stays.
        assert_eq!(prefer_real_git(launcher.clone(), |_| false), launcher);
        // Any other git path is left alone.
        let other = PathBuf::from("/usr/bin/git");
        assert_eq!(prefer_real_git(other.clone(), |_| true), other);
        // ARM64 Git for Windows installs its real binary under clangarm64.
        let arm = PathBuf::from("/Git/clangarm64/bin/git.exe");
        assert_eq!(normalized(&prefer_real_git(launcher, |p| p == arm)), normalized(&arm));
    }

    #[test]
    fn git_for_windows_binary_gets_its_own_directories_on_path() {
        let dirs = git_install_dirs(Path::new("/Git/mingw64/bin/git.exe")).unwrap();
        assert_eq!(
            dirs.iter().map(|d| normalized(d)).collect::<Vec<_>>(),
            ["/Git/mingw64/bin", "/Git/usr/bin", "/Git/bin", "/Git/cmd"]
        );
        assert!(git_install_dirs(Path::new("/usr/bin/git")).is_none());
        assert!(git_install_dirs(Path::new("/opt/git/git")).is_none());
        assert_eq!(git_msystem(Path::new("/Git/mingw64/bin/git.exe")).as_deref(), Some("MINGW64"));
        assert_eq!(git_msystem(Path::new("/Git/clangarm64/bin/git.exe")).as_deref(), Some("CLANGARM64"));
        assert_eq!(git_msystem(Path::new("/usr/bin/git")), None);
    }
}

#[cfg(test)]
mod glob_quoting_tests {
    use super::quoted_against_globbing as quoted;

    #[test]
    fn arguments_cygwin_would_glob_are_quoted() {
        assert_eq!(quoted("refs/heads/main^{commit}").as_deref(), Some(r#""refs/heads/main^{commit}""#));
        assert_eq!(quoted("@{u}..HEAD").as_deref(), Some(r#""@{u}..HEAD""#));
        assert_eq!(quoted("*.rs").as_deref(), Some(r#""*.rs""#));
        assert_eq!(quoted("a[1]?").as_deref(), Some(r#""a[1]?""#));
        assert_eq!(quoted("don't (yet)").as_deref(), Some(r#""don't (yet)""#));
        assert_eq!(quoted("~/notes").as_deref(), Some(r#""~/notes""#));
        // Backslashes stay literal except before a quote and at the end (Windows rules).
        assert_eq!(quoted(r"C:\src\*.rs").as_deref(), Some(r#""C:\src\*.rs""#));
        assert_eq!(quoted(r"x{1}\").as_deref(), Some(r#""x{1}\\""#));
        assert_eq!(quoted(r#"say "{hi}""#).as_deref(), Some(r#""say \"{hi}\"""#));
        assert_eq!(quoted(r#"a\"{b}"#).as_deref(), Some(r#""a\\\"{b}""#));
        // Nothing to expand: left to the standard quoting.
        for plain in ["rev-parse", "--verify", "HEAD~2", "refs/heads/feature/x", r"C:\a b\c", "a~b", ""] {
            assert_eq!(quoted(plain), None, "{plain}");
        }
    }

    /// The quoted form reaches a program as the original argument.
    #[cfg(windows)]
    #[test]
    fn quoted_arguments_reach_git_unchanged() {
        let dir = tempfile::tempdir().unwrap();
        let ok = |args: &[&str]| {
            let mut cmd = std::process::Command::new("git");
            cmd.current_dir(dir.path());
            super::add_args(&mut cmd, args);
            let out = cmd.output().unwrap();
            assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
            String::from_utf8_lossy(&out.stdout).trim().to_owned()
        };
        ok(&["init", "-q"]);
        ok(&["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "{x} * don't"]);
        let head = ok(&["rev-parse", "HEAD"]);
        assert_eq!(ok(&["rev-parse", "--verify", "HEAD^{commit}"]), head);
        assert_eq!(ok(&["log", "-1", "--format=%s"]), "{x} * don't");
    }
}

#[cfg(test)]
mod command_session_tests {
    use super::*;

    #[test]
    fn command_ids_reach_children_and_completion_is_once_per_session() {
        let events = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen = events.clone();
        set_git_command_observer(
            "OPENIDEA_TEST_COMMAND_ID",
            std::sync::Arc::new(move |id, success, stderr| {
                seen.lock().unwrap().push((id, success, stderr.to_owned()));
            }),
        );
        let mut first_cmd = Command::new("git");
        let mut second_cmd = Command::new("git");
        let mut first = CommandSession::start(&mut first_cmd);
        let second = CommandSession::start(&mut second_cmd);
        let (first_id, second_id) = (first.id, second.id);
        assert_ne!(first_id, second_id);
        for (cmd, id) in [(&first_cmd, first_id), (&second_cmd, second_id)] {
            let value = cmd.get_envs().find(|(key, _)| *key == "OPENIDEA_TEST_COMMAND_ID").unwrap().1.unwrap();
            assert_eq!(value, std::ffi::OsStr::new(&id.to_string()));
        }
        drop(second); // cancellation discards this command's state
        first.finish(true, "done");
        drop(first);
        let events = events.lock().unwrap();
        let ours: Vec<_> = events.iter().filter(|(id, _, _)| *id == first_id || *id == second_id).cloned().collect();
        assert_eq!(ours, vec![(second_id, false, String::new()), (first_id, true, "done".into())]);
    }
}

#[cfg(test)]
mod restrict_tests {
    use super::*;

    #[test]
    fn hooks_are_looked_up_where_nothing_can_be() {
        let setting = no_hooks();
        let folder = Path::new(setting.strip_prefix("core.hooksPath=").unwrap());
        assert!(folder.is_absolute() && !folder.exists());
        assert!(!folder.parent().unwrap().is_dir(), "{} could be created", folder.display());
    }

    #[test]
    fn restrict_names_a_verifier_git_opens_directly_and_cannot_find() {
        let mut cmd = Command::new("git");
        restrict(&mut cmd);
        assert_eq!(cmd.get_envs().find(|(key, _)| *key == "GIT_ALLOW_PROTOCOL").unwrap().1, Some("".as_ref()));
        let args: Vec<_> = cmd.get_args().map(|arg| arg.to_string_lossy().into_owned()).collect();
        let programs: Vec<_> = args.iter().filter_map(|arg| arg.split_once(".program=")).collect();
        assert_eq!(programs.len(), 4, "{args:?}");
        for (key, program) in programs {
            let program = Path::new(program);
            assert!(program.is_absolute(), "{key}.program is {program:?}: git would look that name up on PATH");
            assert!(!program.exists(), "{key}.program is {program:?}, which exists");
        }
    }
}

#[cfg(test)]
mod batching_tests {
    use super::{WINDOWS_LIMIT, base_command_line_len, batch_paths, command_line_limit};

    fn paths(n: usize, len: usize) -> Vec<String> {
        (0..n).map(|i| format!("src/file-{i}.rs").chars().cycle().take(len).collect()).collect()
    }

    fn len_of(base_len: usize, batch: &[String]) -> usize {
        base_len + batch.iter().map(|p| p.len() + 3).sum::<usize>()
    }

    #[test]
    fn empty_input_yields_no_batches() {
        let empty: Vec<String> = Vec::new();
        assert!(batch_paths(10, &empty, 100).is_empty());
    }

    #[test]
    fn every_path_is_batched_exactly_once_and_in_order() {
        let all = paths(100, 12);
        let batches = batch_paths(50, &all, 200);
        let joined: Vec<&String> = batches.iter().flat_map(|b| b.iter()).collect();
        assert_eq!(joined, all.iter().collect::<Vec<_>>());
        assert!(batches.len() > 1);
    }

    #[test]
    fn batches_stay_within_the_limit() {
        let all = paths(5_000, 40);
        let base = 40;
        let limit = 1_000;
        for batch in batch_paths(base, &all, limit) {
            assert!(len_of(base, batch) <= limit || batch.len() == 1);
        }
        // The whole list would not have fit one invocation.
        assert!(len_of(base, &all) > limit);
    }

    #[test]
    fn paths_with_spaces_fit_the_windows_limit_including_quotes() {
        let all = vec![format!("directory with spaces/{}.rs", "x".repeat(15)); 5_000];
        assert_eq!(all[0].len(), 40);
        let base = base_command_line_len(&["--literal-pathspecs", "add", "-A", "--"]);
        let batches = batch_paths(base, &all, WINDOWS_LIMIT);
        assert!(batches.len() > 1);
        for batch in batches {
            assert!(len_of(base, batch) <= WINDOWS_LIMIT);
        }
    }

    #[test]
    fn an_oversized_path_gets_its_own_batch() {
        let all = vec!["a".to_string(), "x".repeat(10_000), "b".to_string()];
        let batches = batch_paths(0, &all, 100);
        assert_eq!(batches.len(), 3);
        assert_eq!(batches[0].to_vec(), vec!["a".to_string()]);
        assert_eq!(batches[1].to_vec(), vec!["x".repeat(10_000)]);
        assert_eq!(batches[2].to_vec(), vec!["b".to_string()]);
    }

    #[test]
    fn the_platform_limit_is_a_positive_budget() {
        assert!(command_line_limit() > 1_000);
    }
}

#[cfg(test)]
mod index_lock_tests {
    use super::*;

    fn repo() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        run(dir.path(), &["init", "-q", "-b", "main"], None).unwrap();
        std::fs::write(dir.path().join("file"), "main\n").unwrap();
        run(dir.path(), &["add", "file"], None).unwrap();
        // git started outside an execution scope is restricted and has no signing program, so the
        // user's `commit.gpgsign` must not reach this commit.
        let identity = ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false"];
        run(dir.path(), &[&identity[..], &["commit", "-qm", "initial"]].concat(), None).unwrap();
        run(dir.path(), &["branch", "other"], None).unwrap();
        dir
    }

    #[test]
    fn switch_retries_until_index_lock_is_released() {
        let dir = repo();
        let lock = dir.path().join(".git/index.lock");
        std::fs::write(&lock, "held").unwrap();
        let release = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(300));
            std::fs::remove_file(lock).unwrap();
        });
        let start = Instant::now();
        let result = run(dir.path(), &["switch", "other"], None);
        release.join().unwrap();
        result.unwrap();
        assert!(start.elapsed() >= Duration::from_millis(300));
        assert_eq!(run(dir.path(), &["branch", "--show-current"], None).unwrap().stdout_str().trim(), "other");
    }

    #[test]
    fn persistent_index_lock_returns_original_error_without_removing_lock() {
        let dir = repo();
        let lock = dir.path().join(".git/index.lock");
        std::fs::write(&lock, "held by someone else").unwrap();
        let args = ["switch", "other"];
        let original = run_raw_env_once(dir.path(), &args, None, &[], &CancellationToken::new()).unwrap();
        let start = Instant::now();
        let error = run(dir.path(), &args, None).err().unwrap();
        assert!(start.elapsed() >= Duration::from_secs(2));
        assert!(start.elapsed() < Duration::from_secs(4));
        assert_eq!(error.to_string(), failure(&args, &original.stderr, &original.stdout, original.code).to_string());
        assert_eq!(std::fs::read_to_string(lock).unwrap(), "held by someone else");
        assert_eq!(run(dir.path(), &["branch", "--show-current"], None).unwrap().stdout_str().trim(), "main");
    }

    #[cfg(unix)]
    #[test]
    fn switch_does_not_repeat_a_failed_post_checkout_hook() {
        use std::os::unix::fs::PermissionsExt;
        let dir = repo();
        let hook = dir.path().join(".git/hooks/post-checkout");
        std::fs::write(
            &hook,
            "#!/bin/sh\necho ran >> hook-runs\necho \"fatal: Unable to create '$PWD/.git/index.lock': File exists.\" >&2\nexit 128\n",
        )
        .unwrap();
        std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
        // Hooks run only in a trusted repository.
        let _scope = crate::ExecutionScope::enter(true);
        let out = run_raw(dir.path(), &["switch", "-q", "other"], None).unwrap();
        assert_eq!(out.code, Some(1), "{}", String::from_utf8_lossy(&out.stderr));
        assert_eq!(std::fs::read_to_string(dir.path().join("hook-runs")).unwrap(), "ran\n");
        assert_eq!(run(dir.path(), &["branch", "--show-current"], None).unwrap().stdout_str().trim(), "other");
    }

    #[test]
    fn retry_requires_a_safe_command_and_the_exact_lock_failure() {
        let mut out = Output {
            stdout: Vec::new(),
            stderr: b"fatal: Unable to create '/repo/.git/index.lock': File exists.\n\nAnother git process".to_vec(),
            code: Some(128),
        };
        for args in [&["switch", "other"][..], &["--literal-pathspecs", "add", "-A", "--"], &["rm"], &["reset"]] {
            assert!(retryable_index_conflict(args, &out));
        }
        for sub in ["merge", "rebase", "stash", "commit", "update-index", "checkout", "restore", "pull", "status"] {
            assert!(!retryable_index_conflict(&[sub], &out));
        }
        assert!(!retryable_index_conflict(&["add", "--patch"], &out));
        assert!(!retryable_index_conflict(&["reset", "--soft"], &out));
        out.code = Some(1); // switch's post-checkout hook can fail after the switch succeeded.
        assert!(!retryable_index_conflict(&["switch"], &out));
        out.code = Some(128);
        for message in [
            "fatal: Unable to create '/repo/.git/HEAD.lock': File exists.",
            "fatal: Unable to create '/repo/.git/index.lock': Permission denied",
            "error: index.lock: File exists",
            "warning: partial work\nfatal: Unable to create '/repo/.git/index.lock': File exists.",
        ] {
            out.stderr = message.as_bytes().to_vec();
            assert!(!retryable_index_conflict(&["switch"], &out));
        }
    }

    #[test]
    fn retries_an_index_the_worktree_scan_keeps_open_on_windows() {
        // Windows cannot rename over `.git/index` while the IDE's own status scan has it
        // open: git then reports a write failure instead of an index.lock conflict.
        let mut out = Output { stdout: Vec::new(), stderr: INDEX_WRITE_BLOCKED.as_bytes().to_vec(), code: Some(128) };
        for args in [
            &["--literal-pathspecs", "reset", "-q", "HEAD", "--", "a.md"][..],
            &["--literal-pathspecs", "add", "-A", "--"],
            &["--literal-pathspecs", "rm", "--cached", "-r", "-q", "--ignore-unmatch", "--"],
        ] {
            assert!(retryable_index_conflict(args, &out), "{args:?}");
        }
        // The worktree may already be updated by switch, and `rm` deletes its files before
        // it writes the index, so neither is repeated.
        out.code = Some(128);
        for args in [&["switch", "other"][..], &["rm"]] {
            assert!(!retryable_index_conflict(args, &out), "{args:?}");
        }
        for sub in ["commit", "merge", "rebase", "update-index", "restore"] {
            assert!(!retryable_index_conflict(&[sub], &out));
        }
        // The same failure with output on stdout is not this message alone; and a
        // different exit code is not git's fatal.
        out.stdout = b"partial".to_vec();
        assert!(!retryable_index_conflict(&["reset"], &out));
        out.stdout.clear();
        out.code = Some(1);
        assert!(!retryable_index_conflict(&["reset"], &out));
    }
}

#[cfg(all(test, unix))]
mod capture_tests {
    use super::*;

    fn sh(script: &str) -> Command {
        let mut cmd = Command::new("sh");
        cmd.args(["-c", script]);
        cmd
    }

    #[test]
    fn a_cancelled_capture_kills_a_long_running_child() {
        let cancel = CancellationToken::new();
        let trigger = cancel.clone();
        let canceller = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(100));
            trigger.cancel();
        });
        let start = Instant::now();
        let error = capture_command(sh("sleep 60"), None, &cancel, usize::MAX, "sh").err().unwrap();
        canceller.join().unwrap();
        assert_eq!(error.to_string(), IdeError::cancelled().to_string());
        assert!(start.elapsed() < Duration::from_secs(30));
    }

    #[test]
    fn cancelling_before_the_start_spawns_nothing() {
        let cancel = CancellationToken::new();
        cancel.cancel();
        let dir = tempfile::tempdir().unwrap();
        let marker = dir.path().join("ran");
        let mut cmd = sh(r#"touch "$1""#);
        cmd.arg("sh").arg(&marker);
        assert!(capture_command(cmd, None, &cancel, usize::MAX, "sh").is_err());
        assert!(!marker.exists());
    }

    #[test]
    fn megabytes_on_both_streams_are_captured_whole() {
        // Both pipes fill at once: a wait that stopped draining one while blocked on the other,
        // or on the exit, would deadlock here.
        const SIZE: usize = 6_000_000;
        let script = format!("(yes e | head -c {SIZE} >&2) & yes o | head -c {SIZE}; wait; exit 3");
        let out = capture_command(sh(&script), None, &CancellationToken::new(), usize::MAX, "sh").unwrap();
        assert_eq!((out.stdout.len(), out.stderr.len()), (SIZE, SIZE));
        assert!(out.stdout.chunks(2).all(|c| c.starts_with(b"o")));
        assert!(out.stderr.chunks(2).all(|c| c.starts_with(b"e")));
        assert_eq!(out.code, Some(3));
    }

    #[test]
    fn exit_status_and_both_streams_are_preserved() {
        let out = capture_command(sh("echo out; echo err >&2; exit 7"), None, &CancellationToken::new(), 1 << 20, "sh")
            .unwrap();
        assert_eq!((out.stdout, out.stderr, out.code), (b"out\n".to_vec(), b"err\n".to_vec(), Some(7)));
    }

    #[test]
    fn stdin_reaches_the_child() {
        let out = capture_command(sh("cat"), Some(b"piped"), &CancellationToken::new(), 1 << 20, "sh").unwrap();
        assert_eq!(out.stdout, b"piped");
    }

    #[test]
    fn output_over_the_limit_stops_the_child() {
        let start = Instant::now();
        let error = capture_command(sh("yes"), None, &CancellationToken::new(), 1000, "sh").err().unwrap();
        assert!(error.to_string().contains("exceeds 1000 bytes"), "{error}");
        assert!(start.elapsed() < Duration::from_secs(30));
    }

    #[test]
    fn a_child_that_closes_its_pipes_but_keeps_running_is_still_cancellable() {
        let cancel = CancellationToken::new();
        let trigger = cancel.clone();
        let canceller = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(200));
            trigger.cancel();
        });
        let start = Instant::now();
        let error = capture_command(sh("exec >&- 2>&-; sleep 60"), None, &cancel, usize::MAX, "sh").err().unwrap();
        canceller.join().unwrap();
        assert_eq!(error.to_string(), IdeError::cancelled().to_string());
        assert!(start.elapsed() < Duration::from_secs(30));
    }
}

#[cfg(all(test, unix))]
mod mutation_cancel_tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn pid_alive(pid: i32) -> bool {
        unsafe { libc::kill(pid, 0) == 0 }
    }

    fn read_pid(path: &Path) -> Option<i32> {
        std::fs::read_to_string(path).ok()?.trim().parse().ok()
    }

    fn kill_pid(pid: i32) {
        unsafe {
            libc::kill(pid, libc::SIGKILL);
        }
    }

    /// A mutating `git commit` whose `pre-commit` hook never returns must stop, and the hook
    /// (and a child it started) must not be left running. The wait is bounded so cargo cannot hang.
    #[test]
    fn a_hung_commit_is_stopped_and_does_not_leave_the_child_running() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        run(root, &["init", "-q", "-b", "main"], None).unwrap();
        std::fs::write(root.join("file"), "one\n").unwrap();
        run(root, &["add", "file"], None).unwrap();
        let identity = ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false"];
        run(root, &[&identity[..], &["commit", "-qm", "initial"]].concat(), None).unwrap();
        std::fs::write(root.join("file"), "two\n").unwrap();
        run(root, &["add", "file"], None).unwrap();

        let hook_pid = root.join("hook.pid");
        let sleep_pid = root.join("sleep.pid");
        let hook = root.join(".git/hooks/pre-commit");
        std::fs::write(
            &hook,
            format!(
                "#!/bin/sh\necho $$ > '{}'\nsleep 120 &\necho $! > '{}'\nwait\n",
                hook_pid.display(),
                sleep_pid.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();

        let cancel = CancellationToken::new();
        let (tx, rx) = mpsc::channel();
        let commit_root = root.to_path_buf();
        let commit_cancel = cancel.clone();
        std::thread::spawn(move || {
            let _scope = crate::ExecutionScope::enter(true);
            let result = run_env_cancellable(
                &commit_root,
                &[
                    "-c",
                    "user.name=Test",
                    "-c",
                    "user.email=test@example.com",
                    "-c",
                    "commit.gpgsign=false",
                    "commit",
                    "-qm",
                    "hang",
                ],
                None,
                &[],
                &commit_cancel,
            );
            let _ = tx.send(result);
        });

        let started = Instant::now();
        while !hook_pid.exists() || !sleep_pid.exists() {
            assert!(started.elapsed() < Duration::from_secs(5), "the pre-commit hook never started");
            std::thread::sleep(Duration::from_millis(20));
        }
        let hook = read_pid(&hook_pid).expect("hook pid");
        let sleeper = read_pid(&sleep_pid).expect("sleep pid");

        std::thread::sleep(Duration::from_secs(2));
        cancel.cancel();

        let outcome = rx.recv_timeout(Duration::from_secs(8));
        let elapsed = started.elapsed();
        if outcome.is_err() {
            kill_pid(hook);
            kill_pid(sleeper);
        }
        let result = outcome.unwrap_or_else(|_| panic!("hung commit still running after {elapsed:?}"));
        assert!(result.is_err(), "a hung commit must not succeed");
        assert!(elapsed < Duration::from_secs(8), "commit took {elapsed:?}");

        let gone_deadline = Instant::now() + Duration::from_secs(2);
        while (pid_alive(hook) || pid_alive(sleeper)) && Instant::now() < gone_deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(!pid_alive(hook), "pre-commit hook {hook} still running");
        assert!(!pid_alive(sleeper), "hook child {sleeper} still running");
    }
}

// Git for Windows ignores GIT_TEST_ASSUME_DIFFERENT_OWNER.
#[cfg(all(test, not(windows)))]
mod untrusted_tests {
    use super::*;

    fn git(dir: &Path, args: &[&str]) {
        assert!(Command::new("git").current_dir(dir).args(args).status().unwrap().success(), "git {args:?}");
    }

    /// #8604: a repository Git doesn't trust made `git diff --cached` fail with the usage of
    /// `git diff --no-index`; the error now carries Git's own explanation and fix.
    #[test]
    fn a_diff_in_an_untrusted_repository_reports_why() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        git(root, &["init", "-q"]);
        std::fs::write(root.join("f"), "a").unwrap();
        git(root, &["add", "f"]);
        git(root, &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "i"]);
        let args = ["diff", "--cached", "--name-status", "-z", "HEAD", "--"];
        assert!(run_env(root, &args, None, &[]).is_ok());

        // CI runner images trust every directory (`safe.directory = *` in system/global config).
        let other_owner = [
            ("GIT_TEST_ASSUME_DIFFERENT_OWNER", std::ffi::OsStr::new("1")),
            ("GIT_CONFIG_NOSYSTEM", std::ffi::OsStr::new("1")),
            ("GIT_CONFIG_GLOBAL", std::ffi::OsStr::new("/dev/null")),
        ];
        let Err(error) = run_env(root, &args, None, &other_owner) else { panic!("the diff succeeded") };
        let message = error.message;
        assert!(message.contains("dubious ownership") && message.contains("safe.directory"), "{message}");
        assert!(!message.contains("--no-index"), "{message}");

        // Comparing two paths on purpose keeps its own result.
        std::fs::write(root.join("g"), "b").unwrap();
        let out =
            run_raw_env(root, &["diff", "--no-ext-diff", "--no-index", "--", "f", "g"], None, &other_owner).unwrap();
        assert_eq!(out.code, Some(1), "{}", String::from_utf8_lossy(&out.stderr));
    }
}

#[cfg(test)]
mod wsl_git_tests {
    #[test]
    fn wsl_git_runs_the_distros_git_with_the_prompt_and_locale_shared() {
        let cmd = super::wsl_git_command("Ubuntu", "/home/me");
        assert_eq!(cmd.get_program(), ide_core::wsl::EXE);
        let args: Vec<_> = cmd.get_args().map(|a| a.to_string_lossy().into_owned()).collect();
        assert_eq!(&args[..7], ["-d", "Ubuntu", "--cd", "/home/me", "--exec", "git", "-c"]);
        let wslenv = cmd
            .get_envs()
            .find(|(k, _)| *k == "WSLENV")
            .and_then(|(_, v)| v)
            .map(|v| v.to_string_lossy().into_owned())
            .unwrap();
        for name in ["GIT_TERMINAL_PROMPT", "LC_ALL", "LANG"] {
            assert!(wslenv.split(':').any(|e| e == name), "{wslenv}");
        }
    }
}
