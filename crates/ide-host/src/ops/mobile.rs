//! Mobile companion pairing commands: ephemeral QR SSH public key deployment and device management.

use crate::Host;
use crate::mobile_pair::{
    MobilePairSessionInfo, MobilePairStatus, PairedMobileDevice, list_paired_devices, revoke_paired_device,
};
use ide_command::command;
use ide_core::IdeResult;

fn effective_home(host: &Host) -> std::path::PathBuf {
    host.home_dir.clone().or_else(dirs::home_dir).unwrap_or_default()
}

/// Starts a single-use, 120-second ephemeral pairing listener and returns the QR code payload
/// and host SSH fingerprint for scanning in OpenIDEA Mobile.
#[command(trust = always)]
pub async fn mobile_pair_start(
    host: &Host,
    label: Option<String>,
    timeout_secs: Option<u32>,
) -> IdeResult<MobilePairSessionInfo> {
    host.mobile_pair.start(effective_home(host), label, timeout_secs, None).await
}

/// Cancels any active mobile pairing listener immediately.
#[command(trust = always)]
pub fn mobile_pair_cancel(host: &Host) -> IdeResult<()> {
    host.mobile_pair.cancel();
    Ok(())
}

/// Polls the state of the active or most recent mobile pairing session.
#[command(trust = always)]
pub fn mobile_pair_status(host: &Host) -> IdeResult<MobilePairStatus> {
    Ok(host.mobile_pair.status())
}

/// Lists paired mobile devices recorded in `~/.ssh/authorized_keys`.
#[command(trust = always)]
pub async fn mobile_paired_devices(host: &Host) -> IdeResult<Vec<PairedMobileDevice>> {
    let home = effective_home(host);
    host.blocking(move || list_paired_devices(&home)).await
}

/// Revokes a paired mobile device by removing its labeled entry from `~/.ssh/authorized_keys`.
#[command(trust = always)]
pub async fn mobile_revoke_device(host: &Host, device_id: String) -> IdeResult<bool> {
    let home = effective_home(host);
    host.blocking(move || revoke_paired_device(&home, &device_id)).await
}

ide_command::domain!(
    mobile:
    mobile_pair_cancel,
    mobile_pair_start,
    mobile_pair_status,
    mobile_paired_devices,
    mobile_revoke_device,
);
