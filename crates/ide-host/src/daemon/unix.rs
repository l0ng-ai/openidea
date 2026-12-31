//! The daemon's Unix domain socket, private to the user by its file mode and folder.

use super::{DAEMON_LOG_ENV, OUTPUT_TIMEOUT, SHUTDOWN_POLL};
use crate::rpc;
use rustix::event::{PollFd, PollFlags, Timespec, poll};
use std::fs::{File, OpenOptions};
use std::io::{self, Read, Write};
use std::net::Shutdown;
use std::os::fd::AsFd;
use std::os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};
use tokio::signal::unix::{Signal, SignalKind, signal};

pub type Stream = std::os::unix::net::UnixStream;
pub type AsyncStream = tokio::net::UnixStream;

/// Keep socket paths well below macOS (104) and Linux (108) `sun_path` limits.
const MAX_SUN_PATH: usize = 96;

/// The folder for the socket `name` of server home `base`.
pub(super) fn run_dir(base: &Path, name: &str) -> io::Result<PathBuf> {
    let preferred = base.join("run");
    let dir = if preferred.join(name).as_os_str().len() <= MAX_SUN_PATH {
        preferred
    } else {
        PathBuf::from(format!("/tmp/openidea-{}", rustix::process::geteuid().as_raw()))
    };
    ensure_private_dir(&dir)?;
    Ok(dir)
}

fn ensure_private_dir(dir: &Path) -> io::Result<()> {
    if !dir.exists() {
        let mut builder = std::fs::DirBuilder::new();
        builder.recursive(true).mode(0o700);
        builder.create(dir)?;
    }
    let meta = std::fs::symlink_metadata(dir)?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!("{} is not a private directory", dir.display()),
        ));
    }
    let uid = rustix::process::geteuid().as_raw();
    if meta.uid() != uid {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!("{} is owned by uid {}, expected {uid}", dir.display(), meta.uid()),
        ));
    }
    if meta.mode() & 0o077 != 0 {
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

/// Restricts a file `options` creates to the user.
pub(super) fn private(options: &mut OpenOptions) -> &mut OpenOptions {
    options.mode(0o600)
}

/// `None` when no daemon listens on `socket`.
pub(super) fn connect(socket: &Path) -> io::Result<Option<Stream>> {
    match Stream::connect(socket) {
        Ok(stream) => Ok(Some(stream)),
        Err(e) if matches!(e.kind(), io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused) => Ok(None),
        Err(e) => Err(e),
    }
}

/// Unlike a regular desktop attach, a phone has no authority to replace a listener.
pub(super) fn remove_stale(path: &Path) -> io::Result<()> {
    let metadata = match path.symlink_metadata() {
        Ok(metadata) => metadata,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e),
    };
    if metadata.file_type().is_socket()
        && Stream::connect(path).is_err_and(|e| e.kind() == io::ErrorKind::ConnectionRefused)
    {
        return std::fs::remove_file(path);
    }
    Err(io::ErrorKind::AddrInUse.into())
}

/// The daemon [`spawn`] started.
pub(super) struct Started(Child);

impl Started {
    /// How the daemon ended, if it did.
    pub(super) fn exited(&mut self) -> Option<String> {
        self.0.try_wait().ok().flatten().map(|status| status.to_string())
    }

    pub(super) fn kill(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// Starts `openidea-server --daemon <socket> <build>`, detached and logging to `log`.
pub(super) fn spawn(exe: &Path, socket: &Path, build: &str, log: &Path, log_file: &File) -> io::Result<Started> {
    let mut cmd = Command::new(exe);
    cmd.arg("--daemon").arg(socket).arg(build).env(DAEMON_LOG_ENV, log);
    cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::from(log_file.try_clone()?));
    // SAFETY: `setsid` is an async-signal-safe POSIX call that detaches the daemon into
    // a new session without a controlling terminal, outliving the SSH / WSL / docker exec call.
    unsafe {
        cmd.pre_exec(|| {
            let _ = rustix::process::setsid();
            Ok(())
        });
    }
    cmd.spawn().map(Started)
}

/// Nothing to do: the client's command line redirects stderr.
pub fn merge_stderr() {}

/// Nothing to do: [`spawn`] hands the daemon its log as stderr.
pub fn redirect_log() {}

/// Stops the daemon serving `socket` (another build's, which refused to retire): asks it to
/// shut down like the remote Stop Backend action does, and kills it if it hasn't after a while.
pub(super) fn stop(socket: &Path) -> Result<(), String> {
    let pids = daemon_pids(socket)?;
    if pids.is_empty() {
        return Err(format!("cannot find the backend serving {}", socket.display()));
    }
    let signal = |sig| {
        for pid in &pids {
            if let Some(pid) = rustix::process::Pid::from_raw(*pid) {
                let _ = rustix::process::kill_process(pid, sig);
            }
        }
    };
    let alive = || pids.iter().any(|pid| process_exists(*pid));
    signal(rustix::process::Signal::TERM);
    let deadline = Instant::now() + rpc::SHUTDOWN_TIMEOUT;
    while alive() && Instant::now() < deadline {
        std::thread::sleep(SHUTDOWN_POLL);
    }
    if alive() {
        signal(rustix::process::Signal::KILL);
        std::thread::sleep(Duration::from_millis(200));
    }
    Ok(())
}

/// Whether `pid` still runs: an exited process its parent hasn't reaped yet (a zombie) doesn't.
fn process_exists(pid: i32) -> bool {
    if !rustix::process::Pid::from_raw(pid).is_some_and(|pid| rustix::process::test_kill_process(pid).is_ok()) {
        return false;
    }
    !zombie(pid)
}

/// Whether `pid` is a zombie: it has exited but its parent hasn't reaped it yet. Linux reads
/// `/proc`; other Unixes ask `ps` (its `stat=` starts with the state).
#[cfg(target_os = "linux")]
fn zombie(pid: i32) -> bool {
    std::fs::read_to_string(format!("/proc/{pid}/stat")).is_ok_and(|stat| {
        // `comm` may contain spaces, so anchor on the closing parenthesis; the next field is the state.
        stat.rsplit_once(')').is_some_and(|(_, rest)| rest.trim_start().starts_with('Z'))
    })
}

#[cfg(not(target_os = "linux"))]
fn zombie(pid: i32) -> bool {
    Command::new("ps")
        .args(["-o", "stat=", "-p", &pid.to_string()])
        .output()
        .is_ok_and(|out| String::from_utf8_lossy(&out.stdout).trim_start().starts_with('Z'))
}

/// Processes started as `openidea-server --daemon <socket> <build>`.
fn daemon_pids(socket: &Path) -> Result<Vec<i32>, String> {
    let lines = process_lines().map_err(|e| format!("cannot list processes: {e}"))?;
    Ok(daemon_pids_in(&lines, &socket.to_string_lossy()))
}

/// `pid args` lines for every process: Linux reads `/proc`, which exists even without `ps`
/// (NixOS keeps it out of the default `PATH`, slim containers don't ship it at all).
#[cfg(target_os = "linux")]
fn process_lines() -> io::Result<String> {
    let mut lines = String::new();
    for entry in std::fs::read_dir("/proc")? {
        let Ok(entry) = entry else { continue };
        let Some(pid) = entry.file_name().to_str().and_then(|name| name.parse::<i32>().ok()) else {
            continue;
        };
        let Ok(cmdline) = std::fs::read(format!("/proc/{pid}/cmdline")) else { continue };
        let args = cmdline
            .split(|&byte| byte == 0)
            .filter(|arg| !arg.is_empty())
            .map(|arg| String::from_utf8_lossy(arg).into_owned())
            .collect::<Vec<_>>()
            .join(" ");
        lines.push_str(&format!("{pid} {args}\n"));
    }
    Ok(lines)
}

#[cfg(not(target_os = "linux"))]
fn process_lines() -> io::Result<String> {
    let out = Command::new("ps").args(["-axww", "-o", "pid=", "-o", "args="]).output()?;
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

fn daemon_pids_in(ps: &str, socket: &str) -> Vec<i32> {
    ps.lines()
        .filter_map(|line| {
            let (pid, args) = line.trim_start().split_once(char::is_whitespace)?;
            let mut words = args.split_whitespace().skip_while(|w| *w != "--daemon").skip(1);
            (words.next() == Some(socket)).then(|| pid.parse().ok()).flatten()
        })
        .collect()
}

/// Copies `input` to `stream` and `stream` to `output`, returning promptly when either
/// side closes.
pub fn bridge(mut from_daemon: Stream, mut input: impl Read + Send + 'static, output: impl AsFd) -> io::Result<()> {
    let mut to_daemon = from_daemon.try_clone()?;
    to_daemon.set_write_timeout(Some(OUTPUT_TIMEOUT))?;
    // stdout may be an SSH pipe whose reader has disappeared without closing
    // the descriptor. A blocking write would prevent even stdin EOF from winning.
    let flags = rustix::fs::fcntl_getfl(&output)?;
    rustix::fs::fcntl_setfl(&output, flags | rustix::fs::OFlags::NONBLOCK)?;
    let (eof_tx, eof_rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut buf = [0u8; 16 * 1024];
        loop {
            match input.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if to_daemon.write_all(&buf[..n]).is_err() {
                        break;
                    }
                }
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
        let _ = to_daemon.shutdown(Shutdown::Both);
        let _ = eof_tx.send(());
    });

    let mut buf = [0u8; 16 * 1024];
    'relay: loop {
        let n = match from_daemon.read(&mut buf) {
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Ok(0) | Err(_) => break,
            Ok(n) => n,
        };
        let mut pending = &buf[..n];
        let mut last_progress = Instant::now();
        while !pending.is_empty() {
            match rustix::io::write(&output, pending) {
                Err(rustix::io::Errno::INTR) => continue,
                Err(rustix::io::Errno::AGAIN) => {
                    if last_progress.elapsed() >= OUTPUT_TIMEOUT || eof_rx.try_recv().is_ok() {
                        break 'relay;
                    }
                    let wait = Timespec { tv_sec: 0, tv_nsec: 100_000_000 };
                    let _ = poll(&mut [PollFd::new(&output, PollFlags::OUT)], Some(&wait));
                }
                Ok(0) | Err(_) => break 'relay,
                Ok(n) => {
                    pending = &pending[n..];
                    last_progress = Instant::now();
                }
            }
        }
    }
    let _ = rustix::fs::fcntl_setfl(&output, flags);
    let _ = from_daemon.shutdown(Shutdown::Both);
    Ok(())
}

/// The daemon's end of the socket.
pub(super) struct Listener {
    socket: tokio::net::UnixListener,
    path: PathBuf,
}

/// The request of [`stop`], or of the system shutting down.
pub(super) struct Termination(Signal);

impl Termination {
    pub(super) async fn requested(&mut self) {
        self.0.recv().await;
    }
}

/// The socket's file mode already lets in only the user.
#[derive(Clone)]
pub(super) struct Gate;

impl Gate {
    pub(super) async fn admit(&self, _: &mut AsyncStream) -> io::Result<()> {
        Ok(())
    }
}

impl Listener {
    pub(super) async fn bind(path: &Path) -> io::Result<(Self, Termination)> {
        if let Some(parent) = path.parent() {
            ensure_private_dir(parent)?;
        }
        let termination = Termination(signal(SignalKind::terminate())?);
        let socket = tokio::net::UnixListener::bind(path)?;
        if let Err(e) = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)) {
            let _ = std::fs::remove_file(path);
            return Err(e);
        }
        Ok((Self { socket, path: path.to_path_buf() }, termination))
    }

    pub(super) fn gate(&self) -> Gate {
        Gate
    }

    pub(super) async fn accept(&self) -> io::Result<AsyncStream> {
        Ok(self.socket.accept().await?.0)
    }

    pub(super) fn close(self) -> io::Result<()> {
        std::fs::remove_file(&self.path)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_daemon_of_a_socket_in_the_process_list() {
        let ps = "    1 /sbin/init\n\
                  581660 /root/.openidea/server/0.1.51/634a/openidea-server --daemon /root/.openidea/run/s-de2d.sock 634a\n\
                  141712 /root/.openidea/server/0.1.53/e116/openidea-server --daemon /root/.openidea/run/s-a67f.sock e116\n\
                  582484 /bin/bash --init-file /tmp/openidea-shell-integration-0.1.51/bash/openidea.bashrc -i\n\
                  590000 grep --daemon /root/.openidea/run/s-de2d.sock.bak\n";
        assert_eq!(daemon_pids_in(ps, "/root/.openidea/run/s-de2d.sock"), [581660]);
        assert!(daemon_pids_in(ps, "/root/.openidea/run/s-none.sock").is_empty());
    }

    #[test]
    fn an_exited_process_nobody_reaped_does_not_exist() {
        assert!(process_exists(std::process::id() as i32));
        let mut child = Command::new("sleep").arg("60").spawn().unwrap();
        let pid = child.id() as i32;
        assert!(process_exists(pid));
        child.kill().unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        while process_exists(pid) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(!process_exists(pid));
        child.wait().unwrap();
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn lists_processes_from_proc() {
        let own = std::process::id().to_string();
        assert!(process_lines().unwrap().lines().any(|line| line.split(' ').next() == Some(&*own)));
    }
}
