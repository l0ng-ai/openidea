//! Process startup and child-process helpers.

use std::ffi::{OsStr, OsString};
use std::path::Path;
#[cfg(windows)]
use std::process::Stdio;
use std::process::{Child, Command};

pub const ASKPASS_PORT_ENV: &str = "OPENIDEA_ASKPASS_PORT";
/// The IDE's askpass helper may answer with saved credentials only.
pub const ASKPASS_SILENT_ENV: &str = "OPENIDEA_ASKPASS_SILENT";
use std::sync::{Arc, RwLock};
use std::time::Duration;

/// Raises the workbench's soft descriptor limit before it starts child processes.
pub fn raise_open_file_limit() {
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    match raise_nofile() {
        Ok((old, new)) => tracing::info!(old, new, "open file descriptor limit"),
        Err(error) => tracing::warn!(%error, "could not raise the open file descriptor limit"),
    }
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn nofile_limit() -> std::io::Result<libc::rlimit> {
    let mut limit = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
    // SAFETY: limit is writable storage of the required type.
    if unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) } != 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(limit)
}

#[cfg(target_os = "macos")]
fn macos_nofile_cap() -> std::io::Result<libc::rlim_t> {
    let mut cap: libc::c_int = 0;
    let mut size = std::mem::size_of_val(&cap);
    // SAFETY: kern.maxfilesperproc is an int sysctl; the buffer is writable and no new value is passed.
    let result = unsafe {
        libc::sysctlbyname(
            c"kern.maxfilesperproc".as_ptr(),
            (&mut cap as *mut libc::c_int).cast(),
            &mut size,
            std::ptr::null_mut(),
            0,
        )
    };
    if result != 0 {
        return Err(std::io::Error::last_os_error());
    }
    if cap <= 0 || size != std::mem::size_of_val(&cap) {
        return Err(std::io::Error::other("invalid kern.maxfilesperproc"));
    }
    Ok(cap as libc::rlim_t)
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn nofile_target(soft: libc::rlim_t, hard: libc::rlim_t, cap: libc::rlim_t) -> libc::rlim_t {
    soft.max(hard.min(cap))
}

// Children inherit the limit. Avoid handing them an enormous value if they scan the full range.
#[cfg(any(target_os = "linux", all(test, target_os = "macos")))]
const LINUX_NOFILE_CAP: libc::rlim_t = 65_536;

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn raise_nofile() -> std::io::Result<(libc::rlim_t, libc::rlim_t)> {
    let mut limit = nofile_limit()?;
    let old = limit.rlim_cur;
    #[cfg(target_os = "linux")]
    let cap = LINUX_NOFILE_CAP;
    // Darwin can report an unlimited hard limit but rejects an unlimited soft limit.
    #[cfg(target_os = "macos")]
    let cap = macos_nofile_cap()?;
    let target = nofile_target(old, limit.rlim_max, cap);
    if target > old {
        limit.rlim_cur = target;
        // SAFETY: limit is initialized and retains the current hard limit.
        if unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &limit) } != 0 {
            return Err(std::io::Error::last_os_error());
        }
    }
    Ok((old, limit.rlim_cur))
}

/// Windows `CREATE_NO_WINDOW` creation flag, for call sites that combine it
/// with other flags (and then call [`host_env`] themselves). Prefer [`prepare`] otherwise.
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Readies `cmd` for spawning any child (java, node, curl, git, a language server, ...).
/// For a `tokio::process::Command`, pass `cmd.as_std_mut()`.
///
/// - Windows: release builds use the GUI subsystem, so without `CREATE_NO_WINDOW` every
///   console child flashes a `cmd` window. Batch files also need a PATH small enough for cmd.
/// - Linux AppImage, reloaded and project variables: see [`host_env`].
///
/// Explicit variables take precedence over the host environment. Call after setting
/// `current_dir` and any explicit `PATH`, and before `env_clear`.
pub fn prepare(cmd: &mut Command) -> &mut Command {
    prepare_with(cmd, NO_NAMES)
}

const NO_NAMES: [&str; 0] = [];

/// [`prepare`] for a child that gets the variables `later` names after it (a user's own, from
/// a run configuration): see [`host_env_with`].
pub fn prepare_with<K: AsRef<OsStr>>(cmd: &mut Command, later: impl IntoIterator<Item = K>) -> &mut Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    host_env_with(cmd, later);
    #[cfg(windows)]
    prepare_windows_path(cmd, true);
    cmd
}

/// npm cmd-shim's relative Node entry and literal interpreter flags.
pub fn npm_cmd_shim(text: &str) -> Option<(std::path::PathBuf, Vec<String>)> {
    let lower = text.to_ascii_lowercase();
    if lower.contains("set \"_prog=") && !lower.contains("set \"_prog=node\"") {
        return None;
    }
    text.lines().rev().find_map(parse_npm_launch_line)
}

fn strip_prefix_ignore_ascii_case<'a>(text: &'a str, prefix: &str) -> Option<&'a str> {
    text.get(..prefix.len())?.eq_ignore_ascii_case(prefix).then(|| &text[prefix.len()..])
}

fn parse_npm_launch_line(line: &str) -> Option<(std::path::PathBuf, Vec<String>)> {
    let line = line.trim();
    if let Some((left, right)) = line.split_once(" || ") {
        let right = right.trim();
        if let Some(rest) = strip_prefix_ignore_ascii_case(right, "title %COMSPEC%")
            && let Some(rest) = rest.trim_start().strip_prefix('&')
        {
            return parse_node_command(rest.trim_start());
        }
        let left = parse_node_command(left.trim())?;
        let right = parse_node_command(right)?;
        return (left == right).then_some(right);
    }
    parse_node_command(line)
}

fn parse_node_command(command: &str) -> Option<(std::path::PathBuf, Vec<String>)> {
    let command = command.strip_prefix('@').unwrap_or(command).trim_start();
    let command = command.strip_suffix("%*")?.trim_end();
    let launch = ["\"%_prog%\"", "\"%~dp0\\node.exe\"", "\"%~dp0node.exe\"", "\"%dp0%\\node.exe\"", "node"]
        .into_iter()
        .find_map(|launcher| {
            let rest = strip_prefix_ignore_ascii_case(command, launcher)?;
            rest.starts_with(char::is_whitespace).then(|| rest.trim())
        })?;
    let (flags, target) = launch.strip_suffix('"')?.split_once('"')?;
    let target = strip_prefix_ignore_ascii_case(target, "%dp0%\\")
        .or_else(|| strip_prefix_ignore_ascii_case(target, "%~dp0\\"))
        .or_else(|| strip_prefix_ignore_ascii_case(target, "%~dp0"))?;
    if target.is_empty() || target.contains(['%', ':', '"']) {
        return None;
    }
    let target = std::path::PathBuf::from(target.replace('\\', "/"));
    let literal_flags = flags.split_whitespace().all(|flag| {
        flag.starts_with('-') && flag.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"-_.=/,:".contains(&byte))
    });
    if target.has_root() || !literal_flags {
        return None;
    }
    Some((target, flags.split_whitespace().map(str::to_owned).collect()))
}

#[cfg(any(windows, test))]
mod mise;
#[cfg(any(windows, test))]
pub use mise::{MiseProgram, resolve_mise_program, resolve_mise_shim};
mod auto_proxy;
pub use auto_proxy::{NO_AUTO_PROXY, is_container_cli, manual_proxy_twins, set_auto_proxy};

/// Like [`prepare`] for an unpinned tool on a blocking thread. Windows may need
/// to rebuild the command, so set cwd, args and environment first, and stdio,
/// raw arguments and creation flags afterwards. Never use with `env_clear`.
pub fn prepare_tool<'a>(cmd: &'a mut Command, cancel: Option<&crate::CancellationToken>) -> &'a mut Command {
    keep_java_home(cmd);
    #[cfg(windows)]
    if let Some((program, expanded)) = resolve_mise_shim(cmd, cancel) {
        mise::apply(cmd, &program, expanded);
    }
    #[cfg(not(windows))]
    let _ = cancel;
    prepare(cmd)
}

/// See [`crate::version_managers::shim_java_version`].
fn keep_java_home(cmd: &mut Command) {
    let Some(dir) = cmd.get_current_dir() else { return };
    let Some((_, Some(home))) = cmd.get_envs().find(|(k, _)| same_key(k, OsStr::new("JAVA_HOME"))) else { return };
    let var = |key: &str| child_var(cmd, key);
    if let Some(java) =
        crate::version_managers::shim_java_version(&cmd.get_program().to_string_lossy(), home, dir, &var)
    {
        cmd.env(crate::version_managers::MISE_JAVA_VERSION, java);
    }
}

/// What `key` is in the environment of `cmd`'s process.
fn child_var(cmd: &Command, key: &str) -> Option<OsString> {
    match cmd.get_envs().find(|(name, _)| same_key(name, OsStr::new(key))) {
        Some((_, value)) => value.map(OsStr::to_owned),
        None => host_var_os_for(cmd.get_current_dir(), OsStr::new(key)),
    }
}

/// [`prepare_tool`] for async callers: the bounded mise queries can block.
pub async fn prepare_tool_async(
    mut cmd: Command,
    cancel: Option<&crate::CancellationToken>,
) -> crate::IdeResult<Command> {
    #[cfg(windows)]
    {
        let token = cancel.cloned();
        cmd = tokio::task::spawn_blocking(move || {
            prepare_tool(&mut cmd, token.as_ref());
            cmd
        })
        .await
        .map_err(|e| crate::IdeError::internal(e.to_string()))?;
    }
    #[cfg(not(windows))]
    prepare(&mut cmd);
    if cancel.is_some_and(crate::CancellationToken::is_cancelled) {
        return Err(crate::IdeError::cancelled());
    }
    Ok(cmd)
}

/// cmd.exe drops an inherited variable longer than this outright.
const CMD_ENV_LIMIT: usize = 8191;
/// Margin kept below [`CMD_ENV_LIMIT`] so child launchers (`npm`, `pnpm`, `yarn`, `bun`,
/// virtualenvs) can prepend `node_modules/.bin` and similar entries before invoking `cmd.exe`.
#[cfg(any(windows, test))]
const CMD_ENV_HEADROOM: usize = 512;
#[cfg(any(windows, test))]
const CMD_RUN_LIMIT: usize = CMD_ENV_LIMIT - CMD_ENV_HEADROOM;

pub fn exceeds_windows_cmd_limit(path: &OsStr) -> bool {
    path_width(path) > CMD_ENV_LIMIT
}

#[cfg(windows)]
static MANAGED_BINS: std::sync::OnceLock<std::collections::HashSet<std::path::PathBuf>> = std::sync::OnceLock::new();

/// Record the local tool directories added at startup, including future installs.
#[cfg(windows)]
pub fn register_managed_bins(dirs: Vec<std::path::PathBuf>) {
    let _ = MANAGED_BINS.set(
        dirs.into_iter()
            .filter(|dir| dir.is_absolute() && !dir.as_os_str().to_string_lossy().starts_with(r"\\"))
            .collect(),
    );
}

/// Keep placeholders on the IDE's PATH for discovery, but check them at each launch.
/// Even below cmd's limit, npm may push PATH over it by prepending local bin directories.
#[cfg(any(windows, test))]
fn child_search_path(path: &OsStr) -> OsString {
    #[cfg(windows)]
    if let Some(bins) = MANAGED_BINS.get() {
        return filter_path(path, |dir| !bins.contains(dir) || dir.is_dir());
    }
    deduplicate_path(path)
}

fn path_width(path: &OsStr) -> usize {
    path.to_string_lossy().encode_utf16().count()
}

/// Reuses the child PATH policy after custom environment setup (e.g. an isolated run config).
/// `inherit_path` is false when the caller used `env_clear` (std cannot expose that state).
#[cfg(windows)]
pub fn prepare_windows_path(cmd: &mut Command, inherit_path: bool) {
    let path = match cmd.get_envs().find(|(key, _)| key.eq_ignore_ascii_case("PATH")) {
        Some((_, path)) => path.map(OsStr::to_owned),
        None if inherit_path => std::env::var_os("PATH"),
        None => None,
    };
    if let Some(path) = path
        && let Some(path) = windows_child_path(cmd.get_program(), &path)
    {
        cmd.env("PATH", path);
    }
}

/// [`prepare_windows_path`] for a program the user runs (a run configuration): see
/// [`windows_run_path`].
#[cfg(windows)]
pub fn prepare_windows_run_path(cmd: &mut Command, inherit_path: bool) {
    let path = match cmd.get_envs().find(|(key, _)| key.eq_ignore_ascii_case("PATH")) {
        Some((_, path)) => path.map(OsStr::to_owned),
        None if inherit_path => std::env::var_os("PATH"),
        None => None,
    };
    if let Some(path) = path
        && let Some(path) = windows_run_path(&path)
    {
        cmd.env("PATH", path);
    }
}

/// The PATH for a program the user runs. Whatever the program, its scripts may go through
/// cmd.exe (npm, bun, `.cmd` shims), which ignores a PATH over its limit outright: past the
/// limit, directories that don't exist (such as those of managed tools not installed) are
/// left out and long ones take their 8.3 aliases.
#[cfg(windows)]
pub fn windows_run_path(path: &OsStr) -> Option<OsString> {
    windows_run_path_with(path, short_path, |dir| dir.is_dir())
}

#[cfg(any(windows, test))]
fn windows_run_path_with(
    path: &OsStr,
    shorten: impl Fn(&Path) -> Option<std::path::PathBuf>,
    exists: impl Fn(&Path) -> bool,
) -> Option<OsString> {
    let deduped = child_search_path(path);
    if path_width(&deduped) <= CMD_RUN_LIMIT {
        return (deduped != path).then_some(deduped);
    }
    // Network shares are kept unchecked: probing one can take long.
    let unc = |dir: &Path| dir.as_os_str().to_string_lossy().starts_with(r"\\");
    let present = std::env::split_paths(&deduped).filter(|dir| !dir.is_absolute() || unc(dir) || exists(dir));
    let pruned = std::env::join_paths(present).unwrap_or_else(|_| deduped.clone());
    let compact = compact_path_list(&pruned, CMD_RUN_LIMIT, shorten).unwrap_or(pruned);
    if exceeds_windows_cmd_limit(&compact) {
        tracing::warn!(
            path_length = path_width(&compact),
            limit = CMD_ENV_LIMIT,
            "PATH is too long for cmd.exe; scripts run through cmd.exe will not see it"
        );
    }
    (compact != path).then_some(compact)
}

/// Normalizes the effective PATH before spawning a Windows child, including PTY children.
#[cfg(windows)]
pub fn windows_child_path(program: &OsStr, path: &OsStr) -> Option<OsString> {
    windows_child_path_with(Path::new(program), path, short_path)
}

#[cfg(any(windows, test))]
fn windows_child_path_with(
    program: &Path,
    path: &OsStr,
    shorten: impl Fn(&Path) -> Option<std::path::PathBuf>,
) -> Option<OsString> {
    let is_cmd = program
        .file_name()
        .is_some_and(|name| name.eq_ignore_ascii_case("cmd.exe") || name.eq_ignore_ascii_case("cmd"));
    let is_batch =
        program.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat"));
    let deduped = child_search_path(path);
    let compact = if is_cmd || is_batch {
        let compact = compact_path_list(&deduped, CMD_RUN_LIMIT, shorten).unwrap_or(deduped);
        if exceeds_windows_cmd_limit(&compact) {
            tracing::warn!(
                executable = %program.display(),
                path_length = path_width(&compact),
                limit = CMD_ENV_LIMIT,
                "PATH is too long for cmd.exe; cmd.exe will ignore it"
            );
        }
        compact
    } else {
        deduped
    };
    (compact != path).then_some(compact)
}

/// The 8.3 form of `dir`, when the volume has one.
#[cfg(windows)]
pub(crate) fn short_path(dir: &Path) -> Option<std::path::PathBuf> {
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use windows_sys::Win32::Storage::FileSystem::GetShortPathNameW;

    use std::path::{Component, Prefix};

    if !dir.is_absolute()
        || !matches!(dir.components().next(), Some(Component::Prefix(p))
            if matches!(p.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)))
    {
        return None;
    }
    let wide: Vec<u16> = dir.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut buf = vec![0u16; wide.len()];
    let len = u32::try_from(buf.len()).ok()?;
    // SAFETY: both buffers are valid for their lengths and `wide` is NUL-terminated.
    let written = unsafe { GetShortPathNameW(wide.as_ptr(), buf.as_mut_ptr(), len) } as usize;
    // 0 is an error; a value of at least the buffer's length is the size a longer form needs.
    if written == 0 || written >= buf.len() {
        return None;
    }
    buf.truncate(written);
    Some(OsString::from_wide(&buf).into())
}

/// Takes shorter 8.3 aliases, longest entries first, while keeping the search order.
#[cfg(any(windows, test))]
fn compact_path_list(
    path: &OsStr,
    limit: usize,
    shorten: impl Fn(&Path) -> Option<std::path::PathBuf>,
) -> Option<OsString> {
    let original = path_width(path);
    if original <= limit {
        return None;
    }
    let mut dirs: Vec<_> = std::env::split_paths(path).collect();
    let mut longest: Vec<_> = (0..dirs.len()).collect();
    longest.sort_by_key(|&i| std::cmp::Reverse(path_width(dirs[i].as_os_str())));
    for i in longest {
        let dir = &dirs[i];
        if let Some(short) =
            shorten(dir).filter(|s| s.is_absolute() && path_width(s.as_os_str()) < path_width(dir.as_os_str()))
        {
            dirs[i] = short;
            let joined = std::env::join_paths(&dirs).ok()?;
            if path_width(&joined) <= limit {
                return Some(joined);
            }
        }
    }
    let joined = std::env::join_paths(&dirs).ok()?;
    (path_width(&joined) < original).then_some(joined)
}

/// Starts the child as the leader of its own process group on Unix, so [`kill_tree`] and
/// [`terminate_tree`] reach what it starts in turn (`gh` → `git`, `npm` → `node`, `mvnw` →
/// the JVM). A no-op elsewhere: on Windows the tree is found from the child's process id.
pub fn own_group(cmd: &mut Command) -> &mut Command {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    cmd
}

/// Starts the child as the leader of a session of its own on Unix. Like [`own_group`] it leads
/// its process group, so [`kill_tree`] and [`terminate_tree`] reach what it starts; unlike it,
/// the child has no controlling terminal, so a tool that would ask on `/dev/tty` (and be
/// stopped there as a background job when the app was started from a shell) falls back to
/// its pipes. Use it in place of `own_group`: a group leader cannot start a session. A no-op
/// elsewhere.
pub fn own_session(cmd: &mut Command) -> &mut Command {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // SAFETY: `setsid` is async-signal-safe and touches none of the parent's memory.
        unsafe {
            cmd.pre_exec(|| if libc::setsid() == -1 { Err(std::io::Error::last_os_error()) } else { Ok(()) });
        }
    }
    cmd
}

/// Kills the child and everything it started, then reaps it.
///
/// - Unix: `SIGKILL` to its process group, so spawn it with [`own_group`].
/// - Windows: `taskkill /T /F`, which walks the tree from the child's process id, then a
///   wait for what the child started to be gone.
pub fn kill_tree(child: &mut Child) {
    #[cfg(unix)]
    signal_group(child, libc::SIGKILL);
    #[cfg(windows)]
    taskkill_tree_of(child.id());
    let _ = child.kill();
    let _ = child.wait();
}

/// [`kill_tree`] for a child known by its process id (a `tokio` child): `SIGKILL` to its
/// process group (spawn it with [`own_group`]) or `taskkill /T /F` and a wait for what the
/// child started to be gone. Call it before the child is reaped, so the id still names it.
/// The child itself is left to its owner to kill and reap.
pub fn kill_tree_of(pid: u32) {
    #[cfg(unix)]
    if let Ok(pid) = libc::pid_t::try_from(pid) {
        // SAFETY: plain syscall; see `signal_group`.
        unsafe {
            libc::kill(-pid, libc::SIGKILL);
        }
    }
    #[cfg(windows)]
    taskkill_tree_of(pid);
    #[cfg(not(any(unix, windows)))]
    let _ = pid;
}

/// Whether a process with this id exists. PID reuse makes this conservative: a reused id keeps
/// whatever was tied to the old process alive, a live process is never reported dead.
pub fn process_alive(pid: u32) -> bool {
    // `kill(0, 0)` would signal the caller's own process group.
    if pid == 0 {
        return false;
    }
    #[cfg(unix)]
    {
        // Above `i32::MAX` the id would wrap to a negative value, which `kill` reads as a group.
        let Ok(pid) = libc::pid_t::try_from(pid) else { return false };
        // SAFETY: signal 0 delivers nothing; it only checks that the process exists and is reachable.
        unsafe { libc::kill(pid, 0) == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM) }
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
        use windows_sys::Win32::Foundation::{ERROR_ACCESS_DENIED, GetLastError, STILL_ACTIVE};
        use windows_sys::Win32::System::Threading::{
            GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
        };

        // SAFETY: plain call; a non-null result is a process handle owned by this function.
        let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if handle.is_null() {
            // A process we may not open still exists.
            // SAFETY: reads the thread's last error, set by the call above.
            return unsafe { GetLastError() } == ERROR_ACCESS_DENIED;
        }
        // SAFETY: `handle` is valid and nobody else owns it.
        let handle = unsafe { OwnedHandle::from_raw_handle(handle) };
        let mut code = 0u32;
        // SAFETY: a live process handle opened with query access; one out-parameter.
        let ok = unsafe { GetExitCodeProcess(handle.as_raw_handle(), &mut code) };
        // A handle that cannot be queried is not evidence that the process is gone.
        ok == 0 || code == STILL_ACTIVE as u32
    }
    #[cfg(not(any(unix, windows)))]
    {
        true
    }
}

/// The program and everything it started: an adapter may report the launcher shell, whose
/// child is the debugged program, so stopping only the reported pid leaves the program alive.
#[cfg(unix)]
pub fn process_tree(pid: i32) -> Vec<i32> {
    use std::collections::HashMap;
    let Ok(out) = std::process::Command::new("ps").args(["-A", "-o", "pid=,ppid="]).output() else {
        return vec![pid];
    };
    let mut children: HashMap<i32, Vec<i32>> = HashMap::new();
    for line in String::from_utf8_lossy(&out.stdout).lines() {
        let mut it = line.split_whitespace();
        let (Some(p), Some(parent)) = (it.next(), it.next()) else { continue };
        let (Ok(p), Ok(parent)) = (p.parse::<i32>(), parent.parse::<i32>()) else { continue };
        children.entry(parent).or_default().push(p);
    }
    let mut tree = vec![pid];
    let mut at = 0;
    while at < tree.len() {
        if let Some(kids) = children.get(&tree[at]) {
            tree.extend(kids.iter().copied());
        }
        at += 1;
    }
    tree
}

/// Every process `pid` started, directly or not, parents before their children.
pub fn descendants(pid: u32) -> Vec<u32> {
    #[cfg(unix)]
    {
        let Ok(root) = i32::try_from(pid) else { return Vec::new() };
        process_tree(root).into_iter().skip(1).filter_map(|p| u32::try_from(p).ok()).collect()
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        windows_tree::descendants(pid)
            .iter()
            // SAFETY: a live process handle opened with query access.
            .map(|h| unsafe { windows_sys::Win32::System::Threading::GetProcessId(h.as_raw_handle()) })
            .filter(|&p| p != 0)
            .collect()
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = pid;
        Vec::new()
    }
}

/// [`kill_tree`] that first asks the group to exit: `SIGTERM`, then `grace`, then `SIGKILL`.
/// Git removes its `index.lock` on `SIGTERM`, where `SIGKILL` leaves it behind and the next
/// git command fails. Windows has no such signal to send from outside the child's console,
/// so there it is [`kill_tree`].
pub fn terminate_tree(child: &mut Child, grace: Duration) {
    #[cfg(unix)]
    {
        signal_group(child, libc::SIGTERM);
        // Sleep rather than `try_wait`: the child stays unreaped, so its process id (and the
        // group id) cannot be reused before the `SIGKILL` below.
        std::thread::sleep(grace);
    }
    #[cfg(not(unix))]
    let _ = grace;
    kill_tree(child);
}

#[cfg(unix)]
fn signal_group(child: &Child, signal: libc::c_int) {
    if let Ok(pid) = libc::pid_t::try_from(child.id()) {
        // SAFETY: plain syscall. The child is not reaped yet, so `-pid` is still its group (or
        // no group at all when it was not spawned with `own_group`, and the call fails).
        unsafe {
            libc::kill(-pid, signal);
        }
    }
}

/// How long killing a tree waits for the processes the child started to be gone.
#[cfg(windows)]
const TREE_EXIT_WAIT: Duration = Duration::from_secs(5);

/// The result of one ownership read for a run or debug session.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum OwnershipState {
    /// The run or debuggee owns these processes at the time of this read.
    Live(Ownership),
    /// Skip this sample. The session has no known local debuggee yet (or is remote),
    /// or its Windows job lock is busy. A busy job must never fall back to root only.
    Pending,
    /// The run exited, the session ended, or its manager was dropped.
    Ended,
}

/// Processes a local launch owns at the time of a sample.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Ownership {
    /// Descendants and, for a group leader, the rest of its process group.
    Tree { root: u32 },
    /// A Windows run owns every member of its job.
    Job {
        root: u32,
        members: Vec<u32>,
        /// Windows returned only part of the job's process ID list.
        partial: bool,
    },
    /// A Windows debuggee shares its job with the adapter.
    JobSubtree {
        root: u32,
        members: Vec<u32>,
        /// Windows returned only part of the job's process ID list.
        partial: bool,
    },
    /// The OS tracks no ownership for this launch, so only the root is listed.
    Root { root: u32 },
}

impl Ownership {
    /// The process ID at the root of this launch.
    pub fn root(&self) -> u32 {
        match self {
            Self::Tree { root } | Self::Root { root } | Self::Job { root, .. } | Self::JobSubtree { root, .. } => *root,
        }
    }
}

#[cfg(windows)]
pub use windows_job::Job;
#[cfg(windows)]
pub use windows_tree::ProcessTree;

/// `taskkill /T /F` from `pid`, then waits (up to [`TREE_EXIT_WAIT`]) until what the child
/// started is gone: termination is asynchronous, and until a process is gone the files it
/// holds open can't be opened or deleted. The child itself is left to its owner to reap.
#[cfg(windows)]
fn taskkill_tree_of(pid: u32) {
    let started = windows_tree::descendants(pid);
    // When the child started nothing, killing it alone is the whole job:
    // `taskkill` would be a process spawn (measured at ~0.7 s here) for the
    // same outcome, and the callers kill the child themselves.
    if started.is_empty() {
        return;
    }
    let mut taskkill = Command::new("taskkill");
    prepare(&mut taskkill)
        .args(["/T", "/F", "/PID", &pid.to_string()])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let _ = taskkill.status();
    windows_tree::wait_all(&started, TREE_EXIT_WAIT);
}

/// The registry environment behind [`registry_env_changes`], read with
/// `CreateEnvironmentBlock` as Explorer does for the programs it starts after a
/// `WM_SETTINGCHANGE`. It is read again only after `HKCU\Environment` or the machine's
/// `Environment` key reports a change, so spawning a child costs two event polls.
#[cfg(windows)]
mod registry_env {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::sync::Mutex;
    use windows_sys::Win32::Foundation::{ERROR_SUCCESS, HANDLE, WAIT_OBJECT_0};
    use windows_sys::Win32::Security::{TOKEN_DUPLICATE, TOKEN_IMPERSONATE, TOKEN_QUERY};
    use windows_sys::Win32::System::Environment::{CreateEnvironmentBlock, DestroyEnvironmentBlock};
    use windows_sys::Win32::System::Registry::{
        HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_NOTIFY, REG_NOTIFY_CHANGE_LAST_SET, REG_NOTIFY_CHANGE_NAME,
        REG_NOTIFY_THREAD_AGNOSTIC, RegCloseKey, RegNotifyChangeKeyValue, RegOpenKeyExW,
    };
    use windows_sys::Win32::System::Threading::{
        CreateEventW, GetCurrentProcess, OpenProcessToken, ResetEvent, WaitForSingleObject,
    };

    type Vars = Vec<(OsString, OsString)>;

    /// An open registry key and the event its next change signals.
    struct Watch {
        key: HKEY,
        event: OwnedHandle,
    }

    // SAFETY: a registry key handle is a kernel handle, usable from any thread.
    unsafe impl Send for Watch {}

    impl Watch {
        fn new(root: HKEY, path: &str) -> Option<Self> {
            let path: Vec<u16> = path.encode_utf16().chain(Some(0)).collect();
            let mut key: HKEY = std::ptr::null_mut();
            // SAFETY: `path` is NUL-terminated; `key` receives a handle the watch owns.
            if unsafe { RegOpenKeyExW(root, path.as_ptr(), 0, KEY_NOTIFY, &mut key) } != ERROR_SUCCESS {
                return None;
            }
            // SAFETY: plain call; a non-null result is a manual-reset event handle owned here.
            let event = unsafe { CreateEventW(std::ptr::null(), 1, 0, std::ptr::null()) };
            if event.is_null() {
                // SAFETY: `key` was opened above and is closed once.
                unsafe { RegCloseKey(key) };
                return None;
            }
            // SAFETY: as above.
            let watch = Watch { key, event: unsafe { OwnedHandle::from_raw_handle(event) } };
            watch.arm().then_some(watch)
        }

        /// Asks to be told of the key's next change; `false` when it cannot be watched.
        fn arm(&self) -> bool {
            let filter = REG_NOTIFY_CHANGE_NAME | REG_NOTIFY_CHANGE_LAST_SET | REG_NOTIFY_THREAD_AGNOSTIC;
            // SAFETY: both handles are owned by the watch and open.
            let status = unsafe { RegNotifyChangeKeyValue(self.key, 0, filter, self.event.as_raw_handle(), 1) };
            status == ERROR_SUCCESS
        }

        /// Whether the key changed since the last call; re-arms the watch when it did.
        fn changed(&self) -> bool {
            let event: HANDLE = self.event.as_raw_handle();
            // SAFETY: an event handle owned by the watch.
            if unsafe { WaitForSingleObject(event, 0) } != WAIT_OBJECT_0 {
                return false;
            }
            // SAFETY: as above.
            unsafe { ResetEvent(event) };
            self.arm();
            true
        }
    }

    impl Drop for Watch {
        fn drop(&mut self) {
            // SAFETY: the key was opened by `Watch::new` and is closed once.
            unsafe { RegCloseKey(self.key) };
        }
    }

    struct State {
        startup: Vars,
        current: Vars,
        watches: Vec<Watch>,
    }

    static STATE: Mutex<Option<State>> = Mutex::new(None);

    pub(super) fn record() {
        let mut state = STATE.lock().unwrap_or_else(|e| e.into_inner());
        if state.is_none() {
            *state = Some(start());
        }
    }

    fn start() -> State {
        // Watch before reading: a change in between is then read again, not missed.
        let watches = [
            (HKEY_CURRENT_USER, "Environment"),
            (HKEY_LOCAL_MACHINE, "SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment"),
        ]
        .into_iter()
        .filter_map(|(root, path)| Watch::new(root, path))
        .collect();
        let startup = read().unwrap_or_default();
        State { current: startup.clone(), startup, watches }
    }

    pub(super) fn changes() -> Vec<(OsString, Option<OsString>)> {
        let mut guard = STATE.lock().unwrap_or_else(|e| e.into_inner());
        let state = guard.get_or_insert_with(start);
        // Poll every watch: each one that fired must be re-armed.
        let changed = state.watches.iter().fold(false, |any, watch| watch.changed() | any);
        if changed && let Some(fresh) = read() {
            state.current = fresh;
        }
        if state.current == state.startup {
            return Vec::new();
        }
        super::registry_diff(&|k| std::env::var_os(k), &state.startup, &state.current)
    }

    /// The environment a program Explorer starts now would get; `None` when it cannot be read.
    pub(super) fn read() -> Option<Vars> {
        let mut token: HANDLE = std::ptr::null_mut();
        let access = TOKEN_QUERY | TOKEN_DUPLICATE | TOKEN_IMPERSONATE;
        // SAFETY: this process's pseudo-handle; `token` receives a handle owned here.
        if unsafe { OpenProcessToken(GetCurrentProcess(), access, &mut token) } == 0 {
            return None;
        }
        // SAFETY: as above.
        let token = unsafe { OwnedHandle::from_raw_handle(token) };
        let mut block: *mut core::ffi::c_void = std::ptr::null_mut();
        // SAFETY: an open token; `block` receives a block destroyed below.
        if unsafe { CreateEnvironmentBlock(&mut block, token.as_raw_handle(), 0) } == 0 || block.is_null() {
            return None;
        }
        // SAFETY: the block holds `NAME=VALUE` entries, each NUL-terminated, then a final NUL.
        let vars = unsafe { parse_block(block as *const u16) };
        // SAFETY: the block was created above and is destroyed once.
        unsafe { DestroyEnvironmentBlock(block) };
        Some(vars)
    }

    /// # Safety
    /// `block` points to UTF-16 entries, each NUL-terminated, ended by an empty one.
    unsafe fn parse_block(block: *const u16) -> Vars {
        let mut vars = Vars::new();
        let mut at = block;
        loop {
            let mut len = 0;
            // SAFETY: the caller guarantees the terminating NULs.
            while unsafe { *at.add(len) } != 0 {
                len += 1;
            }
            if len == 0 {
                return vars;
            }
            // SAFETY: the `len` units before the NUL were just read.
            let entry = unsafe { std::slice::from_raw_parts(at, len) };
            // Per-drive directories (`=C:=C:\dir`) have an empty name: skip them.
            if let Some(eq) = entry.iter().skip(1).position(|&c| c == u16::from(b'=')) {
                let eq = eq + 1;
                vars.push((OsString::from_wide(&entry[..eq]), OsString::from_wide(&entry[eq + 1..])));
            }
            // SAFETY: the entry's NUL is followed by the next entry or the final NUL.
            at = unsafe { at.add(len + 1) };
        }
    }

    #[cfg(test)]
    mod tests {
        #[test]
        fn reads_this_users_environment() {
            let vars = super::read().expect("environment block");
            let get = |k: &str| vars.iter().find(|(n, _)| n.eq_ignore_ascii_case(k)).map(|(_, v)| v.clone());
            assert!(get("SystemRoot").is_some_and(|v| !v.is_empty()), "{vars:?}");
            assert!(get("Path").is_some_and(|v| !v.is_empty()), "{vars:?}");
            assert!(vars.iter().all(|(k, _)| !k.is_empty() && !k.to_string_lossy().contains('=')));
        }
    }
}

#[cfg(windows)]
mod windows_tree {
    use std::collections::HashSet;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::time::{Duration, Instant};
    use windows_sys::Win32::Foundation::{FILETIME, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW, TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::System::Threading::{
        GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
        TerminateProcess, WaitForSingleObject,
    };

    /// Owned handles to a program and its current descendants, retained even if its launcher exits.
    pub struct ProcessTree {
        processes: Vec<OwnedHandle>,
    }

    impl ProcessTree {
        pub fn capture(pid: u32) -> Self {
            let Some(root) = open_with(pid, PROCESS_TERMINATE) else { return Self { processes: Vec::new() } };
            let children = descendants_with(pid, PROCESS_TERMINATE);
            Self { processes: std::iter::once(root).chain(children).collect() }
        }

        pub fn is_running(&self) -> bool {
            self.processes.iter().any(|process| {
                // SAFETY: an owned process handle opened with SYNCHRONIZE access.
                unsafe {
                    WaitForSingleObject(process.as_raw_handle(), 0) == windows_sys::Win32::Foundation::WAIT_TIMEOUT
                }
            })
        }

        /// Requests termination children first; poll `is_running` until termination completes.
        pub fn terminate(&self) {
            for process in self.processes.iter().rev() {
                // SAFETY: an owned process handle opened with TERMINATE access, never a reused pid.
                unsafe { TerminateProcess(process.as_raw_handle(), 1) };
            }
        }
    }

    /// Every process `root` started, directly or not, opened so it can be waited for. A
    /// parent's id is reused once it is gone, so a process counts only if it started after
    /// its parent.
    pub(super) fn descendants(root: u32) -> Vec<OwnedHandle> {
        descendants_with(root, 0)
    }

    fn descendants_with(root: u32, access: u32) -> Vec<OwnedHandle> {
        let Some(root_started) = open(root).as_ref().and_then(started) else { return Vec::new() };
        let processes = processes();
        let mut seen = HashSet::from([root]);
        let mut parents = vec![(root, root_started)];
        let mut found = Vec::new();
        while let Some((parent, parent_started)) = parents.pop() {
            for &(pid, ppid) in &processes {
                if ppid != parent || !seen.insert(pid) {
                    continue;
                }
                let Some(handle) = open_with(pid, access) else { continue };
                if let Some(at) = started(&handle).filter(|&at| at >= parent_started) {
                    parents.push((pid, at));
                    found.push(handle);
                }
            }
        }
        found
    }

    pub(super) fn wait_all(processes: &[OwnedHandle], within: Duration) {
        let until = Instant::now() + within;
        for process in processes {
            let left = until.saturating_duration_since(Instant::now());
            // SAFETY: a live process handle opened with SYNCHRONIZE access.
            unsafe { WaitForSingleObject(process.as_raw_handle(), left.as_millis().min(u32::MAX as u128 - 1) as u32) };
        }
    }

    /// (process id, parent process id) of every running process.
    fn processes() -> Vec<(u32, u32)> {
        let mut out = Vec::new();
        // SAFETY: a snapshot handle owned here and an entry sized as the API requires.
        unsafe {
            let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snapshot.is_null() || snapshot == INVALID_HANDLE_VALUE {
                return out;
            }
            let snapshot = OwnedHandle::from_raw_handle(snapshot);
            let mut entry = PROCESSENTRY32W { dwSize: size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
            let mut more = Process32FirstW(snapshot.as_raw_handle(), &mut entry);
            while more != 0 {
                out.push((entry.th32ProcessID, entry.th32ParentProcessID));
                more = Process32NextW(snapshot.as_raw_handle(), &mut entry);
            }
        }
        out
    }

    fn open(pid: u32) -> Option<OwnedHandle> {
        open_with(pid, 0)
    }

    fn open_with(pid: u32, access: u32) -> Option<OwnedHandle> {
        // SAFETY: plain call; a non-null result is a process handle owned by the caller.
        let handle = unsafe { OpenProcess(PROCESS_SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION | access, 0, pid) };
        // SAFETY: as above.
        (!handle.is_null()).then(|| unsafe { OwnedHandle::from_raw_handle(handle) })
    }

    /// When the process started, in 100 ns ticks since 1601.
    fn started(process: &OwnedHandle) -> Option<u64> {
        let (mut created, mut exited, mut kernel, mut user) =
            (FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
        // SAFETY: a live process handle opened with query access; four out-parameters.
        let ok = unsafe { GetProcessTimes(process.as_raw_handle(), &mut created, &mut exited, &mut kernel, &mut user) };
        (ok != 0).then(|| (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime))
    }
}

/// A kernel job object over one launched process tree. Everything a launch starts joins
/// the job by inheritance, so [`Job::terminate`] ends the whole tree — also processes
/// started after the launch's snapshot was taken, orphans of a launcher that already
/// exited (where a `taskkill /T /F` from the tracked pid no longer finds them), and
/// processes born in the window a process-enumeration kill would miss. Spawns assign
/// their root right after it starts; when the assignment fails (an enclosing job that
/// disallows nesting, an already-exited pid), callers fall back to `taskkill /T /F`.
#[cfg(windows)]
mod windows_job {
    use std::mem::size_of;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};
    use windows_sys::Win32::Foundation::{ERROR_MORE_DATA, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, IsProcessInJob, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JOBOBJECT_BASIC_LIMIT_INFORMATION, JOBOBJECT_BASIC_PROCESS_ID_LIST, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JobObjectBasicProcessIdList, JobObjectExtendedLimitInformation, QueryInformationJobObject,
        SetInformationJobObject, TerminateJobObject,
    };
    use windows_sys::Win32::System::Threading::{
        IO_COUNTERS, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SET_QUOTA, PROCESS_TERMINATE,
    };

    /// A job object holding one launch's processes. The handle is kept open for the
    /// launch's lifetime: `KILL_ON_JOB_CLOSE` ends anything still in the job when the
    /// launch record (a run entry, a debug session) is finally dropped.
    pub struct Job(OwnedHandle);

    // The Win32 list includes its first id. The remaining ids follow it in the same buffer.
    #[repr(C)]
    struct ProcessList<const EXTRA: usize> {
        header: JOBOBJECT_BASIC_PROCESS_ID_LIST,
        extra: [usize; EXTRA],
    }

    impl Job {
        /// Takes the just-started `child` into a new job, so everything it starts is in
        /// there too. `None` when the job could not be made or the process rejected the
        /// assignment (callers fall back to `taskkill /T /F` from the child's pid).
        pub fn for_child(child: &std::process::Child) -> Option<Job> {
            // SAFETY: the child's own handle is a live process handle.
            Self::from_handle(child.as_raw_handle())
        }

        /// [`Job::for_child`] for a process known by its id (a PTY child, a follow-up run,
        /// a `tokio` child). `None` when the id no longer names an openable process — a
        /// caller that holds the child cannot have had it reaped, so this is a dead or
        /// already-gone launch.
        pub fn for_pid(pid: u32) -> Option<Job> {
            // SAFETY: plain call; a non-null result is a process handle owned by the caller.
            // Assignment needs `SET_QUOTA | TERMINATE` on the process.
            let handle = unsafe { OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid) };
            if handle.is_null() {
                return None;
            }
            // SAFETY: the handle was just opened and is owned here.
            let handle = unsafe { OwnedHandle::from_raw_handle(handle) };
            Self::from_handle(handle.as_raw_handle())
        }

        fn from_handle(handle: RawHandle) -> Option<Job> {
            // SAFETY: plain calls; a non-null result is a job handle owned by the caller.
            let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
            if job.is_null() || job == INVALID_HANDLE_VALUE {
                return None;
            }
            // SAFETY: the job handle is owned here and `limits` is sized as the API requires.
            let job = unsafe { OwnedHandle::from_raw_handle(job) };
            let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
                BasicLimitInformation: JOBOBJECT_BASIC_LIMIT_INFORMATION {
                    PerProcessUserTimeLimit: 0,
                    PerJobUserTimeLimit: 0,
                    LimitFlags: JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
                    MinimumWorkingSetSize: 0,
                    MaximumWorkingSetSize: 0,
                    ActiveProcessLimit: 0,
                    Affinity: 0,
                    PriorityClass: 0,
                    SchedulingClass: 0,
                },
                IoInfo: IO_COUNTERS {
                    ReadOperationCount: 0,
                    WriteOperationCount: 0,
                    OtherOperationCount: 0,
                    ReadTransferCount: 0,
                    WriteTransferCount: 0,
                    OtherTransferCount: 0,
                },
                ProcessMemoryLimit: 0,
                JobMemoryLimit: 0,
                PeakProcessMemoryUsed: 0,
                PeakJobMemoryUsed: 0,
            };
            // SAFETY: the job handle is owned here and `limits` is sized as the API requires.
            let ok = unsafe {
                SetInformationJobObject(
                    job.as_raw_handle(),
                    JobObjectExtendedLimitInformation,
                    &mut limits as *mut _ as *const _,
                    size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                )
            };
            if ok == 0 {
                return None;
            }
            // SAFETY: the process handle belongs to the just-spawned child and outlives
            // this call; the job handle is owned here.
            let ok = unsafe { AssignProcessToJobObject(job.as_raw_handle(), handle) };
            if ok == 0 {
                return None;
            }
            Some(Job(job))
        }

        /// Adds another just-started root of the same launch to the job (a Go build's
        /// follow-up run, a JVM a debug session starts itself). `false` when it did not
        /// take; the process then relies on its own kill.
        pub fn assign_pid(&self, pid: u32) -> bool {
            // SAFETY: plain call; the handle is opened only to assign it, and the job
            // handle is owned and valid.
            let handle = unsafe { OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid) };
            if handle.is_null() {
                return false;
            }
            // SAFETY: both handles are valid for the duration of the call.
            let ok = unsafe { AssignProcessToJobObject(self.0.as_raw_handle(), handle) };
            // SAFETY: the process handle was opened above and is owned here.
            unsafe { drop(OwnedHandle::from_raw_handle(handle)) };
            ok != 0
        }

        /// Whether the running process belongs to this specific launch's job.
        pub fn contains_pid(&self, pid: u32) -> bool {
            // SAFETY: a non-null result is a process handle owned by this call.
            let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
            if handle.is_null() {
                return false;
            }
            // SAFETY: the process handle was just opened above and the job handle is owned here.
            let handle = unsafe { OwnedHandle::from_raw_handle(handle) };
            let mut contained = 0;
            // SAFETY: both handles remain valid and `contained` is a writable BOOL.
            (unsafe { IsProcessInJob(handle.as_raw_handle(), self.0.as_raw_handle(), &mut contained) }) != 0
                && contained != 0
        }

        /// Terminates every process in the job. `false` when the call failed (the job
        /// handle is invalid): callers then fall back to `taskkill /T /F`. Termination is
        /// asynchronous; poll [`Job::is_running`] (bounded by [`TREE_EXIT_WAIT`]) until
        /// the tree is gone.
        pub fn terminate(&self) -> bool {
            // SAFETY: a job handle owned here.
            unsafe { TerminateJobObject(self.0.as_raw_handle(), 1) != 0 }
        }

        /// Whether any process of the launch is still in the job. When the job's state
        /// cannot be read, reports gone: waits on this must not wedge, and a kill via
        /// [`Job::terminate`] does not depend on the answer.
        pub fn is_running(&self) -> bool {
            self.query_process_ids::<0>(1)
                .is_some_and(|(list, partial)| partial || list.header.NumberOfProcessIdsInList > 0)
        }

        /// The job's process ids and whether the list may be incomplete.
        pub fn process_ids(&self) -> (Vec<u32>, bool) {
            self.process_ids_with_limit(1024)
        }

        pub(super) fn process_ids_with_limit(&self, limit: usize) -> (Vec<u32>, bool) {
            let Some((list, partial)) = self.query_process_ids::<63>(limit.min(64)) else {
                return (Vec::new(), true);
            };
            if !partial || limit <= 64 {
                return (list.ids(), partial);
            }
            let assigned = list.header.NumberOfAssignedProcesses as usize;
            let capacity = assigned.saturating_add(8).clamp(64, limit);
            match self.query_process_ids::<1023>(capacity) {
                Some((larger, partial)) => (larger.ids(), partial),
                None => (list.ids(), true),
            }
        }

        fn query_process_ids<const EXTRA: usize>(&self, capacity: usize) -> Option<(ProcessList<EXTRA>, bool)> {
            let mut buffer = ProcessList { header: Default::default(), extra: [0; EXTRA] };
            let bytes = size_of::<JOBOBJECT_BASIC_PROCESS_ID_LIST>() + (capacity - 1) * size_of::<usize>();
            assert!(bytes <= size_of::<ProcessList<EXTRA>>());
            let mut returned = 0;
            // SAFETY: the job handle is owned here and the aligned buffer holds at least `bytes` bytes.
            let ok = unsafe {
                QueryInformationJobObject(
                    self.0.as_raw_handle(),
                    JobObjectBasicProcessIdList,
                    &mut buffer as *mut _ as *mut _,
                    bytes as u32,
                    &mut returned,
                )
            };
            if ok == 0 && std::io::Error::last_os_error().raw_os_error() != Some(ERROR_MORE_DATA as i32) {
                return None;
            }
            let partial = ok == 0 || buffer.header.NumberOfProcessIdsInList < buffer.header.NumberOfAssignedProcesses;
            Some((buffer, partial))
        }
    }

    impl<const EXTRA: usize> ProcessList<EXTRA> {
        fn ids(&self) -> Vec<u32> {
            self.header
                .ProcessIdList
                .iter()
                .chain(&self.extra)
                .take(self.header.NumberOfProcessIdsInList as usize)
                .filter_map(|&pid| u32::try_from(pid).ok().filter(|&pid| pid != 0))
                .collect()
        }
    }
}

/// Gives `cmd` the host's environment back when the IDE runs from an AppImage. `AppRun` and
/// its hooks point `LD_LIBRARY_PATH`, `PATH`, `XDG_DATA_DIRS`, `GIO_MODULE_DIR`, `GTK_PATH`,
/// `GST_PLUGIN_*`, ... into the mounted image for the IDE itself; a host program that
/// inherits them loads the image's (older) libraries and plugins next to its own, e.g.
/// `curl: symbol lookup error ... nghttp2_...`. The IDE process keeps its environment
/// (WebKit and GTK still need it). Then applies the [`set_env_overlay`] variables and
/// those of a manual HTTP proxy ([`crate::proxy_settings::ProxySettings::child_env`]) or, when
/// nothing names a proxy, of the Auto mode's forwarder ([`set_auto_proxy`]),
/// and the login shell's variables this process lacks ([`shell_env`]: an app started from
/// Finder/Dock doesn't have what rc files export, such as `GOPATH`, `JAVA_HOME` or
/// `MAVEN_OPTS`). A child whose `current_dir` is inside a project also gets the project's
/// environment ([`crate::project_env`]), so set it first. Variables the call site has
/// already set are kept.
pub fn host_env(cmd: &mut Command) -> &mut Command {
    host_env_with(cmd, NO_NAMES)
}

/// [`host_env`] for a child that gets the variables `later` names after it: when one is a
/// proxy's, the Auto mode's forwarder stays out, and so does the manual proxy's variable of that
/// name in either case. A child whose environment is read back and kept passes
/// [`NO_AUTO_PROXY`]: the forwarder ends with the IDE.
pub fn host_env_with<K: AsRef<OsStr>>(cmd: &mut Command, later: impl IntoIterator<Item = K>) -> &mut Command {
    let dir = cmd.get_current_dir().map(Path::to_path_buf);
    let explicit: Vec<OsString> = cmd.get_envs().map(|(k, _)| k.to_owned()).collect();
    // Before the changes are decided: a login shell read that ends in between may name a proxy.
    let shell: Vec<_> = shell_env_for(dir.as_deref()).collect();
    // A caller may have added the shell's already: those are no choice made for this child.
    let from_shell = |k: &OsStr, v: Option<&OsStr>| shell.iter().any(|(n, value)| n == k && v == Some(value));
    let chosen = cmd.get_envs().filter(|(k, v)| !from_shell(k, *v)).map(|(k, _)| k.to_owned());
    let mut own: Vec<OsString> = chosen.chain(owned(later)).collect();
    if is_container_cli(cmd.get_program()) {
        own.push(NO_AUTO_PROXY.into());
    }
    let fixes = launch_changes(dir.as_deref(), &own);
    if fixes.is_empty() && shell.is_empty() {
        return cmd;
    }
    let inherited = |key: &OsStr| !explicit.iter().any(|k| same_key(k, key));
    for (key, value) in fixes.into_iter().filter(|(k, _)| inherited(k)) {
        match value {
            Some(v) => cmd.env(key, v),
            None => cmd.env_remove(key),
        };
    }
    for (key, value) in shell.into_iter().filter(|(k, _)| inherited(k)) {
        cmd.env(key, value);
    }
    cmd
}

/// The [`host_env`] changes as `(name, value)` pairs, `None` meaning "remove", for spawners
/// that are not a `std::process::Command` (a PTY `CommandBuilder`). Apply before the call
/// site's own variables. Empty outside an AppImage without an overlay.
pub fn host_env_fixes() -> Vec<(OsString, Option<OsString>)> {
    configured_changes(None, &[])
}

/// [`host_env_fixes`] for a child started in `dir`, the environment of the project holding it included.
pub fn host_env_fixes_in(dir: &Path) -> Vec<(OsString, Option<OsString>)> {
    configured_changes(Some(dir), &[])
}

/// This process's environment as a child should inherit it (see [`host_env`]), for call
/// sites that build a child's environment from the IDE's own instead of inheriting it, or
/// read it. Without the Auto mode's forwarder, which only a launch gets ([`launch_vars_in`]).
pub fn host_vars() -> impl Iterator<Item = (OsString, OsString)> {
    apply_changes(std::env::vars_os().collect(), &configured_changes(None, &[])).into_iter()
}

/// [`host_vars`] for a child started in `dir`.
pub fn host_vars_in(dir: &Path) -> impl Iterator<Item = (OsString, OsString)> {
    apply_changes(std::env::vars_os().collect(), &configured_changes(Some(dir), &[])).into_iter()
}

/// [`host_vars_in`] for starting a child that gets the variables `later` names after them, as
/// [`host_env_with`]. A caller that adds [`shell_env_in`] reads that first, for the same reason.
pub fn launch_vars_in<K: AsRef<OsStr>>(
    dir: &Path,
    later: impl IntoIterator<Item = K>,
) -> impl Iterator<Item = (OsString, OsString)> {
    apply_changes(std::env::vars_os().collect(), &launch_changes(Some(dir), &owned(later).collect::<Vec<_>>()))
        .into_iter()
}

/// Only what [`launch_vars_in`] adds for the Auto mode's forwarder, for a program that another
/// process, started without it, launches.
pub fn auto_proxy_vars_in<K: AsRef<OsStr>>(dir: &Path, later: impl IntoIterator<Item = K>) -> Vec<(String, String)> {
    let own: Vec<_> = owned(later).collect();
    let added = auto_proxy::changes(&configured_changes(Some(dir), &own), &own).into_iter();
    added.filter_map(|(k, v)| Some((k.into_string().ok()?, v?.into_string().ok()?))).collect()
}

fn owned<K: AsRef<OsStr>>(names: impl IntoIterator<Item = K>) -> impl Iterator<Item = OsString> {
    names.into_iter().map(|name| name.as_ref().to_owned())
}

/// Whether `(key, value)` can go into a Windows environment block (`KEY=VALUE\0`
/// entries, then a final `\0`). `CreateProcessW` / `NtCreateUserProcess` returns
/// `ERROR_INVALID_PARAMETER` (os error 87) when an entry has an empty name or an
/// interior NUL. That happens when a `REG_MULTI_SZ` user environment value is
/// loaded into the process or re-read from the registry (#6806): the extra NUL
/// is treated as an entry separator and leaves a fragment with no `=`.
pub fn is_spawnable_env_pair(key: &OsStr, value: &OsStr) -> bool {
    !key.is_empty() && !contains_ascii(key, 0) && !contains_ascii(key, b'=') && !contains_ascii(value, 0)
}

fn contains_ascii(s: &OsStr, byte: u8) -> bool {
    s.as_encoded_bytes().contains(&byte)
}

/// [`host_vars`] without pairs that a Windows PTY spawn would reject.
pub fn spawnable_host_vars() -> impl Iterator<Item = (OsString, OsString)> {
    host_vars().filter(|(k, v)| is_spawnable_env_pair(k, v))
}

/// [`launch_vars_in`] without pairs that a Windows PTY spawn would reject.
pub fn spawnable_launch_vars_in<K: AsRef<OsStr>>(
    dir: &Path,
    later: impl IntoIterator<Item = K>,
) -> impl Iterator<Item = (OsString, OsString)> {
    launch_vars_in(dir, later).filter(|(k, v)| is_spawnable_env_pair(k, v))
}

/// [`std::env::var_os`] as a child should see it (see [`host_env`]), the login shell's value
/// included when this process lacks the variable. Never the Auto mode's forwarder, as
/// [`host_vars`].
pub fn host_var_os(key: impl AsRef<OsStr>) -> Option<OsString> {
    host_var_os_for(None, key.as_ref())
}

/// [`host_var_os`] for a child started in `dir`.
pub fn host_var_os_in(dir: &Path, key: impl AsRef<OsStr>) -> Option<OsString> {
    host_var_os_for(Some(dir), key.as_ref())
}

fn host_var_os_for(dir: Option<&Path>, key: &OsStr) -> Option<OsString> {
    child_var_in(&configured_changes(dir, &[]), key)
}

/// `key` in this process's environment with `changes`, else in the login shell's.
fn child_var_in(changes: &[Change], key: &OsStr) -> Option<OsString> {
    match changes.iter().find(|(k, _)| same_key(k, key)) {
        Some((_, fixed)) => fixed.clone(),
        // Not in the overlay or the project's environment either: both are in the changes.
        None => std::env::var_os(key)
            .or_else(|| login_env()?.iter().find(|(k, _)| k == key).map(|(_, value)| value.clone())),
    }
}

/// `vars` with `changes` applied (`None` removes), new names appended.
fn apply_changes(
    mut vars: Vec<(OsString, OsString)>,
    changes: &[(OsString, Option<OsString>)],
) -> Vec<(OsString, OsString)> {
    for (key, value) in changes {
        let at = vars.iter().position(|(k, _)| same_key(k, key));
        match (at, value) {
            (Some(i), Some(v)) => vars[i].1 = v.clone(),
            (Some(i), None) => {
                vars.remove(i);
            }
            (None, Some(v)) => vars.push((key.clone(), v.clone())),
            (None, None) => {}
        }
    }
    vars
}

/// [`configured_changes`] and, unless they or the child's `own` variables name a proxy, the
/// Auto mode's forwarder.
fn launch_changes(dir: Option<&Path>, own: &[OsString]) -> Vec<Change> {
    let mut changes = configured_changes(dir, own);
    let proxy = auto_proxy::changes(&changes, own);
    changes.retain(|(k, _)| !proxy.iter().any(|(p, _)| same_key(p, k)));
    changes.extend(proxy);
    changes
}

/// A variable's new value, `None` meaning "remove".
type Change = (OsString, Option<OsString>);

/// The registry's changes (Windows), the AppImage fixes, the overlay, the manual proxy's,
/// then those of the project holding `dir` (a later one wins); one entry per name. The child sets
/// its `own` variables itself.
fn configured_changes(dir: Option<&Path>, own: &[OsString]) -> Vec<Change> {
    let mut changes = registry_env_changes();
    changes.extend(appimage_fixes());
    let overlay = env_overlay();
    changes.retain(|(k, _)| !overlay.iter().any(|(o, _)| same_key(o, k)));
    changes.extend(overlay.iter().cloned());
    let project = dir.map(crate::project_env::for_dir).unwrap_or_default();
    // A manual HTTP proxy reaches tools that read `HTTP_PROXY` (language servers, git, curl).
    let named = own.iter().chain(project.iter().map(|(k, _)| k));
    let proxy = auto_proxy::manual_changes(&named.map(OsString::as_os_str).collect::<Vec<_>>());
    changes.retain(|(k, _)| !proxy.iter().any(|(p, _)| same_key(p, k)));
    changes.extend(proxy);
    changes.retain(|(k, _)| !project.iter().any(|(p, _)| same_key(p, k)));
    changes.extend(project.iter().cloned());
    changes
}

/// Whether two variable names are the same variable: Windows ignores case (`Path` is `PATH`).
pub(crate) fn same_key(a: &OsStr, b: &OsStr) -> bool {
    if cfg!(windows) { a.eq_ignore_ascii_case(b) } else { a == b }
}

/// What changed in the environment Windows gives new programs (the registry's machine and
/// user variables) since this process started. A program installed meanwhile (Node.js, a
/// JDK) adds its folder to `Path`; a child of the IDE must find it, as a program started
/// from Explorer would, without restarting the IDE. Empty elsewhere.
fn registry_env_changes() -> Vec<(OsString, Option<OsString>)> {
    #[cfg(windows)]
    {
        registry_env::changes()
    }
    #[cfg(not(windows))]
    {
        Vec::new()
    }
}

/// Remembers the registry environment this process starts with, so that later changes reach
/// new children. Call at startup (otherwise the first child spawn records it). Does nothing
/// outside Windows.
pub fn record_startup_registry_env() {
    #[cfg(windows)]
    registry_env::record();
}

/// The entry of a `PATH`-like list as compared: without a trailing separator, and on
/// Windows without case.
#[cfg_attr(not(windows), allow(dead_code))]
fn path_entry_key(dir: &Path) -> OsString {
    normalized_path_entry(dir, cfg!(windows))
}

fn normalized_path_entry(dir: &Path, fold_case: bool) -> OsString {
    let text = dir.as_os_str().as_encoded_bytes();
    let end = text.iter().rposition(|&byte| !matches!(byte, b'\\' | b'/')).map_or(0, |index| index + 1);
    // Keep drive-relative C: distinct from the root C:\, and empty PATH entries distinct from /.
    let end = if end == 0 || (end == 2 && text[1] == b':') { text.len().min(end + 1) } else { end };
    let mut key = text[..end].to_vec();
    if fold_case {
        key.make_ascii_lowercase();
    }
    if cfg!(windows) && !key.starts_with(br"\\?\") {
        for byte in &mut key {
            if *byte == b'/' {
                *byte = b'\\';
            }
        }
    }
    // SAFETY: trimmed or replaced only ASCII separators and folded only ASCII bytes.
    unsafe { OsString::from_encoded_bytes_unchecked(key) }
}

/// Retains the first spelling of each directory in search order. Case variants are kept
/// because even on Windows a directory can contain distinct names that differ only in case.
pub fn deduplicate_path(path: &OsStr) -> OsString {
    filter_path(path, |_| true)
}

fn filter_path(path: &OsStr, keep: impl Fn(&Path) -> bool) -> OsString {
    let mut seen = std::collections::HashSet::new();
    let mut changed = false;
    let dirs: Vec<_> = std::env::split_paths(path)
        .filter(|dir| {
            let retain = seen.insert(normalized_path_entry(dir, false)) && keep(dir);
            changed |= !retain;
            retain
        })
        .collect();
    if changed { std::env::join_paths(dirs).unwrap_or_else(|_| path.to_owned()) } else { path.to_owned() }
}

/// `old` → `fresh` applied to this process's `PATH`-like list `process`: entries that
/// `fresh` dropped are removed and those it added are appended, so what the IDE put on
/// `PATH` itself (managed tools, the user's `Path`) stays where it is.
#[cfg_attr(not(windows), allow(dead_code))]
fn rebase_path_list(process: &OsStr, old: &OsStr, fresh: &OsStr) -> OsString {
    let entries = |list: &OsStr| -> Vec<std::path::PathBuf> {
        std::env::split_paths(list).filter(|d| !d.as_os_str().is_empty()).collect()
    };
    let old: Vec<_> = entries(old).iter().map(|d| path_entry_key(d)).collect();
    let fresh = entries(fresh);
    let fresh_keys: Vec<_> = fresh.iter().map(|d| path_entry_key(d)).collect();
    let mut out: Vec<std::path::PathBuf> = entries(process)
        .into_iter()
        .filter(|d| {
            let key = path_entry_key(d);
            !old.contains(&key) || fresh_keys.contains(&key)
        })
        .collect();
    for (dir, key) in fresh.into_iter().zip(fresh_keys) {
        if !old.contains(&key) && !out.iter().any(|d| path_entry_key(d) == key) {
            out.push(dir);
        }
    }
    std::env::join_paths(out).unwrap_or_else(|_| process.to_owned())
}

/// The changes that bring this process's environment (`process`) from the registry
/// environment it started with (`old`) to the current one (`fresh`): new and changed
/// variables; removed ones while this process still has the value it started with; and
/// `PATH` rebased ([`rebase_path_list`]).
#[cfg_attr(not(windows), allow(dead_code))]
fn registry_diff(
    process: &dyn Fn(&OsStr) -> Option<OsString>,
    old: &[(OsString, OsString)],
    fresh: &[(OsString, OsString)],
) -> Vec<(OsString, Option<OsString>)> {
    let get =
        |vars: &[(OsString, OsString)], k: &OsStr| vars.iter().find(|(n, _)| same_key(n, k)).map(|(_, v)| v.clone());
    let mut out = Vec::new();
    for (key, value) in fresh {
        let before = get(old, key);
        if before.as_ref() == Some(value) {
            continue;
        }
        let current = process(key);
        if key.eq_ignore_ascii_case("PATH") {
            let current = current.unwrap_or_default();
            let rebased = rebase_path_list(&current, before.as_deref().unwrap_or_default(), value);
            if rebased != current {
                out.push((key.clone(), Some(rebased)));
            }
        } else if current.as_ref() != Some(value) {
            out.push((key.clone(), Some(value.clone())));
        }
    }
    for (key, value) in old {
        if get(fresh, key).is_none() && process(key).as_ref() == Some(value) {
            out.push((key.clone(), None));
        }
    }
    out
}

/// Read on every call, not cached: startup rewrites `PATH` (login shell, managed tools).
fn appimage_fixes() -> Vec<(OsString, Option<OsString>)> {
    if !cfg!(target_os = "linux") || std::env::var_os("APPDIR").is_none() {
        return Vec::new();
    }
    appimage_env_fixes(&std::env::vars_os().collect::<Vec<_>>())
}

/// Variables the AppImage runtime sets to describe the IDE's own launch.
const APPIMAGE_LAUNCH_VARS: [&str; 4] = ["APPDIR", "APPIMAGE", "ARGV0", "OWD"];

/// What to change in `vars` (an environment) so a child sees the host's environment rather
/// than the AppImage's: every `:`-separated entry inside `$APPDIR` — or inside *any*
/// AppImage mount, since an in-app update restart inherits the previous mount's entries
/// alongside the new one — is dropped (a saved `<NAME>_ORIG` wins when present),
/// variables left empty are removed, and so are the runtime's own launch variables.
/// Nothing changes when `APPDIR` is not set.
fn appimage_env_fixes(vars: &[(OsString, OsString)]) -> Vec<(OsString, Option<OsString>)> {
    let get = |name: &str| vars.iter().find(|(k, _)| k == name).map(|(_, v)| v);
    let Some(appdir) =
        get("APPDIR").and_then(|v| v.to_str()).map(|v| v.trim_end_matches('/')).filter(|v| !v.is_empty())
    else {
        return Vec::new();
    };
    let inside = |entry: &str| {
        let own = entry.strip_prefix(appdir).is_some_and(|rest| rest.is_empty() || rest.starts_with('/'));
        // AppImages extract to `/tmp/.mount_<name>`; an entry under another mount is
        // another image's (e.g. the pre-update one a restart inherited), never the host's.
        own || entry.starts_with("/tmp/.mount_")
    };
    let mut fixes = Vec::new();
    for (key, value) in vars {
        let (Some(name), Some(value)) = (key.to_str(), value.to_str()) else { continue };
        let fixed = if APPIMAGE_LAUNCH_VARS.contains(&name) {
            None
        } else if value.split(':').any(inside) {
            match get(&format!("{name}_ORIG")) {
                Some(orig) => Some(orig.clone()),
                None => {
                    let kept: Vec<&str> = value.split(':').filter(|e| !e.is_empty() && !inside(e)).collect();
                    Some(OsString::from(kept.join(":")))
                }
            }
        } else if name == "GTK_THEME" && value.is_empty() {
            // linuxdeploy-plugin-gtk exports `GTK_THEME="$APPIMAGE_GTK_THEME"`, usually empty.
            None
        } else {
            continue;
        };
        fixes.push((key.clone(), fixed.filter(|v| !v.is_empty())));
    }
    fixes
}

type Vars = Arc<Vec<(OsString, OsString)>>;
type Changes = Arc<Vec<(OsString, Option<OsString>)>>;

static SHELL_ENV: RwLock<Option<Vars>> = RwLock::new(None);
static OVERLAY: RwLock<Option<Changes>> = RwLock::new(None);

/// Records the login shell's environment: read at startup off the main thread, and again
/// by Reload Environment.
pub fn set_shell_env(vars: Vec<(OsString, OsString)>) {
    *SHELL_ENV.write().unwrap_or_else(|e| e.into_inner()) = Some(Arc::new(vars));
}

/// The login shell's environment as last read, all of it (`None` until it has been read).
pub fn login_env() -> Option<Vars> {
    SHELL_ENV.read().unwrap_or_else(|e| e.into_inner()).clone()
}

/// The login shell's variables this process lacks: an app started from Finder/Dock gets only
/// PATH from the shell, not what rc files export (API keys and provider switches, SDK homes...).
/// Apply before a call site's own variables so those win. Empty until the shell has been read.
/// Names the overlay sets are left out: [`host_env`] gives them their value.
pub fn shell_env() -> impl Iterator<Item = (OsString, OsString)> {
    shell_env_for(None)
}

/// [`shell_env`] for a child started in `dir`: names the environment of the project holding
/// it sets are left out too.
pub fn shell_env_in(dir: &Path) -> impl Iterator<Item = (OsString, OsString)> {
    shell_env_for(Some(dir))
}

fn shell_env_for(dir: Option<&Path>) -> impl Iterator<Item = (OsString, OsString)> {
    let overlay = env_overlay();
    let project = dir.map(crate::project_env::for_dir).unwrap_or_default();
    let vars = login_env().unwrap_or_default();
    let lacking: Vec<_> = vars
        .iter()
        .filter(|(k, _)| {
            std::env::var_os(k).is_none()
                && !overlay.iter().any(|(o, _)| o == k)
                && !project.iter().any(|(p, _)| p == k)
        })
        .cloned()
        .collect();
    lacking.into_iter()
}

/// Variables every child process gets on top of this process's environment (`None`: removed)
/// unless its call site sets them: an environment re-read after startup (this process's own
/// can't change safely once threads run) and the project's (`remoteEnv`). Replaces the
/// previous overlay; children already running keep what they started with.
pub fn set_env_overlay(changes: Vec<(OsString, Option<OsString>)>) {
    *OVERLAY.write().unwrap_or_else(|e| e.into_inner()) = Some(Arc::new(changes));
}

/// The current [`set_env_overlay`] variables.
pub fn env_overlay() -> Changes {
    OVERLAY.read().unwrap_or_else(|e| e.into_inner()).clone().unwrap_or_default()
}

const DEFAULT_PATHEXT: &str = ".COM;.EXE;.BAT;.CMD";

/// File names an executable `name` may have on disk. Unix: the name itself. Windows: the
/// name when it already ends in a `PATHEXT` extension, else the name with each
/// extension (an extensionless file is not executable there).
pub fn executable_names(name: &str, windows: bool, pathext: Option<&str>) -> Vec<String> {
    if !windows {
        return vec![name.to_owned()];
    }
    let exts: Vec<&str> = pathext
        .filter(|p| !p.trim().is_empty())
        .unwrap_or(DEFAULT_PATHEXT)
        .split(';')
        .map(str::trim)
        .filter(|e| e.starts_with('.') && e.len() > 1)
        .collect();
    let lower = name.to_ascii_lowercase();
    if exts.iter().any(|e| lower.ends_with(&e.to_ascii_lowercase())) {
        return vec![name.to_owned()];
    }
    exts.iter().map(|e| format!("{name}{}", e.to_ascii_lowercase())).collect()
}

/// What one [`with_lookup_cache`] scope has learned about the file system.
#[derive(Default)]
struct Lookups {
    /// A path's metadata: whether it is a file, and whether it is executable.
    files: std::collections::HashMap<std::path::PathBuf, (bool, bool)>,
    search_paths: std::collections::HashMap<Option<std::path::PathBuf>, OsString>,
    /// [`find_executable_in`]'s answers, by its arguments.
    found: std::collections::HashMap<FindKey, Option<std::path::PathBuf>>,
}

type FindKey = (String, OsString, bool, Option<String>);

thread_local! {
    static LOOKUPS: std::cell::RefCell<Option<Lookups>> = const { std::cell::RefCell::new(None) };
}

/// Runs `f` with executable lookups on this thread answered once per path: a caller that
/// resolves the same programs many times over (every agent's launch, sign-in and install
/// checks) stats each candidate once. Nothing outlives the call, so a tool installed
/// afterwards is found by the next one.
pub fn with_lookup_cache<T>(f: impl FnOnce() -> T) -> T {
    let outer = LOOKUPS.with(|l| {
        let mut l = l.borrow_mut();
        let outer = l.is_some();
        if !outer {
            *l = Some(Lookups::default());
        }
        outer
    });
    struct Reset(bool);
    impl Drop for Reset {
        fn drop(&mut self) {
            if !self.0 {
                LOOKUPS.with(|l| *l.borrow_mut() = None);
            }
        }
    }
    let _reset = Reset(outer);
    f()
}

/// `path`'s (is a file, is executable), from the [`with_lookup_cache`] scope when one is active.
pub(crate) fn file_kind(path: &std::path::Path) -> (bool, bool) {
    let read = || match path.metadata() {
        Ok(m) => {
            #[cfg(unix)]
            let executable = {
                use std::os::unix::fs::PermissionsExt;
                m.permissions().mode() & 0o111 != 0
            };
            #[cfg(not(unix))]
            let executable = true;
            (m.is_file(), m.is_file() && executable)
        }
        Err(_) => (false, false),
    };
    LOOKUPS.with(|l| match l.borrow_mut().as_mut() {
        Some(lookups) => *lookups.files.entry(path.to_path_buf()).or_insert_with(read),
        None => read(),
    })
}

/// `compute`d once per `dir` in a [`with_lookup_cache`] scope.
pub(crate) fn cached_search_path(dir: Option<&std::path::Path>, compute: impl FnOnce() -> OsString) -> OsString {
    let key = dir.map(std::path::Path::to_path_buf);
    if let Some(hit) = LOOKUPS.with(|l| l.borrow().as_ref().and_then(|l| l.search_paths.get(&key).cloned())) {
        return hit;
    }
    let value = compute();
    LOOKUPS.with(|l| {
        if let Some(l) = l.borrow_mut().as_mut() {
            l.search_paths.insert(key, value.clone());
        }
    });
    value
}

/// First `search` directory holding `name` (see [`executable_names`]).
pub fn find_executable_in(
    name: &str,
    search: &OsStr,
    windows: bool,
    pathext: Option<&str>,
) -> Option<std::path::PathBuf> {
    let key = || (name.to_owned(), search.to_owned(), windows, pathext.map(str::to_owned));
    if let Some(hit) = LOOKUPS.with(|l| l.borrow().as_ref().and_then(|l| l.found.get(&key()).cloned())) {
        return hit;
    }
    let names = executable_names(name, windows, pathext);
    let found = std::env::split_paths(search)
        .filter(|d| !d.as_os_str().is_empty())
        .find_map(|dir| names.iter().map(|n| dir.join(n)).find(|p| file_kind(p).0));
    LOOKUPS.with(|l| {
        if let Some(l) = l.borrow_mut().as_mut() {
            l.found.insert(key(), found.clone());
        }
    });
    found
}

/// Whether `program` is a script to start as `/bin/sh <program>`: on Unix, a `#!` script
/// without the execute bit — a `mvnw` / `gradlew` committed from Windows or unpacked from a
/// zip — which `exec` refuses with `EACCES`. The file's mode is left alone, as other IDEs do.
pub fn needs_sh(program: &std::path::Path) -> bool {
    #[cfg(unix)]
    {
        use std::io::Read;
        use std::os::unix::fs::PermissionsExt;
        let mut magic = [0u8; 2];
        program.is_absolute()
            && std::fs::metadata(program).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 == 0)
            && std::fs::File::open(program).and_then(|mut f| f.read_exact(&mut magic)).is_ok()
            && &magic == b"#!"
    }
    #[cfg(not(unix))]
    {
        let _ = program;
        false
    }
}

/// [`find_executable_in`] for this platform (`PATHEXT` from the environment).
pub fn find_executable(name: &str, search: &OsStr) -> Option<std::path::PathBuf> {
    let pathext = host_var_os("PATHEXT");
    find_executable_in(name, search, cfg!(windows), pathext.as_deref().and_then(|p| p.to_str()))
}

/// The user's own `PATH` entries on Windows (`HKCU\Environment`), the part of the
/// merged `PATH` a process may not inherit — an IDE started before the variable was
/// edited, or as a different user, sees only the machine entries. `%VAR%` references
/// (`REG_EXPAND_SZ`) are expanded against the current environment. `None` elsewhere:
/// there a login shell already supplies the user's whole `PATH`.
#[cfg(windows)]
pub fn user_path() -> Option<OsString> {
    use windows_sys::Win32::Foundation::ERROR_SUCCESS;
    use windows_sys::Win32::System::Registry::{HKEY, HKEY_CURRENT_USER, KEY_READ, RegCloseKey, RegOpenKeyExW};

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    unsafe {
        let mut key: HKEY = std::ptr::null_mut();
        if RegOpenKeyExW(HKEY_CURRENT_USER, wide("Environment").as_ptr(), 0, KEY_READ, &mut key) != ERROR_SUCCESS {
            return None;
        }
        let value = read_registry_string(key, &wide("Path"));
        RegCloseKey(key);
        value.filter(|v| !v.trim().is_empty()).map(OsString::from)
    }
}

/// The string of value `name` under open `key`: `REG_SZ` as-is, `REG_EXPAND_SZ` expanded
/// against the current environment. `None` when the value is missing or unreadable.
///
/// A `REG_EXPAND_SZ` value's first size query reports the unexpanded size, so a value
/// that grows when expanded is re-read at the size the failed call reports. And the
/// terminating NUL can leak into the read buffer with a stray UTF-16 unit behind it —
/// seen with a `REG_EXPAND_SZ` user `Path`, where it made `env::set_var("PATH", …)`
/// panic with "strings passed to WinAPI cannot contain NULs" — so the text is cut at
/// the first NUL, not just stripped of trailing ones.
#[cfg(windows)]
fn read_registry_string(key: windows_sys::Win32::System::Registry::HKEY, name: &[u16]) -> Option<String> {
    use windows_sys::Win32::Foundation::{ERROR_MORE_DATA, ERROR_SUCCESS};
    use windows_sys::Win32::System::Registry::{RRF_RT_REG_EXPAND_SZ, RRF_RT_REG_SZ, RegGetValueW};

    const FLAGS: u32 = RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ;
    let mut kind = 0u32;
    let mut len = 0u32;
    // SAFETY: `name` is NUL-terminated and the size query writes only `kind` and `len`.
    let status =
        unsafe { RegGetValueW(key, std::ptr::null(), name.as_ptr(), FLAGS, &mut kind, std::ptr::null_mut(), &mut len) };
    if status != ERROR_SUCCESS || len == 0 {
        return None;
    }
    let buf = loop {
        let mut buf = vec![0u16; len as usize / 2 + 1];
        // SAFETY: as above; the buffer holds at least the `len` bytes the call may write.
        let status = unsafe {
            RegGetValueW(key, std::ptr::null(), name.as_ptr(), FLAGS, &mut kind, buf.as_mut_ptr() as *mut _, &mut len)
        };
        if status == ERROR_SUCCESS {
            break buf;
        }
        if status != ERROR_MORE_DATA || len == 0 {
            return None;
        }
    };
    let text = String::from_utf16_lossy(&buf);
    let end = text.find('\0').unwrap_or(text.len());
    Some(text[..end].to_owned())
}

/// The user's own `PATH` entries; `None` outside Windows (see the Windows impl).
#[cfg(not(windows))]
pub fn user_path() -> Option<OsString> {
    None
}

/// `path` followed by the [`user_path`] entries it lacks.
pub fn with_user_path(path: &OsStr) -> OsString {
    user_path().map_or_else(|| path.to_owned(), |user| append_path_entries(path, &user))
}

fn append_path_entries(path: &OsStr, extra: &OsStr) -> OsString {
    let mut dirs: Vec<std::path::PathBuf> = std::env::split_paths(path).filter(|d| !d.as_os_str().is_empty()).collect();
    for dir in std::env::split_paths(extra).filter(|d| !d.as_os_str().is_empty()) {
        if !dirs.contains(&dir) {
            dirs.push(dir);
        }
    }
    std::env::join_paths(dirs).unwrap_or_else(|_| path.to_owned())
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_lookup_scope_answers_each_path_once_and_forgets_it_afterwards() {
        let dir = tempfile::tempdir().unwrap();
        let search = dir.path().as_os_str().to_owned();
        let tool = dir.path().join("tool");
        std::fs::write(&tool, "").unwrap();
        super::with_lookup_cache(|| {
            assert_eq!(super::find_executable_in("tool", &search, false, None), Some(tool.clone()));
            std::fs::remove_file(&tool).unwrap();
            // Nested scopes share the outer one.
            super::with_lookup_cache(|| {
                assert_eq!(super::find_executable_in("tool", &search, false, None), Some(tool.clone()));
            });
        });
        assert_eq!(super::find_executable_in("tool", &search, false, None), None);
    }

    use super::*;

    #[test]
    fn ownership_reports_the_root_process() {
        assert_eq!(Ownership::Tree { root: 10 }.root(), 10);
        assert_eq!(Ownership::Job { root: 20, members: vec![21, 20], partial: false }.root(), 20);
        assert_eq!(Ownership::JobSubtree { root: 30, members: vec![31], partial: true }.root(), 30);
        assert_eq!(Ownership::Root { root: 40 }.root(), 40);
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn startup_raises_the_soft_file_limit_in_a_child_process() {
        const CHILD_FLAG: &str = "OPENIDEA_TEST_RAISE_NOFILE_CHILD";
        if std::env::var_os(CHILD_FLAG).is_none() {
            let result = Command::new("sh")
                .args([
                    "-c",
                    r#"ulimit -Sn 64 && exec "$0" --exact process::tests::startup_raises_the_soft_file_limit_in_a_child_process"#,
                ])
                .arg(std::env::current_exe().unwrap())
                .env(CHILD_FLAG, "1")
                .output()
                .unwrap();
            assert!(
                result.status.success(),
                "{}\n{}",
                String::from_utf8_lossy(&result.stdout),
                String::from_utf8_lossy(&result.stderr)
            );
            return;
        }

        let before = nofile_limit().unwrap();
        assert_eq!(before.rlim_cur, 64);
        #[cfg(target_os = "linux")]
        let target = before.rlim_max.min(65_536);
        #[cfg(target_os = "macos")]
        let target = before.rlim_max.min(macos_nofile_cap().unwrap());
        assert!(target > before.rlim_cur);

        raise_open_file_limit();
        let after = nofile_limit().unwrap();
        assert_eq!(after.rlim_cur, target);
        assert_eq!(after.rlim_max, before.rlim_max);
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn linux_file_limit_raise_respects_the_cap_and_inherited_limits() {
        assert_eq!(nofile_target(64, 524_288, LINUX_NOFILE_CAP), 65_536);
        assert_eq!(nofile_target(64, 8_192, LINUX_NOFILE_CAP), 8_192);
        assert_eq!(nofile_target(131_072, 524_288, LINUX_NOFILE_CAP), 131_072);
    }

    #[cfg(unix)]
    #[test]
    fn own_session_leaves_the_controlling_terminal_behind() {
        // `ps` prints `?` (Linux) or `??` (macOS) for a process without a controlling terminal.
        let mut cmd = Command::new("sh");
        cmd.args(["-c", "ps -o tty= -p $$"]);
        let out = own_session(&mut cmd).output().unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        assert!(String::from_utf8_lossy(&out.stdout).trim().chars().all(|c| c == '?'), "{:?}", out.stdout);
        // Without a terminal (CI) the line above holds anyway: the child must lead a session
        // of its own, which only `setsid` makes it.
        let mut cmd = Command::new("sleep");
        cmd.arg("5");
        let mut child = own_session(&mut cmd).spawn().unwrap();
        let pid = libc::pid_t::try_from(child.id()).unwrap();
        // SAFETY: plain syscall on a child not reaped yet.
        let session = unsafe { libc::getsid(pid) };
        let _ = child.kill();
        let _ = child.wait();
        assert_eq!(session, pid, "the child leads its own session");
    }

    #[test]
    fn deduplicating_path_preserves_differently_cased_directories() {
        let path = std::env::join_paths(["Tools/Bin", "Tools/Bin", "Tools/bin"]).unwrap();
        let expected = std::env::join_paths(["Tools/Bin", "Tools/bin"]).unwrap();
        assert_eq!(deduplicate_path(&path), expected);
    }

    #[test]
    fn compacts_a_path_too_long_for_cmd() {
        use std::path::PathBuf;

        let root = if cfg!(windows) { "C:/tools" } else { "/tools" };
        let root = Path::new(root);
        let long = |name| root.join("x".repeat(40)).join(name);
        let (a, b, c) = (long("a"), long("b-longer"), long("c"));
        let join = |dirs: &[&PathBuf]| std::env::join_paths(dirs).unwrap();
        let never = |_: &Path| None;
        let path = join(&[&a, &b, &c]);
        assert_eq!(compact_path_list(&path, 200, never), None);
        assert_eq!(compact_path_list(&path, 130, never), None, "keep distinct entries");
        let shorten = |d: &Path| Some(root.join(d.file_name()?));
        assert_eq!(compact_path_list(&path, 130, shorten), Some(join(&[&a, &root.join("b-longer"), &c])));
        assert_eq!(
            compact_path_list(&path, 60, shorten),
            Some(join(&[&root.join("a"), &root.join("b-longer"), &root.join("c")]))
        );
    }

    #[cfg(windows)]
    #[test]
    fn windows_batch_receives_deduplicated_path_and_keeps_each_distinct_entry() {
        let tmp = tempfile::tempdir().unwrap();
        let script = tmp.path().join("show-path.cmd");
        std::fs::write(&script, "@echo off\r\nset PATH\r\n").unwrap();
        let path = std::env::join_paths(
            std::iter::once(r"C:\My Tools").chain(std::iter::repeat_n(r"C:/My Tools/", 800)).chain([r"C:\Later"]),
        )
        .unwrap();
        assert!(exceeds_windows_cmd_limit(&path));
        let mut cmd = Command::new(script);
        cmd.env("Path", &path);
        let output = prepare(&mut cmd).output().unwrap();
        assert!(output.status.success());
        let output = String::from_utf8_lossy(&output.stdout).to_ascii_lowercase();
        assert!(output.lines().any(|line| line == r"path=c:\my tools;c:\later"), "{output}");

        // Even when irreducibly long, retain an entry that can appear after launch.
        let unique = std::env::join_paths((0..100).map(|i| format!(r"C:\{}\{i}", "x".repeat(90)))).unwrap();
        assert!(exceeds_windows_cmd_limit(&unique));
        assert_eq!(windows_child_path(OsStr::new("cmd.exe"), &unique), None);
    }

    #[test]
    fn process_alive_tells_live_from_dead_pids() {
        assert!(process_alive(std::process::id()));
        assert!(!process_alive(0));
        let mut cmd = if cfg!(windows) {
            let mut cmd = Command::new("cmd");
            cmd.args(["/C", "exit 0"]);
            cmd
        } else {
            Command::new("true")
        };
        let mut child = cmd.spawn().unwrap();
        let pid = child.id();
        child.wait().unwrap();
        drop(child);
        assert!(!process_alive(pid));
    }

    fn oversized_runtime_paths(root: &Path) -> (OsString, OsString) {
        let selected = root.join("Selected Runtime");
        let fallback = root.join("Fallback Runtime");
        std::fs::create_dir(&selected).unwrap();
        std::fs::create_dir(&fallback).unwrap();
        let relative = Path::new("relative");
        let unc = Path::new(r"\\openidea-test\share\bin");
        let missing = root.join("uninstalled-".repeat(12));
        assert!(!missing.exists());
        let tail = [unc, relative, fallback.as_path()];
        let path = std::env::join_paths(
            std::iter::once(selected.as_path()).chain(std::iter::repeat_n(missing.as_path(), 60)).chain(tail),
        )
        .unwrap();
        let deduplicated =
            std::env::join_paths([selected.as_path(), missing.as_path()].into_iter().chain(tail)).unwrap();
        assert!(exceeds_windows_cmd_limit(&path));
        assert!(!exceeds_windows_cmd_limit(&deduplicated));
        (path, deduplicated)
    }

    #[test]
    fn a_run_path_over_the_cmd_limit_leaves_out_missing_directories_first() {
        let root = tempfile::tempdir().unwrap();
        let present: Vec<std::path::PathBuf> = (0..3).map(|i| root.path().join(format!("present-{i}"))).collect();
        for dir in &present {
            std::fs::create_dir(dir).unwrap();
        }
        let missing: Vec<std::path::PathBuf> =
            (0..100).map(|i| root.path().join(format!("{}-{i}", "tool".repeat(20)))).collect();
        let relative = std::path::PathBuf::from("relative");
        let entries: Vec<&Path> = [present[0].as_path()]
            .into_iter()
            .chain(missing.iter().map(std::path::PathBuf::as_path))
            .chain([present[1].as_path(), relative.as_path(), present[2].as_path()])
            .collect();
        let path = std::env::join_paths(&entries).unwrap();
        assert!(exceeds_windows_cmd_limit(&path));
        let no_alias = |_: &Path| None;
        let kept = windows_run_path_with(&path, no_alias, |d| d.is_dir()).unwrap();
        let expected = std::env::join_paths([&present[0], &present[1], &relative, &present[2]]).unwrap();
        assert_eq!(kept, expected);

        // Within the limit nothing is left out, missing directories included.
        let short = std::env::join_paths([&present[0], &missing[0], &present[0]]).unwrap();
        assert_eq!(
            windows_run_path_with(&short, no_alias, |_| panic!("not over the limit")),
            Some(std::env::join_paths([&present[0], &missing[0]]).unwrap())
        );
        let fits = std::env::join_paths([&present[0], &missing[0]]).unwrap();
        assert_eq!(windows_run_path_with(&fits, no_alias, |_| panic!("not over the limit")), None);
    }

    #[test]
    fn a_run_path_near_the_cmd_limit_leaves_headroom_for_npm_scripts() {
        let root = tempfile::tempdir().unwrap();
        let present = root.path().join("present");
        std::fs::create_dir(&present).unwrap();
        let mut entries = vec![present.clone()];
        // Just below cmd.exe's 8,191-character limit (like #14649's 8,165-character Run PATH):
        // npm prepending ~200 characters of `node_modules/.bin` pushes it past 8,191.
        for i in 0..200 {
            let next = root.path().join(format!("{}-{i:03}", "missing".repeat(10)));
            let mut candidate = entries.clone();
            candidate.push(next.clone());
            if path_width(&std::env::join_paths(&candidate).unwrap()) > CMD_ENV_LIMIT {
                break;
            }
            entries = candidate;
        }
        let path = std::env::join_paths(&entries).unwrap();
        assert!(path_width(&path) > CMD_ENV_LIMIT - 200 && !exceeds_windows_cmd_limit(&path));
        let npm_expanded = |p: &OsStr| {
            let local_bin = root.path().join("a".repeat(180)).join("node_modules").join(".bin");
            std::env::join_paths(std::iter::once(local_bin).chain(std::env::split_paths(p))).unwrap()
        };
        assert!(exceeds_windows_cmd_limit(&npm_expanded(&path)));

        let compacted = windows_run_path_with(&path, |_| None, |d| d.is_dir()).expect("pruned for headroom");
        assert_eq!(compacted, std::env::join_paths([&present]).unwrap());
        assert!(!exceeds_windows_cmd_limit(&npm_expanded(&compacted)));

        // When every entry exists, 8.3 aliases still free headroom below 8,191.
        let short_root = root.path().join("s");
        let shorten =
            |d: &Path| Some(short_root.join(d.file_name()?.to_string_lossy().chars().take(6).collect::<String>()));
        let aliased = windows_run_path_with(&path, shorten, |_| true).expect("compacted via 8.3 aliases");
        assert!(!exceeds_windows_cmd_limit(&npm_expanded(&aliased)));
    }

    #[test]
    fn a_batch_child_near_the_cmd_limit_compacts_to_leave_headroom() {
        let root = tempfile::tempdir().unwrap();
        let mut entries = Vec::new();
        for i in 0..200 {
            let next = root.path().join(format!("{}-{i:03}", "tool".repeat(18)));
            let mut candidate = entries.clone();
            candidate.push(next);
            if path_width(&std::env::join_paths(&candidate).unwrap()) > CMD_ENV_LIMIT {
                break;
            }
            entries = candidate;
        }
        let path = std::env::join_paths(&entries).unwrap();
        assert!(path_width(&path) > CMD_ENV_LIMIT - 200 && !exceeds_windows_cmd_limit(&path));
        let short_root = root.path().join("s");
        let shorten =
            |d: &Path| Some(short_root.join(d.file_name()?.to_string_lossy().chars().take(6).collect::<String>()));
        let compacted = windows_child_path_with(Path::new("npm.cmd"), &path, shorten).expect("compacted for npm.cmd");
        let local_bin = root.path().join("a".repeat(180)).join("node_modules").join(".bin");
        let expanded =
            std::env::join_paths(std::iter::once(local_bin).chain(std::env::split_paths(&compacted))).unwrap();
        assert!(!exceeds_windows_cmd_limit(&expanded));
    }

    #[cfg(windows)]
    #[test]
    fn a_script_run_through_cmd_keeps_its_path_when_missing_tool_dirs_overflow_it() {
        let root = tempfile::tempdir().unwrap();
        let tools = root.path().join("My Tools");
        std::fs::create_dir(&tools).unwrap();
        let script = root.path().join("dev.cmd");
        std::fs::write(&script, "@echo off\r\nif not defined PATH exit /b 42\r\necho path=%PATH%\r\n").unwrap();
        let system = std::path::PathBuf::from(std::env::var_os("SystemRoot").unwrap()).join("System32");
        let missing = (0..100).map(|i| root.path().join(format!("{}-{i}", "uninstalled".repeat(8))));
        let path = std::env::join_paths([tools.clone(), system].into_iter().chain(missing)).unwrap();
        assert!(exceeds_windows_cmd_limit(&path));
        // The program is not cmd.exe: a script it starts is.
        let mut cmd = Command::new(std::env::var_os("ComSpec").unwrap());
        cmd.args(["/D", "/C"]).arg(&script).env("PATH", &path);
        prepare_windows_run_path(&mut cmd, true);
        let output = cmd.output().unwrap();
        assert!(output.status.success(), "{output:?}");
        let out = String::from_utf8_lossy(&output.stdout).to_ascii_lowercase();
        assert!(out.contains(&tools.to_string_lossy().to_ascii_lowercase()), "{out}");
    }

    #[test]
    fn windows_child_policy_deduplicates_an_oversized_path_without_dropping_directories() {
        let root = tempfile::tempdir().unwrap();
        let (path, deduplicated) = oversized_runtime_paths(root.path());
        let shorten = |_: &Path| panic!("deduplication alone fits the cmd.exe limit");
        for program in ["server.CMD", "cmd.exe", "server.exe"] {
            assert_eq!(
                windows_child_path_with(Path::new(program), &path, shorten).as_ref(),
                Some(&deduplicated),
                "{program}"
            );
        }
    }

    #[cfg(windows)]
    #[test]
    fn batch_launch_keeps_runtime_paths_when_cmd_would_drop_path() {
        let root = tempfile::tempdir().unwrap();
        let script = root.path().join("server.CMD");
        std::fs::write(&script, "@echo off\r\nif not defined PATH exit /b 42\r\n").unwrap();
        let (path, deduplicated) = oversized_runtime_paths(root.path());

        let path_in = |cmd: &Command| {
            cmd.get_envs()
                .find_map(|(key, value)| key.eq_ignore_ascii_case("PATH").then(|| value.map(OsStr::to_owned)))
                .flatten()
        };
        let mut cmd = Command::new(&script);
        cmd.current_dir(root.path()).env("PATH", &path);
        prepare(&mut cmd);
        assert_eq!(path_in(&cmd), Some(deduplicated.clone()));
        assert!(cmd.status().unwrap().success());

        let mut native = Command::new(root.path().join("server.exe"));
        assert_eq!(path_in(prepare(native.env("PATH", &path))), Some(deduplicated));
    }

    #[cfg(unix)]
    #[test]
    fn process_alive_rejects_ids_that_are_not_a_single_process() {
        assert!(!process_alive(u32::MAX));
    }

    #[cfg(unix)]
    #[test]
    fn kill_tree_of_reaches_what_the_child_started() {
        use std::io::BufRead;
        let mut cmd = Command::new("sh");
        own_group(&mut cmd).args(["-c", "sleep 30 & echo $!; wait"]).stdout(std::process::Stdio::piped());
        let mut child = cmd.spawn().unwrap();
        let mut line = String::new();
        std::io::BufReader::new(child.stdout.take().unwrap()).read_line(&mut line).unwrap();
        let grandchild: libc::pid_t = line.trim().parse().unwrap();
        let alive = |pid: libc::pid_t| unsafe { libc::kill(pid, 0) } == 0;
        assert!(alive(grandchild));
        kill_tree_of(child.id());
        let _ = child.wait();
        // Reparented to init once its parent is gone, which reaps it.
        let gone = (0..100).any(|_| {
            std::thread::sleep(Duration::from_millis(20));
            !alive(grandchild)
        });
        assert!(gone, "the grandchild {grandchild} survived");
    }

    #[cfg(windows)]
    #[test]
    fn user_path_reads_the_current_users_path() {
        // This host has a user `Path` only when the test account set one; either way the call
        // must not fail, and a present value is a non-empty `;`-joined list of directories.
        if let Some(path) = user_path() {
            let dirs: Vec<_> = std::env::split_paths(&path).collect();
            assert!(!dirs.is_empty(), "user PATH should hold at least one directory");
        }
    }

    #[cfg(windows)]
    #[test]
    fn registry_strings_expand_and_stay_terminator_free() {
        use windows_sys::Win32::Foundation::ERROR_SUCCESS;
        use windows_sys::Win32::System::Registry::{
            HKEY, HKEY_CURRENT_USER, KEY_READ, KEY_WRITE, REG_EXPAND_SZ, REG_SZ, RegCloseKey, RegCreateKeyExW,
            RegDeleteTreeW, RegSetValueExW,
        };

        fn wide(s: &str) -> Vec<u16> {
            s.encode_utf16().chain(std::iter::once(0)).collect()
        }

        struct TestState {
            key: HKEY,
            name: String,
            variable: String,
            previous: Option<OsString>,
        }
        impl Drop for TestState {
            fn drop(&mut self) {
                // SAFETY: the key belongs to this test; Windows environment mutation is safe.
                unsafe {
                    RegCloseKey(self.key);
                    RegDeleteTreeW(HKEY_CURRENT_USER, wide(&self.name).as_ptr());
                    match &self.previous {
                        Some(value) => std::env::set_var(&self.variable, value),
                        None => std::env::remove_var(&self.variable),
                    }
                }
            }
        }
        let name = format!("Software\\ai.l0ng.openidea.registry-read-test-{}", std::process::id());
        let variable = format!("OPENIDEA_TEST_REGVAR_{}", std::process::id());
        let long = "x".repeat(600);
        let mut key: HKEY = std::ptr::null_mut();
        let opened = unsafe {
            RegCreateKeyExW(
                HKEY_CURRENT_USER,
                wide(&name).as_ptr(),
                0,
                std::ptr::null(),
                0,
                KEY_READ | KEY_WRITE,
                std::ptr::null(),
                &mut key,
                std::ptr::null_mut(),
            )
        };
        assert_eq!(opened, ERROR_SUCCESS, "the test key must be creatable under HKCU\\Software");
        let _cleanup = TestState { key, name, previous: std::env::var_os(&variable), variable: variable.clone() };
        // SAFETY: Windows permits environment mutation. No other test uses this process-specific name.
        unsafe { std::env::set_var(&variable, &long) };
        let set = |value: &str, kind: u32, data: &[u16]| {
            // SAFETY: `key` is open for writing and `data` holds `data.len() * 2` bytes.
            assert_eq!(
                unsafe {
                    RegSetValueExW(
                        key,
                        wide(value).as_ptr(),
                        0,
                        kind,
                        data.as_ptr() as *const _,
                        (data.len() * 2) as u32,
                    )
                },
                ERROR_SUCCESS
            );
        };
        let read = |value: &str| read_registry_string(key, &wide(value));
        set("Plain", REG_SZ, &wide("plain"));
        set("Expand", REG_EXPAND_SZ, &wide(&format!("%{variable}%\\bin")));
        set("ExpandLong", REG_EXPAND_SZ, &wide(&format!("%{variable}%")));
        // Reproduce the reported interior terminator followed by a stale UTF-16 unit.
        set("TrailingGarbage", REG_SZ, &wide("C:\\Zed\\bin\0n"));
        set("ExpandTrailingGarbage", REG_EXPAND_SZ, &wide(&format!("%{variable}%\\bin\0n")));
        set("Empty", REG_SZ, &wide(""));
        let plain = read("Plain");
        let expand = read("Expand");
        let expand_long = read("ExpandLong");
        assert_eq!(plain.as_deref(), Some("plain"));
        assert_eq!(expand.as_deref(), Some(format!("{long}\\bin")).as_deref());
        // Longer than its unexpanded form: needs the re-read at the expanded size.
        assert_eq!(expand_long.as_deref(), Some(long.as_str()));
        assert_eq!(read("TrailingGarbage").as_deref(), Some("C:\\Zed\\bin"));
        assert_eq!(read("ExpandTrailingGarbage").as_deref(), Some(format!("{long}\\bin")).as_deref());
        assert_eq!(read("Empty").as_deref(), Some(""));
        assert_eq!(read("Missing"), None);
    }

    #[test]
    fn append_path_entries_keeps_the_order_and_adds_what_is_missing() {
        let join = |dirs: &[&str]| std::env::join_paths(dirs).unwrap();
        assert_eq!(append_path_entries(&join(&["a", "b"]), &join(&["b", "c"])), join(&["a", "b", "c"]));
        assert_eq!(append_path_entries(OsStr::new(""), &join(&["c"])), join(&["c"]));
    }

    #[test]
    fn shell_env_adds_only_what_the_process_lacks_and_the_overlay_wins() {
        set_shell_env(vec![("OPENIDEA_SHELL_ONLY_VAR".into(), "1".into()), ("PATH".into(), "/from/shell".into())]);
        let vars: Vec<_> = shell_env().collect();
        assert_eq!(vars, [(OsString::from("OPENIDEA_SHELL_ONLY_VAR"), OsString::from("1"))]);

        // The overlay (process-wide too, hence the same test).
        set_shell_env(vec![("OPENIDEA_OVERLAY_A".into(), "shell".into()), ("OPENIDEA_OVERLAY_B".into(), "b".into())]);
        set_env_overlay(vec![
            ("OPENIDEA_OVERLAY_A".into(), Some("project".into())),
            ("PATH".into(), Some("/reloaded".into())),
            ("HOME".into(), None),
        ]);
        let mut cmd = Command::new("true");
        cmd.env("PATH", "/custom");
        host_env(&mut cmd);
        let get = |k: &str| cmd.get_envs().find(|(n, _)| *n == k).map(|(_, v)| v.map(OsStr::to_owned));
        assert_eq!(get("OPENIDEA_OVERLAY_A"), Some(Some("project".into())));
        assert_eq!(get("PATH"), Some(Some("/custom".into())), "the call site's value wins");
        assert_eq!(get("HOME"), Some(None));
        let shell: Vec<_> = shell_env().map(|(k, _)| k).collect();
        assert_eq!(shell, [OsString::from("OPENIDEA_OVERLAY_B")]);
        // Every child gets what the login shell exports and the IDE process lacks (a Finder
        // launch: `GOPATH`, `JAVA_HOME`...), unless the call site sets it.
        assert_eq!(get("OPENIDEA_OVERLAY_B"), Some(Some("b".into())));
        let mut own = Command::new("true");
        own.env("OPENIDEA_OVERLAY_B", "call site");
        host_env(&mut own);
        let value = own.get_envs().find(|(n, _)| *n == "OPENIDEA_OVERLAY_B").and_then(|(_, v)| v);
        assert_eq!(value, Some(OsStr::new("call site")));
        assert_eq!(host_var_os("OPENIDEA_OVERLAY_B"), Some("b".into()));
        assert_eq!(host_var_os("PATH"), Some("/reloaded".into()));
        assert!(host_vars().all(|(k, _)| k != "HOME"));
        assert!(host_vars().any(|(k, v)| k == "OPENIDEA_OVERLAY_A" && v == "project"));
        assert_eq!(host_env_fixes().len(), env_overlay().len());
        set_env_overlay(Vec::new());
    }

    #[test]
    fn a_child_inside_a_project_gets_its_xcode() {
        let root = std::path::Path::new("/openidea-test-process/xcode");
        let xcode = "/Applications/Xcode-beta.app/Contents/Developer";
        crate::project_env::set_developer_dir(root, Some(xcode.into()));
        let developer_dir = |cmd: &Command| {
            cmd.get_envs().find(|(n, _)| *n == "DEVELOPER_DIR").and_then(|(_, v)| v.map(OsStr::to_owned))
        };
        // xcodebuild, xcrun, a language server: a `Command` started in the project.
        let mut tool = Command::new("xcodebuild");
        prepare(tool.current_dir(root.join("App")));
        assert_eq!(developer_dir(&tool), Some(xcode.into()));
        // A terminal: a PTY applies the fixes itself.
        assert!(host_env_fixes_in(root).contains(&("DEVELOPER_DIR".into(), Some(xcode.into()))));
        let mut elsewhere = Command::new("xcodebuild");
        prepare(elsewhere.current_dir("/openidea-test-process/other"));
        assert_eq!(developer_dir(&elsewhere), None);
        crate::project_env::set_developer_dir(root, None);
        let mut tool = Command::new("xcodebuild");
        prepare(tool.current_dir(root));
        assert_eq!(developer_dir(&tool), None, "empty: the system default");
    }

    #[test]
    fn a_child_inside_a_project_gets_its_environment() {
        let root = std::path::Path::new("/openidea-test-process/project");
        // Absolute on the platform: the search path drops relative entries.
        let devshell = if cfg!(windows) { r"C:\nix\store\x-devshell\bin" } else { "/nix/store/x-devshell/bin" };
        crate::project_env::set(
            root,
            vec![
                ("OPENIDEA_PROJECT_VAR".into(), Some("devshell".into())),
                ("PATH".into(), Some(devshell.into())),
                ("OPENIDEA_PROJECT_UNSET".into(), None),
            ],
        );
        let get = |cmd: &Command, k: &str| cmd.get_envs().find(|(n, _)| *n == k).map(|(_, v)| v.map(OsStr::to_owned));

        let mut inside = Command::new("true");
        inside.current_dir(root.join("src")).env("OPENIDEA_PROJECT_VAR", "call site");
        host_env(&mut inside);
        assert_eq!(get(&inside, "PATH"), Some(Some(devshell.into())));
        assert_eq!(get(&inside, "OPENIDEA_PROJECT_UNSET"), Some(None));
        assert_eq!(get(&inside, "OPENIDEA_PROJECT_VAR"), Some(Some("call site".into())), "the call site's value wins");

        let mut outside = Command::new("true");
        outside.current_dir("/openidea-test-process/other");
        host_env(&mut outside);
        assert_eq!(get(&outside, "OPENIDEA_PROJECT_VAR"), None);
        let mut no_dir = Command::new("true");
        host_env(&mut no_dir);
        assert_eq!(get(&no_dir, "OPENIDEA_PROJECT_VAR"), None);

        // Spawners that build the environment themselves (PTYs, runs) and `PATH` lookups.
        assert!(host_env_fixes_in(root).iter().any(|(k, v)| k == "OPENIDEA_PROJECT_VAR" && v.is_some()));
        assert!(host_vars_in(root).any(|(k, v)| k == "OPENIDEA_PROJECT_VAR" && v == "devshell"));
        assert_eq!(host_var_os_in(root, "OPENIDEA_PROJECT_VAR"), Some("devshell".into()));
        assert_eq!(host_var_os("OPENIDEA_PROJECT_VAR"), None);
        let search = crate::tool_path::search_path_in(root);
        assert_eq!(std::env::split_paths(&search).next(), Some(devshell.into()));
        crate::project_env::remove(root);
        assert!(host_vars_in(root).all(|(k, _)| k != "OPENIDEA_PROJECT_VAR"));
    }

    fn os_from_bytes(bytes: &[u8]) -> OsString {
        #[cfg(unix)]
        {
            use std::os::unix::ffi::OsStringExt;
            OsString::from_vec(bytes.to_vec())
        }
        #[cfg(windows)]
        {
            use std::os::windows::ffi::OsStringExt;
            OsString::from_wide(&bytes.iter().copied().map(u16::from).collect::<Vec<_>>())
        }
    }

    #[test]
    fn spawnable_env_pairs_reject_empty_keys_equals_and_interior_nuls() {
        let ok_key = OsString::from("PATH");
        let ok_val = OsString::from("/bin");
        assert!(is_spawnable_env_pair(&ok_key, &ok_val));
        assert!(!is_spawnable_env_pair(OsStr::new(""), &ok_val));
        assert!(!is_spawnable_env_pair(OsStr::new("FOO=BAR"), &ok_val));
        // A REG_MULTI_SZ value's interior NUL would split the environment block,
        // leaving a fragment with no `=` (#6806). An empty name is also rejected.
        assert!(!is_spawnable_env_pair(&os_from_bytes(b""), &os_from_bytes(b"132786")));
        assert!(!is_spawnable_env_pair(&ok_key, &os_from_bytes(b"1788051509\x00132786")));
        assert!(!is_spawnable_env_pair(&os_from_bytes(b"132786\x00"), &ok_val));
        assert!(spawnable_host_vars().all(|(k, v)| is_spawnable_env_pair(&k, &v)));
        assert!(spawnable_host_vars().any(|(k, _)| k == "PATH" || k == "Path"));
    }

    #[test]
    fn changes_apply_in_order() {
        let vars = apply_changes(
            env(&[("A", "1"), ("B", "2")]),
            &[("A".into(), Some("3".into())), ("B".into(), None), ("C".into(), Some("4".into())), ("D".into(), None)],
        );
        assert_eq!(vars, env(&[("A", "3"), ("C", "4")]));
    }

    fn env(pairs: &[(&str, &str)]) -> Vec<(OsString, OsString)> {
        pairs.iter().map(|(k, v)| (OsString::from(k), OsString::from(v))).collect()
    }

    fn fixes(pairs: &[(&str, &str)]) -> Vec<(String, Option<String>)> {
        appimage_env_fixes(&env(pairs))
            .into_iter()
            .map(|(k, v)| (k.into_string().unwrap(), v.map(|v| v.into_string().unwrap())))
            .collect()
    }

    fn fix(name: &str, value: Option<&str>) -> (String, Option<String>) {
        (name.to_owned(), value.map(str::to_owned))
    }

    #[test]
    fn appimage_entries_are_dropped_and_host_entries_kept() {
        let got = fixes(&[
            ("APPDIR", "/tmp/.mount_OpenIDabc"),
            (
                "LD_LIBRARY_PATH",
                "/tmp/.mount_OpenIDabc/usr/lib/:/tmp/.mount_OpenIDabc/usr/lib/x86_64-linux-gnu/:/opt/cuda/lib64:/usr/local/lib",
            ),
            ("PATH", "/tmp/.mount_OpenIDabc/usr/bin/:/tmp/.mount_OpenIDabc/usr/sbin/:/usr/local/bin:/usr/bin"),
            ("XDG_DATA_DIRS", "/tmp/.mount_OpenIDabc/usr/share:/usr/share:/usr/local/share:/usr/share"),
            ("HOME", "/home/me"),
            ("JAVA_HOME", "/opt/jdk"),
        ]);
        assert_eq!(
            got,
            [
                fix("APPDIR", None),
                fix("LD_LIBRARY_PATH", Some("/opt/cuda/lib64:/usr/local/lib")),
                fix("PATH", Some("/usr/local/bin:/usr/bin")),
                fix("XDG_DATA_DIRS", Some("/usr/share:/usr/local/share:/usr/share")),
            ]
        );
    }

    #[test]
    fn entries_of_a_previous_updates_mount_are_dropped() {
        // An in-app update restart inherits the old mount's entries: a child's curl
        // must not load the old image's libraries (they can still be mounted).
        let got = fixes(&[
            ("APPDIR", "/tmp/.mount_OpenIDjIlFFA"),
            ("LD_LIBRARY_PATH", "/tmp/.mount_OpenIDjIlFFA/usr/lib/:/tmp/.mount_OpenIDdaNGfM/usr/lib/:/usr/local/lib"),
            ("PATH", "/tmp/.mount_OpenIDjIlFFA/usr/bin/:/tmp/.mount_OpenIDdaNGfM/usr/bin/:/usr/bin"),
            ("GIO_MODULE_DIR", "/tmp/.mount_OpenIDdaNGfM/usr/lib/gio/modules"),
        ]);
        assert_eq!(
            got,
            [
                fix("APPDIR", None),
                fix("LD_LIBRARY_PATH", Some("/usr/local/lib")),
                fix("PATH", Some("/usr/bin")),
                fix("GIO_MODULE_DIR", None),
            ]
        );
    }

    #[test]
    fn variables_left_empty_are_removed() {
        // AppRun prepends to an unset variable, leaving a trailing `:`; hooks set single paths.
        let got = fixes(&[
            ("APPIMAGE", "/opt/openidea/OpenIDEA.AppImage"),
            ("APPDIR", "/tmp/.mount_x/"),
            ("ARGV0", "/opt/openidea/OpenIDEA.AppImage"),
            ("OWD", "/home/me"),
            ("LD_LIBRARY_PATH", "/tmp/.mount_x/usr/lib/:/tmp/.mount_x/lib/:"),
            ("GIO_MODULE_DIR", "/tmp/.mount_x/usr/lib/gio/modules"),
            ("GTK_DATA_PREFIX", "/tmp/.mount_x"),
            ("GDK_PIXBUF_MODULE_FILE", "/tmp/.mount_x/usr/lib/gdk-pixbuf-2.0/2.10.0/loaders.cache"),
            ("GST_PLUGIN_SYSTEM_PATH_1_0", "/tmp/.mount_x/usr/lib/gstreamer-1.0"),
            ("GTK_THEME", ""),
        ]);
        let names: Vec<_> = got.iter().filter(|(_, v)| v.is_none()).map(|(k, _)| k.as_str()).collect();
        assert_eq!(
            names,
            [
                "APPIMAGE",
                "APPDIR",
                "ARGV0",
                "OWD",
                "LD_LIBRARY_PATH",
                "GIO_MODULE_DIR",
                "GTK_DATA_PREFIX",
                "GDK_PIXBUF_MODULE_FILE",
                "GST_PLUGIN_SYSTEM_PATH_1_0",
                "GTK_THEME",
            ]
        );
        assert_eq!(names.len(), got.len());
    }

    #[test]
    fn a_saved_original_value_wins() {
        let got = fixes(&[
            ("APPDIR", "/tmp/.mount_x"),
            ("LD_LIBRARY_PATH", "/tmp/.mount_x/usr/lib:/opt/lib"),
            ("LD_LIBRARY_PATH_ORIG", "/opt/lib:/home/me/lib"),
            ("PYTHONHOME", "/tmp/.mount_x/usr"),
            ("PYTHONHOME_ORIG", ""),
        ]);
        assert_eq!(
            got,
            [fix("APPDIR", None), fix("LD_LIBRARY_PATH", Some("/opt/lib:/home/me/lib")), fix("PYTHONHOME", None)]
        );
    }

    #[test]
    fn outside_an_appimage_nothing_changes() {
        let plain = [("LD_LIBRARY_PATH", "/opt/lib:"), ("PATH", "/usr/bin"), ("GTK_THEME", "")];
        assert!(fixes(&plain).is_empty());
        assert!(fixes(&[("APPDIR", ""), ("PATH", "/usr/bin")]).is_empty());
        assert!(fixes(&[("APPDIR", "/"), ("PATH", "/usr/bin")]).is_empty());
    }

    fn os(vars: &[(&str, &str)]) -> Vec<(OsString, OsString)> {
        vars.iter().map(|(k, v)| ((*k).into(), (*v).into())).collect()
    }

    fn list(dirs: &[&str]) -> OsString {
        std::env::join_paths(dirs).unwrap()
    }

    #[test]
    fn registry_path_changes_keep_what_the_ide_added_to_path() {
        // The IDE put `tools` first at startup; meanwhile an installer appended `node`
        // and an uninstaller removed `old`.
        let process = list(&["tools", "sys", "old", "user"]);
        let rebased = rebase_path_list(&process, &list(&["sys", "old", "user"]), &list(&["sys", "user", "node"]));
        assert_eq!(rebased, list(&["tools", "sys", "user", "node"]));
        // Nothing to add when the entry is already there (a trailing separator aside).
        let sep = std::path::MAIN_SEPARATOR.to_string();
        let rebased =
            rebase_path_list(&list(&["sys", "node"]), &list(&["sys"]), &list(&["sys", &format!("node{sep}")]));
        assert_eq!(rebased, list(&["sys", "node"]));
    }

    #[test]
    fn registry_changes_are_new_changed_and_removed_variables() {
        let old = os(&[("KEEP", "1"), ("CHANGED", "a"), ("GONE", "x"), ("OVERRIDDEN", "y"), ("PATH", "sys")]);
        let fresh = os(&[("KEEP", "1"), ("CHANGED", "b"), ("NEW", "n"), ("PATH", "sys")]);
        // The IDE was launched with `OVERRIDDEN` set otherwise: that value stays.
        let process = |k: &OsStr| match k.to_str()?.to_ascii_uppercase().as_str() {
            "KEEP" => Some("1".into()),
            "CHANGED" => Some("a".into()),
            "GONE" => Some("x".into()),
            "OVERRIDDEN" => Some("launcher".into()),
            "PATH" => Some(list(&["tools", "sys"])),
            _ => None,
        };
        let got = registry_diff(&process, &old, &fresh);
        let want: Vec<(OsString, Option<OsString>)> =
            vec![("CHANGED".into(), Some("b".into())), ("NEW".into(), Some("n".into())), ("GONE".into(), None)];
        assert_eq!(got, want);
        assert!(registry_diff(&process, &old, &old).is_empty());
        // A `Path` change reaches the process `PATH` (another case of the same variable).
        let got = registry_diff(&process, &os(&[("Path", "sys")]), &os(&[("Path", "sys;node")]));
        if cfg!(windows) {
            assert_eq!(got, vec![("Path".into(), Some(list(&["tools", "sys", "node"])))]);
        }
    }

    #[test]
    fn changes_match_variable_names_as_the_platform_does() {
        let vars = os(&[("Path", "a")]);
        let got = apply_changes(vars, &[("PATH".into(), Some("b".into()))]);
        if cfg!(windows) {
            assert_eq!(got, os(&[("Path", "b")]));
        } else {
            assert_eq!(got, os(&[("Path", "a"), ("PATH", "b")]));
        }
    }

    /// A variable set in `HKCU\Environment` after startup (as an installer or the System
    /// Properties dialog does) reaches the next child without a restart.
    #[cfg(windows)]
    #[test]
    fn a_user_variable_set_after_startup_reaches_new_children() {
        use windows_sys::Win32::Foundation::ERROR_SUCCESS;
        use windows_sys::Win32::System::Registry::{HKEY_CURRENT_USER, REG_SZ, RegDeleteKeyValueW, RegSetKeyValueW};

        fn wide(s: &str) -> Vec<u16> {
            s.encode_utf16().chain(Some(0)).collect()
        }
        struct Cleanup(Vec<u16>);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                // SAFETY: NUL-terminated names of a value this test created.
                unsafe { RegDeleteKeyValueW(HKEY_CURRENT_USER, wide("Environment").as_ptr(), self.0.as_ptr()) };
            }
        }

        record_startup_registry_env();
        let name = format!("OPENIDEA_REGISTRY_ENV_TEST_{}", std::process::id());
        let value = wide("installed");
        let wide_name = wide(&name);
        // SAFETY: NUL-terminated names; the data is `value`'s bytes, NUL included.
        let status = unsafe {
            RegSetKeyValueW(
                HKEY_CURRENT_USER,
                wide("Environment").as_ptr(),
                wide_name.as_ptr(),
                REG_SZ,
                value.as_ptr().cast(),
                (value.len() * 2) as u32,
            )
        };
        assert_eq!(status, ERROR_SUCCESS);
        let cleanup = Cleanup(wide_name);
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        let seen = loop {
            let seen = host_var_os(&name);
            if seen.is_some() || std::time::Instant::now() >= deadline {
                break seen;
            }
            std::thread::sleep(Duration::from_millis(20));
        };
        assert_eq!(seen.as_deref(), Some(OsStr::new("installed")));
        assert!(spawnable_host_vars().any(|(k, v)| k == name.as_str() && v == "installed"));
        drop(cleanup);
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while host_var_os(&name).is_some() && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(host_var_os(&name), None, "a removed variable is gone again");
    }

    #[test]
    fn host_env_keeps_what_the_call_site_set() {
        let mut cmd = Command::new("true");
        cmd.env("PATH", "/custom");
        prepare(&mut cmd);
        assert_eq!(cmd.get_envs().find(|(k, _)| *k == "PATH").and_then(|(_, v)| v), Some(OsStr::new("/custom")));
    }

    #[test]
    fn unix_uses_the_name_as_is() {
        assert_eq!(executable_names("kotlinc", false, Some(".BAT")), ["kotlinc"]);
    }

    #[test]
    fn windows_appends_pathext_extensions() {
        assert_eq!(
            executable_names("kotlinc", true, None),
            ["kotlinc.com", "kotlinc.exe", "kotlinc.bat", "kotlinc.cmd"]
        );
        assert_eq!(executable_names("npx", true, Some(".EXE;.CMD;;")), ["npx.exe", "npx.cmd"]);
        assert_eq!(executable_names("npx", true, Some("  ")), executable_names("npx", true, None));
        // Already has an executable extension (any case): only that file.
        assert_eq!(executable_names("rustc.EXE", true, None), ["rustc.EXE"]);
        assert_eq!(executable_names("gradlew.bat", true, None), ["gradlew.bat"]);
        // A dot that is not an executable extension (`clang++`, `python3.12`).
        assert_eq!(executable_names("python3.12", true, Some(".EXE")), ["python3.12.exe"]);
    }

    #[test]
    fn finds_batch_files_and_skips_extensionless_scripts_on_windows() {
        let dir = tempfile::tempdir().unwrap();
        let a = dir.path().join("a");
        let b = dir.path().join("b");
        std::fs::create_dir_all(&a).unwrap();
        std::fs::create_dir_all(&b).unwrap();
        // `node_modules/.bin` style: a POSIX script next to its `.cmd` shim.
        std::fs::write(a.join("tsx"), "#!/bin/sh\n").unwrap();
        std::fs::write(b.join("tsx.cmd"), "@echo off\n").unwrap();
        std::fs::write(b.join("kotlinc.bat"), "@echo off\n").unwrap();
        let search = std::env::join_paths([&a, &b]).unwrap();
        assert_eq!(find_executable_in("tsx", &search, true, None), Some(b.join("tsx.cmd")));
        assert_eq!(find_executable_in("kotlinc", &search, true, None), Some(b.join("kotlinc.bat")));
        assert_eq!(find_executable_in("tsx", &search, false, None), Some(a.join("tsx")));
        assert_eq!(find_executable_in("kotlinc", &search, false, None), None);
        assert_eq!(find_executable_in("nope", &search, true, None), None);
    }

    #[test]
    fn find_executable_finds_bare_names_on_the_given_path() {
        let dir = tempfile::tempdir().unwrap();
        let a = dir.path().join("a");
        let b = dir.path().join("b");
        std::fs::create_dir_all(&a).unwrap();
        std::fs::create_dir_all(&b).unwrap();
        std::fs::write(a.join("agent"), "#!/bin/sh\n").unwrap();
        std::fs::write(b.join("agent.cmd"), "@echo off\n").unwrap();
        let search = std::env::join_paths([&a, &b]).unwrap();
        if cfg!(windows) {
            // The `.cmd` shim wins over a POSIX script `Command` can't start.
            assert_eq!(find_executable("agent", &search), Some(b.join("agent.cmd")));
        } else {
            assert_eq!(find_executable("agent", &search), Some(a.join("agent")));
        }
        assert_eq!(find_executable("nope", &search), None);
    }

    #[cfg(unix)]
    #[test]
    fn process_tree_lists_the_child_of_a_shell() {
        let mut cmd = Command::new("sh");
        own_group(&mut cmd).args(["-c", "sleep 5 & wait"]);
        let mut child = cmd.spawn().unwrap();
        let sh_pid = child.id() as i32;
        // The shell forks `sleep` after it starts, so the tree grows a moment later.
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        let mut tree = process_tree(sh_pid);
        while tree.len() < 2 && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
            tree = process_tree(sh_pid);
        }
        kill_tree(&mut child);
        assert_eq!(tree[0], sh_pid, "the pid itself comes first");
        assert!(tree.len() >= 2 && tree[1..].iter().all(|p| *p != sh_pid), "the shell's child follows: {tree:?}");
    }
}

#[cfg(all(test, unix))]
mod kill_tests {
    use super::*;
    use std::path::Path;
    use std::time::Instant;

    /// Runs `script` in `sh` as its own group's leader and waits for it to write `ready`.
    fn start(script: &str, ready: &Path) -> Child {
        let mut cmd = Command::new("sh");
        cmd.arg("-c").arg(script);
        let child = own_group(&mut cmd).spawn().unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        while !ready.exists() {
            assert!(Instant::now() < deadline, "the script never got ready");
            std::thread::sleep(Duration::from_millis(10));
        }
        child
    }

    fn assert_gone(pid: libc::pid_t) {
        let deadline = Instant::now() + Duration::from_secs(5);
        // SAFETY: signal 0 only checks that the process exists.
        while unsafe { libc::kill(pid, 0) } == 0 {
            assert!(Instant::now() < deadline, "process {pid} survived");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    #[test]
    fn kill_tree_kills_what_the_child_started() {
        let dir = tempfile::tempdir().unwrap();
        let pid_file = dir.path().join("pid");
        let script = format!("sleep 30 & echo $! > '{0}.tmp' && mv '{0}.tmp' '{0}'; wait", pid_file.display());
        let mut child = start(&script, &pid_file);
        let grandchild: libc::pid_t = std::fs::read_to_string(&pid_file).unwrap().trim().parse().unwrap();
        kill_tree(&mut child);
        assert!(child.try_wait().unwrap().is_some(), "the child is reaped");
        assert_gone(grandchild);
    }

    #[test]
    fn terminate_tree_lets_the_child_clean_up() {
        let dir = tempfile::tempdir().unwrap();
        let (ready, cleaned) = (dir.path().join("ready"), dir.path().join("cleaned"));
        let script = format!(
            "trap 'touch \"{}\"; exit 0' TERM; touch \"{}\"; sleep 30 & wait",
            cleaned.display(),
            ready.display()
        );
        let mut child = start(&script, &ready);
        terminate_tree(&mut child, Duration::from_millis(500));
        assert!(cleaned.exists(), "the SIGTERM handler ran before the SIGKILL");
        assert!(child.try_wait().unwrap().is_some(), "the child is reaped");
    }

    #[test]
    fn terminate_tree_still_kills_a_child_that_ignores_sigterm() {
        let dir = tempfile::tempdir().unwrap();
        let ready = dir.path().join("ready");
        let script = format!("trap '' TERM; touch \"{}\"; while :; do sleep 1; done", ready.display());
        let mut child = start(&script, &ready);
        let started = Instant::now();
        terminate_tree(&mut child, Duration::from_millis(50));
        assert!(child.try_wait().unwrap().is_some(), "the child is reaped");
        assert!(started.elapsed() < Duration::from_secs(5));
    }
}

#[cfg(all(test, windows))]
mod job_tests {
    use super::*;
    use std::os::windows::process::CommandExt;
    use std::process::Stdio;
    use std::time::Instant;

    /// `cmd` that keeps a `ping` grandchild for a minute, like a launcher that started an
    /// application: the job must reach both.
    fn launch_tree() -> (std::process::Child, Job, ProcessTree) {
        use std::io::Write;

        let mut cmd = Command::new("cmd");
        cmd.args(["/D", "/Q"]).stdin(Stdio::piped()).stdout(Stdio::null()).creation_flags(CREATE_NO_WINDOW);
        let mut child = cmd.spawn().unwrap();
        let job = Job::for_child(&child).expect("the job takes the launch");
        child.stdin.take().unwrap().write_all(b"ping -n 60 127.0.0.1 >NUL\r\n").unwrap();
        let until = Instant::now() + Duration::from_secs(10);
        while windows_tree::descendants(child.id()).is_empty() {
            assert!(Instant::now() < until, "cmd did not start ping");
            std::thread::sleep(Duration::from_millis(20));
        }
        let tree = ProcessTree::capture(child.id());
        assert!(tree.is_running(), "cmd started a grandchild the job inherits");
        (child, job, tree)
    }

    /// Termination is asynchronous: the job reports its processes gone while their
    /// handles still wait, so wait on the handles (the reused-pid-proof oracle).
    fn assert_gone(tree: &ProcessTree) {
        let until = Instant::now() + Duration::from_secs(10);
        while tree.is_running() {
            assert!(Instant::now() < until, "the tree survived the job");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    #[test]
    fn job_process_ids_lists_a_child_tree() {
        let (mut child, job, _tree) = launch_tree();
        let (ids, partial) = job.process_ids();
        assert!(job.terminate());
        let _ = child.wait();
        assert!(!partial);
        assert!(ids.contains(&child.id()));
        assert!(ids.len() >= 2);
    }

    #[test]
    fn job_process_ids_marks_a_partial_list() {
        let (mut child, job, _tree) = launch_tree();
        let (ids, partial) = job.process_ids_with_limit(1);
        assert!(job.terminate());
        let _ = child.wait();
        assert!(partial);
        assert!(ids.len() <= 1);
    }

    #[test]
    fn job_terminates_the_tree_the_root_started() {
        let (mut child, job, tree) = launch_tree();
        assert!(job.is_running());
        assert!(job.terminate(), "TerminateJobObject succeeds");
        // The captured tree's handles survive the root's death, so the wait below is the
        // grandchild's, not a reused pid's.
        assert_gone(&tree);
        assert!(!job.is_running());
        let _ = child.wait();
    }

    #[test]
    fn a_later_spawned_root_joins_the_job() {
        let (mut first, job, _) = launch_tree();
        let mut cmd = Command::new("cmd");
        cmd.args(["/D", "/S", "/C", "ping -n 60 127.0.0.1 >NUL"]).stdin(Stdio::null()).creation_flags(CREATE_NO_WINDOW);
        let mut second = cmd.spawn().unwrap();
        let second_tree = ProcessTree::capture(second.id());
        assert!(job.assign_pid(second.id()), "the follow-up run joins the job");
        assert!(job.terminate());
        assert_gone(&second_tree);
        let _ = first.wait();
        let _ = second.wait();
    }

    #[test]
    fn a_dead_pid_makes_no_job() {
        // An id of a process this test cannot open (or that does not exist) gives no job,
        // which is the callers' cue for the `taskkill /T /F` fallback.
        assert!(Job::for_pid(u32::MAX).is_none());
    }
}
