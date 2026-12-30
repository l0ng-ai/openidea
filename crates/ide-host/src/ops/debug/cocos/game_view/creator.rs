//! Bind Game View discovery to the editor that actually opened this project.
//! The browser picker never supplies a process ID or executable for this path.
use std::path::PathBuf;

#[cfg(windows)]
mod endpoint;
#[cfg(windows)]
mod installation;
#[cfg(windows)]
mod native;
#[cfg(windows)]
mod signature;
#[cfg(windows)]
pub(super) use native::{find, launch, owns_endpoint, suggested_editor};

#[derive(Debug, Clone)]
pub(super) struct Instance {
    pub(super) pid: u32,
    pub(super) port: Option<u16>,
    pub(super) executable: PathBuf,
    #[cfg(windows)]
    process: std::sync::Arc<std::os::windows::io::OwnedHandle>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum FindError {
    #[cfg(windows)]
    Ambiguous,
    Unsupported,
    #[cfg(windows)]
    Unavailable,
}

#[cfg(not(windows))]
pub(super) fn find(_: &std::path::Path) -> Result<Option<Instance>, FindError> {
    Err(FindError::Unsupported)
}

#[cfg(not(windows))]
pub(super) fn suggested_editor(_: &std::path::Path) -> Option<PathBuf> {
    None
}

#[cfg(not(windows))]
pub(super) fn owns_endpoint(_: &Instance) -> bool {
    false
}

#[cfg(not(windows))]
pub(super) fn launch(_: &std::path::Path, _: &std::path::Path, _: impl FnOnce() -> bool) -> ide_core::IdeResult<()> {
    Err(ide_core::IdeError::unavailable("Game View debugging requires a verified Windows installation of Creator."))
}
