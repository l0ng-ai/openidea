use crate::{AgentEvent, AgentManager, AgentTask, Isolation, Shared, Task, config, worktree};
use ide_core::{IdeError, IdeResult, IpcPath, error::ErrorKind};
use ide_vcs::{LineHunk, Repo, diff_hunks};
use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::{
    Arc, Weak,
    atomic::{AtomicBool, Ordering},
};
use std::time::{Duration, Instant};

mod compat;
mod keep;
mod restored;
mod store;

#[derive(Clone, Copy, PartialEq)]
enum Author {
    Agent,
    Other,
}

fn advance(base: Option<&str>, before: &str, after: &str, author: Author) -> Option<String> {
    let base = base?;
    if author == Author::Agent || before == after {
        return Some(base.to_owned());
    }
    if before == base {
        return Some(after.to_owned());
    }
    let pending = diff_hunks(base, before);
    let mut lines: Vec<_> = base.split_inclusive('\n').collect();
    let new: Vec<_> = after.split_inclusive('\n').collect();
    for edit in diff_hunks(before, after).into_iter().rev() {
        let start = edit.old_start;
        let end = start + edit.old_lines;
        // Edits are in buffer coordinates. Only earlier hunks shift their position in the base.
        let mut offset = 0i64;
        let touches = pending.iter().any(|h| {
            let right = h.start + h.lines;
            if h.lines == 0 && start == end && start == h.start {
                return true;
            }
            if right <= start {
                offset += i64::from(h.old_lines) - i64::from(h.lines);
                return false;
            }
            start < right && end > h.start
        });
        if !touches {
            let from = (i64::from(start) + offset) as usize;
            let to = from.saturating_add(edit.old_lines as usize);
            let replacement = &new[edit.start as usize..(edit.start + edit.lines) as usize];
            if to <= lines.len() {
                lines.splice(from..to, replacement.iter().copied());
            }
        }
    }
    Some(lines.concat())
}

fn hunk_count(base: Option<&str>, current: &str) -> usize {
    diff_hunks(base.unwrap_or_default(), current).len()
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentReviewFile {
    pub path: IpcPath,
    pub revision: u32,
    pub hunks: u32,
    pub new_file: bool,
    /// A change still waits to learn who made it: the file cannot be decided on meanwhile.
    pub pending: bool,
    /// A new file no edit of the agent names: a command of the agent's likely made it, but
    /// someone else may have. Deleting it is confirmed apart.
    pub unconfirmed: bool,
}

/// A file as the client saw it when asking to change its queue entry.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
pub struct AgentReviewTarget {
    pub path: IpcPath,
    pub revision: u32,
}

/// What Keep accepts: a file as the client saw it, one hunk of it or all of them.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentReviewKeep {
    pub path: IpcPath,
    pub revision: u32,
    /// The hunk's first line and length, as `AgentReviewHunks` of `revision` gave them;
    /// `None`: every hunk of the file.
    pub hunk: Option<AgentReviewLines>,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, Type)]
pub struct AgentReviewLines {
    pub start: u32,
    pub lines: u32,
}

/// What Undo does to one file: `text` is what it expects there, `base` what it leaves (`None`:
/// the agent created the file, Undo deletes it).
pub struct ReviewUndo {
    pub path: PathBuf,
    pub base: Option<String>,
    pub text: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
pub struct AgentReviewHunks {
    pub revision: u32,
    pub pending: bool,
    pub hunks: Vec<LineHunk>,
}

struct File {
    /// An edit of the agent names it, or the IDE's own tool wrote it for the agent.
    confirmed: bool,
    hunks: u32,
    base: Option<String>,
    text: String,
    revision: u32,
}

#[derive(Clone, Copy, PartialEq)]
pub enum Origin {
    User,
    Disk,
    AgentTool,
    Ide,
    Save,
}

struct Edit {
    absent: bool,
    path: PathBuf,
    origin: Origin,
    before: String,
    after: String,
}

struct Turn {
    task: Weak<Task>,
    start: Arc<worktree::TurnStart>,
    dir: PathBuf,
    enabled: bool,
    seen: BTreeMap<PathBuf, String>,
    ignored_changed: bool,
    /// Which turn started later: its record of the files is the newer one.
    order: u64,
    /// The task's repositories: `start` names files relative to their base, which is not the
    /// project's for a task of a workspace member or of a repository below it.
    at: Option<Arc<worktree::TurnRepos>>,
    /// Each repository's ignore rules kept outside the working tree, by its root.
    rules: BTreeMap<PathBuf, IgnoreRules>,
}

/// The ignore files and what each held (`None`: the rules could not be read).
type IgnoreRules = Option<Vec<(PathBuf, Option<Vec<u8>>)>>;

fn ignore_rules(repo: &Repo) -> IgnoreRules {
    let files = repo.ignore_rule_files().ok()?;
    Some(files.into_iter().map(|file| (std::fs::read(&file).ok(), file)).map(|(text, file)| (file, text)).collect())
}

impl Turn {
    fn new(
        task: Weak<Task>,
        cwd: &Path,
        start: Arc<worktree::TurnStart>,
        dir: PathBuf,
        enabled: bool,
        order: u64,
    ) -> Self {
        let at = worktree::TurnRepos::of(cwd).ok().flatten().map(Arc::new);
        let rules =
            at.iter().flat_map(|at| &at.repos).map(|repo| (repo.root().to_owned(), ignore_rules(repo))).collect();
        Self { task, start, dir, enabled, seen: BTreeMap::new(), ignored_changed: false, order, at, rules }
    }

    /// The path as this turn's record names it.
    fn rel(&self, path: &Path) -> Option<String> {
        worktree::rel_in(&self.at.as_ref()?.base, path).ok()
    }
}

struct Pending {
    modified: Option<f64>,
    edit: Edit,
    since: Instant,
    enabled: BTreeSet<String>,
}

/// An open buffer with unsaved changes, as it last matched its file.
struct Unsaved {
    disk: String,
    /// The queue's base then; `None`: the file was not queued.
    base: Option<Option<String>>,
    /// What another writer put in the file since, and who it was: the buffer and the file
    /// differ until the user keeps one of them.
    outside: Option<(String, Option<Author>)>,
}

#[derive(Default)]
struct State {
    files: BTreeMap<PathBuf, File>,
    turns: BTreeMap<String, Turn>,
    background: BTreeSet<String>,
    commits: BTreeMap<PathBuf, Arc<Mutex<()>>>,
    heads: BTreeMap<PathBuf, Option<String>>,
    /// How each repository is known again after a restart. Not dropped with `heads` after a
    /// broken turn: the next write must still carry it.
    repos: BTreeMap<PathBuf, store::Mark>,
    pending: Vec<Pending>,
    deleted: BTreeSet<PathBuf>,
    unsaved: BTreeMap<PathBuf, Unsaved>,
    revision: u32,
    removed: restored::Memory,
    started: u64,
    /// What the store was last asked to write for.
    stamp: Stamp,
}

/// Changes of the queue worth writing down show in one of these.
type Stamp = (u32, bool, BTreeMap<PathBuf, Option<String>>, usize);

type Setting = Arc<dyn Fn() -> bool + Send + Sync>;

type DocumentHook = Arc<dyn Fn(bool) -> BTreeSet<PathBuf> + Send + Sync>;

#[derive(Default)]
pub(super) struct Queue {
    active: AtomicBool,
    timer: AtomicBool,
    documents: Mutex<Option<DocumentHook>>,
    /// Settings › Agents › "Review edits in the editor"; off until the host says where to read it.
    setting: RwLock<Option<Setting>>,
    edits: Mutex<Vec<Edit>>,
    state: Mutex<State>,
    /// `None` until the queue of the project's store is read.
    store: Mutex<Option<store::Store>>,
    save_due: AtomicBool,
}

fn read(path: &Path) -> Option<String> {
    let meta = std::fs::symlink_metadata(path).ok()?;
    if !meta.is_file() || meta.len() > worktree::SAVED_MAX {
        return None;
    }
    let loaded = ide_vfs::load_text_bounded(path, None, worktree::SAVED_MAX as usize).ok()?;
    (!loaded.binary && !loaded.too_large).then(|| loaded.text.replace("\r\n", "\n"))
}

impl Shared {
    /// Whether what the task's agent writes now goes to review: the user's setting, the task's
    /// mode and its checkout, all as they are at this moment.
    pub(super) fn reviewed(&self, task: &AgentTask) -> bool {
        let wanted = self.review.setting.read().clone();
        task.isolation == Isolation::Local
            && wanted.is_some_and(|wanted| wanted())
            && config::reviewable(&self.base_id(&task.provider), &task.config)
    }
}

impl State {
    /// Whether document edits still matter to the queue.
    fn active(&self) -> bool {
        !self.files.is_empty()
            || self.turns.values().any(|t| t.enabled)
            || !self.pending.is_empty()
            || !self.removed.is_empty()
            || self.unsaved.values().any(|u| u.outside.is_some())
    }

    fn waits(&self, path: &Path) -> bool {
        self.conflicts(path) || self.pending.iter().any(|p| p.edit.path == path)
    }

    fn conflicts(&self, path: &Path) -> bool {
        self.unsaved.get(path).is_some_and(|u| u.outside.is_some())
    }

    /// The queued files with a change waiting to learn who made it.
    fn waiting(&self) -> BTreeSet<PathBuf> {
        self.files.keys().filter(|p| self.waits(p)).cloned().collect()
    }

    fn list(&self) -> Vec<AgentReviewFile> {
        self.files
            .iter()
            .filter(|(p, _)| !self.deleted.contains(*p))
            .map(|(path, f)| AgentReviewFile {
                path: IpcPath(path.clone()),
                revision: f.revision,
                new_file: f.base.is_none(),
                hunks: f.hunks,
                pending: self.waits(path),
                unconfirmed: f.base.is_none() && !f.confirmed,
            })
            .collect()
    }

    fn put(&mut self, path: PathBuf, base: Option<String>, text: String) {
        if self.files.get(&path).is_some_and(|f| f.base == base && f.text == text) {
            return;
        }
        self.revision = self.revision.wrapping_add(1);
        let hunks = hunk_count(base.as_deref(), &text) as u32;
        if hunks == 0 {
            self.files.remove(&path);
        } else {
            let confirmed = self.files.get(&path).is_some_and(|f| f.confirmed);
            self.files.insert(path, File { confirmed, base, text, hunks, revision: self.revision });
        }
    }

    fn ide_wrote(&mut self, path: PathBuf) {
        let Some(text) = read(&path) else { return };
        self.pending.retain(|p| p.edit.path != path);
        for turn in self.turns.values_mut() {
            turn.seen.insert(path.clone(), text.clone());
        }
        match self.files.get(&path) {
            // Over a file the agent created: what is there now is not its to delete.
            Some(file) if file.base.is_none() => {
                self.files.remove(&path);
                self.revision = self.revision.wrapping_add(1);
            }
            Some(_) => self.change(path, None, text, Author::Other),
            None => {}
        }
    }

    fn stamp(&self) -> Stamp {
        let mid_turn = !self.background.is_empty() || self.turns.values().any(|t| t.enabled);
        (self.revision, mid_turn, self.heads.clone(), self.unsaved.len())
    }

    fn confirm(&mut self, path: &Path) {
        if let Some(file) = self.files.get_mut(path)
            && !file.confirmed
        {
            file.confirmed = true;
            self.revision = self.revision.wrapping_add(1);
            file.revision = self.revision;
        }
    }

    /// Takes the mark off the new files an edit card names by now.
    fn confirm_reported(&mut self) {
        if !self.files.values().any(|f| f.base.is_none() && !f.confirmed) {
            return;
        }
        let mut named = Vec::new();
        for turn in self.turns.values() {
            let Some(task) = turn.task.upgrade() else { continue };
            let (cwd, _, _) = task.last_turn();
            named.extend(task.reported_turn_files(&cwd, &cwd).into_iter().map(|rel| cwd.join(rel)));
        }
        for path in named {
            self.confirm(&path);
        }
    }

    fn change(&mut self, path: PathBuf, before: Option<&str>, after: String, author: Author) {
        let previous = self.files.get(&path).map(|f| (f.base.clone(), f.text.clone()));
        let current = previous.as_ref().map_or(before.unwrap_or_default(), |(_, text)| text).to_owned();
        let restored = if author == Author::Agent { None } else { self.removed.restore(&path, &current, &after) };
        self.removed.follow(&path, &current, &after);
        let confirmed = self.files.get(&path).is_some_and(|f| f.confirmed);
        let returned = restored.as_ref().and_then(|r| r.new_file);
        let base = match (&previous, &restored) {
            (_, Some(restored)) if restored.new_file.is_some() => None,
            (Some((base, _)), restored) => {
                let rest = restored.as_ref().map_or(after.as_str(), |r| &r.rest);
                advance(base.as_deref(), &current, rest, author)
            }
            // The file had left the queue: everything but the returned hunks is accepted.
            (None, Some(restored)) => Some(restored.rest.clone()),
            (None, None) if author == Author::Agent => before.map(str::to_owned),
            (None, None) => return,
        };
        if let Some((old, _)) = &previous
            && author != Author::Agent
        {
            self.removed.record(&path, old.as_deref(), &current, &after, confirmed);
        }
        self.put(path.clone(), base, after);
        if returned == Some(true) {
            self.confirm(&path);
        }
    }

    /// A queued new file is gone from disk (Redo of an Undo, the user's delete): should the
    /// same text come back, it is the agent's again, with what was known of its author.
    fn forget_deleted(&mut self, path: &Path) {
        if let Some(file) = self.files.remove(path)
            && file.base.is_none()
        {
            self.removed.record(path, None, &file.text, "", file.confirmed);
            for turn in self.turns.values_mut() {
                turn.seen.remove(path);
            }
        }
    }

    fn attribute(&self, path: &Path, enabled: &BTreeSet<String>, tool: bool, modified: Option<f64>) -> Option<Author> {
        let mut reported = Vec::new();
        let mut likely = tool;

        for (id, turn) in &self.turns {
            let Some(task) = turn.task.upgrade() else { continue };
            let (cwd, _, _) = task.last_turn();
            if task.reported_turn_files(&cwd, &cwd).iter().any(|rel| cwd.join(rel) == path) {
                reported.push(id);
            }
            let state = task.state.lock();
            let entries = &state.history.conversation.main.entries;
            let windows = crate::turn_starts(entries).last().and_then(|&i| {
                let crate::AgentEntry::User { sent_ms, .. } = &entries[i] else { return None };
                crate::unreported_writes(&entries[i..], *sent_ms)
            });
            likely |= windows.zip(modified).is_none_or(|(w, m)| !w.written_by_others(m, crate::now_ms()));
        }
        let on = if let [id] = reported.as_slice() { enabled.contains(*id) } else { !enabled.is_empty() };
        if !on {
            Some(Author::Other)
        } else if likely || !reported.is_empty() {
            Some(Author::Agent)
        } else {
            None
        }
    }

    fn edit(&mut self, edit: Edit) {
        if edit.origin == Origin::Disk && self.turns.values().any(|turn| turn.seen.get(&edit.path) == Some(&edit.after))
        {
            return;
        }
        for turn in self.turns.values_mut() {
            turn.seen.insert(edit.path.clone(), edit.after.clone());
        }
        match edit.origin {
            Origin::User => {
                // The first edit of a clean buffer: what it held is what the file held. The
                // file itself may have moved on by the time this runs.
                let base = self.files.get(&edit.path).map(|f| f.base.clone());
                self.unsaved.entry(edit.path.clone()).or_insert_with(|| Unsaved {
                    disk: edit.before.clone(),
                    base,
                    outside: None,
                });
            }
            Origin::Save => {
                self.unsaved.remove(&edit.path);
                return;
            }
            Origin::Disk => {
                if let Some(unsaved) = self.unsaved.remove(&edit.path)
                    && unsaved.disk != edit.before
                {
                    return self.reload(edit, unsaved);
                }
            }
            Origin::AgentTool | Origin::Ide => {}
        }
        let enabled = self.turns.iter().filter(|(_, t)| t.enabled).map(|(id, _)| id.clone()).collect();
        let modified = (edit.origin == Origin::Disk)
            .then(|| std::fs::metadata(&edit.path).ok().map(|m| ide_vfs::mtime_ms(&m)))
            .flatten();
        let author = if matches!(edit.origin, Origin::Disk | Origin::AgentTool) {
            self.attribute(&edit.path, &enabled, edit.origin == Origin::AgentTool, modified)
        } else {
            Some(Author::Other)
        };
        if author.is_none() || self.pending.iter().any(|p| p.edit.path == edit.path) {
            self.pending.push(Pending { edit, modified, since: Instant::now(), enabled });
        } else if let Some(author) = author {
            let tool = (edit.origin == Origin::AgentTool).then(|| edit.path.clone());
            self.change(edit.path, (!edit.absent).then_some(edit.before.as_str()), edit.after, author);
            if let Some(path) = tool {
                self.confirm(&path);
            }
        }
    }

    /// The user gave up an unsaved buffer for what the file holds: the change is the file's,
    /// from what it held when the buffer last matched it.
    fn reload(&mut self, edit: Edit, unsaved: Unsaved) {
        match unsaved.base {
            Some(base) => self.put(edit.path.clone(), base, unsaved.disk.clone()),
            None => {
                self.files.remove(&edit.path);
            }
        }
        if edit.after == unsaved.disk {
            return;
        }
        // Attributed when it was written, while the turn's records were at hand.
        let author = match unsaved.outside {
            Some((text, Some(author))) if text == edit.after => author,
            _ => {
                let enabled = self.turns.iter().filter(|(_, t)| t.enabled).map(|(id, _)| id.clone()).collect();
                let modified = std::fs::metadata(&edit.path).ok().map(|m| ide_vfs::mtime_ms(&m));
                self.attribute(&edit.path, &enabled, false, modified).unwrap_or(Author::Other)
            }
        };
        self.change(edit.path, Some(&unsaved.disk), edit.after, author);
    }

    /// Notes what was written under an unsaved buffer: the queue keeps the buffer's text until
    /// the user chooses a version.
    fn written_under(&mut self, path: &Path) {
        let enabled = self.turns.iter().filter(|(_, t)| t.enabled).map(|(id, _)| id.clone()).collect();
        let modified = std::fs::metadata(path).ok().map(|m| ide_vfs::mtime_ms(&m));
        let author = self.attribute(path, &enabled, false, modified);
        let Some(unsaved) = self.unsaved.get_mut(path) else { return };
        let Some(text) = read(path) else { return };
        if text == unsaved.disk {
            unsaved.outside = None;
        } else if unsaved.outside.as_ref().is_none_or(|(seen, _)| *seen != text) {
            unsaved.outside = Some((text, author));
        }
    }

    fn flush(&mut self, finish: bool) {
        for pending in std::mem::take(&mut self.pending) {
            let e = &pending.edit;
            let author = match e.origin {
                Origin::Disk | Origin::AgentTool => {
                    self.attribute(&e.path, &pending.enabled, e.origin == Origin::AgentTool, pending.modified)
                }
                _ => Some(Author::Other),
            };
            if !finish
                && (author.is_none() && pending.since.elapsed() < Duration::from_secs(2)
                    || self.pending.iter().any(|p| p.edit.path == e.path))
            {
                self.pending.push(pending);
                continue;
            }
            let e = pending.edit;
            let tool = (e.origin == Origin::AgentTool).then(|| e.path.clone());
            self.change(e.path, (!e.absent).then_some(e.before.as_str()), e.after, author.unwrap_or(Author::Other));
            if let Some(path) = tool {
                self.confirm(&path);
            }
        }
    }
}

/// What `turn` recorded of `path`: `None` when it covers no such path, `Some(None)` when what
/// was there is unknown, `Some(Some(None))` when there was no file.
fn original(turn: &Turn, path: &Path) -> Option<Option<Option<String>>> {
    let at = turn.at.as_deref()?;
    let rel = turn.rel(path)?;
    let repo = at.owner(path)?;
    // A repository below that the turn did not list tracks files this record knows nothing of.
    let unlisted = path.ancestors().skip(1).take_while(|dir| *dir != repo.root()).any(|dir| dir.join(".git").exists());
    Some(if unlisted { None } else { recorded(at, turn, repo, &rel, path) })
}

fn recorded(at: &worktree::TurnRepos, turn: &Turn, repo: &Repo, rel: &str, path: &Path) -> Option<Option<String>> {
    if turn.start.unknown.contains(rel) {
        return None;
    }
    let entry = worktree::at_turn_start(at, rel, &turn.start, &turn.dir).ok()?;
    if let Some(entry) = entry {
        if entry.is_link() || entry.bytes.len() as u64 > worktree::SAVED_MAX || ide_vfs::looks_binary(&entry.bytes) {
            return None;
        }
        return Some(Some(worktree::decode(path, &entry.bytes).replace("\r\n", "\n")));
    }
    if worktree::existed_at_turn_start(at, rel, &turn.start).ok()? {
        return None;
    }
    // Not listed and not committed: new, unless it was only hidden from Git then.
    if !turn.start.before.contains_key(rel) {
        let rules = turn.rules.get(repo.root())?;
        if turn.ignored_changed
            || worktree::is_regenerated(rel)
            || repo.review_ignored(path).ok()?
            || rules.is_none()
            || *rules != ignore_rules(repo)
        {
            return None;
        }
    }
    Some(None)
}

/// The file as it was before the turns (`Some(None)`: there was none, `None`: unknown).
fn before_turns(turns: &BTreeMap<String, Turn>, path: &Path) -> Option<Option<String>> {
    let mut newest: Vec<_> = turns.values().collect();
    newest.sort_by_key(|t| std::cmp::Reverse(t.order));
    let records: Vec<_> = newest.into_iter().filter_map(|t| original(t, path)).collect();
    // An older text stands for nothing once a later turn could not tell what was there.
    match records.first()?.as_ref()? {
        Some(text) => Some(Some(text.clone())),
        // Undo deletes a file that was not there: every turn has to agree that it was not.
        None => records.iter().all(|r| *r == Some(None)).then_some(None),
    }
}

fn committed_base(base: &str, current: &str, old: &str, new: &str) -> String {
    if old == new {
        return base.to_owned();
    }
    if new == current && old == base {
        return current.to_owned();
    }
    let changes = diff_hunks(old, new);
    let remaining = diff_hunks(new, current);
    let mut previous = None;
    let mut result: Vec<_> = base.split_inclusive('\n').collect();
    let text: Vec<_> = current.split_inclusive('\n').collect();
    for h in diff_hunks(base, current).into_iter().rev() {
        let start = h.old_start as usize;
        if h.lines == 0
            && let Some(rest) = remaining.iter().find(|r| r.lines == 0 && r.start == h.start)
        {
            // Both deletions share a gap in the current text. Only the lines
            // removed from the previous version of that gap were committed.
            let prior = previous.get_or_insert_with(|| diff_hunks(old, current));
            if prior.iter().any(|p| p.lines == 0 && p.start == h.start && p.old_text == h.old_text) {
                let mut deleted = h.old_text.split_inclusive('\n');
                if rest.old_text.split_inclusive('\n').all(|line| deleted.any(|d| d == line)) {
                    result.splice(start..start + h.old_lines as usize, rest.old_text.split_inclusive('\n'));
                }
            }
            continue;
        }
        let mut accepted = Vec::new();
        // A line already present in the previous commit stays pending, even on amend.
        for line in h.start..h.start + h.lines.max(1) {
            let mut mapped = i64::from(line);
            let mut present = true;
            for r in &remaining {
                if r.start + r.lines <= line {
                    mapped += i64::from(r.old_lines) - i64::from(r.lines);
                } else if r.start <= line {
                    present = false;
                }
            }
            if present
                && changes.iter().any(|c| {
                    let start = i64::from(c.start);
                    if h.lines == 0 {
                        // A replacement at the gap may only change its neighbour.
                        let removed: Vec<_> = c.old_text.split_inclusive('\n').collect();
                        let deleted = &result[h.old_start as usize..(h.old_start + h.old_lines) as usize];
                        mapped >= start
                            && mapped <= start + i64::from(c.lines)
                            && removed.windows(deleted.len()).any(|lines| lines == deleted)
                    } else {
                        mapped >= start && mapped < start + i64::from(c.lines)
                    }
                })
            {
                accepted.push(line);
            }
        }
        // Base lines the commit left in `HEAD`: with sides of unequal length, which new line
        // stands for which old one is unknown, so these are not given up.
        let kept: Vec<_> = result[start..start + h.old_lines as usize]
            .iter()
            .copied()
            .filter(|line| h.old_lines != h.lines && new.split_inclusive('\n').any(|n| n == *line))
            .collect();
        if accepted.len() == h.lines.max(1) as usize {
            let replacement = text[h.start as usize..(h.start + h.lines) as usize].iter().copied();
            // Those the working text no longer has are a removal still to decide on.
            let removed = kept
                .into_iter()
                .filter(|line| remaining.iter().any(|r| r.old_text.split_inclusive('\n').any(|gone| gone == *line)));
            let replacement: Vec<_> = replacement.chain(removed).collect();
            result.splice(start..start + h.old_lines as usize, replacement);
        } else {
            for line in accepted.into_iter().rev() {
                let offset = line - h.start;
                if offset < h.old_lines && !kept.contains(&result[start + offset as usize]) {
                    result[start + offset as usize] = text[line as usize];
                } else {
                    result.insert(start + (offset.min(h.old_lines)) as usize, text[line as usize]);
                }
            }
        }
    }
    result.concat()
}

impl State {
    fn head(&mut self, repo: &Repo) {
        if self.commits.get(repo.root()).is_some_and(|gate| gate.is_locked()) {
            return;
        }
        let Ok((_, head)) = repo.head() else { return };
        self.apply_head(repo, head, false);
    }

    fn apply_head(&mut self, repo: &Repo, head: Option<String>, ide: bool) {
        let root = ide_core::canonicalize(repo.root()).unwrap_or_else(|_| repo.root().to_owned());
        self.repos.insert(root, store::Mark::of(repo, head.clone()));
        let Some(old) = self.heads.insert(repo.root().to_owned(), head.clone()) else { return };
        if old == head {
            return;
        }
        let operation = repo.head_operation(old.as_deref(), head.as_deref());
        let moved = !ide
            && operation
                .as_deref()
                .is_some_and(|s| ["checkout", "reset", "pull", "rebase", "merge"].iter().any(|p| s.starts_with(p)));
        if moved {
            if let (Some(a), Some(b)) = (&old, &head)
                && let Ok(files) = repo.diff_revisions(a, b)
            {
                for file in files {
                    let path = repo.root().join(file.path);
                    if self.unsaved.contains_key(&path) {
                        continue;
                    }
                    let Some(text) = read(&path) else { continue };
                    if repo
                        .file_bytes_at(&path, Some(b))
                        .ok()
                        .flatten()
                        .is_some_and(|bytes| worktree::decode(&path, &bytes).replace("\r\n", "\n") == text)
                    {
                        self.pending.retain(|p| p.edit.path != path);
                        for turn in self.turns.values_mut() {
                            turn.seen.insert(path.clone(), text.clone());
                        }
                        if let Some(file) = self.files.get(&path) {
                            // A checkout can carry an unchanged hunk while replacing other lines.
                            let base = advance(file.base.as_deref(), &file.text, &text, Author::Other);
                            let Ok(previous) = repo.file_bytes_at(&path, Some(a)) else { continue };
                            let previous = worktree::decode(&path, &previous.unwrap_or_default()).replace("\r\n", "\n");
                            let next = committed_base(base.as_deref().unwrap_or_default(), &text, &previous, &text);
                            self.put(path, (base.is_some() || !next.is_empty()).then_some(next), text);
                        }
                    }
                }
            }
            return;
        }
        if !ide && (!self.turns.is_empty() || !self.background.is_empty()) {
            return;
        }
        let Some(new) = head else { return };
        for path in self.files.keys().cloned().collect::<Vec<_>>() {
            if !path.starts_with(repo.root()) {
                continue;
            }
            let version = |rev: &str| {
                repo.file_bytes_at(&path, Some(rev))
                    .map(|bytes| worktree::decode(&path, &bytes.unwrap_or_default()).replace("\r\n", "\n"))
            };
            let Ok(before) = old.as_deref().map(version).transpose() else { continue };
            let Ok(after) = version(&new) else { continue };
            let f = &self.files[&path];
            let base = f.base.as_deref().unwrap_or_default();
            let next = committed_base(base, &f.text, &before.unwrap_or_default(), &after);
            if next != base {
                self.put(path, Some(next), f.text.clone());
            }
        }
    }

    fn scan(&mut self, at: &worktree::TurnRepos, paths: &[PathBuf], full: bool, open: &BTreeSet<PathBuf>) {
        let mut candidates: BTreeSet<_> = self.files.keys().cloned().collect();
        // Ignore rules can expose old files in the same watcher batch as a new path.
        let mut scoped = paths.to_vec();
        if !full {
            let folders: BTreeSet<_> = paths
                .iter()
                .flat_map(|path| path.ancestors().skip(1).take_while(move |dir| dir.starts_with(&at.base)))
                .collect();
            scoped.extend(folders.into_iter().map(|dir| dir.join(".gitignore")));
        }
        candidates.extend(self.removed.paths().filter(|p| full || paths.contains(*p)).cloned());
        for turn in self.turns.values_mut() {
            let Some(task) = turn.task.upgrade() else { continue };
            let (cwd, _, _) = task.last_turn();
            let changed = if full {
                worktree::changed_in_turn(&cwd, &turn.start)
            } else {
                worktree::changed_in_turn_scoped(
                    &cwd,
                    &turn.start,
                    &mut turn.start.before.clone(),
                    &mut BTreeMap::new(),
                    &scoped,
                    &[],
                    None,
                )
            };
            if let Ok((_, changed)) = changed
                && let Some(own) = &turn.at
            {
                turn.ignored_changed |= changed.iter().any(|p| p == ".gitignore" || p.ends_with("/.gitignore"));
                candidates.extend(changed.into_iter().map(|p| own.base.join(p)));
            }
            candidates.extend(task.reported_turn_files(&cwd, &at.base).into_iter().map(|p| at.base.join(p)));
        }
        let missing: Vec<_> = candidates.iter().filter(|p| matches!(p.try_exists(), Ok(false))).cloned().collect();
        for path in &missing {
            if self.files.contains_key(path) && self.deleted.insert(path.clone()) {
                self.revision = self.revision.wrapping_add(1);
            }
        }
        // A buffer closed without saving was given up.
        self.unsaved.retain(|path, _| open.contains(path));
        for path in candidates {
            if self.unsaved.contains_key(&path) {
                self.written_under(&path);
                continue;
            }
            if open.contains(&path) || missing.contains(&path) || at.owner(&path).is_none() {
                continue;
            }
            if !ide_core::canonicalize(&path).is_ok_and(|canonical| canonical.starts_with(&at.base)) {
                continue;
            }
            let Some(text) = read(&path) else { continue };
            if self.deleted.remove(&path) {
                self.revision = self.revision.wrapping_add(1);
            }
            if self.turns.values().any(|t| t.seen.get(&path) == Some(&text)) {
                continue;
            }
            let mut prior = self.files.get(&path).map(|f| Some(f.text.clone()));
            if prior.is_none() {
                prior = self.removed.text(&path).map(|text| Some(text.to_owned()));
            }
            if prior.is_none() {
                prior = self.turns.values().find_map(|t| t.seen.get(&path).cloned().map(Some));
            }
            if prior.is_none() {
                if self.turns.values().any(|t| t.rel(&path).is_some_and(|rel| t.start.unknown.contains(&rel))) {
                    continue;
                }
                prior = before_turns(&self.turns, &path);
            }
            if prior == Some(None) {
                let source = missing.iter().find(|p| self.files.get(*p).is_some_and(|f| similar(&f.text, &text)));
                if let Some(old) = source
                    && let Some(mut file) = self.files.remove(old)
                {
                    self.deleted.remove(old);
                    prior = Some(Some(file.text.clone()));
                    self.revision = self.revision.wrapping_add(1);
                    file.revision = self.revision;
                    self.files.insert(path.clone(), file);
                } else if let [old] = missing.as_slice()
                    && let Some(Some(base)) = before_turns(&self.turns, old)
                    && similar(&base, &text)
                {
                    prior = Some(Some(base));
                }
            }
            let Some(before) = prior else {
                tracing::warn!("unknown review baseline for {}", path.display());
                continue;
            };
            if before.as_ref() == Some(&text) {
                continue;
            }
            self.edit(Edit {
                path,
                origin: Origin::Disk,
                absent: before.is_none(),
                before: before.unwrap_or_default(),
                after: text,
            });
        }
    }
}

/// The files at or under `path`, by the names the queue knows them by.
fn files_under(path: &Path) -> Vec<PathBuf> {
    let mut left = vec![ide_core::canonicalize(path).unwrap_or_else(|_| path.to_owned())];
    let mut files = Vec::new();
    while let Some(path) = left.pop() {
        match std::fs::read_dir(&path) {
            Ok(entries) => left.extend(entries.flatten().map(|e| e.path())),
            Err(_) => files.push(path),
        }
    }
    files
}

fn similar(a: &str, b: &str) -> bool {
    let changed: usize = diff_hunks(a, b).iter().map(|h| (h.lines + h.old_lines) as usize).sum();
    changed * 2 <= a.lines().count() + b.lines().count()
}

// ACP notifications and session teardown are synchronous. The next notification
// must not overtake the disk or HEAD sample at this boundary.
fn ordered_update(update: impl FnOnce()) {
    if tokio::runtime::Handle::try_current()
        .is_ok_and(|h| h.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread)
    {
        tokio::task::block_in_place(update);
    } else {
        update();
    }
}

impl Shared {
    fn flush_review(self: &Arc<Self>) {
        self.review_update(|_| {});
    }

    fn review_update<T>(self: &Arc<Self>, action: impl FnOnce(&mut State) -> T) -> T {
        let mut state = self.review.state.lock();
        let (revision, waiting) = (state.revision, state.waiting());
        let edits = std::mem::take(&mut *self.review.edits.lock());
        for mut edit in edits {
            // A document keeps the path it was opened by; the queue knows files by their real
            // one. Resolved here: the observer runs under the document's lock.
            if let Ok(real) = ide_core::canonicalize(&edit.path) {
                edit.path = real;
            }
            if edit.path.starts_with(&self.paths.project_root) {
                state.edit(edit);
            }
        }
        state.flush(false);
        let result = action(&mut state);
        state.confirm_reported();
        if let Some(first) = state.pending.first()
            && !self.review.timer.swap(true, Ordering::AcqRel)
        {
            let wait = Duration::from_secs(2).saturating_sub(first.since.elapsed());
            let weak = Arc::downgrade(self);
            self.runtime.spawn(async move {
                tokio::time::sleep(wait).await;
                if let Some(shared) = weak.upgrade() {
                    shared.review.timer.store(false, Ordering::Release);
                    let runtime = shared.runtime.clone();
                    runtime.spawn_blocking(move || shared.flush_review());
                }
            });
        }
        // Waiting for an author changes what can be done with a file, not its revision.
        let dirty = revision != state.revision || waiting != state.waiting();
        if state.turns.is_empty() && state.files.is_empty() && !state.commits.values().any(|gate| gate.is_locked()) {
            state.unsaved.retain(|_, u| u.outside.is_some());
            state.heads.clear();
            state.repos.clear();
        }
        let active = state.active();
        self.review.active.store(active, Ordering::Release);
        let files = dirty.then(|| state.list());
        let stamp = state.stamp();
        let unwritten = stamp != state.stamp;
        state.stamp = stamp;
        drop(state);
        if unwritten && !self.review.save_due.swap(true, Ordering::AcqRel) {
            let weak = Arc::downgrade(self);
            self.runtime.spawn(async move {
                tokio::time::sleep(Duration::from_millis(500)).await;
                if let Some(shared) = weak.upgrade() {
                    shared.review.save_due.store(false, Ordering::Release);
                    let runtime = shared.runtime.clone();
                    runtime.spawn_blocking(move || shared.save_review());
                }
            });
        }
        if let Some(files) = files {
            self.emit(AgentEvent::Review { files });
        }
        result
    }

    /// Writes the queue down now: at a turn's ends and after a decision nothing may be lost.
    pub(super) fn save_review(&self) {
        // Held across the snapshot: a later one must not be written first.
        let mut store = self.review.store.lock();
        let Some(store) = store.as_mut() else { return };
        let saved = self.review.state.lock().saved();
        if let Err(error) = store.write(&saved) {
            tracing::warn!(%error, "cannot save the review queue");
        }
    }

    /// Takes back the queue the project's store holds.
    pub(super) fn load_review(&self) {
        let root = &self.paths.project_root;
        let root = ide_core::canonicalize(root).unwrap_or_else(|_| root.clone());
        let mut store = store::Store::new(self.paths.store_dir.join("review"), root);
        if let Some(saved) = store.read() {
            let mut state = self.review.state.lock();
            state.restore(saved);
            state.stamp = state.stamp();
            self.review.active.store(state.active(), Ordering::Release);
        }
        *self.review.store.lock() = Some(store);
    }

    fn reconcile(self: &Arc<Self>, paths: &[PathBuf], full: bool, action: impl FnOnce(&mut State)) {
        if !crate::git_enabled(self) {
            return;
        }
        let root = &self.paths.project_root;
        let known = crate::known_repos(self, root);
        let git = self.git_executable.read().as_ref().and_then(|hook| hook());
        ide_vcs::with_git_executable(git.as_deref(), || {
            worktree::with_known_repos(known, || {
                let Ok(Some(at)) = worktree::TurnRepos::of(root) else { return };
                let documents = self.review.documents.lock().clone();
                let open = documents.filter(|_| full || !paths.is_empty()).map(|sync| sync(full)).unwrap_or_default();
                self.review_update(|state| {
                    for repo in &at.repos {
                        state.head(repo);
                    }
                    if full || !paths.is_empty() {
                        state.scan(&at, paths, full, &open);
                    }
                    // The turn that ends here is the one whose cards name the files.
                    state.confirm_reported();
                    action(state);
                    if state.turns.is_empty() {
                        for path in std::mem::take(&mut state.deleted) {
                            state.forget_deleted(&path);
                        }
                    }
                });
            })
        });
    }

    pub(super) fn review_changed(self: &Arc<Self>, paths: &[PathBuf], full: bool) {
        if !self.review.active.load(Ordering::Acquire) {
            return;
        }
        let shared = self.clone();
        let paths = paths.to_vec();
        self.runtime.spawn_blocking(move || shared.reconcile(&paths, full, |_| {}));
    }

    pub(super) fn review_mode(self: &Arc<Self>, id: &str, on: bool) {
        if !on && !self.review.active.load(Ordering::Acquire) {
            return;
        }
        ordered_update(|| {
            if self.review.state.lock().turns.get(id).is_some_and(|t| t.enabled != on) {
                self.reconcile(&[], true, |state| {
                    if let Some(turn) = state.turns.get_mut(id) {
                        turn.enabled = on;
                    }
                });
            }
        });
    }

    pub(super) fn review_rollback(self: &Arc<Self>, paths: &[PathBuf]) {
        if !self.review.active.load(Ordering::Acquire) {
            return;
        }
        self.review_update(|state| {
            for path in paths {
                if state.unsaved.contains_key(path) {
                    state.written_under(path);
                } else if let Some(text) = read(path) {
                    state.edit(Edit {
                        path: path.clone(),
                        origin: Origin::Ide,
                        absent: false,
                        before: String::new(),
                        after: text,
                    });
                } else if matches!(path.try_exists(), Ok(false)) && state.files.remove(path).is_some() {
                    state.revision = state.revision.wrapping_add(1);
                }
            }
        });
    }
}

impl Task {
    /// The files the turn's edit cards name, its subagents' included, relative to the checkout at
    /// `cwd`. The paths stay as reported: the queue is keyed by them, not by claim keys.
    fn reported_turn_files(&self, cwd: &Path, base_root: &Path) -> BTreeSet<String> {
        let state = self.state.lock();
        let conversation = &state.history.conversation;
        let mut reported = BTreeSet::new();
        let Some(start) = crate::turn_starts(&conversation.main.entries).last().copied() else { return reported };
        crate::walk_turn_entries(conversation, start, |entry| {
            let crate::AgentEntry::Tool { kind, locations, diffs, status, .. } = entry else { return };
            if *status == crate::AgentToolStatus::Failed {
                return;
            }
            let locations = if crate::is_edit_tool_kind(kind) { locations.as_slice() } else { &[] };
            for path in diffs.iter().map(|d| &d.path.0).chain(locations.iter().map(|l| &l.0)) {
                if let Ok(rel) = worktree::rel_in(base_root, &worktree::normalize_lexical(&cwd.join(path))) {
                    reported.insert(rel);
                }
            }
        });
        reported
    }

    pub(super) async fn sync_review_mode(&self) -> IdeResult<()> {
        let next = self.state.lock().snapshot();
        let shared = self.shared.clone();
        crate::blocking(move || {
            shared.review_mode(&next.id, shared.reviewed(&next));
            Ok(())
        })
        .await
    }

    pub(super) async fn review_turn(self: &Arc<Self>, start: bool) {
        if self.state.lock().task.isolation != Isolation::Local {
            return;
        }
        let task = self.clone();
        let _ = crate::blocking(move || {
            let (cwd, checkpoint, dir) = task.last_turn();
            let active = task.shared.review.active.load(Ordering::Acquire);
            let next = task.state.lock().snapshot();
            let enabled = start && task.shared.reviewed(&next);
            let update = |state: &mut State| {
                if start {
                    if let Some(checkpoint) = checkpoint {
                        state.started += 1;
                        let turn = Turn::new(Arc::downgrade(&task), &cwd, checkpoint, dir, enabled, state.started);
                        state.turns.insert(task.id.clone(), turn);
                    }
                } else {
                    state.flush(true);
                    state.turns.remove(&task.id);
                }
            };
            // Even a disabled turn may switch mode later or overlap another task.
            if active || enabled {
                task.shared.reconcile(&[], !start, update);
            } else {
                task.shared.review_update(update);
            }
            task.shared.save_review();
            Ok(())
        })
        .await;
    }

    pub(super) fn review_background(&self) {
        let task = self.state.lock();
        if task.task.isolation != Isolation::Local {
            return;
        }
        let background = !task.task.background.is_empty();
        drop(task);
        let update = |state: &mut State| {
            if background {
                state.background.insert(self.id.clone());
            } else {
                state.background.remove(&self.id);
            }
        };
        ordered_update(|| {
            if self.shared.review.active.load(Ordering::Acquire) {
                self.shared.reconcile(&[], false, update);
            } else {
                self.shared.review_update(update);
            }
        });
    }
}

impl AgentManager {
    pub fn set_review_setting_hook(&self, wanted: impl Fn() -> bool + Send + Sync + 'static) {
        *self.shared.review.setting.write() = Some(Arc::new(wanted));
    }

    /// The setting may have changed: turns under way follow it from here on. What their agents
    /// wrote before is compared by the old state first.
    pub fn review_setting_changed(&self) {
        let tasks: Vec<_> = self.tasks.read().values().cloned().collect();
        for task in tasks {
            let next = task.state.lock().snapshot();
            self.shared.review_mode(&next.id, self.shared.reviewed(&next));
        }
    }

    pub fn set_review_documents(&self, sync: impl Fn(bool) -> BTreeSet<PathBuf> + Send + Sync + 'static) {
        *self.shared.review.documents.lock() = Some(Arc::new(sync));
    }

    pub fn observing_review(&self) -> bool {
        self.shared.review.active.load(Ordering::Acquire)
    }

    pub fn review_edit(&self, path: &Path, origin: Origin, before: &str, after: &str) {
        if !self.observing_review() || before.len().max(after.len()) as u64 > worktree::SAVED_MAX {
            return;
        }
        let mut edits = self.shared.review.edits.lock();
        let wake = edits.is_empty();
        edits.push(Edit { path: path.to_owned(), origin, absent: false, before: before.into(), after: after.into() });
        drop(edits);
        if wake {
            let shared = self.shared.clone();
            self.shared.runtime.spawn_blocking(move || shared.flush_review());
        }
    }

    /// The IDE made these files for the user (New File, paste, Copy, Save As): what they hold
    /// is no edit of an agent's, even while one of its commands runs.
    pub fn review_ide_created(&self, path: &Path) {
        if !self.observing_review() {
            return;
        }
        let files = files_under(path);
        self.shared.review_update(|s| {
            for path in files {
                s.ide_wrote(path);
            }
        });
    }

    pub fn review_move(&self, from: &Path, to: &Path) {
        if !self.observing_review() {
            return;
        }
        // Before returning: a scan that ran first would take the old path for a deleted file.
        self.shared.review_update(|state| {
            let paths: Vec<_> = state.files.keys().filter(|p| p.starts_with(from)).cloned().collect();
            for path in paths {
                let target = to.join(path.strip_prefix(from).unwrap());
                let target = if path == from { to.to_owned() } else { target };
                if let Some(mut file) = state.files.remove(&path) {
                    state.revision = state.revision.wrapping_add(1);
                    file.revision = state.revision;
                    state.deleted.remove(&path);
                    state.files.insert(target, file);
                }
            }
            for path in files_under(to) {
                if !state.files.contains_key(&path) {
                    state.ide_wrote(path);
                }
            }
        });
    }

    pub fn review_files(&self) -> Vec<AgentReviewFile> {
        // A commit made while the IDE was closed is read before anything is listed.
        if self.observing_review() {
            self.shared.reconcile(&[], false, |_| {});
        }
        self.shared.review_update(|s| s.list())
    }

    pub fn review_hunks(&self, path: &Path) -> IdeResult<AgentReviewHunks> {
        let canonical = ide_core::canonicalize(path).ok();
        let path = canonical.as_deref().unwrap_or(path);
        // The editor undoes a hunk by this answer: a commit not yet reported has to count.
        self.shared.reconcile(&[], false, |_| {});
        self.shared.review_update(|s| {
            if s.deleted.contains(path) {
                return Err(IdeError::not_found("no pending edits"));
            }
            let file = s.files.get(path).ok_or_else(|| IdeError::not_found("no pending edits"))?;
            Ok(AgentReviewHunks {
                revision: file.revision,
                pending: s.waits(path),
                hunks: diff_hunks(file.base.as_deref().unwrap_or_default(), &file.text),
            })
        })
    }

    /// Accepts each target that is still as shown; returns the files that are not, which go on
    /// waiting. No file is written, so an agent at work is no reason to refuse.
    pub fn review_keep(&self, targets: &[AgentReviewKeep]) -> Vec<IpcPath> {
        let refused = self.shared.review_update(|s| {
            targets
                .iter()
                .filter(|t| !s.keep(&t.path.0, t.revision, t.hunk.map(|h| (h.start, h.lines))))
                .map(|t| t.path.clone())
                .collect()
        });
        self.shared.save_review();
        refused
    }

    /// The files to undo, if every one is still as the client saw it.
    pub fn review_undo_plan(&self, targets: &[AgentReviewTarget]) -> IdeResult<Vec<ReviewUndo>> {
        // An agent at work may write a file back from the copy it read before the Undo.
        let working = self.tasks.read().values().any(|task| {
            let state = task.state.lock();
            state.task.isolation == Isolation::Local && (state.busy || !state.background_tasks.is_empty())
        });
        if working {
            return Err(IdeError::invalid("an agent is working in this checkout: stop it before undoing its changes"));
        }
        // What a commit accepted is no longer to be undone, reported by the watcher or not.
        self.shared.reconcile(&[], false, |_| {});
        self.shared.review_update(|s| {
            if s.commits.values().any(|gate| gate.is_locked()) {
                return Err(IdeError::new(ErrorKind::OutOfSync, "a commit is running; try again after it"));
            }
            let mut seen = BTreeSet::new();
            targets
                .iter()
                .filter(|target| seen.insert(&target.path.0))
                .map(|target| {
                    let path = &target.path.0;
                    s.files
                        .get(path)
                        .filter(|f| f.revision == target.revision && !s.deleted.contains(path))
                        .filter(|_| !s.waits(path))
                        .map(|f| ReviewUndo { path: path.clone(), base: f.base.clone(), text: f.text.clone() })
                        .ok_or_else(|| {
                            let message = format!("{} has changed; review it again", path.display());
                            IdeError::new(ErrorKind::OutOfSync, message)
                        })
                })
                .collect()
        })
    }

    /// The files `plan` created by the agent are deleted: no document reports that.
    pub fn review_undone(&self, plan: &[ReviewUndo]) {
        self.shared.review_update(|s| {
            for undone in plan.iter().filter(|u| u.base.is_none()) {
                if s.files.contains_key(&undone.path) {
                    s.forget_deleted(&undone.path);
                    s.deleted.remove(&undone.path);
                    s.revision = s.revision.wrapping_add(1);
                }
            }
        });
        self.shared.save_review();
    }

    pub fn review_commit<T>(&self, repo: &Repo, commit: impl FnOnce() -> IdeResult<T>) -> IdeResult<T> {
        if !self.observing_review() {
            return commit();
        }
        self.shared.reconcile(&[], true, |_| {});
        // Only commits to the same repository need to wait for each other's HEAD pair.
        let gate = self.shared.review.state.lock().commits.entry(repo.root().to_owned()).or_default().clone();
        let guard = gate.lock();
        let before = repo.head();
        if let Ok((_, head)) = &before {
            self.shared.review_update(|state| state.apply_head(repo, head.clone(), false));
        }
        let result = commit();
        let after = repo.head();
        self.shared.review_update(|state| {
            if let Ok((_, head)) = after {
                state.apply_head(repo, head, before.is_ok() && result.is_ok());
            }
            drop(guard);
            // Watcher notifications during hooks may belong to a later commit.
            state.head(repo);
        });
        result
    }
}

#[cfg(all(test, unix))]
mod rules_metadata {
    use super::*;

    #[test]
    fn a_file_any_turn_saw_existing_is_not_the_agents_to_delete() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        assert!(std::process::Command::new("git").args(["init", "-q"]).current_dir(&root).status().unwrap().success());
        let turn = |name: &str, order| {
            let dir = root.join(name);
            Turn::new(Weak::new(), &root, Arc::new(worktree::start_turn(&root, &dir).unwrap()), dir, true, order)
        };
        let older = turn("older", 1);
        std::fs::write(root.join("note"), "the user's\n").unwrap();
        let newer = turn("newer", 2);
        std::fs::write(root.join("made"), "agent\n").unwrap();
        let turns: BTreeMap<_, _> = [("a".to_owned(), older), ("b".to_owned(), newer)].into();
        assert_eq!(before_turns(&turns, &root.join("note")), Some(Some("the user's\n".into())));
        assert_eq!(before_turns(&turns, &root.join("made")), Some(None));
    }

    #[test]
    fn an_older_text_is_not_used_when_the_later_turn_has_no_copy() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        assert!(std::process::Command::new("git").args(["init", "-q"]).current_dir(&root).status().unwrap().success());
        let turn = |name: &str, order: u64, copied: bool| {
            let dir = root.join(name);
            let mut start = worktree::start_turn(&root, &dir).unwrap();
            if !copied {
                // Past the copy limits: the file is listed with its stamp, without a copy.
                start.saved.clear();
            }
            Turn::new(Weak::new(), &root, Arc::new(start), dir, true, order)
        };
        std::fs::write(root.join("note"), "first\n").unwrap();
        let older = turn("older", 1, true);
        std::fs::write(root.join("note"), "the user's later work\n").unwrap();
        let newer = turn("newer", 2, false);
        let turns: BTreeMap<_, _> = [("a".to_owned(), older), ("b".to_owned(), newer)].into();
        assert_eq!(before_turns(&turns, &root.join("note")), None);
    }

    #[test]
    fn unavailable_stamp_survives_checkpoint_and_is_never_a_new_file() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        assert!(std::process::Command::new("git").args(["init", "-q"]).current_dir(&root).status().unwrap().success());
        let path = root.join("note");
        let file = std::fs::File::create(&path).unwrap();
        file.set_modified(std::time::UNIX_EPOCH - Duration::from_secs(60)).unwrap();
        let dir = root.join("copies");
        let start = worktree::start_turn(&root, &dir).unwrap();
        assert!(start.unknown.contains("note"));
        let start = serde_json::from_value(serde_json::to_value(start).unwrap()).unwrap();
        let turn = Turn::new(Weak::new(), &root, Arc::new(start), dir, true, 1);
        std::fs::write(&path, "edited").unwrap();
        assert_eq!(original(&turn, &path), Some(None));
        let mut state = State::default();
        state.change(path.clone(), Some("buffer"), "edited".into(), Author::Agent);
        assert_eq!(state.files[&path].base.as_deref(), Some("buffer"));
    }
}

#[cfg(test)]
mod rules {
    use super::{Author::*, advance, hunk_count};

    const BASE: &str = "first\nold\nlast\n";
    const EDITED: &str = "first\nnew\nlast\n";

    #[test]
    fn deletion_inside_replacement_stays_pending() {
        let base = "a\nX\nb\n";
        assert_eq!(advance(Some(base), "a\nb\n", "c\nd\n", Other).as_deref(), Some(base));
    }

    #[test]
    fn offsets_cross_insertions_and_deletions() {
        let base = "a\nb\nc\nX\nY\nd\ne\n";
        let before = "a\nadded\nb\nc\nd\ne\n";
        let after = "A\nadded\nB\nc\nd\nE\n";
        assert_eq!(advance(Some(base), before, after, Other).unwrap(), "A\nB\nc\nX\nY\nd\nE\n");
        assert_eq!(super::committed_base(base, before, base, "a\nb\nc\nd\ne\n"), "a\nb\nc\nd\ne\n");
    }

    #[test]
    fn commit_deletes_only_part_of_a_gap() {
        let base = "a\nX\nY\nb\n";
        let new = "a\nY\nb\n";
        assert_eq!(super::committed_base(base, "a\nb\n", base, new), new);
    }

    #[test]
    fn a_partial_commit_of_an_unequal_replacement_keeps_the_lines_head_still_has() {
        // The agent replaced A with B and C; only the added B was committed, A is still in HEAD.
        assert_eq!(super::committed_base("A\n", "B\nC\n", "A\n", "B\nA\n"), "B\nA\n");
        // Both added lines committed, the removal of A was not.
        assert_eq!(super::committed_base("A\n", "B\nC\n", "A\n", "B\nC\nA\n"), "B\nC\nA\n");
        // A is gone from HEAD: it was committed along with B.
        assert_eq!(super::committed_base("A\n", "B\nC\n", "A\n", "B\n"), "B\n");
    }

    #[test]
    fn neighbouring_commit_does_not_accept_an_earlier_deletion() {
        let base = "a\nX\nB\n";
        assert_eq!(super::committed_base(base, "a\nB\n", "a\nb\n", "a\nB\n"), base);
    }

    #[test]
    fn agent_edit_keeps_the_original_base() {
        let base = advance(Some(BASE), BASE, EDITED, Agent);
        assert_eq!(base.as_deref(), Some(BASE));
        assert_eq!(hunk_count(base.as_deref(), EDITED), 1);
    }

    #[test]
    fn outside_edits_follow_the_line_shift_across_a_hunk() {
        let before = "first\nnew\nextra\nlast\n";
        let after = "start\nnew\nextra\nend\n";
        let base = advance(Some(BASE), before, after, Other);
        assert_eq!(base.as_deref(), Some("start\nold\nend\n"));
        assert_eq!(hunk_count(base.as_deref(), after), 1);
    }

    #[test]
    fn editing_inside_a_hunk_keeps_it_pending_until_restored() {
        let after = "first\nrevised\nlast\n";
        let base = advance(Some(BASE), EDITED, after, Other);
        assert_eq!(base.as_deref(), Some(BASE));
        assert_eq!(hunk_count(base.as_deref(), after), 1);
        let restored = advance(base.as_deref(), after, BASE, Other);
        assert_eq!(restored.as_deref(), Some(BASE));
        assert_eq!(hunk_count(restored.as_deref(), BASE), 0);
    }

    #[test]
    fn insertions_at_either_edge_stay_outside_the_hunk() {
        for (after, expected) in
            [("first\nx\nnew\nlast\n", "first\nx\nold\nlast\n"), ("first\nnew\nx\nlast\n", "first\nold\nx\nlast\n")]
        {
            assert_eq!(advance(Some(BASE), EDITED, after, Other).as_deref(), Some(expected));
        }
    }

    #[test]
    fn only_an_insertion_at_the_deletion_point_joins_the_deletion() {
        let before = "first\nlast\n";
        assert_eq!(hunk_count(Some(BASE), before), 1);
        let at = advance(Some(BASE), before, "first\nx\nlast\n", Other);
        assert_eq!(at.as_deref(), Some(BASE));
        let adjacent = advance(Some(BASE), before, "first\nend\n", Other);
        assert_eq!(adjacent.as_deref(), Some("first\nold\nend\n"));
    }

    #[test]
    fn one_edit_spanning_a_hunk_and_its_neighbours_stays_pending_in_full() {
        let after = "start\nrevised\nend\n";
        let base = advance(Some(BASE), EDITED, after, Other);
        assert_eq!(base.as_deref(), Some(BASE));
        assert_eq!(hunk_count(base.as_deref(), after), 1);
    }

    #[test]
    fn two_turns_share_the_first_base_and_count_separate_hunks() {
        let original = "a\nb\nc\n";
        let first = "A\nb\nc\n";
        let second = "again\nb\nC\n";
        let base = advance(Some(original), original, first, Agent);
        let base = advance(base.as_deref(), first, second, Agent);
        assert_eq!(base.as_deref(), Some(original));
        assert_eq!(hunk_count(base.as_deref(), second), 2);
    }

    #[test]
    fn new_file_is_one_hunk_unless_empty() {
        let after = "a\n\nb\n";
        assert_eq!(advance(None, "", after, Agent), None);
        assert_eq!(hunk_count(None, after), 1);
        assert_eq!(hunk_count(None, ""), 0);
        assert_eq!(advance(Some(""), "", after, Agent).as_deref(), Some(""));
    }

    #[test]
    fn crlf_alone_does_not_create_hunks() {
        let crlf = "first\r\nold\r\nlast\r\n";
        assert_eq!(hunk_count(Some(crlf), BASE), 0);
        assert_eq!(hunk_count(Some(crlf), EDITED), 1);
    }
}

#[cfg(test)]
mod modes {
    use crate::config;
    use serde_json::{Value, json};

    #[test]
    fn reviewable_modes() {
        let cases: Vec<Value> = serde_json::from_str(include_str!("../tests/fixtures/review-modes.json")).unwrap();
        assert!(!cases.is_empty());
        for case in cases {
            let mode = &case["mode"];
            let mut options = vec![json!({"id": "mode", "currentValue": mode, "options": [{"value": mode}]})];
            for (id, category) in [("collaboration_mode", "collaboration_mode"), ("allow_all", "permissions")] {
                if let Some(value) = case.get(id) {
                    options.push(json!({"id": id, "category": category, "currentValue": value}));
                }
            }
            let settings = config::parse_options(&Value::Array(options));
            let agent = case["provider"].as_str().unwrap();
            assert_eq!(config::reviewable(agent, &settings), case["eligible"].as_bool().unwrap(), "{case}");
        }
    }
}
