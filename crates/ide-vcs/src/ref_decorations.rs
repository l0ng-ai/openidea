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
use std::time::{Duration, SystemTime};

/// A timestamp this close to the time it was read cannot tell two writes apart: a later write
/// may leave the same value (coarse file systems, FAT's 2 s). Such a snapshot is never reused.
const RACY_WINDOW: Duration = Duration::from_secs(2);

type Stat = Option<(SystemTime, u64)>;
pub(crate) type Decorations = Arc<HashMap<ObjectId, Vec<String>>>;

#[derive(Default)]
pub(crate) struct RefDecorations {
    snapshot: Option<Snapshot>,
    branches: Option<BranchSnapshot>,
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

fn stat(path: &Path) -> Stat {
    let metadata = std::fs::metadata(path).ok()?;
    Some((metadata.modified().ok()?, metadata.len()))
}

fn reusable(stamp: &[(PathBuf, Stat)], taken: SystemTime) -> bool {
    stamp.iter().all(|(_, stat)| stat.is_none_or(|(modified, _)| modified + RACY_WINDOW <= taken))
}

fn configuration_stamp(git_dir: &Path, common_dir: &Path) -> Vec<(PathBuf, Stat)> {
    [
        common_dir.join("config"),
        git_dir.join("config.worktree"),
        common_dir.join("config.worktree"),
        common_dir.join("shallow"),
    ]
    .into_iter()
    .map(|path| (path.clone(), stat(&path)))
    .collect()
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
    paths.into_iter().map(|path| (path.clone(), stat(&path))).collect()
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
            && snapshot.stamp.iter().all(|(path, before)| stat(path) == *before)
        {
            return Ok((snapshot.map.clone(), snapshot.head, self.generation));
        }
        // Stamped before the refs are read, so a write after the stamp shows in the next one.
        let taken = SystemTime::now();
        let stamp = stamp(git_dir, common_dir);
        let (map, head) = crate::history::decorations(repo)?;
        let reusable = reusable(&stamp, taken);
        let unchanged = self.snapshot.as_ref().is_some_and(|old| *old.map == map);
        let map = match &self.snapshot {
            Some(old) if unchanged => old.map.clone(),
            _ => {
                self.generation += 1;
                Arc::new(map)
            }
        };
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
}
