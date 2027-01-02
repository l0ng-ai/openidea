use crate::{AgentEvent, AgentManager, AgentTask, Isolation, Shared, Task, config, worktree};
use checkouts::{Checkouts, Wanted};
use ide_core::{IdeError, IdeResult, IpcPath, error::ErrorKind};
use ide_vcs::{Checkout, CheckoutRecord, LineHunk, Repo, diff_hunks};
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

mod checkouts;
mod compat;
mod files;
mod format;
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
    /// No edit of the agent names the file: a command of the agent's likely wrote it, but someone
    /// else may have. Undo of the whole queue, and deleting a new file, list it apart.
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
    /// The queued file the asked path leads to now.
    pub path: IpcPath,
    pub revision: u32,
    pub pending: bool,
    /// The text `hunks` were computed from.
    pub text: String,
    /// Whether Undo can put back the file as it was before the agent, byte for byte.
    pub exact: bool,
    pub hunks: Vec<LineHunk>,
}

struct File {
    /// An edit of the agent names it, or the IDE's own tool wrote it for the agent.
    confirmed: bool,
    hunks: u32,
    base: Option<String>,
    text: String,
    revision: u32,
    /// How the bytes `base` stands for were written on disk before the agent first changed
    /// them. Set only as the file enters the queue (`take_format`) and carried with the base
    /// from then on; `None` when that is not known to the byte, and Undo refuses.
    format: Option<format::Format>,
}

/// The base of a file that left the queue as its text came back: what a later turn finds on
/// disk may still be written the agent's way.
/// What the user put on disk, or accepted there, while turns ran: a later base with this text
/// was written so.
struct Vouched {
    text: String,
    /// `None`: another program has written the file since.
    format: Option<format::Format>,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
struct Left {
    /// The hash of the base's text.
    text: String,
    format: Option<format::Format>,
}

fn text_hash(text: &str) -> String {
    blake3::hash(text.as_bytes()).to_hex().to_string()
}

#[derive(Clone, Copy, PartialEq)]
pub enum Origin {
    User,
    Disk,
    AgentTool,
    Ide,
    Save,
    /// The document was closed: a buffer not saved by then was thrown away.
    Closed,
}

struct Edit {
    absent: bool,
    path: PathBuf,
    origin: Origin,
    before: String,
    after: String,
}

/// The edits documents reported since the update under way began. A document reports
/// an edit before its file is written, so a text read from disk may already hold one of these.
struct Unheard<'a> {
    queue: &'a Queue,
    looked_at: usize,
    before: BTreeMap<PathBuf, String>,
}

impl<'a> Unheard<'a> {
    /// Only with the queue locked: its `edits` can grow meanwhile, but are not taken, and what is
    /// `restoring` stays so.
    fn new(queue: &'a Queue) -> Self {
        Self { queue, looked_at: 0, before: BTreeMap::new() }
    }

    /// What is on disk at `path` apart from these edits, which the queue is about to hear of.
    /// `None` also while the IDE puts the file back: `review_restored` tells what it wrote.
    fn read(&mut self, path: &Path) -> Option<String> {
        // The disk first: an edit whose text is read here has been reported by then.
        let text = read(path)?;
        if self.queue.restoring.lock().iter().any(|root| path.starts_with(root)) {
            return None;
        }
        let new: Vec<_> = {
            let edits = self.queue.edits.lock();
            let new = &edits[self.looked_at..];
            self.looked_at = edits.len();
            new.iter()
                .filter(|e| !matches!(e.origin, Origin::Save | Origin::Closed))
                .map(|e| (e.path.clone(), e.before.clone()))
                .collect()
        };
        for (path, before) in new {
            self.before.entry(ide_core::canonicalize(&path).unwrap_or(path)).or_insert(before);
        }
        Some(self.before.get(path).cloned().unwrap_or(text))
    }
}

struct Turn {
    task: Weak<Task>,
    start: Arc<worktree::TurnStart>,
    dir: PathBuf,
    enabled: bool,
    /// Its prompt is not sent yet: of what changes meanwhile, only its subagents' edits are its
    /// agent's.
    starting: bool,
    /// The turn has ended and subagents of it work on: only their edits are its agent's.
    over: bool,
    /// When the agent began it by itself, with no message of its own in the conversation.
    woke_ms: Option<f64>,
    seen: BTreeMap<PathBuf, String>,
    ignored_changed: bool,
    /// Which turn started later: its record of the files is the newer one.
    order: u64,
    /// The task's repositories: `start` names files relative to their base, which is not the
    /// project's for a task of a workspace member or of a repository below it.
    at: Option<Arc<worktree::TurnRepos>>,
    /// Each repository's ignore rules kept outside the working tree, by its root.
    rules: BTreeMap<PathBuf, IgnoreRules>,
    /// The checked-out files as the turn began, by repository root. Empty for a record made
    /// after the agent may have written.
    index: BTreeMap<PathBuf, CheckoutRecord>,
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
        let index = BTreeMap::new();
        let (starting, over, woke_ms, ignored_changed) = (false, false, None, false);
        let seen = BTreeMap::new();
        Self { task, start, dir, enabled, starting, over, woke_ms, seen, ignored_changed, order, at, rules, index }
    }

    /// Whether what changes now may be its agent's on review.
    fn reviewed(&self) -> bool {
        self.enabled && !self.starting
    }

    /// Only before the turn's prompt is sent.
    fn record_checkout(&mut self) {
        for repo in self.at.iter().flat_map(|at| &at.repos) {
            if let Ok(record) = repo.checkout_record() {
                self.index.insert(repo.root().to_owned(), record);
            }
        }
    }

    fn filtered(&self, repo: &Repo, path: &Path) -> bool {
        let rel = path.strip_prefix(repo.root()).ok().and_then(Path::to_str);
        rel.is_some_and(|rel| self.index.get(repo.root()).is_some_and(|record| record.filtered.contains(rel)))
    }

    /// Adds what `on_disk_at_start` is going to ask about `path`; `original`: and `original`.
    fn want(&self, path: &Path, original: bool, asked: &Checkouts, wanted: &mut Wanted) {
        let (Some(at), Some(rel)) = (&self.at, self.rel(path)) else { return };
        if self.start.unknown.contains(&rel) || self.start.before.contains_key(&rel) {
            return;
        }
        if let Some((repo, head, file)) = worktree::committed_at_turn_start(at, &rel, &self.start) {
            match asked.asked_file(&file, head) {
                Some(Checkout::Bytes(_)) => return,
                Some(_) => {}
                None => {
                    let key = (repo.root().to_owned(), head.to_owned());
                    wanted.turns.entry(key).or_insert_with(|| (at.clone(), BTreeSet::new())).1.insert(file);
                    return;
                }
            }
        }
        if original
            && !asked.asked_ignored(path)
            && let Some(repo) = at.owner(path)
        {
            let files = wanted.new.entry(repo.root().to_owned()).or_insert_with(|| (at.clone(), BTreeSet::new()));
            files.1.insert(path.to_owned());
        }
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
    files: files::Files,
    turns: BTreeMap<String, Turn>,
    /// Files an agent changed in the turns under way that the queue had no room for. They stay
    /// out until the turns end, room or not: by then the text before the agent would be a guess.
    left_out: BTreeSet<PathBuf>,
    /// The client was told of `left_out`.
    told: bool,
    background: BTreeSet<String>,
    commits: BTreeMap<PathBuf, Arc<Mutex<()>>>,
    heads: BTreeMap<PathBuf, Option<String>>,
    /// How each repository is known again after a restart. Not dropped with `heads` after a
    /// broken turn: the next write must still carry it.
    repos: BTreeMap<PathBuf, store::Mark>,
    pending: Vec<Pending>,
    deleted: BTreeSet<PathBuf>,
    unsaved: BTreeMap<PathBuf, Unsaved>,
    /// Files with an edit of the IDE's that their document has not saved yet: until then the disk
    /// shows the text before it, or a part of the new one.
    unwritten: BTreeSet<PathBuf>,
    revision: u32,
    removed: restored::Memory,
    started: u64,
    /// The working copy the turns' files are in: what is under it can be in the queue. It is
    /// above the project when that is a folder of its repository.
    checkout: Option<PathBuf>,
    left: BTreeMap<PathBuf, Left>,
    vouched: BTreeMap<PathBuf, Vouched>,
    /// What documents reported and no update has taken in yet, by the paths the queue knows.
    heard: Vec<Edit>,
    /// What Git said for the update under way.
    checkouts: Checkouts,
    /// What the store was last asked to write for.
    stamp: Stamp,
}

/// Changes of the queue worth writing down show in one of these.
type Stamp = (u32, bool, BTreeMap<PathBuf, Option<String>>, usize);

/// What changed since each turn began, by the turn's order.
type Changed = BTreeMap<u64, BTreeSet<String>>;

/// What an update does beside taking in the documents' edits.
#[derive(Default)]
struct Work<'a> {
    /// The repositories whose `HEAD` is compared, with where a commit of the IDE's took it.
    heads: Vec<(&'a Repo, Option<IdeCommit>)>,
    scan: Option<Scan<'a>>,
    /// The files its action changes for the user.
    touched: &'a [PathBuf],
    /// Its action gives up the unsaved buffers.
    buffers: bool,
}

struct IdeCommit {
    head: Option<String>,
    done: bool,
}

/// `changed` was read before the queue was locked. It only says where to look: the texts are
/// read by the update. A turn missing from it began since, after whatever this scan is for.
struct Scan<'a> {
    at: &'a worktree::TurnRepos,
    paths: &'a [PathBuf],
    full: bool,
    changed: Changed,
}

/// What an update goes by from outside the queue, as it was when Git's answers were found to
/// cover it.
#[derive(Default)]
struct Look<'a> {
    heads: Vec<Step<'a>>,
    /// The files the turns' edit cards name.
    reported: BTreeSet<PathBuf>,
    /// The only file of the scan that is gone: a new one may be it under another name.
    gone: Option<PathBuf>,
}

/// Where a repository's `HEAD` is by now.
struct Step<'a> {
    repo: &'a Repo,
    head: Option<String>,
    change: HeadChange,
}

enum HeadChange {
    /// Nothing for the queue: the first look, no move, or one that is the agent's own.
    None,
    /// Git changed the files to those of another commit.
    Checkout { from: String, to: String },
    /// The user committed.
    Commit { from: Option<String>, to: String },
}

/// What the watcher reported and no update has looked at yet.
#[derive(Default)]
struct Reported {
    paths: BTreeSet<PathBuf>,
    full: bool,
    /// Someone is going through it, and will find what is added.
    taken: bool,
}

type Setting = Arc<dyn Fn() -> bool + Send + Sync>;

type Encoder = Arc<dyn Fn(&Path, &str) -> Option<Vec<u8>> + Send + Sync>;

type DocumentHook = Arc<dyn Fn(bool) -> BTreeSet<PathBuf> + Send + Sync>;

#[derive(Default)]
pub(super) struct Queue {
    active: AtomicBool,
    timer: AtomicBool,
    documents: Mutex<Option<DocumentHook>>,
    /// What the document of a file would write for a text.
    encoder: RwLock<Option<Encoder>>,
    /// Files with nothing queued whose undone changes may come back: all that is watched while
    /// the queue is not active.
    recall: RwLock<BTreeSet<PathBuf>>,
    /// Settings › Agents › "Review edits in the editor"; off until the host says where to read it.
    setting: RwLock<Option<Setting>>,
    edits: Mutex<Vec<Edit>>,
    /// What undo or redo of a refactoring is writing at or under right now. Emptied with the
    /// queue locked.
    restoring: Mutex<Vec<PathBuf>>,
    reported: Mutex<Reported>,
    state: Mutex<State>,
    /// Whether the IDE is moving files right now.
    moving: RwLock<Option<Setting>>,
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

fn modified(path: &Path) -> Option<f64> {
    std::fs::metadata(path).ok().map(|m| ide_vfs::mtime_ms(&m))
}

impl Shared {
    /// The user's "Review edits in the editor".
    pub(super) fn review_option(&self) -> bool {
        let wanted = self.review.setting.read().clone();
        wanted.is_some_and(|wanted| wanted())
    }

    /// Whether what the task's agent writes now goes to review: the user's setting, the task's
    /// mode and its checkout, all as they are at this moment.
    pub(super) fn reviewed(&self, task: &AgentTask) -> bool {
        task.isolation == Isolation::Local
            && self.review_option()
            && config::reviewable(&self.base_id(&task.provider), &task.config)
    }
}

impl State {
    /// The records, by their order, that nothing else ends: of a turn whose last subagent is done,
    /// and of one the agent began itself and was stopped in, as it does not report that end.
    fn done_turns(&self) -> BTreeSet<u64> {
        let done = |turn: &&Turn| match turn.task.upgrade() {
            Some(task) if turn.over => !task.subagent_works(),
            Some(task) => turn.woke_ms.is_some() && !task.state.lock().busy,
            None => turn.over,
        };
        self.turns.values().filter(done).map(|turn| turn.order).collect()
    }

    /// Whether document edits still matter to the queue.
    fn active(&self) -> bool {
        !self.files.is_empty()
            || self.turns.values().any(|t| t.enabled)
            || !self.pending.is_empty()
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
                unconfirmed: !f.confirmed,
            })
            .collect()
    }

    /// Whether a file the agent changed may enter the queue. One already there is never given up
    /// for the limit: the user has seen it wait.
    fn admits(&mut self, path: &Path, base: Option<&str>, text: &str) -> bool {
        if !self.left_out.contains(path) && self.files.has_room(base, text) {
            return true;
        }
        if self.left_out.insert(path.to_owned()) {
            tracing::warn!("no room in the review queue for {}", path.display());
        }
        // Nothing is compared with it any more.
        for turn in self.turns.values_mut() {
            turn.seen.remove(path);
        }
        false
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
            let previous = self.files.get(&path);
            let confirmed = previous.is_some_and(|f| f.confirmed);
            let format = previous.and_then(|f| f.format.clone());
            self.files.insert(path, File { confirmed, base, text, hunks, revision: self.revision, format });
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
        (self.revision, self.mid_turn(), self.heads.clone(), self.unsaved.len())
    }

    /// A background command or subagent alone does not count: should the IDE die while only it
    /// runs, what changed by the next start is taken for the user's.
    fn mid_turn(&self) -> bool {
        self.turns.values().any(|turn| turn.reviewed() && !turn.over)
    }

    /// An undone change may have come back to a file nothing else is watched in.
    fn recall(&mut self, path: &Path) {
        let Some(before) = self.removed.text(path).map(str::to_owned) else { return };
        let Some(after) = read(path).filter(|after| *after != before) else { return };
        self.change(path.to_owned(), Some(&before), after, Author::Other);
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

    /// Takes the mark off the files an edit card names by now.
    fn confirm_reported(&mut self) {
        if self.files.values().all(|f| f.confirmed) {
            return;
        }
        let mut named = Vec::new();
        for turn in self.turns.values() {
            let Some(task) = turn.task.upgrade() else { continue };
            let (cwd, _, _) = task.last_turn();
            named.extend(task.reported_turn_files(&cwd, &cwd, None).into_iter().map(|rel| cwd.join(rel)));
        }
        for path in named {
            self.confirm(&path);
        }
    }

    fn change(&mut self, path: PathBuf, before: Option<&str>, after: String, author: Author) {
        let previous = self.files.get(&path).map(|f| (f.base.clone(), f.text.clone()));
        let format = self.files.get(&path).and_then(|f| f.format.clone());
        let current = previous.as_ref().map_or(before.unwrap_or_default(), |(_, text)| text).to_owned();
        let restored = if author == Author::Agent { None } else { self.removed.restore(&path, &current, &after) };
        self.removed.follow(&path, &current, &after);
        let confirmed = self.files.get(&path).is_some_and(|f| f.confirmed);
        let returned = restored.as_ref().is_some_and(|r| r.confirmed && (r.new_file || previous.is_none()));
        let base = match (&previous, &restored) {
            (_, Some(restored)) if restored.new_file => None,
            (Some((base, _)), restored) => {
                let rest = restored.as_ref().map_or(after.as_str(), |r| &r.rest);
                advance(base.as_deref(), &current, rest, author)
            }
            // The file had left the queue: everything but the returned hunks is accepted.
            (None, Some(restored)) => Some(restored.rest.clone()),
            (None, None) if author == Author::Agent => {
                if before != Some(after.as_str()) && !self.admits(&path, before, &after) {
                    return;
                }
                before.map(str::to_owned)
            }
            (None, None) => return,
        };
        if let Some((old, _)) = &previous
            && author != Author::Agent
        {
            self.removed.record(&path, old.as_deref(), &current, &after, confirmed);
        }
        let entered = !self.files.contains_key(&path);
        let text = text_hash(&after);
        self.put(path.clone(), base, after);
        if entered {
            self.take_format(&path);
        } else if !self.files.contains_key(&path) && previous.is_some_and(|(base, _)| base.is_some()) {
            self.left.insert(path.clone(), Left { text, format });
        }
        if returned {
            self.confirm(&path);
        }
    }

    /// Gives the base of a file entering the queue its format. The user's save or Keep of this
    /// very text during the turns says it best. Else two things vouch for one: the base that left
    /// the queue with this text, and the bytes on disk as the earliest turn under way began;
    /// where both speak, they have to agree.
    fn take_format(&mut self, path: &Path) {
        let Some(base) = self.files.get(path).and_then(|f| f.base.as_deref()) else { return };
        if let Some(vouched) = self.vouched.get(path).filter(|v| v.text == text_hash(base)) {
            let format = vouched.format.clone();
            if let Some(file) = self.files.get_mut(path) {
                file.format = format;
            }
            return;
        }
        let left = self.left.get(path).filter(|left| left.text == text_hash(base)).map(|left| left.format.clone());
        let found = self
            .earliest(path)
            .and_then(|turn| on_disk_at_start(turn, path, &self.checkouts))
            .filter(|(text, _)| text == base)
            .map(|(_, format)| format);
        let format = match (left, found) {
            (Some(left), Some(found)) => left.filter(|left| *left == found),
            (Some(left), None) => left,
            (None, found) => found,
        };
        if let Some(file) = self.files.get_mut(path) {
            file.format = format;
        }
    }

    /// The user's `bytes` are on disk: the source of the base should the agent change them.
    /// A queued file has its base already, and may hold the agent's lines.
    fn vouch(&mut self, path: &Path, bytes: &[u8]) {
        if self.turns.is_empty() || self.files.contains_key(path) {
            return;
        }
        match format::decode(bytes) {
            Some((text, format)) => {
                self.vouched.insert(path.to_owned(), Vouched { text: text_hash(&text), format: Some(format) });
            }
            None => {
                self.vouched.remove(path);
            }
        }
    }

    /// The same text written another way since the user's: by someone else.
    fn check_vouched(&mut self, path: &Path, text: &str) {
        if let Some(vouched) = self.vouched.get_mut(path)
            && vouched.text == text_hash(text)
            && vouched.format != format::Format::of(path)
        {
            vouched.format = None;
        }
    }

    /// A file written another way with the same text has nothing to review, yet no later turn
    /// may take what it finds there for the original.
    fn remember_rewritten(&mut self, path: &Path, text: &str) {
        if !self.files.contains_key(path)
            && let Some((found, format)) =
                self.earliest(path).and_then(|turn| on_disk_at_start(turn, path, &self.checkouts))
            && found == text
            && format::Format::of(path).is_some_and(|now| now != format)
        {
            self.left.insert(path.to_owned(), Left { text: text_hash(text), format: Some(format) });
        }
    }

    /// Whether what the file held before the agent is known to the byte. That the document
    /// writes those bytes is asked apart, by `saves_same`.
    fn exact(&self, path: &Path) -> bool {
        let Some(File { base: Some(base), format, .. }) = self.files.get(path) else { return true };
        // A replacement character stands for bytes that are lost.
        !base.contains('\u{fffd}') && format.is_some()
    }

    /// The text at `path` to compare with the queue; `None` also while an edit the queue knows is
    /// still being written.
    fn on_disk(&self, path: &Path, unheard: &mut Unheard) -> Option<String> {
        if self.unwritten.contains(path) { None } else { unheard.read(path) }
    }

    /// Takes in what another program wrote where no watcher of the project looks.
    fn catch_up(&mut self, path: &Path, unheard: &mut Unheard) {
        if self.unsaved.contains_key(path) || self.pending.iter().any(|p| p.edit.path == path) {
            return;
        }
        let Some(file) = self.files.get(path) else { return };
        let Some(after) = self.on_disk(path, unheard).filter(|text| *text != file.text) else { return };
        let before = file.text.clone();
        self.edit(Edit { path: path.to_owned(), origin: Origin::Disk, absent: false, before, after });
    }

    /// A buffer thrown away (closed without saving, or gone with the process) leaves the queue
    /// as if it was never typed: its file goes back to what it holds.
    fn give_up(&mut self, path: PathBuf) {
        let Some(unsaved) = self.unsaved.remove(&path) else { return };
        let Some(after) = read(&path) else { return };
        for turn in self.turns.values_mut() {
            turn.seen.insert(path.clone(), after.clone());
        }
        let edit = Edit { path, origin: Origin::Disk, absent: false, before: String::new(), after };
        self.reload(edit, unsaved);
    }

    fn give_up_buffers(&mut self) {
        for path in self.unsaved.keys().cloned().collect::<Vec<_>>() {
            self.give_up(path);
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
            if turn.starting || turn.over {
                if task.subagent_wrote(path, modified) {
                    if turn.starting && turn.enabled {
                        return Some(Author::Agent);
                    }
                    reported.push(id);
                }
                continue;
            }
            let (cwd, _, _) = task.last_turn();
            if task.reported_turn_files(&cwd, &cwd, turn.woke_ms).iter().any(|rel| cwd.join(rel) == path) {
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
        // Another task's command says nothing of a turn that is over.
        likely &= tool || enabled.iter().any(|id| self.turns.get(id).is_none_or(|turn| !turn.over));
        if !on {
            Some(Author::Other)
        } else if likely || !reported.is_empty() {
            Some(Author::Agent)
        } else {
            None
        }
    }

    fn edit(&mut self, edit: Edit) {
        if edit.origin == Origin::Closed {
            return self.give_up(edit.path);
        }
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
            // `Closed` has returned above.
            Origin::AgentTool | Origin::Ide | Origin::Closed => {}
        }
        let enabled = self.turns.iter().filter(|(_, t)| t.reviewed()).map(|(id, _)| id.clone()).collect();
        let modified = (edit.origin == Origin::Disk).then(|| modified(&edit.path)).flatten();
        let author = if matches!(edit.origin, Origin::Disk | Origin::AgentTool) {
            self.attribute(&edit.path, &enabled, edit.origin == Origin::AgentTool, modified)
        } else {
            Some(Author::Other)
        };
        if author == Some(Author::Other) && matches!(edit.origin, Origin::Disk | Origin::Ide) {
            let written = text_hash(&edit.after);
            if self.vouched.get(&edit.path).is_some_and(|v| v.text != written) {
                self.vouched.remove(&edit.path);
            }
        }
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
            Some(base) => {
                let left = !self.files.contains_key(&edit.path);
                let format = self.files.get(&edit.path).and_then(|f| f.format.clone());
                let had_base = base.is_some();
                self.put(edit.path.clone(), base, unsaved.disk.clone());
                if left {
                    self.take_format(&edit.path);
                } else if had_base && !self.files.contains_key(&edit.path) {
                    let text = text_hash(&unsaved.disk);
                    self.left.insert(edit.path.clone(), Left { text, format });
                }
            }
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
                let enabled = self.turns.iter().filter(|(_, t)| t.reviewed()).map(|(id, _)| id.clone()).collect();
                self.attribute(&edit.path, &enabled, false, modified(&edit.path)).unwrap_or(Author::Other)
            }
        };
        self.change(edit.path, Some(&unsaved.disk), edit.after, author);
    }

    /// Notes what was written under an unsaved buffer: the queue keeps the buffer's text until
    /// the user chooses a version.
    fn written_under(&mut self, path: &Path) {
        let enabled = self.turns.iter().filter(|(_, t)| t.reviewed()).map(|(id, _)| id.clone()).collect();
        let author = self.attribute(path, &enabled, false, modified(path));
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
fn original(turn: &Turn, path: &Path, checkouts: &Checkouts) -> Option<Option<Option<String>>> {
    let at = turn.at.as_deref()?;
    let rel = turn.rel(path)?;
    let repo = at.owner(path)?;
    // A repository below that the turn did not list tracks files this record knows nothing of.
    let unlisted = path.ancestors().skip(1).take_while(|dir| *dir != repo.root()).any(|dir| dir.join(".git").exists());
    Some(if unlisted { None } else { recorded(at, turn, repo, &rel, path, checkouts) })
}

fn recorded(
    at: &worktree::TurnRepos,
    turn: &Turn,
    repo: &Repo,
    rel: &str,
    path: &Path,
    checkouts: &Checkouts,
) -> Option<Option<String>> {
    if turn.start.unknown.contains(rel) {
        return None;
    }
    let saved = worktree::saved_at_turn_start(rel, &turn.start, &turn.dir).ok()?;
    let committed = worktree::committed_at_turn_start(at, rel, &turn.start);
    let was_saved = saved.is_some();
    let entry = match (saved, &committed) {
        (Some(entry), _) => entry,
        (None, Some((repo, head, file))) => {
            let bytes = repo.file_bytes_at(file, Some(head)).ok()?;
            bytes.map(|bytes| worktree::Entry::new(checkouts.is_link(file, head), bytes))
        }
        (None, None) => None,
    };
    if let Some(entry) = entry {
        if entry.is_link() || entry.bytes.len() as u64 > worktree::SAVED_MAX || ide_vfs::looks_binary(&entry.bytes) {
            return None;
        }
        let bytes = match committed {
            _ if was_saved => entry.bytes,
            // A committed blob is not what the file held when Git converts it on checkout.
            Some((repo, head, file)) if !turn.filtered(repo, &file) => match checkouts.file(&file, head)? {
                Checkout::Bytes(bytes) => bytes.clone(),
                // Only an external filter knows, and review runs none: the change is
                // listed with nothing of the old text known, and Undo refuses it.
                _ => return Some(Some(String::new())),
            },
            _ => return Some(Some(String::new())),
        };
        return format::decode(&bytes).map(|(text, _)| Some(text));
    }
    if worktree::existed_at_turn_start(at, rel, &turn.start).ok()? {
        return None;
    }
    // Not listed and not committed: new, unless it was only hidden from Git then.
    if !turn.start.before.contains_key(rel) {
        let rules = turn.rules.get(repo.root())?;
        if turn.ignored_changed
            || worktree::is_regenerated(rel)
            || checkouts.ignored(path)?
            || rules.is_none()
            || rules != checkouts.rules(repo)?
        {
            return None;
        }
    }
    Some(None)
}

/// The file as it was before the turns (`Some(None)`: there was none, `None`: unknown).
fn before_turns(turns: &BTreeMap<String, Turn>, path: &Path, checkouts: &Checkouts) -> Option<Option<String>> {
    let mut newest: Vec<_> = turns.values().collect();
    newest.sort_by_key(|t| std::cmp::Reverse(t.order));
    let records: Vec<_> = newest.into_iter().filter_map(|t| original(t, path, checkouts)).collect();
    // An older text stands for nothing once a later turn could not tell what was there.
    match records.first()?.as_ref()? {
        Some(text) => Some(Some(text.clone())),
        // Undo deletes a file that was not there: every turn has to agree that it was not.
        None => records.iter().all(|r| *r == Some(None)).then_some(None),
    }
}

/// The text and format `path` had on disk as `turn` began, when its bytes are known.
fn on_disk_at_start(turn: &Turn, path: &Path, checkouts: &Checkouts) -> Option<(String, format::Format)> {
    let at = turn.at.as_deref()?;
    let rel = turn.rel(path)?;
    if turn.start.unknown.contains(&rel) {
        return None;
    }
    let bytes = match worktree::saved_at_turn_start(&rel, &turn.start, &turn.dir).ok()? {
        Some(entry) => entry.filter(|entry| !entry.is_link())?.bytes,
        // Unchanged then: what Git writes for the commit, if that is as long as the file was.
        // Attributes or settings changed since would otherwise pass for what was there.
        None => {
            let (repo, head, file) = worktree::committed_at_turn_start(at, &rel, &turn.start)?;
            let record = turn.index.get(repo.root())?;
            let tracked = file.strip_prefix(repo.root()).ok()?.to_str()?;
            let Checkout::Bytes(bytes) = checkouts.file(&file, head)? else { return None };
            if turn.filtered(repo, &file) || record.sizes.get(tracked) != Some(&(bytes.len() as u64)) {
                return None;
            }
            bytes.clone()
        }
    };
    format::decode(&bytes)
}

/// The file at `rev` as text of the working tree; empty when absent there, `None` when
/// unknown.
fn version(checkouts: &Checkouts, path: &Path, rev: &str) -> Option<String> {
    match checkouts.file(path, rev)? {
        Checkout::Absent => Some(String::new()),
        Checkout::Bytes(bytes) => Some(format::decode(bytes)?.0),
        Checkout::Unknown => None,
    }
}

fn inexact(path: &Path) -> IdeError {
    let message = format!(
        "{} cannot be put back exactly: its encoding, BOM or line endings changed, \
         or its earlier text cannot be read in full",
        path.display()
    );
    IdeError::invalid(message)
}

fn moved(path: &Path) -> IdeError {
    let message = format!("{} no longer leads to the file that was changed", path.display());
    IdeError::new(ErrorKind::OutOfSync, message)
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
    /// Where `HEAD` of `repo` is now, unless the IDE is committing there.
    fn head<'a>(&self, repo: &'a Repo) -> Option<Step<'a>> {
        if self.commits.get(repo.root()).is_some_and(|gate| gate.is_locked()) {
            return None;
        }
        let (_, head) = repo.head().ok()?;
        Some(self.step(repo, head, false))
    }

    /// What `HEAD` being at `head` means; `ide`: a commit of the IDE's put it there.
    fn step<'a>(&self, repo: &'a Repo, head: Option<String>, ide: bool) -> Step<'a> {
        let none = |head| Step { repo, head, change: HeadChange::None };
        let Some(old) = self.heads.get(repo.root()).filter(|old| **old != head).cloned() else { return none(head) };
        let moved = !ide
            && repo
                .head_operation(old.as_deref(), head.as_deref())
                .is_some_and(|s| ["checkout", "reset", "pull", "rebase", "merge"].iter().any(|p| s.starts_with(p)));
        let change = match (old, head.clone()) {
            (Some(from), Some(to)) if moved => HeadChange::Checkout { from, to },
            (from, Some(to)) if !moved && (ide || self.turns.is_empty() && self.background.is_empty()) => {
                HeadChange::Commit { from, to }
            }
            _ => HeadChange::None,
        };
        Step { repo, head, change }
    }

    fn queued_in(&self, repo: &Repo) -> impl Iterator<Item = &PathBuf> {
        self.files.keys().filter(|path| path.starts_with(repo.root()))
    }

    fn apply_head(&mut self, step: Step) {
        let Step { repo, head, change } = step;
        let root = ide_core::canonicalize(repo.root()).unwrap_or_else(|_| repo.root().to_owned());
        self.repos.insert(root, store::Mark::of(repo, head.clone()));
        self.heads.insert(repo.root().to_owned(), head);
        match change {
            HeadChange::None => {}
            HeadChange::Checkout { from, to } => self.checked_out(repo, &from, &to),
            HeadChange::Commit { from, to } => self.committed(repo, from.as_deref(), &to),
        }
    }

    fn checked_out(&mut self, repo: &Repo, from: &str, to: &str) {
        for path in self.checkouts.differing(repo, from, to).unwrap_or_default().to_vec() {
            if self.unsaved.contains_key(&path) {
                continue;
            }
            let Some(text) = read(&path) else { continue };
            let filtered = self.checkouts.file(&path, to) == Some(&Checkout::Unknown);
            let committed = if filtered {
                self.checkouts.unchanged(&path, to)
            } else {
                version(&self.checkouts, &path, to).is_some_and(|committed| committed == text)
            };
            if !committed {
                continue;
            }
            self.pending.retain(|p| p.edit.path != path);
            for turn in self.turns.values_mut() {
                turn.seen.insert(path.clone(), text.clone());
            }
            if filtered {
                self.left.remove(&path);
                if self.files.contains_key(&path) {
                    self.put(path, Some(text.clone()), text);
                }
            } else if let Some(file) = self.files.get(&path) {
                // A checkout can carry an unchanged hunk while replacing other lines.
                let base = advance(file.base.as_deref(), &file.text, &text, Author::Other);
                let Some(previous) = version(&self.checkouts, &path, from) else { continue };
                let next = committed_base(base.as_deref().unwrap_or_default(), &text, &previous, &text);
                self.put(path.clone(), (base.is_some() || !next.is_empty()).then_some(next), text);
                if !self.files.contains_key(&path) {
                    self.left.remove(&path);
                }
            }
        }
    }

    fn committed(&mut self, repo: &Repo, from: Option<&str>, to: &str) {
        for path in self.queued_in(repo).cloned().collect::<Vec<_>>() {
            // Without the filter a file's versions cannot be compared. A commit that changed it
            // and left nothing of it to commit took all of it.
            if self.checkouts.file(&path, to) == Some(&Checkout::Unknown) {
                let blob = |rev: &str| repo.file_bytes_at(&path, Some(rev)).ok().flatten();
                if from.and_then(blob) != blob(to) && self.checkouts.unchanged(&path, to) {
                    let text = self.files[&path].text.clone();
                    self.left.remove(&path);
                    self.put(path, Some(text.clone()), text);
                }
                continue;
            }
            let before = match from.map(|rev| version(&self.checkouts, &path, rev)) {
                Some(None) => continue,
                before => before.flatten(),
            };
            let Some(after) = version(&self.checkouts, &path, to) else { continue };
            let f = &self.files[&path];
            let base = f.base.as_deref().unwrap_or_default();
            let next = committed_base(base, &f.text, &before.unwrap_or_default(), &after);
            if next != base {
                self.put(path.clone(), Some(next), f.text.clone());
                if !self.files.contains_key(&path) {
                    self.left.remove(&path);
                }
            }
        }
    }

    /// What an update doing `work` is going to read of Git and `asked` does not answer: more
    /// than it needs at times, never less. Nothing changes and no Git process runs here. With
    /// nothing wanted, the update goes by the `Look` before the queue is unlocked.
    fn look<'a>(&self, work: &Work<'a>, asked: &Checkouts) -> (Wanted<'a>, Look<'a>) {
        let mut wanted = Wanted::default();
        let mut look = Look::default();
        // Files that may enter the queue with a base known by then: only its format is read.
        let mut entering = self.entering(work);
        for (repo, ide) in &work.heads {
            let step = match ide {
                Some(commit) => Some(self.step(repo, commit.head.clone(), commit.done)),
                None => self.head(repo),
            };
            if let Some(step) = step {
                self.want_head(&step, asked, &mut wanted, &mut entering);
                look.heads.push(step);
            }
        }
        if let Some(scan) = &work.scan {
            look.reported = self.reported(scan.at);
            let candidates = self.candidates(scan, &look.reported);
            let mut unknown = false;
            for path in &candidates {
                let moves = entering.contains(path);
                if self.files.contains_key(path) && !moves {
                    continue;
                }
                if self.last_known(path).is_some() && !moves {
                    self.want_format(path, asked, &mut wanted);
                } else {
                    unknown = true;
                    self.turns.values().for_each(|turn| turn.want(path, true, asked, &mut wanted));
                }
            }
            let mut gone = candidates.into_iter().filter(|path| matches!(path.try_exists(), Ok(false)));
            if let (true, Some(old), None) = (unknown, gone.next(), gone.next()) {
                self.turns.values().for_each(|turn| turn.want(&old, true, asked, &mut wanted));
                look.gone = Some(old);
            }
        }
        entering.iter().for_each(|path| self.want_format(path, asked, &mut wanted));
        (wanted, look)
    }

    fn want_format(&self, path: &Path, asked: &Checkouts, wanted: &mut Wanted) {
        if let Some(turn) = self.earliest(path) {
            turn.want(path, false, asked, wanted);
        }
    }

    fn want_head<'a>(
        &self,
        step: &Step<'a>,
        asked: &Checkouts,
        wanted: &mut Wanted<'a>,
        entering: &mut BTreeSet<PathBuf>,
    ) {
        let repo = step.repo;
        let queued = |path: &PathBuf| self.files.contains_key(path) || entering.contains(path);
        let (paths, from, to): (BTreeSet<_>, _, _) = match &step.change {
            HeadChange::None => return,
            HeadChange::Checkout { from, to } => {
                let Some(paths) = asked.differing(repo, from, to) else {
                    wanted.differing.push((repo, from.clone(), to.clone()));
                    return;
                };
                (paths.iter().cloned().collect(), Some(from), to)
            }
            HeadChange::Commit { from, to } => {
                let paths = self.files.keys().chain(entering.iter()).filter(|path| path.starts_with(repo.root()));
                (paths.cloned().collect(), from.as_ref(), to)
            }
        };
        // One that leaves the queue here may come back to it in the same update.
        let queued: BTreeSet<_> = paths.iter().filter(|path| queued(path)).cloned().collect();
        let mut files = |rev: &str, paths: &BTreeSet<PathBuf>| {
            let paths: BTreeSet<_> =
                paths.iter().filter(|path| asked.asked_file(path, rev).is_none()).cloned().collect();
            if !paths.is_empty() {
                wanted.heads.push((repo, rev.to_owned(), paths));
            }
        };
        files(to, &paths);
        if let Some(from) = from {
            files(from, &queued);
        }
        entering.extend(queued);
        let unknown: Vec<_> = paths
            .into_iter()
            .filter(|path| asked.asked_file(path, to) == Some(&Checkout::Unknown) && !asked.asked_unchanged(path, to))
            .collect();
        if !unknown.is_empty() {
            wanted.unchanged.push((repo, to.clone(), unknown));
        }
    }

    /// The files that may enter the queue by what the documents reported, by a change that
    /// waits for its author, or by what `work` does for the user.
    fn entering(&self, work: &Work) -> BTreeSet<PathBuf> {
        let mut edits: BTreeMap<&Path, (usize, bool)> = BTreeMap::new();
        for edit in self.heard.iter().chain(self.pending.iter().map(|pending| &pending.edit)) {
            let (times, outside) = edits.entry(&edit.path).or_default();
            *times += 1;
            *outside |= matches!(edit.origin, Origin::Disk | Origin::AgentTool | Origin::Closed);
        }
        // What the user does only brings back a change undone before.
        let returns = |path: &Path| self.removed.text(path).is_some();
        let mut entering: BTreeSet<_> = edits
            .into_iter()
            .filter(|(path, (times, outside))| {
                if self.files.contains_key(*path) {
                    // It leaves by one edit and is back by another, or by what the scan finds.
                    *times > 1 || work.scan.is_some() || *outside && self.unsaved.contains_key(*path)
                } else {
                    *outside || returns(path)
                }
            })
            .map(|(path, _)| path.to_owned())
            .collect();
        entering.extend(work.touched.iter().filter(|p| returns(p) || self.files.contains_key(*p)).cloned());
        if work.buffers || work.scan.is_some() {
            entering.extend(self.unsaved.keys().cloned());
        }
        entering
    }

    /// The turn whose record of `path` is the oldest.
    fn earliest(&self, path: &Path) -> Option<&Turn> {
        self.turns.values().filter(|turn| turn.rel(path).is_some()).min_by_key(|turn| turn.order)
    }

    /// Whether no other turn is on review. Beside one, what changed is its agent's: a second
    /// look at the checkout would take for seen what that agent wrote since the first.
    fn alone(&self, id: &str) -> bool {
        !self.turns.iter().any(|(other, turn)| other != id && turn.reviewed() && !turn.over)
    }

    /// The checkpoint is taken while the session starts, the prompt sent later: whatever
    /// changed in between was on disk before the agent was asked, whoever wrote it.
    fn take_as_before_prompt(&mut self, id: &str, changed: BTreeSet<String>) {
        if !self.alone(id) {
            return;
        }
        let Some(at) = self.turns.get(id).and_then(|turn| turn.at.clone()) else { return };
        let over = self.turns.iter().filter(|(other, turn)| *other == id || turn.over);
        let tasks: Vec<_> = over.filter_map(|(_, turn)| turn.task.upgrade()).collect();
        let mut gone = Vec::new();
        for rel in changed {
            let path = at.base.join(&rel);
            // By a subagent that works on since an earlier turn: still to be taken in.
            if tasks.iter().any(|task| task.subagent_wrote(&path, modified(&path))) {
                continue;
            }
            if let Some(text) = read(&path) {
                if let Ok(bytes) = std::fs::read(&path) {
                    self.vouch(&path, &bytes);
                }
                if let Some(turn) = self.turns.get_mut(id) {
                    turn.seen.insert(path, text);
                }
            } else if matches!(path.try_exists(), Ok(false)) {
                gone.push(rel);
            }
        }
        // Deleted by now: one the agent makes there is new.
        if !gone.is_empty()
            && let Some(turn) = self.turns.get_mut(id)
        {
            let start = Arc::make_mut(&mut turn.start);
            for rel in gone {
                start.before.insert(rel, None);
            }
        }
    }

    /// The last text the queue knew of a file that is not in it.
    fn last_known(&self, path: &Path) -> Option<&str> {
        // Undo remembers a deleted new file as empty for Cmd+Z. During a turn, let the last
        // seen text or the checkpoint distinguish empty from absent.
        let removed = self.removed.text(path).filter(|text| !text.is_empty() || self.turns.is_empty());
        let seen = || self.turns.values().find_map(|turn| turn.seen.get(path));
        removed.or_else(|| seen().map(String::as_str))
    }

    /// The files the edit cards of the turns name.
    fn reported(&self, at: &worktree::TurnRepos) -> BTreeSet<PathBuf> {
        let mut reported = BTreeSet::new();
        for task in self.turns.values().filter_map(|turn| turn.task.upgrade()) {
            let (cwd, _, _) = task.last_turn();
            reported.extend(task.reported_turn_files(&cwd, &at.base, None).into_iter().map(|p| at.base.join(p)));
        }
        reported
    }

    /// The files a scan goes through.
    fn candidates(&self, scan: &Scan, reported: &BTreeSet<PathBuf>) -> BTreeSet<PathBuf> {
        let mut candidates: BTreeSet<_> = self.files.keys().chain(reported).cloned().collect();
        candidates.extend(self.removed.paths().filter(|p| scan.full || scan.paths.contains(*p)).cloned());
        for turn in self.turns.values().filter(|turn| turn.task.strong_count() > 0) {
            if let Some(changed) = scan.changed.get(&turn.order)
                && let Some(own) = &turn.at
            {
                candidates.extend(changed.iter().map(|p| own.base.join(p)));
            }
        }
        candidates
    }

    fn scan(&mut self, scan: &Scan, look: &Look, open: &BTreeSet<PathBuf>, unheard: &mut Unheard) {
        let at = scan.at;
        let candidates = self.candidates(scan, &look.reported);
        for turn in self.turns.values_mut().filter(|turn| turn.task.strong_count() > 0) {
            if let Some(changed) = scan.changed.get(&turn.order)
                && turn.at.is_some()
            {
                turn.ignored_changed |= changed.iter().any(|p| p == ".gitignore" || p.ends_with("/.gitignore"));
            }
        }
        let missing: Vec<_> = candidates.iter().filter(|p| matches!(p.try_exists(), Ok(false))).cloned().collect();
        for path in &missing {
            if self.files.contains_key(path) && self.deleted.insert(path.clone()) {
                self.revision = self.revision.wrapping_add(1);
            }
        }
        // Documents dropped without being closed take their buffers with them too.
        for path in self.unsaved.keys().filter(|p| !open.contains(*p)).cloned().collect::<Vec<_>>() {
            self.give_up(path);
        }
        for path in candidates {
            if self.unsaved.contains_key(&path) {
                self.written_under(&path);
                continue;
            }
            if open.contains(&path) || missing.contains(&path) || at.owner(&path).is_none() {
                continue;
            }
            if self.left_out.contains(&path) {
                continue;
            }
            if !ide_core::canonicalize(&path).is_ok_and(|canonical| canonical.starts_with(&at.base)) {
                continue;
            }
            let Some(text) = self.on_disk(&path, unheard) else { continue };
            self.check_vouched(&path, &text);
            if self.deleted.remove(&path) {
                self.revision = self.revision.wrapping_add(1);
            }
            if self.turns.values().any(|t| t.seen.get(&path) == Some(&text)) {
                continue;
            }
            let known = self.files.get(&path).map(|f| f.text.as_str()).or_else(|| self.last_known(&path));
            let mut prior = known.map(|text| Some(text.to_owned()));
            if prior.is_none() {
                if self.turns.values().any(|t| t.rel(&path).is_some_and(|rel| t.start.unknown.contains(&rel))) {
                    continue;
                }
                prior = before_turns(&self.turns, &path, &self.checkouts);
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
                    && look.gone.as_ref() == Some(old)
                    && let Some(Some(base)) = before_turns(&self.turns, old, &self.checkouts)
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
                self.remember_rewritten(&path, &text);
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

/// `path` as the queue names it, itself not followed should it be a link.
fn known_as(path: &Path) -> PathBuf {
    let real = path
        .parent()
        .zip(path.file_name())
        .and_then(|(parent, name)| Some(ide_core::canonicalize(parent).ok()?.join(name)));
    real.unwrap_or_else(|| path.to_owned())
}

/// The files at or under `path`, by the names the queue knows them by. Links are not followed:
/// what they point at did not move with `path`, and may lead anywhere.
fn files_under(path: &Path) -> Vec<PathBuf> {
    let mut left = vec![known_as(path)];
    let mut files = Vec::new();
    while let Some(path) = left.pop() {
        let Ok(meta) = std::fs::symlink_metadata(&path) else { continue };
        if meta.is_file() {
            files.push(path);
        } else if meta.is_dir()
            && let Ok(entries) = std::fs::read_dir(&path)
        {
            left.extend(entries.flatten().map(|e| e.path()));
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
    fn project_root(&self) -> PathBuf {
        let root = &self.paths.project_root;
        ide_core::canonicalize(root).unwrap_or_else(|_| root.clone())
    }

    fn review_checkout(&self, state: &State) -> PathBuf {
        state.checkout.clone().unwrap_or_else(|| self.project_root())
    }

    fn flush_review(self: &Arc<Self>) {
        self.review_update(|_| {});
    }

    fn review_update<T>(self: &Arc<Self>, action: impl FnOnce(&mut State) -> T) -> T {
        self.review_work(Work::default(), action)
    }

    /// Takes the documents' edits in, does `work` and then `action`, all of it with the queue
    /// locked once. Git is asked before, with the queue free: whatever is found missing under the
    /// lock is asked without it, and the update starts over with nothing changed yet.
    fn review_work<T>(self: &Arc<Self>, work: Work, action: impl FnOnce(&mut State) -> T) -> T {
        let mut asked = Checkouts::default();
        let mut open = None;
        let (mut state, look) = loop {
            let mut state = self.review.state.lock();
            self.review_hear(&mut state);
            let (wanted, look) = state.look(&work, &asked);
            if !wanted.is_empty() {
                drop(state);
                asked.ask(wanted);
                // Git takes a while: a file opened meanwhile must not pass for closed.
                open = None;
            } else if let Some(scan) = work.scan.as_ref().filter(|_| open.is_none()) {
                drop(state);
                let documents = self.review.documents.lock().clone();
                open = Some(documents.map(|sync| sync(scan.full)).unwrap_or_default());
            } else {
                break (state, look);
            }
        };
        state.checkouts = asked;
        let (revision, waiting) = (state.revision, state.waiting());
        for edit in std::mem::take(&mut state.heard) {
            match edit.origin {
                Origin::Ide | Origin::AgentTool => {
                    state.unwritten.insert(edit.path.clone());
                }
                Origin::Disk | Origin::Save | Origin::Closed => {
                    state.unwritten.remove(&edit.path);
                }
                Origin::User => {}
            }
            state.edit(edit);
        }
        state.flush(false);
        let mut look = look;
        for step in std::mem::take(&mut look.heads) {
            state.apply_head(step);
        }
        if let Some(scan) = &work.scan {
            state.scan(scan, &look, &open.unwrap_or_default(), &mut Unheard::new(&self.review));
        }
        let result = action(&mut state);
        state.confirm_reported();
        state.checkouts = Checkouts::default();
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
        let left_out = !state.left_out.is_empty() && !std::mem::replace(&mut state.told, true);
        let dirty = left_out || revision != state.revision || waiting != state.waiting();
        if state.turns.is_empty() && state.files.is_empty() && !state.commits.values().any(|gate| gate.is_locked()) {
            state.unsaved.retain(|_, u| u.outside.is_some());
            state.unwritten.clear();
            state.heads.clear();
            state.repos.clear();
        }
        if state.turns.is_empty() {
            state.vouched.clear();
            state.left_out.clear();
            state.told = false;
        }
        let active = state.active();
        self.review.active.store(active, Ordering::Release);
        if !state.removed.paths().eq(self.review.recall.read().iter()) {
            *self.review.recall.write() = state.removed.paths().cloned().collect();
        }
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
            self.emit(AgentEvent::Review { files, left_out });
        }
        result
    }

    /// Takes over what the documents reported since the last time, in its order.
    fn review_hear(&self, state: &mut State) {
        let edits = std::mem::take(&mut *self.review.edits.lock());
        let checkout = self.review_checkout(state);
        for mut edit in edits {
            // A document keeps the path it was opened by; the queue knows files by their real
            // one. Resolved here: the observer runs under the document's lock.
            if let Ok(real) = ide_core::canonicalize(&edit.path) {
                edit.path = real;
            }
            if edit.path.starts_with(&checkout) {
                state.heard.push(edit);
            }
        }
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
        let root = self.project_root();
        let mut store = store::Store::new(self.paths.store_dir.join("review"), root);
        if let Some(saved) = store.read() {
            let mut state = self.review.state.lock();
            state.restore(saved);
            state.stamp = state.stamp();
            self.review.active.store(state.active(), Ordering::Release);
        }
        *self.review.store.lock() = Some(store);
    }

    fn reconcile(
        self: &Arc<Self>,
        paths: &[PathBuf],
        full: bool,
        action: impl FnOnce(&mut State),
    ) -> Option<worktree::TurnEndSnapshot> {
        if !crate::git_enabled(self) || !self.review_trusted() {
            return None;
        }
        let root = &self.paths.project_root;
        let known = crate::known_repos(self, root);
        let git = self.git_executable.read().as_ref().and_then(|hook| hook());
        ide_vcs::with_git_executable(git.as_deref(), || {
            worktree::with_known_repos(known, || {
                let Ok(Some(at)) = worktree::TurnRepos::of(root) else { return None };
                let checkout = ide_core::canonicalize(&at.base).unwrap_or_else(|_| at.base.clone());
                self.review.state.lock().checkout = Some(checkout);
                let mut shared_end = None;
                // Asked before the files are read: what an agent wrote until it was done is in.
                let done = if full { self.review.state.lock().done_turns() } else { BTreeSet::new() };
                let scan = (full || !paths.is_empty()).then(|| {
                    let (changed, captured_end) = self.review_changes(&at, paths, full);
                    shared_end = captured_end;
                    Scan { at: &at, paths, full, changed }
                });
                let heads = at.repos.iter().map(|repo| (repo.as_ref(), None)).collect();
                self.review_work(Work { heads, scan, ..Default::default() }, |state| {
                    // The turn that ends here is the one whose cards name the files.
                    state.confirm_reported();
                    action(state);
                    if !done.is_empty() {
                        let still = state.done_turns();
                        state.turns.retain(|_, turn| !(done.contains(&turn.order) && still.contains(&turn.order)));
                    }
                    // A file the IDE is moving is not deleted: `review_move` waits for this update.
                    let moving = self.review.moving.read().as_ref().is_some_and(|moving| moving());
                    if state.turns.is_empty() && !moving {
                        for path in std::mem::take(&mut state.deleted) {
                            state.forget_deleted(&path);
                        }
                    }
                });
                shared_end
            })
        })
    }

    /// Reads, with the queue free, which files changed in the turns. When a full scan is needed,
    /// shares one checkout snapshot across all turns observing the same [`worktree::TurnRepos`] set
    /// and returns it so the caller (`record_turn_changes` / `review_before_prompt`) can reuse it
    /// without rescanning.
    fn review_changes(
        &self,
        at: &worktree::TurnRepos,
        paths: &[PathBuf],
        full: bool,
    ) -> (Changed, Option<worktree::TurnEndSnapshot>) {
        let turns: Vec<_> = {
            let state = self.review.state.lock();
            state.turns.values().map(|t| (t.order, t.task.clone(), t.start.clone())).collect()
        };
        // Ignore rules can expose old files in the same watcher batch as a new path.
        let mut scoped = paths.to_vec();
        if !full {
            let folders: BTreeSet<_> = paths
                .iter()
                .flat_map(|path| path.ancestors().skip(1).take_while(move |dir| dir.starts_with(&at.base)))
                .collect();
            scoped.extend(folders.into_iter().map(|dir| dir.join(".gitignore")));
        }
        let canon = |p: &Path| ide_core::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
        let canon_base = canon(&at.base);
        let at_repo_roots: Vec<PathBuf> = at.repos.iter().map(|repo| canon(repo.root())).collect();
        let mut shared_end: Option<worktree::TurnEndSnapshot> = None;
        let mut all_changed = Changed::new();
        for (order, task, start) in turns {
            let Some(task) = task.upgrade() else { continue };
            let (cwd, _, _) = task.last_turn();
            let changed = if full {
                let matches_at = worktree::TurnRepos::of(&cwd).ok().flatten().is_some_and(|turn_at| {
                    canon(&turn_at.base) == canon_base
                        && turn_at.repos.len() == at_repo_roots.len()
                        && turn_at.repos.iter().zip(&at_repo_roots).all(|(repo, root)| canon(repo.root()) == *root)
                });
                if matches_at {
                    let end_res = match &shared_end {
                        Some(end) => Ok(end),
                        None => worktree::snapshot_end(at, None).map(|end| shared_end.insert(end) as &_),
                    };
                    end_res.and_then(|end| worktree::changed_in_turn_from_end(at, &start, end, None))
                } else {
                    worktree::changed_in_turn(&cwd, &start)
                }
            } else {
                worktree::changed_in_turn_scoped(
                    &cwd,
                    &start,
                    &mut start.before.clone(),
                    &mut BTreeMap::new(),
                    &scoped,
                    &[],
                    None,
                )
            };
            if let Ok((_, changed)) = changed {
                all_changed.insert(order, changed);
            }
        }
        (all_changed, shared_end)
    }

    /// Ends the start of a turn. The checkout is read with the queue free: what is saved
    /// meanwhile finds the turn `starting`.
    fn review_before_prompt(
        self: &Arc<Self>,
        id: &str,
        cwd: &Path,
        precomputed_end: Option<&worktree::TurnEndSnapshot>,
    ) {
        let start = {
            let state = self.review.state.lock();
            state.turns.get(id).filter(|_| state.alone(id)).map(|turn| turn.start.clone())
        };
        let start = start.filter(|_| crate::git_enabled(self) && self.review_trusted());
        let changed = start.and_then(|start| {
            let known = crate::known_repos(self, &self.paths.project_root);
            let git = self.git_executable.read().as_ref().and_then(|hook| hook());
            let read = || {
                worktree::with_known_repos(known, || {
                    if let Some(end) = precomputed_end
                        && let Ok(Some(at)) = worktree::TurnRepos::of(cwd)
                        && end.matches(&at)
                    {
                        return worktree::changed_in_turn_from_end(&at, &start, end, None);
                    }
                    worktree::changed_in_turn(cwd, &start)
                })
            };
            Some(ide_vcs::with_git_executable(git.as_deref(), read).ok()?.1)
        });
        self.review_update(|state| {
            if let Some(changed) = changed {
                state.take_as_before_prompt(id, changed);
            }
            if let Some(turn) = state.turns.get_mut(id) {
                turn.starting = false;
            }
        });
    }

    pub(super) fn review_changed(self: &Arc<Self>, paths: &[PathBuf], full: bool) {
        let shared = self.clone();
        if !self.review.active.load(Ordering::Acquire) {
            // Nothing but what was undone is followed, and without asking Git.
            let recall = self.review.recall.read();
            let back: Vec<_> = paths.iter().filter(|p| recall.contains(*p)).cloned().collect();
            if !back.is_empty() {
                self.runtime.spawn_blocking(move || {
                    let work = Work { touched: &back, ..Default::default() };
                    shared.review_work(work, |state| back.iter().for_each(|path| state.recall(path)));
                });
            }
            return;
        }
        let mut reported = self.review.reported.lock();
        reported.paths.extend(paths.iter().cloned());
        reported.full |= full;
        // One update at a time, with the next one for all that is reported meanwhile: they come
        // faster than a repository is read.
        if !std::mem::replace(&mut reported.taken, true) {
            self.runtime.spawn_blocking(move || shared.review_reported());
        }
    }

    fn review_reported(self: &Arc<Self>) {
        /// Should an update panic, the next report still finds someone.
        struct Leave<'a>(&'a Mutex<Reported>);
        impl Drop for Leave<'_> {
            fn drop(&mut self) {
                if std::thread::panicking() {
                    self.0.lock().taken = false;
                }
            }
        }
        let _leave = Leave(&self.review.reported);
        loop {
            let (paths, full) = {
                let mut reported = self.review.reported.lock();
                if reported.paths.is_empty() && !reported.full {
                    // Under the same lock: what is reported from here on starts another one.
                    reported.taken = false;
                    return;
                }
                (std::mem::take(&mut reported.paths), std::mem::take(&mut reported.full))
            };
            self.reconcile(&Vec::from_iter(paths), full, |_| {});
        }
    }

    pub(super) fn review_mode(self: &Arc<Self>, id: &str, on: bool) {
        if !on && !self.review.active.load(Ordering::Acquire) {
            return;
        }
        ordered_update(|| {
            let joined = on && !self.review.state.lock().turns.contains_key(id) && self.review_join(None);
            if joined || self.review.state.lock().turns.get(id).is_some_and(|t| t.enabled != on) {
                self.reconcile(&[], true, |state| {
                    if let Some(turn) = state.turns.get_mut(id) {
                        turn.enabled = on;
                    }
                });
            }
        });
    }

    /// Records, not yet on review, the turns under way that began while there was nothing to
    /// review; returns whether there were any. The full comparison that must follow takes what
    /// their agents wrote until now as seen.
    fn review_join(self: &Arc<Self>, except: Option<&str>) -> bool {
        let Some(tasks) = self.all_tasks.get().and_then(Weak::upgrade) else { return false };
        let tasks: Vec<_> = tasks.read().values().cloned().collect();
        let mut joined = false;
        for task in tasks {
            if except == Some(task.id.as_str()) || self.review.state.lock().turns.contains_key(&task.id) {
                continue;
            }
            let (under_way, over) = {
                let s = task.state.lock();
                let turns = crate::turn_starts(&s.history.conversation.main.entries).len();
                let working = s.busy || crate::has_active_subagent(&s.history.conversation);
                // Before its start is recorded, the last record is the previous turn's.
                (s.task.isolation == Isolation::Local && working && s.history.turns.len() == turns, !s.busy)
            };
            let (cwd, Some(checkpoint), dir) = task.last_turn() else { continue };
            if !under_way {
                continue;
            }
            let order = {
                let mut state = self.review.state.lock();
                state.started += 1;
                state.started
            };
            let mut turn = Turn::new(Arc::downgrade(&task), &cwd, checkpoint, dir, false, order);
            turn.over = over;
            self.review.state.lock().turns.insert(task.id.clone(), turn);
            joined = true;
        }
        joined
    }

    /// Whether what changes in the checkout now may be an agent's on review.
    pub(super) fn review_under_way(&self) -> bool {
        let state = self.review.state.lock();
        // A turn only starting counts: an exit now has to end it, or it is saved as under way.
        state.active() && (!state.background.is_empty() || state.turns.values().any(|t| t.enabled))
    }

    /// The agents are stopped by an orderly exit: what they wrote is compared now and their
    /// turns end here, so that what changes before the next start is not taken for theirs.
    fn review_trusted(&self) -> bool {
        let trust = self.repo_trust.read().clone();
        trust.is_none_or(|trusted| trusted(&self.project_root()))
    }

    /// Revoking trust stops the agents too, and no Git may run for them then: without the
    /// turns' records nothing that follows looks into the repository.
    pub(super) fn review_distrust(&self) {
        let nothing = {
            let state = self.review.state.lock();
            state.turns.is_empty() && state.background.is_empty() && !state.active()
        };
        if !nothing && !self.review_trusted() {
            let mut state = self.review.state.lock();
            state.turns.clear();
            state.background.clear();
        }
    }

    pub(super) fn review_finish(self: &Arc<Self>, under_way: bool) {
        if under_way {
            self.review_work(Work { buffers: true, ..Default::default() }, State::give_up_buffers);
            self.reconcile(&[], true, |_| {});
            self.review_update(|state| {
                state.flush(true);
                state.turns.clear();
                state.background.clear();
            });
        }
        self.save_review();
    }

    pub(super) fn review_rollback(self: &Arc<Self>, paths: &[PathBuf]) {
        if !self.review.active.load(Ordering::Acquire) {
            return;
        }
        self.review_work(Work { touched: paths, ..Default::default() }, |state| {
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

#[derive(Clone, Copy, PartialEq)]
enum Boundary {
    /// A turn starts with a message, not sent yet.
    Prompt,
    /// The agent has begun a turn by itself.
    Woke,
    End,
}

/// The files an edit card names, as it does; none for any other entry and for an edit that failed.
fn edited(entry: &crate::AgentEntry) -> impl Iterator<Item = &PathBuf> {
    let (diffs, locations) = match entry {
        crate::AgentEntry::Tool { status: crate::AgentToolStatus::Failed, .. } => (&[][..], &[][..]),
        crate::AgentEntry::Tool { kind, locations, diffs, .. } => {
            (diffs.as_slice(), if crate::is_edit_tool_kind(kind) { locations.as_slice() } else { &[] })
        }
        _ => (&[][..], &[][..]),
    };
    diffs.iter().map(|d| &d.path.0).chain(locations.iter().map(|l| &l.0))
}

impl Task {
    /// Whether an edit card of a subagent names `path` and ran when that was last `modified`.
    /// Unlike the cards of a turn under way, they go on beside the user's own work, so the name
    /// alone is not enough.
    fn subagent_wrote(&self, path: &Path, modified: Option<f64>) -> bool {
        let state = self.state.lock();
        let (conversation, cwd) = (&state.history.conversation, &state.task.cwd.0);
        let since = conversation.main.entries.iter().find_map(|entry| match entry {
            crate::AgentEntry::User { sent_ms, .. } => *sent_ms,
            _ => None,
        });
        let now = crate::now_ms();
        conversation.subagent_entries().flat_map(|(_, entries)| entries).any(|entry| {
            let crate::AgentEntry::Tool { started_ms: Some(started), ended_ms, .. } = entry else { return false };
            let window = (*started, ended_ms.unwrap_or(now));
            let ran = worktree::WriteWindows { turn_start: since.unwrap_or(*started), windows: vec![window] };
            modified.is_none_or(|at| !ran.written_by_others(at, now))
                && edited(entry).any(|name| {
                    let name = worktree::normalize_lexical(&cwd.join(name));
                    name == path || name.file_name() == path.file_name() && known_as(&name) == path
                })
        })
    }

    /// Whether a subagent is still at work, in a turn or after it.
    fn subagent_works(&self) -> bool {
        self.live.lock().as_ref().is_some_and(|live| !live.peer.is_closed())
            && crate::has_active_subagent(&self.state.lock().history.conversation)
    }

    /// The files the turn's edit cards name, its subagents' included, relative to the checkout at
    /// `cwd`; with `since`, only those at work after it. The paths stay as reported: the queue is
    /// keyed by them, not by claim keys.
    fn reported_turn_files(&self, cwd: &Path, base_root: &Path, since: Option<f64>) -> BTreeSet<String> {
        let state = self.state.lock();
        let conversation = &state.history.conversation;
        let mut reported = BTreeSet::new();
        let Some(start) = crate::turn_starts(&conversation.main.entries).last().copied() else { return reported };
        crate::walk_turn_entries(conversation, start, |entry| {
            if let crate::AgentEntry::Tool { ended_ms: Some(ended), .. } = entry
                && since.is_some_and(|since| *ended < since)
            {
                return;
            }
            for path in edited(entry) {
                if let Ok(rel) = worktree::rel_in(base_root, &worktree::normalize_lexical(&cwd.join(path))) {
                    reported.insert(rel);
                }
            }
        });
        reported
    }

    pub(super) async fn sync_review_mode(&self) -> IdeResult<()> {
        let shared = self.shared.clone();
        if !shared.review_option() && !shared.review.active.load(Ordering::Acquire) {
            return Ok(());
        }
        let next = self.state.lock().snapshot();
        crate::blocking(move || {
            shared.review_mode(&next.id, shared.reviewed(&next));
            Ok(())
        })
        .await
    }

    pub(super) async fn review_turn(self: &Arc<Self>, start: bool) -> Option<worktree::TurnEndSnapshot> {
        let task = self.clone();
        let boundary = if start { Boundary::Prompt } else { Boundary::End };
        crate::blocking(move || Ok(task.review_boundary(boundary))).await.ok().flatten()
    }

    /// The agent began a turn by itself, or (`start` false) ended it. What it says next is taken
    /// in only after the checkout is recorded: to write, it needs an answer of its model first.
    pub(super) fn review_own_turn(self: &Arc<Self>, start: bool) {
        let boundary = if start { Boundary::Woke } else { Boundary::End };
        ordered_update(|| drop(self.review_boundary(boundary)));
    }

    fn review_boundary(self: &Arc<Self>, boundary: Boundary) -> Option<worktree::TurnEndSnapshot> {
        if self.state.lock().task.isolation != Isolation::Local {
            return None;
        }
        let woke_ms = (boundary == Boundary::Woke).then(crate::now_ms);
        let start = boundary != Boundary::End;
        let (cwd, mut checkpoint, dir) = self.last_turn();
        let active = self.shared.review.active.load(Ordering::Acquire);
        let next = self.state.lock().snapshot();
        let enabled = start && self.shared.reviewed(&next);
        // Nothing to review and nothing waiting: the turn does no work for it, and is
        // recorded by `review_join` if that changes.
        // With the option off and nothing waiting the turn does no work for review, and is
        // recorded by `review_join` if that changes. With it on, the checkout is recorded
        // now even in a mode not reviewed: the mode may change mid-turn.
        if start && !active && !self.shared.review_option() {
            return None;
        }
        if !start && !active && !self.shared.review.state.lock().turns.contains_key(&self.id) {
            return None;
        }
        if start && (active || enabled) {
            self.shared.review_join(Some(&self.id));
        }
        let records = crate::git_enabled(&self.shared) && self.shared.review_trusted();
        let git = self.shared.git_executable.read().as_ref().and_then(|hook| hook());
        if woke_ms.is_some() {
            let known = crate::known_repos(&self.shared, &cwd);
            checkpoint = records
                .then(|| {
                    let record = || worktree::with_known_repos(known, || worktree::start_turn(&cwd, &dir));
                    ide_vcs::with_git_executable(git.as_deref(), record)
                })
                .and_then(|start| start.inspect_err(|e| tracing::warn!("recording the agent's own turn: {e}")).ok())
                .map(Arc::new);
        }
        let turn = checkpoint.filter(|_| start).map(|checkpoint| {
            ide_vcs::with_git_executable(git.as_deref(), || {
                let mut turn = Turn::new(Arc::downgrade(self), &cwd, checkpoint, dir, enabled, 0);
                if self.shared.review_option() && records {
                    turn.record_checkout();
                }
                turn.starting = boundary == Boundary::Prompt;
                turn.woke_ms = woke_ms;
                turn
            })
        });
        let update = |state: &mut State| {
            if start {
                if let Some(mut turn) = turn {
                    state.started += 1;
                    turn.order = state.started;
                    state.turns.insert(self.id.clone(), turn);
                }
            } else {
                state.flush(true);
                match state.turns.get_mut(&self.id) {
                    Some(turn) if self.subagent_works() => turn.over = true,
                    _ => drop(state.turns.remove(&self.id)),
                }
            }
        };
        // Even a disabled turn may switch mode later or overlap another task.
        let shared_end = if active || enabled {
            // In full at the start too: what waits is read before the prompt is sent.
            self.shared.reconcile(&[], true, update)
        } else {
            ide_vcs::with_git_executable(git.as_deref(), || self.shared.review_update(update));
            None
        };
        if boundary == Boundary::Prompt {
            self.shared.review_before_prompt(&self.id, &cwd, shared_end.as_ref());
        }
        self.shared.save_review();
        shared_end
    }

    /// The record of the checkout its turn on review is compared with.
    pub(super) fn review_start(&self) -> Option<Arc<worktree::TurnStart>> {
        self.shared.review.state.lock().turns.get(&self.id).map(|turn| turn.start.clone())
    }

    pub(super) fn review_background(&self) {
        let task = self.state.lock();
        if task.task.isolation != Isolation::Local {
            return;
        }
        let background = !task.task.background.is_empty();
        drop(task);
        let wanted = self.shared.review.active.load(Ordering::Acquire) || self.shared.review_option();
        if !wanted && !self.shared.review.state.lock().background.contains(&self.id) {
            return;
        }
        let update = |state: &mut State| {
            if background && wanted {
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

impl Shared {
    /// Whether the document of `path` writes `base` back to the very bytes it had: the one
    /// question every write of the text before the agent is asked. The document may save
    /// otherwise than the file reads now, by a setting or a choice made for it. Asks the
    /// documents, so never with the queue locked.
    fn saves_same(&self, path: &Path, base: &str, format: &format::Format) -> bool {
        // Only a manager without a project has no documents, and it writes nothing.
        let Some(encode) = self.review.encoder.read().clone() else { return true };
        let original = format.encode(base);
        original.is_some() && encode(path, base) == original
    }

    /// Whether `path` still leads to the queued file itself: a folder above it replaced by a
    /// link would send a write or a delete elsewhere.
    fn in_place(&self, state: &State, path: &Path) -> bool {
        ide_core::canonicalize(path).is_ok_and(|real| real == path && real.starts_with(self.review_checkout(state)))
    }
}

impl AgentManager {
    /// Asked again right before `plan` is written.
    pub fn review_check_paths(&self, plan: &[ReviewUndo]) -> IdeResult<()> {
        let state = self.shared.review.state.lock();
        match plan.iter().find(|undo| !self.shared.in_place(&state, &undo.path)) {
            Some(undo) => Err(moved(&undo.path)),
            None => Ok(()),
        }
    }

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

    pub fn set_review_moving_hook(&self, moving: impl Fn() -> bool + Send + Sync + 'static) {
        *self.shared.review.moving.write() = Some(Arc::new(moving));
    }

    pub fn set_review_encoder(&self, encode: impl Fn(&Path, &str) -> Option<Vec<u8>> + Send + Sync + 'static) {
        *self.shared.review.encoder.write() = Some(Arc::new(encode));
    }

    pub fn observing_review(&self) -> bool {
        self.shared.review.active.load(Ordering::Acquire)
    }

    /// Whether what happens to `path` in the editor matters to the queue.
    pub fn watches_review(&self, path: &Path) -> bool {
        if self.observing_review() {
            return true;
        }
        let recall = self.shared.review.recall.read();
        // Asked on every edit of every document: the disk is asked only for a file that shares
        // its name with one remembered, which covers a folder reached through a link.
        recall.contains(path)
            || recall.iter().any(|known| known.file_name() == path.file_name())
                && ide_core::canonicalize(path).is_ok_and(|real| recall.contains(&real))
    }

    pub fn review_edit(&self, path: &Path, origin: Origin, before: &str, after: &str) {
        if !self.watches_review(path) || before.len().max(after.len()) as u64 > worktree::SAVED_MAX {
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

    fn record_ide_writes(&self, paths: &[PathBuf]) {
        for writes in self.shared.local_ide_writes.lock().values_mut() {
            writes.extend(paths.iter().cloned().map(worktree::normalize_path_key));
        }
    }

    /// The IDE made these files for the user (New File, paste, Copy, Save As): what they hold
    /// is no edit of an agent's, even while one of its commands runs.
    pub fn review_ide_created(&self, path: &Path) {
        if !self.observing_review() && self.shared.local_ide_writes.lock().is_empty() {
            return;
        }
        let files = files_under(path);
        self.record_ide_writes(&files);
        if !self.observing_review() {
            return;
        }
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
        // Walked before the queue is locked.
        let moved = files_under(to);
        // Before returning: a scan that ran first would take the old path for a deleted file.
        self.shared.review_update(|state| {
            let checkout = self.shared.review_checkout(state);
            let paths: Vec<_> = state.files.keys().filter(|p| p.starts_with(from)).cloned().collect();
            for path in paths {
                let target = to.join(path.strip_prefix(from).unwrap());
                let target = if path == from { to.to_owned() } else { target };
                if let Some(mut file) = state.files.remove(&path) {
                    state.revision = state.revision.wrapping_add(1);
                    file.revision = state.revision;
                    state.deleted.remove(&path);
                    if target.starts_with(&checkout) {
                        state.files.insert(target, file);
                    }
                }
            }
            let left: Vec<_> = state.left.keys().filter(|p| p.starts_with(from)).cloned().collect();
            for path in left {
                if let (Some(mark), Ok(rest)) = (state.left.remove(&path), path.strip_prefix(from)) {
                    let target = if path == from { to.to_owned() } else { to.join(rest) };
                    state.left.insert(target, mark);
                }
            }
            let left_out: Vec<_> = state.left_out.iter().filter(|p| p.starts_with(from)).cloned().collect();
            for path in left_out {
                state.left_out.remove(&path);
                if let Ok(rest) = path.strip_prefix(from) {
                    state.left_out.insert(if path == from { to.to_owned() } else { to.join(rest) });
                }
            }
            for path in moved {
                if !state.files.contains_key(&path) {
                    state.ide_wrote(path);
                }
            }
        });
    }

    /// The IDE is about to put back what is at or under `roots`: a file read there before
    /// `review_restored` may hold the user's text, which must not pass for an agent's.
    pub fn review_restoring(&self, roots: &[PathBuf]) {
        *self.shared.review.restoring.lock() = roots.to_vec();
    }

    /// The user took a refactoring back or made it again, or it failed: the text each path got
    /// from the copy beside it is theirs. What is there by now may be an agent's again.
    pub fn review_restored(&self, files: &[(PathBuf, PathBuf)]) {
        if !self.observing_review() {
            self.shared.review.restoring.lock().clear();
            return;
        }
        let mut texts = Vec::new();
        for (path, copy) in files {
            let (path, copy) = (known_as(path), known_as(copy));
            for file in files_under(&copy) {
                let Some(text) = read(&file) else { continue };
                let below = file.strip_prefix(&copy).ok().filter(|rel| !rel.as_os_str().is_empty());
                texts.push((below.map_or_else(|| path.clone(), |rel| path.join(rel)), text));
            }
        }
        let paths: Vec<_> = texts.iter().map(|(path, _)| path.clone()).collect();
        self.shared.review_work(Work { touched: &paths, ..Default::default() }, |state| {
            for (path, after) in &texts {
                let (path, after) = (path.clone(), after.clone());
                state.unwritten.remove(&path);
                if state.deleted.remove(&path) {
                    state.revision = state.revision.wrapping_add(1);
                }
                if state.unsaved.contains_key(&path) {
                    state.written_under(&path);
                } else {
                    // What an Undo left there, for the changes it took back to be known by.
                    let before = state.removed.text(&path).unwrap_or_default().to_owned();
                    state.edit(Edit { path, origin: Origin::Ide, absent: false, before, after });
                }
            }
            self.shared.review.restoring.lock().clear();
        });
        // What was written over a file meanwhile may have been reported while it was passed over.
        texts.retain(|(path, put_back)| read(path).is_some_and(|text| text != *put_back));
        if !texts.is_empty() {
            let paths: Vec<_> = texts.into_iter().map(|(path, _)| path).collect();
            self.shared.review_changed(&paths, false);
        }
    }

    /// A save the user asked for wrote `bytes` to `path`.
    pub fn review_user_saved(&self, path: &Path, bytes: &[u8]) {
        let review = self.observing_review() && bytes.len() as u64 <= worktree::SAVED_MAX;
        if !review && self.shared.local_ide_writes.lock().is_empty() {
            return;
        }
        let path = ide_core::canonicalize(path).unwrap_or_else(|_| path.to_owned());
        self.record_ide_writes(std::slice::from_ref(&path));
        if review {
            self.shared.review_update(|state| state.vouch(&path, bytes));
        }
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
        let unwatched = !path.starts_with(self.shared.project_root());
        let (mut answer, origin) = self.shared.review_update(|s| {
            if unwatched {
                s.catch_up(path, &mut Unheard::new(&self.shared.review));
            }
            if s.deleted.contains(path) {
                return Err(IdeError::not_found("no pending edits"));
            }
            let file = s.files.get(path).ok_or_else(|| IdeError::not_found("no pending edits"))?;
            let answer = AgentReviewHunks {
                path: IpcPath(path.to_owned()),
                revision: file.revision,
                pending: s.waits(path),
                text: file.text.clone(),
                exact: s.exact(path),
                hunks: diff_hunks(file.base.as_deref().unwrap_or_default(), &file.text),
            };
            Ok((answer, file.base.clone().zip(file.format.clone())))
        })?;
        if let Some((base, format)) = origin {
            answer.exact = answer.exact && self.shared.saves_same(path, &base, &format);
        }
        Ok(answer)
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
        // What a commit accepted is no longer to be undone, reported by the watcher or not.
        self.shared.reconcile(&[], false, |_| {});
        let plan: Vec<_> = self.shared.review_update(|s| {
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
                        .ok_or_else(|| {
                            let message = format!("{} has changed; review it again", path.display());
                            IdeError::new(ErrorKind::OutOfSync, message)
                        })
                        .and_then(|f| {
                            if !self.shared.in_place(s, path) {
                                return Err(moved(path));
                            }
                            if !s.exact(path) {
                                return Err(inexact(path));
                            }
                            let undo = ReviewUndo { path: path.clone(), base: f.base.clone(), text: f.text.clone() };
                            Ok((undo, f.format.clone()))
                        })
                })
                .collect::<IdeResult<_>>()
        })?;
        plan.into_iter()
            .map(|(undo, format)| match (&undo.base, format) {
                (Some(base), Some(format)) if !self.shared.saves_same(&undo.path, base, &format) => {
                    Err(inexact(&undo.path))
                }
                _ => Ok(undo),
            })
            .collect()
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
        let head = |ide: bool| {
            let commit = |(_, head)| (repo, Some(IdeCommit { head, done: ide }));
            repo.head().ok().map(commit).into_iter().collect::<Vec<_>>()
        };
        let before = head(false);
        let known = !before.is_empty();
        self.shared.review_work(Work { heads: before, ..Default::default() }, |_| {});
        let result = commit();
        let heads = head(known && result.is_ok());
        self.shared.review_work(Work { heads, ..Default::default() }, |_| drop(guard));
        // Watcher notifications during hooks may belong to a later commit.
        self.shared.review_work(Work { heads: vec![(repo, None)], ..Default::default() }, |_| {});
        result
    }
}

#[cfg(test)]
impl Queue {
    pub(super) fn records(&self) -> usize {
        self.state.lock().turns.len()
    }
}

#[cfg(all(test, unix))]
mod walk {
    #[test]
    fn links_are_not_followed() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        let (moved, store) = (root.join("moved"), root.join("store"));
        std::fs::create_dir_all(&moved).unwrap();
        std::fs::create_dir_all(&store).unwrap();
        std::fs::write(moved.join("own"), "").unwrap();
        std::fs::write(store.join("package"), "").unwrap();
        std::os::unix::fs::symlink(&store, moved.join("node_modules")).unwrap();
        std::os::unix::fs::symlink(&moved, moved.join("self")).unwrap();
        assert_eq!(super::files_under(&moved), [moved.join("own")]);
        // A moved link is not the folder it points at.
        assert!(super::files_under(&moved.join("node_modules")).is_empty());
    }
}

#[cfg(all(test, unix))]
mod rules_metadata {
    use super::*;

    fn asked<'a>(turns: impl IntoIterator<Item = &'a Turn> + Clone, path: &Path) -> Checkouts {
        let mut asked = Checkouts::default();
        loop {
            let mut wanted = Wanted::default();
            turns.clone().into_iter().for_each(|turn| turn.want(path, true, &asked, &mut wanted));
            if wanted.is_empty() {
                return asked;
            }
            asked.ask(wanted);
        }
    }

    fn before(turns: &BTreeMap<String, Turn>, path: &Path) -> Option<Option<String>> {
        before_turns(turns, path, &asked(turns.values(), path))
    }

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
        assert_eq!(before(&turns, &root.join("note")), Some(Some("the user's\n".into())));
        assert_eq!(before(&turns, &root.join("made")), Some(None));
    }

    /// Which files an update asks Git about: one missed would stay out of review or lose Undo.
    #[test]
    fn an_update_asks_about_every_file_that_may_enter_the_queue() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        let git = |args: &[&str]| {
            let user = ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"];
            let status = std::process::Command::new("git").args(user).args(args).current_dir(&root).status();
            assert!(status.unwrap().success(), "{args:?}");
        };
        git(&["init", "-q"]);
        for name in ["queued", "both", "typed", "undone", "closed", "waiting", "idle"] {
            std::fs::write(root.join(name), "old\n").unwrap();
        }
        git(&["add", "."]);
        git(&["commit", "-qm", "initial"]);
        let dir = tmp.path().join(".git/copies");
        let start = Arc::new(worktree::start_turn(&root, &dir).unwrap());
        let edit = |name: &str, origin| Edit {
            path: root.join(name),
            origin,
            absent: false,
            before: "old\n".into(),
            after: "new\n".into(),
        };
        let mut state = State::default();
        for name in ["queued", "both"] {
            state.change(root.join(name), Some("old\n"), "new\n".into(), Author::Agent);
        }
        state.removed.record(&root.join("undone"), Some("old\n"), "new\n", "old\n", true);
        let unsaved = Unsaved { disk: "old\n".into(), base: None, outside: None };
        state.unsaved.insert(root.join("closed"), unsaved);
        let edit_of_waiting = edit("waiting", Origin::Disk);
        let enabled = BTreeSet::new();
        state.pending.push(Pending { edit: edit_of_waiting, modified: None, since: Instant::now(), enabled });
        for (name, origin) in [
            ("queued", Origin::User),
            ("both", Origin::User),
            ("both", Origin::Disk),
            ("typed", Origin::User),
            ("undone", Origin::User),
            ("closed", Origin::Closed),
        ] {
            state.heard.push(edit(name, origin));
        }
        state.turns.insert("turn".into(), Turn::new(Weak::new(), &root, start, dir, true, 1));
        let wanted = |work: &Work| {
            let (wanted, _) = state.look(work, &Checkouts::default());
            let paths = wanted.turns.into_values().flat_map(|(_, paths)| paths);
            paths.map(|path| path.file_name().unwrap().to_str().unwrap().to_owned()).collect::<Vec<_>>()
        };
        assert_eq!(wanted(&Work::default()), ["both", "closed", "undone", "waiting"]);
        let touched = [root.join("queued"), root.join("idle")];
        assert_eq!(
            wanted(&Work { touched: &touched, ..Default::default() }),
            ["both", "closed", "queued", "undone", "waiting"]
        );
        let at = worktree::TurnRepos::of(&root).unwrap().unwrap();
        let work =
            |changed| Work { scan: Some(Scan { at: &at, paths: &[], full: true, changed }), ..Default::default() };
        assert_eq!(wanted(&work(Changed::new())), ["both", "closed", "queued", "undone", "waiting"]);
    }

    #[test]
    fn a_turn_starting_beside_another_takes_nothing_for_seen() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        assert!(std::process::Command::new("git").args(["init", "-q"]).current_dir(&root).status().unwrap().success());
        let turn = |name: &str, order| {
            let dir = root.join(name);
            Turn::new(Weak::new(), &root, Arc::new(worktree::start_turn(&root, &dir).unwrap()), dir, true, order)
        };
        let mut state = State::default();
        state.turns.insert("older".into(), turn("older", 1));
        state.turns.insert("new".into(), turn("new", 2));
        // The older agent writes while the new turn starts.
        std::fs::write(root.join("made"), "agent\n").unwrap();
        state.take_as_before_prompt("new", ["made".to_owned()].into());
        assert!(state.turns["new"].seen.is_empty());
    }

    #[test]
    fn a_change_on_disk_before_the_prompt_is_not_the_agents() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        assert!(std::process::Command::new("git").args(["init", "-q"]).current_dir(&root).status().unwrap().success());
        let dir = root.join("copies");
        let start = Arc::new(worktree::start_turn(&root, &dir).unwrap());
        let mut turn = Turn::new(Weak::new(), &root, start, dir, true, 1);
        turn.starting = true;
        let mut state = State::default();
        state.turns.insert("turn".into(), turn);
        // Watched all the same, or what the user does now would be missed.
        assert!(state.active() && !state.mid_turn());
        let path = root.join("note");
        let write = |state: &mut State, before: &str, after: &str| {
            std::fs::write(&path, after).unwrap();
            let (before, after) = (before.to_owned(), after.to_owned());
            state.edit(Edit { path: path.clone(), origin: Origin::Disk, absent: false, before, after });
        };
        write(&mut state, "old\n", "the user's\n");
        assert!(state.pending.is_empty() && state.files.is_empty());
        state.turns.get_mut("turn").unwrap().starting = false;
        write(&mut state, "the user's\n", "someone's\n");
        assert_eq!(state.pending.len(), 1);
    }

    /// Should the IDE die then, what the files hold by the next start is not put down to an agent.
    #[test]
    fn a_turn_that_only_subagents_outlive_is_watched_but_not_under_way() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        assert!(std::process::Command::new("git").args(["init", "-q"]).current_dir(&root).status().unwrap().success());
        let dir = root.join("copies");
        let start = Arc::new(worktree::start_turn(&root, &dir).unwrap());
        let mut state = State::default();
        state.turns.insert("turn".into(), Turn::new(Weak::new(), &root, start, dir, true, 1));
        assert!(state.active() && state.saved().mid_turn);
        state.turns.get_mut("turn").unwrap().over = true;
        assert!(state.active() && !state.saved().mid_turn);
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
        assert_eq!(before(&turns, &root.join("note")), None);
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
        assert_eq!(original(&turn, &path, &asked([&turn], &path)), Some(None));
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
            for (id, category) in
                [("collaboration_mode", "collaboration_mode"), ("allow_all", "permissions"), ("approvals", "approval")]
            {
                if let Some(value) = case.get(id) {
                    options.push(json!({"id": id, "category": category, "currentValue": value}));
                }
            }
            let mut settings = config::parse_options(&Value::Array(options));
            // The IDE adds this one: an agent cannot report it.
            if let Some(approvals) = settings.iter_mut().find(|o| o.id == "approvals") {
                approvals.id = config::CLIENT_APPROVAL.into();
                approvals.category = None;
            }
            let agent = case["provider"].as_str().unwrap();
            assert_eq!(config::reviewable(agent, &settings), case["eligible"].as_bool().unwrap(), "{case}");
        }
    }
}
