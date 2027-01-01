//! The forwarded connections of a dev container on an SSH host, over one private socket: an SSH
//! server allows only a few sessions on a connection, but any number of connections to a socket.
//! Each one names its target on a first line, `<host> <port>`, and gets its own relay process.

use std::io;
use std::os::fd::{AsFd, OwnedFd};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::unix::AsyncFd;
use tokio::io::{AsyncReadExt, AsyncWriteExt, Interest};
use tokio::net::{UnixListener, UnixStream};
use tokio::process::Command;

const TARGET_TIMEOUT: Duration = Duration::from_secs(10);
const LONGEST_TARGET: usize = 300;

/// The socket, next to the daemon's in a folder only the user can open. Dropping it removes it.
pub struct ForwardSocket {
    path: PathBuf,
    listener: UnixListener,
}

impl ForwardSocket {
    /// One per process, so windows on the same project never share or replace each other's.
    pub fn bind(base: &Path) -> io::Result<Self> {
        Self::bind_as(base, std::process::id())
    }

    fn bind_as(base: &Path, pid: u32) -> io::Result<Self> {
        let name = format!("forward-{pid}.sock");
        let dir = crate::daemon::run_dir(base, &name)?;
        remove_abandoned(&dir, pid);
        let path = dir.join(name);
        let listener = UnixListener::bind(&path)?;
        let socket = Self { path, listener };
        std::fs::set_permissions(&socket.path, std::fs::Permissions::from_mode(0o600))?;
        Ok(socket)
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Answers connections with `relay(host, port)` until dropped; the relays end with it.
    pub async fn serve(&self, relay: impl Fn(&str, u16) -> Command) {
        let mut open = tokio::task::JoinSet::new();
        let mut named = tokio::task::JoinSet::new();
        loop {
            tokio::select! {
                accepted = self.listener.accept() => match accepted {
                    Ok((socket, _)) => { named.spawn(target(socket)); }
                    // Out of files: the connections that end make room.
                    Err(_) => tokio::time::sleep(Duration::from_millis(100)).await,
                },
                Some(answer) = named.join_next(), if !named.is_empty() => {
                    if let Ok(Some((socket, host, port))) = answer {
                        open.spawn(carry(socket, relay(&host, port)));
                    }
                }
                Some(_) = open.join_next(), if !open.is_empty() => {}
            }
        }
    }
}

impl Drop for ForwardSocket {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

/// Removes the sockets of processes that were killed before they could.
fn remove_abandoned(dir: &Path, own: u32) {
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let name = entry.file_name();
        let pid = name.to_str().and_then(|name| name.strip_prefix("forward-")?.strip_suffix(".sock")?.parse().ok());
        if pid.is_some_and(|pid| pid == own || !ide_core::process::process_alive(pid)) {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// Reads the target. The bytes after its line are the connection's.
async fn target(mut socket: UnixStream) -> Option<(UnixStream, String, u16)> {
    let mut line = Vec::new();
    let read = async {
        while line.len() < LONGEST_TARGET {
            match socket.read_u8().await.ok()? {
                b'\n' => return Some(()),
                byte => line.push(byte),
            }
        }
        None
    };
    tokio::time::timeout(TARGET_TIMEOUT, read).await.ok()??;
    let args: Vec<String> = String::from_utf8(line).ok()?.split(' ').map(str::to_owned).collect();
    let (host, port) = crate::relay::parse_args(&args).ok()?;
    Some((socket, host, port))
}

/// Joins stdin and stdout to the socket at `path`, for an SSH server that opens none itself: the
/// desktop runs this on a session of its own for a connection.
pub async fn join(path: &str) -> io::Result<()> {
    let mut socket = UnixStream::connect(path).await?;
    let (mut from, mut to) = socket.split();
    let mut output = tokio::io::stdout();
    // The connection's bytes begin after this, whatever the login shell printed.
    output.write_all(ide_remote::server_install::marked("").as_bytes()).await?;
    output.flush().await?;
    let input = async {
        let _ = tokio::io::copy(&mut tokio::io::stdin(), &mut to).await;
        let _ = to.shutdown().await;
        std::future::pending().await
    };
    tokio::select! {
        done = tokio::io::copy(&mut from, &mut output) => done.map(drop),
        () = input => Ok(()),
        () = closed(io::stdout().as_fd().try_clone_to_owned()?) => Ok(()),
    }
}

/// Gives the connection to the relay as its stdin and stdout, and waits for it to end or for the
/// client to go away.
async fn carry(socket: UnixStream, mut relay: Command) -> io::Result<()> {
    let socket = socket.into_std()?;
    socket.set_nonblocking(false)?;
    let client = OwnedFd::from(socket.try_clone()?);
    relay.stdin(Stdio::from(OwnedFd::from(socket.try_clone()?)));
    relay.stdout(Stdio::from(OwnedFd::from(socket)));
    relay.stderr(Stdio::null()).kill_on_drop(true);
    let mut child = relay.spawn()?;
    // It holds the connection too: the other side would never see the end.
    drop(relay);
    tokio::select! {
        ended = child.wait() => ended.map(drop),
        () = closed(client) => child.kill().await,
    }
}

/// Resolves when the other side of the pipe or socket `fd` is gone. One that only finished writing
/// still reads.
pub(crate) async fn closed(fd: OwnedFd) {
    // SAFETY: the watch owns the descriptor, so it stays open for as long as it is watched.
    if let Ok(watched) = unsafe { AsyncFd::register_with_interest(fd, Interest::WRITABLE) } {
        while let Ok(mut state) = watched.writable().await {
            if state.ready().is_write_closed() {
                return;
            }
            state.clear_ready();
        }
    }
    // A regular file can't be watched, and has no other side.
    std::future::pending().await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::FileTypeExt;

    /// A relay that answers with its target, then echoes.
    fn echo(host: &str, port: u16) -> Command {
        let mut command = Command::new("sh");
        command.args(["-c", "printf '%s %s:' \"$1\" \"$2\"; exec cat", "sh", host, &port.to_string()]);
        command
    }

    async fn ask(path: &Path, text: &[u8]) -> String {
        let mut socket = UnixStream::connect(path).await.unwrap();
        socket.write_all(text).await.unwrap();
        socket.shutdown().await.unwrap();
        let mut answer = String::new();
        let read = tokio::time::timeout(Duration::from_secs(10), socket.read_to_string(&mut answer)).await;
        // A refused connection may end with a reset.
        let _ = read.expect("an answer or the end");
        answer
    }

    #[tokio::test]
    async fn each_connection_reaches_the_target_it_names_beside_idle_ones() {
        let tmp = tempfile::tempdir().unwrap();
        let socket = ForwardSocket::bind(tmp.path()).unwrap();
        let path = socket.path().to_owned();
        let mode = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
        assert_eq!((mode(path.parent().unwrap()), mode(&path)), (0o700, 0o600));
        let asked = async {
            let mut idle = Vec::new();
            for _ in 0..12 {
                idle.push(UnixStream::connect(&path).await.unwrap());
            }
            for n in 0..30 {
                assert_eq!(
                    ask(&path, format!("db 54{n:02}\nhello\n").as_bytes()).await,
                    format!("db 54{n:02}:hello\n")
                );
            }
            for bad in ["-u 80\n", "db\n", "db 0\n", "db 80 x\n", &"x".repeat(400)] {
                assert_eq!(ask(&path, bad.as_bytes()).await, "", "{bad}");
            }
        };
        tokio::select! { () = socket.serve(echo) => unreachable!(), () = asked => {} }
        drop(socket);
        assert!(!path.exists());
    }

    #[tokio::test]
    async fn a_socket_goes_with_its_process_and_leaves_the_others() {
        let tmp = tempfile::tempdir().unwrap();
        let mut ended = std::process::Command::new("true").spawn().unwrap();
        ended.wait().unwrap();
        let killed = ForwardSocket::bind_as(tmp.path(), ended.id()).unwrap();
        let first = ForwardSocket::bind(tmp.path()).unwrap();
        assert!(!killed.path().exists(), "the socket of a killed process");
        let other = ForwardSocket::bind_as(tmp.path(), 1).unwrap();
        assert!(first.path().metadata().unwrap().file_type().is_socket(), "another window's");
        let first_path = first.path().to_owned();
        drop(first);
        assert!(!first_path.exists() && other.path().exists());
    }
}
