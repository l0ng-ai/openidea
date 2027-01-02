//! What an update of the queue needs from Git: what is still missing is found with the queue
//! locked (`State::look`), asked with the queue free, in as few processes as there are commits,
//! and only read once the queue is locked again. A commit holds what it holds, so an answer
//! does not go stale meanwhile; one about the working tree carries the file's stamp.

use super::{IgnoreRules, ignore_rules};
use crate::worktree::{self, Stamp, TurnRepos};
use ide_vcs::{Checkout, Repo};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// A file or repository, and the commit.
type At = (PathBuf, String);

/// The answers.
#[derive(Default)]
pub(super) struct Checkouts {
    files: HashMap<At, Checkout>,
    /// Those of `files` a checkout makes a link.
    links: HashSet<At>,
    /// `None`: Git cannot tell.
    ignored: HashMap<PathBuf, Option<bool>>,
    /// Each repository's ignore rules kept outside the working tree, read once for an update.
    rules: HashMap<PathBuf, IgnoreRules>,
    /// The files that differ between two commits of a repository; `None`: unknown.
    differing: HashMap<(PathBuf, String, String), Option<Vec<PathBuf>>>,
    /// The stamp each file had as Git found it to be what the commit holds; `None`: it is not.
    unchanged: HashMap<At, Stamp>,
}

/// What `Checkouts` lacks.
#[derive(Default)]
pub(super) struct Wanted<'a> {
    /// Files of the turns' repositories, by the repository's root and the commit.
    pub turns: BTreeMap<At, (Arc<TurnRepos>, BTreeSet<PathBuf>)>,
    /// Files new since a turn began, by the repository's root.
    pub new: BTreeMap<PathBuf, (Arc<TurnRepos>, BTreeSet<PathBuf>)>,
    /// Files of the repositories whose `HEAD` moved.
    pub heads: Vec<(&'a Repo, String, BTreeSet<PathBuf>)>,
    pub differing: Vec<(&'a Repo, String, String)>,
    pub unchanged: Vec<(&'a Repo, String, Vec<PathBuf>)>,
}

impl Wanted<'_> {
    pub fn is_empty(&self) -> bool {
        self.turns.is_empty()
            && self.new.is_empty()
            && self.heads.is_empty()
            && self.differing.is_empty()
            && self.unchanged.is_empty()
    }
}

fn at(path: &Path, rev: &str) -> At {
    (path.to_owned(), rev.to_owned())
}

/// An answer read with the queue locked. One that is missing is a mistake in `State::look`: it
/// counts as unknown, for Git is not to be waited for here.
fn told<T>(answer: Option<T>, path: &Path) -> Option<T> {
    if answer.is_none() {
        debug_assert!(false, "Git was not asked about {}", path.display());
        tracing::warn!("Git was not asked about {} before the review was updated", path.display());
    }
    answer
}

impl Checkouts {
    /// Asks Git for all of `wanted`; what it cannot tell is an answer too. Takes as long as
    /// Git does, so never with the queue locked.
    pub fn ask(&mut self, wanted: Wanted) {
        for (repo, from, to) in wanted.differing {
            let files = repo.diff_revisions(&from, &to).ok();
            let files = files.map(|files| files.into_iter().map(|file| repo.root().join(file.path)).collect());
            self.differing.insert((repo.root().to_owned(), from, to), files);
        }
        for ((root, rev), (repos, paths)) in wanted.turns {
            if let Some(repo) = repos.repos.iter().find(|repo| repo.root() == root) {
                self.ask_files(repo, paths, &rev);
            }
        }
        for (repo, rev, paths) in wanted.heads {
            self.ask_files(repo, paths, &rev);
        }
        for (root, (repos, paths)) in wanted.new {
            if let Some(repo) = repos.repos.iter().find(|repo| repo.root() == root) {
                self.ask_ignored(repo, paths.into_iter().collect());
            }
        }
        for (repo, rev, paths) in wanted.unchanged {
            // Before Git looks: a file written from here on is not the one it saw.
            let stamps: Vec<_> = paths.iter().map(|path| worktree::stamp(path)).collect();
            let unchanged = repo.unchanged_since(&paths, &rev).unwrap_or_default();
            for (path, stamp) in paths.into_iter().zip(stamps) {
                let stamp = stamp.filter(|_| unchanged.contains(&path));
                self.unchanged.insert((path, rev.clone()), stamp);
            }
        }
    }

    fn ask_files(&mut self, repo: &Repo, paths: BTreeSet<PathBuf>, rev: &str) {
        let paths: Vec<_> = paths.into_iter().collect();
        let answers = repo.files_checked_out(&paths, rev).unwrap_or_else(|_| vec![Checkout::Unknown; paths.len()]);
        let mut links = None;
        for (path, answer) in paths.into_iter().zip(answers) {
            let link = answer != Checkout::Absent
                && repo.file_mode_at(&path, Some(rev)).is_ok_and(|mode| mode.as_deref() == Some("120000"))
                // With `core.symlinks` off, Git checks a link out as a file holding its target.
                && *links.get_or_insert_with(|| {
                    !matches!(repo.config_get_bool("core.symlinks"), Ok(Some(false)))
                });
            if link {
                self.links.insert(at(&path, rev));
            }
            self.files.insert((path, rev.to_owned()), answer);
        }
    }

    /// As [`Repo::review_ignored`], for many paths at once, and the rules that decided it.
    fn ask_ignored(&mut self, repo: &Repo, paths: Vec<PathBuf>) {
        match repo.review_ignored_among(&paths) {
            Ok(ignored) => self.ignored.extend(paths.iter().map(|p| (p.clone(), Some(ignored.contains(p))))),
            // One path Git refuses (beyond a link) ends the batch: ask for them one by one.
            Err(_) => self.ignored.extend(paths.iter().map(|p| (p.clone(), repo.review_ignored(p).ok()))),
        }
        if paths.iter().any(|path| self.ignored[path] == Some(false)) {
            self.rules.entry(repo.root().to_owned()).or_insert_with(|| ignore_rules(repo));
        }
    }

    pub fn asked_file(&self, path: &Path, rev: &str) -> Option<&Checkout> {
        self.files.get(&at(path, rev))
    }

    pub fn asked_ignored(&self, path: &Path) -> bool {
        self.ignored.contains_key(path)
    }

    pub fn asked_unchanged(&self, path: &Path, rev: &str) -> bool {
        self.unchanged.contains_key(&at(path, rev))
    }

    /// The files that differ between two commits, as the outer `None` if it was not asked.
    pub fn differing(&self, repo: &Repo, from: &str, to: &str) -> Option<&[PathBuf]> {
        let files = self.differing.get(&(repo.root().to_owned(), from.to_owned(), to.to_owned()))?;
        Some(files.as_deref().unwrap_or_default())
    }

    pub fn file(&self, path: &Path, rev: &str) -> Option<&Checkout> {
        told(self.asked_file(path, rev), path)
    }

    pub fn is_link(&self, path: &Path, rev: &str) -> bool {
        self.links.contains(&at(path, rev))
    }

    pub fn ignored(&self, path: &Path) -> Option<bool> {
        told(self.ignored.get(path), path).copied().flatten()
    }

    pub fn rules(&self, repo: &Repo) -> Option<&IgnoreRules> {
        told(self.rules.get(repo.root()), repo.root())
    }

    /// Whether the file on disk still is what Git found to be the commit's.
    pub fn unchanged(&self, path: &Path, rev: &str) -> bool {
        told(self.unchanged.get(&at(path, rev)), path)
            .is_some_and(|stamp| stamp.is_some() && *stamp == worktree::stamp(path))
    }
}
