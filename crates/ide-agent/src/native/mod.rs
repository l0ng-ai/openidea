//! Agents driven over their own protocol rather than ACP: `codex app-server` and Claude
//! Code's stream-json mode. Each runs behind an in-process ACP endpoint (a shim), so a
//! task drives every agent the same way and reads what it can do from `initialize`.
//!
//! A shim speaks ACP v1 as the agent side, plus:
//! - `agentCapabilities.sessionCapabilities.fork` and `session/fork`
//!   (`{ sessionId, cwd, mcpServers }` → a `session/new` result for the copy). With
//!   `_meta.openidea.forkTurns`, the copy keeps only the source's first that many turns;
//!   the result repeats it in its `_meta.openidea.forkTurns` when the shim cut the copy;
//! - `agentCapabilities._meta.openidea.rollback` and `_openidea/rollback`
//!   (`{ sessionId, turns }`: drops the last `turns` user turns from the session);
//! - `agentCapabilities._meta.openidea.steer` and `_openidea/steer`
//!   (`{ sessionId, prompt }`: adds ACP content blocks to the running turn; fails when
//!   no turn runs).

pub(crate) mod claude;
pub(crate) mod codex;
pub(crate) mod copilot;

use ide_jsonrpc::{Framing, Handler, Peer};
use parking_lot::Mutex;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicU32;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant, SystemTime};

const VERSION_CACHE_TTL: Duration = Duration::from_secs(60);
/// A `--version` that hangs (a wrapper waiting on a lock or a prompt) must not stall agent loading.
/// Generous: Node-based CLIs and a binary's first run after install (macOS assesses it) can take
/// over a second.
const VERSION_PROBE_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Clone, Debug, Eq, Hash, PartialEq)]
pub(crate) struct TextVersionCacheKey {
    remote: bool,
    program: String,
    args: Vec<String>,
    cwd: PathBuf,
    env: Vec<(String, String)>,
}

impl TextVersionCacheKey {
    pub(crate) fn new(
        remote: bool,
        program: String,
        args: Vec<String>,
        cwd: PathBuf,
        env: Vec<(String, String)>,
    ) -> Self {
        Self { remote, program, args, cwd, env }
    }
}

struct CachedTextVersion {
    version: Option<String>,
    checked_at: Instant,
}

type TextVersionSlot = Arc<Mutex<Option<CachedTextVersion>>>;

fn text_version_cache() -> &'static Mutex<HashMap<TextVersionCacheKey, TextVersionSlot>> {
    static CACHE: OnceLock<Mutex<HashMap<TextVersionCacheKey, TextVersionSlot>>> = OnceLock::new();
    CACHE.get_or_init(Default::default)
}

/// A `--version` whose full text is cached across connections (local vs remote are kept apart).
pub(crate) fn cached_text_version<F>(key: TextVersionCacheKey, probe: F) -> Option<String>
where
    F: FnOnce() -> Option<String>,
{
    let slot = {
        let mut cache = text_version_cache().lock();
        if cache.len() > 64 {
            cache.retain(|_, slot| {
                slot.try_lock()
                    .is_none_or(|guard| guard.as_ref().is_some_and(|c| c.checked_at.elapsed() < VERSION_CACHE_TTL))
            });
        }
        cache.entry(key).or_default().clone()
    };
    let mut guard = slot.lock();
    if let Some(cached) = guard.as_ref()
        && cached.checked_at.elapsed() < VERSION_CACHE_TTL
    {
        return cached.version.clone();
    }
    let version = probe();
    *guard = Some(CachedTextVersion { version: version.clone(), checked_at: Instant::now() });
    version
}

pub(crate) fn bounded_command_output(cmd: &mut std::process::Command) -> Option<std::process::Output> {
    command_output_with_timeout(cmd, VERSION_PROBE_TIMEOUT)
}

/// The deadline covers both exit and reading the pipes. Kill the process tree while this thread
/// still owns the [`std::process::Child`], before wait reaps it.
pub(crate) fn command_output_with_timeout(
    cmd: &mut std::process::Command,
    timeout: Duration,
) -> Option<std::process::Output> {
    let deadline = Instant::now() + timeout;
    let mut child = cmd.spawn().ok()?;
    let stdout = read_child_pipe(child.stdout.take());
    let stderr = read_child_pipe(child.stderr.take());
    loop {
        if stdout.is_finished() && stderr.is_finished() {
            let stdout = join_pipe(stdout);
            let stderr = join_pipe(stderr);
            if Instant::now() > deadline {
                ide_core::process::kill_tree(&mut child);
                return None;
            }
            return wait_for_probe_exit(&mut child, deadline).map(|status| std::process::Output {
                status,
                stdout,
                stderr,
            });
        }
        if Instant::now() >= deadline {
            ide_core::process::kill_tree(&mut child);
            let _ = join_pipe(stdout);
            let _ = join_pipe(stderr);
            return None;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
}

fn read_child_pipe(pipe: Option<impl std::io::Read + Send + 'static>) -> std::thread::JoinHandle<Vec<u8>> {
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut pipe) = pipe {
            let _ = pipe.read_to_end(&mut buf);
        }
        buf
    })
}

fn join_pipe(handle: std::thread::JoinHandle<Vec<u8>>) -> Vec<u8> {
    handle.join().unwrap_or_default()
}

fn wait_for_probe_exit(child: &mut std::process::Child, deadline: Instant) -> Option<std::process::ExitStatus> {
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Some(status),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(5)),
            Ok(None) | Err(_) => {
                ide_core::process::kill_tree(child);
                return None;
            }
        }
    }
}

#[derive(Clone, Debug, Eq, Hash, PartialEq)]
struct VersionCacheKey {
    path: PathBuf,
    modified: Option<SystemTime>,
    len: Option<u64>,
    #[cfg(unix)]
    ino: Option<u64>,
}

impl VersionCacheKey {
    fn of(real: &Path) -> Self {
        let meta = std::fs::metadata(real).ok();
        #[cfg(unix)]
        let ino = meta.as_ref().map(std::os::unix::fs::MetadataExt::ino);
        Self {
            path: real.to_path_buf(),
            modified: meta.as_ref().and_then(|m| m.modified().ok()),
            len: meta.as_ref().map(std::fs::Metadata::len),
            #[cfg(unix)]
            ino,
        }
    }
}

struct CachedVersion {
    version: Vec<u64>,
    checked_at: Instant,
}

type VersionSlot = Arc<Mutex<Option<CachedVersion>>>;

fn version_cache() -> &'static Mutex<HashMap<VersionCacheKey, VersionSlot>> {
    static CACHE: OnceLock<Mutex<HashMap<VersionCacheKey, VersionSlot>>> = OnceLock::new();
    CACHE.get_or_init(Default::default)
}

/// The newest install of `command` on the `PATH` a child sees, by its `--version`.
/// Several installs are common (npm, Homebrew, the vendor's own installer), and the first
/// on `PATH` is often an old one that the service no longer serves the current models to.
/// A path, or a name not found on `PATH`, is used as it is; a single match returns its
/// resolved path so Windows `PATHEXT` shims (`claude.cmd`, `codex.cmd`) start.
pub(crate) fn newest_install(command: &str) -> String {
    newest_install_in(command, std::env::split_paths(&ide_core::tool_path::search_path()))
}

pub(crate) fn newest_install_in(command: &str, dirs: impl IntoIterator<Item = PathBuf>) -> String {
    if Path::new(command).components().count() > 1 || Path::new(command).is_absolute() {
        return command.to_owned();
    }
    let candidates = path_installs(command, dirs);
    if candidates.len() < 2 {
        return candidates
            .into_iter()
            .next()
            .map_or_else(|| command.to_owned(), |(p, _)| p.to_string_lossy().into_owned());
    }
    let versions = probe_versions(&candidates);
    candidates
        .into_iter()
        .zip(versions)
        .filter_map(|((p, _), v)| v.map(|v| (v, p)))
        .max_by(|a, b| a.0.cmp(&b.0))
        .map_or_else(|| command.to_owned(), |(_, p)| p.to_string_lossy().into_owned())
}

/// Every install of `command` in directory order with its `--version`. Links to the same
/// file count once.
pub(crate) fn installs_in(command: &str, dirs: impl IntoIterator<Item = PathBuf>) -> Vec<(PathBuf, Option<Vec<u64>>)> {
    let candidates = path_installs(command, dirs);
    let versions = probe_versions(&candidates);
    candidates.into_iter().map(|(p, _)| p).zip(versions).collect()
}

/// `--version` of `program`, from the cache while it is fresh.
pub(crate) fn install_version(program: &Path) -> Option<Vec<u64>> {
    let real = ide_core::canonicalize(program).unwrap_or_else(|_| program.to_path_buf());
    cached_version_of(program, &real)
}

/// The distinct installations of `command`, each with its resolved path.
fn path_installs(command: &str, dirs: impl IntoIterator<Item = PathBuf>) -> Vec<(PathBuf, PathBuf)> {
    let mut seen = Vec::new();
    install_candidates(command, dirs)
        .filter_map(|p| {
            let real = ide_core::canonicalize(&p).unwrap_or_else(|_| p.clone());
            if seen.contains(&real) {
                return None;
            }
            seen.push(real.clone());
            Some((p, real))
        })
        .collect()
}

pub(crate) fn first_install_in(command: &str, dirs: impl IntoIterator<Item = PathBuf>) -> Option<PathBuf> {
    install_candidates(command, dirs).next()
}

fn install_candidates(command: &str, dirs: impl IntoIterator<Item = PathBuf>) -> impl Iterator<Item = PathBuf> {
    let pathext = ide_core::process::host_var_os("PATHEXT");
    let names =
        ide_core::process::executable_names(command, cfg!(windows), pathext.as_deref().and_then(|p| p.to_str()));
    dirs.into_iter()
        .filter(|d| !d.as_os_str().is_empty())
        .flat_map(move |dir| names.clone().into_iter().map(move |name| dir.join(name)))
        .filter(|p| p.is_file())
}

/// Probes distinct installs in parallel; per-binary cache + single-flight avoids re-spawning
/// `--version` on concurrent or repeated lookups while still noticing upgraded binaries.
fn probe_versions(candidates: &[(PathBuf, PathBuf)]) -> Vec<Option<Vec<u64>>> {
    std::thread::scope(|s| {
        let handles: Vec<_> = candidates.iter().map(|(p, real)| s.spawn(|| cached_version_of(p, real))).collect();
        handles.into_iter().map(|h| h.join().ok().flatten()).collect()
    })
}

fn cached_version_of(program: &Path, real: &Path) -> Option<Vec<u64>> {
    let key = VersionCacheKey::of(real);
    let slot = {
        let mut cache = version_cache().lock();
        if cache.len() > 64 {
            cache.retain(|_, slot| {
                slot.try_lock()
                    .is_none_or(|guard| guard.as_ref().is_some_and(|c| c.checked_at.elapsed() < VERSION_CACHE_TTL))
            });
        }
        cache.entry(key).or_default().clone()
    };
    let mut guard = slot.lock();
    if let Some(cached) = guard.as_ref()
        && cached.checked_at.elapsed() < VERSION_CACHE_TTL
    {
        return Some(cached.version.clone());
    }
    match version_of(program) {
        Some(version) => {
            *guard = Some(CachedVersion { version: version.clone(), checked_at: Instant::now() });
            Some(version)
        }
        None => {
            *guard = None;
            None
        }
    }
}

/// `x.y.z` from `<program> --version` ("codex-cli 0.164.0", "2.1.312 (Claude Code)").
fn version_of(program: &Path) -> Option<Vec<u64>> {
    let mut cmd = std::process::Command::new(program);
    cmd.envs(ide_core::process::shell_env());
    ide_core::process::prepare_tool(&mut cmd, None);
    let out = bounded_command_output(
        ide_core::process::own_group(&mut cmd)
            .arg("--version")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped()),
    )?;
    parse_version(&ide_core::output_encoding::decode_tool_output(&out.stdout))
}

fn parse_version(text: &str) -> Option<Vec<u64>> {
    text.split_whitespace().find_map(|word| {
        let parts: Vec<u64> = word.trim_start_matches('v').split('.').map_while(|p| p.parse().ok()).collect();
        (parts.len() >= 2).then_some(parts)
    })
}

/// The agent side of an in-process ACP connection.
pub(crate) trait Shim: Handler {
    /// Called once, before any message arrives: the connection to the client, for
    /// `session/update` notifications and `session/request_permission` requests.
    fn attach(&self, client: Peer);
}

/// Connects `client` to `shim`; returns the client's side. When the client goes away the
/// shim's connection closes (`Peer::closed`); a shim closes the client's by killing its
/// own side (`Peer::kill`) when its process exits.
pub(crate) fn serve<S: Shim>(shim: Arc<S>, client: Arc<dyn Handler>) -> Peer {
    serve_with_pid(shim, client, Arc::new(AtomicU32::new(0)))
}

/// [`serve`] while exposing the shim's live local child PID via [`Peer::pid`].
pub(crate) fn serve_with_pid<S: Shim>(shim: Arc<S>, client: Arc<dyn Handler>, pid: Arc<AtomicU32>) -> Peer {
    let (ours, theirs) = tokio::io::duplex(1 << 20);
    let (or, ow) = tokio::io::split(ours);
    let (tr, tw) = tokio::io::split(theirs);
    let to_client = Peer::connect_framed(tr, tw, shim.clone(), Framing::Lines);
    shim.attach(to_client);
    Peer::connect_framed_with_pid(or, ow, client, Framing::Lines, pid)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions_are_read_from_either_side_of_the_name() {
        assert_eq!(parse_version("codex-cli 0.164.0\n"), Some(vec![0, 164, 0]));
        assert_eq!(parse_version("2.1.312 (Claude Code)"), Some(vec![2, 1, 312]));
        assert_eq!(parse_version("v1.2"), Some(vec![1, 2]));
        assert_eq!(parse_version("no version here"), None);
        assert!(parse_version("codex-cli 0.164.0") > parse_version("codex-cli 0.147.0"));
    }

    #[test]
    fn newest_install_resolves_single_candidate_and_keeps_missing_or_paths() {
        let dir = tempfile::tempdir().unwrap();
        let a = dir.path().join("a");
        let b = dir.path().join("b");
        std::fs::create_dir_all(&a).unwrap();
        std::fs::create_dir_all(&b).unwrap();
        std::fs::write(a.join("claude"), "#!/bin/sh\n").unwrap();
        std::fs::write(b.join("claude.cmd"), "@echo off\n").unwrap();
        let dirs = [a.clone(), b.clone()];
        if cfg!(windows) {
            assert_eq!(newest_install_in("claude", dirs.iter().cloned()), b.join("claude.cmd").to_string_lossy());
        } else {
            assert_eq!(newest_install_in("claude", dirs.iter().cloned()), a.join("claude").to_string_lossy());
        }
        assert_eq!(newest_install_in("nope", dirs.iter().cloned()), "nope");
        assert_eq!(newest_install_in("bin/claude", dirs.iter().cloned()), "bin/claude");
    }

    #[cfg(unix)]
    #[test]
    fn newest_install_compares_versions_across_path_entries() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let old = dir.path().join("old");
        let new = dir.path().join("new");
        for (path, version) in [(&old, "2.9.0"), (&new, "2.10.0")] {
            std::fs::create_dir_all(path).unwrap();
            let executable = path.join("agent");
            std::fs::write(&executable, format!("#!/bin/sh\necho {version}\n")).unwrap();
            std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        for dirs in [[&old, &new], [&new, &old]] {
            assert_eq!(newest_install_in("agent", dirs.into_iter().cloned()), new.join("agent").to_string_lossy());
        }
    }

    #[cfg(unix)]
    #[test]
    fn installs_lists_each_file_once_in_path_order_with_its_version() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let (a, b, link) = (dir.path().join("a"), dir.path().join("b"), dir.path().join("link"));
        for (path, version) in [(&a, "2.10.0"), (&b, "garbled")] {
            std::fs::create_dir_all(path).unwrap();
            let executable = path.join("agent");
            std::fs::write(&executable, format!("#!/bin/sh\necho {version}\n")).unwrap();
            std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        std::fs::create_dir_all(&link).unwrap();
        std::os::unix::fs::symlink(a.join("agent"), link.join("agent")).unwrap();
        let dirs = [b.clone(), link.clone(), a.clone()];
        assert_eq!(
            installs_in("agent", dirs.iter().cloned()),
            [(b.join("agent"), None), (link.join("agent"), Some(vec![2, 10, 0]))],
            "the link and its target are one install"
        );
        assert_eq!(installs_in("nope", dirs.iter().cloned()), []);
    }

    #[cfg(unix)]
    #[test]
    fn newest_install_caches_versions_and_invalidates_on_change() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let old = dir.path().join("old");
        let new = dir.path().join("new");
        let old_log = dir.path().join("old.log");
        let new_log = dir.path().join("new.log");
        for (path, log, version) in [(&old, &old_log, "2.9.0"), (&new, &new_log, "2.10.0")] {
            std::fs::create_dir_all(path).unwrap();
            let executable = path.join("agent");
            std::fs::write(&executable, format!("#!/bin/sh\nprintf 'x\\n' >> '{}'\necho {version}\n", log.display()))
                .unwrap();
            std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let dirs = [old.clone(), new.clone()];
        assert_eq!(newest_install_in("agent", dirs.iter().cloned()), new.join("agent").to_string_lossy());
        assert_eq!(newest_install_in("agent", dirs.iter().cloned()), new.join("agent").to_string_lossy());
        assert_eq!(std::fs::read_to_string(&old_log).unwrap().lines().count(), 1);
        assert_eq!(std::fs::read_to_string(&new_log).unwrap().lines().count(), 1);

        // Replacing the older binary with a newer version invalidates only its cache entry.
        let upgraded = old.join("agent");
        std::fs::write(&upgraded, format!("#!/bin/sh\nprintf 'x\\n' >> '{}'\necho 2.11.0\n", old_log.display()))
            .unwrap();
        std::fs::set_permissions(&upgraded, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(newest_install_in("agent", dirs.iter().cloned()), upgraded.to_string_lossy());
        assert_eq!(std::fs::read_to_string(&old_log).unwrap().lines().count(), 2);
        assert_eq!(std::fs::read_to_string(&new_log).unwrap().lines().count(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn newest_install_deduplicates_concurrent_probes() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let old = dir.path().join("old");
        let new = dir.path().join("new");
        let old_log = dir.path().join("old.log");
        let new_log = dir.path().join("new.log");
        for (path, log, version) in [(&old, &old_log, "2.9.0"), (&new, &new_log, "2.10.0")] {
            std::fs::create_dir_all(path).unwrap();
            let executable = path.join("agent");
            std::fs::write(
                &executable,
                format!("#!/bin/sh\nsleep 0.05\nprintf 'x\\n' >> '{}'\necho {version}\n", log.display()),
            )
            .unwrap();
            std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let dirs = [old.clone(), new.clone()];
        let expected = new.join("agent").to_string_lossy().into_owned();
        let barrier = std::sync::Barrier::new(4);
        std::thread::scope(|s| {
            let handles: Vec<_> = (0..4)
                .map(|_| {
                    s.spawn(|| {
                        barrier.wait();
                        newest_install_in("agent", dirs.iter().cloned())
                    })
                })
                .collect();
            for handle in handles {
                assert_eq!(handle.join().unwrap(), expected);
            }
        });
        assert_eq!(std::fs::read_to_string(&old_log).unwrap().lines().count(), 1);
        assert_eq!(std::fs::read_to_string(&new_log).unwrap().lines().count(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn newest_install_ignores_a_version_probe_that_times_out() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let slow = dir.path().join("slow");
        let fast = dir.path().join("fast");
        for path in [&slow, &fast] {
            std::fs::create_dir_all(path).unwrap();
        }
        let slow_agent = slow.join("agent");
        let pid_file = dir.path().join("slow.pid");
        std::fs::write(&slow_agent, format!("#!/bin/sh\necho $$ > '{}'\nexec sleep 30\n", pid_file.display())).unwrap();
        std::fs::set_permissions(&slow_agent, std::fs::Permissions::from_mode(0o755)).unwrap();
        let fast_agent = fast.join("agent");
        std::fs::write(&fast_agent, "#!/bin/sh\necho 2.10.0\n").unwrap();
        std::fs::set_permissions(&fast_agent, std::fs::Permissions::from_mode(0o755)).unwrap();

        let dirs = [slow, fast];
        let start = Instant::now();
        assert_eq!(newest_install_in("agent", dirs.iter().cloned()), fast_agent.to_string_lossy());
        assert!(start.elapsed() < VERSION_PROBE_TIMEOUT + Duration::from_secs(5));
        let pid: u32 = std::fs::read_to_string(&pid_file).unwrap().trim().parse().unwrap();
        let gone = (0..50).any(|_| {
            if ide_core::process::process_alive(pid) {
                std::thread::sleep(Duration::from_millis(20));
                false
            } else {
                true
            }
        });
        assert!(gone, "timed-out version probe {pid} still running");
    }
}
