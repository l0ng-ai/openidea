//! Other machines a swarm member's agent can run on. The host crate reaches them over SSH; the
//! agent runs there in a checkout of the member's branch while its task, conversation and
//! approvals stay here, and this computer's worktree follows the commits it makes.

use ide_core::CancellationToken;
use ide_core::{IdeResult, settings::AgentSwarmSettings};
use serde_json::Value;
use std::future::Future;
use std::path::Path;
use std::pin::Pin;
use std::sync::Arc;
use tokio::io::{AsyncRead, AsyncWrite};

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// A machine members may be sent to.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Machine {
    /// The SSH configuration's id.
    pub id: String,
    /// Its name in Tools › SSH Configurations.
    pub label: String,
}

impl Machine {
    /// How the coordinator and `@` mentions name it: the label in lowercase, other characters
    /// as dashes (`Build 01` → `build-01`).
    pub fn handle(&self) -> String {
        handle_of(&self.label)
    }
}

pub fn handle_of(label: &str) -> String {
    let mut out = String::new();
    for c in label.trim().chars().flat_map(char::to_lowercase) {
        if c.is_ascii_alphanumeric() || c == '.' || c == '_' {
            out.push(c);
        } else if !out.ends_with('-') {
            out.push('-');
        }
    }
    out.trim_matches('-').to_owned()
}

/// A program to start on a machine, in `cwd` there.
#[derive(Clone, Debug)]
pub struct RemoteLaunch {
    pub program: String,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
    pub cwd: String,
}

/// A program running on another machine: its stdin and stdout (stdout ending means it is gone),
/// and a token that stops it.
pub struct RemoteIo {
    pub stdin: Pin<Box<dyn AsyncWrite + Send>>,
    pub stdout: Pin<Box<dyn AsyncRead + Send>>,
    pub kill: CancellationToken,
}

/// What the host crate does on other machines for swarm members.
pub trait Machines: Send + Sync {
    /// The SSH configurations, whether members may use them or not.
    fn list(&self) -> Vec<Machine>;
    /// Settings › Agents › Swarm.
    fn settings(&self) -> AgentSwarmSettings;
    /// Whether `program` is on the machine's `PATH` (its login shell's).
    fn has_program<'a>(&'a self, machine: &'a str, program: &'a str) -> BoxFuture<'a, IdeResult<bool>>;
    /// Copies `branch` of the repository at `repo` there and checks it out in a folder of its
    /// own; returns that folder.
    fn checkout<'a>(&'a self, machine: &'a str, repo: &'a Path, branch: &'a str) -> BoxFuture<'a, IdeResult<String>>;
    /// Brings `branches` there up to date, for a member to read the others' work.
    fn push<'a>(&'a self, machine: &'a str, repo: &'a Path, branches: Vec<String>) -> BoxFuture<'a, IdeResult<()>>;
    /// Brings the commits on `branch` in `remote_cwd` there to the worktree `local` here, which
    /// has that branch checked out. Returns whether anything came.
    fn pull<'a>(
        &'a self,
        machine: &'a str,
        remote_cwd: &'a str,
        branch: &'a str,
        local: &'a Path,
    ) -> BoxFuture<'a, IdeResult<bool>>;
    /// Starts a program there.
    fn launch<'a>(&'a self, machine: &'a str, launch: RemoteLaunch) -> BoxFuture<'a, IdeResult<RemoteIo>>;
    /// The built-in MCP server as an ACP `mcpServers` entry an agent there can reach (`None`
    /// when it isn't running), serving `project` with the session's `nonce`.
    fn mcp_server<'a>(
        &'a self,
        machine: &'a str,
        project: &'a Path,
        nonce: Option<&'a str>,
    ) -> BoxFuture<'a, IdeResult<Option<Value>>>;
}

/// Starts `launch` on `machine` in the background and returns its stdio at once: a launch that
/// fails ends stdout, after `on_stderr` got why.
pub(crate) fn lazy_io(
    machines: Arc<dyn Machines>,
    machine: String,
    launch: RemoteLaunch,
    on_stderr: Arc<dyn Fn(String) + Send + Sync>,
) -> RemoteIo {
    let (our_in, their_in) = tokio::io::duplex(1 << 16);
    let (their_out, our_out) = tokio::io::duplex(1 << 20);
    let kill = CancellationToken::new();
    let stop = kill.clone();
    tokio::spawn(async move {
        let io = tokio::select! {
            io = machines.launch(&machine, launch) => io,
            () = stop.cancelled() => return,
        };
        let io = match io {
            Ok(io) => io,
            Err(e) => {
                on_stderr(e.message);
                return;
            }
        };
        let RemoteIo { stdin: mut remote_in, stdout: mut remote_out, kill: remote_kill } = io;
        let (mut their_in, mut their_out) = (their_in, their_out);
        let to_remote = tokio::io::copy(&mut their_in, &mut remote_in);
        let from_remote = tokio::io::copy(&mut remote_out, &mut their_out);
        tokio::select! {
            _ = to_remote => {}
            _ = from_remote => {}
            () = stop.cancelled() => {}
        }
        remote_kill.cancel();
    });
    RemoteIo { stdin: Box::pin(our_in), stdout: Box::pin(our_out), kill }
}

/// A JSON-RPC connection over a remote program's stdio; closing it stops the program.
pub(crate) fn peer_over(
    io: RemoteIo,
    handler: Arc<dyn ide_jsonrpc::Handler>,
    framing: ide_jsonrpc::Framing,
) -> ide_jsonrpc::Peer {
    let RemoteIo { stdin, stdout, kill } = io;
    let peer = ide_jsonrpc::Peer::connect_framed(stdout, stdin, handler, framing);
    let watched = peer.clone();
    tokio::spawn(async move {
        watched.closed().await;
        kill.cancel();
    });
    peer
}

impl crate::Task {
    /// Connects to the task's agent on `remote.machine`, started in `remote.cwd` there.
    pub(crate) fn connect_remote(
        &self,
        spec: &crate::provider::ProviderSpec,
        remote: &crate::TaskRemote,
        client: Arc<dyn ide_jsonrpc::Handler>,
        on_stderr: Box<dyn Fn(String) + Send + Sync>,
    ) -> std::io::Result<ide_jsonrpc::Peer> {
        use crate::provider::Driver;
        let machines = self
            .shared
            .machines
            .read()
            .clone()
            .ok_or_else(|| std::io::Error::other("other machines can't be reached from here"))?;
        let on_stderr: Arc<dyn Fn(String) + Send + Sync> = Arc::from(on_stderr);
        let start: crate::native::claude::cli::StartRemote = {
            let (machines, machine, on_stderr) = (machines.clone(), remote.machine.clone(), on_stderr.clone());
            Arc::new(move |launch| lazy_io(machines.clone(), machine.clone(), launch, on_stderr.clone()))
        };
        let launch = RemoteLaunch {
            program: spec.executable().to_owned(),
            args: spec.args.clone(),
            env: spec.env.clone(),
            cwd: remote.cwd.clone(),
        };
        match spec.driver {
            Driver::Acp => Ok(peer_over(start(launch), client, ide_jsonrpc::Framing::Lines)),
            Driver::Codex => crate::native::codex::connect_io(client, start(launch)),
            Driver::Claude => crate::native::claude::connect_remote(
                spec,
                &remote.cwd,
                client,
                Box::new(move |line| on_stderr(line)),
                start,
            ),
            Driver::Copilot => Err(std::io::Error::other(format!("{} runs only on this computer", spec.name))),
        }
    }

    /// The built-in MCP server for the agent on `remote.machine`, if it is running.
    pub(crate) async fn remote_mcp_server(
        &self,
        remote: &crate::TaskRemote,
        project: Option<&Path>,
        nonce: Option<&str>,
    ) -> Option<Value> {
        let machines = self.shared.machines.read().clone()?;
        let project = project.unwrap_or(&self.shared.paths.project_root);
        match machines.mcp_server(&remote.machine, project, nonce).await {
            Ok(server) => server,
            Err(e) => {
                tracing::warn!("the built-in MCP server can't be reached from {}: {e}", remote.label);
                None
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_machine_is_mentioned_by_its_name_in_lowercase() {
        assert_eq!(handle_of("Build 01"), "build-01");
        assert_eq!(handle_of("gpu.box"), "gpu.box");
        assert_eq!(handle_of("  Mac mini (office) "), "mac-mini-office");
    }
}
