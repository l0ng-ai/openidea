//! One lldb-dap server (`--connection listen://…`) for every attach to an Xcode run (#6665 E7).
//!
//! An iOS app loads about 550 system libraries before its first line runs, and a fresh lldb-dap
//! parses all of their symbol tables (about 5 million symbols) on each attach: 1.5 s on an idle
//! Mac, far more under load. A server keeps the modules it parsed, so later sessions skip that
//! and reach a breakpoint about as fast as Run reaches the same line. LLDB's own on-disk index
//! cache would serve the first session too, but Xcode 27.1's lldb crashes on cached symbols.
//!
//! The server outlives the sessions and lives as long as the IDE: a shell holds it and ends it
//! when its stdin closes, which happens when the IDE quits or crashes, or when a newer server
//! replaces it.

use crate::adapter::{AdapterIo, AdapterSpec, LOOPBACK, connect_with_retries, free_port, pump_lines};
use ide_core::{IdeError, IdeResult};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, LazyLock};
use std::time::Duration;
use tokio::process::{Child, Command};

struct Server {
    binary: PathBuf,
    port: u16,
    /// The shell holding the server; dropping it closes its stdin, which ends the server.
    _holder: Child,
}

static SERVER: LazyLock<tokio::sync::Mutex<Option<Server>>> = LazyLock::new(Default::default);

/// How long a new server may take to listen.
const START_TIMEOUT: Duration = Duration::from_secs(15);
/// A connection to a running server; a server that does not take it is replaced.
const PROBE_TIMEOUT: Duration = Duration::from_millis(500);

/// Starts the server and ends it when the shell's stdin closes (`read` sees EOF) or when the
/// server exits on its own (`wait`), so a `binary` without `--connection` fails at once.
const HOLDER: &str = "exec 3<&0\n\
                      \"$0\" --connection \"listen://127.0.0.1:$1\" </dev/null >/dev/null &\n\
                      server=$!\n\
                      (read _ <&3; kill $server 2>/dev/null) &\n\
                      wait $server\n";

/// A connection to the shared server of `binary`, started first when there is none.
pub async fn connect(spec: &AdapterSpec, binary: &Path) -> IdeResult<AdapterIo> {
    connect_to(&SERVER, spec, binary).await
}

async fn connect_to(
    slot: &tokio::sync::Mutex<Option<Server>>,
    spec: &AdapterSpec,
    binary: &Path,
) -> IdeResult<AdapterIo> {
    let mut server = slot.lock().await;
    if let Some(running) = server.as_ref().filter(|s| s.binary == binary)
        && let Ok(Ok(stream)) =
            tokio::time::timeout(PROBE_TIMEOUT, tokio::net::TcpStream::connect((LOOPBACK, running.port))).await
    {
        let _ = stream.set_nodelay(true);
        return Ok(io(stream, Arc::default()));
    }
    *server = None;
    let port = free_port().map_err(|e| IdeError::unavailable(format!("no free port for lldb-dap: {e}")))?;
    let mut cmd = Command::new("/bin/sh");
    cmd.current_dir(&spec.cwd);
    ide_core::process::prepare(cmd.as_std_mut());
    ide_core::process::own_group(cmd.as_std_mut());
    cmd.arg("-c")
        .arg(HOLDER)
        .arg(binary)
        .arg(port.to_string())
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    let mut holder = cmd.spawn().map_err(|e| IdeError::unavailable(format!("failed to start lldb-dap: {e}")))?;
    let stderr = Arc::new(parking_lot::Mutex::new(Vec::new()));
    if let Some(err) = holder.stderr.take() {
        pump_lines(err, spec.adapter.clone(), stderr.clone(), None);
    }
    let stream = connect_with_retries(LOOPBACK, port, Some(&mut holder), START_TIMEOUT).await?;
    *server = Some(Server { binary: binary.to_path_buf(), port, _holder: holder });
    Ok(io(stream, stderr))
}

fn io(stream: tokio::net::TcpStream, stderr: Arc<parking_lot::Mutex<Vec<String>>>) -> AdapterIo {
    let (r, w) = stream.into_split();
    AdapterIo {
        launch_after_configuration: false,
        reader: Box::new(r),
        writer: Box::new(w),
        // The server is not the session's to stop.
        child: None,
        port: None,
        stderr,
        program_output: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncReadExt;

    /// A stand-in for lldb-dap's server mode: it parses `--connection listen://host:port`,
    /// records each start in `$FAKE_LOG`, and answers every connection with its own pid.
    fn fake_lldb_dap(dir: &Path) -> Option<PathBuf> {
        use std::os::unix::fs::PermissionsExt;
        std::process::Command::new("python3").arg("-c").arg("").status().ok()?.success().then_some(())?;
        let path = dir.join("lldb-dap");
        let log = dir.join("starts");
        std::fs::write(
            &path,
            format!(
                "#!/usr/bin/env python3\nimport os, socket, sys\n\
                 assert sys.argv[1] == '--connection'\n\
                 open({:?}, 'a').write('start\\n')\n\
                 port = int(sys.argv[2].rsplit(':', 1)[1])\n\
                 s = socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)\n\
                 s.bind(('127.0.0.1', port)); s.listen()\n\
                 while True:\n    c, _ = s.accept(); c.sendall(str(os.getpid()).encode()); c.close()\n",
                log.to_string_lossy(),
            ),
        )
        .unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        Some(path)
    }

    async fn server_pid(io: AdapterIo) -> i32 {
        let mut reader = io.reader;
        let mut pid = String::new();
        reader.read_to_string(&mut pid).await.unwrap();
        pid.parse().unwrap()
    }

    fn spec(dir: &Path) -> AdapterSpec {
        AdapterSpec {
            adapter: "lldb-dap".into(),
            command: "lldb-dap".into(),
            args: Vec::new(),
            transport: crate::adapter::Transport::Stdio,
            install_hint: None,
            cwd: dir.to_path_buf(),
            env: Vec::new(),
            server_host: None,
            connect: None,
            pinned: None,
            resolve_lazy_variables: false,
            shared: true,
        }
    }

    fn alive(pid: i32) -> bool {
        unsafe { libc::kill(pid, 0) == 0 }
    }

    /// Sessions share one server; it outlives them, and goes when its holder does (the IDE quits).
    #[tokio::test]
    async fn sessions_share_one_server_that_ends_with_its_holder() {
        let dir = tempfile::tempdir().unwrap();
        let Some(binary) = fake_lldb_dap(dir.path()) else { return };
        let slot = tokio::sync::Mutex::new(None);
        let first = connect_to(&slot, &spec(dir.path()), &binary).await.unwrap();
        assert!(first.child.is_none(), "a session must not stop the shared server");
        let pid = server_pid(first).await;
        let second = connect_to(&slot, &spec(dir.path()), &binary).await.unwrap();
        assert_eq!(server_pid(second).await, pid, "the second session reuses the server");
        assert_eq!(std::fs::read_to_string(dir.path().join("starts")).unwrap(), "start\n");

        // Another lldb-dap (the selected Xcode changed) gets its own server; the old one ends.
        let other_dir = tempfile::tempdir().unwrap();
        let other = fake_lldb_dap(other_dir.path()).unwrap();
        let other_pid = server_pid(connect_to(&slot, &spec(other_dir.path()), &other).await.unwrap()).await;
        assert_ne!(other_pid, pid);
        for _ in 0..100 {
            if !alive(pid) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(!alive(pid), "the replaced server is still running");
        *slot.lock().await = None;
        for _ in 0..100 {
            if !alive(other_pid) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("the server outlived its holder");
    }

    /// An lldb-dap without server mode fails at once, so the caller can start it as before.
    #[tokio::test]
    async fn an_lldb_dap_without_server_mode_fails_fast() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let binary = dir.path().join("lldb-dap");
        std::fs::write(&binary, "#!/bin/sh\necho \"unknown option $1\" >&2\nexit 1\n").unwrap();
        std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o755)).unwrap();
        let started = std::time::Instant::now();
        let e = connect_to(&tokio::sync::Mutex::new(None), &spec(dir.path()), &binary).await.err().unwrap();
        assert!(started.elapsed() < Duration::from_secs(5), "{:?}", started.elapsed());
        assert!(e.message.contains("exited before accepting connections"), "{}", e.message);
    }
}
