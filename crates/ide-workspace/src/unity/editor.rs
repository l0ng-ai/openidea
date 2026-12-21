//! The connection to the running Unity Editor, through the OpenIDEA package for Unity
//! (l0ng-ai/openidea-unity, 1.1.0 and later).
//!
//! The package speaks the UDP protocol of Unity's Visual Studio Editor package on a loopback port
//! derived from the Editor's process id, plus `Step` and `State`. Two Editors can map to the same
//! port, so every exchange asks for the project path first.

use super::is_project;
use ide_core::event::UnityEditorState;
use ide_core::{CancellationToken, IdeError, IdeEvent, IdeResult, SharedSink};
use parking_lot::{Condvar, Mutex};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::io::{self, Read};
use std::net::{Ipv4Addr, UdpSocket};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

const REFRESH: i32 = 8;
const PROJECT_PATH: i32 = 15;
/// Answered with the words that apply: `playing`, `paused`, `compiling`, `errors`.
const STATE: i32 = 1001;

const POLL: Duration = Duration::from_secs(1);
/// Between polls after a command, so that the buttons follow at once.
const POLL_AFTER_COMMAND: Duration = Duration::from_millis(200);
const HURRY: Duration = Duration::from_secs(3);
/// Unity answers from its update loop.
const ANSWER: Duration = Duration::from_secs(1);
/// Saving several files asks for one refresh.
const REFRESH_DELAY: Duration = Duration::from_millis(500);
/// A script reload or an import takes less; after it the package is taken to be gone.
const RECONNECT: Duration = Duration::from_secs(60);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum UnityCommand {
    /// Imports changed files, whatever Unity's Auto Refresh preference says.
    Refresh,
    Play,
    Stop,
    Pause,
    Unpause,
    Step,
}

impl UnityCommand {
    fn message(self) -> Vec<u8> {
        match self {
            Self::Refresh => message(REFRESH, "force"),
            Self::Play => message(3, ""),
            Self::Stop => message(4, ""),
            Self::Pause => message(5, ""),
            Self::Unpause => message(6, ""),
            Self::Step => message(1000, ""),
        }
    }
}

#[derive(Default)]
struct Inner {
    following: bool,
    state: UnityEditorState,
    refresh_at: Option<Instant>,
    hurry_until: Option<Instant>,
}

pub struct UnityEditor {
    root: PathBuf,
    sink: SharedSink,
    trusted: Arc<AtomicBool>,
    closed: CancellationToken,
    inner: Mutex<Inner>,
    wake: Condvar,
}

impl UnityEditor {
    pub fn new(root: PathBuf, sink: SharedSink, trusted: Arc<AtomicBool>, closed: CancellationToken) -> Arc<Self> {
        Arc::new(Self { root, sink, trusted, closed, inner: Mutex::default(), wake: Condvar::new() })
    }

    fn allowed(&self) -> bool {
        !self.closed.is_cancelled() && self.trusted.load(Ordering::Acquire)
    }

    /// Start following a trusted Unity project, including after leaving Restricted Mode.
    pub fn follow(self: &Arc<Self>) -> UnityEditorState {
        if !self.allowed() || !is_project(&self.root) {
            return UnityEditorState::NotRunning;
        }
        let mut inner = self.inner.lock();
        if !inner.following {
            let this = self.clone();
            match std::thread::Builder::new().name("unity-editor".into()).spawn(move || this.run()) {
                Ok(_) => inner.following = true,
                Err(error) => tracing::warn!(%error, "cannot follow the Unity Editor"),
            }
        }
        inner.state
    }

    /// Whether saving `path` gives a followed Editor something to import.
    pub fn imports(&self, path: &Path) -> bool {
        self.allowed()
            && self.inner.lock().following
            && path.strip_prefix(&self.root).is_ok_and(|rel| rel.starts_with("Assets") || rel.starts_with("Packages"))
    }

    /// Refreshes shortly, as Unity's Auto Refresh preference allows. A refresh that falls into a
    /// script reload follows it.
    pub fn refresh_soon(&self) {
        self.inner.lock().refresh_at = Some(Instant::now() + REFRESH_DELAY);
        self.wake.notify_one();
    }

    /// Blocks until the Editor confirmed its project, for [`ANSWER`] at most.
    pub fn send(&self, command: UnityCommand) -> IdeResult<()> {
        match self.look() {
            Found::Connected(socket, _) => {
                socket.send(&command.message())?;
                self.inner.lock().hurry_until = Some(Instant::now() + HURRY);
                self.wake.notify_one();
                Ok(())
            }
            Found::NotRunning => Err(IdeError::unavailable("No Unity Editor has this project open")),
            Found::OtherProject | Found::Silent(_) => Err(IdeError::unavailable("The Unity Editor did not answer")),
        }
    }

    /// The Editor, as long as the project is open and trusted: also once Unity answered, which takes
    /// up to [`ANSWER`], so that nothing is sent after either ended.
    fn look(&self) -> Found {
        if !self.allowed() || !is_project(&self.root) {
            return Found::NotRunning;
        }
        let found = look(&self.root);
        if self.allowed() { found } else { Found::NotRunning }
    }

    fn run(&self) {
        let mut answered: Option<(u32, Instant)> = None;
        while !self.closed.is_cancelled() {
            let found = self.look();
            let mut inner = self.inner.lock();
            if !self.allowed() {
                // A later trusted follow starts a fresh worker without any queued refresh.
                *inner = Inner::default();
                return;
            }
            let state = match &found {
                Found::NotRunning => UnityEditorState::NotRunning,
                Found::Connected(_, (pid, state)) => {
                    answered = Some((*pid, Instant::now()));
                    *state
                }
                Found::Silent(pid) if answered.is_some_and(|(p, at)| p == *pid && at.elapsed() < RECONNECT) => {
                    UnityEditorState::Reconnecting
                }
                Found::Silent(_) | Found::OtherProject => UnityEditorState::NotConnected,
            };

            let changed = std::mem::replace(&mut inner.state, state) != state;
            let now = Instant::now();
            match &found {
                Found::Connected(socket, _) if inner.refresh_at.is_some_and(|at| at <= now) => {
                    inner.refresh_at = None;
                    inner.hurry_until = Some(now + HURRY);
                    if let Err(error) = socket.send(&message(REFRESH, "")) {
                        tracing::warn!(%error, "cannot refresh Unity");
                    }
                }
                // Unity imports what changed when it opens the project.
                _ if matches!(state, UnityEditorState::NotRunning | UnityEditorState::NotConnected) => {
                    inner.refresh_at = None;
                }
                _ => {}
            }
            if changed {
                // The sink may call back into the project.
                parking_lot::MutexGuard::unlocked(&mut inner, || self.sink.emit(IdeEvent::UnityEditor { state }));
            }
            let hurry = inner.hurry_until.is_some_and(|until| until > now);
            let mut wait = if hurry { POLL_AFTER_COMMAND } else { POLL };
            if let Some(at) = inner.refresh_at {
                wait = wait.min(at.saturating_duration_since(now).max(POLL_AFTER_COMMAND));
            }
            self.wake.wait_for(&mut inner, wait);
        }
    }
}

enum Found {
    /// No live process, also when a crash left `EditorInstance.json` behind.
    NotRunning,
    /// The process of this id runs but doesn't answer.
    Silent(u32),
    /// Another Editor answers on the port.
    OtherProject,
    Connected(UdpSocket, (u32, UnityEditorState)),
}

fn look(root: &Path) -> Found {
    let Some(pid) = editor_pid(root).filter(|pid| ide_core::process::process_alive(*pid)) else {
        return Found::NotRunning;
    };
    match ask(root, pid) {
        Ok(Some((socket, state))) => Found::Connected(socket, (pid, state)),
        Ok(None) => Found::OtherProject,
        Err(_) => Found::Silent(pid),
    }
}

/// The process id Unity writes while it has the project open.
fn editor_pid(root: &Path) -> Option<u32> {
    let file = std::fs::File::open(root.join("Library/EditorInstance.json")).ok()?;
    let json: serde_json::Value = serde_json::from_reader(file.take(64 * 1024)).ok()?;
    json.get("process_id")?.as_u64()?.try_into().ok()
}

fn port(pid: u32) -> u16 {
    (56000 + pid % 1000 + 2) as u16
}

/// The state of the Editor with process id `pid`; `None` when it has another project open.
fn ask(root: &Path, pid: u32) -> io::Result<Option<(UdpSocket, UnityEditorState)>> {
    let socket = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0))?;
    // Connected: only that port's datagrams arrive, and a closed port is an error at once.
    socket.connect((Ipv4Addr::LOCALHOST, port(pid)))?;
    socket.send(&message(PROJECT_PATH, ""))?;
    socket.send(&message(STATE, ""))?;
    let deadline = Instant::now() + ANSWER;
    let mut buffer = [0; 8 * 1024];
    let (mut confirmed, mut state) = (false, None);
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err(io::ErrorKind::TimedOut.into());
        }
        socket.set_read_timeout(Some(left))?;
        let length = socket.recv(&mut buffer)?;
        match parse(&buffer[..length]) {
            Some((PROJECT_PATH, path)) if !same_folder(root, Path::new(path)) => return Ok(None),
            Some((PROJECT_PATH, _)) => confirmed = true,
            Some((STATE, words)) => {
                let is = |word| words.split(' ').any(|w| w == word);
                state = Some(UnityEditorState::Connected {
                    playing: is("playing"),
                    paused: is("paused"),
                    compiling: is("compiling"),
                    compile_errors: is("errors"),
                });
            }
            _ => {}
        }
        if let (true, Some(state)) = (confirmed, state) {
            return Ok(Some((socket, state)));
        }
    }
}

fn same_folder(a: &Path, b: &Path) -> bool {
    a == b || matches!((ide_core::canonicalize(a), ide_core::canonicalize(b)), (Ok(a), Ok(b)) if a == b)
}

fn message(kind: i32, value: &str) -> Vec<u8> {
    let mut bytes = kind.to_le_bytes().to_vec();
    bytes.extend((value.len() as i32).to_le_bytes());
    bytes.extend(value.as_bytes());
    bytes
}

fn parse(datagram: &[u8]) -> Option<(i32, &str)> {
    let (kind, rest) = datagram.split_first_chunk()?;
    let (length, value) = rest.split_first_chunk()?;
    let value = value.get(..i32::from_le_bytes(*length).try_into().ok()?)?;
    Some((i32::from_le_bytes(*kind), std::str::from_utf8(value).ok()?))
}

#[cfg(test)]
mod tests;
