use crate::Repo;
use ide_core::{IdeError, IdeResult};
use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use std::collections::{BTreeMap, BTreeSet};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, mpsc};
use std::time::{Duration, Instant};

const QUIET: Duration = Duration::from_millis(100);
const MAX_WAIT: Duration = Duration::from_secs(1);

/// Watches the Git metadata (`HEAD`, `index`, `packed-refs`, `refs/**`) of repositories whose
/// git directories lie outside the project's own file watcher: a project opened in a
/// subfolder of its repository, a linked worktree, a mapped repository elsewhere. Commits,
/// checkouts and resets run in a terminal then reach the IDE like those below the project.
/// So do edits of their mailmaps outside it.
pub struct MetadataWatch {
    watcher: Mutex<RecommendedWatcher>,
    dirs: Arc<Mutex<BTreeMap<PathBuf, Scope>>>,
}

/// The files of a watched directory that count.
#[derive(Clone, Debug, PartialEq)]
enum Scope {
    /// Every non-lock file below it, watched recursively (`refs`).
    Refs,
    /// These files only (Git metadata and mailmaps can share a folder).
    Files(BTreeSet<OsString>),
    /// The watched path itself: a mailmap on macOS, where a non-recursive watch of its folder
    /// still receives that folder's whole subtree from FSEvents (a mailmap in the home folder).
    File,
}

fn metadata() -> Scope {
    Scope::Files(["HEAD", "index", "packed-refs", "config", "config.worktree"].map(OsString::from).into())
}

impl MetadataWatch {
    /// `changed` receives the metadata files that changed, coalesced over short bursts.
    pub fn new(changed: impl Fn(Vec<PathBuf>) + Send + 'static) -> IdeResult<Self> {
        let dirs = Arc::new(Mutex::new(BTreeMap::<PathBuf, Scope>::new()));
        let (tx, rx) = mpsc::channel::<PathBuf>();
        let watched = dirs.clone();
        let watcher = notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
            let Ok(event) = event else { return };
            if event.kind.is_access() {
                return;
            }
            let dirs = watched.lock().unwrap_or_else(|e| e.into_inner());
            for path in event.paths.iter().filter(|p| is_metadata(&dirs, p)) {
                let _ = tx.send(path.clone());
            }
        })
        .map_err(|e| IdeError::internal(format!("Git metadata watcher: {e}")))?;
        std::thread::Builder::new()
            .name("openidea-git-metadata".into())
            .spawn(move || {
                while let Ok(first) = rx.recv() {
                    let deadline = Instant::now() + MAX_WAIT;
                    let mut paths = BTreeSet::from([first]);
                    while Instant::now() < deadline
                        && let Ok(path) = rx.recv_timeout(QUIET)
                    {
                        paths.insert(path);
                    }
                    changed(paths.into_iter().collect());
                }
            })
            .map_err(|e| IdeError::internal(format!("Git metadata watcher: {e}")))?;
        Ok(Self { watcher: Mutex::new(watcher), dirs })
    }

    /// Watches the metadata of `repos` that the project watcher of `covered` doesn't report:
    /// git directories outside it, and submodule git directories (`.git/modules/…`) inside it.
    pub fn set_repos(&self, repos: &[Arc<Repo>], covered: &Path) {
        // Held from before the mailmaps are read: a call that read them earlier can't replace
        // the watches of one that read them later.
        let mut watcher = self.watcher.lock().unwrap_or_else(|e| e.into_inner());
        let covered = dunce::canonicalize(covered).unwrap_or_else(|_| covered.to_path_buf());
        let mut wanted = BTreeMap::new();
        let mut git_dirs = BTreeSet::new();
        for repo in repos {
            let Ok([git_dir, common_dir]) = repo.metadata_dirs() else { continue };
            for (dir, scope) in
                [(git_dir, metadata()), (common_dir.clone(), metadata()), (common_dir.join("refs"), Scope::Refs)]
            {
                let Ok(dir) = dunce::canonicalize(&dir) else { continue };
                if scope != Scope::Refs {
                    git_dirs.insert(dir.clone());
                }
                if !watched_by_project(&covered, &dir) {
                    wanted.insert(dir, scope);
                }
            }
        }
        for repo in repos {
            for file in repo.mailmap_files() {
                // The project watcher ignores e.g. .git/info/mailmap. Leave refs to the
                // recursive watch, which a non-recursive one below it would replace on Linux.
                if let Some(dir) = file.ancestors().find(|dir| git_dirs.contains(*dir)) {
                    if file.starts_with(dir.join("refs")) {
                        continue;
                    }
                } else if watched_by_project(&covered, &file) {
                    continue;
                }
                // FSEvents resolves a watched symlink to its target. Watch the link's
                // directory for replacements and the target itself for content edits.
                if cfg!(target_os = "macos") && !file.is_symlink() {
                    wanted.entry(file).or_insert(Scope::File);
                } else if let (Some(dir), Some(name)) = (file.parent(), file.file_name())
                    && let Scope::Files(names) =
                        wanted.entry(dir.to_path_buf()).or_insert(Scope::Files(BTreeSet::new()))
                {
                    names.insert(name.to_os_string());
                }
            }
        }
        // Not held while notify (un)watches: on macOS that waits for the event thread, whose
        // callback locks `dirs`.
        // Published before the new watches start, so what they report at once counts.
        let dirs = std::mem::replace(&mut *self.dirs.lock().unwrap_or_else(|e| e.into_inner()), wanted.clone());
        for dir in dirs.keys().filter(|d| !wanted.contains_key(*d)) {
            let _ = watcher.unwatch(dir);
        }
        let failed: Vec<_> = wanted
            .iter()
            .filter(|(dir, scope)| {
                // A folder watched for a mailmap may since have become a repository's `refs`.
                match dirs.get(*dir) {
                    Some(old) if (*old == Scope::Refs) == (**scope == Scope::Refs) => return false,
                    Some(_) => {
                        let _ = watcher.unwatch(dir);
                    }
                    None => {}
                }
                let mode = if **scope == Scope::Refs { RecursiveMode::Recursive } else { RecursiveMode::NonRecursive };
                watcher
                    .watch(dir, mode)
                    .map_err(|e| tracing::debug!("Git metadata watcher {}: {e}", dir.display()))
                    .is_err()
            })
            .map(|(dir, _)| dir.clone())
            .collect();
        if !failed.is_empty() {
            let mut dirs = self.dirs.lock().unwrap_or_else(|e| e.into_inner());
            for dir in &failed {
                dirs.remove(dir);
            }
        }
    }

    /// Stops watching the main repositories of `removed`, linked worktrees Git removed, that no
    /// repository in `kept` belongs to. Reads nothing but their paths, so a kept repository that
    /// is away keeps its watches.
    pub fn forget_repos(&self, removed: &[Arc<Repo>], kept: &[Arc<Repo>]) {
        let watcher = self.watcher.lock().unwrap_or_else(|e| e.into_inner());
        // A removed worktree's git directory is `<common>/worktrees/<id>`.
        let commons: Vec<PathBuf> = removed
            .iter()
            .filter_map(|r| r.git_dir.parent()?.parent().map(Path::to_path_buf))
            .filter(|common| !kept.iter().any(|k| k.git_dir.starts_with(common)))
            .map(|common| dunce::canonicalize(&common).unwrap_or(common))
            .collect();
        if commons.is_empty() {
            return;
        }
        let gone: Vec<PathBuf> = {
            let mut dirs = self.dirs.lock().unwrap_or_else(|e| e.into_inner());
            let gone: Vec<PathBuf> =
                dirs.keys().filter(|d| commons.iter().any(|c| d.starts_with(c))).cloned().collect();
            for dir in &gone {
                dirs.remove(dir);
            }
            gone
        };
        // Not holding `dirs` while notify unwatches, as in `set_repos`.
        let mut watcher = watcher;
        for dir in &gone {
            let _ = watcher.unwatch(dir);
        }
    }

    pub fn watched_dirs(&self) -> Vec<PathBuf> {
        self.dirs.lock().unwrap_or_else(|e| e.into_inner()).keys().cloned().collect()
    }
}

fn watched_by_project(root: &Path, dir: &Path) -> bool {
    dir.strip_prefix(root)
        .is_ok_and(|rel| !rel.components().skip_while(|c| c.as_os_str() != ".git").any(|c| c.as_os_str() == "modules"))
}

fn is_metadata(dirs: &BTreeMap<PathBuf, Scope>, path: &Path) -> bool {
    dirs.iter().any(|(dir, scope)| match (path.strip_prefix(dir), scope) {
        (Ok(rest), Scope::Refs) => {
            !rest.as_os_str().is_empty() && !path.file_name().is_some_and(|n| n.to_string_lossy().ends_with(".lock"))
        }
        (Ok(rest), Scope::Files(names)) => names.contains(rest.as_os_str()),
        (Ok(rest), Scope::File) => rest.as_os_str().is_empty(),
        (Err(_), _) => false,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn git(dir: &Path, args: &[&str]) {
        let out = std::process::Command::new("git")
            .current_dir(dir)
            .args(["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false"])
            .args(args)
            .output()
            .unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    }

    fn wait_for(seen: &Mutex<Vec<PathBuf>>, pred: impl Fn(&[PathBuf]) -> bool) -> bool {
        let deadline = Instant::now() + Duration::from_secs(10);
        while Instant::now() < deadline {
            if pred(&seen.lock().unwrap()) {
                return true;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        false
    }

    #[test]
    fn metadata_files_count_and_locks_and_objects_do_not() {
        let dirs = BTreeMap::from([
            (PathBuf::from("/r/.git"), metadata()),
            (PathBuf::from("/r/.git/refs"), Scope::Refs),
            (PathBuf::from("/home"), Scope::Files(BTreeSet::from([".mailmap".into(), "authors.lock".into()]))),
            (PathBuf::from("/elsewhere/authors.map"), Scope::File),
            (PathBuf::from("/maps/authors.lock"), Scope::File),
        ]);
        for (path, expected) in [
            ("/r/.git/HEAD", true),
            ("/r/.git/index", true),
            ("/r/.git/packed-refs", true),
            ("/r/.git/refs/heads/main", true),
            ("/r/.git/refs/heads/feature/x", true),
            ("/r/.git/index.lock", false),
            ("/r/.git/refs/heads/main.lock", false),
            ("/r/.git/objects/aa/bb", false),
            ("/r/.git/logs/HEAD", false),
            ("/r/.git/COMMIT_EDITMSG", false),
            ("/r/src/HEAD", false),
            ("/home/.mailmap", true),
            ("/home/.mailmap.lock", false),
            ("/home/HEAD", false),
            ("/home/sub/.mailmap", false),
            ("/elsewhere/authors.map", true),
            ("/elsewhere/authors.map/x", false),
            ("/elsewhere/other.map", false),
            // A mailmap named like a lock file is still the configured one.
            ("/home/authors.lock", true),
            ("/maps/authors.lock", true),
        ] {
            assert_eq!(is_metadata(&dirs, Path::new(path)), expected, "{path}");
        }
    }

    /// The project folder is a subfolder of its repository, or a linked worktree: a commit made
    /// in a terminal writes only outside it, and still surfaces.
    #[test]
    fn external_commits_surface_for_projects_outside_their_git_dir() {
        let tmp = tempfile::tempdir().unwrap();
        let base = dunce::canonicalize(tmp.path()).unwrap();
        let main = base.join("main");
        std::fs::create_dir_all(main.join("sub")).unwrap();
        git(&main, &["init", "-q", "-b", "main"]);
        git(&main, &["commit", "-q", "--allow-empty", "-m", "init"]);
        git(&main, &["worktree", "add", "-q", "-b", "topic", base.join("wt").to_str().unwrap()]);
        for project in [main.join("sub"), base.join("wt")] {
            let repo = Arc::new(Repo::discover(&project).unwrap().unwrap());
            let seen = Arc::new(Mutex::new(Vec::new()));
            let watch = {
                let seen = seen.clone();
                MetadataWatch::new(move |paths| seen.lock().unwrap().extend(paths)).unwrap()
            };
            watch.set_repos(std::slice::from_ref(&repo), &project);
            assert!(!watch.watched_dirs().is_empty(), "{}", project.display());
            std::thread::sleep(Duration::from_millis(300));
            std::fs::write(project.join("a.txt"), project.to_string_lossy().as_bytes()).unwrap();
            git(&project, &["add", "a.txt"]);
            git(&project, &["commit", "-q", "-m", "change"]);
            assert!(
                wait_for(&seen, |p| p.iter().any(|p| p.starts_with(repo.metadata_dirs().unwrap()[1].join("refs")))),
                "{}: {:?}",
                project.display(),
                seen.lock().unwrap()
            );
            assert!(
                wait_for(&seen, |p| p.iter().any(|p| p.ends_with("index"))),
                "{}: {:?}",
                project.display(),
                seen.lock().unwrap()
            );
        }
    }

    /// A folder watched for a mailmap that later turns out to be a repository's `refs` is
    /// watched again, recursively.
    #[test]
    fn a_mailmap_folder_that_becomes_refs_still_reports_branch_updates() {
        let tmp = tempfile::tempdir().unwrap();
        let base = dunce::canonicalize(tmp.path()).unwrap();
        let (a, b) = (base.join("a"), base.join("b"));
        for dir in [&a, &b] {
            std::fs::create_dir(dir).unwrap();
            git(dir, &["init", "-q", "-b", "main"]);
            git(dir, &["commit", "-q", "--allow-empty", "-m", "init"]);
        }
        git(&b, &["branch", "team/topic"]);
        git(&a, &["config", "mailmap.file", b.join(".git/refs/authors.map").to_str().unwrap()]);
        let a = Arc::new(Repo::discover(&a).unwrap().unwrap());
        a.set_execution_allowed(true);
        let b_repo = Arc::new(Repo::discover(&b).unwrap().unwrap());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let watch = {
            let seen = seen.clone();
            MetadataWatch::new(move |paths| seen.lock().unwrap().extend(paths)).unwrap()
        };
        let covered = base.join("elsewhere");
        watch.set_repos(std::slice::from_ref(&a), &covered);
        watch.set_repos(&[a.clone(), b_repo], &covered);
        std::thread::sleep(Duration::from_millis(300));
        git(&b, &["commit", "-q", "--allow-empty", "-m", "on main"]);
        git(&b, &["branch", "-f", "team/topic", "HEAD"]);
        let topic = b.join(".git/refs/heads/team/topic");
        assert!(wait_for(&seen, |p| p.contains(&topic)), "{:?}", seen.lock().unwrap());
    }

    #[test]
    fn the_project_watcher_reports_its_git_dirs_but_not_submodule_ones() {
        let root = Path::new("/p");
        for (dir, expected) in [
            ("/p/.git", true),
            ("/p/.git/refs", true),
            ("/p/.git/worktrees/wt", true),
            ("/p/nested/.git", true),
            ("/p/.git/modules/lib", false),
            ("/p/.git/modules/lib/refs", false),
            ("/p/.git/modules/a/modules/b", false),
            ("/elsewhere/.git", false),
        ] {
            assert_eq!(watched_by_project(root, Path::new(dir)), expected, "{dir}");
        }
    }

    #[test]
    fn metadata_below_the_covered_folder_is_left_to_the_project_watcher() {
        let tmp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(tmp.path()).unwrap();
        git(&root, &["init", "-q"]);
        let repo = Arc::new(Repo::discover(&root).unwrap().unwrap());
        let watch = MetadataWatch::new(|_| {}).unwrap();
        watch.set_repos(std::slice::from_ref(&repo), &root);
        assert!(watch.watched_dirs().is_empty());
        watch.set_repos(std::slice::from_ref(&repo), &root.join("elsewhere"));
        // The git directory, `refs` and, but on macOS, the worktree root for its `.mailmap`. macOS
        // watches the file itself, which doesn't exist here.
        let mailmap = usize::from(!cfg!(target_os = "macos"));
        assert_eq!(watch.watched_dirs().len(), 2 + mailmap, "{:?}", watch.watched_dirs());
        watch.set_repos(&[], &root);
        assert!(watch.watched_dirs().is_empty());
    }
}
