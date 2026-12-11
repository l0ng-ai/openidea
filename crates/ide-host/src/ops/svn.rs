//! What only Subversion has (VCS › Subversion): Cleanup, Lock / Unlock,
//! Relocate, Properties, and Checkout from URL. Everything else a Subversion
//! working copy does goes through the shared `vcs_*` commands and
//! [`ide_vcs::Backend`].

use crate::Host;
use crate::Project;
use crate::ops::blocking;
use ide_command::command;
use ide_core::{CancellationToken, IdeError, IdeResult};
use ide_svn::WorkingCopy;
use ide_vcs::Backend;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// The working copy a Subversion backend is, if it is one.
pub(crate) fn as_svn(backend: &dyn Backend) -> Option<&WorkingCopy> {
    (backend as &dyn std::any::Any).downcast_ref::<WorkingCopy>()
}

/// Runs `f` with the Subversion working copy `at` names (its root), or the one holding `path`.
fn with_working_copy<T>(
    project: &Project,
    at: Option<&Path>,
    f: impl FnOnce(&WorkingCopy) -> IdeResult<T>,
) -> IdeResult<T> {
    let backend: Option<Arc<dyn Backend>> = match at {
        Some(path) => project.backend_of(path),
        None => project.backend_at(None),
    };
    match backend.as_deref().and_then(as_svn) {
        Some(wc) => f(wc),
        None => Err(ide_core::IdeError::invalid("not in a Subversion working copy")),
    }
}

/// Subversion branch/line URL resolved for a working copy (preserving any subtree subpath).
#[derive(Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SvnMergeSource {
    pub name: String,
    pub url: String,
    pub current: bool,
}

/// An eligible source revision returned to the Merge From… dialog.
#[derive(Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SvnEligibleRevision {
    pub revision: u64,
    pub author: String,
    pub time_ms: f64,
    pub message: String,
}

/// Paginated response from `svn_eligible_revisions`.
#[derive(Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SvnEligibleRevisionsPage {
    pub items: Vec<SvnEligibleRevision>,
    pub has_more: bool,
    pub total: u32,
}

/// Checkout / merge depth for Subversion commands.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum SvnDepth {
    Empty,
    Files,
    Immediates,
    Infinity,
}

impl From<SvnDepth> for ide_svn::Depth {
    fn from(depth: SvnDepth) -> Self {
        match depth {
            SvnDepth::Empty => Self::Empty,
            SvnDepth::Files => Self::Files,
            SvnDepth::Immediates => Self::Immediates,
            SvnDepth::Infinity => Self::Infinity,
        }
    }
}

/// Options sent from the Subversion Merge From… dialog.
#[derive(Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SvnMergeOptions {
    pub source_url: String,
    pub revisions: Option<String>,
    #[serde(default)]
    pub reintegrate: bool,
    #[serde(default)]
    pub dry_run: bool,
    #[serde(default)]
    pub record_only: bool,
    #[serde(default)]
    pub ignore_ancestry: bool,
    #[serde(default)]
    pub force: bool,
    #[serde(default)]
    pub ignore_whitespace: Option<String>,
    #[serde(default)]
    pub depth: Option<SvnDepth>,
}

/// Result counts and output lines from `svn_merge` / `svn_revert_revision`.
#[derive(Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SvnMergeResult {
    pub updated: u32,
    pub added: u32,
    pub deleted: u32,
    pub conflicted: u32,
    pub output: Vec<String>,
}

impl From<ide_svn::MergeResult> for SvnMergeResult {
    fn from(r: ide_svn::MergeResult) -> Self {
        Self { updated: r.updated, added: r.added, deleted: r.deleted, conflicted: r.conflicted, output: r.output }
    }
}

/// VCS › Subversion › Cleanup: finishes or undoes an interrupted operation and
/// releases the working copy's lock.
#[command(trust = trusted)]
pub async fn svn_cleanup(host: &Host, window: &str, repo: Option<PathBuf>) -> IdeResult<()> {
    let project = host.project(window)?;
    blocking(move || {
        with_working_copy(&project, repo.as_deref(), |wc| wc.cleanup(&CancellationToken::new()))?;
        project.vcs_changed();
        Ok(())
    })
    .await
}

/// Working Copies Information › Format › Change: `svn upgrade` of the working copy at `repo`
/// to the format `version` (`1.8`, `1.15`).
#[command(trust = trusted)]
pub async fn svn_upgrade(
    host: &Host,
    window: &str,
    request: ide_core::RequestId,
    repo: PathBuf,
    version: String,
) -> IdeResult<()> {
    let project = host.project(window)?;
    project.require_trust()?;
    let cancel = host.begin_project_request(window, request);
    let result = blocking(move || {
        with_working_copy(&project, Some(&repo), |wc| wc.upgrade(&repo, &version, &cancel))?;
        project.vcs_changed();
        Ok(())
    })
    .await;
    host.end_request(request);
    result
}

/// VCS › Subversion › Lock: `svn lock` with a comment; `steal` takes a lock someone else holds.
#[command(trust = trusted)]
pub async fn svn_lock(host: &Host, window: &str, paths: Vec<PathBuf>, comment: String, steal: bool) -> IdeResult<()> {
    let project = host.project(window)?;
    blocking(move || {
        let first = paths.first().cloned().ok_or_else(|| IdeError::invalid("nothing to lock"))?;
        with_working_copy(&project, Some(&first), |wc| wc.lock(&paths, &comment, steal, &CancellationToken::new()))?;
        project.vcs_changed();
        Ok(())
    })
    .await
}

/// VCS › Subversion › Unlock; `force` breaks a lock this working copy does not hold.
#[command(trust = trusted)]
pub async fn svn_unlock(host: &Host, window: &str, paths: Vec<PathBuf>, force: bool) -> IdeResult<()> {
    let project = host.project(window)?;
    blocking(move || {
        let first = paths.first().cloned().ok_or_else(|| IdeError::invalid("nothing to unlock"))?;
        with_working_copy(&project, Some(&first), |wc| wc.unlock(&paths, force, &CancellationToken::new()))?;
        project.vcs_changed();
        Ok(())
    })
    .await
}

/// Where a working copy points (VCS › Subversion › Relocate shows the current URL), and what
/// the Working Copies tab shows of it.
#[derive(Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SvnRepositoryInfo {
    pub url: String,
    pub root_url: String,
    pub uuid: String,
    pub revision: Option<u32>,
    pub depth: String,
    /// The oldest svn release that reads the working copy (`1.8`); `None` before svn 1.15.
    pub format: Option<String>,
}

#[command(trust = trusted)]
pub async fn svn_repository_info(host: &Host, window: &str, repo: Option<PathBuf>) -> IdeResult<SvnRepositoryInfo> {
    let project = host.project(window)?;
    blocking(move || {
        with_working_copy(&project, repo.as_deref(), |wc| {
            let r = wc.current_repository();
            Ok(SvnRepositoryInfo {
                url: r.url,
                root_url: r.root_url,
                uuid: r.uuid,
                revision: r.revision.and_then(|r| u32::try_from(r).ok()),
                depth: r.depth,
                format: r.format,
            })
        })
    })
    .await
}

/// Reads a changed path at a fixed revision without requiring a checkout of that path.
#[command(trust = trusted)]
pub async fn svn_repository_file_at(
    host: &Host,
    window: &str,
    repo: PathBuf,
    path: String,
    revision: String,
) -> IdeResult<Option<String>> {
    let project = host.project(window)?;
    blocking(move || {
        with_working_copy(&project, Some(&repo), |wc| {
            wc.repository_text_at(&path, &revision, |bytes| {
                let display_path = wc.root().join(path.trim_start_matches('/'));
                project.staged_file_encoding(&display_path, bytes)
            })
        })
    })
    .await
}

/// VCS › Subversion › Relocate: the same repository at a new URL (another host or scheme).
#[command(trust = trusted)]
pub async fn svn_relocate(host: &Host, window: &str, repo: Option<PathBuf>, url: String) -> IdeResult<()> {
    let project = host.project(window)?;
    blocking(move || {
        with_working_copy(&project, repo.as_deref(), |wc| wc.relocate(&url, &CancellationToken::new()))?;
        project.vcs_changed();
        Ok(())
    })
    .await
}

/// The conflicts dialog's Accept Deletion on a tree conflict whose incoming change deleted
/// `path`: the conflict is resolved and the local item removed.
#[command(trust = trusted)]
pub async fn svn_accept_incoming_delete(host: &Host, window: &str, path: PathBuf) -> IdeResult<()> {
    let project = host.project(window)?;
    blocking(move || {
        project.with_backend_recorded(
            project.backend_of(&path).as_deref().map(|b| b.root()),
            Some("Accept deletion"),
            |b| {
                as_svn(b)
                    .ok_or_else(|| IdeError::invalid("not in a Subversion working copy"))?
                    .accept_incoming_delete(&path)
            },
        )?;
        project.vcs_changed();
        Ok(())
    })
    .await
}

/// One versioned property (`svn:ignore`, `svn:needs-lock`, or the user's own).
#[derive(Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SvnProperty {
    pub name: String,
    pub value: String,
}

/// Working copy vs `BASE` comparison of one Subversion property.
#[derive(Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SvnPropertyDiff {
    pub name: String,
    pub value: Option<String>,
    pub base_value: Option<String>,
}

#[derive(Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SvnCleanupOptions {
    #[serde(default)]
    pub remove_unversioned: bool,
    #[serde(default)]
    pub remove_ignored: bool,
    #[serde(default)]
    pub include_externals: bool,
    #[serde(default)]
    pub vacuum_pristines: bool,
}

#[derive(Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SvnUpdateOptions {
    #[serde(default)]
    pub revision: Option<String>,
    #[serde(default)]
    pub depth: Option<SvnDepth>,
    #[serde(default)]
    pub set_depth: bool,
    #[serde(default)]
    pub ignore_externals: bool,
}

#[derive(Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SvnUpdateResult {
    pub revision: Option<u32>,
    pub updated: u32,
    pub added: u32,
    pub deleted: u32,
    pub merged: u32,
    pub conflicted: u32,
    pub output: Vec<String>,
}

/// VCS › Subversion › Properties: the properties of a file or folder.
#[command(trust = trusted)]
pub async fn svn_properties(host: &Host, window: &str, path: PathBuf) -> IdeResult<Vec<SvnProperty>> {
    let project = host.project(window)?;
    blocking(move || {
        with_working_copy(&project, Some(&path), |wc| {
            Ok(wc.properties(&path)?.into_iter().map(|(name, value)| SvnProperty { name, value }).collect())
        })
    })
    .await
}

/// Sets property `name` of `path`, or deletes it when `value` is `None`.
#[command(trust = trusted)]
pub async fn svn_set_property(
    host: &Host,
    window: &str,
    path: PathBuf,
    name: String,
    value: Option<String>,
) -> IdeResult<()> {
    let project = host.project(window)?;
    blocking(move || {
        with_working_copy(&project, Some(&path), |wc| wc.set_property(&path, &name, value.as_deref()))?;
        project.vcs_changed();
        Ok(())
    })
    .await
}

/// Settings › Version Control › Subversion: the svn found on `PATH` or in a usual
/// install folder, and the version of `executable` (that one when empty).
#[derive(Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SvnVersion {
    pub detected: Option<String>,
    pub version: Option<String>,
    pub error: Option<String>,
}

/// Settings › Subversion › Test. Auto-detection runs anywhere; a path of the user's or the
/// project's choosing runs only in a trusted project (as Git's Test does).
#[command(trust = always)]
pub async fn svn_version(host: &Host, window: &str, executable: String) -> IdeResult<SvnVersion> {
    if !executable.trim().is_empty() {
        host.require_trust_if_project(window)?;
    }
    blocking(move || {
        let detected = ide_svn::detected_executable().map(|p| p.display().to_string());
        let settings = ide_svn::Settings {
            executable: (!executable.trim().is_empty()).then(|| PathBuf::from(executable.trim())),
            ..ide_svn::Settings::default()
        };
        let (version, error) = match ide_svn::SvnContext::new(settings).version() {
            Ok((major, minor)) if (major, minor) < ide_svn::MIN_VERSION => (
                Some(format!("{major}.{minor}")),
                Some(format!(
                    "OpenIDEA needs Subversion {}.{} or later",
                    ide_svn::MIN_VERSION.0,
                    ide_svn::MIN_VERSION.1
                )),
            ),
            Ok((major, minor)) => (Some(format!("{major}.{minor}")), None),
            Err(e) => (None, Some(e.message)),
        };
        Ok(SvnVersion { detected, version, error })
    })
    .await
}

/// One entry returned by `svn_list_url` for the Repository Browser.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SvnRemoteEntry {
    pub name: String,
    pub kind: String,
    pub size: Option<f64>,
    pub revision: Option<u32>,
    pub author: String,
    pub time_ms: f64,
}

impl From<ide_svn::RemoteEntry> for SvnRemoteEntry {
    fn from(entry: ide_svn::RemoteEntry) -> Self {
        Self {
            name: entry.name,
            kind: entry.kind,
            size: entry.size.map(|n| n as f64),
            revision: entry.revision.and_then(|r| u32::try_from(r).ok()),
            author: entry.author,
            time_ms: entry.time_ms,
        }
    }
}

fn svn_context_for_window(host: &Host, window: &str) -> Arc<ide_svn::SvnContext> {
    let project = host.project(window).ok();
    match project.as_ref().and_then(|p| p.svn.clone()) {
        Some(ctx) => {
            if let Some(p) = &project {
                p.apply_svn_settings();
            }
            ctx
        }
        None => {
            // No project yet: the global settings, and prompts in the window that asked.
            let ctx = crate::svn::context(&(host.sink_for)(window), host.subversion == Some(true));
            ctx.set_settings(crate::svn::settings(&host.global_settings.read_effective(|s| s.vcs.svn.clone())));
            ctx
        }
    }
}

/// Get from Version Control › Subversion: `svn checkout` of `url` into `dest`, with the
/// window's project settings when it has a project, the global ones otherwise. svn's progress
/// lines go to `on_output`; `cancel_request(request)` stops it (as Git's clone).
#[command(trust = always)]
#[allow(clippy::too_many_arguments)]
pub async fn svn_checkout(
    host: &Host,
    window: &str,
    request: ide_core::RequestId,
    url: String,
    dest: PathBuf,
    on_output: crate::ops::Channel<String>,
    revision: Option<String>,
    depth: Option<SvnDepth>,
    ignore_externals: Option<bool>,
    force: Option<bool>,
) -> IdeResult<()> {
    let ctx = svn_context_for_window(host, window);
    let dest_for_work = dest.clone();
    crate::clone::run_clone_task(
        host.clone_tasks.clone(),
        host.requests.clone(),
        host.runtime.clone(),
        request,
        "Checking out",
        "subversion",
        dest,
        on_output,
        move |cancel, report| {
            WorkingCopy::checkout_with_options(
                &url,
                revision.as_deref(),
                &dest_for_work,
                depth.map(Into::into).unwrap_or_default(),
                ignore_externals.unwrap_or(false),
                force.unwrap_or(false),
                ctx,
                &cancel,
                report,
            )
            .map(|_| ())
        },
    )
    .await
}

/// The root URL of the repository a remote `url` is in: Get from VCS › Subversion checks a
/// folder out under its path from there, as IntelliJ's checkout does.
#[command(trust = outside_restricted)]
pub async fn svn_url_repository_root(
    host: &Host,
    window: &str,
    request: ide_core::RequestId,
    url: String,
) -> IdeResult<String> {
    let ctx = svn_context_for_window(host, window);
    let cancel = host.begin_request(request);
    let result = blocking(move || ide_svn::repository_root_url(&url, ctx, &cancel)).await;
    host.end_request(request);
    result
}

/// Lists direct child entries of a remote repository URL (`svn list --xml`).
#[command(trust = outside_restricted)]
pub async fn svn_list_url(
    host: &Host,
    window: &str,
    request: ide_core::RequestId,
    url: String,
    revision: Option<String>,
) -> IdeResult<Vec<SvnRemoteEntry>> {
    let ctx = svn_context_for_window(host, window);
    let cancel = host.begin_request(request);
    let result = blocking(move || {
        ide_svn::list_url(&url, revision.as_deref(), ctx, &cancel).map(|v| v.into_iter().map(Into::into).collect())
    })
    .await;
    host.end_request(request);
    result
}

/// Fetches recent commits for a remote Subversion URL (`svn log --xml`).
#[command(trust = outside_restricted)]
pub async fn svn_remote_log(
    host: &Host,
    window: &str,
    request: ide_core::RequestId,
    url: String,
    revision: Option<String>,
    limit: Option<u32>,
) -> IdeResult<Vec<ide_vcs::Commit>> {
    let ctx = svn_context_for_window(host, window);
    let cancel = host.begin_request(request);
    let count = limit.unwrap_or(100) as usize;
    let result = blocking(move || ide_svn::remote_log(&url, revision.as_deref(), count, ctx, &cancel)).await;
    host.end_request(request);
    result
}

/// Reads the text contents of a remote file URL (`svn cat`, max 4 MiB).
#[command(trust = outside_restricted)]
pub async fn svn_cat_url(
    host: &Host,
    window: &str,
    request: ide_core::RequestId,
    url: String,
    revision: Option<String>,
) -> IdeResult<String> {
    let ctx = svn_context_for_window(host, window);
    let cancel = host.begin_request(request);
    let result = blocking(move || ide_svn::cat_url(&url, revision.as_deref(), ctx, &cancel)).await;
    host.end_request(request);
    result
}

/// Exports an unversioned tree from a repository URL or working copy path into `dest`.
#[command(trust = outside_restricted)]
#[allow(clippy::too_many_arguments)]
pub async fn svn_export(
    host: &Host,
    window: &str,
    request: ide_core::RequestId,
    source: String,
    dest: PathBuf,
    revision: Option<String>,
    depth: Option<SvnDepth>,
    ignore_externals: Option<bool>,
    overwrite: Option<bool>,
    on_output: crate::ops::Channel<String>,
) -> IdeResult<()> {
    let ctx = svn_context_for_window(host, window);
    let cancel = host.begin_request(request);
    let result = blocking(move || {
        let report = |line: String| {
            let _ = on_output.send(line);
        };
        ide_svn::export_url(
            &source,
            &dest,
            revision.as_deref(),
            depth.map(Into::into).unwrap_or_default(),
            ignore_externals.unwrap_or(false),
            overwrite.unwrap_or(false),
            ctx,
            &cancel,
            &report,
        )
    })
    .await;
    host.end_request(request);
    result
}

/// Creates a directory at a remote repository URL (`svn mkdir --parents`).
#[command(trust = trusted)]
pub async fn svn_remote_mkdir(
    host: &Host,
    window: &str,
    request: ide_core::RequestId,
    url: String,
    message: String,
) -> IdeResult<Option<u32>> {
    host.require_trust(window)?;
    let ctx = svn_context_for_window(host, window);
    let cancel = host.begin_request(request);
    let result = blocking(move || {
        ide_svn::remote_mkdir(&url, &message, ctx, &cancel).map(|r| r.and_then(|n| u32::try_from(n).ok()))
    })
    .await;
    host.end_request(request);
    result
}

/// Copies a remote repository URL to another URL (`svn copy --parents`).
#[command(trust = trusted)]
pub async fn svn_remote_copy(
    host: &Host,
    window: &str,
    request: ide_core::RequestId,
    source_url: String,
    dest_url: String,
    revision: Option<String>,
    message: String,
) -> IdeResult<Option<u32>> {
    host.require_trust(window)?;
    let ctx = svn_context_for_window(host, window);
    let cancel = host.begin_request(request);
    let result = blocking(move || {
        ide_svn::remote_copy(&source_url, &dest_url, revision.as_deref(), &message, ctx, &cancel)
            .map(|r| r.and_then(|n| u32::try_from(n).ok()))
    })
    .await;
    host.end_request(request);
    result
}

/// Deletes a remote repository URL (`svn delete`).
#[command(trust = trusted)]
pub async fn svn_remote_delete(
    host: &Host,
    window: &str,
    request: ide_core::RequestId,
    url: String,
    message: String,
) -> IdeResult<Option<u32>> {
    host.require_trust(window)?;
    let ctx = svn_context_for_window(host, window);
    let cancel = host.begin_request(request);
    let result = blocking(move || {
        ide_svn::remote_delete(&url, &message, ctx, &cancel).map(|r| r.and_then(|n| u32::try_from(n).ok()))
    })
    .await;
    host.end_request(request);
    result
}

/// VCS › Subversion › Merge From…: candidate branch URLs preserving any subtree subpath.
#[command(trust = trusted)]
pub async fn svn_merge_sources(host: &Host, window: &str, repo: Option<PathBuf>) -> IdeResult<Vec<SvnMergeSource>> {
    let project = host.project(window)?;
    blocking(move || {
        with_working_copy(&project, repo.as_deref(), |wc| {
            let mut out = Vec::new();
            for branch in wc.branches()? {
                if branch.remote {
                    continue;
                }
                if let Ok(url) = wc.line_url(&branch.name) {
                    out.push(SvnMergeSource { name: branch.name, url, current: branch.current });
                }
            }
            Ok(out)
        })
    })
    .await
}

/// VCS › Subversion › Merge From… (Select Revisions): unmerged revisions on `source_url`.
#[command(trust = trusted)]
pub async fn svn_eligible_revisions(
    host: &Host,
    window: &str,
    repo: Option<PathBuf>,
    source_url: String,
    limit: Option<u32>,
    before_revision: Option<u64>,
    request: ide_core::RequestId,
) -> IdeResult<SvnEligibleRevisionsPage> {
    let project = host.project(window)?;
    let cancel = host.begin_request(request);
    let page_limit = usize::try_from(limit.unwrap_or(200)).unwrap_or(200);
    let result = blocking(move || {
        with_working_copy(&project, repo.as_deref(), |wc| {
            let page = wc.eligible_revisions(&source_url, page_limit, before_revision, &cancel)?;
            Ok(SvnEligibleRevisionsPage {
                items: page
                    .items
                    .into_iter()
                    .map(|r| SvnEligibleRevision {
                        revision: r.revision,
                        author: r.author,
                        time_ms: r.time_ms,
                        message: r.message,
                    })
                    .collect(),
                has_more: page.has_more,
                total: page.total,
            })
        })
    })
    .await;
    host.end_request(request);
    result
}

/// Incoming remote change returned by `svn_incoming`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SvnIncomingChange {
    pub path: String,
    pub rel_path: String,
    pub item: String,
    pub props: String,
    pub revision: Option<u32>,
    pub author: String,
    pub time_ms: f64,
    pub has_local_change: bool,
    pub locked_by: Option<String>,
}

impl From<ide_svn::IncomingChange> for SvnIncomingChange {
    fn from(c: ide_svn::IncomingChange) -> Self {
        Self {
            path: c.path,
            rel_path: c.rel_path,
            item: c.item,
            props: c.props,
            revision: c.revision.and_then(|r| u32::try_from(r).ok()),
            author: c.author,
            time_ms: c.time_ms,
            has_local_change: c.has_local_change,
            locked_by: c.locked_by,
        }
    }
}

/// Working copy metadata returned by `svn_working_copy_info`.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SvnWorkingCopyInfo {
    pub root: String,
    pub url: String,
    pub repository_root: String,
    pub uuid: String,
    pub revision: Option<u32>,
    pub last_changed_rev: Option<u32>,
    pub last_changed_author: String,
    pub last_changed_time_ms: f64,
    pub depth: String,
    pub format: Option<String>,
    pub is_switched: bool,
    /// `root` is the root of its working copy (IntelliJ's "Working copy root").
    pub is_wc_root: bool,
    /// A working copy of its own inside another one: an `svn:externals` definition.
    pub is_external: bool,
    /// Why the working copy could not be read; the other fields are then empty.
    pub error: Option<String>,
    /// The formats the configured svn can convert it to (Format › Change), oldest first.
    pub formats: Vec<String>,
}

impl From<ide_svn::WorkingCopyInfo> for SvnWorkingCopyInfo {
    fn from(w: ide_svn::WorkingCopyInfo) -> Self {
        Self {
            root: w.root,
            url: w.url,
            repository_root: w.repository_root,
            uuid: w.uuid,
            revision: w.revision.and_then(|r| u32::try_from(r).ok()),
            last_changed_rev: w.last_changed_rev.and_then(|r| u32::try_from(r).ok()),
            last_changed_author: w.last_changed_author,
            last_changed_time_ms: w.last_changed_time_ms,
            depth: w.depth,
            format: w.format,
            is_wc_root: w.is_wc_root,
            is_switched: w.is_switched,
            ..Self::default()
        }
    }
}

/// One discovered branch or tag folder returned inside `SvnBranchLayout`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SvnBranchEntry {
    pub name: String,
    pub url: String,
    pub kind: String,
    pub revision: Option<u32>,
    pub time_ms: f64,
}

/// Repository trunk and branch/tag layout returned by `svn_branch_layout`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SvnBranchLayout {
    pub current_url: String,
    pub repository_root: String,
    pub trunk_url: Option<String>,
    pub branch_locations: Vec<String>,
    pub branches: Vec<SvnBranchEntry>,
}

/// One entry returned by `svn_compare_with_url`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SvnBranchCompareEntry {
    pub path: String,
    pub item: String,
    pub props: String,
    pub kind: String,
}

/// Lists incoming remote updates for a Subversion working copy (`svn status -u --xml`).
#[command(trust = trusted)]
pub async fn svn_incoming(
    host: &Host,
    window: &str,
    request: ide_core::RequestId,
    repo: Option<PathBuf>,
) -> IdeResult<Vec<SvnIncomingChange>> {
    let project = host.project(window)?;
    project.require_trust()?;
    let cancel = host.begin_request(request);
    let result = blocking(move || {
        with_working_copy(&project, repo.as_deref(), |wc| {
            Ok(wc.incoming(&cancel)?.into_iter().map(Into::into).collect())
        })
    })
    .await;
    host.end_request(request);
    result
}

/// A revision committed after a working copy's BASE: a row of the Incoming tab.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SvnIncomingRevision {
    /// The working copy it is incoming to.
    pub root: String,
    pub revision: u32,
    pub author: String,
    pub time_ms: f64,
    pub message: String,
    pub paths: Vec<SvnIncomingPath>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SvnIncomingPath {
    /// `A`, `D`, `M` or `R`.
    pub action: String,
    /// Repository path: `/trunk/a.txt`.
    pub path: String,
    /// The file in the working copy, for a path under the working copy's URL.
    pub local: Option<String>,
    pub kind: String,
    /// The repository path it was copied from (`svn copy`, or the new half of a move).
    #[serde(default)]
    pub copy_from: Option<String>,
    #[serde(default)]
    pub copy_from_revision: Option<u32>,
}

/// The Incoming tab's revisions of every Subversion working copy, and the working copies that
/// could not be read.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SvnIncomingRevisions {
    pub revisions: Vec<SvnIncomingRevision>,
    pub errors: Vec<SvnWorkingCopyError>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SvnWorkingCopyError {
    pub root: String,
    pub message: String,
}

fn incoming_revision(root: &str, r: ide_svn::IncomingRevision) -> SvnIncomingRevision {
    SvnIncomingRevision {
        root: root.to_owned(),
        revision: u32::try_from(r.revision).unwrap_or(u32::MAX),
        author: r.author,
        time_ms: r.time_ms,
        message: r.message,
        paths: r
            .paths
            .into_iter()
            .map(|p| SvnIncomingPath {
                action: p.action,
                path: p.path,
                local: p.local.map(|l| l.display().to_string()),
                kind: p.kind,
                copy_from_revision: p.copy_from.as_ref().map(|(_, r)| u32::try_from(*r).unwrap_or(u32::MAX)),
                copy_from: p.copy_from.map(|(path, _)| path),
            })
            .collect(),
    }
}

/// Update Info › Group by Changelist: the revisions `from` to `to` of the working copy at `repo`,
/// newest first, with their files.
#[command(trust = trusted)]
pub async fn svn_revisions_between(
    host: &Host,
    window: &str,
    request: ide_core::RequestId,
    repo: PathBuf,
    from: u32,
    to: u32,
) -> IdeResult<Vec<SvnIncomingRevision>> {
    let project = host.project(window)?;
    project.require_trust()?;
    let cancel = host.begin_project_request(window, request);
    let result = blocking(move || {
        with_working_copy(&project, Some(&repo), |wc| {
            let root = wc.root().display().to_string();
            let found = wc.revisions_between(u64::from(from), u64::from(to), &cancel)?;
            Ok(found.into_iter().map(|r| incoming_revision(&root, r)).collect())
        })
    })
    .await;
    host.end_request(request);
    result
}

/// Merge From…: the files of `revisions` of `source_url`, newest first, each also given as its
/// place in the working copy at `repo` (what merging them changes there).
#[command(trust = trusted)]
pub async fn svn_source_revisions(
    host: &Host,
    window: &str,
    request: ide_core::RequestId,
    repo: Option<PathBuf>,
    source_url: String,
    revisions: Vec<u32>,
) -> IdeResult<Vec<SvnIncomingRevision>> {
    let project = host.project(window)?;
    project.require_trust()?;
    let cancel = host.begin_project_request(window, request);
    let result = blocking(move || {
        with_working_copy(&project, repo.as_deref(), |wc| {
            let root = wc.root().display().to_string();
            let revisions: Vec<u64> = revisions.into_iter().map(u64::from).collect();
            let found = wc.source_revisions(&source_url, &revisions, &cancel)?;
            Ok(found.into_iter().map(|r| incoming_revision(&root, r)).collect())
        })
    })
    .await;
    host.end_request(request);
    result
}

/// Incoming: for each Subversion working copy, the revisions the server has that it does not, as
/// IntelliJ's Incoming tab lists them. The working copies are read side by side, so one whose
/// server does not answer does not hold up the others. `quiet` (the tab reading by itself, not a
/// Refresh) asks for no login: a working copy that needs one shows the error instead.
#[command(trust = trusted)]
pub async fn svn_incoming_revisions(
    host: &Host,
    window: &str,
    request: ide_core::RequestId,
    quiet: bool,
) -> IdeResult<SvnIncomingRevisions> {
    let project = host.project(window)?;
    project.require_trust()?;
    let cancel = host.begin_project_request(window, request);
    let result = blocking(move || {
        let backends = project.backends();
        let read = |wc: &WorkingCopy| {
            if quiet { ide_svn::quietly(|| wc.incoming_revisions(&cancel)) } else { wc.incoming_revisions(&cancel) }
        };
        let results: Vec<(String, IdeResult<Vec<ide_svn::IncomingRevision>>)> = std::thread::scope(|scope| {
            let running: Vec<_> = backends
                .iter()
                .filter_map(|backend| as_svn(backend.as_ref()))
                .map(|wc| (wc.root().display().to_string(), scope.spawn(|| read(wc))))
                .collect();
            running
                .into_iter()
                .map(|(root, handle)| {
                    let result = handle.join().unwrap_or_else(|_| Err(ide_core::IdeError::internal("svn read failed")));
                    (root, result)
                })
                .collect()
        });
        let mut out = SvnIncomingRevisions::default();
        for (root, result) in results {
            match result {
                Ok(found) => out.revisions.extend(found.into_iter().map(|r| incoming_revision(&root, r))),
                Err(e) if cancel.is_cancelled() => return Err(e),
                Err(e) => out.errors.push(SvnWorkingCopyError { root, message: e.message }),
            }
        }
        out.revisions.sort_by(|a, b| b.time_ms.total_cmp(&a.time_ms).then(b.revision.cmp(&a.revision)));
        Ok(out)
    })
    .await;
    host.end_request(request);
    result
}

/// Reads metadata for one Subversion working copy (`repo = Some`) or all Subversion working copies in the project,
/// with their switched folders; `request` stops the scan for those.
#[command(trust = trusted)]
pub async fn svn_working_copy_info(
    host: &Host,
    window: &str,
    request: ide_core::RequestId,
    repo: Option<PathBuf>,
) -> IdeResult<Vec<SvnWorkingCopyInfo>> {
    let project = host.project(window)?;
    project.require_trust()?;
    let cancel = host.begin_project_request(window, request);
    let result = blocking(move || {
        if let Some(path) = repo.as_deref() {
            return with_working_copy(&project, Some(path), |wc| {
                Ok(vec![SvnWorkingCopyInfo {
                    formats: wc.supported_formats(),
                    ..wc.working_copy_info_for(path)?.into()
                }])
            });
        }
        let mut infos: Vec<SvnWorkingCopyInfo> = Vec::new();
        for backend in project.backends() {
            if let Some(wc) = as_svn(backend.as_ref()) {
                // One working copy that cannot be read shows its error; the others still show.
                match wc.working_copy_infos(&cancel) {
                    Err(e) if cancel.is_cancelled() => return Err(e),
                    Ok(found) => {
                        let formats = wc.supported_formats();
                        infos.extend(
                            found.into_iter().map(|w| SvnWorkingCopyInfo { formats: formats.clone(), ..w.into() }),
                        );
                    }
                    Err(e) => infos.push(SvnWorkingCopyInfo {
                        root: wc.root().display().to_string(),
                        error: Some(e.message),
                        ..SvnWorkingCopyInfo::default()
                    }),
                }
            }
        }
        infos.sort_by(|a, b| a.root.cmp(&b.root));
        infos.dedup_by(|a, b| a.root == b.root);
        mark_externals(&mut infos);
        Ok(infos)
    })
    .await;
    host.end_request(request);
    result
}

/// A working copy root inside another listed working copy is an external of it: svn checks
/// `svn:externals` definitions out as working copies of their own, which the IDE finds as roots.
fn mark_externals(infos: &mut [SvnWorkingCopyInfo]) {
    let roots: Vec<PathBuf> = infos.iter().filter(|i| i.is_wc_root).map(|i| PathBuf::from(&i.root)).collect();
    for info in infos.iter_mut().filter(|i| i.is_wc_root) {
        let path = PathBuf::from(&info.root);
        info.is_external = roots.iter().any(|outer| outer != &path && path.starts_with(outer));
    }
}

/// Lists configured or standard-layout branches and tags for a Subversion working copy.
#[command(trust = trusted)]
pub async fn svn_branch_layout(
    host: &Host,
    window: &str,
    request: ide_core::RequestId,
    repo: Option<PathBuf>,
) -> IdeResult<SvnBranchLayout> {
    let project = host.project(window)?;
    project.require_trust()?;
    let cancel = host.begin_request(request);
    let result = blocking(move || {
        project.apply_svn_settings();
        with_working_copy(&project, repo.as_deref(), |wc| {
            let layout = wc.branch_layout(None, &cancel)?;
            Ok(SvnBranchLayout {
                current_url: layout.current_url,
                repository_root: layout.repository_root,
                trunk_url: layout.trunk_url,
                branch_locations: layout.branch_locations,
                branches: layout
                    .branches
                    .into_iter()
                    .map(|b| SvnBranchEntry {
                        name: b.name,
                        url: b.url,
                        kind: b.kind,
                        revision: b.revision.and_then(|n| u32::try_from(n).ok()),
                        time_ms: b.time_ms,
                    })
                    .collect(),
            })
        })
    })
    .await;
    host.end_request(request);
    result
}

/// VCS › Subversion › Merge From…: runs `svn merge` with streaming output.
#[command(trust = trusted)]
pub async fn svn_merge(
    host: &Host,
    window: &str,
    repo: Option<PathBuf>,
    request: ide_core::RequestId,
    options: SvnMergeOptions,
    on_output: crate::ops::Channel<String>,
) -> IdeResult<SvnMergeResult> {
    let project = host.project(window)?;
    let cancel = host.begin_request(request);
    let dry_run = options.dry_run;
    let result = blocking(move || {
        let report = |line: String| {
            let _ = on_output.send(line);
        };
        let opts = ide_svn::MergeOptions {
            source_url: options.source_url,
            revisions: options.revisions,
            reintegrate: options.reintegrate,
            dry_run: options.dry_run,
            record_only: options.record_only,
            ignore_ancestry: options.ignore_ancestry,
            force: options.force,
            ignore_whitespace: options.ignore_whitespace,
            depth: options.depth.map(Into::into),
        };
        let res = with_working_copy(&project, repo.as_deref(), |wc| wc.merge_with_options(&opts, &cancel, &report))?;
        if !dry_run {
            project.vcs_changed();
        }
        Ok(res.into())
    })
    .await;
    host.end_request(request);
    result
}

/// Summarizes differences between the selected working-copy item (or the whole working copy) and `target_url`.
#[command(trust = trusted)]
pub async fn svn_compare_with_url(
    host: &Host,
    window: &str,
    request: ide_core::RequestId,
    repo: Option<PathBuf>,
    target_url: String,
    path: Option<PathBuf>,
) -> IdeResult<Vec<SvnBranchCompareEntry>> {
    let project = host.project(window)?;
    project.require_trust()?;
    let cancel = host.begin_request(request);
    let result = blocking(move || {
        let lookup = path.as_deref().or(repo.as_deref());
        with_working_copy(&project, lookup, |wc| {
            Ok(wc
                .compare_with_url(&target_url, path.as_deref(), &cancel)?
                .into_iter()
                .map(|e| SvnBranchCompareEntry { path: e.path, item: e.item, props: e.props, kind: e.kind })
                .collect())
        })
    })
    .await;
    host.end_request(request);
    result
}

/// Subversion Log › Reverse Merge Revision (`svn merge -c -REV`).
#[command(trust = trusted)]
pub async fn svn_revert_revision(
    host: &Host,
    window: &str,
    repo: Option<PathBuf>,
    request: ide_core::RequestId,
    revision: u64,
    on_output: crate::ops::Channel<String>,
) -> IdeResult<SvnMergeResult> {
    let project = host.project(window)?;
    let cancel = host.begin_request(request);
    let result = blocking(move || {
        let report = |line: String| {
            let _ = on_output.send(line);
        };
        let res = with_working_copy(&project, repo.as_deref(), |wc| wc.revert_revision(revision, &cancel, &report))?;
        project.vcs_changed();
        Ok(res.into())
    })
    .await;
    host.end_request(request);
    result
}

/// Switches a Subversion working copy (or subtree target when `repo` points inside a checkout)
/// to an arbitrary repository URL with optional revision/depth.
#[command(trust = trusted)]
#[allow(clippy::too_many_arguments)]
pub async fn svn_switch_url(
    host: &Host,
    window: &str,
    request: ide_core::RequestId,
    repo: Option<PathBuf>,
    url: String,
    revision: Option<String>,
    depth: Option<SvnDepth>,
    ignore_ancestry: Option<bool>,
) -> IdeResult<Option<u32>> {
    let project = host.project(window)?;
    project.require_trust()?;
    let cancel = host.begin_request(request);
    let result = blocking(move || {
        let rev = with_working_copy(&project, repo.as_deref(), |wc| {
            wc.switch_path_with_options(
                repo.as_deref(),
                &url,
                revision.as_deref(),
                depth.map(Into::into),
                ignore_ancestry.unwrap_or(false),
                &cancel,
            )
        })?;
        project.vcs_changed();
        Ok(rev.and_then(|r| u32::try_from(r).ok()))
    })
    .await;
    host.end_request(request);
    result
}

/// Adds `pattern` to the `svn:ignore` property of `path`'s parent directory.
#[command(trust = trusted)]
pub async fn svn_ignore_pattern(host: &Host, window: &str, path: PathBuf, pattern: String) -> IdeResult<()> {
    let project = host.project(window)?;
    blocking(move || {
        let dir = path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .ok_or_else(|| IdeError::invalid("cannot ignore a working copy root"))?
            .to_path_buf();
        with_working_copy(&project, Some(&dir), |wc| wc.ignore(&dir, &pattern))?;
        project.vcs_changed();
        Ok(())
    })
    .await
}

/// Working copy vs `BASE` Subversion properties of `path`.
#[command(trust = trusted)]
pub async fn svn_properties_diff(host: &Host, window: &str, path: PathBuf) -> IdeResult<Vec<SvnPropertyDiff>> {
    let project = host.project(window)?;
    blocking(move || {
        with_working_copy(&project, Some(&path), |wc| {
            Ok(wc
                .properties_diff(&path)?
                .into_iter()
                .map(|p| SvnPropertyDiff { name: p.name, value: p.value, base_value: p.base_value })
                .collect())
        })
    })
    .await
}

/// Sets or deletes property `name` of `path`, optionally recursively (`-R`).
#[command(trust = trusted)]
pub async fn svn_set_property_options(
    host: &Host,
    window: &str,
    path: PathBuf,
    name: String,
    value: Option<String>,
    recursive: bool,
) -> IdeResult<()> {
    let project = host.project(window)?;
    blocking(move || {
        with_working_copy(&project, Some(&path), |wc| {
            wc.set_property_recursive(&path, &name, value.as_deref(), recursive)
        })?;
        project.vcs_changed();
        Ok(())
    })
    .await
}

/// VCS › Subversion › Cleanup with unversioned/ignored removal, externals, and pristine vacuuming.
#[command(trust = trusted)]
pub async fn svn_cleanup_options(
    host: &Host,
    window: &str,
    repo: Option<PathBuf>,
    options: SvnCleanupOptions,
) -> IdeResult<()> {
    let project = host.project(window)?;
    blocking(move || {
        let opts = ide_svn::CleanupOptions {
            remove_unversioned: options.remove_unversioned,
            remove_ignored: options.remove_ignored,
            include_externals: options.include_externals,
            vacuum_pristines: options.vacuum_pristines,
            target: None,
        };
        with_working_copy(&project, repo.as_deref(), |wc| wc.cleanup_with_options(&opts, &CancellationToken::new()))?;
        project.vcs_changed();
        Ok(())
    })
    .await
}

/// VCS › Subversion › Update Directory… with explicit revision, depth, set-depth, and ignore-externals.
#[command(trust = trusted)]
pub async fn svn_update_options(
    host: &Host,
    window: &str,
    repo: Option<PathBuf>,
    request: ide_core::RequestId,
    paths: Vec<PathBuf>,
    options: SvnUpdateOptions,
    on_output: crate::ops::Channel<String>,
) -> IdeResult<SvnUpdateResult> {
    let project = host.project(window)?;
    let cancel = host.begin_project_request(window, request);
    let result = blocking(move || {
        let report = |line: String| {
            let _ = on_output.send(line);
        };
        let opts = ide_svn::UpdateOptions {
            revision: options.revision,
            depth: options.depth.map(Into::into),
            set_depth: options.set_depth,
            ignore_externals: options.ignore_externals,
        };
        let target_hint = repo.as_deref().or_else(|| paths.first().map(PathBuf::as_path));
        let res =
            with_working_copy(&project, target_hint, |wc| wc.update_with_options(&paths, &opts, &cancel, &report))?;
        project.refresh_backends();
        project.vcs_changed();
        Ok(SvnUpdateResult {
            revision: res.revision.and_then(|r| u32::try_from(r).ok()),
            updated: res.updated,
            added: res.added,
            deleted: res.deleted,
            merged: res.merged,
            conflicted: res.conflicted,
            output: res.output,
        })
    })
    .await;
    host.end_request(request);
    result
}

/// Repository URL of `path` inside a Subversion working copy.
#[command(trust = trusted)]
pub async fn svn_item_url(host: &Host, window: &str, path: PathBuf) -> IdeResult<String> {
    let project = host.project(window)?;
    blocking(move || with_working_copy(&project, Some(&path), |wc| wc.url_of(&path))).await
}

ide_command::domain!(
    svn:
    svn_accept_incoming_delete,
    svn_branch_layout,
    svn_cat_url,
    svn_checkout,
    svn_cleanup,
    svn_cleanup_options,
    svn_compare_with_url,
    svn_eligible_revisions,
    svn_export,
    svn_incoming,
    svn_incoming_revisions,
    svn_revisions_between,
    svn_source_revisions,
    svn_list_url,
    svn_ignore_pattern,
    svn_item_url,
    svn_lock,
    svn_merge,
    svn_merge_sources,
    svn_properties,
    svn_properties_diff,
    svn_relocate,
    svn_remote_copy,
    svn_remote_delete,
    svn_remote_log,
    svn_remote_mkdir,
    svn_repository_file_at,
    svn_repository_info,
    svn_revert_revision,
    svn_set_property,
    svn_set_property_options,
    svn_switch_url,
    svn_unlock,
    svn_upgrade,
    svn_url_repository_root,
    svn_update_options,
    svn_version,
    svn_working_copy_info,
);
