use super::*;
use russh::server::{self, Auth, ChannelOpenHandle, Msg, Server as _, Session};
use russh::{Channel, ChannelId};
use std::sync::atomic::{AtomicUsize, Ordering};

#[derive(Clone)]
struct Sshd {
    allowed: PublicKey,
    offered: Arc<AtomicUsize>,
    requests: Arc<parking_lot::Mutex<Vec<u8>>>,
    version: u32,
    socket: Option<String>,
}

impl server::Server for Sshd {
    type Handler = Client;

    fn new_client(&mut self, _: Option<std::net::SocketAddr>) -> Client {
        Client { server: self.clone(), channel: None }
    }
}

struct Client {
    server: Sshd,
    channel: Option<Channel<Msg>>,
}

impl server::Handler for Client {
    type Error = russh::Error;

    async fn auth_publickey_offered(&mut self, _: &str, _: server::PublicKeyOffer<'_>) -> Result<Auth, Self::Error> {
        self.server.offered.fetch_add(1, Ordering::Relaxed);
        Ok(Auth::Accept)
    }

    async fn auth_publickey(&mut self, user: &str, key: server::VerifiedPublicKey<'_>) -> Result<Auth, Self::Error> {
        Ok(if user == "dev" && key.public_key == &self.server.allowed { Auth::Accept } else { Auth::reject() })
    }

    async fn channel_open_session(
        &mut self,
        channel: Channel<Msg>,
        reply: ChannelOpenHandle,
        _: &mut Session,
    ) -> Result<(), Self::Error> {
        self.channel = Some(channel);
        reply.accept().await;
        Ok(())
    }

    async fn exec_request(&mut self, id: ChannelId, data: &[u8], session: &mut Session) -> Result<(), Self::Error> {
        assert!(self.server.socket.is_none(), "joining a desktop must not execute the server");
        assert_eq!(data, b"openidea-server --mobile-stdio");
        session.channel_success(id)?;
        let mut stream = self.channel.take().unwrap().into_stream();
        let server = self.server.clone();
        tokio::spawn(async move {
            stream.write_all(wire::server_banner(server.version).as_bytes()).await.unwrap();
            let Ok(action) = stream.read_u8().await else { return };
            server.requests.lock().push(action);
            if action == wire::ATTACH {
                stream.write_u8(wire::STOPPED).await.unwrap();
                return;
            }
            stream.write_u8(wire::READY).await.unwrap();
            stream.write_all(&[3; 16]).await.unwrap();
            let (mut r, mut w) = tokio::io::split(stream);
            let _ = tokio::io::copy(&mut r, &mut w).await;
        });
        Ok(())
    }

    #[cfg(unix)]
    async fn channel_open_direct_streamlocal(
        &mut self,
        channel: Channel<Msg>,
        path: &str,
        reply: ChannelOpenHandle,
        _: &mut Session,
    ) -> Result<(), Self::Error> {
        assert_eq!(self.server.socket.as_deref(), Some(path));
        let mut app = tokio::net::UnixStream::connect(path).await?;
        reply.accept().await;
        tokio::spawn(async move {
            let _ = tokio::io::copy_bidirectional(&mut channel.into_stream(), &mut app).await;
        });
        Ok(())
    }
}

async fn loopback(allowed: &PublicKey, version: u32, socket: Option<String>) -> (Sshd, Profile) {
    let host = russh::keys::ssh_key::private::Ed25519Keypair::from_seed(&iroh::SecretKey::generate().to_bytes());
    let config = Arc::new(server::Config {
        keys: vec![host.into()],
        auth_rejection_time: Duration::ZERO,
        auth_rejection_time_initial: Some(Duration::ZERO),
        ..Default::default()
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let profile = Profile {
        id: "ssh:test".into(),
        address: Address { host: "127.0.0.1".into(), port: listener.local_addr().unwrap().port(), user: "dev".into() },
        key: KeyId::Phone,
        fingerprint: config.keys[0].public_key().fingerprint(HashAlg::Sha256).to_string(),
        desktop: None,
    };
    let sshd = Sshd { allowed: allowed.clone(), offered: Arc::default(), requests: Arc::default(), version, socket };
    let mut running = sshd.clone();
    tokio::spawn(async move { running.run_on_socket(config, &listener).await.unwrap() });
    (sshd, profile)
}

#[tokio::test]
async fn probe_and_changed_pin_never_offer_a_key_and_daemon_start_is_explicit() {
    let phone = iroh::SecretKey::generate();
    let signer = || key::ed25519(phone.clone());
    let (server, mut profile) = loopback(&signer().public, RPC_VERSION, None).await;
    let received = probe(&profile.address).await.unwrap();
    assert_eq!(profile.fingerprint, received);
    profile.fingerprint = Fingerprint::Sha256([0; 32]).to_string();
    let err = authenticate(&profile, signer()).await.err().unwrap();
    assert_eq!(err.kind, "sshHostKeyChanged");
    assert!(err.message.contains(&profile.fingerprint) && err.message.contains(&received));
    assert_eq!(server.offered.load(Ordering::Relaxed), 0);

    profile.fingerprint = received;
    assert_eq!(authenticate(&profile, key::test_p256()).await.err().unwrap().kind, "sshAuth");
    let link = authenticate(&profile, signer()).await.unwrap();
    assert_eq!(server_stream(link, false).await.err().unwrap().kind, "sshNotRunning");
    assert_eq!(*server.requests.lock(), [wire::ATTACH]);
    let link = authenticate(&profile, signer()).await.unwrap();
    let mut opened = server_stream(link, true).await.unwrap();
    assert_eq!(*server.requests.lock(), [wire::ATTACH, wire::START]);
    assert_eq!(opened.scope, wire::scope([3; 16]));
    opened.writer.write_all(b"ping").await.unwrap();
    let mut reply = [0; 4];
    opened.reader.read_exact(&mut reply).await.unwrap();
    assert_eq!(&reply, b"ping");
    opened.link.close();
    assert!(tokio::time::timeout(Duration::from_secs(2), opened.reader.read_u8()).await.unwrap().is_err());
}

#[tokio::test]
async fn p256_signer_authenticates_but_incompatible_server_cannot_be_started() {
    let key = key::test_p256();
    let (server, profile) = loopback(&key.public, RPC_VERSION + 1, None).await;
    let link = authenticate(&profile, key).await.unwrap();
    assert_eq!(server_stream(link, true).await.err().unwrap().kind, "sshBackend");
    assert!(server.requests.lock().is_empty());
}

#[cfg(unix)]
#[tokio::test]
async fn a_desktop_ssh_route_never_executes_a_server_or_persists_its_ticket() {
    let dir = tempfile::tempdir_in("..").unwrap();
    let mobile = dir.path().canonicalize().unwrap().join("mobile");
    std::fs::create_dir(&mobile).unwrap();
    let mut listener = ide_pair::Listener::start(
        ide_pair::bind_local(true).await,
        ide_pair::DeviceStore::load(dir.path().join("devices.json")),
        "Desktop".into(),
        Arc::new(|_| Box::pin(async {})),
        Arc::new(|| {}),
    );
    listener
        .listen_ssh(&mobile, |_, _, mut stream| async move {
            let _ = stream.read_u8().await;
        })
        .unwrap();
    let (ticket, _) = listener.ticket(Duration::from_secs(60)).await;
    let identity = iroh::SecretKey::generate();
    let key = key::test_p256();
    let (server, remote) = loopback(&key.public, RPC_VERSION, ticket.ssh_socket.clone()).await;
    let request = |start| Request {
        address: remote.address.clone(),
        key: KeyId::Phone,
        fingerprint: remote.fingerprint.clone(),
        server: false,
        start,
        ticket: Some(ticket.encode()),
    };
    assert!(request(true).prepare(&[]).is_err());
    let (profile, code) = request(false).prepare(&[]).unwrap();
    let link = authenticate(&profile, key).await.unwrap();
    let opened = desktop_stream(link, profile.desktop.as_ref().unwrap(), &identity, code.as_deref()).await.unwrap();
    assert!(server.requests.lock().is_empty());
    assert_eq!(listener.devices()[0].0.id, identity.public().to_string());
    assert_eq!(ide_pair::scope_of(&opened.scope), Some(opened.scope.as_str()));
    let path = dir.path().join("profiles.json");
    let id = profile.id();
    update(&path, &id, Some(profile)).unwrap();
    assert!(!std::fs::read_to_string(&path).unwrap().contains(&ticket.code));
    let saved = read_profiles(&path).unwrap();
    assert_eq!(saved[0].name(), "Desktop");
    let mut other = remote;
    other.address.user = "other".into();
    other.fingerprint = Fingerprint::Sha256([0; 32]).to_string();
    assert_eq!(other.check_pin(&saved).unwrap_err().kind, "sshHostKeyChanged");
    update(&path, &id, None).unwrap();
    assert!(read_profiles(&path).unwrap().is_empty());
    listener.close().await;
}
