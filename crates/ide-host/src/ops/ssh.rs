//! SSH configuration commands shared by the desktop shell's IPC commands and the remote
//! server ([`crate::rpc`]). A remote window connects from the server (deployment, database
//! tunnels, run targets, SSH sessions), so the host keys it trusts and the passwords it is
//! given belong to the server's [`ide_ssh::SshManager`], not the desktop's.
use crate::Host;
use ide_command::command;
use ide_core::event::NotifyLevel;
use ide_core::remote_settings::SshConfiguration;
use ide_core::{IdeError, IdeEvent, IdeResult};
use ide_ssh::secrets::{LegacyPasswordAction, for_caller};

/// Test Connection: connects with `config` as edited (not necessarily saved).
#[command(trust = always)]
pub async fn ssh_test(
    host: &Host,
    config: SshConfiguration,
    secret: Option<String>,
    proxy_password: Option<String>,
) -> IdeResult<String> {
    host.ssh.test(&config, secret, proxy_password).await
}

/// Remembers the password / passphrase of configuration `id` (`None` forgets it).
#[command(trust = always)]
pub async fn ssh_set_secret(host: &Host, window: &str, id: String, secret: Option<String>, save: bool) {
    let ssh = host.ssh.clone();
    let sink = host.window_sink(window);
    match tokio::task::spawn_blocking(for_caller(move || ssh.set_secret(&id, secret, save))).await {
        Ok(Ok(())) => {}
        Ok(Err(e)) => {
            sink.emit(IdeEvent::Notify {
                level: NotifyLevel::Warning,
                title: "Could not save credential".into(),
                body: Some(e.message),
            });
        }
        Err(_) => {
            sink.emit(IdeEvent::Notify {
                level: NotifyLevel::Warning,
                title: "Could not save credential".into(),
                body: None,
            });
        }
    }
}

/// `Some` means legacy credentials remain in plaintext on this host.
#[command(trust = always)]
pub async fn ssh_legacy_passwords(host: &Host, action: LegacyPasswordAction) -> IdeResult<Option<String>> {
    let ssh = host.ssh.clone();
    tokio::task::spawn_blocking(for_caller(move || ssh.resolve_legacy_passwords(action)))
        .await
        .map_err(|e| IdeError::internal(e.to_string()))?
}

/// Whether a password is saved under `key` (an FTP deployment server's).
#[command(trust = always)]
pub async fn ssh_password_saved(host: &Host, key: String) -> bool {
    let ssh = host.ssh.clone();
    match tokio::task::spawn_blocking(for_caller(move || ssh.password_saved(&key))).await {
        Ok(saved) => saved,
        Err(e) => {
            tracing::warn!("ssh_password_saved: {e}");
            false
        }
    }
}

/// Whether connecting with configuration `id` needs a password first.
#[command(trust = always)]
pub async fn ssh_needs_secret(host: &Host, id: String) -> IdeResult<bool> {
    let ssh = host.ssh.clone();
    tokio::task::spawn_blocking(for_caller(move || {
        let config = ssh.config(&id)?;
        Ok(ssh.needs_secret(&config))
    }))
    .await
    .map_err(|e| IdeError::internal(e.to_string()))?
}

/// Trusts the host key that failed the last connection of configuration `id`.
#[command(trust = always)]
pub async fn ssh_trust_host(host: &Host, id: String) -> IdeResult<()> {
    host.ssh.trust_host(&id).await
}

ide_command::domain!(
    ssh:
    ssh_legacy_passwords,
    ssh_needs_secret,
    ssh_password_saved,
    ssh_set_secret,
    ssh_test,
    ssh_trust_host,
);
