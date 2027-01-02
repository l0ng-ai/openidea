//! A Subversion working copy on disk and the reads every feature shares:
//! status entries, repository paths, file content at a revision.

use crate::cli::{LOCAL, REMOTE, Svn, SvnContext, args, is_absent, not_committed, pegged, target};
use crate::ops::escape_path;
use crate::xml::{self, StatusEntry};
use ide_core::error::ErrorKind;
use ide_core::{CancellationToken, IdeError, IdeResult};
use ide_vcs::TextEncoding;
use parking_lot::RwLock;
use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// svn commands that write to the working copy (and take its lock while they run).
const WRITERS: &[&str] = &[
    "update",
    "switch",
    "merge",
    "commit",
    "revert",
    "add",
    "delete",
    "move",
    "resolve",
    "changelist",
    "propset",
    "propdel",
    "patch",
    "lock",
    "unlock",
    "relocate",
    "upgrade",
    "cleanup",
];

/// Paths given to one command; more are sent in batches to stay below argument limits.
pub(crate) const BATCH: usize = 200;

/// Where a working copy points in its repository (`svn info`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Repository {
    /// URL of the working-copy root: `https://host/svn/project/trunk`.
    pub url: String,
    /// URL of the repository root: `https://host/svn/project`.
    pub root_url: String,
    pub uuid: String,
    /// The working-copy root inside the repository: `/trunk`.
    pub path: String,
    /// The revision of the working-copy root.
    pub revision: Option<u64>,
    /// The working-copy root's depth (`infinity`, `immediates`, `files`, `empty`).
    pub depth: String,
    /// The oldest svn release that reads the working copy (`1.8`), when svn tells it.
    pub format: Option<String>,
}

/// Where a repository path sits in the standard `trunk` / `branches` / `tags` layout.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Layout {
    /// The project folder holding `trunk`, `branches` and `tags`: `/project`, or empty at the repository root.
    pub base: String,
    /// `trunk`, `branches/x` or `tags/x`.
    pub line: String,
    /// The rest of the path below that line (a working copy of a subfolder): `/src`, or empty.
    pub rest: String,
}

impl Layout {
    /// The layout of `path`, by its first `trunk`, `branches/<x>` or `tags/<x>`.
    pub fn of(path: &str) -> Option<Layout> {
        let parts: Vec<&str> = path.split('/').filter(|p| !p.is_empty()).collect();
        let join = |parts: &[&str]| parts.iter().map(|p| format!("/{p}")).collect::<String>();
        for (i, part) in parts.iter().enumerate() {
            let width = match *part {
                "trunk" => 1,
                "branches" | "tags" if i + 1 < parts.len() => 2,
                _ => continue,
            };
            return Some(Layout {
                base: join(&parts[..i]),
                line: parts[i..i + width].join("/"),
                rest: join(&parts[i + width..]),
            });
        }
        None
    }
}

/// A revision as svn takes it, from the IDE's revision strings.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Rev {
    /// The working file on disk (`WT`).
    Working,
    /// The pristine copy the working file is compared with (`None`, `HEAD`, `:0`, `BASE`).
    Base,
    /// Anything else svn understands: `5`, `{2026-01-01}`, `PREV`.
    Other(String),
}

impl Rev {
    /// `None`, `HEAD` and `:0` are what the Git-shaped callers pass for "the
    /// committed version": the base here (svn's own `HEAD` is the newest
    /// revision on the server). `5^` is the revision before 5, `r5` is 5.
    pub fn parse(rev: Option<&str>) -> Self {
        let rev = rev.map(str::trim).unwrap_or_default();
        match rev {
            "" | "HEAD" | ":0" | "BASE" => Rev::Base,
            "WT" => Rev::Working,
            _ => {
                if let Some(n) = rev.strip_suffix('^').and_then(|n| n.trim_start_matches('r').parse::<u64>().ok()) {
                    return Rev::Other(n.saturating_sub(1).to_string());
                }
                match rev.strip_prefix('r').filter(|n| n.parse::<u64>().is_ok()) {
                    Some(n) => Rev::Other(n.to_owned()),
                    None => Rev::Other(rev.to_owned()),
                }
            }
        }
    }

    pub fn arg(&self) -> &str {
        match self {
            Rev::Working => "WORKING",
            Rev::Base => "BASE",
            Rev::Other(rev) => rev,
        }
    }
}

/// `.svn/wc.db`'s time when it is at least a second old: a write after this then changes it,
/// also where file times have whole seconds (HFS+, FAT). A younger one is not relied on.
fn settled(db: Option<std::time::SystemTime>) -> Option<std::time::SystemTime> {
    let db = db?;
    let age = std::time::SystemTime::now().duration_since(db).ok()?;
    (age >= std::time::Duration::from_secs(1)).then_some(db)
}

/// When a status was read, `.svn/wc.db`'s time then, and the status.
type LastStatus = (std::time::Instant, Option<std::time::SystemTime>, Vec<StatusEntry>);

/// A working copy. Every command runs in its root, so `~/.subversion` (or the
/// configured directory) and cached logins apply as they do in a terminal.
#[derive(Debug)]
pub struct WorkingCopy {
    /// The folder this was found for: status, commit and update cover it, not the
    /// whole checkout when it is a folder inside one.
    root: PathBuf,
    /// The checkout's own root (the folder holding `.svn`), for what svn does only there.
    wc_root: PathBuf,
    pub(crate) svn: Svn,
    repository: RwLock<Repository>,
    /// `.svn/wc.db`'s time when [`repository`](Self::repository) was read: a switch or
    /// relocate (here or in a terminal) writes it.
    repository_db: parking_lot::Mutex<Option<std::time::SystemTime>>,
    /// The lines of development last listed from the server, with when and from which URL
    /// ([`lines`](Self::lines)): the branch popup and the Log's branches pane ask often.
    pub(crate) lines_cache: parking_lot::Mutex<Option<(std::time::Instant, String, Vec<ide_vcs::Branch>)>>,
    /// The last `svn status` of the whole working copy and the time `.svn/wc.db` had then:
    /// the Changes view asks for the status and then for the changelists ([`recent_entries`](Self::recent_entries)).
    last_status: parking_lot::Mutex<Option<LastStatus>>,
    /// The switched folders and files, with `.svn/wc.db`'s time then: only an svn that writes the
    /// database switches one ([`switched_paths`](Self::switched_paths)).
    switched: parking_lot::Mutex<Option<(Option<std::time::SystemTime>, Vec<PathBuf>)>>,
}

impl WorkingCopy {
    /// The working copy of `path`: `path` itself when it is a versioned folder
    /// inside a checkout (the nearest folder above it holding `.svn`), else the
    /// nearest versioned folder above it. Opening `checkout/sub/project` gives
    /// a working copy of that folder: its status, commits and updates stay
    /// inside it. `Ok(None)` when there is no checkout; an error when there is
    /// one but `svn` is missing, too old, or cannot read its format.
    /// Its commands run with `ctx`, the project's settings and prompt handler.
    /// Runs `svn info` and nothing that changes the working copy.
    pub fn discover(path: &Path, ctx: Arc<SvnContext>) -> IdeResult<Option<Self>> {
        let start = if path.is_file() { path.parent().unwrap_or(path) } else { path };
        let start = ide_core::canonicalize(start).unwrap_or_else(|_| start.to_path_buf());
        let Some(top) = start.ancestors().find(|d| d.join(".svn").is_dir()) else { return Ok(None) };
        let svn = Svn::new(ctx, top)?;
        // An unversioned folder inside the checkout belongs to the versioned one above it.
        for root in start.ancestors().take_while(|d| d.starts_with(top)) {
            let info = match svn.run(&[args(["info", "--xml"]), vec![target(root)]].concat(), LOCAL, None) {
                Ok(out) => xml::info(&out)?,
                Err(e) if is_absent(&e) => continue,
                Err(e) => return Err(e),
            };
            let Some(info) = info.into_iter().next() else { continue };
            let wc_root = info.wc_root.as_deref().map(PathBuf::from).unwrap_or_else(|| top.to_path_buf());
            let wc_root = ide_core::canonicalize(&wc_root).unwrap_or(wc_root);
            let svn = Svn { cwd: root.to_path_buf(), ..svn };
            return Ok(Some(Self {
                root: root.to_path_buf(),
                wc_root,
                svn,
                repository: RwLock::new(repository(&info)),
                repository_db: Default::default(),
                lines_cache: Default::default(),
                last_status: Default::default(),
                switched: Default::default(),
            }));
        }
        Ok(None)
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// The root of the checkout this is in: [`root`](Self::root), or a folder above it.
    pub fn wc_root(&self) -> &Path {
        &self.wc_root
    }

    /// The settings and prompt handler its commands run with.
    pub fn context(&self) -> &Arc<SvnContext> {
        &self.svn.ctx
    }

    /// [`repository`](Self::repository) read again from the working copy (`svn info`, no
    /// server): a switch or relocate made outside the IDE shows. Falls back to the last known.
    pub fn current_repository(&self) -> Repository {
        let db = self.db_time();
        if db.is_none() || *self.repository_db.lock() != db {
            let _ = self.refresh();
        }
        self.repository()
    }

    pub fn repository(&self) -> Repository {
        self.repository.read().clone()
    }

    /// Reads the repository location again, after a switch, relocate or update.
    pub fn refresh(&self) -> IdeResult<()> {
        let db = settled(self.db_time());
        let out = self.run(&[args(["info", "--xml"]), vec![target(&self.root)]].concat())?;
        if let Some(info) = xml::info(&out)?.first() {
            *self.repository.write() = repository(info);
            *self.repository_db.lock() = db;
        }
        Ok(())
    }

    pub(crate) fn run(&self, args: &[OsString]) -> IdeResult<Vec<u8>> {
        self.writing(args, || self.unlocked_after(args, self.svn.run(args, LOCAL, None)))
    }

    /// A command that may contact the server.
    pub(crate) fn remote(&self, args: &[OsString], cancel: Option<&CancellationToken>) -> IdeResult<Vec<u8>> {
        self.writing(args, || self.unlocked_after(args, self.svn.run(args, REMOTE, cancel)))
    }

    /// Runs `f` for `argv`; a command that writes to the working copy runs
    /// [`exclusively`](Self::exclusively).
    fn writing(&self, argv: &[OsString], f: impl FnOnce() -> IdeResult<Vec<u8>>) -> IdeResult<Vec<u8>> {
        if argv.first().and_then(|a| a.to_str()).is_some_and(|a| WRITERS.contains(&a)) {
            self.exclusively(f)
        } else {
            f()
        }
    }

    /// Runs `f` as the IDE's only writer to this working copy: its svn commands and the file
    /// operations between them (an operation that parks files, reverts and puts them back). A
    /// write while another runs is refused at once, as svn would refuse it (E155004), without
    /// running svn: it never waits for an update held up by the server, and the Cleanup after a
    /// stopped writer ([`unlocked_after`](Self::unlocked_after)) runs while no other IDE
    /// command holds the lock. (A svn started outside the IDE at that moment is not known of.)
    /// Within `f` this thread's own writes go through.
    pub(crate) fn exclusively<T>(&self, f: impl FnOnce() -> IdeResult<T>) -> IdeResult<T> {
        thread_local! {
            static HELD: std::cell::RefCell<Vec<PathBuf>> = const { std::cell::RefCell::new(Vec::new()) };
        }
        if HELD.with(|h| h.borrow().contains(&self.wc_root)) {
            return f();
        }
        static LOCKS: parking_lot::Mutex<Vec<(PathBuf, Arc<parking_lot::Mutex<()>>)>> =
            parking_lot::Mutex::new(Vec::new());
        let lock = {
            let mut locks = LOCKS.lock();
            match locks.iter().find(|(root, _)| *root == self.wc_root) {
                Some((_, lock)) => lock.clone(),
                None => {
                    let lock = Arc::new(parking_lot::Mutex::new(()));
                    locks.push((self.wc_root.clone(), lock.clone()));
                    lock
                }
            }
        };
        let Some(_held) = lock.try_lock() else {
            return Err(IdeError::new(
                ErrorKind::Unavailable,
                "the working copy is locked: another svn command is using it (try again when it is done)",
            )
            .with_tool("svn"));
        };
        struct Release<'a>(&'a Path);
        impl Drop for Release<'_> {
            fn drop(&mut self) {
                HELD.with(|h| h.borrow_mut().retain(|r| r != self.0));
            }
        }
        HELD.with(|h| h.borrow_mut().push(self.wc_root.clone()));
        let _release = Release(&self.wc_root);
        f()
    }

    /// Streams output lines from a remote command under the per-checkout write lock with lock cleanup on kill.
    pub(crate) fn remote_streaming(
        &self,
        args: &[OsString],
        cancel: Option<&CancellationToken>,
        on_line: &dyn Fn(String),
    ) -> IdeResult<Vec<u8>> {
        self.writing(args, || self.unlocked_after(args, self.svn.run_streaming(args, REMOTE, cancel, Some(on_line))))
    }

    /// A command that writes to the working copy, stopped mid-way (cancelled, timed out),
    /// leaves its lock behind: svn notices no signal while it waits on the server, and is
    /// killed. It held the lock, so Cleanup takes it back. Commands that only read take no
    /// lock, and must not clean up: that would take the lock of an update still running.
    fn unlocked_after(&self, argv: &[OsString], result: IdeResult<Vec<u8>>) -> IdeResult<Vec<u8>> {
        // Only a killed svn leaves its lock (one that stopped by itself released it, and the
        // lock may now be another svn's): Cleanup would take that other command's lock.
        let killed = crate::cli::take_killed();
        if let Err(e) = &result
            && killed
            && matches!(e.kind, ErrorKind::Cancelled | ErrorKind::TimedOut)
            && argv.first().and_then(|a| a.to_str()).is_some_and(|a| a != "cleanup" && WRITERS.contains(&a))
        {
            let _ = self.svn.run(&[args(["cleanup"]), vec![target(self.wc_root())]].concat(), LOCAL, None);
        }
        result
    }

    /// `command flags… paths…`, once per batch of paths.
    pub(crate) fn each_batch(&self, head: &[&str], paths: &[PathBuf]) -> IdeResult<Vec<Vec<u8>>> {
        paths
            .chunks(BATCH)
            .map(|chunk| self.run(&[args(head), chunk.iter().map(|p| target(p)).collect()].concat()))
            .collect()
    }

    pub fn rel(&self, path: &Path) -> String {
        path.strip_prefix(&self.root).unwrap_or(path).to_string_lossy().replace('\\', "/")
    }

    pub(crate) fn abs(&self, rel: &str) -> PathBuf {
        let path = Path::new(rel);
        if path.is_absolute() { path.to_path_buf() } else { self.root.join(path) }
    }

    /// `paths` in the working copy, written as svn's own (`\` between folders on Windows, where
    /// the IDE may send `/`): status entries are looked up by their text.
    pub(crate) fn inside(&self, paths: &[PathBuf]) -> Vec<PathBuf> {
        paths.iter().filter(|p| p.starts_with(&self.root)).map(|p| normalize(p)).collect()
    }

    /// `svn status` of `paths` (absolute; empty = the whole working copy), with
    /// every path made absolute. Externals are left out: they are working copies of their own.
    pub fn entries(&self, paths: &[PathBuf]) -> IdeResult<Vec<StatusEntry>> {
        self.entries_at(paths, &[])
    }

    pub(crate) fn entries_at(&self, paths: &[PathBuf], flags: &[&str]) -> IdeResult<Vec<StatusEntry>> {
        let db = settled(self.db_time());
        let head = [&["status", "--xml", "--ignore-externals"], flags].concat();
        let outputs = if paths.is_empty() {
            self.each_batch(&head, std::slice::from_ref(&self.root))?
        } else {
            self.each_batch(&head, paths)?
        };
        let mut entries = Vec::new();
        for out in outputs {
            entries.extend(xml::status(&out)?);
        }
        let abs = |p: &str| normalize(&self.abs(p)).to_string_lossy().into_owned();
        for entry in &mut entries {
            entry.path = abs(&entry.path);
            entry.moved_from = entry.moved_from.as_deref().map(abs);
            entry.moved_to = entry.moved_to.as_deref().map(abs);
        }
        entries.retain(|e| e.item != "external");
        entries.sort_by(|a, b| a.path.cmp(&b.path));
        entries.dedup_by(|a, b| a.path == b.path);
        if paths.is_empty() && flags.is_empty() {
            *self.last_status.lock() = Some((std::time::Instant::now(), db, entries.clone()));
            // The Changes view's status lists the switched ones too: Working Copies needs no scan.
            // Keyed by the database's time after the status, which may have written it (svn
            // records the timestamps of files it found unchanged); only a switch changes these.
            *self.switched.lock() =
                Some((self.db_time(), entries.iter().filter(|e| e.switched).map(|e| PathBuf::from(&e.path)).collect()));
        }
        Ok(entries)
    }

    /// The whole working copy's status read in the last two seconds, when no svn (the IDE's
    /// or another) has written the working copy's database since; else read now. Edits to
    /// files leave the database alone: this is for what only the database holds (changelists).
    pub(crate) fn recent_entries(&self) -> IdeResult<Vec<StatusEntry>> {
        if let Some((at, db, entries)) = self.last_status.lock().take()
            && at.elapsed() < std::time::Duration::from_secs(2)
            && db.is_some()
            && db == self.db_time()
        {
            return Ok(entries);
        }
        self.entries(&[])
    }

    /// The switched folders and files of the working copy (Working Copies Information): from the
    /// last whole status (the Changes view's) while `.svn/wc.db` is unchanged since, else from
    /// `svn status -q` (no unversioned files, no externals), which `cancel` stops.
    pub(crate) fn switched_paths(&self, cancel: &CancellationToken) -> IdeResult<Vec<PathBuf>> {
        let now = self.db_time();
        if let Some((at, paths)) = self.switched.lock().as_ref()
            && now.is_some()
            && *at == now
        {
            return Ok(paths.clone());
        }
        let argv = [args(["status", "--xml", "-q", "--ignore-externals", "--"]), vec![target(&self.root)]].concat();
        let out = self.svn.run(&argv, LOCAL, Some(cancel))?;
        let paths: Vec<PathBuf> =
            xml::status(&out)?.into_iter().filter(|e| e.switched).map(|e| normalize(&self.abs(&e.path))).collect();
        *self.switched.lock() = Some((self.db_time(), paths.clone()));
        Ok(paths)
    }

    fn db_time(&self) -> Option<std::time::SystemTime> {
        std::fs::metadata(self.wc_root.join(".svn").join("wc.db")).and_then(|m| m.modified()).ok()
    }

    /// The externals in the working copy (`svn status` lists them without looking into them),
    /// wherever they are: working copies of their own.
    pub fn externals(&self) -> IdeResult<Vec<PathBuf>> {
        let out =
            self.run(&[args(["status", "--xml", "-q", "--ignore-externals"]), vec![target(&self.root)]].concat())?;
        Ok(xml::status(&out)?
            .into_iter()
            .filter(|e| e.item == "external")
            .map(|e| normalize(&self.abs(&e.path)))
            .collect())
    }

    /// [`entries`](Self::entries) of `paths` inside the working copy; none for none.
    pub(crate) fn entries_of(&self, paths: &[PathBuf]) -> IdeResult<Vec<StatusEntry>> {
        let inside = self.inside(paths);
        if inside.is_empty() { Ok(Vec::new()) } else { self.entries(&inside) }
    }

    /// The entries the rows `paths` stand for in an operation on them (stage,
    /// unstage, discard). A file is itself. A folder that is unversioned, added,
    /// deleted or missing is everything in it, and so is a folder with no change
    /// of its own (the caller means what is below it). A versioned folder whose
    /// change is its own (a property, a conflict) is only that: reverting such a
    /// row must not revert, and delete, everything below it.
    pub(crate) fn entries_selected(&self, paths: &[PathBuf]) -> IdeResult<Vec<StatusEntry>> {
        let inside = self.inside(paths);
        if inside.is_empty() {
            return Ok(Vec::new());
        }
        let mut link_cache = self.link_cache();
        self.refuse_through_links(&inside, &mut link_cache)?;
        // svn follows a link it is asked about, so a link is read from its folder's listing.
        let (links, plain): (Vec<PathBuf>, Vec<PathBuf>) =
            inside.iter().cloned().partition(|p| *p != self.root && p.is_symlink());
        let mut own = if plain.is_empty() { Vec::new() } else { self.entries_at(&plain, &["--depth", "empty"])? };
        let mut versioned = HashMap::new();
        let mut folders: Vec<PathBuf> = Vec::new();
        for link in &links {
            if self.unversioned_top(link, &mut versioned)?.is_none()
                && let Some(folder) = link.parent()
            {
                folders.push(folder.to_path_buf());
            }
        }
        folders.sort();
        folders.dedup();
        if !folders.is_empty() {
            let listed = self.entries_at(&folders, &["--depth", "immediates"])?;
            own.extend(listed.into_iter().filter(|e| links.iter().any(|l| l.as_path() == Path::new(&e.path))));
        }
        // A file in an unversioned folder is not in `svn status` (its folder is): it is unversioned too.
        let listed: HashMap<&Path, &str> = own.iter().map(|e| (Path::new(&e.path), e.item.as_str())).collect();
        let mut added = HashSet::new();
        for path in &inside {
            if !listed.contains_key(path.as_path())
                && path.symlink_metadata().is_ok()
                && self.unversioned_top(path, &mut versioned)?.is_some()
            {
                added.insert(path.as_path());
            }
        }
        let whole: Vec<PathBuf> = plain
            .iter()
            .filter(|path| match listed.get(path.as_path()) {
                Some(item) => matches!(*item, "unversioned" | "added" | "deleted" | "missing" | "replaced"),
                None => added.contains(path.as_path()) || path.is_dir(),
            })
            .cloned()
            .collect();
        own.extend(added.iter().map(|path| StatusEntry::unversioned(path.to_string_lossy().into_owned())));
        let mut entries = own;
        if !whole.is_empty() {
            entries.extend(self.entries(&whole)?);
            entries.sort_by(|a, b| a.path.cmp(&b.path));
            entries.dedup_by(|a, b| a.path == b.path);
        }
        // svn reads a versioned folder's files through a link that took its place.
        entries.retain(|e| link_cache.link_above(Path::new(&e.path)).is_none());
        Ok(entries)
    }

    pub(crate) fn link_cache(&self) -> LinkCache<'_> {
        LinkCache::new(&self.root)
    }

    /// The outermost folder between the root and `path` that is a link (a junction on Windows).
    /// What is at `path` then is not in the working copy: it is left alone.
    pub(crate) fn link_above<'a>(&self, path: &'a Path) -> Option<&'a Path> {
        link_above(&self.root, path)
    }

    /// Refuses paths reached through a link: writing or removing them would change what the
    /// link points to.
    pub(crate) fn refuse_through_links(&self, paths: &[PathBuf], link_cache: &mut LinkCache<'_>) -> IdeResult<()> {
        match paths.iter().find_map(|p| Some((p, link_cache.link_above(p)?))) {
            Some((path, link)) => Err(IdeError::invalid(format!(
                "{} is behind the link {}; roll back or delete the link instead",
                self.rel(path),
                self.rel(link)
            ))),
            None => Ok(()),
        }
    }

    /// The outermost folder above `path`, inside the working copy, that is not under version
    /// control: the folder `svn status` names in its place. The parent is asked first, since
    /// under version control it has only versioned folders above it, and `versioned` keeps the
    /// answers, so a folder is asked about once however many files of it are looked up.
    pub(crate) fn unversioned_top(
        &self,
        path: &Path,
        versioned: &mut HashMap<PathBuf, bool>,
    ) -> IdeResult<Option<PathBuf>> {
        let mut top = None;
        let above = path.ancestors().skip(1).take_while(|d| d.starts_with(&self.root) && *d != self.root);
        for dir in above {
            let known = match versioned.get(dir) {
                Some(known) => *known,
                None => {
                    let known = match self.run(&[args(["info", "--xml"]), vec![target(dir)]].concat()) {
                        Ok(_) => true,
                        Err(e) if is_absent(&e) => false,
                        Err(e) => return Err(e),
                    };
                    versioned.insert(dir.to_path_buf(), known);
                    known
                }
            };
            if known {
                break;
            }
            top = Some(dir.to_path_buf());
        }
        Ok(top)
    }

    /// Whether svn ignores `path` (`svn:ignore`, `global-ignores`), itself or through a
    /// folder above it.
    pub(crate) fn is_ignored(&self, path: &Path) -> IdeResult<bool> {
        let chain: Vec<PathBuf> = path
            .ancestors()
            .take_while(|p| p.starts_with(&self.root) && *p != self.root)
            .map(Path::to_path_buf)
            .collect();
        if chain.is_empty() {
            return Ok(false);
        }
        Ok(self.entries_at(&chain, &["--depth", "empty", "--no-ignore"])?.iter().any(|e| e.item == "ignored"))
    }

    /// The bytes of `path` at `rev`; `None` when absent there (not versioned,
    /// added and not committed yet, not in that revision).
    pub fn file_bytes_at(&self, path: &Path, rev: Option<&str>) -> IdeResult<Option<Vec<u8>>> {
        self.bytes_at(path, &Rev::parse(rev))
    }

    pub(crate) fn bytes_at(&self, path: &Path, rev: &Rev) -> IdeResult<Option<Vec<u8>>> {
        // A folder has no text for `svn cat` (W195007): its side of a diff is its properties,
        // where a folder's own change is.
        if path.is_dir() {
            return self.folder_properties(path, rev);
        }
        let result = match rev {
            Rev::Working => return Ok(std::fs::read(path).ok()),
            // The pristine copy; for a copy or a move, that of its source.
            Rev::Base => self.run(&[args(["cat", "-r", "BASE"]), vec![target(path)]].concat()),
            Rev::Other(rev) => self.pegged_at(&["cat"], path, rev, None),
        };
        match result {
            Ok(bytes) => Ok(Some(bytes)),
            Err(e) if is_absent(&e) => Ok(None),
            // A folder gone from disk: it has no text either.
            Err(e) if e.message.contains("W195007") => Ok(None),
            Err(e) => Err(e),
        }
    }

    /// A folder's properties at `rev` as text, a `name = value` line each, sorted by name.
    fn folder_properties(&self, path: &Path, rev: &Rev) -> IdeResult<Option<Vec<u8>>> {
        let head = ["proplist", "-v", "--xml"];
        let result = match rev {
            Rev::Working => self.run(&[args(head), vec![target(path)]].concat()),
            Rev::Base => self.run(&[args(head), args(["-r", "BASE"]), vec![target(path)]].concat()),
            Rev::Other(rev) => self.pegged_at(&head, path, rev, None),
        };
        match result {
            Ok(out) => Ok(Some(property_text(&out)?)),
            Err(e) if is_absent(&e) => Ok(None),
            Err(e) => Err(e),
        }
    }

    /// Reads a historical path from this repository even when it belongs to another checkout.
    pub fn repository_text_at(
        &self,
        path: &str,
        revision: &str,
        encoding: impl FnOnce(&[u8]) -> TextEncoding,
    ) -> IdeResult<Option<String>> {
        let path = path
            .strip_prefix('/')
            .filter(|p| p.is_empty() || p.split('/').all(|part| !matches!(part, "" | "." | "..")))
            .ok_or_else(|| IdeError::invalid("invalid Subversion repository path"))?;
        let revision = revision.parse::<u64>().map_err(|_| IdeError::invalid("invalid Subversion revision"))?;
        let target = self.current_repository().revision_target(&format!("/{path}"), revision);
        let info = self.remote(&[args(["info", "--xml"]), vec![target.clone()]].concat(), None);
        let Some(info) = (match info {
            Ok(out) => xml::info(&out)?.into_iter().next(),
            Err(e) if is_absent(&e) => None,
            Err(e) => return Err(e),
        }) else {
            return Ok(None);
        };
        if info.kind == "dir" {
            let out = self.remote(&[args(["proplist", "-v", "--xml"]), vec![target]].concat(), None)?;
            return Ok(Some(String::from_utf8_lossy(&property_text(&out)?).into_owned()));
        }
        let bytes = self.remote(&[args(["cat"]), vec![target]].concat(), None)?;
        Ok(Some(decode(&bytes, encoding(&bytes))))
    }

    /// `command -r rev path`, which follows the file back through renames from
    /// its base; for a revision newer than the base, the path as it is there
    /// (`path@rev`).
    /// The size of `path` at `rev` without reading it: the file on disk, its pristine copy in
    /// `.svn/pristine` (BASE), or what `svn list` says (another revision). `None` when absent.
    pub(crate) fn size_at(&self, path: &Path, rev: &Rev) -> IdeResult<Option<u64>> {
        match rev {
            Rev::Working => Ok(std::fs::metadata(path).ok().map(|m| m.len())),
            Rev::Base => {
                let out = match self.run(&[args(["info", "--xml"]), vec![target(path)]].concat()) {
                    Ok(out) => out,
                    Err(e) if is_absent(&e) => return Ok(None),
                    Err(e) => return Err(e),
                };
                let Some(info) = xml::info(&out)?.into_iter().next() else { return Ok(None) };
                let pristine = info.checksum.as_deref().map(|sum| {
                    self.wc_root.join(".svn/pristine").join(&sum[..2.min(sum.len())]).join(format!("{sum}.svn-base"))
                });
                if let Some(meta) = pristine.and_then(|p| std::fs::metadata(p).ok()) {
                    return Ok(Some(meta.len()));
                }
                // No pristine copy (svn 1.15's `--store-pristine=no`): the server's size of the
                // file's base, found through its local path (a moved file follows its history).
                let argv = [args(["list", "--xml", "-r", "BASE"]), vec![target(path)]].concat();
                match self.remote(&argv, None) {
                    Ok(out) => Ok(xml::lists(&out)?.into_iter().flat_map(|(_, e)| e).find_map(|e| e.size)),
                    Err(e) if is_absent(&e) || not_committed(&e) => Ok(None),
                    Err(e) => Err(e),
                }
            }
            Rev::Other(rev) => match self.pegged_at(&["list", "--xml"], path, rev, None) {
                Ok(out) => Ok(xml::lists(&out)?.into_iter().flat_map(|(_, e)| e).find_map(|e| e.size)),
                Err(e) if is_absent(&e) => Ok(None),
                Err(e) => Err(e),
            },
        }
    }

    pub(crate) fn pegged_at(
        &self,
        head: &[&str],
        path: &Path,
        rev: &str,
        cancel: Option<&CancellationToken>,
    ) -> IdeResult<Vec<u8>> {
        match self.remote(&[args(head), args(["-r", rev]), vec![target(path)]].concat(), cancel) {
            Err(e) if is_absent(&e) || not_committed(&e) => {
                match self.remote(&[args(head), vec![pegged(path, rev)]].concat(), cancel) {
                    // How `proplist` says the path is not there at `rev`.
                    Err(e) if e.message.contains("E145000") => Err(IdeError::not_found(e.message)),
                    result => result,
                }
            }
            result => result,
        }
    }

    pub(crate) fn text_at(&self, path: &Path, rev: &Rev, encoding: TextEncoding) -> IdeResult<Option<String>> {
        Ok(self.bytes_at(path, rev)?.map(|b| decode(&b, encoding)))
    }

    /// Fails with the first path that is not in this working copy.
    pub(crate) fn require_inside(&self, paths: &[PathBuf]) -> IdeResult<()> {
        match paths.iter().find(|p| !p.starts_with(&self.root)) {
            Some(outside) => Err(IdeError::invalid(format!(
                "{} is outside the Subversion working copy {}",
                outside.display(),
                self.root.display()
            ))),
            None => Ok(()),
        }
    }

    /// A repository path (`/trunk/src/a.txt`) as a working-copy-relative one;
    /// one outside the working copy keeps its repository path.
    pub(crate) fn rel_of_repo_path(&self, repo_path: &str) -> String {
        let base = self.repository.read().path.clone();
        if base == "/" {
            return repo_path.trim_start_matches('/').to_owned();
        }
        match repo_path.strip_prefix(&base) {
            Some("") => String::new(),
            Some(rest) if rest.starts_with('/') => rest[1..].to_owned(),
            _ => repo_path.to_owned(),
        }
    }
}

impl Repository {
    pub(crate) fn revision_target(&self, path: &str, revision: u64) -> OsString {
        format!("{}{}@{revision}", self.root_url.trim_end_matches('/'), escape_path(path)).into()
    }

    pub(crate) fn path_of_relative(&self, path: &str) -> String {
        if path.starts_with('/') {
            path.to_owned()
        } else if path.is_empty() {
            self.path.clone()
        } else {
            format!("{}/{path}", self.path.trim_end_matches('/'))
        }
    }
}

fn property_text(out: &[u8]) -> IdeResult<Vec<u8>> {
    let mut properties = xml::properties(out)?;
    properties.sort();
    let text: String = properties
        .into_iter()
        .map(|(name, value)| format!("{name} = {}\n", value.strip_suffix('\n').unwrap_or(&value)))
        .collect();
    Ok(text.into_bytes())
}

pub(crate) fn repository(info: &xml::Info) -> Repository {
    let path = info.relative_url.strip_prefix('^').unwrap_or(&info.relative_url);
    Repository {
        url: info.url.clone(),
        root_url: info.repository_root.clone(),
        uuid: info.repository_uuid.clone(),
        path: if path.is_empty() { "/".into() } else { unescape_url(path) },
        revision: info.revision,
        depth: info.depth.clone(),
        format: info.format.clone(),
    }
}

/// `%20` and other escapes of a URL path, as log paths spell it unescaped.
pub(crate) fn unescape_url(path: &str) -> String {
    let bytes = path.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && let Some(byte) = path.get(i + 1..i + 3).and_then(|h| u8::from_str_radix(h, 16).ok())
        {
            out.push(byte);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// `path` without `.` and `..` components, without touching the disk.
pub(crate) fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                out.pop();
            }
            part => out.push(part),
        }
    }
    out
}

pub(crate) fn decode(bytes: &[u8], encoding: TextEncoding) -> String {
    encoding.charset.decode(bytes).0.into_owned()
}

/// Per-operation cache of whether directories inside the working copy are links, so each folder
/// is checked once across a batch of paths.
pub(crate) struct LinkCache<'a> {
    root: &'a Path,
    links: HashMap<PathBuf, bool>,
}

impl<'a> LinkCache<'a> {
    pub(crate) fn new(root: &'a Path) -> Self {
        Self { root, links: HashMap::new() }
    }

    pub(crate) fn link_above<'p>(&mut self, path: &'p Path) -> Option<&'p Path> {
        let mut found = None;
        for dir in path.ancestors().skip(1).take_while(|dir| *dir != self.root && dir.starts_with(self.root)) {
            let is_link = match self.links.get(dir) {
                Some(&cached) => cached,
                None => {
                    let cached = dir.is_symlink();
                    self.links.insert(dir.to_path_buf(), cached);
                    cached
                }
            };
            if is_link {
                found = Some(dir);
            }
        }
        found
    }
}

fn link_above<'a>(root: &Path, path: &'a Path) -> Option<&'a Path> {
    path.ancestors()
        .skip(1)
        .take_while(|dir| *dir != root && dir.starts_with(root))
        .filter(|dir| dir.is_symlink())
        .last()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_folder_that_is_a_link_is_found_above_a_path() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        std::fs::create_dir_all(root.join("real")).unwrap();
        // Joined part by part: `mklink` reads a `/` in a Windows path as a switch.
        let link = root.join("new").join("link");
        std::fs::create_dir_all(root.join("new")).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(root.join("real"), &link).unwrap();
        // A junction, which needs no privilege.
        #[cfg(windows)]
        assert!(
            std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .args([&link, &root.join("real")])
                .status()
                .unwrap()
                .success()
        );
        assert_eq!(link_above(&root, &link.join("a/b.txt")), Some(link.as_path()));
        // The link itself is in the folder that holds it.
        assert_eq!(link_above(&root, &link), None);
        assert_eq!(link_above(&root, &root.join("real/a.txt")), None);

        let mut cache = LinkCache::new(&root);
        assert_eq!(cache.link_above(&link.join("a/b.txt")), Some(link.as_path()));
        assert_eq!(cache.link_above(&link.join("a/c.txt")), Some(link.as_path()));
        assert_eq!(cache.link_above(&link), None);
        assert_eq!(cache.link_above(&root.join("real/a.txt")), None);
        assert_eq!(cache.links.get(&link), Some(&true));
        assert_eq!(cache.links.get(&root.join("new")), Some(&false));
        assert_eq!(cache.links.get(&root.join("real")), Some(&false));
    }

    #[test]
    fn maps_revisions() {
        assert_eq!(Rev::parse(None), Rev::Base);
        assert_eq!(Rev::parse(Some("HEAD")), Rev::Base);
        assert_eq!(Rev::parse(Some("WT")), Rev::Working);
        assert_eq!(Rev::parse(Some("7^")), Rev::Other("6".into()));
        assert_eq!(Rev::parse(Some("r7")), Rev::Other("7".into()));
        assert_eq!(Rev::parse(Some("{2026-01-01}")), Rev::Other("{2026-01-01}".into()));
    }

    #[test]
    fn reads_the_standard_layout() {
        let layout = |p: &str| Layout::of(p).map(|l| (l.base, l.line, l.rest));
        assert_eq!(layout("/trunk"), Some((String::new(), "trunk".into(), String::new())));
        assert_eq!(layout("/proj/branches/x/src"), Some(("/proj".into(), "branches/x".into(), "/src".into())));
        assert_eq!(layout("/tags/v1"), Some((String::new(), "tags/v1".into(), String::new())));
        assert_eq!(layout("/proj/branches"), None);
        assert_eq!(layout("/"), None);
    }

    #[test]
    fn normalizes_moved_paths() {
        assert_eq!(normalize(Path::new("/w/nd/moved.txt/../../new.txt")), Path::new("/w/new.txt"));
        assert_eq!(normalize(Path::new("/w/./a")), Path::new("/w/a"));
    }

    #[test]
    fn unescapes_relative_urls() {
        assert_eq!(unescape_url("/branches/my%20branch/%E4%B8%AD"), "/branches/my branch/中");
        assert_eq!(unescape_url("/trunk"), "/trunk");
    }
}
