//! The repositories of a project (IDEA's VCS roots): the one containing the project
//! root plus those nested below it (separate clones side by side, submodules).

use crate::{Backend, FileStatus, Repo};
use ide_core::{IdeError, IdeResult, IpcPath};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// How deep below the project root nested repositories are looked for.
const MAX_DEPTH: usize = 4;

/// Folders never searched for nested repositories (dependencies, build output).
const SKIPPED: &[&str] = &["node_modules", "target", "build", "dist", "out", "vendor", "venv", "__pycache__"];

/// A folder the nested-repository search neither looks at nor descends into.
fn not_searched(path: &Path, skip: &dyn Fn(&Path) -> bool) -> bool {
    let name = path.file_name().map(|n| n.to_string_lossy()).unwrap_or_default();
    name.starts_with('.') || SKIPPED.contains(&name.as_ref()) || skip(path)
}

/// Walks folders up to [`MAX_DEPTH`] levels below `root`, passing the parent's context to
/// `visit`. A visit can prune the folder or return the context for its children.
/// Directory symlinks are visited as candidate roots without descending into their children,
/// avoiding symlink cycles and external subtree crawls.
fn walk_nested<C: Copy>(
    root: &Path,
    skip: &dyn Fn(&Path) -> bool,
    context: C,
    mut visit: impl FnMut(&Path, C) -> Option<C>,
) {
    let mut stack = vec![(root.to_path_buf(), 0, context)];
    while let Some((dir, depth, context)) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            let Ok(ft) = entry.file_type() else { continue };
            let is_symlink = ft.is_symlink();
            if !ft.is_dir() && !is_symlink {
                continue;
            }
            let path = entry.path();
            if not_searched(&path, skip) || (is_symlink && !path.is_dir()) {
                continue;
            }
            if let Some(child_context) = visit(&path, context)
                && !is_symlink
                && depth + 1 < MAX_DEPTH
            {
                stack.push((path, depth + 1, child_context));
            }
        }
    }
}

/// Drops duplicate repositories pointing to the same canonical worktree, preferring non-symlink
/// roots over symlinked ones and breaking ties lexicographically by root path.
fn deduplicate_repos(mut repos: Vec<Arc<Repo>>) -> Vec<Arc<Repo>> {
    let priority = |root: &Path, canon: &Path| -> u8 {
        if root.symlink_metadata().is_ok_and(|m| m.file_type().is_symlink()) {
            2
        } else if canon != root {
            1
        } else {
            0
        }
    };
    let mut entries: Vec<(Arc<Repo>, PathBuf, u8)> = repos
        .drain(..)
        .map(|repo| {
            let root = repo.root();
            let canon = ide_core::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
            let rank = priority(root, &canon);
            (repo, canon, rank)
        })
        .collect();
    entries.sort_by(|(a, _, rank_a), (b, _, rank_b)| rank_a.cmp(rank_b).then_with(|| a.root().cmp(b.root())));
    let mut seen = BTreeSet::new();
    let mut out = Vec::with_capacity(entries.len());
    for (repo, canon, _) in entries {
        if seen.insert(canon) {
            out.push(repo);
        }
    }
    out.sort_by(|a, b| a.root().cmp(b.root()));
    out
}

/// Folders below `root` holding one of `markers` (a working copy's `.svn`), searched like
/// nested Git repositories are: the same depth, and the same hidden, dependency and `skip`
/// folders left out. `root` itself is not included. Sorted.
pub fn marked_folders(root: &Path, markers: &[&str], skip: &dyn Fn(&Path) -> bool) -> Vec<PathBuf> {
    let mut found = Vec::new();
    walk_nested(root, skip, (), |path, ()| {
        if markers.iter().any(|m| path.join(m).exists()) {
            found.push(path.to_path_buf());
        }
        Some(())
    });
    found.sort();
    found
}

/// The repositories of a project, sorted by root; lookups pick the innermost one.
#[derive(Clone, Default)]
pub struct Repos {
    repos: Vec<Arc<Repo>>,
    primary: Option<usize>,
}

struct IgnoreRules {
    git: gix::Repository,
    excludes: gix::worktree::Stack,
}

impl IgnoreRules {
    fn read(repo: &Repo) -> Option<Self> {
        let git = repo
            .gix()
            .inspect_err(
                |e| tracing::debug!(root = %repo.root().display(), error = %e.message, "cannot read ignore rules"),
            )
            .ok()?;
        let source = gix::worktree::stack::state::ignore::Source::WorktreeThenIdMappingIfNotSkipped;
        // `WorktreeThenIdMappingIfNotSkipped` only reads index entries carrying `SKIP_WORKTREE`.
        // Outside sparse checkouts no entry carries that bit, so an empty index builds the exact
        // same worktree exclude stack without parsing large `.git/index` files.
        let excludes = if git.config_snapshot().boolean("core.sparseCheckout").unwrap_or(false) {
            let index = git.index_or_empty().ok()?;
            git.excludes(&index, None, source).ok()?.detach()
        } else {
            let empty = gix::index::State::new(git.object_hash());
            git.excludes(&empty, None, source).ok()?.detach()
        };
        Some(Self { git, excludes })
    }

    fn ignores(&mut self, repo: &Repo, path: &Path) -> bool {
        let Ok(rel) = repo.given_rel_path(path) else { return false };
        self.excludes
            .at_path(gix::bstr::BStr::new(rel.as_bytes()), Some(gix::index::entry::Mode::DIR), &self.git.objects)
            .is_ok_and(|platform| platform.is_excluded())
    }
}

enum RepoRules {
    Disabled,
    Pending,
    Loaded(Option<Box<IgnoreRules>>),
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ProjectUpdateTarget {
    pub root: IpcPath,
    pub parent: Option<IpcPath>,
    pub detached_submodule: bool,
}

impl Repos {
    /// Discovers repositories in independent project folders of a workspace. Nested repositories
    /// ignored by their enclosing repository's rules are left out — a clone of a dependency is not
    /// one of the project's roots — while declared submodules stay (see [`Self::discover_unignored`]).
    pub fn discover_roots(roots: &[PathBuf], skip: &dyn Fn(&Path) -> bool) -> IdeResult<Self> {
        let mut repos = Vec::new();
        for root in roots {
            for repo in Self::discover_unignored(root, skip)?.repos {
                if !repos.iter().any(|r: &Arc<Repo>| r.root() == repo.root()) {
                    repos.push(repo);
                }
            }
        }
        let repos = deduplicate_repos(repos);
        let primary = (!repos.is_empty()).then_some(0);
        Ok(Self { repos, primary })
    }

    /// Whether [`Self::discover`] from `project_root` looks for a repository at `dir`, below it.
    pub fn searched(project_root: &Path, dir: &Path, skip: &dyn Fn(&Path) -> bool) -> bool {
        let Ok(rel) = dir.strip_prefix(project_root) else { return false };
        let depth = rel.components().count();
        let mut path = project_root.to_path_buf();
        (1..=MAX_DEPTH).contains(&depth)
            && rel.components().all(|c| {
                path.push(c);
                !not_searched(&path, skip)
            })
    }

    /// The repository containing `project_root` and every repository whose worktree
    /// root lies below it (up to [`MAX_DEPTH`] levels; hidden and dependency folders and
    /// folders `skip` rejects are not searched).
    pub fn discover(project_root: &Path, skip: &dyn Fn(&Path) -> bool) -> IdeResult<Self> {
        Self::discover_nested(project_root, skip, false)
    }

    /// [`Self::discover`], pruning folders ignored by their enclosing repository's rules.
    /// Rules that can't be read leave every folder in that repository searched.
    pub fn discover_unignored(project_root: &Path, skip: &dyn Fn(&Path) -> bool) -> IdeResult<Self> {
        Self::discover_nested(project_root, skip, true)
    }

    /// Repositories relevant to `cwd` (the innermost repository enclosing `cwd`, if any, plus
    /// repositories nested below `cwd`), pruning nested repositories ignored by their enclosing
    /// repository's rules while preserving initialized submodules — matching
    /// [`Self::discover_unignored`] without re-walking the filesystem.
    pub fn unignored_under(&self, cwd: &Path) -> Self {
        let enclosing =
            self.repos.iter().filter(|r| cwd.starts_with(r.root())).max_by_key(|r| r.root().as_os_str().len()).cloned();
        let mut candidates: Vec<Arc<Repo>> = enclosing.into_iter().collect();
        for repo in &self.repos {
            if repo.root() != cwd
                && repo.root().starts_with(cwd)
                && !candidates.iter().any(|existing| existing.root() == repo.root())
            {
                candidates.push(repo.clone());
            }
        }
        candidates.sort_by(|a, b| a.root().cmp(b.root()));

        // Fast path: when no candidate is nested inside another candidate (single-repo projects
        // and flat umbrella workspaces), there are no enclosing ignore rules to evaluate.
        let has_nested_pair = candidates.iter().enumerate().any(|(i, child)| {
            candidates[..i]
                .iter()
                .any(|parent| child.root() != parent.root() && child.root().starts_with(parent.root()))
        });
        if !has_nested_pair {
            return Self::from_arcs(candidates, cwd);
        }

        let mut kept: Vec<Arc<Repo>> = Vec::with_capacity(candidates.len());
        let mut rules_cache: Vec<RepoRules> = Vec::with_capacity(candidates.len());
        let mut submodules_cache: Vec<Option<Vec<PathBuf>>> = Vec::with_capacity(candidates.len());
        for candidate in candidates {
            let parent_idx = kept
                .iter()
                .enumerate()
                .filter(|(_, p)| candidate.root() != p.root() && candidate.root().starts_with(p.root()))
                .max_by_key(|(_, p)| p.root().as_os_str().len())
                .map(|(i, _)| i);
            let excluded = if let Some(idx) = parent_idx {
                let parent = &kept[idx];
                if matches!(rules_cache[idx], RepoRules::Pending) {
                    rules_cache[idx] = RepoRules::Loaded(IgnoreRules::read(parent).map(Box::new));
                }
                let ignored_by_parent = if let RepoRules::Loaded(Some(rules)) = &mut rules_cache[idx] {
                    let mut ignored = false;
                    if let Ok(rel) = candidate.root().strip_prefix(parent.root()) {
                        let mut ancestor = parent.root().to_path_buf();
                        for comp in rel.components() {
                            ancestor.push(comp);
                            if rules.ignores(parent, &ancestor) {
                                ignored = true;
                                break;
                            }
                        }
                    }
                    ignored
                } else {
                    false
                };
                if ignored_by_parent {
                    let subs = submodules_cache[idx]
                        .get_or_insert_with(|| parent.initialized_submodules().unwrap_or_default());
                    !subs.iter().any(|sub| sub == candidate.root())
                } else {
                    false
                }
            } else {
                false
            };
            if !excluded {
                kept.push(candidate);
                rules_cache.push(RepoRules::Pending);
                submodules_cache.push(None);
            }
        }
        Self::from_arcs(kept, cwd)
    }

    fn from_arcs(mut repos: Vec<Arc<Repo>>, project_root: &Path) -> Self {
        repos.sort_by(|a, b| a.root().cmp(b.root()));
        let roots: Vec<&Path> = repos.iter().map(|r| r.root()).collect();
        let primary = innermost(&roots, project_root, false).or((!repos.is_empty()).then_some(0));
        Self { repos, primary }
    }

    fn discover_nested(project_root: &Path, skip: &dyn Fn(&Path) -> bool, respect_ignores: bool) -> IdeResult<Self> {
        let initial_rules = || if respect_ignores { RepoRules::Pending } else { RepoRules::Disabled };
        let mut repos: Vec<_> = Repo::discover(project_root)?.into_iter().map(|repo| (repo, initial_rules())).collect();
        let enclosing = (!repos.is_empty()).then_some(0usize);
        walk_nested(project_root, skip, enclosing, |path, owner| {
            if let Some(owner) = owner {
                let (repo, rules) = &mut repos[owner];
                if matches!(rules, RepoRules::Pending) {
                    *rules = RepoRules::Loaded(IgnoreRules::read(repo).map(Box::new));
                }
                if let RepoRules::Loaded(Some(rules)) = rules
                    && rules.ignores(repo, path)
                {
                    return None;
                }
            }
            if path.join(".git").exists()
                && let Ok(Some(r)) = Repo::discover(path)
                && r.root() == path
                && !repos.iter().any(|(repo, _)| repo.root() == r.root())
            {
                let owner = repos.len();
                repos.push((r, initial_rules()));
                return Some(Some(owner));
            }
            Some(owner)
        });
        let mut repos: Vec<_> = repos.into_iter().map(|(repo, _)| repo).collect();
        // Declared submodules remain Git roots under ignored folders or beyond the
        // filesystem scan's depth. An uninitialized submodule has no Git worktree.
        let mut next = 0;
        while next < repos.len() {
            let parent = &repos[next];
            let children = parent.initialized_submodules().unwrap_or_else(|error| {
                tracing::debug!(root = %parent.root().display(), %error, "cannot list Git submodules");
                Vec::new()
            });
            for path in children {
                if path.starts_with(project_root)
                    && !repos.iter().any(|r| r.root() == path)
                    && let Ok(Some(repo)) = Repo::discover(&path)
                    && repo.root() == path
                {
                    repos.push(repo);
                }
            }
            next += 1;
        }
        Ok(Self::new(repos, project_root))
    }

    /// Only the repository containing `project_root` (the quick lookup on project open).
    pub fn enclosing(project_root: &Path) -> IdeResult<Self> {
        Ok(Self::new(Repo::discover(project_root)?.into_iter().collect(), project_root))
    }

    /// Directory Mappings applied: the repositories at `excluded` roots are dropped (their
    /// files stay in the project) and those at `added` roots join, the primary one being the
    /// repository of `project_root` if it remains.
    pub fn mapped(&self, excluded: &[PathBuf], added: &[PathBuf], project_root: &Path) -> Self {
        let same = |a: &Path, b: &Path| a == b || ide_core::canonicalize(a).ok() == ide_core::canonicalize(b).ok();
        let mut repos: Vec<Arc<Repo>> =
            self.repos.iter().filter(|r| !excluded.iter().any(|e| same(e, r.root()))).cloned().collect();
        for root in added {
            if excluded.iter().any(|e| same(e, root)) || repos.iter().any(|r| same(r.root(), root)) {
                continue;
            }
            match Repo::discover(root) {
                Ok(Some(r)) if same(r.root(), root) => repos.push(Arc::new(r)),
                Ok(_) => tracing::debug!("mapped directory {} is not a git root", root.display()),
                Err(e) => tracing::debug!("mapped directory {}: {}", root.display(), e.message),
            }
        }
        repos.sort_by(|a, b| a.root().cmp(b.root()));
        let roots: Vec<&Path> = repos.iter().map(|r| r.root()).collect();
        let primary = innermost(&roots, project_root, false).or((!repos.is_empty()).then_some(0));
        Self { repos, primary }
    }

    /// The linked worktrees of this set that Git removed ([`Repo::is_unregistered_worktree`]). Reads
    /// the disk: call it without holding the lock the set is kept under.
    pub fn unregistered_worktrees(&self) -> Vec<Arc<Repo>> {
        self.repos.iter().filter(|r| r.is_unregistered_worktree()).cloned().collect()
    }

    /// This set without `removed` (the same repositories, not the same paths), keeping the primary
    /// one; `None` when none of them is in it. A removed primary is replaced as a scan would: the
    /// repository of `mapped_root` with Directory Mappings ([`Self::mapped`]), otherwise the first
    /// one ([`Self::discover_roots`]).
    pub fn without(&self, removed: &[Arc<Repo>], mapped_root: Option<&Path>) -> Option<Self> {
        let repos: Vec<Arc<Repo>> =
            self.repos.iter().filter(|r| !removed.iter().any(|x| Arc::ptr_eq(x, r))).cloned().collect();
        if repos.len() == self.repos.len() {
            return None;
        }
        let kept_primary =
            self.primary.and_then(|i| self.repos.get(i)).and_then(|p| repos.iter().position(|r| Arc::ptr_eq(r, p)));
        let roots: Vec<&Path> = repos.iter().map(|r| r.root()).collect();
        let primary = kept_primary
            .or_else(|| mapped_root.and_then(|root| innermost(&roots, root, false)))
            .or((!repos.is_empty()).then_some(0));
        Some(Self { repos, primary })
    }

    /// Worktree roots, sorted.
    pub fn roots(&self) -> Vec<PathBuf> {
        self.repos.iter().map(|r| r.root().to_path_buf()).collect()
    }

    fn new(repos: Vec<Repo>, project_root: &Path) -> Self {
        let repos = deduplicate_repos(repos.into_iter().map(Arc::new).collect());
        let roots: Vec<&Path> = repos.iter().map(|r| r.root()).collect();
        let primary = innermost(&roots, project_root, false).or((!repos.is_empty()).then_some(0));
        Self { repos, primary }
    }

    pub fn is_empty(&self) -> bool {
        self.repos.is_empty()
    }

    pub fn all(&self) -> &[Arc<Repo>] {
        &self.repos
    }

    /// Selects the roots that Update Project operates on. Detached children are
    /// included with their selected superproject and read its updated pointer.
    pub fn project_update_plan(&self, roots: &[Option<PathBuf>]) -> IdeResult<Vec<ProjectUpdateTarget>> {
        let selected: BTreeSet<&Path> = if roots.is_empty() {
            self.repos.iter().map(|repo| repo.root()).collect()
        } else {
            roots
                .iter()
                .map(|root| {
                    match root {
                        Some(root) => self.at_root(root),
                        None => self.primary(),
                    }
                    .map(|repo| repo.root())
                    .ok_or_else(|| IdeError::unavailable("The selected repository is no longer part of the project"))
                })
                .collect::<IdeResult<_>>()?
        };
        let mut parents = BTreeMap::new();
        for parent in &self.repos {
            for path in parent.initialized_submodules().unwrap_or_default() {
                parents.insert(path, parent.root());
            }
        }
        let mut included = BTreeSet::new();
        let mut targets = Vec::new();
        for repo in &self.repos {
            let root = repo.root();
            let parent = parents.get(root).copied();
            let is_selected = selected.contains(root);
            if !is_selected && !parent.is_some_and(|p| included.contains(p)) {
                continue;
            }
            let (branch, head) = repo.head()?;
            let detached_submodule = branch.is_none() && head.is_some() && parent.is_some();
            if is_selected || detached_submodule {
                included.insert(root);
                targets.push(ProjectUpdateTarget {
                    root: root.into(),
                    parent: parent.map(Into::into),
                    detached_submodule,
                });
            }
        }
        Ok(targets)
    }

    /// The repository of the project root, else the first one.
    pub fn primary(&self) -> Option<&Arc<Repo>> {
        self.primary.map(|i| &self.repos[i])
    }

    /// The innermost repository containing `path` (a file or folder). A nested repository's
    /// root is an entry of the enclosing repository (a submodule or untracked folder there), so
    /// it belongs to that one; to the repository itself only when nothing encloses it.
    pub fn for_path(&self, path: &Path) -> Option<&Arc<Repo>> {
        let roots: Vec<&Path> = self.repos.iter().map(|r| r.root()).collect();
        let found = innermost(&roots, path, true).or_else(|| {
            // Another spelling of the same location (symlinks, /var vs /private/var).
            let canon = ide_core::canonicalize(path).ok()?;
            let roots: Vec<PathBuf> =
                roots.iter().map(|r| ide_core::canonicalize(r).unwrap_or_else(|_| r.to_path_buf())).collect();
            innermost(&roots.iter().map(PathBuf::as_path).collect::<Vec<_>>(), &canon, true)
        });
        found.map(|i| &self.repos[i])
    }

    /// The repository whose worktree root is `root` (the repository a repository-scoped
    /// command was given).
    pub fn at_root(&self, root: &Path) -> Option<&Arc<Repo>> {
        self.repos.iter().find(|r| r.root() == root).or_else(|| {
            let canon = ide_core::canonicalize(root).ok()?;
            self.repos.iter().find(|r| ide_core::canonicalize(r.root()).is_ok_and(|r| r == canon))
        })
    }

    /// `paths` grouped by the repository each belongs to (paths outside every repository are dropped).
    pub fn group(&self, paths: &[PathBuf]) -> Vec<(Arc<Repo>, Vec<PathBuf>)> {
        let mut out: Vec<(Arc<Repo>, Vec<PathBuf>)> = Vec::new();
        for p in paths {
            let Some(repo) = self.for_path(p) else { continue };
            match out.iter_mut().find(|(r, _)| Arc::ptr_eq(r, repo)) {
                Some((_, list)) => list.push(p.clone()),
                None => out.push((repo.clone(), vec![p.clone()])),
            }
        }
        out
    }

    /// Changes of every repository. A nested repository reports its own files, so the
    /// enclosing one's "untracked folder" entry for it, and its entries inside it, are dropped. A repository that cannot
    /// be read (e.g. deleted since the last scan) is left out; fails only when all fail.
    ///
    /// The reads go through [`Backend`], the Changes-view surface — repositories of a
    /// future second backend slot in here once `Repos` learns to hold them.
    pub fn status(&self) -> IdeResult<Vec<FileStatus>> {
        self.read_status(self.all_status_groups(), |repo, _| (repo as &dyn Backend).status())
    }

    /// Ignored entries for the staging tree. Commit and status consumers read the regular status.
    pub fn ignored_files(&self) -> IdeResult<Vec<FileStatus>> {
        self.read_status(self.all_status_groups(), |repo, _| repo.ignored_files())
    }

    fn all_status_groups(&self) -> Vec<(Arc<Repo>, Vec<PathBuf>)> {
        self.repos.iter().map(|repo| (repo.clone(), Vec::new())).collect()
    }

    /// [`status`](Self::status) for `paths` only. A repository root requests that repository's
    /// full status as well as its entry in the enclosing repository (e.g. a submodule).
    /// Other paths go to their innermost repository.
    pub fn status_paths(&self, paths: &[PathBuf]) -> IdeResult<Vec<FileStatus>> {
        self.read_status(self.status_groups(paths), |repo, mine| (repo as &dyn Backend).status_paths(mine))
    }

    /// A root supersedes other pathspecs for the same repository in this batch.
    fn status_groups(&self, paths: &[PathBuf]) -> Vec<(Arc<Repo>, Vec<PathBuf>)> {
        let mut groups = self.group(paths);
        let mut whole = Vec::new();
        for (owner, mine) in &groups {
            for path in mine {
                // Resolve aliases only when for_path needed its canonical fallback. An ordinary
                // watcher batch should not pay for a realpath on every changed file.
                let root = if path.starts_with(owner.root()) {
                    self.repos.iter().find(|r| r.root() == path)
                } else {
                    self.at_root(path)
                };
                whole.extend(root);
            }
        }
        for own in whole {
            let root = own.root().to_path_buf();
            match groups.iter_mut().find(|(r, _)| Arc::ptr_eq(r, own)) {
                Some((_, list)) => *list = vec![root],
                None => groups.push((own.clone(), vec![root])),
            }
        }
        groups
    }

    /// A nested repository reports its own files. When a repository cannot be read,
    /// the operation can still display the other repositories' results.
    fn read_status(
        &self,
        groups: Vec<(Arc<Repo>, Vec<PathBuf>)>,
        status: impl Fn(&Repo, &[PathBuf]) -> IdeResult<Vec<FileStatus>>,
    ) -> IdeResult<Vec<FileStatus>> {
        let mut out = Vec::new();
        let mut first_error = None;
        let mut read = 0;
        for (repo, mine) in groups {
            // A worktree deleted under the project: skipped (logged once) until it is back.
            if repo.check_valid().is_err() {
                continue;
            }
            let nested: Vec<&Path> = self
                .repos
                .iter()
                .map(|r| r.root())
                .filter(|r| *r != repo.root() && r.starts_with(repo.root()))
                .collect();
            let status = match status(&repo, &mine) {
                Ok(status) => {
                    read += 1;
                    status
                }
                Err(e) => {
                    tracing::warn!("git status of {}: {e}", repo.root().display());
                    first_error.get_or_insert(e);
                    continue;
                }
            };
            // A file belongs to its innermost repository: the nested one reports what lies
            // inside it, including files the enclosing one still tracks there (#4990).
            out.extend(status.into_iter().filter(|f| {
                let skipped_root =
                    matches!(f.unstaged, Some(crate::ChangeKind::Untracked | crate::ChangeKind::Ignored))
                        && nested.iter().any(|n| f.path.0 == *n);
                let in_nested = nested.iter().any(|n| f.path.0 != *n && f.path.0.starts_with(n));
                !skipped_root && !in_nested
            }));
        }
        match first_error {
            Some(e) if read == 0 => Err(e),
            _ => Ok(out),
        }
    }
}

/// Index of the innermost of `roots` containing `path`. With `strict`, a root equal to
/// `path` counts only when no other root contains it.
fn innermost(roots: &[&Path], path: &Path, strict: bool) -> Option<usize> {
    let best = |strict: bool| {
        roots
            .iter()
            .enumerate()
            .filter(|(_, r)| path.starts_with(r) && !(strict && **r == path))
            .max_by_key(|(_, r)| r.as_os_str().len())
            .map(|(i, _)| i)
    };
    best(strict).or_else(|| best(false))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    fn git_init(dir: &Path) {
        std::fs::create_dir_all(dir).unwrap();
        let ok = Command::new("git").args(["init", "-q"]).current_dir(dir).status().is_ok_and(|s| s.success());
        assert!(ok, "git init in {}", dir.display());
    }

    fn git(dir: &Path, args: &[&str]) {
        let ok = Command::new("git")
            .args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"])
            .args(args)
            .current_dir(dir)
            .status()
            .is_ok_and(|s| s.success());
        assert!(ok, "git {args:?}");
    }

    #[test]
    fn searched_matches_what_discover_finds() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        git_init(&root);
        let dirs = ["a", "a/b/c/d", "a/b/c/d/e", ".hidden/x", "vendor/x", "skipped/x", "a/skipped/x"];
        for dir in dirs {
            git_init(&root.join(dir));
        }
        let skip = |p: &Path| p.file_name().is_some_and(|n| n == "skipped");
        let found = Repos::discover(&root, &skip).unwrap().roots();
        for dir in dirs {
            let dir = root.join(dir);
            assert_eq!(Repos::searched(&root, &dir, &skip), found.contains(&dir), "{}", dir.display());
        }
        assert!(!Repos::searched(&root, &root, &skip), "the project root itself is no nested repository");
    }

    #[test]
    fn unignored_discovery_uses_each_enclosing_repositorys_rules() {
        let tmp = tempfile::tempdir().unwrap();
        let workspace = ide_core::canonicalize(tmp.path()).unwrap();
        let root = workspace.join("project");
        let middle = root.join("middle");
        let kept = middle.join("kept");
        let ignored = middle.join("local-cache/private");
        let excluded = middle.join("local-exclude");
        for repo in [&root, &middle, &kept, &ignored, &excluded] {
            git_init(repo);
        }
        std::fs::write(root.join(".gitignore"), "/middle/kept/\n").unwrap();
        std::fs::write(middle.join(".gitignore"), "/local-cache/\n").unwrap();
        std::fs::write(middle.join(".git/info/exclude"), "/local-exclude/\n").unwrap();

        let expected = [root.clone(), middle.clone(), kept.clone()];
        assert_eq!(Repos::discover_unignored(&root, &|_| false).unwrap().roots(), expected);
        assert_eq!(Repos::discover_unignored(&workspace, &|_| false).unwrap().roots(), expected);
        assert_eq!(Repos::discover(&root, &|_| false).unwrap().roots(), [root, middle, kept, ignored, excluded]);
    }

    #[test]
    fn ignored_files_use_git_rules_without_listing_other_repositories_twice() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        let nested = root.join("nested");
        git_init(&root);
        git_init(&nested);
        std::fs::write(root.join(".gitignore"), "*.tmp\n!visible.tmp\ncache/\nnested/\n").unwrap();
        std::fs::write(root.join(".git/info/exclude"), "/private.txt\n").unwrap();
        std::fs::write(nested.join(".gitignore"), "/nested-private.txt\n").unwrap();
        std::fs::create_dir(root.join("cache")).unwrap();
        std::fs::create_dir(root.join("plain-folder")).unwrap();
        for path in [
            "space name.tmp",
            "visible.tmp",
            "tracked.tmp",
            "cache/child.txt",
            "plain-folder/child.tmp",
            "private.txt",
            "nested/nested-private.txt",
        ] {
            std::fs::write(root.join(path), "fixture\n").unwrap();
        }
        assert!(
            Command::new("git").args(["add", "-f", "--", "tracked.tmp"]).current_dir(&root).status().unwrap().success()
        );
        let repos = Repos::discover(&root, &|_| false).unwrap();
        let files = repos.ignored_files().unwrap();
        assert!(files.iter().all(|file| file.unstaged == Some(crate::ChangeKind::Ignored) && file.staged.is_none()));
        let listed: BTreeSet<_> = files.iter().map(|file| (file.path.0.clone(), file.rel_path.as_str())).collect();
        assert_eq!(
            listed,
            BTreeSet::from([
                (root.join("cache"), "cache/"),
                (root.join("plain-folder/child.tmp"), "plain-folder/child.tmp"),
                (root.join("private.txt"), "private.txt"),
                (root.join("space name.tmp"), "space name.tmp"),
                (nested.join("nested-private.txt"), "nested-private.txt"),
            ])
        );
        assert!(repos.status().unwrap().iter().all(|file| file.unstaged != Some(crate::ChangeKind::Ignored)));
    }

    #[test]
    fn directory_mappings_exclude_and_add_repositories() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap().join("project");
        let outside = root.parent().unwrap().join("sdk");
        git_init(&root);
        git_init(&root.join("app"));
        git_init(&root.join("reference-sdk"));
        git_init(&root.join("a/b/c/d/deep"));
        git_init(&outside);

        let detected = Repos::discover(&root, &|_| false).unwrap();
        let mapped =
            detected.mapped(&[root.join("reference-sdk")], &[outside.clone(), root.join("a/b/c/d/deep")], &root);
        let roots: Vec<&Path> = mapped.all().iter().map(|r| r.root()).collect();
        assert_eq!(roots, [root.as_path(), &root.join("a/b/c/d/deep"), &root.join("app"), &outside]);
        assert_eq!(mapped.primary().unwrap().root(), root);
        // The excluded repository's files belong to the enclosing one again.
        assert_eq!(mapped.for_path(&root.join("reference-sdk/lib.rs")).unwrap().root(), root);

        // The project root excluded: only the other repositories remain; a folder that is no
        // repository root is not added.
        let without_root = detected.mapped(std::slice::from_ref(&root), &[root.join("a")], &root);
        let roots: Vec<&Path> = without_root.all().iter().map(|r| r.root()).collect();
        assert_eq!(roots, [&root.join("app"), &root.join("reference-sdk")]);
        assert!(without_root.for_path(&root.join("README.md")).is_none());
    }

    #[test]
    fn finds_nested_repositories_and_routes_paths() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        git_init(&root);
        git_init(&root.join("services/api"));
        git_init(&root.join("web"));
        git_init(&root.join("node_modules/dep"));
        git_init(&root.join(".cache/repo"));
        std::fs::write(root.join("services/api/main.rs"), "fn main() {}").unwrap();
        std::fs::write(root.join("README.md"), "x").unwrap();

        let repos = Repos::discover(&root, &|_| false).unwrap();
        let roots: Vec<&Path> = repos.all().iter().map(|r| r.root()).collect();
        assert_eq!(roots, [root.as_path(), &root.join("services/api"), &root.join("web")]);
        assert_eq!(repos.primary().unwrap().root(), root);
        assert_eq!(repos.for_path(&root.join("services/api/main.rs")).unwrap().root(), root.join("services/api"));
        assert_eq!(repos.for_path(&root.join("services/other.txt")).unwrap().root(), root);
        // A nested root is the enclosing repository's entry (submodule / untracked folder).
        assert_eq!(repos.for_path(&root.join("services/api")).unwrap().root(), root);
        assert_eq!(repos.for_path(&root).unwrap().root(), root);
        assert_eq!(repos.at_root(&root.join("services/api")).unwrap().root(), root.join("services/api"));
        assert!(repos.at_root(&root.join("services")).is_none());

        let status = repos.status().unwrap();
        let paths: Vec<String> =
            status.iter().map(|f| f.path.0.strip_prefix(&root).unwrap().to_string_lossy().replace('\\', "/")).collect();
        assert!(paths.contains(&"README.md".to_owned()), "{paths:?}");
        assert!(paths.contains(&"services/api/main.rs".to_owned()), "{paths:?}");
        assert!(
            !paths.iter().any(|p| p.trim_end_matches('/') == "web"),
            "nested root is not an untracked folder: {paths:?}"
        );

        let groups = repos.group(&[root.join("README.md"), root.join("services/api/main.rs"), root.join("web/x")]);
        assert_eq!(groups.len(), 3);
        assert_eq!(groups[1].1, [root.join("services/api/main.rs")]);

        let skipped = Repos::discover(&root, &|p| p.ends_with("services")).unwrap();
        assert_eq!(skipped.all().len(), 2);
    }

    /// A workspace: members in repositories of their own (one with a nested repository, not a
    /// submodule), a plain folder, and a member that is a subfolder of a bigger repository; the
    /// container's agent folder links to each member and must not add a repository again.
    #[cfg(unix)]
    #[test]
    fn workspace_members_bring_their_repositories_once() {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let (api, web, plain, mono) = (base.join("api"), base.join("web"), base.join("plain"), base.join("mono"));
        git_init(&api);
        git_init(&api.join("libs/sdk"));
        git_init(&web);
        std::fs::create_dir_all(&plain).unwrap();
        git_init(&mono);
        let docs = mono.join("docs");
        std::fs::create_dir_all(&docs).unwrap();
        let container = base.join("ws");
        let links = container.join(".openidea/agent-root");
        std::fs::create_dir_all(&links).unwrap();
        for (name, target) in [("api", &api), ("web", &web), ("plain", &plain), ("docs", &docs)] {
            std::os::unix::fs::symlink(target, links.join(name)).unwrap();
            // A link elsewhere in the container: never followed either.
            std::os::unix::fs::symlink(target, container.join(name)).unwrap();
        }

        let roots = [container.clone(), api.clone(), web.clone(), plain.clone(), docs.clone()];
        let repos = Repos::discover_roots(&roots, &|_| false).unwrap();
        let found: Vec<&Path> = repos.all().iter().map(|r| r.root()).collect();
        assert_eq!(found, [api.as_path(), &api.join("libs/sdk"), &mono, &web]);
        let file = api.join("libs/sdk/lib.rs");
        assert_eq!(repos.for_path(&file).unwrap().root(), api.join("libs/sdk"), "a nested file is its own repo's");
        assert_eq!(repos.for_path(&docs.join("a.md")).unwrap().root(), mono, "a subfolder member is its repo's");
        assert!(repos.for_path(&plain.join("x")).is_none());
    }

    /// A workspace member's git-ignored clone of a dependency is not a VCS root (#13774): the
    /// Git Log shows the project's repositories, not every repository under its dependencies.
    #[test]
    fn workspace_scan_skips_a_git_ignored_dependency_repository() {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let (project, dep, kept) =
            (base.join("project"), base.join("project/third-party/lib"), base.join("project/tools/gen"));
        git_init(&project);
        git_init(&dep);
        git_init(&kept);
        std::fs::write(project.join(".gitignore"), "/third-party/\n").unwrap();

        let repos = Repos::discover_roots(std::slice::from_ref(&project), &|_| false).unwrap();
        assert_eq!(
            repos.roots(),
            [project.clone(), kept.clone()],
            "the ignored dependency clone is not a root; a tracked nested one is"
        );
        assert_eq!(Repos::discover(&project, &|_| false).unwrap().roots(), [project, dep, kept]);
    }

    /// A folder the enclosing repository still tracks became a repository of its own: both
    /// report its files, and each file must be listed once, by its innermost repository (#4990).
    #[test]
    fn a_file_of_a_nested_repository_is_listed_once() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        git_init(&root);
        std::fs::create_dir_all(root.join("web")).unwrap();
        std::fs::write(root.join("web/page.html"), "v1").unwrap();
        git(&root, &["add", "."]);
        git(&root, &["commit", "-qm", "init"]);
        git_init(&root.join("web"));
        std::fs::write(root.join("web/page.html"), "v2").unwrap();
        std::fs::write(root.join("README.md"), "x").unwrap();

        let repos = Repos::discover(&root, &|_| false).unwrap();
        assert_eq!(repos.all().len(), 2);
        for status in [repos.status().unwrap(), repos.status_paths(&[root.join("web/page.html")]).unwrap()] {
            let page: Vec<_> = status.iter().filter(|f| f.path.0 == root.join("web/page.html")).collect();
            assert_eq!(page.len(), 1, "{status:?}");
            assert_eq!(page[0].rel_path, "page.html", "listed by the nested repository");
        }
    }

    /// A repository-scoped refresh asks for a repository's root. A nested repository's root is an
    /// entry of the enclosing one, yet the read must still bring the nested repository's own changes,
    /// the same rows the full status lists below that root: a submodule, a checkout in an untracked
    /// folder, and a folder the enclosing repository still tracks (#4990); alone, and together with
    /// the enclosing repository. The submodule's own entry is the enclosing repository's row.
    #[test]
    fn a_nested_repository_root_reads_that_repository() {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let (root, library) = (base.join("project"), base.join("library"));
        git_init(&library);
        std::fs::write(library.join("lib.rs"), "v1").unwrap();
        git(&library, &["add", "."]);
        git(&library, &["commit", "-qm", "init"]);
        git_init(&root);
        std::fs::create_dir_all(root.join("web")).unwrap();
        std::fs::write(root.join("web/page.html"), "v1").unwrap();
        git(&root, &["add", "."]);
        git(&root, &["commit", "-qm", "init"]);
        let url = library.to_str().unwrap();
        git(&root, &["-c", "protocol.file.allow=always", "submodule", "add", "-q", "--", url, "modules/library"]);
        git(&root, &["commit", "-qm", "submodule"]);
        git_init(&root.join("web"));
        git_init(&root.join("scratch/checkout"));

        std::fs::write(root.join("README.md"), "x").unwrap();
        std::fs::write(root.join("modules/library/lib.rs"), "v2").unwrap();
        std::fs::write(root.join("modules/library/new.rs"), "x").unwrap();
        std::fs::write(root.join("web/page.html"), "v2").unwrap();
        std::fs::write(root.join("scratch/checkout/notes.txt"), "x").unwrap();

        let repos = Repos::discover(&root, &|_| false).unwrap();
        assert_eq!(repos.all().len(), 4, "{:?}", repos.all().iter().map(|r| r.root()).collect::<Vec<_>>());
        let nested = [root.join("modules/library"), root.join("scratch/checkout"), root.join("web")];
        // The rows of the repository at `repo`: below its root, outside the other repositories.
        let own = |status: Vec<FileStatus>, repo: &Path| {
            let mut rows: Vec<String> = status
                .iter()
                .filter(|f| {
                    f.path.0 != repo
                        && f.path.0.starts_with(repo)
                        && !nested.iter().any(|n| n != repo && n.starts_with(repo) && f.path.0.starts_with(n))
                })
                .map(|f| format!("{f:?}"))
                .collect();
            rows.sort();
            rows
        };
        for n in &nested {
            let status = repos.status().unwrap();
            assert!(status.iter().any(|f| f.path.0 != *n && f.path.0.starts_with(n)), "{status:?}");
            assert_eq!(own(repos.status_paths(std::slice::from_ref(n)).unwrap(), n), own(status, n));
            // Refreshed together with the enclosing repository, in either order.
            for both in [[root.clone(), n.clone()], [n.clone(), root.clone()]] {
                let scoped = repos.status_paths(&both).unwrap();
                for repo in &both {
                    assert_eq!(own(scoped.clone(), repo), own(repos.status().unwrap(), repo), "{both:?}");
                }
            }
        }

        // The parent owns the gitlink. A scoped refresh must include its row alongside the
        // nested files, and stop returning it once the submodule is clean.
        let sub = &nested[0];
        git(sub, &["add", "."]);
        git(sub, &["commit", "-qm", "updated library"]);
        std::fs::write(sub.join("lib.rs"), "v3").unwrap();
        git(sub, &["add", "lib.rs"]);
        let scoped = repos.status_paths(std::slice::from_ref(sub)).unwrap();
        assert!(scoped.iter().any(|f| f.path.0 == *sub && f.rel_path == "modules/library"), "{scoped:?}");
        assert!(scoped.iter().any(|f| f.rel_path == "lib.rs" && f.staged.is_some()), "{scoped:?}");
        assert_eq!(own(scoped, sub), own(repos.status().unwrap(), sub));
        #[cfg(unix)]
        {
            let alias = base.join("alias");
            std::os::unix::fs::symlink(&root, &alias).unwrap();
            let scoped = repos.status_paths(&[alias.join("modules/library")]).unwrap();
            assert_eq!(own(scoped, sub), own(repos.status().unwrap(), sub));
        }
        git(sub, &["reset", "--hard", "-q", "HEAD^"]);
        let clean = repos.status_paths(std::slice::from_ref(sub)).unwrap();
        assert!(clean.is_empty(), "{clean:?}");
    }

    /// The enclosing repository's own refresh still reads that repository alone.
    #[test]
    fn a_repository_root_with_nested_repositories_reads_that_repository_alone() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        git_init(&root);
        git_init(&root.join("nested"));
        let repos = Repos::discover(&root, &|_| false).unwrap();
        assert_eq!(repos.all().len(), 2);
        let read: Vec<(PathBuf, Vec<PathBuf>)> = repos
            .status_groups(&[root.clone(), root.join("a.txt")])
            .into_iter()
            .map(|(r, paths)| (r.root().to_path_buf(), paths))
            .collect();
        assert_eq!(read, [(root.clone(), vec![root.clone()])]);
    }

    #[test]
    fn side_by_side_repositories_without_an_enclosing_one() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        git_init(&root.join("a"));
        git_init(&root.join("b"));
        let repos = Repos::discover(&root, &|_| false).unwrap();
        assert_eq!(repos.all().len(), 2);
        assert_eq!(repos.primary().unwrap().root(), root.join("a"), "the first when none contains the project root");
        assert!(repos.for_path(&root.join("c.txt")).is_none());
    }

    #[cfg(unix)]
    #[test]
    fn discovers_symlinked_repositories_without_recursing_or_duplicating() {
        use std::os::unix::fs::symlink;

        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let real = base.join("real");
        let (api, web, container, inside) =
            (real.join("api"), real.join("web"), real.join("container"), real.join("container/deep"));
        git_init(&api);
        std::fs::write(api.join("main.rs"), "fn main() {}\n").unwrap();
        git(&api, &["add", "."]);
        git(&api, &["commit", "-qm", "init"]);
        std::fs::write(api.join("main.rs"), "fn main() { println!(\"hi\"); }\n").unwrap();
        std::fs::write(api.join("extra.txt"), "untracked\n").unwrap();

        git_init(&web);
        std::fs::write(web.join("index.html"), "<h1>v1</h1>\n").unwrap();
        git(&web, &["add", "."]);
        git(&web, &["commit", "-qm", "init"]);
        std::fs::write(web.join("index.html"), "<h1>v2</h1>\n").unwrap();

        // A non-repo directory containing a nested repo: linking to `container` must not crawl into `deep`.
        git_init(&inside);

        let workspace = base.join("workspace");
        std::fs::create_dir_all(workspace.join("group")).unwrap();
        symlink(&api, workspace.join("api")).unwrap();
        // A second symlink to the same repository: deduplicated deterministically.
        symlink(&api, workspace.join("api-alias")).unwrap();
        // A symlink nested below a real folder inside the workspace.
        symlink(&web, workspace.join("group/web")).unwrap();
        // A symlink to a non-repo container: not descended into.
        symlink(&container, workspace.join("linked-container")).unwrap();
        // A circular symlink back to the workspace and a dangling symlink: ignored safely.
        symlink(&workspace, workspace.join("self-loop")).unwrap();
        symlink(base.join("does-not-exist"), workspace.join("dangling")).unwrap();
        // A real repository inside the workspace plus a symlink to it: the real path wins.
        let local = workspace.join("local");
        git_init(&local);
        symlink(&local, workspace.join("a-local-link")).unwrap();

        let repos = Repos::discover(&workspace, &|_| false).unwrap();
        let found: Vec<&Path> = repos.all().iter().map(|r| r.root()).collect();
        assert_eq!(found, [workspace.join("api").as_path(), &workspace.join("group/web"), &local]);

        let status = repos.status().unwrap();
        let paths: BTreeSet<String> = status
            .iter()
            .map(|f| f.path.0.strip_prefix(&workspace).unwrap().to_string_lossy().replace('\\', "/"))
            .collect();
        assert_eq!(
            paths,
            BTreeSet::from(["api/extra.txt".into(), "api/main.rs".into(), "group/web/index.html".into()])
        );
        assert_eq!(repos.for_path(&workspace.join("api/main.rs")).unwrap().root(), workspace.join("api"));
        assert_eq!(
            repos.for_path(&workspace.join("group/web/index.html")).unwrap().root(),
            workspace.join("group/web")
        );

        // A symlink to a linked git worktree is discovered too.
        let wt = real.join("api-wt");
        git(&api, &["worktree", "add", "-q", "-b", "feature", wt.to_str().unwrap()]);
        symlink(&wt, workspace.join("api-wt")).unwrap();
        let repos = Repos::discover(&workspace, &|_| false).unwrap();
        let found: Vec<&Path> = repos.all().iter().map(|r| r.root()).collect();
        assert_eq!(
            found,
            [workspace.join("api").as_path(), &workspace.join("api-wt"), &workspace.join("group/web"), &local,]
        );

        // `discover_unignored` skips symlinked repositories matched by the enclosing repo's `.gitignore`.
        git_init(&workspace);
        std::fs::write(workspace.join(".gitignore"), "api-wt\n").unwrap();
        let unignored = Repos::discover_unignored(&workspace, &|_| false).unwrap();
        let found: Vec<&Path> = unignored.all().iter().map(|r| r.root()).collect();
        assert!(!found.contains(&workspace.join("api-wt").as_path()), "{found:?}");
        assert!(found.contains(&workspace.join("api").as_path()), "{found:?}");
    }

    #[test]
    fn unignored_discovery_reads_sparse_skip_worktree_gitignore_from_index() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        git_init(&root);
        std::fs::write(root.join(".gitignore"), "/ignored-sub/\n").unwrap();
        git(&root, &["add", ".gitignore"]);
        git(&root, &["commit", "-qm", "init"]);

        // Enable sparse checkout and mark `.gitignore` skip-worktree, then remove it from disk:
        // `discover_unignored` must still load the index in sparse checkouts and honor it.
        git(&root, &["config", "core.sparseCheckout", "true"]);
        git(&root, &["update-index", "--skip-worktree", ".gitignore"]);
        std::fs::remove_file(root.join(".gitignore")).unwrap();

        let kept = root.join("kept");
        let ignored = root.join("ignored-sub/nested");
        git_init(&kept);
        git_init(&ignored);

        let found = Repos::discover_unignored(&root, &|_| false).unwrap().roots();
        assert_eq!(found, [root, kept]);
    }

    #[test]
    fn stale_worktree_is_marked_stale_and_skipped_on_subsequent_refreshes() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        git_init(&root);
        std::fs::write(root.join("README.md"), "hello\n").unwrap();
        git(&root, &["add", "."]);
        git(&root, &["commit", "-qm", "init"]);

        let wt = root.join("wt").join("mod").join("stale-wt");
        git(&root, &["worktree", "add", "-q", "-b", "stale-wt", wt.to_str().unwrap()]);

        let repos = Repos::discover(&root, &|_| false).unwrap();
        assert_eq!(repos.all().len(), 2);
        for r in repos.all() {
            r.set_execution_allowed(true);
            assert!(!r.is_stale());
        }
        let wt_repo = repos.at_root(&wt).unwrap().clone();
        let main_repo = repos.at_root(&root).unwrap().clone();

        // Move the worktree's git metadata dir away (a stale worktree, #5514).
        let wt_git_dir = wt_repo.metadata_dirs().unwrap()[0].clone();
        let moved = wt_git_dir.with_extension("moved");
        std::fs::rename(&wt_git_dir, &moved).unwrap();
        std::fs::write(root.join("dirty.txt"), "changed\n").unwrap();

        // First status refresh detects the stale worktree, marks it stale, and still returns healthy repo changes.
        let status = repos.status().unwrap();
        assert!(wt_repo.is_stale(), "stale worktree must be marked stale after first failed refresh");
        assert!(!main_repo.is_stale(), "healthy enclosing repo must stay active");
        assert!(status.iter().any(|f| f.rel_path == "dirty.txt"), "{status:?}");

        // Subsequent refreshes must skip the stale worktree without invoking its status callback again.
        let called_roots = std::cell::RefCell::new(Vec::new());
        let second = repos
            .read_status(repos.all_status_groups(), |r, _| {
                called_roots.borrow_mut().push(r.root().to_path_buf());
                (r as &dyn Backend).status()
            })
            .unwrap();
        assert_eq!(called_roots.into_inner(), vec![root.clone()], "stale worktree must not be retried");
        assert!(second.iter().any(|f| f.rel_path == "dirty.txt"), "{second:?}");

        // Querying paths solely inside the stale worktree also degrades cleanly without erroring or retrying.
        let wt_paths = repos.status_paths(&[wt.join("README.md")]).unwrap();
        assert!(wt_paths.is_empty());

        // Once the metadata is back (`git worktree repair`, a drive reconnected), the worktree is read again.
        std::fs::rename(&moved, &wt_git_dir).unwrap();
        std::fs::write(wt.join("wt-dirty.txt"), "changed\n").unwrap();
        let called_roots = std::cell::RefCell::new(Vec::new());
        let third = repos
            .read_status(repos.all_status_groups(), |r, _| {
                called_roots.borrow_mut().push(r.root().to_path_buf());
                (r as &dyn Backend).status()
            })
            .unwrap();
        assert!(!wt_repo.is_stale(), "a restored worktree is no longer stale");
        assert_eq!(called_roots.into_inner(), vec![root.clone(), wt.clone()]);
        assert!(third.iter().any(|f| f.rel_path.ends_with("wt-dirty.txt")), "{third:?}");
    }

    #[test]
    fn retry_drops_only_the_worktrees_git_removed() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        git_init(&root);
        std::fs::write(root.join("a.txt"), "1\n").unwrap();
        git(&root, &["add", "."]);
        git(&root, &["commit", "-qm", "init"]);
        let removed = root.join("removed");
        let deleted = root.join("deleted");
        for (wt, branch) in [(&removed, "removed"), (&deleted, "deleted")] {
            git(&root, &["worktree", "add", "-q", "-b", branch, wt.to_str().unwrap()]);
        }
        let repos = Repos::discover(&root, &|_| false).unwrap();
        assert_eq!(repos.all().len(), 3);
        assert!(repos.without(&repos.unregistered_worktrees(), None).is_none());

        git(&root, &["worktree", "remove", removed.to_str().unwrap()]);
        // Deleted without Git: still registered (prunable), like a worktree whose drive went away.
        std::fs::remove_dir_all(&deleted).unwrap();
        let retried = repos.without(&repos.unregistered_worktrees(), None).unwrap();
        assert_eq!(retried.roots(), [root.clone(), deleted.clone()]);
        assert_eq!(retried.primary().unwrap().root(), root);

        // A locked checkout moved to the old path has a different registration id.
        let other = root.join("other");
        git(&root, &["worktree", "add", "-q", "--detach", other.to_str().unwrap()]);
        git(&root, &["worktree", "move", other.to_str().unwrap(), removed.to_str().unwrap()]);
        git(&root, &["worktree", "lock", removed.to_str().unwrap()]);
        std::fs::rename(&removed, root.join("offline")).unwrap();
        assert!(repos.unregistered_worktrees().is_empty());
        git(&root, &["worktree", "prune", "--expire=now"]);
        let kept = repos.without(&repos.unregistered_worktrees(), None).unwrap();
        assert_eq!(kept.roots(), [root.clone(), removed]);
        assert!(root.join("offline/a.txt").is_file());
    }

    #[test]
    fn retry_removing_from_a_newer_set_keeps_what_that_set_dropped() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        git_init(&root);
        git(&root, &["commit", "-qm", "init", "--allow-empty"]);
        let (removed, other) = (root.join("removed"), root.join("other"));
        for (wt, branch) in [(&removed, "removed"), (&other, "other")] {
            git(&root, &["worktree", "add", "-q", "-b", branch, wt.to_str().unwrap()]);
        }
        let repos = Repos::discover(&root, &|_| false).unwrap();
        git(&root, &["worktree", "remove", removed.to_str().unwrap()]);
        let gone = repos.unregistered_worktrees();
        // A scan published meanwhile, with `other` excluded in Directory Mappings.
        let newer = repos.mapped(std::slice::from_ref(&other), &[], &root);
        assert_eq!(newer.without(&gone, None).unwrap().roots(), std::slice::from_ref(&root));
    }

    #[test]
    fn retry_replaces_a_removed_primary_as_a_workspace_scan_does() {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let init = |dir: &Path| {
            std::fs::create_dir_all(dir).unwrap();
            git_init(dir);
            git(dir, &["commit", "-q", "--allow-empty", "-m", "init"]);
        };
        let (z, b, main) = (base.join("z"), base.join("b"), base.join("main"));
        for dir in [&z, &b, &main] {
            init(dir);
        }
        std::fs::create_dir(z.join("module")).unwrap();
        let wt = base.join("a-wt");
        git(&main, &["worktree", "add", "-q", "-b", "wt", wt.to_str().unwrap()]);
        // A workspace opened at /z/module with /a-wt and /b attached, no Directory Mappings.
        let repos = Repos::discover_roots(&[z.join("module"), wt.clone(), b.clone()], &|_| false).unwrap();
        assert_eq!(repos.primary().unwrap().root(), wt);

        git(&main, &["worktree", "remove", wt.to_str().unwrap()]);
        let retried = repos.without(&repos.unregistered_worktrees(), None).unwrap();
        let scanned = Repos::discover_roots(&[z.join("module"), b.clone()], &|_| false).unwrap();
        assert_eq!(retried.roots(), scanned.roots());
        assert_eq!(retried.primary().unwrap().root(), scanned.primary().unwrap().root());
        assert_eq!(retried.primary().unwrap().root(), b);
    }

    #[test]
    fn stale_worktree_directory_deletion_stops_reopening() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        git_init(&root);
        std::fs::write(root.join("a.txt"), "1\n").unwrap();
        git(&root, &["add", "."]);
        git(&root, &["commit", "-qm", "init"]);

        let wt = root.join("wt-gone");
        git(&root, &["worktree", "add", "-q", "-b", "wt-gone", wt.to_str().unwrap()]);
        let wt_repo = Repo::discover(&wt).unwrap().unwrap();
        wt_repo.set_execution_allowed(true);
        assert!(wt_repo.head().is_ok());
        assert!(!wt_repo.is_stale());

        // Delete the worktree directory itself (triggers Windows os error 267 if git CLI is spawned there).
        std::fs::remove_dir_all(&wt).unwrap();
        assert!(wt_repo.head().is_err());
        assert!(wt_repo.is_stale());
        assert!(wt_repo.status().is_err());
        assert!(wt_repo.ignored_files().is_err());
    }

    #[test]
    fn unignored_under_matches_discover_unignored_for_nested_and_flat_workspaces() {
        let tmp = tempfile::tempdir().unwrap();
        let workspace = ide_core::canonicalize(tmp.path()).unwrap();
        let root = workspace.join("project");
        let middle = root.join("middle");
        let kept = middle.join("kept");
        let ignored = middle.join("local-cache/private");
        let excluded = middle.join("local-exclude");
        let sibling = workspace.join("sibling");
        for repo in [&root, &middle, &kept, &ignored, &excluded, &sibling] {
            git_init(repo);
        }
        std::fs::write(root.join(".gitignore"), "/middle/kept/\n").unwrap();
        std::fs::write(middle.join(".gitignore"), "/local-cache/\n").unwrap();
        std::fs::write(middle.join(".git/info/exclude"), "/local-exclude/\n").unwrap();

        let all_from_workspace = Repos::discover(&workspace, &|_| false).unwrap();
        assert_eq!(
            all_from_workspace.unignored_under(&workspace).roots(),
            Repos::discover_unignored(&workspace, &|_| false).unwrap().roots()
        );
        assert_eq!(
            all_from_workspace.unignored_under(&root).roots(),
            Repos::discover_unignored(&root, &|_| false).unwrap().roots()
        );

        // Directory Mappings exclusions stay excluded without re-discovering them.
        let mapped = all_from_workspace.mapped(std::slice::from_ref(&sibling), &[], &workspace);
        assert!(!mapped.unignored_under(&workspace).roots().contains(&sibling));
    }
}
