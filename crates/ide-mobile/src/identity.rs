//! Device SSH identity (`ssh-ed25519`) backed by a pluggable [`KeyVault`] (OS Keystore /
//! Secure Enclave in mobile shells, private `0600` file or in-memory vault on desktop/tests).

use crate::protocol::{MobileError, MobileResult};
use parking_lot::Mutex;
use russh::keys::{HashAlg, PrivateKey, ssh_key};
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// Abstract storage for the mobile device's OpenSSH Ed25519 private key PEM.
pub trait KeyVault: Send + Sync {
    fn load_private_key_pem(&self) -> MobileResult<Option<String>>;
    fn store_private_key_pem(&self, pem: &str) -> MobileResult<()>;
    fn key_file_path(&self) -> Option<PathBuf> {
        None
    }
}

/// In-memory key vault for tests and ephemeral Demo Mode sessions.
#[derive(Default)]
pub struct MemoryKeyVault {
    pem: Mutex<Option<String>>,
}

impl KeyVault for MemoryKeyVault {
    fn load_private_key_pem(&self) -> MobileResult<Option<String>> {
        Ok(self.pem.lock().clone())
    }

    fn store_private_key_pem(&self, pem: &str) -> MobileResult<()> {
        *self.pem.lock() = Some(pem.to_owned());
        Ok(())
    }
}

/// File-backed `0600` OpenSSH private key store under the mobile app's private data directory.
pub struct FileKeyVault {
    path: PathBuf,
}

impl FileKeyVault {
    pub fn new(dir: &Path) -> Self {
        Self { path: dir.join("id_ed25519_mobile") }
    }
}

impl KeyVault for FileKeyVault {
    fn load_private_key_pem(&self) -> MobileResult<Option<String>> {
        match std::fs::read_to_string(&self.path) {
            Ok(pem) => Ok(Some(pem)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(MobileError::io(format!("cannot read {}: {e}", self.path.display()))),
        }
    }

    fn store_private_key_pem(&self, pem: &str) -> MobileResult<()> {
        if let Some(parent) = self.path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| MobileError::io(format!("cannot create {}: {e}", parent.display())))?;
        }
        std::fs::write(&self.path, pem)
            .map_err(|e| MobileError::io(format!("cannot write {}: {e}", self.path.display())))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&self.path, std::fs::Permissions::from_mode(0o600));
        }
        Ok(())
    }

    fn key_file_path(&self) -> Option<PathBuf> {
        Some(self.path.clone())
    }
}

/// Device-owned Ed25519 SSH identity used to pair via QR and authenticate all SSH connections.
#[derive(Clone)]
pub struct MobileIdentity {
    private_key: Arc<PrivateKey>,
    public_key_openssh: String,
    fingerprint: String,
    key_file_path: Option<PathBuf>,
}

impl MobileIdentity {
    /// Loads an existing device key from `vault`, or generates and persists a fresh Ed25519 key.
    pub fn load_or_create(vault: &dyn KeyVault) -> MobileResult<Self> {
        let key = match vault.load_private_key_pem()? {
            Some(pem) => PrivateKey::from_openssh(&pem)
                .map_err(|e| MobileError::internal(format!("stored mobile SSH key is invalid: {e}")))?,
            None => {
                let mut seed = [0u8; 32];
                getrandom::fill(&mut seed).map_err(|e| MobileError::internal(format!("CSPRNG failed: {e}")))?;
                let pair = ssh_key::private::Ed25519Keypair::from_seed(&seed);
                let private = PrivateKey::from(pair);
                let pem = private
                    .to_openssh(ssh_key::LineEnding::LF)
                    .map_err(|e| MobileError::internal(format!("cannot encode OpenSSH key: {e}")))?;
                vault.store_private_key_pem(&pem)?;
                private
            }
        };
        let pub_key = key.public_key();
        let public_key_openssh = pub_key
            .to_openssh()
            .map_err(|e| MobileError::internal(format!("cannot format OpenSSH public key: {e}")))?;
        let fingerprint = pub_key.fingerprint(HashAlg::Sha256).to_string();
        Ok(Self { private_key: Arc::new(key), public_key_openssh, fingerprint, key_file_path: vault.key_file_path() })
    }

    pub fn private_key(&self) -> Arc<PrivateKey> {
        Arc::clone(&self.private_key)
    }

    pub fn public_key_openssh(&self) -> &str {
        &self.public_key_openssh
    }

    pub fn fingerprint(&self) -> &str {
        &self.fingerprint
    }

    pub fn key_file_path(&self) -> Option<&Path> {
        self.key_file_path.as_deref()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generates_and_reloads_stable_ed25519_identity() {
        let dir = tempfile::tempdir().unwrap();
        let vault = FileKeyVault::new(dir.path());
        let first = MobileIdentity::load_or_create(&vault).unwrap();
        assert!(first.public_key_openssh().starts_with("ssh-ed25519 "));
        assert!(first.fingerprint().starts_with("SHA256:"));

        let second = MobileIdentity::load_or_create(&vault).unwrap();
        assert_eq!(first.public_key_openssh(), second.public_key_openssh());
        assert_eq!(first.fingerprint(), second.fingerprint());
    }
}
