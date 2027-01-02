//! Saved passwords of a remote host without a credential store (plain WSL, a headless Linux
//! host): the connected desktop keeps them in its own. It refuses for a dev container, whose
//! passwords last for the session.
//!
//! `openidea-server` asks for an entry when it is first used ([`HOST_SECRET_REQUEST`]) and holds it
//! in memory; on its disk is only the index [`SecretFile`] writes. The desktop files each entry
//! under the host it connected to, so a server reaches no other host's, whatever key it sends.

use crate::rpc::PeerHandle;
use ide_ssh::secrets::{SecretFile, StoreError, StoreResult, Vault, caller, set_fallback};
use parking_lot::Mutex;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

/// Server → client request ([`HostSecret`] → `Option<String>`).
pub const HOST_SECRET_REQUEST: &str = "host_secret";
/// Server → client request ([`HostSecretWrite`] → `Result<(), String>`).
pub const HOST_SECRET_WRITE: &str = "host_secret_write";

const TIMEOUT: Duration = Duration::from_secs(10);
const MAX_VALUE: usize = 64 << 10;
const MAX_PER_HOST: usize = 1000;

/// An entry, as the server names it.
#[derive(Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct HostSecret {
    pub service: String,
    pub key: String,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct HostSecretWrite {
    pub secret: HostSecret,
    /// `None` forgets it.
    pub value: Option<String>,
}

// ---- desktop side -----------------------------------------------------------

/// The entries this desktop keeps for the hosts it connects to.
pub struct HostSecrets(SecretFile);

fn host_prefix(host: &str) -> String {
    format!("{}|", serde_json::Value::from(host))
}

fn entry_key(host: &str, secret: &HostSecret) -> String {
    format!("{}{}|{}", host_prefix(host), secret.service, secret.key)
}

impl HostSecrets {
    pub fn new(data_dir: &Path) -> Self {
        Self(SecretFile::new(data_dir.join("remote-host-passwords.json")))
    }

    pub fn get(&self, host: &str, secret: &HostSecret) -> Option<String> {
        self.0.get(&entry_key(host, secret))
    }

    pub fn write(&self, host: &str, write: &HostSecretWrite) -> Result<(), String> {
        let key = entry_key(host, &write.secret);
        let Some(value) = &write.value else {
            self.0.delete(&key);
            return if self.0.keys().contains(&key) { Err("could not forget the password".into()) } else { Ok(()) };
        };
        if value.len() > MAX_VALUE {
            return Err("the password is too long".into());
        }
        let keys = self.0.keys();
        if !keys.contains(&key) && keys.iter().filter(|k| k.starts_with(&host_prefix(host))).count() >= MAX_PER_HOST {
            return Err(format!("at most {MAX_PER_HOST} passwords are kept for a host"));
        }
        self.0.set(&key, value).map_err(|e| e.message)
    }
}

// ---- server side ------------------------------------------------------------

struct ClientVault {
    peer: Arc<dyn PeerHandle>,
    runtime: tokio::runtime::Handle,
    /// Entries used since the server started.
    used: Mutex<HashMap<HostSecret, String>>,
}

/// Keeps the saved passwords of this process with the desktop `peer` when this machine has no
/// credential store. Call it on the runtime that serves `peer`.
pub fn keep_on_desktop<P: PeerHandle>(peer: Arc<P>) {
    set_fallback(Arc::new(ClientVault { peer, runtime: tokio::runtime::Handle::current(), used: Mutex::default() }));
}

impl ClientVault {
    /// Called off the runtime's own threads ([`SecretFile`]).
    fn ask<T: DeserializeOwned + Send + 'static>(&self, method: &str, params: impl Serialize) -> StoreResult<T> {
        let peer = match caller() {
            Some(window) => self.peer.desktop_of(&window),
            None => self.peer.current(),
        };
        let peer = peer.ok_or(StoreError::NoDefaultStore)?;
        let answer = async { tokio::time::timeout(TIMEOUT, peer.request::<_, T>(method, params, None)).await };
        match self.runtime.block_on(answer) {
            Ok(Ok(value)) => Ok(value),
            Ok(Err(e)) => Err(failure(e.to_string())),
            Err(_) => Err(failure("the desktop did not answer".into())),
        }
    }

    fn write(&self, secret: &HostSecret, value: Option<&str>) -> StoreResult<()> {
        let write = HostSecretWrite { secret: secret.clone(), value: value.map(str::to_owned) };
        self.ask::<Result<(), String>>(HOST_SECRET_WRITE, write)?.map_err(failure)
    }
}

fn failure(why: String) -> StoreError {
    StoreError::PlatformFailure(why.into())
}

fn secret(service: &str, key: &str) -> HostSecret {
    HostSecret { service: service.to_owned(), key: key.to_owned() }
}

impl Vault for ClientVault {
    /// Whether the desktop keeps any for this host, asked before an older version's file is moved
    /// there: a move it refuses halfway would keep that file's passwords from being forgotten.
    fn available(&self) -> bool {
        self.ask::<Option<String>>(HOST_SECRET_REQUEST, secret("", "")).is_ok()
    }

    fn get(&self, service: &str, key: &str) -> StoreResult<String> {
        let secret = secret(service, key);
        if let Some(value) = self.used.lock().get(&secret) {
            return Ok(value.clone());
        }
        let value = self.ask::<Option<String>>(HOST_SECRET_REQUEST, &secret)?.ok_or(StoreError::NoEntry)?;
        self.used.lock().insert(secret, value.clone());
        Ok(value)
    }

    fn set(&self, service: &str, key: &str, value: &str) -> StoreResult<()> {
        let secret = secret(service, key);
        self.used.lock().remove(&secret);
        self.write(&secret, Some(value))?;
        self.used.lock().insert(secret, value.to_owned());
        Ok(())
    }

    fn delete(&self, service: &str, key: &str) -> StoreResult<()> {
        let secret = secret(service, key);
        self.used.lock().remove(&secret);
        self.write(&secret, None)
    }

    /// Another desktop may have it.
    fn complete(&self) -> bool {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_ssh::secrets::testing::{files_containing, use_memory_store};

    fn write(value: &str) -> HostSecretWrite {
        HostSecretWrite { secret: secret("service", "key"), value: Some(value.into()) }
    }

    #[test]
    fn a_host_reaches_only_its_own_entries() {
        use_memory_store();
        let tmp = tempfile::tempdir().unwrap();
        let secrets = HostSecrets::new(tmp.path());
        secrets.write("ssh:me@a:22", &write("pw-of-a")).unwrap();
        secrets.write("ssh:me@b:22", &write("pw-of-b")).unwrap();
        let entry = secret("service", "key");
        assert_eq!(HostSecrets::new(tmp.path()).get("ssh:me@a:22", &entry).as_deref(), Some("pw-of-a"));
        assert_eq!(secrets.get("ssh:me@b:22", &entry).as_deref(), Some("pw-of-b"));
        assert!(files_containing(tmp.path(), "pw-of").is_empty());

        // A key made to look like another host's stays under the server's own host.
        let forged = secret(&format!("{}service", host_prefix("ssh:me@b:22")), "key");
        assert_eq!(secrets.get("ssh:me@a:22", &forged), None);
        assert_eq!(secrets.get("ssh:me@a:22\"|service", &entry), None);

        secrets.write("ssh:me@a:22", &HostSecretWrite { value: None, ..write("") }).unwrap();
        assert_eq!(secrets.get("ssh:me@a:22", &entry), None);
        assert_eq!(secrets.get("ssh:me@b:22", &entry).as_deref(), Some("pw-of-b"));
    }

    #[test]
    fn an_oversized_value_is_refused() {
        use_memory_store();
        let tmp = tempfile::tempdir().unwrap();
        let secrets = HostSecrets::new(tmp.path());
        assert!(secrets.write("wsl:Debian:me", &write(&"x".repeat(MAX_VALUE + 1))).is_err());
        assert_eq!(secrets.get("wsl:Debian:me", &secret("service", "key")), None);
    }
}
