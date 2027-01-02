//! Starts a server without a window for the stdio bridge when none runs.

#[cfg(test)]
mod tests;

use crate::discovery::Discovery;
use std::path::Path;
use std::process::Stdio;
use std::time::{Duration, Instant};

/// The command that starts a server, or why the settings leave none to start.
pub type ServerCommand = Box<dyn Fn() -> Result<std::process::Command, String> + Send + Sync>;

/// Clients give a server about half a minute to answer their first message.
const READY_WITHIN: Duration = Duration::from_secs(20);

/// How long a failed start answers for the next ones, so that a client that keeps asking
/// doesn't keep starting processes.
const RETRY_AFTER: Duration = Duration::from_secs(10);

const LOOK_EVERY: Duration = Duration::from_millis(100);

pub(crate) struct Launcher {
    command: ServerCommand,
    ready_within: Duration,
    retry_after: Duration,
    /// Locked while a server starts, so messages that arrive together start one.
    start: tokio::sync::Mutex<Start>,
}

#[derive(Default)]
struct Start {
    /// A process that is still starting although the wait for it ran out.
    child: Option<tokio::process::Child>,
    failed: Option<(Instant, String)>,
}

impl Start {
    fn fail(&mut self, reason: String) -> String {
        self.failed = Some((Instant::now(), reason.clone()));
        reason
    }
}

impl Launcher {
    pub(crate) fn new(command: ServerCommand) -> Self {
        Self { command, ready_within: READY_WITHIN, retry_after: RETRY_AFTER, start: Default::default() }
    }

    /// Returns once a server for `discovery` runs, and starts one if there is none.
    ///
    /// The process started holds this one's end of its stdin only until a server runs. After
    /// that its clients keep it. If another client's process serves instead, it leaves, because
    /// its caller has gone.
    pub(crate) async fn ensure_running(&self, discovery: &Path) -> Result<(), String> {
        let mut start = self.start.lock().await;
        if running(discovery).await {
            *start = Start::default();
            return Ok(());
        }
        if let Some((at, reason)) = &start.failed
            && at.elapsed() < self.retry_after
        {
            return Err(reason.clone());
        }
        if let Some(child) = &mut start.child
            && !matches!(child.try_wait(), Ok(None))
        {
            start.child = None;
        }
        let mut child = match start.child.take() {
            Some(child) => child,
            None => {
                let command = (self.command)()?;
                spawn(command).map_err(|e| start.fail(format!("cannot start OpenIDEA's MCP server: {e}")))?
            }
        };
        let started = Instant::now();
        let failure = loop {
            if running(discovery).await {
                start.failed = None;
                return Ok(());
            }
            match child.try_wait() {
                Ok(None) => {}
                Ok(Some(status)) => break format!("OpenIDEA's MCP server ended while it started ({status})"),
                Err(e) => break format!("OpenIDEA's MCP server: {e}"),
            }
            if started.elapsed() >= self.ready_within {
                start.child = Some(child);
                break format!("OpenIDEA's MCP server did not start within {} s", self.ready_within.as_secs());
            }
            tokio::time::sleep(LOOK_EVERY).await;
        };
        Err(start.fail(failure))
    }

    /// Returns once no server is being started. A cancellation waits for the call it cancels:
    /// sent earlier it would find no server, and the call would run.
    pub(crate) async fn settled(&self) {
        drop(self.start.lock().await);
    }
}

fn spawn(command: std::process::Command) -> std::io::Result<tokio::process::Child> {
    tokio::process::Command::from(command).stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null()).spawn()
}

async fn running(discovery: &Path) -> bool {
    let discovery = discovery.to_owned();
    tokio::task::spawn_blocking(move || Discovery::any_running(&discovery)).await.unwrap_or(false)
}
