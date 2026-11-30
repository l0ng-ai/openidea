//! The Commit window's changelists and those a version control system keeps
//! itself (`svn changelist`): for the files of such a working copy, its lists
//! are the truth. The IDE's default list is "in no native list"; any other IDE
//! list is the native list of the same name. Unversioned files, folders and
//! empty lists stay in the IDE's own state (`.openidea/changelists.json`), as do
//! all files of Git repositories.

use crate::Project;
use ide_core::IdeResult;
use ide_vcs::changelists::DEFAULT_ID;
use ide_vcs::{ChangeKind, Changelist, ChangelistState};
use std::collections::{BTreeSet, HashSet};
use std::path::{Path, PathBuf};

fn rel(project: &Project, path: &Path) -> Option<String> {
    Some(path.strip_prefix(&project.root).ok()?.to_string_lossy().replace('\\', "/"))
}

/// The native list name of `key` in `state`; `None` for the default list or no list.
fn native_name(state: &ChangelistState, key: &str) -> Option<String> {
    let id = state.files.get(key).filter(|id| *id != DEFAULT_ID)?;
    state.lists.iter().find(|l| &l.id == id).map(|l| l.name.clone())
}

/// `state` with the native lists of the project's working copies laid over it.
pub(crate) fn merged(project: &Project, mut state: ChangelistState) -> ChangelistState {
    for backend in project.backends() {
        let native = match backend.native_changelists() {
            Ok(Some(native)) => native,
            Ok(None) => continue,
            Err(e) => {
                tracing::warn!("changelists of {}: {e}", backend.root().display());
                continue;
            }
        };
        let own = |path: &Path| project.backend_of(path).is_some_and(|b| b.root() == backend.root());
        let unversioned: HashSet<PathBuf> = backend
            .status()
            .unwrap_or_default()
            .into_iter()
            .filter(|f| f.unstaged == Some(ChangeKind::Untracked))
            .map(|f| f.path.0)
            .collect();
        // A versioned file in no native list is in the default list, whatever the IDE kept.
        let listed: HashSet<&PathBuf> = native.iter().map(|(path, _)| path).collect();
        let stale: Vec<String> = state
            .files
            .keys()
            .filter(|key| {
                let path = project.root.join(key);
                own(&path) && !listed.contains(&path) && !unversioned.contains(&path) && !path.is_dir()
            })
            .cloned()
            .collect();
        let has_default = state.lists.iter().any(|l| l.id == DEFAULT_ID);
        for key in stale {
            if has_default {
                state.files.insert(key, DEFAULT_ID.into());
            } else {
                state.files.remove(&key);
            }
        }
        for (path, name) in native {
            let Some(key) = rel(project, &path).filter(|_| own(&path)) else { continue };
            let id = match state.lists.iter().find(|l| l.name == name) {
                Some(list) => list.id.clone(),
                None => {
                    let id = format!("native:{name}");
                    state.lists.push(Changelist { id: id.clone(), name, comment: String::new(), applied_commit: None });
                    id
                }
            };
            state.files.insert(key, id);
        }
    }
    state
}

/// Moves the files whose list changed from `old` to `new` in their working copies' native
/// lists: a file moved, a list renamed, a list deleted (its files go to the default list).
pub(crate) fn sync(project: &Project, old: &ChangelistState, new: &ChangelistState) -> IdeResult<()> {
    let keys: BTreeSet<&String> = old.files.keys().chain(new.files.keys()).collect();
    let mut groups: Vec<(PathBuf, Option<String>, Vec<PathBuf>)> = Vec::new();
    for key in keys {
        let target = native_name(new, key);
        if native_name(old, key) == target {
            continue;
        }
        let path = project.root.join(key);
        let Some(backend) = project.backend_of(&path) else { continue };
        let root = backend.root().to_path_buf();
        match groups.iter_mut().find(|(r, t, _)| *r == root && *t == target) {
            Some((_, _, paths)) => paths.push(path),
            None => groups.push((root, target, vec![path])),
        }
    }
    for (root, target, paths) in groups {
        if let Some(backend) = project.backends().into_iter().find(|b| b.root() == root) {
            backend.assign_changelist(&paths, target.as_deref())?;
        }
    }
    Ok(())
}
