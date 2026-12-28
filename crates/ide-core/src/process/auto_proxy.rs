//! The proxy variables children get in Auto mode when only this process can read the system's
//! proxy (a macOS PAC script): the address of a local forwarder that routes each connection.

use super::{Change, child_var_in, same_key};
use crate::proxy_settings::{LOOPBACK, PROXY_ENV};
use std::ffi::{OsStr, OsString};
use std::path::Path;
use std::sync::OnceLock;

const FORWARDED: [&str; 4] = ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy"];
const NO_PROXY: [&str; 2] = ["NO_PROXY", "no_proxy"];

static FORWARDER: OnceLock<fn() -> Option<String>> = OnceLock::new();

/// Registers what gives the forwarder's URL, or `None` while children need none. Asked for
/// every child, so it must be cheap. The first registration stays.
pub fn set_auto_proxy(url: fn() -> Option<String>) {
    let _ = FORWARDER.set(url);
}

/// Whether `program` hands its environment on to containers (`${HTTPS_PROXY}` in a Compose
/// file, `${localEnv:HTTPS_PROXY}` in `devcontainer.json`), where the forwarder's address
/// means the container itself: it never gets one. `OPENIDEA_DOCKER` names another executable.
pub fn is_container_cli(program: impl AsRef<Path>) -> bool {
    let program = program.as_ref();
    if std::env::var_os("OPENIDEA_DOCKER").is_some_and(|docker| program == Path::new(&docker)) {
        return true;
    }
    let name = program.file_stem();
    name.is_some_and(|name| ["docker", "docker-compose", "devcontainer"].iter().any(|cli| name == *cli))
}

/// What a child whose environment is this process's with `changes` and then `own` gets on
/// top: nothing when that names a proxy in either case (an empty value counts, it turns the
/// proxy off), and no `NO_PROXY` when there is one. Decided once, with the names set later
/// too: tools read either case of a name, so a lowercase one of ours would win over the
/// user's uppercase one.
pub(super) fn changes(changes: &[Change], own: &[OsString]) -> Vec<Change> {
    let has = |name: &&str| {
        let name = OsStr::new(name);
        own.iter().any(|k| same_key(k, name)) || child_var_in(changes, name).is_some()
    };
    if PROXY_ENV.iter().any(has) {
        return Vec::new();
    }
    let Some(url) = FORWARDER.get().and_then(|url| url()) else { return Vec::new() };
    let set = |name: &str, value: &str| (OsString::from(name), Some(OsString::from(value)));
    let mut added: Vec<_> = FORWARDED.iter().map(|name| set(name, &url)).collect();
    if !NO_PROXY.iter().any(has) {
        added.extend(NO_PROXY.iter().map(|name| set(name, &LOOPBACK.join(","))));
    }
    added
}
