//! Perforce commands: what a workspace offers beyond the Changes-view surface
//! shared with Git (`vcs_status`, `vcs_commit`, `vcs_discard`, diff, log and
//! annotate reach Perforce through `ide_vcs::Backend`).

use crate::{Host, Project};
use ide_command::command;
use ide_core::{IdeError, IdeResult};
use ide_p4::{
    Connection, IntegrateKind, LoginStatus, OperationResult, PendingChangelist, ResolveMode, UnresolvedFile, Workspace,
};
use ide_vcs::{Backend, BackendProvider};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::any::Any;
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// A Perforce workspace of the project.
#[derive(Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct P4WorkspaceInfo {
    pub root: ide_core::IpcPath,
    pub connection: Connection,
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> IdeResult<T> + Send + 'static) -> IdeResult<T> {
    tokio::task::spawn_blocking(f).await.map_err(|e| IdeError::internal(e.to_string()))?
}

/// The Perforce provider the host registers ([`Host::with_vcs_provider`]).
pub fn provider() -> Arc<dyn BackendProvider> {
    Arc::new(ide_p4::Provider)
}

/// A working copy of the project that is a Perforce workspace.
struct P4(Arc<dyn Backend>);

impl P4 {
    fn of(backend: Arc<dyn Backend>) -> Option<Self> {
        let any: &dyn Any = backend.as_ref();
        any.is::<Workspace>().then_some(Self(backend))
    }
}

impl std::ops::Deref for P4 {
    type Target = Workspace;
    fn deref(&self) -> &Workspace {
        let any: &dyn Any = self.0.as_ref();
        any.downcast_ref().expect("checked by P4::of")
    }
}

/// The project's Perforce workspaces; none in Restricted Mode.
fn p4_workspaces_of(project: &Project) -> Vec<P4> {
    project.backends().into_iter().filter_map(P4::of).collect()
}

/// The workspace rooted at `root`, else the one holding all of `paths`, else the project's own.
fn workspace(project: &Project, root: Option<&Path>, paths: &[PathBuf]) -> IdeResult<P4> {
    project.require_trust()?;
    if let Some(root) = root {
        return p4_workspaces_of(project).into_iter().find(|w| w.root() == root).ok_or_else(|| {
            IdeError::unavailable(format!("{} is not a Perforce workspace of the project", root.display()))
        });
    }
    let Some(first) = paths.first() else {
        return p4_workspaces_of(project)
            .into_iter()
            .next()
            .ok_or_else(|| IdeError::unavailable("project is not in a Perforce workspace"));
    };
    // Every path goes through the same routing as the shared commands: a file of a Git
    // repository nested in the workspace is Git's, not Perforce's.
    let of = |path: &Path| {
        project
            .backend_of(path)
            .and_then(P4::of)
            .ok_or_else(|| IdeError::unavailable(format!("{} is not in a Perforce workspace", path.display())))
    };
    let found = of(first)?;
    for path in &paths[1..] {
        if of(path)?.root() != found.root() {
            return Err(IdeError::invalid("select files of a single Perforce workspace"));
        }
    }
    Ok(found)
}

/// Runs a command that changes what is opened, then tells the UI to read the changes again.
async fn mutate<T: Send + 'static>(
    host: &Host,
    window: &str,
    root: Option<PathBuf>,
    paths: Vec<PathBuf>,
    recorded: Option<&'static str>,
    f: impl FnOnce(&Workspace, &[PathBuf]) -> IdeResult<T> + Send + 'static,
) -> IdeResult<T> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    blocking(move || {
        let workspace = workspace(&project, root.as_deref(), &paths)?;
        let result = project.backend_recorded(workspace.0.as_ref(), recorded, |_| f(&workspace, &paths));
        project.vcs_changed();
        result
    })
    .await
}

async fn read<T: Send + 'static>(
    host: &Host,
    window: &str,
    root: Option<PathBuf>,
    paths: Vec<PathBuf>,
    f: impl FnOnce(&Workspace, &[PathBuf]) -> IdeResult<T> + Send + 'static,
) -> IdeResult<T> {
    let project = host.project(window)?;
    blocking(move || f(&*workspace(&project, root.as_deref(), &paths)?, &paths)).await
}

/// The Perforce workspaces of the project.
#[command(trust = trusted)]
pub fn p4_workspaces(host: &Host, window: &str) -> IdeResult<Vec<P4WorkspaceInfo>> {
    let project = host.project(window)?;
    Ok(p4_workspaces_of(&project)
        .iter()
        .map(|w| P4WorkspaceInfo { root: w.root().to_path_buf().into(), connection: w.connection().clone() })
        .collect())
}

#[command(trust = trusted)]
pub async fn p4_login(host: &Host, window: &str, root: Option<PathBuf>, password: String) -> IdeResult<LoginStatus> {
    mutate(host, window, root, Vec::new(), None, move |w, _| w.login(&password)).await
}

/// The default changelist and the numbered pending ones, with their files.
#[command(trust = trusted)]
pub async fn p4_changelists(host: &Host, window: &str, root: Option<PathBuf>) -> IdeResult<Vec<PendingChangelist>> {
    read(host, window, root, Vec::new(), |w, _| w.changelists()).await
}

/// Opens files for edit (new files for add) in `change`.
#[command(trust = trusted)]
pub async fn p4_edit(
    host: &Host,
    window: &str,
    paths: Vec<PathBuf>,
    change: Option<u32>,
) -> IdeResult<OperationResult> {
    mutate(host, window, None, paths, None, move |w, paths| w.open_for_edit(paths, change)).await
}

/// Reverts opened files of the workspace that did not change, in one changelist or (`None`) all of them.
#[command(trust = trusted)]
pub async fn p4_revert_unchanged(
    host: &Host,
    window: &str,
    root: Option<PathBuf>,
    change: Option<u32>,
) -> IdeResult<OperationResult> {
    mutate(host, window, root, Vec::new(), None, move |w, _| w.revert_unchanged(change)).await
}

/// Syncs `paths` (empty = the workspace) to `rev` (`None` = head). With `preview`, reports only.
#[command(trust = trusted)]
pub async fn p4_sync(
    host: &Host,
    window: &str,
    root: Option<PathBuf>,
    paths: Vec<PathBuf>,
    rev: Option<String>,
    force: bool,
    preview: bool,
) -> IdeResult<OperationResult> {
    let recorded = (!preview).then_some("Perforce Sync");
    mutate(host, window, root, paths, recorded, move |w, paths| w.sync(paths, rev.as_deref(), force, preview)).await
}

/// Finds files changed outside Perforce below `paths` (empty = the workspace) and, unless
/// `preview`, opens them.
#[command(trust = trusted)]
pub async fn p4_reconcile(
    host: &Host,
    window: &str,
    root: Option<PathBuf>,
    paths: Vec<PathBuf>,
    change: Option<u32>,
    preview: bool,
) -> IdeResult<OperationResult> {
    mutate(host, window, root, paths, None, move |w, paths| w.reconcile(paths, change, preview)).await
}

/// Shelves files of a numbered changelist (`paths` empty = all of them).
#[command(trust = trusted)]
pub async fn p4_shelve(
    host: &Host,
    window: &str,
    root: Option<PathBuf>,
    change: u32,
    paths: Vec<PathBuf>,
) -> IdeResult<OperationResult> {
    mutate(host, window, root, paths, None, move |w, paths| w.shelve(change, paths)).await
}

/// Restores shelved files of `source` into `target` (`None` = the changelist they were shelved from).
#[command(trust = trusted)]
pub async fn p4_unshelve(
    host: &Host,
    window: &str,
    root: Option<PathBuf>,
    source: u32,
    target: Option<u32>,
    depot_files: Vec<String>,
    force: bool,
) -> IdeResult<OperationResult> {
    mutate(host, window, root, Vec::new(), Some("Perforce Unshelve"), move |w, _| {
        w.unshelve(source, target, &depot_files, force)
    })
    .await
}

/// Deletes shelved files of a changelist (`depot_files` empty = its whole shelf).
#[command(trust = trusted)]
pub async fn p4_shelf_delete(
    host: &Host,
    window: &str,
    root: Option<PathBuf>,
    change: u32,
    depot_files: Vec<String>,
) -> IdeResult<()> {
    mutate(host, window, root, Vec::new(), None, move |w, _| w.delete_shelf(change, &depot_files)).await
}

/// Files waiting for a resolve.
#[command(trust = trusted)]
pub async fn p4_unresolved(host: &Host, window: &str, root: Option<PathBuf>) -> IdeResult<Vec<UnresolvedFile>> {
    read(host, window, root, Vec::new(), |w, _| w.unresolved(&[])).await
}

/// Resolves `paths` (empty = everything unresolved) the way `mode` says.
#[command(trust = trusted)]
pub async fn p4_resolve(
    host: &Host,
    window: &str,
    root: Option<PathBuf>,
    paths: Vec<PathBuf>,
    mode: ResolveMode,
) -> IdeResult<OperationResult> {
    mutate(host, window, root, paths, Some("Perforce Resolve"), move |w, paths| w.resolve(paths, mode)).await
}

/// What `p4_integrate` does: `source` into `target` (depot or local file arguments).
#[derive(Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct P4Integration {
    pub kind: IntegrateKind,
    pub source: String,
    pub target: String,
    /// The changelist receiving the opened files (`None` = default).
    pub change: Option<u32>,
    /// Report what would be opened, without opening it.
    pub preview: bool,
}

/// Integrates, merges or copies between two paths (or, on a stream client, from the parent stream).
#[command(trust = trusted)]
pub async fn p4_integrate(
    host: &Host,
    window: &str,
    root: Option<PathBuf>,
    integration: P4Integration,
) -> IdeResult<OperationResult> {
    let recorded = (!integration.preview).then_some("Perforce Integrate");
    mutate(host, window, root, Vec::new(), recorded, move |w, _| {
        let P4Integration { kind, source, target, change, preview } = integration;
        w.integrate(kind, &source, &target, change, preview)
    })
    .await
}
ide_command::domain!(
    vcs_p4:
    p4_changelists,
    p4_edit,
    p4_integrate,
    p4_login,
    p4_reconcile,
    p4_resolve,
    p4_revert_unchanged,
    p4_shelf_delete,
    p4_shelve,
    p4_sync,
    p4_unresolved,
    p4_unshelve,
    p4_workspaces,
);
