use ide_core::{IdeError, IdeResult};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum HistoryKind {
    /// A stored revision of `path`.
    #[default]
    Snapshot,
    /// A user label ("Put Label…") or system event ("Before Git checkout")
    /// for everything under `path` (the project root); has no content.
    Label,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    /// Content hash (blake3 hex); identifies the stored blob. Empty for labels.
    pub id: String,
    pub path: ide_core::IpcPath,
    pub timestamp_ms: f64,
    /// e.g. "Saved", "External change", "Deleted", "Before refactoring: Move".
    pub label: String,
    pub size: u64,
    #[serde(default)]
    pub kind: HistoryKind,
    /// The file's bytes at this snapshot, when known: the BOM, line endings and encoding the
    /// document text leaves out, for Undo and Revert of a deleted file. `id` itself when they are
    /// the text's own UTF-8.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(skip)]
    undo_blob: Option<UndoBlob>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct UndoBlob {
    id: String,
    size: u64,
}

fn blob_id(bytes: &[u8]) -> String {
    blake3::hash(bytes).to_hex().to_string()
}

impl HistoryEntry {
    fn snapshot(path: &Path, text: &str, label: &str, timestamp_ms: f64) -> Self {
        Self {
            id: blob_id(text.as_bytes()),
            path: path.into(),
            timestamp_ms,
            label: label.to_owned(),
            size: text.len() as u64,
            kind: HistoryKind::Snapshot,
            undo_blob: None,
        }
    }

    fn blobs(&self) -> impl Iterator<Item = (&str, u64)> {
        std::iter::once((self.id.as_str(), self.size))
            .chain(self.undo_blob.iter().map(|blob| (blob.id.as_str(), blob.size)))
    }

    /// The text's id and, when known, the bytes' id.
    fn version(&self) -> (String, Option<String>) {
        (self.id.clone(), self.undo_blob.as_ref().map(|blob| blob.id.clone()))
    }
}

/// Whether a snapshot of `version` adds nothing to `last`: the same text, and the same bytes where
/// both are known. A save that only changed the line endings is recorded.
fn repeats(last: &(String, Option<String>), version: &(String, Option<String>)) -> bool {
    last.0 == version.0 && (last.1.is_none() || version.1.is_none() || last.1 == version.1)
}

/// Changes under a folder (Show History on a directory).
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryHistory {
    /// Snapshots of files under the folder and labels, newest first.
    pub entries: Vec<HistoryEntry>,
    /// Files with history that no longer exist on disk.
    pub deleted: Vec<ide_core::IpcPath>,
}

/// Paths and contents captured for one delete operation. Directory history is
/// intentionally broader and can contain paths deleted in an earlier operation.
#[derive(Clone, Debug, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DeletionUndo {
    directories: Vec<ide_core::IpcPath>,
    files: Vec<DeletedFile>,
    skipped: Vec<ide_core::IpcPath>,
}

impl DeletionUndo {
    /// The folders and files an Undo restores.
    pub fn paths(&self) -> Vec<std::path::PathBuf> {
        self.directories.iter().map(|d| d.0.clone()).chain(self.files.iter().map(|f| f.path.0.clone())).collect()
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DeletedFile {
    path: ide_core::IpcPath,
    id: String,
}

/// How much history is kept (Settings › Advanced › Local History).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Retention {
    /// IDEA keeps history for N *working* days: days on which something was recorded.
    pub working_days: u32,
    /// Upper bound for the stored blobs; the oldest snapshots go first.
    pub max_bytes: u64,
}

impl Default for Retention {
    fn default() -> Self {
        Self { working_days: DEFAULT_MAX_AGE_DAYS, max_bytes: DEFAULT_MAX_BYTES }
    }
}

/// IDEA-style Local History: content-addressed snapshots under
/// `<app-data>/history/<project-hash>/`, pruned by [`Retention`].
///
/// Layout: `blobs/<2 hex>/<64 hex>` holds contents, `index.jsonl` is an
/// append-only log of [`HistoryEntry`] lines (rewritten only by [`prune`](Self::prune)).
pub struct LocalHistory {
    dir: PathBuf,
    /// History root (`<data_dir>/history`) and its canonical form so a project
    /// containing the IDE's data directory (e.g. `~` or `/`) never snapshots
    /// history files into themselves.
    store_dir: PathBuf,
    canonical_store_dir: PathBuf,
    state: Mutex<HistoryState>,
}

#[derive(Default)]
struct HistoryState {
    entries: Vec<HistoryEntry>,
    /// Latest recorded [`HistoryEntry::version`] per path, for deduplication (absent after a deletion).
    last: HashMap<PathBuf, (String, Option<String>)>,
    /// Blobs the watcher wrote without fsync ([`LocalHistory::record_external`]) and when, in
    /// memory only. A durable snapshot reusing one flushes it; a "Deleted" entry pointing at one
    /// flushes it within [`UNFLUSHED_WINDOW`] of the write and otherwise forgets it.
    unflushed: HashMap<String, Instant>,
    /// Active retention policy enforced periodically as new blobs are written so a
    /// long-running session cannot grow unboundedly past `max_bytes`.
    retention: Option<Retention>,
    /// New blob bytes written since the last retention check.
    written_since_prune: u64,
}

impl HistoryState {
    fn from_entries(entries: Vec<HistoryEntry>) -> Self {
        let mut last = HashMap::new();
        for e in entries.iter().filter(|e| e.kind == HistoryKind::Snapshot) {
            if e.label == DELETED {
                last.remove(&*e.path);
            } else {
                last.insert(e.path.to_path_buf(), e.version());
            }
        }
        Self { entries, last, unflushed: HashMap::new(), retention: None, written_since_prune: 0 }
    }
}

pub const DEFAULT_MAX_AGE_DAYS: u32 = 5;
pub const DEFAULT_MAX_BYTES: u64 = 512 * 1024 * 1024;
/// Label of the snapshot taken before a file is deleted.
pub const DELETED: &str = "Deleted";
/// The label of a file's content from before its first edit ([`LocalHistory::record_original`]).
pub const ORIGINAL: &str = "Original";

/// Disk bytes of a file, captured before a save can overwrite them.
#[derive(Clone, Debug)]
pub struct OriginalSnapshot {
    pub path: PathBuf,
    raw: String,
    modified: Option<f64>,
}

/// Files larger than this are not snapshotted automatically (watcher, deletes, VCS).
const AUTO_SNAPSHOT_LIMIT: u64 = 2 * 1024 * 1024;
const DAY_MS: f64 = 86_400_000.0;
/// How long after an unsynced blob write a "Deleted" entry still fsyncs the blob. Linux's default
/// dirty-page expiry: an older blob has most likely been written back already.
const UNFLUSHED_WINDOW: Duration = Duration::from_secs(30);

fn now_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs_f64() * 1000.0).unwrap_or(0.0)
}

fn valid_id(id: &str) -> bool {
    id.len() == 64 && id.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn valid_entry(e: &HistoryEntry) -> bool {
    match e.kind {
        HistoryKind::Snapshot => valid_id(&e.id) && e.undo_blob.as_ref().is_none_or(|blob| valid_id(&blob.id)),
        HistoryKind::Label => e.id.is_empty(),
    }
}

/// The bytes of a file for a snapshot: small files only.
fn read_snapshot_bytes(path: &Path) -> Option<Vec<u8>> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() > AUTO_SNAPSHOT_LIMIT {
        return None;
    }
    let mut bytes = Vec::new();
    fs::File::open(path).ok()?.take(AUTO_SNAPSHOT_LIMIT + 1).read_to_end(&mut bytes).ok()?;
    (bytes.len() as u64 <= AUTO_SNAPSHOT_LIMIT).then_some(bytes)
}

/// Text of a file for an automatic snapshot, as it is on disk: small, non-binary UTF-8 files only.
fn read_snapshot_disk_text(path: &Path) -> Option<String> {
    let bytes = read_snapshot_bytes(path)?;
    if bytes.iter().take(8192).any(|b| *b == 0) {
        return None;
    }
    String::from_utf8(bytes).ok()
}

/// Directory junctions and similar reparse points must not be traversed.
fn is_link(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        metadata.file_type().is_symlink()
    }
}

fn restore_deleted_bytes(path: &Path, bytes: &[u8]) -> IdeResult<()> {
    let parent = path.parent().ok_or_else(|| IdeError::invalid("missing parent for deleted file"))?;
    // Publish only a complete file, and never replace a new file at that path.
    let mut builder = tempfile::Builder::new();
    builder.prefix(".undo.openidea-tmp-");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(fs::Permissions::from_mode(0o666));
    }
    let mut pending = builder.tempfile_in(parent)?;
    pending.write_all(bytes)?;
    pending.persist_noclobber(path).map_err(|error| error.error)?;
    Ok(())
}

/// `text` as a document holds it: without the UTF-8 BOM and with `\n` line endings. Saves
/// record the document's text, so a file read from disk must match it to dedupe, and
/// Revert writes it back through the document, which adds the file's BOM and line endings
/// (a deleted file gets its recorded bytes instead).
fn document_text(text: &str) -> std::borrow::Cow<'_, str> {
    ide_text::normalize_line_endings(text.strip_prefix('\u{feff}').unwrap_or(text))
}

impl LocalHistory {
    pub fn open(store_dir: &Path, project_root: &Path) -> IdeResult<Self> {
        let key = blake3::hash(project_root.to_string_lossy().as_bytes()).to_hex();
        let dir = store_dir.join(&key.as_str()[..16]);
        fs::create_dir_all(dir.join("blobs"))?;
        let canonical_store_dir = dunce::canonicalize(store_dir).unwrap_or_else(|_| store_dir.to_path_buf());
        let root_file = dir.join("project-root");
        if !root_file.exists() {
            let _ = fs::write(&root_file, project_root.to_string_lossy().as_bytes());
        }
        let history = Self { dir, store_dir: store_dir.to_path_buf(), canonical_store_dir, state: Mutex::default() };
        *history.state.lock() = HistoryState::from_entries(history.read_index()?);
        Ok(history)
    }

    fn is_internal_path(&self, path: &Path) -> bool {
        path.starts_with(&self.store_dir) || path.starts_with(&self.canonical_store_dir)
    }

    fn index_path(&self) -> PathBuf {
        self.dir.join("index.jsonl")
    }

    fn blob_path(&self, id: &str) -> PathBuf {
        self.dir.join("blobs").join(&id[..2]).join(id)
    }

    fn read_index(&self) -> IdeResult<Vec<HistoryEntry>> {
        let text = match fs::read_to_string(self.index_path()) {
            Ok(t) => t,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(e.into()),
        };
        Ok(text
            .lines()
            .filter(|l| !l.trim().is_empty())
            .filter_map(|l| match serde_json::from_str::<HistoryEntry>(l) {
                Ok(e) if valid_entry(&e) => Some(e),
                Ok(_) => None,
                Err(e) => {
                    tracing::debug!("local history: skipping corrupt index line: {e}");
                    None
                }
            })
            .collect())
    }

    fn append(&self, state: &mut HistoryState, entry: HistoryEntry) -> IdeResult<()> {
        let mut line = serde_json::to_string(&entry).map_err(|e| IdeError::internal(e.to_string()))?;
        line.push('\n');
        let mut index = fs::OpenOptions::new().create(true).append(true).open(self.index_path())?;
        index.write_all(line.as_bytes())?;
        if entry.kind == HistoryKind::Snapshot {
            if entry.label == DELETED {
                state.last.remove(&*entry.path);
            } else {
                state.last.insert(entry.path.to_path_buf(), entry.version());
            }
        }
        state.entries.push(entry);
        Ok(())
    }

    /// Called with the history lock held, so prune cannot remove a blob before its entry exists.
    /// A blob whose length differs from `bytes` is written again, which repairs one a crash
    /// left short. Without `durable` the write is temp file + rename only and the id joins
    /// [`HistoryState::unflushed`]; a durable store of an existing blob flushes it first.
    fn store_blob(&self, state: &mut HistoryState, id: &str, bytes: &[u8], durable: bool) -> IdeResult<()> {
        let blob = self.blob_path(id);
        let matches = fs::metadata(&blob).is_ok_and(|m| m.len() == bytes.len() as u64);
        if !matches {
            fs::create_dir_all(blob.parent().expect("blob has a parent"))?;
            if durable {
                ide_vfs::write_atomic(&blob, bytes)?;
                state.unflushed.remove(id);
            } else {
                ide_vfs::write_atomic_unsynced(&blob, bytes)?;
                state.unflushed.insert(id.to_owned(), Instant::now());
            }
            state.written_since_prune = state.written_since_prune.saturating_add(bytes.len() as u64);
        } else if durable && state.unflushed.remove(id).is_some() {
            ide_vfs::sync_file(&blob)?;
        }
        Ok(())
    }

    /// With the history lock held: fsyncs the blob if the watcher left it unflushed within
    /// [`UNFLUSHED_WINDOW`]; an older one is forgotten, as if writeback had flushed it. Returns
    /// `false` when nothing was fsynced or the flush failed (it stays remembered then).
    fn flush_blob(&self, state: &mut HistoryState, id: &str, now: Instant) -> bool {
        let Some(written) = state.unflushed.remove(id) else { return false };
        if now.saturating_duration_since(written) >= UNFLUSHED_WINDOW {
            return false;
        }
        match ide_vfs::sync_file(&self.blob_path(id)) {
            Ok(()) => true,
            Err(e) => {
                tracing::debug!("local history: cannot flush blob {id}: {e}");
                state.unflushed.insert(id.to_owned(), written);
                false
            }
        }
    }

    /// `bytes`: the file's, when known. `durable`: whether the blobs must be fsynced before
    /// the call returns.
    fn store(
        &self,
        path: &Path,
        content: &str,
        label: &str,
        force: bool,
        bytes: Option<&[u8]>,
        durable: bool,
    ) -> IdeResult<String> {
        let mut state = self.state.lock();
        let entry = HistoryEntry::snapshot(path, content, label, now_ms());
        let version = (entry.id.clone(), bytes.map(blob_id));
        if !force && state.last.get(path).is_some_and(|last| repeats(last, &version)) {
            return Ok(entry.id);
        }
        self.store_locked(&mut state, entry, content, bytes, durable)
    }

    fn store_locked(
        &self,
        state: &mut HistoryState,
        mut entry: HistoryEntry,
        content: &str,
        bytes: Option<&[u8]>,
        durable: bool,
    ) -> IdeResult<String> {
        self.store_blob(state, &entry.id, content.as_bytes(), durable)?;
        if let Some(bytes) = bytes {
            let id = blob_id(bytes);
            self.store_blob(state, &id, bytes, durable)?;
            entry.undo_blob = Some(UndoBlob { id, size: bytes.len() as u64 });
        }
        let undo_id = entry.undo_blob.as_ref().map_or_else(|| entry.id.clone(), |blob| blob.id.clone());
        self.append(state, entry)?;
        self.maybe_enforce_retention(state);
        Ok(undo_id)
    }

    /// Records a snapshot unless it equals the latest one recorded for `path`.
    pub fn record(&self, path: &Path, content: &str, label: &str) -> IdeResult<()> {
        if self.is_internal_path(path) {
            return Ok(());
        }
        self.store(path, content, label, false, None, true).map(|_| ())
    }

    /// [`record`](Self::record) for a document just saved to `path` as `content`, with the bytes
    /// the save wrote, which Revert writes back if the file is deleted. They come from the save:
    /// reading the file back could pick up another program's write that followed it.
    pub fn record_saved(&self, path: &Path, content: &str, label: &str, bytes: &[u8]) -> IdeResult<()> {
        if self.is_internal_path(path) {
            return Ok(());
        }
        let bytes = (bytes.len() as u64 <= AUTO_SNAPSHOT_LIMIT).then_some(bytes);
        self.store(path, content, label, false, bytes, true).map(|_| ())
    }

    /// Records a snapshot even when the content did not change, so the event
    /// ("Deleted", "Before refactoring: Move") shows in the history.
    pub fn record_event(&self, path: &Path, content: &str, label: &str) -> IdeResult<()> {
        if self.is_internal_path(path) {
            return Ok(());
        }
        self.store(path, content, label, true, None, true).map(|_| ())
    }

    /// Snapshots the file on disk (small text files only); `force` as in [`record_event`](Self::record_event).
    pub fn record_file(&self, path: &Path, label: &str, force: bool) -> IdeResult<bool> {
        self.snapshot_file(path, label, force, true)
    }

    /// The watcher saw `path` change outside the IDE: the snapshot of an "External change"
    /// batch, written without fsync so a 500-file batch costs the writes, not one fsync per
    /// blob. The blobs are remembered as unflushed and flushed when a durable snapshot, or a
    /// "Deleted" entry within [`UNFLUSHED_WINDOW`] of the write, points at them.
    pub fn record_external(&self, path: &Path) -> IdeResult<bool> {
        self.snapshot_file(path, "External change", false, false)
    }

    fn snapshot_file(&self, path: &Path, label: &str, force: bool, durable: bool) -> IdeResult<bool> {
        if self.is_internal_path(path) {
            return Ok(false);
        }
        match read_snapshot_disk_text(path) {
            Some(raw) => {
                self.store(path, &document_text(&raw), label, force, Some(raw.as_bytes()), durable).map(|_| true)
            }
            None => Ok(false),
        }
    }

    /// Before the first edit of a file with no history: its content on disk, so a label put
    /// before the edit can be reverted to. Dated by the file's modification time, since it
    /// has had that content from then on, but not before the oldest entry kept, so it neither
    /// adds a working day of its own nor falls to retention first. Returns whether one was recorded.
    pub fn record_original(&self, path: &Path) -> IdeResult<bool> {
        let Some(captured) = self.capture_original(path) else { return Ok(false) };
        self.record_original_captured(&captured)
    }

    /// Reads the file now, so a later save cannot replace the bytes [`record_original`] stores.
    pub fn capture_original(&self, path: &Path) -> Option<OriginalSnapshot> {
        if self.is_internal_path(path) {
            return None;
        }
        let raw = read_snapshot_disk_text(path)?;
        let modified = fs::metadata(path)
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_secs_f64() * 1000.0);
        Some(OriginalSnapshot { path: path.to_path_buf(), raw, modified })
    }

    /// [`record_original`](Self::record_original) from bytes captured before the file was overwritten.
    pub fn record_original_captured(&self, captured: &OriginalSnapshot) -> IdeResult<bool> {
        if self.is_internal_path(&captured.path) {
            return Ok(false);
        }
        let text = document_text(&captured.raw);
        let mut state = self.state.lock();
        if state.entries.iter().any(|e| e.kind == HistoryKind::Snapshot && e.path == captured.path) {
            return Ok(false);
        }
        let now = now_ms();
        let oldest = state.entries.iter().map(|e| e.timestamp_ms).reduce(f64::min);
        let timestamp = match (captured.modified, oldest) {
            (Some(modified), Some(oldest)) => modified.max(oldest - 1.0).min(now),
            _ => now,
        };
        let entry = HistoryEntry::snapshot(&captured.path, &text, ORIGINAL, timestamp);
        self.store_locked(&mut state, entry, &text, Some(captured.raw.as_bytes()), true).map(|_| true)
    }

    /// Snapshots `path`, or every file below it when it is a folder (at most `limit`
    /// files), before it is deleted. Returns how many files were recorded.
    pub fn record_deletion(&self, path: &Path, limit: usize) -> usize {
        let mut files = Vec::new();
        if path.is_dir() {
            collect_files(path, limit, &mut files);
        } else {
            files.push(path.to_path_buf());
        }
        files
            .iter()
            .filter(|f| match self.record_file(f, DELETED, true) {
                Ok(recorded) => recorded,
                Err(e) => {
                    tracing::debug!("local history: {}: {e}", f.display());
                    false
                }
            })
            .count()
    }

    /// Captures only paths that belong to this delete, including empty folders.
    /// The backup observes the same content limit as automatic history, but
    /// keeps exact bytes so a recreated file does not pick up new file defaults.
    pub fn capture_deletion_undo(&self, paths: &[PathBuf], limit: usize) -> DeletionUndo {
        let mut undo = DeletionUndo::default();
        let mut remaining = limit;
        for path in paths {
            self.capture_deleted_entry(path, &mut remaining, &mut undo);
        }
        undo
    }

    fn capture_deleted_entry(&self, path: &Path, remaining: &mut usize, undo: &mut DeletionUndo) {
        if *remaining == 0 || self.is_internal_path(path) {
            undo.skipped.push(path.into());
            return;
        }
        *remaining -= 1;

        let Ok(metadata) = fs::symlink_metadata(path) else {
            undo.skipped.push(path.into());
            return;
        };
        if is_link(&metadata) {
            undo.skipped.push(path.into());
        } else if metadata.is_dir() {
            if path.file_name().is_some_and(|name| name == ".git") {
                undo.skipped.push(path.into());
                return;
            }
            undo.directories.push(path.into());
            let Ok(entries) = fs::read_dir(path) else {
                undo.skipped.push(path.into());
                return;
            };
            for entry in entries {
                if *remaining == 0 {
                    // Identify the unscanned subtree without enumerating the rest of it.
                    undo.skipped.push(path.into());
                    break;
                }
                if let Ok(entry) = entry {
                    self.capture_deleted_entry(&entry.path(), remaining, undo);
                } else if !undo.skipped.iter().any(|entry| entry.as_ref() == path) {
                    undo.skipped.push(path.into());
                }
            }
        } else if let Some(id) = read_snapshot_disk_text(path)
            .and_then(|raw| self.store(path, &document_text(&raw), DELETED, true, Some(raw.as_bytes()), true).ok())
        {
            undo.files.push(DeletedFile { path: path.into(), id });
        } else {
            undo.skipped.push(path.into());
        }
    }

    /// Returns entries the caller should direct the user to recover from the
    /// system Trash. A newly occupied path and its subtree are left alone.
    pub fn restore_deletion_undo(&self, undo: DeletionUndo) -> Vec<ide_core::IpcPath> {
        let mut skipped = undo.skipped;
        let mut blocked: Vec<ide_core::IpcPath> = Vec::new();
        for path in undo.directories {
            if blocked.iter().any(|parent| path.starts_with(parent)) {
                continue;
            }
            if let Err(error) = fs::create_dir(&*path) {
                tracing::debug!("cannot restore deleted directory {}: {error}", path.display());
                skipped.push(path.clone());
                blocked.push(path);
            }
        }
        for file in undo.files {
            if blocked.iter().any(|parent| file.path.starts_with(parent)) {
                continue;
            }
            let restored = self.read_blob(&file.id).and_then(|bytes| restore_deleted_bytes(&file.path, &bytes));
            if let Err(error) = restored {
                tracing::debug!("cannot restore deleted file {}: {error}", file.path.display());
                skipped.push(file.path);
            }
        }
        skipped.sort();
        skipped.dedup();
        skipped
    }

    /// The watcher saw `paths` disappear: files with history that are gone get a
    /// "Deleted" entry pointing at their last content (unless one was recorded already).
    pub fn note_removed(&self, paths: &[PathBuf]) -> IdeResult<()> {
        let paths: Vec<PathBuf> = paths.iter().filter(|p| !self.is_internal_path(p)).cloned().collect();
        if paths.is_empty() {
            return Ok(());
        }
        let mut state = self.state.lock();
        let gone: Vec<HistoryEntry> = latest_snapshots_under(&state.entries, &paths)
            .into_values()
            .filter(|e| e.label != DELETED && !e.path.exists())
            .map(|e| HistoryEntry { timestamp_ms: now_ms(), label: DELETED.into(), ..e.clone() })
            .collect();
        // One reading for the batch: a slow flush must not age the blobs after it out of the window.
        let now = Instant::now();
        for entry in gone {
            for (id, _) in entry.blobs() {
                self.flush_blob(&mut state, id, now);
            }
            self.append(&mut state, entry)?;
        }
        Ok(())
    }

    /// Recreates the deleted file `path` with the bytes it had at the newest snapshot of content
    /// `id` that recorded them. `false` when none did, and nothing is written.
    pub fn restore_deleted(&self, path: &Path, id: &str) -> IdeResult<bool> {
        let blob = {
            let state = self.state.lock();
            state
                .entries
                .iter()
                .rev()
                .filter(|e| e.kind == HistoryKind::Snapshot && e.id == id && e.path == path)
                .find_map(|e| e.undo_blob.as_ref().map(|blob| blob.id.clone()))
        };
        let Some(blob) = blob else { return Ok(false) };
        restore_deleted_bytes(path, &self.read_blob(&blob)?)?;
        Ok(true)
    }

    /// Adds a label (user "Put Label…" or a system event) for everything under `scope`.
    pub fn put_label(&self, scope: &Path, label: &str) -> IdeResult<()> {
        let label = label.trim();
        if label.is_empty() {
            return Err(IdeError::invalid("label is empty"));
        }
        let entry = HistoryEntry {
            id: String::new(),
            path: scope.into(),
            timestamp_ms: now_ms(),
            label: label.to_owned(),
            size: 0,
            kind: HistoryKind::Label,
            undo_blob: None,
        };
        let mut state = self.state.lock();
        self.append(&mut state, entry)
    }

    /// Snapshots of `path` plus the labels that cover it, newest first.
    pub fn list(&self, path: &Path) -> IdeResult<Vec<HistoryEntry>> {
        let state = self.state.lock();
        let mut out: Vec<HistoryEntry> = state
            .entries
            .iter()
            .filter(|e| match e.kind {
                HistoryKind::Snapshot => e.path == path,
                HistoryKind::Label => path.starts_with(&e.path),
            })
            .cloned()
            .collect();
        out.sort_by(|a, b| b.timestamp_ms.total_cmp(&a.timestamp_ms));
        Ok(out)
    }

    /// Snapshots of every file under `dir` (deleted ones included) plus labels.
    pub fn list_dir(&self, dir: &Path) -> IdeResult<DirectoryHistory> {
        let state = self.state.lock();
        let mut entries: Vec<HistoryEntry> = state
            .entries
            .iter()
            .filter(|e| match e.kind {
                HistoryKind::Snapshot => e.path.starts_with(dir),
                HistoryKind::Label => dir.starts_with(&e.path) || e.path.starts_with(dir),
            })
            .cloned()
            .collect();
        drop(state);
        entries.sort_by(|a, b| b.timestamp_ms.total_cmp(&a.timestamp_ms));
        let mut seen = HashSet::new();
        let deleted = entries
            .iter()
            .filter(|e| e.kind == HistoryKind::Snapshot && seen.insert(e.path.clone()))
            .filter(|e| !e.path.exists())
            .map(|e| e.path.clone())
            .collect();
        Ok(DirectoryHistory { entries, deleted })
    }

    fn read_blob(&self, id: &str) -> IdeResult<Vec<u8>> {
        if !valid_id(id) {
            return Err(IdeError::invalid(format!("invalid history id {id:?}")));
        }
        match fs::read(self.blob_path(id)) {
            Ok(bytes) => Ok(bytes),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                Err(IdeError::not_found(format!("history snapshot {id} not found")))
            }
            Err(e) => Err(e.into()),
        }
    }

    pub fn content(&self, id: &str) -> IdeResult<String> {
        let bytes = self.read_blob(id)?;
        let text = String::from_utf8(bytes).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into());
        Ok(document_text(&text).into_owned())
    }

    /// Bytes stored in blobs.
    pub fn stored_bytes(&self) -> u64 {
        let state = self.state.lock();
        stored_bytes_of(&state.entries)
    }

    /// Sets the retention policy enforced periodically as new snapshots are written.
    pub fn set_retention(&self, retention: Retention) {
        self.state.lock().retention = Some(retention);
    }

    /// Drops entries older than `max_age_days` calendar days and unreferenced blobs.
    pub fn prune(&self, max_age_days: u32) -> IdeResult<()> {
        let cutoff = now_ms() - f64::from(max_age_days) * DAY_MS;
        self.rewrite(|entries| entries.into_iter().filter(|e| e.timestamp_ms >= cutoff).collect())
    }

    /// Applies `retention`: keeps the last N working days (days with entries),
    /// then drops the oldest snapshots until the blobs fit `max_bytes`. Also remembers
    /// `retention` for periodic enforcement as new snapshots are written.
    pub fn apply_retention(&self, retention: Retention) -> IdeResult<()> {
        let mut state = self.state.lock();
        state.retention = Some(retention);
        self.rewrite_locked(&mut state, |entries| retain(entries, retention))
    }

    /// Deletes all history of this project.
    pub fn clear(&self) -> IdeResult<()> {
        self.rewrite(|_| Vec::new())
    }

    fn maybe_enforce_retention(&self, state: &mut HistoryState) {
        let Some(retention) = state.retention else { return };
        // Allow a 25% write buffer before pruning so steady-state saves don't rewrite `index.jsonl`.
        let threshold = (retention.max_bytes / 4).max(1);
        if state.written_since_prune < threshold {
            return;
        }
        state.written_since_prune = 0;
        if stored_bytes_of(&state.entries) <= retention.max_bytes {
            return;
        }
        if let Err(e) = self.rewrite_locked(state, |entries| retain(entries, retention)) {
            tracing::warn!("local history: runtime retention failed: {e}");
        }
    }

    fn rewrite(&self, keep: impl FnOnce(Vec<HistoryEntry>) -> Vec<HistoryEntry>) -> IdeResult<()> {
        let mut state = self.state.lock();
        self.rewrite_locked(&mut state, keep)
    }

    fn rewrite_locked(
        &self,
        state: &mut HistoryState,
        keep: impl FnOnce(Vec<HistoryEntry>) -> Vec<HistoryEntry>,
    ) -> IdeResult<()> {
        let retention = state.retention;
        // Re-read so entries appended by another instance are not lost.
        let kept = keep(self.read_index()?);
        let mut text = String::new();
        for e in &kept {
            text.push_str(&serde_json::to_string(e).map_err(|e| IdeError::internal(e.to_string()))?);
            text.push('\n');
        }
        ide_vfs::write_atomic(&self.index_path(), text.as_bytes())?;

        let referenced: HashSet<&str> = kept.iter().flat_map(HistoryEntry::blobs).map(|(id, _)| id).collect();
        let unflushed: HashMap<String, Instant> = state
            .unflushed
            .iter()
            .filter(|(id, _)| referenced.contains(id.as_str()))
            .map(|(id, written)| (id.clone(), *written))
            .collect();
        for shard in fs::read_dir(self.dir.join("blobs"))?.flatten() {
            let Ok(files) = fs::read_dir(shard.path()) else { continue };
            let mut remaining = 0usize;
            for file in files.flatten() {
                let name = file.file_name().to_string_lossy().into_owned();
                if referenced.contains(name.as_str()) {
                    remaining += 1;
                } else if let Err(e) = fs::remove_file(file.path()) {
                    tracing::debug!("local history: cannot remove {}: {e}", file.path().display());
                    remaining += 1;
                }
            }
            if remaining == 0 {
                let _ = fs::remove_dir(shard.path());
            }
        }
        *state = HistoryState::from_entries(kept);
        state.unflushed = unflushed;
        state.retention = retention;
        Ok(())
    }
}

fn stored_bytes_of(entries: &[HistoryEntry]) -> u64 {
    let mut seen = HashSet::new();
    entries
        .iter()
        .filter(|e| e.kind == HistoryKind::Snapshot)
        .flat_map(HistoryEntry::blobs)
        .filter(|(id, _)| seen.insert(*id))
        .map(|(_, size)| size)
        .sum()
}

fn day_of(ms: f64) -> i64 {
    (ms / DAY_MS).floor() as i64
}

/// Entries surviving `retention` (input in log order, output too).
fn retain(entries: Vec<HistoryEntry>, retention: Retention) -> Vec<HistoryEntry> {
    let days: std::collections::BTreeSet<i64> = entries.iter().map(|e| day_of(e.timestamp_ms)).collect();
    let first_day = days.iter().rev().nth(retention.working_days.saturating_sub(1) as usize).copied();
    let mut kept: Vec<HistoryEntry> = match (first_day, retention.working_days) {
        (_, 0) => Vec::new(),
        (Some(first), _) => entries.into_iter().filter(|e| day_of(e.timestamp_ms) >= first).collect(),
        (None, _) => entries,
    };
    // Size bound: unique blob bytes, oldest snapshots dropped first.
    let mut refs: HashMap<String, (usize, u64)> = HashMap::new();
    for (id, size) in kept.iter().filter(|e| e.kind == HistoryKind::Snapshot).flat_map(HistoryEntry::blobs) {
        refs.entry(id.to_owned()).or_insert((0, size)).0 += 1;
    }
    let mut total: u64 = refs.values().map(|(_, size)| size).sum();
    if total <= retention.max_bytes {
        return kept;
    }
    let mut order: Vec<usize> = (0..kept.len()).filter(|&i| kept[i].kind == HistoryKind::Snapshot).collect();
    order.sort_by(|&a, &b| kept[a].timestamp_ms.total_cmp(&kept[b].timestamp_ms));
    let mut drop = vec![false; kept.len()];
    for i in order {
        if total <= retention.max_bytes {
            break;
        }
        drop[i] = true;
        for (id, _) in kept[i].blobs() {
            let r = refs.get_mut(id).expect("counted");
            r.0 -= 1;
            if r.0 == 0 {
                total -= r.1;
            }
        }
    }
    let mut i = 0;
    kept.retain(|_| {
        i += 1;
        !drop[i - 1]
    });
    kept
}

/// Files below `dir` (depth-first, hidden folders like `.git` skipped), at most `limit`.
fn collect_files(dir: &Path, limit: usize, out: &mut Vec<PathBuf>) {
    let Ok(read) = fs::read_dir(dir) else { return };
    for entry in read.flatten() {
        if out.len() >= limit {
            return;
        }
        let path = entry.path();
        let Ok(ft) = entry.file_type() else { continue };
        if ft.is_dir() {
            if entry.file_name() != ".git" {
                collect_files(&path, limit, out);
            }
        } else if ft.is_file() {
            out.push(path);
        }
    }
}

/// The newest snapshot entry of every file at or below one of `roots`.
/// Each entry is checked by looking up its own path and its ancestors in a set of the roots,
/// so the cost does not grow with the number of roots (a batch can name tens of thousands).
fn latest_snapshots_under<'a>(entries: &'a [HistoryEntry], roots: &[PathBuf]) -> HashMap<&'a Path, &'a HistoryEntry> {
    let roots: HashSet<&Path> = roots.iter().map(PathBuf::as_path).collect();
    let mut latest = HashMap::new();
    for e in entries.iter().filter(|e| e.kind == HistoryKind::Snapshot) {
        if e.path.ancestors().any(|dir| {
            #[cfg(test)]
            tests::ROOT_LOOKUPS.with(|n| n.set(n.get() + 1));
            roots.contains(dir)
        }) {
            latest.insert(&*e.path, e);
        }
    }
    latest
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    thread_local! {
        pub(super) static ROOT_LOOKUPS: Cell<usize> = const { Cell::new(0) };
    }

    #[test]
    fn record_list_dedupe_prune() {
        let tmp = tempfile::tempdir().unwrap();
        let store = tmp.path().join("history");
        let root = tmp.path().join("project");
        let h = LocalHistory::open(&store, &root).unwrap();
        let file = root.join("src/main.rs");
        let other = root.join("README.md");

        h.record(&file, "v1", "Saved").unwrap();
        h.record(&file, "v1", "Saved").unwrap(); // identical consecutive: skipped
        std::thread::sleep(std::time::Duration::from_millis(2));
        h.record(&file, "v2", "Saved").unwrap();
        std::thread::sleep(std::time::Duration::from_millis(2));
        h.record(&file, "v1", "External change").unwrap(); // not consecutive: kept
        h.record(&other, "v1", "Saved").unwrap();

        let list = h.list(&file).unwrap();
        assert_eq!(list.len(), 3);
        assert_eq!(list[0].label, "External change");
        assert_eq!(h.content(&list[1].id).unwrap(), "v2");
        assert_eq!(list[0].id, list[2].id);
        assert_eq!(list[2].size, 2);
        assert_eq!(h.list(&other).unwrap().len(), 1);
        assert!(h.list(&root.join("nope")).unwrap().is_empty());
        assert_eq!(h.content("../../etc/passwd").unwrap_err().kind, ide_core::error::ErrorKind::InvalidInput);
        assert_eq!(h.content(&"0".repeat(64)).unwrap_err().kind, ide_core::error::ErrorKind::NotFound);

        // Reopening restores the index and dedupe state.
        drop(h);
        let h = LocalHistory::open(&store, &root).unwrap();
        assert_eq!(h.list(&file).unwrap().len(), 3);
        h.record(&file, "v1", "Saved").unwrap();
        assert_eq!(h.list(&file).unwrap().len(), 3);

        // A different project gets a different directory.
        let h2 = LocalHistory::open(&store, &tmp.path().join("other")).unwrap();
        assert!(h2.list(&file).unwrap().is_empty());

        h.prune(1).unwrap();
        assert_eq!(h.list(&file).unwrap().len(), 3);
        let v2 = h.list(&file).unwrap()[1].id.clone();
        h.prune(0).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(2));
        h.prune(0).unwrap();
        assert!(h.list(&file).unwrap().is_empty());
        assert_eq!(h.content(&v2).unwrap_err().kind, ide_core::error::ErrorKind::NotFound);
        h.record(&file, "v1", "Saved").unwrap();
        assert_eq!(h.list(&file).unwrap().len(), 1);
    }

    fn entry(id: &str, path: &str, day: i64, size: u64, kind: HistoryKind) -> HistoryEntry {
        HistoryEntry {
            id: id.into(),
            path: path.into(),
            timestamp_ms: day as f64 * DAY_MS + 1000.0,
            label: "Saved".into(),
            size,
            kind,
            undo_blob: None,
        }
    }

    #[test]
    fn a_file_read_from_disk_matches_the_saved_document_text() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("project");
        fs::create_dir_all(&root).unwrap();
        let h = LocalHistory::open(&tmp.path().join("history"), &root).unwrap();
        let a = root.join("a.txt");
        // A save records the document's text; the file on disk has a BOM and CRLF.
        fs::write(&a, b"\xEF\xBB\xBFheader\r\nbody\r\n").unwrap();
        h.record(&a, "header\nbody\n", "Saved").unwrap();
        assert!(h.record_file(&a, "External change", false).unwrap());
        let list = h.list(&a).unwrap();
        assert_eq!(list.iter().map(|e| e.label.as_str()).collect::<Vec<_>>(), ["Saved"], "no second revision");
        // A snapshot stored with its BOM before reads back as document text.
        h.record(&a, "\u{feff}old\r\n", "External change").unwrap();
        let old = &h.list(&a).unwrap()[0];
        assert_eq!(h.content(&old.id).unwrap(), "old\n");
    }

    #[test]
    fn a_save_over_the_snapshot_limit_keeps_no_bytes_even_when_the_file_shrank() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("project");
        fs::create_dir_all(&root).unwrap();
        let h = LocalHistory::open(&tmp.path().join("history"), &root).unwrap();
        let a = root.join("a.txt");
        // Another program emptied the file after the save wrote more than the limit.
        fs::write(&a, b"").unwrap();
        let written = vec![b'x'; AUTO_SNAPSHOT_LIMIT as usize + 1];
        h.record_saved(&a, "x\n", "Saved", &written).unwrap();
        assert!(h.list(&a).unwrap()[0].undo_blob.is_none());
    }

    #[test]
    fn a_deleted_file_comes_back_with_the_bytes_it_was_saved_with() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("project");
        fs::create_dir_all(&root).unwrap();
        let h = LocalHistory::open(&tmp.path().join("history"), &root).unwrap();
        let a = root.join("a.txt");
        fs::write(&a, b"\xEF\xBB\xBFone\r\n").unwrap();
        h.record_saved(&a, "one\n", "Saved", b"\xEF\xBB\xBFone\r\n").unwrap();
        // The same text saved with other line endings is a revision of its own; the watcher
        // seeing that save adds none.
        fs::write(&a, b"\xEF\xBB\xBFone\n").unwrap();
        h.record_saved(&a, "one\n", "Saved", b"\xEF\xBB\xBFone\n").unwrap();
        assert!(h.record_file(&a, "External change", false).unwrap());
        assert_eq!(h.list(&a).unwrap().len(), 2);

        fs::remove_file(&a).unwrap();
        h.note_removed(std::slice::from_ref(&a)).unwrap();
        let deleted = h.list(&a).unwrap()[0].clone();
        assert_eq!(deleted.label, DELETED);
        assert!(h.restore_deleted(&a, &deleted.id).unwrap());
        assert_eq!(fs::read(&a).unwrap(), b"\xEF\xBB\xBFone\n");
        // A file that is back is never replaced.
        assert!(h.restore_deleted(&a, &deleted.id).is_err());

        // History without the bytes (kept by an older version) leaves the file to the caller.
        let b = root.join("b.txt");
        h.record(&b, "text\n", "Saved").unwrap();
        assert!(!h.restore_deleted(&b, &h.list(&b).unwrap()[0].id).unwrap());
        assert!(!b.exists());
    }

    #[test]
    fn events_labels_and_deletions() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("project");
        fs::create_dir_all(root.join("src/sub")).unwrap();
        let h = LocalHistory::open(&tmp.path().join("history"), &root).unwrap();
        let a = root.join("src/a.txt");
        let b = root.join("src/sub/b.txt");
        fs::write(&a, "a1").unwrap();
        fs::write(&b, "b1").unwrap();
        fs::write(root.join("src/bin.dat"), [0u8, 1, 2]).unwrap();

        h.record(&a, "a1", "Saved").unwrap();
        assert!(h.record_file(&a, "External change", false).unwrap());
        assert_eq!(h.list(&a).unwrap().len(), 1, "same content is deduplicated");
        h.record_event(&a, "a1", "Before refactoring: Move").unwrap();
        assert_eq!(h.list(&a).unwrap()[0].label, "Before refactoring: Move");
        assert!(!h.record_file(&root.join("src/bin.dat"), "External change", false).unwrap());

        h.put_label(&root, "Before Git checkout").unwrap();
        assert!(h.put_label(&root, "  ").is_err());
        let list = h.list(&a).unwrap();
        assert_eq!(list[0].kind, HistoryKind::Label);
        assert_eq!(list[0].label, "Before Git checkout");

        // Deleting a folder snapshots every text file below it first.
        assert_eq!(h.record_deletion(&root.join("src/sub"), 100), 1);
        fs::remove_dir_all(root.join("src/sub")).unwrap();
        let after = h.list(&b).unwrap();
        assert_eq!(after.iter().find(|e| e.kind == HistoryKind::Snapshot).unwrap().label, DELETED);
        // The watcher reporting the same removal adds nothing.
        h.note_removed(&[root.join("src/sub")]).unwrap();
        assert_eq!(h.list(&b).unwrap().len(), after.len());

        // An external deletion of a file with history gets a "Deleted" entry.
        fs::remove_file(&a).unwrap();
        h.note_removed(std::slice::from_ref(&a)).unwrap();
        let gone = &h.list(&a).unwrap()[0];
        assert_eq!((gone.label.as_str(), h.content(&gone.id).unwrap().as_str()), (DELETED, "a1"));
        // Recreated with the old content: recorded again.
        fs::write(&a, "a1").unwrap();
        assert!(h.record_file(&a, "External change", false).unwrap());
        assert_eq!(h.list(&a).unwrap()[0].label, "External change");

        let dir = h.list_dir(&root.join("src")).unwrap();
        assert!(dir.entries.iter().any(|e| e.path == b));
        assert!(dir.entries.iter().any(|e| e.kind == HistoryKind::Label));
        assert_eq!(dir.deleted, vec![b.clone()]);
        assert!(h.list_dir(&root.join("other")).unwrap().entries.iter().all(|e| e.kind == HistoryKind::Label));

        // Labels and deletions survive a reopen.
        drop(h);
        let h = LocalHistory::open(&tmp.path().join("history"), &root).unwrap();
        assert_eq!(h.list_dir(&root.join("src")).unwrap().deleted, vec![b]);
        assert!(h.stored_bytes() > 0);
        h.clear().unwrap();
        assert!(h.list(&a).unwrap().is_empty());
        assert_eq!(h.stored_bytes(), 0);
    }

    #[test]
    fn note_removed_work_does_not_grow_with_the_number_of_removed_paths() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("project");
        let h = LocalHistory::open(&tmp.path().join("history"), &root).unwrap();
        let kept: Vec<PathBuf> =
            (0..300).map(|i| root.join("keep").join(format!("g{}", i / 50)).join(format!("f{i}.rs"))).collect();
        {
            let mut state = h.state.lock();
            for p in &kept {
                state.entries.push(HistoryEntry::snapshot(p, "x", "External change", now_ms()));
            }
        }
        let removed: Vec<PathBuf> =
            (0..5_000).map(|i| root.join("gone").join(format!("g{}", i / 50)).join(format!("f{i}.rs"))).collect();

        ROOT_LOOKUPS.with(|n| n.set(0));
        h.note_removed(&removed).unwrap();

        // At most one lookup per path component of each entry, however many paths were removed.
        let bound: usize = kept.iter().map(|p| p.components().count()).sum();
        let lookups = ROOT_LOOKUPS.with(Cell::get);
        assert!(lookups > 0 && lookups <= bound, "{lookups} root lookups for {} entries (bound {bound})", kept.len());
        assert_eq!(h.state.lock().entries.len(), kept.len(), "nothing was deleted, so nothing is appended");
    }

    #[test]
    fn note_removed_marks_only_files_gone_under_a_removed_path() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("project");
        fs::create_dir_all(root.join("dir")).unwrap();
        fs::create_dir_all(root.join("dir2")).unwrap();
        let h = LocalHistory::open(&tmp.path().join("history"), &root).unwrap();
        let (a, b) = (root.join("dir/a.txt"), root.join("dir/b.txt"));
        let sibling = root.join("dir2/c.txt");
        let (solo, multi, present, already) =
            (root.join("solo.txt"), root.join("multi.txt"), root.join("present.txt"), root.join("already.txt"));
        for (path, text) in [(&a, "a"), (&b, "b"), (&sibling, "c"), (&solo, "s"), (&present, "p"), (&already, "d")] {
            h.record(path, text, "Saved").unwrap();
        }
        h.record(&multi, "v1", "Saved").unwrap();
        std::thread::sleep(std::time::Duration::from_millis(2));
        h.record(&multi, "v2", "Saved").unwrap();
        h.put_label(&root, "Before Git checkout").unwrap();
        let snapshots = |path: &Path| -> Vec<HistoryEntry> {
            h.list(path).unwrap().into_iter().filter(|e| e.kind == HistoryKind::Snapshot).collect()
        };
        fs::write(&present, "p").unwrap();
        h.note_removed(std::slice::from_ref(&already)).unwrap();
        let entries_before_removal = h.state.lock().entries.len();
        assert_eq!(snapshots(&already)[0].label, DELETED, "recorded as deleted before the batch");
        let already_entries = snapshots(&already).len();

        // `dir2` shares the name prefix of `dir` but is not below it.
        h.note_removed(&[]).unwrap();
        assert_eq!(h.state.lock().entries.len(), entries_before_removal, "an empty batch changes nothing");
        h.note_removed(&[root.join("dir"), solo.clone(), multi.clone(), present.clone(), already.clone()]).unwrap();

        for (path, text) in [(&a, "a"), (&b, "b"), (&solo, "s"), (&multi, "v2")] {
            let newest = &snapshots(path)[0];
            assert_eq!((newest.label.as_str(), h.content(&newest.id).unwrap().as_str()), (DELETED, text));
        }
        assert_eq!(snapshots(&multi).len(), 3, "Saved v1, Saved v2, Deleted");
        assert!(snapshots(&sibling).iter().all(|e| e.label != DELETED), "sibling with a shared name prefix");
        assert!(snapshots(&present).iter().all(|e| e.label != DELETED), "still on disk");
        assert_eq!(snapshots(&already).len(), already_entries, "already recorded as deleted");
        assert_eq!(
            h.state.lock().entries.len(),
            entries_before_removal + 4,
            "one Deleted entry each for a, b, solo and multi"
        );
    }

    #[test]
    fn deletion_undo_captures_current_bytes_and_empty_folders() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("project");
        let folder = root.join("subject");
        let empty = folder.join("empty-child/leaf");
        fs::create_dir_all(&empty).unwrap();
        let history = LocalHistory::open(&tmp.path().join("history"), &root).unwrap();
        let obsolete = folder.join("obsolete.txt");
        fs::write(&obsolete, "deleted before the folder").unwrap();
        history.capture_deletion_undo(std::slice::from_ref(&obsolete), 100);
        fs::remove_file(&obsolete).unwrap();
        let current = folder.join("current.txt");
        let original = b"\xEF\xBB\xBFheader\r\nbody\n";
        fs::write(&current, original).unwrap();
        history.record(&current, "header\nbody\n", "Saved").unwrap();
        let large = folder.join("sample.bin");
        fs::write(&large, vec![0; 2_300_000]).unwrap();

        let undo = history.capture_deletion_undo(std::slice::from_ref(&folder), 100);
        let revisions = history.list(&current).unwrap();
        assert!(revisions.iter().any(|entry| entry.label == DELETED));
        assert_eq!(revisions[0].id, revisions[1].id, "visible revisions share the normalized content");
        let blob = undo.files[0].id.clone();
        assert_ne!(blob, revisions[0].id);
        assert_eq!(
            history.stored_bytes(),
            ("deleted before the folder".len() + "header\nbody\n".len() + original.len()) as u64
        );
        history.apply_retention(Retention::default()).unwrap();
        fs::remove_dir_all(&folder).unwrap();
        assert_eq!(history.restore_deletion_undo(undo), vec![large]);
        assert_eq!(fs::read(&current).unwrap(), original);
        assert!(empty.is_dir());
        assert!(!obsolete.exists());
        history.clear().unwrap();
        assert!(!history.blob_path(&blob).exists(), "pruning removes the exact bytes too");
    }

    #[test]
    fn deletion_undo_preserves_new_files_and_reports_unavailable_entries() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("project");
        let folder = root.join("folder");
        fs::create_dir_all(&folder).unwrap();
        let history = LocalHistory::open(&tmp.path().join("history"), &root).unwrap();
        let file = folder.join("old.txt");
        fs::write(&file, "before deletion").unwrap();

        let undo = history.capture_deletion_undo(std::slice::from_ref(&folder), 100);
        fs::remove_dir_all(&folder).unwrap();
        fs::create_dir_all(&folder).unwrap();
        fs::write(&file, "recreated").unwrap();
        assert_eq!(history.restore_deletion_undo(undo), vec![folder.clone()]);
        assert_eq!(fs::read_to_string(&file).unwrap(), "recreated");

        let file_only = history.capture_deletion_undo(std::slice::from_ref(&file), 100);
        fs::write(&file, "new contents").unwrap();
        assert_eq!(history.restore_deletion_undo(file_only), vec![file.clone()]);
        assert_eq!(fs::read_to_string(&file).unwrap(), "new contents");

        let limited = history.capture_deletion_undo(std::slice::from_ref(&folder), 1);
        assert_eq!(limited.skipped, vec![folder]);
        assert!(limited.files.is_empty());

        let expired = history.capture_deletion_undo(std::slice::from_ref(&file), 100);
        fs::remove_file(&file).unwrap();
        history.clear().unwrap();
        assert_eq!(history.restore_deletion_undo(expired), vec![file.clone()]);
        assert!(!file.exists());
    }

    #[test]
    fn retention_keeps_working_days_and_bounds_size() {
        let id = |c: char| c.to_string().repeat(64);
        let snap = HistoryKind::Snapshot;
        // Activity on days 1, 2, 10 and 30: three working days keep 2, 10, 30.
        let entries = vec![
            entry(&id('a'), "/p/a", 1, 10, snap),
            entry(&id('b'), "/p/a", 2, 10, snap),
            entry("", "/p", 10, 0, HistoryKind::Label),
            entry(&id('c'), "/p/b", 30, 10, snap),
        ];
        let kept = retain(entries.clone(), Retention { working_days: 3, max_bytes: u64::MAX });
        assert_eq!(kept.iter().map(|e| day_of(e.timestamp_ms)).collect::<Vec<_>>(), vec![2, 10, 30]);
        assert!(retain(entries.clone(), Retention { working_days: 0, max_bytes: u64::MAX }).is_empty());
        assert_eq!(retain(entries.clone(), Retention { working_days: 50, max_bytes: u64::MAX }).len(), 4);

        // 30 bytes stored, 15 allowed: the two oldest snapshots go, labels stay.
        let kept = retain(entries.clone(), Retention { working_days: 50, max_bytes: 15 });
        assert_eq!(kept.iter().map(|e| e.kind).collect::<Vec<_>>(), vec![HistoryKind::Label, snap]);
        // A blob shared by two entries only counts once and is freed with the last one.
        let shared = vec![
            entry(&id('a'), "/p/a", 1, 10, snap),
            entry(&id('a'), "/p/b", 2, 10, snap),
            entry(&id('b'), "/p/a", 3, 10, snap),
        ];
        assert_eq!(retain(shared.clone(), Retention { working_days: 9, max_bytes: 20 }).len(), 3);
        assert_eq!(retain(shared, Retention { working_days: 9, max_bytes: 10 }).len(), 1);

        // Through the store: blobs of dropped entries are deleted.
        let tmp = tempfile::tempdir().unwrap();
        let h = LocalHistory::open(&tmp.path().join("history"), &tmp.path().join("p")).unwrap();
        h.record(Path::new("/p/a"), "0123456789", "Saved").unwrap();
        let old = h.list(Path::new("/p/a")).unwrap()[0].id.clone();
        h.record(Path::new("/p/a"), "abcdefghij", "Saved").unwrap();
        h.apply_retention(Retention { working_days: 5, max_bytes: 10 }).unwrap();
        assert_eq!(h.list(Path::new("/p/a")).unwrap().len(), 1);
        assert_eq!(h.content(&old).unwrap_err().kind, ide_core::error::ErrorKind::NotFound);
    }
    #[test]
    fn a_files_original_content_is_there_at_a_label_put_before_its_first_edit() {
        use std::time::{Duration, SystemTime};
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("project");
        std::fs::create_dir_all(&root).unwrap();
        let h = LocalHistory::open(&tmp.path().join("history"), &root).unwrap();
        let set_modified = |path: &Path, at: SystemTime| {
            std::fs::File::options().write(true).open(path).unwrap().set_modified(at).unwrap();
        };
        let old = root.join("old.txt");
        std::fs::write(&old, "as it was").unwrap();
        set_modified(&old, SystemTime::now() - Duration::from_secs(3600));
        h.record(&root.join("other.txt"), "x", "Saved").unwrap();
        std::thread::sleep(Duration::from_millis(2));
        h.put_label(&root, "checkpoint").unwrap();
        // Written after the label: it didn't have this content at the label.
        let new = root.join("new.txt");
        std::fs::write(&new, "fresh").unwrap();
        set_modified(&new, SystemTime::now() + Duration::from_secs(1));

        assert!(h.record_original(&old).unwrap());
        assert!(h.record_original(&new).unwrap());
        // Only a file without history gets one.
        assert!(!h.record_original(&old).unwrap());
        h.record(&old, "edited", "Saved").unwrap();

        let entries = h.list(&old).unwrap();
        let label = entries.iter().find(|e| e.kind == HistoryKind::Label).unwrap();
        let original = entries.iter().find(|e| e.label == ORIGINAL).unwrap();
        assert!(original.timestamp_ms < label.timestamp_ms);
        assert_eq!(h.content(&original.id).unwrap(), "as it was");
        // Not dated before the oldest entry kept: no working day of its own.
        let oldest = h.list(&root.join("other.txt")).unwrap().last().unwrap().timestamp_ms;
        assert!(original.timestamp_ms >= oldest - 1.0);
        let fresh = h.list(&new).unwrap().into_iter().find(|e| e.label == ORIGINAL).unwrap();
        assert!(fresh.timestamp_ms > label.timestamp_ms);
    }

    #[test]
    fn captured_original_survives_an_overwrite_before_it_is_stored() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("project");
        std::fs::create_dir_all(&root).unwrap();
        let h = LocalHistory::open(&tmp.path().join("history"), &root).unwrap();
        let path = root.join("a.txt");
        std::fs::write(&path, "as it was").unwrap();
        let captured = h.capture_original(&path).unwrap();
        std::fs::write(&path, "already saved").unwrap();
        assert!(h.record_original_captured(&captured).unwrap());
        let original = h.list(&path).unwrap().into_iter().find(|e| e.label == ORIGINAL).unwrap();
        assert_eq!(h.content(&original.id).unwrap(), "as it was");
    }

    /// One `sync_all` on this filesystem, timed; a test asserting fsync timing is only
    /// meaningful where fsync costs real time (not on tmpfs, where it costs nothing).
    fn median_fsync(dir: &Path) -> std::time::Duration {
        let probe = dir.join("fsync-probe");
        let mut times = Vec::new();
        for _ in 0..7 {
            let mut file = fs::File::create(&probe).unwrap();
            file.write_all(b"probe").unwrap();
            let started = std::time::Instant::now();
            file.sync_all().unwrap();
            times.push(started.elapsed());
        }
        times.sort();
        times[times.len() / 2]
    }

    #[test]
    fn a_500_file_watcher_batch_costs_the_writes_not_an_fsync_per_blob() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("project");
        fs::create_dir_all(&root).unwrap();
        let fsync = median_fsync(tmp.path());
        let mut files = Vec::new();
        for i in 0..1000 {
            let path = root.join(format!("f{i:04}.txt"));
            fs::write(&path, format!("content {i}\n{}", "x".repeat(2048))).unwrap();
            files.push(path);
        }
        let h = LocalHistory::open(&tmp.path().join("history"), &root).unwrap();
        let (watched, saved) = files.split_at(500);

        let started = std::time::Instant::now();
        for path in watched {
            h.record_external(path).unwrap();
        }
        let watcher = started.elapsed();
        assert_eq!(h.state.lock().unflushed.len(), 500, "every blob of the batch waits for its flush");
        let started = std::time::Instant::now();
        for path in saved {
            h.record_file(path, "External change", false).unwrap();
        }
        let durable = started.elapsed();
        for path in watched.iter().step_by(100) {
            let entries = h.list(path).unwrap();
            assert_eq!(entries.len(), 1);
            assert!(h.blob_path(&entries[0].id).exists());
        }

        println!(
            "500-file batch: durable {} ms, watcher {} ms (one fsync {} µs)",
            durable.as_millis(),
            watcher.as_millis(),
            fsync.as_micros()
        );
        // A ratio shared CI runners hold (macOS measured 3.9x); on Windows the temp-file rename
        // costs about as much as the fsync it saves (2.0-3.1x).
        let factor = if cfg!(windows) { 1 } else { 2 };
        if fsync >= std::time::Duration::from_millis(1) {
            assert!(
                watcher * factor < durable,
                "watcher batch {watcher:?} not clearly cheaper than the fsync-per-blob batch {durable:?}"
            );
        }
    }

    fn unflushed_ids(h: &LocalHistory) -> HashSet<String> {
        h.state.lock().unflushed.keys().cloned().collect()
    }

    #[test]
    fn a_watcher_deleted_entry_flushes_only_blobs_written_within_the_window() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("project");
        fs::create_dir_all(&root).unwrap();
        let h = LocalHistory::open(&tmp.path().join("history"), &root).unwrap();
        let (young, old) = (root.join("young.txt"), root.join("old.txt"));
        fs::write(&young, "young").unwrap();
        fs::write(&old, "old").unwrap();
        assert!(h.record_external(&young).unwrap());
        assert!(h.record_external(&old).unwrap());
        let (young_id, old_id) = (h.list(&young).unwrap()[0].id.clone(), h.list(&old).unwrap()[0].id.clone());
        let written = Instant::now().checked_sub(UNFLUSHED_WINDOW + Duration::from_secs(1)).unwrap();
        h.state.lock().unflushed.insert(old_id.clone(), written);

        // Without its blob file an attempted fsync fails and the blob stays remembered.
        for id in [&young_id, &old_id] {
            fs::remove_file(h.blob_path(id)).unwrap();
        }
        fs::remove_file(&young).unwrap();
        fs::remove_file(&old).unwrap();
        h.note_removed(&[young.clone(), old.clone()]).unwrap();
        assert_eq!(h.list(&young).unwrap()[0].label, DELETED);
        assert_eq!(h.list(&old).unwrap()[0].label, DELETED);
        assert_eq!(unflushed_ids(&h), HashSet::from([young_id]), "only the young blob's fsync was tried");
    }

    #[test]
    fn a_watcher_deleted_entry_flushes_the_blob_it_points_at() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("project");
        fs::create_dir_all(&root).unwrap();
        let h = LocalHistory::open(&tmp.path().join("history"), &root).unwrap();
        let a = root.join("a.txt");
        fs::write(&a, "one").unwrap();

        assert!(h.record_external(&a).unwrap());
        let id = h.list(&a).unwrap()[0].id.clone();
        assert_eq!(unflushed_ids(&h), HashSet::from([id.clone()]));

        fs::remove_file(&a).unwrap();
        h.note_removed(std::slice::from_ref(&a)).unwrap();
        assert!(h.state.lock().unflushed.is_empty(), "the Deleted entry flushed the only copy");
        let deleted = h.list(&a).unwrap()[0].clone();
        assert_eq!(deleted.label, DELETED);
        assert!(h.restore_deleted(&a, &deleted.id).unwrap());
        assert_eq!(fs::read(&a).unwrap(), b"one");
    }

    #[test]
    fn a_durable_snapshot_flushes_a_watcher_blob_it_reuses() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("project");
        fs::create_dir_all(&root).unwrap();
        let h = LocalHistory::open(&tmp.path().join("history"), &root).unwrap();
        let a = root.join("a.txt");
        fs::write(&a, "one").unwrap();

        assert!(h.record_external(&a).unwrap());
        let id = h.list(&a).unwrap()[0].id.clone();
        assert_eq!(unflushed_ids(&h), HashSet::from([id.clone()]));
        h.apply_retention(Retention::default()).unwrap();
        assert_eq!(unflushed_ids(&h), HashSet::from([id.clone()]), "retention keeps the memory");

        h.record_event(&a, "one", "Before refactoring: Move").unwrap();
        assert!(h.state.lock().unflushed.is_empty(), "the durable snapshot flushed the blob it reused");

        fs::write(&a, "two").unwrap();
        assert!(h.record_external(&a).unwrap());
        assert_eq!(h.state.lock().unflushed.len(), 1);
        std::thread::sleep(std::time::Duration::from_millis(2));
        h.prune(0).unwrap();
        assert!(h.state.lock().unflushed.is_empty(), "pruned entries leave no remembered blob");
    }

    #[test]
    fn a_short_blob_is_rewritten_on_the_next_store() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("project");
        fs::create_dir_all(&root).unwrap();
        let h = LocalHistory::open(&tmp.path().join("history"), &root).unwrap();
        let (a, b) = (root.join("a.txt"), root.join("b.txt"));
        fs::write(&a, "one").unwrap();

        assert!(h.record_external(&a).unwrap());
        let id = h.list(&a).unwrap()[0].id.clone();
        let blob = h.blob_path(&id);
        fs::write(&blob, b"o").unwrap();
        assert_eq!(h.content(&id).unwrap(), "o");

        fs::write(&b, "one").unwrap();
        assert!(h.record_external(&b).unwrap());
        assert_eq!(fs::metadata(&blob).unwrap().len(), 3, "the watcher rewrote the short blob");
        assert_eq!(unflushed_ids(&h), HashSet::from([id.clone()]), "the repair is itself unsynced");

        h.record_event(&a, "one", "Before refactoring: Move").unwrap();
        assert!(h.state.lock().unflushed.is_empty(), "the durable store flushed the repaired blob");
        assert_eq!(h.content(&id).unwrap(), "one");
    }

    #[test]
    fn does_not_snapshot_files_inside_its_own_history_store() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("home");
        let store_dir = root.join(".openidea/data/history");
        fs::create_dir_all(&root).unwrap();
        let h = LocalHistory::open(&store_dir, &root).unwrap();

        let file = root.join("note.txt");
        fs::write(&file, "hello").unwrap();
        assert!(h.record_external(&file).unwrap());
        let id = h.list(&file).unwrap()[0].id.clone();

        let index_file = h.index_path();
        let blob_file = h.blob_path(&id);
        let canonical_index = dunce::canonicalize(&index_file).unwrap();

        assert!(!h.record_external(&index_file).unwrap());
        assert!(!h.record_external(&canonical_index).unwrap());
        assert!(!h.record_external(&blob_file).unwrap());
        assert!(!h.record_file(&index_file, "External change", true).unwrap());
        assert!(!h.record_original(&index_file).unwrap());
        h.record(&index_file, "fake", "Saved").unwrap();
        h.record_saved(&blob_file, "fake", "Saved", b"fake").unwrap();

        assert!(h.list(&index_file).unwrap().is_empty());
        assert!(h.list(&canonical_index).unwrap().is_empty());
        assert!(h.list(&blob_file).unwrap().is_empty());
        assert_eq!(h.list(&file).unwrap().len(), 1);
    }

    #[test]
    fn runtime_retention_bounds_growth_during_session() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("project");
        fs::create_dir_all(&root).unwrap();
        let h = LocalHistory::open(&tmp.path().join("history"), &root).unwrap();
        let max_bytes = 120u64;
        h.set_retention(Retention { working_days: 5, max_bytes });

        let file = root.join("app.log");
        for i in 0..25u32 {
            // 40-byte unique payloads => 1000 bytes written overall, far exceeding `max_bytes`.
            let payload = format!("line-{i:04}-012345678901234567890123456789");
            assert_eq!(payload.len(), 40);
            fs::write(&file, &payload).unwrap();
            assert!(h.record_external(&file).unwrap());
            // Ensure timestamps are strictly ordered so oldest snapshots drop deterministically.
            std::thread::sleep(std::time::Duration::from_millis(2));
        }

        // At most `max_bytes` plus the 25% write buffer before the next prune trigger.
        let upper_bound = max_bytes + (max_bytes / 4);
        assert!(
            h.stored_bytes() <= upper_bound,
            "stored_bytes {} exceeded runtime bound {upper_bound}",
            h.stored_bytes()
        );
        // On-disk blob bytes stay bounded too (old blobs were actually deleted).
        let disk_bytes: u64 = fs::read_dir(h.dir.join("blobs"))
            .unwrap()
            .flatten()
            .flat_map(|shard| fs::read_dir(shard.path()).into_iter().flatten().flatten())
            .filter_map(|f| f.metadata().ok())
            .map(|m| m.len())
            .sum();
        assert!(disk_bytes <= upper_bound, "on-disk blobs {disk_bytes} exceeded runtime bound {upper_bound}");
    }
}
