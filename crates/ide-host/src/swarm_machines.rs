//! Swarm members on other machines: the SSH configurations of Tools › SSH Configurations, reached
//! through the shared [`ide_ssh::SshManager`] sessions.
//!
//! Each machine keeps one repository per project under `~/.openidea/swarm/<key>/`: `repo` holds
//! the branches copied there (as `refs/swarm/heads/*`, from Git bundles), and `work/<branch>`
//! the checkouts the agents work in. Commits come back the same way, as a bundle fetched into
//! the member's worktree here.

use ide_agent::machines::{BoxFuture, Machine, Machines, RemoteIo, RemoteLaunch};
use ide_core::remote_settings::SshConfiguration;
use ide_core::settings::AgentSwarmSettings;
use ide_core::{CancellationToken, IdeError, IdeResult};
use ide_ssh::{Session, SshManager, shell::quote};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};

/// How long a found (or missing) program stays known.
const PROGRAM_TTL: Duration = Duration::from_secs(60);

/// The SSH configurations and Settings › Agents › Swarm, as they are now.
pub type MachineSettingsFn = dyn Fn() -> (Vec<SshConfiguration>, AgentSwarmSettings) + Send + Sync;

pub struct SshMachines {
    ssh: Arc<SshManager>,
    settings: Box<MachineSettingsFn>,
    /// Where the built-in MCP server's discovery file is.
    data_dir: PathBuf,
    /// `(machine, program)` → how to start it there, and when that was found.
    programs: Mutex<HashMap<(String, String), Found>>,
    /// Per machine: the MCP server's port forwarded there.
    mcp_ports: Mutex<HashMap<String, Forwarded>>,
}

/// How to start a program there (`None`: it isn't there), and when that was found.
type Found = (Option<ShellMode>, Instant);

/// The session a port is forwarded on, the port here, and the port there.
type Forwarded = (Weak<Session>, u16, u16);

/// How a program is found on a machine's `PATH`: through a login shell, or an interactive one
/// (where tools installed for the terminal, such as nvm's, are on it).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ShellMode {
    Login,
    Interactive,
}

impl ShellMode {
    fn wrap(self, script: &str) -> String {
        let flags = match self {
            ShellMode::Login => "-lc",
            ShellMode::Interactive => "-ilc",
        };
        format!("exec \"${{SHELL:-/bin/sh}}\" {flags} {}", quote(script))
    }
}

impl SshMachines {
    pub fn new(ssh: Arc<SshManager>, settings: Box<MachineSettingsFn>, data_dir: PathBuf) -> Self {
        Self { ssh, settings, data_dir, programs: Mutex::default(), mcp_ports: Mutex::default() }
    }

    async fn session(&self, machine: &str) -> IdeResult<Arc<Session>> {
        self.ssh.session(machine).await.map_err(|e| {
            let label = self.label(machine);
            IdeError::new(e.kind, format!("{label} can't be reached: {}", e.message))
        })
    }

    fn label(&self, machine: &str) -> String {
        self.list().into_iter().find(|m| m.id == machine).map_or_else(|| machine.to_owned(), |m| m.label)
    }

    async fn run(&self, session: &Session, script: &str) -> IdeResult<Vec<u8>> {
        let out = session.exec(script, None).await?;
        if out.success() {
            return Ok(out.stdout);
        }
        let err = String::from_utf8_lossy(&out.stderr).trim().to_owned();
        Err(IdeError::internal(format!(
            "{}: {}",
            session.label(),
            if err.is_empty() { format!("`{script}` failed") } else { err }
        )))
    }

    async fn program_mode(&self, machine: &str, program: &str) -> IdeResult<Option<ShellMode>> {
        let key = (machine.to_owned(), program.to_owned());
        if let Some((mode, at)) = self.programs.lock().get(&key).copied()
            && at.elapsed() < PROGRAM_TTL
        {
            return Ok(mode);
        }
        let session = self.session(machine).await?;
        let probe = format!("command -v {} >/dev/null 2>&1", quote(program));
        let mut found = None;
        for mode in [ShellMode::Login, ShellMode::Interactive] {
            if session.exec(&mode.wrap(&probe), None).await?.success() {
                found = Some(mode);
                break;
            }
        }
        self.programs.lock().insert(key, (found, Instant::now()));
        Ok(found)
    }

    /// The folder of the project whose repository holds `repo` there, created with its
    /// repository on first use. The commits made there carry this computer's Git identity.
    async fn base(&self, session: &Session, repo: &Path) -> IdeResult<String> {
        let common = git(repo, &["rev-parse", "--path-format=absolute", "--git-common-dir"]).await?;
        let common = String::from_utf8_lossy(&common).trim().to_owned();
        let name = Path::new(&common)
            .parent()
            .and_then(Path::file_name)
            .map(|n| ide_agent::machines::handle_of(&n.to_string_lossy()))
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| "repo".into());
        let key = format!("{name}-{:016x}", fnv(common.as_bytes()));
        let identity = async |key: &str| {
            git(repo, &["config", key])
                .await
                .ok()
                .map(|v| String::from_utf8_lossy(&v).trim().to_owned())
                .filter(|v| !v.is_empty())
        };
        let mut config = String::new();
        for (key, value) in [("user.name", identity("user.name").await), ("user.email", identity("user.email").await)] {
            if let Some(value) = value {
                config.push_str(&format!(" && git -C \"$base/repo\" config {key} {}", quote(&value)));
            }
        }
        let script = format!(
            "base=\"$HOME/.openidea/swarm/{key}\" && mkdir -p \"$base/tmp\" \"$base/work\" && \
             {{ [ -d \"$base/repo/.git\" ] || git init -q \"$base/repo\"; }}{config} && printf %s \"$base\""
        );
        let out = self.run(session, &ShellMode::Login.wrap(&script)).await?;
        Ok(String::from_utf8_lossy(&out).trim().to_owned())
    }

    async fn push_branches(&self, session: &Session, base: &str, repo: &Path, branches: &[String]) -> IdeResult<()> {
        // What is there already: the tips copied before, which the bundle needn't carry.
        let there = self
            .run(
                session,
                &ShellMode::Login.wrap(&format!(
                    "git -C {} for-each-ref --format='%(objectname) %(refname)' refs/swarm/heads/",
                    quote(&format!("{base}/repo"))
                )),
            )
            .await?;
        let there: HashMap<String, String> = String::from_utf8_lossy(&there)
            .lines()
            .filter_map(|l| {
                let (sha, name) = l.split_once(' ')?;
                Some((name.strip_prefix("refs/swarm/heads/")?.to_owned(), sha.to_owned()))
            })
            .collect();
        let mut wanted = Vec::new();
        for branch in branches {
            let Ok(tip) =
                git(repo, &["rev-parse", "--verify", "--quiet", &format!("refs/heads/{branch}^{{commit}}")]).await
            else {
                continue;
            };
            let tip = String::from_utf8_lossy(&tip).trim().to_owned();
            if there.get(branch) != Some(&tip) {
                wanted.push((branch.clone(), tip));
            }
        }
        if wanted.is_empty() {
            return Ok(());
        }
        let mut known = Vec::new();
        for sha in there.values() {
            if git(repo, &["cat-file", "-e", &format!("{sha}^{{commit}}")]).await.is_ok() && !known.contains(sha) {
                known.push(sha.clone());
            }
        }
        let file = tempfile::Builder::new().suffix(".bundle").tempfile()?;
        let path = file.path().to_string_lossy().into_owned();
        let mut args: Vec<String> = vec!["bundle".into(), "create".into(), "-q".into(), path.clone()];
        args.extend(wanted.iter().map(|(b, _)| format!("refs/heads/{b}")));
        args.extend(known.iter().map(|sha| format!("^{sha}")));
        let refs: Vec<&str> = args.iter().map(String::as_str).collect();
        match git(repo, &refs).await {
            Ok(_) => {
                let bytes = tokio::fs::read(&path).await?;
                let remote = format!("{base}/tmp/push-{}.bundle", uuid::Uuid::new_v4().simple());
                session.put(&remote, &bytes).await?;
                self.run(
                    session,
                    &ShellMode::Login.wrap(&format!(
                        "git -C {repo} fetch -q {file} '+refs/heads/*:refs/swarm/heads/*'; code=$?; rm -f {file}; exit $code",
                        repo = quote(&format!("{base}/repo")),
                        file = quote(&remote)
                    )),
                )
                .await?;
            }
            // Every commit is there already (a branch moved back): only the names move.
            Err(e) if e.message.contains("empty bundle") => {
                let updates: Vec<String> = wanted
                    .iter()
                    .map(|(b, sha)| {
                        format!("git -C {} update-ref refs/swarm/heads/{b} {sha}", quote(&format!("{base}/repo")))
                    })
                    .collect();
                self.run(session, &ShellMode::Login.wrap(&updates.join(" && "))).await?;
            }
            Err(e) => return Err(e),
        }
        Ok(())
    }
}

impl Machines for SshMachines {
    fn list(&self) -> Vec<Machine> {
        (self.settings)()
            .0
            .into_iter()
            .map(|c| Machine {
                label: if c.name.trim().is_empty() { c.label() } else { c.name.trim().to_owned() },
                id: c.id,
            })
            .collect()
    }

    fn settings(&self) -> AgentSwarmSettings {
        (self.settings)().1
    }

    fn has_program<'a>(&'a self, machine: &'a str, program: &'a str) -> BoxFuture<'a, IdeResult<bool>> {
        Box::pin(async move { Ok(self.program_mode(machine, program).await?.is_some()) })
    }

    fn checkout<'a>(&'a self, machine: &'a str, repo: &'a Path, branch: &'a str) -> BoxFuture<'a, IdeResult<String>> {
        Box::pin(async move {
            let session = self.session(machine).await?;
            let base = self.base(&session, repo).await?;
            self.push_branches(&session, &base, repo, &[branch.to_owned()]).await?;
            let folder = format!("{base}/work/{}", branch.replace('/', "-"));
            let (r, f, b) = (quote(&format!("{base}/repo")), quote(&folder), quote(branch));
            let at = quote(&format!("refs/swarm/heads/{branch}"));
            // A folder left by an earlier run of this member starts over at the branch's tip.
            let script = format!(
                "if [ -d {f} ]; then git -C {f} checkout -q -B {b} {at} && git -C {f} reset -q --hard {at}; \
                 else git -C {r} worktree prune && git -C {r} worktree add -q -f -B {b} {f} {at}; fi && cd {f} && pwd"
            );
            let out = self.run(&session, &ShellMode::Login.wrap(&script)).await?;
            Ok(String::from_utf8_lossy(&out).trim().to_owned())
        })
    }

    fn push<'a>(&'a self, machine: &'a str, repo: &'a Path, branches: Vec<String>) -> BoxFuture<'a, IdeResult<()>> {
        Box::pin(async move {
            let session = self.session(machine).await?;
            let base = self.base(&session, repo).await?;
            self.push_branches(&session, &base, repo, &branches).await
        })
    }

    fn pull<'a>(
        &'a self,
        machine: &'a str,
        remote_cwd: &'a str,
        branch: &'a str,
        local: &'a Path,
    ) -> BoxFuture<'a, IdeResult<bool>> {
        Box::pin(async move {
            let session = self.session(machine).await?;
            let here = git(local, &["rev-parse", "HEAD"]).await?;
            let here = String::from_utf8_lossy(&here).trim().to_owned();
            let (cwd, r) = (quote(remote_cwd), quote(&format!("refs/heads/{branch}")));
            let there = self.run(&session, &ShellMode::Login.wrap(&format!("git -C {cwd} rev-parse {r}"))).await?;
            if String::from_utf8_lossy(&there).trim() == here {
                return Ok(false);
            }
            let file = format!("{remote_cwd}/../../tmp/pull-{}.bundle", uuid::Uuid::new_v4().simple());
            let script = format!(
                "if git -C {cwd} cat-file -e {here}^{{commit}} 2>/dev/null; then basis=^{here}; else basis=; fi; \
                 git -C {cwd} bundle create -q {f} {r} $basis 2>&1 || exit 3; cat {f}; rm -f {f}",
                f = quote(&file)
            );
            let out = session.exec(&ShellMode::Login.wrap(&script), None).await?;
            if out.code == Some(3) {
                // Nothing new there: this side is ahead (someone committed here).
                if String::from_utf8_lossy(&out.stdout).contains("empty bundle") {
                    return Ok(false);
                }
                return Err(IdeError::internal(String::from_utf8_lossy(&out.stdout).trim().to_owned()));
            }
            if !out.success() {
                return Err(IdeError::internal(String::from_utf8_lossy(&out.stderr).trim().to_owned()));
            }
            let bundle = tempfile::Builder::new().suffix(".bundle").tempfile()?;
            tokio::fs::write(bundle.path(), &out.stdout).await?;
            let path = bundle.path().to_string_lossy().into_owned();
            git(local, &["fetch", "-q", &path, &format!("refs/heads/{branch}")]).await?;
            if git(local, &["merge", "--ff-only", "-q", "FETCH_HEAD"]).await.is_err() {
                // The copy there is the member's own: this side follows it.
                git(local, &["reset", "-q", "--keep", "FETCH_HEAD"]).await?;
            }
            Ok(true)
        })
    }

    fn launch<'a>(&'a self, machine: &'a str, launch: RemoteLaunch) -> BoxFuture<'a, IdeResult<RemoteIo>> {
        Box::pin(async move {
            let mode = self.program_mode(machine, &launch.program).await?.ok_or_else(|| {
                IdeError::not_found(format!("`{}` is not installed on {}", launch.program, self.label(machine)))
            })?;
            let session = self.session(machine).await?;
            let env = launch.env.iter().cloned().collect();
            let line = ide_ssh::shell::command_line(Some(&launch.cwd), &env, &launch.program, &launch.args);
            let stream = session
                .exec_stream(&mode.wrap(&line))
                .await
                .map_err(|e| IdeError::internal(format!("{}: can't start {}: {e}", session.label(), launch.program)))?;
            // Dropping the halves closes the channel: the agent there ends with its stdin.
            let (stdout, stdin) = tokio::io::split(stream);
            Ok(RemoteIo { stdin: Box::pin(stdin), stdout: Box::pin(stdout), kill: CancellationToken::new() })
        })
    }

    fn mcp_server<'a>(
        &'a self,
        machine: &'a str,
        project: &'a Path,
        nonce: Option<&'a str>,
    ) -> BoxFuture<'a, IdeResult<Option<Value>>> {
        Box::pin(async move {
            let Ok(discovery) = ide_mcp::Discovery::read(&ide_mcp::discovery_path(&self.data_dir)) else {
                return Ok(None);
            };
            let session = self.session(machine).await?;
            let cached = self.mcp_ports.lock().get(machine).and_then(|(s, local, there)| {
                (s.upgrade().is_some_and(|s| Arc::ptr_eq(&s, &session)) && *local == discovery.port).then_some(*there)
            });
            let port = match cached {
                Some(port) => port,
                None => {
                    let there = session.forward_remote(discovery.port).await?;
                    ide_mcp::accept_forwarded_port(there);
                    self.mcp_ports.lock().insert(machine.to_owned(), (Arc::downgrade(&session), discovery.port, there));
                    there
                }
            };
            let mut headers = vec![
                json!({ "name": "Authorization", "value": format!("Bearer {}", discovery.token) }),
                json!({ "name": ide_mcp::PROJECT_HEADER, "value": project.to_string_lossy() }),
            ];
            if let Some(nonce) = nonce.filter(|n| !n.is_empty()) {
                headers.push(json!({ "name": ide_mcp::SESSION_NONCE_HEADER, "value": nonce }));
            }
            Ok(Some(json!({
                "type": "http",
                "name": "OpenIDEA",
                "url": format!("http://127.0.0.1:{port}/mcp"),
                "headers": headers,
            })))
        })
    }
}

/// Runs `git` in `dir` here; its stdout, or its stderr as the error.
async fn git(dir: &Path, args: &[&str]) -> IdeResult<Vec<u8>> {
    let mut cmd = tokio::process::Command::new("git");
    ide_core::process::prepare(cmd.as_std_mut());
    let out = cmd
        .arg("-C")
        .arg(dir)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(std::process::Stdio::null())
        .output()
        .await?;
    if out.status.success() {
        Ok(out.stdout)
    } else {
        Err(IdeError::internal(format!(
            "git {}: {}",
            args.first().copied().unwrap_or_default(),
            String::from_utf8_lossy(&out.stderr).trim()
        )))
    }
}

fn fnv(bytes: &[u8]) -> u64 {
    bytes.iter().fold(0xcbf2_9ce4_8422_2325, |h, b| (h ^ u64::from(*b)).wrapping_mul(0x0100_0000_01b3))
}
