//! Starting `claude` in stream-json mode, one process per session.

use ide_core::CancellationToken;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use tokio::io::{AsyncRead, AsyncWrite};

/// The flags every session runs with: the Agent SDK's, as its process transport passes them,
/// minus `--thinking-display`, which stays with Claude Code's own default so the model keeps
/// its native balance between the thinking and the visible channels (a hardcoded
/// `summarized` made some models go silent in the text channel while their thinking grew,
/// #15443).
pub(super) const BASE_ARGS: &[&str] = &[
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--permission-prompt-tool",
    "stdio",
    "--include-partial-messages",
    ALLOW_BYPASS,
];

/// Offers the bypass permission mode. Claude Code refuses it as root (see [`refuses_root`]).
pub(super) const ALLOW_BYPASS: &str = "--allow-dangerously-skip-permissions";

/// Claude Code's output when it exits because it was asked to allow bypassing permissions as root
/// (a container's or server's root user), unless `IS_SANDBOX=1` says it runs in a sandbox.
pub(super) fn refuses_root<'a>(output: impl IntoIterator<Item = &'a String>) -> bool {
    output.into_iter().any(|l| l.contains("cannot be used with root/sudo privileges"))
}

/// How a session's process starts.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum Start {
    New {
        id: String,
    },
    Resume {
        id: String,
        at: Option<String>,
    },
    /// A copy of `from` (up to `at`) under the id `id`.
    Fork {
        from: String,
        id: String,
        at: Option<String>,
    },
}

impl Start {
    pub fn args(&self) -> Vec<String> {
        let mut out: Vec<String> = BASE_ARGS.iter().map(|a| (*a).to_owned()).collect();
        let mut push = |a: &str, v: &str| {
            out.push(a.to_owned());
            out.push(v.to_owned());
        };
        match self {
            Start::New { id } => push("--session-id", id),
            Start::Resume { id, at } => {
                push("--resume", id);
                if let Some(at) = at {
                    push("--resume-session-at", at);
                }
            }
            Start::Fork { from, id, at } => {
                push("--resume", from);
                if let Some(at) = at {
                    push("--resume-session-at", at);
                }
                out.push("--fork-session".into());
                out.push("--session-id".into());
                out.push(id.clone());
            }
        }
        out
    }
}

pub(super) struct Launch {
    pub program: String,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub env: Vec<(String, String)>,
}

/// A running CLI: its stdio, its local OS process id (if any), and a token that kills it
/// when cancelled. Its stdout ending means it is gone.
pub(super) struct CliIo {
    pub stdin: Pin<Box<dyn AsyncWrite + Send>>,
    pub stdout: Pin<Box<dyn AsyncRead + Send>>,
    pub kill: CancellationToken,
    pub stop_with_commands: Option<tokio::sync::mpsc::Sender<tokio::sync::oneshot::Sender<()>>>,
    pub pid: Option<u32>,
}

pub(super) type OnStderr = Arc<dyn Fn(String) + Send + Sync>;

pub(super) trait Cli: Send + Sync + 'static {
    fn launch(&self, launch: &Launch, on_stderr: OnStderr) -> std::io::Result<CliIo>;
}

/// The real `claude`.
pub(super) struct Process;

impl Cli for Process {
    fn launch(&self, l: &Launch, on_stderr: OnStderr) -> std::io::Result<CliIo> {
        use std::process::Stdio;
        let mut cmd = tokio::process::Command::new(&l.program);
        ide_core::process::prepare_with(cmd.as_std_mut(), l.env.iter().map(|(name, _)| name));
        // `claude` may be a wrapper (`claude.cmd` → node): stopping it stops what it started.
        ide_core::process::own_group(cmd.as_std_mut());
        cmd.args(&l.args)
            .current_dir(&l.cwd)
            .envs(ide_core::process::shell_env())
            .envs(l.env.iter().map(|(k, v)| (k.as_str(), v.as_str())))
            // Started from inside Claude Code (a terminal in it), the CLI would think it is nested.
            .env_remove("CLAUDECODE")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        let mut child = cmd.spawn()?;
        let pid = child.id();
        let stdin = child.stdin.take().ok_or_else(|| std::io::Error::other("no stdin"))?;
        let stdout = child.stdout.take().ok_or_else(|| std::io::Error::other("no stdout"))?;
        if let Some(stderr) = child.stderr.take() {
            tokio::spawn(ide_jsonrpc::output::read_lines(stderr, move |line| on_stderr(line)));
        }
        let kill = CancellationToken::new();
        let token = kill.clone();
        let (stop, mut requests) = tokio::sync::mpsc::channel::<tokio::sync::oneshot::Sender<()>>(1);
        tokio::spawn(async move {
            tokio::select! {
                _ = child.wait() => {}
                _ = token.cancelled() => {
                    if let Some(pid) = child.id() {
                        let _ = tokio::task::spawn_blocking(move || ide_core::process::kill_tree_of(pid)).await;
                    }
                    let _ = child.start_kill();
                    let _ = child.wait().await;
                }
                Some(done) = requests.recv() => {
                    stop_with_commands(&mut child).await;
                    let _ = done.send(());
                }
            }
        });
        Ok(CliIo { stdin: Box::pin(stdin), stdout: Box::pin(stdout), kill, stop_with_commands: Some(stop), pid })
    }
}

async fn stop_with_commands(child: &mut tokio::process::Child) {
    let pid = child.id().filter(|&p| safe_pid(p));
    #[cfg(unix)]
    let killed = if let Some(pid) = pid {
        tokio::task::spawn_blocking(move || {
            freeze_commands(pid, ide_core::process::descendants, |pid, sig| {
                let pid = rustix::process::Pid::from_raw(pid as i32).unwrap();
                rustix::process::kill_process(pid, sig).is_ok()
            })
        })
        .await
        .unwrap_or_default()
    } else {
        Vec::new()
    };
    if let Some(pid) = pid {
        let _ = tokio::task::spawn_blocking(move || ide_core::process::kill_tree_of(pid)).await;
        let _ = child.start_kill();
    }
    let _ = child.wait().await;
    #[cfg(unix)]
    if !killed.is_empty() {
        let _ = tokio::task::spawn_blocking(move || wait_for_commands(killed)).await;
    }
}

fn safe_pid(pid: u32) -> bool {
    pid > 1 && pid != std::process::id() && (!cfg!(unix) || i32::try_from(pid).is_ok())
}

// Commands can have their own process groups. Once claude exits, its reparented commands
// are indistinguishable from unrelated processes. Walk the tree with claude stopped so it
// cannot start more commands. Signal by pid because a group can include processes outside the tree.
#[cfg(unix)]
fn freeze_commands(
    root: u32,
    mut descendants: impl FnMut(u32) -> Vec<u32>,
    mut signal: impl FnMut(u32, rustix::process::Signal) -> bool,
) -> Vec<u32> {
    use rustix::process::Signal;
    use std::collections::BTreeSet;

    if !safe_pid(root) || !signal(root, Signal::STOP) {
        return Vec::new();
    }
    let snapshot = |pids: Vec<u32>| pids.into_iter().filter(|&p| p != root && safe_pid(p)).collect::<BTreeSet<_>>();
    let mut stopped = BTreeSet::new();
    let mut latest = snapshot(descendants(root));
    for _ in 0..5 {
        let new: Vec<_> = latest.difference(&stopped).copied().collect();
        if new.is_empty() {
            break;
        }
        stopped.extend(new.into_iter().filter(|&p| signal(p, Signal::STOP)));
        latest = snapshot(descendants(root));
    }
    // A command orphaned after our SIGSTOP would otherwise remain suspended.
    for &pid in stopped.difference(&latest) {
        signal(pid, Signal::CONT);
    }
    latest.into_iter().filter(|&p| signal(p, Signal::KILL)).collect()
}

#[cfg(unix)]
fn wait_for_commands(mut killed: Vec<u32>) {
    use std::time::{Duration, Instant};
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        killed.retain(|&p| ide_core::process::process_alive(p));
        if killed.is_empty() {
            return;
        }
        if Instant::now() >= deadline {
            tracing::warn!(?killed, "Claude commands still present after rollback stop");
            return;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

/// Starts a program on another machine.
pub(crate) type StartRemote = Arc<dyn Fn(crate::machines::RemoteLaunch) -> crate::machines::RemoteIo + Send + Sync>;

/// `claude` on another machine. Files this side wrote for it go along (`--mcp-config`, which holds
/// MCP credentials) or are left out (`--add-dir` folders that are only here).
pub(super) struct Remote(pub StartRemote);

impl Cli for Remote {
    fn launch(&self, l: &Launch, _on_stderr: OnStderr) -> std::io::Result<CliIo> {
        let mut args = Vec::with_capacity(l.args.len());
        let mut files = Vec::new();
        let mut it = l.args.iter();
        while let Some(arg) = it.next() {
            match arg.as_str() {
                "--add-dir" => {
                    it.next();
                }
                "--mcp-config" => {
                    let Some(value) = it.next() else { continue };
                    let value = if Path::new(value).is_file() {
                        let name = format!("mcp-{}.json", files.len());
                        files.push((name.clone(), std::fs::read_to_string(value)?));
                        crate::machines::RemoteLaunch::file_arg(&name)
                    } else {
                        value.clone()
                    };
                    args.extend(["--mcp-config".to_owned(), value]);
                }
                _ => args.push(arg.clone()),
            }
        }
        let io = (self.0)(crate::machines::RemoteLaunch {
            program: l.program.clone(),
            args,
            env: l.env.clone(),
            cwd: l.cwd.to_string_lossy().into_owned(),
            files,
        });
        Ok(CliIo { stdin: io.stdin, stdout: io.stdout, kill: io.kill, stop_with_commands: None, pid: None })
    }
}

/// Claude Code's configuration directory (`CLAUDE_CONFIG_DIR`, else `~/.claude`); an empty value counts as
/// unset, and a leading `~` is the user's home.
pub(crate) fn config_dir(env: &[(String, String)]) -> Option<PathBuf> {
    let set = env
        .iter()
        .find(|(k, v)| k == "CLAUDE_CONFIG_DIR" && !v.is_empty())
        .map(|(_, v)| PathBuf::from(crate::provider::expand_home(v)))
        .or_else(|| std::env::var_os("CLAUDE_CONFIG_DIR").filter(|v| !v.is_empty()).map(PathBuf::from));
    set.or_else(|| {
        std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(|h| Path::new(&h).join(".claude"))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    mod process_groups {
        use super::*;
        use ide_core::process::process_alive;
        use std::process::Command;
        use std::time::Duration;
        use tokio::io::{AsyncBufReadExt, BufReader};
        use tokio::time::{sleep, timeout};

        #[test]
        fn commands_appearing_between_snapshots_are_stopped_before_being_killed() {
            use rustix::process::Signal;
            let ids: Vec<_> = (2..).filter(|&p| safe_pid(p)).take(3).collect();
            let (root, parent, leaf) = (ids[0], ids[1], ids[2]);
            let mut snapshots = [vec![parent], vec![parent, leaf], vec![parent, leaf]].into_iter();
            let mut signals = Vec::new();
            let killed = freeze_commands(
                root,
                |_| snapshots.next().unwrap(),
                |p, sig| {
                    signals.push((p, sig));
                    true
                },
            );
            assert_eq!(killed, [parent, leaf]);
            assert_eq!(
                signals,
                [
                    (root, Signal::STOP),
                    (parent, Signal::STOP),
                    (leaf, Signal::STOP),
                    (parent, Signal::KILL),
                    (leaf, Signal::KILL)
                ]
            );
        }

        #[test]
        fn a_stopped_command_missing_from_the_latest_snapshot_is_resumed() {
            use rustix::process::Signal;
            let ids: Vec<_> = (2..).filter(|&p| safe_pid(p)).take(2).collect();
            let (root, child) = (ids[0], ids[1]);
            let mut snapshots = [vec![child], vec![]].into_iter();
            let mut signals = Vec::new();
            let killed = freeze_commands(
                root,
                |_| snapshots.next().unwrap(),
                |p, sig| {
                    signals.push((p, sig));
                    true
                },
            );
            assert!(killed.is_empty());
            assert_eq!(signals, [(root, Signal::STOP), (child, Signal::STOP), (child, Signal::CONT)]);
        }

        #[test]
        fn unsafe_pids_are_never_signalled() {
            let unsafe_pids = [0, 1, std::process::id(), u32::MAX];
            for root in unsafe_pids {
                freeze_commands(root, |_| panic!("unexpected snapshot"), |_, _| panic!("unexpected signal"));
            }
            let root = (2..).find(|&p| safe_pid(p)).unwrap();
            let killed = freeze_commands(
                root,
                |_| unsafe_pids.to_vec(),
                |p, sig| {
                    assert_eq!((p, sig), (root, rustix::process::Signal::STOP));
                    true
                },
            );
            assert!(killed.is_empty());
        }

        #[test]
        fn a_growing_tree_is_frozen_for_at_most_five_rounds() {
            let ids: Vec<_> = (2..).filter(|&p| safe_pid(p)).take(7).collect();
            let mut snapshots = 0;
            let killed = freeze_commands(
                ids[0],
                |_| {
                    snapshots += 1;
                    ids[1..=snapshots].to_vec()
                },
                |_, _| true,
            );
            // The final snapshot checks membership after the fifth round of stops.
            assert_eq!(snapshots, 6);
            assert_eq!(killed, ids[1..]);
        }

        struct Neighbor(std::process::Child);

        impl Drop for Neighbor {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }

        fn group(pid: u32) -> u32 {
            let ps = Command::new("ps").args(["-o", "pgid=", "-p", &pid.to_string()]).output().unwrap();
            assert!(ps.status.success());
            String::from_utf8(ps.stdout).unwrap().trim().parse().unwrap()
        }

        async fn check_stop(with_commands: bool) {
            let mut neighbor = Neighbor(Command::new("sleep").arg("30").spawn().unwrap());
            // Both commands exit on EOF, even if the test unwinds before reading their pids.
            let leaf = r#"echo "$$"; read -r -t 30"#;
            let parent = r#"set -m; echo "$$"; bash -c "$1" <&3 & read -r -t 30 <&3; wait"#;
            let root = r#"set -m; exec 3<&0; bash -c "$1" bash "$2" <&3 & wait"#;
            let launch = Launch {
                program: "bash".into(),
                args: ["-c", root, "bash", parent, leaf].map(String::from).to_vec(),
                cwd: std::env::temp_dir(),
                env: vec![],
            };
            let io = Process.launch(&launch, Arc::new(|_| {})).unwrap();
            let root_pid = io.pid.unwrap();
            let mut lines = BufReader::new(io.stdout).lines();
            let mut commands = Vec::new();
            for _ in 0..2 {
                let line = timeout(Duration::from_secs(5), lines.next_line()).await.unwrap().unwrap().unwrap();
                let pid: u32 = line.parse().unwrap();
                assert!(pid > 1 && pid != std::process::id());
                commands.push(pid);
            }
            let root_group = group(root_pid);
            let parent_group = group(commands[0]);
            let leaf_group = group(commands[1]);
            assert_ne!(root_group, parent_group);
            assert_ne!(root_group, leaf_group);
            assert_ne!(parent_group, leaf_group);

            if with_commands {
                let (done, answer) = tokio::sync::oneshot::channel();
                io.stop_with_commands.unwrap().send(done).await.unwrap();
                timeout(Duration::from_secs(10), answer).await.unwrap().unwrap();
                assert!(!process_alive(root_pid));
            } else {
                io.kill.cancel();
                timeout(Duration::from_secs(5), async {
                    while process_alive(root_pid) {
                        sleep(Duration::from_millis(10)).await;
                    }
                })
                .await
                .unwrap();
            }
            assert!(neighbor.0.try_wait().unwrap().is_none());
            assert_eq!(commands.iter().map(|&pid| process_alive(pid)).collect::<Vec<_>>(), [!with_commands; 2]);
            drop(io.stdin);
        }

        #[tokio::test]
        async fn stopping_with_commands_reaches_other_groups() {
            check_stop(true).await;
        }

        #[tokio::test]
        async fn plain_kill_leaves_commands_in_other_groups_running() {
            check_stop(false).await;
        }
    }

    #[test]
    fn session_flags() {
        let tail = |s: Start| s.args()[BASE_ARGS.len()..].join(" ");
        assert_eq!(tail(Start::New { id: "a".into() }), "--session-id a");
        assert_eq!(tail(Start::Resume { id: "a".into(), at: Some("u".into()) }), "--resume a --resume-session-at u");
        assert_eq!(
            tail(Start::Fork { from: "a".into(), id: "b".into(), at: None }),
            "--resume a --fork-session --session-id b"
        );
    }

    #[test]
    fn the_cli_keeps_its_own_thinking_display() {
        // A hardcoded `--thinking-display summarized` tipped reasoning models into a silent
        // mode: the text channel stayed empty while the thinking channel grew (#15443). The
        // CLI's own default, as when started in a terminal, is what a terminal session gets.
        assert!(!BASE_ARGS.contains(&"--thinking-display"));
    }

    #[test]
    fn an_empty_config_dir_is_unset() {
        let dir = config_dir(&[("CLAUDE_CONFIG_DIR".into(), String::new())]);
        assert!(dir.is_some_and(|d| d.is_absolute()));
        let set = config_dir(&[("CLAUDE_CONFIG_DIR".into(), "/home/me/.claude-work".into())]);
        assert_eq!(set, Some(PathBuf::from("/home/me/.claude-work")));
    }

    #[test]
    fn a_config_dir_under_the_home_folder_can_start_with_a_tilde() {
        let home = crate::home_dir().unwrap();
        let dir = config_dir(&[("CLAUDE_CONFIG_DIR".into(), "~/.claude-work".into())]);
        assert_eq!(dir, Some(home.join(".claude-work")));
    }
}
