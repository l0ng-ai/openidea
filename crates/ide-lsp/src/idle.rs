//! Stops the web language servers nothing has used for a while (`general.stopIdleLanguageServers`).
//!
//! Their processes keep whole projects in memory after the last file closed. Opening a file starts
//! them again like any stopped server; a symbol search does it for those that answer it, since only
//! running servers are asked.

use crate::scope::TransientFiles;
use crate::server::Server;
use crate::ts_file_moves::COMMAND;
use crate::{LspManager, Target};
use futures::FutureExt;
use futures::future::{BoxFuture, Shared};
use ide_core::{CancellationToken, LanguageId};
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

/// Servers of web projects. Others take long to import a project, or serve features without an open file.
const SERVERS: &[&str] = &[
    "vtsls",
    "web-ls",
    "typescript-language-server",
    "angular-language-server",
    "vue-language-server",
    "svelte-language-server",
    "astro-ls",
    "vscode-html-language-server",
    "vscode-css-language-server",
    "tailwindcss-language-server",
    "eslint",
    "oxlint",
    "biome",
    "stylelint",
];
const CHECK_EVERY: Duration = Duration::from_secs(60);
/// A project loads again before the first answer.
pub(crate) const RESUMED_TIMEOUT: Duration = Duration::from_secs(60);
pub(crate) const STOPPED: &str = "Stopped because no file used it. Opening a file starts it again.";

pub(crate) type Resuming = Shared<BoxFuture<'static, ()>>;

/// How a server is used, for [`LspManager::stop_idle_servers`].
pub(crate) struct Usage {
    pub(crate) last: Instant,
    /// The file that closed last: a server started for a symbol search loads its project.
    pub(crate) file: Option<(PathBuf, LanguageId)>,
    /// The timer stopped the server, and nothing started it since.
    pub(crate) stopped: bool,
    /// It answered symbol searches when it was stopped.
    symbols: bool,
    resuming: Option<Resuming>,
}

impl Default for Usage {
    fn default() -> Self {
        Self { last: Instant::now(), file: None, stopped: false, symbols: false, resuming: None }
    }
}

impl LspManager {
    /// Checks every minute for idle servers; `limit` returns how long one may stay unused, `None`
    /// when they keep running.
    pub fn stop_idle_servers_after(&self, limit: impl Fn() -> Option<Duration> + Send + Sync + 'static) {
        let me = self.me.clone();
        self.runtime.spawn(async move {
            loop {
                tokio::time::sleep(CHECK_EVERY).await;
                let Some(me) = me.upgrade() else { return };
                if me.shutting_down.load(Ordering::Acquire) {
                    return;
                }
                if let Some(limit) = limit() {
                    me.stop_idle_servers(limit).await;
                }
            }
        });
    }

    /// Stops the web servers without an open file, a request or a running task for `limit`.
    #[doc(hidden)]
    pub async fn stop_idle_servers(&self, limit: Duration) {
        let servers: Vec<Arc<Server>> =
            self.servers.lock().iter().filter(|s| SERVERS.contains(&s.name.as_str())).cloned().collect();
        for server in servers {
            if !self.unused(&server, limit) {
                continue;
            }
            let _reconfigure = self.reconfigure_lock.lock().await;
            if !self.unused(&server, limit) {
                continue;
            }
            let symbols = server.running().is_some_and(|run| run.caps.read().has("workspaceSymbolProvider"));
            {
                let mut usage = server.usage.lock();
                usage.stopped = true;
                usage.symbols = symbols;
            }
            tracing::info!(server = ?server.id, name = %server.name, "stopping idle language server");
            self.stop_instance(&server, true).await;
            // Opened while it was stopping, which a start waits for in vain.
            if self.has_document(&server) {
                self.ensure_started(&server);
            }
        }
    }

    fn unused(&self, server: &Arc<Server>, limit: Duration) -> bool {
        let Some(run) = server.running() else { return false };
        let busy = run.peer.awaits_reply() || server.reports_progress() || self.has_document(server);
        let mut usage = server.usage.lock();
        if busy {
            usage.last = Instant::now();
        }
        !busy && usage.last.elapsed() >= limit
    }

    fn has_document(&self, server: &Arc<Server>) -> bool {
        self.docs.lock().values().any(|d| d.servers.iter().any(|a| a.server.id == server.id))
    }

    /// Starts the servers of `servers` that the timer stopped and that answer symbol searches, and
    /// waits until each has loaded a project. Returns whether there were any.
    pub(crate) async fn resume_for_symbols(&self, servers: &[Arc<Server>], cancel: &CancellationToken) -> bool {
        let resuming: Vec<Resuming> = servers.iter().filter_map(|s| self.resume(s)).collect();
        let any = !resuming.is_empty();
        tokio::select! {
            _ = futures::future::join_all(resuming) => {}
            () = cancel.cancelled() => {}
        }
        any
    }

    fn resume(&self, server: &Arc<Server>) -> Option<Resuming> {
        let me = self.me.upgrade()?;
        let mut usage = server.usage.lock();
        if let Some(resuming) = usage.resuming.clone().filter(|r| r.peek().is_none()) {
            return Some(resuming);
        }
        if !usage.stopped || !usage.symbols {
            return None;
        }
        usage.symbols = false;
        let file = usage.file.clone();
        let (opened, wait) = tokio::sync::oneshot::channel::<()>();
        let resuming: Resuming = wait.map(|_| ()).boxed().shared();
        usage.resuming = Some(resuming.clone());
        drop(usage);
        self.ensure_started(server);
        let server = server.clone();
        self.runtime.spawn(async move {
            // Dropped when the searches may go on, also on the way out.
            let opened = opened;
            let Some(run) = server.wait_ready(RESUMED_TIMEOUT).await else { return };
            let t = Target { server, run, doc_caps: None };
            let mut files = TransientFiles::empty(&me, &t);
            let Some((path, language)) = file else { return };
            let from = path.clone();
            if let Ok(Ok(text)) = tokio::task::spawn_blocking(move || std::fs::read_to_string(from)).await {
                files.hold(&path, &language, &text);
            }
            // tsserver knows no project before a file of it is open, and keeps it after the file closed.
            // While it loads, vtsls has another tsserver answer, which knows the open files only.
            let cancel = CancellationToken::new();
            if t.caps().commands().iter().any(|c| c == COMMAND) {
                let params = json!({ "command": COMMAND, "arguments": ["projectInfo", { "file": path, "needFileNameList": false }] });
                let _ = me.call::<_, Value>(&t, "workspace/executeCommand", params, Some(&cancel), RESUMED_TIMEOUT).await;
            }
            t.server.wait_indexed(RESUMED_TIMEOUT, &cancel).await;
            drop(opened);
        });
        Some(resuming)
    }
}
