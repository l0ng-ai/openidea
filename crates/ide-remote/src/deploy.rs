//! Upload, download, delete and synchronise project files with a deployment
//! server through a shared filesystem interface.

use crate::local_writes::LocalWrites;
use crate::mapping::{Excludes, Mappings, posix};
use crate::versions::{Versions, digest, snapshot};
use ide_core::event::DeploymentConflict;
use ide_core::{CancellationToken, IdeError, IdeResult};
use ide_ssh::RemoteFs;
use ide_ssh::sftp::mtime_of;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};

/// Remote folders listed (or files checked) at the same time.
pub(crate) const LIST_CONCURRENCY: usize = 16;

/// Mapping eligibility uses a common synthetic server root: mapping and exclusion
/// paths are both relative to that root, so checking never opens a connection.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DeploymentCoverage {
    pub server: String,
    pub paths: Vec<String>,
    pub skipped: Vec<TransferError>,
}

pub fn coverage(settings: &ide_core::settings::Settings, root: &Path, paths: &[PathBuf]) -> Vec<DeploymentCoverage> {
    settings
        .deployment
        .servers
        .iter()
        .map(|server| {
            let map = Mappings::new(server, root, "/");
            let exclude = Excludes::new(&settings.deployment, server, "/").with_project(root);
            let mut result = DeploymentCoverage { server: server.id.clone(), paths: Vec::new(), skipped: Vec::new() };
            for path in paths {
                let name = ide_core::ipc_path::to_ipc(path);
                match mapped_path(&map, &exclude, path) {
                    Ok(_) => result.paths.push(name),
                    Err(message) => result.skipped.push(TransferError { path: name, message: message.into() }),
                }
            }
            result
        })
        .collect()
}

/// Whether `.openidea/deployignore` covers `local`: by its path in the project, as in a `.gitignore`
/// at the project root, and for a mapped folder outside the project by its path in that folder.
fn ignored(map: &Mappings, exclude: &Excludes, local: &Path, is_dir: bool) -> bool {
    exclude.has_rules()
        && local
            .strip_prefix(map.project_root())
            .ok()
            .or_else(|| local.strip_prefix(map.local_root(local)?).ok())
            .is_some_and(|rel| exclude.ignored(rel, is_dir))
}

fn mapped_path(map: &Mappings, exclude: &Excludes, local: &Path) -> Result<String, &'static str> {
    let remote = map.remote(local).ok_or("Not covered by this server's mappings")?;
    if exclude.local(local.strip_prefix(map.project_root()).unwrap_or(local))
        || exclude.remote(&remote)
        || ignored(map, exclude, local, exclude.has_rules() && local.is_dir())
    {
        return Err("Excluded from deployment");
    }
    Ok(remote)
}

/// Modification times closer than this count as equal (FAT, rounding by servers).
const MTIME_SLACK: u32 = 2;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TransferReport {
    pub files: u32,
    /// Files left alone: excluded, or outside every mapping.
    pub skipped: u32,
    pub errors: Vec<TransferError>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub conflicts: Vec<DeploymentConflict>,
    /// The files an upload sent, project-relative.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub uploaded: Vec<String>,
    /// The files it left alone because the server has them with the same size and time.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unchanged: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TransferError {
    pub path: String,
    pub message: String,
}

impl TransferReport {
    pub(crate) fn fail(&mut self, path: impl Into<String>, e: IdeError) {
        self.errors.push(TransferError { path: path.into(), message: e.message });
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct FileStamp {
    pub size: u64,
    pub mtime: Option<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum SyncStatus {
    LocalOnly,
    RemoteOnly,
    LocalNewer,
    RemoteNewer,
    /// Same time, different size.
    Different,
    Same,
}

/// One file of Sync with Deployed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SyncEntry {
    /// Project-relative, `/`-separated.
    pub path: String,
    pub remote_path: String,
    pub local: Option<FileStamp>,
    pub remote: Option<FileStamp>,
    pub status: SyncStatus,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum SyncAction {
    Upload,
    Download,
    DeleteRemote,
    DeleteLocal,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SyncStep {
    /// Project-relative, `/`-separated.
    pub path: String,
    pub action: SyncAction,
}

pub fn status(local: Option<FileStamp>, remote: Option<FileStamp>) -> SyncStatus {
    match (local, remote) {
        (Some(_), None) => SyncStatus::LocalOnly,
        (None, Some(_)) | (None, None) => SyncStatus::RemoteOnly,
        (Some(l), Some(r)) => match (l.mtime, r.mtime) {
            (Some(lt), Some(rt)) if lt > rt + MTIME_SLACK => SyncStatus::LocalNewer,
            (Some(lt), Some(rt)) if rt > lt + MTIME_SLACK => SyncStatus::RemoteNewer,
            _ if l.size != r.size => SyncStatus::Different,
            _ => SyncStatus::Same,
        },
    }
}

/// Times of remote files, listed once per folder.
#[derive(Default)]
struct FolderTimes(HashMap<String, HashMap<String, u32>>);

impl FolderTimes {
    async fn of(&mut self, fs: &RemoteFs, path: &str) -> Option<u32> {
        let (dir, _) = path.rsplit_once('/')?;
        if !self.0.contains_key(dir) {
            let entries = fs.list(if dir.is_empty() { "/" } else { dir }).await.unwrap_or_default();
            self.0.insert(dir.into(), entries.into_iter().filter_map(|e| Some((e.path, e.mtime?))).collect());
        }
        self.0[dir].get(path).copied()
    }
}

/// Operations on one server through its filesystem.
pub struct Deployment<'a> {
    pub fs: &'a RemoteFs,
    pub map: &'a Mappings,
    pub exclude: &'a Excludes,
    pub preserve_time: bool,
    /// Uploads leave files alone that the server has with the same size and time.
    pub skip_unchanged: bool,
    /// Told of the local files a download writes.
    pub writes: Option<&'a LocalWrites>,
    pub versions: Option<Versions<'a>>,
    pub cancel: CancellationToken,
}

impl Deployment<'_> {
    fn rel(&self, local: &Path) -> String {
        posix(local.strip_prefix(self.map.project_root()).unwrap_or(local))
    }

    fn protected(&self, remote: &str, is_dir: bool) -> bool {
        self.exclude.remote(remote)
            || (self.exclude.has_rules()
                && self.map.local(remote).is_none_or(|local| ignored(self.map, self.exclude, &local, is_dir)))
    }

    // The filesystem remove operation is recursive. Never hand it a subtree
    // containing a protected entry, even if the parent itself is included.
    async fn protected_tree(&self, remote: &str, is_dir: bool) -> IdeResult<bool> {
        if !self.exclude.has_rules() || !is_dir {
            return Ok(false);
        }
        if self.protected(remote, true) {
            return Ok(true);
        }
        let mut pending = vec![remote.to_owned()];
        while let Some(dir) = pending.pop() {
            if self.cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            for e in self.fs.list(&dir).await? {
                if self.protected(&e.path, e.is_dir) {
                    return Ok(true);
                }
                if e.is_dir && !e.is_symlink {
                    pending.push(e.path);
                }
            }
        }
        Ok(false)
    }

    fn excluded_local(&self, local: &Path) -> bool {
        self.exclude.local(local.strip_prefix(self.map.project_root()).unwrap_or(local))
    }

    /// Fails when writing or deleting `local` would go through a symbolic link that
    /// leaves its mapped folder.
    async fn confined(&self, local: &Path) -> IdeResult<()> {
        let Some(root) = self.map.local_root(local) else {
            return Err(IdeError::invalid(format!("{} is not under a mapped folder", local.display())));
        };
        // A missing mapped folder has nothing inside it to follow.
        let Ok(root) = tokio::fs::canonicalize(root).await else { return Ok(()) };
        if crate::service::stays_inside(&root, local).await {
            Ok(())
        } else {
            Err(IdeError::invalid(format!(
                "{} leads outside the mapped folder through a symbolic link",
                local.display()
            )))
        }
    }

    /// Local files under `paths` (folders recursively), excluded names left out.
    fn local_files(&self, paths: &[PathBuf], report: &mut TransferReport) -> Vec<PathBuf> {
        let mut out = Vec::new();
        for p in paths {
            if self.excluded_local(p) || ignored(self.map, self.exclude, p, p.is_dir()) {
                report.skipped += 1;
                continue;
            }
            if p.is_dir() {
                let mut walk = ignore::WalkBuilder::new(p);
                walk.standard_filters(false).follow_links(false);
                if self.exclude.has_rules() {
                    let map = self.map.clone();
                    let exclude = self.exclude.clone();
                    walk.filter_entry(move |entry| {
                        !ignored(&map, &exclude, entry.path(), entry.file_type().is_some_and(|t| t.is_dir()))
                    });
                }
                let walk = walk.build();
                for entry in walk.flatten() {
                    let path = entry.path();
                    if entry.file_type().is_some_and(|t| t.is_file()) {
                        if self.excluded_local(path) {
                            report.skipped += 1;
                        } else {
                            out.push(path.to_path_buf());
                        }
                    }
                }
            } else if p.is_file() {
                out.push(p.clone());
            }
        }
        out
    }

    /// Remote files under `dir` (recursively), excluded ones left out.
    /// Files under `dir`, by path. Lists [`LIST_CONCURRENCY`] folders at a time: one round trip
    /// per folder after another made large trees take minutes.
    async fn remote_files(&self, dir: &str, out: &mut Vec<ide_ssh::RemoteEntry>) -> IdeResult<()> {
        use futures::stream::{FuturesUnordered, StreamExt};
        let start = out.len();
        // One `find` over SSH instead of a listing per folder (thousands of round trips on a
        // big project); the same entries the walk below would keep.
        if self.protected(dir, true) && self.exclude.has_rules() {
            return Ok(());
        }
        let tree = if self.exclude.has_rules() {
            None
        } else {
            tokio::select! {
                tree = self.fs.tree(dir, self.exclude.prunable_names()) => tree,
                () = self.cancel.cancelled() => return Err(IdeError::cancelled()),
            }
        };
        if let Some(entries) = tree {
            let base = dir.trim_end_matches('/');
            out.extend(entries.into_iter().filter(|e| {
                let rel = e.path.strip_prefix(base).unwrap_or(&e.path);
                !self.exclude.remote(&e.path) && !rel.split('/').any(|name| !name.is_empty() && self.exclude.name(name))
            }));
            out[start..].sort_by(|a, b| a.path.cmp(&b.path));
            return Ok(());
        }
        let mut pending = vec![dir.to_owned()];
        let mut listing = FuturesUnordered::new();
        loop {
            while listing.len() < LIST_CONCURRENCY
                && let Some(dir) = pending.pop()
            {
                listing.push(async move { self.fs.list(&dir).await });
            }
            let Some(entries) = listing.next().await else { break };
            if self.cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            for e in entries? {
                if self.protected(&e.path, e.is_dir) {
                    continue;
                }
                if e.is_dir && !e.is_symlink {
                    pending.push(e.path);
                } else if !e.is_dir {
                    out.push(e);
                }
            }
        }
        out[start..].sort_by(|a, b| a.path.cmp(&b.path));
        Ok(())
    }

    pub async fn upload(
        &self,
        paths: &[PathBuf],
        progress: &mut (dyn FnMut(&str, usize, usize) + Send),
    ) -> TransferReport {
        let mut report = TransferReport::default();
        let files = self.local_files(paths, &mut report).into_iter().map(|p| (p.clone(), p)).collect::<Vec<_>>();
        self.upload_contents(&files, report, progress).await
    }

    /// Uploads files whose content is read from another place: `(project file, content)` pairs. The
    /// project file decides where it goes, and doesn't have to exist.
    pub async fn upload_contents(
        &self,
        files: &[(PathBuf, PathBuf)],
        mut report: TransferReport,
        progress: &mut (dyn FnMut(&str, usize, usize) + Send),
    ) -> TransferReport {
        for (i, (local, content)) in files.iter().enumerate() {
            if self.cancel.is_cancelled() {
                break;
            }
            let rel = self.rel(local);
            let Some(remote) = mapped_path(self.map, self.exclude, local).ok() else {
                report.skipped += 1;
                continue;
            };
            progress(&rel, i, files.len());
            // Content from elsewhere, such as a Git revision, has no time of its own to compare.
            let unchanged = self.skip_unchanged
                && content == local
                && tokio::select! {
                    biased;
                    () = self.cancel.cancelled() => false,
                    same = self.fs.up_to_date(content, &remote) => same,
                };
            if unchanged {
                report.unchanged.push(rel);
                continue;
            }
            let before = report.files;
            match self.upload_one(local, content, &remote, None, &mut report).await {
                Ok(()) if report.files > before => report.uploaded.push(rel),
                Ok(()) => {}
                Err(e) if Self::cancelled(&e) => break,
                Err(e) => report.fail(rel, e),
            }
        }
        report
    }

    /// Downloads the remote counterparts of `paths` (folders recursively).
    pub async fn download(
        &self,
        paths: &[PathBuf],
        progress: &mut (dyn FnMut(&str, usize, usize) + Send),
    ) -> TransferReport {
        let mut report = TransferReport::default();
        let mut jobs: Vec<(String, PathBuf, Option<u32>)> = Vec::new();
        for p in paths {
            let Some(remote) = mapped_path(self.map, self.exclude, p).ok() else {
                report.skipped += 1;
                continue;
            };
            match self.fs.stat(&remote).await {
                Ok(Some(e)) if e.is_dir => {
                    let mut files = Vec::new();
                    if let Err(e) = self.remote_files(&remote, &mut files).await {
                        report.fail(self.rel(p), e);
                    }
                    for f in files {
                        if let Some(local) = self.map.local(&f.path) {
                            jobs.push((f.path, local, f.mtime));
                        }
                    }
                }
                Ok(Some(e)) => jobs.push((remote, p.clone(), e.mtime)),
                Ok(None) => {
                    report.fail(self.rel(p), IdeError::not_found(format!("{remote} does not exist on the server")))
                }
                Err(e) => report.fail(self.rel(p), e),
            }
        }
        for (i, (remote, local, mtime)) in jobs.iter().enumerate() {
            if self.cancel.is_cancelled() {
                break;
            }
            if self.excluded_local(local) {
                report.skipped += 1;
                continue;
            }
            let rel = self.rel(local);
            progress(&rel, i, jobs.len());
            if let Err(e) = self.confined(local).await {
                report.fail(rel, e);
                continue;
            }
            match self.download_one(remote, local, *mtime).await {
                Ok(()) => report.files += 1,
                Err(e) if Self::cancelled(&e) => break,
                Err(e) => report.fail(rel, e),
            }
        }
        report
    }

    /// Deletes the remote counterparts of `paths`.
    pub async fn delete_remote(&self, paths: &[PathBuf]) -> TransferReport {
        let mut report = TransferReport::default();
        for p in paths {
            // Never a whole mapping (the project folder went away, or a mapped folder did).
            let Some(remote) = mapped_path(self.map, self.exclude, p).ok().filter(|r| !self.map.is_root(r)) else {
                report.skipped += 1;
                continue;
            };
            match self.fs.stat(&remote).await {
                Ok(None) => {}
                Ok(Some(e)) => match self.protected_tree(&remote, e.is_dir && !e.is_symlink).await {
                    Ok(true) => report.skipped += 1,
                    Err(e) => report.fail(self.rel(p), e),
                    Ok(false) => match self.fs.remove(&remote).await {
                        Ok(()) => report.files += 1,
                        Err(e) => report.fail(self.rel(p), e),
                    },
                },
                Err(e) => report.fail(self.rel(p), e),
            }
        }
        report
    }

    /// Sync with Deployed: local and remote files under `local` side by side.
    pub async fn compare(&self, local: &Path) -> IdeResult<Vec<SyncEntry>> {
        let remote_root = mapped_path(self.map, self.exclude, local)
            .map_err(|reason| IdeError::invalid(format!("{}: {reason}", local.display())))?;
        let mut by_rel: BTreeMap<String, SyncEntry> = BTreeMap::new();
        let mut ignored = TransferReport::default();
        for f in self.local_files(&[local.to_path_buf()], &mut ignored) {
            let Ok(remote_path) = mapped_path(self.map, self.exclude, &f) else { continue };
            let size = std::fs::metadata(&f).map(|m| m.len()).unwrap_or(0);
            let stamp = FileStamp { size, mtime: mtime_of(&f) };
            by_rel.insert(
                self.rel(&f),
                SyncEntry {
                    path: self.rel(&f),
                    remote_path,
                    local: Some(stamp),
                    remote: None,
                    status: SyncStatus::LocalOnly,
                },
            );
        }
        let mut remote = Vec::new();
        match self.fs.stat(&remote_root).await? {
            Some(e) if e.is_dir => self.remote_files(&remote_root, &mut remote).await?,
            Some(e) => remote.push(e),
            None => {}
        }
        for e in remote {
            let Some(l) = self.map.local(&e.path) else { continue };
            if self.excluded_local(&l) {
                continue;
            }
            let rel = self.rel(&l);
            let stamp = FileStamp { size: e.size, mtime: e.mtime };
            by_rel.entry(rel.clone()).and_modify(|x| x.remote = Some(stamp)).or_insert(SyncEntry {
                path: rel,
                remote_path: e.path,
                local: None,
                remote: Some(stamp),
                status: SyncStatus::RemoteOnly,
            });
        }
        Ok(by_rel
            .into_values()
            .map(|mut e| {
                e.status = status(e.local, e.remote);
                e
            })
            .collect())
    }

    /// Applies the chosen Sync with Deployed actions.
    pub async fn apply(
        &self,
        steps: &[SyncStep],
        progress: &mut (dyn FnMut(&str, usize, usize) + Send),
    ) -> TransferReport {
        let mut report = TransferReport::default();
        let mut times = FolderTimes::default();
        let root = self.map.project_root().to_path_buf();
        for (i, step) in steps.iter().enumerate() {
            if self.cancel.is_cancelled() {
                break;
            }
            let local = step.path.split('/').filter(|s| !s.is_empty()).fold(root.clone(), |p, s| p.join(s));
            let Some(remote) = mapped_path(self.map, self.exclude, &local).ok() else {
                report.skipped += 1;
                continue;
            };
            if self.exclude.has_rules() && matches!(step.action, SyncAction::DeleteRemote | SyncAction::Download) {
                // Sync steps describe files, never recursively remove a directory
                // that replaced a file since the comparison.
                match self.fs.stat(&remote).await {
                    Ok(Some(e)) if e.is_dir => {
                        report.skipped += 1;
                        continue;
                    }
                    Err(e) => {
                        report.fail(step.path.clone(), e);
                        continue;
                    }
                    _ => {}
                }
            }
            progress(&step.path, i, steps.len());
            let r = match step.action {
                SyncAction::Upload => match self.upload_one(&local, &local, &remote, None, &mut report).await {
                    Ok(()) => continue,
                    Err(e) => Err(e),
                },
                SyncAction::Download => match self.confined(&local).await {
                    Ok(()) => {
                        let mtime = if self.preserve_time { times.of(self.fs, &remote).await } else { None };
                        self.download_one(&remote, &local, mtime).await
                    }
                    Err(e) => Err(e),
                },
                SyncAction::DeleteRemote => self.fs.remove(&remote).await,
                SyncAction::DeleteLocal => match self.confined(&local).await {
                    Ok(()) => tokio::fs::remove_file(&local).await.map_err(IdeError::from),
                    Err(e) => Err(e),
                },
            };
            match r {
                Ok(()) => report.files += 1,
                Err(e) if Self::cancelled(&e) => break,
                Err(e) => report.fail(step.path.clone(), e),
            }
        }
        report
    }

    fn cancelled(e: &IdeError) -> bool {
        e.kind == ide_core::error::ErrorKind::Cancelled
    }

    pub(crate) async fn overwrite(&self, approval: &DeploymentConflict, content: &Path) -> IdeResult<TransferReport> {
        let remote = mapped_path(self.map, self.exclude, &approval.path).map_err(IdeError::invalid)?;
        if self.versions.is_none() || remote != approval.remote_path {
            return Err(IdeError::invalid("Deployment settings changed. Upload the file again."));
        }
        let mut report = TransferReport::default();
        self.upload_one(&approval.path, content, &remote, Some(approval), &mut report).await?;
        Ok(report)
    }

    async fn upload_one(
        &self,
        local: &Path,
        content: &Path,
        remote: &str,
        approval: Option<&DeploymentConflict>,
        report: &mut TransferReport,
    ) -> IdeResult<()> {
        let baseline = if let Some(versions) = &self.versions {
            let file = versions.lock(self.map.project_root(), remote).await;
            if matches!(self.fs, RemoteFs::Local) {
                ide_ssh::filesystem::reject_same_file(content, Path::new(remote)).await?;
            }
            let copy = snapshot(content, &self.cancel).await?;
            if let Some(version) = file.conflict(self.fs, remote, copy.hash, approval, &self.cancel).await? {
                report.skipped += 1;
                report.conflicts.push(DeploymentConflict {
                    server: versions.server.to_owned(),
                    path: local.into(),
                    remote_path: remote.to_owned(),
                    version,
                });
                return Ok(());
            }
            Some((file, copy))
        } else {
            None
        };
        let source = baseline.as_ref().map_or(content, |(_, copy)| copy.path.as_path());
        self.fs.upload_cancellable(source, remote, self.preserve_time, &self.cancel).await?;
        if let Some((file, copy)) = baseline {
            file.record(copy.hash).await?;
        }
        report.files += 1;
        Ok(())
    }

    /// `mtime`: the remote file's time, which the local file keeps when the option is on.
    async fn download_one(&self, remote: &str, local: &Path, mtime: Option<u32>) -> IdeResult<()> {
        let baseline = match &self.versions {
            Some(versions) => Some(versions.lock(self.map.project_root(), remote).await),
            None => None,
        };
        if let Some(writes) = self.writes {
            writes.begin(local);
        }
        let result = match self.fs {
            RemoteFs::Sftp(_) | RemoteFs::Custom(_) => self.fs.download_cancellable(remote, local, &self.cancel).await,
            _ => self.fs.download(remote, local).await,
        };
        if result.is_ok()
            && self.preserve_time
            && let Some(mtime) = mtime
        {
            ide_ssh::filesystem::set_mtime(local, mtime).await;
        }
        if let Some(writes) = self.writes {
            writes.finish(local);
        }
        result?;
        if let Some(file) = baseline {
            file.record(digest(local, None, &self.cancel).await?).await?;
        }
        Ok(())
    }

    /// Uploads what changed locally under `local` (new, newer or resized files): sync before a run.
    pub async fn push_changes(
        &self,
        local: &Path,
        progress: &mut (dyn FnMut(&str, usize, usize) + Send),
    ) -> IdeResult<TransferReport> {
        let steps: Vec<SyncStep> = self
            .compare(local)
            .await?
            .into_iter()
            .filter(|e| matches!(e.status, SyncStatus::LocalOnly | SyncStatus::LocalNewer | SyncStatus::Different))
            .map(|e| SyncStep { path: e.path, action: SyncAction::Upload })
            .collect();
        Ok(self.apply(&steps, progress).await)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stamp(size: u64, mtime: u32) -> Option<FileStamp> {
        Some(FileStamp { size, mtime: Some(mtime) })
    }

    #[test]
    fn compares_by_time_then_size() {
        assert_eq!(status(stamp(1, 100), None), SyncStatus::LocalOnly);
        assert_eq!(status(None, stamp(1, 100)), SyncStatus::RemoteOnly);
        assert_eq!(status(stamp(1, 200), stamp(1, 100)), SyncStatus::LocalNewer);
        assert_eq!(status(stamp(1, 100), stamp(1, 200)), SyncStatus::RemoteNewer);
        assert_eq!(status(stamp(1, 101), stamp(1, 100)), SyncStatus::Same);
        assert_eq!(status(stamp(2, 100), stamp(1, 100)), SyncStatus::Different);
    }
}
