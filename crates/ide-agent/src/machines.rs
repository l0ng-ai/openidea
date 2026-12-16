//! Other machines a swarm member's agent can run on. The host crate reaches them over SSH; the
//! agent runs there in a checkout of the member's branch while its task, conversation and
//! approvals stay here, and this computer's worktree follows the commits it makes.

use ide_core::CancellationToken;
use ide_core::{IdeResult, settings::AgentSwarmSettings};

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

/// A program to start on a machine, in `cwd` there. Its environment and `files` reach it through
/// a private folder there, never its command line, which other users of the machine can see.
#[derive(Clone, Debug)]
pub struct RemoteLaunch {
    pub program: String,
    /// An argument [`RemoteLaunch::file_arg`] becomes that file's path there.
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
    pub cwd: String,
    /// `(name, contents)`: files written there for the program, removed when it ends.
    pub files: Vec<(String, String)>,
}

impl RemoteLaunch {
    /// The argument that stands for file `name` of [`RemoteLaunch::files`].
    pub fn file_arg(name: &str) -> String {
        format!("\u{1}file:{name}\u{1}")
    }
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
    /// Connects to `machine` again on the next call, even if it couldn't be reached a moment ago
    /// (the user asked, after fixing it perhaps).
    fn retry(&self, _machine: &str) {}
    /// Whether `program` is on the machine's `PATH` (its login shell's).
    fn has_program<'a>(&'a self, machine: &'a str, program: &'a str) -> BoxFuture<'a, IdeResult<bool>>;
    /// A stable, private working folder for a task that does not use project files.
    fn scratch_dir<'a>(&'a self, machine: &'a str, task: &'a str) -> BoxFuture<'a, IdeResult<String>>;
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
    /// Forward the private board endpoint for the lifetime of a remote member connection.
    fn forward_swarm<'a>(&'a self, machine: &'a str, port: u16) -> BoxFuture<'a, IdeResult<SwarmForward>>;
    /// Removes a remote working folder created for a swarm member (worktree or scratch folder).
    fn remove_dir<'a>(&'a self, _machine: &'a str, _remote_cwd: &'a str) -> BoxFuture<'a, IdeResult<()>> {
        Box::pin(async { Ok(()) })
    }
}

pub struct SwarmForward {
    pub port: u16,
    /// Dropping the lease closes the SSH forward.
    pub lease: Box<dyn Send + Sync>,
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
            files: Vec::new(),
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
