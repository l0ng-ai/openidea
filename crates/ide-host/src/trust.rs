//! User-owned project execution decisions. Project settings never grant trust.
use crate::catalogue::TrustClass;
use ide_core::{IdeError, IdeResult};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

#[derive(Clone, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TrustDecisions {
    pub projects: Vec<PathBuf>,
    pub locations: Vec<PathBuf>,
    pub restricted: Vec<PathBuf>,
    /// Files trusted on their own, for editing them without a project. They grant nothing to their folder.
    /// Optional for the UI: an older server of a remote window doesn't send it.
    #[serde(default)]
    #[specta(optional)]
    pub files: Vec<PathBuf>,
}

pub struct TrustStore {
    file: PathBuf,
    state: Mutex<IdeResult<TrustDecisions>>,
    /// Folders trusted for this process only, by the client that started it ([`TRUSTED_ROOT_ENV`]).
    inherited: Mutex<Vec<PathBuf>>,
    remote_file: PathBuf,
    remote: Mutex<IdeResult<RemoteDecisions>>,
    attached_file: PathBuf,
    /// The projects the user attached to each one, or put in each workspace. The workspace file
    /// can come with a cloned repository, so it doesn't tell.
    attached: Mutex<Attached>,
}

type Attached = BTreeMap<PathBuf, BTreeSet<PathBuf>>;

/// This machine's decisions about remote projects, by location (see [`TrustStore::remote_decision`]).
#[derive(Clone, Default, Serialize, Deserialize)]
struct RemoteDecisions {
    trusted: Vec<String>,
    restricted: Vec<String>,
    /// Folders trusted with everything under them (Trust Folder), per target.
    #[serde(default)]
    locations: Vec<RemoteLocation>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
struct RemoteLocation {
    target: String,
    folder: String,
}

/// The key of a remote project's decisions: `[<target>,"<root>"]`, as `serde_json` writes the
/// `(target, root)` tuple (the format of earlier versions). `target` is the target's JSON.
pub fn remote_key(target: &str, root: &str) -> String {
    format!("[{target},{}]", serde_json::to_string(root).unwrap_or_default())
}

/// The folder Trust Folder trusts for remote project `root`: its parent (`/`-separated).
fn remote_parent(root: &str) -> Option<&str> {
    let root = root.trim_end_matches('/');
    let (parent, _) = root.rsplit_once('/')?;
    Some(if parent.is_empty() { "/" } else { parent })
}

/// Set by the desktop when it starts the server in a dev container of a folder the user trusts
/// there: the project folder in the container, trusted without asking again. Never persisted.
pub const TRUSTED_ROOT_ENV: &str = "OPENIDEA_TRUSTED_ROOT";

impl TrustStore {
    pub fn load(config: &Path, data: &Path) -> Self {
        let file = data.join("project-trust.json");
        let state = match std::fs::read(&file) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| IdeError::invalid(e.to_string())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                let projects = ide_workspace::RecentProjects::load(config)
                    .paths()
                    .into_iter()
                    .filter_map(|p| ide_core::canonicalize(p).ok())
                    .collect();
                let migrated = TrustDecisions { projects, ..Default::default() };
                persist(&file, &migrated).map(|()| migrated)
            }
            Err(e) => Err(e.into()),
        };
        let remote_file = data.join("remote-project-trust.json");
        let remote = match std::fs::read(&remote_file) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| IdeError::invalid(e.to_string())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(RemoteDecisions::default()),
            Err(e) => Err(e.into()),
        };
        let attached_file = data.join("attached-projects.json");
        Self {
            file,
            state: Mutex::new(state),
            inherited: Mutex::default(),
            remote_file,
            remote: Mutex::new(remote),
            attached: Mutex::new(read_attached(&attached_file)),
            attached_file,
        }
    }

    /// Whether the window of `root` loads (indexes, watches, scans) project `member` of its
    /// workspace file: any in a trusted folder, else those inside it and the ones the user attached.
    pub fn loads(&self, root: &Path, member: &Path) -> bool {
        member.starts_with(root)
            || self.attached.lock().get(root).is_some_and(|members| members.contains(member))
            || self.trusted(root).unwrap_or(false)
    }

    /// Records that the user added `added` to the workspace of `root`, which now has `projects`.
    pub fn attach(&self, root: &Path, projects: &[PathBuf], added: &[PathBuf]) -> IdeResult<()> {
        let mut state = self.attached.lock();
        // Another OpenIDEA process may have added some since.
        let mut next = read_attached(&self.attached_file);
        let members = next.entry(root.to_path_buf()).or_default();
        members.extend(added.iter().cloned());
        members.retain(|m| m != root && projects.contains(m));
        if members.is_empty() {
            next.remove(root);
        }
        if next != *state || !added.is_empty() {
            persist(&self.attached_file, &next)?;
        }
        *state = next;
        Ok(())
    }

    /// The decision made on this machine for the remote project `root` of `target` (the
    /// target's JSON; `None`: none yet). Commands a remote window runs here follow it, not the
    /// server's own trust. A project under a trusted folder of the same target is trusted, unless a
    /// restricted project is nearer to it.
    pub fn remote_decision(&self, target: &str, root: &str) -> IdeResult<Option<bool>> {
        let remote = self.remote.lock().clone()?;
        let location = remote_key(target, root);
        Ok(if remote.restricted.contains(&location) {
            Some(false)
        } else if remote.trusted.contains(&location) {
            Some(true)
        } else {
            let location = |folder: &str| {
                let folder = folder.trim_end_matches('/');
                remote.locations.iter().any(|l| l.target == target && l.folder.trim_end_matches('/') == folder)
            };
            let mut folder = Some(root);
            loop {
                match folder {
                    Some(at) if remote.restricted.contains(&remote_key(target, at)) => break None,
                    Some(at) if location(at) => break Some(true),
                    Some("/") | None => break None,
                    Some(at) => folder = remote_parent(at),
                }
            }
        })
    }

    /// Records the decision for remote project `root` of `target`; `folder` also trusts its
    /// parent folder (Trust Folder).
    pub fn decide_remote(&self, target: &str, root: &str, trusted: bool, folder: bool) -> IdeResult<()> {
        let location = remote_key(target, root);
        let mut state = self.remote.lock();
        let mut next = state.clone()?;
        next.trusted.retain(|l| *l != location);
        next.restricted.retain(|l| *l != location);
        if trusted { &mut next.trusted } else { &mut next.restricted }.push(location);
        if trusted
            && folder
            && let Some(parent) = remote_parent(root)
        {
            let parent = RemoteLocation { target: target.to_owned(), folder: parent.to_owned() };
            if !next.locations.contains(&parent) {
                next.locations.push(parent);
            }
        }
        persist(&self.remote_file, &next)?;
        *state = Ok(next);
        Ok(())
    }

    /// Forgets trusted folder `folder` of `target` (Remove Trusted Location in a remote window).
    pub fn remove_remote_location(&self, target: &str, folder: &str) -> IdeResult<()> {
        let mut state = self.remote.lock();
        let mut next = state.clone()?;
        let folder = folder.trim_end_matches('/');
        next.locations.retain(|l| l.target != target || l.folder.trim_end_matches('/') != folder);
        persist(&self.remote_file, &next)?;
        *state = Ok(next);
        Ok(())
    }

    pub fn decisions(&self) -> IdeResult<TrustDecisions> {
        self.state.lock().clone()
    }

    /// Re-reads persisted `project-trust.json` from disk so trust revocations made by another
    /// OpenIDEA process (e.g. desktop revoking trust while `--scheduler` or `--daemon` runs)
    /// take effect immediately before scheduled execution.
    pub fn reload(&self) -> IdeResult<()> {
        // Held over the read: a decision made meanwhile must not be replaced by the file
        // as it was before it.
        let mut state = self.state.lock();
        let loaded = match std::fs::read(&self.file) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| IdeError::invalid(e.to_string())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(TrustDecisions::default()),
            Err(e) => Err(e.into()),
        };
        let res = loaded.as_ref().map(|_| ()).map_err(Clone::clone);
        *state = loaded;
        res
    }

    /// Whether the project at `path` is trusted: by its own decision, else by the nearest folder
    /// around it that is a trusted location or a restricted project.
    pub fn trusted(&self, path: &Path) -> IdeResult<bool> {
        let root = project_folder(path)?;
        let decisions = self.decisions()?;
        if decisions.restricted.contains(&root) {
            return Ok(false);
        }
        if decisions.projects.contains(&root) || self.inherited.lock().contains(&root) {
            return Ok(true);
        }
        for folder in root.ancestors() {
            if decisions.restricted.iter().any(|p| p == folder) {
                return Ok(false);
            }
            if decisions.locations.iter().any(|p| p == folder) {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// Nearest trusted root enclosing `path` (`projects`, `inherited`, then `locations`),
    /// returning `None` if `path` or any intermediate ancestor is explicitly restricted.
    /// For a `locations` match, returns `canon` itself so workspace tool lookups stay inside
    /// `path` instead of walking into a broad trusted folder like `~/`.
    pub(crate) fn trusted_enclosing_root(&self, path: &Path) -> IdeResult<Option<PathBuf>> {
        let canon = project_folder(path)?;
        let decisions = self.decisions()?;
        let inherited = self.inherited.lock();
        for ancestor in canon.ancestors() {
            if decisions.restricted.iter().any(|r| r == ancestor) {
                return Ok(None);
            }
            if decisions.projects.iter().any(|p| p == ancestor) || inherited.iter().any(|p| p == ancestor) {
                return Ok(Some(ancestor.to_path_buf()));
            }
            if decisions.locations.iter().any(|p| p == ancestor) {
                return Ok(Some(canon));
            }
        }
        Ok(None)
    }

    /// Whether the window of `root` may run things, which decides for all of its projects. A project
    /// attached to another one has to be trusted itself. Trusting a workspace folder covers the
    /// projects in it, except one the user put in Restricted Mode.
    pub fn window_trusted(&self, root: &Path) -> IdeResult<bool> {
        if !self.trusted(root)? {
            return Ok(false);
        }
        if let Some(workspace) = ide_workspace::workspace::Workspace::load(root)? {
            let container = workspace.is_container(root);
            for member in workspace.projects.iter().filter(|p| *p != root && p.exists()) {
                let status = self.status(member)?;
                if !status.trusted && (!container || status.decided) {
                    return Ok(false);
                }
            }
        }
        Ok(true)
    }

    /// Trusts `path` for this process without recording a decision (see [`TRUSTED_ROOT_ENV`]).
    pub fn inherit(&self, path: &Path) -> IdeResult<()> {
        let root = ide_core::canonicalize(path)?;
        let mut inherited = self.inherited.lock();
        if !inherited.contains(&root) {
            inherited.push(root);
        }
        Ok(())
    }

    pub fn decide(&self, path: &Path, trusted: bool, folder: bool) -> IdeResult<()> {
        let root = match ide_core::canonicalize(path) {
            Ok(root) => root,
            Err(_) if !trusted && path.is_absolute() => path.to_path_buf(),
            Err(error) => return Err(error.into()),
        };
        let mut state = self.state.lock();
        let mut next = state.clone()?;
        next.projects.retain(|p| p != &root);
        next.restricted.retain(|p| p != &root);
        if trusted {
            next.projects.push(root.clone());
            if folder && let Some(parent) = root.parent() {
                let parent = parent.to_path_buf();
                if !next.locations.contains(&parent) {
                    next.locations.push(parent);
                }
            }
        } else {
            next.restricted.push(root);
        }
        persist(&self.file, &next)?;
        *state = Ok(next);
        Ok(())
    }

    /// Whether loose file `path` may use language servers and external formatters: trusted itself, or
    /// in a trusted project or location. The folder nearest to the file decides, so a restricted
    /// project inside a trusted location isn't covered.
    pub fn file_trusted(&self, path: &Path) -> bool {
        let (Ok(files), Ok(decisions)) = (trust_identity(path), self.decisions()) else { return false };
        files.iter().all(|file| covers_file(&decisions, file))
    }

    /// Records or removes the trust in loose file `path`; `folder` trusts its folder instead, as a
    /// trusted location.
    pub fn decide_file(&self, path: &Path, trusted: bool, folder: bool) -> IdeResult<()> {
        let files = match trust_identity(path) {
            Ok(files) => files,
            // A file that is gone is still listed, and can be taken off the list.
            Err(_) if !trusted => vec![path.to_path_buf()],
            Err(error) => return Err(error),
        };
        let mut state = self.state.lock();
        let mut next = state.clone()?;
        if !trusted {
            next.files.retain(|f| f != path && !files.contains(f));
        } else {
            if !files[0].is_file() {
                return Err(IdeError::invalid(format!("{} is not a file", path.display())));
            }
            if folder && let Some(parent) = path.parent() {
                let folders = trust_identity(parent)?;
                next.restricted.retain(|p| !folders.contains(p));
                for folder in folders {
                    if !next.locations.contains(&folder) {
                        next.locations.push(folder);
                    }
                }
            }
            for file in files {
                if !covers_file(&next, &file) {
                    next.files.push(file);
                }
            }
        }
        persist(&self.file, &next)?;
        *state = Ok(next);
        Ok(())
    }

    pub fn add_location(&self, path: &Path) -> IdeResult<()> {
        let root = ide_core::canonicalize(path)?;
        if !root.is_dir() {
            return Err(IdeError::invalid("trusted location must be an existing directory"));
        }
        let mut state = self.state.lock();
        let mut next = state.clone()?;
        if !next.locations.contains(&root) {
            next.locations.push(root);
            persist(&self.file, &next)?;
            *state = Ok(next);
        }
        Ok(())
    }

    pub fn remove_location(&self, path: &Path) -> IdeResult<()> {
        let mut state = self.state.lock();
        let mut next = state.clone()?;
        next.locations.retain(|p| p != path);
        persist(&self.file, &next)?;
        *state = Ok(next);
        Ok(())
    }
}

/// What has to be trusted to trust `path`: where it really is and, when a symlink leads there, the
/// path as it is open too, because tools look for their configuration in the folders of that path.
/// Links in the root folder (macOS's `/tmp`, `/var`) are the system's and don't count.
fn trust_identity(path: &Path) -> IdeResult<Vec<PathBuf>> {
    use std::path::Component;
    if !path.is_absolute() || path.components().any(|c| c == Component::ParentDir) {
        return Err(IdeError::invalid("not a full path"));
    }
    let real = dunce::canonicalize(path)?;
    let mut opened = PathBuf::new();
    let mut linked = false;
    for part in path.components() {
        opened.push(part);
        if !std::fs::symlink_metadata(&opened)?.is_symlink() {
            continue;
        }
        // On Windows any user may add to the root folder.
        if cfg!(unix) && opened.parent().is_some_and(|dir| dir.parent().is_none()) {
            opened = dunce::canonicalize(&opened)?;
        } else {
            linked = true;
        }
    }
    Ok(if linked { vec![opened, real] } else { vec![real] })
}

fn covers_file(decisions: &TrustDecisions, file: &Path) -> bool {
    if decisions.files.iter().any(|f| f == file) {
        return true;
    }
    for folder in file.ancestors().skip(1) {
        let decided = |folders: &[PathBuf]| folders.iter().any(|p| p == folder);
        if decided(&decisions.restricted) {
            return false;
        }
        if decided(&decisions.projects) || decided(&decisions.locations) {
            return true;
        }
    }
    false
}

/// `path` without symlinks. The error for a missing folder names it.
fn project_folder(path: &Path) -> IdeResult<PathBuf> {
    ide_core::canonicalize(path).map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => {
            IdeError::not_found(format!("Project folder does not exist: {}", path.display()))
        }
        _ => e.into(),
    })
}

/// A file that can't be read records nothing: those projects load once their workspace is trusted.
fn read_attached(file: &Path) -> Attached {
    let bytes = match std::fs::read(file) {
        Ok(bytes) => bytes,
        Err(e) => {
            if e.kind() != std::io::ErrorKind::NotFound {
                tracing::warn!("{}: {e}", file.display());
            }
            return Attached::new();
        }
    };
    serde_json::from_slice(&bytes).unwrap_or_else(|e| {
        tracing::warn!("{}: {e}", file.display());
        Attached::new()
    })
}

fn persist<T: Serialize>(file: &Path, state: &T) -> IdeResult<()> {
    if let Some(parent) = file.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let bytes = serde_json::to_vec_pretty(state).map_err(|e| IdeError::internal(e.to_string()))?;
    ide_vfs::write_atomic(file, &bytes)?;
    Ok(())
}

/// A store in `dir` that trusts `root`.
#[cfg(test)]
pub(crate) fn trusting(dir: &Path, root: &Path) -> TrustStore {
    let store = TrustStore::load(&dir.join("trust-config"), &dir.join("trust-data"));
    store.decide(root, true, false).unwrap();
    store
}

fn refresh_scope(project: &std::sync::Arc<crate::Project>) {
    project.refresh_index_scope();
    let p = project.clone();
    tokio::task::spawn_blocking(move || p.refresh_repositories());
    project.sink.emit(ide_core::IdeEvent::ProjectRootsChanged { root: project.root.clone().into() });
}

type McpServers = std::collections::BTreeMap<String, ide_core::settings::AgentMcpServer>;

/// Workspace MCP servers (a project's `agents.mcpServers`) the user turned on in Settings, by a
/// fingerprint of the project and the server's definition. Agents start a workspace server only
/// while its definition is one the user turned on, so a server added or changed in the project's
/// file stays off until then.
pub struct McpServerApprovals {
    file: PathBuf,
    approved: Mutex<std::collections::BTreeSet<String>>,
}

impl McpServerApprovals {
    pub fn load(data: &Path) -> Self {
        let file = data.join("mcp-server-approvals.json");
        let approved = std::fs::read(&file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        Self { file, approved: Mutex::new(approved) }
    }

    fn fingerprint(root: &Path, name: &str, server: &ide_core::settings::AgentMcpServer) -> String {
        // Turning a server off and on again doesn't change what it runs.
        let server = ide_core::settings::AgentMcpServer { enabled: true, ..server.clone() };
        let bytes = serde_json::to_vec(&(root, name, server)).expect("MCP server serializes");
        blake3::hash(&bytes).to_hex().to_string()
    }

    pub fn approved(&self, root: &Path, name: &str, server: &ide_core::settings::AgentMcpServer) -> bool {
        self.approved.lock().contains(&Self::fingerprint(root, name, server))
    }

    pub fn approve(&self, root: &Path, name: &str, server: &ide_core::settings::AgentMcpServer) -> IdeResult<()> {
        let fingerprint = Self::fingerprint(root, name, server);
        let mut approved = self.approved.lock();
        if approved.contains(&fingerprint) {
            return Ok(());
        }
        let mut next = approved.clone();
        next.insert(fingerprint);
        if let Some(parent) = self.file.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let bytes = serde_json::to_vec_pretty(&next).map_err(|e| IdeError::internal(e.to_string()))?;
        ide_vfs::write_atomic(&self.file, &bytes)?;
        *approved = next;
        Ok(())
    }

    /// `workspace` with the servers the user hasn't turned on switched off.
    pub fn apply(&self, root: &Path, mut workspace: McpServers) -> McpServers {
        for (name, server) in &mut workspace {
            server.enabled &= self.approved(root, name, server);
        }
        workspace
    }
}

/// Agent plugin capability approvals ([`ide_agent::plugins::capability_approval_key`]) the user
/// granted on this machine. Kept out of settings: enablement lives in each harness's own
/// configuration, and approving what a plugin runs is a per-machine decision.
pub struct PluginCapabilityApprovals {
    file: PathBuf,
    approved: Mutex<std::collections::BTreeSet<String>>,
}

impl PluginCapabilityApprovals {
    pub fn load(data: &Path) -> Self {
        let file = data.join("agent-plugin-approvals.json");
        let approved = std::fs::read(&file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        Self { file, approved: Mutex::new(approved) }
    }

    pub fn snapshot(&self) -> std::collections::BTreeSet<String> {
        self.approved.lock().clone()
    }

    pub fn approve(&self, key: String) -> IdeResult<()> {
        let mut approved = self.approved.lock();
        if approved.contains(&key) {
            return Ok(());
        }
        let mut next = approved.clone();
        next.insert(key);
        persist(&self.file, &next)?;
        *approved = next;
        Ok(())
    }
}

impl crate::Host {
    pub async fn set_project_trust(&self, path: &Path, trusted: bool, folder: bool) -> IdeResult<()> {
        self.trust.decide(path, trusted, folder)?;
        self.refresh_project_trust().await
    }

    /// Trusts loose file `path` (with `folder`, its whole folder) or takes the trust back. Its open
    /// editors follow at once.
    pub async fn set_file_trust(&self, path: &Path, trusted: bool, folder: bool) -> IdeResult<()> {
        self.trust.decide_file(path, trusted, folder)?;
        self.refresh_project_trust().await
    }

    /// Applies the trust decisions to the open projects, and to the files of LightEdit windows.
    pub async fn refresh_project_trust(&self) -> IdeResult<()> {
        // A background project that is being opened read the trust before this decision and
        // is not among the projects yet: once its open is over, the loop below corrects it.
        Self::in_place(|| self.mcp_background.wait_for_open());
        for project in self.projects().into_iter().filter(|p| !p.light) {
            let trusted = self.trust.window_trusted(&project.root).unwrap_or(false);
            let roots = project.content_roots();
            let previous = project.trusted.swap(trusted, std::sync::atomic::Ordering::AcqRel);
            // Notify workspace windows when a member's trust changes, even if the window's own
            // `window_trusted` boolean did not flip.
            let mut member_trust_changed = false;
            if let Ok(Some(workspace)) = Self::in_place(|| ide_workspace::workspace::Workspace::load(&project.root)) {
                let mut known = project.member_trust.write();
                let current_members: std::collections::BTreeSet<PathBuf> =
                    workspace.projects.into_iter().filter(|m| m != &project.root).collect();
                known.retain(|k, _| current_members.contains(k));
                for member in current_members {
                    let member_trusted = self.trust.trusted(&member).unwrap_or(false);
                    if known.insert(member.clone(), member_trusted) != Some(member_trusted) {
                        member_trust_changed = true;
                        project.sink.emit(ide_core::IdeEvent::ProjectTrustChanged {
                            root: member.into(),
                            trusted: member_trusted,
                        });
                    }
                }
            }
            let scope_changed = project.scope_changed();
            if previous == trusted {
                if scope_changed {
                    refresh_scope(&project);
                }
                // Reconfigure running LSP servers when an attached member or external content
                // root's trust may have flipped so servers switch between project and bundled SDKs.
                if member_trust_changed || roots.iter().any(|r| r != &project.root) {
                    project.lsp.reconfigure().await;
                }
                continue;
            }
            // Maven reactor modules and the workspace file's projects outside the project are content
            // roots of a trusted project only.
            if scope_changed {
                refresh_scope(&project);
            } else if !project.vcs_providers.is_empty() {
                // Non-Git working copies are found in a trusted project only: they show up (or go) now.
                let p = project.clone();
                tokio::task::spawn_blocking(move || p.refresh_backends());
            }
            if let Some(bridge) = &project.kotlin_bridge {
                bridge.schedule();
            }
            if let Some(phpstan) = &project.phpstan {
                phpstan.interrupt();
            }
            if let Some(swiftlint) = &project.swiftlint {
                let docs = project.documents.open_documents();
                swiftlint.trust_changed(trusted, docs.into_iter().filter_map(|d| project.documents.snapshot(d).ok()));
            }
            if let Some(watch) = &project.tsc_watch {
                watch.apply(&self.runtime);
            }
            if !trusted {
                if let Some(plugins) = self.plugin_host() {
                    plugins.withdraw_project_run_targets(&project.root);
                }
                project.lsp.set_execution_allowed(false);
            }
            // Before anything runs `git` (a `/usr/bin` shim that follows `DEVELOPER_DIR`): set or cleared.
            crate::xcode_env::apply(&project);
            crate::android_env::apply(&project);
            // Restricted Mode decides which mailmaps the Log and the Git metadata watch follow.
            let repos = project.repos();
            if let Some(watch) = &project.git_metadata {
                watch.set_repos(repos.all(), &project.root);
            }
            for repo in repos.all() {
                project.sink.emit(ide_core::IdeEvent::MailmapChanged { root: repo.root().to_path_buf().into() });
            }
            if trusted {
                if let Some(cmd) = self.environment.project_opened(&project.root, &project.sink) {
                    self.environment.spawn_post_start(cmd, project.root.clone(), project.sink.clone());
                }
                self.environment.direnv_opened(&project.root, &project.sink);
                {
                    let p = project.clone();
                    self.runtime.spawn_blocking(move || {
                        crate::github_auth::apply_to_project(&p);
                    });
                }
                project.lsp.set_execution_allowed(true);
                project.lsp.prewarm_java_configuration();
            } else {
                self.environment.project_closed();
                self.environment.direnv_closed(&project.root);
                crate::github_auth::clear_project_env(&project);
                project.agents.shutdown();
                project.flutter.stop();
                project.devtools.stop();
                project.widget_preview.stop();
                project.android_preview.stop();
                self.processes.kill_project(&project.root);
                project.notebooks.restrict().await;
                let windows: Vec<_> = self
                    .projects
                    .read()
                    .iter()
                    .filter(|(_, current)| std::sync::Arc::ptr_eq(current, &project))
                    .map(|(window, _)| window.clone())
                    .collect();
                for window in windows {
                    self.mcp_requests.withdraw(&window);
                    self.claude_ide.stop(&window);
                    let requests = self.project_requests.write().remove(&window).unwrap_or_default();
                    for request in requests {
                        self.cancel_request(request);
                    }
                    self.debugger.stop_key(&window).await;
                }
            }
            project.lsp.reconfigure().await;
            crate::ops::sdk::container_python::ensure(self, &project);
            project.sink.emit(ide_core::IdeEvent::ProjectTrustChanged { root: project.root.clone().into(), trusted });
        }
        for light in self.projects().into_iter().filter(|p| p.light) {
            light.lsp.reconfigure().await;
            light.sink.emit(ide_core::IdeEvent::FileTrustChanged);
        }
        // Trust decides which projects are served without a window. The step waits for a
        // background open under way and reads files: not on an async worker.
        Self::in_place(|| self.apply_background_policy());
        Ok(())
    }
}

impl crate::Host {
    /// Whether `window` may run a command of class `trust`.
    pub fn authorize(&self, window: &str, trust: TrustClass) -> IdeResult<()> {
        if trust == TrustClass::Always {
            return Ok(());
        }
        match self.project(window) {
            Ok(project) if project.light && trust == TrustClass::OutsideProject => Ok(()),
            Ok(project) => project.require_trust(),
            Err(_) if matches!(trust, TrustClass::OutsideRestricted | TrustClass::OutsideProject) => Ok(()),
            Err(error) => Err(error),
        }
    }

    /// [`Self::authorize`] for a call with `args`: a window editing loose files is never trusted, so
    /// there the document of a [`TrustClass::TrustedFile`] command decides.
    pub fn authorize_call(&self, window: &str, trust: TrustClass, args: &serde_json::Value) -> IdeResult<()> {
        if trust == TrustClass::TrustedFile
            && let Ok(project) = self.project(window)
            && project.light
            && let Some(doc) = args.get("doc").and_then(|doc| ide_core::DocId::deserialize(doc).ok())
        {
            return project.require_file_trust(&project.documents.identity(doc)?.0);
        }
        self.authorize(window, trust)
    }
}

#[derive(Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TrustStatus {
    pub root: ide_core::IpcPath,
    pub trusted: bool,
    pub decided: bool,
}
impl TrustStore {
    pub fn status(&self, path: &Path) -> IdeResult<TrustStatus> {
        let root = project_folder(path)?;
        let trusted = self.trusted(&root)?;
        let state = self.decisions()?;
        Ok(TrustStatus { decided: trusted || state.restricted.contains(&root), root: root.into(), trusted })
    }
}

#[cfg(test)]
mod tests {

    #[test]
    fn remote_project_decisions_are_kept_on_this_machine() {
        let tmp = tempfile::tempdir().unwrap();
        let load = || super::TrustStore::load(&tmp.path().join("config"), &tmp.path().join("data"));
        let store = load();
        let target = r#"{"kind":"ssh","config":"box"}"#;
        assert_eq!(store.remote_decision(target, "/srv/app").unwrap(), None);
        store.decide_remote(target, "/srv/app", true, false).unwrap();
        assert_eq!(store.remote_decision(target, "/srv/app").unwrap(), Some(true));
        assert_eq!(store.remote_decision(target, "/srv/other").unwrap(), None);
        store.decide_remote(target, "/srv/app", false, false).unwrap();
        assert_eq!(load().remote_decision(target, "/srv/app").unwrap(), Some(false));
    }

    #[test]
    fn trusting_a_remote_folder_trusts_the_projects_under_it_on_that_target() {
        let tmp = tempfile::tempdir().unwrap();
        let load = || super::TrustStore::load(&tmp.path().join("config"), &tmp.path().join("data"));
        let store = load();
        let target = r#"{"kind":"ssh","config":"box"}"#;
        let other = r#"{"kind":"ssh","config":"other"}"#;
        store.decide_remote(target, "/srv/work/app", true, true).unwrap();
        let store = load();
        assert_eq!(store.remote_decision(target, "/srv/work/api").unwrap(), Some(true));
        assert_eq!(store.remote_decision(target, "/srv/work/a/b").unwrap(), Some(true));
        assert_eq!(store.remote_decision(target, "/srv/workshop").unwrap(), None);
        assert_eq!(store.remote_decision(other, "/srv/work/api").unwrap(), None);
        // An explicit Don't Trust of a project under it still wins.
        store.decide_remote(target, "/srv/work/api", false, false).unwrap();
        assert_eq!(store.remote_decision(target, "/srv/work/api").unwrap(), Some(false));
        store.remove_remote_location(target, "/srv/work/").unwrap();
        assert_eq!(load().remote_decision(target, "/srv/work/lib").unwrap(), None);
        assert_eq!(load().remote_decision(target, "/srv/work/app").unwrap(), Some(true));
        store.decide_remote(target, "/app", true, true).unwrap();
        assert_eq!(store.remote_decision(target, "/anything").unwrap(), Some(true));
    }

    #[test]
    fn a_folder_inside_a_restricted_project_is_not_covered_by_a_location_around_it() {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let store = super::TrustStore::load(&base.join("config"), &base.join("data"));
        let (work, app) = (base.join("work"), base.join("work/app"));
        let api = app.join("services/api");
        std::fs::create_dir_all(&api).unwrap();
        store.decide(&work.join("app"), true, true).unwrap();
        assert!(store.trusted(&api).unwrap());
        store.decide(&app, false, false).unwrap();
        let status = store.status(&api).unwrap();
        assert!(!status.trusted && !status.decided, "asks for a decision of its own");
        store.decide(&api, true, false).unwrap();
        assert!(store.trusted(&api).unwrap());
        assert!(!store.trusted(&app).unwrap());

        let target = r#"{"kind":"ssh","config":"box"}"#;
        store.decide_remote(target, "/srv/work/app", true, true).unwrap();
        assert_eq!(store.remote_decision(target, "/srv/work/app/api").unwrap(), Some(true));
        store.decide_remote(target, "/srv/work/app", false, false).unwrap();
        assert_eq!(store.remote_decision(target, "/srv/work/app/api").unwrap(), None);
        assert_eq!(store.remote_decision(target, "/srv/work/lib/").unwrap(), Some(true));
        store.decide_remote(target, "/srv/work/app/api", true, false).unwrap();
        assert_eq!(store.remote_decision(target, "/srv/work/app/api").unwrap(), Some(true));
    }
}
