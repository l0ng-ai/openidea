//! Only the public key crosses the webview boundary. The SSH signer is independent of
//! the iroh pairing identity. There is no file-backed fallback if the device is locked.

use super::{Failure, KeyId, Reply, failure};
use futures::future::BoxFuture;
use russh::keys::{HashAlg, PublicKey, agent::AgentIdentity, ssh_key::Signature};
use tauri::AppHandle;

pub(super) struct DeviceKey {
    pub public: PublicKey,
    sign: Box<dyn Fn(Vec<u8>) -> BoxFuture<'static, Reply<Signature>> + Send + Sync>,
}

fn unavailable() -> Failure {
    failure("sshKeyUnavailable", "Secure SSH key storage is unavailable. Unlock this phone or use P2P.")
}

impl From<russh::SendError> for Failure {
    fn from(_: russh::SendError) -> Self {
        failure("unavailable", "SSH disconnected during authentication.")
    }
}

impl russh::Signer for DeviceKey {
    type Error = Failure;

    async fn auth_sign(&mut self, key: &AgentIdentity, _: Option<HashAlg>, mut data: Vec<u8>) -> Reply<Vec<u8>> {
        if !matches!(key, AgentIdentity::PublicKey { key, .. } if key == &self.public) {
            return Err(unavailable());
        }
        let signature = (self.sign)(data.clone()).await?;
        let encoded = Vec::<u8>::try_from(signature).map_err(|_| unavailable())?;
        // russh expects the original userauth message followed by the SSH signature string.
        data.extend_from_slice(&(encoded.len() as u32).to_be_bytes());
        data.extend(encoded);
        Ok(data)
    }
}

#[cfg(any(target_os = "ios", test))]
pub(super) fn ed25519(secret: iroh::SecretKey) -> DeviceKey {
    use russh::keys::{Algorithm, ssh_key::public::Ed25519PublicKey};
    let public = Ed25519PublicKey(*secret.public().as_bytes()).into();
    DeviceKey {
        public,
        sign: Box::new(move |data| {
            let proof = secret.sign(&data).to_bytes();
            Box::pin(async move { Signature::new(Algorithm::Ed25519, proof).map_err(|_| unavailable()) })
        }),
    }
}

#[cfg(target_os = "ios")]
pub(super) async fn load(_: &AppHandle, key: KeyId) -> Reply<DeviceKey> {
    use security_framework::access_control::{ProtectionMode, SecAccessControl};
    use security_framework::passwords::{PasswordOptions, generic_password, set_generic_password_options};
    use zeroize::Zeroizing;

    tokio::task::spawn_blocking(move || {
        static LOCK: parking_lot::Mutex<()> = parking_lot::Mutex::new(());
        let _guard = LOCK.lock();
        let account = match key {
            KeyId::Phone => "phone",
            KeyId::Work => "work",
        };
        let options = || {
            let mut opts = PasswordOptions::new_generic_password("ai.l0ng.openidea.mobile.ssh.ed25519", account);
            opts.set_access_synchronized(Some(false));
            opts
        };
        let secret = match generic_password(options()) {
            Ok(bytes) => {
                let seed = Zeroizing::new(bytes);
                iroh::SecretKey::from_bytes(seed.as_slice().try_into().map_err(|_| unavailable())?)
            }
            Err(e) if e.code() == security_framework_sys::base::errSecItemNotFound => {
                let mut opts = options();
                let protection = ProtectionMode::AccessibleWhenUnlockedThisDeviceOnly;
                opts.set_access_control(
                    SecAccessControl::create_with_protection(Some(protection), 0).map_err(|_| unavailable())?,
                );
                let secret = iroh::SecretKey::generate();
                let seed = Zeroizing::new(secret.to_bytes());
                set_generic_password_options(seed.as_slice(), opts).map_err(|_| unavailable())?;
                secret
            }
            Err(_) => return Err(unavailable()),
        };
        Ok(ed25519(secret))
    })
    .await
    .map_err(|_| unavailable())?
}

#[cfg(any(target_os = "android", test))]
fn p256_public(der: &[u8]) -> Reply<PublicKey> {
    use p256::pkcs8::DecodePublicKey;
    let key = p256::ecdsa::VerifyingKey::from_public_key_der(der).map_err(|_| unavailable())?;
    Ok(russh::keys::ssh_key::public::EcdsaPublicKey::from(key).into())
}

#[cfg(any(target_os = "android", test))]
fn p256_signature(der: &[u8]) -> Reply<Signature> {
    let signature = p256::ecdsa::Signature::from_der(der).map_err(|_| unavailable())?;
    Signature::try_from(signature).map_err(|_| unavailable())
}

#[cfg(target_os = "android")]
struct KeyStore(tauri::plugin::PluginHandle<tauri::Wry>);

#[cfg(target_os = "android")]
pub(super) fn plugin() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    use tauri::Manager;
    tauri::plugin::Builder::new("ssh-key")
        .setup(|app, api| {
            // The keystore is optional; a platform failure must not prevent pairing via iroh.
            if let Ok(handle) = api.register_android_plugin("ai.l0ng.openidea.mobile", "SshKeyPlugin") {
                app.manage(KeyStore(handle));
            }
            Ok(())
        })
        .build()
}

#[cfg(target_os = "android")]
pub(super) async fn load(app: &AppHandle, key: KeyId) -> Reply<DeviceKey> {
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    use serde_json::json;
    use tauri::Manager;
    #[derive(serde::Deserialize)]
    struct Response {
        data: String,
    }

    let handle = app.try_state::<KeyStore>().ok_or_else(unavailable)?.inner().0.clone();
    let result: Response =
        handle.run_mobile_plugin_async("publicKey", json!({ "key": key })).await.map_err(|_| unavailable())?;
    let public = p256_public(&STANDARD.decode(result.data).map_err(|_| unavailable())?)?;
    Ok(DeviceKey {
        public,
        sign: Box::new(move |data| {
            let handle = handle.clone();
            Box::pin(async move {
                let request = json!({ "key": key, "data": STANDARD.encode(data) });
                let result: Response =
                    handle.run_mobile_plugin_async("sign", request).await.map_err(|_| unavailable())?;
                p256_signature(&STANDARD.decode(result.data).map_err(|_| unavailable())?)
            })
        }),
    })
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
pub(super) async fn load(_: &AppHandle, _: KeyId) -> Reply<DeviceKey> {
    Err(unavailable())
}

#[cfg(test)]
pub(super) fn test_p256() -> DeviceKey {
    use p256::ecdsa::{Signature as P256Signature, SigningKey, signature::Signer};
    use p256::elliptic_curve::Generate;
    use p256::pkcs8::EncodePublicKey;
    let key = SigningKey::generate();
    let der = key.verifying_key().to_public_key_der().unwrap();
    DeviceKey {
        public: p256_public(der.as_bytes()).unwrap(),
        sign: Box::new(move |data| {
            let proof: P256Signature = key.sign(&data);
            Box::pin(async move { p256_signature(proof.to_der().as_bytes()) })
        }),
    }
}
