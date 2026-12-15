//! SSH configuration commands shared by the desktop shell's IPC commands and the remote
//! server ([`crate::rpc`]). A remote window connects from the server (deployment, database
//! tunnels, run targets, SSH sessions), so the host keys it trusts and the passwords it is
//! given belong to the server's [`ide_ssh::SshManager`], not the desktop's.
use crate::Host;
use ide_command::command;
use ide_core::event::NotifyLevel;
use ide_core::remote_settings::SshConfiguration;
use ide_core::{IdeError, IdeEvent, IdeResult, RequestId};
use ide_ssh::secrets::LegacyPasswordAction;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::time::Instant;

/// Test Connection: connects with `config` as edited (not necessarily saved).
#[command(trust = always)]
pub async fn ssh_test(host: &Host, config: SshConfiguration, secret: Option<String>) -> IdeResult<String> {
    host.ssh.test(&config, secret).await
}

/// Remembers the password / passphrase of configuration `id` (`None` forgets it).
#[command(trust = always)]
pub fn ssh_set_secret(host: &Host, window: &str, id: String, secret: Option<String>, save: bool) {
    if let Err(e) = host.ssh.set_secret(&id, secret, save) {
        host.window_sink(window).emit(IdeEvent::Notify {
            level: NotifyLevel::Warning,
            title: "Could not save credential".into(),
            body: Some(e.message),
        });
    }
}

/// `Some` means legacy credentials remain in plaintext on this host.
#[command(trust = always)]
pub async fn ssh_legacy_passwords(host: &Host, action: LegacyPasswordAction) -> IdeResult<Option<String>> {
    let ssh = host.ssh.clone();
    tokio::task::spawn_blocking(move || ssh.resolve_legacy_passwords(action))
        .await
        .map_err(|e| IdeError::internal(e.to_string()))?
}

/// Whether a password is saved under `key` (an FTP deployment server's).
#[command(trust = always)]
pub fn ssh_password_saved(host: &Host, key: String) -> bool {
    host.ssh.password_saved(&key)
}

/// Whether connecting with configuration `id` needs a password first.
#[command(trust = always)]
pub fn ssh_needs_secret(host: &Host, id: String) -> IdeResult<bool> {
    Ok(host.ssh.needs_secret(&host.ssh.config(&id)?))
}

/// Trusts the host key that failed the last connection of configuration `id`.
#[command(trust = always)]
pub async fn ssh_trust_host(host: &Host, id: String) -> IdeResult<()> {
    host.ssh.trust_host(&id).await
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SshExecResult {
    pub code: Option<u32>,
    pub stdout: String,
    pub stderr: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SshDiagnosticResult {
    pub ssh_ok: bool,
    pub sftp_ok: bool,
    pub latency_ms: u64,
    pub os_info: String,
    pub hostname: String,
    pub uptime: String,
    pub disk: String,
    pub memory: String,
    pub error: Option<String>,
}

const MAX_SSH_EXEC_OUTPUT_BYTES: usize = 512 * 1024;

fn truncate_output(bytes: &[u8], limit: usize) -> String {
    if bytes.len() <= limit {
        return String::from_utf8_lossy(bytes).into_owned();
    }
    let mut end = limit;
    while end > 0 && limit - end < 4 && (bytes[end] & 0xC0) == 0x80 {
        end -= 1;
    }
    format!("{}\n... [output truncated]", String::from_utf8_lossy(&bytes[..end]))
}

/// Ensures an SSH session for configuration `id` is connected (reusing the cached session).
#[command(trust = trusted)]
pub async fn ssh_connect(host: &Host, id: String) -> IdeResult<String> {
    let session = host.ssh.session(&id).await?;
    Ok(session.label().to_owned())
}

/// Executes a one-off remote shell command on SSH configuration `id`.
///
/// Note: `command` is passed to the remote shell as-is (matching an interactive SSH console).
#[command(trust = trusted)]
pub async fn ssh_exec(host: &Host, id: String, command: String, request: RequestId) -> IdeResult<SshExecResult> {
    let token = host.begin_request(request);
    let res = tokio::select! {
        r = async {
            let session = host.ssh.session(&id).await?;
            let out = session.exec(&command, None).await?;
            Ok::<_, IdeError>(SshExecResult {
                code: out.code,
                stdout: truncate_output(&out.stdout, MAX_SSH_EXEC_OUTPUT_BYTES),
                stderr: truncate_output(&out.stderr, MAX_SSH_EXEC_OUTPUT_BYTES),
            })
        } => r,
        () = token.cancelled() => Err(IdeError::cancelled()),
    };
    host.end_request(request);
    res
}

/// Runs connectivity, SFTP, and system diagnostics on SSH configuration `id`.
#[command(trust = trusted)]
pub async fn ssh_diagnose(host: &Host, id: String, request: RequestId) -> IdeResult<SshDiagnosticResult> {
    let token = host.begin_request(request);
    let started = Instant::now();
    let res = tokio::select! {
        r = async {
            let session = host.ssh.session(&id).await?;
            let latency_ms = started.elapsed().as_millis() as u64;
            let (sftp_ok, sftp_err) = match session.sftp().await {
                Ok(sftp) => {
                    let _ = sftp.close().await;
                    (true, None)
                }
                Err(e) => (false, Some(format!("SFTP: {e}"))),
            };
            let probe = "printf 'OS:%s\\nHOST:%s\\nUP:%s\\nDISK:%s\\nMEM:%s\\n' \
                \"$(uname -srm 2>/dev/null || echo unknown)\" \
                \"$(hostname 2>/dev/null || echo unknown)\" \
                \"$(uptime 2>/dev/null | sed 's/^[[:space:]]*//' || echo unknown)\" \
                \"$(df -h / 2>/dev/null | awk 'NR==2{print $3\"/\"$2\" (\"$5\" used)\"}' || echo unknown)\" \
                \"$(free -h 2>/dev/null | awk '/^Mem:/{print $3\"/\"$2}' || echo n/a)\"";
            let out = session.exec(probe, None).await?;
            let text = String::from_utf8_lossy(&out.stdout);
            let field = |prefix: &str| {
                text.lines()
                    .find_map(|l| l.strip_prefix(prefix))
                    .map(str::trim)
                    .unwrap_or("")
                    .to_owned()
            };
            let probe_err = (!out.success())
                .then(|| String::from_utf8_lossy(&out.stderr).trim().to_owned())
                .filter(|s| !s.is_empty());
            let error = match (sftp_err, probe_err) {
                (Some(s), Some(p)) => Some(format!("{s}; {p}")),
                (Some(s), None) => Some(s),
                (None, Some(p)) => Some(p),
                (None, None) => None,
            };
            Ok::<_, IdeError>(SshDiagnosticResult {
                ssh_ok: true,
                sftp_ok,
                latency_ms,
                os_info: field("OS:"),
                hostname: field("HOST:"),
                uptime: field("UP:"),
                disk: field("DISK:"),
                memory: field("MEM:"),
                error,
            })
        } => r,
        () = token.cancelled() => Err(IdeError::cancelled()),
    };
    host.end_request(request);
    res
}

ide_command::domain!(
    ssh:
    ssh_connect,
    ssh_diagnose,
    ssh_exec,
    ssh_legacy_passwords,
    ssh_needs_secret,
    ssh_password_saved,
    ssh_set_secret,
    ssh_test,
    ssh_trust_host,
);
