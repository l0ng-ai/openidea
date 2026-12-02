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
        None => Err(IdeError::invalid("not in a Subversion working copy")),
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

ide_command::domain!(
    svn:
    svn_accept_incoming_delete,
    svn_checkout,
    svn_cleanup,
    svn_lock,
    svn_properties,
    svn_relocate,
    svn_repository_info,
    svn_set_property,
    svn_unlock,
    svn_version,
);
