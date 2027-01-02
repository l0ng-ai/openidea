//! The folders a path can go on with while it is typed. A typed listing uses only what is
//! already open, one at a time, and what the host didn't answer is unknown, never "no".

use crate::{Session, SshManager, sftp};
use ide_core::{CancellationToken, IdeError, IdeResult, error::ErrorKind};
use parking_lot::Mutex;
use russh_sftp::client::{RawSftpSession, error::Error};
use russh_sftp::protocol::StatusCode;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::any::Any;
use std::collections::HashMap;
use std::sync::{Arc, Weak};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::OwnedMutexGuard;
use tokio::task::{JoinHandle, JoinSet};
use tokio::time::{Instant, sleep, timeout};

/// How long to wait for a turn, or for the host to open the channel. Each request after that has
/// its own limit in `russh_sftp` (10 s), so a big folder may take as long as it keeps coming.
const WAIT: Duration = Duration::from_secs(30);
/// How long the channel stays open after the last listing: enough to type on. A host may allow only
/// a few, and Browse, Open and terminals need theirs.
const IDLE: Duration = Duration::from_secs(3);
/// Links looked up at once: on a host that answers one after another, each still has a second.
const LINKS_AT_ONCE: usize = 8;
/// Entries of any kind, and answers without one, after which a listing is given up.
const MAX_ENTRIES: usize = if cfg!(test) { 10_000 } else { 1_000_000 };

/// What a host told about a directory.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct Folders {
    pub names: Vec<String>,
    /// `false`: it didn't answer everything, so there may be others.
    pub complete: bool,
}

impl Folders {
    /// Leaves out names that can't be opened: a project path has no `\`, and the host sent bytes
    /// that aren't text.
    pub fn new(names: impl IntoIterator<Item = String>, complete: bool) -> Self {
        let mut names: Vec<_> = names.into_iter().filter(|name| !name.contains(['\u{fffd}', '\\'])).collect();
        names.sort_by_cached_key(|name| name.to_lowercase());
        Self { names, complete }
    }
}

fn unanswered() -> IdeError {
    IdeError::new(ErrorKind::TimedOut, "The host did not answer in time")
}

/// One SFTP channel for listings.
struct Channel {
    sftp: Arc<RawSftpSession>,
    end: Option<End>,
}

/// Why the last listing ended early, unless the host said so.
#[derive(Clone, Copy, PartialEq)]
enum End {
    /// No answer: the host may be stuck in the request, and would be in another channel's too.
    Stuck,
    Closed,
}

impl End {
    fn of(e: &Error) -> Option<Self> {
        match e {
            Error::Status(_) => None,
            Error::Timeout => Some(Self::Stuck),
            _ => Some(Self::Closed),
        }
    }
}

impl Channel {
    async fn start(stream: impl AsyncRead + AsyncWrite + Unpin + Send + 'static) -> IdeResult<Self> {
        let sftp = RawSftpSession::new(stream);
        match sftp.init().await {
            // One that hangs at its start is kept as well: another would hang too.
            Ok(_) | Err(Error::Timeout) => {}
            Err(e) => return Err(IdeError::new(ErrorKind::Io, format!("SFTP is not available on this host: {e}"))),
        }
        Ok(Self { sftp: Arc::new(sftp), end: None })
    }

    /// The folders in `path` (absolute, or `~/…`: where a session starts), links to folders too.
    async fn list(&mut self, path: &str, cancel: &CancellationToken) -> IdeResult<Folders> {
        let dir = match path.strip_prefix("~/") {
            Some("") => ".".to_owned(),
            Some(rest) => rest.to_owned(),
            None => crate::windows::drive_path(path).unwrap_or_else(|| path.to_owned()),
        };
        let handle = self.sftp.opendir(&dir).await;
        self.end = handle.as_ref().err().and_then(End::of);
        let handle = handle.map_err(|e| failed(path, e))?.handle;
        let listed = self.read(&handle, &dir, cancel).await;
        let sftp = self.sftp.clone();
        tokio::spawn(async move { sftp.close(handle).await });
        listed
    }

    async fn read(&mut self, handle: &str, dir: &str, cancel: &CancellationToken) -> IdeResult<Folders> {
        let (mut folders, mut links, mut complete) = (Vec::new(), Vec::new(), true);
        let mut seen = 0;
        while complete {
            if cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            let page = match self.sftp.readdir(handle).await {
                Ok(page) => page.files,
                Err(Error::Status(s)) if s.status_code == StatusCode::Eof => break,
                Err(e) => {
                    self.end = End::of(&e);
                    complete = false;
                    break;
                }
            };
            seen += page.len() + 1;
            for file in page {
                // A name with `/` (from a hostile server) would point elsewhere once joined.
                if matches!(file.filename.as_str(), "." | "..") || file.filename.contains('/') {
                } else if file.attrs.is_dir() {
                    folders.push(file.filename);
                } else if file.attrs.is_symlink() {
                    links.push(file.filename);
                }
            }
            complete = seen < MAX_ENTRIES;
        }
        let mut links = links.into_iter();
        let mut asked = JoinSet::new();
        loop {
            while complete
                && asked.len() < LINKS_AT_ONCE
                && let Some(name) = links.next()
            {
                let (sftp, path) = (self.sftp.clone(), sftp::join(dir, &name));
                asked.spawn(async move { (name, sftp.stat(path).await) });
            }
            let Some(link) = asked.join_next().await else { break };
            if cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            match link {
                Ok((name, Ok(target))) if target.attrs.is_dir() => folders.push(name),
                Ok((_, Ok(_) | Err(Error::Status(_)))) => {}
                Ok((_, Err(e))) => {
                    self.end = End::of(&e);
                    complete = false;
                }
                Err(_) => complete = false,
            }
        }
        Ok(Folders::new(folders, complete))
    }
}

fn failed(path: &str, e: Error) -> IdeError {
    let kind = match &e {
        Error::Timeout => return unanswered(),
        Error::Status(s) if s.status_code == StatusCode::NoSuchFile => ErrorKind::NotFound,
        Error::Status(s) if s.status_code == StatusCode::PermissionDenied => ErrorKind::PermissionDenied,
        _ => ErrorKind::Io,
    };
    IdeError::new(kind, format!("{path}: {e}"))
}

/// The channel kept on a connection.
struct Kept {
    /// The connection it belongs to. Weak: closing that one ends the channel too.
    owner: Weak<dyn Any + Send + Sync>,
    /// Still being opened. Runs to its end even when nobody waits, so a late channel gets closed.
    opening: Option<JoinHandle<IdeResult<Channel>>>,
    channel: Option<Channel>,
    used: Instant,
}

/// Held while a listing runs; the next one on that host waits for it.
pub struct Turn(OwnedMutexGuard<Option<Kept>>);

/// Lists folders for typed paths, one listing per host at a time.
#[derive(Default)]
pub struct TypedFolders {
    hosts: Mutex<HashMap<String, Arc<tokio::sync::Mutex<Option<Kept>>>>>,
}

impl TypedFolders {
    /// The folders in `path` on SSH configuration `id`. `None` without a connection to it.
    pub async fn list(
        &self,
        ssh: Arc<SshManager>,
        id: &str,
        path: &str,
        cancel: &CancellationToken,
    ) -> IdeResult<Option<Folders>> {
        let config = id.to_owned();
        let connection = move || {
            let session = ssh.live(&config)?;
            Some((session.clone() as Arc<dyn Any + Send + Sync>, open(session)))
        };
        self.list_on(id, connection, path, cancel).await
    }

    async fn list_on<O>(
        &self,
        host: &str,
        connection: impl FnOnce() -> Option<(Arc<dyn Any + Send + Sync>, O)> + Send + 'static,
        path: &str,
        cancel: &CancellationToken,
    ) -> IdeResult<Option<Folders>>
    where
        O: Future<Output = IdeResult<Channel>> + Send + 'static,
    {
        let (path, stop) = (path.to_owned(), cancel.clone());
        self.in_turn(host, cancel, move |mut turn| async move {
            // Looked up in turn: the connection may be gone since it was asked for.
            let Some((owner, open)) = connection() else { return Ok(None) };
            let owner = Arc::downgrade(&owner);
            let kept = match &mut *turn.0 {
                Some(kept) if kept.owner.ptr_eq(&owner) => kept,
                other => {
                    other.insert(Kept { owner, opening: Some(tokio::spawn(open)), channel: None, used: Instant::now() })
                }
            };
            let listed = kept.list(&path, &stop).await;
            // Neither open nor being opened: the next listing starts anew.
            if kept.channel.is_none() && kept.opening.is_none() {
                *turn.0 = None;
            }
            close_when_idle(turn);
            listed.map(Some)
        })
        .await
    }

    /// Runs `work` when the listing before it on `host` has ended. A cancel ends the wait at once;
    /// work that has started then stops by itself.
    pub async fn in_turn<T, F>(
        &self,
        host: &str,
        cancel: &CancellationToken,
        work: impl FnOnce(Turn) -> F,
    ) -> IdeResult<T>
    where
        T: Send + 'static,
        F: Future<Output = IdeResult<T>> + Send + 'static,
    {
        let turn = self.hosts.lock().entry(host.to_owned()).or_default().clone().lock_owned();
        let turn = tokio::select! {
            biased;
            () = cancel.cancelled() => return Err(IdeError::cancelled()),
            turn = timeout(WAIT, turn) => Turn(turn.map_err(|_| unanswered())?),
        };
        let work = tokio::spawn(work(turn));
        tokio::select! {
            biased;
            () = cancel.cancelled() => Err(IdeError::cancelled()),
            done = work => done.map_err(|e| IdeError::internal(e.to_string()))?,
        }
    }
}

async fn open(session: Arc<Session>) -> IdeResult<Channel> {
    Channel::start(session.sftp_stream().await?).await
}

impl Kept {
    async fn list(&mut self, path: &str, cancel: &CancellationToken) -> IdeResult<Folders> {
        if let Some(opening) = &mut self.opening {
            let opened = timeout(WAIT, opening).await.map_err(|_| unanswered())?;
            self.opening = None;
            self.channel = Some(opened.map_err(|e| IdeError::internal(e.to_string()))??);
        }
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let Some(channel) = &mut self.channel else { return Err(unanswered()) };
        let listed = channel.list(path, cancel).await;
        self.used = Instant::now();
        if channel.end == Some(End::Closed) {
            self.channel = None;
        }
        listed
    }
}

/// Gives the turn back, and the channel too once nothing was listed for a while. Not a stuck one:
/// the host keeps its end, so each new channel would be one less for the project and terminals.
fn close_when_idle(Turn(turn): Turn) {
    let Some(used) = turn.as_ref().map(|kept| kept.used) else { return };
    let host = OwnedMutexGuard::mutex(&turn).clone();
    drop(turn);
    tokio::spawn(async move {
        loop {
            sleep(IDLE).await;
            let mut turn = host.lock().await;
            let Some(kept) = turn.as_ref().filter(|kept| kept.used == used) else { return };
            if kept.channel.as_ref().is_some_and(|channel| channel.end == Some(End::Stuck)) {
                return;
            }
            // One that is still being opened is closed as soon as it is there.
            if kept.opening.as_ref().is_none_or(JoinHandle::is_finished) {
                *turn = None;
                return;
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use russh_sftp::protocol::{Attrs, File, FileAttributes, Handle, Name, Status, Version};
    use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};

    /// A host that answers one request after another, with `names` in every folder: `d…` are
    /// folders, `l…` links to folders, `f…` links to files.
    #[derive(Clone, Default)]
    struct Host {
        names: Vec<String>,
        per_link: Duration,
        /// Hangs before its first answer.
        mute: bool,
        /// Never says that a folder ends.
        endless: bool,
        /// A folder whose listing never starts, until this is notified.
        hung: Arc<tokio::sync::Notify>,
        opened: Arc<AtomicUsize>,
        channels: Arc<AtomicUsize>,
        handles: Arc<AtomicUsize>,
    }

    struct Server {
        host: Host,
        listed: bool,
    }

    impl Drop for Server {
        fn drop(&mut self) {
            self.host.channels.fetch_sub(1, SeqCst);
        }
    }

    fn attrs(mode: u32) -> FileAttributes {
        FileAttributes { permissions: Some(mode), ..FileAttributes::empty() }
    }

    impl russh_sftp::server::Handler for Server {
        type Error = StatusCode;

        fn unimplemented(&self) -> StatusCode {
            StatusCode::OpUnsupported
        }

        async fn init(&mut self, _: u32, _: HashMap<String, String>) -> Result<Version, StatusCode> {
            if self.host.mute {
                std::future::pending().await
            }
            Ok(Version::new())
        }

        async fn opendir(&mut self, id: u32, path: String) -> Result<Handle, StatusCode> {
            match path.as_str() {
                "/hung/" => self.host.hung.notified().await,
                "/gone/" => return Err(StatusCode::NoSuchFile),
                "/locked/" => return Err(StatusCode::PermissionDenied),
                _ => {}
            }
            self.listed = false;
            self.host.handles.fetch_add(1, SeqCst);
            Ok(Handle { id, handle: "h".into() })
        }

        async fn readdir(&mut self, id: u32, _: String) -> Result<Name, StatusCode> {
            if std::mem::replace(&mut self.listed, true) && !self.host.endless {
                return Err(StatusCode::Eof);
            }
            let file = |name: &String| {
                let mode = if name.starts_with('d') || name == "." { 0o040_755 } else { 0o120_777 };
                File::new(name.clone(), attrs(mode))
            };
            Ok(Name { id, files: self.host.names.iter().map(file).collect() })
        }

        async fn stat(&mut self, id: u32, path: String) -> Result<Attrs, StatusCode> {
            sleep(self.host.per_link).await;
            let mode = if path.contains("/l") { 0o040_755 } else { 0o100_644 };
            Ok(Attrs { id, attrs: attrs(mode) })
        }

        async fn close(&mut self, id: u32, _: String) -> Result<Status, StatusCode> {
            self.host.handles.fetch_sub(1, SeqCst);
            Ok(Status { id, status_code: StatusCode::Ok, error_message: String::new(), language_tag: String::new() })
        }
    }

    type Opening = std::pin::Pin<Box<dyn Future<Output = IdeResult<Channel>> + Send>>;

    impl Host {
        fn new(names: impl IntoIterator<Item = String>) -> Self {
            Self { names: names.into_iter().collect(), ..Self::default() }
        }

        /// The connection `owner`, whose channels take `delay` to open.
        fn on(
            &self,
            owner: &Arc<dyn Any + Send + Sync>,
            delay: Duration,
        ) -> impl FnOnce() -> Option<(Arc<dyn Any + Send + Sync>, Opening)> + Send + use<> {
            let (host, owner) = (self.clone(), owner.clone());
            move || {
                Some((
                    owner,
                    Box::pin(async move {
                        host.opened.fetch_add(1, SeqCst);
                        host.channels.fetch_add(1, SeqCst);
                        sleep(delay).await;
                        let (ours, theirs) = tokio::io::duplex(1 << 16);
                        russh_sftp::server::run(theirs, Server { host, listed: false }).await;
                        Channel::start(ours).await
                    }),
                ))
            }
        }
    }

    fn connection() -> Arc<dyn Any + Send + Sync> {
        Arc::new(0_u8)
    }

    const NOW: Duration = Duration::ZERO;

    fn numbered(kind: char, n: usize) -> impl Iterator<Item = String> {
        (0..n).map(move |i| format!("{kind}{i:02}"))
    }

    #[tokio::test(start_paused = true)]
    async fn a_link_the_host_did_not_answer_for_is_unknown_not_a_file() {
        let owner = connection();
        for (per_link, complete) in [(800, true), (3000, false)] {
            let mut host = Host::new(numbered('l', 24).chain(numbered('f', 3)).chain(numbered('d', 2)));
            host.per_link = Duration::from_millis(per_link);
            let typed = TypedFolders::default();
            let listed = typed.list_on("h", host.on(&owner, NOW), "/srv/", &CancellationToken::new()).await;
            let listed = listed.unwrap().unwrap();
            assert_eq!(listed.complete, complete, "{per_link} ms per link");
            assert_eq!(listed.names[..2], ["d00", "d01"]);
            assert_eq!(listed.names.len() == 26, complete, "{listed:?}");
            assert!(listed.names.iter().all(|name| !name.starts_with('f')));
        }
    }

    #[tokio::test(start_paused = true)]
    async fn listings_given_up_at_any_moment_share_one_channel() {
        let host = Host::new(numbered('l', 40));
        let (typed, owner) = (TypedFolders::default(), connection());
        // While the channel opens, while the host answers, and while it hangs in one folder.
        for (path, delay, after) in [("/srv/", 900, 50), ("/srv/", 900, 7), ("/hung/", 0, 700), ("/hung/", 0, 12_000)] {
            for _ in 0..30 {
                let cancel = CancellationToken::new();
                let listing = typed.list_on("h", host.on(&owner, Duration::from_millis(delay)), path, &cancel);
                tokio::select! {
                    listed = listing => assert!(listed.is_err() || path == "/srv/"),
                    () = sleep(Duration::from_millis(after)) => {}
                }
                cancel.cancel();
            }
            assert_eq!(host.opened.load(SeqCst), 1, "{path} {after}");
        }
        // Not replaced while the host is stuck, however long nothing is typed.
        sleep(Duration::from_secs(600)).await;
        assert_eq!(host.channels.load(SeqCst), 1);
        let stuck = typed.list_on("h", host.on(&owner, NOW), "/srv/", &CancellationToken::new()).await;
        assert_eq!(stuck.unwrap_err().kind, ErrorKind::TimedOut);
        host.hung.notify_one();
        for _ in 0..200 {
            host.hung.notify_waiters();
            sleep(Duration::from_millis(1)).await;
        }
        let listed = typed.list_on("h", host.on(&owner, NOW), "/srv/", &CancellationToken::new()).await;
        assert_eq!(listed.unwrap().unwrap().names.len(), 40);
        assert_eq!(host.opened.load(SeqCst), 1);
        // Closed once it isn't needed.
        sleep(2 * IDLE).await;
        assert_eq!(host.channels.load(SeqCst), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn typing_on_reuses_the_channel_and_a_pause_gives_it_back() {
        let (typed, owner, host) = (TypedFolders::default(), connection(), Host::new(numbered('d', 1)));
        let list = async || {
            let listed = typed.list_on("h", host.on(&owner, NOW), "/srv/", &CancellationToken::new()).await;
            assert!(listed.unwrap().unwrap().complete);
        };
        // A name typed at 40 words a minute, then the next.
        for _ in 0..10 {
            list().await;
            sleep(Duration::from_millis(2500)).await;
        }
        assert_eq!((host.opened.load(SeqCst), host.channels.load(SeqCst)), (1, 1));
        sleep(Duration::from_secs(1)).await;
        assert_eq!(host.channels.load(SeqCst), 0, "free for Browse and Open");
        list().await;
        assert_eq!(host.opened.load(SeqCst), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn a_channel_that_opens_too_late_is_waited_for_then_closed() {
        let (typed, owner, host) = (TypedFolders::default(), connection(), Host::new(numbered('d', 1)));
        for _ in 0..3 {
            let late = typed.list_on("h", host.on(&owner, 4 * WAIT), "/srv/", &CancellationToken::new()).await;
            assert_eq!(late.unwrap_err().kind, ErrorKind::TimedOut);
        }
        assert_eq!(host.opened.load(SeqCst), 1);
        sleep(4 * WAIT).await;
        assert_eq!(host.channels.load(SeqCst), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn a_host_that_hangs_from_the_start_costs_one_channel() {
        let (typed, owner) = (TypedFolders::default(), connection());
        let host = Host { mute: true, ..Host::default() };
        for _ in 0..5 {
            let listed = typed.list_on("h", host.on(&owner, NOW), "/srv/", &CancellationToken::new()).await;
            assert_eq!(listed.unwrap_err().kind, ErrorKind::TimedOut);
            sleep(2 * IDLE).await;
        }
        assert_eq!(host.opened.load(SeqCst), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn a_folder_without_an_end_is_given_up() {
        let (typed, owner) = (TypedFolders::default(), connection());
        let names = std::iter::once("d".to_owned()).chain(numbered('f', 999));
        let host = Host { endless: true, ..Host::new(names) };
        let listed = typed.list_on("h", host.on(&owner, NOW), "/srv/", &CancellationToken::new()).await;
        assert!(!listed.unwrap().unwrap().complete);
    }

    #[tokio::test(start_paused = true)]
    async fn asks_only_a_connection_that_is_open_when_its_turn_comes() {
        let typed = TypedFolders::default();
        let host = Host::new([".", "..", "d a", "d-rf", "x/d", "d\u{fffd}", "d\\b", "d資料"].map(str::to_owned));
        let ask = async |connected: Option<&Arc<dyn Any + Send + Sync>>, path: &str| {
            let on = connected.map(|owner| host.on(owner, NOW));
            typed.list_on("h", move || on.and_then(|on| on()), path, &CancellationToken::new()).await
        };
        assert!(ask(None, "/srv/").await.unwrap().is_none());
        assert_eq!(host.opened.load(SeqCst), 0);
        let first = connection();
        let listed = ask(Some(&first), "~/").await.unwrap().unwrap();
        assert_eq!(listed, Folders { names: ["d a", "d-rf", "d資料"].map(str::to_owned).into(), complete: true });
        assert_eq!(ask(Some(&first), "/gone/").await.unwrap_err().kind, ErrorKind::NotFound);
        assert_eq!(ask(Some(&first), "/locked/").await.unwrap_err().kind, ErrorKind::PermissionDenied);
        assert_eq!(host.opened.load(SeqCst), 1);
        assert!(ask(None, "/srv/").await.unwrap().is_none());
        ask(Some(&connection()), "/srv/").await.unwrap().unwrap();
        assert_eq!(host.opened.load(SeqCst), 2);
        tokio::task::yield_now().await;
        assert_eq!((host.channels.load(SeqCst), host.handles.load(SeqCst)), (1, 0));
    }
}
