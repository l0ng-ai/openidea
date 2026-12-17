//! Task worktrees and the changes made in them.

use crate::model::{AgentChange, AgentChanges, AgentChangesView, AgentCommit};
use ide_core::{CancellationToken, IdeError, IdeResult, IpcPath};
use ide_vcs::{ChangeKind, LogQuery, Repo};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::cell::Cell;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, LazyLock};
use std::time::{Duration, UNIX_EPOCH};

/// Serializes slug selection and `git worktree add` per canonical repository root so concurrent
/// parallel task launches never collide on branch/directory names or `.git/config.lock`.
static WORKTREE_REPO_LOCKS: LazyLock<Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn repo_worktree_lock(canon_repo: &Path) -> Arc<Mutex<()>> {
    WORKTREE_REPO_LOCKS.lock().entry(canon_repo.to_path_buf()).or_insert_with(|| Arc::new(Mutex::new(()))).clone()
}

pub(crate) struct Created {
    #[cfg_attr(not(test), allow(dead_code))]
    pub path: PathBuf,
    pub cwd: PathBuf,
    pub branch: String,
    pub base: String,
    pub base_commit: String,
}

const OWNERSHIP_MARKER: &str = "openidea-worktree.json";
const OWNERSHIP_TAG: &str = "openidea-agent";

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorktreeOwnership {
    owner: String,
    task_id: String,
    worktree_root: PathBuf,
    repo_root: PathBuf,
    /// The project the task was created in: the manager's task store is keyed by it, which
    /// differs from `repo_root` when the project is a subfolder of the repository. Markers
    /// written before the field existed have none and fall back to the repo root.
    #[serde(default)]
    project_root: Option<PathBuf>,
}

/// Returns the canonical root of the Git repository containing `project_root`, if any.
pub fn canonical_repo_root(project_root: &Path) -> IdeResult<Option<PathBuf>> {
    match Repo::discover(project_root)? {
        Some(repo) => Ok(Some(ide_core::canonicalize(repo.root())?)),
        None => Ok(None),
    }
}

/// The repository of `path`, free to execute: the host runs every agent command that
/// reaches a repository only in a trusted project.
fn discover(path: &Path) -> IdeResult<Option<Repo>> {
    let repo = Repo::discover(path)?;
    if let Some(repo) = &repo {
        repo.set_execution_allowed(true);
    }
    Ok(repo)
}

/// Scoped repository cache for one blocking agent operation.
///
/// When the host supplies the project's discovered [`ide_vcs::Repos`] (already honoring
/// Excluded folders and VCS Directory Mappings), calls rooted at that project reuse it in O(1)
/// instead of walking the filesystem up to `MAX_DEPTH` on every `spans_repos` / `TurnRepos::of`
/// query. Fallback discoveries (e.g. isolated worktrees or standalone `AgentManager`) are also
/// memoized for the lifetime of the scope so compound operations like `changed_in_turn` +
/// `turn_previews` never walk twice.
type NestedRepos = (PathBuf, Vec<Arc<Repo>>);

struct RepoScope {
    project: Option<(PathBuf, ide_vcs::Repos)>,
    discovered: HashMap<PathBuf, Option<NestedRepos>>,
}

thread_local! {
    static REPO_SCOPE: std::cell::RefCell<Option<RepoScope>> = const { std::cell::RefCell::new(None) };
}

pub(crate) fn with_known_repos<T>(project: Option<(PathBuf, ide_vcs::Repos)>, f: impl FnOnce() -> T) -> T {
    struct Guard(Option<RepoScope>);
    impl Drop for Guard {
        fn drop(&mut self) {
            REPO_SCOPE.with(|cell| *cell.borrow_mut() = self.0.take());
        }
    }
    let prev = REPO_SCOPE.with(|cell| cell.borrow_mut().replace(RepoScope { project, discovered: HashMap::new() }));
    let _guard = Guard(prev);
    f()
}

fn nested_from_repos(cwd: &Path, found: &ide_vcs::Repos) -> Option<(PathBuf, Vec<Arc<Repo>>)> {
    if found.all().iter().all(|r| cwd.starts_with(r.root())) {
        return None;
    }
    let base = found.all().iter().map(|r| r.root()).filter(|r| cwd.starts_with(r)).max().unwrap_or(cwd).to_path_buf();
    let repos: Vec<Arc<Repo>> = found.all().to_vec();
    for repo in &repos {
        repo.set_execution_allowed(true);
    }
    Some((base, repos))
}

/// The repositories of a project with nested ones (an own `.git` under the project root, not a
/// submodule), with the folder their files are named from: the root of the repository holding
/// `cwd`, else `cwd`. `None` when only the repository holding `cwd` (if any) is there.
/// Repositories in folders the outer one ignores are left out, as their files are.
fn nested_repos(cwd: &Path) -> IdeResult<Option<(PathBuf, Vec<Arc<Repo>>)>> {
    let Ok(cwd) = ide_core::canonicalize(cwd) else { return Ok(None) };
    let cached = REPO_SCOPE.with(|cell| {
        let mut guard = cell.borrow_mut();
        let scope = guard.as_mut()?;
        if let Some(entry) = scope.discovered.get(&cwd) {
            return Some(entry.clone());
        }
        if let Some((project_root, repos)) = &scope.project
            && *project_root == cwd
        {
            let found = repos.unignored_under(&cwd);
            let result = nested_from_repos(&cwd, &found);
            scope.discovered.insert(cwd.clone(), result.clone());
            return Some(result);
        }
        None
    });
    if let Some(result) = cached {
        return Ok(result);
    }
    let found = ide_vcs::Repos::discover_unignored(&cwd, &|_| false)?;
    let result = nested_from_repos(&cwd, &found);
    REPO_SCOPE.with(|cell| {
        if let Some(scope) = cell.borrow_mut().as_mut() {
            scope.discovered.insert(cwd, result.clone());
        }
    });
    Ok(result)
}

/// Reuses the enclosing repository from the host-supplied project `Repos` when `cwd` matches
/// the project root: `Some(Some(repo))` = known single repo, `Some(None)` = known non-git /
/// excluded project root, `None` = no host `Repos` for `cwd` (caller should run `discover`).
fn known_enclosing_repo(cwd: &Path) -> Option<Option<Arc<Repo>>> {
    let canon = ide_core::canonicalize(cwd).ok()?;
    REPO_SCOPE.with(|cell| {
        let guard = cell.borrow();
        let (project_root, repos) = guard.as_ref()?.project.as_ref()?;
        if *project_root != canon {
            return None;
        }
        let repo = repos
            .all()
            .iter()
            .filter(|r| canon.starts_with(r.root()))
            .max_by_key(|r| r.root().as_os_str().len())
            .cloned();
        if let Some(repo) = &repo {
            repo.set_execution_allowed(true);
        }
        Some(repo)
    })
}

/// Whether the project at `cwd` holds repositories nested in it: its changes are each one's.
pub(crate) fn spans_repos(cwd: &Path) -> bool {
    nested_repos(cwd).is_ok_and(|r| r.is_some())
}

/// The repositories a turn's files are in, and the folder those files are named from.
pub(crate) struct TurnRepos {
    pub base: PathBuf,
    pub repos: Vec<Arc<Repo>>,
    /// The project holds nested repositories: each one's `HEAD` is recorded on its own.
    nested: bool,
}

impl TurnRepos {
    pub(crate) fn of(cwd: &Path) -> IdeResult<Option<Self>> {
        if let Some((base, repos)) = nested_repos(cwd)? {
            return Ok(Some(Self { base, repos, nested: true }));
        }
        if let Some(enclosing) = known_enclosing_repo(cwd) {
            return Ok(enclosing.map(|repo| Self {
                base: repo.root().to_path_buf(),
                repos: vec![repo],
                nested: false,
            }));
        }
        Ok(discover(cwd)?.map(|repo| Self {
            base: repo.root().to_path_buf(),
            repos: vec![Arc::new(repo)],
            nested: false,
        }))
    }

    /// The innermost repository holding `path`.
    pub(crate) fn owner(&self, path: &Path) -> Option<&Repo> {
        owning_repo(&self.repos, path)
    }

    /// `repo`'s `HEAD` as the turn `start` began.
    fn head_then<'a>(&self, start: &'a TurnStart, repo: &Repo) -> Option<&'a str> {
        if self.nested { start.heads.get(&root_key(repo.root())) } else { start.head.as_ref() }.map(String::as_str)
    }
}

fn root_key(root: &Path) -> String {
    root.to_string_lossy().into_owned()
}

fn owning_repo<'a>(repos: &'a [Arc<Repo>], path: &Path) -> Option<&'a Repo> {
    repos.iter().map(Arc::as_ref).filter(|r| path.starts_with(r.root())).max_by_key(|r| r.root().as_os_str().len())
}

/// `path` as a task in `base` names it, if it is not in a repository nested below `repo` (that
/// one lists it itself; to `repo` its folder is untracked).
fn nested_rel(base: &Path, repo: &Repo, roots: &[PathBuf], path: &Path) -> Option<String> {
    let rel = path.strip_prefix(base).ok()?;
    if path.is_dir()
        || roots.iter().any(|n| n.as_path() != repo.root() && n.starts_with(repo.root()) && path.starts_with(n))
    {
        return None;
    }
    Some(rel.to_string_lossy().replace('\\', "/"))
}

/// The uncommitted changes in every repository of the project, against each one's `HEAD`.
fn nested_changes(base: &Path, repos: &[Arc<Repo>], touched: Option<&BTreeSet<String>>) -> IdeResult<Vec<AgentChange>> {
    let roots: Vec<PathBuf> = repos.iter().map(|r| r.root().to_path_buf()).collect();
    // Match deletions too: find the owner by path components, not by opening the file.
    // Display paths use slash separators and lossy Unicode (see nested_rel). If a checkout's
    // name cannot round-trip from that representation, keep the full-read fallback.
    let owners = touched
        .filter(|_| {
            roots.iter().all(|root| {
                root.strip_prefix(base).is_ok_and(|rel| base.join(rel.to_string_lossy().replace('\\', "/")) == *root)
            })
        })
        .map(|paths| {
            paths.iter().filter_map(|rel| owning_repo(repos, &base.join(rel)).map(Repo::root)).collect::<BTreeSet<_>>()
        });
    let mut out: Vec<AgentChange> = Vec::new();
    for repo in repos {
        if owners.as_ref().is_some_and(|owners| !owners.contains(repo.root())) {
            continue;
        }
        let listed = match repo.head()?.1 {
            Some(head) => changes(repo.root(), &head)?,
            None => {
                repo.status()?.into_iter().filter(|s| s.path.is_file()).map(|s| added(s.path, s.rel_path)).collect()
            }
        };
        for mut c in listed {
            let Some(rel) = nested_rel(base, repo, &roots, &c.path.0) else { continue };
            if out.iter().any(|o| o.path == c.path) {
                continue;
            }
            c.rel_path = rel;
            c.old_path = None;
            c.repo = Some(IpcPath(repo.root().to_path_buf()));
            out.push(c);
        }
    }
    out.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    Ok(out)
}

fn repo_at(path: &Path) -> IdeResult<Repo> {
    discover(path)?.ok_or_else(|| IdeError::unavailable(format!("{} is not in a git repository", path.display())))
}

/// The current branch (or commit when detached) and its commit.
pub(crate) fn head_of(path: &Path) -> IdeResult<(String, String)> {
    let info = repo_at(path)?.branch_info()?;
    let commit = info.head_commit.ok_or_else(|| IdeError::unavailable("the repository has no commits yet"))?;
    Ok((info.head.unwrap_or_else(|| commit.clone()), commit))
}

/// Metadata for an external linked Git worktree (such as one created by Claude Code under
/// `.claude/worktrees/<name>` or by `git worktree add`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct LinkedWorktree {
    pub main_root: Option<PathBuf>,
    pub branch: Option<String>,
    pub base: Option<String>,
    pub base_commit: Option<String>,
}

/// Whether an external linked worktree's owning repository (the main checkout sharing its
/// `common_dir` and Git config) is trusted.
pub(crate) fn linked_worktree_trusted(
    wt: &LinkedWorktree,
    repo_trust: Option<&(dyn Fn(&Path) -> bool + Send + Sync)>,
) -> bool {
    repo_trust.is_none_or(|check| wt.main_root.as_deref().is_some_and(check))
}

/// Finds the main checkout repository owning `canon_wt_common`, using restricted [`Repo::discover`].
fn main_repo_for_common(proj_repo: Option<Repo>, wt_repo: &Repo, canon_wt_common: &Path) -> Option<Repo> {
    proj_repo
        .filter(|proj| {
            proj.metadata_dirs().ok().and_then(|[_, common]| ide_core::canonicalize(&common).ok()).as_deref()
                == Some(canon_wt_common)
        })
        .or_else(|| {
            let parent = canon_wt_common.parent()?;
            let candidate = Repo::discover(parent).ok().flatten()?;
            let [g, c] = candidate.metadata_dirs().ok()?;
            (ide_core::canonicalize(&g).ok() == ide_core::canonicalize(&c).ok()
                && ide_core::canonicalize(&c).ok().as_deref() == Some(canon_wt_common))
            .then_some(candidate)
        })
        .or_else(|| {
            wt_repo.worktrees().ok()?.into_iter().find_map(|entry| {
                let candidate = Repo::discover(&entry.path).ok().flatten()?;
                let [g, c] = candidate.metadata_dirs().ok()?;
                (ide_core::canonicalize(&g).ok() == ide_core::canonicalize(&c).ok()
                    && ide_core::canonicalize(&c).ok().as_deref() == Some(canon_wt_common))
                .then_some(candidate)
            })
        })
}

/// Inspects `cwd` as a linked Git worktree distinct from `project_root`'s own checkout.
/// Returns `None` when `cwd` is missing, is not in Git, is the main checkout (not a linked
/// worktree), or resolves to the same checkout root as `project_root`.
///
/// Uses restricted [`Repo::discover`] (`execution_allowed = false`) so read-only Git probes
/// never run repository hooks or `core.fsmonitor`.
pub(crate) fn inspect_linked_worktree(project_root: &Path, cwd: &Path) -> Option<LinkedWorktree> {
    if !cwd.is_dir() {
        return None;
    }
    let wt_repo = Repo::discover(cwd).ok().flatten()?;
    let [wt_git_dir, wt_common] = wt_repo.metadata_dirs().ok()?;
    let canon_wt_git_dir = ide_core::canonicalize(&wt_git_dir).ok()?;
    let canon_wt_common = ide_core::canonicalize(&wt_common).ok()?;
    if canon_wt_git_dir == canon_wt_common {
        return None;
    }
    let canon_wt_root = ide_core::canonicalize(wt_repo.root()).ok()?;
    let proj_repo = Repo::discover(project_root).ok().flatten();
    if let Some(ref proj) = proj_repo
        && ide_core::canonicalize(proj.root()).ok().as_ref() == Some(&canon_wt_root)
    {
        return None;
    }
    let (wt_head, wt_head_commit) = wt_repo.head().ok().unwrap_or((None, None));
    let branch = wt_head.or_else(|| wt_head_commit.clone());

    let main_repo = main_repo_for_common(proj_repo, &wt_repo, &canon_wt_common);
    let main_root = main_repo.as_ref().and_then(|r| ide_core::canonicalize(r.root()).ok());

    let (base, base_commit) = if let Some((main_head, main_head_commit)) = main_repo.and_then(|r| r.head().ok()) {
        let base = main_head.or_else(|| main_head_commit.clone());
        let base_commit = match (main_head_commit.as_deref(), wt_head_commit.as_deref()) {
            (Some(main_head), Some(wt_head)) => {
                wt_repo.merge_base(main_head, wt_head).ok().flatten().or_else(|| Some(wt_head.to_owned()))
            }
            (_, wt_head) => wt_head.map(str::to_owned),
        };
        (base, base_commit)
    } else {
        (None, wt_head_commit)
    };

    Some(LinkedWorktree { main_root, branch, base, base_commit })
}

/// If a slash-normalized relative path `rel` points to or inside a Claude Code worktree
/// (`[.claude/worktrees/<name>]` or `<prefix>/.claude/worktrees/<name>[/...]`), returns its
/// relative worktree root (e.g. `.claude/worktrees/agent-abc` or `api/.claude/worktrees/agent-abc`).
pub(crate) fn claude_worktree_rel_root(rel: &str) -> Option<&str> {
    let bytes = rel.as_bytes();
    let needle = ".claude/worktrees/";
    let mut search_from = 0;
    while let Some(pos) = rel[search_from..].find(needle) {
        let start = search_from + pos;
        if start == 0 || bytes[start - 1] == b'/' {
            let prefix = &rel[..start];
            if prefix.split('/').any(|seg| seg == "..") {
                return None;
            }
            let after = start + needle.len();
            let rest = &rel[after..];
            let name_len = rest.find('/').unwrap_or(rest.len());
            let name = &rest[..name_len];
            if !name.is_empty() && name != "." && name != ".." {
                return Some(&rel[..after + name_len]);
            }
            return None;
        }
        search_from = start + 1;
    }
    None
}

/// Extracts `(worktree_name, inner_rel_path)` when a slash-normalized relative path starts with
/// `.claude/worktrees/<name>(/<inner>)?`.
fn leading_claude_worktree_rel(rel: &str) -> Option<(&str, &str)> {
    let rest = rel.strip_prefix(".claude/worktrees/")?;
    let (name, inner) = match rest.find('/') {
        Some(idx) => (&rest[..idx], rest[idx + 1..].trim_start_matches('/')),
        None => (rest, ""),
    };
    if name.is_empty() || name == "." || name == ".." {
        return None;
    }
    Some((name, inner))
}

/// Returns `<name>` if `dir` itself is a `.claude/worktrees/<name>` directory.
fn trailing_claude_worktree_name(dir: &Path) -> Option<String> {
    let norm = dir.to_string_lossy().replace('\\', "/");
    let trimmed = norm.trim_end_matches('/');
    let rel_root = claude_worktree_rel_root(trimmed)?;
    if rel_root.len() != trimmed.len() {
        return None;
    }
    let name = trimmed.rsplit('/').next()?;
    (!name.is_empty() && name != "." && name != "..").then(|| name.to_owned())
}

fn same_worktree_name(a: &str, b: &str) -> bool {
    #[cfg(windows)]
    {
        a.eq_ignore_ascii_case(b)
    }
    #[cfg(not(windows))]
    {
        a == b
    }
}

/// Resolves a tool-reported path against `cwd` (and optional `project_root`) without doubling a
/// project-relative `.claude/worktrees/<name>/...` prefix when `cwd` is itself a Claude worktree.
/// Non-worktree `cwd`s (such as nested repos or cross-project imports) always resolve against `cwd`.
pub(crate) fn resolve_tool_path(project_root: Option<&Path>, cwd: &Path, raw: &Path) -> PathBuf {
    let raw_str = raw.to_string_lossy();
    let is_abs = raw.is_absolute()
        || raw_str.starts_with('/')
        || raw_str.starts_with("\\\\")
        || (raw_str.len() >= 3
            && raw_str.as_bytes()[0].is_ascii_alphabetic()
            && raw_str.as_bytes()[1] == b':'
            && matches!(raw_str.as_bytes()[2], b'/' | b'\\'));
    if is_abs {
        return normalize_lexical(raw);
    }
    let norm = raw_str.replace('\\', "/");
    let clean = norm.strip_prefix("./").unwrap_or(&norm);
    if let Some((wt_name, inner)) = leading_claude_worktree_rel(clean)
        && let Some(cwd_name) = trailing_claude_worktree_name(cwd)
    {
        if same_worktree_name(&cwd_name, wt_name) {
            return if inner.is_empty() { cwd.to_path_buf() } else { normalize_lexical(&cwd.join(inner)) };
        }
        // `cwd` is `<owner>/.claude/worktrees/<cwd_name>`: a sibling `.claude/worktrees/<wt_name>`
        // resolves under `<owner>` rather than nesting inside `cwd`.
        if let Some(owner) = cwd.parent().and_then(Path::parent).and_then(Path::parent)
            && !owner.as_os_str().is_empty()
        {
            return normalize_lexical(&owner.join(clean));
        }
        if let Some(root) = project_root {
            let base_root =
                trailing_claude_worktree_name(root).and_then(|_| root.parent()?.parent()?.parent()).unwrap_or(root);
            if base_root != cwd {
                return normalize_lexical(&base_root.join(clean));
            }
        }
    }
    normalize_lexical(&cwd.join(raw))
}

/// Verifies `candidate` under `canon_base` is a real linked Git worktree whose owning main
/// repository (`common_dir`) is either `canon_base`'s own repository or strictly inside
/// `canon_base`, and passes `repo_trust` if installed. Uses restricted [`Repo::discover`].
fn verify_nested_linked_worktree(
    canon_base: &Path,
    base_repo: Option<&Repo>,
    candidate: &Path,
    repo_trust: Option<&(dyn Fn(&Path) -> bool + Send + Sync)>,
) -> Option<PathBuf> {
    if !candidate.is_dir() {
        return None;
    }
    let canon_wt = ide_core::canonicalize(candidate).ok()?;
    if !canon_wt.starts_with(canon_base) || canon_wt == canon_base {
        return None;
    }
    let wt_repo = Repo::discover(&canon_wt).ok().flatten()?;
    let [git_dir, common_dir] = wt_repo.metadata_dirs().ok()?;
    let canon_git = ide_core::canonicalize(&git_dir).ok()?;
    let canon_common = ide_core::canonicalize(&common_dir).ok()?;
    let canon_repo_root = ide_core::canonicalize(wt_repo.root()).ok()?;
    if canon_git == canon_common || canon_repo_root != canon_wt {
        return None;
    }
    // Confine `common_dir`: reject crafted `.git` pointers targeting repositories outside `base`.
    let base_common = base_repo.and_then(|r| r.metadata_dirs().ok()).and_then(|[_, c]| ide_core::canonicalize(&c).ok());
    let main_root = if base_common.as_deref() == Some(canon_common.as_path()) {
        base_repo.and_then(|r| ide_core::canonicalize(r.root()).ok())
    } else {
        main_repo_for_common(None, &wt_repo, &canon_common)
            .and_then(|r| ide_core::canonicalize(r.root()).ok())
            .filter(|root| root.starts_with(canon_base))
    }?;
    if let Some(check) = repo_trust
        && !check(&main_root)
    {
        return None;
    }
    Some(canon_wt)
}

/// Linked Git worktrees nested under `base` (in `.claude/worktrees/<name>`) referenced by `touched`.
/// Returns `(lexical_root_under_base, canonical_root)` pairs after verifying each candidate
/// resolves strictly inside `base`, belongs to a confined repository, and passes `repo_trust`.
fn nested_claude_worktree_roots(
    base: &Path,
    touched: Option<&BTreeSet<String>>,
    repo_trust: Option<&(dyn Fn(&Path) -> bool + Send + Sync)>,
) -> Vec<(PathBuf, PathBuf)> {
    let Some(touched) = touched else { return Vec::new() };
    let rel_roots: BTreeSet<&str> = touched.iter().filter_map(|p| claude_worktree_rel_root(p)).collect();
    if rel_roots.is_empty() {
        return Vec::new();
    }
    let Ok(canon_base) = ide_core::canonicalize(base) else { return Vec::new() };
    let base_repo = Repo::discover(&canon_base).ok().flatten();
    let mut roots = Vec::new();
    let mut seen = BTreeSet::new();
    for rel_root in rel_roots {
        let candidate = base.join(rel_root);
        let Some(canon_wt) = verify_nested_linked_worktree(&canon_base, base_repo.as_ref(), &candidate, repo_trust)
        else {
            continue;
        };
        if seen.insert(canon_wt.clone()) {
            roots.push((candidate, canon_wt));
        }
    }
    roots
}

/// Reads each nested linked worktree's own changes in restricted Git mode (against its merge-base
/// with the parent repo, or its own `HEAD` / status when unborn), tagging `repo` with the worktree
/// root and `rel_path` relative to `base`.
fn nested_claude_worktree_changes(base: &Path, wt_roots: &[(PathBuf, PathBuf)]) -> IdeResult<Vec<AgentChange>> {
    let canon_base = ide_core::canonicalize(base).unwrap_or_else(|_| base.to_path_buf());
    let mut out = Vec::new();
    for (lexical_wt, canon_wt) in wt_roots {
        let Some(wt_repo) = Repo::discover(canon_wt)? else { continue };
        let base_rev = inspect_linked_worktree(base, canon_wt)
            .and_then(|info| info.base_commit)
            .or_else(|| wt_repo.head().ok().and_then(|(_, h)| h));
        let listed = match base_rev.as_deref() {
            Some(rev) => changes_in_repo(&wt_repo, rev)?,
            None => {
                wt_repo.status()?.into_iter().filter(|s| s.path.is_file()).map(|s| added(s.path, s.rel_path)).collect()
            }
        };
        for mut c in listed {
            if c.path.0.is_dir() {
                continue;
            }
            let old_path = c.old_path.take().and_then(|old| {
                let old_abs = lexical_wt.join(&old);
                rel_in(base, &old_abs).or_else(|_| rel_in(&canon_base, &old_abs)).ok()
            });
            if let Ok(inner) = c.path.0.strip_prefix(canon_wt) {
                c.path = IpcPath(lexical_wt.join(inner));
            }
            let Ok(rel) = rel_in(base, &c.path.0).or_else(|_| rel_in(&canon_base, &c.path.0)) else {
                continue;
            };
            if out.iter().any(|o: &AgentChange| o.path == c.path) {
                continue;
            }
            c.rel_path = rel;
            c.old_path = old_path;
            c.repo = Some(IpcPath(lexical_wt.clone()));
            out.push(c);
        }
    }
    out.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    Ok(out)
}

/// Filters nested Claude worktree changes by `touched`. Whole-worktree attribution applies only
/// when `touched` contains the bare `.claude/worktrees/<name>` root (recorded by `EnterWorktree`);
/// editing a single file inside a pre-existing worktree attributes only that file.
fn filter_worktree_changes(changes: Vec<AgentChange>, touched: Option<&BTreeSet<String>>) -> Vec<AgentChange> {
    let Some(touched) = touched else { return changes };
    let owned_claude_wts: BTreeSet<&str> =
        touched.iter().filter_map(|p| claude_worktree_rel_root(p).filter(|&root| root == p.as_str())).collect();
    changes
        .into_iter()
        .filter(|c| {
            touched.contains(&c.rel_path)
                || c.old_path.as_ref().is_some_and(|old| touched.contains(old))
                || (!owned_claude_wts.is_empty()
                    && c.repo.is_some()
                    && claude_worktree_rel_root(&c.rel_path).is_some_and(|wt| owned_claude_wts.contains(wt)))
        })
        .collect()
}

/// Whether `path` lies syntactically under a `.claude/worktrees/<name>` directory relative to
/// `cwd`'s enclosing repository root (or `cwd`). Lexically normalizes `path` and matches
/// case-insensitively so `..` traversal or case-folded paths cannot bypass confinement.
pub(crate) fn path_under_claude_worktree(cwd: &Path, path: &Path) -> bool {
    let norm = normalize_lexical(path);
    let base = baseline_root(cwd);
    let rel = rel_in(&base, &norm).or_else(|_| rel_in(cwd, &norm));
    rel.ok().is_some_and(|r| claude_worktree_rel_root(&r.to_ascii_lowercase()).is_some())
}

/// Returns the nested linked Git worktree root under `cwd`'s enclosing repository root (or `cwd`)
/// that owns `path`, if `path` lies inside a confined, trusted nested linked worktree (such as
/// `.claude/worktrees/<name>/...`).
pub(crate) fn nested_linked_worktree_for_path(
    cwd: &Path,
    path: &Path,
    repo_trust: Option<&(dyn Fn(&Path) -> bool + Send + Sync)>,
) -> Option<PathBuf> {
    let norm = normalize_lexical(path);
    let base = baseline_root(cwd);
    let (anchor, rel) = match rel_in(&base, &norm) {
        Ok(rel) => (base.as_path(), rel),
        Err(_) => (cwd, rel_in(cwd, &norm).ok()?),
    };
    let rel_root = claude_worktree_rel_root(&rel)?;
    let canon_anchor = ide_core::canonicalize(anchor).ok()?;
    let base_repo = Repo::discover(&canon_anchor).ok().flatten();
    verify_nested_linked_worktree(&canon_anchor, base_repo.as_ref(), &anchor.join(rel_root), repo_trust)
}

/// `HEAD`'s commit in `cwd`, `None` outside a repository or before its first commit.
pub(crate) fn head_commit(cwd: &Path) -> IdeResult<Option<String>> {
    if spans_repos(cwd) {
        return Ok(Some("HEAD".to_owned()));
    }
    match discover(cwd)? {
        Some(repo) => Ok(repo.head()?.1),
        None => Ok(None),
    }
}

#[cfg(test)]
pub(crate) fn create(project_root: &Path, worktrees_dir: &Path, title: &str, base: Option<&str>) -> IdeResult<Created> {
    create_for_task(project_root, worktrees_dir, "", title, base)
}

/// Resolves `base` (or `HEAD` when absent) into `(base_label, commit_sha)`.
pub(crate) fn resolve_base(project_root: &Path, base: Option<&str>) -> IdeResult<(String, String)> {
    let repo = repo_at(project_root)?;
    match base.map(str::trim).filter(|b| !b.is_empty()) {
        Some(b) => {
            let commit =
                repo.merge_base(b, b)?.ok_or_else(|| IdeError::not_found(format!("no branch or revision {b}")))?;
            Ok((b.to_owned(), commit))
        }
        None => head_of(project_root),
    }
}

pub(crate) struct CreateWorktreeOptions<'a> {
    pub task_id: &'a str,
    pub title: &'a str,
    pub slug_suffix: Option<&'a str>,
    pub base: Option<&'a str>,
    pub resolved_base: Option<(&'a str, &'a str)>,
}

/// `git worktree add -b agent/<slug> <dir>/<slug> <base>`.
/// Records an ownership marker in the linked worktree's private `git_dir` and preserves any
/// project-relative subdirectory inside `project_root` when `project_root` is below `repo.root()`.
pub(crate) fn create_for_task(
    project_root: &Path,
    worktrees_dir: &Path,
    task_id: &str,
    title: &str,
    base: Option<&str>,
) -> IdeResult<Created> {
    create_for_task_with_options(
        project_root,
        worktrees_dir,
        CreateWorktreeOptions { task_id, title, slug_suffix: None, base, resolved_base: None },
    )
}

pub(crate) fn create_for_task_with_options(
    project_root: &Path,
    worktrees_dir: &Path,
    opts: CreateWorktreeOptions<'_>,
) -> IdeResult<Created> {
    let repo = repo_at(project_root)?;
    let canon_repo = ide_core::canonicalize(repo.root())?;
    let canon_proj = ide_core::canonicalize(project_root)?;
    let rel_subdir = if canon_proj != canon_repo {
        canon_proj
            .strip_prefix(&canon_repo)
            .map_err(|_| {
                IdeError::invalid(format!(
                    "{} is outside git repository {}",
                    canon_proj.display(),
                    canon_repo.display()
                ))
            })?
            .to_path_buf()
    } else {
        PathBuf::new()
    };
    let (base, base_commit) = match opts.resolved_base {
        Some((b, c)) => (b.to_owned(), c.to_owned()),
        None => resolve_base(project_root, opts.base)?,
    };

    let repo_lock = repo_worktree_lock(&canon_repo);
    let _guard = repo_lock.lock();

    std::fs::create_dir_all(worktrees_dir).map_err(|e| IdeError::internal(e.to_string()))?;
    let branch_exists = |s: &str| {
        let r = format!("refs/heads/agent/{s}");
        repo.merge_base(&r, &r).ok().flatten().is_some()
    };
    let base_slug = slugify_with_suffix(opts.title, opts.slug_suffix);
    let slug = unique_slug(&base_slug, |s| worktrees_dir.join(s).exists() || branch_exists(s));
    let path = worktrees_dir.join(&slug);
    let branch = format!("agent/{slug}");
    repo.add_worktree(&path, &base_commit, Some(&branch))?;

    let canon_wt = match ide_core::canonicalize(&path) {
        Ok(p) => p,
        Err(e) => {
            let _ = repo.remove_worktree(&path, false);
            return Err(e.into());
        }
    };
    let wt_repo = match repo_at(&canon_wt) {
        Ok(r) => r,
        Err(e) => {
            let _ = repo.remove_worktree(&path, false);
            return Err(e);
        }
    };
    let [git_dir, common_dir] = match wt_repo.metadata_dirs() {
        Ok(dirs) => dirs,
        Err(e) => {
            let _ = repo.remove_worktree(&path, false);
            return Err(e);
        }
    };
    if ide_core::canonicalize(&git_dir).ok() == ide_core::canonicalize(&common_dir).ok() {
        let _ = repo.remove_worktree(&path, false);
        return Err(IdeError::internal("linked worktree did not receive a separate git metadata directory"));
    }
    let marker = WorktreeOwnership {
        owner: OWNERSHIP_TAG.to_owned(),
        task_id: opts.task_id.to_owned(),
        worktree_root: canon_wt.clone(),
        repo_root: canon_repo,
        project_root: Some(canon_proj),
    };
    if let Err(e) = serde_json::to_vec_pretty(&marker)
        .map_err(|e| IdeError::internal(e.to_string()))
        .and_then(|bytes| ide_vfs::write_atomic(&git_dir.join(OWNERSHIP_MARKER), &bytes))
    {
        let _ = repo.remove_worktree(&path, false);
        return Err(e);
    }

    if let Err(e) = repo.copy_worktree_config(&canon_wt) {
        tracing::warn!("copying .worktreeinclude into {}: {e}", canon_wt.display());
    }

    let raw_cwd = if rel_subdir.as_os_str().is_empty() { canon_wt.clone() } else { canon_wt.join(&rel_subdir) };
    if !raw_cwd.is_dir() {
        let _ = repo.remove_worktree(&path, false);
        return Err(IdeError::invalid(format!(
            "project folder {} does not exist in base revision {}",
            rel_subdir.display(),
            base
        )));
    }
    let canon_cwd = match verify_confined_worktree_subdir(&canon_wt, &raw_cwd) {
        Ok(c) => c,
        Err(e) => {
            let _ = repo.remove_worktree(&path, false);
            return Err(e);
        }
    };
    Ok(Created { path, cwd: canon_cwd, branch, base, base_commit })
}

/// An agent-owned linked worktree: the task that created it and the roots involved.
#[derive(Clone, Debug)]
pub struct OwnedWorktree {
    pub task_id: String,
    pub worktree_root: PathBuf,
    pub repo_root: PathBuf,
    /// The project the task was created in (`repo_root` for markers predating the field):
    /// the manager's task store is keyed by the project, not the repository.
    pub project_root: PathBuf,
    pub branch: Option<String>,
}

/// Reads the ownership marker in `path`'s repository, if any: `Some` only when the repository
/// at `path` is a linked worktree created by an agent task. A missing or invalid marker is not
/// an error. Free to execute like every other worktree helper: the host reaches it only for
/// trusted roots.
///
/// The marker lives in the worktree's own git metadata, which a repository can write itself, so
/// its fields are never trusted: the roots it names must match the worktree's real git metadata
/// (the common dir names the owner repository, the repo root names the worktree).
pub fn ownership_of(path: &Path) -> IdeResult<Option<OwnedWorktree>> {
    let Some(repo) = discover(path)? else { return Ok(None) };
    let [git_dir, common_dir] = repo.metadata_dirs()?;
    // A linked worktree's own git dir differs from the shared common dir. Both must canonicalize:
    // two failed canonicalizations would compare equal and let a broken repository pass as a
    // plain one (or worse, mask a later marker check), so a failure is an error, not `None`.
    let (git_canon, common_canon) = match (dunce::canonicalize(&git_dir), dunce::canonicalize(&common_dir)) {
        (Ok(g), Ok(c)) => (g, c),
        _ => return Err(IdeError::internal(format!("cannot canonicalize the git metadata of {}", path.display()))),
    };
    if git_canon == common_canon {
        return Ok(None);
    }
    let Ok(bytes) = std::fs::read(git_dir.join(OWNERSHIP_MARKER)) else { return Ok(None) };
    let Ok(marker) = serde_json::from_slice::<WorktreeOwnership>(&bytes) else { return Ok(None) };
    if marker.owner != OWNERSHIP_TAG {
        return Ok(None);
    }
    // Membership is validated through Git metadata, not the common directory's parent: a
    // repository created from a linked worktree (its git dir lives in `.git/worktrees/…`)
    // or with `--separate-git-dir` does not have the main checkout as that parent.
    let Ok(Some(owner_repo)) = Repo::discover(&marker.repo_root) else { return Ok(None) };
    let Ok([owner_git, owner_common]) = owner_repo.metadata_dirs() else { return Ok(None) };
    let member_of = |dir: &Path| {
        let canon = dunce::canonicalize(dir).ok()?;
        (canon == common_canon).then_some(())
    };
    if member_of(&owner_git).is_none() && member_of(&owner_common).is_none() {
        return Ok(None);
    }
    let worktree_root = dunce::canonicalize(repo.root()).ok();
    if worktree_root.as_deref() != Some(marker.worktree_root.as_path()) {
        return Ok(None);
    }
    let project_root = match marker.project_root {
        // A stored project root must belong to the recorded repository: a forged one naming
        // a sibling repository (or any checkout sharing only a path prefix) must not redirect
        // the task store. Path membership is not enough, so the git metadata of the directory
        // the marker names is matched against the owner repository's, the same way the
        // worktree's own metadata was above.
        Some(p) => {
            let member = Repo::discover(&p).ok().flatten().and_then(|proj_repo| {
                let Ok([git, common]) = proj_repo.metadata_dirs() else { return None };
                member_of(&git).or_else(|| member_of(&common))
            });
            if member.is_none() {
                return Ok(None);
            }
            p
        }
        _ => marker.repo_root.clone(),
    };
    let branch = repo.head().ok().and_then(|(b, _)| b);
    Ok(Some(OwnedWorktree {
        task_id: marker.task_id,
        worktree_root: marker.worktree_root,
        repo_root: marker.repo_root,
        project_root,
        branch,
    }))
}

/// Validates and opens an existing managed worktree under `worktrees_dir` so a new task can
/// reuse it. Rejects paths outside `worktrees_dir`, non-directories, non-linked repositories,
/// or worktrees belonging to a different Git repository than `project_root`. Preserves any
/// project-relative subdirectory inside `project_root` just like [`create_for_task`].
pub(crate) fn reuse_for_task(project_root: &Path, worktrees_dir: &Path, worktree_path: &Path) -> IdeResult<Created> {
    let canon_input = verify_confined_worktree_cwd(worktrees_dir, worktree_path)?;
    if !canon_input.is_dir() {
        return Err(IdeError::not_found(format!("worktree {} does not exist", worktree_path.display())));
    }
    let project_repo = repo_at(project_root)?;
    let wt_repo = repo_at(&canon_input)?;
    let [_, project_common] = project_repo.metadata_dirs()?;
    let [wt_git_dir, wt_common] = wt_repo.metadata_dirs()?;
    let canon_wt_git_dir = ide_core::canonicalize(&wt_git_dir)?;
    let canon_wt_common = ide_core::canonicalize(&wt_common)?;
    let canon_project_common = ide_core::canonicalize(&project_common)?;
    if canon_wt_git_dir == canon_wt_common || canon_wt_common != canon_project_common {
        return Err(IdeError::invalid(format!(
            "worktree {} is not a linked worktree of this repository",
            worktree_path.display()
        )));
    }
    let canon_wt_root = ide_core::canonicalize(wt_repo.root())?;
    let canon_wt_dir = ide_core::canonicalize(worktrees_dir)?;
    if !canon_wt_root.starts_with(&canon_wt_dir)
        || canon_wt_root == canon_wt_dir
        || canon_wt_root.parent() != Some(canon_wt_dir.as_path())
    {
        return Err(IdeError::invalid("worktree root does not match managed worktrees directory"));
    }
    let canon_repo = ide_core::canonicalize(project_repo.root())?;
    let canon_proj = ide_core::canonicalize(project_root)?;
    let rel_subdir = if canon_proj != canon_repo {
        canon_proj
            .strip_prefix(&canon_repo)
            .map_err(|_| {
                IdeError::invalid(format!(
                    "{} is outside git repository {}",
                    canon_proj.display(),
                    canon_repo.display()
                ))
            })?
            .to_path_buf()
    } else {
        PathBuf::new()
    };
    let raw_cwd =
        if rel_subdir.as_os_str().is_empty() { canon_wt_root.clone() } else { canon_wt_root.join(&rel_subdir) };
    if !raw_cwd.is_dir() {
        return Err(IdeError::invalid(format!(
            "project folder {} does not exist in worktree {}",
            rel_subdir.display(),
            canon_wt_root.display()
        )));
    }
    let canon_cwd = verify_confined_worktree_subdir(&canon_wt_root, &raw_cwd)?;
    let (branch, base_commit) = head_of(&canon_cwd)?;
    Ok(Created { path: canon_wt_root, cwd: canon_cwd, branch: branch.clone(), base: branch, base_commit })
}

/// Checks out (or creates and checks out) `branch` in `cwd` using Smart checkout so uncommitted
/// edits are stashed and restored across the switch. Returns the resulting branch name, HEAD
/// commit (when available), and checkout outcome.
pub(crate) fn checkout_branch(
    cwd: &Path,
    branch: &str,
    create: bool,
) -> IdeResult<(String, Option<String>, ide_vcs::CheckoutOutcome)> {
    let name = branch.trim();
    if name.is_empty() {
        return Err(IdeError::invalid("branch name cannot be empty"));
    }
    let repo = repo_at(cwd)?;
    let options = ide_vcs::CheckoutOptions { mode: ide_vcs::CheckoutMode::Smart, ..Default::default() };
    let outcome = repo.checkout_with(name, create, &options)?;
    let (current, head_commit) = match head_of(cwd) {
        Ok((b, commit)) => (b, Some(commit)),
        Err(_) => (name.to_owned(), None),
    };
    Ok((current, head_commit, outcome))
}

fn verify_confined_worktree_subdir(canon_wt_root: &Path, target_cwd: &Path) -> IdeResult<PathBuf> {
    let canon_cwd = ide_core::canonicalize(target_cwd)?;
    let real_wt = ide_core::real_path::resolve_real(canon_wt_root);
    let real_cwd = ide_core::real_path::resolve_real(target_cwd);
    if !canon_cwd.starts_with(canon_wt_root)
        || !real_cwd.starts_with(&real_wt)
        || ide_core::real_path::reaches_git_dir(&real_wt, &real_cwd)
    {
        return Err(IdeError::invalid(format!(
            "worktree working directory {} resolves outside worktree {}",
            target_cwd.display(),
            canon_wt_root.display()
        )));
    }
    Ok(canon_cwd)
}

/// Canonicalizes `cwd` of an existing `Isolation::Worktree` task and verifies that it still
/// resolves strictly inside its own worktree checkout root under `worktrees_dir` (preventing
/// symlink escapes on reused sessions/turns).
pub(crate) fn verify_confined_worktree_cwd(worktrees_dir: &Path, cwd: &Path) -> IdeResult<PathBuf> {
    let (wt_root, wt_base) = worktree_checkout_root(worktrees_dir, cwd);
    if !wt_root.starts_with(&wt_base) || wt_root == wt_base {
        return Err(IdeError::invalid(format!(
            "worktree working directory {} is outside managed worktrees directory {}",
            cwd.display(),
            worktrees_dir.display()
        )));
    }
    let canon_wt_root = ide_core::canonicalize(&wt_root)?;
    let canon_wt_dir = ide_core::canonicalize(worktrees_dir)?;
    if !canon_wt_root.starts_with(&canon_wt_dir)
        || canon_wt_root == canon_wt_dir
        || canon_wt_root.parent() != Some(canon_wt_dir.as_path())
    {
        return Err(IdeError::invalid("worktree checkout root escaped managed worktrees directory"));
    }
    verify_confined_worktree_subdir(&canon_wt_root, cwd)
}

/// Returns a canonical comparison key for the managed worktree checkout root containing `path`,
/// so two tasks pointing to different subdirs or path casings of the same worktree match.
pub(crate) fn shared_worktree_root(worktrees_dir: &Path, path: &Path) -> PathBuf {
    let (root, _) = worktree_checkout_root(worktrees_dir, path);
    let resolved = ide_core::canonicalize(&root).unwrap_or(root);
    normalize_path_key(resolved)
}

pub(crate) fn normalize_path_key(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        PathBuf::from(path.to_string_lossy().replace('/', "\\").to_lowercase())
    }
    #[cfg(not(windows))]
    {
        path
    }
}

fn first_child_under(base: &Path, path: &Path) -> Option<PathBuf> {
    if let Ok(rel) = path.strip_prefix(base)
        && let Some(first) = rel.components().next()
    {
        return Some(base.join(first));
    }
    #[cfg(windows)]
    {
        let base_comps: Vec<String> =
            base.components().map(|c| c.as_os_str().to_string_lossy().to_lowercase()).collect();
        let path_comps: Vec<std::path::Component<'_>> = path.components().collect();
        if path_comps.len() > base_comps.len()
            && base_comps
                .iter()
                .zip(path_comps.iter())
                .all(|(a, b)| a == &b.as_os_str().to_string_lossy().to_lowercase())
        {
            return Some(base.join(path_comps[base_comps.len()]));
        }
    }
    None
}

pub(crate) fn worktree_checkout_root(worktrees_dir: &Path, path: &Path) -> (PathBuf, PathBuf) {
    if let Some(child) = first_child_under(worktrees_dir, path) {
        return (child, worktrees_dir.to_path_buf());
    }
    if let Ok(canon_wt_dir) = ide_core::canonicalize(worktrees_dir) {
        if let Some(child) = first_child_under(&canon_wt_dir, path) {
            return (child, canon_wt_dir);
        }
        if let Ok(canon_path) = ide_core::canonicalize(path)
            && let Some(child) = first_child_under(&canon_wt_dir, &canon_path)
        {
            return (child, canon_wt_dir);
        }
    }
    (path.to_path_buf(), worktrees_dir.to_path_buf())
}

/// `git worktree remove --force -- <path>`. When git no longer recognizes the
/// worktree (a pruned registration, a moved repository, a deleted `.git` file)
/// it fails with "is not a working tree". A folder under `worktrees_dir` is still
/// ours, so it is removed directly to keep the task deletable (a stale
/// registration prunes later); anything else keeps git's error.
pub(crate) fn remove(project_root: &Path, worktrees_dir: &Path, path: &Path) -> IdeResult<()> {
    let (target, wt_base) = worktree_checkout_root(worktrees_dir, path);
    let repo = repo_at(project_root)?;
    let err = match repo.remove_worktree(&target, true) {
        Ok(()) => return Ok(()),
        Err(e) => e,
    };
    if !target.exists() {
        return Ok(());
    }
    if !target.starts_with(&wt_base) || target == wt_base {
        return Err(err);
    }
    retrying(REMOVE_ATTEMPTS, REMOVE_PAUSE, || std::fs::remove_dir_all(&target))
        .map_err(|e| IdeError::internal(format!("{}: {e}", target.display())))
}

/// Safely removes an automation worktree ONLY after verifying its private `git_dir` ownership
/// marker (`openidea-worktree.json`) matches `task_id` and `worktrees_dir`.
///
/// - When `require_clean` is `true` (zero-diff GC): verifies `HEAD == base_commit` and both the
///   Git index (staged) and working tree (unstaged + untracked) are completely clean right before
///   running **non-forced** `git worktree remove` (`force = false`). Returns `Ok(false)` without
///   modifying disk if the worktree has any commits, staged changes, unstaged edits, or untracked
///   files.
/// - Never falls back to `remove_dir_all` on any ownership or Git error: any error keeps the
///   checkout intact.
pub(crate) fn remove_owned_automation_worktree(
    project_root: &Path,
    worktrees_dir: &Path,
    cwd: &Path,
    task_id: &str,
    base_commit: Option<&str>,
    require_clean: bool,
) -> IdeResult<bool> {
    if !cwd.exists() || !worktrees_dir.exists() {
        return Ok(false);
    }
    let canon_worktrees = ide_core::canonicalize(worktrees_dir)?;
    let canon_cwd = ide_core::canonicalize(cwd)?;
    if !canon_cwd.starts_with(&canon_worktrees) || canon_cwd == canon_worktrees {
        return Err(IdeError::invalid("refusing to clean worktree outside managed worktrees directory"));
    }
    let main_repo = repo_at(project_root)?;
    let wt_repo = repo_at(&canon_cwd)?;
    let canon_wt_root = ide_core::canonicalize(wt_repo.root())?;
    if !canon_wt_root.starts_with(&canon_worktrees)
        || canon_wt_root == canon_worktrees
        || canon_wt_root.parent() != Some(canon_worktrees.as_path())
    {
        return Err(IdeError::invalid("worktree root does not match managed worktrees directory"));
    }
    let [git_dir, wt_common] = wt_repo.metadata_dirs()?;
    let [_, main_common] = main_repo.metadata_dirs()?;
    let canon_git_dir = ide_core::canonicalize(&git_dir)?;
    let canon_wt_common = ide_core::canonicalize(&wt_common)?;
    let canon_main_common = ide_core::canonicalize(&main_common)?;
    if canon_git_dir == canon_wt_common || canon_wt_common != canon_main_common {
        return Err(IdeError::invalid("target checkout is not a linked worktree of this repository"));
    }
    let marker_bytes = std::fs::read(canon_git_dir.join(OWNERSHIP_MARKER))
        .map_err(|_| IdeError::invalid("refusing to remove worktree without OpenIDEA ownership marker"))?;
    let marker: WorktreeOwnership = serde_json::from_slice(&marker_bytes)
        .map_err(|_| IdeError::invalid("corrupt OpenIDEA worktree ownership marker"))?;
    let marker_root = ide_core::canonicalize(&marker.worktree_root).unwrap_or(marker.worktree_root);
    if marker.owner != OWNERSHIP_TAG || marker.task_id != task_id || marker_root != canon_wt_root {
        return Err(IdeError::invalid("worktree ownership marker does not match task"));
    }

    if require_clean {
        let Some(base) = base_commit else {
            return Ok(false);
        };
        if wt_repo.head()?.1.as_deref() != Some(base) {
            return Ok(false);
        }
        // `status()` checks BOTH HEAD↔index (staged) and index↔worktree (unstaged + untracked).
        if !wt_repo.status()?.is_empty() {
            return Ok(false);
        }
        if !wt_repo.diff_with_worktree(base)?.is_empty() {
            return Ok(false);
        }
        main_repo.remove_worktree(&canon_wt_root, false)?;
        return Ok(true);
    }

    main_repo.remove_worktree(&canon_wt_root, true)?;
    Ok(true)
}

/// On Windows a folder can't be deleted while a process still has a file in it open
/// (os error 32): an agent's helper that outlived it, an antivirus scan, the search indexer.
/// Those let go within moments, so removing is retried for a few seconds.
const REMOVE_ATTEMPTS: u32 = 10;
const REMOVE_PAUSE: Duration = Duration::from_millis(300);

fn retrying(attempts: u32, pause: Duration, mut op: impl FnMut() -> std::io::Result<()>) -> std::io::Result<()> {
    for _ in 1..attempts {
        match op() {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => std::thread::sleep(pause),
            _ => return Ok(()),
        }
    }
    match op() {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        r => r,
    }
}

/// Files under `cwd` that differ from `base` (untracked files included), with line counts.
/// Outside a repository there is nothing to compare against: no changes.
pub(crate) fn changes(cwd: &Path, base: &str) -> IdeResult<Vec<AgentChange>> {
    let Some(repo) = discover(cwd)? else { return Ok(Vec::new()) };
    changes_in_repo(&repo, base)
}

fn changes_in_repo(repo: &Repo, base: &str) -> IdeResult<Vec<AgentChange>> {
    let root = repo.root().to_path_buf();
    let stats: std::collections::HashMap<String, (u32, u32)> =
        repo.numstat_with_worktree(base)?.into_iter().map(|(p, a, r)| (p, (a, r))).collect();
    let stat = |rel: &str| stats.get(rel).copied().unwrap_or((0, 0));
    let mut out: Vec<AgentChange> = repo
        .diff_with_worktree(base)?
        .into_iter()
        .map(|f| {
            let (added, removed) = stat(&f.path);
            AgentChange {
                path: IpcPath(root.join(&f.path)),
                rel_path: f.path,
                kind: f.kind,
                added,
                removed,
                old_path: f.old_path,
                repo: None,
                read_only: false,
                accept: None,
            }
        })
        .collect();
    let tracked: std::collections::HashSet<String> = out.iter().map(|c| c.rel_path.clone()).collect();
    for s in repo.status()? {
        if s.unstaged == Some(ChangeKind::Untracked) && !tracked.contains(&s.rel_path) {
            out.push(added(s.path, s.rel_path));
        }
    }
    out.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    Ok(out)
}

/// Files renamed since `rev`, by their new repository-relative path: the old path, as a deletion
/// to roll back along with the rename.
fn rename_sources(cwd: &Path, rev: &str) -> IdeResult<BTreeMap<String, AgentChange>> {
    if spans_repos(cwd) {
        return Ok(BTreeMap::new());
    }
    let Some(repo) = discover(cwd)? else { return Ok(BTreeMap::new()) };
    let root = repo.root().to_path_buf();
    Ok(repo
        .diff_with_worktree(rev)?
        .into_iter()
        .filter_map(|f| {
            let old = f.old_path.filter(|old| *old != f.path)?;
            let source = AgentChange {
                path: IpcPath(root.join(&old)),
                rel_path: old,
                kind: ChangeKind::Deleted,
                added: 0,
                removed: 0,
                old_path: None,
                repo: None,
                read_only: false,
                accept: None,
            };
            Some((f.path, source))
        })
        .collect())
}

fn added(path: IpcPath, rel_path: String) -> AgentChange {
    let added = std::fs::read_to_string(&*path).map_or(0, |t| t.lines().count() as u32);
    AgentChange {
        path,
        rel_path,
        kind: ChangeKind::Added,
        added,
        removed: 0,
        old_path: None,
        repo: None,
        read_only: false,
        accept: None,
    }
}

/// The commits from `base` (exclusive) to `head` (inclusive) in `cwd`, newest first, each
/// with the files it changed against its first parent and their line counts.
pub(crate) fn commits(cwd: &Path, base: &str, head: &str) -> IdeResult<Vec<AgentCommit>> {
    if base == head {
        return Ok(Vec::new());
    }
    let Some(repo) = discover(cwd)? else { return Ok(Vec::new()) };
    let root = repo.root().to_path_buf();
    let query = LogQuery { range: Some(format!("{base}..{head}")), ..LogQuery::default() };
    let mut out = Vec::new();
    for commit in repo.log(&query)? {
        let parent = commit.parents.first().cloned();
        // A root commit has no parent to count lines against; its files still show.
        let stats: std::collections::HashMap<String, (u32, u32)> = match &parent {
            Some(parent) => repo
                .diff_numstat(parent, &commit.id, &[])?
                .into_iter()
                .map(|s| (s.path, (s.added, s.removed)))
                .collect(),
            None => std::collections::HashMap::new(),
        };
        let mut files: Vec<AgentChange> = repo
            .commit_files(&commit.id)?
            .into_iter()
            .map(|f| {
                let (added, removed) = stats.get(&f.path).copied().unwrap_or((0, 0));
                AgentChange {
                    path: IpcPath(root.join(&f.path)),
                    rel_path: f.path,
                    kind: f.kind,
                    added,
                    removed,
                    old_path: f.old_path,
                    repo: None,
                    read_only: false,
                    accept: None,
                }
            })
            .collect();
        files.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
        out.push(AgentCommit {
            id: commit.id,
            short_id: commit.short_id,
            summary: commit.summary,
            message: commit.message,
            time_ms: commit.time_ms,
            parent,
            files,
        });
    }
    Ok(out)
}

/// Whether two paths name one file (a case-insensitive disk resolving both spellings).
fn same_file(a: &Path, b: &Path) -> bool {
    match (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    }
}

/// Opens a regular file only: a link is not followed, and nothing waits for a pipe.
fn regular(path: &Path) -> io::Result<std::fs::File> {
    if !path.symlink_metadata()?.is_file() {
        return Err(io::Error::other("not a file"));
    }
    let mut options = std::fs::File::options();
    // Something else may take its place just now.
    #[cfg(unix)]
    let flags = (rustix::fs::OFlags::NOFOLLOW | rustix::fs::OFlags::NONBLOCK).bits();
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::custom_flags(&mut options, flags as i32);
    options.read(true).open(path)
}

/// Names the version of a file by its bytes, empty when there is none; `None` when it can't be read.
pub fn file_version(path: &Path) -> Option<String> {
    let mut hash = blake3::Hasher::new();
    match regular(path).and_then(|mut file| io::copy(&mut file, &mut hash)) {
        Ok(_) => Some(hash.finalize().to_hex().to_string()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Some(String::new()),
        Err(_) => None,
    }
}

/// The bytes of `path` (`Some(None)`: no file there), or `None` when it is there but can't be read.
pub(crate) fn existing(path: &Path) -> Option<Option<Vec<u8>>> {
    let read = |mut file: std::fs::File| {
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes).map(|_| bytes)
    };
    match regular(path).and_then(read) {
        Ok(bytes) => Some(Some(bytes)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Some(None),
        Err(_) => None,
    }
}

fn crlf_to_lf(bytes: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(bytes.len());
    for (i, &b) in bytes.iter().enumerate() {
        if !(b == b'\r' && bytes.get(i + 1) == Some(&b'\n')) {
            out.push(b);
        }
    }
    out
}

/// Where a task works and what its changes are measured against.
#[derive(Clone)]
pub(crate) enum TaskBase {
    /// A worktree of its own: everything since the commit it was created from, the agent's
    /// own commits included.
    Worktree { cwd: PathBuf, base: String },
    /// The project's checkout, where the user works and commits too. `start` is the commit it
    /// started from (`None` in a repository without commits, or an imported session).
    Local { cwd: PathBuf, start: Option<String> },
}

impl TaskBase {
    pub(crate) fn cwd(&self) -> &Path {
        match self {
            Self::Worktree { cwd, .. } | Self::Local { cwd, .. } => cwd,
        }
    }

    /// The files the task changed, less those changed before it started and untouched since. The
    /// ones changed before and by the task are compared with how it found them, their copies in
    /// `saved`: what was uncommitted then is the user's.
    pub(crate) fn changes(
        &self,
        before: &BTreeMap<String, Stamp>,
        saved: Option<&Path>,
        touched: Option<&BTreeSet<String>>,
    ) -> IdeResult<Vec<AgentChange>> {
        if touched.is_some_and(BTreeSet::is_empty) {
            return Ok(Vec::new());
        }
        let listed = self.read_changes(before, touched)?;
        let at = if before.is_empty() { None } else { TurnRepos::of(self.cwd())? };
        let Some(at) = at else { return Ok(made_by_task(without_untouched(listed, before), touched)) };
        let lost = self.lost_changes(&at, &listed, before, touched)?;
        let listed = made_by_task(without_untouched(listed, before), touched);
        Ok(compare_with_start(&at, listed, lost, before, saved))
    }

    /// The files that were changed already as the task started, that it changed and Git doesn't
    /// list in `listed`: it deleted an untracked one, or put one back as committed, and the user's
    /// own changes with it. One that was committed since isn't lost.
    fn lost_changes(
        &self,
        at: &TurnRepos,
        listed: &[AgentChange],
        before: &BTreeMap<String, Stamp>,
        touched: Option<&BTreeSet<String>>,
    ) -> IdeResult<Vec<String>> {
        let names: BTreeSet<&String> =
            listed.iter().flat_map(|c| [Some(&c.rel_path), c.old_path.as_ref()]).flatten().collect();
        // On a case-insensitive disk a file renamed by case alone is still found by its old name.
        let spellings: BTreeMap<String, &String> = names.iter().map(|name| (name.to_lowercase(), *name)).collect();
        let mut lost: Vec<String> = before
            .iter()
            .filter(|(rel, was)| {
                let path = at.base.join(rel);
                touched.is_none_or(|touched| touched.contains(*rel))
                    && !names.contains(rel)
                    && !is_regenerated(rel)
                    && **was != stamp(&path)
                    && !spellings.get(&rel.to_lowercase()).is_some_and(|name| same_file(&at.base.join(name), &path))
            })
            .map(|(rel, _)| rel.clone())
            .collect();
        let Self::Local { start, .. } = self else { return Ok(lost) };
        if lost.is_empty() {
            return Ok(lost);
        }
        let committed = match at.repos.as_slice() {
            [repo] if !at.nested => committed_between(repo, start.as_deref(), repo.head()?.1.as_deref()),
            _ => None,
        };
        lost.retain(|rel| match &committed {
            Some(committed) => !committed.contains(rel),
            // What was committed can't be told: only a file that is nowhere is surely lost.
            None => {
                let path = at.base.join(rel);
                stamp(&path).is_none()
                    && at
                        .owner(&path)
                        .is_some_and(|repo| repo.file_mode_at(&path, Some("HEAD")).map_or(true, |mode| mode.is_none()))
            }
        });
        Ok(lost)
    }

    /// Read-only listing of the task's changes, additionally reading confined, trusted nested
    /// `.claude/worktrees/<name>` worktrees referenced by `touched`. Kept separate from
    /// [`Self::changes`] so Roll Back and turn restore never read or write external worktree files.
    pub(crate) fn changes_with_worktrees(
        &self,
        before: &BTreeMap<String, Stamp>,
        saved: Option<&Path>,
        touched: Option<&BTreeSet<String>>,
        repo_trust: Option<&(dyn Fn(&Path) -> bool + Send + Sync)>,
    ) -> IdeResult<Vec<AgentChange>> {
        if touched.is_some_and(BTreeSet::is_empty) {
            return Ok(Vec::new());
        }
        let Self::Local { cwd, .. } = self else {
            return self.changes(before, saved, touched);
        };
        let (base_root, has_nested_repos) = match nested_repos(cwd)? {
            Some((base, _)) => (base, true),
            None => match Repo::discover(cwd)? {
                Some(repo) => (repo.root().to_path_buf(), false),
                None => (cwd.clone(), false),
            },
        };
        let wt_roots = nested_claude_worktree_roots(&base_root, touched, repo_trust);
        if wt_roots.is_empty() {
            return self.changes(before, saved, touched);
        }
        let mut out = self.changes(before, saved, touched)?;
        out.retain(|c| {
            let p = ide_core::canonicalize(&c.path.0).unwrap_or_else(|_| c.path.0.clone());
            !wt_roots.iter().any(|(lex, canon)| c.path.0.starts_with(lex) || p.starts_with(canon))
        });
        let mut wt_changes = filter_worktree_changes(
            without_untouched(nested_claude_worktree_changes(&base_root, &wt_roots)?, before),
            touched,
        );
        for c in &mut wt_changes {
            c.read_only = true;
        }
        if !wt_changes.is_empty() {
            if !has_nested_repos {
                for c in &mut out {
                    if c.repo.is_none() {
                        c.repo = Some(IpcPath(base_root.clone()));
                    }
                }
            }
            out.extend(wt_changes);
            out.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
        }
        Ok(out)
    }

    /// What Git lists as changed, the files changed before the task and untouched since included.
    fn read_changes(
        &self,
        before: &BTreeMap<String, Stamp>,
        touched: Option<&BTreeSet<String>>,
    ) -> IdeResult<Vec<AgentChange>> {
        let (cwd, start) = match self {
            Self::Worktree { cwd, base } => return changes(cwd, base),
            Self::Local { cwd, start } => {
                if let Some((base, repos)) = nested_repos(cwd)? {
                    return nested_changes(&base, &repos, touched);
                }
                (cwd, start.as_deref())
            }
        };
        let Some(repo) = discover(cwd)? else { return Ok(Vec::new()) };
        // What is uncommitted, as the Commit tool window lists it: commits made since the task
        // started drop out.
        let head = repo.branch_info()?.head_commit;
        let listed = match &head {
            Some(head) => changes(cwd, head)?,
            None => {
                let mut all: Vec<AgentChange> = repo
                    .status()?
                    .into_iter()
                    .filter(|s| s.path.is_file())
                    .map(|s| added(s.path, s.rel_path))
                    .collect();
                all.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
                all
            }
        };
        let Some(start) = start.filter(|s| head.as_deref() != Some(*s)) else { return Ok(listed) };
        // HEAD moved (a reset, a checkout, a pull): a file that is as it was when the task
        // started is the user's doing, not the task's. Git compares tracked files, with its
        // line-ending and other filters: the bytes on disk and in the commit differ under
        // `core.autocrlf`.
        let since_start: std::collections::HashSet<String> = repo
            .diff_with_worktree(start)?
            .into_iter()
            .flat_map(|f| [Some(f.path), f.old_path].into_iter().flatten())
            .collect();
        let untracked: std::collections::HashSet<String> = repo
            .status()?
            .into_iter()
            .filter(|s| s.unstaged == Some(ChangeKind::Untracked))
            .map(|s| s.rel_path)
            .collect();
        Ok(listed
            .into_iter()
            .filter(|c| {
                if before.contains_key(&c.rel_path) {
                    return true;
                }
                let Ok(Some(at_start)) = repo.file_bytes_at(&c.path.0, Some(start)) else { return true };
                if !untracked.contains(&c.rel_path) {
                    return since_start.contains(&c.rel_path);
                }
                // Untracked since (a mixed reset): git doesn't diff it, so compare the bytes,
                // CRLF on disk matching LF committed.
                !std::fs::read(&c.path.0).is_ok_and(|now| now == at_start || crlf_to_lf(&now) == at_start)
            })
            .collect())
    }

    /// The task's uncommitted changes and, for a worktree task, the commits made since it
    /// started (newest first). Both read the same `HEAD`, so a commit landing between the two
    /// reads cannot put a file in both lists. A task in the project's checkout has no commits of
    /// its own: these are its [`Self::changes`].
    pub(crate) fn grouped_changes(
        &self,
        before: &BTreeMap<String, Stamp>,
        saved: Option<&Path>,
        touched: Option<&BTreeSet<String>>,
    ) -> IdeResult<AgentChanges> {
        let (cwd, base) = match self {
            Self::Worktree { cwd, base } if !spans_repos(cwd) => (cwd, base),
            _ => return Ok(AgentChanges { uncommitted: self.changes(before, saved, touched)?, ..Default::default() }),
        };
        let Some(repo) = discover(cwd)? else { return Ok(AgentChanges::default()) };
        let head = repo.head()?.1;
        let uncommitted = match &head {
            Some(head) => without_untouched(changes(cwd, head)?, before),
            None => {
                // No commits yet: every file is new, as in `changes` for a local task.
                let mut all: Vec<AgentChange> = repo
                    .status()?
                    .into_iter()
                    .filter(|s| s.path.is_file())
                    .map(|s| added(s.path, s.rel_path))
                    .collect();
                all.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
                without_untouched(all, before)
            }
        };
        let commits = match &head {
            Some(head) => commits(cwd, base, head)?,
            None => Vec::new(),
        };
        let kept = self.uncommitted_before(before, head.as_deref())?;
        let drops_earlier_edits = uncommitted
            .iter()
            .filter(|c| drops_edits(&repo, c, base, head.as_deref(), before, &kept, saved))
            .map(|c| c.rel_path.clone())
            .collect();
        let Some(at) = TurnRepos::of(cwd)?.filter(|_| !kept.is_empty()) else {
            return Ok(AgentChanges { uncommitted, drops_earlier_edits, commits, ..Default::default() });
        };
        let uncommitted = compare_with_start(&at, uncommitted, Vec::new(), &kept, saved);
        let from_start = uncommitted
            .iter()
            .filter(|c| kept.contains_key(&c.rel_path) || c.old_path.as_ref().is_some_and(|old| kept.contains_key(old)))
            .map(|c| c.rel_path.clone())
            .collect();
        Ok(AgentChanges { uncommitted, from_start, drops_earlier_edits, commits })
    }

    /// The files of `before` that the grouped view compares with how the task found them. One that
    /// a commit made since changed is compared with `head`, as files that were unchanged are:
    /// going back further would undo the commit.
    pub(crate) fn uncommitted_before<'a>(
        &self,
        before: &'a BTreeMap<String, Stamp>,
        head: Option<&str>,
    ) -> IdeResult<Cow<'a, BTreeMap<String, Stamp>>> {
        let Self::Worktree { cwd, base } = self else { return Ok(Cow::Borrowed(before)) };
        if before.is_empty() || spans_repos(cwd) {
            return Ok(Cow::Borrowed(before));
        }
        let Some(repo) = discover(cwd)? else { return Ok(Cow::Borrowed(before)) };
        Ok(match committed_between(&repo, Some(base), head) {
            Some(committed) if !committed.is_empty() => Cow::Owned(
                before.iter().filter(|(rel, _)| !committed.contains(*rel)).map(|(rel, s)| (rel.clone(), *s)).collect(),
            ),
            _ => Cow::Borrowed(before),
        })
    }

    /// The revision the task's changed files go back to on rollback, and are compared with:
    /// the commit the task started from, or the current `HEAD` once the user committed on top
    /// of it, so those commits stay. `None` while the repository has no commits.
    pub(crate) fn rev(&self) -> IdeResult<Option<String>> {
        let (cwd, start) = match self {
            Self::Worktree { base, .. } => return Ok(Some(base.clone())),
            // Each repository goes back to its own `HEAD`.
            Self::Local { cwd, .. } if spans_repos(cwd) => return Ok(Some("HEAD".to_owned())),
            Self::Local { cwd, start } => (cwd, start.as_deref()),
        };
        let Some(repo) = discover(cwd)? else { return Ok(None) };
        let head = repo.branch_info()?.head_commit;
        // A start commit git no longer knows (garbage-collected) can't be gone back to.
        let start = start.filter(|s| repo.merge_base(s, s).ok().flatten().is_some());
        Ok(match (start, head) {
            (Some(start), Some(head)) if start != head && repo.merge_base(start, &head)?.as_deref() != Some(start) => {
                Some(start.to_owned())
            }
            (start, head) => head.or_else(|| start.map(str::to_owned)),
        })
    }
}

/// One side of an Accept (the task's worktree or the checkout): where its files really are, and
/// git's own folders for it.
struct Confined {
    root: PathBuf,
    metadata: Vec<PathBuf>,
}

impl Confined {
    fn new(root: &Path, repo: Option<&Repo>) -> IdeResult<Self> {
        let metadata = match repo {
            Some(repo) => repo.metadata_dirs()?.iter().map(|d| ide_core::real_path::resolve_real(d)).collect(),
            None => Vec::new(),
        };
        Ok(Self { root: ide_core::canonicalize(root)?, metadata })
    }

    /// Whether `rel` may be read or written here: it doesn't name git's metadata under any
    /// spelling (case, trailing dots or spaces, stream suffixes, short names), stays in the tree
    /// once links are followed, and isn't a link itself.
    fn allows(&self, rel: &str) -> bool {
        use ide_core::real_path::{names_git_dir, reaches_git_dir, resolve_real};
        let path = self.root.join(rel);
        if names_git_dir(Path::new(rel)) || path.symlink_metadata().is_ok_and(|m| m.file_type().is_symlink()) {
            return false;
        }
        let real = resolve_real(&path);
        real.starts_with(&self.root)
            && !reaches_git_dir(&self.root, &real)
            && !self.metadata.iter().any(|dir| real.starts_with(dir))
    }
}

/// Ledger entry for one path actually written or deleted on disk by [`accept_with_ledger`].
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AppliedFileRecord {
    /// BLAKE3 hex digest of the bytes written at `rel` (`None` when `Accept` deleted `rel`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub written: Option<String>,
    /// File name under `store_dir/{task_id}.applied/` holding the exact pre-accept bytes
    /// replaced by `Accept` (`None` when `rel` was absent before `Accept` ran).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replaced_blob: Option<String>,
    /// Original spelling on a case-insensitive disk when `Accept` performed a case-only rename
    /// (`old` -> `rel`) in place.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub renamed_from_case: Option<String>,
}

/// Whether a rename left nothing at `old` in the checkout `root`. On a disk that takes both names for
/// one file, its real name tells.
fn moved_away(root: &Path, old: &str, new: &str) -> bool {
    let old = root.join(old);
    old.symlink_metadata()
        .map_or(true, |meta| !meta.is_symlink() && ide_core::canonicalize(&old).is_ok_and(|real| real.ends_with(new)))
}

/// The files changed before what `view` compares with, by the task or as it started, which a diff there
/// leaves out; `None` when that can't be told.
fn changed_earlier(
    repo: &Repo,
    base: &str,
    before: &BTreeMap<String, Stamp>,
    view: AgentChangesView,
    turn: Option<&TurnStart>,
) -> Option<BTreeSet<String>> {
    let mut files = match view {
        AgentChangesView::Group if !spans_repos(repo.root()) => {
            committed_between(repo, Some(base), repo.head().ok()?.1.as_deref())?
        }
        AgentChangesView::LastTurn => {
            let (turn, at) = (turn?, TurnRepos::of(repo.root()).ok()??);
            let mut files = committed_between(repo, Some(base), at.head_then(turn, repo))?;
            files.extend(turn.before.keys().cloned());
            files
        }
        _ => BTreeSet::new(),
    };
    files.extend(before.keys().cloned());
    Some(files)
}

/// Marks each row of `list`, read for `view`, that differs from `base` with the version accepting it
/// copies, whether the checkout of `root` has that, and whether its diff shows all of it.
pub(crate) fn mark_acceptable(
    list: &mut AgentChanges,
    root: &Path,
    (cwd, base): (&Path, &str),
    before: &BTreeMap<String, Stamp>,
    view: AgentChangesView,
    turn: Option<&TurnStart>,
) -> IdeResult<()> {
    let repo = repo_at(cwd)?;
    let local = local_checkout_root(root);
    let sides = [Confined::new(repo.root(), Some(&repo))?, Confined::new(&local, discover(&local)?.as_ref())?];
    let changed: BTreeMap<_, _> =
        without_untouched(changes(cwd, base)?, before).into_iter().map(|c| (c.rel_path.clone(), c)).collect();
    let size = |path: &Path| path.symlink_metadata().ok().map(|meta| meta.len());
    let read = |rel: &str| -> Option<(String, bool)> {
        let change = changed.get(rel).filter(|_| sides.iter().all(|side| side.allows(rel)))?;
        let (path, copy) = (repo.root().join(rel), local.join(rel));
        let version = file_version(&path)?;
        let gone = change
            .old_path
            .as_ref()
            .is_none_or(|old| !moved_away(repo.root(), old, rel) || moved_away(&local, old, rel));
        let accepted = gone && size(&path) == size(&copy) && file_version(&copy).as_ref() == Some(&version);
        // Only its mode changed, which isn't copied: there is nothing to accept.
        let mode_only = accepted
            && (change.kind, change.added, change.removed) == (ChangeKind::Modified, 0, 0)
            && digest_of(repo.file_bytes_at(&path, Some(base)).ok()?.as_deref()).as_ref() == Some(&version);
        (!mode_only).then_some((version, accepted))
    };
    let earlier = changed_earlier(&repo, base, before, view, turn);
    let whole = |row: &AgentChange| {
        let names = || [Some(&row.rel_path), row.old_path.as_ref()].into_iter().flatten();
        changed.get(&row.rel_path).is_some_and(|change| change.old_path == row.old_path)
            && earlier.as_ref().is_some_and(|earlier| !names().any(|name| earlier.contains(name)))
    };
    let mut files = BTreeMap::new();
    let committed = list.commits.iter_mut().flat_map(|commit| &mut commit.files).map(|row| (row, false));
    for (row, own) in list.uncommitted.iter_mut().map(|row| (row, true)).chain(committed) {
        let file = files.entry(row.rel_path.clone()).or_insert_with(|| read(&row.rel_path)).clone();
        // A row shows a file or its deletion: what became the other since is not what it shows.
        let deleted = row.kind == ChangeKind::Deleted;
        let Some((version, accepted)) = file.filter(|(version, _)| version.is_empty() == deleted) else { continue };
        row.accept = Some(crate::AgentAcceptState { version, accepted, whole: own && whole(row) });
    }
    Ok(())
}

fn blake3_hex(bytes: &[u8]) -> String {
    blake3::hash(bytes).to_hex().to_string()
}

fn digest_of(bytes: Option<&[u8]>) -> Option<String> {
    bytes.map(blake3_hex)
}

fn save_replaced_blob(applied_dir: Option<&Path>, prior: Option<&[u8]>) -> IdeResult<Option<String>> {
    let Some(bytes) = prior else { return Ok(None) };
    let name = blake3_hex(bytes);
    if let Some(dir) = applied_dir {
        let dest = dir.join(&name);
        if !dest.is_file() {
            std::fs::create_dir_all(dir)?;
            std::fs::write(&dest, bytes)?;
        }
    }
    Ok(Some(name))
}

/// Canonical local checkout root that [`accept`] writes into for `root`.
pub(crate) fn local_checkout_root(root: &Path) -> PathBuf {
    let raw = discover(root).ok().flatten().map_or_else(|| root.to_path_buf(), |r| r.root().to_path_buf());
    ide_core::canonicalize(&raw).unwrap_or(raw)
}

fn prune_empty_parents(path: &Path, stop_at: &Path) {
    let mut current = path.parent();
    while let Some(dir) = current {
        if dir == stop_at || !dir.starts_with(stop_at) {
            break;
        }
        if std::fs::remove_dir(dir).is_err() {
            break;
        }
        current = dir.parent();
    }
}

/// Copies the task's `changes` (against `base`) from the worktree `cwd` into the
/// local checkout `root`, uncommitted: the user reviews and commits them with the
/// VCS tools. Files the checkout changed itself are left alone and reported, so
/// accepting never destroys the user's own edits. Returns accepted and skipped paths.
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn accept(
    root: &Path,
    cwd: &Path,
    base: &str,
    changes: &[AgentChange],
) -> IdeResult<crate::AgentAcceptOutcome> {
    Ok(accept_with_ledger(root, cwd, base, changes, (None, &BTreeMap::new()), None, &|_| false)?.0)
}

/// Like [`accept`], and also records **only** the repo-relative paths `Accept` actually modified,
/// created, deleted, or renamed on `local_root`, together with the exact bytes it replaced in
/// `applied_dir`, so [`unaccept`] restores those exact bytes (including CRLF line endings) and
/// never touches files `Accept` left alone. With `versions`, by path, no other version is copied,
/// and never one that is `unsaved` in an editor.
pub(crate) fn accept_with_ledger(
    root: &Path,
    cwd: &Path,
    base: &str,
    changes: &[AgentChange],
    (applied_dir, prev_applied): (Option<&Path>, &BTreeMap<String, AppliedFileRecord>),
    versions: Option<&BTreeMap<String, String>>,
    unsaved: &dyn Fn(&Path) -> bool,
) -> IdeResult<(crate::AgentAcceptOutcome, BTreeMap<String, AppliedFileRecord>)> {
    let repo = repo_at(cwd)?;
    // Change paths are repository-relative, and the task's project may be a folder inside it.
    let local = discover(root)?;
    let local_root = local.as_ref().map_or_else(|| root.to_path_buf(), |r| r.root().to_path_buf());
    // Paths come from what the agent left in its worktree: neither side may lead into git's own
    // files or out through a link.
    let task_side = Confined::new(repo.root(), Some(&repo))?;
    let checkout_side = Confined::new(&local_root, local.as_ref())?;
    let copyable = |rel: &str| task_side.allows(rel) && checkout_side.allows(rel);
    // Without those whose old name has a file of the task again: that one has its own row.
    let renamed_from: BTreeMap<String, String> = repo
        .diff_with_worktree(base)?
        .into_iter()
        .filter_map(|f| Some((f.path, f.old_path?)))
        .filter(|(new, old)| moved_away(repo.root(), old, new))
        .collect();
    type TargetBytes = (Option<Vec<u8>>, Option<Vec<u8>>);
    const OWN: &str = "the checkout has changes of its own to it; accept it by hand";
    // Why the file read last is not copied.
    let why = Cell::new(OWN);
    // The task's bytes of `rel`, unless they are not to be copied: checked on what is then written.
    let task_bytes = |rel: &str| -> Option<Option<Vec<u8>>> {
        let path = repo.root().join(rel);
        why.set("it has edits that are not saved; save it first");
        if unsaved(&path) || unsaved(&local_root.join(rel)) {
            return None;
        }
        why.set("it can't be read");
        let left = renamed_from.iter().any(|(new, old)| old == rel && moved_away(repo.root(), old, new));
        let bytes = if left { None } else { existing(&path)? };
        why.set("it is no longer the same; review it again");
        let version = digest_of(bytes.as_deref()).unwrap_or_default();
        if !versions.is_none_or(|shown| shown.get(rel) == Some(&version)) {
            return None;
        }
        why.set(OWN);
        Some(bytes)
    };
    // Returns `Some((task_bytes, prior_local_bytes))` when `rel` may be updated, or `None` when
    // the checkout changed it itself.
    let target = |rel: &str| -> IdeResult<Option<TargetBytes>> {
        let in_task = repo.root().join(rel);
        let Some(current) = task_bytes(rel) else { return Ok(None) };
        // A file there that can't be read is the checkout's own: never written over.
        let Some(local_bytes) = existing(&local_root.join(rel)) else { return Ok(None) };
        if local_bytes == current {
            return Ok(Some((current, local_bytes)));
        }
        // Re-accepting the same task after a follow-up turn may update a path it wrote earlier.
        if prev_applied.get(rel).is_some_and(|rec| rec.written == digest_of(local_bytes.as_deref())) {
            return Ok(Some((current, local_bytes)));
        }
        let base_bytes = repo.file_bytes_at(&in_task, Some(base))?;
        // The checkout may hold the committed LF text with CRLF line ends (`core.autocrlf`).
        let unchanged = match (&local_bytes, &base_bytes) {
            (Some(now), Some(at_base)) => now == at_base || crlf_to_lf(now) == *at_base,
            (now, at_base) => now == at_base,
        };
        Ok(unchanged.then_some((current, local_bytes)))
    };
    let mut ledger: BTreeMap<String, AppliedFileRecord> = BTreeMap::new();
    // Puts `bytes` (`None`: nothing) at `rel` of the checkout. Only records `rel` in `ledger`
    // when the file on disk actually changed!
    let write = |ledger: &mut BTreeMap<String, AppliedFileRecord>,
                 rel: &str,
                 bytes: Option<Vec<u8>>,
                 prior: Option<Vec<u8>>|
     -> IdeResult<()> {
        if prior == bytes {
            return Ok(());
        }
        let replaced_blob = match prev_applied.get(rel).filter(|rec| rec.written == digest_of(prior.as_deref())) {
            Some(rec) => rec.replaced_blob.clone(),
            None => save_replaced_blob(applied_dir, prior.as_deref())?,
        };
        let digest = digest_of(bytes.as_deref());
        let local = local_root.join(rel);
        match bytes {
            Some(bytes) => {
                if let Some(parent) = local.parent() {
                    std::fs::create_dir_all(parent)?;
                }
                std::fs::write(&local, bytes)?;
            }
            None => match std::fs::remove_file(&local) {
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.into()),
                _ => prune_empty_parents(&local, &local_root),
            },
        }
        ledger.insert(rel.to_owned(), AppliedFileRecord { written: digest, replaced_blob, renamed_from_case: None });
        Ok(())
    };
    let mut accepted = Vec::with_capacity(changes.len());
    let mut skipped = Vec::new();
    let skip = |path: &str| crate::AgentAcceptSkipped { path: path.to_owned(), reason: why.get().to_owned() };
    let refuse = |path: &str| crate::AgentAcceptSkipped {
        path: path.to_owned(),
        reason: "it leads into git's own files or through a link, so it is not copied".to_owned(),
    };
    for change in changes {
        let old = renamed_from.get(&change.rel_path);
        if !copyable(&change.rel_path) {
            skipped.push(refuse(&change.rel_path));
            continue;
        }
        if let Some(old) = old.filter(|old| !copyable(old)) {
            skipped.push(refuse(old));
            continue;
        }
        // A case-only rename (`a.txt` → `A.txt`). Where the disk resolves both
        // spellings to one file it is renamed in place and refreshed with the task's bytes.
        let case_only =
            old.is_some_and(|o| o != &change.rel_path && o.to_lowercase() == change.rel_path.to_lowercase());
        if case_only {
            let old = old.expect("case_only implies a rename source");
            let (old_path, new_path) = (local_root.join(old), local_root.join(&change.rel_path));
            if same_file(&old_path, &new_path) {
                let prior_pair = match target(old)? {
                    Some(pair) => Some(pair),
                    None => target(&change.rel_path)?,
                };
                let (Some((_, prior_bytes)), Some(task_bytes)) = (prior_pair, task_bytes(&change.rel_path)) else {
                    skipped.push(skip(&change.rel_path));
                    continue;
                };
                let replaced_blob = save_replaced_blob(applied_dir, prior_bytes.as_deref())?;
                std::fs::rename(&old_path, &new_path)?;
                let digest = digest_of(task_bytes.as_deref());
                if prior_bytes != task_bytes {
                    match task_bytes {
                        Some(bytes) => std::fs::write(&new_path, bytes)?,
                        None => {
                            let _ = std::fs::remove_file(&new_path);
                        }
                    }
                }
                ledger.insert(
                    change.rel_path.clone(),
                    AppliedFileRecord { written: digest, replaced_blob, renamed_from_case: Some(old.clone()) },
                );
                accepted.push(change.rel_path.clone());
                continue;
            } else {
                let Some((old_target, old_prior)) = target(old)? else {
                    skipped.push(skip(old));
                    continue;
                };
                let (Some(task_bytes), Some(at_new)) = (task_bytes(&change.rel_path), existing(&new_path)) else {
                    skipped.push(skip(&change.rel_path));
                    continue;
                };
                if at_new.is_some() && at_new != task_bytes {
                    skipped.push(skip(&change.rel_path));
                    continue;
                }
                write(&mut ledger, &change.rel_path, task_bytes, at_new)?;
                write(&mut ledger, old, old_target, old_prior)?;
                accepted.push(change.rel_path.clone());
                continue;
            }
        }
        let Some((bytes, prior)) = target(&change.rel_path)? else {
            skipped.push(skip(&change.rel_path));
            continue;
        };
        write(&mut ledger, &change.rel_path, bytes, prior)?;
        accepted.push(change.rel_path.clone());
        // A rename also takes the file away from its old path (a case-only rename
        // is handled above).
        if !case_only && let Some(old) = old {
            match target(old)? {
                Some((old_bytes, old_prior)) => write(&mut ledger, old, old_bytes, old_prior)?,
                None => skipped.push(skip(old)),
            }
        }
    }
    Ok((crate::AgentAcceptOutcome { accepted, skipped }, ledger))
}

/// Reverts only the files recorded in `applied` back to the exact bytes stored in `applied_dir`
/// when [`accept_with_ledger`] replaced them, leaving untouched any file edited afterwards.
pub(crate) fn unaccept(
    root: &Path,
    applied_dir: &Path,
    applied: &BTreeMap<String, AppliedFileRecord>,
) -> IdeResult<crate::AgentAcceptOutcome> {
    if applied.is_empty() {
        return Ok(crate::AgentAcceptOutcome { accepted: Vec::new(), skipped: Vec::new() });
    }
    let local = discover(root)?;
    let local_root = local.as_ref().map_or_else(|| root.to_path_buf(), |r| r.root().to_path_buf());
    let checkout_side = Confined::new(&local_root, local.as_ref())?;
    let mut reverted = Vec::with_capacity(applied.len());
    let mut skipped = Vec::new();
    let skip = |path: &str| crate::AgentAcceptSkipped {
        path: path.to_owned(),
        reason: "the checkout has changes of its own to it; revert it by hand".to_owned(),
    };
    let refuse = |path: &str| crate::AgentAcceptSkipped {
        path: path.to_owned(),
        reason: "it leads into git's own files or through a link, so it is not touched".to_owned(),
    };

    let write_exact = |rel: &str, bytes: Option<Vec<u8>>| -> IdeResult<()> {
        let local_path = local_root.join(rel);
        if std::fs::read(&local_path).ok() == bytes {
            return Ok(());
        }
        match bytes {
            Some(bytes) => {
                if let Some(parent) = local_path.parent() {
                    std::fs::create_dir_all(parent)?;
                }
                std::fs::write(&local_path, bytes)?;
            }
            None => match std::fs::remove_file(&local_path) {
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.into()),
                _ => prune_empty_parents(&local_path, &local_root),
            },
        }
        Ok(())
    };

    let load_replaced = |rec: &AppliedFileRecord| -> IdeResult<Option<Vec<u8>>> {
        match rec.replaced_blob.as_deref() {
            None => Ok(None),
            Some(blob) => {
                if blob.contains(['/', '\\', '.']) {
                    return Err(IdeError::invalid("invalid applied backup blob name"));
                }
                let path = applied_dir.join(blob);
                let bytes = std::fs::read(&path)
                    .map_err(|e| IdeError::internal(format!("missing pre-accept backup {}: {e}", path.display())))?;
                Ok(Some(bytes))
            }
        }
    };

    for (rel, rec) in applied {
        if !checkout_side.allows(rel) {
            skipped.push(refuse(rel));
            continue;
        }
        if let Some(old) = rec.renamed_from_case.as_deref() {
            if !checkout_side.allows(old) {
                skipped.push(refuse(rel));
                continue;
            }
            let (old_path, new_path) = (local_root.join(old), local_root.join(rel));
            let Some(now) = existing(&new_path) else {
                skipped.push(skip(rel));
                continue;
            };
            if digest_of(now.as_deref()) != rec.written {
                skipped.push(skip(rel));
                continue;
            }
            let prior_bytes = load_replaced(rec)?;
            if same_file(&old_path, &new_path) && new_path.exists() {
                std::fs::rename(&new_path, &old_path)?;
                write_exact(old, prior_bytes)?;
            } else {
                write_exact(rel, None)?;
                write_exact(old, prior_bytes)?;
            }
            reverted.push(rel.clone());
            continue;
        }

        let local_path = local_root.join(rel);
        let Some(local_bytes) = existing(&local_path) else {
            skipped.push(skip(rel));
            continue;
        };
        if digest_of(local_bytes.as_deref()) != rec.written {
            skipped.push(skip(rel));
            continue;
        }
        let prior_bytes = load_replaced(rec)?;
        write_exact(rel, prior_bytes)?;
        reverted.push(rel.clone());
    }
    Ok(crate::AgentAcceptOutcome { accepted: reverted, skipped })
}

/// Formats a bounded diff summary of a worktree's changes against `base` (up to `max_bytes`)
/// for an AI Judge evaluation prompt.
pub(crate) fn diff_summary_for_judge(
    cwd: &Path,
    base: &str,
    before: &BTreeMap<String, Stamp>,
    max_bytes: usize,
) -> IdeResult<String> {
    let Some(repo) = discover(cwd)? else {
        return Ok("(not a git repository)".to_owned());
    };
    let list = without_untouched(changes(cwd, base)?, before);
    if list.is_empty() {
        return Ok("(no file changes)".to_owned());
    }
    let mut out = String::new();
    out.push_str(&format!("Changed files ({}):\n", list.len()));
    for c in &list {
        out.push_str(&format!("  - {} ({:?}, +{} -{}\n", c.rel_path, c.kind, c.added, c.removed));
        out.pop();
        out.push_str(")\n");
    }
    out.push('\n');
    for c in &list {
        if out.len() >= max_bytes {
            out.push_str("\n… [diff truncated to fit evaluation budget] …\n");
            break;
        }
        let full = repo.root().join(&c.rel_path);
        let old_bytes = repo.file_bytes_at(&full, Some(base))?.unwrap_or_default();
        let new_bytes = std::fs::read(&full).unwrap_or_default();
        if old_bytes.contains(&0) || new_bytes.contains(&0) {
            out.push_str(&format!("--- {}\n(binary file)\n\n", c.rel_path));
            continue;
        }
        let old_text = String::from_utf8_lossy(&old_bytes);
        let new_text = String::from_utf8_lossy(&new_bytes);
        let new_lines: Vec<&str> = new_text.lines().collect();
        let hunks = ide_vcs::diff_hunks(&old_text, &new_text);
        if hunks.is_empty() {
            continue;
        }
        out.push_str(&format!("--- a/{}\n+++ b/{}\n", c.old_path.as_deref().unwrap_or(&c.rel_path), c.rel_path));
        for h in hunks {
            if out.len() >= max_bytes {
                break;
            }
            out.push_str(&format!("@@ -{},{} +{},{} @@\n", h.old_start + 1, h.old_lines, h.start + 1, h.lines));
            for line in h.old_text.lines() {
                out.push('-');
                out.push_str(line);
                out.push('\n');
                if out.len() >= max_bytes {
                    break;
                }
            }
            let start = h.start as usize;
            let end = (start + h.lines as usize).min(new_lines.len());
            for &line in &new_lines[start..end] {
                out.push('+');
                out.push_str(line);
                out.push('\n');
                if out.len() >= max_bytes {
                    break;
                }
            }
        }
        out.push('\n');
    }
    Ok(out)
}

/// Size and modification time of a file, `None` once it is gone.
pub(crate) type Stamp = Option<(u64, u128)>;

pub(crate) fn stamp(path: &Path) -> Stamp {
    capture_stamp(path).unwrap_or_default()
}

fn capture_stamp(path: &Path) -> Result<Stamp, ()> {
    let meta = match std::fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(()),
    };
    let modified = meta.modified().map_err(|_| ())?.duration_since(UNIX_EPOCH).map_err(|_| ())?;
    Ok(Some((meta.len(), modified.as_nanos())))
}

/// The files already changed in `cwd` against `HEAD`, stamped so later edits to them show.
#[cfg(test)]
pub(crate) fn snapshot(cwd: &Path) -> IdeResult<BTreeMap<String, Stamp>> {
    Ok(snapshot_with_untracked(cwd)?.before)
}

#[derive(Clone, Default)]
pub(crate) struct CheckoutSnapshot {
    pub unknown: BTreeSet<String>,
    pub base: Option<PathBuf>,
    pub before: BTreeMap<String, Stamp>,
    pub untracked: BTreeSet<String>,
}

pub(crate) fn snapshot_with_untracked(cwd: &Path) -> IdeResult<CheckoutSnapshot> {
    let Some(at) = TurnRepos::of(cwd)? else { return Ok(CheckoutSnapshot::default()) };
    snapshot_files(&at, None)
}

/// Bounded worker count when reading status across nested repositories. Keeps multi-repo
/// workspaces responsive without saturating the macOS VFS lock or allocator.
const MAX_STATUS_WORKERS: usize = 4;

struct RepoSnapshotRow {
    unknown: Option<String>,
    rel: Option<(String, Stamp, bool)>,
    renamed_from: Option<String>,
}

fn snapshot_repo_rows(
    base: &Path,
    nested: bool,
    roots: &[PathBuf],
    repo: &Repo,
    entries: Vec<ide_vcs::FileStatus>,
) -> Vec<RepoSnapshotRow> {
    let mut rows = Vec::with_capacity(entries.len());
    for status in entries {
        let rel = if nested { nested_rel(base, repo, roots, &status.path) } else { Some(status.rel_path) };
        let stamp = capture_stamp(&status.path);
        let unknown = stamp.is_err().then(|| rel.clone()).flatten();
        let rel_entry = rel.map(|rel| {
            let is_untracked = status.staged.is_none() && status.unstaged == Some(ChangeKind::Untracked);
            (rel, stamp.unwrap_or_default(), is_untracked)
        });
        let renamed_from = status
            .renamed_from
            .and_then(|old| if nested { nested_rel(base, repo, roots, &repo.root().join(old)) } else { Some(old) });
        rows.push(RepoSnapshotRow { unknown, rel: rel_entry, renamed_from });
    }
    rows
}

fn snapshot_one_repo(
    base: &Path,
    nested: bool,
    roots: &[PathBuf],
    repo: &Repo,
    cancel: Option<&CancellationToken>,
) -> IdeResult<Vec<RepoSnapshotRow>> {
    let entries = match cancel {
        Some(cancel) => repo.status_cancellable(cancel)?,
        None => repo.status()?,
    };
    Ok(snapshot_repo_rows(base, nested, roots, repo, entries))
}

fn snapshot_files(at: &TurnRepos, cancel: Option<&CancellationToken>) -> IdeResult<CheckoutSnapshot> {
    if cancel.is_some_and(CancellationToken::is_cancelled) {
        return Err(IdeError::cancelled());
    }
    // Status and stamps only: no diffs or line counts, which would read every untracked file.
    let roots: Vec<PathBuf> = at.repos.iter().map(|r| r.root().to_path_buf()).collect();
    let per_repo: Vec<Vec<RepoSnapshotRow>> = if at.repos.len() <= 1 {
        let mut out = Vec::with_capacity(at.repos.len());
        for repo in &at.repos {
            out.push(snapshot_one_repo(&at.base, at.nested, &roots, repo, cancel)?);
        }
        out
    } else {
        let next = AtomicUsize::new(0);
        let work_cancel = cancel.map_or_else(CancellationToken::new, CancellationToken::child_token);
        let slots: Vec<Mutex<Option<IdeResult<Vec<RepoSnapshotRow>>>>> =
            (0..at.repos.len()).map(|_| Mutex::new(None)).collect();
        let workers = at.repos.len().min(MAX_STATUS_WORKERS);
        std::thread::scope(|scope| {
            for _ in 0..workers {
                scope.spawn(|| {
                    loop {
                        if work_cancel.is_cancelled() {
                            break;
                        }
                        let index = next.fetch_add(1, Ordering::Relaxed);
                        if index >= at.repos.len() {
                            break;
                        }
                        let res = snapshot_one_repo(&at.base, at.nested, &roots, &at.repos[index], Some(&work_cancel));
                        if res.is_err() {
                            work_cancel.cancel();
                        }
                        *slots[index].lock() = Some(res);
                    }
                });
            }
        });
        if cancel.is_some_and(CancellationToken::is_cancelled) {
            return Err(IdeError::cancelled());
        }
        let mut out = Vec::with_capacity(at.repos.len());
        for slot in slots {
            match slot.into_inner() {
                Some(Ok(rows)) => out.push(rows),
                Some(Err(err)) => return Err(err),
                None => return Err(IdeError::cancelled()),
            }
        }
        out
    };
    let mut before = BTreeMap::new();
    let mut untracked = BTreeSet::new();
    let mut unknown = BTreeSet::new();
    for rows in per_repo {
        for row in rows {
            unknown.extend(row.unknown);
            if let Some((rel, st, is_untracked)) = row.rel {
                if is_untracked {
                    untracked.insert(rel.clone());
                }
                before.insert(rel, st);
            }
            if let Some(old) = row.renamed_from {
                before.entry(old).or_insert(None);
            }
        }
    }
    Ok(CheckoutSnapshot { base: Some(at.base.clone()), before, untracked, unknown })
}

/// The files whose state changed between two snapshots of a checkout: edited, new, deleted,
/// or back to as committed.
pub(crate) fn changed_between(start: &BTreeMap<String, Stamp>, end: &BTreeMap<String, Stamp>) -> Vec<String> {
    let mut changed: Vec<String> =
        end.iter().filter(|(path, stamp)| start.get(*path) != Some(*stamp)).map(|(path, _)| path.clone()).collect();
    changed.extend(start.keys().filter(|path| !end.contains_key(*path)).cloned());
    changed
}

/// [`changed_between`] for a checkout, without the files that only left Git's status: one that is
/// on disk as it was at the start and in no commit since is ignored now, not changed.
fn changed_in_checkout(
    at: &TurnRepos,
    start: &TurnStart,
    end: &BTreeMap<String, Stamp>,
    committed: &BTreeMap<String, BTreeSet<String>>,
) -> Vec<String> {
    let mut changed = changed_between(&start.before, end);
    changed.retain(|rel| {
        let Some(was @ Some(_)) = start.before.get(rel) else { return true };
        if end.contains_key(rel) || committed.values().any(|files| files.contains(rel)) {
            return true;
        }
        let path = at.base.join(rel);
        // Without a commit at the start, a first one since can't be told from ignoring the file.
        at.owner(&path).is_none_or(|repo| at.head_then(start, repo).is_none()) || stamp(&path) != *was
    });
    changed
}

/// The changes among `changes` that the task made, when it records the files its turns
/// changed (`None`: every change counts).
pub(crate) fn made_by_task(changes: Vec<AgentChange>, touched: Option<&BTreeSet<String>>) -> Vec<AgentChange> {
    let Some(touched) = touched else { return changes };
    changes
        .into_iter()
        .filter(|c| touched.contains(&c.rel_path) || c.old_path.as_ref().is_some_and(|old| touched.contains(old)))
        .collect()
}

/// Drops the changes that were there before the task and haven't been touched since.
pub(crate) fn without_untouched(changes: Vec<AgentChange>, before: &BTreeMap<String, Stamp>) -> Vec<AgentChange> {
    changes.into_iter().filter(|c| before.get(&c.rel_path).is_none_or(|s| *s != stamp(&c.path))).collect()
}

/// The files the commits from `start` to `head` changed. `None` when that can't be told.
fn committed_between(repo: &Repo, start: Option<&str>, head: Option<&str>) -> Option<BTreeSet<String>> {
    if start == head {
        return Some(BTreeSet::new());
    }
    let files = repo.diff_revisions(start?, head?).ok()?;
    Some(files.into_iter().flat_map(|f| [Some(f.path), f.old_path]).flatten().collect())
}

/// `listed` and the files named by `lost`, those that were changed already as the task started
/// compared with how it found them rather than with the commit. One back to that drops out.
fn compare_with_start(
    at: &TurnRepos,
    listed: Vec<AgentChange>,
    lost: Vec<String>,
    before: &BTreeMap<String, Stamp>,
    saved: Option<&Path>,
) -> Vec<AgentChange> {
    let mut out = Vec::new();
    // The files to compare: which one each was at the start, and how Git lists it.
    let mut found: BTreeMap<String, (String, Option<AgentChange>)> =
        lost.into_iter().map(|rel| (rel.clone(), (rel, None))).collect();
    for mut change in listed {
        let was = std::iter::once(&change.rel_path).chain(&change.old_path).find(|rel| before.contains_key(*rel));
        // A folder (a submodule), or a name that doesn't lead back to the file, stays as Git has it.
        let folder = change.path.0.symlink_metadata().is_ok_and(|meta| meta.is_dir());
        let comparable = !folder && at.base.join(&change.rel_path) == change.path.0;
        let Some(was) = was.filter(|_| comparable).cloned() else {
            out.push(change);
            continue;
        };
        // Not moved from a file that was gone before the task.
        change.old_path = change.old_path.filter(|old| before.get(old) != Some(&None));
        found.insert(change.rel_path.clone(), (was, Some(change)));
    }
    let rels = found.keys().cloned().collect();
    let compared = compare_turn(
        &at.base,
        &rels,
        |rel| Ok(at_task_start(&found[rel].0, before, saved)?.flatten()),
        |rel| before.get(&found[rel].0).is_some_and(Option::is_some),
    );
    for mut change in compared {
        match found.remove(&change.rel_path) {
            Some((_, Some(git))) => {
                if git.old_path.is_some() || git.kind == ChangeKind::Conflicted {
                    change.kind = git.kind;
                }
                change.old_path = git.old_path;
                change.repo = git.repo;
            }
            _ if at.nested => change.repo = at.owner(&change.path.0).map(|r| IpcPath(r.root().to_path_buf())),
            _ => {}
        }
        out.push(change);
    }
    // A file that was only moved has the content it had.
    let moved = found.into_values().filter_map(|(_, git)| git).filter(|git| git.old_path.is_some());
    out.extend(moved.map(|git| AgentChange { added: 0, removed: 0, ..git }));
    out.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    out
}

/// What a path itself holds: a file's bytes, or the target a link names (what Git stores for
/// one). Never what a link points at.
#[derive(Clone, Debug, Default)]
pub(crate) struct Entry {
    link: bool,
    pub(crate) bytes: Vec<u8>,
    /// For a link on Windows that was one to a folder (`Some(true)`) or to a file: what a copy
    /// kept of it, so the link comes back as it was. `None`: not known, as for one Git holds.
    #[cfg_attr(not(windows), allow(dead_code))]
    dir: Option<bool>,
}

impl Entry {
    pub(crate) fn is_link(&self) -> bool {
        self.link
    }

    /// A file's `bytes`, or with `link` the target a link names.
    pub(crate) fn new(link: bool, bytes: Vec<u8>) -> Self {
        Self { link, bytes, dir: None }
    }
}

/// Entries are the same when they hold the same, whatever kind of link a link is.
impl PartialEq for Entry {
    fn eq(&self, other: &Self) -> bool {
        self.link == other.link && self.bytes == other.bytes
    }
}

/// Whether `path` is a link; one that can't be looked at counts as one, so nothing goes through it.
fn is_link(path: &Path) -> bool {
    link_where(path, |meta| meta.file_type().is_symlink())
}

/// Whether `path` could send a path through it elsewhere. On Windows that is every reparse point
/// (not only a symbolic link or a junction), which is what keeps a write inside the checkout; a
/// file the system compresses in place is one too, though it is no link to read or save.
fn redirects(path: &Path) -> bool {
    #[cfg(windows)]
    return link_where(path, is_reparse_point);
    #[cfg(not(windows))]
    is_link(path)
}

fn link_where(path: &Path, test: impl Fn(&std::fs::Metadata) -> bool) -> bool {
    match path.symlink_metadata() {
        Ok(meta) => test(&meta),
        // Missing, or below a file: nothing there to be a link.
        Err(e) => !matches!(e.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory),
    }
}

/// The folders of `native` (the path below the checkout), found at `path`, that are links: with
/// one, nothing at `path` is in the checkout.
fn links_above<'a>(path: &'a Path, native: &Path) -> impl Iterator<Item = &'a Path> {
    let folders = native.components().count().saturating_sub(1);
    path.ancestors().skip(1).take(folders).filter(|folder| redirects(folder))
}

pub(crate) fn under_link(path: &Path, native: &Path) -> bool {
    links_above(path, native).next().is_some()
}

fn in_linked_folder(rel: &str) -> IdeError {
    IdeError::invalid(format!("{rel} is in a folder that is now a link; roll back that link first"))
}

#[cfg(unix)]
fn link_bytes(target: PathBuf) -> Vec<u8> {
    std::os::unix::ffi::OsStringExt::into_vec(target.into_os_string())
}

#[cfg(windows)]
fn link_bytes(target: PathBuf) -> Vec<u8> {
    target.to_string_lossy().replace('\\', "/").into_bytes()
}

#[cfg(windows)]
fn symlink(target: Vec<u8>, dir: Option<bool>, path: &Path) -> std::io::Result<()> {
    let target = PathBuf::from(String::from_utf8_lossy(&target).replace('/', "\\"));
    // A link Git holds doesn't say what it is: a folder, when the target is one now.
    if dir.unwrap_or_else(|| path.parent().is_some_and(|parent| parent.join(&target).is_dir())) {
        std::os::windows::fs::symlink_dir(target, path)
    } else {
        std::os::windows::fs::symlink_file(target, path)
    }
}

/// The entry of `rel` at `path` (`Some(None)`: none), or `None` when it is there but can't be read.
pub(crate) fn on_disk(path: &Path, rel: &str) -> Option<Option<Entry>> {
    if under_link(path, Path::new(rel)) {
        return Some(None);
    }
    if !is_link(path) {
        return existing(path).map(|bytes| bytes.map(|bytes| Entry { link: false, bytes, ..Default::default() }));
    }
    std::fs::read_link(path)
        .ok()
        .map(|target| Some(Entry { link: true, bytes: link_bytes(target), dir: dir_link(path) }))
}

/// The entry of `path` at `rev`.
fn at_rev(repo: &Repo, path: &Path, rev: &str) -> IdeResult<Option<Entry>> {
    // `HEAD` could move between the two reads. Without a commit it holds nothing.
    let head;
    let rev = if rev == "HEAD" {
        let Some(commit) = repo.head()?.1 else { return Ok(None) };
        head = commit;
        head.as_str()
    } else {
        rev
    };
    let Some(bytes) = repo.file_bytes_at(path, Some(rev))? else { return Ok(None) };
    // With `core.symlinks` off, Git checks a link out as a file holding its target.
    let link = repo.diff_entry_at(path, rev)?.is_some_and(|entry| entry.mode == "120000")
        && repo.config_get_bool("core.symlinks")? != Some(false);
    Ok(Some(Entry { link, bytes, ..Default::default() }))
}

/// Whether the link at `path` is one to a folder (Windows keeps the kind in the link).
#[cfg(windows)]
fn dir_link(path: &Path) -> Option<bool> {
    use std::os::windows::fs::MetadataExt;
    const DIRECTORY: u32 = 0x10;
    path.symlink_metadata().ok().map(|meta| meta.file_attributes() & DIRECTORY != 0)
}

#[cfg(not(windows))]
fn dir_link(_: &Path) -> Option<bool> {
    None
}

/// Saves `path` as `copy`: a link as the target it names, in a `.link` file beside that name
/// (`.dirlink` for a Windows link to a folder).
fn keep_copy(path: &Path, copy: &Path) -> std::io::Result<()> {
    if is_link(path) {
        let sidecar = if dir_link(path) == Some(true) { "dirlink" } else { "link" };
        std::fs::write(copy.with_extension(sidecar), link_bytes(std::fs::read_link(path)?))
    } else {
        std::fs::copy(path, copy).map(drop)
    }
}

/// The link kept as `copy`, if one was.
fn read_link_copy(copy: &Path) -> Option<Entry> {
    [("link", Some(false)), ("dirlink", Some(true))].into_iter().find_map(|(sidecar, dir)| {
        let bytes = std::fs::read(copy.with_extension(sidecar)).ok()?;
        Some(Entry { link: true, bytes, dir: if cfg!(windows) { dir } else { None } })
    })
}

fn read_file_copy(copy: &Path) -> Option<Entry> {
    std::fs::read(copy).ok().map(|bytes| Entry { link: false, bytes, ..Default::default() })
}

fn read_copy(copy: &Path) -> Option<Entry> {
    read_link_copy(copy).or_else(|| read_file_copy(copy))
}

/// Whether a copy of a link is kept as `copy`.
fn has_link_copy(copy: &Path) -> bool {
    ["link", "dirlink"].iter().any(|sidecar| copy.with_extension(sidecar).is_file())
}

/// Files larger than this that were changed before the task keep no copy: they can't be rolled back.
pub(crate) const SAVED_MAX: u64 = 8 * 1024 * 1024;
const COPY_PASS_MAX: u64 = 256 * 1024 * 1024;
/// Untracked files a checkpoint keeps copies of. Thousands of small ones fit the byte budget but
/// take minutes to copy, and the agent's first prompt waits for them.
const UNTRACKED_COPIES_MAX: usize = 5_000;
/// Folders a package manager or a build tool can fill again: a repository that doesn't ignore them
/// has them in its snapshot, but their files are not worth a copy.
const REGENERATED_DIRS: &[&str] = &["node_modules", ".gradle", ".next", ".venv", "__pycache__"];

pub(crate) fn is_regenerated(rel: &str) -> bool {
    rel.rsplit_once('/').is_some_and(|(folder, _)| folder.split('/').any(|part| REGENERATED_DIRS.contains(&part)))
}

pub(crate) fn saved_name(rel: &str) -> String {
    use std::hash::{DefaultHasher, Hash, Hasher};
    let mut hash = DefaultHasher::new();
    rel.hash(&mut hash);
    format!("{:016x}", hash.finish())
}

/// Keeps `entry` as the copy of `rel` in `dir`, unless they are too large to; whether it did.
pub(crate) fn save_copy(dir: &Path, rel: &str, entry: &Entry) -> IdeResult<bool> {
    if entry.bytes.len() as u64 > SAVED_MAX {
        return Ok(false);
    }
    std::fs::create_dir_all(dir)?;
    let mut copy = dir.join(saved_name(rel));
    if entry.link {
        copy.set_extension(if entry.dir == Some(true) { "dirlink" } else { "link" });
    }
    std::fs::write(copy, &entry.bytes)?;
    Ok(true)
}

/// Copies the files in `before` (already changed in the checkout at `cwd` when the task started)
/// into `dir`, so rolling back the task's changes to them restores the user's own edits.
/// Whether anything was saved.
pub(crate) fn save_before(cwd: &Path, snapshot: &CheckoutSnapshot, dir: &Path) -> IdeResult<bool> {
    let owned_base;
    let base = match snapshot.base.as_deref() {
        Some(base) => base,
        None => {
            let Some(at) = TurnRepos::of(cwd)? else { return Ok(false) };
            owned_base = at.base;
            &owned_base
        }
    };
    Ok(!save_checkpoint_copies(base, &snapshot.before, &snapshot.untracked, dir, |rel, _, _| saved_name(rel))?
        .0
        .is_empty())
}

/// Copies the files of `before` that can be copied into `dir`, under the names `copy_name` gives
/// (its last argument: whether the file is a link). Returns those saved and, of them, the links.
/// Untracked files that are regenerated or too many are left out; rolling one back is refused.
pub(crate) fn save_checkpoint_copies(
    root: &Path,
    before: &BTreeMap<String, Stamp>,
    untracked: &BTreeSet<String>,
    dir: &Path,
    copy_name: impl Fn(&str, &Stamp, bool) -> String,
) -> IdeResult<(BTreeSet<String>, BTreeSet<String>)> {
    save_checkpoint_copies_cancellable(root, before, untracked, dir, copy_name, None)
}

pub(crate) fn save_checkpoint_copies_cancellable(
    root: &Path,
    before: &BTreeMap<String, Stamp>,
    untracked: &BTreeSet<String>,
    dir: &Path,
    copy_name: impl Fn(&str, &Stamp, bool) -> String,
    cancel: Option<&CancellationToken>,
) -> IdeResult<(BTreeSet<String>, BTreeSet<String>)> {
    let mut saved = BTreeSet::new();
    let mut links = BTreeSet::new();
    let mut candidates = Vec::new();
    let mut untracked_left = UNTRACKED_COPIES_MAX;
    for (rel, stamp) in before {
        if cancel.is_some_and(CancellationToken::is_cancelled) {
            return Err(IdeError::cancelled());
        }
        let is_untracked = untracked.contains(rel);
        if stamp.is_none() || is_untracked && is_regenerated(rel) {
            continue;
        }
        let path = root.join(rel);
        let meta = std::fs::symlink_metadata(&path).ok();
        let link = meta.as_ref().is_some_and(|m| m.file_type().is_symlink());
        let copy = dir.join(copy_name(rel, stamp, link));
        if link {
            links.insert(rel.clone());
        }
        if if link { has_link_copy(&copy) } else { copy.is_file() } {
            saved.insert(rel.clone());
            untracked_left = untracked_left.saturating_sub(is_untracked.into());
            continue;
        }
        // A link is kept as the target it names, which costs nothing of the budget.
        if let Some(meta) = meta
            && (link || meta.is_file() && meta.len() <= SAVED_MAX)
        {
            let len = if link { 0 } else { meta.len() };
            candidates.push((is_untracked, len, rel, path, copy, link));
        }
    }
    candidates.sort_unstable_by_key(|(untracked, len, rel, ..)| (*untracked, *len, *rel));

    let mut remaining = COPY_PASS_MAX;
    let mut skipped = 0;
    let mut skipped_bytes = 0u64;
    for (is_untracked, len, rel, path, copy, link) in candidates {
        if cancel.is_some_and(CancellationToken::is_cancelled) {
            return Err(IdeError::cancelled());
        }
        if len > remaining || is_untracked && untracked_left == 0 {
            skipped += 1;
            skipped_bytes = skipped_bytes.saturating_add(len);
            continue;
        }
        std::fs::create_dir_all(dir)?;
        let kept = if link { keep_copy(&path, &copy) } else { copy_checkpoint(&path, &copy, dir, len) };
        if kept.is_ok() {
            remaining -= len;
            untracked_left = untracked_left.saturating_sub(is_untracked.into());
            saved.insert(rel.clone());
        }
    }
    if skipped > 0 {
        tracing::info!(directory = %dir.display(), skipped, skipped_bytes, "agent checkpoint copy budget reached");
    }
    // One that can't be copied is not saved, link or not.
    links.retain(|rel| saved.contains(rel));
    Ok((saved, links))
}

fn link_or_copy_file(src: &Path, dst: &Path, dir: &Path) -> io::Result<()> {
    if dst.is_file() {
        return Ok(());
    }
    std::fs::create_dir_all(dir)?;
    match std::fs::hard_link(src, dst) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => Ok(()),
        Err(_) => {
            let mut source = std::fs::File::open(src)?;
            let mut temp = tempfile::NamedTempFile::new_in(dir)?;
            io::copy(&mut source, &mut temp)?;
            temp.persist(dst)?;
            Ok(())
        }
    }
}

/// Hard-links (or copies) immutable files just saved in `baseline_dir` into `turn_dir` under
/// their stamped turn-copy names so Turn 0 avoids copying the same files twice.
fn mirror_checkpoint_copies(
    baseline_dir: &Path,
    turn_dir: &Path,
    before: &BTreeMap<String, Stamp>,
    saved: &BTreeSet<String>,
    links: &BTreeSet<String>,
    cancel: Option<&CancellationToken>,
) -> IdeResult<(BTreeSet<String>, BTreeSet<String>)> {
    let mut mirrored = BTreeSet::new();
    let mut mirrored_links = BTreeSet::new();
    for rel in saved {
        if cancel.is_some_and(CancellationToken::is_cancelled) {
            return Err(IdeError::cancelled());
        }
        let Some(stamp) = before.get(rel) else { continue };
        let link = links.contains(rel);
        let src_stem = baseline_dir.join(saved_name(rel));
        let dst_stem = turn_dir.join(turn_copy_name(rel, stamp, link));
        let linked = if link {
            let sidecar = ["link", "dirlink"].into_iter().find(|ext| src_stem.with_extension(ext).is_file());
            match sidecar {
                Some(ext) => {
                    link_or_copy_file(&src_stem.with_extension(ext), &dst_stem.with_extension(ext), turn_dir).is_ok()
                }
                None => false,
            }
        } else {
            link_or_copy_file(&src_stem, &dst_stem, turn_dir).is_ok()
        };
        if linked {
            mirrored.insert(rel.clone());
            if link {
                mirrored_links.insert(rel.clone());
            }
        }
    }
    Ok((mirrored, mirrored_links))
}

fn copy_checkpoint(path: &Path, copy: &Path, dir: &Path, len: u64) -> io::Result<()> {
    // Bound the read even if a build grows the source after the size check. Publish only
    // complete copies so a later turn cannot reuse a partial file.
    let mut source = std::fs::File::open(path)?;
    let mut temp = tempfile::NamedTempFile::new_in(dir)?;
    if io::copy(&mut source.by_ref().take(len), &mut temp)? != len || source.read(&mut [0])? != 0 {
        return Err(io::Error::other("checkpoint source changed size while copying"));
    }
    temp.persist(copy)?;
    Ok(())
}

/// The entry of `rel` as the task found it, when it was changed already then (`Some(None)`: there
/// was no file). `None` when it was unchanged, as committed.
pub(crate) fn at_task_start(
    rel: &str,
    before: &BTreeMap<String, Stamp>,
    saved: Option<&Path>,
) -> IdeResult<Option<Option<Entry>>> {
    match before.get(rel) {
        Some(None) => Ok(Some(None)),
        Some(Some(_)) => saved.and_then(|dir| saved_copy(dir, rel)).map(|copy| Some(Some(copy))).ok_or_else(|| {
            IdeError::invalid(format!(
                "{rel} had changes of yours when the task started that weren't saved; roll it back in Git instead"
            ))
        }),
        None => Ok(None),
    }
}

/// Whether rolling `change` back to `head` drops edits made before the task, which started from
/// `base`: `before` has the file and `kept` doesn't, as a commit changed it since. Also when that
/// can't be told: the copy of the file wasn't saved, or it isn't text.
fn drops_edits(
    repo: &Repo,
    change: &AgentChange,
    base: &str,
    head: Option<&str>,
    before: &BTreeMap<String, Stamp>,
    kept: &BTreeMap<String, Stamp>,
    saved: Option<&Path>,
) -> bool {
    // A renamed file has the edits its old path had.
    let was = std::iter::once(&change.rel_path).chain(&change.old_path).find(|rel| before.contains_key(*rel));
    let Some(rel) = was.filter(|rel| !kept.contains_key(*rel)) else { return false };
    let at = |rev: &str| at_rev(repo, &repo.root().join(rel), rev).ok().map(Option::unwrap_or_default);
    let (Some(committed), Some(start), Some(head), Some(now)) = (
        at(base),
        at_task_start(rel, before, saved).ok().flatten().map(Option::unwrap_or_default),
        head.map_or_else(|| Some(Entry::default()), at),
        on_disk(&change.path, &change.rel_path).map(Option::unwrap_or_default),
    ) else {
        return true;
    };
    drops_lines(&committed.bytes, &start.bytes, &head.bytes, &now.bytes)
}

/// Whether going from `now` back to `head` loses edits made from `committed` to `start`: lines
/// added then that `now` still has and `head` doesn't, or removed then that `head` still has.
fn drops_lines(committed: &[u8], start: &[u8], head: &[u8], now: &[u8]) -> bool {
    let all = [committed, start, head, now];
    if start == head {
        return false;
    }
    if all.iter().any(|b| b.contains(&0)) || all.iter().map(|b| b.len()).sum::<usize>() > MAX_SUMMARY_BYTES {
        return true;
    }
    let [committed, start, head, now] = all.map(String::from_utf8_lossy);
    let lines = |from: u32, count: u32| from..from + count;
    // The lines of `old` that `new` doesn't have.
    let gone = |old: &str, new: &str| -> BTreeSet<u32> {
        ide_vcs::diff_hunks(old, new).iter().flat_map(|h| lines(h.old_start, h.old_lines)).collect()
    };
    let added: BTreeSet<u32> =
        ide_vcs::diff_hunks(&committed, &start).iter().flat_map(|h| lines(h.start, h.lines)).collect();
    let (not_in_head, not_now) = (gone(&start, &head), gone(&start, &now));
    if added.iter().any(|line| not_in_head.contains(line) && !not_now.contains(line)) {
        return true;
    }
    let (removed_by_head, removed_now) = (gone(&committed, &head), gone(&committed, &now));
    gone(&committed, &start).iter().any(|line| !removed_by_head.contains(line) && removed_now.contains(line))
}

fn restore_content(
    cwd: &Path,
    rev: Option<&str>,
    change: &AgentChange,
    before: &BTreeMap<String, Stamp>,
    saved: Option<&Path>,
) -> IdeResult<Option<Entry>> {
    if let Some(entry) = at_task_start(&change.rel_path, before, saved)? {
        return Ok(entry);
    }
    let Some(rev) = rev else { return Ok(None) };
    let at = change.repo.as_ref().map_or(cwd, |r| r.0.as_path());
    let repo = Repo::discover(at)?.ok_or_else(|| IdeError::invalid("not in a git repository"))?;
    at_rev(&repo, &change.path.0, rev)
}

/// The folder the files of nested repositories are named from, once looked up (`Some(None)`:
/// there is none), so a batch of files looks it up once.
type NestedBase = Option<Option<PathBuf>>;

/// Where `change` is below the checkout: its `rel_path`, unless that was written for the user
/// (the files of nested repositories are named from the folder holding them).
/// `nested_base` holds that folder once found.
/// Fails, rather than going by the name written for the user, when that folder can't be found.
fn native_rel(nested_base: &mut NestedBase, cwd: &Path, change: &AgentChange) -> IdeResult<PathBuf> {
    if change.repo.is_none() {
        return Ok(PathBuf::from(&change.rel_path));
    }
    let base = nested_base.get_or_insert_with(|| nested_repos(cwd).ok().flatten().map(|(base, _)| base));
    base.as_deref()
        .and_then(|base| change.path.0.strip_prefix(base).ok())
        .map(Path::to_path_buf)
        .ok_or_else(|| IdeError::invalid(format!("{} is not below {}", change.rel_path, cwd.display())))
}

/// Resolve the entire selection, including rename sources, before changing any files.
pub(crate) fn plan_selected<'a>(
    cwd: &Path,
    rev: Option<&str>,
    changes: impl IntoIterator<Item = &'a AgentChange>,
    before: &BTreeMap<String, Stamp>,
    saved: Option<&Path>,
) -> IdeResult<Vec<PutBack>> {
    let sources = match rev {
        Some(rev) => rename_sources(cwd, rev)?,
        None => Default::default(),
    };
    let mut seen = BTreeSet::new();
    let mut out = Vec::new();
    let mut nested_base = None;
    for change in changes {
        for change in std::iter::once(change).chain(sources.get(&change.rel_path)) {
            if !seen.insert(change.rel_path.clone()) {
                continue;
            }
            let content = restore_content(cwd, rev, change, before, saved)?;
            let native = native_rel(&mut nested_base, cwd, change)?;
            let (rel, path) = (change.rel_path.clone(), change.path.0.clone());
            out.push(PutBack { rel, native, path, content, missing: false });
        }
    }
    check_links(&out)?;
    Ok(out)
}

/// The files the task changed since it started, with what to put back. Fails, changing
/// nothing, when one can't be put back.
pub(crate) fn plan_restore(
    at: &TaskBase,
    before: &BTreeMap<String, Stamp>,
    saved: Option<&Path>,
    touched: Option<&BTreeSet<String>>,
) -> IdeResult<Vec<PutBack>> {
    let changes = at.changes(before, saved, touched)?;
    plan_selected(at.cwd(), at.rev()?.as_deref(), &changes, before, saved)
}

/// Fails, before anything is put back, when `planned` writes into a linked folder it doesn't
/// also remove.
pub(crate) fn check_links(planned: &[PutBack]) -> IdeResult<()> {
    let removed: BTreeSet<&Path> = planned.iter().filter(|f| f.content.is_none()).map(|f| f.path.as_path()).collect();
    for file in planned.iter().filter(|f| f.content.is_some()) {
        // Only the outermost link counts: the ones seen through it go when it does.
        if links_above(&file.path, &file.native).last().is_some_and(|folder| !removed.contains(folder)) {
            return Err(in_linked_folder(&file.rel));
        }
    }
    Ok(())
}

#[cfg(unix)]
fn put_at(root: &std::os::fd::OwnedFd, native: &Path, rel: &str, content: Option<Entry>) -> IdeResult<()> {
    let (dir, name) = match open_parent(root, native, content.is_some())? {
        Parent::Open(dir, name) => (dir, name),
        Parent::Absent => return Ok(()),
        Parent::Linked => {
            return match content {
                None => Ok(()),
                Some(_) => Err(in_linked_folder(rel)),
            };
        }
    };
    put_in(&dir, &name, content)
}

/// All mutations in one rollback share a checkout. Resolve its spelling once, before writing.
fn checkout_root(planned: &[PutBack]) -> IdeResult<PathBuf> {
    let first = &planned[0];
    let root = first
        .path
        .ancestors()
        .nth(first.native.components().count())
        .ok_or_else(|| IdeError::invalid(format!("{} is outside the checkout", first.path.display())))?;
    for file in planned {
        if file.native.as_os_str().is_empty()
            || file.native.components().any(|c| !matches!(c, std::path::Component::Normal(_)))
            || file.path.strip_prefix(root).ok() != Some(file.native.as_path())
        {
            return Err(IdeError::invalid(format!("{} is outside the checkout", file.path.display())));
        }
    }
    Ok(ide_core::canonicalize(root)?)
}

/// Where the folder of a file is, looked up from the checkout without following a link.
#[cfg(unix)]
enum Parent {
    /// The folder, opened, and the file's name in it.
    Open(std::os::fd::OwnedFd, std::ffi::OsString),
    Absent,
    /// A link stands in for one of the folders.
    Linked,
}

/// Open a directory without following links, using a search-only handle where available.
#[cfg(unix)]
fn open_dir(at: Option<&std::os::fd::OwnedFd>, name: &Path) -> rustix::io::Result<std::os::fd::OwnedFd> {
    use rustix::fs::{Mode, OFlags};
    let flags = OFlags::DIRECTORY | OFlags::CLOEXEC | OFlags::NOFOLLOW;
    let open = |flags: OFlags| match at {
        Some(dir) => rustix::fs::openat(dir, name, flags, Mode::empty()),
        None => rustix::fs::open(name, flags, Mode::empty()),
    };
    match open(flags | OFlags::RDONLY) {
        #[cfg(any(target_os = "linux", target_os = "android", target_os = "freebsd"))]
        Err(rustix::io::Errno::ACCESS) => open(flags | OFlags::PATH),
        found => found,
    }
}

/// Walk from the checkout handle without following links. Make missing folders when `create`.
#[cfg(unix)]
fn open_parent(root: &std::os::fd::OwnedFd, native: impl AsRef<Path>, create: bool) -> IdeResult<Parent> {
    use rustix::fs::{AtFlags, FileType, Mode};
    use rustix::io::Errno;
    let native = native.as_ref();
    let Some((file, folders)) =
        native.iter().collect::<Vec<_>>().split_last().map(|(f, d)| (f.to_os_string(), d.to_vec()))
    else {
        return Err(IdeError::invalid(format!("{} is not a path inside the checkout", native.display())));
    };
    let mut dir = root.try_clone()?;
    for folder in folders {
        dir = match open_dir(Some(&dir), Path::new(folder)) {
            Ok(next) => next,
            Err(Errno::NOENT) if !create => return Ok(Parent::Absent),
            Err(Errno::NOENT) => {
                match rustix::fs::mkdirat(&dir, folder, Mode::from_bits_truncate(0o777)) {
                    Ok(()) | Err(Errno::EXIST) => {}
                    Err(e) => return Err(io_err(e)),
                }
                open_dir(Some(&dir), Path::new(folder)).map_err(io_err)?
            }
            // A link, or something that isn't a folder.
            Err(e @ (Errno::LOOP | Errno::NOTDIR)) => {
                let stat = rustix::fs::statat(&dir, folder, AtFlags::SYMLINK_NOFOLLOW).map_err(io_err)?;
                return if FileType::from_raw_mode(stat.st_mode) == FileType::Symlink {
                    Ok(Parent::Linked)
                } else {
                    Err(io_err(e))
                };
            }
            Err(e) => return Err(io_err(e)),
        };
    }
    Ok(Parent::Open(dir, file))
}

#[cfg(unix)]
fn io_err(e: rustix::io::Errno) -> IdeError {
    std::io::Error::from(e).into()
}

/// Puts `content` at `name` in `dir`, or removes what is there when there is none. A link in the
/// way is replaced, not followed, and so is a file where a link was.
#[cfg(unix)]
fn put_in(dir: &std::os::fd::OwnedFd, name: &std::ffi::OsStr, content: Option<Entry>) -> IdeResult<()> {
    use rustix::fs::{AtFlags, FileType, Mode, OFlags};
    use std::io::Write;
    let is_link = match rustix::fs::statat(dir, name, AtFlags::SYMLINK_NOFOLLOW) {
        Ok(stat) => FileType::from_raw_mode(stat.st_mode) == FileType::Symlink,
        Err(rustix::io::Errno::NOENT) => false,
        Err(error) => return Err(io_err(error)),
    };
    if content.as_ref().is_none_or(|entry| entry.link) || is_link {
        match rustix::fs::unlinkat(dir, name, AtFlags::empty()) {
            Err(e) if e != rustix::io::Errno::NOENT => return Err(std::io::Error::from(e).into()),
            _ => {}
        }
    }
    let Some(entry) = content else { return Ok(()) };
    if entry.link {
        rustix::fs::symlinkat(entry.bytes.as_slice(), dir, name).map_err(std::io::Error::from)?;
    } else {
        let file = rustix::fs::openat(
            dir,
            name,
            OFlags::WRONLY | OFlags::CREATE | OFlags::TRUNC | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::from_bits_truncate(0o666),
        )
        .map_err(std::io::Error::from)?;
        std::fs::File::from(file).write_all(&entry.bytes)?;
    }
    Ok(())
}

#[cfg(windows)]
fn is_reparse_point(meta: &std::fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

/// Keep the parent folders open with read sharing only until the write completes.
#[cfg(windows)]
fn put_at(root: &Path, native: &Path, rel: &str, content: Option<Entry>) -> IdeResult<()> {
    let _held = match hold_parent(root, native, content.is_some())? {
        Held::Folders(folders) => folders,
        Held::Absent => return Ok(()),
        Held::Linked => {
            return match content {
                None => Ok(()),
                Some(_) => Err(in_linked_folder(rel)),
            };
        }
    };
    put_in(&root.join(native), content)
}

/// The folders of a file, looked up from the checkout without following a link.
#[cfg(windows)]
enum Held {
    /// The folders below the checkout, held until the leaf operation completes.
    Folders(Vec<std::fs::File>),
    Absent,
    /// A link (a symbolic link or a junction) stands in for one of the folders.
    Linked,
}

/// Deny delete sharing to prevent renames and write sharing to prevent turning an empty folder
/// into a reparse point in place. Ask to traverse because attributes alone don't participate in
/// sharing checks. A reparse point is opened as itself.
#[cfg(windows)]
fn hold(path: &Path) -> std::io::Result<std::fs::File> {
    use std::os::windows::fs::OpenOptionsExt;
    const FILE_TRAVERSE: u32 = 0x20;
    const FILE_READ_ATTRIBUTES: u32 = 0x80;
    const FILE_SHARE_READ: u32 = 0x1;
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    let flags = FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT;
    std::fs::OpenOptions::new()
        .access_mode(FILE_TRAVERSE | FILE_READ_ATTRIBUTES)
        .share_mode(FILE_SHARE_READ)
        .custom_flags(flags)
        .open(path)
}

#[cfg(windows)]
fn hold_root(root: &Path) -> IdeResult<std::fs::File> {
    let handle = hold(root)?;
    let meta = handle.metadata()?;
    if is_reparse_point(&meta) || !meta.is_dir() {
        return Err(IdeError::invalid(format!("{} is not a checkout folder", root.display())));
    }
    Ok(handle)
}

/// Walk from the held checkout, keeping each parent open before looking up its children.
#[cfg(windows)]
fn hold_parent(root: &Path, native: &Path, create: bool) -> IdeResult<Held> {
    use std::io::ErrorKind;
    let mut folders = Vec::new();
    let mut at = root.to_path_buf();
    let names: Vec<_> = native.iter().collect();
    let Some((_, dirs)) = names.split_last() else {
        return Err(IdeError::invalid(format!("{} is not a path inside the checkout", native.display())));
    };
    for name in dirs {
        at.push(name);
        let folder = match hold(&at) {
            Ok(folder) => folder,
            Err(e) if e.kind() == ErrorKind::NotFound && !create => return Ok(Held::Absent),
            Err(e) if e.kind() == ErrorKind::NotFound => {
                match std::fs::create_dir(&at) {
                    Ok(()) => {}
                    Err(e) if e.kind() == ErrorKind::AlreadyExists => {}
                    Err(e) => return Err(e.into()),
                }
                hold(&at)?
            }
            Err(e) => return Err(e.into()),
        };
        let kind = folder.metadata()?;
        if is_reparse_point(&kind) {
            return Ok(Held::Linked);
        }
        if !kind.is_dir() {
            return Err(
                std::io::Error::new(ErrorKind::NotADirectory, format!("{} is not a folder", at.display())).into()
            );
        }
        folders.push(folder);
    }
    Ok(Held::Folders(folders))
}

/// Puts `content` at `path`, whose folders are held, or removes what is there when there is none.
/// A link in the way is replaced, not followed, and so is a file where a link was.
#[cfg(windows)]
fn put_in(path: &Path, content: Option<Entry>) -> IdeResult<()> {
    if content.as_ref().is_none_or(|entry| entry.link) || is_link(path) {
        // Windows removes a link to a folder as a folder. Removing never follows a link.
        let removed =
            std::fs::remove_file(path).or_else(|e| if is_link(path) { std::fs::remove_dir(path) } else { Err(e) });
        match removed {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.into()),
            _ => {}
        }
    }
    let Some(entry) = content else { return Ok(()) };
    if entry.link {
        // Fails when the name is taken again meanwhile, instead of following what took it.
        symlink(entry.bytes, entry.dir, path)?;
    } else {
        write_file(path, &entry.bytes)?;
    }
    Ok(())
}

/// Writes `bytes` to the file at `path` (made when missing). A link that took the name since it
/// was looked at is what gets opened, not what it points at, and is refused.
#[cfg(windows)]
fn write_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    use std::os::windows::fs::OpenOptionsExt;
    const GENERIC_WRITE: u32 = 0x4000_0000;
    const FILE_READ_ATTRIBUTES: u32 = 0x80;
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    // No read access: a file another process shares for writing only is still written.
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .access_mode(GENERIC_WRITE | FILE_READ_ATTRIBUTES)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    if is_reparse_point(&file.metadata()?) {
        return Err(std::io::Error::other(format!("{} became a link while it was being written", path.display())));
    }
    file.set_len(0)?;
    file.write_all(bytes)
}

/// The copy of `rel` saved in `dir`, if there is one.
pub(crate) fn saved_copy(dir: &Path, rel: &str) -> Option<Entry> {
    read_copy(&dir.join(saved_name(rel)))
}

/// Whether a regular-file copy of `rel` exists in `dir` (without reading its bytes).
pub(crate) fn has_saved_copy(dir: &Path, rel: &str) -> bool {
    let copy = dir.join(saved_name(rel));
    !has_link_copy(&copy) && copy.is_file()
}

/// The checkout as one of the task's turns started: what that turn's changes are compared with
/// and rolled back to. Recorded like the task's own start: `HEAD`, the files already changed,
/// and copies of those.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TurnStart {
    /// An absent stamp alone cannot prove it is safe to remove a file on Undo.
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub unknown: BTreeSet<String>,
    /// `HEAD` then (`None` outside a repository or before its first commit).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head: Option<String>,
    /// With nested repositories, each one's `HEAD` then, by its root.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub heads: BTreeMap<String, String>,
    /// The files already changed then, stamped.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub before: BTreeMap<String, Stamp>,
    /// The files among `before` with a copy in the task's turn folder.
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub saved: BTreeSet<String>,
    /// The files only gone from disk then, in a working copy that tells them from the ones
    /// scheduled for deletion (`svn`).
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub missing: BTreeSet<String>,
    /// The files among `saved` that were links, kept as such: a link and a file can be stamped
    /// alike, so their copies are named apart.
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub links: BTreeSet<String>,
    /// The links at or above what a working copy's status listed then (`svn`): a link among
    /// them was there as the turn began, not put there by it.
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub linked: BTreeSet<String>,
    /// The files that changed while the turn ran, recorded as it ended (`None` while it runs).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub changed: Option<BTreeSet<String>>,
    /// The copies are named by file and stamp, so the turns share them; the turn recorded
    /// before that named them by file alone.
    #[serde(default, skip_serializing_if = "is_false")]
    pub stamped: bool,
    /// Only in the task file, see [`saved_turns`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since_previous: Option<SincePrevious>,
}

/// What a turn saved as its difference from the one before it no longer has.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub(crate) struct SincePrevious {
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    before: BTreeSet<String>,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    saved: BTreeSet<String>,
}

/// How the task file keeps its turns: each records every file changed or untracked as it began,
/// which in a checkout with thousands of them is nearly the same list each time. A long list is
/// written as its difference from the previous turn's.
pub(crate) mod saved_turns {
    use super::{SincePrevious, TurnStart};
    use serde::{Deserialize, Deserializer, Serialize, Serializer, de::Error};
    use std::borrow::Cow;

    /// Shorter lists are written whole.
    pub(super) const LONG: usize = 200;

    pub(crate) fn serialize<S: Serializer>(turns: &[Option<TurnStart>], to: S) -> Result<S::Ok, S::Error> {
        let mut previous: Option<&TurnStart> = None;
        let packed = turns.iter().map(|turn| {
            let turn = turn.as_ref()?;
            let from = previous.replace(turn);
            Some(from.and_then(|from| difference(from, turn)).map_or(Cow::Borrowed(turn), Cow::Owned))
        });
        packed.collect::<Vec<_>>().serialize(to)
    }

    pub(crate) fn deserialize<'de, D: Deserializer<'de>>(from: D) -> Result<Vec<Option<TurnStart>>, D::Error> {
        let mut turns = Vec::<Option<TurnStart>>::deserialize(from)?;
        let mut previous: Option<usize> = None;
        for i in 0..turns.len() {
            let (earlier, rest) = turns.split_at_mut(i);
            let Some(turn) = &mut rest[0] else { continue };
            if let Some(gone) = turn.since_previous.take() {
                let base = previous
                    .and_then(|p| earlier[p].as_ref())
                    .ok_or_else(|| D::Error::custom("a turn is saved without the one it follows"))?;
                let mut before = base.before.clone();
                before.retain(|rel, _| !gone.before.contains(rel));
                before.append(&mut turn.before);
                turn.before = before;
                turn.saved.extend(base.saved.difference(&gone.saved).cloned());
            }
            previous = Some(i);
        }
        Ok(turns)
    }

    fn difference(from: &TurnStart, turn: &TurnStart) -> Option<TurnStart> {
        if turn.before.len() < LONG {
            return None;
        }
        let new = || turn.before.iter().filter(|(rel, stamp)| from.before.get(*rel) != Some(*stamp));
        let gone = || from.before.keys().filter(|rel| !turn.before.contains_key(*rel));
        if new().count() + gone().count() > turn.before.len() / 2 {
            return None;
        }
        Some(TurnStart {
            unknown: turn.unknown.clone(),
            head: turn.head.clone(),
            heads: turn.heads.clone(),
            before: new().map(|(rel, stamp)| (rel.clone(), *stamp)).collect(),
            saved: turn.saved.difference(&from.saved).cloned().collect(),
            missing: turn.missing.clone(),
            links: turn.links.clone(),
            linked: turn.linked.clone(),
            changed: turn.changed.clone(),
            stamped: turn.stamped,
            since_previous: Some(SincePrevious {
                before: gone().cloned().collect(),
                saved: from.saved.difference(&turn.saved).cloned().collect(),
            }),
        })
    }
}

fn is_false(b: &bool) -> bool {
    !*b
}

/// The name of the copy of `rel` as stamped `stamp`: the same while the file is unchanged.
pub(crate) fn turn_copy_name(rel: &str, stamp: &Stamp, link: bool) -> String {
    let mut hasher = blake3::Hasher::new();
    hasher.update(rel.as_bytes());
    // A link and a file can be stamped alike.
    hasher.update(&[if link { 2 } else { 0 }]);
    if let Some((len, modified)) = stamp {
        hasher.update(&[1]);
        hasher.update(&len.to_le_bytes());
        hasher.update(&modified.to_le_bytes());
    }
    let hex = hasher.finalize().to_hex();
    format!("t{}", &hex[..16])
}

impl TurnStart {
    /// The name of the copy saved of `rel` as the turn began.
    fn copy_name(&self, rel: &str) -> Option<String> {
        if !self.stamped {
            return Some(saved_name(rel));
        }
        Some(turn_copy_name(rel, self.before.get(rel)?, self.links.contains(rel)))
    }

    /// The copy saved of `rel` as the turn began.
    pub(crate) fn saved_copy(&self, rel: &str, dir: &Path) -> Option<Entry> {
        self.saved.contains(rel).then_some(())?;
        let copy = dir.join(self.copy_name(rel)?);
        // What was saved is the kind it was: a file's copy isn't read as a link kept under the same name.
        match (self.stamped, self.links.contains(rel)) {
            (true, true) => read_link_copy(&copy),
            (true, false) => read_file_copy(&copy),
            (false, _) => read_copy(&copy),
        }
    }
}

/// One working-tree status pass shared between a task's initial baseline and its first turn
/// (and across attempts of a local comparison batch).
#[derive(Clone, Default)]
pub(crate) struct TurnSnapshot {
    pub head: Option<String>,
    pub heads: BTreeMap<String, String>,
    pub snapshot: CheckoutSnapshot,
    pub missing: BTreeSet<String>,
    pub linked: BTreeSet<String>,
    pub baseline_before: BTreeMap<String, Stamp>,
}

/// Both the task baseline (`.before`) and first-turn checkpoint (`.turn`) produced from one
/// [`TurnSnapshot`] with one copy pass.
pub(crate) struct InitialCheckpoint {
    pub before: BTreeMap<String, Stamp>,
    pub saved_baseline: bool,
    pub turn: TurnStart,
}

/// Captures `HEAD`s and dirty file stamps in `cwd` with a single repository discovery and status pass.
pub(crate) fn capture_turn_snapshot(cwd: &Path, cancel: Option<&CancellationToken>) -> IdeResult<Option<TurnSnapshot>> {
    if cancel.is_some_and(CancellationToken::is_cancelled) {
        return Err(IdeError::cancelled());
    }
    let Some(at) = TurnRepos::of(cwd)? else { return Ok(None) };
    let mut heads = BTreeMap::new();
    let head = if at.nested {
        for repo in &at.repos {
            if cancel.is_some_and(CancellationToken::is_cancelled) {
                return Err(IdeError::cancelled());
            }
            heads.extend(repo.head()?.1.map(|h| (root_key(repo.root()), h)));
        }
        None
    } else {
        at.repos[0].head()?.1
    };
    let snapshot = snapshot_files(&at, cancel)?;
    let baseline_before = snapshot.before.clone();
    Ok(Some(TurnSnapshot { head, heads, snapshot, missing: BTreeSet::new(), linked: BTreeSet::new(), baseline_before }))
}

/// Writes baseline copies into `baseline_dir` once and hard-links them into `turn_dir`.
pub(crate) fn save_initial_checkpoint(
    snap: &TurnSnapshot,
    baseline_dir: &Path,
    turn_dir: &Path,
    cancel: Option<&CancellationToken>,
) -> IdeResult<InitialCheckpoint> {
    let Some(base) = snap.snapshot.base.as_deref().filter(|_| !snap.snapshot.before.is_empty()) else {
        return Ok(InitialCheckpoint {
            before: snap.baseline_before.clone(),
            saved_baseline: false,
            turn: TurnStart {
                head: snap.head.clone(),
                heads: snap.heads.clone(),
                unknown: snap.snapshot.unknown.clone(),
                before: snap.snapshot.before.clone(),
                saved: BTreeSet::new(),
                links: BTreeSet::new(),
                missing: snap.missing.clone(),
                linked: snap.linked.clone(),
                changed: None,
                stamped: true,
                since_previous: None,
            },
        });
    };
    let (saved, links) = save_checkpoint_copies_cancellable(
        base,
        &snap.snapshot.before,
        &snap.snapshot.untracked,
        baseline_dir,
        |rel, _, _| saved_name(rel),
        cancel,
    )?;
    let (turn_saved, turn_links) =
        mirror_checkpoint_copies(baseline_dir, turn_dir, &snap.snapshot.before, &saved, &links, cancel)?;
    Ok(InitialCheckpoint {
        before: snap.baseline_before.clone(),
        saved_baseline: !saved.is_empty(),
        turn: TurnStart {
            head: snap.head.clone(),
            heads: snap.heads.clone(),
            unknown: snap.snapshot.unknown.clone(),
            before: snap.snapshot.before.clone(),
            saved: turn_saved,
            links: turn_links,
            missing: snap.missing.clone(),
            linked: snap.linked.clone(),
            changed: None,
            stamped: true,
            since_previous: None,
        },
    })
}

/// Records the checkout at `cwd` as a turn starts, with copies of its changed files in `dir`.
/// A copy an earlier turn saved of a file unchanged since is used rather than made again, so
/// starting a turn copies little more than what the turn before it changed.
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn start_turn(cwd: &Path, dir: &Path) -> IdeResult<TurnStart> {
    start_turn_cancellable(cwd, dir, None)
}

pub(crate) fn start_turn_cancellable(
    cwd: &Path,
    dir: &Path,
    cancel: Option<&CancellationToken>,
) -> IdeResult<TurnStart> {
    let Some(snap) = capture_turn_snapshot(cwd, cancel)? else {
        return Ok(TurnStart { stamped: true, ..Default::default() });
    };
    let base = snap.snapshot.base.as_deref().unwrap_or(cwd);
    let (saved, links) = save_checkpoint_copies_cancellable(
        base,
        &snap.snapshot.before,
        &snap.snapshot.untracked,
        dir,
        turn_copy_name,
        cancel,
    )?;
    Ok(TurnStart {
        head: snap.head,
        heads: snap.heads,
        unknown: snap.snapshot.unknown,
        before: snap.snapshot.before,
        saved,
        links,
        missing: BTreeSet::new(),
        linked: BTreeSet::new(),
        changed: None,
        stamped: true,
        since_previous: None,
    })
}

/// Removes the copies in `dir` that none of `turns` uses any more.
pub(crate) fn prune_turn_copies<'a>(dir: &Path, turns: impl IntoIterator<Item = &'a TurnStart>) {
    let used: BTreeSet<String> =
        turns.into_iter().flat_map(|t| t.saved.iter().filter_map(move |rel| t.copy_name(rel))).collect();
    let Ok(read) = std::fs::read_dir(dir) else { return };
    for entry in read.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        let kept = name.strip_suffix(".link").or_else(|| name.strip_suffix(".dirlink")).unwrap_or(&name);
        if !used.contains(kept) {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// A file to put back as it was.
pub(crate) struct PutBack {
    /// Relative to the checkout, as the task names it.
    pub rel: String,
    /// The same path as it is on disk below the checkout (`rel` writes a folder separator for
    /// a `\` that is part of a name).
    pub native: PathBuf,
    pub path: PathBuf,
    /// `None`: there was no file.
    pub content: Option<Entry>,
    /// There was no file and nothing scheduled (`svn`): if reverting a folder brings it back,
    /// it is not scheduled for deletion.
    pub missing: bool,
}

/// The files among `rels` that differ from how they were as the turn `start` began, with what
/// to put back. Fails, changing nothing, when one can't be put back.
pub(crate) fn rewind(cwd: &Path, start: &TurnStart, dir: &Path, rels: &BTreeSet<String>) -> IdeResult<Vec<PutBack>> {
    let Some(at) = TurnRepos::of(cwd)? else { return Ok(Vec::new()) };
    let mut lower_counts: BTreeMap<String, usize> = BTreeMap::new();
    for rel in rels {
        *lower_counts.entry(rel.to_lowercase()).or_default() += 1;
    }
    let mut out = Vec::new();
    for rel in rels {
        let path = at.base.join(rel);
        // A folder (a submodule, say) has nothing to put back.
        if path.symlink_metadata().is_ok_and(|m| m.is_dir()) {
            continue;
        }
        let then = at_turn_start(&at, rel, start, dir)?;
        // On a case-insensitive disk, `on_disk(&path, rel)` can read a case-only rename's new name;
        // keep the write so `put_back` deletes the new name and recreates the old one.
        let case_collision = lower_counts.get(&rel.to_lowercase()).is_some_and(|&n| n > 1);
        if !case_collision && on_disk(&path, rel).is_some_and(|now| now == then) {
            continue;
        }
        out.push(PutBack { rel: rel.clone(), native: PathBuf::from(rel), path, content: then, missing: false });
    }
    check_links(&out)?;
    Ok(out)
}

/// Writes what `rewind` or `plan_restore` planned, returning the files back to their saved
/// pre-task copy so `before` can be restamped.
pub(crate) fn put_back(
    mut planned: Vec<PutBack>,
    before: &BTreeMap<String, Stamp>,
    saved: Option<&Path>,
) -> IdeResult<Vec<(String, Stamp)>> {
    if planned.is_empty() {
        return Ok(Vec::new());
    }
    let root = checkout_root(&planned)?;
    #[cfg(unix)]
    let root = open_dir(None, &root).map_err(io_err)?;
    #[cfg(windows)]
    let _anchor = hold_root(&root)?;
    // Removals first so a case-only rename on a case-insensitive disk ends at its old name, and
    // links last: Windows makes a link to a folder a folder link only when the folder is there.
    planned.sort_by_key(|f| (f.content.is_some(), f.content.as_ref().is_some_and(|entry| entry.link)));
    let mut restamped = Vec::new();
    for file in planned {
        let should_restamp = matches!(before.get(&file.rel), Some(Some(_)))
            && file.content.is_some()
            && saved.and_then(|d| saved_copy(d, &file.rel)) == file.content;
        put_at(&root, &file.native, &file.rel, file.content)?;
        if should_restamp {
            restamped.push((file.rel, stamp(&file.path)));
        }
    }
    Ok(restamped)
}

/// Committed file changes in `repo` since `start` (`from..to`), named from `at.base`.
fn repo_committed_since(at: &TurnRepos, start: &TurnStart, repo: &Repo) -> IdeResult<BTreeSet<String>> {
    let mut out = BTreeSet::new();
    let (Some(from), Some(to)) = (at.head_then(start, repo), repo.head()?.1) else {
        return Ok(out);
    };
    if from == to {
        return Ok(out);
    }
    let prefix = rel_in(&at.base, repo.root())?;
    let named = |rel: String| if prefix.is_empty() { rel } else { format!("{prefix}/{rel}") };
    for f in repo.diff_revisions(from, &to)? {
        out.extend(f.old_path.map(named));
        out.insert(named(f.path));
    }
    Ok(out)
}

/// Full working-tree snapshot and per-repo committed changes since `start`, for resyncing an
/// incremental live-preview cursor after a watcher overflow or ignore-rule change.
pub(crate) struct FullTurnDelta {
    pub end: BTreeMap<String, Stamp>,
    pub committed: BTreeMap<String, BTreeSet<String>>,
    pub worktree: Vec<String>,
    pub all: BTreeSet<String>,
}

pub(crate) fn changed_in_turn_full(
    cwd: &Path,
    start: &TurnStart,
    cancel: Option<&CancellationToken>,
) -> IdeResult<FullTurnDelta> {
    if cancel.is_some_and(CancellationToken::is_cancelled) {
        return Err(IdeError::cancelled());
    }
    let Some(at) = TurnRepos::of(cwd)? else {
        let worktree = changed_between(&start.before, &BTreeMap::new());
        let all = worktree.iter().cloned().collect();
        return Ok(FullTurnDelta { end: BTreeMap::new(), committed: BTreeMap::new(), worktree, all });
    };
    let end = snapshot_files(&at, cancel)?.before;
    let mut committed = BTreeMap::new();
    for repo in &at.repos {
        if cancel.is_some_and(CancellationToken::is_cancelled) {
            return Err(IdeError::cancelled());
        }
        let files = repo_committed_since(&at, start, repo)?;
        if !files.is_empty() {
            committed.insert(root_key(repo.root()), files);
        }
    }
    let worktree = changed_in_checkout(&at, start, &end, &committed);
    let all = worktree.iter().chain(committed.values().flatten()).cloned().collect();
    Ok(FullTurnDelta { end, committed, worktree, all })
}

/// The files that changed in `cwd` since the turn `start` began: in the working tree (as
/// `changed_between` sees them), and in the commits made since.
pub(crate) fn changed_in_turn(cwd: &Path, start: &TurnStart) -> IdeResult<(Vec<String>, BTreeSet<String>)> {
    changed_in_turn_cancellable(cwd, start, None)
}

pub(crate) fn changed_in_turn_cancellable(
    cwd: &Path,
    start: &TurnStart,
    cancel: Option<&CancellationToken>,
) -> IdeResult<(Vec<String>, BTreeSet<String>)> {
    let full = changed_in_turn_full(cwd, start, cancel)?;
    Ok((full.worktree, full.all))
}

fn canonical_or_parent(path: &Path) -> PathBuf {
    if let Ok(canon) = ide_core::canonicalize(path) {
        return canon;
    }
    // Removed files cannot be canonicalized directly; canonicalize the deepest existing ancestor.
    let mut tail = Vec::new();
    let mut cur = path;
    while let Some(name) = cur.file_name() {
        tail.push(name.to_os_string());
        let Some(parent) = cur.parent() else { break };
        if let Ok(mut canon) = ide_core::canonicalize(parent) {
            for part in tail.into_iter().rev() {
                canon.push(part);
            }
            return canon;
        }
        cur = parent;
    }
    path.to_path_buf()
}

fn insert_snapshot_rows(live_end: &mut BTreeMap<String, Stamp>, rows: Vec<RepoSnapshotRow>) {
    for row in rows {
        if let Some((rel, st, _)) = row.rel {
            live_end.insert(rel, st);
        }
        if let Some(old) = row.renamed_from {
            live_end.entry(old).or_insert(None);
        }
    }
}

/// Incrementally updates `live_end` and `committed` using only `dirty_paths` (via pathspec-scoped
/// `Repo::status_paths`) and `dirty_roots` (via full `Repo::status` + `HEAD` check on just those
/// repositories), leaving untouched repositories at zero Git status work.
pub(crate) fn changed_in_turn_scoped(
    cwd: &Path,
    start: &TurnStart,
    live_end: &mut BTreeMap<String, Stamp>,
    committed: &mut BTreeMap<String, BTreeSet<String>>,
    dirty_paths: &[PathBuf],
    dirty_roots: &[PathBuf],
    cancel: Option<&CancellationToken>,
) -> IdeResult<(Vec<String>, BTreeSet<String>)> {
    if cancel.is_some_and(CancellationToken::is_cancelled) {
        return Err(IdeError::cancelled());
    }
    let Some(at) = TurnRepos::of(cwd)? else {
        let worktree = changed_between(&start.before, &BTreeMap::new());
        let all = worktree.iter().cloned().collect();
        return Ok((worktree, all));
    };
    let roots: Vec<PathBuf> = at.repos.iter().map(|r| r.root().to_path_buf()).collect();
    let mut full_repo_indices: BTreeSet<usize> = BTreeSet::new();
    let mut scoped_by_repo: BTreeMap<usize, Vec<PathBuf>> = BTreeMap::new();

    for root in dirty_roots {
        let canon = canonical_or_parent(root);
        if let Some(idx) = at.repos.iter().position(|r| r.root() == root || r.root() == canon) {
            full_repo_indices.insert(idx);
        }
    }

    for path in dirty_paths {
        let resolved = if at.owner(path).is_some() { path.clone() } else { canonical_or_parent(path) };
        let Some(owner) = at.owner(&resolved) else { continue };
        let Some(idx) = at.repos.iter().position(|r| r.root() == owner.root()) else { continue };
        if resolved == owner.root() {
            full_repo_indices.insert(idx);
        } else if !full_repo_indices.contains(&idx) {
            scoped_by_repo.entry(idx).or_default().push(resolved);
        }
    }

    // 1) Metadata-dirty repos (e.g. `git add` / `git commit` / `git checkout`): full status + HEAD
    //    diff for only these repositories, leaving every other repository untouched.
    for &idx in &full_repo_indices {
        if cancel.is_some_and(CancellationToken::is_cancelled) {
            return Err(IdeError::cancelled());
        }
        let repo = &at.repos[idx];
        live_end.retain(|rel, _| at.owner(&at.base.join(rel)).is_none_or(|owner| owner.root() != repo.root()));
        let rows = snapshot_one_repo(&at.base, at.nested, &roots, repo, cancel)?;
        insert_snapshot_rows(live_end, rows);
        let key = root_key(repo.root());
        let files = repo_committed_since(&at, start, repo)?;
        if files.is_empty() {
            committed.remove(&key);
        } else {
            committed.insert(key, files);
        }
    }

    // 2) Worktree-dirty repos: pathspec-scoped `status_paths` for only the changed paths.
    for (idx, mine) in scoped_by_repo {
        if cancel.is_some_and(CancellationToken::is_cancelled) {
            return Err(IdeError::cancelled());
        }
        if full_repo_indices.contains(&idx) {
            continue;
        }
        let repo = &at.repos[idx];
        for path in &mine {
            if let Ok(rel) = path.strip_prefix(&at.base) {
                let rel_str = rel.to_string_lossy().replace('\\', "/");
                if !rel_str.is_empty() {
                    let prefix = format!("{rel_str}/");
                    live_end.remove(&rel_str);
                    live_end.retain(|k, _| !k.starts_with(&prefix));
                }
            }
        }
        let entries = match cancel {
            Some(cancel) => repo.status_paths_cancellable(&mine, cancel)?,
            None => repo.status_paths(&mine)?,
        };
        let rows = snapshot_repo_rows(&at.base, at.nested, &roots, repo, entries);
        insert_snapshot_rows(live_end, rows);
    }

    let worktree = changed_in_checkout(&at, start, live_end, committed);
    let all = worktree.iter().chain(committed.values().flatten()).cloned().collect();
    Ok((worktree, all))
}

/// The entry of `rel` as the turn `start` began (`None`: no file), its copies in `dir`.
pub(crate) fn at_turn_start(at: &TurnRepos, rel: &str, start: &TurnStart, dir: &Path) -> IdeResult<Option<Entry>> {
    if let Some(entry) = saved_at_turn_start(rel, start, dir)? {
        return Ok(entry);
    }
    let path = at.base.join(rel);
    match at.owner(&path).and_then(|repo| Some((repo, at.head_then(start, repo)?))) {
        Some((repo, head)) => at_rev(repo, &path, head),
        None => Ok(None),
    }
}

/// Where `rel` was committed as the turn `start` began, if it was unchanged then: the
/// repository, its `HEAD` and the file's path.
pub(crate) fn committed_at_turn_start<'a>(
    at: &'a TurnRepos,
    rel: &str,
    start: &'a TurnStart,
) -> Option<(&'a Repo, &'a str, PathBuf)> {
    if start.before.contains_key(rel) {
        return None;
    }
    let path = at.base.join(rel);
    let repo = at.owner(&path)?;
    Some((repo, at.head_then(start, repo)?, path))
}

/// The entry of `rel` as the turn `start` began, when it was changed then (`Some(None)`: there
/// was no file). `None` when it was unchanged, as committed.
pub(crate) fn saved_at_turn_start(rel: &str, start: &TurnStart, dir: &Path) -> IdeResult<Option<Option<Entry>>> {
    match start.before.get(rel) {
        Some(None) => Ok(Some(None)),
        Some(Some(_)) => match start.saved_copy(rel, dir) {
            Some(entry) => Ok(Some(Some(entry))),
            None => Err(IdeError::invalid(format!(
                "{rel} had changes when the turn started that weren't saved; roll it back in the Commit view instead"
            ))),
        },
        None => Ok(None),
    }
}

/// Whether `rel` existed as the turn `start` began, without reading its content: files a
/// summary cannot afford to diff still need the right `Added` / `Modified` kind.
pub(crate) fn existed_at_turn_start(at: &TurnRepos, rel: &str, start: &TurnStart) -> IdeResult<bool> {
    match start.before.get(rel) {
        Some(stamp) => Ok(stamp.is_some()),
        None => {
            let path = at.base.join(rel);
            match at.owner(&path).and_then(|repo| Some((repo, at.head_then(start, repo)?))) {
                Some((repo, head)) => Ok(repo.file_mode_at(&path, Some(head)).is_ok_and(|m| m.is_some())),
                None => Ok(false),
            }
        }
    }
}

/// Added and removed lines from `old` to `new`; none for binary content. Files above
/// [`MAX_SUMMARY_BYTES`] skip the count: an unbounded diff of a huge generated file would
/// delay the turn's completion for numbers nobody asked for.
pub(crate) fn line_stats(old: Option<&[u8]>, new: Option<&[u8]>) -> (u32, u32) {
    if [old, new].iter().flatten().any(|b| b.contains(&0)) {
        return (0, 0);
    }
    if [old, new].iter().flatten().map(|b| b.len()).sum::<usize>() > MAX_SUMMARY_BYTES {
        return (0, 0);
    }
    let text = |b: Option<&[u8]>| b.map(|b| String::from_utf8_lossy(b).into_owned()).unwrap_or_default();
    ide_vcs::diff_hunks(&text(old), &text(new))
        .iter()
        .fold((0, 0), |(added, removed), h| (added + h.lines, removed + h.old_lines))
}

/// When a turn's tool calls that can write files without reporting them ran (ms since the
/// epoch). A file last modified during the turn but outside all of them was written by someone
/// else: the user saving it, or another task in the same checkout.
pub(crate) struct WriteWindows {
    pub turn_start: f64,
    pub windows: Vec<(f64, f64)>,
}

impl WriteWindows {
    /// Leeway around each call for the time its start and end take to be reported.
    const SLACK_MS: f64 = 2000.0;

    /// Whether a file modified at `modified_ms` was written by someone else. A time outside the
    /// turn (a file system whose clock differs) can't be told and stays the turn's.
    pub(crate) fn written_by_others(&self, modified_ms: f64, now: f64) -> bool {
        modified_ms >= self.turn_start
            && modified_ms <= now
            && !self
                .windows
                .iter()
                .any(|&(from, to)| modified_ms >= from - Self::SLACK_MS && modified_ms <= to + Self::SLACK_MS)
    }
}

/// Only text files small enough to preview. A generator can write thousands of files. With
/// `writes`, a file the turn's own calls didn't write is left out.
#[allow(clippy::too_many_arguments)]
pub(crate) fn turn_previews(
    cwd: &Path,
    wc: Option<&dyn ide_vcs::Backend>,
    start: &TurnStart,
    dir: &Path,
    changed: &BTreeSet<String>,
    reported: &BTreeSet<PathBuf>,
    previous: &[PathBuf],
    writes: Option<&WriteWindows>,
) -> IdeResult<Vec<crate::AgentToolDiff>> {
    if changed.is_empty() {
        return Ok(Vec::new());
    }
    let now = crate::now_ms();
    let collect = |base: &Path, then: &dyn Fn(&str) -> IdeResult<Option<Entry>>| {
        const LIMIT: u64 = 512 * 1024;
        let mut budget = crate::tool_diff::PreviewBudget::default();
        let mut out = Vec::new();
        // Spend the bounded preview budget on existing cards first, even when new files sort earlier.
        let kept: Vec<_> = previous.iter().filter_map(|path| changed.get(&rel_in(base, path).ok()?)).collect();
        let new = changed.iter().filter(|rel| !kept.contains(rel));
        for rel in kept.iter().copied().chain(new).take(64) {
            let path = base.join(rel);
            if reported.contains(&normalize_path_key(path.clone())) || under_link(&path, Path::new(rel)) {
                continue;
            }
            match std::fs::symlink_metadata(&path) {
                Ok(meta) if meta.is_file() && meta.len() <= LIMIT => {
                    let modified = meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok());
                    if let (Some(writes), Some(modified)) = (writes, modified)
                        && writes.written_by_others(modified.as_secs_f64() * 1000.0, now)
                    {
                        continue;
                    }
                }
                Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                _ => continue,
            }
            let Some(now) = on_disk(&path, rel) else { continue };
            let Ok(before) = then(rel) else { continue };
            if now == before
                || [before.as_ref(), now.as_ref()]
                    .into_iter()
                    .flatten()
                    .any(|e| e.link || e.bytes.len() as u64 > LIMIT || e.bytes.contains(&0))
            {
                continue;
            }
            let text = |e: Option<Entry>| String::from_utf8(e.unwrap_or_default().bytes);
            let (Ok(old), Ok(new)) = (text(before), text(now)) else { continue };
            let diff = budget.preview(IpcPath(path), &old, &new, "", true);
            let Some(preview) = &diff.preview else { continue };
            let full = preview.truncated;
            out.push(diff);
            if full || out.len() == 4 {
                break;
            }
        }
        out
    };
    if let Some(wc) = wc {
        let then = crate::backend_changes::turn_reader(wc, start, dir)?;
        return Ok(collect(wc.root(), &then));
    }
    let Some(at) = TurnRepos::of(cwd)? else { return Ok(Vec::new()) };
    Ok(collect(&at.base, &|rel| at_turn_start(&at, rel, start, dir)))
}

/// A changed file larger than this is listed without line counts in the turn summary.
const MAX_SUMMARY_BYTES: usize = 1024 * 1024;

/// What one turn may spend on line counts across all its files. A turn that rewrites many
/// medium files would otherwise diff them all; past this the rest are listed by kind only.
const MAX_SUMMARY_TOTAL_BYTES: usize = 4 * MAX_SUMMARY_BYTES;

/// Maximum files read from disk and baseline per turn comparison. Past this (or once
/// [`MAX_SUMMARY_TOTAL_BYTES`] is spent), remaining paths are classified from `lstat` metadata
/// alone so massive turns cannot stall turn completion for minutes.
const MAX_SUMMARY_FILES: usize = 256;

/// The files among `changed` that differ from how they were as the turn `start` began.
pub(crate) fn turn_changes(
    cwd: &Path,
    start: &TurnStart,
    dir: &Path,
    changed: &BTreeSet<String>,
) -> IdeResult<Vec<AgentChange>> {
    let Some(at) = TurnRepos::of(cwd)? else { return Ok(Vec::new()) };
    let mut out = compare_turn(
        &at.base,
        changed,
        |rel| at_turn_start(&at, rel, start, dir),
        |rel| existed_at_turn_start(&at, rel, start).unwrap_or(true),
    );
    if at.nested {
        for change in &mut out {
            change.repo = at.owner(&change.path.0).map(|r| IpcPath(r.root().to_path_buf()));
        }
    }
    Ok(out)
}

/// The files among `changed`, named from `base`, that differ from what `then` says they were.
/// `existed` answers, for files whose start snapshot was skipped as too large, whether they
/// already existed at the turn's start; `then` returns `Err` for them so they list as `Modified`.
pub(crate) fn compare_turn(
    base: &Path,
    changed: &BTreeSet<String>,
    then: impl Fn(&str) -> IdeResult<Option<Entry>>,
    existed: impl Fn(&str) -> bool,
) -> Vec<AgentChange> {
    let mut out = Vec::new();
    // Charged as files are diffed: a turn that rewrites hundreds of files stays bounded, and
    // the rest are listed with their kind and no counts rather than delaying the turn's end.
    let mut spent = 0usize;
    let mut inspected = 0usize;
    for rel in changed {
        let path = base.join(rel);
        let meta = std::fs::symlink_metadata(&path);
        // Once the byte or file budget is exhausted, skip disk reads and git baseline lookups:
        // reading thousands of blobs just to discard their line counts stalls turn completion.
        if spent >= MAX_SUMMARY_TOTAL_BYTES || inspected >= MAX_SUMMARY_FILES {
            let kind = match meta {
                Ok(m) if m.is_dir() && !m.file_type().is_symlink() => continue,
                Ok(_) => ChangeKind::Modified,
                Err(e) if e.kind() == io::ErrorKind::NotFound => ChangeKind::Deleted,
                Err(_) => continue,
            };
            out.push(AgentChange {
                rel_path: rel.clone(),
                kind,
                added: 0,
                removed: 0,
                old_path: None,
                repo: None,
                path: IpcPath(path),
                read_only: false,
                accept: None,
            });
            continue;
        }
        // A regular file larger than the summary budget is never read: listing it from
        // metadata alone keeps a huge file from stalling the end of the turn.
        let large = meta.is_ok_and(|m| m.is_file() && m.len() > MAX_SUMMARY_BYTES as u64);
        // A folder (a submodule, say) or a file that can't be read has nothing to compare.
        let now = if large { Some(Some(Entry::default())) } else { on_disk(&path, rel) };
        let Some(now) = now else { continue };
        inspected += 1;
        // The start snapshot is only read for files a summary can afford to diff; a larger
        // file keeps an existence-only baseline so it is still `Modified`, not mistaken for
        // `Added` when it already existed at the turn's start.
        let (was_there, then_entry) = if large {
            (existed(rel), None)
        } else {
            match then(rel) {
                Ok(None) => (false, None),
                Ok(t) => (true, t),
                Err(_) => {
                    out.push(AgentChange {
                        rel_path: rel.clone(),
                        kind: if now.is_none() { ChangeKind::Deleted } else { ChangeKind::Modified },
                        added: 0,
                        removed: 0,
                        old_path: None,
                        repo: None,
                        path: IpcPath(path),
                        read_only: false,
                        accept: None,
                    });
                    continue;
                }
            }
        };
        if then_entry == now {
            continue;
        }
        let kind = if !was_there {
            ChangeKind::Added
        } else if now.is_none() {
            ChangeKind::Deleted
        } else {
            ChangeKind::Modified
        };
        let (old, new) = (then_entry.as_ref(), now.as_ref());
        let cost = [old, new].iter().flatten().map(|e| e.bytes.len()).sum::<usize>();
        let (added, removed) = if spent.saturating_add(cost) > MAX_SUMMARY_TOTAL_BYTES {
            spent = MAX_SUMMARY_TOTAL_BYTES;
            (0, 0)
        } else {
            spent += cost;
            line_stats(old.map(|e| e.bytes.as_slice()), new.map(|e| e.bytes.as_slice()))
        };
        out.push(AgentChange {
            rel_path: rel.clone(),
            kind,
            added,
            removed,
            old_path: None,
            repo: None,
            path: IpcPath(path),
            read_only: false,
            accept: None,
        });
    }
    out
}

/// The text of `path` as the turn `start` began, `None` when there was no file.
pub(crate) fn turn_text(cwd: &Path, path: &Path, start: &TurnStart, dir: &Path) -> IdeResult<Option<String>> {
    let Some(at) = TurnRepos::of(cwd)? else { return Ok(None) };
    let rel = rel_in(&at.base, path)?;
    if !start.before.contains_key(&rel)
        && let Some(head) = at.owner(&at.base.join(&rel)).and_then(|repo| at.head_then(start, repo))
    {
        return file_at(cwd, path, head);
    }
    let Some(Entry { bytes, .. }) = at_turn_start(&at, &rel, start, dir)? else { return Ok(None) };
    Ok(Some(decode(path, &bytes)))
}

/// The text of `path` as the task found it, when it (or the file it was renamed from) was changed
/// already then (`Some(None)`: there was no file). `None` when it was unchanged, as committed.
/// `rev` is what the file is compared with then.
pub(crate) fn text_at_task_start(
    cwd: &Path,
    path: &Path,
    rev: Option<&str>,
    before: &BTreeMap<String, Stamp>,
    saved: Option<&Path>,
) -> IdeResult<Option<Option<String>>> {
    let at = if before.is_empty() { None } else { TurnRepos::of(cwd)? };
    let Some(at) = at else { return Ok(None) };
    let path = normalize_lexical(path);
    let Ok(mut rel) = rel_in(&at.base, &path) else { return Ok(None) };
    if !before.contains_key(&rel)
        && let Some(rev) = rev
        && let Some(repo) = at.owner(&at.base.join(&rel))
        && repo.file_mode_at(&at.base.join(&rel), Some(rev)).is_ok_and(|mode| mode.is_none())
        && let Some(source) = rename_sources(cwd, rev)?.remove(&rel)
    {
        rel = source.rel_path;
    }
    let entry = at_task_start(&rel, before, saved)?;
    Ok(entry.map(|entry| entry.map(|entry| decode(&path, &entry.bytes))))
}

/// An older version of the file at `path` as text, in the encoding the file has now.
pub(crate) fn decode(path: &Path, bytes: &[u8]) -> String {
    let encoding = match ide_vfs::load_text(path) {
        Ok(loaded) => encoding_rs::Encoding::for_label(loaded.encoding.as_bytes()).unwrap_or(encoding_rs::UTF_8),
        Err(_) => ide_vfs::detect_encoding(bytes, None),
    };
    encoding.decode(bytes).0.into_owned()
}

/// Lexically normalizes `.` and `..` components without hitting the filesystem.
pub(crate) fn normalize_lexical(path: &Path) -> PathBuf {
    use std::path::Component;
    let mut out = PathBuf::new();
    for c in path.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                if matches!(out.components().next_back(), Some(Component::Normal(_))) {
                    out.pop();
                } else if !out.has_root() {
                    out.push(c);
                }
            }
            other => out.push(other),
        }
    }
    out
}

/// The root that `before` / `touched` / `saved_name` keys are relative to for `cwd`.
pub(crate) fn baseline_root(cwd: &Path) -> PathBuf {
    TurnRepos::of(cwd).ok().flatten().map(|at| at.base).unwrap_or_else(|| cwd.to_path_buf())
}

/// Resolves the starting commit for `abs` inside `at` when the file was clean at task start.
fn starting_rev<'a>(
    at: &'a TurnRepos,
    abs: &Path,
    base_commit: Option<&'a str>,
    first_turn_head: Option<&'a str>,
    first_turn_heads: Option<&'a BTreeMap<String, String>>,
) -> Option<(&'a Repo, &'a str)> {
    let repo = at.owner(abs)?;
    let rev = if at.nested {
        first_turn_heads.and_then(|heads| heads.get(&root_key(repo.root()))).map(String::as_str)
    } else {
        base_commit.or(first_turn_head)
    }?;
    Some((repo, rev))
}

/// Reads `path` from `repo` at `rev` only when it is a regular file blob (not a symlink or submodule).
fn regular_file_at(repo: &Repo, path: &Path, rev: &str) -> IdeResult<Option<String>> {
    let mode = repo.file_mode_at(path, Some(rev))?;
    if !matches!(mode.as_deref(), Some("100644" | "100755")) {
        return Ok(None);
    }
    let encoding = match ide_vfs::load_text(path) {
        Ok(loaded) => encoding_rs::Encoding::for_label(loaded.encoding.as_bytes()).unwrap_or(encoding_rs::UTF_8),
        Err(_) => ide_vfs::detect_encoding(&repo.file_bytes_at(path, Some(rev))?.unwrap_or_default(), None),
    };
    repo.file_at(path, Some(rev), encoding)
}

/// Checks, for each `rel_path` (relative to `baseline_root`), whether its pre-task content is
/// still available from `<task>.before/` or the task's starting commit.
#[allow(clippy::too_many_arguments)]
pub(crate) fn before_availability(
    cwd: &Path,
    git_enabled: bool,
    rel_paths: &[String],
    before: &BTreeMap<String, Stamp>,
    baseline_unknown: bool,
    saved: Option<&Path>,
    base_commit: Option<&str>,
    first_turn_head: Option<&str>,
    first_turn_heads: Option<&BTreeMap<String, String>>,
) -> BTreeMap<String, bool> {
    let at = if git_enabled { TurnRepos::of(cwd).ok().flatten() } else { None };
    let base_root = at.as_ref().map_or_else(|| cwd.to_path_buf(), |a| a.base.clone());
    let mut out = BTreeMap::new();
    for rel in rel_paths {
        let available = match before.get(rel) {
            Some(None) => false,
            Some(Some(_)) => saved.is_some_and(|dir| has_saved_copy(dir, rel)),
            None if baseline_unknown => false,
            None => {
                if let Some(at) = at.as_ref() {
                    let in_base = base_root.join(rel);
                    starting_rev(at, &in_base, base_commit, first_turn_head, first_turn_heads)
                        .and_then(|(repo, rev)| repo.file_mode_at(&in_base, Some(rev)).ok().flatten())
                        .is_some_and(|mode| matches!(mode.as_str(), "100644" | "100755"))
                } else {
                    saved.is_some_and(|dir| has_saved_copy(dir, rel))
                }
            }
        };
        out.insert(rel.clone(), available);
    }
    out
}

/// Content of `path` as it was when the task started (from `<task>.before/` when dirty at task
/// start, else from the task's starting commit `base_commit`), independent of later commits.
#[allow(clippy::too_many_arguments)]
pub(crate) fn before_text(
    cwd: &Path,
    git_enabled: bool,
    path: &Path,
    before: &BTreeMap<String, Stamp>,
    baseline_unknown: bool,
    saved: Option<&Path>,
    base_commit: Option<&str>,
    first_turn_head: Option<&str>,
    first_turn_heads: Option<&BTreeMap<String, String>>,
) -> IdeResult<Option<String>> {
    let at = if git_enabled { TurnRepos::of(cwd)? } else { None };
    let base_root = at.as_ref().map_or_else(|| cwd.to_path_buf(), |a| a.base.clone());
    let abs = normalize_lexical(path);
    let rel = rel_in(&base_root, &abs)?;
    let in_base = base_root.join(&rel);
    match before.get(&rel) {
        Some(None) => Ok(None),
        Some(Some(_)) => Ok(saved
            .and_then(|dir| saved_copy(dir, &rel))
            .filter(|entry| !entry.is_link())
            .map(|entry| decode(&in_base, &entry.bytes))),
        None if baseline_unknown => Ok(None),
        None => {
            if let Some(at) = at.as_ref() {
                let Some((repo, rev)) = starting_rev(at, &in_base, base_commit, first_turn_head, first_turn_heads)
                else {
                    return Ok(None);
                };
                match regular_file_at(repo, &in_base, rev) {
                    Ok(text) => Ok(text),
                    Err(_) => Ok(None),
                }
            } else {
                Ok(saved
                    .and_then(|dir| saved_copy(dir, &rel))
                    .filter(|entry| !entry.is_link())
                    .map(|entry| decode(&in_base, &entry.bytes)))
            }
        }
    }
}

/// `path` relative to the repository at `root`, with `/` separators.
pub(crate) fn rel_in(root: &Path, path: &Path) -> IdeResult<String> {
    let rel = path
        .strip_prefix(root)
        .map(Path::to_path_buf)
        .ok()
        .or_else(|| {
            // Another spelling of the same place (a link, `/var` and `/private/var`); the file and
            // its parent directory may both have been deleted.
            let root = ide_core::canonicalize(root).ok()?;
            let parent = canonical_or_parent(path.parent()?);
            Some(parent.strip_prefix(&root).ok()?.join(path.file_name()?))
        })
        .ok_or_else(|| IdeError::invalid(format!("{} is outside the repository", path.display())))?;
    Ok(rel.components().map(|c| c.as_os_str().to_string_lossy()).collect::<Vec<_>>().join("/"))
}

pub(crate) fn file_at(cwd: &Path, path: &Path, rev: &str) -> IdeResult<Option<String>> {
    file_at_with_trust(cwd, path, rev, None)
}

pub(crate) fn file_at_with_trust(
    cwd: &Path,
    path: &Path,
    rev: &str,
    repo_trust: Option<&(dyn Fn(&Path) -> bool + Send + Sync)>,
) -> IdeResult<Option<String>> {
    let path = normalize_lexical(path);
    // With nested repositories or confined nested linked Claude worktrees, use the file's own repository.
    let repo: Option<Arc<Repo>> = if let Some(wt) = nested_linked_worktree_for_path(cwd, &path, repo_trust) {
        Repo::discover(&wt)?.map(Arc::new)
    } else if path_under_claude_worktree(cwd, &path) {
        // Never fall through to `discover(path.parent())` on a rejected/untrusted `.claude/worktrees/`.
        return Ok(None);
    } else if let Some((_, repos)) = nested_repos(cwd)? {
        let canon_path = ide_core::real_path::resolve_real(&path);
        let matched = repos
            .into_iter()
            .filter_map(|r| {
                let canon_root = ide_core::canonicalize(r.root()).ok()?;
                (path.starts_with(r.root()) || canon_path.starts_with(&canon_root))
                    .then(|| (canon_root.components().count(), canon_root, r))
            })
            .max_by_key(|(depth, _, _)| *depth);
        match matched {
            Some((_, canon_root, r)) if repo_trust.is_none_or(|check| check(&canon_root)) => Some(r),
            _ => None,
        }
    } else {
        discover(cwd)?.map(Arc::new)
    };
    let Some(repo) = repo else { return Ok(None) };
    let encoding = match ide_vfs::load_text(&path) {
        Ok(loaded) => encoding_rs::Encoding::for_label(loaded.encoding.as_bytes()).unwrap_or(encoding_rs::UTF_8),
        Err(_) => ide_vfs::detect_encoding(&repo.file_bytes_at(&path, Some(rev))?.unwrap_or_default(), None),
    };
    repo.file_at(&path, Some(rev), encoding)
}

/// A short ASCII branch-safe name from the task title.
pub(crate) fn slugify(title: &str) -> String {
    let mut out = String::new();
    for c in title.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c.to_ascii_lowercase());
        } else if !out.is_empty() && !out.ends_with('-') {
            out.push('-');
        }
        if out.len() >= 32 {
            break;
        }
    }
    let out = out.trim_matches('-');
    if out.is_empty() { "task".to_owned() } else { out.to_owned() }
}

pub(crate) fn slugify_with_suffix(title: &str, suffix: Option<&str>) -> String {
    let base = slugify(title);
    let Some(raw_suffix) = suffix.map(slugify_unbounded).filter(|s| !s.is_empty()) else {
        return base;
    };
    let suffix = match raw_suffix.get(..raw_suffix.len().min(20)) {
        Some(s) => s.trim_end_matches('-'),
        None => raw_suffix.as_str(),
    };
    if suffix.is_empty() {
        return base;
    }
    let max_base = 44usize.saturating_sub(suffix.len() + 1).max(12);
    let trimmed_base = base.get(..base.len().min(max_base)).unwrap_or(&base).trim_end_matches('-');
    let trimmed_base = if trimmed_base.is_empty() { "task" } else { trimmed_base };
    format!("{trimmed_base}-{suffix}")
}

fn slugify_unbounded(text: &str) -> String {
    let mut out = String::new();
    for c in text.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c.to_ascii_lowercase());
        } else if !out.is_empty() && !out.ends_with('-') {
            out.push('-');
        }
    }
    out.trim_matches('-').to_owned()
}

fn unique_slug(base: &str, taken: impl Fn(&str) -> bool) -> String {
    if !taken(base) {
        return base.to_owned();
    }
    (2..).map(|n| format!("{base}-{n}")).find(|s| !taken(s)).expect("unbounded")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_write_during_the_turn_but_outside_its_commands_is_someone_elses() {
        let writes = WriteWindows { turn_start: 10_000.0, windows: vec![(20_000.0, 21_000.0)] };
        let now = 60_000.0;
        assert!(!writes.written_by_others(20_500.0, now), "during the command");
        assert!(!writes.written_by_others(22_500.0, now), "within the leeway after it");
        assert!(writes.written_by_others(30_000.0, now), "well after the command");
        assert!(writes.written_by_others(12_000.0, now), "before the command, in the turn");
        assert!(!writes.written_by_others(5_000.0, now), "before the turn: a clock that differs");
        assert!(!writes.written_by_others(90_000.0, now), "after now: a clock that differs");
    }

    fn put(path: &Path, native: &Path, rel: &str, content: Option<Entry>) -> IdeResult<()> {
        let item = PutBack { path: path.into(), native: native.into(), rel: rel.into(), content, missing: false };
        put_back(vec![item], &BTreeMap::new(), None)?;
        Ok(())
    }

    fn restore(
        cwd: &Path,
        rev: Option<&str>,
        change: &AgentChange,
        before: &BTreeMap<String, Stamp>,
        saved: Option<&Path>,
    ) -> IdeResult<()> {
        let plan = plan_selected(cwd, rev, [change], before, saved)?;
        put_back(plan, before, saved)?;
        Ok(())
    }

    #[test]
    fn baseline_keeps_completed_copies_when_a_source_grows_after_measurement() {
        let repo = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(repo.path()).unwrap();
        let copies = tempfile::tempdir().unwrap();
        let dir = copies.path();
        git(&root, &["init", "-q", "-b", "main"]);
        for rel in ["a.txt", "b.txt", "z.txt"] {
            std::fs::write(root.join(rel), "base").unwrap();
        }
        git(&root, &["add", "."]);
        git(&root, &["commit", "-q", "-m", "init"]);
        std::fs::write(root.join("a.txt"), "mine").unwrap();
        std::fs::write(root.join("b.txt"), "longer edit").unwrap();
        std::fs::write(root.join("z.txt"), "later removed").unwrap();
        let snapshot = snapshot_with_untracked(&root).unwrap();
        assert!(snapshot.untracked.is_empty());
        std::fs::remove_file(root.join("z.txt")).unwrap();

        let saved = save_checkpoint_copies(&root, &snapshot.before, &snapshot.untracked, dir, |rel, _, _| {
            // The last path reaches name resolution after b.txt is measured, before copying starts.
            if rel == "z.txt" {
                std::fs::write(root.join("b.txt"), "edit grew after measurement").unwrap();
            }
            saved_name(rel)
        })
        .unwrap()
        .0;
        assert_eq!(saved, BTreeSet::from(["a.txt".into()]));
        assert_eq!(std::fs::read_dir(dir).unwrap().count(), 1, "no partial copy left behind");

        let at = TaskBase::Local { cwd: root.clone(), start: None };
        let before = &snapshot.before;
        std::fs::write(root.join("a.txt"), "agent edit").unwrap();
        let error = plan_restore(&at, before, Some(dir), None).err().expect("missing copy must fail preflight");
        assert!(error.message.contains("b.txt"));
        assert!(error.message.contains("weren't saved"));
        assert_eq!(std::fs::read_to_string(root.join("a.txt")).unwrap(), "agent edit");
        assert_eq!(std::fs::read_to_string(root.join("b.txt")).unwrap(), "edit grew after measurement");

        let changes = at.changes(before, Some(dir), None).unwrap();
        let change = changes.iter().find(|change| change.rel_path == "a.txt").unwrap();
        restore(&root, None, change, before, Some(dir)).unwrap();
        assert_eq!(std::fs::read_to_string(root.join("a.txt")).unwrap(), "mine");
    }

    #[test]
    fn the_start_of_a_task_is_its_copy_for_files_changed_before_it() {
        let dir = tempfile::tempdir().unwrap();
        let before = BTreeMap::from([
            ("copied.txt".to_owned(), Some((5, 1))),
            ("deleted.txt".to_owned(), None),
            ("not-copied.txt".to_owned(), Some((5, 1))),
        ]);
        save_copy(dir.path(), "copied.txt", &Entry::new(false, b"mine\n".to_vec())).unwrap();
        let start = |rel: &str| at_task_start(rel, &before, Some(dir.path()));

        assert_eq!(start("copied.txt").unwrap(), Some(Some(Entry::new(false, b"mine\n".to_vec()))));
        assert_eq!(start("deleted.txt").unwrap(), Some(None), "there was no file");
        assert_eq!(start("committed.txt").unwrap(), None, "as committed");
        assert!(start("not-copied.txt").unwrap_err().message.contains("not-copied.txt"));
        assert!(at_task_start("copied.txt", &before, None).is_err());
    }

    #[test]
    fn going_back_to_a_commit_drops_the_edits_it_left_out() {
        let drops = |committed: &str, start: &str, head: &str, now: &str| {
            drops_lines(committed.as_bytes(), start.as_bytes(), head.as_bytes(), now.as_bytes())
        };
        // An added line that is not in the commit, and one that is.
        assert!(drops("a\n", "a\nmine\n", "x\na\n", "x\na\nmine\n"));
        assert!(!drops("a\n", "a\nmine\n", "a\nmine\nx\n", "a\nmine\nx\ny\n"));
        // A removed line that the commit still has, and one it removed too.
        assert!(drops("a\nb\nc\n", "a\nc\n", "a\nb\nc\nx\n", "a\nc\nx\n"));
        assert!(!drops("a\nb\nc\n", "a\nc\n", "a\nc\nx\n", "a\nc\nx\ny\n"));
        // The task already replaced the edit: going back loses nothing more.
        assert!(!drops("a\n", "a\nmine\n", "a\ntheirs\n", "a\ntheirs\nx\n"));
        // Line endings alone are no edit; binary content can't be told.
        assert!(!drops("a\n", "a\r\nmine\r\n", "a\nmine\n", "a\r\nmine\r\nx\r\n"));
        assert!(drops("a", "a\0b", "a\0c", "a\0d"));
    }

    #[test]
    fn removing_is_retried_while_a_file_is_still_in_use() {
        use std::io::{Error, ErrorKind};
        // A sharing violation as Windows reports it (os error 32), a vanished folder, other errors.
        let in_use = || Error::from_raw_os_error(32);
        for (fails, outcome) in [(0, true), (3, true), (REMOVE_ATTEMPTS - 1, true), (REMOVE_ATTEMPTS, false)] {
            let mut calls = 0;
            let r = retrying(REMOVE_ATTEMPTS, Duration::ZERO, || {
                calls += 1;
                if calls <= fails { Err(in_use()) } else { Ok(()) }
            });
            assert_eq!(r.is_ok(), outcome, "{fails} failures");
            assert_eq!(calls, (fails + 1).min(REMOVE_ATTEMPTS));
        }
        let mut calls = 0;
        let gone = retrying(REMOVE_ATTEMPTS, Duration::ZERO, || {
            calls += 1;
            if calls == 1 { Err(in_use()) } else { Err(Error::from(ErrorKind::NotFound)) }
        });
        assert!(gone.is_ok(), "deleted meanwhile: done");
        assert_eq!(calls, 2);
    }

    #[test]
    fn ownership_of_reads_the_marker_and_ignores_foreign_or_broken_ones() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        std::fs::create_dir(&repo).unwrap();
        git(&repo, &["init", "-q", "-b", "main"]);
        std::fs::write(repo.join("a.txt"), "one\n").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-q", "-m", "init"]);

        assert!(ownership_of(&repo).unwrap().is_none(), "plain repository: no marker");
        let bare = tmp.path().join("plain");
        std::fs::create_dir(&bare).unwrap();
        assert!(ownership_of(&bare).unwrap().is_none(), "outside a repository");

        let worktrees = tmp.path().join("wt");
        let created = create_for_task(&repo, &worktrees, "task-1", "Fix Lexer", None).unwrap();
        let owned = ownership_of(&created.cwd).unwrap().expect("marker written by create_for_task");
        assert_eq!(owned.task_id, "task-1");
        assert_eq!(owned.repo_root, dunce::canonicalize(&repo).unwrap());
        assert_eq!(owned.worktree_root, dunce::canonicalize(&created.path).unwrap());
        assert!(owned.branch.as_deref().is_some_and(|b| b.starts_with("agent/")));

        let [git_dir, common_dir] = Repo::discover(&created.cwd).unwrap().unwrap().metadata_dirs().unwrap();
        std::fs::write(git_dir.join("openidea-worktree.json"), "{broken").unwrap();
        assert!(ownership_of(&created.cwd).unwrap().is_none(), "invalid marker is not an error");

        std::fs::write(
            git_dir.join("openidea-worktree.json"),
            serde_json::json!({"owner": "someone-else", "taskId": "x", "worktreeRoot": created.path, "repoRoot": repo})
                .to_string(),
        )
        .unwrap();
        assert!(ownership_of(&created.cwd).unwrap().is_none(), "foreign owner is ignored");

        // A repository can write the marker itself: a forged one naming another repository as
        // its owner must not be taken for OpenIDEA provenance.
        std::fs::write(
            git_dir.join("openidea-worktree.json"),
            serde_json::json!({
                "owner": "openidea-agent",
                "taskId": "task-1",
                "worktreeRoot": dunce::canonicalize(&created.cwd).unwrap(),
                "repoRoot": dunce::canonicalize(&repo).unwrap(),
            })
            .to_string(),
        )
        .unwrap();
        assert!(ownership_of(&created.cwd).unwrap().is_some(), "matching roots are accepted");
        let other = tmp.path().join("other-repo");
        std::fs::create_dir(&other).unwrap();
        git(&other, &["init", "-q", "-b", "main"]);
        std::fs::write(
            git_dir.join("openidea-worktree.json"),
            serde_json::json!({
                "owner": "openidea-agent",
                "taskId": "task-1",
                "worktreeRoot": dunce::canonicalize(&created.cwd).unwrap(),
                "repoRoot": dunce::canonicalize(&other).unwrap(),
            })
            .to_string(),
        )
        .unwrap();
        assert!(ownership_of(&created.cwd).unwrap().is_none(), "forged marker naming another owner repo is ignored");
        std::fs::write(
            git_dir.join("openidea-worktree.json"),
            serde_json::json!({
                "owner": "openidea-agent",
                "taskId": "task-1",
                "worktreeRoot": dunce::canonicalize(&other).unwrap(),
                "repoRoot": dunce::canonicalize(&repo).unwrap(),
            })
            .to_string(),
        )
        .unwrap();
        assert!(ownership_of(&created.cwd).unwrap().is_none(), "forged marker naming another worktree root is ignored");
        std::fs::write(git_dir.join("openidea-worktree.json"), "{}").unwrap();
        assert!(ownership_of(&repo).unwrap().is_none(), "main repo dir shares common dir");
        let _ = common_dir;
    }

    #[test]
    fn ownership_of_rejects_a_project_root_outside_the_owner_repository() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        std::fs::create_dir(&repo).unwrap();
        git(&repo, &["init", "-q", "-b", "main"]);
        std::fs::write(repo.join("a.txt"), "one\n").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-q", "-m", "init"]);

        let worktrees = tmp.path().join("wt");
        let created = create_for_task(&repo, &worktrees, "task-1", "Fix Lexer", None).unwrap();
        let git_dir = Repo::discover(&created.cwd).unwrap().unwrap().metadata_dirs().unwrap()[0].clone();

        let write_marker = |project_root: Option<PathBuf>| {
            std::fs::write(
                git_dir.join("openidea-worktree.json"),
                serde_json::json!({
                    "owner": "openidea-agent",
                    "taskId": "task-1",
                    "worktreeRoot": dunce::canonicalize(&created.cwd).unwrap(),
                    "repoRoot": dunce::canonicalize(&repo).unwrap(),
                    "projectRoot": project_root,
                })
                .to_string(),
            )
            .unwrap();
        };

        // The recorded subfolder is accepted: it is inside the owner repository.
        let sub = repo.join("packages").join("app");
        std::fs::create_dir_all(&sub).unwrap();
        write_marker(Some(sub.clone()));
        let owned = ownership_of(&created.cwd).unwrap().expect("subfolder project root accepted");
        assert_eq!(owned.project_root, sub);

        // A nested repository inside the recorded repository is rejected: the path-prefix
        // check used to accept it, but its git metadata belongs to another repository, so a
        // forged marker could redirect the task store to it.
        let nested = repo.join("nested-repo");
        std::fs::create_dir(&nested).unwrap();
        git(&nested, &["init", "-q", "-b", "main"]);
        write_marker(Some(nested));
        assert!(
            ownership_of(&created.cwd).unwrap().is_none(),
            "project root naming a nested repository inside the owner is ignored"
        );

        // A directory outside the owner repository has no git metadata linking it to the
        // owner, so it is rejected (the old prefix check already refused it).
        let plain = tmp.path().join("plain");
        std::fs::create_dir(&plain).unwrap();
        write_marker(Some(plain));
        assert!(ownership_of(&created.cwd).unwrap().is_none(), "project root without git metadata is ignored");
    }

    #[cfg(windows)]
    #[test]
    fn removing_waits_for_a_windows_file_lock_to_be_released() {
        use std::os::windows::fs::OpenOptionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        std::fs::create_dir(&repo).unwrap();
        git(&repo, &["init", "-q", "-b", "main"]);
        std::fs::write(repo.join("a.txt"), "one\n").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-q", "-m", "init"]);
        let worktrees = tmp.path().join("wt");
        let created = create(&repo, &worktrees, "Locked file", None).unwrap();
        let file = std::fs::OpenOptions::new().read(true).share_mode(0).open(created.path.join("a.txt")).unwrap();
        assert_eq!(std::fs::remove_file(created.path.join("a.txt")).unwrap_err().raw_os_error(), Some(32));
        let release = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(800));
            drop(file);
        });
        let result = remove(&repo, &worktrees, &created.path);
        release.join().unwrap();
        result.unwrap();
        assert!(!created.path.exists());
    }

    #[test]
    fn slugs_are_branch_safe() {
        assert_eq!(slugify("Fix lexer UTF-16 columns!"), "fix-lexer-utf-16-columns");
        assert_eq!(slugify("修复 lexer 越界"), "lexer");
        assert_eq!(slugify("修复越界"), "task");
        assert_eq!(slugify(&"a".repeat(50)).len(), 32);
        assert_eq!(unique_slug("x", |s| s == "x" || s == "x-2"), "x-3");
    }

    #[test]
    fn outside_a_repository_there_is_nothing_to_compare() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("plain");
        std::fs::create_dir(&dir).unwrap();
        std::fs::write(dir.join("a.txt"), "one\n").unwrap();

        assert!(changes(&dir, "HEAD").unwrap().is_empty());
        assert!(snapshot(&dir).unwrap().is_empty());
        assert_eq!(file_at(&dir, &dir.join("a.txt"), "HEAD").unwrap(), None);
        assert!(create(&dir, &tmp.path().join("wt"), "Edit A", None).is_err());
        assert!(remove(&dir, tmp.path(), &dir).is_err());
    }

    fn git(dir: &Path, args: &[&str]) {
        let ok = std::process::Command::new("git")
            .args([
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@t",
                "-c",
                "commit.gpgsign=false",
                // Hermetic line endings: a developer or CI runner with
                // `core.autocrlf=true` would otherwise check the fixtures out as CRLF.
                "-c",
                "core.autocrlf=false",
            ])
            .args(args)
            .current_dir(dir)
            .status()
            .unwrap()
            .success();
        assert!(ok, "git {args:?}");
    }

    #[cfg(unix)]
    #[test]
    fn attributed_changes_only_diff_the_owning_checkout() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap().join("project");
        for n in 0..15 {
            let repo = root.join(format!("repo{n:02}"));
            std::fs::create_dir_all(&repo).unwrap();
            git(&repo, &["init", "-q", "-b", "main"]);
            std::fs::write(repo.join("a.txt"), "one\n").unwrap();
            git(&repo, &["add", "a.txt"]);
            git(&repo, &["commit", "-q", "-m", "initial"]);
            std::fs::write(repo.join("a.txt"), "two\n").unwrap();
        }
        // Count real Git diff processes, not walks to discover the topology.
        let git = tmp.path().join("count-git");
        let log = tmp.path().join("count-git.log");
        std::fs::write(
            &git,
            "#!/bin/sh\nfor arg do\nif [ \"$arg\" = diff ]; then pwd >> \"$0.log\"; break; fi\ndone\nexec git \"$@\"\n",
        )
        .unwrap();
        std::fs::set_permissions(&git, std::fs::Permissions::from_mode(0o700)).unwrap();
        let at = TaskBase::Local { cwd: root, start: None };
        let before = BTreeMap::new();
        let one = BTreeSet::from(["repo07/a.txt".to_owned()]);
        let read = |touched: Option<&BTreeSet<String>>| {
            std::fs::write(&log, "").unwrap();
            let start = std::time::Instant::now();
            let changes = ide_vcs::with_git_executable(Some(&git), || at.changes(&before, None, touched).unwrap());
            let elapsed = start.elapsed();
            let calls = std::fs::read_to_string(&log).unwrap();
            eprintln!("change read: touched={:?} elapsed={elapsed:?}", touched.map(BTreeSet::len));
            (changes, calls.lines().count())
        };
        let (all, full_calls) = read(None);
        let (selected, selected_calls) = read(Some(&one));
        let (empty, empty_calls) = read(Some(&BTreeSet::new()));
        assert_eq!(all.len(), 15);
        assert_eq!(
            serde_json::to_value(selected).unwrap(),
            serde_json::to_value(made_by_task(all, Some(&one))).unwrap()
        );
        assert!(empty.is_empty());
        eprintln!("git diff children: full {full_calls}, one touched {selected_calls}, none touched {empty_calls}");
        assert!(selected_calls > 0);
        assert_eq!(selected_calls * 15, full_calls);
        assert_eq!(empty_calls, 0);
    }

    #[test]
    fn a_project_with_nested_repositories_sees_changes_in_each_one() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        let (nested, deeper) = (root.join("libs/validation"), root.join("libs/validation/pkg/sdk"));
        for repo in [&root, &nested, &deeper] {
            std::fs::create_dir_all(repo).unwrap();
            git(repo, &["init", "-q", "-b", "main"]);
            std::fs::write(repo.join("a.txt"), "one\n").unwrap();
            git(repo, &["add", "a.txt"]);
            git(repo, &["commit", "-q", "-m", "init"]);
        }
        assert!(spans_repos(&root));
        std::fs::write(root.join("mine.txt"), "the user's\n").unwrap();
        let before = snapshot(&root).unwrap();
        assert_eq!(before.keys().collect::<Vec<_>>(), ["mine.txt"]);

        std::fs::write(root.join("a.txt"), "two\n").unwrap();
        std::fs::write(nested.join("a.txt"), "two\n").unwrap();
        std::fs::write(nested.join("b.txt"), "new\n").unwrap();
        std::fs::write(deeper.join("a.txt"), "two\n").unwrap();
        let at = TaskBase::Local { cwd: root.clone(), start: None };
        let changed = at.changes(&before, None, None).unwrap();
        let listed: Vec<(&str, &Path)> =
            changed.iter().map(|c| (c.rel_path.as_str(), c.repo.as_ref().unwrap().0.as_path())).collect();
        assert_eq!(
            listed,
            [
                ("a.txt", root.as_path()),
                ("libs/validation/a.txt", nested.as_path()),
                ("libs/validation/b.txt", nested.as_path()),
                ("libs/validation/pkg/sdk/a.txt", deeper.as_path()),
            ]
        );
        assert_eq!(at.grouped_changes(&before, None, None).unwrap().uncommitted.len(), 4);
        assert_eq!(file_at(&root, &nested.join("a.txt"), "HEAD").unwrap().as_deref(), Some("one\n"));

        let rev = at.rev().unwrap();
        for change in &changed {
            restore(&root, rev.as_deref(), change, &before, None).unwrap();
        }
        for repo in [&root, &nested, &deeper] {
            assert_eq!(std::fs::read_to_string(repo.join("a.txt")).unwrap(), "one\n");
        }
        assert!(!nested.join("b.txt").exists());
        assert!(root.join("mine.txt").exists(), "the user's own change stays");
        // A deleted file cannot be canonicalized, but still belongs to its innermost repo.
        std::fs::remove_file(deeper.join("a.txt")).unwrap();
        let removed =
            at.changes(&before, None, Some(&BTreeSet::from(["libs/validation/pkg/sdk/a.txt".into()]))).unwrap();
        assert_eq!(removed.len(), 1);
        assert_eq!(removed[0].repo.as_ref().unwrap().0, deeper);
        assert_eq!(removed[0].kind, ChangeKind::Deleted);
    }

    #[test]
    fn repositories_in_folders_the_project_ignores_are_not_tracked() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        let kept = root.join("libs").join("kept");
        let (excluded, ignored) = (root.join("research").join("clones").join("x"), root.join("scratch").join("y"));
        for repo in [&root, &kept, &excluded, &ignored] {
            std::fs::create_dir_all(repo).unwrap();
            git(repo, &["init", "-q", "-b", "main"]);
            std::fs::write(repo.join("a.txt"), "one\n").unwrap();
            if repo == &root {
                std::fs::write(root.join(".gitignore"), "scratch/\n").unwrap();
            }
            git(repo, &["add", "-A"]);
            git(repo, &["commit", "-q", "-m", "init"]);
        }
        std::fs::write(root.join(".git/info/exclude"), "research/clones\n").unwrap();
        // Clones the user keeps aside, with work of their own in them.
        std::fs::remove_file(excluded.join("a.txt")).unwrap();
        std::fs::remove_file(ignored.join("a.txt")).unwrap();

        let dir = tmp.path().join("turns");
        let start = start_turn(&root, &dir).unwrap();
        let key = |p: &Path| root_key(p);
        assert_eq!(start.heads.keys().cloned().collect::<Vec<_>>(), [key(&root), key(&kept)]);
        assert!(start.before.is_empty(), "{:?}", start.before.keys().collect::<Vec<_>>());

        std::fs::write(kept.join("a.txt"), "two\n").unwrap();
        let (changed, _) = changed_in_turn(&root, &start).unwrap();
        assert_eq!(changed, ["libs/kept/a.txt"]);
    }

    #[test]
    fn worktree_changes_are_listed_against_the_base() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        std::fs::create_dir(&repo).unwrap();
        git(&repo, &["init", "-q", "-b", "main"]);
        std::fs::write(repo.join("a.txt"), "one\ntwo\n").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-q", "-m", "init"]);

        let created = create(&repo, &tmp.path().join("wt"), "Edit A", None).unwrap();
        assert_eq!(created.branch, "agent/edit-a");
        assert_eq!(created.base, "main");
        std::fs::write(created.path.join("a.txt"), "one\nTWO\nthree\n").unwrap();
        std::fs::write(created.path.join("new.txt"), "x\ny\n").unwrap();

        let got = changes(&created.path, &created.base_commit).unwrap();
        let summary: Vec<_> = got.iter().map(|c| (c.rel_path.as_str(), c.kind, c.added, c.removed)).collect();
        assert_eq!(summary, [("a.txt", ChangeKind::Modified, 2, 1), ("new.txt", ChangeKind::Added, 2, 0)]);
        let base_text = file_at(&created.path, &created.path.join("a.txt"), &created.base_commit).unwrap();
        assert_eq!(base_text.as_deref(), Some("one\ntwo\n"));

        // Changes already in the checkout drop out until they are edited again.
        let before = snapshot(&created.path).unwrap();
        std::fs::write(created.path.join("b.txt"), "b\n").unwrap();
        let rels = |c: Vec<AgentChange>| c.into_iter().map(|c| c.rel_path).collect::<Vec<_>>();
        let after = changes(&created.path, "HEAD").unwrap();
        assert_eq!(rels(without_untouched(after, &before)), ["b.txt"]);
        std::thread::sleep(std::time::Duration::from_millis(10));
        std::fs::write(created.path.join("new.txt"), "x\ny\nz\n").unwrap();
        let after = changes(&created.path, "HEAD").unwrap();
        assert_eq!(rels(without_untouched(after, &before)), ["b.txt", "new.txt"]);

        // A second task with the same title gets its own worktree.
        assert_eq!(create(&repo, &tmp.path().join("wt"), "Edit A", None).unwrap().branch, "agent/edit-a-2");
        remove(&repo, &tmp.path().join("wt"), &created.path).unwrap();
        assert!(!created.path.exists());
    }

    #[test]
    fn a_turn_copies_only_what_changed_since_the_last_one() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        std::fs::create_dir(&repo).unwrap();
        git(&repo, &["init", "-q", "-b", "main"]);
        std::fs::write(repo.join("a.txt"), "base\n").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-q", "-m", "init"]);
        let dir = tmp.path().join("turn");
        let set = |names: &[&str]| names.iter().map(|n| (*n).to_owned()).collect::<BTreeSet<_>>();
        let copy = |turn: &TurnStart, rel: &str| std::fs::read(dir.join(turn.copy_name(rel).unwrap())).ok();
        let at = |turn: &TurnStart, rel: &str| {
            at_turn_start(&TurnRepos::of(&repo).unwrap().unwrap(), rel, turn, &dir).unwrap()
        };

        std::fs::write(repo.join("a.txt"), "turn 1\n").unwrap();
        std::fs::write(repo.join("b.txt"), "b\n").unwrap();
        let first = start_turn(&repo, &dir).unwrap();
        assert_eq!(first.saved, set(&["a.txt", "b.txt"]));
        // A copy made again would replace this mark.
        std::fs::write(dir.join(first.copy_name("b.txt").unwrap()), "kept\n").unwrap();

        std::thread::sleep(std::time::Duration::from_millis(10));
        std::fs::write(repo.join("a.txt"), "turn two\n").unwrap();
        let second = start_turn(&repo, &dir).unwrap();
        assert_eq!(second.saved, set(&["a.txt", "b.txt"]));
        assert_eq!(copy(&second, "a.txt").as_deref(), Some(&b"turn two\n"[..]));
        assert_eq!(copy(&second, "b.txt").as_deref(), Some(&b"kept\n"[..]));
        // The first turn keeps its own copy of the file changed since.
        assert_eq!(at(&first, "a.txt").map(|e| e.bytes), Some(b"turn 1\n".to_vec()));

        // Back as committed: nothing to keep a copy of, and the committed text is the start.
        git(&repo, &["checkout", "--", "a.txt"]);
        let third = start_turn(&repo, &dir).unwrap();
        assert_eq!(third.saved, set(&["b.txt"]));
        assert_eq!(at(&third, "a.txt").map(|e| e.bytes), Some(b"base\n".to_vec()));

        // Dropping the earlier turns drops the copies only they used.
        prune_turn_copies(&dir, [&third]);
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        assert_eq!(copy(&third, "b.txt").as_deref(), Some(&b"kept\n"[..]));
    }

    #[test]
    fn put_back_removes_new_name_before_writing_old_name_for_case_only_rename() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        std::fs::create_dir(&repo).unwrap();
        git(&repo, &["init", "-q", "-b", "main"]);
        std::fs::write(repo.join("A.txt"), "upper\n").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-q", "-m", "init"]);

        let dir = tmp.path().join("turn");
        let start = start_turn(&repo, &dir).unwrap();
        git(&repo, &["mv", "A.txt", "a.txt"]);
        let changed = changed_in_turn(&repo, &start).unwrap().1;
        let planned = rewind(&repo, &start, &dir, &changed).unwrap();
        put_back(planned, &BTreeMap::new(), None).unwrap();

        assert_eq!(std::fs::read_to_string(repo.join("A.txt")).unwrap(), "upper\n");
        let entries: Vec<String> = std::fs::read_dir(&repo)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| n != ".git")
            .collect();
        assert_eq!(entries, ["A.txt"]);
    }

    #[cfg(unix)]
    #[test]
    fn a_turns_start_is_found_through_another_spelling_of_the_checkout() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = ide_core::canonicalize(tmp.path()).unwrap().join("repo");
        std::fs::create_dir(&repo).unwrap();
        git(&repo, &["init", "-q", "-b", "main"]);
        std::fs::write(repo.join("a.txt"), "base\n").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-q", "-m", "init"]);
        std::fs::write(repo.join("a.txt"), "turn 1\n").unwrap();
        let dir = tmp.path().join("turn");
        let start = start_turn(&repo, &dir).unwrap();
        std::fs::write(repo.join("a.txt"), "turn 2\n").unwrap();
        std::fs::write(repo.join("new.txt"), "new\n").unwrap();
        let link = tmp.path().join("link");
        std::os::unix::fs::symlink(&repo, &link).unwrap();
        for at in [&repo, &link] {
            assert_eq!(turn_text(&repo, &at.join("a.txt"), &start, &dir).unwrap().as_deref(), Some("turn 1\n"));
            assert_eq!(turn_text(&repo, &at.join("new.txt"), &start, &dir).unwrap(), None);
        }
        assert!(turn_text(&repo, &tmp.path().join("elsewhere.txt"), &start, &dir).is_err());
    }

    #[test]
    fn commits_since_the_base_are_listed_with_their_files() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        std::fs::create_dir(&repo).unwrap();
        git(&repo, &["init", "-q", "-b", "main"]);
        std::fs::write(repo.join("a.txt"), "one\n").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-q", "-m", "init"]);

        let created = create(&repo, &tmp.path().join("wt"), "Edit A", None).unwrap();
        assert!(commits(&created.path, &created.base_commit, &created.base_commit).unwrap().is_empty());

        std::fs::write(created.path.join("a.txt"), "one\ntwo\n").unwrap();
        git(&created.path, &["add", "."]);
        git(&created.path, &["commit", "-q", "-m", "change a"]);
        std::fs::write(created.path.join("b.txt"), "b\n").unwrap();
        git(&created.path, &["add", "."]);
        git(&created.path, &["commit", "-q", "-m", "add b"]);

        let head = head_of(&created.path).unwrap().1;
        let log = commits(&created.path, &created.base_commit, &head).unwrap();
        assert_eq!(log.iter().map(|c| c.summary.as_str()).collect::<Vec<_>>(), ["add b", "change a"]);
        assert_eq!(log[0].files.iter().map(|f| f.rel_path.as_str()).collect::<Vec<_>>(), ["b.txt"]);
        assert_eq!((log[0].files[0].added, log[0].files[0].removed), (1, 0));
        assert_eq!(log[1].files.iter().map(|f| f.rel_path.as_str()).collect::<Vec<_>>(), ["a.txt"]);
        assert_eq!((log[1].files[0].added, log[1].files[0].removed), (1, 0));
        assert!(log.iter().all(|c| c.parent.is_some() && !c.message.is_empty()));

        // Nothing is uncommitted after the commits; editing a committed file brings it back.
        let at = TaskBase::Worktree { cwd: created.path.clone(), base: created.base_commit.clone() };
        let grouped = at.grouped_changes(&BTreeMap::new(), None, None).unwrap();
        assert!(grouped.uncommitted.is_empty());
        assert_eq!(grouped.commits.len(), 2);
        std::fs::write(created.path.join("a.txt"), "one\ntwo\nthree\n").unwrap();
        let grouped = at.grouped_changes(&BTreeMap::new(), None, None).unwrap();
        assert_eq!(grouped.uncommitted.iter().map(|c| c.rel_path.as_str()).collect::<Vec<_>>(), ["a.txt"]);
        assert_eq!(grouped.commits.len(), 2);
    }

    #[test]
    fn an_existing_worktrees_uncommitted_files_are_compared_with_how_the_task_found_them() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        let repo = root.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        git(&repo, &["init", "-q", "-b", "main"]);
        std::fs::write(repo.join("a.txt"), "one\n").unwrap();
        std::fs::write(repo.join("b.txt"), "one\n").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-q", "-m", "init"]);
        let created = create(&repo, &root.join("wt"), "Edit A", None).unwrap();
        let file = |rel: &str| created.path.join(rel);
        for rel in ["a.txt", "b.txt"] {
            std::fs::write(file(rel), "one\nmine\n").unwrap();
        }
        std::fs::write(file("lost.txt"), "mine\n").unwrap();
        let snapshot = snapshot_with_untracked(&created.path).unwrap();
        let saved = root.join("saved");
        assert!(save_before(&created.path, &snapshot, &saved).unwrap());

        std::fs::write(file("a.txt"), "one\nmine\nagent\n").unwrap();
        git(&created.path, &["add", "a.txt"]);
        git(&created.path, &["commit", "-q", "-m", "agent"]);
        git(&created.path, &["checkout", "-q", "--", "b.txt"]);
        std::fs::remove_file(file("lost.txt")).unwrap();

        let at = TaskBase::Worktree { cwd: created.path.clone(), base: created.base_commit.clone() };
        let changes = at.changes(&snapshot.before, Some(&saved), None).unwrap();
        let rows: Vec<_> = changes.iter().map(|c| (c.rel_path.as_str(), c.kind, c.added, c.removed)).collect();
        // The commit is the task's own work here; the user's lines are not.
        assert_eq!(
            rows,
            [
                ("a.txt", ChangeKind::Modified, 1, 0),
                ("b.txt", ChangeKind::Modified, 0, 1),
                ("lost.txt", ChangeKind::Deleted, 0, 1),
            ]
        );
        let text = |rel: &str| {
            let rev = at.rev().unwrap();
            text_at_task_start(at.cwd(), &file(rel), rev.as_deref(), &snapshot.before, Some(&saved)).unwrap()
        };
        assert_eq!(text("a.txt"), Some(Some("one\nmine\n".into())));
        put_back(plan_restore(&at, &snapshot.before, Some(&saved), None).unwrap(), &snapshot.before, Some(&saved))
            .unwrap();
        assert_eq!(std::fs::read_to_string(file("a.txt")).unwrap(), "one\nmine\n");
        assert_eq!(std::fs::read_to_string(file("b.txt")).unwrap(), "one\nmine\n");
        assert_eq!(std::fs::read_to_string(file("lost.txt")).unwrap(), "mine\n");
    }

    #[test]
    fn a_rename_in_a_commit_keeps_its_old_path() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        std::fs::create_dir(&repo).unwrap();
        git(&repo, &["init", "-q", "-b", "main"]);
        std::fs::write(repo.join("a.txt"), "one\ntwo\nthree\nfour\nfive\n").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-q", "-m", "init"]);
        let base = head_of(&repo).unwrap().1;

        std::fs::rename(repo.join("a.txt"), repo.join("b.txt")).unwrap();
        std::fs::write(repo.join("b.txt"), "one\ntwo\nthree\nfour\nFIVE\n").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-q", "-m", "rename a"]);

        let head = head_of(&repo).unwrap().1;
        let log = commits(&repo, &base, &head).unwrap();
        assert_eq!(log.len(), 1);
        assert_eq!(log[0].files.len(), 1);
        assert_eq!(log[0].files[0].rel_path, "b.txt");
        assert_eq!(log[0].files[0].old_path.as_deref(), Some("a.txt"));
        assert_eq!(log[0].files[0].kind, ChangeKind::Renamed);
    }

    #[test]
    fn a_local_task_has_no_commits() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        std::fs::create_dir(&repo).unwrap();
        git(&repo, &["init", "-q", "-b", "main"]);
        std::fs::write(repo.join("a.txt"), "one\n").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-q", "-m", "init"]);
        std::fs::write(repo.join("a.txt"), "one\ntwo\n").unwrap();

        let at = TaskBase::Local { cwd: repo.clone(), start: None };
        let grouped = at.grouped_changes(&BTreeMap::new(), None, None).unwrap();
        assert!(grouped.commits.is_empty());
        assert_eq!(grouped.uncommitted.iter().map(|c| c.rel_path.as_str()).collect::<Vec<_>>(), ["a.txt"]);
    }

    #[test]
    fn a_broken_worktree_registration_still_leaves_a_deletable_folder() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        std::fs::create_dir(&repo).unwrap();
        git(&repo, &["init", "-q", "-b", "main"]);
        std::fs::write(repo.join("a.txt"), "one\n").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-q", "-m", "init"]);

        // A pruned registration (the repository moved, `git worktree prune` ran).
        let created = create(&repo, &tmp.path().join("wt"), "Edit A", None).unwrap();
        let registration = repo.join(".git/worktrees").join(created.path.file_name().unwrap());
        std::fs::remove_dir_all(registration).unwrap();
        remove(&repo, &tmp.path().join("wt"), &created.path).unwrap();
        assert!(!created.path.exists());

        // A deleted `.git` file in the worktree itself.
        let created = create(&repo, &tmp.path().join("wt"), "Edit B", None).unwrap();
        std::fs::remove_file(created.path.join(".git")).unwrap();
        remove(&repo, &tmp.path().join("wt"), &created.path).unwrap();
        assert!(!created.path.exists());

        // A folder outside the worktrees directory is never deleted by hand.
        let elsewhere = tmp.path().join("elsewhere");
        std::fs::create_dir(&elsewhere).unwrap();
        std::fs::write(elsewhere.join("keep.txt"), "x\n").unwrap();
        assert!(remove(&repo, &tmp.path().join("wt"), &elsewhere).is_err());
        assert!(elsewhere.join("keep.txt").exists());
    }

    fn accept_repo() -> (tempfile::TempDir, PathBuf, Created) {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        std::fs::create_dir(&repo).unwrap();
        git(&repo, &["init", "-q", "-b", "main"]);
        // Hermetic line endings: a machine with `core.autocrlf=true` would check
        // the fixtures and the worktree out as CRLF.
        git(&repo, &["config", "core.autocrlf", "false"]);
        std::fs::write(repo.join("a.txt"), "one\ntwo\n").unwrap();
        std::fs::write(repo.join("gone.txt"), "bye\n").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-q", "-m", "init"]);
        let created = create(&repo, &tmp.path().join("wt"), "Edit A", None).unwrap();
        (tmp, repo, created)
    }

    fn listed(cwd: &Path, base: &str) -> Vec<AgentChange> {
        without_untouched(changes(cwd, base).unwrap(), &BTreeMap::new())
    }

    #[test]
    fn accept_moves_a_renamed_file_and_maps_paths_from_a_project_folder() {
        let (_tmp, repo, created) = accept_repo();
        std::fs::create_dir(created.path.join("app")).unwrap();
        git(&created.path, &["mv", "a.txt", "app/moved.txt"]);
        std::fs::write(created.path.join("app/new.txt"), "n\n").unwrap();
        git(&created.path, &["add", "."]);
        git(&created.path, &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "move"]);

        // The task's project is the repository's `app` folder.
        let project = repo.join("app");
        std::fs::create_dir(&project).unwrap();
        let changes = listed(&created.path, &created.base_commit);
        let outcome = accept(&project, &created.path, &created.base_commit, &changes).unwrap();
        assert!(outcome.skipped.is_empty(), "{:?}", outcome.skipped);
        assert_eq!(std::fs::read_to_string(repo.join("app/moved.txt")).unwrap(), "one\ntwo\n");
        assert_eq!(std::fs::read_to_string(repo.join("app/new.txt")).unwrap(), "n\n");
        assert!(!repo.join("a.txt").exists(), "the rename's old path is gone");
        assert!(!repo.join("app/app").exists());
    }

    #[test]
    fn accept_treats_a_crlf_checkout_of_the_base_as_unchanged() {
        let (_tmp, repo, created) = accept_repo();
        // The checkout holds the committed text with CRLF line ends, as core.autocrlf leaves it.
        std::fs::write(repo.join("a.txt"), "one\r\ntwo\r\n").unwrap();
        std::fs::write(created.path.join("a.txt"), "one\nTWO\n").unwrap();
        git(&created.path, &["mv", "gone.txt", "kept.txt"]);
        std::fs::write(repo.join("gone.txt"), "bye\r\n").unwrap();
        let changes = listed(&created.path, &created.base_commit);
        let outcome = accept(&repo, &created.path, &created.base_commit, &changes).unwrap();
        assert!(outcome.skipped.is_empty(), "{:?}", outcome.skipped);
        assert_eq!(std::fs::read_to_string(repo.join("a.txt")).unwrap(), "one\nTWO\n");
        assert!(repo.join("kept.txt").exists() && !repo.join("gone.txt").exists());
    }

    #[test]
    fn accept_applies_a_case_only_rename() {
        let (_tmp, repo, created) = accept_repo();
        git(&created.path, &["mv", "a.txt", "A.txt"]);
        let changes = listed(&created.path, &created.base_commit);
        let outcome = accept(&repo, &created.path, &created.base_commit, &changes).unwrap();
        assert!(outcome.skipped.is_empty(), "{:?}", outcome.skipped);
        let names: Vec<_> = std::fs::read_dir(&repo)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|n| n.eq_ignore_ascii_case("a.txt"))
            .collect();
        assert_eq!(names, ["A.txt"]);
    }

    #[test]
    fn a_case_only_rename_keeps_a_file_the_checkout_has_at_the_new_name() {
        let (_tmp, repo, created) = accept_repo();
        std::fs::write(repo.join("A.txt"), "mine\n").unwrap();
        if std::fs::read_to_string(repo.join("a.txt")).unwrap() == "mine\n" {
            eprintln!("this disk doesn't tell a.txt from A.txt; nothing to check");
            return;
        }
        git(&created.path, &["mv", "a.txt", "A.txt"]);
        let changes = listed(&created.path, &created.base_commit);
        let outcome = accept(&repo, &created.path, &created.base_commit, &changes).unwrap();
        assert_eq!(outcome.skipped.iter().map(|s| s.path.as_str()).collect::<Vec<_>>(), ["A.txt"]);
        assert_eq!(std::fs::read_to_string(repo.join("A.txt")).unwrap(), "mine\n");
        assert_eq!(std::fs::read_to_string(repo.join("a.txt")).unwrap(), "one\ntwo\n");
    }

    #[cfg(unix)]
    #[test]
    fn accept_leaves_a_checkout_file_it_cannot_read() {
        use std::os::unix::fs::PermissionsExt;
        let (_tmp, repo, created) = accept_repo();
        std::fs::write(created.path.join("new.txt"), "task\n").unwrap();
        std::fs::write(repo.join("new.txt"), "mine\n").unwrap();
        std::fs::set_permissions(repo.join("new.txt"), std::fs::Permissions::from_mode(0o200)).unwrap();
        if std::fs::read(repo.join("new.txt")).is_ok() {
            eprintln!("running as a user that reads any file; nothing to check");
            return;
        }
        let changes = listed(&created.path, &created.base_commit);
        let outcome = accept(&repo, &created.path, &created.base_commit, &changes).unwrap();
        std::fs::set_permissions(repo.join("new.txt"), std::fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(outcome.skipped.iter().map(|s| s.path.as_str()).collect::<Vec<_>>(), ["new.txt"]);
        assert_eq!(std::fs::read_to_string(repo.join("new.txt")).unwrap(), "mine\n");
    }

    #[cfg(windows)]
    #[test]
    fn accept_does_not_write_into_the_checkouts_git_folder_through_its_short_name() {
        let (_tmp, repo, created) = accept_repo();
        if !repo.join("GIT~1").join("HEAD").is_file() {
            eprintln!("8.3 short names are disabled on this volume; nothing to check");
            return;
        }
        // Written in the worktree under the name the checkout's `.git` folder also has.
        let wt = &created.path;
        std::fs::rename(wt.join(".git"), wt.join("gitfile")).unwrap();
        std::fs::create_dir_all(wt.join("GIT~1").join("hooks")).unwrap();
        std::fs::write(wt.join("GIT~1").join("hooks").join("pre-commit"), "#!/bin/sh\nexit 0\n").unwrap();
        std::fs::rename(wt.join("gitfile"), wt.join(".git")).unwrap();
        std::fs::write(wt.join("a.txt"), "one\nTWO\n").unwrap();

        let changes = listed(wt, &created.base_commit);
        assert!(changes.iter().any(|c| c.rel_path == "GIT~1/hooks/pre-commit"), "control: git lists it");
        let outcome = accept(&repo, wt, &created.base_commit, &changes).unwrap();
        assert!(!repo.join(".git").join("hooks").join("pre-commit").exists(), "{outcome:?}");
        assert_eq!(outcome.accepted, ["a.txt"]);
        assert_eq!(outcome.skipped.iter().map(|s| s.path.as_str()).collect::<Vec<_>>(), ["GIT~1/hooks/pre-commit"]);
    }

    #[test]
    fn accept_refuses_paths_that_lead_into_git_metadata_under_any_spelling() {
        let (tmp, repo, _created) = accept_repo();
        let checkout = Confined::new(&repo, Repo::discover(&repo).unwrap().as_ref()).unwrap();
        for rel in [
            ".git/hooks/pre-commit",
            ".GIT/hooks/pre-commit",
            ".git./hooks/pre-commit",
            ".git /hooks/pre-commit",
            ".git::$INDEX_ALLOCATION/hooks/pre-commit",
            "sub/.git/config",
            "../outside.txt",
        ] {
            assert!(!checkout.allows(rel), "{rel}");
        }
        assert!(checkout.allows("src/new.txt"));
        assert!(checkout.allows(".github/workflows/ci.yml"));

        // git's folder under another name inside the tree (`--separate-git-dir`).
        let separate = tmp.path().join("separate");
        std::fs::create_dir(&separate).unwrap();
        git(&separate, &["init", "-q", "--separate-git-dir", "meta", "-b", "main"]);
        let side = Confined::new(&separate, Repo::discover(&separate).unwrap().as_ref()).unwrap();
        assert!(!side.allows("meta/hooks/pre-commit"));
        assert!(side.allows("metadata.txt"));
    }

    /// A link the task left in its worktree, or a linked folder in the checkout: neither is followed.
    #[test]
    fn accept_does_not_follow_links_on_either_side() {
        let (tmp, repo, created) = accept_repo();
        let outside = tmp.path().join("outside");
        std::fs::create_dir(&outside).unwrap();
        std::fs::write(outside.join("secret.txt"), "secret\n").unwrap();
        // A folder link in the checkout (a junction on Windows, which needs no privilege).
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, repo.join("linked")).unwrap();
        #[cfg(windows)]
        assert!(
            std::process::Command::new("cmd")
                .args(["/c", "mklink", "/J"])
                .arg(repo.join("linked"))
                .arg(&outside)
                .output()
                .unwrap()
                .status
                .success()
        );
        std::fs::create_dir(created.path.join("linked")).unwrap();
        std::fs::write(created.path.join("linked/new.txt"), "x\n").unwrap();
        std::fs::write(created.path.join("a.txt"), "one\nTWO\n").unwrap();
        // A file link in the worktree, where the platform lets this user create one.
        #[cfg(unix)]
        let file_link = std::os::unix::fs::symlink(outside.join("secret.txt"), created.path.join("copied.txt"));
        #[cfg(windows)]
        let file_link = std::os::windows::fs::symlink_file(outside.join("secret.txt"), created.path.join("copied.txt"));
        if let Err(e) = &file_link {
            eprintln!("no file link ({e}); checking the folder link only");
        }

        let changes: Vec<_> = listed(&created.path, &created.base_commit);
        let outcome = accept(&repo, &created.path, &created.base_commit, &changes).unwrap();
        assert!(!outside.join("new.txt").exists(), "{outcome:?}");
        assert!(!repo.join("copied.txt").exists(), "{outcome:?}");
        assert!(outcome.accepted.contains(&"a.txt".to_owned()));
        let refused: Vec<_> = outcome.skipped.iter().map(|s| s.path.as_str()).collect();
        if file_link.is_ok() {
            assert_eq!(refused, ["copied.txt", "linked/new.txt"]);
        } else {
            assert_eq!(refused, ["linked/new.txt"]);
        }
    }

    #[test]
    fn accept_copies_new_modified_and_deleted_files_into_the_checkout() {
        let (_tmp, repo, created) = accept_repo();
        std::fs::write(created.path.join("a.txt"), "one\nTWO\n").unwrap();
        std::fs::write(created.path.join("new.txt"), "x\n").unwrap();
        std::fs::remove_file(created.path.join("gone.txt")).unwrap();

        let outcome =
            accept(&repo, &created.path, &created.base_commit, &listed(&created.path, &created.base_commit)).unwrap();
        assert!(outcome.skipped.is_empty());
        assert_eq!(outcome.accepted, ["a.txt", "gone.txt", "new.txt"]);
        assert_eq!(std::fs::read_to_string(repo.join("a.txt")).unwrap(), "one\nTWO\n");
        assert_eq!(std::fs::read_to_string(repo.join("new.txt")).unwrap(), "x\n");
        assert!(!repo.join("gone.txt").exists());

        // Accepting again changes nothing: the checkout already matches.
        let again =
            accept(&repo, &created.path, &created.base_commit, &listed(&created.path, &created.base_commit)).unwrap();
        assert!(again.skipped.is_empty());
        assert_eq!(again.accepted, ["a.txt", "gone.txt", "new.txt"]);
    }

    #[test]
    fn a_local_task_goes_back_to_its_start_unless_the_user_committed_on_top_of_it() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        std::fs::create_dir(&repo).unwrap();
        git(&repo, &["init", "-q", "-b", "main"]);
        let local = |start: Option<&str>| TaskBase::Local { cwd: repo.clone(), start: start.map(str::to_owned) };
        let head = || head_of(&repo).unwrap().1;
        let commit = |name: &str| {
            std::fs::write(repo.join(name), "x\n").unwrap();
            git(&repo, &["add", "."]);
            git(&repo, &["commit", "-q", "-m", name]);
            head_of(&repo).unwrap().1
        };

        assert_eq!(local(None).rev().unwrap(), None, "no commits yet");
        let first = commit("a.txt");
        assert_eq!(local(None).rev().unwrap(), Some(first.clone()), "an imported session: HEAD");
        let start = commit("b.txt");
        assert_eq!(local(Some(&start)).rev().unwrap(), Some(start.clone()), "HEAD where it started");
        let ahead = commit("c.txt");
        assert_eq!(local(Some(&start)).rev().unwrap(), Some(ahead), "committed on top: HEAD");
        git(&repo, &["reset", "-q", "--soft", &first]);
        assert_eq!(local(Some(&start)).rev().unwrap(), Some(start.clone()), "moved back: the start");
        git(&repo, &["checkout", "-q", "-b", "side"]);
        commit("d.txt");
        assert_eq!(local(Some(&start)).rev().unwrap(), Some(start.clone()), "another branch: the start");
        let gone = "0123456789abcdef0123456789abcdef01234567";
        assert_eq!(local(Some(gone)).rev().unwrap(), Some(head()), "an unknown start: HEAD");
        let worktree = TaskBase::Worktree { cwd: repo.clone(), base: start.clone() };
        assert_eq!(worktree.rev().unwrap(), Some(start));
    }

    #[test]
    fn accept_leaves_files_the_checkout_changed_itself() {
        let (_tmp, repo, created) = accept_repo();
        std::fs::write(created.path.join("a.txt"), "one\nTWO\n").unwrap();
        std::fs::write(created.path.join("gone.txt"), "bye\nbye\n").unwrap();
        std::fs::write(repo.join("a.txt"), "one\nMINE\n").unwrap();

        let outcome =
            accept(&repo, &created.path, &created.base_commit, &listed(&created.path, &created.base_commit)).unwrap();
        assert_eq!(outcome.accepted, ["gone.txt"]);
        assert_eq!(outcome.skipped.len(), 1);
        assert_eq!(outcome.skipped[0].path, "a.txt");
        assert!(!outcome.skipped[0].reason.is_empty());
        // The user's own edit survives; the other file comes over.
        assert_eq!(std::fs::read_to_string(repo.join("a.txt")).unwrap(), "one\nMINE\n");
        assert_eq!(std::fs::read_to_string(repo.join("gone.txt")).unwrap(), "bye\nbye\n");
    }

    /// The rows of the list, each with what accepting it copies.
    fn rows(repo: &Path, created: &Created) -> Vec<AgentChange> {
        mark(repo, created, listed(&created.path, &created.base_commit), AgentChangesView::SinceStart, None)
    }

    fn mark(
        repo: &Path,
        created: &Created,
        uncommitted: Vec<AgentChange>,
        view: AgentChangesView,
        turn: Option<&TurnStart>,
    ) -> Vec<AgentChange> {
        let mut list = AgentChanges { uncommitted, ..Default::default() };
        let at = (created.path.as_path(), created.base_commit.as_str());
        mark_acceptable(&mut list, repo, at, &BTreeMap::new(), view, turn).unwrap();
        list.uncommitted
    }

    /// The files that can be accepted, `true` for those the checkout has.
    fn state(repo: &Path, created: &Created) -> Vec<(String, bool)> {
        let state = |row: AgentChange| Some((row.rel_path, row.accept?.accepted));
        rows(repo, created).into_iter().filter_map(state).collect()
    }

    /// Accepts `rows` in the versions they show, but nothing `unsaved`; the files left alone with why.
    fn accept_rows(
        repo: &Path,
        created: &Created,
        rows: &[AgentChange],
        unsaved: Option<&Path>,
    ) -> Vec<(String, String)> {
        let (cwd, base, none) = (&created.path, &created.base_commit, BTreeMap::new());
        // As the question names them: a rename with both names.
        let old = rows.iter().filter_map(|row| Some((row.old_path.clone()?, String::new())));
        let new = rows.iter().filter_map(|row| Some((row.rel_path.clone(), row.accept.clone()?.version)));
        let versions = old.chain(new).collect();
        let unsaved = |path: &Path| Some(path) == unsaved;
        let changes = listed(cwd, base);
        let done = accept_with_ledger(repo, cwd, base, &changes, (None, &none), Some(&versions), &unsaved).unwrap().0;
        done.skipped.into_iter().map(|s| (s.path, s.reason)).collect()
    }

    const SEEN: &str = "it is no longer the same; review it again";

    fn commit_all(at: &Path, message: &str) {
        git(at, &["add", "-A"]);
        git(at, &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", message]);
    }

    fn files(state: &[(&str, bool)]) -> Vec<(String, bool)> {
        state.iter().map(|(path, accepted)| ((*path).to_owned(), *accepted)).collect()
    }

    #[test]
    fn a_row_is_accepted_while_both_sides_have_its_version() {
        let (_tmp, repo, created) = accept_repo();
        let wt = &created.path;
        std::fs::write(wt.join("a.txt"), "one\nTWO\n").unwrap();
        std::fs::remove_file(wt.join("gone.txt")).unwrap();
        std::fs::write(wt.join("new.bin"), [0, 159, 146, 150]).unwrap();
        assert_eq!(state(&repo, &created), files(&[("a.txt", false), ("gone.txt", false), ("new.bin", false)]));
        assert_eq!(accept_rows(&repo, &created, &rows(&repo, &created), None), []);
        let all = files(&[("a.txt", true), ("gone.txt", true), ("new.bin", true)]);
        assert_eq!(state(&repo, &created), all);
        commit_all(wt, "as it is");
        assert_eq!(state(&repo, &created), all, "a commit changes no file");

        // Same size, as an edit right after the copy.
        std::fs::write(wt.join("new.bin"), [0, 159, 146, 151]).unwrap();
        git(&repo, &["checkout", "-q", "--", "a.txt", "gone.txt"]);
        assert_eq!(state(&repo, &created), files(&[("a.txt", false), ("gone.txt", false), ("new.bin", false)]));
    }

    #[test]
    fn accept_copies_the_versions_its_rows_show_and_nothing_else() {
        let (_tmp, repo, created) = accept_repo();
        let wt = &created.path;
        std::fs::write(wt.join("a.txt"), "one\nTWO\n").unwrap();
        std::fs::write(wt.join("b.bin"), [0, 1]).unwrap();
        std::fs::remove_file(wt.join("gone.txt")).unwrap();
        let shown = rows(&repo, &created);
        std::fs::write(wt.join("a.txt"), "one\nOH!\n").unwrap();
        std::fs::write(wt.join("b.bin"), [0, 2]).unwrap();
        std::fs::write(wt.join("gone.txt"), "never shown\n").unwrap();
        std::fs::write(wt.join("later.txt"), "never listed\n").unwrap();
        let before = std::fs::read(repo.join("gone.txt")).unwrap();
        for (path, why) in accept_rows(&repo, &created, &shown, None) {
            assert!(why.contains("no longer the same"), "{path}: {why}");
        }
        assert_eq!(std::fs::read_to_string(repo.join("a.txt")).unwrap(), "one\ntwo\n");
        assert_eq!(std::fs::read(repo.join("gone.txt")).unwrap(), before);
        assert!(!repo.join("b.bin").exists() && !repo.join("later.txt").exists());

        // A list read before the file changed says what it no longer is.
        let stale = shown.into_iter().map(|row| AgentChange { accept: None, ..row }).collect();
        let stale = mark(&repo, &created, stale, AgentChangesView::SinceStart, None);
        assert!(stale.iter().any(|row| row.rel_path == "gone.txt" && row.accept.is_none()), "{stale:?}");

        let rows = rows(&repo, &created);
        for side in [wt, &repo] {
            let left = accept_rows(&repo, &created, &rows, Some(&side.join("a.txt")));
            assert!(left.len() == 1 && left[0].0 == "a.txt" && left[0].1.contains("not saved"), "{left:?}");
            assert_eq!(std::fs::read_to_string(repo.join("a.txt")).unwrap(), "one\ntwo\n");
        }
        assert_eq!(accept_rows(&repo, &created, &rows, None), []);
        assert_eq!(std::fs::read_to_string(repo.join("a.txt")).unwrap(), "one\nOH!\n");
    }

    #[test]
    fn a_rename_is_accepted_once_the_first_name_is_gone_too() {
        let (_tmp, repo, created) = accept_repo();
        let wt = &created.path;
        git(wt, &["mv", "a.txt", "b.txt"]);
        commit_all(wt, "b");
        git(wt, &["mv", "b.txt", "c.txt"]);
        git(wt, &["mv", "gone.txt", "kept.txt"]);
        std::fs::write(repo.join("a.txt"), "mine\n").unwrap();
        let left = accept_rows(&repo, &created, &rows(&repo, &created), None);
        assert!(left.len() == 1 && left[0].0 == "a.txt" && left[0].1.contains("changes of its own"), "{left:?}");
        // The other rename is not held back by it.
        assert_eq!(state(&repo, &created), files(&[("c.txt", false), ("kept.txt", true)]));
        // The list against the last commit knows only the second rename.
        let row = mark(&repo, &created, changes(wt, "HEAD").unwrap(), AgentChangesView::Group, None);
        let c = row.iter().find(|c| c.rel_path == "c.txt").unwrap().accept.as_ref().unwrap();
        assert!(!c.accepted && !c.whole, "{row:?}");
        std::fs::remove_file(repo.join("a.txt")).unwrap();
        assert_eq!(state(&repo, &created), files(&[("c.txt", true), ("kept.txt", true)]));
    }

    /// `mv a.txt b.txt`, and a new `a.txt` that passes on to it.
    #[test]
    fn a_new_file_at_the_old_name_of_a_rename_has_its_own_answer() {
        let (_tmp, repo, created) = accept_repo();
        let wt = &created.path;
        let read = |name: &str| std::fs::read_to_string(repo.join(name)).unwrap();
        git(wt, &["mv", "a.txt", "b.txt"]);
        let renamed = rows(&repo, &created);
        std::fs::write(wt.join("a.txt"), "see b\n").unwrap();
        // Written after the list was read, it is not what a question about the rename names.
        assert_eq!(accept_rows(&repo, &created, &renamed, None), [("a.txt".to_owned(), SEEN.to_owned())]);
        assert_eq!((read("a.txt"), read("b.txt")), ("one\ntwo\n".to_owned(), "one\ntwo\n".to_owned()));
        assert_eq!(state(&repo, &created), files(&[("a.txt", false), ("b.txt", true)]));
        std::fs::write(repo.join("b.txt"), "mine\n").unwrap();
        assert_eq!(state(&repo, &created), files(&[("a.txt", false), ("b.txt", false)]));
        std::fs::remove_file(repo.join("b.txt")).unwrap();
        assert_eq!(accept_rows(&repo, &created, &rows(&repo, &created), None), []);
        assert_eq!((read("a.txt"), read("b.txt")), ("see b\n".to_owned(), "one\ntwo\n".to_owned()));
        assert_eq!(state(&repo, &created), files(&[("a.txt", true), ("b.txt", true)]));
    }

    #[cfg(unix)]
    #[test]
    fn a_link_at_the_old_name_of_a_rename_is_left_alone() {
        let (_tmp, repo, created) = accept_repo();
        let wt = &created.path;
        git(wt, &["mv", "a.txt", "b.txt"]);
        std::os::unix::fs::symlink("b.txt", wt.join("a.txt")).unwrap();
        let left = accept_rows(&repo, &created, &rows(&repo, &created), None);
        assert!(left.len() == 1 && left[0].0 == "a.txt" && left[0].1.contains("through a link"), "{left:?}");
        assert_eq!(state(&repo, &created), files(&[("b.txt", true)]));
        assert!(repo.join("a.txt").exists());
    }

    /// Git tells a copy from a rename only once the first file is gone.
    #[test]
    fn a_file_that_became_a_rename_takes_no_other_away() {
        let (_tmp, repo, created) = accept_repo();
        let wt = &created.path;
        std::fs::copy(wt.join("a.txt"), wt.join("b.txt")).unwrap();
        git(wt, &["add", "b.txt"]);
        let shown = rows(&repo, &created);
        std::fs::remove_file(wt.join("a.txt")).unwrap();
        assert_eq!(accept_rows(&repo, &created, &shown, None), [("a.txt".to_owned(), SEEN.to_owned())]);
        assert!(repo.join("a.txt").exists() && repo.join("b.txt").exists());
    }

    #[test]
    fn what_was_changed_before_the_task_is_not_in_its_diff() {
        let (_tmp, repo, created) = accept_repo();
        let wt = &created.path;
        // An earlier task left this in the worktree, not committed.
        std::fs::write(wt.join("a.txt"), "ONE\ntwo\n").unwrap();
        let before = snapshot(wt).unwrap();
        std::fs::write(wt.join("a.txt"), "ONE\nTWO, more\n").unwrap();
        std::fs::write(wt.join("new.txt"), "n\n").unwrap();
        for view in [AgentChangesView::SinceStart, AgentChangesView::Group] {
            let mut list = AgentChanges { uncommitted: listed(wt, &created.base_commit), ..Default::default() };
            mark_acceptable(&mut list, &repo, (wt, &created.base_commit), &before, view, None).unwrap();
            let whole: Vec<_> = list.uncommitted.iter().map(|row| row.accept.as_ref().unwrap().whole).collect();
            assert_eq!(whole, [false, true], "{view:?}");
        }
    }

    #[test]
    fn only_a_diff_that_starts_where_the_task_did_is_whole() {
        let (tmp, repo, created) = accept_repo();
        let wt = &created.path;
        let dir = tmp.path().join("turn");
        let whole = |rows: Vec<AgentChange>| -> Vec<(String, bool)> {
            rows.into_iter().filter_map(|row| Some((row.rel_path, row.accept?.whole))).collect()
        };
        let head = || whole(mark(&repo, &created, changes(wt, "HEAD").unwrap(), AgentChangesView::Group, None));
        let last = |start: &TurnStart| {
            let rows = turn_changes(wt, start, &dir, &changed_in_turn(wt, start).unwrap().1).unwrap();
            whole(mark(&repo, &created, rows, AgentChangesView::LastTurn, Some(start)))
        };
        let first = start_turn(wt, &dir).unwrap();
        std::fs::write(wt.join("a.txt"), "ONE\ntwo\n").unwrap();
        std::fs::write(wt.join("new.txt"), "n\n").unwrap();
        let both = files(&[("a.txt", true), ("new.txt", true)]);
        assert_eq!((head(), last(&first)), (both.clone(), both));
        // The last turn's rows don't say that a file was moved, and accepting takes the old one away.
        git(wt, &["mv", "gone.txt", "kept.txt"]);
        let kept = |whole| files(&[("a.txt", true), ("kept.txt", whole), ("new.txt", true)]);
        assert_eq!((head(), last(&first)), (kept(true), kept(false)));
        git(wt, &["mv", "kept.txt", "gone.txt"]);

        // A second turn, with the first one's work in no commit.
        let second = start_turn(wt, &dir).unwrap();
        std::fs::write(wt.join("a.txt"), "ONE\nTWO\n").unwrap();
        std::fs::remove_file(wt.join("gone.txt")).unwrap();
        assert_eq!(head(), files(&[("a.txt", true), ("gone.txt", true), ("new.txt", true)]));
        assert_eq!(last(&second), files(&[("a.txt", false), ("gone.txt", true)]));

        // And a third, with it committed.
        commit_all(wt, "two turns");
        let third = start_turn(wt, &dir).unwrap();
        std::fs::write(wt.join("a.txt"), "ONE\nTWO\nthree\n").unwrap();
        std::fs::write(wt.join("later.txt"), "l\n").unwrap();
        let later = files(&[("a.txt", false), ("later.txt", true)]);
        assert_eq!((head(), last(&third)), (later.clone(), later));
        assert!(whole(rows(&repo, &created)).iter().all(|(_, whole)| *whole));
    }

    #[test]
    fn a_commit_shows_what_the_checkout_has_and_asks_nothing() {
        let (_tmp, repo, created) = accept_repo();
        let wt = &created.path;
        std::fs::write(wt.join("a.txt"), "one\nTWO\n").unwrap();
        std::fs::write(wt.join("late.txt"), "l\n").unwrap();
        commit_all(wt, "both");
        std::fs::remove_file(wt.join("late.txt")).unwrap();
        std::fs::remove_file(wt.join("gone.txt")).unwrap();
        commit_all(wt, "gone");
        accept(&repo, wt, &created.base_commit, &listed(wt, &created.base_commit)).unwrap();
        std::fs::write(repo.join("gone.txt"), "back\n").unwrap();
        let tree = TaskBase::Worktree { cwd: wt.clone(), base: created.base_commit.clone() };
        let mut list = tree.grouped_changes(&BTreeMap::new(), None, None).unwrap();
        let at = (wt.as_path(), created.base_commit.as_str());
        mark_acceptable(&mut list, &repo, at, &BTreeMap::new(), AgentChangesView::Group, None).unwrap();
        let rows = list.commits.iter().flat_map(|commit| &commit.files);
        let shown: Vec<_> = rows
            .map(|row| (row.rel_path.as_str(), row.accept.as_ref().map(|accept| (accept.accepted, accept.whole))))
            .collect();
        let none = [("gone.txt", Some((false, false))), ("late.txt", None)];
        assert_eq!(shown, [&none[..], &[("a.txt", Some((true, false))), ("late.txt", None)]].concat());

        // Taken back by a commit and changed anew: all of that is in the uncommitted row alone.
        std::fs::write(wt.join("a.txt"), "one\ntwo\n").unwrap();
        commit_all(wt, "back");
        std::fs::write(wt.join("a.txt"), "ONE\ntwo\n").unwrap();
        let mut list = tree.grouped_changes(&BTreeMap::new(), None, None).unwrap();
        mark_acceptable(&mut list, &repo, at, &BTreeMap::new(), AgentChangesView::Group, None).unwrap();
        let whole = |rows: &[AgentChange]| {
            rows.iter().find(|row| row.rel_path == "a.txt").map(|row| row.accept.as_ref().unwrap().whole)
        };
        assert_eq!(whole(&list.uncommitted), Some(true));
        assert_eq!(list.commits.iter().filter_map(|commit| whole(&commit.files)).collect::<Vec<_>>(), [false, false]);
    }

    /// Its mode isn't copied, so the checkout would never have it.
    #[cfg(unix)]
    #[test]
    fn a_file_with_only_a_new_mode_is_nothing_to_accept() {
        use std::os::unix::fs::PermissionsExt;
        let (_tmp, repo, created) = accept_repo();
        std::fs::set_permissions(created.path.join("a.txt"), std::fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(listed(&created.path, &created.base_commit).len(), 1);
        assert_eq!(state(&repo, &created), []);
    }

    #[test]
    fn a_file_back_as_the_task_found_it_is_nothing_to_accept() {
        let (_tmp, repo, created) = accept_repo();
        let wt = &created.path;
        std::fs::write(wt.join("a.txt"), "one\nTWO\n").unwrap();
        std::fs::write(wt.join("extra.txt"), "x\n").unwrap();
        commit_all(wt, "one");
        std::fs::write(repo.join("extra.txt"), "x\n").unwrap();
        std::fs::write(wt.join("a.txt"), "one\ntwo\n").unwrap();
        std::fs::remove_file(wt.join("extra.txt")).unwrap();
        std::fs::write(wt.join("new.txt"), "n\n").unwrap();
        // Rows of another comparison, as the last turn's.
        let rows = mark(&repo, &created, changes(wt, "HEAD").unwrap(), AgentChangesView::Group, None);
        assert_eq!(rows.len(), 3);
        let offered: Vec<_> = rows.iter().filter(|row| row.accept.is_some()).map(|row| row.rel_path.as_str()).collect();
        assert_eq!(offered, ["new.txt"]);
        // Accepting everything leaves alone what an earlier accept brought.
        accept(&repo, wt, &created.base_commit, &listed(wt, &created.base_commit)).unwrap();
        assert!(repo.join("extra.txt").exists() && repo.join("new.txt").exists());
    }

    /// Reading a pipe waits for whoever writes to it, and a link may lead to one.
    #[cfg(unix)]
    #[test]
    fn neither_a_link_nor_a_pipe_is_read() {
        let (tmp, repo, created) = accept_repo();
        let wt = created.path.clone();
        let pipe = |path: PathBuf| assert!(std::process::Command::new("mkfifo").arg(path).status().unwrap().success());
        pipe(tmp.path().join("pipe"));
        std::os::unix::fs::symlink(tmp.path().join("pipe"), wt.join("link")).unwrap();
        commit_all(&wt, "link");
        std::fs::write(wt.join("here.txt"), "x\n").unwrap();
        pipe(repo.join("here.txt"));
        std::fs::write(wt.join("a.txt"), "one\nTWO\n").unwrap();
        let (done, answer) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let before = state(&repo, &created);
            let left = accept_rows(&repo, &created, &rows(&repo, &created), None);
            let undone = BTreeMap::from([(
                "here.txt".to_owned(),
                AppliedFileRecord { written: None, replaced_blob: None, renamed_from_case: None },
            )]);
            let kept = unaccept(&repo, tmp.path(), &undone).unwrap().skipped.len();
            done.send((before, left, state(&repo, &created), kept)).unwrap();
        });
        let (before, left, after, kept) = answer.recv_timeout(Duration::from_secs(20)).expect("nothing waits");
        assert_eq!(before, files(&[("a.txt", false), ("here.txt", false)]));
        assert_eq!(left.iter().map(|(path, _)| path.as_str()).collect::<Vec<_>>(), ["here.txt", "link"]);
        assert_eq!((after, kept), (files(&[("a.txt", true), ("here.txt", false)]), 1));
    }

    #[test]
    fn a_turn_changed_the_files_whose_state_moved() {
        let start: BTreeMap<String, Stamp> =
            [("edited", Some((1, 1))), ("same", Some((2, 2))), ("reverted", Some((3, 3)))]
                .into_iter()
                .map(|(p, s)| (p.to_owned(), s))
                .collect();
        let end: BTreeMap<String, Stamp> = [("edited", Some((1, 9))), ("same", Some((2, 2))), ("new", Some((4, 4)))]
            .into_iter()
            .map(|(p, s)| (p.to_owned(), s))
            .collect();
        let mut changed = changed_between(&start, &end);
        changed.sort();
        assert_eq!(changed, ["edited", "new", "reverted"]);
    }

    #[test]
    fn owned_worktree_cleanup_preserves_subproject_cwd_catches_staged_changes_and_verifies_ownership() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        let sub = repo.join("packages").join("subapp");
        std::fs::create_dir_all(&sub).unwrap();
        git(&repo, &["init", "-q", "-b", "main"]);
        git(&repo, &["config", "core.autocrlf", "false"]);
        std::fs::write(repo.join("root.txt"), "root\n").unwrap();
        std::fs::write(sub.join("index.ts"), "export const x = 1;\n").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-q", "-m", "init"]);

        let wt_dir = tmp.path().join("wt");
        let created = create_for_task(&sub, &wt_dir, "task-1", "Sub Audit", None).unwrap();
        assert_eq!(
            ide_core::canonicalize(&created.cwd).unwrap(),
            ide_core::canonicalize(&created.path).unwrap().join("packages").join("subapp"),
            "project-relative cwd inside parent repo must be preserved inside worktree"
        );

        // Wrong task_id is refused and keeps the checkout untouched.
        assert!(
            remove_owned_automation_worktree(
                &sub,
                &wt_dir,
                &created.cwd,
                "wrong-task",
                Some(&created.base_commit),
                true,
            )
            .is_err()
        );
        assert!(created.path.exists());

        // Staged-only change (index differs from HEAD while working tree matches HEAD!) is NOT clean!
        std::fs::write(created.cwd.join("index.ts"), "export const x = 2;\n").unwrap();
        git(&created.path, &["add", "packages/subapp/index.ts"]);
        std::fs::write(created.cwd.join("index.ts"), "export const x = 1;\n").unwrap();
        let removed_staged =
            remove_owned_automation_worktree(&sub, &wt_dir, &created.cwd, "task-1", Some(&created.base_commit), true)
                .unwrap();
        assert!(!removed_staged, "staged-only index change must prevent zero-diff worktree GC");
        assert!(created.path.exists());

        // Reset index back to HEAD -> zero-diff GC removes the worktree via non-forced `git worktree remove`.
        git(&created.path, &["reset", "-q", "HEAD", "--", "packages/subapp/index.ts"]);
        let removed_clean =
            remove_owned_automation_worktree(&sub, &wt_dir, &created.cwd, "task-1", Some(&created.base_commit), true)
                .unwrap();
        assert!(removed_clean);
        assert!(!created.path.exists());

        // Foreign / manually created git worktree inside `wt_dir` without ownership marker is NEVER deleted.
        let manual_wt = wt_dir.join("foreign");
        git(&repo, &["worktree", "add", "-q", "-b", "manual-branch", manual_wt.to_str().unwrap(), "HEAD"]);
        assert!(
            remove_owned_automation_worktree(&repo, &wt_dir, &manual_wt, "task-2", Some(&created.base_commit), false,)
                .is_err()
        );
        assert!(manual_wt.exists(), "worktree without OpenIDEA ownership marker must never be deleted");
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_subproject_cwd_escaping_worktree_is_rejected_on_create_and_reuse() {
        let tmp = tempfile::tempdir().unwrap();
        let outside = tmp.path().join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("secret.txt"), "nope\n").unwrap();

        let repo = tmp.path().join("repo");
        let packages = repo.join("packages");
        std::fs::create_dir_all(&packages).unwrap();
        git(&repo, &["init", "-q", "-b", "main"]);
        git(&repo, &["config", "core.autocrlf", "false"]);

        // 1a. Direct symlink pointing outside git is rejected immediately.
        let escape_link = packages.join("escape");
        std::os::unix::fs::symlink(&outside, &escape_link).unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-q", "-m", "symlink escape"]);

        let wt_dir = tmp.path().join("wt");
        assert!(create_for_task(&escape_link, &wt_dir, "task-escape-direct", "Escape", None).is_err());

        // 1b. Committed symlink in `HEAD` (`packages/tricky -> ../../outside`) while the main
        //     checkout temporarily has a real directory at `packages/tricky`: `git worktree add`
        //     checks out `HEAD`'s symlink inside the worktree, and `verify_confined_worktree_subdir`
        //     must catch the escape and clean up the worktree!
        let tricky = packages.join("tricky");
        std::os::unix::fs::symlink(&outside, &tricky).unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-q", "-m", "committed tricky symlink"]);
        std::fs::remove_file(&tricky).unwrap();
        std::fs::create_dir_all(&tricky).unwrap();

        let Err(err) = create_for_task(&tricky, &wt_dir, "task-escape-head", "Tricky", None) else {
            panic!("expected committed symlink escaping worktree root to be rejected");
        };
        assert!(
            err.to_string().contains("outside worktree") || err.to_string().contains("escapes worktree root"),
            "unexpected error for committed symlink cwd: {err}"
        );

        // 2. Normal directory at creation time, later replaced with an escaping symlink before reuse,
        //    must be rejected by `verify_confined_worktree_cwd`!
        let legit_sub = packages.join("legit");
        std::fs::create_dir_all(&legit_sub).unwrap();
        std::fs::write(legit_sub.join("ok.txt"), "ok\n").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-q", "-m", "legit sub"]);

        let created = create_for_task(&legit_sub, &wt_dir, "task-reuse", "Legit", None).unwrap();
        let verified = super::verify_confined_worktree_cwd(&wt_dir, &created.cwd).unwrap();
        assert!(verified.starts_with(ide_core::canonicalize(&created.path).unwrap()));

        std::fs::remove_dir_all(&created.cwd).unwrap();
        std::os::unix::fs::symlink(&outside, &created.cwd).unwrap();
        let reuse_err = super::verify_confined_worktree_cwd(&wt_dir, &created.cwd).unwrap_err();
        assert!(
            reuse_err.to_string().contains("outside worktree") || reuse_err.to_string().contains("escapes"),
            "symlink swap on worktree reuse must be rejected: {reuse_err}"
        );
    }

    #[test]
    fn reuse_for_task_validates_confinement_and_repo_membership() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        git(&repo, &["init", "-q", "-b", "main"]);
        std::fs::write(repo.join("a.txt"), "hello\n").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-q", "-m", "init"]);

        let other = tmp.path().join("other");
        std::fs::create_dir_all(&other).unwrap();
        git(&other, &["init", "-q", "-b", "main"]);
        std::fs::write(other.join("b.txt"), "world\n").unwrap();
        git(&other, &["add", "."]);
        git(&other, &["commit", "-q", "-m", "init other"]);

        let wt_dir = tmp.path().join("wt");
        let created = create_for_task(&repo, &wt_dir, "task-1", "Feature work", None).unwrap();

        // Reusing a managed worktree of the same repository succeeds and reports its live branch.
        let reused = super::reuse_for_task(&repo, &wt_dir, &created.cwd).unwrap();
        assert_eq!(reused.cwd, created.cwd);
        assert_eq!(reused.branch, created.branch);
        assert_eq!(reused.base_commit, created.base_commit);

        // Paths outside `worktrees_dir` are rejected.
        assert!(super::reuse_for_task(&repo, &wt_dir, &repo).is_err());

        // Worktrees belonging to a different repository are rejected.
        let other_wt = create_for_task(&other, &wt_dir, "task-2", "Other work", None).unwrap();
        assert!(super::reuse_for_task(&repo, &wt_dir, &other_wt.cwd).is_err());
    }

    #[test]
    fn checkout_branch_creates_and_switches_branches_in_worktree() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        git(&repo, &["init", "-q", "-b", "main"]);
        std::fs::write(repo.join("a.txt"), "hello\n").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-q", "-m", "init"]);

        let wt_dir = tmp.path().join("wt");
        let created = create_for_task(&repo, &wt_dir, "task-1", "Feature work", None).unwrap();

        let (branch, head_commit, outcome) = super::checkout_branch(&created.cwd, "feat/follow-up", true).unwrap();
        assert_eq!(outcome, ide_vcs::CheckoutOutcome::Done);
        assert_eq!(branch, "feat/follow-up");
        assert_eq!(head_commit.as_deref(), Some(created.base_commit.as_str()));

        let (back, back_commit, outcome) = super::checkout_branch(&created.cwd, &created.branch, false).unwrap();
        assert_eq!(outcome, ide_vcs::CheckoutOutcome::Done);
        assert_eq!(back, created.branch);
        assert_eq!(back_commit.as_deref(), Some(created.base_commit.as_str()));
    }

    #[test]
    fn reuse_for_task_resolves_subdir_consistently_and_rejects_standalone_repo() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        let sub = repo.join("packages").join("app");
        std::fs::create_dir_all(&sub).unwrap();
        git(&repo, &["init", "-q", "-b", "main"]);
        std::fs::write(sub.join("a.txt"), "hello\n").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-q", "-m", "init"]);

        let wt_dir = tmp.path().join("wt");
        let created = create_for_task(&sub, &wt_dir, "task-sub", "Subdir work", None).unwrap();
        assert!(created.cwd.ends_with(Path::new("packages").join("app")));

        // Passing either the worktree root or the subdir cwd resolves to the same subdir cwd.
        let reused_from_root = super::reuse_for_task(&sub, &wt_dir, &created.path).unwrap();
        assert_eq!(reused_from_root.cwd, created.cwd);
        assert_eq!(reused_from_root.path, ide_core::canonicalize(&created.path).unwrap());

        let reused_from_sub = super::reuse_for_task(&sub, &wt_dir, &created.cwd).unwrap();
        assert_eq!(reused_from_sub.cwd, created.cwd);

        // `shared_worktree_root` matches root and subdir (and mixed casing on Windows).
        assert_eq!(
            super::shared_worktree_root(&wt_dir, &created.path),
            super::shared_worktree_root(&wt_dir, &created.cwd)
        );
        #[cfg(windows)]
        {
            let upper = PathBuf::from(created.cwd.to_string_lossy().to_uppercase());
            assert_eq!(
                super::shared_worktree_root(&wt_dir, &created.path),
                super::shared_worktree_root(&wt_dir, &upper)
            );
        }

        // A standalone repo placed directly inside `worktrees_dir` (not a linked worktree) is rejected.
        let standalone = wt_dir.join("standalone");
        std::fs::create_dir_all(&standalone).unwrap();
        git(&standalone, &["init", "-q", "-b", "main"]);
        std::fs::write(standalone.join("x.txt"), "x\n").unwrap();
        git(&standalone, &["add", "."]);
        git(&standalone, &["commit", "-q", "-m", "standalone"]);
        assert!(super::reuse_for_task(&standalone, &wt_dir, &standalone).is_err());
    }

    #[cfg(windows)]
    mod windows_links {
        use super::*;

        /// A link to a folder is a link to a folder when it comes back before the folder does.
        #[test]
        fn a_saved_folder_link_comes_back_as_one_while_its_folder_is_missing() {
            let tmp = tempfile::tempdir().unwrap();
            let root = ide_core::canonicalize(tmp.path()).unwrap();
            std::fs::create_dir(root.join("zdir")).unwrap();
            // Making links needs a privilege some machines don't give; CI has it, and a skip there
            // would pass without proving anything.
            if let Err(e) = std::os::windows::fs::symlink_dir("zdir", root.join("alink")) {
                assert!(std::env::var_os("CI").is_none(), "CI can't make links, so this test proves nothing: {e}");
                return;
            }
            let copy = root.join("copy");
            keep_copy(&root.join("alink"), &copy).unwrap();
            std::fs::remove_dir(root.join("alink")).unwrap();
            std::fs::remove_dir(root.join("zdir")).unwrap();

            let saved = read_copy(&copy).unwrap();
            assert_eq!(saved.dir, Some(true));
            put(&root.join("alink"), Path::new("alink"), "alink", Some(saved)).unwrap();
            std::fs::create_dir(root.join("zdir")).unwrap();

            assert!(std::fs::metadata(root.join("alink")).unwrap().is_dir());
        }

        fn file(bytes: &[u8]) -> Option<Entry> {
            Some(Entry { link: false, bytes: bytes.to_vec(), ..Default::default() })
        }

        /// A junction needs no privilege; `false` when it can't be made anyway.
        fn junction(target: &Path, link: &Path) -> bool {
            std::process::Command::new("cmd")
                .arg("/C")
                .arg("mklink")
                .arg("/J")
                .arg(link)
                .arg(target)
                .output()
                .is_ok_and(|out| out.status.success())
        }

        #[test]
        fn a_new_empty_parent_denies_write_access_only_while_held() {
            use std::os::windows::fs::OpenOptionsExt;
            const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
            const ERROR_SHARING_VIOLATION: i32 = 32;
            let tmp = tempfile::tempdir().unwrap();
            let root = ide_core::canonicalize(tmp.path()).unwrap();
            let anchor = hold_root(&root).unwrap();
            let Held::Folders(held) = hold_parent(&root, Path::new("new/f.txt"), true).unwrap() else {
                panic!("new parent not held")
            };
            let parent = root.join("new");
            let open_writer = |path: &Path| {
                std::fs::OpenOptions::new().write(true).custom_flags(FILE_FLAG_BACKUP_SEMANTICS).open(path)
            };
            for path in [&root, &parent] {
                assert_eq!(open_writer(path).unwrap_err().raw_os_error(), Some(ERROR_SHARING_VIOLATION));
            }
            drop(held);
            drop(anchor);
            for path in [&root, &parent] {
                open_writer(path).unwrap();
            }
        }

        /// The window between looking at a folder and writing into it is closed: a folder that is
        /// held can't be swapped for a link (or anything) until the write is done, and the write
        /// lands in it.
        #[test]
        fn a_held_folder_cannot_be_swapped_for_a_link() {
            let tmp = tempfile::tempdir().unwrap();
            let root = ide_core::canonicalize(tmp.path()).unwrap();
            let (repo, outside) = (root.join("repo"), root.join("outside"));
            std::fs::create_dir_all(repo.join("sub/deep")).unwrap();
            std::fs::create_dir_all(&outside).unwrap();
            std::fs::write(repo.join("sub/deep/f.txt"), "old").unwrap();
            std::fs::write(outside.join("f.txt"), "outside").unwrap();
            // Making links needs a privilege some machines don't give.
            let can_link = std::os::windows::fs::symlink_file("x", outside.join("probe")).is_ok();
            let _ = std::fs::remove_file(outside.join("probe"));

            for content in [file(b"new"), Some(Entry { link: true, bytes: b"x".to_vec(), ..Default::default() }), None]
            {
                if content.as_ref().is_some_and(|e| e.link) && !can_link {
                    continue;
                }
                let Held::Folders(held) = hold_parent(&repo, Path::new("sub/deep/f.txt"), false).unwrap() else {
                    panic!("not held")
                };
                // What an attacker does once the folders have been looked at.
                for folder in ["sub", "sub/deep"] {
                    assert!(std::fs::rename(repo.join(folder), repo.join("moved")).is_err(), "{folder}");
                }

                let leaf = repo.join("sub/deep/f.txt");
                put_in(&leaf, content.clone()).unwrap();
                assert_eq!(std::fs::read_to_string(outside.join("f.txt")).unwrap(), "outside", "{content:?}");
                match &content {
                    Some(Entry { link: false, .. }) => assert_eq!(std::fs::read_to_string(&leaf).unwrap(), "new"),
                    Some(_) => assert!(leaf.symlink_metadata().unwrap().file_type().is_symlink()),
                    None => assert!(leaf.symlink_metadata().is_err()),
                }
                drop(held);
                // Nothing holds the folders any more.
                std::fs::rename(repo.join("sub"), repo.join("moved")).unwrap();
                std::fs::rename(repo.join("moved"), repo.join("sub")).unwrap();
                let _ = std::fs::remove_dir(&leaf).or_else(|_| std::fs::remove_file(&leaf));
                std::fs::write(&leaf, "old").unwrap();
            }
        }

        #[test]
        fn a_folder_that_is_a_link_is_never_held_or_made_through() {
            let tmp = tempfile::tempdir().unwrap();
            let root = ide_core::canonicalize(tmp.path()).unwrap();
            let (repo, outside) = (root.join("repo"), root.join("outside"));
            std::fs::create_dir_all(&repo).unwrap();
            std::fs::create_dir_all(outside.join("deep")).unwrap();
            if !junction(&outside, &repo.join("sub")) {
                assert!(std::env::var_os("CI").is_none(), "CI could not create the junction");
                return;
            }

            assert!(hold_root(&repo.join("sub")).is_err());
            let anchor = hold_root(&repo).unwrap();
            assert!(std::fs::rename(&repo, root.join("moved")).is_err());
            drop(anchor);
            std::fs::rename(&repo, root.join("moved")).unwrap();
            std::fs::rename(root.join("moved"), &repo).unwrap();
            assert!(matches!(hold_parent(&repo, Path::new("sub/deep/f.txt"), true).unwrap(), Held::Linked));
            assert!(matches!(hold_parent(&repo, Path::new("sub/f.txt"), false).unwrap(), Held::Linked));
            assert!(matches!(hold_parent(&repo, Path::new("gone/f.txt"), false).unwrap(), Held::Absent));
            assert!(!outside.join("f.txt").exists());
            // The checkout itself may be reached through a link.
            if junction(&repo, &root.join("alias")) {
                let rel = "made/f.txt";
                put(&root.join("alias").join(rel), Path::new(rel), rel, file(b"new")).unwrap();
                assert!(repo.join("made").is_dir());
            }

            // Putting back through the link is refused, and removing through it is nothing to do.
            put(&repo.join("sub/f.txt"), Path::new("sub/f.txt"), "sub/f.txt", file(b"new")).unwrap_err();
            put(&repo.join("sub/f.txt"), Path::new("sub/f.txt"), "sub/f.txt", None).unwrap();
            assert!(!outside.join("f.txt").exists());
        }

        #[test]
        fn a_link_in_the_way_of_a_file_is_replaced_not_followed() {
            let tmp = tempfile::tempdir().unwrap();
            let root = ide_core::canonicalize(tmp.path()).unwrap();
            let (repo, outside) = (root.join("repo"), root.join("outside"));
            std::fs::create_dir_all(&repo).unwrap();
            std::fs::create_dir_all(&outside).unwrap();
            std::fs::write(outside.join("f.txt"), "outside").unwrap();
            let leaf = repo.join("f.txt");
            if std::os::windows::fs::symlink_file(outside.join("f.txt"), &leaf).is_err() {
                return;
            }

            // A link that takes the name after it was looked at is refused, not written through.
            write_file(&leaf, b"new").unwrap_err();
            assert_eq!(std::fs::read_to_string(outside.join("f.txt")).unwrap(), "outside");

            put(&leaf, Path::new("f.txt"), "f.txt", file(b"new")).unwrap();
            assert_eq!(std::fs::read_to_string(&leaf).unwrap(), "new");
            assert!(!leaf.symlink_metadata().unwrap().file_type().is_symlink());
            assert_eq!(std::fs::read_to_string(outside.join("f.txt")).unwrap(), "outside");

            // A link to a folder where a file was goes the same way.
            std::fs::remove_file(&leaf).unwrap();
            if junction(&outside, &leaf) {
                put(&leaf, Path::new("f.txt"), "f.txt", file(b"again")).unwrap();
                assert_eq!(std::fs::read_to_string(&leaf).unwrap(), "again");
                assert_eq!(std::fs::read_to_string(outside.join("f.txt")).unwrap(), "outside");
            }
        }
    }

    #[cfg(unix)]
    mod links {
        use super::*;
        use std::os::unix::fs::symlink;

        #[test]
        fn rollback_keeps_the_checkout_opened_through_an_alias() {
            let tmp = tempfile::tempdir().unwrap();
            let [repo, alias, outside] = ["repo", "alias", "outside"].map(|name| tmp.path().join(name));
            std::fs::create_dir(&repo).unwrap();
            std::fs::create_dir(&outside).unwrap();
            symlink(&repo, &alias).unwrap();
            let item = PutBack {
                rel: "f".into(),
                native: "f".into(),
                path: alias.join("f"),
                content: Some(Entry::default()),
                missing: false,
            };
            let root = checkout_root(std::slice::from_ref(&item)).unwrap();
            let anchor = open_dir(None, &root).unwrap();
            std::fs::remove_file(&alias).unwrap();
            symlink(&outside, &alias).unwrap();
            put_at(&anchor, &item.native, &item.rel, item.content).unwrap();
            assert!(repo.join("f").exists());
            assert!(!outside.join("f").exists());
        }

        /// The window between looking at a folder and writing into it is closed: a folder that is
        /// swapped for a link once it is open is not followed.
        #[test]
        fn a_folder_swapped_for_a_link_after_it_is_opened_is_not_followed() {
            let tmp = tempfile::tempdir().unwrap();
            let root = ide_core::canonicalize(tmp.path()).unwrap();
            let (repo, outside) = (root.join("repo"), root.join("outside"));
            std::fs::create_dir_all(repo.join("sub")).unwrap();
            std::fs::create_dir_all(&outside).unwrap();
            std::fs::write(repo.join("sub/f.txt"), "old").unwrap();
            std::fs::write(outside.join("f.txt"), "outside").unwrap();

            for content in [
                Some(Entry { link: false, bytes: b"new".to_vec(), ..Default::default() }),
                Some(Entry { link: true, bytes: b"x".to_vec(), ..Default::default() }),
                None,
            ] {
                let Parent::Open(dir, name) = open_parent(&open_dir(None, &repo).unwrap(), "sub/f.txt", false).unwrap()
                else {
                    panic!("not opened")
                };
                // What an attacker does once the folder has been looked at.
                std::fs::rename(repo.join("sub"), repo.join("moved")).unwrap();
                symlink(&outside, repo.join("sub")).unwrap();

                put_in(&dir, &name, content.clone()).unwrap();

                assert_eq!(std::fs::read_to_string(outside.join("f.txt")).unwrap(), "outside", "{content:?}");
                // The change landed in the folder that was opened.
                let landed = repo.join("moved/f.txt");
                match &content {
                    Some(Entry { link: false, .. }) => assert_eq!(std::fs::read_to_string(&landed).unwrap(), "new"),
                    Some(Entry { link: true, .. }) => {
                        assert_eq!(std::fs::read_link(&landed).unwrap(), Path::new("x"))
                    }
                    None => assert!(landed.symlink_metadata().is_err()),
                }
                std::fs::remove_file(repo.join("sub")).unwrap();
                std::fs::rename(repo.join("moved"), repo.join("sub")).unwrap();
                std::fs::write(repo.join("sub/f.txt"), "old").unwrap();
            }
        }

        /// A name with a `\\` in it is listed with a `/` in its place, so the user's name for a file
        /// isn't its path.
        #[test]
        fn a_file_is_found_by_its_path_not_by_the_name_the_user_sees() {
            let tmp = tempfile::tempdir().unwrap();
            let root = ide_core::canonicalize(tmp.path()).unwrap();
            let path = root.join("a\\b.txt");
            std::fs::write(&path, "old").unwrap();

            let content = Some(Entry { link: false, bytes: b"new".to_vec(), ..Default::default() });
            put(&path, Path::new("a\\b.txt"), "a/b.txt", content).unwrap();

            assert_eq!(std::fs::read_to_string(&path).unwrap(), "new");
            assert!(!root.join("a").exists());
        }

        /// The same through a nested repository, where the file is listed under a name with a `/`
        /// in place of the `\\`.
        #[test]
        fn a_nested_file_with_a_backslash_is_restored_where_it_is() {
            let tmp = tempfile::tempdir().unwrap();
            let root = ide_core::canonicalize(tmp.path()).unwrap();
            let nested = root.join("libs/validation");
            for repo in [&root, &nested] {
                std::fs::create_dir_all(repo).unwrap();
                git(repo, &["init", "-q", "-b", "main"]);
                std::fs::write(repo.join("a\\b.txt"), "one\n").unwrap();
                git(repo, &["add", "."]);
                git(repo, &["commit", "-q", "-m", "init"]);
            }
            let before = snapshot(&root).unwrap();
            std::fs::write(nested.join("a\\b.txt"), "two\n").unwrap();
            let at = TaskBase::Local { cwd: root.clone(), start: None };
            let changed = at.changes(&before, None, None).unwrap();
            let nested_change = changed.iter().find(|c| c.rel_path == "libs/validation/a/b.txt").unwrap();

            restore(&root, at.rev().unwrap().as_deref(), nested_change, &before, None).unwrap();
            assert_eq!(std::fs::read_to_string(nested.join("a\\b.txt")).unwrap(), "one\n");
            assert!(!root.join("libs/validation/a").exists());

            // Where the folder holding the nested repositories can't be found, nothing is guessed.
            std::fs::write(nested.join("a\\b.txt"), "two\n").unwrap();
            let elsewhere = tempfile::tempdir().unwrap();
            assert!(restore(elsewhere.path(), Some("HEAD"), nested_change, &before, None).is_err());
            assert_eq!(std::fs::read_to_string(nested.join("a\\b.txt")).unwrap(), "two\n");
        }

        /// A link and a file stamped alike (same size and time) don't share a copy.
        #[test]
        fn a_turn_does_not_reuse_the_copy_of_a_link_for_a_file_stamped_like_it() {
            let tmp = tempfile::tempdir().unwrap();
            let repo = ide_core::canonicalize(tmp.path()).unwrap().join("repo");
            std::fs::create_dir(&repo).unwrap();
            git(&repo, &["init", "-q", "-b", "main"]);
            git(&repo, &["commit", "-q", "--allow-empty", "-m", "init"]);
            let dir = repo.parent().unwrap().join("turn");
            let at =
                |turn: &TurnStart| at_turn_start(&TurnRepos::of(&repo).unwrap().unwrap(), "mine", turn, &dir).unwrap();

            symlink("dest", repo.join("mine")).unwrap();
            let first = start_turn(&repo, &dir).unwrap();
            let then = repo.join("mine").symlink_metadata().unwrap().modified().unwrap();

            std::fs::remove_file(repo.join("mine")).unwrap();
            std::fs::write(repo.join("mine"), "file").unwrap();
            std::fs::File::options().write(true).open(repo.join("mine")).unwrap().set_modified(then).unwrap();
            let second = start_turn(&repo, &dir).unwrap();

            assert_eq!(first.before.get("mine"), second.before.get("mine"));
            assert_eq!(at(&first), Some(Entry { link: true, bytes: b"dest".to_vec(), ..Default::default() }));
            assert_eq!(at(&second), Some(Entry { link: false, bytes: b"file".to_vec(), ..Default::default() }));
            // What the first turn kept stays while it is used.
            prune_turn_copies(&dir, [&first, &second]);
            assert_eq!(at(&first), Some(Entry { link: true, bytes: b"dest".to_vec(), ..Default::default() }));
        }

        /// A copy of a file is never read as a link kept under the same name by an earlier turn.
        #[test]
        fn a_file_copy_is_not_read_as_a_link_kept_under_its_name() {
            let tmp = tempfile::tempdir().unwrap();
            let dir = ide_core::canonicalize(tmp.path()).unwrap();
            let turn = TurnStart {
                stamped: true,
                before: BTreeMap::from([("mine".to_owned(), Some((4, 7)))]),
                saved: BTreeSet::from(["mine".to_owned()]),
                ..Default::default()
            };
            let name = turn.copy_name("mine").unwrap();
            std::fs::write(dir.join(format!("{name}.link")), "dest").unwrap();
            std::fs::write(dir.join(&name), "file").unwrap();

            assert_eq!(
                turn.saved_copy("mine", &dir),
                Some(Entry { link: false, bytes: b"file".to_vec(), ..Default::default() })
            );
        }

        /// A folder the plan replaces with a file is not a link in the way of what goes below it.
        #[test]
        fn what_is_below_a_file_the_plan_removes_is_put_back() {
            let tmp = tempfile::tempdir().unwrap();
            let root = ide_core::canonicalize(tmp.path()).unwrap();
            std::fs::write(root.join("sub"), "now a file").unwrap();
            let file = |rel: &str, content| PutBack {
                rel: rel.to_owned(),
                native: PathBuf::from(rel),
                path: root.join(rel),
                content,
                missing: false,
            };
            let kept = Some(Entry { link: false, bytes: b"kept".to_vec(), ..Default::default() });
            let plan = vec![file("sub", None), file("sub/a/c.txt", kept.clone())];

            check_links(&plan).unwrap();
            put_back(plan, &BTreeMap::new(), None).unwrap();

            assert_eq!(std::fs::read_to_string(root.join("sub/a/c.txt")).unwrap(), "kept");
            // Without the removal the file is in the way, and nothing is written.
            std::fs::remove_dir_all(root.join("sub")).unwrap();
            std::fs::write(root.join("sub"), "a file").unwrap();
            assert!(put(&root.join("sub/a/c.txt"), Path::new("sub/a/c.txt"), "sub/a/c.txt", kept).is_err());
            assert_eq!(std::fs::read_to_string(root.join("sub")).unwrap(), "a file");
        }

        /// A link kept from before the task comes back as a link whatever `core.symlinks` says;
        /// only what Git holds is read through that setting.
        #[test]
        fn a_saved_link_is_a_link_and_git_links_follow_core_symlinks() {
            let tmp = tempfile::tempdir().unwrap();
            let root = ide_core::canonicalize(tmp.path()).unwrap();
            git(&root, &["init", "-q", "-b", "main"]);
            git(&root, &["config", "user.email", "t@t"]);
            git(&root, &["config", "user.name", "t"]);
            std::fs::write(root.join("a.txt"), "a").unwrap();
            symlink("a.txt", root.join("tracked")).unwrap();
            git(&root, &["add", "."]);
            git(&root, &["commit", "-q", "-m", "one"]);
            let repo = Repo::discover(&root).unwrap().unwrap();

            assert!(at_rev(&repo, &root.join("tracked"), "HEAD").unwrap().unwrap().link);
            git(&root, &["config", "core.symlinks", "false"]);
            let held = at_rev(&repo, &root.join("tracked"), "HEAD").unwrap().unwrap();
            assert!(!held.link);
            assert_eq!(held.bytes, b"a.txt");

            let saved = Some(Entry { link: true, bytes: b"a.txt".to_vec(), ..Default::default() });
            put(&root.join("mine"), Path::new("mine"), "mine", saved).unwrap();
            assert_eq!(std::fs::read_link(root.join("mine")).unwrap(), Path::new("a.txt"));
        }

        /// A folder that can be searched and written but not read is still a way to a known file.
        #[cfg(target_os = "linux")]
        #[test]
        fn a_folder_that_cannot_be_read_is_still_searched() {
            use std::os::unix::fs::PermissionsExt;
            let tmp = tempfile::tempdir().unwrap();
            let root = ide_core::canonicalize(tmp.path()).unwrap();
            std::fs::create_dir(root.join("sub")).unwrap();
            std::fs::write(root.join("sub/f.txt"), "old").unwrap();
            std::fs::set_permissions(root.join("sub"), std::fs::Permissions::from_mode(0o300)).unwrap();

            let content = Some(Entry { link: false, bytes: b"new".to_vec(), ..Default::default() });
            let put = put(&root.join("sub/f.txt"), Path::new("sub/f.txt"), "sub/f.txt", content);

            std::fs::set_permissions(root.join("sub"), std::fs::Permissions::from_mode(0o700)).unwrap();
            put.unwrap();
            assert_eq!(std::fs::read_to_string(root.join("sub/f.txt")).unwrap(), "new");
        }

        #[test]
        fn a_folder_that_is_a_link_is_never_opened_or_made_through() {
            let tmp = tempfile::tempdir().unwrap();
            let root = ide_core::canonicalize(tmp.path()).unwrap();
            let (repo, outside) = (root.join("repo"), root.join("outside"));
            std::fs::create_dir_all(&repo).unwrap();
            std::fs::create_dir_all(outside.join("deep")).unwrap();
            symlink(&outside, repo.join("sub")).unwrap();

            let anchor = open_dir(None, &repo).unwrap();
            assert!(matches!(open_parent(&anchor, "sub/deep/f.txt", true).unwrap(), Parent::Linked));
            assert!(matches!(open_parent(&anchor, "sub/f.txt", false).unwrap(), Parent::Linked));
            assert!(matches!(open_parent(&anchor, "gone/f.txt", false).unwrap(), Parent::Absent));
            assert!(!outside.join("f.txt").exists());
            // The checkout itself may be reached through a link.
            symlink(&repo, root.join("alias")).unwrap();
            let rel = "made/f.txt";
            put(&root.join("alias").join(rel), Path::new(rel), rel, Some(Entry::default())).unwrap();
            assert!(repo.join("made").is_dir());
        }

        #[derive(Clone, Copy, Debug)]
        enum Rollback {
            Task,
            Planned,
            /// The last turn, or back to a message.
            Turn,
        }
        const ROLLBACKS: [Rollback; 3] = [Rollback::Task, Rollback::Planned, Rollback::Turn];

        struct Fixture {
            _tmp: tempfile::TempDir,
            repo: PathBuf,
            outside: PathBuf,
            saved: PathBuf,
            turns: PathBuf,
        }

        /// A repository with a file link (`link` → `a.txt`) and a folder link (`dirlink` → `sub`).
        fn fixture() -> Fixture {
            let tmp = tempfile::tempdir().unwrap();
            let root = ide_core::canonicalize(tmp.path()).unwrap();
            let (repo, outside) = (root.join("repo"), root.join("outside"));
            for dir in [&repo, &outside, &repo.join("sub"), &repo.join("other")] {
                std::fs::create_dir(dir).unwrap();
            }
            git(&repo, &["init", "-q", "-b", "main"]);
            git(&repo, &["config", "core.autocrlf", "false"]);
            for (name, text) in [("a.txt", "a\n"), ("b.txt", "b\n"), ("sub/c.txt", "c\n"), ("other/d.txt", "d\n")] {
                std::fs::write(repo.join(name), text).unwrap();
            }
            std::fs::write(outside.join("c.txt"), "theirs\n").unwrap();
            symlink("a.txt", repo.join("link")).unwrap();
            symlink("sub", repo.join("dirlink")).unwrap();
            git(&repo, &["add", "."]);
            git(&repo, &["commit", "-q", "-m", "init"]);
            let (saved, turns) = (root.join("saved"), root.join("turns"));
            Fixture { _tmp: tmp, repo, outside, saved, turns }
        }

        fn point(path: &Path, to: Option<&str>) {
            std::fs::remove_file(path).unwrap();
            if let Some(to) = to {
                symlink(to, path).unwrap();
            }
        }

        /// Runs `agent` as the first turn of a task in `f`'s checkout, then rolls it back.
        fn run(f: &Fixture, how: Rollback, agent: impl FnOnce()) -> IdeResult<()> {
            let snap = snapshot_with_untracked(&f.repo)?;
            save_before(&f.repo, &snap, &f.saved)?;
            let before = snap.before;
            let start = head_commit(&f.repo)?;
            let turn = start_turn(&f.repo, &f.turns)?;
            agent();
            let at = TaskBase::Local { cwd: f.repo.clone(), start };
            match how {
                Rollback::Task => {
                    let rev = at.rev()?;
                    let changes = at.changes(&before, Some(&f.saved), None)?;
                    let plan = plan_selected(&f.repo, rev.as_deref(), &changes, &before, Some(&f.saved))?;
                    put_back(plan, &before, Some(&f.saved))?;
                }
                Rollback::Planned => {
                    put_back(plan_restore(&at, &before, Some(&f.saved), None)?, &before, Some(&f.saved))?;
                }
                Rollback::Turn => {
                    let changed = changed_in_turn(&f.repo, &turn)?.1;
                    put_back(rewind(&f.repo, &turn, &f.turns, &changed)?, &before, Some(&f.saved))?;
                }
            }
            Ok(())
        }

        /// What isn't as it should be in `f` with `link` pointing at `target`.
        fn damage(f: &Fixture, link: &str, target: &str) -> Vec<String> {
            let mut out = Vec::new();
            let now = std::fs::read_link(f.repo.join(link));
            if !now.as_ref().is_ok_and(|now| now == Path::new(target)) {
                out.push(format!("{link} is {now:?}, not a link to {target}"));
            }
            for (name, text) in [("a.txt", "a\n"), ("b.txt", "b\n"), ("sub/c.txt", "c\n"), ("other/d.txt", "d\n")] {
                let now = std::fs::read_to_string(f.repo.join(name));
                if !now.as_ref().is_ok_and(|now| now == text) {
                    out.push(format!("{name} holds {now:?}"));
                }
            }
            out
        }

        #[test]
        fn rolling_back_restores_links_and_never_writes_through_them() {
            // (link, as committed, the user's own retargeting before the task)
            let links: [(&str, &str, Option<&str>); 6] = [
                ("link", "a.txt", None),
                ("link", "a.txt", Some("b.txt")),
                ("link", "a.txt", Some("gone")),
                ("mine", "a.txt", Some("a.txt")),
                ("dirlink", "sub", None),
                ("dirlink", "sub", Some("other")),
            ];
            // What the agent leaves there: nothing, another link, or a file.
            let acts: [(&str, Option<&str>); 4] =
                [("delete", None), ("retarget", Some("b.txt")), ("dangle", Some("nowhere")), ("file", None)];
            let mut failures = Vec::new();
            for (link, committed, users) in links {
                for (act, to) in acts {
                    for how in ROLLBACKS {
                        // The whole task's changes are Git's, which can't see an untracked file
                        // that is gone, a link or not.
                        if link == "mine" && act == "delete" && matches!(how, Rollback::Task | Rollback::Planned) {
                            continue;
                        }
                        let f = fixture();
                        let path = f.repo.join(link);
                        if link == "mine" {
                            symlink(committed, &path).unwrap();
                        } else if users.is_some() {
                            point(&path, users);
                        }
                        let result = run(&f, how, || {
                            point(&path, to);
                            if act == "file" {
                                std::fs::write(&path, "agent\n").unwrap();
                            }
                        });
                        let mut wrong = damage(&f, link, users.unwrap_or(committed));
                        wrong.extend(result.err().map(|e| e.to_string()));
                        if !wrong.is_empty() {
                            failures.push(format!("{link} (user: {users:?}) {act} {how:?}: {}", wrong.join("; ")));
                        }
                    }
                }
            }
            assert!(failures.is_empty(), "{} cases:\n{}", failures.len(), failures.join("\n"));
        }

        #[test]
        fn rolling_back_a_folder_replaced_by_a_link_leaves_what_it_points_at() {
            for how in ROLLBACKS {
                let f = fixture();
                run(&f, how, || {
                    std::fs::remove_dir_all(f.repo.join("sub")).unwrap();
                    symlink(&f.outside, f.repo.join("sub")).unwrap();
                })
                .unwrap_or_else(|e| panic!("{how:?}: {e}"));
                assert_eq!(std::fs::read_to_string(f.outside.join("c.txt")).unwrap(), "theirs\n", "{how:?}");
                assert!(f.repo.join("sub").symlink_metadata().unwrap().is_dir(), "{how:?}");
                assert_eq!(std::fs::read_to_string(f.repo.join("sub/c.txt")).unwrap(), "c\n", "{how:?}");
            }
        }

        #[test]
        fn a_link_seen_only_through_a_removed_link_does_not_block_the_rollback() {
            for how in ROLLBACKS {
                let f = fixture();
                std::fs::create_dir(f.repo.join("sub/deep")).unwrap();
                std::fs::write(f.repo.join("sub/deep/e.txt"), "e\n").unwrap();
                git(&f.repo, &["add", "."]);
                git(&f.repo, &["commit", "-q", "-m", "deep"]);
                symlink(&f.outside, f.outside.join("deep")).unwrap();
                run(&f, how, || {
                    std::fs::remove_dir_all(f.repo.join("sub")).unwrap();
                    symlink(&f.outside, f.repo.join("sub")).unwrap();
                })
                .unwrap_or_else(|e| panic!("{how:?}: {e}"));
                assert_eq!(std::fs::read_to_string(f.repo.join("sub/deep/e.txt")).unwrap(), "e\n", "{how:?}");
                assert!(!f.outside.join("e.txt").exists(), "{how:?}");
            }
        }

        #[test]
        fn a_plan_leaving_a_linked_folder_in_place_fails_before_writing() {
            let f = fixture();
            let turn = start_turn(&f.repo, &f.turns).unwrap();
            std::fs::write(f.repo.join("a.txt"), "agent\n").unwrap();
            std::fs::remove_dir_all(f.repo.join("sub")).unwrap();
            symlink(&f.outside, f.repo.join("sub")).unwrap();
            let rels = ["a.txt", "sub/c.txt"].map(str::to_owned).into();
            assert!(rewind(&f.repo, &turn, &f.turns, &rels).is_err());
        }

        #[test]
        fn a_file_under_a_linked_folder_is_not_written_by_itself() {
            let f = fixture();
            let before = snapshot(&f.repo).unwrap();
            let rev = head_commit(&f.repo).unwrap();
            std::fs::remove_dir_all(f.repo.join("sub")).unwrap();
            symlink(&f.outside, f.repo.join("sub")).unwrap();
            let at = TaskBase::Local { cwd: f.repo.clone(), start: rev.clone() };
            let changes = at.changes(&before, None, None).unwrap();
            let file = changes.iter().find(|c| c.rel_path == "sub/c.txt").unwrap();
            restore(&f.repo, rev.as_deref(), file, &before, None).unwrap_err();
            assert_eq!(std::fs::read_to_string(f.outside.join("c.txt")).unwrap(), "theirs\n");
        }
    }

    #[test]
    fn checkpoints_leave_out_copies_of_regenerated_and_excess_untracked_files() {
        let tmp = tempfile::tempdir().unwrap();
        let workspace = ide_core::canonicalize(tmp.path()).unwrap();
        let repo = workspace.join("repo-a");
        std::fs::create_dir_all(repo.join("node_modules/pkg")).unwrap();
        git(&repo, &["init", "-q", "-b", "main"]);
        std::fs::write(repo.join("node_modules/pkg/tracked.js"), "base\n").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-q", "-m", "init"]);
        std::fs::write(repo.join("node_modules/pkg/tracked.js"), "patched\n").unwrap();
        std::fs::write(repo.join("node_modules/pkg/index.js"), "dependency\n").unwrap();
        std::fs::create_dir_all(repo.join("bin")).unwrap();
        std::fs::write(repo.join("bin/deploy.sh"), "mine\n").unwrap();

        let snapshot = snapshot_with_untracked(&workspace).unwrap();
        let dependency = "repo-a/node_modules/pkg/index.js";
        // Still in the snapshot: otherwise it would count as made by the agent.
        assert!(snapshot.before.contains_key(dependency));
        let copies = tempfile::tempdir().unwrap();
        let save = |snapshot: &CheckoutSnapshot| {
            save_checkpoint_copies(&workspace, &snapshot.before, &snapshot.untracked, copies.path(), |rel, _, _| {
                saved_name(rel)
            })
            .unwrap()
            .0
        };
        let own = ["repo-a/bin/deploy.sh", "repo-a/node_modules/pkg/tracked.js"].map(str::to_owned);
        assert_eq!(save(&snapshot), BTreeSet::from(own.clone()));
        let task = TaskBase::Local { cwd: workspace.clone(), start: None };
        std::fs::write(workspace.join(dependency), "changed\n").unwrap();
        let error = plan_restore(&task, &snapshot.before, Some(copies.path()), None).err().expect("no copy to restore");
        assert!(error.message.contains(dependency), "{}", error.message);
        assert_eq!(std::fs::read_to_string(workspace.join(dependency)).unwrap(), "changed\n");

        for n in 0..UNTRACKED_COPIES_MAX {
            std::fs::write(repo.join(format!("bin/{n:05}.tmp")), "").unwrap();
        }
        let snapshot = snapshot_with_untracked(&workspace).unwrap();
        assert_eq!(snapshot.untracked.len(), UNTRACKED_COPIES_MAX + 2);
        // The copies of an earlier turn count too.
        for _ in 0..2 {
            let saved = save(&snapshot);
            assert_eq!(saved.iter().filter(|rel| snapshot.untracked.contains(*rel)).count(), UNTRACKED_COPIES_MAX);
            assert!(own.iter().all(|rel| saved.contains(rel)));
        }
    }

    #[test]
    fn with_known_repos_reuses_host_repos_and_honors_directory_mappings() {
        let tmp = tempfile::tempdir().unwrap();
        let workspace = ide_core::canonicalize(tmp.path()).unwrap();
        let repo_a = workspace.join("repo-a");
        let repo_b = workspace.join("repo-b");
        for repo in [&repo_a, &repo_b] {
            std::fs::create_dir_all(repo).unwrap();
            git(repo, &["init", "-q", "-b", "main"]);
            std::fs::write(repo.join("file.txt"), "base\n").unwrap();
            git(repo, &["add", "."]);
            git(repo, &["commit", "-q", "-m", "init"]);
        }
        std::fs::write(repo_a.join("file.txt"), "edited-a\n").unwrap();
        std::fs::write(repo_b.join("file.txt"), "edited-b\n").unwrap();

        // Without host-supplied repos, both nested repositories are discovered.
        let full = snapshot_with_untracked(&workspace).unwrap();
        assert_eq!(full.before.keys().collect::<Vec<_>>(), ["repo-a/file.txt", "repo-b/file.txt"]);

        // With host-supplied repos excluding `repo-b` (e.g. Directory Mappings / Excluded folder),
        // `worktree` reuses the host set and skips `repo-b`.
        let discovered = ide_vcs::Repos::discover(&workspace, &|_| false).unwrap();
        let mapped = discovered.mapped(std::slice::from_ref(&repo_b), &[], &workspace);
        let scoped = with_known_repos(Some((workspace.clone(), mapped.clone())), || {
            assert!(spans_repos(&workspace));
            let turn_repos = TurnRepos::of(&workspace).unwrap().unwrap();
            assert_eq!(turn_repos.repos.len(), 1);
            assert!(Arc::ptr_eq(&turn_repos.repos[0], &mapped.all()[0]));
            snapshot_with_untracked(&workspace).unwrap()
        });
        assert_eq!(scoped.before.keys().collect::<Vec<_>>(), ["repo-a/file.txt"]);

        // Single-repo project also reuses the host's opened `Arc<Repo>`.
        let single = ide_vcs::Repos::enclosing(&repo_a).unwrap();
        with_known_repos(Some((repo_a.clone(), single.clone())), || {
            assert!(!spans_repos(&repo_a));
            let turn_repos = TurnRepos::of(&repo_a).unwrap().unwrap();
            assert!(!turn_repos.nested);
            assert!(Arc::ptr_eq(&turn_repos.repos[0], &single.all()[0]));
        });
    }

    #[test]
    fn changed_in_turn_cancellable_honours_token_and_matches_uncancelled() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = ide_core::canonicalize(tmp.path()).unwrap().join("repo");
        std::fs::create_dir(&repo).unwrap();
        git(&repo, &["init", "-q", "-b", "main"]);
        std::fs::write(repo.join("a.txt"), "one\n").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-q", "-m", "init"]);

        let dir = repo.parent().unwrap().join("turn");
        let start = start_turn(&repo, &dir).unwrap();
        std::fs::write(repo.join("a.txt"), "two\n").unwrap();

        let cancelled = CancellationToken::new();
        cancelled.cancel();
        let err = changed_in_turn_cancellable(&repo, &start, Some(&cancelled)).unwrap_err();
        assert_eq!(err.kind, ide_core::error::ErrorKind::Cancelled);

        let live = CancellationToken::new();
        assert_eq!(
            changed_in_turn_cancellable(&repo, &start, Some(&live)).unwrap(),
            changed_in_turn(&repo, &start).unwrap()
        );
    }

    #[test]
    fn a_file_ignored_during_a_turn_is_not_changed_by_it() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = ide_core::canonicalize(tmp.path()).unwrap().join("repo");
        std::fs::create_dir_all(repo.join("cache")).unwrap();
        git(&repo, &["init", "-q", "-b", "main"]);
        std::fs::write(repo.join("a.txt"), "one\n").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-q", "-m", "init"]);
        for name in ["cache/kept", "cache/edited", "cache/gone", "added"] {
            std::fs::write(repo.join(name), "old\n").unwrap();
        }
        std::fs::write(repo.join("a.txt"), "two\n").unwrap();

        let start = start_turn(&repo, &repo.parent().unwrap().join("turn")).unwrap();
        let (mut live_end, mut committed) = (start.before.clone(), BTreeMap::new());
        std::fs::write(repo.join(".gitignore"), "cache/\n").unwrap();
        std::fs::write(repo.join("cache/edited"), "longer than before\n").unwrap();
        std::fs::remove_file(repo.join("cache/gone")).unwrap();
        // Committed as they were: out of the status and unchanged on disk too, but the turn's work.
        git(&repo, &["add", "added", "a.txt", ".gitignore"]);
        git(&repo, &["commit", "-q", "-m", "turn"]);

        let (worktree, all) = changed_in_turn(&repo, &start).unwrap();
        let expected = ["a.txt", "added", "cache/edited", "cache/gone"];
        assert_eq!(BTreeSet::from_iter(worktree.iter().map(String::as_str)), BTreeSet::from(expected));
        assert!(all.contains(".gitignore") && !all.contains("cache/kept"), "{all:?}");
        let roots = std::slice::from_ref(&repo);
        let scoped = changed_in_turn_scoped(&repo, &start, &mut live_end, &mut committed, &[], roots, None).unwrap();
        assert_eq!(BTreeSet::from_iter(scoped.0), BTreeSet::from_iter(worktree));
        assert_eq!(scoped.1, all);
    }

    #[test]
    fn turns_with_long_lists_are_saved_as_differences() {
        #[derive(Serialize, Deserialize)]
        struct File {
            #[serde(with = "saved_turns")]
            turns: Vec<Option<TurnStart>>,
        }
        let name = |i: usize| format!("coverage/{i}.html");
        let mut turn = TurnStart { stamped: true, ..Default::default() };
        for i in 0..saved_turns::LONG * 10 {
            turn.before.insert(name(i), Some((i as u64, 1_800_000_000_000_000_000 + i as u128)));
            turn.saved.insert(name(i));
        }
        let first = turn.clone();
        turn.before.insert(name(0), None);
        turn.before.remove(&name(1));
        turn.saved.remove(&name(1));
        turn.before.insert("src/new.rs".into(), Some((3, 4)));
        turn.saved.insert("src/new.rs".into());
        turn.changed = Some(BTreeSet::from(["src/new.rs".to_owned()]));
        let short = TurnStart { before: BTreeMap::from([(name(2), Some((1, 1)))]), ..Default::default() };
        let turns = vec![None, Some(first.clone()), None, Some(turn.clone()), Some(short), Some(turn)];

        let one = serde_json::to_vec(&first).unwrap().len();
        let bytes = serde_json::to_vec(&File { turns: turns.clone() }).unwrap();
        assert!(bytes.len() < one * 5 / 2, "{} bytes for turns of {one}", bytes.len());
        let read: File = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(serde_json::to_value(&read.turns).unwrap(), serde_json::to_value(&turns).unwrap());
        // A file from before lists were shortened reads the same.
        let whole = serde_json::to_vec(&serde_json::json!({ "turns": turns })).unwrap();
        let read: File = serde_json::from_slice(&whole).unwrap();
        assert_eq!(serde_json::to_value(&read.turns).unwrap(), serde_json::to_value(&turns).unwrap());
    }

    #[test]
    fn changed_in_turn_scoped_matches_full_scan_across_edits_deletes_reverts_and_commits() {
        let tmp = tempfile::tempdir().unwrap();
        let workspace = ide_core::canonicalize(tmp.path()).unwrap();
        let repo_a = workspace.join("repo-a");
        let repo_b = workspace.join("repo-b");
        let repo_c = workspace.join("repo-c");
        for repo in [&repo_a, &repo_b, &repo_c] {
            std::fs::create_dir_all(repo).unwrap();
            git(repo, &["init", "-q", "-b", "main"]);
            std::fs::write(repo.join("keep.txt"), "base\n").unwrap();
            std::fs::write(repo.join("drop.txt"), "base\n").unwrap();
            git(repo, &["add", "."]);
            git(repo, &["commit", "-q", "-m", "init"]);
        }
        // Pre-existing dirty file in repo-a before the turn starts.
        std::fs::write(repo_a.join("keep.txt"), "preexisting\n").unwrap();

        let turn_dir = tmp.path().join("turn");
        let start = start_turn(&workspace, &turn_dir).unwrap();
        let mut live_end = start.before.clone();
        let mut committed = BTreeMap::new();

        // 1) Modify tracked file + add untracked file in repo-b.
        let b_keep = repo_b.join("keep.txt");
        let b_new = repo_b.join("new.txt");
        std::fs::write(&b_keep, "turn edit\n").unwrap();
        std::fs::write(&b_new, "untracked\n").unwrap();
        let scoped = changed_in_turn_scoped(
            &workspace,
            &start,
            &mut live_end,
            &mut committed,
            &[b_keep.clone(), b_new.clone()],
            &[],
            None,
        )
        .unwrap();
        assert_eq!(scoped, changed_in_turn(&workspace, &start).unwrap());
        assert_eq!(scoped.1, ["repo-b/keep.txt", "repo-b/new.txt"].into_iter().map(str::to_owned).collect());

        // 2) Delete tracked file in repo-c + further edit preexisting dirty file in repo-a.
        let c_drop = repo_c.join("drop.txt");
        let a_keep = repo_a.join("keep.txt");
        std::fs::remove_file(&c_drop).unwrap();
        std::fs::write(&a_keep, "preexisting + turn\n").unwrap();
        let scoped = changed_in_turn_scoped(
            &workspace,
            &start,
            &mut live_end,
            &mut committed,
            &[c_drop, a_keep.clone()],
            &[],
            None,
        )
        .unwrap();
        assert_eq!(scoped, changed_in_turn(&workspace, &start).unwrap());

        // 3) Revert repo-b/keep.txt back to HEAD and remove repo-b/new.txt.
        std::fs::write(&b_keep, "base\n").unwrap();
        std::fs::remove_file(&b_new).unwrap();
        let scoped =
            changed_in_turn_scoped(&workspace, &start, &mut live_end, &mut committed, &[b_keep, b_new], &[], None)
                .unwrap();
        assert_eq!(scoped, changed_in_turn(&workspace, &start).unwrap());
        assert!(!scoped.1.contains("repo-b/keep.txt"));
        assert!(!scoped.1.contains("repo-b/new.txt"));

        // 4) Revert preexisting dirty file in repo-a back to HEAD (still changed vs turn start!).
        std::fs::write(&a_keep, "base\n").unwrap();
        let scoped =
            changed_in_turn_scoped(&workspace, &start, &mut live_end, &mut committed, &[a_keep], &[], None).unwrap();
        assert_eq!(scoped, changed_in_turn(&workspace, &start).unwrap());
        assert!(scoped.1.contains("repo-a/keep.txt"));

        // 5) Commit a new file in repo-b (reported via VCS metadata root).
        std::fs::write(repo_b.join("committed.txt"), "committed\n").unwrap();
        git(&repo_b, &["add", "committed.txt"]);
        git(&repo_b, &["commit", "-q", "-m", "agent commit"]);
        let scoped =
            changed_in_turn_scoped(&workspace, &start, &mut live_end, &mut committed, &[], &[repo_b], None).unwrap();
        assert_eq!(scoped, changed_in_turn(&workspace, &start).unwrap());
        assert!(scoped.1.contains("repo-b/committed.txt"));
    }

    #[test]
    fn compare_turn_stops_reading_baselines_once_file_budget_is_reached() {
        let dir = tempfile::tempdir().unwrap();
        let total = MAX_SUMMARY_FILES + 20;
        let mut changed = BTreeSet::new();
        for i in 0..total {
            let rel = format!("f{i:04}.txt");
            if i < total - 2 {
                std::fs::write(dir.path().join(&rel), format!("line {i}\n")).unwrap();
            }
            changed.insert(rel);
        }
        // Also include a directory entry past the budget; it must still be skipped.
        std::fs::create_dir(dir.path().join("z_dir")).unwrap();
        changed.insert("z_dir".into());

        let then_calls = std::cell::Cell::new(0usize);
        let existed_calls = std::cell::Cell::new(0usize);
        let out = compare_turn(
            dir.path(),
            &changed,
            |_| {
                then_calls.set(then_calls.get() + 1);
                Ok(None)
            },
            |_| {
                existed_calls.set(existed_calls.get() + 1);
                false
            },
        );

        assert_eq!(then_calls.get(), MAX_SUMMARY_FILES);
        assert_eq!(existed_calls.get(), 0);
        assert_eq!(out.len(), total);
        assert!(out.iter().all(|c| c.rel_path != "z_dir"));
        assert_eq!(out[0].kind, ChangeKind::Added);
        assert_eq!(out[0].added, 1);
        assert_eq!(out[MAX_SUMMARY_FILES].kind, ChangeKind::Modified);
        assert_eq!(out[MAX_SUMMARY_FILES].added, 0);
        assert_eq!(out[total - 1].kind, ChangeKind::Deleted);
        assert_eq!(out[total - 1].removed, 0);
    }

    #[test]
    fn compare_turn_stops_reading_baselines_once_byte_budget_is_reached() {
        let dir = tempfile::tempdir().unwrap();
        let chunk = "a\n".repeat(450 * 1024); // ~900 KiB (< MAX_SUMMARY_BYTES = 1 MiB)
        let mut changed = BTreeSet::new();
        for i in 0..8 {
            let rel = format!("big{i}.txt");
            std::fs::write(dir.path().join(&rel), &chunk).unwrap();
            changed.insert(rel);
        }

        let then_calls = std::cell::Cell::new(0usize);
        let out = compare_turn(
            dir.path(),
            &changed,
            |_| {
                then_calls.set(then_calls.get() + 1);
                Ok(None)
            },
            |_| false,
        );

        // 4 files fit in the 4 MiB budget; the 5th exceeds it and trips the budget cap,
        // so files 6..8 skip baseline reads entirely.
        assert_eq!(then_calls.get(), 5);
        assert_eq!(out.len(), 8);
        assert!(out[0].added > 0);
        assert_eq!(out[4].added, 0);
        assert_eq!(out[7].added, 0);
        assert_eq!(out[7].kind, ChangeKind::Modified);
    }
}
