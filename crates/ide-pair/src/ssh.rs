//! Phone SSH transports: a scoped daemon stream, or a live desktop's private Unix socket.
//! SSH authenticates the host and login. Joining the desktop additionally requires proving
//! both endpoint identities and redeeming the same one-time code as iroh.

use super::{LINE_MAX, PairError, WINDOW_PREFIX};
use iroh::{PublicKey, SecretKey, Signature};
use serde::{Deserialize, Serialize};
use std::io;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

/// The CLI must advertise compatibility *before* the phone can request startup.
pub fn server_banner(rpc_version: u32) -> String {
    format!("openidea/mobile-stdio/1 rpc/{rpc_version}\n")
}

pub const ATTACH: u8 = b'A';
pub const START: u8 = b'S';
pub const STOPPED: u8 = b'N';
pub const INCOMPATIBLE: u8 = b'I';
pub const READY: u8 = b'R';

/// Independent of the phone's iroh windows, even when both routes are open.
pub fn scope(nonce: [u8; 16]) -> String {
    format!("{WINDOW_PREFIX}s{:032x}-", u128::from_be_bytes(nonce))
}

fn socket_name(id: PublicKey) -> String {
    format!("ssh-{}.sock", &id.to_string()[..16])
}

/// Tickets must never cause a connection to an unrelated local service.
pub fn is_desktop_socket(id: PublicKey, path: &str) -> bool {
    path.starts_with('/')
        && path.len() < 104
        && !path.chars().any(char::is_control)
        && !path.split('/').any(|part| part == "..")
        && path.ends_with(&format!("/mobile/{}", socket_name(id)))
}

const DESKTOP_DOMAIN: &[u8] = b"openidea/mobile-ssh/desktop/1\0";
const PHONE_DOMAIN: &[u8] = b"openidea/mobile-ssh/phone/1\0";

#[derive(Serialize, Deserialize)]
struct Join {
    id: PublicKey,
    name: String,
    code: Option<String>,
}

fn nonce() -> io::Result<[u8; 16]> {
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).map_err(|_| io::Error::other("cannot create a challenge"))?;
    Ok(bytes)
}

async fn read_signature(stream: &mut (impl AsyncRead + Unpin)) -> io::Result<Signature> {
    let mut bytes = [0; Signature::LENGTH];
    stream.read_exact(&mut bytes).await?;
    Ok(Signature::from_bytes(&bytes))
}

/// The ticket's secret is sent only after the desktop proves its identity on this stream.
pub async fn join(
    stream: &mut (impl AsyncRead + AsyncWrite + Unpin),
    desktop: PublicKey,
    phone: &SecretKey,
    name: &str,
    code: Option<&str>,
) -> Result<String, PairError> {
    let challenge = nonce()?;
    stream.write_all(&challenge).await?;
    let mut session = [0; 16];
    stream.read_exact(&mut session).await?;
    let proof = read_signature(stream).await?;
    desktop
        .verify(&[DESKTOP_DOMAIN, &challenge, &session].concat(), &proof)
        .map_err(|_| PairError::Connect("desktop identity mismatch".into()))?;

    let body = serde_json::to_vec(&Join { id: phone.public(), name: name.into(), code: code.map(str::to_owned) })
        .map_err(io::Error::other)?;
    if body.len() > LINE_MAX {
        return Err(PairError::Ticket);
    }
    let proof = phone.sign(&[PHONE_DOMAIN, desktop.as_bytes(), &challenge, &session, &body].concat());
    stream.write_u16(body.len() as u16).await?;
    stream.write_all(&body).await?;
    stream.write_all(&proof.to_bytes()).await?;
    if stream.read_u8().await? != READY {
        return Err(PairError::Refused("not paired or the pairing code expired".into()));
    }
    Ok(scope(session))
}

#[cfg(unix)]
mod desktop {
    use super::*;
    use crate::{Device, HELLO_TIMEOUT, Listener, PeerRole, Shared, now_secs};
    use std::os::unix::fs::{FileTypeExt, PermissionsExt};
    use std::os::unix::net::UnixStream;
    use std::path::Path;
    use std::sync::Arc;
    use tokio::net::{UnixListener, UnixStream as Stream};

    impl Listener {
        /// Only the desktop calls this, never a daemon. No shell helper or TCP port is exposed.
        pub fn listen_ssh<F, Fut>(&mut self, directory: &Path, serve: F) -> io::Result<()>
        where
            F: Fn(Device, String, Stream) -> Fut + Send + Sync + 'static,
            Fut: Future<Output = ()> + Send + 'static,
        {
            let id = self.endpoint.id();
            let path = directory.join(socket_name(id));
            let Some(name) = path.to_str().filter(|name| is_desktop_socket(id, name)) else {
                return Err(io::Error::other("unsupported desktop socket path"));
            };
            if !directory.symlink_metadata()?.is_dir() {
                return Err(io::Error::other("not a private directory"));
            }
            std::fs::set_permissions(directory, std::fs::Permissions::from_mode(0o700))?;
            if path.symlink_metadata().is_ok_and(|m| m.file_type().is_socket())
                && UnixStream::connect(&path).is_err_and(|e| e.kind() == io::ErrorKind::ConnectionRefused)
            {
                std::fs::remove_file(&path)?;
            }
            let socket = UnixListener::bind(&path)?;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))?;
            self.ssh_socket = Some(name.to_owned());
            let endpoint = self.endpoint.clone();
            let shared = self.shared.clone();
            let serve = Arc::new(serve);
            tokio::spawn(async move {
                let limit = Arc::new(tokio::sync::Semaphore::new(16));
                loop {
                    let stream = tokio::select! {
                        _ = endpoint.closed() => break,
                        result = socket.accept() => match result {
                            Ok((stream, _)) => stream,
                            Err(_) => break,
                        }
                    };
                    let Ok(permit) = limit.clone().try_acquire_owned() else { continue };
                    let (serve, shared, endpoint) = (serve.clone(), shared.clone(), endpoint.clone());
                    tokio::spawn(async move {
                        let handshake = accept(stream, endpoint.secret_key(), shared);
                        let Ok(Ok((device, scope, stream, _guard))) =
                            tokio::time::timeout(HELLO_TIMEOUT, handshake).await
                        else {
                            return;
                        };
                        drop(permit);
                        if endpoint.is_closed() {
                            return;
                        }
                        serve(device, scope, stream).await;
                    });
                }
                let _ = std::fs::remove_file(path);
            });
            Ok(())
        }
    }

    struct Online {
        id: String,
        socket: Arc<UnixStream>,
        shared: Arc<Shared>,
    }

    impl Drop for Online {
        fn drop(&mut self) {
            let mut ssh = self.shared.ssh.lock();
            let Some(routes) = ssh.get_mut(&self.id) else { return };
            routes.retain(|s| !Arc::ptr_eq(s, &self.socket));
            if routes.is_empty() {
                ssh.remove(&self.id);
                drop(ssh);
                (self.shared.on_change)();
            }
        }
    }

    fn authorize(shared: Arc<Shared>, socket: Arc<UnixStream>, join: Join) -> io::Result<(Device, Online)> {
        // Same lock as Listener::remove: a revoke cannot slip between checking and registering.
        let mut ssh = shared.ssh.lock();
        let id = join.id.to_string();
        let known = shared.store.get(&id);
        let denied = || io::Error::from(io::ErrorKind::PermissionDenied);
        if known.as_ref().is_some_and(|d| d.role != PeerRole::Mobile) {
            return Err(denied());
        }
        let receipt = match join.code {
            Some(code) => Some(shared.redeem(&code, PeerRole::Mobile).ok_or_else(denied)?),
            None if known.is_some() => None,
            None => return Err(denied()),
        };
        let device = match known {
            Some(device) => device,
            None => {
                let device = Device { id: id.clone(), name: join.name, paired_at: now_secs(), role: PeerRole::Mobile };
                shared.store.add(device.clone())?;
                device
            }
        };
        if let Some(request) = receipt {
            shared.record_pairing(request, &device);
        }
        ssh.entry(id.clone()).or_default().push(socket.clone());
        drop(ssh);
        (shared.on_change)();
        Ok((device, Online { id, socket, shared }))
    }

    async fn accept(
        mut stream: Stream,
        key: &SecretKey,
        shared: Arc<Shared>,
    ) -> io::Result<(Device, String, Stream, Online)> {
        let mut challenge = [0; 16];
        stream.read_exact(&mut challenge).await?;
        let session = nonce()?;
        let proof = key.sign(&[DESKTOP_DOMAIN, &challenge, &session].concat());
        stream.write_all(&session).await?;
        stream.write_all(&proof.to_bytes()).await?;
        let length = usize::from(stream.read_u16().await?);
        if length > LINE_MAX {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let mut body = vec![0; length];
        stream.read_exact(&mut body).await?;
        let proof = read_signature(&mut stream).await?;
        let join: Join = serde_json::from_slice(&body).map_err(io::Error::other)?;
        let message = [PHONE_DOMAIN, key.public().as_bytes(), &challenge, &session, &body].concat();
        if join.id.verify(&message, &proof).is_err() || join.name.len() > 128 || join.name.chars().any(char::is_control)
        {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        let socket = Arc::new(stream.into_std()?);
        let mut stream = Stream::from_std(socket.try_clone()?)?;
        let (device, guard) = match authorize(shared, socket, join) {
            Ok(authorized) => authorized,
            Err(e) => {
                stream.write_u8(0).await?;
                return Err(e);
            }
        };
        stream.write_u8(READY).await?;
        Ok((device, scope(session), stream, guard))
    }
}
