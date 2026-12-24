//! The daemon's endpoint on Windows: a loopback port, named by a file in the user's server home.
//!
//! Any local user can connect to the port, so both ends prove that they read the secret in the
//! file before anything else is said; the secret itself is never sent. The daemon keeps the file
//! open and denies writing for as long as it runs: a file that can be opened for writing was left
//! behind by a daemon that is gone, whoever listens on its port now.

use super::{DAEMON_LOG_ENV, HANDSHAKE_TIMEOUT, OUTPUT_TIMEOUT, SHUTDOWN_POLL, STOP};
use crate::rpc;
use std::ffi::OsStr;
use std::fs::{File, OpenOptions};
use std::io::{self, Read, Write};
use std::net::{Ipv4Addr, Shutdown, SocketAddr};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, IntoRawHandle, OwnedHandle};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use windows_sys::Win32::Foundation::{ERROR_ACCESS_DENIED, ERROR_SHARING_VIOLATION, WAIT_OBJECT_0};
use windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ;
use windows_sys::Win32::System::Console::{STD_ERROR_HANDLE, SetStdHandle};
use windows_sys::Win32::System::Threading::{
    CREATE_BREAKAWAY_FROM_JOB, CREATE_NEW_PROCESS_GROUP, CreateProcessW, GetExitCodeProcess, PROCESS_INFORMATION,
    STARTUPINFOW, TerminateProcess, WaitForSingleObject,
};

pub type Stream = std::net::TcpStream;
pub type AsyncStream = tokio::net::TcpStream;

const BIND_TIMEOUT: Duration = Duration::from_secs(2);
type Secret = [u8; 32];

pub(super) fn run_dir(base: &Path, _name: &str) -> io::Result<PathBuf> {
    let dir = base.join("run");
    std::fs::create_dir_all(&dir)?;
    Ok(dir)
}

/// Files in the user's profile are already theirs only.
pub(super) fn private(options: &mut OpenOptions) -> &mut OpenOptions {
    options
}

struct Endpoint {
    port: u16,
    pid: u32,
    secret: Secret,
}

impl Endpoint {
    fn text(&self) -> String {
        format!("{}\n{}\n{}\n", self.port, self.pid, blake3::Hash::from_bytes(self.secret).to_hex())
    }

    fn parse(text: &str) -> Option<Self> {
        let mut lines = text.lines();
        let port = lines.next()?.parse().ok()?;
        let pid = lines.next()?.parse().ok()?;
        let secret = *blake3::Hash::from_hex(lines.next()?).ok()?.as_bytes();
        Some(Self { port, pid, secret })
    }

    /// The endpoint of the daemon that holds `path`; `None` when none does.
    fn of(path: &Path) -> io::Result<Option<Self>> {
        if !held(path)? {
            return Ok(None);
        }
        match std::fs::read_to_string(path) {
            // Incomplete while the daemon is still writing it.
            Ok(text) => Ok(Self::parse(&text)),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e),
        }
    }
}

/// Whether a running daemon keeps `path` open.
fn held(path: &Path) -> io::Result<bool> {
    match OpenOptions::new().write(true).open(path) {
        Ok(_) => Ok(false),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) if e.raw_os_error() == Some(ERROR_SHARING_VIOLATION as i32) => Ok(true),
        Err(e) => Err(e),
    }
}

/// What the `side` that knows `secret` answers to the other side's `nonce`.
fn proof(secret: &Secret, side: &str, nonce: &Secret) -> blake3::Hash {
    let mut hasher = blake3::Hasher::new_keyed(secret);
    hasher.update(side.as_bytes());
    hasher.update(nonce);
    hasher.finalize()
}

fn random() -> io::Result<Secret> {
    let mut bytes = [0; 32];
    getrandom::fill(&mut bytes).map_err(io::Error::other)?;
    Ok(bytes)
}

fn refused() -> io::Error {
    io::Error::new(io::ErrorKind::PermissionDenied, "the other end does not know this user's secret")
}

/// `None` when no daemon holds `path`.
pub(super) fn connect(path: &Path) -> io::Result<Option<Stream>> {
    let Some(endpoint) = Endpoint::of(path)? else { return Ok(None) };
    let mut stream =
        Stream::connect_timeout(&SocketAddr::from((Ipv4Addr::LOCALHOST, endpoint.port)), HANDSHAKE_TIMEOUT)?;
    stream.set_nodelay(true)?;
    stream.set_read_timeout(Some(HANDSHAKE_TIMEOUT))?;
    stream.set_write_timeout(Some(HANDSHAKE_TIMEOUT))?;
    let nonce = random()?;
    stream.write_all(&nonce)?;
    let (mut theirs, mut challenge) = ([0; 32], [0; 32]);
    stream.read_exact(&mut theirs)?;
    stream.read_exact(&mut challenge)?;
    if proof(&endpoint.secret, "daemon", &nonce) != blake3::Hash::from_bytes(theirs) {
        return Err(refused());
    }
    stream.write_all(proof(&endpoint.secret, "client", &challenge).as_bytes())?;
    stream.set_read_timeout(None)?;
    stream.set_write_timeout(None)?;
    Ok(Some(stream))
}

/// Unlike a regular desktop attach, a phone has no authority to replace a listener.
pub(super) fn remove_stale(path: &Path) -> io::Result<()> {
    if held(path)? {
        return Err(io::ErrorKind::AddrInUse.into());
    }
    match std::fs::remove_file(path) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

/// The daemon [`spawn`] started.
pub(super) struct Started(Option<OwnedHandle>);

impl Started {
    /// How the daemon ended, if it did.
    pub(super) fn exited(&mut self) -> Option<String> {
        let process = self.0.as_ref()?.as_raw_handle();
        let mut code = 0;
        // SAFETY: an owned process handle with full access, and one out-parameter.
        let ended =
            unsafe { WaitForSingleObject(process, 0) == WAIT_OBJECT_0 && GetExitCodeProcess(process, &mut code) != 0 };
        ended.then(|| format!("exit code {code:#x}"))
    }

    pub(super) fn kill(&mut self) {
        if let Some(process) = &self.0 {
            // SAFETY: an owned process handle with full access.
            unsafe { TerminateProcess(process.as_raw_handle(), 1) };
        }
    }
}

/// Starts `openidea-server --daemon <socket> <build>` outside the job in which sshd ends
/// everything a connection started.
pub(super) fn spawn(exe: &Path, socket: &Path, build: &str, log: &Path, _: &File) -> io::Result<Started> {
    // SAFETY: Windows synchronizes access to the environment.
    unsafe { std::env::set_var(DAEMON_LOG_ENV, log) };
    // Neither path can contain a quote.
    let command = format!("\"{}\" --daemon \"{}\" {build}", exe.display(), socket.display());
    match create_process(exe, &command, CREATE_BREAKAWAY_FROM_JOB) {
        Err(e) if e.raw_os_error() == Some(ERROR_ACCESS_DENIED as i32) => {}
        started => return started.map(|process| Started(Some(process))),
    }
    // This job lets nothing out: have the system's WMI service start it.
    match create_by_wmi(&command) {
        Ok(()) => Ok(Started(None)),
        Err(e) => {
            eprintln!("the backend will end with this connection: {e}");
            create_process(exe, &command, 0).map(|process| Started(Some(process)))
        }
    }
}

/// `std::process::Command` lets a child inherit every inheritable handle. The daemon must get
/// none: it would keep this connection's pipes open, and with them the SSH channel.
fn create_process(exe: &Path, command: &str, flags: u32) -> io::Result<OwnedHandle> {
    let wide = |s: &OsStr| s.encode_wide().chain([0]).collect::<Vec<u16>>();
    let (application, mut command) = (wide(exe.as_os_str()), wide(OsStr::new(command)));
    let startup = STARTUPINFOW { cb: size_of::<STARTUPINFOW>() as u32, ..Default::default() };
    let mut made = PROCESS_INFORMATION::default();
    // SAFETY: NUL-terminated strings, the command line in a mutable buffer; the two handles
    // returned on success are owned here.
    unsafe {
        let ok = CreateProcessW(
            application.as_ptr(),
            command.as_mut_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            0,
            ide_core::process::CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP | flags,
            std::ptr::null(),
            std::ptr::null(),
            &startup,
            &mut made,
        );
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        drop(OwnedHandle::from_raw_handle(made.hThread));
        Ok(OwnedHandle::from_raw_handle(made.hProcess))
    }
}

const WMI_COMMAND_ENV: &str = "OPENIDEA_DAEMON_COMMAND";

fn create_by_wmi(command: &str) -> io::Result<()> {
    // The daemon gets this process's environment, as a child would. 16: CREATE_NEW_CONSOLE, hidden.
    let script = format!(
        "$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {{
  $command = $env:{WMI_COMMAND_ENV}
  Remove-Item Env:{WMI_COMMAND_ENV}
  $vars = [string[]]@([Environment]::GetEnvironmentVariables().GetEnumerator() | ForEach-Object {{ \"$($_.Key)=$($_.Value)\" }})
  $startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{{ ShowWindow = [uint16]0; CreateFlags = [uint32]16; EnvironmentVariables = $vars }}
  $made = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{{ CommandLine = $command; ProcessStartupInformation = [CimInstance]$startup }}
  if ($made.ReturnValue -ne 0) {{ throw \"Win32_Process.Create returned $($made.ReturnValue)\" }}
}} catch {{
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}}"
    );
    let out = Command::new("powershell")
        .raw_arg(ide_ssh::windows::powershell_arguments(&script))
        .env(WMI_COMMAND_ENV, command)
        .stdin(Stdio::null())
        .creation_flags(ide_core::process::CREATE_NO_WINDOW)
        .output()?;
    if out.status.success() {
        Ok(())
    } else {
        Err(io::Error::other(String::from_utf8_lossy(&out.stderr).trim().to_owned()))
    }
}

/// Reports errors on stdout: of the shells sshd may start this process with, only cmd can merge
/// the two without changing the bytes on stdout.
pub fn merge_stderr() {
    // SAFETY: this process's own standard handles.
    unsafe { SetStdHandle(STD_ERROR_HANDLE, io::stdout().as_raw_handle()) };
}

/// Sends this daemon's stderr, and that of the programs it starts, to the log [`spawn`] named.
pub fn redirect_log() {
    let Some(path) = std::env::var_os(DAEMON_LOG_ENV) else { return };
    if let Ok(file) = OpenOptions::new().create(true).append(true).open(path) {
        // SAFETY: the handle is given up here and stays open as long as the process runs.
        unsafe { SetStdHandle(STD_ERROR_HANDLE, file.into_raw_handle()) };
    }
}

/// Stops the daemon holding `path` (another build's, which refused to retire): asks it to
/// shut down like the remote Stop Backend action does, and kills it if it hasn't after a while.
pub(super) fn stop(path: &Path) -> Result<(), String> {
    let failed = |e: io::Error| format!("cannot stop the backend of {}: {e}", path.display());
    let Some(endpoint) = Endpoint::of(path).map_err(failed)? else { return Ok(()) };
    if let Ok(Some(mut stream)) = connect(path) {
        let _ = stream.write_all(&[STOP]);
    }
    let released = |within: Duration| {
        let deadline = Instant::now() + within;
        while held(path).unwrap_or(true) {
            if Instant::now() >= deadline {
                return false;
            }
            std::thread::sleep(SHUTDOWN_POLL);
        }
        true
    };
    if released(rpc::SHUTDOWN_TIMEOUT) {
        return Ok(());
    }
    // Still held, so the pid is still that daemon's.
    ide_core::process::ProcessTree::capture(endpoint.pid).terminate();
    if released(Duration::from_secs(5)) { Ok(()) } else { Err(failed(io::ErrorKind::TimedOut.into())) }
}

/// Copies `input` to `stream` and `stream` to `output`, returning promptly when either
/// side closes. A write to `output` that never finishes is left to the exit of this process.
pub fn bridge(
    mut from_daemon: Stream,
    mut input: impl Read + Send + 'static,
    mut output: impl Write + Send + 'static,
) -> io::Result<()> {
    let stream = from_daemon.try_clone()?;
    let mut to_daemon = from_daemon.try_clone()?;
    to_daemon.set_write_timeout(Some(OUTPUT_TIMEOUT))?;
    let (input_done, done) = mpsc::channel();
    let output_done = input_done.clone();
    std::thread::spawn(move || {
        let mut buf = [0u8; 16 * 1024];
        while let Ok(n) = input.read(&mut buf) {
            if n == 0 || to_daemon.write_all(&buf[..n]).is_err() {
                break;
            }
        }
        let _ = input_done.send(());
    });
    std::thread::spawn(move || {
        let mut buf = [0u8; 16 * 1024];
        while let Ok(n) = from_daemon.read(&mut buf) {
            if n == 0 || output.write_all(&buf[..n]).and_then(|()| output.flush()).is_err() {
                break;
            }
        }
        let _ = output_done.send(());
    });
    let _ = done.recv();
    let _ = stream.shutdown(Shutdown::Both);
    Ok(())
}

/// The daemon's end of the port.
pub(super) struct Listener {
    socket: tokio::net::TcpListener,
    path: PathBuf,
    gate: Gate,
    /// Marks the daemon as running for as long as it is open.
    file: File,
}

/// Nothing: [`stop`] asks over a connection.
pub(super) struct Termination;

impl Termination {
    pub(super) async fn requested(&mut self) {
        std::future::pending().await
    }
}

/// Lets in the clients that know the secret.
#[derive(Clone)]
pub(super) struct Gate(Secret);

impl Gate {
    pub(super) async fn admit(&self, stream: &mut AsyncStream) -> io::Result<()> {
        stream.set_nodelay(true)?;
        let mut nonce = [0; 32];
        stream.read_exact(&mut nonce).await?;
        let challenge = random()?;
        let mut answer = proof(&self.0, "daemon", &nonce).as_bytes().to_vec();
        answer.extend_from_slice(&challenge);
        stream.write_all(&answer).await?;
        let mut theirs = [0; 32];
        stream.read_exact(&mut theirs).await?;
        // `blake3::Hash` compares in constant time.
        if proof(&self.0, "client", &challenge) == blake3::Hash::from_bytes(theirs) { Ok(()) } else { Err(refused()) }
    }
}

impl Listener {
    pub(super) async fn bind(path: &Path) -> io::Result<(Self, Termination)> {
        let socket = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let endpoint = Endpoint { port: socket.local_addr()?.port(), pid: std::process::id(), secret: random()? };
        let deadline = Instant::now() + BIND_TIMEOUT;
        let mut file = loop {
            let mut options = OpenOptions::new();
            match options.create(true).truncate(true).write(true).share_mode(FILE_SHARE_READ).open(path) {
                Ok(file) => break file,
                // A client may be checking the file at this moment.
                Err(e) if e.raw_os_error() == Some(ERROR_SHARING_VIOLATION as i32) && Instant::now() < deadline => {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
                Err(e) => return Err(e),
            }
        };
        file.write_all(endpoint.text().as_bytes())?;
        Ok((Self { socket, path: path.to_path_buf(), gate: Gate(endpoint.secret), file }, Termination))
    }

    pub(super) fn gate(&self) -> Gate {
        self.gate.clone()
    }

    pub(super) async fn accept(&self) -> io::Result<AsyncStream> {
        Ok(self.socket.accept().await?.0)
    }

    pub(super) fn close(self) -> io::Result<()> {
        drop(self.file);
        std::fs::remove_file(&self.path)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(flavor = "multi_thread")]
    async fn only_a_client_that_read_the_file_is_let_in_and_a_dead_daemon_is_noticed() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("h-1.sock");
        assert!(connect(&path).unwrap().is_none());
        let (listener, _) = Listener::bind(&path).await.unwrap();
        let gate = listener.gate();
        assert!(remove_stale(&path).is_err() && std::fs::remove_file(&path).is_err(), "in use");

        let client = {
            let path = path.clone();
            tokio::task::spawn_blocking(move || connect(&path).unwrap().unwrap())
        };
        let mut stream = listener.accept().await.unwrap();
        gate.admit(&mut stream).await.unwrap();
        client.await.unwrap();

        let port = listener.socket.local_addr().unwrap().port();
        let stranger = std::thread::spawn(move || {
            let mut stream = Stream::connect((Ipv4Addr::LOCALHOST, port)).unwrap();
            stream.write_all(&[1; 64]).unwrap();
            stream.read_to_end(&mut Vec::new())
        });
        let mut stream = listener.accept().await.unwrap();
        assert!(gate.admit(&mut stream).await.is_err());
        drop(stream);
        let _ = stranger.join().unwrap();

        // A daemon that was killed leaves its file; the port may belong to anyone by now.
        let Listener { socket, file, .. } = listener;
        drop(file);
        assert!(path.exists() && connect(&path).unwrap().is_none());
        remove_stale(&path).unwrap();
        drop(socket);
    }
}
