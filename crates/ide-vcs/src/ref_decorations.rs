//! Ref decorations of the history, reused while git's ref storage has not changed.
//!
//! Listing and peeling every ref costs about 25 µs each, which a history page paid in full
//! even for a one-row page. A page now stats `HEAD`, `packed-refs` and the directories under
//! `refs/` instead: git replaces a loose ref by renaming a lock file over it, which changes
//! the modification time of the ref's directory, and rewrites `packed-refs` the same way.
//! Branch lists reuse the same snapshot because their ref walk and ahead/behind work are
//! otherwise repeated for every VCS view refresh.

use crate::repo::absolute;
use crate::{Branch, Repo};
use gix::ObjectId;
use ide_core::IdeResult;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime};

/// A timestamp this close to the time it was read cannot tell two writes apart: a later write
/// may leave the same value (coarse file systems, FAT's 2 s). Such a snapshot is never reused.
const RACY_WINDOW: Duration = Duration::from_secs(2);

/// Process-wide counter so even a reconstructed [`Repo`] never collides with an earlier version.
static NEXT_REFS_VERSION: AtomicU64 = AtomicU64::new(1);

fn next_refs_version() -> u64 {
    NEXT_REFS_VERSION.fetch_add(1, Ordering::Relaxed)
}

type Stat = Option<(SystemTime, u64)>;
pub(crate) type Decorations = Arc<HashMap<ObjectId, Vec<String>>>;

#[derive(Default)]
pub(crate) struct RefDecorations {
    snapshot: Option<Snapshot>,
    branches: Option<BranchSnapshot>,
    tags: Option<TagSnapshot>,
    state: Option<RefState>,
    /// Changes when the decorations do, so cached views of them can be keyed by it.
    generation: u64,
}

struct Snapshot {
    map: Decorations,
    head: Option<ObjectId>,
    stamp: Vec<(PathBuf, Stat)>,
    reusable: bool,
}

struct BranchSnapshot {
    branches: Vec<Branch>,
    generation: u64,
    /// The exact ref stamp also catches a checkout of another branch at the same commit.
    references: Vec<(PathBuf, Stat)>,
    trusted: bool,
    configuration: Vec<(PathBuf, Stat)>,
    reusable: bool,
}

struct TagSnapshot {
    tags: Vec<String>,
    stamp: Vec<(PathBuf, Stat)>,
    reusable: bool,
}

struct RefState {
    version: u64,
    ref_stamp: Vec<(PathBuf, Stat)>,
    ref_reusable: bool,
    cfg_stamp: Vec<(PathBuf, Stat)>,
    cfg_reusable: bool,
    /// Contents of configuration files when their mtime was within [`RACY_WINDOW`] or changed,
    /// so unchanged writes within the window do not bump `version`.
    cfg_bytes: Option<Vec<Option<Vec<u8>>>>,
    head_bytes: Option<Vec<u8>>,
    trusted: bool,
    /// Decoration generation last folded into `version` (`None` before decorations were read).
    decorations_generation: Option<u64>,
    has_tags: bool,
}

fn stat(path: &Path) -> Stat {
    let metadata = std::fs::metadata(path).ok()?;
    Some((metadata.modified().ok()?, metadata.len()))
}

fn reusable(stamp: &[(PathBuf, Stat)], taken: SystemTime) -> bool {
    stamp.iter().all(|(_, stat)| stat.is_none_or(|(modified, _)| modified + RACY_WINDOW <= taken))
}

fn stamp_matches(before: &[(PathBuf, Stat)]) -> bool {
    before.iter().all(|(path, prev)| stat(path) == *prev)
}

fn configuration_paths(git_dir: &Path, common_dir: &Path) -> [PathBuf; 4] {
    [
        common_dir.join("config"),
        git_dir.join("config.worktree"),
        common_dir.join("config.worktree"),
        common_dir.join("shallow"),
    ]
}

fn configuration_stamp(git_dir: &Path, common_dir: &Path) -> Vec<(PathBuf, Stat)> {
    configuration_paths(git_dir, common_dir).into_iter().map(|path| (path.clone(), stat(&path))).collect()
}

fn configuration_bytes(git_dir: &Path, common_dir: &Path) -> Vec<Option<Vec<u8>>> {
    configuration_paths(git_dir, common_dir).into_iter().map(|path| std::fs::read(path).ok()).collect()
}

/// `HEAD`, `packed-refs` and every directory under `refs/`.
fn stamp(git_dir: &Path, common_dir: &Path) -> Vec<(PathBuf, Stat)> {
    let mut paths = vec![git_dir.join("HEAD"), common_dir.join("packed-refs")];
    let mut pending = vec![common_dir.join("refs")];
    while let Some(dir) = pending.pop() {
        if let Ok(entries) = std::fs::read_dir(&dir) {
            pending.extend(entries.flatten().filter(|e| e.file_type().is_ok_and(|t| t.is_dir())).map(|e| e.path()));
        }
        paths.push(dir);
    }
    paths.sort();
    paths.into_iter().map(|path| (path.clone(), stat(&path))).collect()
}

fn has_any_tag(repo: &gix::Repository) -> bool {
    let Ok(platform) = repo.references() else { return false };
    let Ok(mut tags) = platform.tags() else { return false };
    tags.next().is_some()
}

impl RefDecorations {
    fn get(
        &mut self,
        repo: &gix::Repository,
        git_dir: &Path,
        common_dir: &Path,
    ) -> IdeResult<(Decorations, Option<ObjectId>, u64)> {
        if let Some(snapshot) = &self.snapshot
            && snapshot.reusable
            && stamp_matches(&snapshot.stamp)
        {
            return Ok((snapshot.map.clone(), snapshot.head, self.generation));
        }
        // Stamped before the refs are read, so a write after the stamp shows in the next one.
        let taken = SystemTime::now();
        let stamp = stamp(git_dir, common_dir);
        let (map, head) = crate::history::decorations(repo)?;
        let reusable = reusable(&stamp, taken);
        let was_empty = self.snapshot.is_none();
        let unchanged = self.snapshot.as_ref().is_some_and(|old| *old.map == map);
        let map = match &self.snapshot {
            Some(old) if unchanged => old.map.clone(),
            _ => {
                self.generation += 1;
                Arc::new(map)
            }
        };
        if was_empty
            && let Some(state) = &mut self.state
            && state.decorations_generation.is_none()
            && state.ref_reusable
            && state.ref_stamp == stamp
        {
            state.decorations_generation = Some(self.generation);
        }
        self.snapshot = Some(Snapshot { map: map.clone(), head, stamp, reusable });
        Ok((map, head, self.generation))
    }

    fn branches(
        &mut self,
        repo: &gix::Repository,
        git_dir: &Path,
        common_dir: &Path,
        trusted: bool,
    ) -> IdeResult<Vec<Branch>> {
        let (_, _, generation) = self.get(repo, git_dir, common_dir)?;
        let references = self
            .snapshot
            .as_ref()
            .ok_or_else(|| ide_core::IdeError::internal("reference cache did not populate a snapshot"))?
            .stamp
            .clone();
        let taken = SystemTime::now();
        let configuration = configuration_stamp(git_dir, common_dir);
        if let Some(snapshot) = &self.branches
            && snapshot.reusable
            && snapshot.generation == generation
            && snapshot.references == references
            && snapshot.trusted == trusted
            && snapshot.configuration == configuration
        {
            return Ok(snapshot.branches.clone());
        }
        let branches = crate::refs::branches(repo)?;
        let reusable =
            self.snapshot.as_ref().is_some_and(|snapshot| snapshot.reusable) && reusable(&configuration, taken);
        self.branches = Some(BranchSnapshot {
            branches: branches.clone(),
            generation,
            references,
            trusted,
            configuration,
            reusable,
        });
        Ok(branches)
    }

    fn tags(&mut self, repo: &gix::Repository, git_dir: &Path, common_dir: &Path) -> IdeResult<Vec<String>> {
        if let Some(snapshot) = &self.tags
            && snapshot.reusable
            && stamp_matches(&snapshot.stamp)
        {
            return Ok(snapshot.tags.clone());
        }
        let taken = SystemTime::now();
        let stamp = stamp(git_dir, common_dir);
        let tags = crate::ops::tags_in(repo)?;
        let reusable = reusable(&stamp, taken);
        self.tags = Some(TagSnapshot { tags: tags.clone(), stamp, reusable });
        Ok(tags)
    }

    /// Monotonic version advancing when refs, HEAD, or branch/shallow config change, paired
    /// with whether the repository has any tags. Avoids walking refs when stamps are unchanged
    /// or before any ref snapshot has been populated.
    fn refs_state(
        &mut self,
        repo: &gix::Repository,
        git_dir: &Path,
        common_dir: &Path,
        trusted: bool,
    ) -> IdeResult<(u64, bool)> {
        let head_bytes = std::fs::read(git_dir.join("HEAD")).ok();
        if let Some(state) = &self.state
            && state.ref_reusable
            && state.cfg_reusable
            && state.trusted == trusted
            && state.head_bytes == head_bytes
            && state.decorations_generation.is_none_or(|g| g == self.generation)
            && stamp_matches(&state.ref_stamp)
            && stamp_matches(&state.cfg_stamp)
        {
            return Ok((state.version, state.has_tags));
        }

        let taken = SystemTime::now();
        let ref_stamp = stamp(git_dir, common_dir);
        let ref_reusable = reusable(&ref_stamp, taken);
        let cfg_stamp = configuration_stamp(git_dir, common_dir);
        let cfg_reusable = reusable(&cfg_stamp, taken);

        if self.state.is_none() {
            let has_tags = self
                .tags
                .as_ref()
                .filter(|t| t.reusable && t.stamp == ref_stamp)
                .map(|t| !t.tags.is_empty())
                .unwrap_or_else(|| has_any_tag(repo));
            let version = next_refs_version();
            let state = RefState {
                version,
                ref_stamp,
                ref_reusable,
                cfg_stamp,
                cfg_reusable,
                cfg_bytes: (!cfg_reusable).then(|| configuration_bytes(git_dir, common_dir)),
                head_bytes,
                trusted,
                decorations_generation: self.snapshot.as_ref().map(|_| self.generation),
                has_tags,
            };
            self.state = Some(state);
            return Ok((version, has_tags));
        }

        let old_ref_unchanged = self.state.as_ref().is_some_and(|s| {
            s.ref_reusable && s.ref_stamp == ref_stamp && s.decorations_generation.is_none_or(|g| g == self.generation)
        });
        let mut refs_changed = false;
        let mut next_decorations_generation = self.state.as_ref().and_then(|s| s.decorations_generation);

        if !old_ref_unchanged {
            if self.snapshot.is_some() {
                let (_, _, generation) = self.get(repo, git_dir, common_dir)?;
                if next_decorations_generation != Some(generation) {
                    refs_changed = true;
                }
                next_decorations_generation = Some(generation);
            } else {
                refs_changed = true;
            }
        }

        let has_tags = if old_ref_unchanged {
            self.state.as_ref().unwrap().has_tags
        } else {
            self.tags
                .as_ref()
                .filter(|t| t.reusable && t.stamp == ref_stamp)
                .map(|t| !t.tags.is_empty())
                .unwrap_or_else(|| has_any_tag(repo))
        };

        let state = self.state.as_mut().unwrap();
        let head_changed = state.head_bytes != head_bytes;
        let trusted_changed = state.trusted != trusted;
        let has_tags_changed = state.has_tags != has_tags;
        let cfg_changed = if state.cfg_reusable && state.cfg_stamp == cfg_stamp {
            false
        } else {
            let bytes = configuration_bytes(git_dir, common_dir);
            let changed = state.cfg_bytes.as_ref().is_none_or(|old| *old != bytes);
            state.cfg_bytes = Some(bytes);
            changed
        };

        if head_changed || trusted_changed || cfg_changed || refs_changed || has_tags_changed {
            state.version = next_refs_version();
        }
        state.ref_stamp = ref_stamp;
        state.ref_reusable = ref_reusable;
        state.cfg_stamp = cfg_stamp;
        state.cfg_reusable = cfg_reusable;
        if cfg_reusable {
            state.cfg_bytes = None;
        }
        state.head_bytes = head_bytes;
        state.trusted = trusted;
        state.decorations_generation = next_decorations_generation;
        state.has_tags = has_tags;
        Ok((state.version, state.has_tags))
    }
}

impl Repo {
    /// Commit id → decoration labels, the HEAD they label, and a number that changes whenever they do.
    pub(crate) fn ref_decorations(&self, repo: &gix::Repository) -> IdeResult<(Decorations, Option<ObjectId>, u64)> {
        let common_dir = absolute(repo.common_dir())?;
        self.ref_decorations.lock().unwrap_or_else(|p| p.into_inner()).get(repo, &self.git_dir, &common_dir)
    }

    pub(crate) fn cached_branches(&self, repo: &gix::Repository) -> IdeResult<Vec<Branch>> {
        let common_dir = absolute(repo.common_dir())?;
        let trusted = self.execution_allowed.load(std::sync::atomic::Ordering::Acquire);
        self.ref_decorations.lock().unwrap_or_else(|p| p.into_inner()).branches(
            repo,
            &self.git_dir,
            &common_dir,
            trusted,
        )
    }

    pub(crate) fn cached_tags(&self, repo: &gix::Repository) -> IdeResult<Vec<String>> {
        let common_dir = absolute(repo.common_dir())?;
        self.ref_decorations.lock().unwrap_or_else(|p| p.into_inner()).tags(repo, &self.git_dir, &common_dir)
    }

    /// Monotonic version advancing when refs, HEAD, or branch/shallow config change, paired with
    /// whether the repository has any tags.
    pub fn refs_state(&self) -> IdeResult<(u64, bool)> {
        let repo = self.gix()?;
        let common_dir = absolute(repo.common_dir())?;
        let trusted = self.execution_allowed.load(Ordering::Acquire);
        self.ref_decorations.lock().unwrap_or_else(|p| p.into_inner()).refs_state(
            &repo,
            &self.git_dir,
            &common_dir,
            trusted,
        )
    }

    /// Decoration labels for only the requested commit ids, from the cached ref decorations.
    pub fn commit_refs(&self, ids: &[String]) -> IdeResult<HashMap<String, Vec<String>>> {
        if ids.is_empty() {
            return Ok(HashMap::new());
        }
        let repo = self.gix()?;
        let (decorations, _, _) = self.ref_decorations(&repo)?;
        let mut out = HashMap::new();
        for id in ids {
            let Ok(oid) = ObjectId::from_hex(id.as_bytes()) else { continue };
            if let Some(labels) = decorations.get(&oid)
                && !labels.is_empty()
            {
                out.insert(id.clone(), labels.clone());
            }
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use crate::history::decorations_scans;
    use crate::{LogOrder, LogQuery, Repo};
    use std::path::Path;
    use std::time::{Duration, SystemTime};

    fn git(dir: &Path, args: &[&str]) -> String {
        let out = std::process::Command::new("git")
            .current_dir(dir)
            .args(["-c", "init.defaultBranch=main", "-c", "user.name=T", "-c", "user.email=t@example.com"])
            .args(["-c", "commit.gpgsign=false"])
            .args(args)
            .output()
            .unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    fn commit(dir: &Path, message: &str) -> String {
        std::fs::write(dir.join("f"), message).unwrap();
        git(dir, &["add", "-A"]);
        git(dir, &["commit", "-qm", message]);
        git(dir, &["rev-parse", "HEAD"])
    }

    /// Sets the modification time of every metadata path used by the ref and branch caches.
    fn set_ref_times(repo: &Repo, time: SystemTime) {
        let [git, common] = repo.metadata_dirs().unwrap();
        let mut paths = vec![
            git.join("HEAD"),
            common.join("packed-refs"),
            common.join("config"),
            git.join("config.worktree"),
            common.join("config.worktree"),
            common.join("shallow"),
        ];
        let mut pending = vec![common.join("refs")];
        while let Some(dir) = pending.pop() {
            pending.extend(std::fs::read_dir(&dir).unwrap().flatten().filter(|e| e.path().is_dir()).map(|e| e.path()));
            paths.push(dir);
        }
        let mut options = std::fs::File::options();
        options.read(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            const FILE_WRITE_ATTRIBUTES: u32 = 0x100;
            const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
            options.access_mode(FILE_WRITE_ATTRIBUTES).custom_flags(FILE_FLAG_BACKUP_SEMANTICS);
        }
        for path in paths.into_iter().filter(|p| p.exists()) {
            options.open(path).unwrap().set_modified(time).unwrap();
        }
    }

    /// As if the refs were written long ago, then reads the history once so the decorations
    /// are cached; a second read must not list the refs again.
    fn settle(repo: &Repo) {
        set_ref_times(repo, SystemTime::now() - Duration::from_secs(3600));
        page(repo, 0, 1);
        let scans = decorations_scans();
        page(repo, 0, 1);
        assert_eq!(decorations_scans(), scans, "the decorations were not reusable");
    }

    fn page(repo: &Repo, skip: u32, limit: u32) -> Vec<crate::Commit> {
        repo.log(&LogQuery { skip, limit, summary_only: true, order: LogOrder::Topo, ..Default::default() }).unwrap()
    }

    fn labels(repo: &Repo, id: &str) -> Vec<String> {
        let all = page(repo, 0, 0);
        all.into_iter().find(|c| c.id == id).unwrap().refs
    }

    #[test]
    fn warm_pages_do_not_list_the_refs() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        git(dir, &["init", "-q"]);
        for i in 0..30 {
            commit(dir, &format!("c{i}"));
        }
        for i in 0..20 {
            git(dir, &["branch", &format!("b{i}")]);
        }
        let repo = Repo::discover(dir).unwrap().unwrap();
        settle(&repo);
        let after_first = decorations_scans();
        for skip in [10, 20, 0, 5] {
            assert_eq!(page(&repo, skip, 1).len(), 1);
            assert_eq!(page(&repo, skip, 10).len(), 10);
        }
        assert_eq!(decorations_scans(), after_first, "a warm page listed the refs again");
    }

    #[test]
    fn warm_log_refs_do_not_list_the_refs() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        git(dir, &["init", "-q"]);
        commit(dir, "first");
        for i in 0..20 {
            git(dir, &["branch", &format!("b{i}")]);
        }
        let repo = Repo::discover(dir).unwrap().unwrap();
        settle(&repo);
        let after_first = decorations_scans();
        for _ in 0..5 {
            assert!(repo.log_refs().unwrap().contains_key("main"));
        }
        assert_eq!(decorations_scans(), after_first, "warm log refs listed the refs again");
    }

    #[test]
    fn warm_branch_lists_reuse_the_ref_walk() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        git(dir, &["init", "-q"]);
        let first = commit(dir, "first");
        git(dir, &["remote", "add", "origin", "."]);
        git(dir, &["update-ref", "refs/remotes/origin/main", &first]);
        let repo = Repo::discover(dir).unwrap().unwrap();
        repo.set_execution_allowed(true);
        set_ref_times(&repo, SystemTime::now() - Duration::from_secs(3600));
        let scans = crate::refs::branch_scans();
        assert!(repo.branches().unwrap().iter().any(|branch| branch.name == "origin/main"));
        let after_first = crate::refs::branch_scans();
        assert!(after_first > scans);
        for _ in 0..5 {
            repo.branches().unwrap();
        }
        assert_eq!(crate::refs::branch_scans(), after_first, "warm branch list walked the refs again");

        git(dir, &["branch", "side"]);
        assert!(repo.branches().unwrap().iter().any(|branch| branch.name == "side"));
        assert!(crate::refs::branch_scans() > after_first, "branch creation did not invalidate the cache");

        git(dir, &["checkout", "-q", "side"]);
        let at_side = repo.branches().unwrap();
        assert!(at_side.iter().any(|branch| branch.name == "side" && branch.current));
        assert!(!at_side.iter().any(|branch| branch.name == "main" && branch.current));

        let scans = crate::refs::branch_scans();
        git(dir, &["config", "branch.main.remote", "origin"]);
        git(dir, &["config", "branch.main.merge", "refs/heads/main"]);
        let main = repo.branches().unwrap().into_iter().find(|branch| branch.name == "main").unwrap();
        assert_eq!(main.upstream.as_deref(), Some("origin/main"));
        assert!(crate::refs::branch_scans() > scans, "config change did not invalidate the cache");

        repo.set_execution_allowed(false);
        let restricted = repo.branches().unwrap().into_iter().find(|branch| branch.name == "main").unwrap();
        assert_eq!(restricted.upstream, None);
        repo.set_execution_allowed(true);
        let trusted = repo.branches().unwrap().into_iter().find(|branch| branch.name == "main").unwrap();
        assert_eq!(trusted.upstream.as_deref(), Some("origin/main"));
    }

    #[test]
    fn fresh_ref_timestamps_are_not_trusted() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        git(dir, &["init", "-q"]);
        let first = commit(dir, "first");
        let repo = Repo::discover(dir).unwrap().unwrap();
        set_ref_times(&repo, SystemTime::now());
        page(&repo, 0, 10);
        let scans = decorations_scans();
        // A write within the timestamp's resolution would leave it unchanged: rescan every time.
        page(&repo, 0, 10);
        assert!(decorations_scans() > scans);
        assert!(labels(&repo, &first).contains(&"main".to_string()));
    }

    #[test]
    fn decorations_follow_every_kind_of_ref_change() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        git(dir, &["init", "-q"]);
        let first = commit(dir, "first");
        let repo = Repo::discover(dir).unwrap().unwrap();
        settle(&repo);
        let first_labels = labels(&repo, &first);
        assert!(first_labels.contains(&"HEAD".to_string()) && first_labels.contains(&"main".to_string()));

        // A new commit moves HEAD and the branch.
        settle(&repo);
        let second = commit(dir, "second");
        assert_eq!(labels(&repo, &first), Vec::<String>::new());
        assert!(labels(&repo, &second).contains(&"main".to_string()));

        // A new tag, then an annotated one, in a directory that did not exist before.
        settle(&repo);
        git(dir, &["tag", "v1", &first]);
        assert_eq!(labels(&repo, &first), ["tag: v1"]);
        settle(&repo);
        git(dir, &["tag", "-a", "-m", "m", "rel/v2", &first]);
        assert_eq!(labels(&repo, &first), ["tag: rel/v2", "tag: v1"]);

        // A new branch, one moved to another commit, and one deleted.
        settle(&repo);
        git(dir, &["branch", "side", &first]);
        assert!(labels(&repo, &first).contains(&"side".to_string()));
        settle(&repo);
        git(dir, &["branch", "-f", "side", &second]);
        assert!(!labels(&repo, &first).contains(&"side".to_string()));
        assert!(labels(&repo, &second).contains(&"side".to_string()));
        settle(&repo);
        git(dir, &["branch", "-D", "side"]);
        assert!(!labels(&repo, &second).contains(&"side".to_string()));

        // Refs in packed-refs: packing changes nothing visible, deleting one rewrites the file.
        git(dir, &["branch", "packed", &first]);
        git(dir, &["pack-refs", "--all"]);
        settle(&repo);
        assert!(labels(&repo, &first).contains(&"packed".to_string()));
        git(dir, &["branch", "-D", "packed"]);
        assert!(!labels(&repo, &first).contains(&"packed".to_string()));

        // A detached HEAD and a tag deleted again.
        settle(&repo);
        git(dir, &["checkout", "-q", "--detach", &first]);
        assert!(labels(&repo, &first).contains(&"HEAD".to_string()));
        assert!(!labels(&repo, &second).contains(&"HEAD".to_string()));
        settle(&repo);
        git(dir, &["tag", "-d", "v1"]);
        assert_eq!(labels(&repo, &first), ["HEAD", "tag: rel/v2"]);
    }

    #[test]
    fn a_ref_change_between_pages_replaces_the_cached_view() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        git(dir, &["init", "-q"]);
        let first = commit(dir, "first");
        commit(dir, "second");
        let repo = Repo::discover(dir).unwrap().unwrap();
        settle(&repo);
        page(&repo, 0, 10);
        settle(&repo);
        git(dir, &["tag", "v1", &first]);
        let rows = page(&repo, 0, 10);
        assert_eq!(rows.iter().find(|c| c.id == first).unwrap().refs, ["tag: v1"]);
    }

    #[test]
    fn refs_state_tracks_changes_without_walking_unchanged_refs() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        git(dir, &["init", "-q"]);
        let first = commit(dir, "first");
        git(dir, &["remote", "add", "origin", "."]);
        git(dir, &["update-ref", "refs/remotes/origin/main", &first]);
        let repo = Repo::discover(dir).unwrap().unwrap();
        repo.set_execution_allowed(true);
        set_ref_times(&repo, SystemTime::now() - Duration::from_secs(3600));

        // Cold refs_state must not walk all refs/decorations.
        let before_scans = decorations_scans();
        let (v0, has_tags0) = repo.refs_state().unwrap();
        assert!(!has_tags0);
        assert_eq!(decorations_scans(), before_scans, "cold refs_state must not walk all refs");
        // Repeated checks with no ref change keep the same version and perform zero scans.
        for _ in 0..3 {
            assert_eq!(repo.refs_state().unwrap(), (v0, false));
        }
        assert_eq!(decorations_scans(), before_scans);

        // Populating the log/decorations snapshot without changing refs keeps v0 stable.
        page(&repo, 0, 10);
        assert_eq!(repo.refs_state().unwrap(), (v0, false));

        // Packing refs without moving any ref keeps v0 stable once decorations are populated.
        git(dir, &["pack-refs", "--all"]);
        assert_eq!(repo.refs_state().unwrap(), (v0, false));

        // Creating a tag advances refs_version and flips has_tags to true.
        git(dir, &["tag", "v1", &first]);
        let (v1, has_tags1) = repo.refs_state().unwrap();
        assert_ne!(v1, v0);
        assert!(has_tags1);

        // Even within RACY_WINDOW (just-created tag), repeated polls with no further ref change keep v1.
        assert_eq!(repo.refs_state().unwrap(), (v1, true));

        // Checking out a sibling branch at the same commit advances refs_version.
        git(dir, &["branch", "side", &first]);
        let (v2, _) = repo.refs_state().unwrap();
        assert_ne!(v2, v1);
        git(dir, &["checkout", "-q", "side"]);
        let (v3, _) = repo.refs_state().unwrap();
        assert_ne!(v3, v2);
        assert_eq!(repo.refs_state().unwrap().0, v3);

        // Branch tracking config change advances refs_version.
        git(dir, &["config", "branch.main.remote", "origin"]);
        git(dir, &["config", "branch.main.merge", "refs/heads/main"]);
        let (v4, _) = repo.refs_state().unwrap();
        assert_ne!(v4, v3);
        assert_eq!(repo.refs_state().unwrap().0, v4);

        // Trust change advances refs_version.
        repo.set_execution_allowed(false);
        let (v5, _) = repo.refs_state().unwrap();
        assert_ne!(v5, v4);

        // Deleting the last tag advances refs_version and flips has_tags back to false.
        git(dir, &["tag", "-d", "v1"]);
        let (v6, has_tags6) = repo.refs_state().unwrap();
        assert_ne!(v6, v5);
        assert!(!has_tags6);

        // A freshly constructed Repo for the same directory gets a distinct version.
        let reopened = Repo::discover(dir).unwrap().unwrap();
        let (v_reopened, _) = reopened.refs_state().unwrap();
        assert_ne!(v_reopened, v6);
    }

    #[test]
    fn commit_refs_returns_only_requested_decorated_commits_and_warm_tags_reuse_cache() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        git(dir, &["init", "-q"]);
        let first = commit(dir, "first");
        let second = commit(dir, "second");
        git(dir, &["tag", "v1", &first]);
        git(dir, &["tag", "v2", &second]);
        let repo = Repo::discover(dir).unwrap().unwrap();
        set_ref_times(&repo, SystemTime::now() - Duration::from_secs(3600));

        let scans = crate::ops::tag_scans();
        assert_eq!(repo.tags().unwrap(), ["v1", "v2"]);
        let after_first = crate::ops::tag_scans();
        assert!(after_first > scans);
        for _ in 0..4 {
            assert_eq!(repo.tags().unwrap(), ["v1", "v2"]);
        }
        assert_eq!(crate::ops::tag_scans(), after_first, "warm tag list walked refs again");

        let only_first = repo.commit_refs(std::slice::from_ref(&first)).unwrap();
        assert_eq!(only_first.len(), 1);
        assert_eq!(only_first.get(&first).unwrap(), &vec!["tag: v1".to_string()]);
        assert!(!only_first.contains_key(&second));

        let missing = repo.commit_refs(&["0".repeat(40)]).unwrap();
        assert!(missing.is_empty());
    }
}
