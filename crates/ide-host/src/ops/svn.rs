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

/// Get from Version Control › Subversion: `svn checkout` of `url` into `dest`, with the
/// window's project settings when it has a project, the global ones otherwise. svn's progress
/// lines go to `on_output`; `cancel_request(request)` stops it (as Git's clone).
#[command(trust = always)]
pub async fn svn_checkout(
    host: &Host,
    window: &str,
    request: ide_core::RequestId,
    url: String,
    dest: PathBuf,
    on_output: crate::ops::Channel<String>,
) -> IdeResult<()> {
    let project = host.project(window).ok();
    let ctx = match project.as_ref().and_then(|p| p.svn.clone()) {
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
    };
    let cancel = host.begin_request(request);
    let result = blocking(move || {
        let report = |line: String| {
            let _ = on_output.send(line);
        };
        WorkingCopy::checkout_reporting(&url, None, &dest, ide_svn::Depth::Infinity, ctx, &cancel, &report).map(|_| ())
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
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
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
            is_switched: w.is_switched,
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

/// Reads metadata for one Subversion working copy (`repo = Some`) or all Subversion working copies in the project.
#[command(trust = trusted)]
pub async fn svn_working_copy_info(
    host: &Host,
    window: &str,
    repo: Option<PathBuf>,
) -> IdeResult<Vec<SvnWorkingCopyInfo>> {
    let project = host.project(window)?;
    project.require_trust()?;
    blocking(move || {
        if let Some(path) = repo.as_deref() {
            return with_working_copy(&project, Some(path), |wc| Ok(vec![wc.working_copy_info()?.into()]));
        }
        let mut infos = Vec::new();
        for backend in project.backends() {
            if let Some(wc) = as_svn(backend.as_ref()) {
                infos.push(wc.working_copy_info()?.into());
            }
        }
        infos.sort_by(|a: &SvnWorkingCopyInfo, b: &SvnWorkingCopyInfo| a.root.cmp(&b.root));
        Ok(infos)
    })
    .await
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
        let configs = project.settings.read_effective(|s| s.vcs.svn.branch_configurations.clone());
        with_working_copy(&project, repo.as_deref(), |wc| {
            let r = wc.repository();
            let norm_repo_root = r.root_url.trim_end_matches('/');
            let norm_url = r.url.trim_end_matches('/');
            let norm_wc_root = wc.root().to_string_lossy().replace('\\', "/");
            let norm_wc_root = norm_wc_root.trim_end_matches('/');
            let found = configs.iter().find_map(|(k, cfg)| {
                let key = k.trim().trim_end_matches('/');
                (key == norm_repo_root || key == norm_url || key == norm_wc_root).then_some(cfg)
            });
            let layout = match found {
                Some(cfg) => wc.branch_layout(Some((&cfg.trunk_url, &cfg.branch_locations)), &cancel)?,
                None => wc.branch_layout(None, &cancel)?,
            };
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

/// Summarizes differences between a Subversion working copy branch URL and `target_url`.
#[command(trust = trusted)]
pub async fn svn_compare_with_url(
    host: &Host,
    window: &str,
    request: ide_core::RequestId,
    repo: Option<PathBuf>,
    target_url: String,
) -> IdeResult<Vec<SvnBranchCompareEntry>> {
    let project = host.project(window)?;
    project.require_trust()?;
    let cancel = host.begin_request(request);
    let result = blocking(move || {
        with_working_copy(&project, repo.as_deref(), |wc| {
            Ok(wc
                .compare_with_url(&target_url, &cancel)?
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

/// Switches a Subversion working copy to an arbitrary repository URL with optional revision/depth.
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
            wc.switch_with_options(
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

ide_command::domain!(
    svn:
    svn_accept_incoming_delete,
    svn_branch_layout,
    svn_checkout,
    svn_cleanup,
    svn_compare_with_url,
    svn_eligible_revisions,
    svn_incoming,
    svn_lock,
    svn_merge,
    svn_merge_sources,
    svn_properties,
    svn_relocate,
    svn_repository_file_at,
    svn_repository_info,
    svn_revert_revision,
    svn_set_property,
    svn_switch_url,
    svn_unlock,
    svn_version,
    svn_working_copy_info,
);
