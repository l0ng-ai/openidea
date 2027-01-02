//! An authenticated SSH connection (russh), optionally through `ProxyJump`
//! hosts, a `ProxyCommand` or an HTTP / SOCKS5 proxy, and what runs over it: commands, processes, SFTP
//! and TCP channels.
//!
//! Host keys are checked against `known_hosts`; an unknown key fails the
//! connection with [`ConnectError::UnknownHostKey`] so the UI can ask the user
//! (or is recorded silently under `StrictHostKeyChecking accept-new`), and a
//! changed key is refused unless host key checking is off.

use crate::proxy::Proxy;
use crate::target::{
    ForwardDirection, Hop, HostKeyPolicy, PortForward, SshFiles, SshTarget, expand, home, resolve_hops,
};
use ide_core::remote_settings::SshAuth;
use ide_core::{IdeError, IdeResult, error::ErrorKind};
use parking_lot::Mutex;
use russh::client::{self, Handle, Msg};
use russh::keys::{self, HashAlg, PrivateKeyWithHashAlg, PublicKey, PublicKeyOrCertificate, known_hosts};
use russh::{Channel, ChannelMsg, ChannelStream, ChannelWriteHalf, Sig};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::oneshot;
use tokio::task::JoinHandle;
use tokio::time::Instant;

#[cfg(target_os = "macos")]
mod gssapi;

/// Generous: a relayed VPN path (e.g. Tailscale via DERP) can take ~1 s per round trip.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(45);
const DEFAULT_IDENTITIES: [&str; 3] = ["id_ed25519", "id_ecdsa", "id_rsa"];
/// Passphrase attempts per encrypted key before moving on to the next one, as `ssh` allows.
const PASSPHRASE_TRIES: usize = 3;

/// The answer to a credential prompt: the text and whether to save it; `None` when cancelled.
pub type PromptAnswer = Pin<Box<dyn Future<Output = Option<(String, bool)>> + Send>>;

/// Passphrases of the encrypted identity files tried in OpenSSH mode: known ones first, then
/// the user is asked for each key in turn, as `ssh` does.
pub trait KeyPassphrases: Send + Sync {
    /// Passphrases to try on `key` before asking: entered this session or saved.
    fn known(&self, key: &Path) -> Vec<String>;
    /// Asks for `key`'s passphrase (`retry`: the previous one was wrong); `None` when nobody can
    /// be asked.
    fn ask(&self, key: &Path, retry: bool) -> Option<PromptAnswer>;
    /// An additional server password after public-key authentication; the answer is not saved.
    /// `None` when nobody can be asked.
    fn ask_password(&self, _user: &str, _host: &str) -> Option<PromptAnswer> {
        None
    }
    /// `passphrase` decrypted `key`: kept for the session, and saved with `save`.
    fn unlocked(&self, key: &Path, passphrase: &str, save: bool);
}

/// Recheck a caller's permission after resolving aliases or waiting for credentials.
pub trait DestinationReview: Send + Sync {
    fn check_host<'a>(&'a self, host: &'a str) -> Pin<Box<dyn Future<Output = IdeResult<()>> + Send + 'a>>;
}

/// Time spent waiting for the user's answer, which the connect timeout leaves out.
#[derive(Default)]
struct UserWait(Mutex<(Option<Instant>, Duration)>);

impl UserWait {
    async fn answer<T>(&self, question: impl Future<Output = T>) -> T {
        self.0.lock().0 = Some(Instant::now());
        let answer = question.await;
        let mut wait = self.0.lock();
        if let Some(since) = wait.0.take() {
            wait.1 += since.elapsed();
        }
        answer
    }

    /// When a connection started at `start` times out; `None` while the user is being asked.
    fn deadline(&self, start: Instant) -> Option<Instant> {
        let wait = self.0.lock();
        wait.0.is_none().then(|| start + CONNECT_TIMEOUT + wait.1)
    }
}

/// A host key the user has not trusted yet.
#[derive(Debug, Clone)]
pub struct UnknownHostKey {
    pub host: String,
    pub port: u16,
    pub key: PublicKey,
    pub known_hosts: Option<PathBuf>,
}

impl UnknownHostKey {
    /// `ED25519 SHA256:…`, as OpenSSH prints it.
    pub fn fingerprint(&self) -> String {
        format!("{} {}", self.key.algorithm().as_str(), self.key.fingerprint(HashAlg::Sha256))
    }

    /// Records the key in `known_hosts` (blocking).
    pub fn trust(&self, known_hosts: &Path) -> IdeResult<()> {
        let known_hosts = self.known_hosts.as_deref().unwrap_or(known_hosts);
        if let Some(dir) = known_hosts.parent() {
            std::fs::create_dir_all(dir)?;
        }
        known_hosts::learn_known_hosts_path(&self.host, self.port, &self.key, known_hosts)
            .map_err(|e| IdeError::new(ErrorKind::Io, format!("cannot update {}: {e}", known_hosts.display())))
    }

    /// The error shown for it; the UI recognises the `Unknown SSH host key` prefix.
    pub fn error(&self) -> IdeError {
        IdeError::new(
            ErrorKind::Protocol,
            format!("Unknown SSH host key for {}:{} ({})", self.host, self.port, self.fingerprint()),
        )
    }
}

#[derive(Debug)]
pub enum ConnectError {
    UnknownHostKey(Box<UnknownHostKey>),
    Other(IdeError),
}

impl From<IdeError> for ConnectError {
    fn from(e: IdeError) -> Self {
        ConnectError::Other(e)
    }
}

impl From<ConnectError> for IdeError {
    fn from(e: ConnectError) -> Self {
        match e {
            ConnectError::UnknownHostKey(k) => k.error(),
            ConnectError::Other(e) => e,
        }
    }
}

/// Output of a finished remote command.
#[derive(Debug, Clone, Default)]
pub struct ExecOutput {
    /// `None` when the server reported no status (killed by a signal).
    pub code: Option<u32>,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
}

/// Output of a remote command capped per stream (`stdout` and `stderr`).
#[derive(Debug, Clone, Default)]
pub struct BoundedExecOutput {
    /// `None` when the server reported no status (killed by a signal).
    pub code: Option<u32>,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    /// True if `stdout` or `stderr` exceeded the capture limit and was truncated.
    pub truncated: bool,
}

impl ExecOutput {
    pub fn success(&self) -> bool {
        self.code == Some(0)
    }

    pub fn stdout_str(&self) -> String {
        String::from_utf8_lossy(&self.stdout).into_owned()
    }

    /// stdout on success, else an error with stderr.
    pub fn into_stdout(self, what: &str) -> IdeResult<String> {
        if self.success() {
            return Ok(self.stdout_str());
        }
        let err = String::from_utf8_lossy(&self.stderr).trim().to_owned();
        let code = self.code.map_or_else(|| "killed".to_owned(), |c| format!("exit code {c}"));
        Err(io(if err.is_empty() { format!("{what} failed ({code})") } else { format!("{what} failed: {err}") }))
    }
}

/// An open SSH connection; dropping it closes the sessions.
pub struct Session {
    handle: Arc<Handle<Client>>,
    /// Sessions of the `ProxyJump` hosts, kept alive under `handle`.
    _jumps: Vec<Handle<Client>>,
    label: String,
    /// The config's `LocalForward` / `RemoteForward`s, started by [`Session::start_forwards`].
    forwards: Vec<PortForward>,
    /// `LocalForward` listeners, stopped with the session or when the configuration changes.
    listeners: Mutex<Vec<JoinHandle<()>>>,
    /// Serialises [`Session::stop_config_forwards`] so a reconnect can wait for the ports.
    stopping_forwards: tokio::sync::Mutex<bool>,
    /// The `RemoteForward`s the client accepts connections for, the config's and those added
    /// by [`Session::forward_remote`].
    remote_forwards: Arc<Mutex<Vec<PortForward>>>,
    /// Channels that forwarded connections may take for a command each, of all windows together: a
    /// server allows ten by default for everything on the connection.
    pub relays: tokio::sync::Semaphore,
}

/// Forwarded connections that may run a command each at the same time.
pub const RELAYS: usize = 4;

/// An open channel, closed when it is dropped before somebody took it over.
struct Opened(Option<Channel<Msg>>);

impl Opened {
    fn get(&mut self) -> &mut Channel<Msg> {
        self.0.as_mut().expect("not taken over")
    }

    fn take(mut self) -> Channel<Msg> {
        self.0.take().expect("not taken over")
    }
}

impl Drop for Opened {
    fn drop(&mut self) {
        // As a stream it closes when dropped.
        drop(self.0.take().map(Channel::into_stream));
    }
}

/// A dynamically forwarded loopback port. Drop removes the route before releasing its listener.
pub struct RemoteForward {
    pub port: u16,
    session: std::sync::Weak<Session>,
    runtime: tokio::runtime::Handle,
}

impl Drop for RemoteForward {
    fn drop(&mut self) {
        if let Some(session) = self.session.upgrade() {
            let port = self.port;
            session.remote_forwards.lock().retain(|f| f.port != port || f.bind != "127.0.0.1");
            self.runtime.spawn(async move {
                let _ = session.handle.cancel_tcpip_forward("127.0.0.1", u32::from(port)).await;
            });
        }
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        for listener in self.listeners.lock().drain(..) {
            listener.abort();
        }
    }
}

impl Session {
    /// Connects and authenticates; `secret` is the password or key passphrase.
    pub async fn connect(target: &SshTarget, secret: Option<&str>, files: &SshFiles) -> Result<Session, ConnectError> {
        Self::connect_with(target, secret, files, None).await
    }

    /// [`Session::connect`], unlocking encrypted identity files with `keys`. Time spent waiting
    /// for a credential doesn't count towards the connect timeout.
    pub async fn connect_with(
        target: &SshTarget,
        secret: Option<&str>,
        files: &SshFiles,
        keys: Option<&dyn KeyPassphrases>,
    ) -> Result<Session, ConnectError> {
        Self::connect_reviewed(target, secret, files, keys, None).await
    }

    pub(crate) async fn connect_reviewed(
        target: &SshTarget,
        secret: Option<&str>,
        files: &SshFiles,
        keys: Option<&dyn KeyPassphrases>,
        review: Option<&dyn DestinationReview>,
    ) -> Result<Session, ConnectError> {
        let host = format!("{}:{}", target.host, target.port.unwrap_or(22));
        let waited = UserWait::default();
        let start = Instant::now();
        let work = Self::connect_inner(target, secret, files, keys, &waited, review);
        tokio::pin!(work);
        loop {
            let tick = waited.deadline(start).unwrap_or_else(|| Instant::now() + Duration::from_millis(500));
            tokio::select! {
                r = &mut work => return r,
                () = tokio::time::sleep_until(tick) => {
                    if waited.deadline(start).is_some_and(|d| d <= Instant::now()) {
                        return Err(io(format!(
                            "timed out connecting to the SSH host {host} ({} s)",
                            CONNECT_TIMEOUT.as_secs()
                        ))
                        .into());
                    }
                }
            }
        }
    }

    async fn connect_inner(
        target: &SshTarget,
        secret: Option<&str>,
        files: &SshFiles,
        keys: Option<&dyn KeyPassphrases>,
        waited: &UserWait,
        review: Option<&dyn DestinationReview>,
    ) -> Result<Session, ConnectError> {
        // Resolving may run `Match exec` commands from the config.
        let hops = {
            let (target, config) = (target.clone(), files.config.clone());
            tokio::task::spawn_blocking(move || resolve_hops(&target, config.as_deref()))
                .await
                .map_err(|e| io(format!("cannot read the SSH config: {e}")))??
        };
        // Match exec and config edits can change the final host since the desktop review.
        let last = hops.last().expect("at least one hop");
        let mut sessions: Vec<Handle<Client>> = Vec::new();
        let mut remote_forwards = Arc::default();
        for (i, hop) in hops.iter().enumerate() {
            if let Some(review) = review {
                review.check_host(&last.host).await?;
            }
            let final_hop = i == hops.len() - 1;
            let (mut handle, forwards) = match sessions.last() {
                None => connect_first_hop(hop, target.proxy.as_ref(), &files.known_hosts).await?,
                Some(prev) => {
                    let channel = prev
                        .channel_open_direct_tcpip(hop.host.as_str(), u32::from(hop.port), "127.0.0.1", 0)
                        .await
                        .map_err(|e| io(format!("cannot reach {} through the jump host: {e}", hop.label())))?;
                    connect(hop, &files.known_hosts, Some(channel.into_stream())).await?
                }
            };
            // Jump hosts always use the agent / identity files; the secret belongs to the target.
            if let Some(review) = review {
                review.check_host(&last.host).await?;
            }
            let mode = if final_hop { target.auth } else { SshAuth::OpenSsh };
            let mut auth = authenticate(&mut handle, hop, mode, &target.key_file, secret, keys, waited).await?;
            if let client::AuthResult::Failure { partial_success: true, remaining_methods } = &auth
                && remaining_methods.contains(&russh::MethodKind::Password)
            {
                let question = keys.and_then(|k| k.ask_password(&hop.user, &hop.host)).ok_or_else(|| {
                    denied(format!(
                        "SSH server requires a password after public key authentication for {}",
                        hop.label()
                    ))
                })?;
                let (password, _) = waited.answer(question).await.ok_or_else(IdeError::cancelled)?;
                if let Some(review) = review {
                    review.check_host(&last.host).await?;
                }
                auth = handle.authenticate_password(&hop.user, password).await.map_err(|e| io(e.to_string()))?;
                if !auth.success() {
                    return Err(denied(format!("SSH server password rejected for {}", hop.label())).into());
                }
            }
            if !auth.success() {
                return Err(denied(format!("SSH authentication failed for {}", hop.label())).into());
            }
            sessions.push(handle);
            remote_forwards = forwards;
        }
        let handle = sessions.pop().expect("at least one hop");
        Ok(Session {
            handle: Arc::new(handle),
            _jumps: sessions,
            label: last.label(),
            forwards: last.forwards.clone(),
            listeners: Mutex::default(),
            stopping_forwards: tokio::sync::Mutex::new(false),
            remote_forwards,
            relays: tokio::sync::Semaphore::new(RELAYS),
        })
    }

    /// Starts the config's `LocalForward` / `RemoteForward`s, as `ssh` does on connecting: the
    /// SSH host listens for each `RemoteForward` (`tcpip-forward`), this machine for each
    /// `LocalForward`, until the session closes. A port that cannot be forwarded (in use, refused
    /// by the server) is skipped with a warning, as `ssh` goes on without it.
    pub async fn start_forwards(self: &Arc<Self>) {
        for f in &self.forwards {
            let what = format!("{}:{} → {}:{}", f.bind, f.port, f.host, f.host_port);
            match f.direction {
                ForwardDirection::Remote => match self.handle.tcpip_forward(f.bind.clone(), u32::from(f.port)).await {
                    Ok(_) => tracing::info!("{}: RemoteForward {what}", self.label),
                    Err(e) => tracing::warn!("{}: RemoteForward {what} failed: {e}", self.label),
                },
                ForwardDirection::Local => {
                    let bind = local_bind(&f.bind);
                    match tokio::net::TcpListener::bind((bind, f.port)).await {
                        Ok(listener) => {
                            let task = tokio::spawn(local_forward(
                                listener,
                                Arc::downgrade(self),
                                f.host.clone(),
                                f.host_port,
                            ));
                            self.listeners.lock().push(task);
                            tracing::info!("{}: LocalForward {what}", self.label);
                        }
                        Err(e) => tracing::warn!("{}: LocalForward {what} failed: {e}", self.label),
                    }
                }
            }
        }
    }

    /// Asks the SSH host to listen on a free loopback port of its own and sends each connection
    /// to `127.0.0.1:port` here while the returned lease is held.
    pub async fn forward_remote(self: &Arc<Self>, port: u16) -> IdeResult<RemoteForward> {
        let bound = self.handle.tcpip_forward("127.0.0.1", 0).await.map_err(|e| self.failed(e))?;
        let bound = u16::try_from(bound).map_err(|_| io(format!("{}: the SSH host chose port {bound}", self.label)))?;
        self.remote_forwards.lock().push(PortForward {
            direction: ForwardDirection::Remote,
            bind: "127.0.0.1".into(),
            port: bound,
            host: "127.0.0.1".into(),
            host_port: port,
        });
        Ok(RemoteForward { port: bound, session: Arc::downgrade(self), runtime: tokio::runtime::Handle::current() })
    }

    /// Aborts configuration `LocalForward` listeners without waiting for the ports to close.
    pub(crate) fn abort_config_listeners(&self) {
        for listener in self.listeners.lock().iter() {
            listener.abort();
        }
    }

    /// Stops this session's configuration `LocalForward` / `RemoteForward`s and waits until each
    /// local port can be bound again. Dynamic [`Session::forward_remote`] leases stay, and the
    /// SSH connection itself stays open.
    pub(crate) async fn stop_config_forwards(&self) {
        let mut stopped = self.stopping_forwards.lock().await;
        if *stopped {
            return;
        }
        let handles: Vec<_> = self.listeners.lock().drain(..).collect();
        for handle in &handles {
            handle.abort();
        }
        for handle in handles {
            let _ = handle.await;
        }
        for f in self.forwards.iter().filter(|f| f.direction == ForwardDirection::Remote) {
            let _ = self.handle.cancel_tcpip_forward(f.bind.clone(), u32::from(f.port)).await;
            self.remote_forwards.lock().retain(|r| r.port != f.port || r.bind != f.bind);
        }
        for f in self.forwards.iter().filter(|f| f.direction == ForwardDirection::Local) {
            wait_until_port_free(local_bind(&f.bind), f.port).await;
        }
        *stopped = true;
    }

    /// The `user@host:port` it connected to, whatever `~/.ssh/config` says since.
    pub fn label(&self) -> &str {
        &self.label
    }

    /// The connection ended (network loss, server restart).
    pub fn is_closed(&self) -> bool {
        self.handle.is_closed()
    }

    async fn open_session(&self) -> Result<Opened, russh::Error> {
        self.open(|ssh| async move { ssh.channel_open_session().await }).await
    }

    /// Opens a channel in a task of its own, which goes on when the caller is gone: the server counts
    /// the channel from the request on, and one that arrives for nobody has to be closed.
    async fn open<F>(&self, open: impl FnOnce(Arc<Handle<Client>>) -> F) -> Result<Opened, russh::Error>
    where
        F: Future<Output = Result<Channel<Msg>, russh::Error>> + Send + 'static,
    {
        let open = open(self.handle.clone());
        let opened = tokio::spawn(async move { open.await.map(|channel| Opened(Some(channel))) });
        opened.await.unwrap_or(Err(russh::Error::Disconnect))
    }

    /// A TCP connection to `host:port` as seen from the SSH host.
    pub async fn direct_tcpip(&self, host: &str, port: u16) -> Result<ChannelStream<Msg>, russh::Error> {
        let (host, port) = (host.to_owned(), u32::from(port));
        let open =
            |ssh: Arc<Handle<Client>>| async move { ssh.channel_open_direct_tcpip(host, port, "127.0.0.1", 0).await };
        Ok(self.open(open).await?.take().into_stream())
    }

    /// A connection to the Unix socket at `path` on the SSH host.
    pub async fn direct_streamlocal(&self, path: &str) -> IdeResult<ChannelStream<Msg>> {
        let path = path.to_owned();
        let channel = self.open(|ssh| async move { ssh.channel_open_direct_streamlocal(path).await }).await;
        Ok(channel.map_err(|e| self.failed(e))?.take().into_stream())
    }

    /// Starts `command` and returns its stdin / stdout as one byte stream (stderr is dropped).
    /// Commands are POSIX shell, run by `sh` whatever the login shell ([`crate::shell::posix_command`]).
    pub async fn exec_stream(&self, command: &str) -> Result<ChannelStream<Msg>, russh::Error> {
        self.exec_stream_raw(&crate::shell::posix_command(command)).await
    }

    /// [`Self::exec_stream`] with `command` handed to the login shell as it is (a Windows host).
    pub async fn exec_stream_raw(&self, command: &str) -> Result<ChannelStream<Msg>, russh::Error> {
        let mut channel = self.open_session().await?;
        channel.get().exec(true, command).await?;
        Ok(channel.take().into_stream())
    }

    /// Runs `command` (POSIX shell, run by `sh` whatever the login shell) and collects its output.
    pub async fn exec(&self, command: &str, stdin: Option<&[u8]>) -> IdeResult<ExecOutput> {
        self.exec_raw(&crate::shell::posix_command(command), stdin).await
    }

    /// [`Self::exec`] with `command` handed to the login shell as it is (a Windows host).
    pub async fn exec_raw(&self, command: &str, stdin: Option<&[u8]>) -> IdeResult<ExecOutput> {
        let mut channel = self.open_session().await.map_err(|e| self.failed(e))?;
        channel.get().exec(true, command).await.map_err(|e| self.failed(e))?;
        if let Some(input) = stdin {
            channel.get().data(input).await.map_err(|e| self.failed(e))?;
        }
        channel.get().eof().await.map_err(|e| self.failed(e))?;
        let mut out = ExecOutput::default();
        loop {
            // After the exit status, output still in flight is read until the channel goes quiet: a
            // background child that inherited stdout keeps the channel open past the exit (as in `spawn`).
            let msg = match out.code {
                None => channel.get().wait().await,
                Some(_) => tokio::time::timeout(EXIT_DRAIN, channel.get().wait()).await.ok().flatten(),
            };
            match msg {
                Some(ChannelMsg::Data { data }) => out.stdout.extend_from_slice(&data),
                Some(ChannelMsg::ExtendedData { data, ext: 1 }) => out.stderr.extend_from_slice(&data),
                Some(ChannelMsg::ExitStatus { exit_status }) => out.code = Some(exit_status),
                Some(_) => {}
                None => break,
            }
        }
        // The channel closes here: it doesn't stay open on the server for that child.
        Ok(out)
    }

    /// Runs `command` with cancellation and a per-stream byte cap (`max_output` bytes each
    /// for `stdout` and `stderr`). When `raw` is false, wraps `command` in POSIX `sh -c`.
    pub async fn exec_bounded(
        &self,
        command: &str,
        stdin: Option<&[u8]>,
        raw: bool,
        max_output: usize,
        cancel: &ide_core::CancellationToken,
    ) -> IdeResult<BoundedExecOutput> {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let wire = if raw { command.to_owned() } else { crate::shell::posix_command(command) };
        let mut channel = tokio::select! {
            biased;
            () = cancel.cancelled() => return Err(IdeError::cancelled()),
            res = self.open_session() => res.map_err(|e| self.failed(e))?,
        };
        tokio::select! {
            biased;
            () = cancel.cancelled() => return Err(IdeError::cancelled()),
            res = channel.get().exec(true, wire) => res.map_err(|e| self.failed(e))?,
        };
        struct CloseOnDrop(Option<Arc<ChannelWriteHalf<Msg>>>);
        impl Drop for CloseOnDrop {
            fn drop(&mut self) {
                if let Some(write) = self.0.take() {
                    tokio::spawn(async move {
                        let _ = write.close().await;
                    });
                }
            }
        }
        let (mut read, write) = channel.take().split();
        let write = Arc::new(write);
        let mut close_guard = CloseOnDrop(Some(write.clone()));
        // Stream stdin concurrently with reading stdout/stderr so large inputs cannot fill
        // the SSH channel window and deadlock with an echoing or early-exiting command.
        let write_half = write.clone();
        let mut write_fut = std::pin::pin!(async move {
            if let Some(input) = stdin {
                for chunk in input.chunks(32 * 1024) {
                    write_half.data(chunk).await?;
                }
            }
            write_half.eof().await
        });
        let mut writing = true;
        let mut write_err = None;
        let mut out = BoundedExecOutput::default();
        loop {
            let msg = match out.code {
                None => tokio::select! {
                    biased;
                    () = cancel.cancelled() => return Err(IdeError::cancelled()),
                    res = &mut write_fut, if writing => {
                        writing = false;
                        if let Err(e) = res {
                            write_err = Some(e);
                        }
                        continue;
                    }
                    msg = read.wait() => msg,
                },
                Some(_) => tokio::select! {
                    biased;
                    () = cancel.cancelled() => return Err(IdeError::cancelled()),
                    msg = tokio::time::timeout(EXIT_DRAIN, read.wait()) => msg.ok().flatten(),
                },
            };
            match msg {
                Some(ChannelMsg::Data { data }) => {
                    let rem = max_output.saturating_sub(out.stdout.len());
                    if data.len() > rem {
                        out.stdout.extend_from_slice(&data[..rem]);
                        out.truncated = true;
                    } else {
                        out.stdout.extend_from_slice(&data);
                    }
                }
                Some(ChannelMsg::ExtendedData { data, ext: 1 }) => {
                    let rem = max_output.saturating_sub(out.stderr.len());
                    if data.len() > rem {
                        out.stderr.extend_from_slice(&data[..rem]);
                        out.truncated = true;
                    } else {
                        out.stderr.extend_from_slice(&data);
                    }
                }
                Some(ChannelMsg::ExitStatus { exit_status }) => {
                    out.code = Some(exit_status);
                    writing = false;
                }
                Some(ChannelMsg::Close) => break,
                Some(_) => {}
                None => break,
            }
        }
        close_guard.0 = None;
        let _ = write.close().await;
        if out.code.is_none()
            && self.is_closed()
            && let Some(e) = write_err
        {
            return Err(self.failed(e));
        }
        Ok(out)
    }

    /// Starts `command` (POSIX shell, run by `sh` whatever the login shell), streaming its output;
    /// an empty `command` starts the login shell itself.
    /// With `pty` (columns, rows) stdout and stderr arrive merged, as in a terminal.
    pub async fn spawn(
        &self,
        command: &str,
        pty: Option<(u16, u16)>,
        on_output: Box<dyn FnMut(Output<'_>) + Send>,
    ) -> IdeResult<RemoteProcess> {
        let mut channel = self.open_session().await.map_err(|e| self.failed(e))?;
        if let Some((cols, rows)) = pty {
            channel
                .get()
                .request_pty(true, "xterm-256color", u32::from(cols), u32::from(rows), 0, 0, &[])
                .await
                .map_err(|e| self.failed(e))?;
        }
        if command.is_empty() {
            channel.get().request_shell(true).await.map_err(|e| self.failed(e))?;
        } else {
            channel.get().exec(true, crate::shell::posix_command(command)).await.map_err(|e| self.failed(e))?;
        }
        let (mut read, write) = channel.take().split();
        let (tx, rx) = oneshot::channel();
        let hangup = Arc::new(tokio::sync::Notify::new());
        let hung_up = hangup.clone();
        let mut on_output = on_output;
        tokio::spawn(async move {
            let mut code = None;
            loop {
                // After the exit status, output still in flight is read until the channel goes
                // quiet: a child that inherited stdout keeps the channel open past the exit.
                let msg = match code {
                    // russh forwards no close to a channel this side closed.
                    None => tokio::select! {
                        msg = read.wait() => msg,
                        () = hung_up.notified() => None,
                    },
                    Some(_) => tokio::time::timeout(EXIT_DRAIN, read.wait()).await.ok().flatten(),
                };
                let Some(msg) = msg else { break };
                match msg {
                    ChannelMsg::Data { data } => on_output(Output::Stdout(&data)),
                    ChannelMsg::ExtendedData { data, ext: 1 } => on_output(Output::Stderr(&data)),
                    ChannelMsg::ExitStatus { exit_status } => code = Some(exit_status),
                    // Closed without a status (hung up): nothing more arrives.
                    ChannelMsg::Close => break,
                    _ => {}
                }
            }
            let _ = tx.send(code);
        });
        Ok(RemoteProcess { write: Arc::new(write), exit: Mutex::new(Some(rx)), hangup })
    }

    /// Writes `data` to `remote` (absolute; its folder is created) through an
    /// exec channel, gzip-compressed. Much faster than SFTP for one big file:
    /// SFTP writes wait for each packet's reply, the channel only for its window.
    pub async fn put(&self, remote: &str, data: &[u8]) -> IdeResult<()> {
        self.put_with_progress(remote, data, &|_| {}).await
    }

    /// Streams `reader` to `remote` (absolute; its folder is created) through an
    /// exec channel without buffering the whole file in memory or re-compressing it.
    pub async fn put_stream<R: tokio::io::AsyncRead + Unpin>(&self, remote: &str, reader: &mut R) -> IdeResult<()> {
        use tokio::io::AsyncReadExt as _;
        let q = crate::shell::quote;
        let dir = crate::sftp::parent(remote).unwrap_or("/");
        let command = format!("mkdir -p {} && cat > {}", q(dir), q(remote));
        let stderr = Arc::new(Mutex::new(Vec::new()));
        let sink = stderr.clone();
        let process = self
            .spawn(
                &command,
                None,
                Box::new(move |out| {
                    if let Output::Stderr(b) = out {
                        sink.lock().extend_from_slice(b);
                    }
                }),
            )
            .await?;
        let failed = |code: Option<u32>| {
            let err = String::from_utf8_lossy(&stderr.lock()).trim().to_owned();
            io(format!("cannot write {remote} on {} ({code:?}): {err}", self.label))
        };
        let mut exit = std::pin::pin!(process.wait());
        let mut buf = vec![0u8; 256 * 1024];
        loop {
            let n = reader.read(&mut buf).await?;
            if n == 0 {
                break;
            }
            tokio::select! {
                written = process.write(&buf[..n]) => written?,
                code = &mut exit => return Err(failed(code)),
            }
        }
        tokio::select! {
            closed = process.eof() => closed?,
            code = &mut exit => return Err(failed(code)),
        }
        match exit.await {
            Some(0) => Ok(()),
            code => Err(failed(code)),
        }
    }

    /// [`Self::put`], reporting the fraction sent (0..1) as it goes.
    pub async fn put_with_progress(
        &self,
        remote: &str,
        data: &[u8],
        progress: &(dyn Fn(f64) + Send + Sync),
    ) -> IdeResult<()> {
        let data = data.to_vec();
        let packed = tokio::task::spawn_blocking(move || {
            use std::io::Write as _;
            let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
            gz.write_all(&data)?;
            gz.finish()
        })
        .await
        .map_err(|e| io(e.to_string()))??;
        self.put_gzip_with_progress(remote, &packed, progress).await
    }

    /// Sends an already compressed gzip stream; the remote file contains the decoded bytes.
    pub async fn put_gzip_with_progress(
        &self,
        remote: &str,
        packed: &[u8],
        progress: &(dyn Fn(f64) + Send + Sync),
    ) -> IdeResult<()> {
        let q = crate::shell::quote;
        let dir = crate::sftp::parent(remote).unwrap_or("/");
        let command = format!("mkdir -p {} && gzip -dc > {}", q(dir), q(remote));
        let stderr = Arc::new(Mutex::new(Vec::new()));
        let sink = stderr.clone();
        let process = self
            .spawn(
                &command,
                None,
                Box::new(move |out| {
                    if let Output::Stderr(b) = out {
                        sink.lock().extend_from_slice(b);
                    }
                }),
            )
            .await?;
        let failed = |code: Option<u32>| {
            let err = String::from_utf8_lossy(&stderr.lock()).trim().to_owned();
            io(format!("cannot write {remote} on {} ({code:?}): {err}", self.label))
        };
        // A command that exits early (no gzip, a folder it cannot write) stops reading: a
        // write would wait for channel window forever, so each one races the exit.
        let uploaded = async {
            let mut exit = std::pin::pin!(process.wait());
            let mut sent = 0;
            for chunk in packed.chunks(256 * 1024) {
                tokio::select! {
                    written = process.write(chunk) => written?,
                    code = &mut exit => return Err(failed(code)),
                }
                sent += chunk.len();
                progress(sent as f64 / packed.len().max(1) as f64);
            }
            tokio::select! {
                closed = process.eof() => closed?,
                code = &mut exit => return Err(failed(code)),
            }
            match exit.await {
                Some(0) => Ok(()),
                code => Err(failed(code)),
            }
        }
        .await;
        if uploaded.is_err() {
            self.remove_remote_file(remote).await;
        }
        uploaded
    }

    /// Best effort: an SSH drop does not guarantee the host removes a `.part` immediately.
    async fn remove_remote_file(&self, remote: &str) {
        let q = crate::shell::quote;
        let _ = self.exec(&format!("rm -f {}", q(remote)), None).await;
    }

    /// An SFTP session on its own channel.
    pub async fn sftp(&self) -> IdeResult<russh_sftp::client::SftpSession> {
        russh_sftp::client::SftpSession::new(self.sftp_stream().await?)
            .await
            .map_err(|e| io(format!("SFTP is not available on {}: {e}", self.label)))
    }

    pub(crate) async fn sftp_stream(&self) -> IdeResult<ChannelStream<Msg>> {
        let mut channel = self.open_session().await.map_err(|e| self.failed(e))?;
        channel.get().request_subsystem(true, "sftp").await.map_err(|e| self.failed(e))?;
        Ok(channel.take().into_stream())
    }

    fn failed(&self, e: russh::Error) -> IdeError {
        io(format!("SSH {}: {e}", self.label))
    }
}

/// How long a process's channel may stay quiet after its exit status before it counts as finished.
const EXIT_DRAIN: std::time::Duration = std::time::Duration::from_secs(1);

/// A chunk of a remote process's output.
pub enum Output<'a> {
    Stdout(&'a [u8]),
    Stderr(&'a [u8]),
}

/// A running remote command.
pub struct RemoteProcess {
    write: Arc<ChannelWriteHalf<Msg>>,
    exit: Mutex<Option<oneshot::Receiver<Option<u32>>>>,
    hangup: Arc<tokio::sync::Notify>,
}

/// Forces the next upload `write` / `eof` to fail while the SSH session stays up.
#[cfg(test)]
static FAIL_UPLOAD_WRITE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
#[cfg(test)]
static FAIL_UPLOAD_EOF: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

impl RemoteProcess {
    pub async fn write(&self, data: &[u8]) -> IdeResult<()> {
        #[cfg(test)]
        if FAIL_UPLOAD_WRITE.swap(false, std::sync::atomic::Ordering::SeqCst) {
            return Err(io("test write failure"));
        }
        self.write.data(data).await.map_err(|e| io(e.to_string()))
    }

    /// Closes stdin.
    pub async fn eof(&self) -> IdeResult<()> {
        #[cfg(test)]
        if FAIL_UPLOAD_EOF.swap(false, std::sync::atomic::Ordering::SeqCst) {
            return Err(io("test eof failure"));
        }
        self.write.eof().await.map_err(|e| io(e.to_string()))
    }

    pub async fn resize(&self, cols: u16, rows: u16) -> IdeResult<()> {
        self.write.window_change(u32::from(cols), u32::from(rows), 0, 0).await.map_err(|e| io(e.to_string()))
    }

    /// Sends `INT` / `TERM` / `KILL`; servers that ignore signals get the channel closed.
    pub async fn signal(&self, signal: Sig) -> IdeResult<()> {
        let kill = matches!(signal, Sig::KILL);
        let r = self.write.signal(signal).await;
        if kill || r.is_err() {
            let _ = self.write.close().await;
        }
        Ok(())
    }

    /// Closes the channel (an interactive shell hangs up); the process ends without a status.
    pub async fn close(&self) {
        let _ = self.write.close().await;
        self.hangup.notify_one();
    }

    /// Waits for the exit status (`None`: killed, or no status reported). Once.
    pub async fn wait(&self) -> Option<u32> {
        self.exit_status().await
    }

    /// [`Self::wait`] without borrowing the process, so dropping it meanwhile still
    /// releases the channel. Once.
    pub fn exit_status(&self) -> impl Future<Output = Option<u32>> + Send + 'static {
        let rx = self.exit.lock().take();
        async move { rx?.await.ok().flatten() }
    }
}

fn io(message: impl Into<String>) -> IdeError {
    IdeError::new(ErrorKind::Io, message)
}

fn local_bind(bind: &str) -> &str {
    match bind {
        "localhost" => "127.0.0.1",
        "" => "0.0.0.0",
        b => b,
    }
}

/// Waits until `bind:port` can be bound, so a replacement session can take the same `LocalForward`.
async fn wait_until_port_free(bind: &str, port: u16) {
    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(2) {
        match tokio::net::TcpListener::bind((bind, port)).await {
            Ok(listener) => {
                drop(listener);
                return;
            }
            Err(_) => tokio::time::sleep(Duration::from_millis(10)).await,
        }
    }
}

/// A `LocalForward` listener: each connection goes through a `direct-tcpip` channel to
/// `host:port` from the SSH host, while the session lives.
async fn local_forward(listener: tokio::net::TcpListener, session: std::sync::Weak<Session>, host: String, port: u16) {
    while let Ok((mut socket, _)) = listener.accept().await {
        let Some(session) = session.upgrade().filter(|s| !s.is_closed()) else { return };
        let host = host.clone();
        tokio::spawn(async move {
            match session.direct_tcpip(&host, port).await {
                Ok(mut stream) => {
                    drop(session);
                    let _ = tokio::io::copy_bidirectional(&mut socket, &mut stream).await;
                }
                Err(e) => tracing::warn!("LocalForward: cannot open a channel to {host}:{port}: {e}"),
            }
        });
    }
}

/// A `RemoteForward` connection: accepted once `host:port` here answers, then copied both ways.
async fn remote_forward(channel: russh::Channel<Msg>, reply: client::ChannelOpenHandle, host: String, port: u16) {
    match tokio::net::TcpStream::connect((host.as_str(), port)).await {
        Ok(mut socket) => {
            reply.accept().await;
            let mut stream = channel.into_stream();
            let _ = tokio::io::copy_bidirectional(&mut socket, &mut stream).await;
        }
        Err(e) => {
            tracing::warn!("RemoteForward: cannot connect to {host}:{port}: {e}");
            reply.reject(russh::ChannelOpenFailure::ConnectFailed).await;
        }
    }
}

// --- connection ----------------------------------------------------------------

#[derive(Debug)]
enum HostKeyIssue {
    Unknown(Box<PublicKey>),
    Changed(usize),
}

pub struct Client {
    host: String,
    port: u16,
    known_hosts: PathBuf,
    host_key_policy: HostKeyPolicy,
    issue: Arc<Mutex<Option<HostKeyIssue>>>,
    /// The `RemoteForward`s whose connections this client accepts.
    remote_forwards: Arc<Mutex<Vec<PortForward>>>,
}

impl client::Handler for Client {
    type Error = russh::Error;

    async fn check_server_key(&mut self, key: &PublicKeyOrCertificate) -> Result<bool, Self::Error> {
        if self.host_key_policy == HostKeyPolicy::Off {
            return Ok(true);
        }
        let key = match key {
            PublicKeyOrCertificate::PublicKey { key, .. } => key.clone(),
            PublicKeyOrCertificate::Certificate(cert) => PublicKey::from(cert.public_key().clone()),
        };
        let issue = match known_hosts::check_known_hosts_path(&self.host, self.port, &key, &self.known_hosts) {
            Ok(true) => return Ok(true),
            Err(keys::Error::KeyChanged { line }) => HostKeyIssue::Changed(line),
            Ok(false) | Err(_) if self.host_key_policy == HostKeyPolicy::AcceptNew && self.learn(&key) => {
                return Ok(true);
            }
            Ok(false) | Err(_) => HostKeyIssue::Unknown(Box::new(key)),
        };
        *self.issue.lock() = Some(issue);
        Ok(false)
    }

    async fn server_channel_open_forwarded_tcpip(
        &mut self,
        channel: russh::Channel<Msg>,
        _connected_address: &str,
        connected_port: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: client::ChannelOpenHandle,
        _session: &mut client::Session,
    ) -> Result<(), Self::Error> {
        // Only a port this client asked the server to forward is accepted.
        let target = self
            .remote_forwards
            .lock()
            .iter()
            .find(|f| u32::from(f.port) == connected_port)
            .map(|f| (f.host.clone(), f.host_port));
        match target {
            Some((host, port)) => {
                tokio::spawn(remote_forward(channel, reply, host, port));
            }
            None => reply.reject(russh::ChannelOpenFailure::AdministrativelyProhibited).await,
        }
        Ok(())
    }
}

impl Client {
    fn learn(&self, key: &PublicKey) -> bool {
        if let Some(dir) = self.known_hosts.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        known_hosts::learn_known_hosts_path(&self.host, self.port, key, &self.known_hosts).is_ok()
    }
}

struct ProxyStream {
    child: tokio::process::Child,
    stdin: Option<tokio::process::ChildStdin>,
    stdout: Option<tokio::process::ChildStdout>,
    stderr: Arc<Mutex<Vec<u8>>>,
}

impl Drop for ProxyStream {
    fn drop(&mut self) {
        if let Some(pid) = self.child.id() {
            ide_core::process::kill_tree_of(pid);
        }
    }
}

impl tokio::io::AsyncRead for ProxyStream {
    fn poll_read(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        match self.stdout.as_mut() {
            Some(stdout) => std::pin::Pin::new(stdout).poll_read(cx, buf),
            None => std::task::Poll::Ready(Ok(())),
        }
    }
}

impl tokio::io::AsyncWrite for ProxyStream {
    fn poll_write(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        match self.stdin.as_mut() {
            Some(stdin) => std::pin::Pin::new(stdin).poll_write(cx, buf),
            None => std::task::Poll::Ready(Ok(0)),
        }
    }

    fn poll_flush(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        match self.stdin.as_mut() {
            Some(stdin) => std::pin::Pin::new(stdin).poll_flush(cx),
            None => std::task::Poll::Ready(Ok(())),
        }
    }

    fn poll_shutdown(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        if let Some(stdin) = self.stdin.as_mut()
            && let std::task::Poll::Pending = std::pin::Pin::new(stdin).poll_shutdown(cx)
        {
            return std::task::Poll::Pending;
        }
        self.stdin = None;
        std::task::Poll::Ready(Ok(()))
    }
}

fn spawn_proxy_command(command: &str) -> Result<ProxyStream, std::io::Error> {
    #[cfg(unix)]
    let mut cmd = {
        let mut c = tokio::process::Command::new("/bin/sh");
        c.arg("-c").arg(command);
        c
    };
    #[cfg(windows)]
    let mut cmd = {
        let mut c = tokio::process::Command::new("cmd");
        c.arg("/C").arg(command);
        c
    };
    ide_core::process::prepare(cmd.as_std_mut());
    ide_core::process::own_group(cmd.as_std_mut());
    cmd.stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    let mut child = cmd.spawn()?;
    let stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let stderr_buf = Arc::new(Mutex::new(Vec::new()));
    if let Some(mut stderr) = child.stderr.take() {
        let sink = stderr_buf.clone();
        tokio::spawn(async move {
            use tokio::io::AsyncReadExt;
            let mut chunk = [0u8; 1024];
            while let Ok(n) = stderr.read(&mut chunk).await {
                if n == 0 {
                    break;
                }
                let mut g = sink.lock();
                if g.len() < 4096 {
                    let take = (4096 - g.len()).min(n);
                    g.extend_from_slice(&chunk[..take]);
                }
            }
        });
    }
    Ok(ProxyStream { child, stdin, stdout, stderr: stderr_buf })
}

async fn connect_first_hop(hop: &Hop, proxy: Option<&Proxy>, known_hosts: &Path) -> Result<Connected, ConnectError> {
    if let Some(proxy) = proxy {
        let stream = proxy.connect(&hop.host, hop.port).await?;
        connect(hop, known_hosts, Some(stream)).await
    } else if let Some(command) = hop.proxy_command.as_deref() {
        let stream = spawn_proxy_command(command).map_err(|e| {
            ConnectError::Other(io(format!("cannot start ProxyCommand for {}:{}: {e}", hop.host, hop.port)))
        })?;
        let stderr = stream.stderr.clone();
        connect(hop, known_hosts, Some(stream)).await.map_err(|e| match e {
            ConnectError::Other(mut err) => {
                let detail = String::from_utf8_lossy(&stderr.lock()).trim().to_owned();
                if !detail.is_empty() {
                    err.message = format!("{}: {detail}", err.message);
                }
                ConnectError::Other(err)
            }
            other => other,
        })
    } else {
        connect::<tokio::net::TcpStream>(hop, known_hosts, None).await
    }
}

/// A hop's connection, and the `RemoteForward`s its client accepts.
type Connected = (Handle<Client>, Arc<Mutex<Vec<PortForward>>>);

async fn connect<S>(hop: &Hop, known_hosts: &Path, stream: Option<S>) -> Result<Connected, ConnectError>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    let config = Arc::new(client::Config {
        inactivity_timeout: None,
        keepalive_interval: Some(Duration::from_secs(10)),
        keepalive_max: 3,
        nodelay: true,
        preferred: hop.algorithms.preferred(),
        ..Default::default()
    });
    let issue = Arc::new(Mutex::new(None));
    let remote_forwards = Arc::new(Mutex::new(
        hop.forwards.iter().filter(|f| f.direction == ForwardDirection::Remote).cloned().collect::<Vec<_>>(),
    ));
    let effective_known_hosts = hop.known_hosts.as_deref().unwrap_or(known_hosts).to_owned();
    let handler = Client {
        host: hop.host.clone(),
        port: hop.port,
        known_hosts: effective_known_hosts,
        host_key_policy: hop.host_key_policy,
        issue: issue.clone(),
        remote_forwards: remote_forwards.clone(),
    };
    let result = match stream {
        None => client::connect(config, (hop.host.as_str(), hop.port), handler).await,
        Some(s) => client::connect_stream(config, s, handler).await,
    };
    result.map(|handle| (handle, remote_forwards)).map_err(|e| match issue.lock().take() {
        Some(HostKeyIssue::Unknown(key)) => ConnectError::UnknownHostKey(Box::new(UnknownHostKey {
            host: hop.host.clone(),
            port: hop.port,
            key: *key,
            known_hosts: hop.known_hosts.clone(),
        })),
        Some(HostKeyIssue::Changed(line)) => ConnectError::Other(IdeError::new(
            ErrorKind::PermissionDenied,
            format!(
                "SSH host key of {}:{} has changed (known_hosts line {line}); possible man-in-the-middle attack",
                hop.host, hop.port
            ),
        )),
        None => ConnectError::Other(io(match e {
            russh::Error::NoCommonAlgo { kind, theirs, .. } => no_common_algorithm(hop, kind, &theirs),
            e => format!("cannot connect to SSH host {}:{}: {e}", hop.host, hop.port),
        })),
    })
}

/// A server that only offers algorithms this client leaves out by default: which ones it
/// offers, and the `~/.ssh/config` line that allows them.
fn no_common_algorithm(hop: &Hop, kind: russh::AlgorithmKind, theirs: &[String]) -> String {
    let (what, option) = match kind {
        russh::AlgorithmKind::Kex => ("key exchange", Some("KexAlgorithms")),
        russh::AlgorithmKind::Key => ("host key", Some("HostKeyAlgorithms")),
        russh::AlgorithmKind::Cipher => ("cipher", Some("Ciphers")),
        russh::AlgorithmKind::Mac => ("MAC", Some("MACs")),
        russh::AlgorithmKind::Compression => ("compression", None),
    };
    let mut message = format!(
        "cannot connect to SSH host {}:{}: no matching {what} algorithm; the server offers {}",
        hop.host,
        hop.port,
        theirs.join(", ")
    );
    if let (Some(option), Some(first)) = (option, theirs.first()) {
        message.push_str(&format!(". To allow it, add `{option} +{first}` to this host's entry in ~/.ssh/config"));
    }
    message
}

// --- authentication ------------------------------------------------------------

fn denied(message: String) -> IdeError {
    IdeError::new(ErrorKind::PermissionDenied, message)
}

async fn rsa_hash(handle: &Handle<Client>) -> Option<HashAlg> {
    handle.best_supported_rsa_hash().await.ok().flatten().flatten()
}

async fn with_key(handle: &mut Handle<Client>, user: &str, key: keys::PrivateKey) -> IdeResult<client::AuthResult> {
    let key = PrivateKeyWithHashAlg::new(Arc::new(key), rsa_hash(handle).await);
    handle.authenticate_publickey(user, key).await.map_err(|e| io(e.to_string()))
}

fn auth_progress(result: &client::AuthResult) -> bool {
    matches!(result, client::AuthResult::Success | client::AuthResult::Failure { partial_success: true, .. })
}

/// What the agent's identities did: accepted (including partial success), or these keys refused.
enum AgentAuth {
    Accepted(client::AuthResult),
    Refused(Vec<PublicKey>),
}

/// Every identity of the running SSH agent, until one is accepted.
async fn with_agent(handle: &mut Handle<Client>, hop: &Hop) -> AgentAuth {
    let user = hop.user.as_str();
    let mut refused = Vec::new();
    let Some(socket) = hop.agent.socket() else { return AgentAuth::Refused(refused) };
    #[cfg(unix)]
    let agent = keys::agent::client::AgentClient::connect_uds(socket).await;
    #[cfg(windows)]
    let agent = keys::agent::client::AgentClient::connect_named_pipe(socket).await;
    let Ok(mut agent) = agent else { return AgentAuth::Refused(refused) };
    let Ok(identities) = agent.request_identities().await else { return AgentAuth::Refused(refused) };
    let hash = rsa_hash(handle).await;
    for id in identities {
        let ok = match id {
            keys::agent::AgentIdentity::PublicKey { key, .. } => {
                refused.push(key.clone());
                handle.authenticate_publickey_with(user, key, hash, &mut agent).await
            }
            keys::agent::AgentIdentity::Certificate { certificate, .. } => {
                handle.authenticate_certificate_with(user, certificate, hash, &mut agent).await
            }
        };
        if let Ok(result) = ok
            && auth_progress(&result)
        {
            return AgentAuth::Accepted(result);
        }
    }
    AgentAuth::Refused(refused)
}

/// The public key of identity file `path`, read without its passphrase: an OpenSSH key file keeps
/// it in the clear, an older PEM key has it in `<path>.pub`.
fn identity_public_key(path: &Path) -> Option<PublicKey> {
    if let Some(key) = std::fs::read(path).ok().and_then(|text| keys::PrivateKey::from_openssh(text).ok()) {
        return Some(key.public_key().clone());
    }
    let mut public = path.as_os_str().to_owned();
    public.push(".pub");
    keys::load_public_key(PathBuf::from(public)).ok()
}

/// Whether the agent already offered (and the server refused) the key of identity file `path`:
/// `ssh` doesn't try such a key again, so a few keys don't use up the server's `MaxAuthTries`.
pub(crate) fn offered_by_agent(path: &Path, refused: &[PublicKey]) -> bool {
    identity_public_key(path).is_some_and(|key| refused.iter().any(|r| r.key_data() == key.key_data()))
}

/// An encrypted identity file after trying to open it.
enum Unlocked {
    Key(Box<keys::PrivateKey>),
    /// The user cancelled or gave a wrong passphrase three times: on to the next key.
    Skipped,
    /// No passphrase is known and nobody can be asked.
    Locked,
}

/// Opens encrypted identity file `path` with a known passphrase (or `secret`), else asks for it.
/// With `keychain` (`UseKeychain yes` on macOS), the passphrase `ssh` saved in the login Keychain
/// is tried before asking.
async fn unlock(
    path: &Path,
    secret: Option<&str>,
    keychain: bool,
    keys: Option<&dyn KeyPassphrases>,
    waited: &UserWait,
) -> Unlocked {
    let known = keys.map(|k| k.known(path)).unwrap_or_default();
    let opened = |passphrase: &str| {
        let key = load_key(path, Some(passphrase)).ok()?;
        if let Some(keys) = keys {
            keys.unlocked(path, passphrase, false);
        }
        Some(Unlocked::Key(Box::new(key)))
    };
    if let Some(found) = known.iter().map(String::as_str).chain(secret).find_map(opened) {
        return found;
    }
    if keychain {
        // macOS may ask the user to allow reading `ssh`'s item: that wait isn't connect time.
        let key = path.to_owned();
        let read = tokio::task::spawn_blocking(move || crate::secrets::openssh_keychain_passphrase(&key));
        if let Some(found) = waited.answer(read).await.ok().flatten().as_deref().and_then(opened) {
            return found;
        }
    }
    let Some(keys) = keys else { return Unlocked::Locked };
    for attempt in 0..PASSPHRASE_TRIES {
        let Some(question) = keys.ask(path, attempt > 0) else { return Unlocked::Locked };
        let Some((passphrase, save)) = waited.answer(question).await else { return Unlocked::Skipped };
        if let Ok(key) = load_key(path, Some(&passphrase)) {
            keys.unlocked(path, &passphrase, save);
            return Unlocked::Key(Box::new(key));
        }
    }
    Unlocked::Skipped
}

async fn authenticate(
    handle: &mut Handle<Client>,
    hop: &Hop,
    mode: SshAuth,
    key_file: &str,
    secret: Option<&str>,
    passphrases: Option<&dyn KeyPassphrases>,
    waited: &UserWait,
) -> IdeResult<client::AuthResult> {
    let user = hop.user.as_str();
    let failed = || denied(format!("SSH authentication failed for {}", hop.label()));
    match mode {
        SshAuth::Password => {
            let Some(password) = secret else {
                return Err(denied(format!("SSH password required for {}", hop.label())));
            };
            handle.authenticate_password(user, password).await.map_err(|e| io(e.to_string()))
        }
        SshAuth::KeyPair => {
            if key_file.trim().is_empty() {
                return Err(IdeError::invalid("SSH private key file is not set"));
            }
            let path = expand(key_file.trim());
            let key = load_key(&path, secret)?;
            with_key(handle, user, key).await
        }
        SshAuth::OpenSsh => {
            if let Ok(result) = handle.authenticate_none(user).await {
                if auth_progress(&result) {
                    return Ok(result);
                }
                #[cfg(target_os = "macos")]
                if let client::AuthResult::Failure { remaining_methods, .. } = result
                    && let Some(auth) = gssapi::authenticate(handle, hop, &remaining_methods).await?
                {
                    return Ok(auth);
                }
            }
            let refused = match with_agent(handle, hop).await {
                AgentAuth::Accepted(result) => return Ok(result),
                AgentAuth::Refused(keys) => keys,
            };
            let files: Vec<PathBuf> = if hop.identity_files.is_empty() {
                home().map(|h| DEFAULT_IDENTITIES.iter().map(|n| h.join(".ssh").join(n)).collect()).unwrap_or_default()
            } else {
                hop.identity_files.iter().map(|p| expand(&p.to_string_lossy())).collect()
            };
            let mut locked: Option<PathBuf> = None;
            for path in files.iter().filter(|p| p.is_file()) {
                if offered_by_agent(path, &refused) {
                    continue;
                }
                let key = match load_key(path, None) {
                    Ok(key) => key,
                    Err(e) if e.kind == ErrorKind::PermissionDenied => {
                        // Each encrypted key is opened (or asked for) in turn; a skipped one moves on.
                        let keychain = hop.use_keychain && cfg!(target_os = "macos");
                        match unlock(path, secret, keychain, passphrases, waited).await {
                            Unlocked::Key(key) => *key,
                            Unlocked::Skipped => continue,
                            Unlocked::Locked => {
                                locked = locked.or(Some(path.clone()));
                                continue;
                            }
                        }
                    }
                    Err(e) => {
                        tracing::warn!("SSH key {}: {}", path.display(), e.message);
                        continue;
                    }
                };
                let result = with_key(handle, user, key).await?;
                if auth_progress(&result) {
                    return Ok(result);
                }
            }
            match locked {
                // An encrypted key could not be tried: ask for its passphrase.
                Some(path) if secret.is_none() => {
                    Err(denied(format!("SSH key passphrase required for {}", path.display())))
                }
                _ => Err(failed()),
            }
        }
    }
}

/// Loads a private key; an encrypted key without (or with a wrong) passphrase is `PermissionDenied`.
fn load_key(path: &Path, passphrase: Option<&str>) -> IdeResult<keys::PrivateKey> {
    match keys::load_secret_key(path, passphrase) {
        Ok(k) => Ok(k),
        Err(keys::Error::KeyIsEncrypted) => Err(denied(format!("SSH key passphrase required for {}", path.display()))),
        Err(e) if passphrase.is_some() => {
            Err(denied(format!("cannot decrypt SSH key {} (wrong passphrase?): {e}", path.display())))
        }
        Err(e) => Err(IdeError::invalid(format!("cannot read SSH key {}: {e}", path.display()))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use russh::server::Server as _;

    fn fixture(name: &str) -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/ssh").join(name)
    }

    #[test]
    fn identity_files_the_agent_offered_are_recognised_without_their_passphrase() {
        let client = keys::load_secret_key(fixture("client"), None).unwrap().public_key().clone();
        // An encrypted OpenSSH key file keeps its public key in the clear.
        assert!(offered_by_agent(&fixture("client-locked"), std::slice::from_ref(&client)));
        assert!(offered_by_agent(&fixture("client"), std::slice::from_ref(&client)));
        assert!(!offered_by_agent(&fixture("locked"), &[client]));
        assert!(!offered_by_agent(&fixture("client-locked"), &[]));
    }

    #[test]
    fn a_pem_key_is_recognised_by_its_pub_file() {
        let dir = tempfile::tempdir().unwrap();
        let client = keys::load_secret_key(fixture("client"), None).unwrap().public_key().clone();
        let key = dir.path().join("id_rsa");
        std::fs::write(&key, "-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\n").unwrap();
        assert!(!offered_by_agent(&key, std::slice::from_ref(&client)));
        std::fs::write(dir.path().join("id_rsa.pub"), client.to_openssh().unwrap()).unwrap();
        assert!(offered_by_agent(&key, &[client]));
    }

    #[tokio::test]
    async fn waiting_for_the_user_does_not_count_towards_the_connect_timeout() {
        let waited = UserWait::default();
        let start = Instant::now();
        assert_eq!(waited.deadline(start), Some(start + CONNECT_TIMEOUT));
        let answered = waited
            .answer(async {
                assert_eq!(waited.deadline(start), None, "no deadline while the user is asked");
                tokio::time::sleep(Duration::from_millis(30)).await;
            })
            .await;
        assert_eq!(answered, ());
        assert!(waited.deadline(start).unwrap() >= start + CONNECT_TIMEOUT + Duration::from_millis(30));
    }

    #[tokio::test(start_paused = true)]
    async fn user_wait_preserves_the_remaining_connection_budget() {
        let waited = UserWait::default();
        let start = Instant::now();
        tokio::time::sleep(Duration::from_secs(20)).await;
        waited.answer(tokio::time::sleep(Duration::from_secs(120))).await;
        let deadline = waited.deadline(start).unwrap();
        assert!(deadline > Instant::now() + Duration::from_secs(24));
        assert!(deadline <= Instant::now() + Duration::from_secs(25));
        tokio::time::sleep(Duration::from_secs(26)).await;
        assert!(deadline <= Instant::now());
    }

    /// SSH server that keeps a gzip upload channel open so `wait` cannot hide a write/eof error.
    #[derive(Clone)]
    struct UploadSshd {
        exec_log: Arc<Mutex<Vec<String>>>,
    }

    impl russh::server::Server for UploadSshd {
        type Handler = UploadSshd;
        fn new_client(&mut self, _: Option<std::net::SocketAddr>) -> UploadSshd {
            self.clone()
        }
    }

    impl russh::server::Handler for UploadSshd {
        type Error = russh::Error;

        async fn auth_password(&mut self, user: &str, password: &str) -> Result<russh::server::Auth, Self::Error> {
            Ok(if user == "dev" && password == "secret" {
                russh::server::Auth::Accept
            } else {
                russh::server::Auth::reject()
            })
        }

        async fn channel_open_session(
            &mut self,
            _channel: russh::Channel<russh::server::Msg>,
            reply: russh::server::ChannelOpenHandle,
            _session: &mut russh::server::Session,
        ) -> Result<(), Self::Error> {
            reply.accept().await;
            Ok(())
        }

        async fn exec_request(
            &mut self,
            channel: russh::ChannelId,
            data: &[u8],
            session: &mut russh::server::Session,
        ) -> Result<(), Self::Error> {
            let command = String::from_utf8_lossy(data).into_owned();
            self.exec_log.lock().push(command.clone());
            session.channel_success(channel)?;
            if command.contains("gzip -dc") {
                return Ok(());
            }
            session.exit_status_request(channel, 0)?;
            session.eof(channel)?;
            session.close(channel)?;
            Ok(())
        }
    }

    async fn upload_sshd(exec_log: Arc<Mutex<Vec<String>>>) -> u16 {
        let config = Arc::new(russh::server::Config {
            keys: vec![keys::decode_secret_key(include_str!("../tests/fixtures/ssh/host"), None).unwrap()],
            auth_rejection_time: Duration::from_millis(10),
            auth_rejection_time_initial: Some(Duration::ZERO),
            ..Default::default()
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let mut server = UploadSshd { exec_log };
        tokio::spawn(async move {
            let _ = server.run_on_socket(config, &listener).await;
        });
        port
    }

    async fn connect_upload_sshd(port: u16, known_hosts: PathBuf) -> Session {
        let files = SshFiles { known_hosts: known_hosts.clone(), config: None };
        let target = SshTarget {
            host: "127.0.0.1".into(),
            port: Some(port),
            user: "dev".into(),
            auth: SshAuth::Password,
            ..Default::default()
        };
        match Session::connect(&target, Some("secret"), &files).await {
            Err(ConnectError::UnknownHostKey(k)) => {
                k.trust(&known_hosts).unwrap();
                Session::connect(&target, Some("secret"), &files).await.unwrap()
            }
            other => other.unwrap(),
        }
    }

    async fn wait_for_command(log: &Mutex<Vec<String>>, needle: &str) -> Vec<String> {
        let start = Instant::now();
        loop {
            let commands = log.lock().clone();
            if commands.iter().any(|c| c.contains(needle)) {
                return commands;
            }
            assert!(start.elapsed() < Duration::from_secs(2), "timed out waiting for {needle}, got: {commands:?}");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    fn assert_removed_own_part(commands: &[String], own: &str, other: &str) {
        assert!(
            commands.iter().any(|c| c.contains("rm -f") && c.contains(own)),
            "expected rm of the failed upload's .part {own}, got: {commands:?}"
        );
        assert!(
            !commands.iter().any(|c| c.contains("rm -f") && c.contains(other)),
            "must not rm another upload's .part {other}, got: {commands:?}"
        );
    }

    /// A write or eof error must still drop this upload's `.part`, and leave any other `.part` alone.
    #[tokio::test]
    async fn a_write_or_eof_failure_removes_its_own_partial_file() {
        let tmp = tempfile::tempdir().unwrap();
        let exec_log = Arc::new(Mutex::new(Vec::new()));
        let port = upload_sshd(exec_log.clone()).await;
        let session = connect_upload_sshd(port, tmp.path().join("known_hosts")).await;
        let other = "openidea-server.other-1-2.part";
        let data = b"server binary bytes";

        let write_part = "/home/dev/.openidea/server/0.1.60/build/openidea-server.writefail-4242-99.part";
        FAIL_UPLOAD_WRITE.store(true, std::sync::atomic::Ordering::SeqCst);
        let err = tokio::time::timeout(Duration::from_secs(10), session.put(write_part, data))
            .await
            .expect("the upload must end when the write fails")
            .unwrap_err();
        assert!(err.message.contains("test write failure"), "{}", err.message);
        wait_for_command(&exec_log, "openidea-server.writefail-4242-99.part").await;
        let commands = wait_for_command(&exec_log, "rm -f").await;
        assert_removed_own_part(&commands, "openidea-server.writefail-4242-99.part", other);

        exec_log.lock().clear();
        let eof_part = "/home/dev/.openidea/server/0.1.60/build/openidea-server.eoffail-4242-99.part";
        FAIL_UPLOAD_EOF.store(true, std::sync::atomic::Ordering::SeqCst);
        let err = tokio::time::timeout(Duration::from_secs(10), session.put(eof_part, data))
            .await
            .expect("the upload must end when eof fails")
            .unwrap_err();
        assert!(err.message.contains("test eof failure"), "{}", err.message);
        wait_for_command(&exec_log, "openidea-server.eoffail-4242-99.part").await;
        let commands = wait_for_command(&exec_log, "rm -f").await;
        assert_removed_own_part(&commands, "openidea-server.eoffail-4242-99.part", other);
    }

    #[derive(Clone, Default)]
    struct ExecBoundedSshd {
        hanging: std::collections::HashSet<russh::ChannelId>,
    }

    impl russh::server::Server for ExecBoundedSshd {
        type Handler = ExecBoundedSshd;
        fn new_client(&mut self, _: Option<std::net::SocketAddr>) -> ExecBoundedSshd {
            ExecBoundedSshd::default()
        }
    }

    impl russh::server::Handler for ExecBoundedSshd {
        type Error = russh::Error;

        async fn auth_password(&mut self, user: &str, password: &str) -> Result<russh::server::Auth, Self::Error> {
            Ok(if user == "dev" && password == "secret" {
                russh::server::Auth::Accept
            } else {
                russh::server::Auth::reject()
            })
        }

        async fn channel_open_session(
            &mut self,
            _channel: russh::Channel<russh::server::Msg>,
            reply: russh::server::ChannelOpenHandle,
            _session: &mut russh::server::Session,
        ) -> Result<(), Self::Error> {
            reply.accept().await;
            Ok(())
        }

        async fn exec_request(
            &mut self,
            channel: russh::ChannelId,
            data: &[u8],
            session: &mut russh::server::Session,
        ) -> Result<(), Self::Error> {
            let cmd = String::from_utf8_lossy(data);
            session.channel_success(channel)?;
            if cmd.contains("early-exit") {
                session.extended_data(channel, 1, b"nope".to_vec())?;
                session.exit_status_request(channel, 42)?;
                session.eof(channel)?;
                session.close(channel)?;
            } else if cmd.contains("hang") {
                self.hanging.insert(channel);
            }
            Ok(())
        }

        async fn data(
            &mut self,
            channel: russh::ChannelId,
            data: &[u8],
            session: &mut russh::server::Session,
        ) -> Result<(), Self::Error> {
            // Echo stdin back immediately to test full-duplex streaming without window deadlock.
            session.data(channel, data.to_vec())?;
            Ok(())
        }

        async fn channel_eof(
            &mut self,
            channel: russh::ChannelId,
            session: &mut russh::server::Session,
        ) -> Result<(), Self::Error> {
            if self.hanging.contains(&channel) {
                return Ok(());
            }
            session.exit_status_request(channel, 0)?;
            session.eof(channel)?;
            session.close(channel)?;
            Ok(())
        }
    }

    #[tokio::test]
    async fn exec_bounded_handles_large_stdin_early_exit_truncation_and_cancel() {
        let tmp = tempfile::tempdir().unwrap();
        let config = Arc::new(russh::server::Config {
            keys: vec![keys::decode_secret_key(include_str!("../tests/fixtures/ssh/host"), None).unwrap()],
            auth_rejection_time: Duration::from_millis(10),
            auth_rejection_time_initial: Some(Duration::ZERO),
            ..Default::default()
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let mut server = ExecBoundedSshd::default();
        tokio::spawn(async move {
            let _ = server.run_on_socket(config, &listener).await;
        });

        let session = connect_upload_sshd(port, tmp.path().join("known_hosts")).await;
        let payload = vec![b'A'; 512 * 1024];

        // 1. Large full-duplex echo with output cap must not deadlock and must truncate cleanly.
        let cancel = ide_core::CancellationToken::new();
        let out = tokio::time::timeout(
            Duration::from_secs(10),
            session.exec_bounded("echo-stdin", Some(&payload), true, 128 * 1024, &cancel),
        )
        .await
        .expect("large full-duplex stdin must not deadlock")
        .unwrap();
        assert_eq!(out.code, Some(0));
        assert_eq!(out.stdout.len(), 128 * 1024);
        assert!(out.truncated);

        // 2. Command exiting immediately without draining large stdin must still return its exit code.
        let out = tokio::time::timeout(
            Duration::from_secs(10),
            session.exec_bounded("early-exit", Some(&payload), true, 64 * 1024, &cancel),
        )
        .await
        .expect("early exit with large stdin must not deadlock")
        .unwrap();
        assert_eq!(out.code, Some(42));
        assert_eq!(out.stderr, b"nope");

        // 3. Cancellation terminates a hanging remote command promptly.
        let cancel = ide_core::CancellationToken::new();
        let cancel_trigger = cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(50)).await;
            cancel_trigger.cancel();
        });
        let err =
            tokio::time::timeout(Duration::from_secs(5), session.exec_bounded("hang", None, true, 64 * 1024, &cancel))
                .await
                .expect("cancel must interrupt hanging exec")
                .unwrap_err();
        assert_eq!(err.kind, ErrorKind::Cancelled);
    }
}
