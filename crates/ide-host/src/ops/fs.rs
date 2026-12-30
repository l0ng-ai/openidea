use super::Channel;
use crate::{Host, Project};
use ide_command::command;
use ide_core::{CancellationToken, IdeError, IdeResult, IpcBytes, IpcPath, RequestId, TextChange};
use ide_vfs::FileEntry;
use ide_workspace::DeletionUndo;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[command(trust = always)]
pub async fn fs_entry_kind(host: &Host, path: PathBuf) -> IdeResult<ide_vfs::EntryKind> {
    host.blocking(move || {
        let meta = std::fs::metadata(path).map_err(|e| match e.kind() {
            // A parent folder was replaced by a file.
            std::io::ErrorKind::NotADirectory => IdeError::invalid(e.to_string()),
            _ => e.into(),
        })?;
        Ok(if meta.is_dir() { ide_vfs::EntryKind::Dir } else { ide_vfs::EntryKind::File })
    })
    .await
}

/// The folder of the Java package `name` in the first of `roots` (folders or `<archive>!`) that has
/// it, preferring one that also has the longer package `within`.
#[command(trust = always)]
pub async fn fs_find_package_dir(
    host: &Host,
    roots: Vec<PathBuf>,
    name: String,
    within: Option<String>,
) -> IdeResult<Option<ide_core::IpcPath>> {
    host.blocking(move || Ok(ide_vfs::find_package_dir(&roots, &name, within.as_deref()).map(Into::into))).await
}

/// Rejects relative paths and any `..` parent traversal without touching the filesystem.
fn reject_parent_traversal(path: &Path) -> Option<PathBuf> {
    use std::path::Component;
    if !path.is_absolute() {
        return None;
    }
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::Prefix(p) => out.push(p.as_os_str()),
            Component::RootDir => out.push(comp.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => return None,
            Component::Normal(c) => out.push(c),
        }
    }
    Some(out)
}

/// Resolves symlinks for a path inside the window's project roots and returns its canonical path.
/// Rejects relative paths, `..` parent traversal, and paths outside those roots before touching
/// the filesystem, and rejects symlink targets that canonicalize outside those roots.
#[command(trust = always)]
pub async fn fs_canonicalize(host: &Host, window: &str, path: PathBuf) -> IdeResult<ide_core::IpcPath> {
    let project = host.project(window)?;
    host.blocking(move || {
        let Some(clean) = reject_parent_traversal(&path) else {
            return Err(IdeError::invalid(format!("{}: outside the project", path.display())));
        };
        let raw_roots: Vec<PathBuf> = std::iter::once(project.root.clone()).chain(project.content_roots()).collect();
        let canonical_roots: Vec<PathBuf> = raw_roots.iter().filter_map(|r| ide_core::canonicalize(r).ok()).collect();
        let mut allowed_lexical: Vec<PathBuf> = raw_roots.iter().filter_map(|r| reject_parent_traversal(r)).collect();
        allowed_lexical.extend(canonical_roots.iter().cloned());
        if !inside_any_root(&clean, &allowed_lexical) {
            return Err(IdeError::invalid(format!("{}: outside the project", path.display())));
        }
        let real = ide_core::canonicalize(&clean)
            .map_err(|_| IdeError::not_found(format!("{}: no such file", path.display())))?;
        if !inside_any_root(&real, &canonical_roots) {
            return Err(IdeError::invalid(format!("{}: outside the project", path.display())));
        }
        Ok(real.into())
    })
    .await
}

#[command(trust = always)]
pub async fn fs_compare_directories(
    host: &Host,
    window: &str,
    left: PathBuf,
    right: PathBuf,
    mode: ide_vfs::DirectoryCompareMode,
    request: RequestId,
    on_progress: Channel<ide_vfs::DirectoryCompareProgress>,
) -> IdeResult<Vec<ide_vfs::DirectoryCompareEntry>> {
    // LightEdit (`openidea diff dirA dirB` without a project) compares without project excludes.
    let (root, excludes) = match window_project(host, window)? {
        Some(project) => (Some(project.root.clone()), project.exclude_globs()),
        None => (None, Vec::new()),
    };
    let cancel = host.begin_request(request);
    let result = host
        .blocking(move || {
            let last = std::cell::Cell::new(std::time::Instant::now() - std::time::Duration::from_secs(1));
            ide_vfs::compare_directories(&left, &right, mode, root.as_deref(), &excludes, &cancel, |p| {
                // Bound IPC traffic even when hashing multi-gigabyte files.
                if last.get().elapsed() >= std::time::Duration::from_millis(80) || p.total == Some(p.compared) {
                    let _ = on_progress.send(p);
                    last.set(std::time::Instant::now());
                }
            })
        })
        .await;
    host.end_request(request);
    result
}

fn comparison_entry_path(path: &Path) -> IdeResult<()> {
    if path.as_os_str().is_empty() || path.components().any(|c| !matches!(c, std::path::Component::Normal(_))) {
        return Err(IdeError::invalid("expected a relative comparison entry path"));
    }
    Ok(())
}

/// The window's project, or `None` when it has none (LightEdit). Other failures are returned.
fn window_project(host: &Host, window: &str) -> IdeResult<Option<std::sync::Arc<Project>>> {
    match host.project(window) {
        Ok(project) => Ok(Some(project)),
        Err(e) if e.kind == ide_core::error::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

fn copy_entry(
    project: Option<&Project>,
    source_root: &Path,
    destination_root: &Path,
    path: &Path,
    overwrite: bool,
) -> IdeResult<()> {
    let from = source_root.join(path);
    let to = destination_root.join(path);
    ide_workspace::file_ops::validate_merge(&from, &to)?;
    let Some(project) = project else {
        return ide_vfs::copy_merge(&from, &to, overwrite, None, &[], (source_root, destination_root));
    };
    if overwrite {
        project.history.record_deletion(&to, DELETE_SNAPSHOT_LIMIT);
    }
    project.with_disk_sync(|| {
        ide_vfs::copy_merge(
            &from,
            &to,
            overwrite,
            Some(&project.root),
            &project.exclude_globs(),
            (source_root, destination_root),
        )
    })
}

/// Runs Compare Directories' synchronisation operations in order. A failed operation is
/// reported and the rest still run; cancellation stops before the next one.
#[command(trust = always)]
pub async fn fs_synchronize_directories(
    host: &Host,
    window: &str,
    left: PathBuf,
    right: PathBuf,
    operations: Vec<ide_vfs::DirectorySyncOperation>,
    request: RequestId,
    on_progress: Channel<ide_vfs::DirectorySyncProgress>,
) -> IdeResult<Vec<ide_vfs::DirectorySyncFailure>> {
    for op in &operations {
        comparison_entry_path(Path::new(&op.path))?;
    }
    if [&left, &right].iter().any(|root| ide_vfs::is_archive_comparison_root(root)) {
        return Err(IdeError::invalid("Archives are read-only and cannot be synchronized"));
    }
    // Without a project (LightEdit) copies skip Local History; deletions still go to the Trash.
    let project = window_project(host, window)?;
    let cancel = host.begin_request(request);
    let result = host
        .blocking(move || {
            use ide_vfs::DirectorySyncAction::*;
            let total = operations.len() as u32;
            let mut failures = Vec::new();
            for (done, op) in operations.into_iter().enumerate() {
                if cancel.is_cancelled() {
                    return Err(IdeError::cancelled());
                }
                let _ = on_progress.send(ide_vfs::DirectorySyncProgress {
                    done: done as u32,
                    total,
                    path: op.path.clone(),
                });
                let path = Path::new(&op.path);
                let result = match op.action {
                    CopyToLeft => copy_entry(project.as_deref(), &right, &left, path, op.overwrite),
                    CopyToRight => copy_entry(project.as_deref(), &left, &right, path, op.overwrite),
                    DeleteLeft => delete_recorded(project.as_deref(), &left.join(path), false, false).map(|_| ()),
                    DeleteRight => delete_recorded(project.as_deref(), &right.join(path), false, false).map(|_| ()),
                };
                if let Err(e) = result {
                    failures.push(ide_vfs::DirectorySyncFailure {
                        path: op.path,
                        action: op.action,
                        message: e.message,
                    });
                }
            }
            let _ = on_progress.send(ide_vfs::DirectorySyncProgress { done: total, total, path: String::new() });
            Ok(failures)
        })
        .await;
    host.end_request(request);
    result
}

/// Files of a deleted folder snapshotted in Local History.
const DELETE_SNAPSHOT_LIMIT: usize = 2000;

/// Exclusion root and repo-anchored exclude globs for `path`, shared by [`fs_read_dir`]
/// and recursive walkers so both apply the exact same exclusion rules.
fn dir_excludes_for(p: &Project, path: &Path) -> (PathBuf, Vec<String>) {
    // An attached project's folders follow its own exclusions.
    let root = p.root_of(path);
    let globs = p.exclude_globs_in(&root);
    // `read_dir` matches relative to the enclosing repository: re-anchor
    // root patterns (`/build`) when the project is a repo subfolder. The
    // watcher already found the project folder's repository; on a network
    // share each `.git` probe up the tree is a round trip.
    let repo = if root == p.root && p.watcher.root() == p.root {
        p.watcher.repo_root().map(Path::to_path_buf)
    } else {
        root.ancestors().find(|d| d.join(".git").exists()).map(Path::to_path_buf)
    };
    let excludes =
        match repo.as_deref().and_then(|r| root.strip_prefix(r).ok()).filter(|rel| !rel.as_os_str().is_empty()) {
            Some(rel) => {
                let rel = rel.to_string_lossy().replace('\\', "/");
                globs.into_iter().map(|g| if g.starts_with('/') { format!("/{rel}{g}") } else { g }).collect()
            }
            None => globs,
        };
    (root, excludes)
}

/// Precompiled ignore/exclude filter sharing [`fs_read_dir`]'s exact rules so recursive
/// directory walks evaluate `.gitignore`/`.ignore`, `files.exclude`, `files.ignoredNames`,
/// and `projectStructure.excluded` identically without recompiling matchers per folder.
pub(crate) struct DirFilter {
    exclude_base: PathBuf,
    excludes: ide_vfs::ExcludeMatcher,
    gitignore: Arc<ide_vfs::GitignoreStack>,
}

impl DirFilter {
    pub(crate) fn for_dir(p: &Project, dir: &Path) -> Self {
        let (root, excludes) = dir_excludes_for(p, dir);
        let (gitignore, exclude_base) = if root != p.root {
            let rules = Arc::new(ide_vfs::GitignoreStack::cached(&root));
            let base = rules.repo_root().unwrap_or(&root).to_path_buf();
            (rules, base)
        } else if dir.starts_with(p.watcher.root()) {
            let rules = p.watcher.ignore_rules();
            let base = rules.repo_root().unwrap_or(p.watcher.root()).to_path_buf();
            (rules, base)
        } else {
            let rules = Arc::new(ide_vfs::GitignoreStack::cached(dir));
            let base = rules.repo_root().unwrap_or(dir).to_path_buf();
            (rules, base)
        };
        Self { exclude_base, excludes: ide_vfs::ExcludeMatcher::new(&excludes), gitignore }
    }

    /// True when [`fs_read_dir`] would mark `path` as `ignored` or `excluded`.
    pub(crate) fn is_ignored_or_excluded(&self, path: &Path, is_dir: bool) -> bool {
        self.is_excluded(path) || self.gitignore.is_ignored(path, is_dir)
    }

    pub(crate) fn is_excluded(&self, path: &Path) -> bool {
        self.excludes.is_excluded(path.strip_prefix(&self.exclude_base).unwrap_or(path))
    }
}

#[command(trust = always)]
pub async fn fs_read_dir(host: &Host, window: &str, path: PathBuf) -> IdeResult<Vec<FileEntry>> {
    // Runs on the blocking pool: on a network share (`\\wsl.localhost`) every stat is slow.
    let project = host.project(window);
    host.blocking(move || read_project_dir(project.ok().as_deref(), &path)).await
}

fn read_project_dir(project: Option<&Project>, path: &Path) -> IdeResult<Vec<FileEntry>> {
    let Some(p) = project else { return ide_vfs::read_dir(path, &[]) };
    let (root, excludes) = dir_excludes_for(p, path);
    if root != p.root {
        // An external member is outside the primary watcher but still has its own exclusion root.
        return ide_vfs::read_dir_in(path, &root, &excludes);
    }
    p.watcher.read_dir(path, &excludes)
}

/// The files below `root` with one of `extensions` (no dot, any case), nearest folders first, as a
/// walk with [`fs_read_dir`] finds them but in one request: over a remote connection each folder
/// is a round trip. Skips excluded folders, folders named in `skip` and those starting with a dot;
/// git-ignored files are included.
#[command(trust = always)]
pub async fn fs_find_by_extension(
    host: &Host,
    window: &str,
    root: PathBuf,
    extensions: Vec<String>,
    skip: Vec<String>,
    request: RequestId,
) -> IdeResult<Vec<IpcPath>> {
    let project = host.project(window);
    let cancel = host.begin_request(request);
    let result = host
        .blocking(move || {
            let project = project.ok();
            let mut found = Vec::new();
            let mut queue = std::collections::VecDeque::from([root]);
            while let Some(dir) = queue.pop_front() {
                if cancel.is_cancelled() {
                    return Err(IdeError::cancelled());
                }
                for entry in read_project_dir(project.as_deref(), &dir)? {
                    if entry.kind == ide_vfs::EntryKind::Dir {
                        if !entry.excluded && !entry.name.starts_with('.') && !skip.contains(&entry.name) {
                            queue.push_back(entry.path.into());
                        }
                    } else if let Some((_, extension)) = entry.name.rsplit_once('.')
                        && extensions.iter().any(|e| e.eq_ignore_ascii_case(extension))
                    {
                        found.push(entry.path);
                    }
                }
            }
            Ok(found)
        })
        .await;
    host.end_request(request);
    result
}

/// Reload from Disk: what changed at or below `paths` without the file watcher hearing of it
/// (events the OS dropped) is reported as the watcher would, so the index and the language
/// servers catch up, as IDEA's Synchronize refreshes its VFS for every listener.
#[command(trust = always)]
pub async fn fs_refresh(host: &Host, window: &str, paths: Vec<PathBuf>) -> IdeResult<()> {
    let project = host.project(window)?;
    host.blocking(move || {
        let changes = project.index.disk_changes(&paths);
        if !changes.is_empty() {
            tracing::info!(
                created = changes.created.len(),
                modified = changes.modified.len(),
                removed = changes.removed.len(),
                "reload from disk found changes the file watcher missed"
            );
            project.report_disk_changes(&changes);
        }
        Ok(())
    })
    .await
}

pub(super) fn notify_vcs_of_created_file(project: &Project, path: &Path) {
    let paths = &[path.to_path_buf()];
    let result = project.with_backend_of(path, |backend| match super::svn::as_svn(backend) {
        // New SVN paths go through the same frontend confirmation as Git's.
        Some(wc) => wc.restore_recreated_files(paths),
        None => backend.files_added(paths),
    });
    if let Err(e) = result {
        tracing::debug!("vcs files_added for {}: {e}", path.display());
    }
}

/// Creates an empty file; inside a project, honours the EditorConfig
/// `charset` (writes the BOM for `utf-8-bom` / UTF-16).
#[command(trust = always)]
pub async fn fs_create_file(host: &Host, window: &str, path: PathBuf) -> IdeResult<()> {
    let project = host.project(window).ok();
    host.blocking(move || {
        ide_workspace::file_ops::validate_create(&path)?;
        if let Some(p) = project {
            let defaults = p.documents.file_defaults();
            if defaults.editorconfig {
                ide_workspace::editorconfig::create_file(p.documents.editorconfig(), &path)?;
            } else {
                ide_vfs::create_file(&path)?;
            }
            // No EditorConfig charset: File Encodings › "Create UTF-8 files with BOM".
            let empty = std::fs::metadata(&path).map(|m| m.len() == 0).unwrap_or(false);
            let bom = defaults.new_file_bytes();
            if empty && !bom.is_empty() {
                std::fs::write(&path, bom)?;
            }
            p.agents.review_ide_created(&path);
            notify_vcs_of_created_file(&p, &path);
            Ok(())
        } else {
            ide_vfs::create_file(&path)
        }
    })
    .await
}

#[command(trust = always)]
pub async fn fs_create_file_bytes(host: &Host, window: &str, path: PathBuf, data: IpcBytes) -> IdeResult<()> {
    let project = host.project(window).ok();
    host.blocking(move || {
        ide_workspace::file_ops::validate_create(&path)?;
        ide_vfs::create_file_bytes(&path, &data)?;
        if let Some(p) = project {
            p.agents.review_ide_created(&path);
            notify_vcs_of_created_file(&p, &path);
        }
        Ok(())
    })
    .await
}

/// Writes a file whose replacement the user already confirmed (a save dialog). An existing one is
/// replaced in one step, so it is still there when the write fails.
#[command(trust = always)]
pub async fn fs_replace_file_bytes(host: &Host, window: &str, path: PathBuf, data: IpcBytes) -> IdeResult<()> {
    let project = host.project(window).ok();
    host.blocking(move || {
        let new = path.symlink_metadata().is_err();
        if new {
            ide_workspace::file_ops::validate_create(&path)?;
            ide_vfs::create_file_bytes(&path, &data)?;
        } else {
            // Refuses what the project's rules don't let go, such as a Unity asset's `.meta`.
            ide_workspace::file_ops::deletion_paths(&path)?;
            if let Some(p) = &project
                && path.is_file()
            {
                p.history.record_deletion(&path, DELETE_SNAPSHOT_LIMIT);
            }
            ide_vfs::replace_file_bytes(&path, &data)?;
        }
        if let Some(p) = project {
            if new {
                notify_vcs_of_created_file(&p, &path);
            }
            p.documents.on_disk_changed(&[path]);
        }
        Ok(())
    })
    .await
}

#[command(trust = always)]
pub async fn fs_create_dir(path: PathBuf) -> IdeResult<()> {
    super::blocking(move || {
        ide_workspace::file_ops::validate_create(&path)?;
        ide_vfs::create_dir(&path)
    })
    .await
}

/// The scratch files' folder of this host (`<data dir>/scratches`), created. A remote window
/// keeps its scratches on the server, where its file commands run.
#[command(trust = always)]
pub async fn fs_scratches_dir(host: &Host) -> IdeResult<ide_core::IpcPath> {
    let dir = host.data_dir.join("scratches");
    host.blocking(move || {
        std::fs::create_dir_all(&dir)?;
        Ok(dir.into())
    })
    .await
}

/// Toggle Read-only Attribute: sets the writable bit (and the open document's
/// state). Returns whether the file is read-only now.
/// Off the main thread: opening a file for edit can ask a server (`svn lock`, `p4 edit`) and
/// wait for a login.
#[command(trust = always)]
pub async fn fs_set_writable(host: &Host, window: &str, path: PathBuf, writable: bool) -> IdeResult<bool> {
    let project = host.project(window).ok();
    host.blocking(move || match project {
        Some(p) => {
            // A checkout backend keeps files read-only until opened for edit (`p4 edit`), so
            // its server learns about the change to come. `backend_of` is empty unless trusted.
            if writable && let Some(backend) = p.backend_of(&path) {
                match backend.open_for_edit(std::slice::from_ref(&path)) {
                    Ok(true) => p.vcs_changed(),
                    Ok(false) => {}
                    // A Perforce server that cannot answer (unreachable, login expired) does not
                    // keep the file read-only: it becomes writable as without version control,
                    // and Reconcile Offline Work finds the change. A failed `svn lock` (someone
                    // else holds it) still keeps the file read-only.
                    Err(e) if backend.kind() == ide_vcs::VcsKind::Perforce => {
                        tracing::warn!("opening {} for edit: {e}", path.display())
                    }
                    Err(e) => return Err(e),
                }
            }
            p.documents.set_writable(&path, writable)
        }
        None => ide_vfs::set_writable(&path, writable).map(|()| !writable),
    })
    .await
}

/// Moves an item to the Trash; `permanently` skips it. Without a Trash the item stays and the error
/// carries `ErrorData::TrashUnavailable`. Moving to the trash can take a while (large trees): kept
/// off the main thread.
#[command(trust = always)]
pub async fn fs_delete(host: &Host, window: &str, path: PathBuf, permanently: Option<bool>) -> IdeResult<()> {
    delete_with_history(host, window, path, false, permanently == Some(true)).await.map(|_| ())
}

/// Deletes in selection order. Each attempted path returns null on success or its own error.
/// Cancellation leaves the unattempted suffix out of the reply.
#[command(trust = always)]
pub async fn fs_delete_many(
    host: &Host,
    window: &str,
    paths: Vec<PathBuf>,
    permanently: bool,
    request: RequestId,
) -> IdeResult<Vec<Option<IdeError>>> {
    let project = host.project(window).ok();
    let cancel = host.begin_request(request);
    let result = host
        .blocking(move || {
            let roots = project.as_ref().map(|p| (p.repos(), p.backends()));
            let mut by_repo = std::collections::BTreeMap::<PathBuf, Vec<PathBuf>>::new();
            let mut results = Vec::with_capacity(paths.len());
            for path in paths {
                if cancel.is_cancelled() {
                    break;
                }
                let deleted = match delete_item(project.as_deref(), &path, false, permanently) {
                    Ok((_, deleted)) => deleted,
                    Err(error) => {
                        results.push(Some(error));
                        continue;
                    }
                };
                results.push(None);
                let Some((repos, backends)) = &roots else { continue };
                if let Some(backend) = crate::project::backend_for(backends, repos, &path) {
                    // Subversion schedules the deletion in the frontend confirmation (`vcs_stage`),
                    // like its additions; only the other systems record it here.
                    if super::svn::as_svn(backend.as_ref()).is_none() {
                        let _ = backend.files_deleted(&deleted);
                    }
                } else if let Some(repo) = repos.for_path(&path) {
                    by_repo.entry(repo.root().to_owned()).or_default().extend(deleted);
                }
            }
            // Even after cancellation, remove completed additions from the index. One Git diff per root.
            if let Some(project) = project {
                for (root, deleted) in by_repo {
                    let _ = project.with_repo_at(Some(&root), |repo| ide_vcs::Backend::files_deleted(repo, &deleted));
                }
            }
            Ok(results)
        })
        .await;
    host.end_request(request);
    result
}

/// Moves an item to the Trash (`permanently`: deletes it) and returns the snapshot for Project
/// View Undo.
#[command(trust = always)]
pub async fn fs_delete_with_undo(
    host: &Host,
    window: &str,
    path: PathBuf,
    permanently: Option<bool>,
) -> IdeResult<DeletionUndo> {
    delete_with_history(host, window, path, true, permanently == Some(true)).await
}

/// Whether this host, where the window's file commands run, has a Trash for [`fs_delete`].
#[command(trust = always)]
pub fn fs_has_trash() -> bool {
    ide_vfs::has_trash()
}

async fn delete_with_history(
    host: &Host,
    window: &str,
    path: PathBuf,
    undoable: bool,
    permanently: bool,
) -> IdeResult<DeletionUndo> {
    let project = if undoable { Some(host.project(window)?) } else { host.project(window).ok() };
    host.blocking(move || delete_recorded(project.as_deref(), &path, undoable, permanently)).await
}

fn delete_recorded(
    project: Option<&Project>,
    path: &Path,
    undoable: bool,
    permanently: bool,
) -> IdeResult<DeletionUndo> {
    let (undo, paths) = delete_item(project, path, undoable, permanently)?;
    if let Some(p) = project {
        let result = p.with_backend_of(path, |backend| match super::svn::as_svn(backend) {
            // New SVN paths and deletions go through the same frontend confirmation as Git's;
            // scheduling the deletion here made Cancel keep it scheduled.
            Some(_) => Ok(()),
            None => backend.files_deleted(&paths),
        });
        if let Err(e) = result {
            tracing::debug!("vcs files_deleted for {}: {e}", path.display());
        }
    }
    Ok(undo)
}

fn delete_item(
    project: Option<&Project>,
    path: &Path,
    undoable: bool,
    permanently: bool,
) -> IdeResult<(DeletionUndo, Vec<PathBuf>)> {
    let paths = ide_workspace::file_ops::deletion_paths(path)?;
    let mut undo = DeletionUndo::default();
    if let Some(p) = project {
        if undoable {
            undo = p.history.capture_deletion_undo(&paths, DELETE_SNAPSHOT_LIMIT);
        } else {
            for pth in &paths {
                p.history.record_deletion(pth, DELETE_SNAPSHOT_LIMIT);
            }
        }
    }
    if permanently {
        ide_workspace::file_ops::delete_permanently(path)?;
    } else {
        ide_workspace::file_ops::delete(path)?;
    }
    Ok((undo, paths))
}

#[command(trust = always)]
pub async fn fs_undo_delete(host: &Host, window: &str, undo: DeletionUndo) -> IdeResult<Vec<ide_core::IpcPath>> {
    let project = host.project(window)?;
    host.blocking(move || {
        let wanted = undo.paths();
        let skipped = project.history.restore_deletion_undo(undo);
        // The Delete scheduled the files for deletion in a working copy (`files_deleted`): Undo
        // takes that back, keeping the restored content. Git records deletions at commit time
        // (a file it dropped from the index because it was only added comes back unversioned).
        // One call per working copy: its first folder takes the tree below with it anyway.
        let mut by_backend: Vec<(std::sync::Arc<dyn ide_vcs::Backend>, Vec<PathBuf>)> = Vec::new();
        for path in wanted.iter().filter(|p| !skipped.iter().any(|s| s.0 == **p)) {
            let Some(backend) = project.backend_of(path).filter(|b| b.kind() != ide_vcs::VcsKind::Git) else {
                continue;
            };
            match by_backend.iter_mut().find(|(b, _)| b.root() == backend.root()) {
                Some((_, paths)) => paths.push(path.clone()),
                None => by_backend.push((backend, vec![path.clone()])),
            }
        }
        for (backend, paths) in by_backend {
            // The files are back either way; still scheduled for deletion, they would go at commit.
            // Only the rows the Delete made deleted: an added or moved file it left as it was
            // keeps its schedule (unstaging it would make it unversioned).
            let deleted = backend.status_paths(&paths).map(|rows| {
                rows.into_iter()
                    .filter(|f| f.unstaged == Some(ide_vcs::ChangeKind::Deleted) && f.path.0.exists())
                    .map(|f| f.path.0)
                    .collect::<Vec<_>>()
            });
            if let Err(e) =
                deleted.and_then(|deleted| if deleted.is_empty() { Ok(()) } else { backend.unstage(&deleted) })
            {
                tracing::warn!("undo of delete in {}: {e}", backend.root().display());
                project.sink.emit(ide_core::IdeEvent::Notify {
                    level: ide_core::event::NotifyLevel::Warning,
                    title: "The restored files are still scheduled for deletion".into(),
                    body: Some(e.message),
                });
            }
        }
        Ok(skipped)
    })
    .await
}

#[command(trust = always)]
pub async fn fs_copy(host: &Host, window: &str, from: PathBuf, to: PathBuf) -> IdeResult<()> {
    let project = host.project(window).ok();
    host.blocking(move || {
        ide_workspace::file_ops::copy(&from, &to)?;
        if let Some(p) = project {
            p.agents.review_ide_created(&to);
            notify_vcs_of_created_file(&p, &to);
        }
        Ok(())
    })
    .await
}

/// How far a copy is: `path` is the item being copied, below the folder it is copied from.
#[derive(Clone, Debug, Serialize, Type)]
pub struct CopyProgress {
    pub done: u32,
    pub total: u32,
    pub path: String,
}

/// Copies files and folders in order; why each one could not be copied. Cancelling removes the one
/// being copied and leaves out the rest.
pub(super) fn copy_items(
    copies: &[ide_workspace::FileMove],
    cancel: &CancellationToken,
    on_progress: &Channel<CopyProgress>,
) -> Vec<Option<IdeError>> {
    let mut total = copies.len() as u32;
    for c in copies {
        // What can't be read is reported by its copy.
        total += ide_vfs::count_items(&c.from, cancel).unwrap_or(0);
    }
    let mut done = 0;
    let mut last: Option<std::time::Instant> = None;
    let mut step = |item: &Path, top: &Path| {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        if last.is_none_or(|at| at.elapsed() >= std::time::Duration::from_millis(80)) {
            let path = top.parent().and_then(|dir| item.strip_prefix(dir).ok()).unwrap_or(item);
            let path = path.to_string_lossy().into_owned();
            let _ = on_progress.send(CopyProgress { done, total: total.max(done), path });
            last = Some(std::time::Instant::now());
        }
        done += 1;
        Ok(())
    };
    let copy = |c: &ide_workspace::FileMove| {
        step(&c.from, &c.from)?;
        ide_workspace::file_ops::copy_with(&c.from, &c.to, &mut |item| step(item, &c.from))
    };
    copies.iter().map(copy).map(Result::err).collect()
}

/// Whether both paths reach the same file, however they are spelled; fails when either is missing.
#[command(trust = always)]
pub async fn fs_same_file(host: &Host, a: PathBuf, b: PathBuf) -> IdeResult<bool> {
    host.blocking(move || ide_vfs::same_file(&a, &b)).await
}

#[command(trust = always)]
pub async fn fs_rename(host: &Host, window: &str, from: PathBuf, to: PathBuf) -> IdeResult<()> {
    let project = host.project(window).ok();
    host.blocking(move || {
        let companions = super::refactor::companions(&[ide_workspace::FileMove {
            from: from.clone().into(),
            to: to.clone().into(),
        }]);
        let Some(p) = project else { return ide_workspace::file_ops::rename(&from, &to) };
        p.documents.while_moving(|| {
            ide_workspace::file_ops::rename(&from, &to)?;
            p.agents.review_move(&from, &to);
            IdeResult::Ok(())
        })?;
        super::refactor::record_moves(&p, &[(from, to)], &companions, None);
        Ok(())
    })
    .await
}

/// Reads a text file without opening it as a document (previews, quick
/// definition). Prefers the unsaved buffer when the file is open.
#[command(trust = always)]
pub async fn fs_read_text(host: &Host, window: &str, path: PathBuf) -> IdeResult<String> {
    let project = host.project(window).ok();
    host.blocking(move || match project {
        Some(p) => p.text_of(&path),
        None => Ok(ide_vfs::load_text(&path)?.text),
    })
    .await
}

/// `read` for each of `items`, on a few threads: `None` where it panicked.
fn read_each<T: Sync, R: Send>(items: &[T], read: impl Fn(&T) -> Option<R> + Sync) -> Vec<Option<R>> {
    let workers = std::thread::available_parallelism().map_or(4, |n| n.get().min(8));
    let chunk = items.len().div_ceil(workers).max(1);
    let read = &read;
    std::thread::scope(|scope| {
        let parts: Vec<_> = items
            .chunks(chunk)
            .map(|part| (part.len(), scope.spawn(move || part.iter().map(read).collect::<Vec<_>>())))
            .collect();
        parts
            .into_iter()
            .flat_map(|(len, h)| h.join().unwrap_or_else(|_| std::iter::repeat_with(|| None).take(len).collect()))
            .collect()
    })
}

/// Reads many text files in one call, as `fs_read_text` does each (usage lists show a line from
/// each of hundreds of files): `None` for one that can't be read.
#[command(trust = always)]
pub async fn fs_read_texts(host: &Host, window: &str, paths: Vec<PathBuf>) -> IdeResult<Vec<Option<String>>> {
    let project = host.project(window).ok();
    host.blocking(move || {
        Ok(read_each(&paths, |path| match &project {
            Some(p) => p.text_of(path).ok(),
            None => ide_vfs::load_text(path).ok().map(|t| t.text),
        }))
    })
    .await
}

/// A file and the text it had when last read.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct KnownText {
    pub path: PathBuf,
    pub text: String,
}

/// What [`fs_diff_texts`] says of a file.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase", tag = "kind", content = "changes")]
pub enum TextDiff {
    Changes(Vec<TextChange>),
    /// Binary, or over [`ide_vfs::LARGE_FILE_THRESHOLD`].
    NoText,
    /// Missing, or it can't be read now.
    Unread,
}

/// Changes when a file does: its modification time and size. `None` for one that is missing.
#[command(trust = always)]
pub async fn fs_stamps(host: &Host, paths: Vec<PathBuf>) -> IdeResult<Vec<Option<String>>> {
    let stamp = |path: &PathBuf| {
        let meta = std::fs::metadata(path).ok()?;
        Some(format!("{}:{}", ide_vfs::mtime_ms(&meta), meta.len()))
    };
    host.blocking(move || Ok(paths.iter().map(stamp).collect())).await
}

/// What changed in each file on disk since it had `text`, as an open document gets it when it is
/// reloaded.
#[command(trust = always)]
pub async fn fs_diff_texts(host: &Host, window: &str, files: Vec<KnownText>) -> IdeResult<Vec<TextDiff>> {
    let project = host.project(window).ok();
    host.blocking(move || {
        let diff = |file: &KnownText| {
            let meta = std::fs::metadata(&file.path).ok().filter(|meta| meta.is_file())?;
            if meta.len() > ide_vfs::LARGE_FILE_THRESHOLD {
                return Some(TextDiff::NoText);
            }
            let loaded = match &project {
                Some(p) => p.documents.load_file(&file.path),
                None => ide_vfs::load_text(&file.path),
            }
            .ok()?;
            if loaded.binary {
                return Some(TextDiff::NoText);
            }
            Some(TextDiff::Changes(ide_text::Document::new(&file.text).diff(&loaded.text).changes))
        };
        Ok(read_each(&files, diff).into_iter().map(|found| found.unwrap_or(TextDiff::Unread)).collect())
    })
    .await
}

/// Path and 0-based line numbers to read for a preview.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct FileLinesQuery {
    pub path: PathBuf,
    pub lines: Vec<u32>,
}

/// Reads only the requested lines of each file, as `fs_read_text` reads each file: `None` for a
/// file that can't be read, and `None` for a line past the end. Cancellable with `cancel_request`.
#[command(trust = always)]
pub async fn fs_read_file_lines(
    host: &Host,
    window: &str,
    request: RequestId,
    files: Vec<FileLinesQuery>,
) -> IdeResult<Vec<Option<Vec<Option<String>>>>> {
    let project = host.project(window).ok();
    let cancel = host.begin_project_read_request(window, request);
    let result = host
        .blocking(move || {
            let read = |query: &FileLinesQuery| {
                if cancel.is_cancelled() {
                    return None;
                }
                let text = match &project {
                    Some(p) => p.text_of(&query.path).ok(),
                    None => ide_vfs::load_text(&query.path).ok().map(|t| t.text),
                }?;
                Some(lines_at(&text, &query.lines))
            };
            let out = read_each(&files, read);
            if cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            Ok(out)
        })
        .await;
    host.end_request(request);
    result
}

/// Lines of `text` as `text.split(/\r\n?|\n/)` would, keeping only `wanted` (0-based).
fn lines_at(text: &str, wanted: &[u32]) -> Vec<Option<String>> {
    let mut found = vec![None; wanted.len()];
    if wanted.is_empty() {
        return found;
    }
    let mut index: std::collections::HashMap<u32, Vec<usize>> = std::collections::HashMap::new();
    for (i, line) in wanted.iter().copied().enumerate() {
        index.entry(line).or_default().push(i);
    }
    let last = *wanted.iter().max().unwrap();
    let mut line_no = 0u32;
    let mut rest = text;
    loop {
        let (head, next) = match rest.find(['\r', '\n']) {
            Some(i) => {
                let tail = &rest[i..];
                let skip = if tail.starts_with("\r\n") { 2 } else { 1 };
                (&rest[..i], Some(&tail[skip..]))
            }
            None => (rest, None),
        };
        if let Some(slots) = index.get(&line_no) {
            for &slot in slots {
                found[slot] = Some(head.to_string());
            }
        }
        match next {
            Some(tail) if line_no < last => {
                line_no += 1;
                rest = tail;
            }
            _ => break,
        }
    }
    found
}

/// The file `window` may hand to the OS's default application: `path` itself, resolved, when it is a
/// file inside the window's project (its folder or a content root). The window must be trusted and
/// open locally; a remote window's files live on its own machine and are not launched here.
pub fn system_open_target(host: &Host, window: &str, path: PathBuf) -> IdeResult<PathBuf> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    let real =
        ide_core::canonicalize(&path).map_err(|_| IdeError::not_found(format!("{}: no such file", path.display())))?;
    if !real.is_file() {
        return Err(IdeError::invalid(format!("{}: not a file", path.display())));
    }
    let roots: Vec<PathBuf> = std::iter::once(project.root.clone())
        .chain(project.content_roots())
        .filter_map(|root| ide_core::canonicalize(root).ok())
        .collect();
    if !inside_any_root(&real, &roots) {
        return Err(IdeError::invalid(format!("{}: outside the project", path.display())));
    }
    Ok(real)
}

/// Whether `path` lies inside one of `roots`, comparing whole path components (`/a/bc` is not inside `/a/b`).
pub(crate) fn inside_any_root(path: &Path, roots: &[PathBuf]) -> bool {
    roots.iter().any(|root| path.starts_with(root))
}

#[cfg(test)]
mod tests {
    use super::{
        CopyProgress, FileLinesQuery, copy_entry, copy_items, fs_canonicalize, fs_find_by_extension,
        fs_read_file_lines, fs_read_text, fs_read_texts, fs_replace_file_bytes, inside_any_root, window_project,
    };
    use crate::ops::Channel;
    use crate::{Host, HostConfig};
    use ide_core::error::ErrorKind;
    use ide_core::{CancellationToken, Pos, Range, RequestId, TextEdit};
    use std::path::{Path, PathBuf};

    #[test]
    fn system_open_is_limited_to_paths_inside_a_project_root() {
        let roots = vec![PathBuf::from("/work/app"), PathBuf::from("/work/shared")];
        assert!(inside_any_root(Path::new("/work/app/docs/spec.pdf"), &roots));
        assert!(inside_any_root(Path::new("/work/shared/a.docx"), &roots));
        assert!(inside_any_root(Path::new("/work/app"), &roots));
        assert!(!inside_any_root(Path::new("/work/app2/spec.pdf"), &roots));
        assert!(!inside_any_root(Path::new("/home/me/.ssh/id_rsa"), &roots));
        assert!(!inside_any_root(Path::new("/work/spec.pdf"), &[]));
    }

    #[tokio::test]
    async fn finds_files_by_extension_nearest_folders_first_and_skips_folders() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("app");
        for file in ["src/deep/B.csproj", "src/A.CSPROJ", "App.sln", "bin/C.csproj", ".hidden/D.csproj", "src/a.cs"] {
            let path = root.join(file);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, "").unwrap();
        }
        let host = Host::new(HostConfig::for_test(tmp.path()));
        let extensions = vec!["csproj".to_owned(), "sln".to_owned()];
        let found = fs_find_by_extension(&host, "main", root.clone(), extensions, vec!["bin".to_owned()], RequestId(1));
        let found: Vec<PathBuf> = found.await.unwrap().into_iter().map(Into::into).collect();
        assert_eq!(found, ["App.sln", "src/A.CSPROJ", "src/deep/B.csproj"].map(|f| root.join(f)));
    }

    #[tokio::test]
    async fn an_entry_below_a_file_is_reported_as_absent() {
        let tmp = tempfile::tempdir().unwrap();
        let host = Host::new(HostConfig::for_test(tmp.path()));
        let file = tmp.path().join("config");
        std::fs::write(&file, "").unwrap();
        let below = super::fs_entry_kind(&host, file.join("values")).await.unwrap_err();
        // Windows says `NotFound`.
        assert!(matches!(below.kind, ErrorKind::InvalidInput | ErrorKind::NotFound));
    }

    #[tokio::test]
    async fn directory_sync_works_without_a_project_only_when_there_is_none() {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let (root, left, right) = (base.join("project"), base.join("left"), base.join("right"));
        for dir in [&root, &left, &right] {
            std::fs::create_dir_all(dir).unwrap();
        }
        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        host.open_project("main", &root).unwrap();
        assert!(window_project(&host, "main").unwrap().is_some());
        // A LightEdit window has no project: comparison and synchronisation run without one.
        assert!(window_project(&host, "light-edit").unwrap().is_none());

        std::fs::write(left.join("a.txt"), "new").unwrap();
        std::fs::write(right.join("a.txt"), "old").unwrap();
        copy_entry(None, &left, &right, Path::new("a.txt"), true).unwrap();
        assert_eq!(std::fs::read_to_string(right.join("a.txt")).unwrap(), "new");
        // Without overwrite an existing destination is refused, with or without a project.
        std::fs::write(right.join("a.txt"), "kept").unwrap();
        assert!(copy_entry(None, &left, &right, Path::new("a.txt"), false).is_err());
        assert_eq!(std::fs::read_to_string(right.join("a.txt")).unwrap(), "kept");
    }

    #[tokio::test]
    async fn fs_replace_file_bytes_creates_and_replaces() {
        let tmp = tempfile::tempdir().unwrap();
        let host = Host::new(HostConfig::for_test(tmp.path()));
        let replace =
            |path: &Path, data: &[u8]| fs_replace_file_bytes(&host, "main", path.to_path_buf(), data.to_vec().into());
        let file = tmp.path().join("new/plot.png");
        replace(&file, b"\x89PNG\xff").await.unwrap();
        assert_eq!(std::fs::read(&file).unwrap(), b"\x89PNG\xff");
        replace(&file, b"second").await.unwrap();
        assert_eq!(std::fs::read(&file).unwrap(), b"second");

        // The `.meta` of a Unity asset is refused.
        std::fs::create_dir_all(tmp.path().join("Assets")).unwrap();
        std::fs::create_dir_all(tmp.path().join("ProjectSettings")).unwrap();
        std::fs::write(tmp.path().join("ProjectSettings/ProjectVersion.txt"), "").unwrap();
        for name in ["logo.png", "logo.png.meta"] {
            std::fs::write(tmp.path().join("Assets").join(name), name).unwrap();
        }
        assert!(replace(&tmp.path().join("Assets/logo.png.meta"), b"x").await.is_err());
        assert_eq!(std::fs::read(tmp.path().join("Assets/logo.png.meta")).unwrap(), b"logo.png.meta");

        // A folder is refused and kept.
        assert!(replace(&tmp.path().join("new"), b"x").await.is_err());
        assert_eq!(std::fs::read(&file).unwrap(), b"second");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn fs_replace_file_bytes_keeps_modes_and_links() {
        use std::os::unix::fs::{PermissionsExt, symlink};
        let tmp = tempfile::tempdir().unwrap();
        let host = Host::new(HostConfig::for_test(tmp.path()));
        let at = |name: &str| tmp.path().join(name);
        let replace = |path: PathBuf| fs_replace_file_bytes(&host, "main", path, b"new".to_vec().into());
        let mode = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;

        // A new file gets the default mode, not the temporary file's.
        std::fs::write(at("default"), "").unwrap();
        replace(at("created")).await.unwrap();
        assert_eq!(mode(&at("created")), mode(&at("default")));

        // An existing one keeps its own.
        std::fs::write(at("read-only"), "old").unwrap();
        std::fs::set_permissions(at("read-only"), std::fs::Permissions::from_mode(0o444)).unwrap();
        replace(at("read-only")).await.unwrap();
        assert_eq!(std::fs::read(at("read-only")).unwrap(), b"new");
        assert_eq!(mode(&at("read-only")), 0o444);

        // A link is replaced; the file it points to is not touched.
        std::fs::write(at("target"), "old").unwrap();
        std::fs::create_dir(at("folder")).unwrap();
        std::fs::write(at("folder/kept"), "old").unwrap();
        for (link, target) in [("link", "target"), ("dangling", "gone"), ("folder-link", "folder")] {
            symlink(at(target), at(link)).unwrap();
            replace(at(link)).await.unwrap();
            assert!(!at(link).is_symlink());
            assert_eq!(std::fs::read(at(link)).unwrap(), b"new");
        }
        assert_eq!(std::fs::read(at("target")).unwrap(), b"old");
        assert_eq!(std::fs::read(at("folder/kept")).unwrap(), b"old");
        assert!(!at("gone").exists());
    }

    /// Longer than a name with a temporary file's suffix may be.
    #[tokio::test]
    async fn fs_replace_file_bytes_takes_long_names_and_read_only_files() {
        let tmp = tempfile::tempdir().unwrap();
        let host = Host::new(HostConfig::for_test(tmp.path()));
        let dir = tmp.path().join("out");
        let file = dir.join(format!("{}.txt", "n".repeat(240)));
        fs_replace_file_bytes(&host, "main", file.clone(), b"old".to_vec().into()).await.unwrap();
        ide_vfs::set_writable(&file, false).unwrap();
        fs_replace_file_bytes(&host, "main", file.clone(), b"new".to_vec().into()).await.unwrap();
        assert_eq!(std::fs::read(&file).unwrap(), b"new");
        assert!(std::fs::metadata(&file).unwrap().permissions().readonly());
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
    }

    #[tokio::test]
    async fn fs_canonicalize_enforces_window_project_roots() {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let root = base.join("project");
        let outside = base.join("outside");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&outside).unwrap();

        let inside = root.join("guide.mdx");
        std::fs::write(&inside, "# Guide").unwrap();
        let secret = outside.join("secret.ts");
        std::fs::write(&secret, "export const secret = 1;").unwrap();

        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        host.open_project("main", &root).unwrap();

        // Valid path inside the window's project root succeeds with its canonical path.
        let resolved = fs_canonicalize(&host, "main", inside.clone()).await.unwrap();
        assert_eq!(resolved.0, ide_core::canonicalize(&inside).unwrap());

        // Path outside the project (existing or nonexistent) is rejected with InvalidInput before touching disk.
        let outside_existing = fs_canonicalize(&host, "main", secret.clone()).await.unwrap_err();
        assert_eq!(outside_existing.kind, ErrorKind::InvalidInput);
        let outside_missing = fs_canonicalize(&host, "main", outside.join("does-not-exist.ts")).await.unwrap_err();
        assert_eq!(outside_missing.kind, ErrorKind::InvalidInput);

        // Parent traversal (`..`) is rejected even when lexically inside the project root.
        let traversal = fs_canonicalize(&host, "main", root.join("../outside/secret.ts")).await.unwrap_err();
        assert_eq!(traversal.kind, ErrorKind::InvalidInput);
        let in_root_parent = fs_canonicalize(&host, "main", root.join("sub/../guide.mdx")).await.unwrap_err();
        assert_eq!(in_root_parent.kind, ErrorKind::InvalidInput);

        // Symlink inside the project pointing outside (directly or via `..`) is rejected.
        #[cfg(unix)]
        {
            let link = root.join("link.ts");
            std::os::unix::fs::symlink(&secret, &link).unwrap();
            let escaped = fs_canonicalize(&host, "main", link).await.unwrap_err();
            assert_eq!(escaped.kind, ErrorKind::InvalidInput);

            let dir_link = root.join("dir-link");
            std::os::unix::fs::symlink(&outside, &dir_link).unwrap();
            let symlink_parent =
                fs_canonicalize(&host, "main", dir_link.join("../outside/secret.ts")).await.unwrap_err();
            assert_eq!(symlink_parent.kind, ErrorKind::InvalidInput);
        }

        // Unknown window with no open project is rejected.
        assert!(fs_canonicalize(&host, "other", inside).await.is_err());
    }

    #[tokio::test]
    async fn fs_read_file_lines_returns_requested_lines_only() {
        let tmp = tempfile::tempdir().unwrap();
        let base = dunce::canonicalize(tmp.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir_all(&root).unwrap();

        let crlf = root.join("crlf.txt");
        std::fs::write(&crlf, "alpha\r\nbeta\r\ngamma\r\n").unwrap();
        let open = root.join("open.txt");
        std::fs::write(&open, "disk\nkeep\n").unwrap();
        let missing = root.join("missing.txt");

        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        let project = host.open_project("main", &root).unwrap();

        let info = crate::ops::doc::doc_open(&host, "main", open.clone()).await.unwrap();
        project
            .documents
            .apply_edits(
                info.id,
                &[TextEdit { range: Range::new(Pos::new(0, 0), Pos::new(0, 4)), new_text: "unsaved".into() }],
            )
            .unwrap();

        let got = fs_read_file_lines(
            &host,
            "main",
            ide_core::RequestId(1),
            vec![
                FileLinesQuery { path: crlf.clone(), lines: vec![1, 3] },
                FileLinesQuery { path: open, lines: vec![0] },
                FileLinesQuery { path: missing, lines: vec![0] },
                FileLinesQuery { path: crlf, lines: vec![9] },
            ],
        )
        .await
        .unwrap();

        assert_eq!(got[0], Some(vec![Some("beta".into()), Some("".into())]));
        assert_eq!(got[1], Some(vec![Some("unsaved".into())]));
        assert_eq!(got[2], None);
        assert_eq!(got[3], Some(vec![None]));
    }

    #[test]
    fn a_folder_copy_reports_progress_and_a_cancelled_one_leaves_nothing() {
        let tmp = tempfile::tempdir().unwrap();
        let at = |path: &str| tmp.path().join(path);
        std::fs::create_dir_all(at("from/sub")).unwrap();
        for i in 0..20 {
            std::fs::write(at(&format!("from/sub/{i}.txt")), "x").unwrap();
        }
        std::fs::write(at("one.txt"), "1").unwrap();
        let copy = |from: &str, to: &str| ide_workspace::FileMove { from: at(from).into(), to: at(to).into() };

        let seen = std::sync::Arc::new(parking_lot::Mutex::new(Vec::new()));
        let sink = seen.clone();
        let channel = Channel::new(move |p: CopyProgress| sink.lock().push(p));
        let copies = [copy("from", "to"), copy("one.txt", "two.txt")];
        let failed = copy_items(&copies, &CancellationToken::new(), &channel);
        assert!(failed.iter().all(Option::is_none), "{failed:?}");
        assert_eq!(std::fs::read_dir(at("to/sub")).unwrap().count(), 20);
        assert!(at("two.txt").exists());
        let first = seen.lock()[0].clone();
        assert_eq!((first.done, first.total, first.path.as_str()), (0, 23, "from"));

        // Cancelled inside the folder: what was copied of it goes, and the rest isn't started.
        let cancel = CancellationToken::new();
        let stop = cancel.clone();
        let channel = Channel::new(move |_: CopyProgress| stop.cancel());
        let copies = [copy("from", "gone"), copy("one.txt", "three.txt"), copy("missing", "four.txt")];
        let failed = copy_items(&copies, &cancel, &channel);
        assert!(
            failed.iter().all(|e| e.as_ref().is_some_and(|e| matches!(e.kind, ErrorKind::Cancelled))),
            "{failed:?}"
        );
        assert!(!at("gone").exists() && !at("three.txt").exists() && at("from/sub/19.txt").exists());

        // An existing destination is refused and kept.
        let channel = Channel::new(|_: CopyProgress| {});
        assert!(copy_items(&[copy("from", "to")], &CancellationToken::new(), &channel)[0].is_some());
        assert!(at("to/sub/19.txt").exists());
    }

    #[tokio::test]
    async fn a_line_read_cancelled_before_it_begins_is_an_error() {
        let tmp = tempfile::tempdir().unwrap();
        let host = Host::new(HostConfig::for_test(tmp.path()));
        let file = tmp.path().join("a.txt");
        std::fs::write(&file, "alpha\n").unwrap();
        let request = ide_core::RequestId(7);
        host.cancel_request(request);
        let files = vec![FileLinesQuery { path: file, lines: vec![0] }];
        let error = fs_read_file_lines(&host, "main", request, files).await.unwrap_err();
        assert!(matches!(error.kind, ErrorKind::Cancelled));
    }

    /// Rewrites `path` with same-length `text` and restores its old mtime, so a stat-stamped cache
    /// still sees the old stamp and only an invalidation makes the new text visible.
    fn rewrite_keeping_stamp(path: &Path, text: &str) {
        let old = std::fs::metadata(path).unwrap().modified().unwrap();
        std::fs::write(path, text).unwrap();
        std::fs::File::options().write(true).open(path).unwrap().set_modified(old).unwrap();
    }

    #[tokio::test]
    async fn fs_read_text_and_read_texts_use_the_closed_file_cache() {
        let tmp = tempfile::tempdir().unwrap();
        let base = dunce::canonicalize(tmp.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir_all(&root).unwrap();
        // Outside the project folder, so the project watcher does not invalidate it meanwhile.
        let file = base.join("shared.py");
        std::fs::write(&file, "aaaa").unwrap();

        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        host.open_project("main", &root).unwrap();

        assert_eq!(fs_read_text(&host, "main", file.clone()).await.unwrap(), "aaaa");
        rewrite_keeping_stamp(&file, "bbbb");
        assert_eq!(fs_read_text(&host, "main", file.clone()).await.unwrap(), "aaaa");
        assert_eq!(fs_read_texts(&host, "main", vec![file.clone()]).await.unwrap(), vec![Some("aaaa".to_owned())]);

        // A change reported by the watcher (as fs_replace_file_bytes does) invalidates the cache.
        host.project("main").unwrap().documents.on_disk_changed(std::slice::from_ref(&file));
        assert_eq!(fs_read_texts(&host, "main", vec![file.clone()]).await.unwrap(), vec![Some("bbbb".to_owned())]);

        // A changed length or mtime reloads the file.
        std::fs::write(&file, "changed text\n").unwrap();
        assert_eq!(fs_read_text(&host, "main", file).await.unwrap(), "changed text\n");
    }

    #[tokio::test]
    async fn fs_read_text_prefers_an_open_buffer_over_the_closed_file_cache() {
        let tmp = tempfile::tempdir().unwrap();
        let base = dunce::canonicalize(tmp.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir_all(&root).unwrap();
        let path = root.join("open.py");
        std::fs::write(&path, "disk\n").unwrap();

        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        let project = host.open_project("main", &root).unwrap();
        assert_eq!(fs_read_text(&host, "main", path.clone()).await.unwrap(), "disk\n");

        let info = crate::ops::doc::doc_open(&host, "main", path.clone()).await.unwrap();
        project
            .documents
            .apply_edits(
                info.id,
                &[TextEdit { range: Range::new(Pos::new(0, 0), Pos::new(0, 4)), new_text: "unsaved".into() }],
            )
            .unwrap();
        assert_eq!(fs_read_text(&host, "main", path.clone()).await.unwrap(), "unsaved\n");
        assert_eq!(fs_read_texts(&host, "main", vec![path.clone()]).await.unwrap(), vec![Some("unsaved\n".to_owned())]);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "disk\n");
    }

    #[tokio::test]
    async fn switching_projects_starts_with_a_fresh_closed_file_cache() {
        let tmp = tempfile::tempdir().unwrap();
        let base = dunce::canonicalize(tmp.path()).unwrap();
        let first = base.join("first");
        let second = base.join("second");
        std::fs::create_dir_all(&first).unwrap();
        std::fs::create_dir_all(&second).unwrap();
        let file = base.join("shared.py");
        std::fs::write(&file, "aaaa").unwrap();

        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        host.open_project("main", &first).unwrap();
        assert_eq!(fs_read_text(&host, "main", file.clone()).await.unwrap(), "aaaa");
        rewrite_keeping_stamp(&file, "bbbb");
        assert_eq!(fs_read_text(&host, "main", file.clone()).await.unwrap(), "aaaa");

        host.open_project("main", &second).unwrap();
        assert_eq!(fs_read_text(&host, "main", file).await.unwrap(), "bbbb");
    }
}

ide_command::domain!(
    fs:
    fs_canonicalize,
    fs_compare_directories,
    fs_copy,
    fs_create_dir,
    fs_create_file,
    fs_create_file_bytes,
    fs_delete,
    fs_delete_many,
    fs_delete_with_undo,
    fs_diff_texts,
    fs_entry_kind,
    fs_find_by_extension,
    fs_find_package_dir,
    fs_has_trash,
    fs_read_dir,
    fs_read_file_lines,
    fs_read_text,
    fs_read_texts,
    fs_refresh,
    fs_rename,
    fs_replace_file_bytes,
    fs_same_file,
    fs_scratches_dir,
    fs_set_writable,
    fs_stamps,
    fs_synchronize_directories,
    fs_undo_delete,
);
