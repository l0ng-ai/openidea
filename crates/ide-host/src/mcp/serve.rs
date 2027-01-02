//! `openidea mcp serve`: the MCP server in a process without windows. It serves the background
//! projects while its caller or a client needs them and no other OpenIDEA's server runs. It makes
//! way for one that starts, project by project, and serves again when that one is gone.

#[cfg(test)]
mod tests;

use crate::Host;
use crate::plugins::PluginHost;
use ide_core::settings::{McpBackgroundProjects, McpServerSettings};
use ide_core::{CancellationToken, IdeError, IdeResult};
use ide_mcp::Discovery;
use ide_workspace::SettingsStore;
use std::fs::{File, TryLockError};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime};

/// How often the settings, the trust decisions and the other servers are looked at.
const CHECK_EVERY: Duration = Duration::from_secs(2);

/// How long an app that closed has to start its server again, on the port it had. A restart
/// takes a few seconds, after an update too.
const RESTART_TIME: Duration = Duration::from_secs(10);

/// How long the server stays after its caller and its last client have gone: an agent that
/// restarts or reconnects finds its projects loaded.
const LINGER: Duration = Duration::from_secs(30);

/// Held by the one process that serves this way, relative to the app data directory. Its time of
/// change is when the last of them ended.
const LOCK_FILE: &str = "mcp/serve.lock";

/// What [`serve`] is doing.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Progress {
    /// Another OpenIDEA's server runs; this one starts when that one is gone.
    Waiting,
    /// The server listens here.
    Serving(SocketAddr),
}

/// Why the settings leave nothing to serve without a window, and what to turn on.
pub fn cannot_serve(settings: &McpServerSettings) -> Option<&'static str> {
    if !settings.enabled {
        return Some(
            "the MCP server is off: turn on Enable MCP server in OpenIDEA's Settings › Agents › MCP › IDE Server",
        );
    }
    (settings.background_projects == McpBackgroundProjects::Off).then_some(
        "no project is served without a window: choose which ones in OpenIDEA's Settings › Agents › MCP › \
         IDE Server › Serve without a window",
    )
}

fn refuse(settings: &McpServerSettings) -> IdeResult<()> {
    cannot_serve(settings).map_or(Ok(()), |reason| Err(IdeError::unavailable(reason)))
}

/// Serves the background projects until `stop`, or until `caller_gone` and no client is left;
/// fails when the settings don't let it. `build` makes the host, anew each time it is this
/// process's turn to serve.
pub async fn serve(
    config_dir: &Path,
    data_dir: &Path,
    caller_gone: CancellationToken,
    stop: CancellationToken,
    report: impl Fn(Progress),
    build: impl FnMut() -> IdeResult<(Arc<Host>, Arc<PluginHost>)>,
) -> IdeResult<()> {
    let discovery = ide_mcp::discovery_path(data_dir);
    let turns = Turns {
        settings: SettingsStore::load(config_dir, None),
        lock: data_dir.join(LOCK_FILE),
        discovery: discovery.clone(),
        another_serves: || Discovery::elsewhere(&discovery).is_some(),
        caller_gone,
        stop,
        report,
        check_every: CHECK_EVERY,
        restart_time: RESTART_TIME,
        linger: LINGER,
    };
    turns.serve(build).await
}

/// Decides when it is this process's turn to serve.
struct Turns<A, R> {
    settings: SettingsStore,
    lock: PathBuf,
    discovery: PathBuf,
    /// Whether the server of another process runs.
    another_serves: A,
    caller_gone: CancellationToken,
    stop: CancellationToken,
    report: R,
    check_every: Duration,
    restart_time: Duration,
    linger: Duration,
}

/// Why a turn ended.
enum End {
    /// It was stopped, or nobody needs it any more.
    Done,
    /// Another server took the last project over.
    HandedOver,
}

impl<A: Fn() -> bool, R: Fn(Progress)> Turns<A, R> {
    async fn serve(&self, mut build: impl FnMut() -> IdeResult<(Arc<Host>, Arc<PluginHost>)>) -> IdeResult<()> {
        self.settings.reload_checked()?;
        while let Some(lock) = self.next().await? {
            let (host, plugins) = Host::in_place(&mut build)?;
            let end = self.attend(&host).await;
            stop(&host, &plugins).await;
            // Before the lock: whoever takes it next finds the projects closed.
            drop((host, plugins));
            if let Err(error) = lock.set_modified(SystemTime::now()) {
                tracing::warn!(%error, "MCP server: the next one waits for an app to restart");
            }
            drop(lock);
            if let End::Done = end? {
                break;
            }
        }
        Ok(())
    }

    /// Waits for this process's turn, which lasts as long as the returned lock is held.
    /// `None` when it was stopped or the caller has gone: no client uses a server that waits.
    async fn next(&self) -> IdeResult<Option<File>> {
        let mut readable = true;
        let mut waiting = false;
        loop {
            let lock = Host::in_place(|| -> IdeResult<Option<File>> {
                // A host built on settings that cannot be read would serve nothing.
                if !reload(&self.settings, &mut readable) {
                    return Ok(None);
                }
                let settings = self.settings.effective().mcp_server;
                refuse(&settings)?;
                let Some(lock) = try_lock(&self.lock)? else { return Ok(None) };
                let wait = (self.another_serves)() || (settings.fixed_port && self.app_may_restart(&lock));
                Ok((!wait).then_some(lock))
            })?;
            // After the look at the settings: they are the reason to name if both hold.
            if self.stop.is_cancelled() || self.caller_gone.is_cancelled() {
                return Ok(None);
            }
            if lock.is_some() {
                return Ok(lock);
            }
            if !waiting {
                waiting = true;
                (self.report)(Progress::Waiting);
            }
            tokio::select! {
                () = self.caller_gone.cancelled() => {}
                () = self.pause() => {}
            }
        }
    }

    /// Whether an app's server ended so recently that the app may be restarting. It takes no wait
    /// after a server without a window, which marks its end on the lock.
    fn app_may_restart(&self, lock: &File) -> bool {
        let (Ok(changed), Ok(ended)) =
            (Discovery::servers_changed(&self.discovery), lock.metadata().and_then(|lock| lock.modified()))
        else {
            return false;
        };
        changed > ended && changed.elapsed().is_ok_and(|since| since < self.restart_time)
    }

    /// Runs the server of `host` until the turn ends.
    async fn attend(&self, host: &Arc<Host>) -> IdeResult<End> {
        host.start_background_sweeper();
        let mut applied = host.global_settings.effective().mcp_server;
        // The host read them after `next` did.
        refuse(&applied)?;
        Host::in_place(|| host.mcp.apply(host));
        let mut address = host.mcp.listening()?;
        (self.report)(Progress::Serving(address));
        let mut readable = true;
        let mut handed_over = false;
        loop {
            self.pause().await;
            let unused = || host.mcp.idle_for().is_some_and(|idle| idle >= self.linger);
            if self.stop.is_cancelled() || (self.caller_gone.is_cancelled() && unused()) {
                return Ok(End::Done);
            }
            Host::in_place(|| reload(&host.global_settings, &mut readable));
            let wanted = host.global_settings.effective().mcp_server;
            if wanted != applied {
                refuse(&wanted)?;
                Host::in_place(|| host.mcp.apply(host));
                applied = wanted;
                let listening = host.mcp.listening()?;
                if listening != address {
                    address = listening;
                    (self.report)(Progress::Serving(address));
                }
            }
            reload_trust(host).await;
            if !Host::in_place(&self.another_serves) {
                host.mcp_background.resume();
                handed_over = false;
            } else if Host::in_place(|| host.mcp_background.retire(host)) {
                // One check later: the answer of the last call may still be on its way.
                if handed_over {
                    return Ok(End::HandedOver);
                }
                handed_over = true;
            }
        }
    }

    /// Returns when it is time for the next check, or as soon as it is stopped.
    async fn pause(&self) {
        tokio::select! {
            () = self.stop.cancelled() => {}
            () = tokio::time::sleep(self.check_every) => {}
        }
    }
}

/// Reads the settings again; a file that cannot be read keeps the ones there are. Returns
/// whether it could be read, which `readable` remembers so that one failure is logged once.
fn reload(settings: &SettingsStore, readable: &mut bool) -> bool {
    let reloaded = settings.reload_checked();
    if let Err(error) = &reloaded
        && *readable
    {
        tracing::warn!("MCP server: keeping the settings: {}", error.message);
    }
    *readable = reloaded.is_ok();
    *readable
}

/// Applies the trust decisions another process made. Decisions that cannot be read serve nothing.
async fn reload_trust(host: &Host) {
    let before = host.trust.decisions().ok();
    let reloaded = Host::in_place(|| host.trust.reload());
    if host.trust.decisions().ok() == before {
        return;
    }
    if let Err(error) = reloaded.and(host.refresh_project_trust().await) {
        tracing::warn!("MCP server: project trust: {}", error.message);
    }
}

/// `None` while another process holds the lock.
fn try_lock(path: &Path) -> IdeResult<Option<File>> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let new = !path.exists();
    let lock = File::options().create(true).truncate(false).read(true).write(true).open(path)?;
    if new {
        // No server without a window has ended yet.
        lock.set_modified(SystemTime::UNIX_EPOCH)?;
    }
    match lock.try_lock() {
        Ok(()) => Ok(Some(lock)),
        Err(TryLockError::WouldBlock) => Ok(None),
        Err(TryLockError::Error(error)) => Err(error.into()),
    }
}

/// Stops the server and everything `host` started. [`Host::shutdown`] alone is written for a
/// process that ends: it leaves the closes under way to finish by themselves, and with them the
/// index databases another process is about to open.
async fn stop(host: &Host, plugins: &PluginHost) {
    host.mcp.stop(host);
    Host::in_place(|| {
        // Also refuses the calls the server accepted before it stopped.
        host.mcp_background.serve_none();
        host.apply_background_policy();
        host.shutdown_notebooks_on_exit();
        plugins.shutdown();
    });
    host.shutdown().await;
}
