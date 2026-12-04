//! Renames that only change letter case on a worktree that ignores it (`core.ignoreCase`). The
//! disk has one file for both names, so only the index can hold the rename, and Git's commands
//! that go through the worktree take one name for the other.

use crate::cli::{run_env, run_paths_env};
use crate::repo::ignores_case;
use crate::{ChangeKind, Repo};
use ide_core::IdeResult;
use std::collections::HashMap;
use std::ffi::OsStr;
use std::path::{Path, PathBuf};

pub(crate) struct CaseRename {
    pub old: String,
    pub new: String,
}

impl CaseRename {
    /// `rel` is either name, or a folder above one.
    fn is_in(&self, rel: &str) -> bool {
        let covers = |path: &str| {
            rel == "." || path.strip_prefix(rel).is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
        };
        covers(&self.old) || covers(&self.new)
    }

    /// Removes the file, and the folders renamed with it once they are empty, so that Git gives
    /// them their old names when it writes the file again.
    pub(crate) fn remove_file(&self, r: &Repo) -> std::io::Result<()> {
        std::fs::remove_file(r.abs_path(&self.new))?;
        let parents = |path: &str| Path::new(path).ancestors().skip(1).map(Path::to_path_buf).collect::<Vec<_>>();
        for (old, new) in parents(&self.old).into_iter().zip(parents(&self.new)) {
            if old == new || std::fs::remove_dir(r.root().join(new)).is_err() {
                break;
            }
        }
        Ok(())
    }
}

/// The case-only renames among `files`, a list of changes without rename detection.
pub(crate) fn among<'a>(
    r: &Repo,
    files: impl Iterator<Item = (&'a str, ChangeKind)> + Clone,
) -> IdeResult<Vec<CaseRename>> {
    if !ignores_case(&r.gix()?) {
        return Ok(Vec::new());
    }
    let of = |wanted| files.clone().filter(move |(_, kind)| *kind == wanted).map(|(path, _)| path);
    let added: HashMap<String, &str> = of(ChangeKind::Added).map(|path| (path.to_ascii_lowercase(), path)).collect();
    Ok(of(ChangeKind::Deleted)
        .filter_map(|old| {
            let new = *added.get(&old.to_ascii_lowercase())?;
            Some(CaseRename { old: old.to_owned(), new: new.to_owned() })
        })
        .collect())
}

/// The staged case-only renames that `rels` name by either side.
pub(crate) fn staged(r: &Repo, rels: &[String]) -> IdeResult<Vec<CaseRename>> {
    if rels.is_empty() || !ignores_case(&r.gix()?) || !r.has_head()? {
        return Ok(Vec::new());
    }
    let args = ["diff", "--cached", "--name-status", "-z", "--no-renames", "--no-ext-diff", "HEAD", "--"];
    let changes = crate::ops::parse_name_status(&run_env(r.root(), &args, None, &[])?.stdout_str());
    let mut renames = among(r, changes.iter().map(|file| (file.path.as_str(), file.kind)))?;
    renames.retain(|rename| rels.iter().any(|rel| rename.is_in(rel)));
    Ok(renames)
}

/// `rels` with both names of the staged case-only renames they name.
pub(crate) fn with_both_names(r: &Repo, mut rels: Vec<String>) -> IdeResult<Vec<String>> {
    let renames = staged(r, &rels)?;
    rels.extend(renames.into_iter().flat_map(|rename| [rename.old, rename.new]));
    Ok(rels)
}

/// The renames whose two names `paths` holds while the index has the old one only.
pub(crate) fn unstaged(r: &Repo, paths: &[PathBuf]) -> IdeResult<Vec<CaseRename>> {
    let given = paths.iter().map(|path| r.given_rel_path(path)).collect::<IdeResult<Vec<_>>>()?;
    let mut renames = Vec::new();
    for (path, new) in paths.iter().zip(&given) {
        let old = r.rel_path(path)?;
        if old != *new && given.contains(&old) {
            renames.push(CaseRename { old, new: new.clone() });
        }
    }
    Ok(renames)
}

/// Moves the index entries of `renames` from the old name to the new one.
pub(crate) fn rename_in_index(r: &Repo, renames: &[CaseRename], env: &[(&str, &OsStr)]) -> IdeResult<()> {
    let old: Vec<String> = renames.iter().map(|rename| rename.old.clone()).collect();
    let args = ["--literal-pathspecs", "ls-files", "--stage", "-z", "--"];
    let entries = run_paths_env(r.root(), &args, &old, None, env)?.stdout_str();
    let null = r.gix()?.object_hash().null();
    let mut moves = String::new();
    for (entry, path) in entries.split('\0').filter_map(|line| line.split_once('\t')) {
        if let Some(rename) = renames.iter().find(|rename| rename.old == path) {
            moves.push_str(&format!("0 {null}\t{path}\0{entry}\t{}\0", rename.new));
        }
    }
    if moves.is_empty() {
        return Ok(());
    }
    run_env(r.root(), &["update-index", "-z", "--index-info"], Some(moves.as_bytes()), env).map(|_| ())
}
