use crate::Host;
use ide_command::command;
use ide_core::IdeResult;
use ide_vcs::FileStatus;

/// Changes of every repository of the project.
#[command(trust = always)]
pub async fn vcs_status(host: &Host, window: &str) -> IdeResult<Vec<FileStatus>> {
    let project = host.project(window)?;
    host.blocking(move || merged_status(&project, None)).await
}

#[command(trust = always)]
pub async fn vcs_ignored_files(host: &Host, window: &str) -> IdeResult<Vec<FileStatus>> {
    let project = host.project(window)?;
    host.blocking(move || {
        let settings = project.settings.effective();
        let repos = project.repos();
        let ignored = settings.ignored_names();
        for repo in repos.all() {
            repo.set_ignored_names(ignored.clone());
        }
        repos.ignored_files()
    })
    .await
}

/// Changes of `paths` only: the dirty-scope refresh after a watcher batch.
#[command(trust = always)]
pub async fn vcs_status_paths(host: &Host, window: &str, paths: Vec<std::path::PathBuf>) -> IdeResult<Vec<FileStatus>> {
    // `paths` that belong to no repository are ignored, and an empty list is the full status.
    let project = host.project(window)?;
    host.blocking(move || merged_status(&project, Some(&paths))).await
}

/// The last status failure said for each working copy root (see [`merged_status`]).
static STATUS_FAILURES: parking_lot::Mutex<std::collections::BTreeMap<std::path::PathBuf, String>> =
    parking_lot::Mutex::new(std::collections::BTreeMap::new());

/// The last rows each working copy root reported in a full status: what is shown for it while it
/// cannot answer, instead of nothing (the Changes view replaces every row with a full status).
static LAST_ROWS: parking_lot::Mutex<std::collections::BTreeMap<std::path::PathBuf, Vec<FileStatus>>> =
    parking_lot::Mutex::new(std::collections::BTreeMap::new());

/// The Git repositories' changes and those of the non-Git working copies, each file reported
/// by the backend [`crate::Project::backend_of`] routes it to. `paths` narrows them (empty:
/// everything). A working copy that cannot answer (an unreachable server) is logged and
/// skipped while another backend answered, so it never hides the Git changes; its last rows
/// stay.
fn merged_status(project: &crate::Project, paths: Option<&[std::path::PathBuf]>) -> IdeResult<Vec<FileStatus>> {
    let settings = project.settings.effective();
    let repos = project.repos();
    let backends = project.backends();
    if repos.is_empty() && backends.is_empty() {
        return Err(ide_core::IdeError::unavailable("project is not a git repository"));
    }
    for r in repos.all() {
        r.set_ignored_names(settings.ignored_names());
        r.set_cli_status(settings.vcs.git.cli_status);
    }
    let mut status = if repos.is_empty() {
        Vec::new()
    } else {
        match paths {
            Some(paths) => repos.status_paths(paths)?,
            None => repos.status()?,
        }
    };
    if backends.is_empty() {
        return Ok(status);
    }
    // Routed from these snapshots: one lookup per entry, no locks taken again.
    let owner = |f: &FileStatus| crate::project::backend_for(&backends, &repos, &f.path).map(|b| b.root());
    status.retain(|f| owner(f).is_none());
    let mut answered = !repos.is_empty();
    let mut failure = None;
    // A refresh of some paths replaces those rows: a working copy that could not report on its
    // own paths fails it, so the rows already shown stay instead of vanishing.
    let mut paths_failed = false;
    for backend in &backends {
        let mut asked: Vec<std::path::PathBuf> = Vec::new();
        let changes = match paths.filter(|p| !p.is_empty()) {
            Some(paths) => {
                // The paths it owns: not those of a Git repository nested in it.
                let mine: Vec<_> = paths
                    .iter()
                    .filter(|p| {
                        crate::project::backend_for(&backends, &repos, p).map(|b| b.root()) == Some(backend.root())
                    })
                    .cloned()
                    // A folder refreshed with a working copy of its own below it (a nested
                    // checkout, an external): that one's rows are refreshed too.
                    .chain(
                        paths
                            .iter()
                            .any(|p| backend.root().starts_with(p) && backend.root() != p.as_path())
                            .then(|| backend.root().to_path_buf()),
                    )
                    .collect();
                if mine.is_empty() {
                    answered = true;
                    continue;
                }
                asked = mine.clone();
                backend.status_paths(&mine)
            }
            None => backend.status(),
        };
        match changes {
            Ok(changes) => {
                answered = true;
                let rows: Vec<FileStatus> = changes.into_iter().filter(|f| owner(f) == Some(backend.root())).collect();
                let mut last = LAST_ROWS.lock();
                if asked.is_empty() {
                    last.insert(backend.root().to_path_buf(), rows.clone());
                } else if let Some(kept) = last.get_mut(backend.root()) {
                    // A refresh of some paths replaces what is kept of them: a row it no longer
                    // lists (the file is clean now) must not come back with a failed full status.
                    kept.retain(|f| !asked.iter().any(|p| f.path.0.starts_with(p)));
                    kept.extend(rows.iter().cloned());
                }
                drop(last);
                status.extend(rows);
                STATUS_FAILURES.lock().remove(backend.root());
            }
            Err(e) => {
                tracing::warn!("status of {}: {e}", backend.root().display());
                // Said once per root and message, not on every refresh: the Changes view would
                // otherwise show that root as unchanged without a word.
                let root = backend.root().to_path_buf();
                if STATUS_FAILURES.lock().insert(root.clone(), e.message.clone()).as_ref() != Some(&e.message) {
                    project.sink.emit(ide_core::IdeEvent::Notify {
                        level: ide_core::event::NotifyLevel::Warning,
                        title: format!("Changes of {} could not be read", root.display()),
                        body: Some(e.message.clone()),
                    });
                }
                paths_failed |= paths.is_some_and(|p| !p.is_empty());
                if !paths_failed && let Some(rows) = LAST_ROWS.lock().get(backend.root()) {
                    status.extend(rows.iter().cloned());
                }
                failure = Some(e);
            }
        }
    }
    match failure {
        Some(e) if !answered || paths_failed => Err(e),
        _ => Ok(status),
    }
}

pub mod commands;
mod rebase_editor;
mod worktree_setup;
pub use commands::*;
pub mod p4;
pub(crate) use rebase_editor::RebaseEditors;

/// Refuses (with `refusal`) to remove or move the worktree that holds the open project.
fn check_worktree_away_from_project(
    project_root: &std::path::Path,
    path: &std::path::Path,
    refusal: &str,
) -> IdeResult<()> {
    fn canonical_path(path: &std::path::Path) -> std::io::Result<std::path::PathBuf> {
        let mut existing = path.to_path_buf();
        let mut tail = Vec::new();
        let mut real = loop {
            match dunce::canonicalize(&existing) {
                Ok(real) => break real,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    let Some(part) = existing.components().next_back() else { return Err(e) };
                    tail.push(part.as_os_str().to_owned());
                    if !existing.pop() {
                        return Err(e);
                    }
                }
                Err(e) => return Err(e),
            }
        };
        // The project or worktree may already be gone; resolve its missing tail too.
        for part in tail.into_iter().rev() {
            if part == ".." {
                real.pop();
            } else if part != "." {
                real.push(part);
            }
        }
        Ok(real)
    }

    if canonical_path(project_root)?.starts_with(canonical_path(path)?) {
        return Err(ide_core::IdeError::invalid(refusal));
    }
    Ok(())
}

ide_command::domain!(vcs: vcs_status, vcs_status_paths, vcs_ignored_files);
