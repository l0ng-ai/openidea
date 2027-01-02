//! Phone-scoped SSH attach to `openidea-server`. Desktop pairing uses iroh only.

use super::WINDOW_PREFIX;

/// The `ide-host` RPC protocol this phone build speaks; `ide-host` asserts it matches
/// `rpc::PROTOCOL_VERSION`, so a protocol bump also updates the phone.
pub const RPC_VERSION: u32 = 5;

/// The CLI must advertise compatibility before the phone can request startup.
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
