//! Reopen in Container for a project opened over SSH. The desktop runs
//! `openidea-server --devcontainer <request>` on the host over its SSH session, and that process
//! does everything Docker is needed for, in the environment that starts the container: it checks
//! the host's trust, starts the container (or finds it still running), copies itself into it and
//! says what it opened. Then it runs the backend with `docker exec`, whose protocol follows on the
//! same stdin and stdout, and answers forwarded connections on a private socket.

#[cfg(target_os = "linux")]
mod host;

use ide_core::{IdeError, IdeResult};
use ide_remote::devcontainer::{UP_TIMEOUT, Up};
use ide_remote::server_install::{LONGEST_MARKED, marked};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::time::Duration;

pub const MODE: &str = "--devcontainer";
const INSTALL_TIMEOUT: Duration = Duration::from_secs(300);
/// The longest an opening may take: another start of the project, its own, and the installation.
pub const OPEN_TIMEOUT: Duration = Duration::from_secs(2 * UP_TIMEOUT.as_secs() + 2 * INSTALL_TIMEOUT.as_secs());
/// Characters kept of an error, up to six bytes each in a step.
const LONGEST_ERROR: usize = 8 * 1024;

/// What the desktop asks for.
#[derive(Debug, Serialize, Deserialize)]
pub struct Request {
    /// The project on the host, as its SSH window opened it.
    pub folder: PathBuf,
    /// Its `devcontainer.json`, relative to the folder (empty: the default one).
    pub config: String,
    /// Stop another build's backend that still holds the project.
    pub replace: bool,
    /// The container a window that lost its connection was open in.
    pub reattach: Option<Up>,
}

/// What the host tells the desktop, after an empty [`marked`] line that says it knows the request.
#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "step", rename_all = "camelCase")]
pub enum Step {
    /// The backend's protocol follows.
    Opened(Opened),
    Failed {
        message: String,
    },
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Opened {
    pub up: Up,
    pub ports: Vec<(Option<String>, u16)>,
    /// The socket on the host that carries forwarded connections, see [`crate::forward_socket`].
    pub socket: String,
}

impl Step {
    /// An error; of a long one the end, where a tool says what went wrong.
    fn failed(message: &str) -> Self {
        let cut = message.chars().count().saturating_sub(LONGEST_ERROR);
        let end: String = message.chars().skip(cut).collect();
        Self::Failed { message: if cut == 0 { end } else { format!("…{end}") } }
    }

    /// Says it to the window; an error when that is gone.
    fn print(&self) -> IdeResult<()> {
        let line = marked(&serde_json::to_string(self).map_err(|e| IdeError::internal(e.to_string()))?);
        if line.len() > LONGEST_MARKED {
            return Err(IdeError::invalid("The dev container's configuration forwards too many ports."));
        }
        Ok(say(&line)?)
    }
}

fn say(line: &str) -> std::io::Result<()> {
    use std::io::Write;
    let mut out = std::io::stdout().lock();
    out.write_all(line.as_bytes()).and_then(|()| out.flush())
}

/// Answers `request` and serves the container until the window is done with it.
pub fn run(base: &Path, request: &str) {
    // A window that is gone by now ends the start below.
    let _ = say(&marked(""));
    let request = serde_json::from_str(request).map_err(|e| IdeError::invalid(e.to_string()));
    if let Err(error) = request.and_then(|request| serve(base, request)) {
        let _ = Step::failed(&error.message).print();
    }
}

#[cfg(target_os = "linux")]
fn serve(base: &Path, request: Request) -> IdeResult<()> {
    host::run(base, request)
}

#[cfg(not(target_os = "linux"))]
fn serve(_: &Path, _: Request) -> IdeResult<()> {
    Err(IdeError::unavailable("Reopening an SSH project in its dev container needs a Linux host."))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_longest_error_fits_a_step() {
        let Step::Failed { message } = Step::failed(&"\u{1}".repeat(300_000)) else { unreachable!() };
        assert!(marked(&serde_json::to_string(&Step::Failed { message }).unwrap()).len() <= LONGEST_MARKED);
    }
}
