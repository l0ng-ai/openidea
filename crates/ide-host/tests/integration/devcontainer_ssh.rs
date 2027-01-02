//! `openidea-server --devcontainer` as the desktop runs it over SSH, with stand-ins for Docker and
//! the Dev Containers CLI: what starts, for how long, and what it says on the channel.

use ide_remote::devcontainer::Up;
use ide_remote::server_install::{LONGEST_MARKED, PROBE_MARK, SERVER_BIN, SERVER_DIR};
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::Shutdown;
use std::os::fd::OwnedFd;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};

const SERVER: &str = env!("CARGO_BIN_EXE_openidea-server");
const ID: &str = "3f1c2b9a7d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8";

/// A host with one trusted project, `start` and `end` in `log` for each run of the CLI.
struct Host {
    _tmp: tempfile::TempDir,
    root: PathBuf,
}

impl Host {
    fn new() -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        for dir in ["bin", "app/.devcontainer"] {
            std::fs::create_dir_all(root.join(dir)).unwrap();
        }
        let host = Self { _tmp: tmp, root };
        host.write("app/.devcontainer/devcontainer.json", "{}");
        host.trust(true);
        let at = host.root.display();
        // A probe runs here, a copy is swallowed, the backend echoes and a relay to port 9 hangs.
        host.program(
            "docker",
            &format!(
                r#"case "$*" in
  context*) echo unix:///var/run/docker.sock ;;
  inspect*) cat "{at}/inspect-error" >&2 2>/dev/null && exit 1; cat "{at}/inspect" ;;
  *"--connect localhost 9") exec sleep 30 ;;
  *--connect*) exec cat ;;
  *--attach*) touch "{at}/attached"; exec cat ;;
  *" sh -c "*"cat > "*) ;;
  *" sh -c "*) while [ "$1" != sh ]; do shift; done; HOME="{at}/container" exec "$@" ;;
esac"#
            ),
        );
        host.program(
            "devcontainer",
            &format!(
                r#"[ "$1" = up ] || exit 0
echo start >> "{at}/log"; sleep "$(cat "{at}/build-seconds" 2>/dev/null || echo 0)"
cat "{at}/build-error" >&2 2>/dev/null && exit 1
echo end >> "{at}/log"
echo '{{"outcome":"success","containerId":"{ID}","remoteUser":"dev","remoteWorkspaceFolder":"/workspaces/app"}}'"#
            ),
        );
        // This build is in the container already.
        let build = blake3::Hasher::new().update_reader(std::fs::File::open(SERVER).unwrap()).unwrap().finalize();
        let dir = format!("container/{SERVER_DIR}/{}/{}", env!("CARGO_PKG_VERSION"), &build.to_hex()[..16]);
        std::fs::create_dir_all(host.root.join(&dir)).unwrap();
        host.write(&format!("{dir}/{SERVER_BIN}"), "");
        host
    }

    fn write(&self, path: &str, text: &str) {
        std::fs::write(self.root.join(path), text).unwrap();
    }

    fn program(&self, name: &str, script: &str) {
        let path = self.root.join("bin").join(name);
        std::fs::write(&path, format!("#!/bin/sh\n{script}\n")).unwrap();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    fn trust(&self, trusted: bool) {
        let store = ide_host::trust::TrustStore::load(&self.root.join("home/config"), &self.root.join("home/data"));
        store.decide(&self.root.join("app"), trusted, false).unwrap();
    }

    fn log(&self) -> Vec<String> {
        std::fs::read_to_string(self.root.join("log")).unwrap_or_default().lines().map(str::to_owned).collect()
    }

    fn open(&self, reattach: bool) -> Window {
        self.open_after("", reattach)
    }

    /// Opens the project as sshd does, in a login shell that runs `greeting` first.
    fn open_after(&self, greeting: &str, reattach: bool) -> Window {
        let up = json!({ "container": ID, "user": "dev", "folder": "/workspaces/app" });
        let reattach = if reattach { up } else { Value::Null };
        let request = json!({ "folder": self.root.join("app"), "config": "", "replace": false, "reattach": reattach });
        let mut command = Command::new("sh");
        command.args(["-c", &format!("{greeting}\nexec \"$0\" \"$@\" 2>&1"), SERVER, "--devcontainer"]);
        command.arg(request.to_string()).env_clear();
        command.env("PATH", format!("{}:/usr/bin:/bin", self.root.join("bin").display()));
        command.env("HOME", &self.root).env("OPENIDEA_SERVER_HOME", self.root.join("home"));
        command.env("OPENIDEA_SKIP_SHELL_ENV", "1").stdin(Stdio::piped());
        let (channel, theirs) = UnixStream::pair().unwrap();
        let child = command.stdout(Stdio::from(OwnedFd::from(theirs))).spawn().unwrap();
        // It holds the other end too.
        drop(command);
        let (tx, lines) = std::sync::mpsc::channel();
        let output = BufReader::new(channel.try_clone().unwrap());
        std::thread::spawn(move || output.lines().map_while(Result::ok).try_for_each(|line| tx.send(line)));
        Window { child, channel, lines }
    }
}

struct Window {
    child: Child,
    channel: UnixStream,
    lines: std::sync::mpsc::Receiver<String>,
}

impl Window {
    /// The `opened` or `failed` step.
    fn step(&self) -> Value {
        loop {
            let line = self.lines.recv_timeout(Duration::from_secs(20)).expect("a step on a line of its own");
            if let Some(step) = line.strip_prefix(PROBE_MARK) {
                let step: Value = serde_json::from_str(if step.is_empty() { "null" } else { step }).unwrap();
                if !step.is_null() {
                    return step;
                }
            }
        }
    }

    fn kill(&mut self, signal: &str) {
        assert!(Command::new("kill").args([signal, &self.child.id().to_string()]).status().unwrap().success());
        self.child.wait().unwrap();
    }

    /// Closes the channel. Whether the process then ends by itself.
    fn ends_when_closed(&mut self) -> bool {
        drop(self.child.stdin.take());
        self.channel.shutdown(Shutdown::Both).unwrap();
        until(Duration::from_secs(5), || self.child.try_wait().unwrap().is_some())
    }
}

impl Drop for Window {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn until(limit: Duration, mut done: impl FnMut() -> bool) -> bool {
    let since = Instant::now();
    while since.elapsed() < limit {
        if done() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    false
}

#[test]
fn a_start_ends_with_the_window_that_asked_for_it() {
    let host = Host::new();
    host.write("build-seconds", "2");
    let building = host.open(false);
    assert!(until(Duration::from_secs(20), || host.log() == ["start"]));
    let waiting = host.open(false);
    std::thread::sleep(Duration::from_millis(600));
    for mut window in [waiting, building] {
        assert!(window.ends_when_closed(), "a start goes on without its window");
    }
    std::thread::sleep(Duration::from_secs(3));
    assert_eq!(host.log(), ["start"], "neither finished nor followed by the one that waited");
}

#[test]
fn a_start_that_waited_checks_trust_again() {
    let host = Host::new();
    host.write("build-seconds", "2");
    let building = host.open(false);
    assert!(until(Duration::from_secs(20), || host.log() == ["start"]));
    let waiting = host.open(false);
    std::thread::sleep(Duration::from_millis(600));
    host.trust(false);
    assert_eq!(building.step()["step"], "opened");
    let refused = waiting.step();
    assert!(refused["message"].as_str().is_some_and(|message| message.contains("trust the project")), "{refused}");
    assert_eq!(host.log(), ["start", "end"]);
}

#[test]
fn builds_never_overlap_when_the_command_is_killed() {
    for signal in ["-TERM", "-KILL"] {
        let host = Host::new();
        host.write("build-seconds", "2");
        let mut killed = host.open(false);
        assert!(until(Duration::from_secs(20), || host.log() == ["start"]));
        killed.kill(signal);
        assert_eq!(host.open(false).step()["step"], "opened");
        // Ended with the command, or finished before the next one started.
        let log = host.log();
        assert!(log == ["start", "start", "end"] || log == ["start", "end", "start", "end"], "{signal}: {log:?}");
        let locks = std::fs::read_dir(host.root.join("home/data")).unwrap().flatten();
        assert_eq!(locks.filter(|f| f.path().extension().is_some_and(|e| e == "lock")).count(), 0);
    }
}

#[test]
fn a_greeting_without_a_line_end_hides_no_step() {
    let host = Host::new();
    let greeting = "printf 'Current toolchain ready'";
    assert_eq!(host.open_after(greeting, false).step()["step"], "opened");
    // That was the first step. With the server still to be copied there is one before it.
    std::fs::remove_dir_all(host.root.join("container").join(SERVER_DIR)).unwrap();
    assert_eq!(host.open_after(greeting, false).step()["step"], "opened");
}

#[test]
fn a_reconnect_returns_to_the_running_container_or_says_why_not() {
    let host = Host::new();
    host.write("inspect", r#"[{"State":{"Running":true},"HostConfig":{}}]"#);
    // Another branch without the configuration.
    std::fs::remove_dir_all(host.root.join("app/.devcontainer")).unwrap();
    assert_eq!(host.open(true).step()["up"]["container"], ID);
    host.write("inspect-error", "Error response from daemon: busy");
    assert!(host.open(true).step()["message"].as_str().unwrap().contains("busy"));
    host.trust(false);
    assert!(host.open(true).step()["message"].as_str().unwrap().contains("trust the project"));
    assert!(host.log().is_empty(), "no command of the project ran");
    // Gone: started again.
    host.trust(true);
    host.write("inspect-error", "Error: No such container");
    assert_eq!(host.open(true).step()["step"], "opened");
    assert_eq!(host.log(), ["start", "end"]);
}

#[test]
fn a_long_build_error_keeps_its_end() {
    let host = Host::new();
    host.write("build-error", &format!("{}\nno space left: the real reason\n", "x".repeat(400_000)));
    let failed = host.open(false).step();
    assert!(failed["message"].as_str().unwrap().trim_end().ends_with("the real reason"));
    assert!(failed.to_string().len() < LONGEST_MARKED);
}

#[test]
fn a_relay_ends_with_its_client_but_still_answers_one_that_only_stopped_writing() {
    let host = Host::new();
    let window = host.open(false);
    let socket = PathBuf::from(window.step()["socket"].as_str().unwrap());
    let relays = || {
        let marked = |dir: &Path| std::fs::read(dir.join("environ")).is_ok_and(|env| contains(&env, &host.root));
        let hangs = |dir: &Path| std::fs::read(dir.join("cmdline")).is_ok_and(|line| line.starts_with(b"sleep\x0030"));
        let all = std::fs::read_dir("/proc").unwrap().flatten().map(|entry| entry.path());
        all.filter(|dir| hangs(dir) && marked(dir)).count()
    };
    let hanging: Vec<_> = (0..10)
        .map(|_| {
            let mut client = UnixStream::connect(&socket).unwrap();
            client.write_all(b"localhost 9\n").unwrap();
            client
        })
        .collect();
    assert!(until(Duration::from_secs(10), || relays() == 10));
    drop(hanging);
    assert!(until(Duration::from_secs(5), || relays() == 0), "{} relays without a client", relays());
    let mut client = UnixStream::connect(&socket).unwrap();
    client.write_all(b"localhost 80\nlast words").unwrap();
    client.shutdown(Shutdown::Write).unwrap();
    let mut answer = String::new();
    client.read_to_string(&mut answer).unwrap();
    assert_eq!(answer, "last words");
}

#[test]
fn a_start_that_cannot_be_told_runs_no_backend() {
    let host = Host::new();
    host.write("inspect", r#"[{"State":{"Running":true},"HostConfig":{}}]"#);
    let ports: Vec<String> = (0..2000).map(|n| format!("{}{n}:80", "service".repeat(18))).collect();
    host.write("app/.devcontainer/devcontainer.json", &json!({ "forwardPorts": ports }).to_string());
    let mut window = host.open(true);
    assert!(window.step()["message"].as_str().unwrap().contains("too many ports"));
    assert!(until(Duration::from_secs(5), || window.child.try_wait().unwrap().is_some()));
    assert!(!host.root.join("attached").exists());
}

/// Without sockets on the SSH server: a browser gets what the container sends and nothing else.
#[tokio::test]
async fn a_joined_connection_starts_after_what_the_login_shell_prints() {
    use ide_remote::container_tunnel::{Exec, Tunnel};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let tmp = tempfile::tempdir().unwrap();
    for greeting in ["printf 'Current toolchain ready'", "echo Welcome", "true"] {
        let port = ide_ssh::testing::sshd_with_process(tmp.path().to_owned(), move |command| {
            let mut shell = tokio::process::Command::new("sh");
            shell.args(["-c", &format!("{greeting}\n{command}")]);
            Some(shell)
        });
        let session = Arc::new(ssh_session(port.await, tmp.path()).await);
        let socket = tmp.path().join("forward.sock");
        let _ = std::fs::remove_file(&socket);
        let up = Up { container: ID.into(), user: "dev".into(), folder: "/w".into() };
        // Tried before anybody listens, which looks like a server that forbids sockets.
        let exec = Exec::over_ssh(session, SERVER, up, socket.to_str().unwrap().to_owned()).await;
        let listener = tokio::net::UnixListener::bind(&socket).unwrap();
        let tunnel = Tunnel::listen(Arc::new(exec), 0, "localhost", 80).await.unwrap();
        let mut browser = tokio::net::TcpStream::connect(("127.0.0.1", tunnel.port())).await.unwrap();
        let answer = async {
            let (mut host, _) = listener.accept().await.unwrap();
            host.write_all(b"HTTP/1.1 200 OK\r\n\r\n").await.unwrap();
            host.shutdown().await.unwrap();
            // Kept open: the browser closes first.
            host
        };
        let read = async {
            let mut got = [0; 19];
            browser.read_exact(&mut got).await.unwrap();
            got
        };
        let both = tokio::time::timeout(Duration::from_secs(20), async { tokio::join!(answer, read) });
        assert_eq!(&both.await.unwrap().1, b"HTTP/1.1 200 OK\r\n\r\n", "{greeting}");
    }
}

async fn ssh_session(port: u16, home: &Path) -> ide_ssh::Session {
    use ide_ssh::{ConnectError, Session, SshFiles, SshTarget};
    let auth = ide_core::remote_settings::SshAuth::Password;
    let target =
        SshTarget { host: "127.0.0.1".into(), port: Some(port), user: "dev".into(), auth, ..Default::default() };
    let files = SshFiles { known_hosts: home.join("known_hosts"), config: None };
    if let Err(ConnectError::UnknownHostKey(key)) = Session::connect(&target, Some("secret"), &files).await {
        key.trust(&files.known_hosts).unwrap();
    }
    Session::connect(&target, Some("secret"), &files).await.ok().unwrap()
}

fn contains(env: &[u8], root: &Path) -> bool {
    let root = root.as_os_str().as_encoded_bytes();
    env.windows(root.len()).any(|part| part == root)
}
