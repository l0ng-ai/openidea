//! Swarm members on other machines: the SSH configurations of Tools › SSH Configurations, reached
//! through the shared [`ide_ssh::SshManager`] sessions.
//!
//! Each machine keeps one repository per project under `~/.openidea/swarm/<key>/`: `repo` holds
//! the branches copied there (as `refs/swarm/heads/*`, from Git bundles), and `work/<branch>`
//! the checkouts the agents work in. Commits come back the same way, as a bundle fetched into
//! the member's worktree here. Only the account there can read these folders.

use ide_agent::machines::{BoxFuture, Machine, Machines, RemoteIo, RemoteLaunch, SwarmForward};
use ide_core::remote_settings::SshConfiguration;
use ide_core::settings::AgentSwarmSettings;
use ide_core::{CancellationToken, IdeError, IdeResult};
use ide_ssh::{
    Session, SshManager,
    shell::{posix_command, quote, tilde_quote},
};
use parking_lot::Mutex;
use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

/// How long a found (or missing) program stays known.
const PROGRAM_TTL: Duration = Duration::from_secs(60);

/// How long a machine that couldn't be reached is answered with that error at once, without
/// another connection attempt: the swarm scheduler asks it on every pass.
const UNREACHABLE_TTL: Duration = Duration::from_secs(60);

/// How long a connection may take before the machine counts as unreachable. The scheduler waits
/// for it, so this is shorter than the SSH client's own limit.
const CONNECT_WAIT: Duration = Duration::from_secs(20);

/// The SSH configurations and Settings › Agents › Swarm, as they are now.
pub type MachineSettingsFn = dyn Fn() -> (Vec<SshConfiguration>, AgentSwarmSettings) + Send + Sync;

pub struct SshMachines {
    ssh: Arc<SshManager>,
    settings: Box<MachineSettingsFn>,
    /// `(machine, program)` → how to start it there, and when that was found.
    programs: Mutex<HashMap<(String, String), Found>>,
    /// Serialize repository initialization and shallow-boundary updates on each machine.
    sync_locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    /// Machines whose last connection failed, why, and when.
    unreachable: Mutex<HashMap<String, (IdeError, Instant)>>,
}

/// How to start a program there (`None`: it isn't there), and when that was found.
type Found = (Option<ShellMode>, Instant);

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
        // The account shell supplies its PATH. The script itself uses POSIX syntax, even on fish.
        format!("exec \"${{SHELL:-/bin/sh}}\" {flags} {}", quote(&posix_command(script)))
    }
}

impl SshMachines {
    pub fn new(ssh: Arc<SshManager>, settings: Box<MachineSettingsFn>) -> Self {
        Self { ssh, settings, programs: Mutex::default(), sync_locks: Mutex::default(), unreachable: Mutex::default() }
    }

    async fn sync_lock(&self, machine: &str) -> tokio::sync::OwnedMutexGuard<()> {
        let lock = self.sync_locks.lock().entry(machine.to_owned()).or_default().clone();
        lock.lock_owned().await
    }

    async fn session(&self, machine: &str) -> IdeResult<Arc<Session>> {
        if let Some((error, at)) = self.unreachable.lock().get(machine)
            && at.elapsed() < UNREACHABLE_TTL
        {
            return Err(error.clone());
        }
        let connected = tokio::time::timeout(CONNECT_WAIT, self.ssh.session(machine))
            .await
            .unwrap_or_else(|_| Err(IdeError::unavailable(format!("no answer in {} s", CONNECT_WAIT.as_secs()))));
        match connected {
            Ok(session) => {
                self.unreachable.lock().remove(machine);
                Ok(session)
            }
            Err(e) => {
                let label = self.label(machine);
                let error = IdeError::new(e.kind, format!("{label} can't be reached: {}", e.message));
                self.unreachable.lock().insert(machine.to_owned(), (error.clone(), Instant::now()));
                Err(error)
            }
        }
    }

    fn label(&self, machine: &str) -> String {
        self.list().into_iter().find(|m| m.id == machine).map_or_else(|| machine.to_owned(), |m| m.label)
    }

    async fn run(&self, session: &Session, script: &str) -> IdeResult<Vec<u8>> {
        self.run_with_input(session, script, None).await
    }

    async fn run_with_input(&self, session: &Session, script: &str, input: Option<&[u8]>) -> IdeResult<Vec<u8>> {
        let out = session.exec(script, input).await?;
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

    fn remote_repo_path(&self, machine: &str) -> Option<String> {
        self.settings().machine(machine).remote_repo_path.map(|p| p.trim().to_owned()).filter(|p| !p.is_empty())
    }

    /// The folder of the project whose repository holds `repo` there, created with its
    /// repository on first use. The commits made there carry this computer's Git identity.
    /// When `remote_repo_path` points to a complete Git clone on the machine, its object
    /// store is borrowed via `objects/info/alternates` and `true` is returned alongside `base`.
    async fn base(&self, session: &Session, repo: &Path, remote_repo_path: Option<&str>) -> IdeResult<(String, bool)> {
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
        // `alt_obj`: the object folder of the configured clone, when it is a complete repository.
        let alt_resolve = match remote_repo_path {
            Some(path) => {
                let p = tilde_quote(path);
                format!(
                    r#"if [ "$(git -C {p} rev-parse --is-shallow-repository 2>/dev/null)" = false ] &&
                         ! git -C {p} config --get-regexp '^remote\..*\.promisor$' >/dev/null 2>&1; then
                        alt_obj=$(git -C {p} rev-parse --path-format=absolute --git-path objects) &&
                        alt_obj=$(cd "$alt_obj" && pwd -P) || alt_obj=
                      fi"#
                )
            }
            None => ":".to_owned(),
        };
        // Other clones borrowed from earlier: copy what is still needed from those that exist and
        // drop them. A clone that is gone took objects with it: branches here whose history it held
        // are dropped, so those tips are sent again in full and their member folders start over.
        let alt_setup = format!(
            r#" && own_obj=$(cd "$base/repo/.git/objects" && pwd -P) && alt_file="$own_obj/info/alternates" && {{
                  alt_obj= alt_ok=0
                  {alt_resolve}
                  if [ "$alt_obj" = "$own_obj" ] || [ "$(printf '%s\n' "$alt_obj" | wc -l)" -ne 1 ]; then alt_obj=; fi
                  if [ -s "$alt_file" ]; then
                    stale= lost=
                    while IFS= read -r line || [ -n "$line" ]; do
                      case "$line" in /*) ;; *) continue ;; esac
                      [ "$line" = "$alt_obj" ] && continue
                      if [ -d "$line" ]; then stale=1; else lost=1; fi
                    done < "$alt_file"
                    if [ -n "$lost" ]; then
                      git -C "$base/repo" for-each-ref --format='%(refname)' refs/swarm/ refs/heads/ |
                        while IFS= read -r ref; do
                          git -C "$base/repo" rev-list --objects "$ref" >/dev/null 2>&1 || printf 'delete %s\n' "$ref"
                        done | git -C "$base/repo" update-ref --stdin
                    fi
                    if [ -n "$stale" ] && ! git -C "$base/repo" repack -a -d -q; then stale=; fi
                    if [ -n "$lost$stale" ]; then
                      while IFS= read -r line || [ -n "$line" ]; do
                        case "$line" in
                          /*) if [ "$line" = "$alt_obj" ] || {{ [ -z "$stale" ] && [ -d "$line" ]; }}; then printf '%s\n' "$line"; fi ;;
                          *) printf '%s\n' "$line" ;;
                        esac
                      done < "$alt_file" > "$alt_file.new" && mv "$alt_file.new" "$alt_file"
                      [ -s "$alt_file" ] || rm -f "$alt_file"
                    fi
                  fi
                  if [ -n "$alt_obj" ]; then
                    mkdir -p "$own_obj/info" &&
                    {{ grep -Fxq "$alt_obj" "$alt_file" 2>/dev/null || printf '%s\n' "$alt_obj" >> "$alt_file"; }} &&
                    alt_ok=1
                  fi
                }}"#
        );
        let script = format!(
            "umask 077 && base=\"$HOME/.openidea/swarm/{key}\" && mkdir -p \"$base/tmp\" \"$base/work\" && \
             chmod 700 \"$base\" && \
             {{ [ -d \"$base/repo/.git\" ] || git init -q \"$base/repo\"; }}{config}{alt_setup} && \
             printf '%s\\n%s\\n' \"$base\" \"$alt_ok\""
        );
        let out = self.run(session, &ShellMode::Login.wrap(&script)).await?;
        let text = String::from_utf8_lossy(&out);
        let mut lines = text.trim_end_matches(['\r', '\n']).rsplit('\n');
        let alt_attached = lines.next().is_some_and(|line| line.trim() == "1");
        let base = lines.next().unwrap_or_default().trim().to_owned();
        if let Some(path) = remote_repo_path
            && !alt_attached
        {
            tracing::warn!(
                "swarm: remote repository path {path:?} on {} is not a complete Git repository; falling back to full bundle sync",
                session.label()
            );
        }
        Ok((base, alt_attached))
    }

    /// Writes `launch`'s environment and files to a private folder there and returns the script
    /// that starts it with them, then removes the folder when it ends.
    async fn launch_script(&self, session: &Session, launch: &RemoteLaunch) -> IdeResult<String> {
        let id = uuid::Uuid::new_v4().simple();
        let made = self
            .run(
                session,
                &format!(
                    "umask 077 && runs=\"$HOME/.openidea/swarm/run\" && mkdir -p \"$runs/{id}\" && \
                     {{ find \"$runs\" -mindepth 1 -maxdepth 1 -mmin +1440 -exec rm -rf {{}} + 2>/dev/null; \
                     cd \"$runs/{id}\" && pwd; }}"
                ),
            )
            .await?;
        let dir = String::from_utf8_lossy(&made).trim().to_owned();
        let mut env = String::new();
        for (key, value) in &launch.env {
            if is_env_name(key) {
                env.push_str(&format!("export {key}={}\n", quote(value)));
            } else {
                tracing::warn!("swarm: leaving out the environment variable {key:?}, which a shell can't set");
            }
        }
        let mut files = vec![("env".to_owned(), env)];
        let mut args = launch.args.clone();
        for (name, contents) in &launch.files {
            if !name.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b)) || name == "env" {
                return Err(IdeError::invalid(format!("invalid launch file name {name:?}")));
            }
            let placeholder = RemoteLaunch::file_arg(name);
            for arg in args.iter_mut().filter(|a| **a == placeholder) {
                *arg = format!("{dir}/{name}");
            }
            files.push((name.clone(), contents.clone()));
        }
        for (name, contents) in &files {
            let path = quote(&format!("{dir}/{name}"));
            self.run_with_input(session, &format!("umask 077 && cat > {path}"), Some(contents.as_bytes())).await?;
        }
        let mut line = format!(
            "dir={}; trap 'rm -rf \"$dir\"' EXIT; cd {} && . \"$dir/env\" && {}",
            quote(&dir),
            tilde_quote(&launch.cwd),
            tilde_quote(&launch.program)
        );
        for arg in &args {
            line.push(' ');
            line.push_str(&quote(arg));
        }
        Ok(line)
    }

    async fn push_branches(
        &self,
        session: &Session,
        base: &str,
        repo: &Path,
        branches: &[String],
        alt_repo: Option<&str>,
    ) -> IdeResult<()> {
        let remote_repo = quote(&format!("{base}/repo"));
        // What is there already: the tips copied before, which the bundle needn't carry.
        let there = self
            .run(
                session,
                &ShellMode::Login.wrap(&format!(
                    "git -C {remote_repo} for-each-ref --format='%(objectname) %(refname)' refs/swarm/heads/"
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
        // Bundles omit the sender's shallow boundaries. Fetch shallow history from a staged
        // Git repository so upload-pack negotiates those boundaries with the destination.
        let shallow_path = git(repo, &["rev-parse", "--path-format=absolute", "--git-path", "shallow"]).await?;
        let shallow = match tokio::fs::read(String::from_utf8_lossy(&shallow_path).trim()).await {
            Ok(bytes) if !bytes.is_empty() => Some(bytes),
            Ok(_) => None,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => return Err(e.into()),
        };

        let mut ref_only: Vec<(String, String)> = Vec::new();
        let need_bundle: Vec<(String, String)> = if shallow.is_some() {
            wanted
        } else {
            // Commits already present in `$base/repo` (including borrowed alternates) need no
            // bundle transfer at all: only `refs/swarm/heads/<branch>` moves.
            let mut probe = String::new();
            let mut unique_tips = std::collections::HashSet::new();
            for (_, tip) in &wanted {
                if unique_tips.insert(tip.as_str()) {
                    probe.push_str(tip);
                    probe.push('\n');
                }
            }
            let existing = self
                .run_with_input(
                    session,
                    &ShellMode::Login
                        .wrap(&format!("git -C {remote_repo} cat-file --batch-check='%(objecttype) %(objectname)'")),
                    Some(probe.as_bytes()),
                )
                .await?;
            let existing: std::collections::HashSet<String> = parse_batch_commits(&existing).into_iter().collect();
            let mut missing = Vec::new();
            for item in wanted {
                if existing.contains(&item.1) {
                    ref_only.push(item);
                } else {
                    missing.push(item);
                }
            }
            missing
        };

        if !need_bundle.is_empty() {
            let known = if shallow.is_some() {
                Vec::new()
            } else {
                let mut candidates: Vec<String> = Vec::new();
                let mut seen = std::collections::HashSet::new();
                for sha in there.values() {
                    if seen.insert(sha.clone()) {
                        candidates.push(sha.clone());
                    }
                }
                if let Some(alt) = alt_repo {
                    let p = tilde_quote(alt);
                    let script = format!(
                        "{{ git -C {p} rev-parse --verify --quiet 'HEAD^{{commit}}' 2>/dev/null || true; \
                         git -C {p} for-each-ref --sort=-committerdate --count=256 --format='%(objectname)' \
                         refs/heads/ refs/remotes/ 2>/dev/null || true; }}"
                    );
                    if let Ok(out) = self.run(session, &ShellMode::Login.wrap(&script)).await {
                        for line in String::from_utf8_lossy(&out).lines() {
                            let sha = line.trim();
                            if is_commit_oid(sha) && seen.insert(sha.to_owned()) {
                                candidates.push(sha.to_owned());
                            }
                        }
                    }
                }
                let missing_tips: std::collections::HashSet<&str> =
                    need_bundle.iter().map(|(_, tip)| tip.as_str()).collect();
                filter_local_commits(repo, &candidates)
                    .await?
                    .into_iter()
                    .filter(|sha| !missing_tips.contains(sha.as_str()))
                    .collect()
            };

            let file = tempfile::Builder::new().suffix(".bundle").tempfile()?;
            let path = file.path().to_string_lossy().into_owned();
            let mut args: Vec<String> = vec!["bundle".into(), "create".into(), "-q".into(), path.clone()];
            args.extend(need_bundle.iter().map(|(b, _)| format!("refs/heads/{b}")));
            args.extend(known.iter().map(|sha| format!("^{sha}")));
            let refs: Vec<&str> = args.iter().map(String::as_str).collect();
            match git(repo, &refs).await {
                Ok(_) => {
                    let mut bundle_file = tokio::fs::File::open(&path).await?;
                    let remote = format!("{base}/tmp/push-{}.bundle", uuid::Uuid::new_v4().simple());
                    session.put_stream(&remote, &mut bundle_file).await?;
                    let file = quote(&remote);
                    let script = if shallow.is_some() {
                        format!(
                            r#"file={file}; stage="$file.git"; trap 'rm -rf "$stage"; rm -f "$file"' 0
                            git init -q --bare "$stage" && cat > "$stage/shallow" &&
                            git -C "$stage" bundle unbundle "$file" > "$stage/bundle-refs" &&
                            while read -r oid name; do git -C "$stage" update-ref "$name" "$oid" || exit 1; done < "$stage/bundle-refs" &&
                            git -C {remote_repo} fetch -q --update-shallow "$stage" '+refs/heads/*:refs/swarm/heads/*'"#
                        )
                    } else {
                        format!(
                            "git -C {remote_repo} fetch -q {file} '+refs/heads/*:refs/swarm/heads/*'; code=$?; rm -f {file}; exit $code"
                        )
                    };
                    self.run_with_input(session, &ShellMode::Login.wrap(&script), shallow.as_deref()).await?;
                }
                // Every commit is there already (e.g. a branch moved back or alt repo caught up): only the names move.
                Err(e) if e.message.contains("empty bundle") => {
                    ref_only.extend(need_bundle);
                }
                Err(e) => return Err(e),
            }
        }

        if !ref_only.is_empty() {
            let updates: Vec<String> = ref_only
                .iter()
                .map(|(b, sha)| {
                    format!("git -C {remote_repo} update-ref {} {sha}", quote(&format!("refs/swarm/heads/{b}")))
                })
                .collect();
            self.run(session, &ShellMode::Login.wrap(&updates.join(" && "))).await?;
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

    fn retry(&self, machine: &str) {
        self.unreachable.lock().remove(machine);
    }

    fn has_program<'a>(&'a self, machine: &'a str, program: &'a str) -> BoxFuture<'a, IdeResult<bool>> {
        Box::pin(async move { Ok(self.program_mode(machine, program).await?.is_some()) })
    }

    fn scratch_dir<'a>(&'a self, machine: &'a str, task: &'a str) -> BoxFuture<'a, IdeResult<String>> {
        Box::pin(async move {
            let id = uuid::Uuid::parse_str(task).map_err(|_| IdeError::invalid("invalid swarm task id"))?.simple();
            let session = self.session(machine).await?;
            let script = format!(
                r#"umask 077 && dir="$HOME/.openidea/swarm/scratch/{id}" && mkdir -p "$dir" && cd "$dir" && pwd"#
            );
            let out = self.run(&session, &ShellMode::Login.wrap(&script)).await?;
            Ok(String::from_utf8_lossy(&out).trim_end().to_owned())
        })
    }

    fn checkout<'a>(&'a self, machine: &'a str, repo: &'a Path, branch: &'a str) -> BoxFuture<'a, IdeResult<String>> {
        Box::pin(async move {
            let session = self.session(machine).await?;
            let _lock = self.sync_lock(machine).await;
            let remote_repo = self.remote_repo_path(machine);
            let (base, alt_attached) = self.base(&session, repo, remote_repo.as_deref()).await?;
            let alt_repo = alt_attached.then_some(remote_repo.as_deref()).flatten();
            self.push_branches(&session, &base, repo, &[branch.to_owned()], alt_repo).await?;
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
            let _lock = self.sync_lock(machine).await;
            let remote_repo = self.remote_repo_path(machine);
            let (base, alt_attached) = self.base(&session, repo, remote_repo.as_deref()).await?;
            let alt_repo = alt_attached.then_some(remote_repo.as_deref()).flatten();
            self.push_branches(&session, &base, repo, &branches, alt_repo).await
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
            let line = self.launch_script(&session, &launch).await?;
            let stream = session
                .exec_stream(&mode.wrap(&line))
                .await
                .map_err(|e| IdeError::internal(format!("{}: can't start {}: {e}", session.label(), launch.program)))?;
            // Dropping the halves closes the channel: the agent there ends with its stdin.
            let (stdout, stdin) = tokio::io::split(stream);
            Ok(RemoteIo { stdin: Box::pin(stdin), stdout: Box::pin(stdout), kill: CancellationToken::new() })
        })
    }

    fn forward_swarm<'a>(&'a self, machine: &'a str, port: u16) -> BoxFuture<'a, IdeResult<SwarmForward>> {
        Box::pin(async move {
            let lease = self.session(machine).await?.forward_remote(port).await?;
            Ok(SwarmForward { port: lease.port, lease: Box::new(lease) })
        })
    }

    fn remove_dir<'a>(&'a self, machine: &'a str, remote_cwd: &'a str) -> BoxFuture<'a, IdeResult<()>> {
        Box::pin(async move {
            let session = self.session(machine).await?;
            let _lock = self.sync_lock(machine).await;
            let target = quote(remote_cwd);
            let script = format!(
                r#"target={target}
                 root="$HOME/.openidea/swarm"
                 case "$target" in "$root"/*) ;; *) exit 1 ;; esac
                 [ -d "$target" ] || exit 0
                 [ "$(cd "$target" && pwd -P)" = "$(cd "$root" && pwd -P)/${{target#"$root"/}}" ] || exit 1
                 relative=${{target#"$root"/}}
                 case "$relative" in
                   scratch/*)
                     id=${{relative#scratch/}}
                     [ "${{#id}}" -eq 32 ] || exit 1
                     case "$id" in *[!0-9a-f]*) exit 1 ;; esac
                     rm -rf "$target" ;;
                   */work/*)
                     project=${{relative%%/*}}
                     name=${{relative#"$project"/work/}}
                     case "$name" in ""|*/*) exit 1 ;; esac
                     git -C "$root/$project/repo" worktree remove "$target" ;;
                   *) exit 1 ;;
                 esac"#
            );
            self.run(&session, &ShellMode::Login.wrap(&script)).await?;
            Ok(())
        })
    }
}

/// Runs `git` in `dir` here; its stdout, or its stderr as the error.
async fn git(dir: &Path, args: &[&str]) -> IdeResult<Vec<u8>> {
    git_with_input(dir, args, None).await
}

async fn git_with_input(dir: &Path, args: &[&str], input: Option<&[u8]>) -> IdeResult<Vec<u8>> {
    use tokio::io::AsyncWriteExt as _;
    let mut cmd = tokio::process::Command::new("git");
    ide_core::process::prepare(cmd.as_std_mut());
    cmd.arg("-C").arg(dir).args(args).env("GIT_TERMINAL_PROMPT", "0");
    let out = if let Some(bytes) = input {
        cmd.stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        let mut child = cmd.spawn()?;
        let mut stdin = child.stdin.take().expect("piped stdin");
        let write = async move { stdin.write_all(bytes).await };
        let (written, output) = tokio::join!(write, child.wait_with_output());
        let output = output?;
        if output.status.success() {
            written?;
        }
        output
    } else {
        cmd.stdin(std::process::Stdio::null()).output().await?
    };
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

fn parse_batch_commits(output: &[u8]) -> Vec<String> {
    String::from_utf8_lossy(output)
        .lines()
        .filter_map(|line| line.strip_prefix("commit ").map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned))
        .collect()
}

async fn filter_local_commits(repo: &Path, candidates: &[String]) -> IdeResult<Vec<String>> {
    if candidates.is_empty() {
        return Ok(Vec::new());
    }
    let mut input = String::new();
    for sha in candidates {
        input.push_str(sha);
        input.push('\n');
    }
    let out = git_with_input(repo, &["cat-file", "--batch-check=%(objecttype) %(objectname)"], Some(input.as_bytes()))
        .await?;
    Ok(parse_batch_commits(&out))
}

fn is_commit_oid(s: &str) -> bool {
    matches!(s.len(), 40 | 64) && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn is_env_name(name: &str) -> bool {
    name.bytes().next().is_some_and(|b| b.is_ascii_alphabetic() || b == b'_')
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

fn fnv(bytes: &[u8]) -> u64 {
    bytes.iter().fold(0xcbf2_9ce4_8422_2325, |h, b| (h ^ u64::from(*b)).wrapping_mul(0x0100_0000_01b3))
}
