//! Sessions against an in-process russh server that runs commands (a canned
//! reply) and forwards `direct-tcpip` channels to a local echo server.

use ide_core::IdeError;
use ide_core::error::ErrorKind;
use ide_core::proxy_settings::ProxyKind;
use ide_core::remote_settings::{SshAuth, SshConfiguration, SshProxy, SshProxyKind};
use ide_ssh::session::{KeyPassphrases, PromptAnswer};
use ide_ssh::{ConnectError, Output, Proxy, Session, SshFiles, SshManager, SshTarget, Tunnel};
use parking_lot::Mutex;
use russh::keys::{PrivateKey, PublicKey, decode_secret_key};
use russh::server::{self, Auth, ChannelOpenHandle, Msg, Server as _, Session as ServerSession};
use russh::{Channel, ChannelId};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

fn fixture(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/ssh").join(name)
}

fn key(name: &str, passphrase: Option<&str>) -> PrivateKey {
    decode_secret_key(&std::fs::read_to_string(fixture(name)).unwrap(), passphrase).unwrap()
}

#[derive(Clone)]
struct Sshd {
    client_key: PublicKey,
    locked_key: PublicKey,
    key_accepted: bool,
    forwards: std::collections::HashMap<u32, tokio::task::AbortHandle>,
    exec_log: Arc<Mutex<Vec<String>>>,
    opening: Arc<Opening>,
}

/// How the server answers requests for a session channel, and how many of those it has open.
#[derive(Default)]
struct Opening {
    allowed: tokio::sync::RwLock<()>,
    open: std::sync::atomic::AtomicIsize,
}

impl server::Server for Sshd {
    type Handler = Sshd;
    fn new_client(&mut self, _: Option<std::net::SocketAddr>) -> Sshd {
        self.clone()
    }
}

impl server::Handler for Sshd {
    type Error = russh::Error;

    async fn auth_none(&mut self, user: &str) -> Result<Auth, Self::Error> {
        use russh::MethodKind::{GssapiWithMic, PublicKey};
        Ok(match user {
            "coder" => Auth::Accept,
            "kerberos" | "fallback" => {
                let methods = if user == "kerberos" { &[GssapiWithMic][..] } else { &[GssapiWithMic, PublicKey][..] };
                Auth::Reject { proceed_with_methods: Some(methods.into()), partial_success: false }
            }
            _ => Auth::reject(),
        })
    }

    async fn auth_password(&mut self, user: &str, password: &str) -> Result<Auth, Self::Error> {
        Ok(if (user == "dev" || (user == "two-factor" && self.key_accepted)) && password == "secret" {
            Auth::Accept
        } else {
            Auth::reject()
        })
    }

    async fn auth_publickey(&mut self, user: &str, key: server::VerifiedPublicKey<'_>) -> Result<Auth, Self::Error> {
        if user == "two-factor"
            && (key.public_key.key_data() == self.client_key.key_data()
                || key.public_key.key_data() == self.locked_key.key_data())
        {
            self.key_accepted = true;
            return Ok(Auth::Reject {
                proceed_with_methods: Some([russh::MethodKind::Password].as_slice().into()),
                partial_success: true,
            });
        }
        let accept = matches!(user, "dev" | "fallback") && key.public_key.key_data() == self.client_key.key_data();
        Ok(if accept { Auth::Accept } else { Auth::reject() })
    }

    async fn channel_open_session(
        &mut self,
        _channel: Channel<Msg>,
        reply: ChannelOpenHandle,
        _session: &mut ServerSession,
    ) -> Result<(), Self::Error> {
        let _allowed = self.opening.allowed.read().await;
        self.opening.open.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        reply.accept().await;
        Ok(())
    }

    async fn channel_close(&mut self, _: ChannelId, _: &mut ServerSession) -> Result<(), Self::Error> {
        self.opening.open.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
        Ok(())
    }

    /// `ran: <command as sent>` on stdout, `oops` on stderr, exit status 3. `linger` exits but keeps
    /// the channel open, as when a child it started still holds stdout.
    async fn exec_request(
        &mut self,
        channel: ChannelId,
        data: &[u8],
        session: &mut ServerSession,
    ) -> Result<(), Self::Error> {
        self.exec_log.lock().push(String::from_utf8_lossy(data).into_owned());
        session.channel_success(channel)?;
        session.data(channel, format!("ran: {}", String::from_utf8_lossy(data)).into_bytes())?;
        session.extended_data(channel, 1, b"oops".to_vec())?;
        session.exit_status_request(channel, 3)?;
        if data != b"sh -c 'linger'" {
            session.eof(channel)?;
            session.close(channel)?;
        }
        Ok(())
    }

    async fn channel_open_direct_tcpip(
        &mut self,
        channel: Channel<Msg>,
        host: &str,
        port: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: ChannelOpenHandle,
        _session: &mut ServerSession,
    ) -> Result<(), Self::Error> {
        let Ok(mut upstream) = TcpStream::connect((host, port as u16)).await else {
            return Ok(());
        };
        reply.accept().await;
        tokio::spawn(async move {
            let mut stream = channel.into_stream();
            let _ = tokio::io::copy_bidirectional(&mut stream, &mut upstream).await;
        });
        Ok(())
    }

    /// `RemoteForward`: listens on 127.0.0.1:`port` and forwards each connection back to the client.
    async fn tcpip_forward(
        &mut self,
        address: &str,
        port: &mut u32,
        session: &mut ServerSession,
    ) -> Result<bool, Self::Error> {
        let Ok(listener) = TcpListener::bind(("127.0.0.1", *port as u16)).await else { return Ok(false) };
        *port = u32::from(listener.local_addr()?.port());
        let (handle, address, port) = (session.handle(), address.to_owned(), *port);
        // Cancelling stops accepting; a channel being opened for an accepted connection finishes
        // opening (or is refused by the client), as in sshd. Aborting it half-way through left
        // the server's session waiting for an answer it then failed on, closing the connection.
        let task = tokio::spawn(async move {
            while let Ok((mut socket, peer)) = listener.accept().await {
                let (handle, address) = (handle.clone(), address.clone());
                tokio::spawn(async move {
                    let Ok(channel) =
                        handle.channel_open_forwarded_tcpip(address, port, "127.0.0.1", u32::from(peer.port())).await
                    else {
                        return;
                    };
                    let mut stream = channel.into_stream();
                    let _ = tokio::io::copy_bidirectional(&mut stream, &mut socket).await;
                });
            }
        });
        self.forwards.insert(port, task.abort_handle());
        Ok(true)
    }

    async fn cancel_tcpip_forward(&mut self, _: &str, port: u32, _: &mut ServerSession) -> Result<bool, Self::Error> {
        let Some(task) = self.forwards.remove(&port) else { return Ok(false) };
        task.abort();
        Ok(true)
    }
}

/// Echo server standing in for a remote service.
async fn echo() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((mut s, _)) = listener.accept().await {
            tokio::spawn(async move {
                let (mut r, mut w) = s.split();
                let _ = tokio::io::copy(&mut r, &mut w).await;
            });
        }
    });
    port
}

async fn sshd(exec_log: Arc<Mutex<Vec<String>>>, opening: Arc<Opening>) -> u16 {
    let config = Arc::new(server::Config {
        keys: vec![key("host", None)],
        auth_rejection_time: std::time::Duration::from_millis(10),
        auth_rejection_time_initial: Some(std::time::Duration::ZERO),
        ..Default::default()
    });
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let mut server = Sshd {
        client_key: key("client", None).public_key().clone(),
        locked_key: key("locked", Some("pw")).public_key().clone(),
        key_accepted: false,
        forwards: Default::default(),
        exec_log,
        opening,
    };
    tokio::spawn(async move {
        let _ = server.run_on_socket(config, &listener).await;
    });
    port
}

struct Env {
    _tmp: tempfile::TempDir,
    files: SshFiles,
    ssh_port: u16,
    echo_port: u16,
    exec_log: Arc<Mutex<Vec<String>>>,
    opening: Arc<Opening>,
}

async fn env() -> Env {
    let tmp = tempfile::tempdir().unwrap();
    let files = SshFiles { known_hosts: tmp.path().join("known_hosts"), config: None };
    let exec_log = Arc::new(Mutex::new(Vec::new()));
    let opening = Arc::<Opening>::default();
    let ssh_port = sshd(exec_log.clone(), opening.clone()).await;
    Env { files, _tmp: tmp, ssh_port, echo_port: echo().await, exec_log, opening }
}

impl Env {
    fn target(&self, auth: SshAuth) -> SshTarget {
        SshTarget {
            host: "127.0.0.1".into(),
            port: Some(self.ssh_port),
            user: "dev".into(),
            auth,
            ..Default::default()
        }
    }

    async fn connect(&self, target: &SshTarget, secret: Option<&str>) -> Result<Session, ConnectError> {
        Session::connect(target, secret, &self.files).await
    }

    /// Trusts the server's key on the first connection, as the UI does.
    async fn connect_trusted(&self, target: &SshTarget, secret: Option<&str>) -> Result<Session, ConnectError> {
        match self.connect(target, secret).await {
            Err(ConnectError::UnknownHostKey(k)) => {
                k.trust(&self.files.known_hosts).unwrap();
                self.connect(target, secret).await
            }
            other => other,
        }
    }
}

async fn round_trip(t: &Tunnel) {
    let mut s = TcpStream::connect(("127.0.0.1", t.port())).await.unwrap();
    s.write_all(b"SELECT 1").await.unwrap();
    let mut buf = [0u8; 8];
    s.read_exact(&mut buf).await.unwrap();
    assert_eq!(&buf, b"SELECT 1");
}

fn denied(r: Result<Session, ConnectError>) -> String {
    match r {
        Err(ConnectError::Other(e)) if e.kind == ErrorKind::PermissionDenied => e.message,
        Err(ConnectError::Other(e)) => panic!("expected permission denied, got {e:?}"),
        Err(ConnectError::UnknownHostKey(k)) => panic!("unexpected unknown host key {}", k.fingerprint()),
        Ok(_) => panic!("expected permission denied, connected"),
    }
}

#[tokio::test]
async fn unknown_host_key_must_be_trusted_and_changed_key_is_refused() {
    let env = env().await;
    let target = env.target(SshAuth::Password);
    let Err(ConnectError::UnknownHostKey(k)) = env.connect(&target, Some("secret")).await else {
        panic!("expected an unknown host key");
    };
    assert!(k.fingerprint().starts_with("ssh-ed25519 SHA256:"), "{}", k.fingerprint());
    assert!(k.error().message.starts_with("Unknown SSH host key for 127.0.0.1:"));
    k.trust(&env.files.known_hosts).unwrap();
    assert!(env.connect(&target, Some("secret")).await.is_ok());

    // Another key recorded for the same host: refused, never offered for trust.
    let other = key("client", None).public_key().to_openssh().unwrap();
    std::fs::write(&env.files.known_hosts, format!("[127.0.0.1]:{} {other}\n", env.ssh_port)).unwrap();
    let msg = denied(env.connect(&target, Some("secret")).await);
    assert!(msg.contains("has changed"), "{msg}");
}

#[tokio::test]
async fn password_authentication_and_forwarding() {
    let env = env().await;
    let target = env.target(SshAuth::Password);
    let session = Arc::new(env.connect_trusted(&target, Some("secret")).await.ok().unwrap());
    let tunnel = Tunnel::open(session.clone(), "127.0.0.1", env.echo_port).await.unwrap();
    round_trip(&tunnel).await;
    round_trip(&tunnel).await;
    assert!(!tunnel.is_closed());

    assert!(denied(env.connect(&target, None).await).starts_with("SSH password required"));
    assert!(denied(env.connect(&target, Some("wrong")).await).starts_with("SSH authentication failed"));

    let closed = TcpListener::bind("127.0.0.1:0").await.unwrap().local_addr().unwrap().port();
    let Err(e) = Tunnel::open(session, "127.0.0.1", closed).await else { panic!("expected an error") };
    assert!(e.message.contains(&format!("cannot reach 127.0.0.1:{closed}")), "{}", e.message);
}

#[tokio::test]
async fn command_tunnel_runs_the_command_per_connection() {
    let env = env().await;
    let session = Arc::new(env.connect_trusted(&env.target(SshAuth::Password), Some("secret")).await.ok().unwrap());
    let tunnel = Tunnel::command(session, "docker system dial-stdio").await.unwrap();
    for _ in 0..2 {
        let mut s = TcpStream::connect(("127.0.0.1", tunnel.port())).await.unwrap();
        let mut out = String::new();
        s.read_to_string(&mut out).await.unwrap();
        assert_eq!(out, "ran: sh -c 'docker system dial-stdio'");
    }
}

#[tokio::test]
async fn forwarding_keeps_the_port_number_when_it_is_free() {
    let env = env().await;
    let target = env.target(SshAuth::Password);
    let session = Arc::new(env.connect_trusted(&target, Some("secret")).await.ok().unwrap());
    let free = TcpListener::bind("127.0.0.1:0").await.unwrap().local_addr().unwrap().port();
    let tunnel = Tunnel::listen_on(session.clone(), Some(free), "127.0.0.1", env.echo_port).await.unwrap();
    assert_eq!(tunnel.port(), free);
    round_trip(&tunnel).await;
    // Taken here: another free port.
    let other = Tunnel::listen_on(session, Some(free), "127.0.0.1", env.echo_port).await.unwrap();
    assert_ne!(other.port(), free);
    round_trip(&other).await;
}

#[tokio::test]
async fn dropping_a_tunnel_closes_active_connections() {
    let env = env().await;
    let session = Arc::new(env.connect_trusted(&env.target(SshAuth::Password), Some("secret")).await.ok().unwrap());
    let tunnel = Tunnel::listen(session.clone(), "127.0.0.1", env.echo_port).await.unwrap();
    let mut socket = TcpStream::connect(("127.0.0.1", tunnel.port())).await.unwrap();
    socket.write_all(b"ping").await.unwrap();
    let mut reply = [0; 4];
    socket.read_exact(&mut reply).await.unwrap();
    assert_eq!(&reply, b"ping");
    drop(tunnel);
    let mut byte = [0];
    assert_eq!(
        tokio::time::timeout(std::time::Duration::from_secs(5), socket.read(&mut byte)).await.unwrap().unwrap(),
        0
    );
    assert!(!session.is_closed());
}

#[tokio::test]
async fn closing_a_tunnel_lets_go_of_the_session_and_its_connections() {
    let env = env().await;
    let session = Arc::new(env.connect_trusted(&env.target(SshAuth::Password), Some("secret")).await.ok().unwrap());
    let tunnel = Tunnel::listen(session.clone(), "127.0.0.1", env.echo_port).await.unwrap();
    let port = tunnel.port();
    let mut socket = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    socket.write_all(b"ping").await.unwrap();
    let mut reply = [0; 4];
    socket.read_exact(&mut reply).await.unwrap();
    assert!(Arc::strong_count(&session) > 2, "the tunnel and its connection hold the session");

    tunnel.close().await;
    // Nothing is left behind to wait for: only this test holds the session now.
    assert_eq!(Arc::strong_count(&session), 1);
    let mut byte = [0];
    assert_eq!(socket.read(&mut byte).await.unwrap(), 0);
    assert!(TcpStream::connect(("127.0.0.1", port)).await.is_err());
    assert!(!session.is_closed());
}

#[tokio::test]
async fn closing_an_idle_tunnel_returns_at_once() {
    let env = env().await;
    let session = Arc::new(env.connect_trusted(&env.target(SshAuth::Password), Some("secret")).await.ok().unwrap());
    let tunnel = Tunnel::command(session.clone(), "docker system dial-stdio").await.unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(5), tunnel.close()).await.unwrap();
    assert_eq!(Arc::strong_count(&session), 1);
}

#[tokio::test]
async fn key_pair_authentication_with_and_without_passphrase() {
    let env = env().await;
    let target = SshTarget { key_file: fixture("client").to_string_lossy().into(), ..env.target(SshAuth::KeyPair) };
    assert!(env.connect_trusted(&target, None).await.is_ok());

    // An encrypted key the server does not accept: passphrase first, then the key is refused.
    let locked = SshTarget { key_file: fixture("locked").to_string_lossy().into(), ..target.clone() };
    assert!(denied(env.connect(&locked, None).await).starts_with("SSH key passphrase required"));
    assert!(denied(env.connect(&locked, Some("nope")).await).contains("wrong passphrase"));
    assert!(denied(env.connect(&locked, Some("pw")).await).starts_with("SSH authentication failed"));
}

/// Passphrases known up front, and the answers given to each prompt in turn.
#[derive(Default)]
struct Passphrases {
    known: Vec<(PathBuf, &'static str)>,
    answers: Mutex<std::collections::VecDeque<Option<&'static str>>>,
    asked: Mutex<Vec<(String, bool)>>,
    unlocked: Mutex<Vec<String>>,
}

fn file_name(key: &Path) -> String {
    key.file_name().unwrap().to_string_lossy().into_owned()
}

impl KeyPassphrases for Passphrases {
    fn known(&self, key: &Path) -> Vec<String> {
        self.known.iter().filter(|(k, _)| k == key).map(|(_, p)| (*p).to_owned()).collect()
    }

    fn ask(&self, key: &Path, retry: bool) -> Option<PromptAnswer> {
        self.asked.lock().push((file_name(key), retry));
        let answer = self.answers.lock().pop_front().flatten().map(|p| (p.to_owned(), false));
        Some(Box::pin(async move { answer }))
    }

    fn unlocked(&self, key: &Path, _passphrase: &str, _save: bool) {
        self.unlocked.lock().push(file_name(key));
    }
}

impl Env {
    /// OpenSSH mode with these identity files, in order, and no agent.
    fn identities(&mut self, files: &[&str]) -> SshTarget {
        let config = self._tmp.path().join("ssh_config");
        let lines: String = files.iter().map(|f| format!("\tIdentityFile {}\n", fixture(f).display())).collect();
        std::fs::write(&config, format!("Host 127.0.0.1\n\tIdentityAgent none\n{lines}")).unwrap();
        self.files.config = Some(config);
        self.target(SshAuth::OpenSsh)
    }

    async fn connect_with(&self, target: &SshTarget, keys: &Passphrases) -> Result<Session, ConnectError> {
        match Session::connect_with(target, None, &self.files, Some(keys)).await {
            Err(ConnectError::UnknownHostKey(k)) => {
                k.trust(&self.files.known_hosts).unwrap();
                Session::connect_with(target, None, &self.files, Some(keys)).await
            }
            other => other,
        }
    }
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn rejected_kerberos_only_falls_back_when_the_host_offers_keys() {
    let mut env = env().await;
    let mut target = env.target(SshAuth::OpenSsh);
    let config = env._tmp.path().join("config");
    let key = fixture("client");
    std::fs::write(
        &config,
        format!("GSSAPIAuthentication yes\nIdentityAgent none\nIdentityFile \"{}\"\n", key.display()),
    )
    .unwrap();
    env.files.config = Some(config);
    target.user = "kerberos".into();
    let message = denied(env.connect_trusted(&target, None).await);
    assert!(message.contains("Kerberos"), "{message}");
    target.user = "fallback".into();
    env.connect(&target, None).await.expect("the server still accepts public keys");
}

/// Each encrypted identity file's passphrase is asked for in turn, naming the key (#8881).
#[tokio::test]
async fn asks_for_each_encrypted_key_in_turn() {
    let mut env = env().await;
    let target = env.identities(&["locked", "client-locked"]);
    let keys = Passphrases { answers: Mutex::new([Some("pw"), Some("pw2")].into()), ..Default::default() };
    env.connect_with(&target, &keys).await.expect("the second key is accepted");
    assert_eq!(*keys.asked.lock(), [("locked".into(), false), ("client-locked".into(), false)]);
    assert_eq!(*keys.unlocked.lock(), ["locked", "client-locked"]);
}

/// A cancelled prompt skips that key; a wrong passphrase is asked again (#8881).
#[tokio::test]
async fn a_cancelled_or_wrong_passphrase_moves_on() {
    let mut env = env().await;
    let target = env.identities(&["locked", "client-locked"]);
    let keys = Passphrases { answers: Mutex::new([None, Some("nope"), Some("pw2")].into()), ..Default::default() };
    env.connect_with(&target, &keys).await.expect("the second key is accepted");
    assert_eq!(
        *keys.asked.lock(),
        [("locked".into(), false), ("client-locked".into(), false), ("client-locked".into(), true)]
    );

    // Three wrong passphrases give up on the key.
    let keys = Passphrases { answers: Mutex::new([Some("a"), Some("b"), Some("c")].into()), ..Default::default() };
    let target = env.identities(&["client-locked"]);
    assert!(denied(env.connect_with(&target, &keys).await).starts_with("SSH authentication failed"));
    assert_eq!(keys.asked.lock().len(), 3);
}

/// A passphrase entered earlier or saved opens its key without asking.
#[tokio::test]
async fn known_passphrases_open_keys_without_asking() {
    let mut env = env().await;
    let target = env.identities(&["locked", "client-locked"]);
    let keys =
        Passphrases { known: vec![(fixture("locked"), "pw"), (fixture("client-locked"), "pw2")], ..Default::default() };
    env.connect_with(&target, &keys).await.expect("connects");
    assert!(keys.asked.lock().is_empty());

    // Without anyone to ask, the first locked key still names itself.
    let message = denied(env.connect(&target, None).await);
    assert!(message.starts_with("SSH key passphrase required for") && message.ends_with("locked"), "{message}");
}

/// `UseKeychain yes` on macOS: the passphrase `ssh-add --apple-use-keychain` saved opens the key
/// without asking (#8881).
#[cfg(target_os = "macos")]
#[tokio::test]
async fn use_keychain_reads_the_passphrase_ssh_saved() {
    keyring_core::set_default_store(keyring_core::sample::Store::new().unwrap());
    let key = fixture("client-locked");
    keyring_core::Entry::new("OpenSSH", &key.to_string_lossy()).unwrap().set_password("pw2").unwrap();
    let mut env = env().await;
    let config = env._tmp.path().join("ssh_config");
    std::fs::write(
        &config,
        format!("Host 127.0.0.1\n\tIdentityAgent none\n\tUseKeychain yes\n\tIdentityFile {}\n", key.display()),
    )
    .unwrap();
    env.files.config = Some(config);
    let keys = Passphrases::default();
    env.connect_with(&env.target(SshAuth::OpenSsh), &keys).await.expect("the Keychain's passphrase opens the key");
    assert!(keys.asked.lock().is_empty());

    // Without UseKeychain the Keychain isn't read.
    let target = env.identities(&["client-locked"]);
    assert!(denied(env.connect_with(&target, &keys).await).starts_with("SSH authentication failed"));
    assert_eq!(keys.asked.lock().len(), 1);
}

#[tokio::test]
async fn accepted_key_reports_the_required_password() {
    let env = env().await;
    let target = SshTarget {
        user: "two-factor".into(),
        key_file: fixture("client").to_string_lossy().into(),
        ..env.target(SshAuth::KeyPair)
    };
    let message = denied(env.connect_trusted(&target, None).await);
    assert!(message.starts_with("SSH server requires a password after public key authentication"), "{message}");
}

#[tokio::test]
async fn key_then_password_authentication_and_forwarding() {
    let env = env().await;
    for (file, passphrase) in [("client", None), ("locked", Some("pw"))] {
        let target = SshTarget {
            user: "two-factor".into(),
            key_file: fixture(file).to_string_lossy().into(),
            ..env.target(SshAuth::KeyPair)
        };
        assert!(denied(env.connect_trusted(&target, passphrase).await).starts_with("SSH server requires a password"));
        let manager = SshManager::with_files(env._tmp.path().join("passwords.json"), env.files.clone());
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let server = ide_ssh::askpass::AskpassServer::start(
            "helper".into(),
            Arc::new(move |p| {
                tx.send(p).unwrap();
            }),
        )
        .unwrap();
        manager.set_auth_prompt(server.prompter());
        let connecting = tokio::spawn(async move { manager.connect("test", &target, passphrase).await });
        let prompt = tokio::time::timeout(std::time::Duration::from_secs(5), rx.recv()).await.unwrap().unwrap();
        assert_eq!(prompt.prompt, "Password for two-factor@127.0.0.1:");
        assert_eq!(prompt.kind, ide_ssh::askpass::AskpassKind::Secret);
        assert!(!prompt.remember);
        server.answer(prompt.id, Some("secret".into()), false);
        let session = Arc::new(connecting.await.unwrap().unwrap());
        let tunnel = Tunnel::open(session, "127.0.0.1", env.echo_port).await.unwrap();
        round_trip(&tunnel).await;
    }
}

#[tokio::test]
async fn retrying_second_factor_keeps_the_key_passphrase() {
    let env = env().await;
    let config = SshConfiguration {
        id: "retry".into(),
        host: "127.0.0.1".into(),
        port: Some(env.ssh_port),
        user: "two-factor".into(),
        auth: SshAuth::KeyPair,
        key_file: fixture("locked").to_string_lossy().into(),
        ..Default::default()
    };
    assert!(
        denied(env.connect_trusted(&SshTarget::from(&config), Some("pw")).await)
            .starts_with("SSH server requires a password")
    );
    let manager = Arc::new(SshManager::with_files(env._tmp.path().join("passwords.json"), env.files.clone()));
    manager.set_configs(vec![config.clone()]);
    manager.set_secret(&config.id, Some("pw".into()), false).unwrap();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let server = ide_ssh::askpass::AskpassServer::start(
        "helper".into(),
        Arc::new(move |p| {
            tx.send(p).unwrap();
        }),
    )
    .unwrap();
    manager.set_auth_prompt(server.prompter());
    let mut previous_prompt = None;
    for password in ["wrong", "secret"] {
        assert!(manager.live("retry").is_none(), "never connects");
        let connecting = {
            let manager = manager.clone();
            tokio::spawn(async move { manager.session("retry").await })
        };
        let prompt = tokio::time::timeout(std::time::Duration::from_secs(5), rx.recv()).await.unwrap().unwrap();
        assert_eq!(prompt.prompt, "Password for two-factor@127.0.0.1:");
        assert!(!prompt.remember);
        assert_ne!(previous_prompt.as_ref(), Some(&prompt.id));
        previous_prompt = Some(prompt.id);
        server.answer(prompt.id, Some(password.into()), false);
        let result = connecting.await.unwrap();
        if password == "wrong" {
            let Err(error) = result else { panic!("must reject a wrong password") };
            assert_eq!(error.kind, ErrorKind::PermissionDenied);
            assert!(error.message.starts_with("SSH server password rejected"));
        } else {
            assert!(Arc::ptr_eq(&manager.live("retry").unwrap(), result.as_ref().unwrap()));
            let tunnel = Tunnel::open(result.unwrap(), "127.0.0.1", env.echo_port).await.unwrap();
            round_trip(&tunnel).await;
        }
        assert_eq!(manager.secret(&config).as_deref(), Some("pw"));
    }
    assert!(rx.try_recv().is_err());
    assert!(!manager.password_saved(&config.id));
}

/// The desktop files a host's saved passwords under the label of the session it uses.
#[tokio::test]
async fn a_shared_session_keeps_its_address_when_its_alias_changes() {
    let env = env().await;
    let other_port = sshd(Arc::default(), Arc::default()).await;
    let alias = env._tmp.path().join("config");
    let point_to = |port: u16| {
        let text = format!(
            "Host box\n  HostName 127.0.0.1\n  Port {port}\n  User coder\n  IdentityAgent none\n  \
             StrictHostKeyChecking accept-new\n"
        );
        std::fs::write(&alias, text).unwrap();
    };
    let files = SshFiles { config: Some(alias.clone()), ..env.files.clone() };
    let manager = SshManager::with_files(env._tmp.path().join("passwords.json"), files);
    manager.set_configs(vec![SshConfiguration {
        id: "box".into(),
        host: "box".into(),
        auth: SshAuth::OpenSsh,
        ..Default::default()
    }]);
    point_to(env.ssh_port);
    let first = manager.session("box").await.unwrap();
    assert_eq!(first.label(), format!("coder@127.0.0.1:{}", env.ssh_port));

    point_to(other_port);
    let shared = manager.session("box").await.unwrap();
    assert!(Arc::ptr_eq(&first, &shared));
    assert_eq!(shared.label(), format!("coder@127.0.0.1:{}", env.ssh_port));

    // Reconnected: the new address, and the old session keeps its own.
    manager.forget("box", &shared);
    assert_eq!(manager.session("box").await.unwrap().label(), format!("coder@127.0.0.1:{other_port}"));
    assert_eq!(first.label(), format!("coder@127.0.0.1:{}", env.ssh_port));
}

#[tokio::test]
async fn second_factor_rejects_a_wrong_password_or_cancellation() {
    let env = env().await;
    let target = SshTarget {
        user: "two-factor".into(),
        key_file: fixture("client").to_string_lossy().into(),
        ..env.target(SshAuth::KeyPair)
    };
    let _ = env.connect_trusted(&target, None).await;
    for (answer, kind) in [(Some("wrong"), ErrorKind::PermissionDenied), (None, ErrorKind::Cancelled)] {
        let manager = SshManager::with_files(env._tmp.path().join("passwords.json"), env.files.clone());
        manager.set_auth_prompt(Arc::new(move |_, remember| {
            assert!(!remember);
            Box::pin(async move { answer.map(|s| (s.to_owned(), false)) })
        }));
        let Err(error) = manager.connect("test", &target, None).await else { panic!("must not authenticate") };
        assert_eq!(error.kind, kind);
        if answer.is_some() {
            assert!(error.message.starts_with("SSH server password rejected"), "{}", error.message);
        }
    }
}

#[tokio::test]
async fn neither_a_password_alone_nor_a_rejected_key_bypasses_two_factors() {
    let env = env().await;
    let target = SshTarget { user: "two-factor".into(), ..env.target(SshAuth::Password) };
    assert!(denied(env.connect_trusted(&target, Some("secret")).await).starts_with("SSH authentication failed"));
    let manager = SshManager::with_files(env._tmp.path().join("passwords.json"), env.files.clone());
    manager.set_auth_prompt(Arc::new(|_, _| panic!("must not prompt for a rejected key")));
    let target = SshTarget { auth: SshAuth::KeyPair, key_file: fixture("host").to_string_lossy().into(), ..target };
    let Err(error) = manager.connect("test", &target, None).await else { panic!("must not authenticate") };
    assert_eq!(error.kind, ErrorKind::PermissionDenied);

    let target = SshTarget { user: "dev".into(), key_file: fixture("client").to_string_lossy().into(), ..target };
    assert!(manager.connect("single-factor", &target, None).await.is_ok());
}

#[cfg(unix)]
#[tokio::test]
async fn openssh_agent_stops_at_partial_success_and_requests_the_password() {
    use std::os::unix::fs::PermissionsExt;
    use std::process::Stdio;

    let mut env = env().await;
    let socket = env._tmp.path().join("agent.sock");
    let mut agent = tokio::process::Command::new("ssh-agent")
        .args(["-D", "-a"])
        .arg(&socket)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while !socket.exists() {
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
    let identity = env._tmp.path().join("identity");
    std::fs::copy(fixture("client"), &identity).unwrap();
    std::fs::set_permissions(&identity, std::fs::Permissions::from_mode(0o600)).unwrap();
    let added =
        tokio::process::Command::new("ssh-add").env("SSH_AUTH_SOCK", &socket).arg(&identity).output().await.unwrap();
    assert!(added.status.success(), "{}", String::from_utf8_lossy(&added.stderr));
    let config = env._tmp.path().join("ssh_config");
    std::fs::write(&config, format!(
        "Host mfa\n HostName 127.0.0.1\n Port {}\n User two-factor\n IdentityAgent {}\n IdentityFile {}/missing\n StrictHostKeyChecking accept-new\n",
        env.ssh_port, socket.display(), env._tmp.path().display()
    )).unwrap();
    env.files.config = Some(config);
    let manager = SshManager::with_files(env._tmp.path().join("passwords.json"), env.files.clone());
    manager.set_auth_prompt(Arc::new(|_, remember| {
        assert!(!remember);
        Box::pin(async { Some(("secret".into(), false)) })
    }));
    let target = SshTarget { host: "mfa".into(), auth: SshAuth::OpenSsh, ..Default::default() };
    let session = Arc::new(manager.connect("test", &target, None).await.unwrap());
    agent.kill().await.unwrap();
    let tunnel = Tunnel::open(session, "127.0.0.1", env.echo_port).await.unwrap();
    round_trip(&tunnel).await;
}

#[tokio::test]
async fn openssh_identity_continues_with_the_required_password() {
    let mut env = env().await;
    let config = env._tmp.path().join("ssh_config");
    std::fs::write(&config, format!(
        "Host mfa\n HostName 127.0.0.1\n Port {}\n User two-factor\n IdentityAgent none\n IdentityFile {}\n StrictHostKeyChecking accept-new\n",
        env.ssh_port, fixture("client").display()
    )).unwrap();
    env.files.config = Some(config);
    let manager = SshManager::with_files(env._tmp.path().join("passwords.json"), env.files.clone());
    manager.set_auth_prompt(Arc::new(|_, remember| {
        assert!(!remember);
        Box::pin(async { Some(("secret".into(), false)) })
    }));
    let target = SshTarget { host: "mfa".into(), auth: SshAuth::OpenSsh, ..Default::default() };
    let session = Arc::new(manager.connect("test", &target, None).await.unwrap());
    let tunnel = Tunnel::open(session, "127.0.0.1", env.echo_port).await.unwrap();
    round_trip(&tunnel).await;
}

#[tokio::test]
async fn runs_commands_and_streams_processes() {
    let env = env().await;
    let session = env.connect_trusted(&env.target(SshAuth::Password), Some("secret")).await.ok().unwrap();
    let out = session.exec("uname -a", None).await.unwrap();
    assert_eq!(
        (out.code, out.stdout_str().as_str(), out.stderr.as_slice()),
        (Some(3), "ran: sh -c 'uname -a'", &b"oops"[..])
    );
    assert!(out.into_stdout("uname").unwrap_err().message.contains("oops"));

    let seen: Arc<Mutex<(String, String)>> = Arc::default();
    let s = seen.clone();
    let process = session
        .spawn(
            "python3 main.py",
            None,
            Box::new(move |o| match o {
                Output::Stdout(b) => s.lock().0.push_str(&String::from_utf8_lossy(b)),
                Output::Stderr(b) => s.lock().1.push_str(&String::from_utf8_lossy(b)),
            }),
        )
        .await
        .unwrap();
    assert_eq!(process.wait().await, Some(3));
    assert_eq!(*seen.lock(), ("ran: sh -c 'python3 main.py'".to_owned(), "oops".to_owned()));
}

#[tokio::test]
async fn a_process_that_exits_finishes_even_while_its_channel_stays_open() {
    let env = env().await;
    let session = env.connect_trusted(&env.target(SshAuth::Password), Some("secret")).await.ok().unwrap();
    let seen: Arc<Mutex<String>> = Arc::default();
    let s = seen.clone();
    let process = session
        .spawn(
            "linger",
            None,
            Box::new(move |o| {
                if let Output::Stdout(b) = o {
                    s.lock().push_str(&String::from_utf8_lossy(b));
                }
            }),
        )
        .await
        .unwrap();
    let code = tokio::time::timeout(std::time::Duration::from_secs(10), process.wait())
        .await
        .expect("the exit status must end the process");
    assert_eq!((code, seen.lock().as_str()), (Some(3), "ran: sh -c 'linger'"));
}

#[tokio::test]
async fn a_command_that_exits_returns_even_while_its_channel_stays_open() {
    let env = env().await;
    let session = env.connect_trusted(&env.target(SshAuth::Password), Some("secret")).await.ok().unwrap();
    let out = tokio::time::timeout(std::time::Duration::from_secs(10), session.exec("linger", None))
        .await
        .expect("the exit status must end the command")
        .unwrap();
    assert_eq!(
        (out.code, out.stdout.as_slice(), out.stderr.as_slice()),
        (Some(3), b"ran: sh -c 'linger'".as_slice(), b"oops".as_slice())
    );
}

#[tokio::test]
async fn upload_reports_a_command_that_stops_reading() {
    let env = env().await;
    let session = env.connect_trusted(&env.target(SshAuth::Password), Some("secret")).await.ok().unwrap();
    // Incompressible and larger than the channel window: the command exits (status 3, `oops`)
    // without reading it, as when the host has no gzip or the folder is not writable.
    let mut state = 0x9e37_79b9_7f4a_7c15_u64;
    let data: Vec<u8> = (0..8 << 20)
        .map(|_| {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state as u8
        })
        .collect();
    let put = session.put("/home/dev/.openidea/server/openidea-server", &data);
    let err = tokio::time::timeout(std::time::Duration::from_secs(20), put)
        .await
        .expect("the upload must end when the command exits")
        .unwrap_err();
    assert!(err.message.contains("oops"), "{}", err.message);
}

/// A failed upload must delete its own `.part` on the host so retries do not accumulate junk.
#[tokio::test]
async fn a_failed_upload_removes_its_own_partial_file() {
    let env = env().await;
    let session = env.connect_trusted(&env.target(SshAuth::Password), Some("secret")).await.ok().unwrap();
    let part = "/home/dev/.openidea/server/0.1.60/build/openidea-server.4242-99.part";
    let data = b"server binary bytes";
    let err = session.put(part, data).await.unwrap_err();
    assert!(err.message.contains("oops"), "{}", err.message);
    let commands = env.exec_log.lock();
    assert!(
        commands.iter().any(|c| c.contains("rm -f") && c.contains("openidea-server.4242-99.part")),
        "expected rm of the failed upload's .part, got: {commands:?}"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn openssh_proxy_command_and_none_authentication() {
    let mut env = env().await;
    let config = env._tmp.path().join("ssh_config");
    std::fs::write(
        &config,
        format!(
            "Host *.coder\n\tStrictHostKeyChecking=no\n\tUserKnownHostsFile=/dev/null\n\tProxyCommand nc 127.0.0.1 {}\n",
            env.ssh_port
        ),
    )
    .unwrap();
    env.files.config = Some(config);
    let target = SshTarget {
        host: "deng-devbox.coder".into(),
        port: Some(22),
        user: "coder".into(),
        auth: SshAuth::OpenSsh,
        ..Default::default()
    };
    let session = env.connect(&target, None).await.expect("ProxyCommand + none auth should connect");
    let out = session.exec("uname -srm", None).await.unwrap();
    assert_eq!(out.stdout_str(), "ran: sh -c 'uname -srm'");
}

#[tokio::test]
async fn accept_new_records_an_unknown_key_and_still_refuses_a_changed_one() {
    let mut env = env().await;
    let config = env._tmp.path().join("ssh_config");
    std::fs::write(&config, "Host 127.0.0.1\n\tStrictHostKeyChecking accept-new\n").unwrap();
    env.files.config = Some(config);
    let target = SshTarget { user: "coder".into(), ..env.target(SshAuth::OpenSsh) };
    assert!(env.connect(&target, None).await.is_ok());
    let recorded = std::fs::read_to_string(&env.files.known_hosts).unwrap();
    assert!(recorded.trim_start().starts_with(&format!("[127.0.0.1]:{} ssh-ed25519 ", env.ssh_port)), "{recorded}");

    let other = key("client", None).public_key().to_openssh().unwrap();
    std::fs::write(&env.files.known_hosts, format!("[127.0.0.1]:{} {other}\n", env.ssh_port)).unwrap();
    let msg = denied(env.connect(&target, None).await);
    assert!(msg.contains("has changed"), "{msg}");
}

/// A free local port (bound and released).
fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port()
}

async fn echoes(port: u16) {
    let mut s = TcpStream::connect(("127.0.0.1", port)).await.expect("forwarded port listens");
    s.write_all(b"ping").await.unwrap();
    let mut buf = [0u8; 4];
    s.read_exact(&mut buf).await.unwrap();
    assert_eq!(&buf, b"ping");
}

#[tokio::test]
async fn swarm_forward_only_lives_as_long_as_its_member() {
    let env = env().await;
    let session = Arc::new(env.connect_trusted(&env.target(SshAuth::Password), Some("secret")).await.unwrap());
    let forward = session.forward_remote(env.echo_port).await.unwrap();
    let port = forward.port;
    tokio::time::timeout(std::time::Duration::from_secs(3), echoes(port)).await.unwrap();
    drop(forward);
    tokio::time::timeout(std::time::Duration::from_secs(3), async {
        while TcpStream::connect(("127.0.0.1", port)).await.is_ok() {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the SSH listener closes while the connection remains active");
    assert!(!session.is_closed());
}

/// `RemoteForward` and `LocalForward` of `~/.ssh/config` are forwarded while the session lives (#6031).
#[tokio::test]
async fn config_port_forwards_follow_the_session() {
    let mut env = env().await;
    let (remote, local) = (free_port(), free_port());
    let config = env._tmp.path().join("ssh_config");
    std::fs::write(
        &config,
        format!(
            "Host box\n\tHostName 127.0.0.1\n\tStrictHostKeyChecking=no\n\tUserKnownHostsFile=/dev/null\n\
             \tRemoteForward {remote} 127.0.0.1:{echo}\n\tLocalForward 127.0.0.1:{local} localhost:{echo}\n\
             \tRemoteForward /tmp/remote.sock /tmp/local.sock\n",
            echo = env.echo_port
        ),
    )
    .unwrap();
    env.files.config = Some(config);
    let target = SshTarget {
        host: "box".into(),
        port: Some(env.ssh_port),
        user: "coder".into(),
        auth: SshAuth::OpenSsh,
        ..Default::default()
    };
    let session = Arc::new(env.connect(&target, None).await.expect("connects"));
    session.start_forwards().await;
    // The SSH host's port reaches the echo server here; the local port reaches it from the SSH host.
    echoes(remote).await;
    echoes(local).await;
    drop(session);
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    assert!(TcpStream::connect(("127.0.0.1", local)).await.is_err(), "a closed session stops its LocalForward");
}

/// Echo server that answers every connection with `reply`.
async fn echo_reply(reply: &'static [u8]) -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((mut s, _)) = listener.accept().await {
            tokio::spawn(async move {
                let mut buf = vec![0u8; reply.len()];
                if s.read_exact(&mut buf).await.is_ok() {
                    let _ = s.write_all(reply).await;
                }
            });
        }
    });
    port
}

async fn forwarded_reply(port: u16, expect: &[u8]) {
    let mut s = TcpStream::connect(("127.0.0.1", port)).await.expect("forwarded port listens");
    s.write_all(expect).await.unwrap();
    let mut buf = vec![0u8; expect.len()];
    s.read_exact(&mut buf).await.unwrap();
    assert_eq!(buf, expect);
}

/// Changing a configuration while a holder still has the old session must drop that session's
/// `LocalForward` so the next connection can bind the same local port on the new host.
#[tokio::test]
async fn changing_ssh_config_stops_stale_local_forwards() {
    let tmp = tempfile::tempdir().unwrap();
    let old_ssh = sshd(Arc::default(), Arc::default()).await;
    let new_ssh = sshd(Arc::default(), Arc::default()).await;
    let old_echo = echo_reply(b"OLD!").await;
    let new_echo = echo_reply(b"NEW!").await;
    let local = free_port();
    let remote = free_port();
    let config_path = tmp.path().join("ssh_config");
    std::fs::write(
        &config_path,
        format!(
            "Host old\n\tHostName 127.0.0.1\n\tPort {old_ssh}\n\tUser coder\n\tStrictHostKeyChecking=no\n\
             \tUserKnownHostsFile=/dev/null\n\tLocalForward 127.0.0.1:{local} 127.0.0.1:{old_echo}\n\
             \tRemoteForward {remote} 127.0.0.1:{old_echo}\n\
             Host new\n\tHostName 127.0.0.1\n\tPort {new_ssh}\n\tUser coder\n\tStrictHostKeyChecking=no\n\
             \tUserKnownHostsFile=/dev/null\n\tLocalForward 127.0.0.1:{local} 127.0.0.1:{new_echo}\n\
             \tRemoteForward {remote} 127.0.0.1:{new_echo}\n"
        ),
    )
    .unwrap();
    let files = SshFiles { known_hosts: tmp.path().join("known_hosts"), config: Some(config_path) };
    let manager = SshManager::with_files(tmp.path().join("passwords.json"), files);
    let mut cfg = SshConfiguration {
        id: "box".into(),
        host: "old".into(),
        user: "coder".into(),
        auth: SshAuth::OpenSsh,
        ..Default::default()
    };
    manager.set_configs(vec![cfg.clone()]);

    let held = manager.session("box").await.expect("connects to the old host");
    forwarded_reply(local, b"OLD!").await;
    let dynamic = held.forward_remote(old_echo).await.expect("dynamic RemoteForward");
    forwarded_reply(dynamic.port, b"OLD!").await;

    cfg.host = "new".into();
    manager.set_configs(vec![cfg]);

    tokio::time::timeout(std::time::Duration::from_secs(3), async {
        while TcpStream::connect(("127.0.0.1", local)).await.is_ok() {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the old LocalForward listener is gone while the holder still has the session");
    assert!(!held.is_closed(), "a holder still needs the old session");
    forwarded_reply(dynamic.port, b"OLD!").await;

    let fresh = manager.session("box").await.expect("connects to the new host");
    forwarded_reply(local, b"NEW!").await;
    assert!(!fresh.is_closed());
}

/// A server that only speaks algorithms OpenSSH has retired: SHA-1 key exchange, CBC, SHA-1 MAC.
async fn legacy_sshd() -> u16 {
    use russh::{Preferred, cipher, kex, mac};
    let config = Arc::new(server::Config {
        keys: vec![key("host", None)],
        auth_rejection_time: std::time::Duration::from_millis(10),
        auth_rejection_time_initial: Some(std::time::Duration::ZERO),
        preferred: Preferred {
            kex: std::borrow::Cow::Borrowed(&[kex::DH_G14_SHA1, kex::EXTENSION_SUPPORT_AS_SERVER]),
            cipher: std::borrow::Cow::Borrowed(&[cipher::AES_128_CBC]),
            mac: std::borrow::Cow::Borrowed(&[mac::HMAC_SHA1]),
            ..Preferred::default()
        },
        ..Default::default()
    });
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let mut server = Sshd {
        client_key: key("client", None).public_key().clone(),
        locked_key: key("locked", Some("pw")).public_key().clone(),
        key_accepted: false,
        forwards: Default::default(),
        exec_log: Arc::new(Mutex::new(Vec::new())),
        opening: Arc::default(),
    };
    tokio::spawn(async move {
        let _ = server.run_on_socket(config, &listener).await;
    });
    port
}

#[tokio::test]
async fn legacy_server_is_reached_through_the_algorithms_of_ssh_config() {
    let mut env = env().await;
    env.ssh_port = legacy_sshd().await;
    let target = env.target(SshAuth::Password);
    let Err(ConnectError::Other(e)) = env.connect(&target, Some("secret")).await else {
        panic!("expected no common algorithm");
    };
    assert!(e.message.contains("no matching key exchange algorithm"), "{}", e.message);
    assert!(e.message.contains("KexAlgorithms +diffie-hellman-group14-sha1"), "{}", e.message);

    let config = env._tmp.path().join("config");
    std::fs::write(&config, "Host 127.0.0.1\n  KexAlgorithms +diffie-hellman-group14-sha1\n  Ciphers +aes128-cbc\n")
        .unwrap();
    env.files.config = Some(config);
    assert!(env.connect_trusted(&target, Some("secret")).await.is_ok());
}

#[tokio::test]
async fn a_forgotten_session_is_not_shared_again_but_stays_open_for_its_holder() {
    let env = env().await;
    let manager = SshManager::with_files(env._tmp.path().join("passwords.json"), env.files.clone());
    let target = env.target(SshAuth::Password);
    manager.set_configs(vec![SshConfiguration {
        id: "box".into(),
        host: target.host.clone(),
        port: target.port,
        user: target.user.clone(),
        auth: SshAuth::Password,
        ..Default::default()
    }]);
    manager.set_secret("box", Some("secret".into()), false).unwrap();
    assert!(manager.session("box").await.is_err(), "unknown host key first");
    manager.trust_host("box").await.unwrap();

    let held = manager.session("box").await.unwrap();
    assert!(Arc::ptr_eq(&held, &manager.session("box").await.unwrap()), "shared while the host answers");
    manager.forget("box", &held);
    let fresh = manager.session("box").await.unwrap();
    assert!(!Arc::ptr_eq(&held, &fresh));
    assert!(!held.is_closed());
    manager.forget("box", &held);
    assert!(Arc::ptr_eq(&fresh, &manager.session("box").await.unwrap()), "only the session it was called for");
}

/// Bytes up to and including `end`.
async fn read_until(stream: &mut TcpStream, end: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    while !out.ends_with(end) {
        out.push(stream.read_u8().await.unwrap());
    }
    out
}

/// An HTTP proxy with the login `me` / `pw`, which knows `ssh.example.test` as this machine; returns its
/// port and the `CONNECT` targets it was asked for.
async fn http_proxy() -> (u16, Arc<Mutex<Vec<String>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let asked = Arc::new(Mutex::new(Vec::new()));
    let log = asked.clone();
    tokio::spawn(async move {
        while let Ok((mut client, _)) = listener.accept().await {
            let head = String::from_utf8(read_until(&mut client, b"\r\n\r\n").await).unwrap();
            // base64 of `me:pw`.
            if !head.contains("Proxy-Authorization: Basic bWU6cHc=\r\n") {
                client.write_all(b"HTTP/1.1 407 Proxy Authentication Required\r\n\r\n").await.unwrap();
                continue;
            }
            let target = head.split(' ').nth(1).unwrap().to_owned();
            log.lock().push(target.clone());
            let mut upstream =
                TcpStream::connect(target.replace("ssh.example.test", "127.0.0.1")).await.expect("the SSH server");
            client.write_all(b"HTTP/1.1 200 Connection established\r\nVia: test\r\n\r\n").await.unwrap();
            tokio::spawn(async move { tokio::io::copy_bidirectional(&mut client, &mut upstream).await });
        }
    });
    (port, asked)
}

/// [`http_proxy`], speaking SOCKS5.
async fn socks_proxy() -> (u16, Arc<Mutex<Vec<String>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let asked = Arc::new(Mutex::new(Vec::new()));
    let log = asked.clone();
    tokio::spawn(async move {
        while let Ok((mut client, _)) = listener.accept().await {
            let mut hello = [0u8; 2];
            client.read_exact(&mut hello).await.unwrap();
            let mut methods = vec![0u8; hello[1].into()];
            client.read_exact(&mut methods).await.unwrap();
            if !methods.contains(&2) {
                client.write_all(&[5, 0xff]).await.unwrap();
                continue;
            }
            client.write_all(&[5, 2]).await.unwrap();
            let mut login = [0u8; 7];
            client.read_exact(&mut login).await.unwrap();
            let ok = login == *b"\x01\x02me\x02pw";
            client.write_all(&[1, u8::from(!ok)]).await.unwrap();
            if !ok {
                continue;
            }
            let mut head = [0u8; 4];
            client.read_exact(&mut head).await.unwrap();
            let host = match head {
                [5, 1, 0, 1] => {
                    let mut ip = [0u8; 4];
                    client.read_exact(&mut ip).await.unwrap();
                    std::net::Ipv4Addr::from(ip).to_string()
                }
                [5, 1, 0, 3] => {
                    let mut name = vec![0u8; client.read_u8().await.unwrap().into()];
                    client.read_exact(&mut name).await.unwrap();
                    String::from_utf8(name).unwrap()
                }
                other => panic!("unexpected request {other:?}"),
            };
            let target = format!("{host}:{}", client.read_u16().await.unwrap());
            log.lock().push(target.clone());
            match TcpStream::connect(target.replace("ssh.example.test", "127.0.0.1")).await {
                Ok(mut upstream) => {
                    // Bound to a host name, the address form a client is least likely to expect.
                    client.write_all(b"\x05\x00\x00\x03\x04test\x00\x16").await.unwrap();
                    tokio::spawn(async move { tokio::io::copy_bidirectional(&mut client, &mut upstream).await });
                }
                Err(_) => client.write_all(&[5, 5, 0, 1, 0, 0, 0, 0, 0, 0]).await.unwrap(),
            }
        }
    });
    (port, asked)
}

fn proxy(kind: ProxyKind, port: u16, login: &str, password: &str) -> Option<Proxy> {
    let password = (!password.is_empty()).then(|| password.to_owned());
    Some(Proxy { kind, host: "127.0.0.1".into(), port, login: login.into(), password })
}

#[tokio::test]
async fn connects_through_http_and_socks_proxies_that_resolve_the_host() {
    for kind in [ProxyKind::Http, ProxyKind::Socks] {
        let env = env().await;
        let (port, asked) = if kind == ProxyKind::Http { http_proxy().await } else { socks_proxy().await };
        for host in ["ssh.example.test", "127.0.0.1"] {
            let target =
                SshTarget { host: host.into(), proxy: proxy(kind, port, "me", "pw"), ..env.target(SshAuth::Password) };
            let session =
                env.connect_trusted(&target, Some("secret")).await.unwrap_or_else(|e| panic!("{kind:?}: {e:?}"));
            assert_eq!(session.exec("id", None).await.unwrap().stdout_str(), "ran: sh -c 'id'");
            assert_eq!(asked.lock().last().unwrap(), &format!("{host}:{}", env.ssh_port));
        }

        let target =
            |login, password| SshTarget { proxy: proxy(kind, port, login, password), ..env.target(SshAuth::Password) };
        let error = denied(env.connect(&target("me", "no"), Some("secret")).await);
        assert_eq!(error, format!("proxy 127.0.0.1:{port}: the login or password was rejected"));
        let error = denied(env.connect(&target("", ""), Some("secret")).await);
        assert_eq!(error, format!("proxy 127.0.0.1:{port}: a login is required"));
    }
}

#[tokio::test]
async fn a_proxy_that_cannot_reach_the_host_says_why() {
    let env = env().await;
    let (port, _) = socks_proxy().await;
    let closed = free_port();
    let target = SshTarget {
        port: Some(closed),
        proxy: proxy(ProxyKind::Socks, port, "me", "pw"),
        ..env.target(SshAuth::Password)
    };
    let error = env.connect(&target, Some("secret")).await.err().map(IdeError::from).unwrap();
    assert_eq!(error.message, format!("proxy 127.0.0.1:{port}: cannot reach 127.0.0.1:{closed}: connection refused"));
}

#[tokio::test]
async fn the_proxy_of_a_configuration_replaces_the_proxy_command() {
    let mut env = env().await;
    let config = env._tmp.path().join("ssh_config");
    std::fs::write(&config, "Host box\n\tHostName ssh.example.test\n\tProxyCommand false\n").unwrap();
    env.files.config = Some(config);
    let (port, asked) = http_proxy().await;
    let target = SshTarget {
        host: "box".into(),
        user: "coder".into(),
        proxy: proxy(ProxyKind::Http, port, "me", "pw"),
        ..env.target(SshAuth::OpenSsh)
    };
    env.connect_trusted(&target, None).await.expect("through the proxy");
    assert_eq!(asked.lock().last().unwrap(), &format!("ssh.example.test:{}", env.ssh_port));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_missing_proxy_password_is_asked_for_once() {
    let env = env().await;
    let (port, _) = http_proxy().await;
    let config = SshConfiguration {
        id: "box".into(),
        host: "127.0.0.1".into(),
        port: Some(env.ssh_port),
        user: "dev".into(),
        auth: SshAuth::Password,
        proxy: SshProxy { kind: SshProxyKind::Http, host: "127.0.0.1".into(), port: Some(port), login: "me".into() },
        ..Default::default()
    };
    let manager = SshManager::with_files(env._tmp.path().join("secrets.json"), env.files.clone());
    let prompts = Arc::new(Mutex::new(Vec::new()));
    let log = prompts.clone();
    manager.set_auth_prompt(Arc::new(move |prompt, _| {
        let mut log = log.lock();
        log.push(prompt);
        // A typing mistake first.
        let answer = if log.len() == 1 { "no" } else { "pw" };
        Box::pin(async move { Some((answer.to_owned(), false)) })
    }));
    manager.set_configs(vec![config.clone()]);
    manager.set_secret("box", Some("secret".into()), false).unwrap();

    let error = manager.session("box").await.err().unwrap();
    assert!(error.message.ends_with("the login or password was rejected"), "{}", error.message);
    // The right one gets as far as the host key, and is kept for the connection after it is trusted.
    let error = manager.session("box").await.err().unwrap();
    assert!(error.message.starts_with("Unknown SSH host key"), "{}", error.message);
    manager.trust_host("box").await.unwrap();
    let first = manager.session("box").await.unwrap();
    assert_eq!(*prompts.lock(), vec![format!("Password for proxy me@127.0.0.1:{port}:"); 2]);

    // Another proxy is another connection.
    let mut changed = config.clone();
    changed.name = "renamed".into();
    manager.set_configs(vec![changed.clone()]);
    assert!(Arc::ptr_eq(&first, &manager.session("box").await.unwrap()));
    changed.proxy.kind = SshProxyKind::None;
    manager.set_configs(vec![changed]);
    assert!(!Arc::ptr_eq(&first, &manager.session("box").await.unwrap()));
}

#[tokio::test]
async fn a_channel_that_opens_for_nobody_is_closed() {
    let env = env().await;
    let session = env.connect_trusted(&env.target(SshAuth::Password), Some("secret")).await.ok().unwrap();
    let held = env.opening.allowed.write().await;
    for _ in 0..5 {
        let given_up = tokio::time::timeout(std::time::Duration::from_millis(50), session.exec_stream("true")).await;
        assert!(given_up.is_err());
    }
    drop(held);
    // The server answers in order: this one comes after the five, and is left to the client to close.
    session.exec("linger", None).await.unwrap();
    let open = || env.opening.open.load(std::sync::atomic::Ordering::SeqCst);
    for _ in 0..100 {
        if open() == 0 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert_eq!(open(), 0);
    assert_eq!(env.exec_log.lock().len(), 1, "no command ran for nobody");
}
