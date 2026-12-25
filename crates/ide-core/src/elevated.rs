//! Elevated-privilege launches ("Run with elevated privileges").
//!
//! The application's own executable doubles as the elevated helper: started with
//! [`HELPER_FLAG`], it authenticates the IDE over loopback TCP, receives the launch
//! request, starts the target process and relays stdin/stdout/stderr and the exit
//! status over the same connection. On Windows the helper is started through
//! `ShellExecuteExW` with the `runas` verb (UAC); on macOS through
//! `osascript ... with administrator privileges`; on Linux through `pkexec`, using
//! the user systemd manager when available so polkit reaches the graphical session.
//! Remote Dev Unix hosts start the helper through `sudo -S` with a one-shot password.

use crate::{IdeError, IdeResult};
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::io::{self, Read, Write};
use std::net::TcpStream;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

pub const HELPER_FLAG: &str = "--openidea-elevated-helper";

/// A one-shot sudo password for an elevated Remote Dev launch. Kept out of `Debug`
/// output and never serialized into run configurations or launch requests.
#[derive(Clone)]
pub struct ElevationPassword(String);

impl ElevationPassword {
    pub fn new(value: impl Into<String>) -> Self {
        Self(value.into())
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Debug for ElevationPassword {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("ElevationPassword([REDACTED])")
    }
}

const FRAME_STDIN: u8 = 0;
const FRAME_STDOUT: u8 = 1;
const FRAME_STDERR: u8 = 2;
const FRAME_CONTROL: u8 = 3;
const FRAME_TCP: u8 = 4;
const MAX_FRAME: usize = 16 * 1024 * 1024;

const AUTH_TIMEOUT: Duration = Duration::from_secs(5);
const AUTH_LABEL_HELPER: &[u8] = b"openidea-elevated-helper-v1";
const AUTH_LABEL_PARENT: &[u8] = b"openidea-elevated-parent-v1";

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct LaunchRequest {
    pub program: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub env: Vec<(String, String)>,
    /// `env` is the complete environment; the helper clears its inherited one.
    #[serde(default)]
    pub clear_env: bool,
    /// Arguments are passed verbatim (`cmd /S /C "..."` on Windows).
    #[serde(default)]
    pub raw_args: bool,
    /// Redirect stdin from this file instead of accepting input over the relay.
    #[serde(default)]
    pub stdin_file: Option<String>,
    /// The elevated adapter listens on this loopback port; the helper connects to it as the
    /// same elevated user and relays the TCP stream over [`FRAME_TCP`].
    #[serde(default)]
    pub tcp_target: Option<u16>,
}

#[derive(Serialize, Deserialize)]
struct HelperResponse {
    #[serde(default)]
    pid: Option<u32>,
    #[serde(default)]
    error: Option<String>,
}

fn write_frame<W: Write>(w: &mut W, kind: u8, data: &[u8]) -> io::Result<()> {
    let mut header = [0u8; 5];
    header[0] = kind;
    header[1..].copy_from_slice(&(data.len() as u32).to_be_bytes());
    w.write_all(&header)?;
    w.write_all(data)?;
    w.flush()
}

fn read_frame(r: &mut TcpStream) -> io::Result<Option<(u8, Vec<u8>)>> {
    let mut header = [0u8; 5];
    if !read_exact_or_eof(r, &mut header)? {
        return Ok(None);
    }
    let len = u32::from_be_bytes([header[1], header[2], header[3], header[4]]) as usize;
    if len > MAX_FRAME {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "frame too large"));
    }
    let mut data = vec![0u8; len];
    if len > 0 && !read_exact_or_eof(r, &mut data)? {
        return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "truncated frame"));
    }
    Ok(Some((header[0], data)))
}

fn read_exact_or_eof(r: &mut TcpStream, buf: &mut [u8]) -> io::Result<bool> {
    let mut read = 0;
    while read < buf.len() {
        match r.read(&mut buf[read..]) {
            Ok(0) if read == 0 => return Ok(false),
            Ok(0) => return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "truncated frame")),
            Ok(n) => read += n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
            Err(e) => return Err(e),
        }
    }
    Ok(true)
}

fn read_line_bytewise(r: &mut TcpStream, limit: usize) -> io::Result<String> {
    let mut bytes = Vec::new();
    let mut b = [0u8; 1];
    loop {
        let n = r.read(&mut b)?;
        if n == 0 {
            return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "connection closed"));
        }
        if b[0] == b'\n' {
            break;
        }
        bytes.push(b[0]);
        if bytes.len() > limit {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "line too long"));
        }
    }
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

fn random_bytes() -> [u8; 32] {
    let mut out = [0u8; 32];
    out[..16].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
    out[16..].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
    out
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    use sha2::{Digest, Sha256};
    const BLOCK: usize = 64;
    let mut block = [0u8; BLOCK];
    if key.len() > BLOCK {
        let digest = Sha256::digest(key);
        block[..32].copy_from_slice(&digest[..]);
    } else {
        block[..key.len()].copy_from_slice(key);
    }
    let mut inner = Sha256::new();
    for byte in &block {
        inner.update([*byte ^ 0x36]);
    }
    inner.update(data);
    let inner_digest = inner.finalize();
    let mut outer = Sha256::new();
    for byte in &block {
        outer.update([*byte ^ 0x5c]);
    }
    outer.update(&inner_digest[..]);
    let digest = outer.finalize();
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    out
}

fn secure_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b) {
        diff |= x ^ y;
    }
    diff == 0
}

fn auth_proof(secret: &[u8; 32], label: &[u8], parent_challenge: &[u8; 32], helper_challenge: &[u8; 32]) -> [u8; 32] {
    let mut data = Vec::with_capacity(label.len() + 64);
    data.extend_from_slice(label);
    data.extend_from_slice(parent_challenge);
    data.extend_from_slice(helper_challenge);
    hmac_sha256(secret, &data)
}

#[cfg(any(windows, unix, test))]
fn authenticate_as_parent(stream: &mut TcpStream, secret: &[u8; 32]) -> io::Result<()> {
    let parent_challenge = random_bytes();
    stream.write_all(&parent_challenge)?;
    stream.flush()?;
    let mut reply = [0u8; 64];
    stream.read_exact(&mut reply)?;
    let mut helper_challenge = [0u8; 32];
    helper_challenge.copy_from_slice(&reply[..32]);
    let expected = auth_proof(secret, AUTH_LABEL_HELPER, &parent_challenge, &helper_challenge);
    if !secure_eq(&reply[32..], &expected) {
        return Err(io::Error::new(io::ErrorKind::PermissionDenied, "elevated helper authentication failed"));
    }
    let parent_proof = auth_proof(secret, AUTH_LABEL_PARENT, &parent_challenge, &helper_challenge);
    stream.write_all(&parent_proof)?;
    stream.flush()
}

#[cfg(any(windows, unix, test))]
fn authenticate_accepted_stream(mut stream: TcpStream, secret: &[u8; 32]) -> io::Result<TcpStream> {
    // On Windows an accepted socket inherits the listener's non-blocking mode; make it
    // blocking before the challenge-response exchange.
    stream.set_nonblocking(false)?;
    let _ = stream.set_read_timeout(Some(AUTH_TIMEOUT));
    let _ = stream.set_write_timeout(Some(AUTH_TIMEOUT));
    authenticate_as_parent(&mut stream, secret)?;
    Ok(stream)
}

fn authenticate_as_helper(stream: &mut TcpStream, secret: &[u8; 32]) -> io::Result<()> {
    let mut parent_challenge = [0u8; 32];
    stream.read_exact(&mut parent_challenge)?;
    let helper_challenge = random_bytes();
    let helper_proof = auth_proof(secret, AUTH_LABEL_HELPER, &parent_challenge, &helper_challenge);
    let mut reply = [0u8; 64];
    reply[..32].copy_from_slice(&helper_challenge);
    reply[32..].copy_from_slice(&helper_proof);
    stream.write_all(&reply)?;
    stream.flush()?;
    let mut parent_proof = [0u8; 32];
    stream.read_exact(&mut parent_proof)?;
    let expected = auth_proof(secret, AUTH_LABEL_PARENT, &parent_challenge, &helper_challenge);
    if !secure_eq(&parent_proof, &expected) {
        return Err(io::Error::new(io::ErrorKind::PermissionDenied, "IDE authentication failed"));
    }
    Ok(())
}

#[cfg(any(windows, unix, test))]
struct SecretFile {
    _dir: tempfile::TempDir,
    path: std::path::PathBuf,
    secret: [u8; 32],
}

#[cfg(any(windows, unix, test))]
impl SecretFile {
    fn create() -> IdeResult<Self> {
        let dir = tempfile::Builder::new().prefix("openidea-elevated-").tempdir()?;
        let path = dir.path().join("secret");
        let secret = random_bytes();
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&path)?;
        file.write_all(&secret)?;
        file.flush()?;
        Ok(Self { _dir: dir, path, secret })
    }

    fn path(&self) -> &Path {
        &self.path
    }

    fn secret(&self) -> &[u8; 32] {
        &self.secret
    }
}

fn read_secret(path: &Path) -> io::Result<[u8; 32]> {
    let bytes = std::fs::read(path)?;
    let secret = <[u8; 32]>::try_from(bytes)
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "invalid elevation secret"))?;
    // Only once it is known to be a secret: the path comes from the command line.
    let _ = std::fs::remove_file(path);
    Ok(secret)
}

/// The handle a stdin writer uses to send input frames to the elevated process.
#[derive(Clone)]
pub struct ElevatedStdin {
    inner: Arc<ElevatedStdinInner>,
}

struct ElevatedStdinInner {
    writer: Arc<Mutex<TcpStream>>,
    closed: AtomicBool,
}

impl Write for ElevatedStdin {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        let mut w = self.inner.writer.lock().unwrap_or_else(|e| e.into_inner());
        write_frame(&mut *w, FRAME_STDIN, buf)?;
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl ElevatedStdin {
    /// Tells the child its stdin reached end of file.
    pub fn close(&self) {
        if self.inner.closed.swap(true, Ordering::AcqRel) {
            return;
        }
        if let Ok(mut w) = self.inner.writer.lock() {
            let _ = write_frame(&mut *w, FRAME_STDIN, &[]);
        }
    }
}

impl Drop for ElevatedStdinInner {
    fn drop(&mut self) {
        if self.closed.swap(true, Ordering::AcqRel) {
            return;
        }
        if let Ok(mut w) = self.writer.lock() {
            let _ = write_frame(&mut *w, FRAME_STDIN, &[]);
        }
    }
}

/// The handle a writer uses to send a relayed TCP stream to the elevated process.
pub struct ElevatedTcpWriter {
    writer: Arc<Mutex<TcpStream>>,
}

impl Write for ElevatedTcpWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        let mut w = self.writer.lock().unwrap_or_else(|e| e.into_inner());
        write_frame(&mut *w, FRAME_TCP, buf)?;
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl Drop for ElevatedTcpWriter {
    fn drop(&mut self) {
        if let Ok(mut w) = self.writer.lock() {
            let _ = write_frame(&mut *w, FRAME_TCP, &[]);
        }
    }
}

/// Reads one relayed output stream from the elevated process.
pub struct ChannelReader {
    rx: Arc<Mutex<ChannelState>>,
}

struct ChannelState {
    rx: Option<Arc<Mutex<std::sync::mpsc::Receiver<Vec<u8>>>>>,
    pending: VecDeque<u8>,
    eof: bool,
}

impl Read for ChannelReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        let mut state = self.rx.lock().unwrap_or_else(|e| e.into_inner());
        if state.pending.is_empty() && !state.eof {
            let Some(rx) = state.rx.clone() else {
                state.eof = true;
                return Ok(0);
            };
            let data = {
                let guard = rx.lock().unwrap_or_else(|e| e.into_inner());
                guard.recv()
            };
            match data {
                Ok(chunk) if !chunk.is_empty() => state.pending.extend(chunk),
                Ok(_) => {}
                Err(_) => {
                    state.eof = true;
                    return Ok(0);
                }
            }
        }
        if state.pending.is_empty() {
            return Ok(0);
        }
        let n = buf.len().min(state.pending.len());
        for slot in buf.iter_mut().take(n) {
            *slot = state.pending.pop_front().unwrap_or(0);
        }
        Ok(n)
    }
}

/// A process started as an administrator through the helper.
pub struct ElevatedProcess {
    pid: u32,
    writer: Arc<Mutex<TcpStream>>,
    stdout: Arc<Mutex<Option<std::sync::mpsc::Receiver<Vec<u8>>>>>,
    stderr: Arc<Mutex<Option<std::sync::mpsc::Receiver<Vec<u8>>>>>,
    tcp: Arc<Mutex<Option<std::sync::mpsc::Receiver<Vec<u8>>>>>,
    exit: Arc<(Mutex<Option<i32>>, Condvar)>,
}

impl ElevatedProcess {
    /// Launches the helper elevated. `exe` is the application/server executable itself.
    pub fn spawn(exe: &Path, request: LaunchRequest) -> IdeResult<Self> {
        Self::spawn_with_password(exe, request, None)
    }

    /// Launches the helper elevated, optionally using a one-shot sudo password on Unix.
    pub fn spawn_with_password(
        exe: &Path,
        request: LaunchRequest,
        password: Option<&ElevationPassword>,
    ) -> IdeResult<Self> {
        #[cfg(windows)]
        {
            let _ = password;
            spawn_elevated_process(exe, request, None)
        }
        #[cfg(unix)]
        {
            spawn_elevated_process(exe, request, password)
        }
        #[cfg(not(any(windows, unix)))]
        {
            let _ = (exe, request, password);
            Err(IdeError::unavailable("elevated launches are not supported on this platform"))
        }
    }

    pub fn pid(&self) -> u32 {
        self.pid
    }

    pub fn stdin(&self) -> ElevatedStdin {
        ElevatedStdin {
            inner: Arc::new(ElevatedStdinInner { writer: self.writer.clone(), closed: AtomicBool::new(false) }),
        }
    }

    pub fn stdout(&self) -> Option<Box<dyn Read + Send>> {
        let rx = self.stdout.lock().ok()?.take()?;
        Some(Box::new(ChannelReader {
            rx: Arc::new(Mutex::new(ChannelState {
                rx: Some(Arc::new(Mutex::new(rx))),
                pending: VecDeque::new(),
                eof: false,
            })),
        }))
    }

    pub fn stderr(&self) -> Option<Box<dyn Read + Send>> {
        let rx = self.stderr.lock().ok()?.take()?;
        Some(Box::new(ChannelReader {
            rx: Arc::new(Mutex::new(ChannelState {
                rx: Some(Arc::new(Mutex::new(rx))),
                pending: VecDeque::new(),
                eof: false,
            })),
        }))
    }

    /// The relayed TCP stream of a TCP debug adapter, if this helper opened one.
    pub fn tcp_reader(&self) -> Option<Box<dyn Read + Send>> {
        let rx = self.tcp.lock().ok()?.take()?;
        Some(Box::new(ChannelReader {
            rx: Arc::new(Mutex::new(ChannelState {
                rx: Some(Arc::new(Mutex::new(rx))),
                pending: VecDeque::new(),
                eof: false,
            })),
        }))
    }

    pub fn tcp_writer(&self) -> ElevatedTcpWriter {
        ElevatedTcpWriter { writer: self.writer.clone() }
    }

    /// Asks the elevated helper to end the target's whole process tree.
    pub fn kill(&self) {
        if let Ok(mut w) = self.writer.lock() {
            let _ = write_frame(&mut *w, FRAME_CONTROL, b"kill");
        }
    }

    /// Asks the elevated helper to terminate the target's process tree.
    pub fn terminate(&self) {
        if let Ok(mut w) = self.writer.lock() {
            let _ = write_frame(&mut *w, FRAME_CONTROL, b"term");
        }
    }

    /// Blocks until the target exits and returns its exit code.
    pub fn wait_code(&self) -> i32 {
        let (lock, cv) = &*self.exit;
        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        while guard.is_none() {
            guard = cv.wait(guard).unwrap_or_else(|e| e.into_inner());
        }
        guard.unwrap_or(1)
    }

    pub fn try_exit_code(&self) -> Option<i32> {
        let (lock, _) = &*self.exit;
        *lock.lock().unwrap_or_else(|e| e.into_inner())
    }
}

impl Drop for ElevatedProcess {
    fn drop(&mut self) {
        if self.try_exit_code().is_none() {
            self.kill();
        }
    }
}

#[cfg(any(windows, unix))]
fn spawn_elevated_process(
    exe: &Path,
    request: LaunchRequest,
    password: Option<&ElevationPassword>,
) -> IdeResult<ElevatedProcess> {
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0))?;
    let port = listener.local_addr()?.port();
    listener.set_nonblocking(true)?;
    let secret = SecretFile::create()?;
    let mut launcher = launch_helper(exe, port, secret.path(), password)?;
    let (tx, rx) = std::sync::mpsc::channel::<io::Result<TcpStream>>();
    let deadline = std::time::Instant::now() + Duration::from_secs(300);
    // On macOS the helper runs in the launcher's foreground, so any launcher exit means the
    // helper is gone too. Remote sudo runs the same way; only local Linux launchers may exit
    // successfully while the helper keeps going.
    let ignore_launcher_success = cfg!(target_os = "linux") && password.is_none();
    let mut stream = loop {
        let mut launcher_done = false;
        if let Some(child) = launcher.as_mut() {
            match child.try_wait() {
                Ok(Some(status)) => {
                    let mut detail = String::new();
                    if let Some(mut stderr) = child.stderr.take() {
                        let _ = stderr.read_to_string(&mut detail);
                    }
                    if status.success() && ignore_launcher_success {
                        launcher_done = true;
                    } else {
                        return Err(launcher_error(status, detail.trim()));
                    }
                }
                Ok(None) => {}
                Err(e) => return Err(IdeError::unavailable(format!("cannot monitor elevation launcher: {e}"))),
            }
        }
        if launcher_done {
            launcher = None;
        }
        match listener.accept() {
            Ok((stream, _)) => {
                let _ = stream.set_nodelay(true);
                let secret_bytes = *secret.secret();
                let tx = tx.clone();
                std::thread::Builder::new()
                    .name("openidea-elevated-auth".into())
                    .spawn(move || {
                        let result = authenticate_accepted_stream(stream, &secret_bytes);
                        let _ = tx.send(result);
                    })
                    .map_err(|e| IdeError::internal(format!("elevated auth worker: {e}")))?;
            }
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => {}
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e.into()),
        }
        if let Ok(Ok(stream)) = rx.try_recv() {
            break stream;
        }
        if std::time::Instant::now() >= deadline {
            if let Some(child) = launcher.as_mut() {
                let _ = child.kill();
                let _ = child.wait();
            }
            return Err(IdeError::unavailable(
                "elevation helper did not connect (elevation may have been cancelled or timed out)",
            ));
        }
        std::thread::sleep(Duration::from_millis(10));
    };
    drop(listener);
    drop(secret);
    if let Some(mut child) = launcher.take() {
        std::thread::spawn(move || {
            let _ = child.wait();
        });
    }
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(120)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(120)));

    let line = serde_json::to_string(&request).map_err(|e| IdeError::internal(e.to_string()))?;
    stream.write_all(line.as_bytes())?;
    stream.write_all(b"\n")?;
    stream.flush()?;
    let response_line = read_line_bytewise(&mut stream, 64 * 1024)
        .map_err(|e| IdeError::unavailable(format!("elevation helper handshake failed: {e}")))?;
    let response: HelperResponse = serde_json::from_str(&response_line)
        .map_err(|e| IdeError::unavailable(format!("elevation helper handshake failed: {e}")))?;
    if let Some(error) = response.error {
        return Err(IdeError::unavailable(error));
    }
    let pid = response.pid.ok_or_else(|| IdeError::unavailable("elevation helper did not report a process id"))?;
    let _ = stream.set_read_timeout(None);
    let _ = stream.set_write_timeout(None);
    let write_stream = stream.try_clone()?;
    let writer = Arc::new(Mutex::new(write_stream));
    let (out_tx, out_rx) = std::sync::mpsc::channel::<Vec<u8>>();
    let (err_tx, err_rx) = std::sync::mpsc::channel::<Vec<u8>>();
    let (tcp_tx, tcp_rx) = std::sync::mpsc::channel::<Vec<u8>>();
    let exit: Arc<(Mutex<Option<i32>>, Condvar)> = Arc::new((Mutex::new(None), Condvar::new()));

    let exit_thread = exit.clone();
    std::thread::Builder::new()
        .name("openidea-elevated-reader".into())
        .spawn(move || {
            let mut reader = stream;
            let mut tcp_tx = Some(tcp_tx);
            loop {
                match read_frame(&mut reader) {
                    Ok(Some((kind, data))) => match kind {
                        FRAME_STDOUT => {
                            if out_tx.send(data).is_err() {
                                // Keep draining so the control frame (exit) still arrives.
                            }
                        }
                        FRAME_STDERR => {
                            let _ = err_tx.send(data);
                        }
                        FRAME_TCP => {
                            if data.is_empty() {
                                tcp_tx.take();
                            } else if let Some(tx) = &tcp_tx
                                && tx.send(data).is_err()
                            {
                                tcp_tx.take();
                            }
                        }
                        FRAME_CONTROL => {
                            let text = String::from_utf8_lossy(&data);
                            if let Some(code) = text.trim().strip_prefix("exit:") {
                                let code = code.parse::<i32>().unwrap_or(1);
                                let (lock, cv) = &*exit_thread;
                                let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
                                if guard.is_none() {
                                    *guard = Some(code);
                                    cv.notify_all();
                                }
                                break;
                            }
                        }
                        _ => {}
                    },
                    Ok(None) => break,
                    Err(_) => break,
                }
            }
            let (lock, cv) = &*exit_thread;
            let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
            if guard.is_none() {
                *guard = Some(1);
                cv.notify_all();
            }
        })
        .map_err(|e| IdeError::internal(format!("elevated reader: {e}")))?;

    Ok(ElevatedProcess {
        pid,
        writer,
        stdout: Arc::new(Mutex::new(Some(out_rx))),
        stderr: Arc::new(Mutex::new(Some(err_rx))),
        tcp: Arc::new(Mutex::new(Some(tcp_rx))),
        exit,
    })
}

#[cfg(windows)]
fn quote_windows_arg(value: &str) -> String {
    if !value.is_empty() && !value.chars().any(|c| c == ' ' || c == '\t' || c == '"') {
        return value.to_owned();
    }
    let mut out = String::from("\"");
    let mut backslashes = 0usize;
    for ch in value.chars() {
        if ch == '\\' {
            backslashes += 1;
        } else if ch == '"' {
            out.push_str(&"\\".repeat(backslashes * 2 + 1));
            out.push('"');
            backslashes = 0;
        } else {
            if backslashes > 0 {
                out.push_str(&"\\".repeat(backslashes));
                backslashes = 0;
            }
            out.push(ch);
        }
    }
    if backslashes > 0 {
        out.push_str(&"\\".repeat(backslashes * 2));
    }
    out.push('"');
    out
}

#[cfg(any(windows, unix))]
fn launcher_error(status: std::process::ExitStatus, stderr: &str) -> IdeError {
    let lower = stderr.to_ascii_lowercase();
    if lower.contains("sorry, try again")
        || lower.contains("incorrect password")
        || lower.contains("authentication failure")
    {
        return IdeError::new(crate::error::ErrorKind::PermissionDenied, "sudo authentication failed");
    }
    let cancelled = matches!(status.code(), Some(126 | 127))
        || lower.contains("not authorized")
        || lower.contains("dismissed")
        || lower.contains("cancel")
        || lower.contains("-128");
    if cancelled {
        return IdeError::new(crate::error::ErrorKind::PermissionDenied, "elevation was cancelled");
    }
    if stderr.is_empty() {
        IdeError::unavailable(format!("elevation helper exited before connecting ({status})"))
    } else {
        IdeError::unavailable(format!("elevation helper exited before connecting ({status}): {stderr}"))
    }
}

#[cfg(any(windows, unix))]
fn launch_helper(
    exe: &Path,
    port: u16,
    secret_path: &Path,
    password: Option<&ElevationPassword>,
) -> IdeResult<Option<std::process::Child>> {
    #[cfg(windows)]
    {
        let _ = password;
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::UI::Shell::{
            SEE_MASK_FLAG_NO_UI, SEE_MASK_NOASYNC, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW, ShellExecuteExW,
        };
        use windows_sys::Win32::UI::WindowsAndMessaging::SW_HIDE;

        fn wide(s: &std::ffi::OsStr) -> Vec<u16> {
            s.encode_wide().chain(std::iter::once(0)).collect()
        }
        let verb = wide(std::ffi::OsStr::new("runas"));
        let file = wide(exe.as_os_str());
        let secret_path = secret_path.to_string_lossy();
        let parameters = format!("{HELPER_FLAG} {port} {}", quote_windows_arg(&secret_path));
        let params = wide(std::ffi::OsStr::new(&parameters));
        let mut info: SHELLEXECUTEINFOW = unsafe { std::mem::zeroed() };
        info.cbSize = std::mem::size_of::<SHELLEXECUTEINFOW>() as u32;
        info.fMask = SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI;
        info.lpVerb = verb.as_ptr();
        info.lpFile = file.as_ptr();
        info.lpParameters = params.as_ptr();
        info.nShow = SW_HIDE;
        let ok = unsafe { ShellExecuteExW(&mut info) };
        if ok == 0 {
            let err = io::Error::last_os_error();
            // ERROR_CANCELLED (1223): the user declined the UAC prompt.
            if err.raw_os_error() == Some(1223) {
                return Err(IdeError::new(crate::error::ErrorKind::PermissionDenied, "elevation was cancelled"));
            }
            return Err(IdeError::unavailable(format!("could not start elevated helper: {err}")));
        }
        if !info.hProcess.is_null() {
            unsafe { CloseHandle(info.hProcess) };
        }
        Ok(None)
    }
    #[cfg(unix)]
    {
        if let Some(password) = password {
            let port = port.to_string();
            let mut command = Command::new("sudo");
            command
                .args(["-S", "-p", "", "--"])
                .arg(exe)
                .arg(HELPER_FLAG)
                .arg(&port)
                .arg(secret_path)
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .stderr(Stdio::piped());
            let mut child = command
                .spawn()
                .map_err(|e| IdeError::unavailable(format!("could not start sudo for elevation: {e}")))?;
            if let Some(mut stdin) = child.stdin.take() {
                let written = stdin.write_all(password.as_str().as_bytes()).and_then(|_| stdin.write_all(b"\n"));
                if let Err(e) = written {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(IdeError::unavailable(format!("could not send the sudo password: {e}")));
                }
            }
            Ok(Some(child))
        } else {
            #[cfg(target_os = "linux")]
            {
                let systemd_user = Command::new("systemd-run")
                    .args(["--user", "--version"])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status()
                    .is_ok_and(|status| status.success());
                let mut command = if systemd_user {
                    // Launch through the user systemd manager so polkit can reach the
                    // graphical session's authentication agent.
                    let mut command = Command::new("systemd-run");
                    command.args(["--user", "--wait", "--pipe", "--collect", "--quiet", "pkexec"]);
                    command
                } else {
                    Command::new("pkexec")
                };
                let port = port.to_string();
                command
                    .arg("--disable-internal-agent")
                    .arg(exe)
                    .arg(HELPER_FLAG)
                    .arg(&port)
                    .arg(secret_path)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::piped());
                let child = command
                    .spawn()
                    .map_err(|e| IdeError::unavailable(format!("could not start pkexec for elevation: {e}")))?;
                Ok(Some(child))
            }
            #[cfg(target_os = "macos")]
            {
                fn shell_quote(s: &str) -> String {
                    format!("'{}'", s.replace('\'', "'\\''"))
                }
                let exe = exe.to_string_lossy();
                let secret_path = secret_path.to_string_lossy();
                let command =
                    format!("{} {HELPER_FLAG} {port} {} >/dev/null 2>&1", shell_quote(&exe), shell_quote(&secret_path));
                let script = format!(
                    "do shell script \"{}\" with administrator privileges",
                    command.replace('\\', "\\\\").replace('"', "\\\"")
                );
                let mut command = Command::new("/usr/bin/osascript");
                command.args(["-e", &script]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped());
                let child = command
                    .spawn()
                    .map_err(|e| IdeError::unavailable(format!("could not start osascript for elevation: {e}")))?;
                Ok(Some(child))
            }
            #[cfg(not(any(target_os = "linux", target_os = "macos")))]
            {
                let _ = (exe, port, secret_path);
                Err(IdeError::unavailable("elevated launches are not supported on this platform"))
            }
        }
    }
}

/// Entry point of the elevated helper. Returns `None` when the process was not
/// started as one, so the caller continues with normal startup.
pub fn run_helper() -> Option<i32> {
    let mut args = std::env::args().skip(1);
    if args.next()?.as_str() != HELPER_FLAG {
        return None;
    }
    let port: u16 = args.next()?.parse().ok()?;
    let secret_path = std::path::PathBuf::from(args.next()?);
    Some(helper_main(port, &secret_path))
}

fn helper_main(port: u16, secret_path: &Path) -> i32 {
    let secret = match read_secret(secret_path) {
        Ok(secret) => secret,
        Err(_) => return 1,
    };
    let mut stream = match connect_helper(port) {
        Some(stream) => stream,
        None => return 1,
    };
    let _ = stream.set_read_timeout(Some(AUTH_TIMEOUT));
    let _ = stream.set_write_timeout(Some(AUTH_TIMEOUT));
    if authenticate_as_helper(&mut stream, &secret).is_err() {
        return 1;
    }
    let _ = stream.set_read_timeout(Some(Duration::from_secs(120)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(120)));
    let request_line = match read_line_bytewise(&mut stream, 32 * 1024 * 1024) {
        Ok(line) => line,
        Err(_) => return 1,
    };
    let request: LaunchRequest = match serde_json::from_str(&request_line) {
        Ok(request) => request,
        Err(e) => {
            let _ =
                send_response(&mut stream, &HelperResponse { pid: None, error: Some(format!("invalid request: {e}")) });
            return 1;
        }
    };
    helper_execute(stream, request)
}

fn helper_execute(mut stream: TcpStream, request: LaunchRequest) -> i32 {
    let _ = stream.set_read_timeout(None);
    let _ = stream.set_write_timeout(None);
    let mut cmd = Command::new(&request.program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        if request.raw_args {
            for arg in &request.args {
                cmd.raw_arg(arg);
            }
        } else {
            cmd.args(&request.args);
        }
        cmd.creation_flags(crate::process::CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    cmd.args(&request.args);
    if let Some(cwd) = &request.cwd {
        cmd.current_dir(cwd);
    }
    if request.clear_env {
        cmd.env_clear();
    }
    cmd.envs(request.env.iter().map(|(k, v)| (k, v)));
    match &request.stdin_file {
        Some(file) => match std::fs::File::open(file) {
            Ok(f) => {
                cmd.stdin(Stdio::from(f));
            }
            Err(e) => {
                let _ = send_response(
                    &mut stream,
                    &HelperResponse { pid: None, error: Some(format!("cannot redirect input from {file}: {e}")) },
                );
                return 1;
            }
        },
        None => {
            cmd.stdin(Stdio::piped());
        }
    }
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let mut child = match cmd.spawn() {
        Ok(child) => child,
        Err(e) => {
            let _ = send_response(
                &mut stream,
                &HelperResponse { pid: None, error: Some(format!("failed to start `{}`: {e}", request.program)) },
            );
            return 1;
        }
    };
    let pid = child.id();
    let mut tcp_stream = None;
    if let Some(target_port) = request.tcp_target {
        let deadline = std::time::Instant::now() + Duration::from_secs(30);
        loop {
            match TcpStream::connect(("127.0.0.1", target_port)) {
                Ok(stream) => {
                    let _ = stream.set_nodelay(true);
                    tcp_stream = Some(stream);
                    break;
                }
                Err(e) => {
                    if let Ok(Some(status)) = child.try_wait() {
                        let _ = send_response(
                            &mut stream,
                            &HelperResponse {
                                pid: None,
                                error: Some(format!("debug adapter exited before accepting connections ({status})")),
                            },
                        );
                        return 1;
                    }
                    if std::time::Instant::now() >= deadline {
                        let _ = send_response(
                            &mut stream,
                            &HelperResponse {
                                pid: None,
                                error: Some(format!(
                                    "could not connect to debug adapter at 127.0.0.1:{target_port}: {e}"
                                )),
                            },
                        );
                        kill_child_tree(pid);
                        let _ = child.wait();
                        return 1;
                    }
                    std::thread::sleep(Duration::from_millis(50));
                }
            }
        }
    }
    if send_response(&mut stream, &HelperResponse { pid: Some(pid), error: None }).is_err() {
        kill_child_tree(pid);
        let _ = child.wait();
        return 1;
    }
    let write_stream = match stream.try_clone() {
        Ok(stream) => Arc::new(Mutex::new(stream)),
        Err(_) => {
            kill_child_tree(pid);
            let _ = child.wait();
            return 1;
        }
    };
    let stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let (done_tx, done_rx) = std::sync::mpsc::channel::<()>();
    if let Some(stdout) = stdout {
        spawn_pipe_reader(stdout, FRAME_STDOUT, write_stream.clone(), done_tx.clone());
    } else {
        let _ = done_tx.send(());
    }
    if let Some(stderr) = stderr {
        spawn_pipe_reader(stderr, FRAME_STDERR, write_stream.clone(), done_tx.clone());
    } else {
        let _ = done_tx.send(());
    }
    drop(done_tx);
    let tcp_writer = tcp_stream.map(|stream| Arc::new(Mutex::new(Some(stream))));
    let mut tcp_read = None;
    if let Some(writer) = &tcp_writer
        && let Ok(guard) = writer.lock()
    {
        tcp_read = guard.as_ref().and_then(|stream| stream.try_clone().ok());
    }
    if let Some(mut tcp_read) = tcp_read {
        let frames = write_stream.clone();
        std::thread::spawn(move || {
            let mut buf = [0u8; 16 * 1024];
            loop {
                match tcp_read.read(&mut buf) {
                    Ok(0) => {
                        if let Ok(mut w) = frames.lock() {
                            let _ = write_frame(&mut *w, FRAME_TCP, &[]);
                        }
                        break;
                    }
                    Ok(n) => {
                        let sent = match frames.lock() {
                            Ok(mut w) => write_frame(&mut *w, FRAME_TCP, &buf[..n]).is_ok(),
                            Err(_) => false,
                        };
                        if !sent {
                            break;
                        }
                    }
                    Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                    Err(_) => {
                        if let Ok(mut w) = frames.lock() {
                            let _ = write_frame(&mut *w, FRAME_TCP, &[]);
                        }
                        break;
                    }
                }
            }
        });
    }
    let child_done = Arc::new(AtomicBool::new(false));
    let child_done_reader = child_done.clone();
    let mut read_stream = stream;
    let command_writer = write_stream.clone();
    let reader = std::thread::Builder::new().name("openidea-elevated-helper-reader".into()).spawn(move || {
        let mut stdin = stdin;
        loop {
            match read_frame(&mut read_stream) {
                Ok(Some((FRAME_STDIN, data))) => {
                    if data.is_empty() {
                        stdin.take();
                    } else if let Some(pipe) = stdin.as_mut()
                        && pipe.write_all(&data).is_err()
                    {
                        stdin.take();
                    }
                }
                Ok(Some((FRAME_TCP, data))) => {
                    if let Some(writer) = &tcp_writer
                        && let Ok(mut guard) = writer.lock()
                    {
                        if data.is_empty() {
                            guard.take();
                        } else {
                            let failed = match guard.as_mut() {
                                Some(pipe) => pipe.write_all(&data).is_err(),
                                None => false,
                            };
                            if failed {
                                guard.take();
                            }
                        }
                    }
                }
                Ok(Some((FRAME_CONTROL, data))) if data == b"kill" => signal_child_tree(pid, true),
                Ok(Some((FRAME_CONTROL, data))) if data == b"term" => signal_child_tree(pid, false),
                Ok(Some(_)) => {}
                Ok(None) | Err(_) => {
                    if !child_done_reader.load(Ordering::Acquire) {
                        kill_child_tree(pid);
                    }
                    break;
                }
            }
        }
        let _ = command_writer;
    });
    if reader.is_err() {
        kill_child_tree(pid);
        let _ = child.wait();
        return 1;
    }
    let code = child.wait().map_or(1, |status| status.code().unwrap_or(1));
    child_done.store(true, Ordering::Release);
    // Give the pipe readers a moment to flush output before the exit control frame, so
    // everything the process wrote arrives before the parent reports its exit.
    for _ in 0..2 {
        if done_rx.recv_timeout(Duration::from_millis(500)).is_err() {
            break;
        }
    }
    if let Ok(mut w) = write_stream.lock() {
        let _ = write_frame(&mut *w, FRAME_CONTROL, format!("exit:{code}").as_bytes());
    }
    0
}

fn connect_helper(port: u16) -> Option<TcpStream> {
    for _ in 0..40 {
        match TcpStream::connect(("127.0.0.1", port)) {
            Ok(stream) => {
                let _ = stream.set_nodelay(true);
                return Some(stream);
            }
            Err(_) => {
                std::thread::sleep(Duration::from_millis(50));
            }
        }
    }
    None
}

fn send_response(stream: &mut TcpStream, response: &HelperResponse) -> io::Result<()> {
    let line = serde_json::to_string(response).map_err(|e| io::Error::other(e.to_string()))?;
    stream.write_all(line.as_bytes())?;
    stream.write_all(b"\n")?;
    stream.flush()
}

fn spawn_pipe_reader<R: Read + Send + 'static>(
    mut reader: R,
    kind: u8,
    writer: Arc<Mutex<TcpStream>>,
    done: std::sync::mpsc::Sender<()>,
) {
    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    let ok = match writer.lock() {
                        Ok(mut w) => write_frame(&mut *w, kind, &buf[..n]).is_ok(),
                        Err(_) => false,
                    };
                    if !ok {
                        break;
                    }
                }
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
        let _ = done.send(());
    });
}

fn kill_child_tree(pid: u32) {
    signal_child_tree(pid, true);
}

fn signal_child_tree(pid: u32, force: bool) {
    #[cfg(windows)]
    {
        let _ = force;
        use std::os::windows::process::CommandExt;
        let _ = Command::new("taskkill")
            .args(["/T", "/F", "/PID", &pid.to_string()])
            .creation_flags(crate::process::CREATE_NO_WINDOW)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    #[cfg(unix)]
    unsafe {
        let sig = if force { libc::SIGKILL } else { libc::SIGTERM };
        libc::kill(-(pid as libc::pid_t), sig);
        libc::kill(pid as libc::pid_t, sig);
    }
    #[cfg(not(any(unix, windows)))]
    let _ = (pid, force);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::{TcpListener, TcpStream};
    use std::time::{Duration, Instant};

    fn loopback_pair() -> (TcpStream, TcpStream) {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let connector = std::thread::spawn(move || TcpStream::connect(("127.0.0.1", port)).unwrap());
        let (server, _) = listener.accept().unwrap();
        let client = connector.join().unwrap();
        for stream in [&server, &client] {
            let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
            let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));
        }
        (server, client)
    }

    fn read_response(stream: &mut TcpStream) -> HelperResponse {
        let line = read_line_bytewise(stream, 64 * 1024).unwrap();
        serde_json::from_str(&line).unwrap()
    }

    #[test]
    fn authenticates_with_shared_secret() {
        let secret = random_bytes();
        let (mut parent, mut helper) = loopback_pair();
        let thread = std::thread::spawn(move || authenticate_as_helper(&mut helper, &secret));
        authenticate_as_parent(&mut parent, &secret).unwrap();
        thread.join().unwrap().unwrap();
    }

    #[test]
    fn rejects_wrong_secret() {
        let parent_secret = random_bytes();
        let helper_secret = random_bytes();
        let (mut parent, mut helper) = loopback_pair();
        let thread = std::thread::spawn(move || authenticate_as_helper(&mut helper, &helper_secret));
        assert!(authenticate_as_parent(&mut parent, &parent_secret).is_err());
        drop(parent);
        assert!(thread.join().unwrap().is_err());
    }

    #[test]
    fn parent_rejects_unexpected_helper() {
        let parent_secret = random_bytes();
        let helper_secret = random_bytes();
        let (mut parent, mut helper) = loopback_pair();
        let thread = std::thread::spawn(move || authenticate_as_helper(&mut helper, &helper_secret));
        assert!(authenticate_as_parent(&mut parent, &parent_secret).is_err());
        drop(parent);
        assert!(thread.join().unwrap().is_err());
    }

    #[test]
    fn helper_rejects_unexpected_ide() {
        let secret = random_bytes();
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let helper = std::thread::spawn(move || {
            let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
            let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
            let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));
            authenticate_as_helper(&mut stream, &secret)
        });
        let (mut fake_parent, _) = listener.accept().unwrap();
        let _ = fake_parent.set_read_timeout(Some(Duration::from_secs(5)));
        let _ = fake_parent.set_write_timeout(Some(Duration::from_secs(5)));
        fake_parent.write_all(&random_bytes()).unwrap();
        fake_parent.flush().unwrap();
        let mut reply = [0u8; 64];
        fake_parent.read_exact(&mut reply).unwrap();
        fake_parent.write_all(&[0u8; 32]).unwrap();
        fake_parent.flush().unwrap();
        assert!(helper.join().unwrap().is_err());
    }

    #[test]
    fn authenticates_from_nonblocking_listener() {
        let secret = random_bytes();
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        let helper = std::thread::spawn(move || {
            let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
            let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
            let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));
            authenticate_as_helper(&mut stream, &secret)
        });
        let deadline = Instant::now() + Duration::from_secs(5);
        let stream = loop {
            match listener.accept() {
                Ok((stream, _)) => break stream,
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                    assert!(Instant::now() < deadline, "helper did not connect");
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(e) => panic!("accept failed: {e}"),
            }
        };
        authenticate_accepted_stream(stream, &secret).unwrap();
        helper.join().unwrap().unwrap();
    }

    #[test]
    fn secret_file_is_private_and_removed_when_read() {
        let secret = SecretFile::create().unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(secret.path()).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
        let read = read_secret(secret.path()).unwrap();
        assert_eq!(read, *secret.secret());
        assert!(!secret.path().exists());
    }

    fn output_request() -> LaunchRequest {
        #[cfg(windows)]
        {
            LaunchRequest {
                program: "cmd".into(),
                args: vec!["/C".into(), "echo hello&echo world&exit 7".into()],
                cwd: None,
                env: Vec::new(),
                clear_env: false,
                raw_args: true,
                stdin_file: None,
                tcp_target: None,
            }
        }
        #[cfg(not(windows))]
        {
            LaunchRequest {
                program: "sh".into(),
                args: vec!["-c".into(), "printf 'hello\\nworld\\n'; exit 7".into()],
                cwd: None,
                env: Vec::new(),
                clear_env: false,
                raw_args: false,
                stdin_file: None,
                tcp_target: None,
            }
        }
    }

    fn stdin_request() -> LaunchRequest {
        #[cfg(windows)]
        {
            LaunchRequest {
                program: "cmd".into(),
                args: vec!["/C".into(), "findstr .*".into()],
                cwd: None,
                env: Vec::new(),
                clear_env: false,
                raw_args: true,
                stdin_file: None,
                tcp_target: None,
            }
        }
        #[cfg(not(windows))]
        {
            LaunchRequest {
                program: "sh".into(),
                args: vec!["-c".into(), "cat".into()],
                cwd: None,
                env: Vec::new(),
                clear_env: false,
                raw_args: false,
                stdin_file: None,
                tcp_target: None,
            }
        }
    }

    fn long_running_request() -> LaunchRequest {
        #[cfg(windows)]
        {
            LaunchRequest {
                program: "cmd".into(),
                args: vec!["/C".into(), "ping -n 31 127.0.0.1 > NUL".into()],
                cwd: None,
                env: Vec::new(),
                clear_env: false,
                raw_args: true,
                stdin_file: None,
                tcp_target: None,
            }
        }
        #[cfg(not(windows))]
        {
            LaunchRequest {
                program: "sh".into(),
                args: vec!["-c".into(), "sleep 30".into()],
                cwd: None,
                env: Vec::new(),
                clear_env: false,
                raw_args: false,
                stdin_file: None,
                tcp_target: None,
            }
        }
    }

    fn spawn_helper(listener: TcpListener, request: LaunchRequest) -> std::thread::JoinHandle<i32> {
        std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            helper_execute(stream, request)
        })
    }

    fn drain_until_exit(parent: &mut TcpStream) -> (Vec<u8>, Vec<u8>, i32) {
        let mut stdout = Vec::new();
        let mut stderr = Vec::new();
        loop {
            match read_frame(parent).unwrap() {
                Some((FRAME_STDOUT, data)) => stdout.extend(data),
                Some((FRAME_STDERR, data)) => stderr.extend(data),
                Some((FRAME_CONTROL, data)) => {
                    let text = String::from_utf8_lossy(&data);
                    if let Some(code) = text.trim().strip_prefix("exit:") {
                        return (stdout, stderr, code.parse::<i32>().unwrap_or(1));
                    }
                }
                Some(_) => {}
                None => return (stdout, stderr, 1),
            }
        }
    }

    #[test]
    fn relays_output_and_exit_code_in_order() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let helper = spawn_helper(listener, output_request());
        let mut parent = TcpStream::connect(("127.0.0.1", port)).unwrap();
        parent.set_read_timeout(Some(Duration::from_secs(15))).unwrap();
        let response = read_response(&mut parent);
        assert!(response.error.is_none(), "{:?}", response.error);
        let (stdout, _stderr, code) = drain_until_exit(&mut parent);
        let text = String::from_utf8_lossy(&stdout).replace("\r\n", "\n");
        assert_eq!(text, "hello\nworld\n");
        assert_eq!(code, 7);
        assert_eq!(helper.join().unwrap(), 0);
    }

    #[test]
    fn relays_stdin_and_end_of_input() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let helper = spawn_helper(listener, stdin_request());
        let mut parent = TcpStream::connect(("127.0.0.1", port)).unwrap();
        parent.set_read_timeout(Some(Duration::from_secs(15))).unwrap();
        let response = read_response(&mut parent);
        assert!(response.error.is_none(), "{:?}", response.error);
        write_frame(&mut parent, FRAME_STDIN, b"hello\n").unwrap();
        write_frame(&mut parent, FRAME_STDIN, b"").unwrap();
        let (stdout, _stderr, code) = drain_until_exit(&mut parent);
        let text = String::from_utf8_lossy(&stdout).replace("\r\n", "\n");
        assert!(text.contains("hello"), "{text:?}");
        assert_eq!(code, 0);
        assert_eq!(helper.join().unwrap(), 0);
    }

    #[test]
    fn relays_tcp_stream_through_helper() {
        let target = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let target_port = target.local_addr().unwrap().port();
        let echo = std::thread::spawn(move || {
            let (mut stream, _) = target.accept().unwrap();
            let mut buf = [0u8; 4];
            stream.read_exact(&mut buf).unwrap();
            stream.write_all(&buf).unwrap();
            stream.flush().unwrap();
        });
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let helper = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut request = long_running_request();
            request.tcp_target = Some(target_port);
            helper_execute(stream, request)
        });
        let mut parent = TcpStream::connect(("127.0.0.1", port)).unwrap();
        parent.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
        let response = read_response(&mut parent);
        assert!(response.error.is_none(), "{:?}", response.error);
        write_frame(&mut parent, FRAME_TCP, b"ping").unwrap();
        loop {
            match read_frame(&mut parent).unwrap() {
                Some((FRAME_TCP, data)) => {
                    assert_eq!(data, b"ping");
                    break;
                }
                Some((FRAME_CONTROL, _)) => panic!("helper exited before the TCP relay replied"),
                Some(_) => {}
                None => panic!("helper closed before the TCP relay replied"),
            }
        }
        drop(parent);
        echo.join().unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let _ = tx.send(helper.join().unwrap());
        });
        let code = rx.recv_timeout(Duration::from_secs(10)).expect("helper did not exit");
        assert_eq!(code, 0);
    }

    #[test]
    fn closing_connection_ends_child_tree() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let helper = spawn_helper(listener, long_running_request());
        let mut parent = TcpStream::connect(("127.0.0.1", port)).unwrap();
        parent.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
        let response = read_response(&mut parent);
        assert!(response.error.is_none(), "{:?}", response.error);
        assert!(response.pid.is_some());
        let started = Instant::now();
        drop(parent);
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let _ = tx.send(helper.join().unwrap());
        });
        let code = rx.recv_timeout(Duration::from_secs(10)).expect("helper did not exit after the IDE disconnected");
        assert_eq!(code, 0);
        assert!(started.elapsed() < Duration::from_secs(8), "child tree was not terminated promptly");
    }
}
