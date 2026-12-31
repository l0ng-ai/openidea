//! [`ide_vcs::Backend`] for a Subversion working copy: the Changes view, diff
//! viewer, annotate and log.
//!
//! Subversion has no index, so every change is reported as `unstaged`.
//! "Staging" schedules what svn must be told about (`svn add` for an
//! unversioned file, `svn rm` for a missing one); the commit is `svn commit` of
//! the chosen paths.

use crate::cli::{args, is_absent, not_committed, target, url_target};
use crate::unversioned;
use crate::workspace::{BATCH, Rev, WorkingCopy, decode, normalize};
use crate::xml::{self, LogEntry, StatusEntry};
use ide_core::{CancellationToken, IdeError, IdeResult, error::ErrorKind};
use ide_vcs::changelists::DEFAULT_ID;
use ide_vcs::{
    Backend, BackendChangelist, BlameLine, BlockHistory, Branch, ChangeKind, ChangedFile, Commit, CommitOptions,
    ConflictDetail, ConflictSide, FileStatus, LineHunk, LogDetails, LogQuery, MergeVersions, PendingChange,
    RevisionChange, TextEncoding, VcsKind, build_partial_patch, diff_hunks,
};
use std::collections::{HashMap, HashSet, hash_map::Entry};
use std::ffi::OsString;
use std::io::Write;
use std::path::{Path, PathBuf};

/// Bytes of commit targets passed as arguments; beyond it they go in a `--targets` file.
/// Windows allows a command line of 32767 characters.
const MAX_TARGET_ARGUMENTS: usize = 20_000;

/// Above this many paths, svn is asked about the whole working copy instead of each of them.
const MANY_TARGETS: usize = 50;

/// Revisions read to answer a filtered log page, at most: the newest ones, or with a date filter
/// the newest of those dates.
const LOG_SCAN: u32 = 5000;

/// What a status entry shows in the Changes view; `None` for entries it leaves out.
pub(crate) fn change_kind(entry: &StatusEntry) -> Option<ChangeKind> {
    if entry.tree_conflicted || entry.props == "conflicted" {
        return Some(ChangeKind::Conflicted);
    }
    Some(match entry.item.as_str() {
        "added" if entry.moved_from.is_some() => ChangeKind::Renamed,
        "added" => ChangeKind::Added,
        // The source of a move is part of its destination's `Renamed` entry.
        "deleted" if entry.moved_to.is_some() => return None,
        "deleted" | "missing" => ChangeKind::Deleted,
        "modified" | "replaced" | "obstructed" => ChangeKind::Modified,
        "conflicted" => ChangeKind::Conflicted,
        "unversioned" => ChangeKind::Untracked,
        "normal" | "none" if entry.props == "modified" => ChangeKind::Modified,
        _ => return None,
    })
}

/// A folder entry whose change is its own (properties, a conflict), not that of
/// the files below it.
fn own_change(entry: &StatusEntry) -> bool {
    matches!(entry.item.as_str(), "normal" | "none" | "conflicted") || entry.tree_conflicted
}

/// What `svn commit` of a folder takes along from below it: every scheduled or
/// changed node, unversioned and ignored ones aside.
fn committable(entry: &StatusEntry) -> bool {
    match entry.item.as_str() {
        "unversioned" | "ignored" | "external" => false,
        "normal" | "none" => entry.props != "none" && entry.props != "normal",
        _ => true,
    }
}

/// Paths of `entries` that have other entries below them: folders.
fn parents(entries: &[StatusEntry]) -> HashSet<PathBuf> {
    let mut out = HashSet::new();
    for entry in entries {
        for dir in Path::new(&entry.path).ancestors().skip(1) {
            if !out.insert(dir.to_path_buf()) {
                break;
            }
        }
    }
    out
}

/// `paths` without those below another of them.
pub(crate) fn outermost(mut paths: Vec<PathBuf>) -> Vec<PathBuf> {
    paths.sort();
    paths.dedup();
    let mut out: Vec<PathBuf> = Vec::new();
    for path in paths {
        // Sorted by components, what is below a folder follows it: the last kept is enough.
        if !out.last().is_some_and(|kept| path.starts_with(kept)) {
            out.push(path);
        }
    }
    out
}

/// `path` is a checkout of a version control system itself.
fn is_checkout(path: &Path) -> bool {
    [".git", ".svn", ".hg"].iter().any(|name| path.join(name).exists())
}

/// `path` is (or holds) a checkout of a version control system: `.git`, `.svn`, `.hg` in it.
fn holds_repository(path: &Path) -> bool {
    // A link to a checkout is only a link.
    if !path.is_dir() || path.is_symlink() {
        return false;
    }
    let mut stack = vec![path.to_path_buf()];
    while let Some(dir) = stack.pop() {
        if [".git", ".svn", ".hg"].iter().any(|name| dir.join(name).exists()) {
            return true;
        }
        let Ok(children) = std::fs::read_dir(&dir) else { continue };
        stack.extend(children.flatten().filter(|c| c.file_type().is_ok_and(|t| t.is_dir())).map(|c| c.path()));
    }
    false
}

/// Whether `dir` holds nothing but other repositories' checkouts (`.svn`, `.git`), directly
/// or in folders that hold nothing else, down to `depth` levels. An empty folder holds none.
fn only_checkouts(dir: &Path, depth: usize) -> bool {
    let Ok(entries) = std::fs::read_dir(dir) else { return false };
    let mut any = false;
    for entry in entries.flatten() {
        let path = entry.path();
        if !entry.file_type().is_ok_and(|t| t.is_dir()) {
            return false;
        }
        let checkout = path.join(".svn").exists() || path.join(".git").exists();
        if !checkout && (depth == 0 || !only_checkouts(&path, depth - 1)) {
            return false;
        }
        any = true;
    }
    any
}

/// The id of svn changelist `name`: prefixed, so that a list named like the IDE's default
/// list (`default`) is still a list of its own.
fn list_id(name: &str) -> String {
    format!("list:{name}")
}

/// The svn changelist an id names; `None` for the IDE's default list (in no svn list).
fn list_name(id: &str) -> IdeResult<Option<&str>> {
    if id == DEFAULT_ID {
        return Ok(None);
    }
    id.strip_prefix("list:").map(Some).ok_or_else(|| IdeError::invalid(format!("no Subversion changelist {id}")))
}

/// Where `path` was before the moves among `added`: svn names the source of a folder moved
/// inside a moved folder by its place in the moved one (`renamed/inner`), so each enclosing
/// move is undone in turn (`lib/inner`).
fn origin(added: &[&StatusEntry], mut path: PathBuf) -> PathBuf {
    for _ in 0..added.len() {
        let enclosing = added.iter().find_map(|e| {
            let rel = path.strip_prefix(&e.path).ok()?;
            Some(Path::new(e.moved_from.as_ref()?).join(rel))
        });
        match enclosing {
            Some(next) => path = next,
            None => break,
        }
    }
    path
}

/// Files and folders that reverting added items leaves behind ([`WorkingCopy::added_leftovers`]).
#[derive(Default)]
struct Leftovers {
    /// Files svn brought in: removed.
    files: Vec<PathBuf>,
    /// Folders svn added: removed when nothing is left in them.
    folders: Vec<PathBuf>,
    /// What svn never tracked in added folders: where it is, and where it goes (its own place,
    /// or for a moved folder, the same place in the folder it was moved from).
    carry: Vec<(PathBuf, PathBuf)>,
    /// Links standing where versioned items were: out of the way while svn reverts, removed
    /// once it has.
    links: Vec<PathBuf>,
    /// Where `carry` and `links` wait while svn reverts (svn deletes a moved folder's whole tree).
    stash: Option<PathBuf>,
    /// Where each parked item of `carry` was before it was parked.
    origins: Vec<PathBuf>,
    /// The parked `links`, and where each was.
    parked_links: Vec<(PathBuf, PathBuf)>,
}

impl Leftovers {
    /// Moves what svn never tracked out of the way of the revert, into a hidden folder in the
    /// working copy root: the same file system (nothing is copied), and not `.svn/tmp`, which
    /// svn's Cleanup empties. If the IDE stops in between, the files show as unversioned there.
    fn stash_away(&mut self, wc_root: &Path) -> IdeResult<()> {
        // Each item once, and not again inside one already moved (nested added folders list it twice).
        self.carry.sort_by(|a, b| a.0.cmp(&b.0));
        self.carry.dedup_by(|a, b| a.0 == b.0);
        let carried: Vec<PathBuf> = self.carry.iter().map(|(from, _)| from.clone()).collect();
        self.carry.retain(|(from, _)| !carried.iter().any(|c| from.starts_with(c) && c != from));
        if self.carry.is_empty() && self.links.is_empty() {
            return Ok(());
        }
        let stash = tempfile::Builder::new().prefix(".openidea-revert-").tempdir_in(wc_root)?.keep();
        self.stash = Some(stash.clone());
        for i in 0..self.carry.len() {
            let parked = stash.join(i.to_string());
            if let Err(e) = std::fs::rename(&self.carry[i].0, &parked) {
                self.put_back();
                return Err(e.into());
            }
            let origin = std::mem::replace(&mut self.carry[i].0, parked);
            self.origins.push(origin);
        }
        for (i, link) in std::mem::take(&mut self.links).into_iter().enumerate() {
            let parked = stash.join(format!("link-{i}"));
            if let Err(e) = std::fs::rename(&link, &parked) {
                self.put_back();
                return Err(e.into());
            }
            self.parked_links.push((parked, link));
        }
        Ok(())
    }

    /// The revert failed: what was parked goes back where it was, untouched.
    fn put_back(&mut self) {
        for ((parked, _), origin) in self.carry.iter().zip(&self.origins) {
            if let Some(parent) = origin.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            let _ = std::fs::rename(parked, origin);
        }
        self.origins.clear();
        for (parked, origin) in self.parked_links.drain(..) {
            let _ = std::fs::rename(parked, origin);
        }
        if let Some(stash) = self.stash.take() {
            // Only when empty: anything that could not go back stays here, not deleted.
            let _ = std::fs::remove_dir(stash);
        }
    }

    /// Runs `revert`; when it fails, what was parked goes back first.
    fn reverting(&mut self, revert: impl FnOnce() -> IdeResult<()>) -> IdeResult<()> {
        revert().inspect_err(|_| self.put_back())
    }

    fn clean_up(self) {
        for (parked, to) in &self.carry {
            if to.symlink_metadata().is_err() {
                if let Some(parent) = to.parent() {
                    let _ = std::fs::create_dir_all(parent);
                }
                let _ = std::fs::rename(parked, to);
            }
        }
        for (parked, _) in &self.parked_links {
            let _ = remove_link(parked);
        }
        // Anything that found its place taken stays in the stash, not deleted.
        if let Some(stash) = &self.stash {
            let _ = std::fs::remove_dir(stash);
        }
        // Only under its own name: after a case-only rename is reverted on a case-insensitive
        // file system, `Name.txt` still opens the restored `name.txt`.
        let mut listed = Listings::default();
        for file in &self.files {
            if listed.has(file) && file.symlink_metadata().is_ok_and(|m| !m.is_dir()) {
                let _ = std::fs::remove_file(file);
            }
        }
        let mut folders = self.folders;
        // The deepest first; a folder with anything left in it stays.
        folders.sort_by_key(|d| std::cmp::Reverse(d.components().count()));
        for folder in folders {
            if listed.has(&folder) {
                let _ = std::fs::remove_dir(folder);
            }
        }
    }
}

/// The names in folders, each folder read once.
#[derive(Default)]
struct Listings(HashMap<PathBuf, HashSet<std::ffi::OsString>>);

impl Listings {
    /// Whether `path`'s folder holds an entry of exactly that name (case included). A name
    /// stored in another Unicode form than svn reports it (NFD on disk, NFC from svn) does not
    /// match: such a left-over stays as an unversioned file rather than being deleted.
    fn has(&mut self, path: &Path) -> bool {
        let (Some(parent), Some(name)) = (path.parent(), path.file_name()) else { return false };
        let names = self.0.entry(parent.to_path_buf()).or_insert_with(|| {
            std::fs::read_dir(parent).map(|d| d.filter_map(|e| Some(e.ok()?.file_name())).collect()).unwrap_or_default()
        });
        names.contains(name)
    }
}

/// Removes the link itself (Windows removes a link to a folder as a folder).
pub(crate) fn remove_link(path: &Path) -> std::io::Result<()> {
    std::fs::remove_file(path).or_else(|_| std::fs::remove_dir(path))
}

fn remove(path: &Path) {
    let _ = if path.is_symlink() {
        remove_link(path)
    } else if path.is_dir() {
        std::fs::remove_dir_all(path)
    } else {
        std::fs::remove_file(path)
    };
}

fn unsupported(what: &str) -> IdeError {
    IdeError::new(ErrorKind::Unavailable, format!("{what} is not available for Subversion working copies"))
}

/// Classic `svn diff` output in `git diff` form: `Index:` banners become
/// `diff --git` lines, the `(revision 3)` / `(working copy)` labels go, and
/// `(nonexistent)` is `/dev/null`. A file without hunks (an unchanged move, a
/// property change) is left out; a binary one is `Binary files … differ`.
///
/// `svn diff --git` is not used: it names files by repository path and fails on
/// copies in a working copy of a subfolder (E155010).
pub(crate) fn git_form(diff: &str) -> String {
    fn side(rest: &str, prefix: &str) -> String {
        let (path, labels) = rest.split_once('\t').unwrap_or((rest, ""));
        if labels.ends_with("(nonexistent)") { "/dev/null".to_owned() } else { format!("{prefix}{path}") }
    }
    let mut out = String::with_capacity(diff.len());
    // The file whose header is being read, and whether svn called it binary.
    let mut header: Option<(String, bool)> = None;
    let flush = |out: &mut String, header: &Option<(String, bool)>| {
        if let Some((name, true)) = header {
            out.push_str(&format!("diff --git a/{name} b/{name}\nBinary files a/{name} and b/{name} differ\n"));
        }
    };
    for line in diff.split_inclusive('\n') {
        let bare = line.trim_end_matches(['\n', '\r']);
        if let Some(name) = bare.strip_prefix("Index: ") {
            flush(&mut out, &header);
            header = Some((name.to_owned(), false));
            continue;
        }
        let Some((name, binary)) = &mut header else {
            out.push_str(line);
            continue;
        };
        if bare.starts_with("Cannot display: ") {
            *binary = true;
        } else if let Some(rest) = bare.strip_prefix("--- ") {
            out.push_str(&format!("diff --git a/{name} b/{name}\n--- {}\n", side(rest, "a/")));
        } else if let Some(rest) = bare.strip_prefix("+++ ") {
            out.push_str(&format!("+++ {}\n", side(rest, "b/")));
        } else if bare.starts_with("@@") {
            header = None;
            out.push_str(line);
        }
    }
    flush(&mut out, &header);
    out
}

fn truncate(text: &mut String, max: usize) -> bool {
    if text.len() <= max {
        return false;
    }
    let mut cut = max;
    while !text.is_char_boundary(cut) {
        cut -= 1;
    }
    text.truncate(cut);
    true
}

/// Checks that a recursive commit of `targets` takes in nothing else: every
/// changed node below a target must be a target too, or lie in a deleted
/// folder among them (whose deletion it is part of).
///
/// Commits run with `--depth empty`, so only the listed nodes go in. Clients
/// older than 1.15 refuse to delete a folder with children that way (1.15
/// does it); only then does the commit run recursively, after this check.
fn recursive_commit_check(targets: &[PathBuf], all: &[StatusEntry]) -> IdeResult<()> {
    let deleted: Vec<&PathBuf> = targets
        .iter()
        .filter(|t| all.iter().any(|e| Path::new(&e.path) == t.as_path() && e.item == "deleted"))
        .collect();
    let covered =
        |path: &Path| targets.iter().any(|t| t == path) || deleted.iter().any(|d| path.starts_with(d.as_path()));
    for t in targets {
        let extra = all.iter().find(|e| {
            let path = Path::new(&e.path);
            path.starts_with(t) && path != t.as_path() && committable(e) && !covered(path)
        });
        if let Some(extra) = extra {
            return Err(IdeError::invalid(format!(
                "this svn deletes a folder only in a recursive commit, which would also commit {}; \
                 select it too or commit the deleted folder on its own",
                extra.path
            )));
        }
    }
    Ok(())
}

fn revision_number(id: &str) -> IdeResult<u64> {
    id.trim()
        .trim_start_matches('r')
        .parse()
        .map_err(|_| IdeError::invalid(format!("{id} is not a Subversion revision")))
}

impl WorkingCopy {
    /// Restore the schedule of recreated tracked files. New paths are handled by VCS confirmation.
    pub fn restore_recreated_files(&self, paths: &[PathBuf]) -> IdeResult<()> {
        self.update_created_paths(paths, false)
    }

    fn update_created_paths(&self, paths: &[PathBuf], add: bool) -> IdeResult<()> {
        // Its svn commands and the file steps between them run as one write.
        self.exclusively(|| {
            // A file deleted and created again (the IDE's overwrite: Delete, then a new file of that
            // name): the deletion is taken back, keeping the new content, instead of a replacement.
            let mut paths = outermost(self.inside(paths));
            let deleted: Vec<PathBuf> = self
                .entries_of(&paths)?
                .into_iter()
                .filter(|e| e.item == "deleted" && e.moved_to.is_none() && Path::new(&e.path).is_file())
                .map(|e| PathBuf::from(e.path))
                .collect();
            if !deleted.is_empty() {
                // The new files are parked on disk while svn reverts (put back if it fails), then
                // take the place of the base svn put back.
                let mut parked = Leftovers::default();
                parked.carry.extend(deleted.iter().map(|p| (p.clone(), p.clone())));
                parked.stash_away(self.wc_root())?;
                parked.reverting(|| {
                    for chunk in deleted.chunks(BATCH) {
                        self.run(
                            &[args(["revert", "--depth", "empty"]), chunk.iter().map(|p| target(p)).collect()].concat(),
                        )?;
                    }
                    Ok(())
                })?;
                for path in &deleted {
                    remove(path);
                }
                parked.clean_up();
            }
            if !add {
                return Ok(());
            }
            paths.retain(|p| !deleted.contains(p));
            // `svn add` of a named path adds it even where `svn:ignore` covers it (a build folder).
            let mut kept = Vec::with_capacity(paths.len());
            for path in paths.drain(..) {
                if !self.is_ignored(&path)? {
                    kept.push(path);
                }
            }
            self.add(&kept)?;
            Ok(())
        })
    }

    /// Changes as the Changes view shows them. Folders are left out when
    /// their files are listed (an added, deleted or unversioned folder).
    pub(crate) fn status_of(&self, paths: &[PathBuf]) -> IdeResult<Vec<FileStatus>> {
        let mut entries = self.entries(paths)?;
        let mut link_cache = self.link_cache();
        // svn reads a versioned folder's files through a link that took its place: the link is
        // the change, shown by its own row.
        entries.retain(|e| link_cache.link_above(Path::new(&e.path)).is_none());
        let parents = parents(&entries);
        let artifacts = self.conflict_files(&entries)?;
        // A committed folder gone from disk is one deletion, as when the IDE deletes it.
        let gone: Vec<&Path> = entries
            .iter()
            .filter(|e| e.item == "missing" && e.revision.is_some() && parents.contains(Path::new(&e.path)))
            .map(|e| Path::new(&e.path))
            .collect();
        let rows: Vec<FileStatus> = entries
            .iter()
            .filter(|e| !artifacts.contains(&e.path))
            .filter(|e| !gone.iter().any(|g| Path::new(&e.path).starts_with(g) && Path::new(&e.path) != *g))
            // An unversioned folder holding nothing but other checkouts is theirs, not a new
            // folder of this working copy (they are roots of their own).
            .filter(|e| {
                let path = Path::new(&e.path);
                !(e.item == "unversioned" && !path.is_symlink() && only_checkouts(path, 4))
            })
            .filter_map(|e| {
                let kind = change_kind(e)?;
                // A folder is shown through the changes below it, unless it is a change of its
                // own, a copy or move (its unchanged files are not listed then), or gone.
                let path = Path::new(&e.path);
                if parents.contains(path) && !own_change(e) && !e.copied && !gone.contains(&path) {
                    return None;
                }
                let dir = path.is_dir() && !path.is_symlink() || gone.contains(&path) || parents.contains(path);
                let path = PathBuf::from(&e.path);
                Some(FileStatus {
                    rel_path: self.rel(&path),
                    path: path.into(),
                    staged: None,
                    unstaged: Some(kind),
                    renamed_from: e.moved_from.as_deref().map(|from| self.rel(Path::new(from))),
                    dir,
                    staged_version: None,
                })
            })
            .collect();
        self.list_unversioned(rows, paths, &entries, &mut link_cache)
    }

    /// `rows` with each unversioned folder replaced by what it holds, as IntelliJ lists them, and
    /// with those of the asked `paths` that lie in such a folder, which `svn status` does not name.
    fn list_unversioned(
        &self,
        rows: Vec<FileStatus>,
        paths: &[PathBuf],
        entries: &[StatusEntry],
        link_cache: &mut crate::workspace::LinkCache<'_>,
    ) -> IdeResult<Vec<FileStatus>> {
        let mut ignores = HashMap::new();
        let mut versioned = HashMap::new();
        let mut ignored = HashMap::new();
        let mut out = Vec::with_capacity(rows.len());
        for path in paths {
            if path.symlink_metadata().is_err()
                || link_cache.link_above(path).is_some()
                || entries.iter().any(|e| Path::new(&e.path) == path.as_path())
            {
                continue;
            }
            let Some(top) = self.unversioned_top(path, &mut versioned)? else { continue };
            let above = top.parent().unwrap_or(self.root());
            let ignores = match ignores.entry(above.to_path_buf()) {
                Entry::Occupied(found) => found.into_mut(),
                Entry::Vacant(empty) => empty.insert(self.global_ignores(above)?),
            };
            // Not in an ignored folder, and not itself ignored by name.
            let below = path.strip_prefix(&top).unwrap_or(path);
            let top_ignored = match ignored.entry(top.clone()) {
                Entry::Occupied(found) => *found.get(),
                Entry::Vacant(empty) => *empty.insert(self.is_ignored(&top)?),
            };
            if top_ignored || below.iter().any(|name| ignores.matches(name)) {
                continue;
            }
            let folder = path.is_dir() && !path.is_symlink();
            if folder
                && let Some(found) = unversioned::walk(path, ignores, unversioned::LISTED_LIMIT)
                && !found.is_empty()
            {
                out.extend(found.into_iter().map(|(p, dir)| self.untracked(p, dir)));
                continue;
            }
            out.push(self.untracked(path.clone(), folder));
        }
        for row in rows {
            let path = row.path.0.as_path();
            // `row.dir` is false for a link, so it is never walked.
            if row.dir && row.unstaged == Some(ChangeKind::Untracked) && !is_checkout(path) {
                let above = path.parent().unwrap_or(self.root());
                let ignores = match ignores.entry(above.to_path_buf()) {
                    Entry::Occupied(found) => found.into_mut(),
                    Entry::Vacant(empty) => empty.insert(self.global_ignores(above)?),
                };
                // An empty folder, one of ignored files only, or one too big to list stays a row.
                if let Some(found) = unversioned::walk(path, ignores, unversioned::LISTED_LIMIT)
                    && !found.is_empty()
                {
                    out.extend(found.into_iter().map(|(p, dir)| self.untracked(p, dir)));
                    continue;
                }
            }
            out.push(row);
        }
        out.sort_by(|a, b| a.path.0.cmp(&b.path.0));
        out.dedup_by(|a, b| a.path.0 == b.path.0);
        Ok(out)
    }

    fn untracked(&self, path: PathBuf, dir: bool) -> FileStatus {
        FileStatus {
            rel_path: self.rel(&path),
            path: path.into(),
            staged: None,
            unstaged: Some(ChangeKind::Untracked),
            renamed_from: None,
            dir,
            staged_version: None,
        }
    }

    /// The files svn left next to text conflicts (`a.txt.mine`, `a.txt.r3`…):
    /// part of the conflict, not unversioned files of their own.
    fn conflict_files(&self, entries: &[StatusEntry]) -> IdeResult<HashSet<String>> {
        let conflicted: Vec<PathBuf> = entries
            .iter()
            .filter(|e| e.item == "conflicted" || e.props == "conflicted")
            .map(|e| PathBuf::from(&e.path))
            .collect();
        let mut files = HashSet::new();
        for out in self.each_batch(&["info", "--xml"], &conflicted)? {
            for info in xml::info(&out)? {
                // Spelled as the status entries are (`normalize`): svn writes `\` there on Windows
                // and the rows would not be recognised as the conflict's files.
                files
                    .extend(info.conflict_files.iter().map(|f| normalize(&self.abs(f)).to_string_lossy().into_owned()));
            }
        }
        Ok(files)
    }

    /// A path as a diff argument: relative to the root, so the patch names
    /// files as `git diff` does. `svn diff` reads a peg revision only when
    /// comparing with a repository revision; against the base it takes the path as written.
    pub(crate) fn diff_target(&self, path: &Path, pegged: bool) -> OsString {
        let rel = self.rel(path);
        // `./` keeps a name starting with `-` from being an option and one starting with `@`
        // from being a peg revision (E125001).
        let rel = match rel.as_str() {
            "" => ".".to_owned(),
            r => format!("./{r}"),
        };
        if pegged { target(Path::new(&rel)) } else { rel.into() }
    }

    /// `svn diff` in git form, with svn's own diff (a configured `diff-cmd`
    /// would print anything) and without property changes.
    fn diff(&self, paths: &[PathBuf], against: &Rev, cancel: Option<&CancellationToken>) -> IdeResult<Vec<u8>> {
        let mut argv = args(["diff", "--internal-diff", "--ignore-properties"]);
        let pegged = match against {
            Rev::Base => false,
            Rev::Working => return Ok(Vec::new()),
            Rev::Other(rev) => {
                argv.extend(args(["-r", rev]));
                true
            }
        };
        let root = [self.root().to_path_buf()];
        let paths = if paths.is_empty() { &root[..] } else { paths };
        let options = argv.clone();
        argv.extend(paths.iter().map(|p| self.diff_target(p, pegged)));
        let result = if pegged { self.remote(&argv, cancel) } else { self.run(&argv) };
        match (result, against, paths) {
            // A path added here: compared with the repository's one at that revision, and as
            // all new when there is none.
            (Err(e), Rev::Other(rev), [path]) if not_committed(&e) => {
                let mut there = self.diff_target(path, false);
                there.push(format!("@{rev}"));
                match self.remote(&[options, vec![there]].concat(), cancel) {
                    Err(e) if is_absent(&e) => self.diff(paths, &Rev::Base, cancel),
                    result => result,
                }
            }
            (result, ..) => result,
        }
    }

    /// `svn diff` of `paths` against their base, cut into each path's part: a process per
    /// file takes minutes for thousands of them. Keys are the paths' bytes as svn writes them.
    fn diffs_of(&self, paths: &[PathBuf]) -> IdeResult<HashMap<Vec<u8>, Vec<u8>>> {
        let mut parts: HashMap<Vec<u8>, Vec<u8>> = HashMap::new();
        if paths.is_empty() {
            return Ok(parts);
        }
        let mut wanted = HashSet::new();
        for path in paths {
            wanted.insert(crate::cli::native_bytes(&self.rel(path))?);
        }
        // Many targets are slow (and may not fit on a command line): the whole working copy
        // is compared once instead.
        let out = self.diff(if paths.len() > MANY_TARGETS { &[] } else { paths }, &Rev::Base, None)?;
        let mut seen = HashSet::new();
        let mut owner: Option<Vec<u8>> = None;
        for line in out.split_inclusive(|b| *b == b'\n') {
            if let Some(name) = line.strip_prefix(b"Index: ") {
                let name = name.trim_ascii_end();
                // What is in a deleted folder is listed under the folder's own row; a file
                // named along with its folder is listed twice.
                let mut key = name;
                while !wanted.contains(key)
                    && let Some(slash) = key.iter().rposition(|b| *b == b'/')
                {
                    key = &key[..slash];
                }
                owner = (wanted.contains(key) && seen.insert(name.to_vec())).then(|| key.to_vec());
            }
            if let Some(owner) = &owner {
                parts.entry(owner.clone()).or_default().extend_from_slice(line);
            }
        }
        Ok(parts)
    }

    /// The unified diff of one file's working change; an unversioned file is all new.
    fn working_patch(&self, entry: Option<&StatusEntry>, path: &Path, encoding: TextEncoding) -> IdeResult<String> {
        if entry.is_some_and(|e| e.item == "unversioned") {
            let new = std::fs::read(path).map(|b| decode(&b, encoding)).unwrap_or_default();
            return Ok(build_partial_patch(&self.rel(path), "", &new, &[0]));
        }
        Ok(git_form(&decode(&self.diff(&[path.to_path_buf()], &Rev::Base, None)?, encoding)))
    }

    /// Log messages of `revisions`, read in one `svn log -c` per batch.
    fn messages(&self, revisions: &[u64]) -> IdeResult<HashMap<u64, LogEntry>> {
        self.log_entries(revisions, false, None)
    }

    fn revision_entry(&self, revision: u64) -> IdeResult<LogEntry> {
        self.log_entries(&[revision], true, None)?
            .remove(&revision)
            .ok_or_else(|| IdeError::not_found(format!("revision {revision} does not exist")))
    }

    /// `svn log -c` of `revisions` (`-v`: with their paths), asked of the working copy's own URL
    /// first: a server that authorizes by path may refuse the repository root (E175013) to a
    /// user who can read the project. Revisions it does not list (a change outside the working
    /// copy's history) are asked of the root. A failure is told only when nothing was read.
    fn log_entries(
        &self,
        revisions: &[u64],
        verbose: bool,
        cancel: Option<&CancellationToken>,
    ) -> IdeResult<HashMap<u64, LogEntry>> {
        let repository = self.current_repository();
        let mut urls = vec![repository.url];
        if repository.root_url != urls[0] {
            urls.push(repository.root_url);
        }
        let mut out = HashMap::new();
        let mut failure = None;
        for url in urls {
            let missing: Vec<u64> = revisions.iter().copied().filter(|r| !out.contains_key(r)).collect();
            for chunk in missing.chunks(BATCH) {
                let list = chunk.iter().map(u64::to_string).collect::<Vec<_>>().join(",");
                let mut argv = args(["log", "--xml", "-c", &list]);
                if verbose {
                    argv.push("-v".into());
                }
                argv.push(url_target(&url));
                match self.remote(&argv, cancel).and_then(|log| xml::log(&log)) {
                    Ok(entries) => out.extend(entries.into_iter().map(|e| (e.revision, e))),
                    Err(e) => {
                        failure.get_or_insert(e);
                        break;
                    }
                }
            }
        }
        match failure {
            Some(e) if out.is_empty() && !revisions.is_empty() => Err(e),
            _ => Ok(out),
        }
    }

    /// Paths a revision changed, as working-copy paths. A copy whose source the
    /// same revision deleted is a rename.
    fn revision_files(&self, entry: &LogEntry) -> Vec<ChangedFile> {
        // A new folder's files are listed with it; a deleted or copied folder, or one whose
        // properties changed, is listed alone and stands for itself.
        let files: Vec<&xml::LogPath> =
            entry.paths.iter().filter(|p| !(p.kind == "dir" && p.action == "A" && p.copy_from.is_none())).collect();
        let deleted: HashSet<&str> = files.iter().filter(|p| p.action == "D").map(|p| p.path.as_str()).collect();
        let moved: HashSet<&str> = files
            .iter()
            .filter(|p| p.action == "A")
            .filter_map(|p| p.copy_from.as_ref().map(|(from, _)| from.as_str()))
            .filter(|from| deleted.contains(from))
            .collect();
        let mut out: Vec<ChangedFile> = files
            .iter()
            .filter(|p| !(p.action == "D" && moved.contains(p.path.as_str())))
            .map(|p| {
                let source = p.copy_from.as_ref().map(|(from, _)| from.as_str()).filter(|from| moved.contains(from));
                ChangedFile {
                    path: self.rel_of_repo_path(&p.path),
                    kind: match (p.action.as_str(), source) {
                        (_, Some(_)) => ChangeKind::Renamed,
                        ("A", None) => ChangeKind::Added,
                        ("D", None) => ChangeKind::Deleted,
                        _ => ChangeKind::Modified,
                    },
                    old_path: source.map(|from| self.rel_of_repo_path(from)),
                    link: None,
                    version: None,
                }
            })
            .collect();
        out.sort_by(|a, b| a.path.cmp(&b.path));
        out
    }

    pub(crate) fn commit_of(entry: &LogEntry, older: Option<u64>) -> Commit {
        let id = entry.revision.to_string();
        let message = entry.message.trim_end().to_owned();
        Commit {
            short_id: id.clone(),
            id,
            parents: Vec::new(),
            graph_parents: Some(older.map(|o| vec![o.to_string()]).unwrap_or_default()),
            graph_dashed: Vec::new(),
            history_path: None,
            log_position: None,
            log_total: None,
            log_merge_time_ms: None,
            graph_boundary_parents: Vec::new(),
            on_current_branch: Some(true),
            containing_branches: Vec::new(),
            author: entry.author.clone(),
            // Subversion records a user name only.
            email: String::new(),
            committer: entry.author.clone(),
            committer_email: String::new(),
            time_ms: entry.time_ms,
            summary: message.lines().next().unwrap_or_default().to_owned(),
            message,
            message_truncated: false,
            refs: Vec::new(),
            commit_time_ms: entry.time_ms,
            dashed: Vec::new(),
        }
    }

    /// `svn diff --summarize` between `from` and `to` (`None` = the working copy).
    fn summarize(&self, from: &Rev, to: Option<&Rev>) -> IdeResult<Vec<ChangedFile>> {
        let range = match to {
            Some(to) => format!("{}:{}", from.arg(), to.arg()),
            None => from.arg().to_owned(),
        };
        // Like `svn diff`, the summary reads a peg revision only against a repository revision.
        let pegged = matches!(from, Rev::Other(_)) || matches!(to, Some(Rev::Other(_)));
        let dot = if pegged { target(Path::new(".")) } else { ".".into() };
        let out = self.remote(&[args(["diff", "--summarize", "--xml", "-r", &range]), vec![dot]].concat(), None)?;
        let mut files: Vec<ChangedFile> = xml::summarize(&out)?
            .into_iter()
            .filter(|s| s.kind != "dir" && (s.item != "none" || s.props != "none"))
            .map(|s| ChangedFile {
                path: self.rel(&self.abs(&s.path)),
                kind: match s.item.as_str() {
                    "added" => ChangeKind::Added,
                    "deleted" => ChangeKind::Deleted,
                    _ => ChangeKind::Modified,
                },
                old_path: None,
                link: None,
                version: None,
            })
            .collect();
        files.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(files)
    }

    /// The entries a commit of `options` covers: exactly the paths of
    /// `options.stage`, or every change the Changes view lists when it is
    /// empty; less `options.exclude`.
    /// The entries a commit takes: exactly the paths chosen (`stage`). Subversion has no
    /// staging area, so nothing chosen is nothing to commit, never "everything".
    fn commit_selection(&self, options: &CommitOptions) -> IdeResult<Vec<StatusEntry>> {
        let wanted: Vec<PathBuf> = self.inside(&options.stage.iter().map(|p| p.0.clone()).collect::<Vec<_>>());
        if wanted.is_empty() {
            return Ok(Vec::new());
        }
        let excluded: Vec<&PathBuf> = options.exclude.iter().map(|p| &p.0).collect();
        // Chosen paths as `stage` sees them (a file in an unversioned folder included).
        let named: HashSet<&Path> = wanted.iter().map(PathBuf::as_path).collect();
        // Thousands of targets take seconds to ask about: the whole working copy is read once,
        // and only what it does not list (a file in an unversioned folder) asked by name.
        let mut entries = if wanted.len() > MANY_TARGETS { self.entries(&[])? } else { Vec::new() };
        let listed: HashSet<&Path> = entries.iter().map(|e| Path::new(&e.path)).collect();
        let unlisted: Vec<PathBuf> = wanted.iter().filter(|w| !listed.contains(w.as_path())).cloned().collect();
        entries.extend(self.entries_selected(&unlisted)?);
        Ok(entries
            .into_iter()
            // A chosen folder is its own change (properties, a new folder), not everything below it.
            .filter(|e| change_kind(e).is_some() && named.contains(Path::new(&e.path)))
            .filter(|e| !excluded.iter().any(|x| Path::new(&e.path).starts_with(x)))
            .collect())
    }

    /// Unstage: what `stage` scheduled goes back to unversioned (an added
    /// path) or missing (a deleted one whose file is gone); the files on disk
    /// stay as they are. Content changes, copies and moves have nothing to unstage.
    fn unschedule(&self, paths: &[PathBuf]) -> IdeResult<()> {
        let entries = self.entries_selected(paths)?;
        let mut gone = Vec::new();
        let mut targets = Vec::new();
        // Scheduled for deletion but back on disk (the project tree's Undo of a Delete): the
        // deletion is taken back and what is on disk kept, not replaced by the base.
        let mut restored = Leftovers::default();
        for e in &entries {
            let path = PathBuf::from(&e.path);
            let exists = path.symlink_metadata().is_ok();
            match e.item.as_str() {
                "added" if !e.copied => targets.push(path),
                // A copy too (the Rollback of an added row that keeps the file), which `svn revert`
                // removes from disk: kept aside and put back. Not a move's destination, whose
                // source would stay deleted.
                "added" if e.moved_from.is_none() && exists => {
                    restored.carry.push((path.clone(), path.clone()));
                    targets.push(path);
                }
                "deleted" if e.moved_to.is_none() && !exists => {
                    gone.push(path.clone());
                    targets.push(path);
                }
                "deleted" if e.moved_to.is_none() => {
                    restored.carry.push((path.clone(), path.clone()));
                    targets.push(path);
                }
                _ => {}
            }
        }
        restored.stash_away(self.wc_root())?;
        let targets = outermost(targets);
        restored.reverting(|| {
            for chunk in targets.chunks(BATCH) {
                self.run(
                    &[args(["revert", "--depth", "infinity"]), chunk.iter().map(|p| target(p)).collect()].concat(),
                )?;
            }
            Ok(())
        })?;
        // The base svn put back gives way to what the user restored.
        for (_, path) in &restored.carry {
            remove(path);
        }
        restored.clean_up();
        // `svn revert` brought back the deleted files; the working tree keeps them deleted.
        for path in outermost(gone) {
            remove(&path);
        }
        self.unschedule_emptied_folders(&targets, false)
    }

    /// Added folders above `paths` with nothing scheduled left in them go back to
    /// unversioned too, as a Git folder is nothing without its files; svn would otherwise
    /// commit them empty. `remove_empty`: a discard also removes them when nothing is in them.
    fn unschedule_emptied_folders(&self, paths: &[PathBuf], remove_empty: bool) -> IdeResult<()> {
        let mut dirs: Vec<PathBuf> = paths
            .iter()
            .flat_map(|p| p.ancestors().skip(1))
            .filter(|d| d.starts_with(self.root()) && *d != self.wc_root())
            .map(Path::to_path_buf)
            .collect();
        dirs.sort();
        dirs.dedup();
        if dirs.is_empty() {
            return Ok(());
        }
        let added: HashSet<String> = self
            .entries_at(&dirs, &["--depth", "empty"])?
            .into_iter()
            // A new folder, on disk or gone from it (missing, never committed).
            .filter(|e| (e.item == "added" && !e.copied) || (e.item == "missing" && e.revision.is_none()))
            .map(|e| e.path)
            .collect();
        dirs.retain(|d| added.contains(d.to_string_lossy().as_ref()));
        // The deepest first: a folder is empty of changes only once those below it are.
        dirs.sort_by_key(|d| std::cmp::Reverse(d.components().count()));
        for dir in dirs {
            let scheduled = self
                .entries(std::slice::from_ref(&dir))?
                .iter()
                .any(|e| Path::new(&e.path) != dir && !matches!(e.item.as_str(), "unversioned" | "ignored"));
            if scheduled {
                continue;
            }
            self.run(&[args(["revert", "--depth", "infinity"]), vec![target(&dir)]].concat())?;
            if remove_empty && std::fs::read_dir(&dir).is_ok_and(|mut d| d.next().is_none()) {
                let _ = std::fs::remove_dir(&dir);
            }
        }
        Ok(())
    }

    pub(crate) fn revert(&self, paths: &[PathBuf]) -> IdeResult<()> {
        let entries = self.entries_selected(paths)?;
        // Folders moved here: what svn never tracked in them goes back with the folder.
        let moved_here: Vec<PathBuf> = entries
            .iter()
            .filter(|e| e.item == "added" && e.moved_from.is_some())
            .map(|e| PathBuf::from(&e.path))
            .collect();
        // New, deleted and replaced items revert with what is in them; a changed file or a
        // folder's own change (properties, a conflict) reverts alone.
        let (mut whole, mut alone) = (Vec::new(), Vec::new());
        let mut added = Vec::new();
        // Removed once svn has reverted the rest: a refused revert leaves them all.
        let mut untracked = Vec::new();
        for e in &entries {
            let path = PathBuf::from(&e.path);
            match e.item.as_str() {
                "unversioned" if moved_here.iter().any(|m| path.starts_with(m)) => {}
                // Unversioned files go, as untracked ones do in Git, but never another
                // repository's checkout (as `git clean -fd` keeps nested repositories).
                "unversioned" if !holds_repository(&path) => untracked.push(path),
                "unversioned" => {}
                "normal" | "none" | "external" | "ignored"
                    if !e.tree_conflicted && matches!(e.props.as_str(), "none" | "normal") => {}
                item => {
                    let recursive = matches!(item, "added" | "deleted" | "missing" | "replaced");
                    if item == "added" {
                        added.push(e);
                    }
                    let targets = if recursive { &mut whole } else { &mut alone };
                    // Both halves of a move return together.
                    targets.extend(e.moved_from.iter().chain(&e.moved_to).map(PathBuf::from));
                    targets.push(path);
                }
            }
        }
        // A file of a copied or moved folder that is gone from disk cannot be reverted alone
        // (svn: "can't revert without reverting parent"), and reverting the folder would undo
        // every other change in it: the file is written back from its pristine copy instead.
        if entries.iter().any(|e| e.item == "missing") {
            let all = self.entries(&[])?;
            // Copies and move destinations (a destination gone from disk is only named by its
            // source's `moved-to`).
            let mut copies: Vec<PathBuf> = all
                .iter()
                .filter(|e| e.copied && matches!(e.item.as_str(), "added" | "missing" | "replaced"))
                .map(|e| PathBuf::from(&e.path))
                .collect();
            copies.extend(all.iter().filter_map(|e| Some(PathBuf::from(e.moved_to.as_ref()?))));
            let in_copy = |p: &Path| copies.iter().find(|c| p.starts_with(c) && p != c.as_path()).cloned();
            // A copy gone from disk as a whole has nothing else to lose: it reverts whole (its
            // source stays deleted, as when the folder's own row is discarded).
            for target in whole.iter_mut().chain(alone.iter_mut()) {
                if let Some(copy) = in_copy(target).filter(|c| c.symlink_metadata().is_err()) {
                    *target = copy;
                }
            }
            let mut restored = Vec::new();
            for e in entries.iter().filter(|e| e.item == "missing") {
                let path = PathBuf::from(&e.path);
                let Some(copy) = in_copy(&path).filter(|c| c.is_dir()) else { continue };
                let bytes = self.bytes_at(&path, &Rev::Base).ok().flatten().ok_or_else(|| {
                    IdeError::invalid(format!(
                        "{} is gone from the copied folder {}; roll back the folder instead",
                        self.rel(&path),
                        self.rel(&copy)
                    ))
                })?;
                if let Some(parent) = path.parent() {
                    std::fs::create_dir_all(parent)?;
                }
                // As svn would put it there: a link (`svn:special`) as a link, `svn:executable`
                // executable.
                let mode = self.file_mode_at(&path, Some("BASE"))?;
                let link = String::from_utf8_lossy(&bytes).strip_prefix("link ").map(str::to_owned);
                match (mode.as_deref(), link) {
                    #[cfg(unix)]
                    (Some("120000"), Some(to)) => std::os::unix::fs::symlink(to, &path)?,
                    _ => std::fs::write(&path, bytes)?,
                }
                #[cfg(unix)]
                if mode.as_deref() == Some("100755") {
                    use std::os::unix::fs::PermissionsExt;
                    let mut permissions = std::fs::metadata(&path)?.permissions();
                    permissions.set_mode(permissions.mode() | 0o111);
                    std::fs::set_permissions(&path, permissions)?;
                }
                // `svn:needs-lock` without a lock held here: read-only, so an edit locks it first.
                let needs_lock = self.properties(&path).is_ok_and(|p| p.iter().any(|(n, _)| n == "svn:needs-lock"));
                if needs_lock && e.lock.is_none() && mode.as_deref() != Some("120000") {
                    let mut permissions = std::fs::metadata(&path)?.permissions();
                    permissions.set_readonly(true);
                    std::fs::set_permissions(&path, permissions)?;
                }
                restored.push(path);
            }
            whole.retain(|t| !restored.contains(t));
            alone.retain(|t| !restored.contains(t));
        }
        let mut versioned = HashMap::new();
        let mut new_folders = Vec::new();
        for path in &untracked {
            if let Some(top) = self.unversioned_top(path, &mut versioned)? {
                new_folders.push((path.clone(), top));
            }
        }
        // A link standing where a versioned item was: svn would write a folder's files into what
        // it points to. The link is moved aside first, then svn puts the item back.
        let links: Vec<PathBuf> = entries
            .iter()
            .filter(|e| e.item == "obstructed")
            .map(|e| PathBuf::from(&e.path))
            .filter(|p| p.is_symlink())
            .collect();
        alone.retain(|path| !links.contains(path));
        whole.extend(links.iter().cloned());
        // What the added items leave behind once reverted; read before svn forgets them.
        let mut leftovers = self.added_leftovers(&added)?;
        leftovers.links = links;
        leftovers.stash_away(self.wc_root())?;
        let reverted: Vec<PathBuf> = whole.iter().chain(&alone).cloned().collect();
        let whole = outermost(whole);
        alone.retain(|path| !whole.iter().any(|w| path.starts_with(w)));
        leftovers.reverting(|| {
            for (depth, targets) in [("infinity", whole), ("empty", alone)] {
                for chunk in targets.chunks(BATCH) {
                    self.run(
                        &[args(["revert", "--depth", depth]), chunk.iter().map(|p| target(p)).collect()].concat(),
                    )?;
                }
            }
            Ok(())
        })?;
        leftovers.clean_up();
        for path in &untracked {
            remove(path);
        }
        // A new folder whose files all went goes too (svn would list it as new and empty). Only
        // folders that were not under version control; `remove_dir` leaves one with content.
        for (path, top) in &new_folders {
            for dir in path.ancestors().skip(1).take_while(|d| d.starts_with(top)) {
                if std::fs::remove_dir(dir).is_err() {
                    break;
                }
            }
        }
        self.unschedule_emptied_folders(&reverted, true)
    }

    /// What reverting `added` items leaves on disk, and what to do with it. An added file has
    /// no base to return to: svn keeps it as an unversioned file, discard removes it. An added
    /// folder (new, copied or moved here) loses the files svn brought into it, but keeps what
    /// svn never tracked there (unversioned and ignored files, another repository's checkout);
    /// in a moved folder those go back to where the folder came from. Folders left empty go.
    fn added_leftovers(&self, added: &[&StatusEntry]) -> IdeResult<Leftovers> {
        let mut out = Leftovers::default();
        for e in added {
            let path = PathBuf::from(&e.path);
            if !path.is_dir() || path.is_symlink() {
                out.files.push(path);
                continue;
            }
            for inside in self.entries_at(std::slice::from_ref(&path), &["-v", "--no-ignore"])? {
                let item = PathBuf::from(&inside.path);
                // An added folder deeper down (a folder moved inside a moved folder) maps its own.
                let deeper = added.iter().any(|d| {
                    let d = Path::new(&d.path);
                    d != path && d.starts_with(&path) && item.starts_with(d) && item != d
                });
                if item == path || deeper {
                    continue;
                }
                match inside.item.as_str() {
                    "unversioned" | "ignored" => {
                        let to = match (&e.moved_from, item.strip_prefix(&path)) {
                            (Some(from), Ok(rel)) => origin(added, Path::new(from).join(rel)),
                            _ => item.clone(),
                        };
                        out.carry.push((item.clone(), to));
                    }
                    _ if item.is_dir() && !item.is_symlink() => out.folders.push(item),
                    _ => out.files.push(item),
                }
            }
            out.folders.push(path);
        }
        Ok(out)
    }

    fn submit(&self, message: &str, options: &CommitOptions) -> IdeResult<String> {
        if options.stage.is_empty() {
            return Err(IdeError::invalid("choose the changes to commit"));
        }
        let selection = self.commit_selection(options)?;
        if selection.is_empty() {
            return Err(IdeError::invalid("no changes to commit"));
        }
        // What svn must be told before it can commit them: new files, files deleted on disk.
        // A new folder with paths left out of the commit comes in with its other files only.
        let excluded: Vec<&Path> = options.exclude.iter().map(|p| p.0.as_path()).collect();
        let mut schedule: Vec<PathBuf> = Vec::new();
        for e in selection.iter().filter(|e| matches!(e.item.as_str(), "unversioned" | "missing")) {
            let path = PathBuf::from(&e.path);
            if e.item == "unversioned"
                && path.is_dir()
                && !path.is_symlink()
                && excluded.iter().any(|x| x.starts_with(&path))
            {
                let ignores = self.global_ignores(path.parent().unwrap_or(self.root()))?;
                let found = unversioned::walk(&path, &ignores, usize::MAX).unwrap_or_default();
                schedule
                    .extend(found.into_iter().map(|(f, _)| f).filter(|f| !excluded.iter().any(|x| f.starts_with(x))));
            } else {
                schedule.push(path);
            }
        }
        // What was scheduled before this commit stays so if it fails: only what it scheduled itself
        // (new files and the folders `--parents` added for them, deletions) goes back.
        let before = if schedule.is_empty() { HashSet::new() } else { self.scheduled()? };
        // svn may add some of them before refusing one (a name with a line break): those go back.
        self.stage(&schedule).inspect_err(|_| self.unschedule_since(&before))?;
        // A commit that fails takes back what it scheduled (not one cancelled or timed out,
        // which may have gone through on the server).
        self.submit_scheduled(message, options, &selection).inspect_err(|e| {
            if !matches!(e.kind, ErrorKind::Cancelled | ErrorKind::TimedOut) && !schedule.is_empty() {
                self.unschedule_since(&before);
            }
        })
    }

    /// The paths scheduled for addition or deletion.
    fn scheduled(&self) -> IdeResult<HashSet<String>> {
        Ok(self
            .entries(&[])?
            .into_iter()
            .filter(|e| matches!(e.item.as_str(), "added" | "deleted"))
            .map(|e| e.path)
            .collect())
    }

    /// Takes back the additions and deletions scheduled since `before` was read, each alone: a
    /// folder added earlier keeps its schedule. A file deleted because it was gone from disk is
    /// gone again afterwards. Best effort (the commit's own error is what is reported).
    fn unschedule_since(&self, before: &HashSet<String>) {
        let Ok(now) = self.entries(&[]) else { return };
        let fresh: Vec<&StatusEntry> = now
            .iter()
            .filter(|e| matches!(e.item.as_str(), "added" | "deleted") && !before.contains(&e.path))
            .collect();
        let gone: Vec<PathBuf> = fresh
            .iter()
            .filter(|e| e.item == "deleted")
            .map(|e| PathBuf::from(&e.path))
            .filter(|p| !p.exists())
            .collect();
        let mut targets: Vec<PathBuf> = fresh.iter().map(|e| PathBuf::from(&e.path)).collect();
        // The deepest first: a folder goes back once what is in it has.
        targets.sort_by_key(|p| std::cmp::Reverse(p.components().count()));
        for chunk in targets.chunks(BATCH) {
            let _ =
                self.run(&[args(["revert", "--depth", "empty"]), chunk.iter().map(|p| target(p)).collect()].concat());
        }
        for path in gone {
            remove(&path);
        }
    }

    /// [`submit`](Self::submit) once svn knows the new files of `selection`.
    fn submit_scheduled(&self, message: &str, options: &CommitOptions, selection: &[StatusEntry]) -> IdeResult<String> {
        let all = self.entries(&[])?;
        let plan = || -> IdeResult<Vec<PathBuf>> {
            let by_path: HashMap<&str, &StatusEntry> = all.iter().map(|e| (e.path.as_str(), e)).collect();
            let chosen: HashSet<&str> = selection.iter().map(|e| e.path.as_str()).collect();
            let mut targets: Vec<PathBuf> = Vec::new();
            for e in selection {
                let path = PathBuf::from(&e.path);
                // A move commits with its other half.
                targets.extend(e.moved_from.iter().chain(&e.moved_to).map(PathBuf::from));
                for dir in path.ancestors().skip(1).take_while(|d| d.starts_with(self.root()) && *d != self.root()) {
                    let Some(above) = by_path.get(dir.to_string_lossy().as_ref()) else { continue };
                    match above.item.as_str() {
                        // A new folder comes in with the files chosen in it; a moved one with its source.
                        "added" | "replaced" => {
                            targets.push(dir.to_path_buf());
                            targets.extend(above.moved_from.iter().map(PathBuf::from));
                        }
                        // A deleted folder is one change: a file in it cannot be committed apart from it.
                        "deleted" if !chosen.contains(above.path.as_str()) => {
                            return Err(IdeError::invalid(format!(
                                "{} is in the deleted folder {}; commit the folder's deletion instead",
                                self.rel(&path),
                                self.rel(dir)
                            )));
                        }
                        _ => {}
                    }
                }
                // A folder that was unversioned is committed with everything `svn add` took from it.
                if e.item == "unversioned" && path.is_dir() {
                    targets.extend(
                        all.iter()
                            .filter(|a| a.item == "added" && Path::new(&a.path).starts_with(&path))
                            .map(|a| PathBuf::from(&a.path)),
                    );
                }
                // A deleted folder takes what was in it: nothing in it can be left out.
                if e.item == "deleted"
                    && let Some(excluded) = options.exclude.iter().find(|x| x.0.starts_with(&path) && x.0 != path)
                {
                    return Err(IdeError::invalid(format!(
                        "{} cannot be left out of the deletion of the folder {}",
                        self.rel(&excluded.0),
                        self.rel(&path)
                    )));
                }
                targets.push(path);
            }
            targets.sort();
            targets.dedup();
            Ok(targets)
        };
        let targets = plan()?;
        let mut text = tempfile::NamedTempFile::new()?;
        text.write_all(message.as_bytes())?;
        text.flush()?;
        // Targets go as arguments, which svn reads as Unicode on every platform; a list too
        // long for a command line goes in a file (read in the system's code page on Windows).
        let as_arguments: Vec<OsString> = targets.iter().map(|t| target(t)).collect();
        let list = if as_arguments.iter().map(|a| a.len() + 1).sum::<usize>() > MAX_TARGET_ARGUMENTS {
            let mut list = tempfile::NamedTempFile::new()?;
            // svn reads the file in its native encoding (the ANSI code page on Windows).
            for t in &as_arguments {
                list.write_all(&crate::cli::native_bytes(&t.to_string_lossy())?)?;
                list.write_all(b"\n")?;
            }
            list.flush()?;
            Some(list)
        } else {
            None
        };
        let commit = |depth: &str| {
            let mut argv = args(["commit", "--depth", depth, "--encoding", "UTF-8", "-F"]);
            argv.push(text.path().into());
            match &list {
                Some(list) => {
                    argv.push("--targets".into());
                    argv.push(list.path().into());
                }
                None => argv.extend(as_arguments.iter().cloned()),
            }
            self.remote(&argv, None)
        };
        let out = match commit("empty") {
            // E200007: "Cannot delete the directory '…' in a non-recursive commit because it has children".
            Err(e) if e.message.contains("non-recursive commit") => {
                recursive_commit_check(&targets, &all)?;
                commit("infinity")?
            }
            result => result?,
        };
        let out = String::from_utf8_lossy(&out).into_owned();
        let _ = self.refresh();
        crate::ops::committed_revision(&out)
            .map(|r| r.to_string())
            .ok_or_else(|| IdeError::invalid("nothing was committed"))
    }

    /// `svn add --parents --force` of `paths`, with what is in them. Another repository's
    /// checkout inside (a folder with `.git`, `.svn` or `.hg`) is left out, as Git leaves out a
    /// nested repository: svn would add a `.git` folder as files of its own.
    fn add(&self, paths: &[PathBuf]) -> IdeResult<()> {
        let (around, plain): (Vec<&PathBuf>, Vec<&PathBuf>) = paths.iter().partition(|p| holds_repository(p));
        for chunk in plain.chunks(BATCH) {
            self.run(&[args(["add", "--parents", "--force"]), chunk.iter().map(|p| target(p)).collect()].concat())?;
        }
        for dir in around {
            if [".git", ".svn", ".hg"].iter().any(|name| dir.join(name).exists()) {
                continue;
            }
            // The folder alone, then what svn lists in it (ignored files are not listed).
            self.run(&[args(["add", "--parents", "--force", "--depth", "empty"]), vec![target(dir)]].concat())?;
            let inside: Vec<PathBuf> = self
                .entries_at(std::slice::from_ref(dir), &["--depth", "immediates"])?
                .into_iter()
                .filter(|e| e.item == "unversioned" && Path::new(&e.path) != dir.as_path())
                .map(|e| PathBuf::from(e.path))
                .collect();
            self.add(&inside)?;
        }
        Ok(())
    }

    /// Records a move the IDE already made on disk. `svn mv` needs the source
    /// in place, so the file goes back, `svn mv` moves it, and when that fails it
    /// is recorded as a deletion and an addition (history does not follow then).
    /// While that runs the file is briefly at `from` again: a file watcher may
    /// report it there and then gone.
    ///
    /// A rename that only changes case on a case-insensitive file system
    /// (`a.txt` → `A.txt`) leaves `from` resolving to the renamed file: it is
    /// moved through a temporary name, and nothing is ever deleted from disk.
    fn record_move(&self, from: &Path, to: &Path) -> IdeResult<()> {
        // The host asks the backend of the destination, so a move out never comes here (the
        // file shows as missing). Moved in from elsewhere: a new file, left unversioned.
        // Behind a link is outside too.
        if !from.starts_with(self.root())
            || !to.starts_with(self.root())
            || self.link_above(from).is_some()
            || self.link_above(to).is_some()
        {
            return Ok(());
        }
        let versioned = match self.run(&[args(["info", "--xml"]), vec![target(from)]].concat()) {
            Ok(_) => true,
            Err(e) if is_absent(&e) => false,
            Err(e) => return Err(e),
        };
        if !versioned {
            return Ok(());
        }
        let svn_move = |from: &Path, to: &Path| {
            // The destination of `svn move` cannot take a peg revision: a trailing `@` stays in
            // the name. svn still splits it at its last `@` and tidies the part before, so some
            // names would end up elsewhere: refused, and recorded below as delete and add.
            if !svn_keeps_destination(to) {
                return Err(IdeError::invalid(format!("svn cannot move a file to {}", to.display())));
            }
            self.run(&[args(["move", "--parents"]), vec![target(from), to.as_os_str().to_owned()]].concat())
        };
        if same_file(from, to) {
            let name = from.file_name().unwrap_or_default().to_string_lossy();
            // No `@` in it, which svn would split the destination at.
            let temp = from.with_file_name(format!(".{}.{}.svn-rename", name.replace('@', "_"), std::process::id()));
            // Back to the name svn knows, then to the new one by way of a third.
            std::fs::rename(to, from)?;
            if let Err(e) = svn_move(from, &temp) {
                let _ = std::fs::rename(from, to);
                return Err(e);
            }
            return match svn_move(&temp, to) {
                Ok(_) => Ok(()),
                Err(e) => {
                    // Undo the first half; the file ends where the IDE put it.
                    let _ = svn_move(&temp, from);
                    let _ = std::fs::rename(from, to);
                    Err(e)
                }
            };
        }
        let from_gone = from.symlink_metadata().is_err();
        if from_gone
            && to.symlink_metadata().is_ok()
            && let Some(parent) = from.parent()
        {
            let created = !parent.exists();
            if std::fs::create_dir_all(parent).is_ok() && std::fs::rename(to, from).is_ok() {
                if svn_move(from, to).is_ok() {
                    return Ok(());
                }
                // Put the file back where the IDE moved it.
                if to.symlink_metadata().is_err() {
                    let _ = std::fs::rename(from, to);
                }
            }
            if created {
                let _ = std::fs::remove_dir(parent);
            }
        }
        // Only what is gone from disk is recorded as deleted, and `--keep-local` never removes a file.
        if from.symlink_metadata().is_err() {
            self.run(&[args(["delete", "--keep-local", "--force"]), vec![target(from)]].concat())?;
        }
        self.add(std::slice::from_ref(&to.to_path_buf()))
    }
}

/// Whether `svn move` puts a file at `to` as written. svn splits a destination at its last
/// `@`, tidies the part before and joins them again: `sub/@a.txt` becomes `sub@a.txt` and, on
/// Windows, which drops a trailing space or dot from a name, `b @a.txt` becomes `b@a.txt`.
fn svn_keeps_destination(to: &Path) -> bool {
    let text = to.to_string_lossy();
    let Some(at) = text.rfind('@') else { return true };
    let head = &text[..at];
    let seg = head.rsplit(|c| c == '/' || (cfg!(windows) && c == '\\')).next().unwrap_or(head);
    !(seg.is_empty() || seg == "." || seg == ".." || cfg!(windows) && seg.ends_with([' ', '.']))
}

/// `a` and `b` are different names of one file: a rename that only changed case on a
/// case-insensitive file system.
fn same_file(a: &Path, b: &Path) -> bool {
    if a == b {
        return false;
    }
    let (Ok(ma), Ok(mb)) = (a.symlink_metadata(), b.symlink_metadata()) else { return false };
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        ma.dev() == mb.dev() && ma.ino() == mb.ino()
    }
    #[cfg(not(unix))]
    {
        let _ = (ma, mb);
        a.to_string_lossy().to_lowercase() == b.to_string_lossy().to_lowercase()
    }
}

impl WorkingCopy {
    fn changelist_files(&self, name: &str) -> IdeResult<Vec<PathBuf>> {
        Ok(self
            .entries(&[])?
            .into_iter()
            .filter(|e| e.changelist.as_deref() == Some(name))
            .map(|e| PathBuf::from(e.path))
            .collect())
    }
}

impl Backend for WorkingCopy {
    fn root(&self) -> &Path {
        WorkingCopy::root(self)
    }

    fn kind(&self) -> VcsKind {
        VcsKind::Subversion
    }

    /// `trunk`, `branches/x`, `<container>/x` or `tags/x`; outside configured/standard layout, the last folder of the URL.
    fn head_label(&self) -> Option<String> {
        // Read again: the working copy may have been switched in a terminal.
        let repository = self.current_repository();
        if let Some(line) = self.current_line_name(&repository) {
            return Some(line);
        }
        let path = repository.path;
        path.rsplit('/')
            .find(|p| !p.is_empty())
            .map(str::to_owned)
            .or_else(|| repository.root_url.rsplit('/').find(|p| !p.is_empty()).map(str::to_owned))
    }

    fn versioned_files(&self, folder: &Path) -> IdeResult<Vec<PathBuf>> {
        // Verbose status names the unchanged files too; ignored ones stay out of it.
        let entries = self.entries_at(&[folder.to_path_buf()], &["--verbose"])?;
        Ok(entries.iter().filter(|e| e.item != "unversioned").map(|e| PathBuf::from(&e.path)).collect())
    }

    fn deleted_files(&self, paths: &[PathBuf]) -> IdeResult<Vec<(PathBuf, bool)>> {
        // `status` names what `svn rm` took in a deleted folder only when verbose.
        let entries = self.entries_at(paths, &["--verbose"])?;
        let parents = parents(&entries);
        Ok(entries
            .iter()
            .filter(|e| matches!(e.item.as_str(), "missing" | "deleted") && !parents.contains(Path::new(&e.path)))
            .map(|e| (PathBuf::from(&e.path), e.item == "missing"))
            .collect())
    }

    fn file_bytes_at(&self, path: &Path, rev: Option<&str>) -> IdeResult<Option<Vec<u8>>> {
        WorkingCopy::file_bytes_at(self, path, rev)
    }

    fn log_details(&self, revision: &str) -> IdeResult<LogDetails> {
        let entry = self.revision_entry(revision_number(revision)?)?;
        Ok(LogDetails {
            message: entry.message.trim_end().to_owned(),
            containing_branches: Vec::new(),
            signature: String::new(),
            signer: String::new(),
            key: String::new(),
            fingerprint: String::new(),
        })
    }

    /// Update Project, Update File / Update Directory: `svn update` of the whole working copy
    /// or of `paths`, its output (the files it changed, the revision reached) sent to `output`.
    /// Conflicts stay for the merge editor.
    fn update(
        &self,
        paths: &[PathBuf],
        cancel: &CancellationToken,
        output: &dyn Fn(String),
    ) -> IdeResult<ide_vcs::UpdateSummary> {
        WorkingCopy::update_reporting(self, paths, None, cancel, output).map(|(_, summary)| summary)
    }

    fn branches(&self) -> IdeResult<Vec<Branch>> {
        // Read when the user opens a branch list (refreshes never read a working copy's lines).
        self.lines(&CancellationToken::new())
    }

    fn switch_to(&self, branch: &str) -> IdeResult<()> {
        self.switch_line(branch, &CancellationToken::new()).map(|_| ())
    }

    /// Files with `svn:needs-lock` stay read-only until locked: making one writable locks it.
    fn open_for_edit(&self, paths: &[PathBuf]) -> IdeResult<bool> {
        let mut locks = Vec::new();
        for path in self.inside(paths) {
            let read_only = std::fs::metadata(&path).is_ok_and(|m| m.permissions().readonly());
            if read_only && self.properties(&path).is_ok_and(|p| p.iter().any(|(name, _)| name == "svn:needs-lock")) {
                locks.push(path);
            }
        }
        if locks.is_empty() {
            return Ok(false);
        }
        self.lock(&locks, "", false, &CancellationToken::new())?;
        Ok(true)
    }

    fn conflict_versions(&self, path: &Path, encoding: TextEncoding) -> IdeResult<MergeVersions> {
        self.merge_versions(path, encoding)
    }

    /// Accept Yours / Accept Theirs. svn takes `mine-full` / `theirs-full` for text and
    /// property conflicts, but only `working` for a tree conflict: there Yours keeps the
    /// working copy as it is, and Theirs discards the local side, leaving what the update or
    /// switch brought (as IntelliJ's svn4idea does).
    fn accept_conflict_side(&self, paths: &[PathBuf], side: ConflictSide) -> IdeResult<()> {
        let tree: Vec<PathBuf> = self
            .entries_at(&self.inside(paths), &["--depth", "empty"])?
            .into_iter()
            .filter(|e| e.tree_conflicted)
            .map(|e| PathBuf::from(e.path))
            .collect();
        let rest: Vec<PathBuf> = paths.iter().filter(|p| !tree.contains(p)).cloned().collect();
        if !rest.is_empty() {
            self.resolve(
                &rest,
                match side {
                    ConflictSide::Ours => crate::ResolveAccept::MineFull,
                    ConflictSide::Theirs => crate::ResolveAccept::TheirsFull,
                },
            )?;
        }
        match side {
            _ if tree.is_empty() => Ok(()),
            ConflictSide::Ours => self.resolve(&tree, crate::ResolveAccept::Working),
            ConflictSide::Theirs => self.revert(&tree),
        }
    }

    fn mark_resolved(&self, paths: &[PathBuf]) -> IdeResult<()> {
        self.resolve(paths, crate::ResolveAccept::Working)
    }

    fn conflict_details(&self, path: &Path) -> IdeResult<Vec<ConflictDetail>> {
        WorkingCopy::conflict_details(self, path)
    }

    /// The svn changelists with their files; a list is its name. Files in no
    /// list are the default list's, which is not reported.
    fn changelists(&self) -> IdeResult<Option<Vec<BackendChangelist>>> {
        let mut lists: std::collections::BTreeMap<String, Vec<ide_core::IpcPath>> = Default::default();
        // The status the Changes view just read: one `svn status` per refresh, not two.
        for entry in self.recent_entries()? {
            if let Some(name) = entry.changelist {
                lists.entry(name).or_default().push(PathBuf::from(entry.path).into());
            }
        }
        Ok(Some(
            lists
                .into_iter()
                .map(|(name, files)| BackendChangelist { id: list_id(&name), name, comment: String::new(), files })
                .collect(),
        ))
    }

    /// svn has no empty changelists: the list exists once a file is moved to it.
    fn create_changelist(&self, name: &str, _comment: &str) -> IdeResult<String> {
        if name.trim().is_empty() {
            return Err(IdeError::invalid("a changelist needs a name of its own"));
        }
        Ok(list_id(name))
    }

    /// A rename moves the list's files to the new name; svn keeps no comment.
    fn edit_changelist(&self, id: &str, name: &str, _comment: &str) -> IdeResult<()> {
        let Some(old) = list_name(id)? else { return Err(IdeError::invalid("the default list has no svn list")) };
        if old == name {
            return Ok(());
        }
        let files = self.changelist_files(old)?;
        if files.is_empty() { Ok(()) } else { self.set_changelist(&files, Some(name)) }
    }

    fn delete_changelist(&self, id: &str) -> IdeResult<()> {
        let Some(name) = list_name(id)? else { return Ok(()) };
        let files = self.changelist_files(name)?;
        if files.is_empty() { Ok(()) } else { self.set_changelist(&files, None) }
    }

    /// Only versioned files can be in an svn changelist; unversioned files and
    /// folders are skipped (the IDE keeps its own list for them).
    fn move_to_changelist(&self, paths: &[PathBuf], id: &str) -> IdeResult<()> {
        let changed = self.entries_of(paths)?;
        let mut chosen = Vec::new();
        // Files only: svn keeps no folders in lists. A deleted file is no longer on disk.
        for path in self.inside(paths).into_iter().filter(|p| !p.is_dir()) {
            match changed.iter().find(|e| Path::new(&e.path) == path.as_path()) {
                Some(e) if matches!(e.item.as_str(), "unversioned" | "ignored" | "external") => {}
                Some(e) => {
                    // A rename's row stands for both halves; a commit of the list needs both.
                    chosen.extend(e.moved_from.iter().map(PathBuf::from));
                    chosen.push(path);
                }
                // An unchanged file is not in `svn status`; it can be in a list too.
                None if path.is_file()
                    && self.run(&[args(["info", "--xml"]), vec![target(&path)]].concat()).is_ok() =>
                {
                    chosen.push(path)
                }
                None => {}
            }
        }
        let name = list_name(id)?;
        if chosen.is_empty() {
            return Ok(());
        }
        self.set_changelist(&chosen, name)
    }

    fn status(&self) -> IdeResult<Vec<FileStatus>> {
        self.status_of(&[])
    }

    fn status_paths(&self, paths: &[PathBuf]) -> IdeResult<Vec<FileStatus>> {
        let inside = self.inside(paths);
        if inside.is_empty() { Ok(Vec::new()) } else { self.status_of(&inside) }
    }

    fn file_at(&self, path: &Path, rev: Option<&str>, encoding: TextEncoding) -> IdeResult<Option<String>> {
        self.text_at(path, &Rev::parse(rev), encoding)
    }

    fn file_mode_at(&self, path: &Path, rev: Option<&str>) -> IdeResult<Option<String>> {
        let rev = Rev::parse(rev);
        // The working side reads the working properties; an unversioned file is a plain file.
        let head = ["proplist", "--xml"];
        let result = match &rev {
            Rev::Other(rev) => self.pegged_at(&head, path, rev, None),
            Rev::Base => self.run(&[args(head), args(["-r", "BASE"]), vec![target(path)]].concat()),
            Rev::Working => self.run(&[args(head), vec![target(path)]].concat()),
        };
        let names = match result {
            Ok(out) => xml::property_names(&out)?,
            Err(e) if is_absent(&e) => {
                let on_disk = rev == Rev::Working && path.symlink_metadata().is_ok();
                return Ok(on_disk.then(|| "100644".to_owned()));
            }
            Err(e) => return Err(e),
        };
        // `svn cat` fails for a path absent at that revision; `proplist` may just print nothing.
        if rev != Rev::Working && names.is_empty() && self.bytes_at(path, &rev)?.is_none() {
            return Ok(None);
        }
        let mode = if names.iter().any(|n| n == "svn:special") {
            "120000"
        } else if names.iter().any(|n| n == "svn:executable") {
            "100755"
        } else {
            "100644"
        };
        Ok(Some(mode.to_owned()))
    }

    fn diff_text(&self, path: &Path, _staged: bool, encoding: TextEncoding) -> IdeResult<String> {
        let entry = self.entries_of(&[path.to_path_buf()])?.into_iter().find(|e| Path::new(&e.path) == path);
        if entry.as_ref().is_some_and(|e| e.item == "unversioned") {
            return Ok(String::new());
        }
        self.working_patch(entry.as_ref(), path, encoding)
    }

    fn working_tree_patch(
        &self,
        path: Option<&Path>,
        against: Option<&str>,
        max_bytes: usize,
        cancel: &CancellationToken,
    ) -> IdeResult<String> {
        let paths: Vec<PathBuf> = path.map(Path::to_path_buf).into_iter().collect();
        let bytes = self.diff(&paths, &Rev::parse(against), Some(cancel))?;
        let mut patch = git_form(&String::from_utf8_lossy(&bytes));
        truncate(&mut patch, max_bytes);
        Ok(patch)
    }

    fn line_hunks(
        &self,
        path: &Path,
        current_text: &str,
        _against_index: bool,
        encoding: TextEncoding,
    ) -> IdeResult<Vec<LineHunk>> {
        // A file that is not committed yet has no markers: all of it is new.
        let Some(base) = self.text_at(path, &Rev::Base, encoding)? else { return Ok(Vec::new()) };
        Ok(diff_hunks(&base, current_text))
    }

    fn blame(
        &self,
        path: &Path,
        text: Option<&str>,
        revision: Option<&str>,
        encoding: TextEncoding,
    ) -> IdeResult<Vec<BlameLine>> {
        let rev = Rev::parse(revision);
        let pending = BlameLine {
            commit: "0".repeat(40),
            author: "Not Committed Yet".into(),
            time_ms: 0.0,
            summary: String::new(),
            origin_path: None,
            origin_line: None,
        };
        // A file not committed yet (added): every line is new, and svn has nothing to annotate.
        if matches!(rev, Rev::Base | Rev::Working) && self.text_at(path, &Rev::Base, encoding)?.is_none() {
            let lines = match text {
                Some(text) => text.split_inclusive('\n').count(),
                None => String::from_utf8_lossy(&std::fs::read(path)?).split_inclusive('\n').count(),
            };
            return Ok(vec![pending; lines]);
        }
        // Without a buffer, svn annotates the working file and leaves its uncommitted lines blank;
        // with one, the base is annotated and the buffer mapped onto it below.
        let out = match (&rev, text) {
            (Rev::Base | Rev::Working, None) => {
                self.remote(&[args(["blame", "--xml"]), vec![target(path)]].concat(), None)?
            }
            (Rev::Base | Rev::Working, Some(_)) => {
                self.remote(&[args(["blame", "--xml", "-r", "BASE"]), vec![target(path)]].concat(), None)?
            }
            (Rev::Other(r), _) => self.pegged_at(&["blame", "--xml"], path, r, None)?,
        };
        let entries = xml::blame(&out)?;
        let mut revisions: Vec<u64> = entries.iter().filter_map(|e| e.revision).collect();
        revisions.sort_unstable();
        revisions.dedup();
        let messages = self.messages(&revisions)?;
        let annotated: Vec<BlameLine> = entries
            .iter()
            .map(|e| match e.revision {
                Some(r) => BlameLine {
                    commit: r.to_string(),
                    author: e.author.clone(),
                    time_ms: e.time_ms,
                    summary: messages.get(&r).and_then(|m| m.message.lines().next()).unwrap_or_default().to_owned(),
                    origin_path: None,
                    // `svn blame` does not tell the line's number in that revision.
                    origin_line: None,
                },
                None => pending.clone(),
            })
            .collect();
        let (Some(text), Rev::Base | Rev::Working) = (text, &rev) else { return Ok(annotated) };
        // Lines of the buffer that differ from the base are not committed yet.
        let base = self.text_at(path, &Rev::Base, encoding)?.unwrap_or_default();
        let total = text.split_inclusive('\n').count();
        let mut out = Vec::with_capacity(total);
        let (mut old, mut new) = (0usize, 0usize);
        for hunk in diff_hunks(&base, text) {
            let unchanged = (hunk.start as usize).saturating_sub(new);
            out.extend(annotated.iter().skip(old).take(unchanged).cloned());
            out.extend(std::iter::repeat_n(pending.clone(), hunk.lines as usize));
            old = hunk.old_start as usize + hunk.old_lines as usize;
            new = hunk.start as usize + hunk.lines as usize;
        }
        out.extend(annotated.iter().skip(old).take(total.saturating_sub(new)).cloned());
        out.resize(total, pending);
        Ok(out)
    }

    fn block_history(
        &self,
        _path: &Path,
        _text: Option<&str>,
        _lines: (u32, u32),
        _encoding: TextEncoding,
        _cancel: &CancellationToken,
    ) -> IdeResult<BlockHistory> {
        Err(unsupported("History for Selection"))
    }

    fn log(&self, query: &LogQuery, cancel: &CancellationToken) -> IdeResult<Vec<Commit>> {
        // Direct lookups by revision (for example, the annotation popup) must not return HEAD.
        if query.path.is_none()
            && query.paths.is_empty()
            && let Some(revision) = query.branch.as_deref().and_then(|id| revision_number(id).ok())
        {
            let entries = self.log_entries(&[revision], false, Some(cancel))?;
            return Ok(entries.values().skip(query.skip as usize).map(|entry| Self::commit_of(entry, None)).collect());
        }
        let mut paths: Vec<PathBuf> = query.paths.iter().map(|p| p.0.clone()).collect();
        paths.extend(query.path.iter().map(|p| p.0.clone()));
        let paths = self.inside(&paths);
        let mut authors: Vec<String> = query.authors.clone();
        authors.extend(query.author.clone());
        let needle = query.text.as_deref().filter(|t| !t.is_empty());
        let filtered = needle.is_some() || !authors.is_empty() || query.since_ms.is_some() || query.until_ms.is_some();
        let wanted = query.skip.saturating_add(query.limit.max(1));
        // One more than shown: the last row's graph parent.
        let fetch = if filtered { LOG_SCAN } else { wanted.saturating_add(1) };
        let read = |range: &str| {
            let mut argv = args(["log", "--xml", "-r", range, "--limit", &fetch.to_string()]);
            match paths.as_slice() {
                // The whole working copy, as the repository has it.
                [] => argv.push(url_target(&self.current_repository().url)),
                // One path follows its own history back through renames.
                [one] => argv.push(target(one)),
                // Several: `svn log URL relative-path…`.
                // `--`: a name may start with `-` (the paths after a URL are taken as written, `@` too).
                many => {
                    argv.push("--".into());
                    argv.push(url_target(&self.current_repository().url));
                    argv.extend(many.iter().map(|p| self.rel(p).into()).collect::<Vec<OsString>>());
                }
            }
            self.remote(&argv, Some(cancel))
        };
        // A date stands for the last revision until then: the oldest one read can lie before the
        // dates asked for, and `matches` leaves it out.
        let newest = query.until_ms.map_or_else(|| "HEAD".to_owned(), xml::date_revision);
        let oldest = query.since_ms.map_or_else(|| "0".to_owned(), xml::date_revision);
        let mut entries = match read(&format!("{newest}:{oldest}")) {
            Ok(out) => xml::log(&out)?,
            // One path the server renamed or deleted since the working copy's revision: its
            // history up to the working copy's base, as `svn log path` gives it.
            Err(e) if is_absent(&e) && paths.len() == 1 => {
                let base = args(["log", "--xml", "-r", "BASE:0", "--limit", &fetch.to_string()]);
                match self.remote(&[base, vec![target(&paths[0])]].concat(), Some(cancel)) {
                    Ok(out) => xml::log(&out)?,
                    // Not committed yet: no history.
                    Err(e) if is_absent(&e) => return Ok(Vec::new()),
                    Err(e) => return Err(e),
                }
            }
            // Not committed yet: no history.
            Err(e) if is_absent(&e) || not_committed(&e) => return Ok(Vec::new()),
            Err(e) => return Err(e),
        };
        // `123` or `r123` also finds that revision, as a hash finds a Git commit.
        let revision = needle.and_then(|n| {
            let n = n.trim();
            n.strip_prefix(['r', 'R']).unwrap_or(n).parse::<u64>().ok()
        });
        // It may be older than all that was read.
        if let Some(number) = revision
            && entries.last().is_some_and(|oldest| oldest.revision > number)
        {
            match read(&number.to_string()) {
                Ok(out) => entries.extend(xml::log(&out)?),
                // From before the path was there.
                Err(e) if is_absent(&e) => {}
                Err(e) => return Err(e),
            }
        }
        let matches = |e: &LogEntry| {
            let text_ok = revision == Some(e.revision)
                || needle.is_none_or(|n| {
                    if query.text_match_case {
                        e.message.contains(n)
                    } else {
                        e.message.to_lowercase().contains(&n.to_lowercase())
                    }
                });
            let author_ok = authors.is_empty()
                || authors
                    .iter()
                    .any(|a| if query.authors_exact { *a == e.author } else { e.author.contains(a.as_str()) });
            e.revision > 0
                && text_ok
                && author_ok
                && query.since_ms.is_none_or(|since| e.time_ms >= since)
                && query.until_ms.is_none_or(|until| e.time_ms < until)
        };
        let entries: Vec<&LogEntry> = entries.iter().filter(|e| matches(e)).collect();
        Ok(entries
            .iter()
            .enumerate()
            .skip(query.skip as usize)
            .take(query.limit.max(1) as usize)
            .map(|(i, e)| Self::commit_of(e, entries.get(i + 1).map(|older| older.revision)))
            .collect())
    }

    fn commit_files(&self, commit: &str) -> IdeResult<Vec<ChangedFile>> {
        let entry = self.revision_entry(revision_number(commit)?)?;
        Ok(self.revision_files(&entry))
    }

    fn commits_changes(&self, commits: &[String]) -> IdeResult<Vec<RevisionChange>> {
        let mut numbers: Vec<u64> = commits.iter().map(|c| revision_number(c)).collect::<IdeResult<_>>()?;
        numbers.sort_unstable();
        numbers.dedup();
        // Oldest first, so a file touched by several revisions spans the first before and the last after.
        let mut spans: Vec<RevisionChange> = Vec::new();
        let repository = self.current_repository();
        for number in numbers {
            let entry = self.revision_entry(number)?;
            let files = self.revision_files(&entry);
            let previous: HashMap<_, _> = files
                .iter()
                .filter(|file| file.kind != ChangeKind::Added && !spans.iter().any(|span| span.path == file.path))
                .map(|file| {
                    let path = repository.path_of_relative(file.old_path.as_deref().unwrap_or(&file.path));
                    // A file edited under a copied directory was at the source before the copy.
                    let ancestor = entry
                        .paths
                        .iter()
                        .filter_map(|p| {
                            let suffix = path.strip_prefix(&p.path)?.strip_prefix('/')?;
                            p.copy_from.as_ref().map(|source| (p.path.len(), suffix, source))
                        })
                        .max_by_key(|(len, _, _)| *len);
                    let target = match ancestor {
                        Some((_, suffix, (source, revision))) => (format!("{source}/{suffix}"), *revision),
                        None => (path, number.saturating_sub(1)),
                    };
                    (file.path.clone(), target)
                })
                .collect();
            for file in files {
                let after = (file.kind != ChangeKind::Deleted).then(|| number.to_string());
                match spans.iter_mut().find(|s| s.path == file.path) {
                    Some(span) => {
                        span.after = after;
                        span.kind = match (span.before.is_some(), span.after.is_some()) {
                            (false, _) => ChangeKind::Added,
                            (true, false) => ChangeKind::Deleted,
                            (true, true) if span.old_path.is_some() => ChangeKind::Renamed,
                            (true, true) => ChangeKind::Modified,
                        };
                    }
                    None => {
                        let target = previous.get(&file.path);
                        // The revision before is enough to read the file, and costs no request: `svn info`
                        // for the one that last changed it takes a round trip per file.
                        let before = target.map(|(_, revision)| revision.to_string());
                        let old_path =
                            target.map(|(path, _)| self.rel_of_repo_path(path)).filter(|path| path != &file.path);
                        spans.push(RevisionChange {
                            path: file.path,
                            kind: file.kind,
                            old_path,
                            before,
                            after,
                            link: None,
                        });
                    }
                }
            }
        }
        spans.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(spans)
    }

    fn diff_revisions(&self, from: &str, to: &str) -> IdeResult<Vec<ChangedFile>> {
        self.summarize(&Rev::parse(Some(from)), Some(&Rev::parse(Some(to))))
    }

    fn diff_with_worktree(&self, rev: &str) -> IdeResult<Vec<ChangedFile>> {
        self.summarize(&Rev::parse(Some(rev)), None)
    }

    fn numstat_with_worktree(&self, rev: &str) -> IdeResult<Vec<(String, u32, u32)>> {
        let encoding = TextEncoding::from(encoding_rs::UTF_8);
        let rev = Rev::parse(Some(rev));
        let mut stats = Vec::new();
        for file in self.diff_with_worktree(rev.arg())? {
            let path = self.abs(&file.path);
            let old = self.text_at(&path, &rev, encoding)?.unwrap_or_default();
            let new = std::fs::read(&path).map(|b| decode(&b, encoding)).unwrap_or_default();
            let (mut added, mut removed) = (0, 0);
            for hunk in diff_hunks(&old, &new) {
                added += hunk.lines;
                removed += hunk.old_lines;
            }
            stats.push((file.path, added, removed));
        }
        Ok(stats)
    }

    /// `svn add` for unversioned paths, `svn delete` for missing ones, `svn
    /// resolve --accept working` for conflicted ones; changed files need nothing
    /// (there is no index).
    fn stage(&self, paths: &[PathBuf]) -> IdeResult<()> {
        // Its svn commands and the file steps between them run as one write.
        self.exclusively(|| {
            let entries = self.entries_selected(paths)?;
            let pick = |item: &str| {
                outermost(entries.iter().filter(|e| e.item == item).map(|e| PathBuf::from(&e.path)).collect())
            };
            let (new, missing) = (pick("unversioned"), pick("missing"));
            // Staging a conflicted file marks it resolved, as `git add` does after the merge editor.
            let conflicted: Vec<PathBuf> = entries
                .iter()
                .filter(|e| e.item == "conflicted" || e.tree_conflicted || e.props == "conflicted")
                .map(|e| PathBuf::from(&e.path))
                // Only a file that was named: staging a folder resolves nothing below it.
                .filter(|path| paths.contains(path))
                .collect();
            if !conflicted.is_empty() {
                self.resolve(&conflicted, crate::ResolveAccept::Working)?;
            }
            self.add(&new)?;
            for chunk in missing.chunks(BATCH) {
                self.run(&[args(["delete", "--force"]), chunk.iter().map(|p| target(p)).collect()].concat())?;
            }
            Ok(())
        })
    }

    fn unstage(&self, paths: &[PathBuf]) -> IdeResult<()> {
        self.exclusively(|| self.unschedule(paths))
    }

    fn discard(&self, paths: &[PathBuf]) -> IdeResult<()> {
        self.exclusively(|| self.revert(paths))
    }

    fn commit(
        &self,
        message: &str,
        options: &CommitOptions,
        _encoding: &dyn Fn(&Path) -> IdeResult<TextEncoding>,
    ) -> IdeResult<String> {
        if options.amend || options.amend_target.is_some() {
            return Err(unsupported("Amend"));
        }
        if !options.partial.is_empty() {
            return Err(unsupported("Committing only some changes of a file"));
        }
        // A commit is the logged-in user's, at the server's time: nothing to sign off or override.
        if options.sign_off {
            return Err(unsupported("Sign-off"));
        }
        if options.author.as_deref().is_some_and(|a| !a.trim().is_empty()) || options.author_date.is_some() {
            return Err(unsupported("Another author or date"));
        }
        self.exclusively(|| self.submit(message, options))
    }

    fn pending_changes(
        &self,
        options: &CommitOptions,
        max_bytes: usize,
        encoding: &dyn Fn(&Path) -> IdeResult<TextEncoding>,
    ) -> IdeResult<Vec<PendingChange>> {
        let mut budget = max_bytes;
        let mut changes = Vec::new();
        let selection = self.commit_selection(options)?;
        let versioned: Vec<PathBuf> = selection
            .iter()
            .filter(|e| e.item != "unversioned")
            .map(|e| PathBuf::from(&e.path))
            .filter(|p| !p.is_dir())
            .collect();
        let mut parts = self.diffs_of(&versioned)?;
        for entry in selection {
            let path = PathBuf::from(&entry.path);
            let status = match change_kind(&entry) {
                Some(ChangeKind::Added | ChangeKind::Untracked) => "added",
                Some(ChangeKind::Deleted) => "deleted",
                Some(ChangeKind::Renamed) => "renamed",
                _ => "modified",
            };
            let patch = if path.is_dir() {
                String::new()
            } else if entry.item == "unversioned" {
                self.working_patch(Some(&entry), &path, encoding(&path)?)?
            } else {
                let part = parts.remove(&crate::cli::native_bytes(&self.rel(&path))?).unwrap_or_default();
                git_form(&decode(&part, encoding(&path)?))
            };
            let binary = patch.lines().any(|l| l.starts_with("Binary files "));
            let mut truncated = false;
            let diff = (!binary).then(|| {
                let mut patch = patch;
                truncated = truncate(&mut patch, budget);
                budget -= patch.len();
                patch
            });
            changes.push(PendingChange {
                old_path: entry.moved_from.as_ref().map(PathBuf::from),
                path,
                status,
                diff,
                truncated,
            });
        }
        Ok(changes)
    }

    fn files_added(&self, paths: &[PathBuf]) -> IdeResult<()> {
        self.update_created_paths(paths, true)
    }

    fn files_deleted(&self, paths: &[PathBuf]) -> IdeResult<()> {
        let entries = self.entries_of(paths)?;
        // Only what was committed: a file added or moved here and gone is shown deleted as it
        // is, and keeps its schedule for an Undo of the Delete (`svn delete` dropped it: an
        // undone delete of a moved file left its source deleted and the file unversioned).
        let missing = outermost(
            entries
                .iter()
                .filter(|e| e.item == "missing" && e.revision.is_some())
                .map(|e| PathBuf::from(&e.path))
                .collect(),
        );
        for chunk in missing.chunks(BATCH) {
            self.run(&[args(["delete", "--force"]), chunk.iter().map(|p| target(p)).collect()].concat())?;
        }
        Ok(())
    }

    fn file_moved(&self, from: &Path, to: &Path) -> IdeResult<()> {
        self.exclusively(|| self.record_move(from, to))
    }

    fn file_size_at(&self, path: &Path, rev: Option<&str>) -> IdeResult<Option<u64>> {
        self.size_at(path, &Rev::parse(rev))
    }

    fn nested_roots(&self) -> Vec<PathBuf> {
        self.externals().unwrap_or_default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn removing_a_link_to_a_folder_keeps_what_it_points_to() {
        let tmp = tempfile::tempdir().unwrap();
        let (real, link) = (tmp.path().join("real"), tmp.path().join("link"));
        std::fs::create_dir(&real).unwrap();
        std::fs::write(real.join("x.txt"), "kept").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&real, &link).unwrap();
        // A junction, which needs no privilege.
        #[cfg(windows)]
        assert!(
            std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .args([&link, &real])
                .status()
                .unwrap()
                .success()
        );
        remove(&link);
        assert!(link.symlink_metadata().is_err());
        assert_eq!(std::fs::read_to_string(real.join("x.txt")).unwrap(), "kept");
    }

    #[test]
    fn rewrites_svn_diffs_in_git_form() {
        // svn 1.15: a deletion, a modified copy, an unchanged move, a binary file.
        let svn = "Index: a.txt\n===================================================================\n--- a.txt\t(revision 7)\n+++ a.txt\t(nonexistent)\n@@ -1,2 +0,0 @@\n-t2\n--- x\ty\nIndex: kcopy.txt\n===================================================================\n--- kcopy.txt\t(.../k.txt)\t(revision 7)\n+++ kcopy.txt\t(.../kcopy.txt)\t(working copy)\n@@ -1 +1,2 @@\n k\n+more\nIndex: moved.txt\n===================================================================\nIndex: img.png\n===================================================================\nCannot display: file marked as a binary type.\nsvn:mime-type = application/octet-stream\n";
        assert_eq!(
            git_form(svn),
            "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-t2\n--- x\ty\ndiff --git a/kcopy.txt b/kcopy.txt\n--- a/kcopy.txt\n+++ b/kcopy.txt\n@@ -1 +1,2 @@\n k\n+more\ndiff --git a/img.png b/img.png\nBinary files a/img.png and b/img.png differ\n"
        );
    }

    fn entry(path: &str, item: &str, props: &str) -> StatusEntry {
        StatusEntry {
            path: path.into(),
            item: item.into(),
            props: props.into(),
            tree_conflicted: false,
            copied: false,
            switched: false,
            moved_from: None,
            moved_to: None,
            revision: None,
            lock: None,
            changelist: None,
            repos_item: None,
            repos_props: None,
            repos_revision: None,
            repos_author: String::new(),
            repos_time_ms: 0.0,
            repos_lock: None,
        }
    }

    #[test]
    fn a_recursive_commit_takes_only_the_selection() {
        // New folder `a` with x (chosen) and y (not); deleted folder `b`; `p` with a property change.
        let all = [
            entry("/w/a", "added", "none"),
            entry("/w/a/x.txt", "added", "none"),
            entry("/w/a/y.txt", "added", "none"),
            entry("/w/a/u.txt", "unversioned", "none"),
            entry("/w/b", "deleted", "none"),
            entry("/w/b/f.txt", "deleted", "none"),
            entry("/w/p", "normal", "modified"),
            entry("/w/p/m.txt", "modified", "none"),
        ];
        let paths = |list: &[&str]| list.iter().map(PathBuf::from).collect::<Vec<_>>();
        let err = recursive_commit_check(&paths(&["/w/a", "/w/a/x.txt", "/w/b"]), &all).unwrap_err();
        assert!(err.message.contains("/w/a/y.txt"), "{err:?}");
        let err = recursive_commit_check(&paths(&["/w/p", "/w/b"]), &all).unwrap_err();
        assert!(err.message.contains("/w/p/m.txt"), "{err:?}");
        // Unversioned files are never committed; the deleted folder's files are part of it.
        recursive_commit_check(&paths(&["/w/a", "/w/a/x.txt", "/w/a/y.txt", "/w/b"]), &all).unwrap();
        recursive_commit_check(&paths(&["/w/p", "/w/p/m.txt", "/w/b"]), &all).unwrap();
    }

    #[test]
    fn keeps_outermost_paths() {
        let paths = vec![PathBuf::from("/w/a/b"), PathBuf::from("/w/a"), PathBuf::from("/w/ab"), PathBuf::from("/w/a")];
        assert_eq!(outermost(paths), [PathBuf::from("/w/a"), PathBuf::from("/w/ab")]);
    }
}
