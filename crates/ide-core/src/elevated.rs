//! Elevated-privilege launches ("Run with elevated privileges").
//!
//! The application's own executable doubles as the elevated helper: started with
//! [`HELPER_FLAG`], it connects back to the parent over loopback TCP, receives the
//! launch request, starts the target process and relays stdin/stdout/stderr and the
//! exit status over the same authenticated connection. On Windows the helper is
//! started through `ShellExecuteExW` with the `runas` verb (UAC); on Linux through
//! `pkexec`; on macOS through `osascript ... with administrator privileges`.

use crate::{IdeError, IdeResult};
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::io::{self, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub const HELPER_FLAG: &str = "--openidea-elevated-helper";

const FRAME_STDIN: u8 = 0;
const FRAME_STDOUT: u8 = 1;
const FRAME_STDERR: u8 = 2;
const FRAME_CONTROL: u8 = 3;
const MAX_FRAME: usize = 16 * 1024 * 1024;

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
}

#[derive(Serialize, Deserialize)]
struct Hello {
    token: String,
}

#[derive(Serialize, Deserialize)]
struct HelperResponse {
    #[serde(default)]
    pid: Option<u32>,
    #[serde(default)]
    error: Option<String>,
}

fn write_frame(w: &mut TcpStream, kind: u8, data: &[u8]) -> io::Result<()> {
    let mut header = [0u8; 5];
    header[0] = kind;
    header[1..].copy_from_slice(&(data.len() as u32).to_be_bytes());
    w.write_all(&header)?;
    w.write_all(data)?;
    w.flush()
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

fn random_token() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(1);
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_nanos());
    let pid = std::process::id() as u128;
    let c = COUNTER.fetch_add(1, Ordering::Relaxed) as u128;
    let mut state = nanos ^ (pid << 64) ^ (c << 96) ^ 0x9e3779b97f4a7c15u128;
    let mut out = String::with_capacity(32);
    for _ in 0..4 {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        out.push_str(&format!("{:08x}", (state as u32) ^ ((state >> 32) as u32)));
    }
    out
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
        write_frame(&mut w, FRAME_STDIN, buf)?;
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
            let _ = write_frame(&mut w, FRAME_STDIN, &[]);
        }
    }
}

impl Drop for ElevatedStdinInner {
    fn drop(&mut self) {
        if self.closed.swap(true, Ordering::AcqRel) {
            return;
        }
        if let Ok(mut w) = self.writer.lock() {
            let _ = write_frame(&mut w, FRAME_STDIN, &[]);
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
    exit: Arc<(Mutex<Option<i32>>, Condvar)>,
}

impl ElevatedProcess {
    /// Launches the helper elevated. `exe` is the application/server executable itself.
    pub fn spawn(exe: &Path, request: LaunchRequest) -> IdeResult<Self> {
        let listener = TcpListener::bind(("127.0.0.1", 0))?;
        let port = listener.local_addr()?.port();
        let token = random_token();
        listener.set_nonblocking(true)?;
        launch_helper(exe, port, &token)?;
        let deadline = Instant::now() + Duration::from_secs(300);
        let mut stream = loop {
            match listener.accept() {
                Ok((stream, _)) => {
                    let _ = stream.set_nonblocking(false);
                    let _ = stream.set_nodelay(true);
                    let mut probe = match stream.try_clone() {
                        Ok(s) => s,
                        Err(_) => continue,
                    };
                    let _ = probe.set_read_timeout(Some(Duration::from_secs(10)));
                    let hello = match read_line_bytewise(&mut probe, 4096) {
                        Ok(line) => line,
                        Err(_) => continue,
                    };
                    match serde_json::from_str::<Hello>(&hello) {
                        Ok(h) if h.token == token => break stream,
                        _ => continue,
                    }
                }
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                    if Instant::now() >= deadline {
                        return Err(IdeError::unavailable(
                            "elevation helper did not connect (elevation may have been cancelled or timed out)",
                        ));
                    }
                    std::thread::sleep(Duration::from_millis(20));
                }
                Err(e) => return Err(IdeError::from(e)),
            }
        };
        let _ = listener.set_nonblocking(false);
        let _ = stream.set_read_timeout(Some(Duration::from_secs(120)));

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
        let write_stream = stream.try_clone()?;
        let writer = Arc::new(Mutex::new(write_stream));
        let (out_tx, out_rx) = std::sync::mpsc::channel::<Vec<u8>>();
        let (err_tx, err_rx) = std::sync::mpsc::channel::<Vec<u8>>();
        let exit: Arc<(Mutex<Option<i32>>, Condvar)> = Arc::new((Mutex::new(None), Condvar::new()));

        let exit_thread = exit.clone();
        std::thread::Builder::new()
            .name("openidea-elevated-reader".into())
            .spawn(move || {
                let mut reader = stream;
                loop {
                    match read_frame(&mut reader) {
                        Ok(Some((kind, data))) => match kind {
                            FRAME_STDOUT => {
                                if out_tx.send(data).is_err() {
                                    // Keep draining so the control frame (exit) still arrives.
                                }
                            }
                            FRAME_STDERR => if err_tx.send(data).is_err() {},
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

        Ok(Self {
            pid,
            writer,
            stdout: Arc::new(Mutex::new(Some(out_rx))),
            stderr: Arc::new(Mutex::new(Some(err_rx))),
            exit,
        })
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

    /// Asks the elevated helper to end the target's whole process tree.
    pub fn kill(&self) {
        if let Ok(mut w) = self.writer.lock() {
            let _ = write_frame(&mut w, FRAME_CONTROL, b"kill");
        }
    }

    /// Asks the elevated helper to terminate the target's process tree (SIGTERM on Unix;
    /// Windows has no console signal, so the tree is killed there).
    pub fn terminate(&self) {
        if let Ok(mut w) = self.writer.lock() {
            let _ = write_frame(&mut w, FRAME_CONTROL, b"term");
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

/// Starts the elevated helper process that runs `exe` as administrator.
fn launch_helper(exe: &Path, port: u16, token: &str) -> IdeResult<()> {
    #[cfg(windows)]
    {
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
        let params = wide(std::ffi::OsStr::new(&format!("{HELPER_FLAG} {port} {token}")));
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
        Ok(())
    }
    #[cfg(target_os = "linux")]
    {
        let port = port.to_string();
        let child = Command::new("pkexec")
            .arg(exe)
            .args([HELPER_FLAG, &port, token])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| IdeError::unavailable(format!("could not start pkexec for elevation: {e}")))?;
        // Reap the launcher in the background; the helper itself talks to us directly.
        std::thread::spawn(move || {
            let mut child = child;
            let _ = child.wait();
        });
        Ok(())
    }
    #[cfg(target_os = "macos")]
    {
        fn shell_quote(s: &str) -> String {
            format!("'{}'", s.replace('\'', "'\\''"))
        }
        let exe = exe.to_string_lossy();
        let command = format!("{} {HELPER_FLAG} {port} {} >/dev/null 2>&1 &", shell_quote(&exe), shell_quote(token));
        let script = format!(
            "do shell script \"{}\" with administrator privileges",
            command.replace('\\', "\\\\").replace('"', "\\\"")
        );
        let mut child = Command::new("osascript")
            .args(["-e", &script])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| IdeError::unavailable(format!("could not start osascript for elevation: {e}")))?;
        std::thread::spawn(move || {
            let _ = child.wait();
        });
        Ok(())
    }
    #[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
    {
        let _ = (exe, port, token);
        Err(IdeError::unavailable("elevated launches are not supported on this platform"))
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
    let token = args.next().unwrap_or_default();
    Some(helper_main(port, &token))
}

fn helper_main(port: u16, token: &str) -> i32 {
    let mut stream = match connect_helper(port) {
        Some(s) => s,
        None => return 1,
    };
    let hello = serde_json::to_string(&Hello { token: token.to_owned() }).unwrap_or_default();
    if stream.write_all(hello.as_bytes()).is_err() || stream.write_all(b"\n").is_err() {
        return 1;
    }
    let _ = stream.flush();
    let request_line = match read_line_bytewise(&mut stream, 32 * 1024 * 1024) {
        Ok(line) => line,
        Err(_) => return 1,
    };
    let request: LaunchRequest = match serde_json::from_str(&request_line) {
        Ok(r) => r,
        Err(e) => {
            let _ =
                send_response(&mut stream, &HelperResponse { pid: None, error: Some(format!("invalid request: {e}")) });
            return 1;
        }
    };
    let mut cmd = Command::new(&request.program);
    #[cfg(windows)]
    if request.raw_args {
        use std::os::windows::process::CommandExt;
        for arg in &request.args {
            cmd.raw_arg(arg);
        }
    } else {
        cmd.args(&request.args);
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
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(crate::process::CREATE_NO_WINDOW);
    }
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            let _ = send_response(
                &mut stream,
                &HelperResponse { pid: None, error: Some(format!("failed to start `{}`: {e}", request.program)) },
            );
            return 1;
        }
    };
    let pid = child.id();
    if send_response(&mut stream, &HelperResponse { pid: Some(pid), error: None }).is_err() {
        kill_child_tree(pid);
        let _ = child.wait();
        return 1;
    }
    let write_stream = match stream.try_clone() {
        Ok(s) => Arc::new(Mutex::new(s)),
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
    if let Some(out) = stdout {
        spawn_pipe_reader(out, FRAME_STDOUT, write_stream.clone(), done_tx.clone());
    } else {
        let _ = done_tx.send(());
    }
    if let Some(err) = stderr {
        spawn_pipe_reader(err, FRAME_STDERR, write_stream.clone(), done_tx.clone());
    } else {
        let _ = done_tx.send(());
    }
    let mut read_stream = stream;
    let command_writer = write_stream.clone();
    std::thread::spawn(move || {
        let mut stdin = stdin;
        loop {
            match read_frame(&mut read_stream) {
                Ok(Some((FRAME_STDIN, data))) => {
                    if data.is_empty() {
                        stdin.take();
                    } else if let Some(pipe) = stdin.as_mut() {
                        if pipe.write_all(&data).is_err() {
                            stdin.take();
                        }
                    }
                }
                Ok(Some((FRAME_CONTROL, data))) if data == b"kill" => signal_child_tree(pid, true),
                Ok(Some((FRAME_CONTROL, data))) if data == b"term" => signal_child_tree(pid, false),
                Ok(Some(_)) => {}
                Ok(None) | Err(_) => break,
            }
        }
        let _ = command_writer;
    });
    let code = child.wait().map_or(1, |status| status.code().unwrap_or(1));
    // Give the pipe readers a moment to flush output before the exit control frame, so
    // everything the process wrote arrives before the parent reports its exit.
    for _ in 0..2 {
        if done_rx.recv_timeout(Duration::from_millis(500)).is_err() {
            break;
        }
    }
    if let Ok(mut w) = write_stream.lock() {
        let _ = write_frame(&mut w, FRAME_CONTROL, format!("exit:{code}").as_bytes());
    }
    0
}

fn connect_helper(port: u16) -> Option<TcpStream> {
    let mut last_err = None;
    for _ in 0..40 {
        match TcpStream::connect(("127.0.0.1", port)) {
            Ok(stream) => {
                let _ = stream.set_nodelay(true);
                return Some(stream);
            }
            Err(e) => {
                last_err = Some(e);
                std::thread::sleep(Duration::from_millis(50));
            }
        }
    }
    let _ = last_err;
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
                        Ok(mut w) => write_frame(&mut w, kind, &buf[..n]).is_ok(),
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
