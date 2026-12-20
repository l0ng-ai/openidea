//! Starting `claude` in stream-json mode, one process per session.

use ide_core::CancellationToken;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use tokio::io::{AsyncRead, AsyncWrite};

/// The flags every session runs with: the Agent SDK's, as its process transport passes them.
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
    "--thinking-display",
    "summarized",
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
        ide_core::process::prepare(cmd.as_std_mut());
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
            }
        });
        Ok(CliIo { stdin: Box::pin(stdin), stdout: Box::pin(stdout), kill, pid })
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
        Ok(CliIo { stdin: io.stdin, stdout: io.stdout, kill: io.kill, pid: None })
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
