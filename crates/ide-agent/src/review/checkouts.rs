//! What Git would write for files at commits, asked in one go before the queue is locked. A
//! commit holds what it holds, so an answer does not go stale while the lock is taken; what was
//! not foreseen is asked then.

use super::{IgnoreRules, ignore_rules};
use ide_vcs::{Checkout, Repo};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

#[derive(Default)]
pub(super) struct Checkouts {
    files: HashMap<(PathBuf, String), Checkout>,
    ignored: HashMap<PathBuf, bool>,
    /// Each repository's ignore rules kept outside the working tree, read once for an update.
    rules: HashMap<PathBuf, IgnoreRules>,
}

impl Checkouts {
    /// Asks for those of `paths` at `rev` that are not known yet, with one Git process per step.
    pub fn ask(&mut self, repo: &Repo, paths: impl IntoIterator<Item = PathBuf>, rev: &str) {
        let missing: Vec<_> =
            paths.into_iter().filter(|p| !self.files.contains_key(&(p.clone(), rev.to_owned()))).collect();
        if missing.is_empty() {
            return;
        }
        let answers = repo.files_checked_out(&missing, rev).unwrap_or_else(|_| vec![Checkout::Unknown; missing.len()]);
        self.files.extend(missing.into_iter().map(|p| (p, rev.to_owned())).zip(answers));
    }

    pub fn get(&mut self, repo: &Repo, path: &Path, rev: &str) -> Checkout {
        self.ask(repo, [path.to_owned()], rev);
        self.files.get(&(path.to_owned(), rev.to_owned())).cloned().unwrap_or(Checkout::Unknown)
    }

    /// As [`Repo::review_ignored`], for many paths at once.
    pub fn ask_ignored(&mut self, repo: &Repo, paths: &[PathBuf]) {
        let missing: Vec<_> = paths.iter().filter(|p| !self.ignored.contains_key(*p)).cloned().collect();
        if missing.is_empty() {
            return;
        }
        if let Ok(ignored) = repo.review_ignored_among(&missing) {
            self.ignored.extend(missing.into_iter().map(|p| (p.clone(), ignored.contains(&p))));
        }
    }

    pub fn ignored(&mut self, repo: &Repo, path: &Path) -> Option<bool> {
        match self.ignored.get(path) {
            Some(ignored) => Some(*ignored),
            None => repo.review_ignored(path).ok(),
        }
    }

    pub fn rules(&mut self, repo: &Repo) -> &IgnoreRules {
        self.rules.entry(repo.root().to_owned()).or_insert_with(|| ignore_rules(repo))
    }

    pub fn extend(&mut self, other: Self) {
        self.files.extend(other.files);
        self.ignored.extend(other.ignored);
    }
}
