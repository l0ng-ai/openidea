//! File-level review state. A viewed patch survives unrelated shifts in context;
//! following a commit requires an exact match of both sides of every file.
use super::{ReviewEndpoints, check_id};
use crate::{
    ChangeKind, ChangedFile, Repos, cli, diff, ops,
    repo::{ComparisonFile, comparison_blob, comparison_file, comparison_path, mode_at},
};
use ide_core::{CancellationToken, IdeError, IdeResult};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::path::{Component, Path};

#[derive(Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ReviewFileDetail {
    pub path: String,
    pub added: Option<u32>,
    pub removed: Option<u32>,
    /// Missing for files that could not be fully read within the preview limits.
    pub viewed: Option<String>,
    pub snapshot: Option<String>,
}

fn field(hash: &mut blake3::Hasher, bytes: &[u8]) {
    hash.update(&(bytes.len() as u64).to_le_bytes());
    hash.update(bytes);
}

fn identify(
    change: &ChangedFile,
    before: Option<&ComparisonFile>,
    after: Option<&ComparisonFile>,
    detail: &mut ReviewFileDetail,
) {
    let mut hash = blake3::Hasher::new();
    let kind = match change.kind {
        ChangeKind::Added | ChangeKind::Untracked => "added",
        ChangeKind::Deleted => "deleted",
        ChangeKind::Renamed => "renamed",
        ChangeKind::Modified => "modified",
        ChangeKind::Ignored | ChangeKind::Conflicted => return,
    };
    for value in [
        kind,
        change.old_path.as_deref().unwrap_or(&change.path),
        &change.path,
        before.map_or("", |f| &f.mode),
        after.map_or("", |f| &f.mode),
    ] {
        field(&mut hash, value.as_bytes());
    }
    let old = before.map_or(&[][..], |f| f.bytes.as_slice());
    let new = after.map_or(&[][..], |f| f.bytes.as_slice());
    let mut exact = hash.clone();
    field(&mut exact, old);
    field(&mut exact, new);
    detail.snapshot = Some(exact.finalize().to_hex().to_string());
    if old.contains(&0) || new.contains(&0) {
        detail.added = Some(0);
        detail.removed = Some(0);
        detail.viewed.clone_from(&detail.snapshot);
        return;
    }
    let (Ok(left), Ok(right)) = (std::str::from_utf8(old), std::str::from_utf8(new)) else {
        detail.viewed.clone_from(&detail.snapshot);
        return;
    };
    let left = diff::normalize_eol(left);
    let right = diff::normalize_eol(right);
    if diff::too_many_comparison_lines(left.as_bytes(), right.as_bytes()) {
        detail.snapshot = None;
        return;
    }
    let mut added = 0;
    let mut removed = 0;
    let old: Vec<_> = left.split_inclusive('\n').collect();
    let new: Vec<_> = right.split_inclusive('\n').collect();
    for (before, after) in diff::raw_hunks(&old, &new) {
        added += after.len() as u32;
        removed += before.len() as u32;
        let start = before.start as usize;
        let end = before.end as usize;
        for (marker, lines) in [
            (b' ', &old[start.saturating_sub(3)..start]),
            (b'-', &old[start..end]),
            (b'+', &new[after.start as usize..after.end as usize]),
            (b' ', &old[end..(end + 3).min(old.len())]),
        ] {
            hash.update(&[marker]);
            hash.update(&(lines.len() as u32).to_le_bytes());
            for line in lines {
                field(&mut hash, line.as_bytes());
            }
        }
    }
    detail.added = Some(added);
    detail.removed = Some(removed);
    detail.viewed = Some(hash.finalize().to_hex().to_string());
}

impl Repos {
    /// Read at most 100 files at pinned endpoints. Never follow a worktree symlink.
    pub fn review_details(
        &self,
        root: &Path,
        endpoints: &ReviewEndpoints,
        paths: &[ChangedFile],
        cancel: &CancellationToken,
    ) -> IdeResult<Vec<ReviewFileDetail>> {
        let repo = self.review_repo(root, cancel)?;
        let _scope = repo.read_only_scope();
        if paths.len() > 100 {
            return Err(IdeError::invalid("review details accept at most 100 files"));
        }
        for rev in endpoints.from.iter().chain(&endpoints.to) {
            check_id(rev)?;
        }
        let git = repo.gix()?;
        let mut details = Vec::with_capacity(paths.len());
        let mut names = Vec::new();
        for change in paths {
            if cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            for name in change.old_path.iter().chain([&change.path]) {
                let path = Path::new(name);
                if name.is_empty()
                    || !path.components().all(|part| matches!(part, Component::Normal(_)))
                    || ide_core::real_path::names_git_dir(path)
                    || !self.owns(repo, name)
                {
                    return Err(IdeError::invalid("invalid review file path"));
                }
            }
            let mut detail = ReviewFileDetail {
                path: change.path.clone(),
                added: None,
                removed: None,
                viewed: None,
                snapshot: None,
            };
            let old_path = change.old_path.as_deref().unwrap_or(&change.path);
            let added = matches!(change.kind, ChangeKind::Added | ChangeKind::Untracked);
            let deleted = change.kind == ChangeKind::Deleted;
            let old = if added {
                None
            } else {
                endpoints.from.as_deref().and_then(|rev| comparison_blob(&git, old_path, rev))
            };
            let new = if deleted {
                None
            } else if let Some(rev) = &endpoints.to {
                comparison_blob(&git, &change.path, rev)
            } else {
                comparison_file(&git, repo.root(), &change.path)
            };
            // A worktree path may have reappeared since the summary. Absence
            // needs positive verification just as much as file content does.
            let old_verified = if added {
                endpoints.from.as_deref().is_none_or(|rev| matches!(mode_at(&git, old_path, rev), Ok(None)))
            } else {
                old.is_some()
            };
            let new_verified = if !deleted {
                new.is_some()
            } else if let Some(rev) = &endpoints.to {
                matches!(mode_at(&git, &change.path, rev), Ok(None))
            } else {
                comparison_path(repo.root(), &change.path)
                    .is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound)
            };
            if old_verified && new_verified {
                identify(change, old.as_ref(), new.as_ref(), &mut detail);
                if endpoints.to.is_some() && detail.snapshot.is_some() {
                    names.extend(change.old_path.iter().chain([&change.path]).cloned());
                }
            }
            details.push(detail);
        }
        if let Some(to) = &endpoints.to {
            let empty = git.object_hash().empty_tree().to_string();
            let from = endpoints.from.as_deref().unwrap_or(&empty);
            for batch in cli::batch_paths(1024, &names, cli::command_line_limit()) {
                let stats = ops::revision_stats(from, to, batch, |args| {
                    let args = [&["--literal-pathspecs"][..], args].concat();
                    cli::run_bounded(repo.root(), &args, cancel, 4 << 20)
                })?;
                for stat in stats {
                    if let Some(detail) = details.iter_mut().find(|d| d.path == stat.path) {
                        detail.added = Some(stat.added);
                        detail.removed = Some(stat.removed);
                    }
                }
            }
        }
        Ok(details)
    }
}
