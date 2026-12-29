//! Preflight, rollback and grouped undo for edits spanning documents and files.

use super::{DocState, Documents, RegEntry, keys_for};
use crate::file_moves::reversed;
use ide_core::error::ErrorKind;
use ide_core::{
    DocId, FileEdit, FileMove, IdeError, IdeEvent, IdeResult, NullSink, WorkspaceEdit, WorkspaceEditPrecondition,
};
use parking_lot::Mutex;
use std::collections::{HashMap, VecDeque};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Once};
use std::time::{Duration, SystemTime};

const MAX_HISTORY_BYTES: u64 = 256 * 1024 * 1024;
const MAX_HISTORY_AGE: Duration = Duration::from_secs(24 * 60 * 60);
const SNAPSHOT_PREFIX: &str = "openidea-workspace-edit-";

struct ActiveEdit<'a>(&'a AtomicBool);
impl<'a> ActiveEdit<'a> {
    fn new(active: &'a AtomicBool) -> Self {
        active.store(true, Ordering::Relaxed);
        Self(active)
    }
}
impl Drop for ActiveEdit<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Relaxed);
    }
}

pub(super) struct History {
    next: u32,
    reaper: bool,
    records: VecDeque<(u32, Record)>,
}

impl Default for History {
    fn default() -> Self {
        static CLEANUP: Once = Once::new();
        CLEANUP.call_once(|| cleanup_abandoned(&std::env::temp_dir()));
        Self { next: 0, reaper: false, records: VecDeque::new() }
    }
}

impl History {
    fn prune(&mut self, now: SystemTime, max_bytes: u64, max_age: Duration) {
        self.records.retain(|(_, record)| now.duration_since(record.created).unwrap_or_default() < max_age);
        let mut bytes: u64 = self.records.iter().map(|(_, record)| record.bytes).sum();
        while self.records.len() > 20 || bytes > max_bytes {
            let Some((_, record)) = self.records.pop_front() else { break };
            bytes = bytes.saturating_sub(record.bytes);
        }
    }
}

/// A locked owner file distinguishes live snapshots from abandoned undo/staging
/// data. Unknown legacy directories may contain recovery data, so leave them alone.
fn cleanup_abandoned(root: &Path) {
    let Ok(entries) = fs::read_dir(root) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        if !entry.file_name().to_string_lossy().starts_with(SNAPSHOT_PREFIX)
            || !entry.file_type().is_ok_and(|kind| kind.is_dir())
            || path.join("recovery").exists()
        {
            continue;
        }
        let Ok(owner) = fs::OpenOptions::new().read(true).write(true).open(path.join("owner.lock")) else { continue };
        if owner.try_lock().is_ok() && !path.join("recovery").exists() {
            // Windows cannot remove an open file. Once unlocked the abandoned
            // directory cannot be acquired by a new transaction (names are unique).
            drop(owner);
            let _ = fs::remove_dir_all(path);
        }
    }
}

fn snapshot_bytes(path: &Path) -> IdeResult<u64> {
    let meta = fs::symlink_metadata(path)?;
    if meta.is_dir() {
        fs::read_dir(path)?.try_fold(0u64, |bytes, entry| Ok(bytes.saturating_add(snapshot_bytes(&entry?.path())?)))
    } else {
        Ok(meta.len())
    }
}

struct SavedPath {
    path: PathBuf,
    backup: Option<PathBuf>,
    /// The regular file `path` named when backed up, where the platform can tell.
    file: Option<FileIdentity>,
}

struct Record {
    // Drop the lock before TempDir removes the directory on Windows.
    _owner: fs::File,
    directory: tempfile::TempDir,
    created: SystemTime,
    bytes: u64,
    undone: bool,
    /// What the edit renamed, in order and as it named them.
    moves: Vec<FileMove>,
    paths: Vec<SavedPath>,
    /// Each document's state, and the file its path named then when that could be resolved.
    documents: Vec<(DocId, DocState, Option<PathBuf>)>,
    /// What the operation that followed this snapshot wrote into each file (see [`Written`]).
    written: Written,
    after: Vec<WorkspaceEditPrecondition>,
    /// External writes seen by each open document as of `after` (see [`Documents::external_writes`]).
    writes: Vec<(DocId, u64)>,
}

fn stale(path: &Path) -> IdeError {
    IdeError::new(ErrorKind::OutOfSync, format!("{} changed; request the refactoring again", path.display()))
}

/// Absolute lexical spelling, without resolving links that resource operations may replace.
fn lexical_path(path: &Path) -> IdeResult<PathBuf> {
    let path = if path.is_absolute() { path.to_owned() } else { std::env::current_dir()?.join(path) };
    let mut clean = PathBuf::new();
    for part in path.components() {
        match part {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                clean.pop();
            }
            other => clean.push(other),
        }
    }
    Ok(clean)
}

/// Resolve parent aliases while retaining the last component of resource operations.
fn normalized(path: &Path) -> IdeResult<PathBuf> {
    let clean = lexical_path(path)?;
    let Some(name) = clean.file_name() else { return Ok(clean) };
    let parent = clean.parent().expect("absolute path");
    let parent = ide_core::canonicalize(parent).map_err(IdeError::from).or_else(|_| normalized(parent))?;
    Ok(parent.join(name))
}

fn text_path(path: &Path) -> IdeResult<PathBuf> {
    ide_core::canonicalize(path).map_err(IdeError::from).or_else(|_| normalized(path))
}

/// Resolve existing parent links one component at a time. Stop before entering
/// any resource operation's namespace, even through another spelling or link chain.
fn after_resources(path: &Path, changed: &[(PathBuf, PathBuf)], links: u32) -> IdeResult<PathBuf> {
    if links > 40 {
        return Err(IdeError::invalid("too many symbolic links in workspace edit"));
    }
    let path = lexical_path(path)?;
    let parts: Vec<_> = path.components().collect();
    let mut current = PathBuf::new();
    for (index, part) in parts.iter().enumerate() {
        current.push(part);
        if let Some((_, resolved)) = changed.iter().find(|(original, _)| *original == current) {
            let suffix: PathBuf = parts[index + 1..].iter().collect();
            return Ok(if suffix.as_os_str().is_empty() { resolved.clone() } else { resolved.join(suffix) });
        }
        if index + 1 == parts.len() || !matches!(part, std::path::Component::Normal(_)) {
            continue;
        }
        match fs::symlink_metadata(&current) {
            Ok(meta) if meta.file_type().is_symlink() => {
                let target = fs::read_link(&current)?;
                let target = if target.is_absolute() { target } else { current.parent().expect("parent").join(target) };
                let suffix: PathBuf = parts[index + 1..].iter().collect();
                return after_resources(&target.join(suffix), changed, links + 1);
            }
            Err(error) if !matches!(error.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory) => {
                return Err(error.into());
            }
            _ => {}
        }
        if let Ok(canonical) = ide_core::canonicalize(&current) {
            current = canonical;
        }
    }
    Ok(current)
}

fn normalize_edit(edit: &WorkspaceEdit) -> IdeResult<WorkspaceEdit> {
    // Later paths below a resource operation refer to its future filesystem
    // state. Preserve that suffix, including links in the old directory tree.
    let mut changed: Vec<(PathBuf, PathBuf)> = Vec::new();
    let mut files = Vec::new();
    for file in &edit.files {
        let resolve = |path: &Path, text: bool| -> IdeResult<PathBuf> {
            if ide_core::is_virtual_uri(&path.to_string_lossy()) {
                return Err(IdeError::invalid("library documents are always read-only"));
            }
            if !changed.is_empty() {
                return after_resources(path, &changed, 0);
            }
            if text { text_path(path) } else { normalized(path) }
        };
        let next = match file {
            FileEdit::Edit { path, edits, version } => {
                FileEdit::Edit { path: resolve(path, true)?.into(), edits: edits.clone(), version: *version }
            }
            FileEdit::Create { path, overwrite } => {
                FileEdit::Create { path: resolve(path, false)?.into(), overwrite: *overwrite }
            }
            FileEdit::Rename { from, to } => {
                FileEdit::Rename { from: resolve(from, false)?.into(), to: resolve(to, false)?.into() }
            }
            FileEdit::Delete { path, recursive } => {
                FileEdit::Delete { path: resolve(path, false)?.into(), recursive: *recursive }
            }
        };
        let resources: Vec<_> = match (file, &next) {
            (FileEdit::Rename { from, to }, FileEdit::Rename { from: new_from, to: new_to }) => {
                vec![(from, new_from), (to, new_to)]
            }
            (FileEdit::Create { path, .. }, FileEdit::Create { path: new, .. })
            | (FileEdit::Delete { path, .. }, FileEdit::Delete { path: new, .. }) => vec![(path, new)],
            _ => Vec::new(),
        };
        for (original, resolved) in resources {
            changed.push((lexical_path(original)?, resolved.to_path_buf()));
            changed.push((resolved.to_path_buf(), resolved.to_path_buf()));
        }
        files.push(next);
    }
    Ok(WorkspaceEdit { files, preconditions: edit.preconditions.clone() })
}

fn paths(edit: &WorkspaceEdit) -> IdeResult<Vec<PathBuf>> {
    let mut paths = Vec::new();
    for file in &edit.files {
        match file {
            FileEdit::Edit { path, .. } | FileEdit::Create { path, .. } | FileEdit::Delete { path, .. } => {
                paths.push(path.to_path_buf())
            }
            FileEdit::Rename { from, to } => {
                if to != from && to.starts_with(from) {
                    return Err(IdeError::invalid("cannot move a directory into itself"));
                }
                paths.extend([from.to_path_buf(), to.to_path_buf()]);
            }
        }
    }
    // Include missing parents so rollback/undo also removes directories we create.
    for path in &mut paths {
        while let Some(parent) = path.parent() {
            match fs::symlink_metadata(parent) {
                Ok(_) => break,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => *path = parent.to_owned(),
                Err(e) => return Err(e.into()),
            }
        }
        if path.parent().is_none() {
            return Err(IdeError::invalid("cannot refactor a filesystem root"));
        }
    }
    paths.sort();
    paths.dedup();
    let mut roots: Vec<PathBuf> = Vec::new();
    for path in paths {
        if !roots.iter().any(|p| path.starts_with(p)) {
            roots.push(path);
        }
    }
    Ok(roots)
}

/// On a case-insensitive file system a case-only rename's two roots name one directory entry.
/// Only the spelling on disk keeps a snapshot, so a restore recreates the entry with that name.
/// `keys` are the lowercased roots, to skip the identity check for unrelated paths.
fn spelled_elsewhere(index: usize, roots: &[PathBuf], keys: &[String]) -> bool {
    let on_disk = |path: &Path| {
        path.parent().zip(path.file_name()).is_some_and(|(dir, name)| {
            fs::read_dir(dir).is_ok_and(|entries| entries.flatten().any(|entry| entry.file_name() == name))
        })
    };
    let path = &roots[index];
    let mut aliases = roots.iter().zip(keys).enumerate().filter(|&(other, (alias, key))| {
        other != index && *key == keys[index] && ide_vfs::same_file(path, alias).unwrap_or(false)
    });
    aliases.any(|(_, (alias, _))| on_disk(alias)) && !on_disk(path)
}

fn hash_bytes(hash: &mut blake3::Hasher, bytes: &[u8]) {
    hash.update(&(bytes.len() as u64).to_le_bytes());
    hash.update(bytes);
}

/// Hashes `path` (recursively for a directory). A file in `unsaved` contributes the bytes its
/// buffer would save, not its disk bytes, so saving a buffer leaves the hash unchanged.
fn hash_disk(hash: &mut blake3::Hasher, path: &Path, unsaved: &HashMap<PathBuf, Vec<u8>>) -> IdeResult<()> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            hash.update(b"missing");
            return Ok(());
        }
        Err(e) => return Err(e.into()),
    };
    hash.update(&[u8::from(meta.permissions().readonly())]);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        hash.update(&meta.permissions().mode().to_le_bytes());
    }
    if meta.file_type().is_symlink() {
        hash.update(b"link");
        hash_bytes(hash, fs::read_link(path)?.as_os_str().as_encoded_bytes());
    } else if let Some(bytes) = unsaved.get(path).filter(|_| meta.is_file()) {
        hash.update(b"file");
        hash.update(&(bytes.len() as u64).to_le_bytes());
        hash.update(bytes);
    } else if meta.is_file() {
        hash.update(b"file");
        hash.update(&meta.len().to_le_bytes());
        let mut file = fs::File::open(path)?;
        let mut buffer = [0; 64 * 1024];
        loop {
            let count = file.read(&mut buffer)?;
            if count == 0 {
                break;
            }
            hash.update(&buffer[..count]);
        }
    } else if meta.is_dir() {
        hash.update(b"directory");
        let mut entries = fs::read_dir(path)?.collect::<Result<Vec<_>, _>>()?;
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            hash_bytes(hash, entry.file_name().as_encoded_bytes());
            hash_disk(hash, &entry.path(), unsaved)?;
        }
    } else {
        return Err(IdeError::invalid(format!("{} is not a regular file or directory", path.display())));
    }
    Ok(())
}

/// The bytes saving `state` would write.
fn saved_bytes(state: &DocState) -> IdeResult<Vec<u8>> {
    state.bytes_for_save(&state.doc)
}

/// A reverted edit may leave the dirty flag set even when all saved bytes match.
fn differs_from_disk(state: &DocState) -> IdeResult<bool> {
    let bytes = saved_bytes(state)?;
    match fs::read(&state.path) {
        Ok(disk) => Ok(disk != bytes),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(true),
        Err(error) => Err(error.into()),
    }
}

/// A running group of workspace edits that becomes one undo record on commit.
#[derive(Clone)]
pub struct WorkspaceEditTransaction {
    state: Arc<Mutex<TransactionState>>,
}

struct TransactionState {
    record: Option<Record>,
    closed: bool,
}

impl Documents {
    /// Capture disk and unsaved-buffer contents before returning an edit for preview.
    /// Existing preconditions must survive preview filtering and code-action resolution.
    pub fn prepare_workspace_edit(&self, edit: &mut WorkspaceEdit) -> IdeResult<()> {
        let _operation = self.operations.lock();
        if edit.preconditions.is_empty() {
            edit.preconditions = self.fingerprints(&paths(&normalize_edit(edit)?)?)?;
        }
        Ok(())
    }

    /// What each path holds: disk contents, with unsaved buffers in place of their files. Saving
    /// a buffer doesn't change it; edits, external writes and file operations do.
    fn fingerprints(&self, paths: &[PathBuf]) -> IdeResult<Vec<WorkspaceEditPrecondition>> {
        let mut unsaved = HashMap::new();
        for id in self.open_documents() {
            self.with_doc(id, |state| {
                let file = text_path(&state.path)?;
                if state.dirty && paths.iter().any(|path| file.starts_with(path)) && differs_from_disk(state)? {
                    unsaved.insert(file, saved_bytes(state)?);
                }
                Ok(())
            })?;
        }
        paths
            .iter()
            .map(|path| {
                let mut hash = blake3::Hasher::new();
                hash_disk(&mut hash, path, &unsaved)?;
                // Unsaved files not on disk (yet) or outside what the walk above reached.
                let mut extra: Vec<_> =
                    unsaved.iter().filter(|(file, _)| file.starts_with(path) && !file.exists()).collect();
                extra.sort_by(|a, b| a.0.cmp(b.0));
                for (file, bytes) in extra {
                    hash_bytes(&mut hash, file.as_os_str().as_encoded_bytes());
                    hash_bytes(&mut hash, bytes);
                }
                Ok(WorkspaceEditPrecondition { path: path.clone().into(), hash: hash.finalize().to_hex().to_string() })
            })
            .collect()
    }

    /// How many external writes each open document under `roots` has seen, with its path. An
    /// unsaved buffer's file is checked first, for a write the watcher hasn't reported yet.
    fn external_writes(&self, roots: &[PathBuf]) -> IdeResult<Vec<(DocId, u64, PathBuf)>> {
        let mut writes = Vec::new();
        for id in self.open_documents() {
            self.with_doc(id, |state| {
                if roots.iter().any(|p| text_path(&state.path).is_ok_and(|file| file.starts_with(p))) {
                    self.check_disk_conflict(id, state);
                    writes.push((id, state.external_writes, state.path.clone()));
                }
                Ok(())
            })?;
        }
        Ok(writes)
    }

    /// Fingerprints see an unsaved buffer in place of its file, so another program writing that
    /// file since the record was made shows only as a disk conflict. The IDE's own saves don't count.
    fn validate_external_writes(&self, record: &Record, roots: &[PathBuf]) -> IdeResult<()> {
        for (id, writes, path) in self.external_writes(roots)? {
            // A document opened since then starts at zero.
            let before = record.writes.iter().find(|(doc, _)| *doc == id).map_or(0, |(_, writes)| *writes);
            if writes != before {
                return Err(stale(&path));
            }
        }
        Ok(())
    }

    fn validate_preconditions(&self, expected: &[WorkspaceEditPrecondition]) -> IdeResult<()> {
        let current = self.fingerprints(&expected.iter().map(|p| p.path.to_path_buf()).collect::<Vec<_>>())?;
        for (before, after) in expected.iter().zip(current) {
            if before.hash != after.hash {
                return Err(stale(&before.path));
            }
        }
        Ok(())
    }

    /// Preflight every operation on a private copy, then apply with rollback and grouped undo.
    pub fn apply_workspace_edit(&self, edit: &WorkspaceEdit) -> IdeResult<()> {
        self.apply_workspace_edit_inner(edit, true, &mut |_| Ok(()))
    }

    /// [`Self::apply_workspace_edit`] for an agent's edit (the MCP server's tools): undoable the
    /// same way, announced as an agent's (`by_agent`) rather than as a refactoring.
    pub fn apply_agent_workspace_edit(&self, edit: &WorkspaceEdit) -> IdeResult<()> {
        self.apply_workspace_edit_as(edit, true, true, false, &mut |_| Ok(())).map(drop)
    }

    /// [`Self::apply_workspace_edit`] for a command that says itself what it did: announced
    /// like an agent's edit, so no "Refactoring applied" offer. The id is what undoes it.
    pub fn apply_workspace_edit_quietly(&self, edit: &WorkspaceEdit) -> IdeResult<Option<u32>> {
        self.apply_workspace_edit_as(edit, true, false, true, &mut |_| Ok(()))
    }

    /// [`Self::apply_workspace_edit`] for an edit a language server sends (`workspace/applyEdit`).
    /// It comes without a preview, so it is checked against what its files hold when it arrives:
    /// a server versions files the editor never opened too (gopls with `0`). An open document
    /// must still be at the version the server names.
    pub fn apply_server_edit(&self, mut edit: WorkspaceEdit) -> IdeResult<()> {
        self.prepare_workspace_edit(&mut edit)?;
        self.apply_workspace_edit(&edit)
    }

    /// File moves already own a combined move/reference undo record.
    pub fn apply_file_move_edits(&self, edit: &WorkspaceEdit) -> IdeResult<()> {
        self.apply_workspace_edit_inner(edit, false, &mut |_| Ok(()))
    }

    /// Starts a group of workspace edits applied one after another, committed as one undo record.
    pub fn begin_workspace_edit_transaction(&self) -> WorkspaceEditTransaction {
        WorkspaceEditTransaction { state: Arc::new(Mutex::new(TransactionState { record: None, closed: false })) }
    }

    /// Applies `edit` to the current state inside `tx`, keeping the group's original snapshot.
    pub fn apply_workspace_edit_in_transaction(
        &self,
        tx: &WorkspaceEditTransaction,
        edit: &WorkspaceEdit,
    ) -> IdeResult<()> {
        let _operation = self.operations.lock();
        let mut state = tx.state.lock();
        if state.closed {
            return Err(IdeError::invalid("workspace edit transaction is closed"));
        }
        if edit.files.is_empty() {
            return Ok(());
        }
        if state.record.is_none() {
            let record = self.backup(&[])?;
            fs::write(record.directory.path().join("recovery"), b"transaction in progress")?;
            state.record = Some(record);
        }
        crate::file_ops::validate_workspace_edit_paths(edit)?;
        let moves = edit.moves();
        let mut edit = normalize_edit(edit)?;
        let captured = !edit.preconditions.is_empty();
        crate::file_ops::expand_workspace_edit(&mut edit)?;
        if !edit.preconditions.is_empty() {
            self.validate_preconditions(&edit.preconditions)?;
        }
        for file in &edit.files {
            if let FileEdit::Edit { path, version: Some(version), .. } = file {
                match self.by_path(path) {
                    Some(doc) if i64::from(self.version(doc)?) != i64::from(*version) => return Err(stale(path)),
                    Some(_) => {}
                    None if captured => {}
                    None => return Err(stale(path)),
                }
            }
        }
        edit.deduplicate();
        let roots = paths(&edit)?;
        for id in self.open_documents() {
            self.with_doc(id, |state| {
                if !state.dirty
                    && roots.iter().any(|root| text_path(&state.path).is_ok_and(|path| path.starts_with(root)))
                {
                    let loaded = Self::load_as(&state.path, &state.encoding, state.native_to_ascii)?;
                    if ide_text::normalize_line_endings(&loaded.text) != state.doc.text() {
                        return Err(stale(&state.path));
                    }
                }
                Ok(())
            })?;
        }
        let record = state.record.as_mut().expect("transaction record exists");
        Self::extend_transaction_record(self, record, &roots)?;
        if !moves.is_empty() {
            record.moves.extend(moves);
        }
        self.apply_sequence(&edit, &mut |_| Ok(()), &mut record.written, false)?;
        self.invalidate_closed_file_text(&roots);
        Ok(())
    }

    /// Commits all edits staged in `tx` as one undo record; `None` when nothing was applied.
    pub fn commit_workspace_edit_transaction(&self, tx: &WorkspaceEditTransaction) -> IdeResult<Option<u32>> {
        let _operation = self.operations.lock();
        let mut state = tx.state.lock();
        if state.closed {
            return Err(IdeError::invalid("workspace edit transaction is closed"));
        }
        state.closed = true;
        let Some(mut record) = state.record.take() else { return Ok(None) };
        let roots: Vec<PathBuf> = record.paths.iter().map(|saved| saved.path.clone()).collect();
        let after = match self.fingerprints(&roots) {
            Ok(after) => after,
            Err(error) => {
                let _ = self.rollback_record(record);
                return Err(error);
            }
        };
        let writes = match self.external_writes(&roots) {
            Ok(writes) => writes.into_iter().map(|(id, writes, _)| (id, writes)).collect(),
            Err(error) => {
                let _ = self.rollback_record(record);
                return Err(error);
            }
        };
        if let Err(error) = fs::remove_file(record.directory.path().join("recovery")) {
            let _ = self.rollback_record(record);
            return Err(error.into());
        }
        record.after = after;
        record.writes = writes;
        record.created = SystemTime::now();
        record.undone = false;
        let moves = record.moves.clone();
        let mut affected: Vec<ide_core::IpcPath> = roots.into_iter().map(Into::into).collect();
        affected.extend(record.documents.iter().map(|(_, state, _)| state.path.clone().into()));
        affected.sort();
        affected.dedup();
        let mut history = self.workspace_edits.lock();
        history.next += 1;
        let id = history.next;
        history.records.push_back((id, record));
        if !history.reaper {
            history.reaper = true;
            let weak = Arc::downgrade(&self.workspace_edits);
            std::thread::spawn(move || {
                loop {
                    std::thread::sleep(Duration::from_secs(60));
                    let Some(history) = weak.upgrade() else { break };
                    let mut history = history.lock();
                    history.prune(SystemTime::now(), MAX_HISTORY_BYTES, MAX_HISTORY_AGE);
                    if history.records.is_empty() {
                        history.reaper = false;
                        break;
                    }
                }
            });
        }
        history.prune(SystemTime::now(), MAX_HISTORY_BYTES, MAX_HISTORY_AGE);
        drop(history);
        self.notify_moved(&moves);
        self.sink.emit(IdeEvent::WorkspaceEditApplied { id, paths: affected, moves, by_agent: false });
        Ok(Some(id))
    }

    /// Discards all edits staged in `tx`, restoring every touched file to its pre-transaction state.
    pub fn rollback_workspace_edit_transaction(&self, tx: &WorkspaceEditTransaction) -> IdeResult<()> {
        let _operation = self.operations.lock();
        let mut state = tx.state.lock();
        if state.closed {
            return Err(IdeError::invalid("workspace edit transaction is closed"));
        }
        state.closed = true;
        let Some(record) = state.record.take() else { return Ok(()) };
        self.rollback_record(record)
    }

    fn rollback_record(&self, mut record: Record) -> IdeResult<()> {
        let mut written = std::mem::take(&mut record.written);
        let mut left = Vec::new();
        let restored = self.restore(&record, record.directory.path(), &mut left, true, &mut written);
        if restored.is_ok() && !left.iter().any(|left| left.damaged) {
            self.notify_restored(&record, |path| !left.iter().any(|left| left.path == *path));
            return Ok(());
        }
        let error = restored
            .err()
            .unwrap_or_else(|| IdeError::internal("workspace edit rollback could not restore every file"));
        let directory = record.directory.keep();
        Err(IdeError::new(error.kind, format!("{error}. Recovery files: {}", directory.display())))
    }

    fn extend_transaction_record(&self, record: &mut Record, roots: &[PathBuf]) -> IdeResult<()> {
        let mut fresh = Vec::new();
        for root in roots {
            if record.paths.iter().any(|saved| saved.path == *root || root.starts_with(&saved.path)) {
                continue;
            }
            if record.paths.iter().any(|saved| saved.path.starts_with(root)) {
                return Err(IdeError::invalid("overlapping workspace edit paths cannot be grouped in one transaction"));
            }
            fresh.push(root.clone());
        }
        if fresh.is_empty() {
            return Ok(());
        }
        let mut new_paths = Vec::new();
        for root in fresh {
            let index = record.paths.len() + new_paths.len();
            let exists = fs::symlink_metadata(&root).is_ok();
            let size = if exists { snapshot_bytes(&root)? } else { 0 };
            if record.bytes.saturating_add(size) > MAX_HISTORY_BYTES {
                return Err(IdeError::invalid("workspace edit exceeds the 256 MiB recovery snapshot limit"));
            }
            let backup = if exists {
                let backup = record.directory.path().join(format!("before-{index}"));
                copy_snapshot(&root, &backup)?;
                Some(backup)
            } else {
                None
            };
            let named = linked_file(&root);
            let file = match (&backup, named) {
                (Some(backup), Some(named)) if holds(&root, named, backup) => Some(named),
                _ => None,
            };
            record.bytes += size;
            new_paths.push(SavedPath { path: root, backup, file });
        }
        record.paths.extend(new_paths);
        let mut added_docs = Vec::new();
        let roots: Vec<PathBuf> = record.paths.iter().map(|saved| saved.path.clone()).collect();
        for id in self.open_documents() {
            if record.documents.iter().any(|(doc, _, _)| *doc == id) {
                continue;
            }
            self.with_doc(id, |state| {
                if roots.iter().any(|root| text_path(&state.path).is_ok_and(|path| path.starts_with(root))) {
                    added_docs.push((id, state.clone(), ide_core::canonicalize(&state.path).ok()));
                }
                Ok(())
            })?;
        }
        record.bytes = record
            .bytes
            .saturating_add(added_docs.iter().map(|(_, state, _)| u64::from(state.doc.len_utf16()) * 2).sum::<u64>());
        if record.bytes > MAX_HISTORY_BYTES {
            return Err(IdeError::invalid("workspace edit exceeds the 256 MiB recovery snapshot limit"));
        }
        record.documents.extend(added_docs);
        let manifest: Vec<_> = record
            .paths
            .iter()
            .map(|saved| {
                (
                    ide_core::IpcPath::from(saved.path.clone()),
                    saved.backup.as_ref().map(|path| ide_core::IpcPath::from(path.clone())),
                )
            })
            .collect();
        fs::write(
            record.directory.path().join("paths.json"),
            serde_json::to_vec(&manifest).map_err(|error| IdeError::internal(error.to_string()))?,
        )?;
        Ok(())
    }

    fn apply_workspace_edit_inner(
        &self,
        edit: &WorkspaceEdit,
        remember: bool,
        before_operation: &mut dyn FnMut(usize) -> IdeResult<()>,
    ) -> IdeResult<()> {
        self.apply_workspace_edit_as(edit, remember, false, false, before_operation).map(drop)
    }

    fn apply_workspace_edit_as(
        &self,
        edit: &WorkspaceEdit,
        remember: bool,
        by_agent: bool,
        quiet: bool,
        before_operation: &mut dyn FnMut(usize) -> IdeResult<()>,
    ) -> IdeResult<Option<u32>> {
        let _operation = self.operations.lock();
        if edit.files.is_empty() {
            return Ok(None);
        }
        // Validate project rules before path resolution can erase linked components.
        crate::file_ops::validate_workspace_edit_paths(edit)?;
        // Editors know the paths as the edit named them, before link resolution.
        let moves = edit.moves();
        let mut edit = normalize_edit(edit)?;
        let captured = !edit.preconditions.is_empty();
        crate::file_ops::expand_workspace_edit(&mut edit)?;
        self.prepare_workspace_edit(&mut edit)?;
        self.validate_preconditions(&edit.preconditions)?;
        for file in &edit.files {
            if let FileEdit::Edit { path, version: Some(version), .. } = file {
                match self.by_path(path) {
                    Some(doc) if i64::from(self.version(doc)?) != i64::from(*version) => return Err(stale(path)),
                    Some(_) => {}
                    // Servers version files the editor never opened (gopls renames). The
                    // preconditions captured with the edit already cover its disk contents.
                    None if captured => {}
                    None => return Err(stale(path)),
                }
            }
        }
        edit.deduplicate();
        let roots = paths(&edit)?;
        // The watcher may not have delivered an external write yet. Never save
        // an edit over disk contents that differ from a supposedly clean buffer.
        for id in self.open_documents() {
            self.with_doc(id, |state| {
                if !state.dirty
                    && roots.iter().any(|root| text_path(&state.path).is_ok_and(|path| path.starts_with(root)))
                {
                    let loaded = Self::load_as(&state.path, &state.encoding, state.native_to_ascii)?;
                    if ide_text::normalize_line_endings(&loaded.text) != state.doc.text() {
                        return Err(stale(&state.path));
                    }
                }
                Ok(())
            })?;
        }
        self.workspace_edits.lock().prune(SystemTime::now(), MAX_HISTORY_BYTES, MAX_HISTORY_AGE);
        let mut record = self.backup(&roots)?;
        self.preflight(&record, &edit)?;
        fs::remove_dir_all(record.directory.path().join("stage"))?;
        self.validate_preconditions(&edit.preconditions)?;
        // A crash during commit can still need these files. Only a completed
        // commit turns this into an expendable undo snapshot.
        fs::write(record.directory.path().join("recovery"), b"commit in progress")?;
        let _active = ActiveEdit::new(&self.workspace_edit_active);
        if let Err(error) = self.apply_sequence(&edit, before_operation, &mut record.written, by_agent) {
            return Err(self.recover(record, error, Vec::new()));
        }
        self.invalidate_closed_file_text(&roots);
        record.after = match self.fingerprints(&roots) {
            Ok(after) => after,
            Err(error) => return Err(self.recover(record, error, Vec::new())),
        };
        record.writes = match self.external_writes(&roots) {
            Ok(writes) => writes.into_iter().map(|(id, writes, _)| (id, writes)).collect(),
            Err(error) => return Err(self.recover(record, error, Vec::new())),
        };
        if let Err(error) = fs::remove_file(record.directory.path().join("recovery")) {
            return Err(self.recover(record, error.into(), Vec::new()));
        }
        let mut remembered = None;
        if remember {
            let mut history = self.workspace_edits.lock();
            history.next += 1;
            let id = history.next;
            let mut affected: Vec<ide_core::IpcPath> = roots.into_iter().map(Into::into).collect();
            affected.extend(record.documents.iter().map(|(_, state, _)| state.path.clone().into()));
            affected.sort();
            affected.dedup();
            record.moves.clone_from(&moves);
            history.records.push_back((id, record));
            if !history.reaper {
                history.reaper = true;
                let weak = Arc::downgrade(&self.workspace_edits);
                std::thread::spawn(move || {
                    loop {
                        std::thread::sleep(Duration::from_secs(60));
                        let Some(history) = weak.upgrade() else { break };
                        let mut history = history.lock();
                        history.prune(SystemTime::now(), MAX_HISTORY_BYTES, MAX_HISTORY_AGE);
                        if history.records.is_empty() {
                            history.reaper = false;
                            break;
                        }
                    }
                });
            }
            history.prune(SystemTime::now(), MAX_HISTORY_BYTES, MAX_HISTORY_AGE);
            self.notify_moved(&moves);
            remembered = Some(id);
            let by_agent = by_agent || quiet;
            self.sink.emit(IdeEvent::WorkspaceEditApplied { id, paths: affected, moves, by_agent });
        }
        Ok(remembered)
    }

    fn backup(&self, roots: &[PathBuf]) -> IdeResult<Record> {
        let bytes = roots.iter().try_fold(0u64, |bytes, path| {
            let size = if fs::symlink_metadata(path).is_ok() { snapshot_bytes(path)? } else { 0 };
            Ok::<_, IdeError>(bytes.saturating_add(size))
        })?;
        if bytes > MAX_HISTORY_BYTES {
            return Err(IdeError::invalid("workspace edit exceeds the 256 MiB recovery snapshot limit"));
        }
        let directory = tempfile::Builder::new().prefix(SNAPSHOT_PREFIX).tempdir()?;
        // Publish the owner path only after acquiring its lock, so another
        // starting process cannot mistake a new snapshot for an abandoned one.
        let owner = tempfile::NamedTempFile::new_in(directory.path())?;
        owner.as_file().lock()?;
        let owner = owner
            .persist_noclobber(directory.path().join("owner.lock"))
            .map_err(|error| IdeError::from(error.error))?;
        let mut paths = Vec::new();
        let keys: Vec<String> = roots.iter().map(|path| path.to_string_lossy().to_lowercase()).collect();
        for (index, path) in roots.iter().enumerate() {
            let named = linked_file(path);
            let backup = match fs::symlink_metadata(path) {
                Ok(_) if spelled_elsewhere(index, roots, &keys) => None,
                Ok(_) => {
                    let backup = directory.path().join(format!("before-{index}"));
                    in_place_hook("backing up", directory.path())?;
                    copy_snapshot(path, &backup)?;
                    in_place_hook("backed up", directory.path())?;
                    Some(backup)
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
                Err(e) => return Err(e.into()),
            };
            // Undo may write a hard-linked file in place, and only with bytes that are that file's.
            let file = match (&backup, named) {
                (Some(backup), Some(named)) if holds(path, named, backup) => Some(named),
                _ => None,
            };
            paths.push(SavedPath { path: path.clone(), backup, file });
        }
        let mut documents = Vec::new();
        for id in self.open_documents() {
            self.with_doc(id, |state| {
                if roots.iter().any(|p| text_path(&state.path).is_ok_and(|file| file.starts_with(p))) {
                    documents.push((id, state.clone(), ide_core::canonicalize(&state.path).ok()));
                }
                Ok(())
            })?;
        }
        let manifest: Vec<_> = paths
            .iter()
            .map(|saved| {
                (
                    ide_core::IpcPath::from(saved.path.clone()),
                    saved.backup.as_ref().map(|path| ide_core::IpcPath::from(path.clone())),
                )
            })
            .collect();
        fs::write(
            directory.path().join("paths.json"),
            serde_json::to_vec(&manifest).map_err(|error| IdeError::internal(error.to_string()))?,
        )?;
        let bytes = snapshot_bytes(directory.path())?
            .saturating_add(documents.iter().map(|(_, state, _)| u64::from(state.doc.len_utf16()) * 2).sum::<u64>());
        if bytes > MAX_HISTORY_BYTES {
            return Err(IdeError::invalid("workspace edit exceeds the 256 MiB recovery snapshot limit"));
        }
        Ok(Record {
            _owner: owner,
            directory,
            created: SystemTime::now(),
            bytes,
            undone: false,
            moves: Vec::new(),
            paths,
            documents,
            written: Written::new(),
            after: Vec::new(),
            writes: Vec::new(),
        })
    }

    fn preflight(&self, record: &Record, edit: &WorkspaceEdit) -> IdeResult<()> {
        let stage = ide_core::canonicalize(record.directory.path())?.join("stage");
        let map = |path: &Path| -> PathBuf {
            let volume = path.ancestors().last().expect("absolute path");
            let key = blake3::hash(volume.as_os_str().as_encoded_bytes()).to_hex();
            stage.join(key.as_str()).join(path.strip_prefix(volume).expect("inside volume"))
        };
        for root in &record.paths {
            if let Some(backup) = &root.backup {
                let target = map(&root.path);
                if fs::symlink_metadata(&target).is_err() {
                    copy_snapshot(backup, &target)?;
                }
            }
        }
        let staged = Documents::new(Arc::new(NullSink), Box::new(|_, _| ide_core::LanguageId::plain_text()));
        staged.set_file_defaults(Arc::unwrap_or_clone(self.file_defaults()));
        let mut seed: Vec<_> = record.documents.iter().map(|(id, state, _)| (*id, state.clone())).collect();
        // Closed files need the original path's encoding/EditorConfig too, not
        // the settings of the temporary staging directory.
        for file in &edit.files {
            if let FileEdit::Edit { path, .. } = file
                && path.is_file()
                && self.by_path(path).is_none()
            {
                let info = self.open(path)?;
                let state = self.with_doc(info.id, |state| Ok(state.clone()));
                self.close(info.id);
                seed.push((info.id, state?));
            }
        }
        for (id, state) in &seed {
            let mut state = state.clone();
            state.path = map(&text_path(&state.path)?);
            state.observed = false;
            let keys = keys_for(&state.path);
            let mut registry = staged.registry.lock();
            for key in &keys {
                registry.by_key.insert(key.clone(), *id);
            }
            let syncable_path = (state.uri.is_none() && !state.binary && !ide_vfs::is_archive_path(&state.path))
                .then(|| state.path.clone());
            registry.docs.insert(*id, RegEntry { slot: Arc::new(Mutex::new(state)), refs: 1, keys, syncable_path });
        }
        let files = edit
            .files
            .iter()
            .map(|file| match file {
                FileEdit::Edit { path, edits, version } => {
                    FileEdit::Edit { path: map(path).into(), edits: edits.clone(), version: *version }
                }
                FileEdit::Create { path, overwrite } => {
                    FileEdit::Create { path: map(path).into(), overwrite: *overwrite }
                }
                FileEdit::Rename { from, to } => FileEdit::Rename { from: map(from).into(), to: map(to).into() },
                FileEdit::Delete { path, recursive } => {
                    FileEdit::Delete { path: map(path).into(), recursive: *recursive }
                }
            })
            .collect();
        staged
            .apply_sequence(
                &WorkspaceEdit { files, preconditions: Vec::new() },
                &mut |_| Ok(()),
                &mut Written::new(),
                false,
            )
            .map_err(|mut error| {
                for root in &record.paths {
                    error.message = error
                        .message
                        .replace(&map(&root.path).to_string_lossy().to_string(), &root.path.to_string_lossy());
                }
                error
            })
    }

    fn apply_sequence(
        &self,
        edit: &WorkspaceEdit,
        before_operation: &mut dyn FnMut(usize) -> IdeResult<()>,
        written: &mut Written,
        by_agent: bool,
    ) -> IdeResult<()> {
        for (index, file) in edit.files.iter().enumerate() {
            before_operation(index)?;
            match file {
                FileEdit::Edit { path, .. } | FileEdit::Create { path, .. } | FileEdit::Delete { path, .. } => {
                    check_link_parents(path)?;
                }
                FileEdit::Rename { from, to } => {
                    check_link_parents(from)?;
                    check_link_parents(to)?;
                }
            }
            match file {
                FileEdit::Edit { path, edits, .. } => {
                    if fs::symlink_metadata(path)?.file_type().is_symlink() {
                        return Err(IdeError::invalid("cannot edit a symbolic link introduced by a workspace edit"));
                    }
                    // A registered document is edited as it is, its references left alone: one
                    // kept for a disconnected client has none, and closing would drop it.
                    let held = self.by_path(path);
                    let id = match held {
                        Some(id) => id,
                        None => self.open(path)?.id,
                    };
                    let result: IdeResult<()> = (|| {
                        // In-place rename restores its temporary typing before the
                        // server request. A dirty flag alone can therefore describe
                        // a buffer whose encoded bytes already match the saved file.
                        let unsaved = self.with_doc(id, |state| Ok(state.dirty && differs_from_disk(state)?))?;
                        let origin = if by_agent { super::EditOrigin::AgentTool } else { super::EditOrigin::Ide };
                        self.apply_edits_from(id, edits, origin)?;
                        // Do not save unrelated unsaved work as a side effect of a refactoring.
                        if !unsaved {
                            let bytes = self.with_doc(id, |state| self.write(id, state))?;
                            if let (Some(bytes), Some(file)) = (bytes, file_identity(path)) {
                                written.insert(file, blake3::hash(&bytes));
                            }
                        } else {
                            self.with_doc(id, |state| {
                                ide_vfs::encode(&state.doc.text_for_save(), &state.encoding, state.has_bom).map(|_| ())
                            })?;
                        }
                        Ok(())
                    })();
                    if held.is_none() {
                        self.close(id);
                    }
                    result?;
                }
                FileEdit::Create { path, overwrite } => {
                    if path.exists() {
                        if !overwrite {
                            return Err(IdeError::new(
                                ErrorKind::AlreadyExists,
                                format!("{} already exists", path.display()),
                            ));
                        }
                        self.check_resource_buffers(path)?;
                        if fs::symlink_metadata(path)?.file_type().is_symlink() {
                            return Err(IdeError::invalid("cannot overwrite a symbolic link in a workspace edit"));
                        }
                        if !path.is_file() {
                            return Err(IdeError::invalid("cannot overwrite a directory"));
                        }
                        ide_vfs::save_text(path, "", "utf-8", false)?;
                        if let Some(file) = file_identity(path) {
                            written.insert(file, blake3::hash(b""));
                        }
                    } else {
                        ide_vfs::create_file(path)?;
                    }
                    self.reload_resource_buffers(&[path.to_path_buf()])?;
                }
                FileEdit::Rename { from, to } => {
                    self.check_resource_buffers(from)?;
                    ide_vfs::rename(from, to)?;
                }
                FileEdit::Delete { path, recursive } => {
                    self.check_resource_buffers(path)?;
                    if fs::symlink_metadata(path)?.is_dir() && !recursive && fs::read_dir(path)?.next().is_some() {
                        return Err(IdeError::invalid("recursive deletion was not requested"));
                    }
                    ide_vfs::delete_permanently(path)?;
                }
            }
        }
        Ok(())
    }

    fn check_resource_buffers(&self, path: &Path) -> IdeResult<()> {
        for id in self.open_documents() {
            self.with_doc(id, |state| {
                if state.dirty && text_path(&state.path)?.starts_with(path) {
                    return Err(IdeError::invalid(format!(
                        "save the unsaved changes in {} before changing its file",
                        state.path.display()
                    )));
                }
                Ok(())
            })?;
        }
        Ok(())
    }

    /// `scratch` is a folder a crash leaves alone (it holds a `recovery` marker). Paths in `left`
    /// are skipped, and a failure that left a file as it was adds its path (with whether another
    /// file replaced it), so a rollback after it leaves that file alone too. Only the `last` pass
    /// marks the buffers of replaced files as conflicting.
    fn restore(
        &self,
        record: &Record,
        scratch: &Path,
        left: &mut Vec<Left>,
        last: bool,
        written: &mut Written,
    ) -> IdeResult<()> {
        let roots: Vec<_> = record.paths.iter().map(|saved| saved.path.clone()).collect();
        for observer in self.observers() {
            observer.restoring(&roots);
        }
        let mut errors = Vec::new();
        let mut out_of_sync = false;
        let mut failed_paths = Vec::new();
        // Two roots may name one entry (`spelled_elsewhere`): clear the spelling without a
        // snapshot first, so recreating the other one is not deleted again.
        let (absent, kept): (Vec<_>, Vec<_>) =
            record.paths.iter().enumerate().partition(|(_, saved)| saved.backup.is_none());
        let skipped: Vec<PathBuf> = left.iter().filter(|left| !left.repair).map(|left| left.path.clone()).collect();
        let replace = |saved: &SavedPath| -> IdeResult<()> {
            match fs::symlink_metadata(&saved.path) {
                Ok(_) => ide_vfs::delete_permanently(&saved.path)?,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(e.into()),
            }
            if let Some(backup) = &saved.backup {
                copy_snapshot(backup, &saved.path)?;
            }
            Ok(())
        };
        let mut in_place_paths = Vec::new();
        for (index, saved) in absent.into_iter().chain(kept) {
            if skipped.contains(&saved.path) {
                continue;
            }
            // Edits write files in place, so a file's other hard links share the change: put it
            // back the same way when it still holds what was written. A file with one link,
            // another file now at the path, or other bytes in the file is replaced.
            let in_place = match (&saved.backup, saved.file) {
                (Some(backup), Some(file)) if linked_file(&saved.path) == Some(file) => {
                    restore_in_place(&saved.path, file, backup, scratch, index, written)
                }
                _ => Ok(false),
            };
            if matches!(in_place, Ok(true)) {
                left.retain(|left| !(left.repair && left.path == saved.path));
            }
            let result = match in_place {
                Ok(true) => {
                    in_place_paths.push(saved);
                    Ok(())
                }
                Err(InPlaceError { error, untouched, replaced }) => {
                    match (saved.file, untouched || replaced || last) {
                        // The opened file holds part of this restore's write, and its bytes are in
                        // the copy: the rollback after it may write it in place again.
                        (Some(file), false) if written.contains_key(&file) => {
                            left.push(Left { path: saved.path.clone(), repair: true, replaced, damaged: true });
                        }
                        // A file found at the path is never replaced, and one the rollback could not
                        // put back keeps the copy, which recover keeps and names.
                        _ => left.push(Left { path: saved.path.clone(), repair: false, replaced, damaged: !untouched }),
                    }
                    Err(error)
                }
                Ok(false) => replace(saved),
            };
            if let Err(error) = result {
                out_of_sync |= error.kind == ErrorKind::OutOfSync;
                failed_paths.push(saved.path.clone());
                errors.push(format!("{}: {error}", saved.path.display()));
            }
        }
        // Another program may have written a file restored in place, through any of its links, while
        // later paths were restored: replace it as main does, which leaves those bytes to the links.
        for saved in in_place_paths {
            let (Some(backup), Some(file)) = (&saved.backup, saved.file) else { continue };
            if file_identity(&saved.path) != Some(file) || fs::read(&saved.path).ok() == fs::read(backup).ok() {
                continue;
            }
            written.remove(&file);
            if let Err(error) = replace(saved) {
                failed_paths.push(saved.path.clone());
                errors.push(format!("{}: {error}", saved.path.display()));
            }
        }
        for (id, before, file) in &record.documents {
            if self.slot(*id).is_err() {
                continue;
            }
            let result = self.with_doc(*id, |state| {
                self.replace_locked_from(*id, state, &before.doc.text(), None, super::EditOrigin::Ide)?;
                state.encoding = before.encoding.clone();
                state.encoding_chosen = before.encoding_chosen;
                state.has_bom = before.has_bom;
                state.doc.set_line_ending(before.doc.line_ending());
                let (mtime, len) =
                    fs::metadata(&state.path).map(|m| (ide_vfs::mtime_ms(&m), m.len())).unwrap_or_default();
                let disk_failed =
                    text_path(&state.path).is_ok_and(|path| failed_paths.iter().any(|failed| path.starts_with(failed)));
                // A restore that a rollback follows leaves the buffers of files it left alone to it.
                // The file the path named when backed up is matched too: another file at it now may be
                // a symlink, and the path may reach its folder through a link (/var on macOS).
                let replaced = last
                    && left.iter().any(|Left { path: left, replaced, .. }| {
                        *replaced
                            && (file.as_ref().is_some_and(|file| file.starts_with(left))
                                || state.path.starts_with(left)
                                || ide_core::canonicalize(&state.path).is_ok_and(|path| path.starts_with(left)))
                    });
                let dirty = disk_failed || ((before.dirty || replaced) && differs_from_disk(state)?);
                let disk_conflict = state.disk_conflict;
                state.synced(mtime, len);
                if dirty {
                    // The restored buffer differs from the file: no text of it is known to be clean,
                    // and a warned external change must still stop autosave.
                    state.clean_text = None;
                    state.disk_conflict = disk_conflict;
                }
                self.set_dirty(*id, state, dirty);
                if dirty && replaced {
                    // Another file may be at the path now: autosave must not write the buffer over it.
                    self.disk_conflict(*id, state, fs::metadata(&state.path).ok().as_ref());
                }
                Ok(())
            });
            if let Err(error) = result {
                errors.push(error.to_string());
            }
        }
        // A file may have been opened after the refactoring; its clean buffer must follow undo too.
        let paths: Vec<PathBuf> = self
            .open_documents()
            .into_iter()
            .filter(|id| !record.documents.iter().any(|(saved, _, _)| saved == id))
            .filter_map(|id| self.with_doc(id, |state| Ok(state.path.clone())).ok())
            .filter(|path| {
                text_path(path).is_ok_and(|path| record.paths.iter().any(|saved| path.starts_with(&saved.path)))
            })
            .collect();
        if let Err(error) = self.reload_resource_buffers(&paths) {
            errors.push(error.to_string());
        }
        match errors.is_empty() {
            true => Ok(()),
            false if out_of_sync => Err(IdeError::new(ErrorKind::OutOfSync, errors.join("; "))),
            false => Err(IdeError::internal(errors.join("; "))),
        }
    }

    fn reload_resource_buffers(&self, paths: &[PathBuf]) -> IdeResult<()> {
        for path in paths {
            let Some(id) = self.by_path(path) else { continue };
            if !path.is_file() {
                continue;
            }
            self.with_doc(id, |state| {
                if state.dirty {
                    return Err(stale(path));
                }
                let defaults = self.file_defaults();
                let native_to_ascii = defaults.native_to_ascii_for(path);
                let loaded = if state.encoding_chosen {
                    Self::load_as(path, &state.encoding, native_to_ascii)?
                } else {
                    Self::load_with_defaults(path, &defaults, state.editorconfig.as_ref())?.0
                };
                state.native_to_ascii = native_to_ascii;
                self.replace_locked_from(id, state, &loaded.text, None, super::EditOrigin::Ide)?;
                state.encoding = loaded.encoding;
                state.has_bom = loaded.has_bom;
                state.synced(loaded.mtime_ms, loaded.source_bytes);
                Ok(())
            })?;
        }
        Ok(())
    }

    fn recover(&self, mut record: Record, error: IdeError, mut left: Vec<Left>) -> IdeError {
        let mut written = std::mem::take(&mut record.written);
        let rollback = self.restore(&record, record.directory.path(), &mut left, true, &mut written);
        // Of a rollback that failed it is not known which files it put back.
        let left_alone = |path: &PathBuf| rollback.is_err() || left.iter().any(|left| left.path == *path);
        self.notify_restored(&record, |path| !left_alone(path));
        if rollback.is_ok() && !left.iter().any(|left| left.damaged) {
            return error;
        }
        let directory = record.directory.keep();
        let rollback = rollback.err().map(|rollback| format!("; rollback failed: {rollback}")).unwrap_or_default();
        IdeError::new(error.kind, format!("{error}{rollback}. Recovery files: {}", directory.display()))
    }

    /// Explicitly release disposable snapshots before an exit that bypasses Drop.
    /// Failed-rollback recovery directories are detached and remain untouched.
    pub fn clear_workspace_edit_history(&self) {
        let _operation = self.operations.lock();
        self.workspace_edits.lock().records.clear();
    }

    /// Holds the workspace `operations` lock until `release` delivers a message.
    /// For `ide-host` integration tests only.
    #[doc(hidden)]
    pub fn test_hold_operations_until(
        &self,
        ready: &std::sync::mpsc::Sender<()>,
        release: std::sync::mpsc::Receiver<()>,
    ) {
        let _operation = self.operations.lock();
        let _ = ready.send(());
        let _ = release.recv();
    }

    /// Refuse to overwrite work made after the refactoring; keep the undo record on failure.
    pub fn undo_workspace_edit(&self, id: u32) -> IdeResult<()> {
        self.workspace_edit_history(id, false)
    }

    pub fn redo_workspace_edit(&self, id: u32) -> IdeResult<()> {
        self.workspace_edit_history(id, true)
    }

    fn workspace_edit_history(&self, id: u32, redo: bool) -> IdeResult<()> {
        let _operation = self.operations.lock();
        let mut history = self.workspace_edits.lock();
        history.prune(SystemTime::now(), MAX_HISTORY_BYTES, MAX_HISTORY_AGE);
        let index = history
            .records
            .iter()
            .position(|(key, _)| *key == id)
            .ok_or_else(|| IdeError::not_found("the refactoring can no longer be undone"))?;
        let record = &history.records[index].1;
        if record.undone != redo {
            return Err(IdeError::invalid("the refactoring is already in the requested history state"));
        }
        let roots = record.paths.iter().map(|p| p.path.clone()).collect::<Vec<_>>();
        self.validate_external_writes(record, &roots)?;
        self.validate_preconditions(&record.after)?;
        let mut current = self.backup(&roots)?;
        fs::write(current.directory.path().join("recovery"), b"history restore in progress")?;
        let _active = ActiveEdit::new(&self.workspace_edit_active);
        let mut left = Vec::new();
        // What this restore writes in place is what the snapshot taken before it may put back.
        current.written = record.written.clone();
        let restored = self.restore(record, current.directory.path(), &mut left, false, &mut current.written);
        if let Err(error) = restored {
            return Err(self.recover(current, error, left));
        }
        self.invalidate_closed_file_text(&roots);
        current.after = match self.fingerprints(&roots) {
            Ok(after) => after,
            Err(error) => return Err(self.recover(current, error, Vec::new())),
        };
        current.writes = match self.external_writes(&roots) {
            Ok(writes) => writes.into_iter().map(|(id, writes, _)| (id, writes)).collect(),
            Err(error) => return Err(self.recover(current, error, Vec::new())),
        };
        current.undone = !redo;
        current.created = record.created;
        current.moves.clone_from(&record.moves);
        let moves = if redo { record.moves.clone() } else { reversed(&record.moves) };
        if let Err(error) = fs::remove_file(current.directory.path().join("recovery")) {
            return Err(self.recover(current, error.into(), Vec::new()));
        }
        self.notify_moved(&moves);
        // Before the copies go with the record.
        self.notify_restored(record, |_| true);
        history.records[index].1 = current;
        history.prune(SystemTime::now(), MAX_HISTORY_BYTES, MAX_HISTORY_AGE);
        Ok(())
    }

    /// Whether a workspace edit or a file move is under way: until its observers have heard, a
    /// file that is gone may only have moved.
    pub fn moving_files(&self) -> bool {
        self.workspace_edit_active.load(Ordering::Relaxed) || self.file_move_active.load(Ordering::Relaxed)
    }

    /// Runs a file move with [`Self::moving_files`] set. `run` tells the observers itself.
    pub fn while_moving<T>(&self, run: impl FnOnce() -> T) -> T {
        let _active = ActiveEdit::new(&self.file_move_active);
        run()
    }

    fn notify_restored(&self, record: &Record, put_back: impl Fn(&PathBuf) -> bool) {
        let files: Vec<_> = record
            .paths
            .iter()
            .filter(|saved| put_back(&saved.path))
            .filter_map(|saved| Some((saved.path.clone(), saved.backup.clone()?)))
            .collect();
        for observer in self.observers() {
            observer.restored(&files);
        }
    }

    pub(crate) fn notify_moved(&self, moves: &[FileMove]) {
        for observer in self.observers() {
            for movement in moves {
                observer.moved(&movement.from, &movement.to);
            }
        }
    }
}

fn check_link_parents(path: &Path) -> IdeResult<()> {
    for parent in path.ancestors().skip(1) {
        match fs::symlink_metadata(parent) {
            Ok(meta) if meta.file_type().is_symlink() => {
                return Err(IdeError::invalid(format!("workspace edit traverses symbolic link {}", parent.display())));
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
    }
    Ok(())
}

type FileIdentity = (u64, u64);

/// The hash of the bytes an operation last wrote into each file it saved, so restoring it later
/// writes in place only a file nobody else wrote since.
type Written = HashMap<FileIdentity, blake3::Hash>;

/// The device and inode of the regular file at `path`. `None` on platforms without a stable
/// file id (Windows), where restoring replaces the file as before.
fn file_identity(path: &Path) -> Option<FileIdentity> {
    identity_of(&fs::symlink_metadata(path).ok().filter(fs::Metadata::is_file)?)
}

/// [`file_identity`] of a file that has other hard links.
fn linked_file(path: &Path) -> Option<FileIdentity> {
    let meta = fs::symlink_metadata(path).ok().filter(fs::Metadata::is_file)?;
    if links(&meta) > 1 { identity_of(&meta) } else { None }
}

fn identity_of(meta: &fs::Metadata) -> Option<FileIdentity> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Some((meta.dev(), meta.ino()))
    }
    #[cfg(not(unix))]
    {
        let _ = meta;
        None
    }
}

fn links(meta: &fs::Metadata) -> u64 {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        meta.nlink()
    }
    #[cfg(not(unix))]
    {
        let _ = meta;
        1
    }
}

/// A path a restore left alone, so the rollback after it does too.
struct Left {
    path: PathBuf,
    /// The rollback may write it in place again; it stays damaged unless that succeeds.
    repair: bool,
    /// Another file was found at the path.
    replaced: bool,
    /// The opened file could not be put back; its bytes are in the snapshot folder.
    damaged: bool,
}

struct InPlaceError {
    error: IdeError,
    /// The file is as it was: nothing was written, or what was written was put back.
    untouched: bool,
    /// Another file was found at the path.
    replaced: bool,
}

impl<E: Into<IdeError>> From<E> for InPlaceError {
    fn from(error: E) -> Self {
        Self { error: error.into(), untouched: true, replaced: false }
    }
}

/// The file at `path`, read through a handle that is `file`, holds the bytes of `backup`.
fn holds(path: &Path, file: FileIdentity, backup: &Path) -> bool {
    let Ok(mut handle) = fs::File::open(path) else { return false };
    let mut bytes = Vec::new();
    handle.metadata().is_ok_and(|meta| identity_of(&meta) == Some(file))
        && handle.read_to_end(&mut bytes).is_ok()
        && fs::read(backup).is_ok_and(|backup| backup == bytes)
        && file_identity(path) == Some(file)
}

#[cfg(test)]
type InPlaceHook = Box<dyn FnMut(&str, &Path) -> std::io::Result<()>>;

#[cfg(test)]
thread_local! {
    static IN_PLACE_HOOK: std::cell::RefCell<Option<InPlaceHook>> =
        const { std::cell::RefCell::new(None) };
}

fn in_place_hook(stage: &str, scratch: &Path) -> std::io::Result<()> {
    #[cfg(test)]
    return IN_PLACE_HOOK.with(|hook| hook.borrow_mut().as_mut().map_or(Ok(()), |hook| hook(stage, scratch)));
    #[cfg(not(test))]
    {
        let _ = (stage, scratch);
        Ok(())
    }
}

/// Writes `backup` into `file`, the hard-linked file at `path`, so its other links follow.
/// `false` when the opened file has no other link left, for the caller to replace it. The bytes
/// it held are read through the same handle and kept on disk in `scratch`, named after the path's
/// `index` in `paths.json`, before the truncate:
/// a failed write is put back from them, and after a crash they stay there. Another file found
/// at the path is refused and left as it is. Not `ide_vfs::save_file`: the write must use the
/// handle whose identity was checked and the copy belongs in the crash-safe snapshot folder.
fn restore_in_place(
    path: &Path,
    file: FileIdentity,
    backup: &Path,
    scratch: &Path,
    index: usize,
    written: &mut Written,
) -> Result<bool, InPlaceError> {
    use std::io::{Seek, Write};

    let expected = written.remove(&file);

    let replaced = || InPlaceError {
        error: IdeError::new(
            ErrorKind::OutOfSync,
            format!("{} was replaced while it was being restored; it was left as it is", path.display()),
        ),
        untouched: true,
        replaced: true,
    };
    let before = fs::read(backup)?;
    // Nothing to write: a file that can't be opened for writing is not a failure here.
    if file_identity(path) == Some(file) && fs::read(path).is_ok_and(|now| now == before) {
        written.insert(file, blake3::hash(&before));
        return Ok(true);
    }
    // Only a file that still holds what the operation wrote is written in place.
    let Some(expected) = expected else { return Ok(false) };
    in_place_hook("open", scratch)?;
    // Once restoring a shared file, falling back to replacement on error would split its links.
    let mut handle = fs::OpenOptions::new().read(true).write(true).open(path)?;
    in_place_hook("opened", scratch)?;
    let meta = handle.metadata()?;
    // The path is checked too: a file moved onto it after the open leaves the opened one with
    // fewer links, and must not be replaced as if that one had a single link.
    if identity_of(&meta) != Some(file) || file_identity(path) != Some(file) {
        return Err(replaced());
    }
    if links(&meta) < 2 {
        return Ok(false);
    }
    in_place_hook("checked", scratch)?;
    let mut now = Vec::new();
    handle.read_to_end(&mut now)?;
    if now == before {
        written.insert(file, blake3::hash(&before));
        return Ok(true);
    }
    // Another program wrote the file, through any of its links: main's delete-and-copy leaves
    // those bytes to the other links, so this does too.
    if blake3::hash(&now) != expected {
        return Ok(false);
    }
    let copy = {
        let mut copy = tempfile::Builder::new().prefix(&format!("in-place-{index}-")).tempfile_in(scratch)?;
        copy.write_all(&now)?;
        ide_vfs::sync(copy.as_file(), copy.path())?;
        copy.keep().map_err(|error| error.error)?.1
    };
    // Persists the manifest that maps the copy to its path, the copy's name, the folder's recovery
    // marker and the folder's own name. A temp dir we may not open (mode 0300) only loses the
    // last one's durability.
    let kept = ide_vfs::sync_file(&scratch.join("paths.json"))
        .and_then(|()| ide_vfs::sync_file(scratch))
        .and_then(|()| match scratch.parent().map_or(Ok(()), ide_vfs::sync_file) {
            Err(error) if error.kind == ErrorKind::PermissionDenied => Ok(()),
            synced => synced,
        })
        .map_err(InPlaceError::from)
        .and_then(|()| Ok(in_place_hook("copied", scratch)?))
        .and_then(|()| if file_identity(path) == Some(file) { Ok(()) } else { Err(replaced()) });
    if let Err(error) = kept {
        let _ = fs::remove_file(&copy);
        return Err(error);
    }
    // Read again after the copy was synced: a write in that time is left to the other links too.
    // shortcut: a write between this read and the truncate is lost, as in ide_vfs::save_file.
    let mut again = Vec::new();
    let unchanged = handle.seek(std::io::SeekFrom::Start(0)).and_then(|_| handle.read_to_end(&mut again));
    if unchanged.is_err() || again != now {
        let _ = fs::remove_file(&copy);
        return unchanged.map(|_| false).map_err(InPlaceError::from);
    }
    let mut put = |bytes: &[u8]| -> std::io::Result<()> {
        handle.set_len(0)?;
        in_place_hook("truncated", scratch)?;
        handle.seek(std::io::SeekFrom::Start(0))?;
        handle.write_all(bytes)?;
        ide_vfs::sync(&handle, path)
    };
    // Another file moved onto the path during the write is reported like one found before it, and
    // the opened file gets its bytes back: Undo must not record that other file as restored.
    let result = put(&before).map_err(InPlaceError::from).and_then(|()| {
        in_place_hook("written", scratch)?;
        if file_identity(path) == Some(file) { Ok(()) } else { Err(replaced()) }
    });
    if let Err(error) = result {
        // When putting the bytes back fails too, the copy stays; a failed rollback keeps the
        // folder and names it.
        if put(&now).is_err() {
            // The rollback may write it in place again only while it holds nothing but part of
            // what was written here: a write through another link since is left to recover.
            let mut held = Vec::new();
            let read = handle.seek(std::io::SeekFrom::Start(0)).and_then(|_| handle.read_to_end(&mut held));
            if read.is_ok() && (before.starts_with(&held) || now.starts_with(&held)) {
                written.insert(file, blake3::hash(&held));
            }
            return Err(InPlaceError { untouched: false, ..error });
        }
        let _ = fs::remove_file(&copy);
        return Err(error);
    }
    let _ = fs::remove_file(&copy);
    written.insert(file, blake3::hash(&before));
    Ok(true)
}

/// Snapshot links themselves, including dangling links, instead of their targets.
fn copy_snapshot(from: &Path, to: &Path) -> IdeResult<()> {
    let metadata = fs::symlink_metadata(from)?;
    if let Some(parent) = to.parent() {
        fs::create_dir_all(parent)?;
    }
    if metadata.file_type().is_symlink() {
        let target = fs::read_link(from)?;
        #[cfg(unix)]
        std::os::unix::fs::symlink(target, to)?;
        #[cfg(windows)]
        {
            use std::os::windows::fs::FileTypeExt;
            if metadata.file_type().is_symlink_dir() {
                std::os::windows::fs::symlink_dir(target, to)?;
            } else {
                std::os::windows::fs::symlink_file(target, to)?;
            }
        }
    } else if metadata.is_dir() {
        fs::create_dir(to)?;
        for entry in fs::read_dir(from)? {
            let entry = entry?;
            copy_snapshot(&entry.path(), &to.join(entry.file_name()))?;
        }
        fs::set_permissions(to, metadata.permissions())?;
    } else if metadata.is_file() {
        fs::copy(from, to)?;
    } else {
        return Err(IdeError::invalid("cannot snapshot a special file"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_core::{ChangeSet, Pos, Range, TextChange, TextEdit};

    #[test]
    fn snapshot_size_age_and_exit_cleanup_release_files() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("file.txt");
        fs::write(&path, "old").unwrap();
        let docs = Documents::new(Arc::new(NullSink), Box::new(|_, _| ide_core::LanguageId::plain_text()));
        let mut first = docs.backup(std::slice::from_ref(&path)).unwrap();
        let old_dir = first.directory.path().to_owned();
        let second = docs.backup(std::slice::from_ref(&path)).unwrap();
        let new_dir = second.directory.path().to_owned();
        let max_bytes = second.bytes;
        first.created = SystemTime::now() - MAX_HISTORY_AGE;
        let mut history = docs.workspace_edits.lock();
        history.records.push_back((1, first));
        history.records.push_back((2, second));
        history.prune(SystemTime::now(), MAX_HISTORY_BYTES, MAX_HISTORY_AGE);
        assert!(!old_dir.exists(), "expired snapshots are deleted, not just unindexed");
        assert!(new_dir.exists());
        let third = docs.backup(std::slice::from_ref(&path)).unwrap();
        let last_dir = third.directory.path().to_owned();
        history.records.push_back((3, third));
        history.prune(SystemTime::now(), max_bytes, MAX_HISTORY_AGE);
        assert!(!new_dir.exists(), "the byte budget evicts the oldest record");
        assert!(last_dir.exists());
        drop(history);
        docs.clear_workspace_edit_history();
        assert!(!last_dir.exists(), "normal exit explicitly releases snapshots");
    }

    #[test]
    fn oversized_snapshot_is_refused_before_mutating_any_file() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("huge.bin");
        fs::File::create(&path).unwrap().set_len(MAX_HISTORY_BYTES + 1).unwrap();
        let docs = Documents::new(Arc::new(NullSink), Box::new(|_, _| ide_core::LanguageId::plain_text()));
        let error = docs
            .apply_workspace_edit(&WorkspaceEdit {
                files: vec![FileEdit::Delete { path: path.clone().into(), recursive: false }],
                ..Default::default()
            })
            .unwrap_err();
        assert!(error.message.contains("256 MiB"));
        assert_eq!(fs::metadata(path).unwrap().len(), MAX_HISTORY_BYTES + 1);
    }

    #[test]
    fn snapshot_crash_child() {
        let Some(root) = std::env::var_os("OPENIDEA_SNAPSHOT_CRASH_FIXTURE") else { return };
        let root = PathBuf::from(root);
        for (name, recovery) in [("undo", false), ("recovery", true)] {
            let directory = tempfile::Builder::new().prefix(SNAPSHOT_PREFIX).tempdir_in(&root).unwrap();
            let owner = fs::OpenOptions::new()
                .create_new(true)
                .read(true)
                .write(true)
                .open(directory.path().join("owner.lock"))
                .unwrap();
            owner.lock().unwrap();
            fs::write(directory.path().join("paths.json"), b"[]").unwrap();
            if recovery {
                fs::write(directory.path().join("recovery"), b"rollback required").unwrap();
            }
            fs::write(root.join(name), directory.path().to_string_lossy().as_bytes()).unwrap();
            // Simulate process death: neither TempDir nor the owner lock is dropped.
            std::mem::forget(owner);
            std::mem::forget(directory);
        }
        std::process::exit(0);
    }

    #[test]
    fn startup_cleanup_after_crash_keeps_live_and_recovery_snapshots() {
        let root = tempfile::tempdir().unwrap();
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "documents::workspace_edit::tests::snapshot_crash_child"])
            .env("OPENIDEA_SNAPSHOT_CRASH_FIXTURE", root.path())
            .status()
            .unwrap();
        assert!(status.success());
        let undo = PathBuf::from(fs::read_to_string(root.path().join("undo")).unwrap());
        let recovery = PathBuf::from(fs::read_to_string(root.path().join("recovery")).unwrap());
        assert!(undo.exists());
        let live = tempfile::Builder::new().prefix(SNAPSHOT_PREFIX).tempdir_in(root.path()).unwrap();
        let owner = fs::OpenOptions::new()
            .create_new(true)
            .read(true)
            .write(true)
            .open(live.path().join("owner.lock"))
            .unwrap();
        owner.lock().unwrap();
        let unknown = root.path().join(format!("{SNAPSHOT_PREFIX}legacy-recovery"));
        fs::create_dir(&unknown).unwrap();
        cleanup_abandoned(root.path());
        assert!(!undo.exists());
        assert!(recovery.exists(), "crash recovery files are never expired or size-evicted");
        assert!(live.path().exists(), "another live app's owner lock protects its snapshots");
        assert!(unknown.exists(), "legacy recovery files have no safe deletion marker");
        drop(owner);
        cleanup_abandoned(root.path());
        assert!(!live.path().exists());
    }

    #[test]
    fn java_mid_apply_failure_rolls_back_declaration_and_closed_usage() {
        let tmp = tempfile::tempdir().unwrap();
        let declaration = tmp.path().join("Main.java");
        let usage = tmp.path().join("Use.java");
        fs::write(&declaration, "class Original {}\n").unwrap();
        fs::write(&usage, "class Use { Original value; }\n").unwrap();
        let events = Arc::new(Mutex::new(Vec::new()));
        let sink = events.clone();
        let docs =
            Documents::new(Arc::new(move |e| sink.lock().push(e)), Box::new(|_, _| ide_core::LanguageId::new("java")));
        let info = docs.open(&declaration).unwrap();
        let edit = WorkspaceEdit {
            files: vec![(declaration.clone(), 6, Some(info.version as i32)), (usage.clone(), 12, None)]
                .into_iter()
                .map(|(path, col, version)| FileEdit::Edit {
                    path: path.into(),
                    version,
                    edits: vec![TextEdit {
                        range: Range::new(Pos::new(0, col), Pos::new(0, col + 8)),
                        new_text: "Renamed".into(),
                    }],
                })
                .collect(),
            ..Default::default()
        };
        let error = docs
            .apply_workspace_edit_inner(&edit, true, &mut |index| {
                if index == 1 { Err(IdeError::internal("injected Java usage write failure")) } else { Ok(()) }
            })
            .unwrap_err();
        assert!(error.message.contains("injected Java"));
        assert_eq!(fs::read_to_string(&declaration).unwrap(), "class Original {}\n");
        assert_eq!(fs::read_to_string(&usage).unwrap(), "class Use { Original value; }\n");
        assert_eq!(docs.snapshot(info.id).unwrap().text, "class Original {}\n");
        assert!(!docs.snapshot(info.id).unwrap().dirty);
        assert!(
            events
                .lock()
                .iter()
                .filter_map(|e| match e {
                    IdeEvent::DocPatched { workspace_edit, .. } => Some(workspace_edit),
                    _ => None,
                })
                .all(|grouped| *grouped)
        );
    }

    #[test]
    fn failed_second_write_rolls_back_disk_and_dirty_buffers() {
        let tmp = tempfile::tempdir().unwrap();
        let a = tmp.path().join("a.txt");
        let b = tmp.path().join("b.txt");
        fs::write(&a, "old\r\n").unwrap();
        fs::write(&b, "two\n").unwrap();
        let docs = Documents::new(Arc::new(NullSink), Box::new(|_, _| ide_core::LanguageId::plain_text()));
        let info = docs.open(&a).unwrap();
        docs.edit(info.id, 0, ChangeSet { changes: vec![TextChange { from: 0, to: 3, insert: "own".into() }] })
            .unwrap();
        let edit = WorkspaceEdit {
            files: [&a, &b]
                .into_iter()
                .map(|path| FileEdit::Edit {
                    path: path.clone().into(),
                    version: None,
                    edits: vec![TextEdit { range: Range::new(Pos::new(0, 0), Pos::new(0, 3)), new_text: "new".into() }],
                })
                .collect(),
            ..Default::default()
        };
        let error = docs
            .apply_workspace_edit_inner(&edit, true, &mut |index| {
                if index == 1 { Err(IdeError::new(ErrorKind::Io, "injected write failure")) } else { Ok(()) }
            })
            .unwrap_err();
        assert!(error.message.contains("injected"));
        assert_eq!(fs::read(&a).unwrap(), b"old\r\n");
        assert_eq!(fs::read(&b).unwrap(), b"two\n");
        let after = docs.snapshot(info.id).unwrap();
        assert_eq!(after.text, "own\n");
        assert!(after.dirty);
        assert!(after.version > info.version);
        assert!(docs.workspace_edits.lock().records.is_empty());
    }

    #[test]
    fn failed_commit_restores_encoded_files_and_resource_operations() {
        let tmp = tempfile::tempdir().unwrap();
        let first = tmp.path().join("first.txt");
        let created = tmp.path().join("new/deep/file.txt");
        let source = tmp.path().join("source.bin");
        let renamed = tmp.path().join("renamed.bin");
        let deleted = tmp.path().join("deleted.bin");
        ide_vfs::save_text(&first, "old\r\n", "utf-16le", true).unwrap();
        let bytes = fs::read(&first).unwrap();
        fs::write(&source, [0, 255, 128]).unwrap();
        fs::write(&deleted, [255, 1, 128]).unwrap();
        let docs = Documents::new(Arc::new(NullSink), Box::new(|_, _| ide_core::LanguageId::plain_text()));
        let info = docs.open(&first).unwrap();
        let edit = WorkspaceEdit {
            files: vec![
                FileEdit::Edit {
                    path: first.clone().into(),
                    version: Some(info.version as i32),
                    edits: vec![TextEdit { range: Range::new(Pos::new(0, 0), Pos::new(0, 3)), new_text: "new".into() }],
                },
                FileEdit::Create { path: created.clone().into(), overwrite: false },
                FileEdit::Rename { from: source.clone().into(), to: renamed.clone().into() },
                FileEdit::Delete { path: deleted.clone().into(), recursive: false },
                FileEdit::Create { path: tmp.path().join("last").into(), overwrite: false },
            ],
            ..Default::default()
        };
        let error = docs
            .apply_workspace_edit_inner(&edit, true, &mut |index| {
                if index == 4 { Err(IdeError::new(ErrorKind::Io, "injected commit failure")) } else { Ok(()) }
            })
            .unwrap_err();
        assert_eq!(error.message, "injected commit failure");
        assert_eq!(fs::read(&first).unwrap(), bytes);
        assert_eq!(fs::read(&source).unwrap(), [0, 255, 128]);
        assert_eq!(fs::read(&deleted).unwrap(), [255, 1, 128]);
        assert!(!renamed.exists());
        assert!(!tmp.path().join("new").exists());
        let after = docs.snapshot(info.id).unwrap();
        assert_eq!(after.text, "old\n");
        assert_eq!(after.encoding, info.encoding);
        assert_eq!(after.line_ending, info.line_ending);
        assert!(!after.dirty);
    }

    #[test]
    fn failed_rollback_keeps_recovery_files_and_marks_the_restored_buffer_dirty() {
        let tmp = tempfile::tempdir().unwrap();
        let parent = tmp.path().join("subdir");
        fs::create_dir(&parent).unwrap();
        let first = parent.join("first.txt");
        let second = tmp.path().join("second.txt");
        fs::write(&first, "old\n").unwrap();
        fs::write(&second, "two\n").unwrap();
        let docs = Documents::new(Arc::new(NullSink), Box::new(|_, _| ide_core::LanguageId::plain_text()));
        let info = docs.open(&first).unwrap();
        let edit = WorkspaceEdit {
            files: [&first, &second]
                .into_iter()
                .map(|path| FileEdit::Edit {
                    path: path.clone().into(),
                    version: None,
                    edits: vec![TextEdit { range: Range::new(Pos::new(0, 0), Pos::new(0, 3)), new_text: "new".into() }],
                })
                .collect(),
            ..Default::default()
        };
        let error = docs
            .apply_workspace_edit_inner(&edit, true, &mut |index| {
                if index != 1 {
                    return Ok(());
                }
                fs::remove_file(&first)?;
                fs::remove_dir(&parent)?;
                fs::write(&parent, "blocks restoration")?;
                Err(IdeError::new(ErrorKind::Io, "injected commit failure"))
            })
            .unwrap_err();
        assert!(error.message.contains("rollback failed"));
        let recovery = PathBuf::from(error.message.split("Recovery files: ").last().unwrap());
        let manifest: Vec<(ide_core::IpcPath, Option<ide_core::IpcPath>)> =
            serde_json::from_slice(&fs::read(recovery.join("paths.json")).unwrap()).unwrap();
        let backup = manifest
            .iter()
            .find(|(path, _)| path.file_name().is_some_and(|name| name == "first.txt"))
            .unwrap()
            .1
            .as_ref()
            .unwrap();
        assert_eq!(fs::read(backup).unwrap(), b"old\n");
        let after = docs.snapshot(info.id).unwrap();
        assert_eq!(after.text, "old\n");
        assert!(after.dirty, "a buffer whose disk restoration failed must not look saved");
        fs::remove_dir_all(recovery).unwrap();
    }

    #[test]
    fn undoing_a_case_only_rename_restores_the_original_case() {
        for (old, new) in [("Old", "old"), ("old", "Old")] {
            let tmp = tempfile::tempdir().unwrap();
            let from = tmp.path().join(format!("{old}.java"));
            let to = tmp.path().join(format!("{new}.java"));
            fs::write(&from, format!("class {old} {{}}\n")).unwrap();
            if fs::symlink_metadata(&to).is_err() {
                return; // Case-sensitive file system: the two names are different files.
            }
            let names = || -> Vec<String> {
                fs::read_dir(tmp.path())
                    .unwrap()
                    .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
                    .collect()
            };
            let docs = Documents::new(Arc::new(NullSink), Box::new(|_, _| ide_core::LanguageId::plain_text()));
            docs.apply_workspace_edit(&WorkspaceEdit {
                files: vec![
                    FileEdit::Rename { from: from.clone().into(), to: to.clone().into() },
                    // Language servers rename the type in the moved file too.
                    FileEdit::Edit {
                        path: to.clone().into(),
                        version: None,
                        edits: vec![TextEdit {
                            range: Range::new(Pos::new(0, 6), Pos::new(0, 9)),
                            new_text: new.into(),
                        }],
                    },
                ],
                ..Default::default()
            })
            .unwrap();
            let id = docs.workspace_edits.lock().next;
            for (step, name) in [(None, new), (Some(false), old), (Some(true), new), (Some(false), old)] {
                match step {
                    Some(false) => docs.undo_workspace_edit(id).unwrap(),
                    Some(true) => docs.redo_workspace_edit(id).unwrap(),
                    None => {}
                }
                assert_eq!(names(), [format!("{name}.java")], "{old} -> {new}, step {step:?}");
                assert_eq!(
                    fs::read_to_string(tmp.path().join(format!("{name}.java"))).unwrap(),
                    format!("class {name} {{}}\n")
                );
            }
        }
    }

    /// A hard-linked file edited to "new", whose undo writes it in place.
    #[cfg(unix)]
    fn linked_edit(open_first: bool) -> (tempfile::TempDir, Documents, u32, PathBuf, PathBuf, DocId) {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("a.txt");
        let link = tmp.path().join("b.txt");
        fs::write(&file, "old\n").unwrap();
        fs::hard_link(&file, &link).unwrap();
        let docs = Documents::new(Arc::new(NullSink), Box::new(|_, _| ide_core::LanguageId::plain_text()));
        let opened = open_first.then(|| docs.open(&file).unwrap().id);
        docs.apply_workspace_edit(&WorkspaceEdit {
            files: vec![FileEdit::Edit {
                path: file.clone().into(),
                version: None,
                edits: vec![TextEdit { range: Range::new(Pos::new(0, 0), Pos::new(0, 3)), new_text: "new".into() }],
            }],
            ..Default::default()
        })
        .unwrap();
        let id = docs.workspace_edits.lock().next;
        let doc = opened.unwrap_or_else(|| docs.open(&file).unwrap().id);
        (tmp, docs, id, file, link, doc)
    }

    #[cfg(unix)]
    fn set_in_place_hook(hook: impl FnMut(&str, &Path) -> std::io::Result<()> + 'static) {
        IN_PLACE_HOOK.with(|slot| *slot.borrow_mut() = Some(Box::new(hook)));
    }

    /// Another file moved onto the path once undo has checked it, before or right after it opens
    /// the path, before it truncates the file or once it has written it: undo reports it and
    /// leaves that file, rollback included, and the buffer is not autosaved over it.
    #[cfg(unix)]
    #[test]
    fn undo_leaves_a_file_that_replaced_the_path_during_it() {
        for stage in ["open", "opened", "copied", "written"] {
            let (tmp, docs, id, file, link, doc) = linked_edit(false);
            let other = tmp.path().join("other.txt");
            fs::write(&other, "other\n").unwrap();
            let moved = (other.clone(), file.clone());
            set_in_place_hook(move |at, _| {
                if at == stage {
                    fs::rename(&moved.0, &moved.1)?;
                }
                Ok(())
            });
            let error = docs.undo_workspace_edit(id).unwrap_err();
            set_in_place_hook(|_, _| Ok(()));
            assert!(error.message.contains("was replaced while it was being restored"), "{stage}: {}", error.message);
            assert_eq!(error.kind, ErrorKind::OutOfSync, "{stage}");
            assert!(!error.message.contains("rollback failed"), "{stage}: {}", error.message);
            assert_eq!(fs::read_to_string(&file).unwrap(), "other\n", "{stage}");
            assert_eq!(fs::read_to_string(&link).unwrap(), "new\n", "{stage}");
            let buffer = docs.snapshot(doc).unwrap();
            assert_eq!(buffer.text, "new\n", "{stage}");
            assert!(buffer.dirty, "{stage}: the buffer differs from the file left at the path");
            assert!(docs.with_doc(doc, |state| Ok(state.disk_conflict)).unwrap(), "{stage}: autosave stops");
        }
    }

    /// A hard-linked file whose write fails is reported and put back.
    #[cfg(unix)]
    #[test]
    fn a_failed_in_place_undo_puts_the_file_back() {
        for (stage, open_first) in [("open", false), ("truncated", false), ("open", true), ("truncated", true)] {
            let (_tmp, docs, id, file, link, doc) = linked_edit(open_first);
            let (shared, mut calls) = (link.clone(), 0);
            set_in_place_hook(move |at, scratch| {
                calls += usize::from(at == stage);
                if at != stage || calls > 1 {
                    return Ok(());
                }
                if at == "open" {
                    return Err(std::io::Error::other("injected write failure"));
                }
                assert!(fs::read(&shared).unwrap().is_empty(), "the shared file is truncated");
                assert!(scratch.join("recovery").exists());
                let copies: Vec<_> = fs::read_dir(scratch)?
                    .flatten()
                    .filter(|entry| entry.file_name().to_string_lossy().starts_with("in-place-"))
                    .map(|entry| fs::read(entry.path()).unwrap())
                    .collect();
                assert_eq!(copies, [b"new\n".to_vec()]);
                Err(std::io::Error::other("injected write failure"))
            });
            let error = docs.undo_workspace_edit(id).unwrap_err();
            set_in_place_hook(|_, _| Ok(()));
            assert!(error.message.contains("injected write failure"), "{}", error.message);
            assert!(!error.message.contains("rollback failed"), "{}", error.message);
            assert_eq!(fs::read_to_string(&file).unwrap(), "new\n");
            assert_eq!(fs::read_to_string(&link).unwrap(), "new\n");
            let buffer = docs.snapshot(doc).unwrap();
            assert_eq!(buffer.text, "new\n", "{stage}");
            assert!(!buffer.dirty, "{stage}: the file was put back");

            docs.undo_workspace_edit(id).unwrap();
            assert_eq!(fs::read_to_string(&file).unwrap(), "old\n");
            assert_eq!(fs::read_to_string(&link).unwrap(), "old\n");
        }
    }

    /// The rollback of a failed refactoring is the last pass: a file it finds replaced is left in
    /// place, and its open buffer stops autosave.
    #[cfg(unix)]
    #[test]
    fn rollback_leaves_a_file_that_replaced_the_path_and_stops_autosave() {
        // The document may also be open through a link to the file: its path then never names it.
        for (replacement, alias) in ["file", "symlink", "none"].into_iter().flat_map(|r| [(r, false), (r, true)]) {
            let tmp = tempfile::tempdir().unwrap();
            let file = tmp.path().join("a.txt");
            let link = tmp.path().join("b.txt");
            let second = tmp.path().join("c.txt");
            let other = tmp.path().join("other.txt");
            fs::write(&file, "old\n").unwrap();
            fs::hard_link(&file, &link).unwrap();
            fs::write(&second, "two\n").unwrap();
            fs::write(&other, "other\n").unwrap();
            let docs = Documents::new(Arc::new(NullSink), Box::new(|_, _| ide_core::LanguageId::plain_text()));
            let opened = if alias { tmp.path().join("alias.txt") } else { file.clone() };
            if alias {
                std::os::unix::fs::symlink(&file, &opened).unwrap();
            }
            let doc = docs.open(&opened).unwrap().id;
            let edit = WorkspaceEdit {
                files: [&file, &second]
                    .into_iter()
                    .map(|path| FileEdit::Edit {
                        path: path.clone().into(),
                        version: None,
                        edits: vec![TextEdit {
                            range: Range::new(Pos::new(0, 0), Pos::new(0, 3)),
                            new_text: "new".into(),
                        }],
                    })
                    .collect(),
                ..Default::default()
            };
            let moved = (other.clone(), file.clone());
            set_in_place_hook(move |at, _| match (at, replacement) {
                ("open", "file") => fs::rename(&moved.0, &moved.1),
                ("open", "symlink") => {
                    fs::remove_file(&moved.1)?;
                    std::os::unix::fs::symlink(&moved.0, &moved.1)
                }
                ("open", _) => Err(std::io::Error::other("injected open failure")),
                _ => Ok(()),
            });
            let error = docs
                .apply_workspace_edit_inner(&edit, true, &mut |index| {
                    if index == 1 { Err(IdeError::new(ErrorKind::Io, "injected commit failure")) } else { Ok(()) }
                })
                .unwrap_err();
            set_in_place_hook(|_, _| Ok(()));
            let replaced = replacement != "none";
            assert_eq!(
                error.message.contains("was replaced while it was being restored"),
                replaced,
                "{}",
                error.message
            );
            let at_path = if replaced { "other\n" } else { "new\n" };
            assert_eq!(fs::read_to_string(&file).unwrap(), at_path, "{replacement} alias={alias}");
            assert_eq!(fs::read_to_string(&link).unwrap(), "new\n", "{replacement} alias={alias}");
            assert!(docs.snapshot(doc).unwrap().dirty, "{replacement} alias={alias}");
            // Only another file at the path stops autosave; a file left as it was gets the buffer.
            let conflict = docs.with_doc(doc, |state| Ok(state.disk_conflict)).unwrap();
            assert_eq!(conflict, replaced, "{replacement} alias={alias}");
            if let Some(recovery) = error.message.split("Recovery files: ").nth(1) {
                fs::remove_dir_all(recovery).unwrap();
            }
        }
    }

    fn replace_old(paths: &[&Path]) -> WorkspaceEdit {
        WorkspaceEdit {
            files: paths
                .iter()
                .map(|path| FileEdit::Edit {
                    path: path.to_path_buf().into(),
                    version: None,
                    edits: vec![TextEdit { range: Range::new(Pos::new(0, 0), Pos::new(0, 3)), new_text: "new".into() }],
                })
                .collect(),
            ..Default::default()
        }
    }

    mod edit_origin {
        use super::*;
        use crate::documents::{DocumentObserver, EditOrigin};

        #[derive(Default)]
        struct Changes(Mutex<Vec<(PathBuf, EditOrigin, String, String)>>);

        impl DocumentObserver for Changes {
            fn observes_text(&self, _: &Path) -> bool {
                true
            }

            fn text_changed(&self, path: &Path, origin: EditOrigin, before: &str, after: &str) {
                self.0.lock().push((path.to_owned(), origin, before.into(), after.into()));
            }
        }

        impl Changes {
            fn expect(&self, path: &Path, expected: &[(EditOrigin, &str, &str)]) {
                let expected: Vec<_> = expected
                    .iter()
                    .map(|&(origin, before, after)| (path.to_owned(), origin, before.to_owned(), after.to_owned()))
                    .collect();
                assert_eq!(std::mem::take(&mut *self.0.lock()), expected);
            }
        }

        fn observe(dir: &Path) -> (Documents, PathBuf, DocId, Arc<Changes>) {
            let path = dir.canonicalize().unwrap().join("a.txt");
            fs::write(&path, "old\n").unwrap();
            let docs = Documents::new(Arc::new(NullSink), Box::new(|_, _| ide_core::LanguageId::plain_text()));
            let info = docs.open(&path).unwrap();
            let changes = Arc::new(Changes::default());
            docs.add_observer(changes.clone());
            (docs, path, info.id, changes)
        }

        fn type_text(docs: &Documents, id: DocId) {
            docs.edit(id, 0, ChangeSet { changes: vec![TextChange { from: 0, to: 3, insert: "own".into() }] }).unwrap();
        }

        #[test]
        fn typing() {
            let tmp = tempfile::tempdir().unwrap();
            let (docs, path, id, changes) = observe(tmp.path());
            type_text(&docs, id);
            changes.expect(&path, &[(EditOrigin::User, "old\n", "own\n")]);
        }

        #[test]
        fn disk_reload() {
            let tmp = tempfile::tempdir().unwrap();
            let (docs, path, _, changes) = observe(tmp.path());
            fs::write(&path, "disk\r\n").unwrap();
            docs.on_disk_changed(std::slice::from_ref(&path));
            changes.expect(&path, &[(EditOrigin::Disk, "old\n", "disk\n")]);
        }

        #[test]
        fn disk_conflict_only_changes_text_on_reload() {
            let tmp = tempfile::tempdir().unwrap();
            let (docs, path, id, changes) = observe(tmp.path());
            type_text(&docs, id);
            fs::write(&path, "disk\n").unwrap();
            docs.on_disk_changed(std::slice::from_ref(&path));
            assert!(docs.with_doc(id, |st| Ok(st.disk_conflict)).unwrap());
            assert_eq!(docs.snapshot(id).unwrap().text, "own\n");
            changes.expect(&path, &[(EditOrigin::User, "old\n", "own\n")]);
            docs.discard_and_reload(id).unwrap();
            changes.expect(&path, &[(EditOrigin::Disk, "own\n", "disk\n")]);
        }

        #[test]
        fn agent_workspace_edit_and_ide_undo() {
            let tmp = tempfile::tempdir().unwrap();
            let (docs, path, _, changes) = observe(tmp.path());
            docs.apply_agent_workspace_edit(&replace_old(&[&path])).unwrap();
            let id = docs.workspace_edits.lock().next;
            docs.undo_workspace_edit(id).unwrap();
            changes.expect(&path, &[(EditOrigin::AgentTool, "old\n", "new\n"), (EditOrigin::Ide, "new\n", "old\n")]);
        }

        #[test]
        fn failed_workspace_edit_rolls_back_as_an_ide_operation() {
            let tmp = tempfile::tempdir().unwrap();
            let (docs, path, _, changes) = observe(tmp.path());
            let other = path.with_file_name("b.txt");
            fs::write(&other, "old\n").unwrap();
            let error = docs
                .apply_workspace_edit_inner(&replace_old(&[&path, &other]), true, &mut |index| {
                    if index == 1 { Err(IdeError::new(ErrorKind::Io, "injected failure")) } else { Ok(()) }
                })
                .unwrap_err();
            assert!(error.message.contains("injected failure"));
            changes.expect(&path, &[(EditOrigin::Ide, "old\n", "new\n"), (EditOrigin::Ide, "new\n", "old\n")]);
        }
    }

    /// An observer hears before undo, redo or a rollback writes, and which text each file got after.
    #[test]
    fn observers_hear_before_and_after_files_are_put_back() {
        type Texts = Vec<(PathBuf, String)>;
        #[derive(Default)]
        struct Heard(Mutex<Vec<(bool, Texts)>>);
        let text = |path: &Path| fs::read_to_string(path).unwrap();
        impl crate::documents::DocumentObserver for Heard {
            fn restoring(&self, roots: &[PathBuf]) {
                let now = roots.iter().map(|p| (p.clone(), fs::read_to_string(p).unwrap())).collect();
                self.0.lock().push((false, now));
            }

            fn restored(&self, files: &[(PathBuf, PathBuf)]) {
                let copies = files.iter().map(|(p, copy)| (p.clone(), fs::read_to_string(copy).unwrap())).collect();
                self.0.lock().push((true, copies));
            }
        }
        let tmp = tempfile::tempdir().unwrap();
        // The spelling the edit records (`normalize_edit` canonicalizes through `ide_core`), which on
        // Windows has no `\\?\` prefix.
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        let (a, b) = (root.join("a.txt"), root.join("b.txt"));
        for path in [&a, &b] {
            fs::write(path, "old\n").unwrap();
        }
        let docs = Documents::new(Arc::new(NullSink), Box::new(|_, _| ide_core::LanguageId::plain_text()));
        let heard = Arc::new(Heard::default());
        docs.add_observer(heard.clone());
        let expect = |before: [&str; 2], after: [&str; 2]| {
            let files = |texts: [&str; 2]| vec![(a.clone(), texts[0].to_owned()), (b.clone(), texts[1].to_owned())];
            assert_eq!(std::mem::take(&mut *heard.0.lock()), [(false, files(before)), (true, files(after))]);
            assert_eq!([text(&a), text(&b)], after);
        };
        let edit = replace_old(&[&a, &b]);
        docs.apply_workspace_edit(&edit).unwrap();
        assert!(heard.0.lock().is_empty());
        let id = docs.workspace_edits.lock().next;
        docs.undo_workspace_edit(id).unwrap();
        expect(["new\n"; 2], ["old\n"; 2]);
        docs.redo_workspace_edit(id).unwrap();
        expect(["old\n"; 2], ["new\n"; 2]);
        docs.undo_workspace_edit(id).unwrap();
        heard.0.lock().clear();
        docs.apply_workspace_edit_inner(&edit, true, &mut |index| {
            if index == 1 { Err(IdeError::new(ErrorKind::Io, "injected failure")) } else { Ok(()) }
        })
        .unwrap_err();
        expect(["new\n", "old\n"], ["old\n"; 2]);
    }

    /// Another program writing the file through another link after undo checked it, before or
    /// after the copy, keeps its bytes there: undo replaces the path as main does.
    #[cfg(unix)]
    #[test]
    fn undo_leaves_a_file_written_through_another_link_during_it_to_that_link() {
        for stage in ["checked", "copied"] {
            let tmp = tempfile::tempdir().unwrap();
            let file = tmp.path().join("a.txt");
            let link = tmp.path().join("b.txt");
            fs::write(&file, "old\n").unwrap();
            fs::hard_link(&file, &link).unwrap();
            let docs = Documents::new(Arc::new(NullSink), Box::new(|_, _| ide_core::LanguageId::plain_text()));
            docs.apply_workspace_edit(&replace_old(&[&file])).unwrap();
            let id = docs.workspace_edits.lock().next;
            let other = link.clone();
            set_in_place_hook(move |at, _| if at == stage { fs::write(&other, "external\n") } else { Ok(()) });
            let undone = docs.undo_workspace_edit(id);
            set_in_place_hook(|_, _| Ok(()));
            undone.unwrap();
            assert_eq!(fs::read_to_string(&file).unwrap(), "old\n", "{stage}");
            assert_eq!(fs::read_to_string(&link).unwrap(), "external\n", "{stage}");
        }
    }

    /// One refactoring edits two names of a file with a third link. Undo puts the first back in
    /// place; another program then writes through the third, and the second is replaced instead
    /// of being written over those bytes. Without that write all three follow.
    #[cfg(unix)]
    #[test]
    fn undo_of_two_names_of_one_file_keeps_a_write_through_a_third() {
        for external in [false, true] {
            let tmp = tempfile::tempdir().unwrap();
            let [a, b, c] = ["a.txt", "b.txt", "c.txt"].map(|name| tmp.path().join(name));
            fs::write(&a, "old\n").unwrap();
            fs::hard_link(&a, &b).unwrap();
            fs::hard_link(&a, &c).unwrap();
            let docs = Documents::new(Arc::new(NullSink), Box::new(|_, _| ide_core::LanguageId::plain_text()));
            docs.apply_workspace_edit(&replace_old(&[&a, &b])).unwrap();
            assert_eq!(fs::read_to_string(&c).unwrap(), "new\n");
            let id = docs.workspace_edits.lock().next;
            let (third, done) = (c.clone(), std::cell::Cell::new(false));
            set_in_place_hook(move |at, _| {
                if external && at == "written" && !done.replace(true) {
                    fs::write(&third, "external\n")?;
                }
                Ok(())
            });
            let undone = docs.undo_workspace_edit(id);
            set_in_place_hook(|_, _| Ok(()));
            undone.unwrap();
            let read = |path: &Path| fs::read_to_string(path).unwrap();
            if external {
                assert_eq!(read(&c), "external\n", "the write through the third link survives");
                assert_eq!(read(&b), "old\n");
                assert_eq!(read(&a), "old\n", "the name restored first is replaced too");
            } else {
                assert_eq!([read(&a), read(&b), read(&c)], ["old\n", "old\n", "old\n"]);
            }
        }
    }

    /// A refactoring that fails before it writes a file does not write that file in place on
    /// rollback: a write another program made through its other link after the snapshot stays.
    #[cfg(unix)]
    #[test]
    fn rollback_does_not_write_a_file_the_refactoring_never_wrote_in_place() {
        let tmp = tempfile::tempdir().unwrap();
        let [first, second, link] = ["a.txt", "b.txt", "c.txt"].map(|name| tmp.path().join(name));
        fs::write(&first, "old\n").unwrap();
        fs::write(&second, "old\n").unwrap();
        fs::hard_link(&second, &link).unwrap();
        let docs = Documents::new(Arc::new(NullSink), Box::new(|_, _| ide_core::LanguageId::plain_text()));
        let error = docs
            .apply_workspace_edit_inner(&replace_old(&[&first, &second]), true, &mut |index| {
                if index == 1 {
                    fs::write(&link, "external\n")?;
                    return Err(IdeError::new(ErrorKind::Io, "injected commit failure"));
                }
                Ok(())
            })
            .unwrap_err();
        assert!(error.message.contains("injected commit failure"), "{}", error.message);
        assert_eq!(fs::read_to_string(&first).unwrap(), "old\n");
        assert_eq!(fs::read_to_string(&link).unwrap(), "external\n");
    }

    /// Undo whose write and put-back both fail leaves the file to the rollback, which writes the
    /// refactored bytes back in place so the other link is not left cut short. When that fails
    /// too, or another program wrote through the link meanwhile, the copy is kept and named.
    #[cfg(unix)]
    #[test]
    fn a_file_cut_short_by_undo_is_put_back_in_place_by_its_rollback() {
        // `locked`: the rollback can't open the file for writing, so it is replaced, not repaired.
        for (failures, external, locked) in
            [(2, false, false), (usize::MAX, false, false), (2, true, false), (2, false, true)]
        {
            let tmp = tempfile::tempdir().unwrap();
            let file = tmp.path().join("a.txt");
            let link = tmp.path().join("b.txt");
            fs::write(&file, "old\n").unwrap();
            fs::hard_link(&file, &link).unwrap();
            let docs = Documents::new(Arc::new(NullSink), Box::new(|_, _| ide_core::LanguageId::plain_text()));
            docs.apply_workspace_edit(&replace_old(&[&file])).unwrap();
            let id = docs.workspace_edits.lock().next;
            let (count, other) = (std::cell::Cell::new(0), link.clone());
            set_in_place_hook(move |at, _| {
                if at != "truncated" {
                    return Ok(());
                }
                let n = count.replace(count.get() + 1);
                if external && n == 1 {
                    fs::write(&other, "external\n")?;
                }
                if locked && n == 1 {
                    use std::os::unix::fs::PermissionsExt;
                    fs::set_permissions(&other, fs::Permissions::from_mode(0o444))?;
                }
                if n < failures { Err(std::io::Error::other("injected write failure")) } else { Ok(()) }
            });
            let error = docs.undo_workspace_edit(id).unwrap_err();
            set_in_place_hook(|_, _| Ok(()));
            let recovery = error.message.split("Recovery files: ").nth(1);
            if failures == 2 && !external && !locked {
                assert!(recovery.is_none(), "{}", error.message);
                assert_eq!(fs::read_to_string(&file).unwrap(), "new\n");
                assert_eq!(fs::read_to_string(&link).unwrap(), "new\n", "the link is whole again");
                continue;
            }
            if external {
                assert_eq!(fs::read_to_string(&link).unwrap(), "external\n", "the other program's write stays");
            }
            let recovery = recovery.expect("the copy is kept");
            let kept = fs::read_dir(recovery)
                .unwrap()
                .filter_map(|entry| fs::read_to_string(entry.unwrap().path()).ok())
                .any(|text| text == "new\n");
            assert!(kept, "{}", error.message);
            fs::remove_dir_all(recovery).unwrap();
        }
    }

    /// A failed rollback must report the error without separating the links.
    #[cfg(unix)]
    #[test]
    fn rollback_keeps_a_linked_file_it_cannot_open_for_writing() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let [first, link, second] = ["a.txt", "b.txt", "c.txt"].map(|name| tmp.path().join(name));
        fs::write(&first, "old\n").unwrap();
        fs::hard_link(&first, &link).unwrap();
        fs::write(&second, "old\n").unwrap();
        let docs = Documents::new(Arc::new(NullSink), Box::new(|_, _| ide_core::LanguageId::plain_text()));
        let error = docs
            .apply_workspace_edit_inner(&replace_old(&[&first, &second]), true, &mut |index| {
                if index == 1 {
                    fs::set_permissions(&first, fs::Permissions::from_mode(0o444))?;
                    return Err(IdeError::new(ErrorKind::Io, "injected commit failure"));
                }
                Ok(())
            })
            .unwrap_err();
        if fs::OpenOptions::new().write(true).open(&link).is_ok() {
            // A privileged process may still write a read-only file.
            assert_eq!(fs::read_to_string(&link).unwrap(), "old\n");
            return;
        }
        assert!(error.message.contains("rollback failed"), "{}", error.message);
        assert_eq!(linked_file(&first).unwrap(), file_identity(&link).unwrap());
        assert_eq!(fs::read_to_string(&first).unwrap(), "new\n");
        assert_eq!(fs::read_to_string(&second).unwrap(), "old\n");
        let recovery = error.message.split_once("Recovery files: ").unwrap().1;
        fs::remove_dir_all(recovery).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn undo_refuses_to_replace_a_linked_file_if_the_recovery_copy_fails() {
        let (tmp, _docs, _, file, link, _) = linked_edit(false);
        let backup = tmp.path().join("before");
        fs::write(&backup, "old\n").unwrap();
        let id = linked_file(&file).unwrap();
        let mut written = Written::from([(id, blake3::hash(b"new\n"))]);
        // A regular file in place of the scratch directory makes creating the copy fail.
        assert!(restore_in_place(&file, id, &backup, &backup, 0, &mut written).is_err());
        assert_eq!(linked_file(&file), Some(id));
        assert_eq!(fs::read_to_string(link).unwrap(), "new\n");
    }

    /// Undo and then redo both write a hard-linked file in place, so its other link follows both.
    #[cfg(unix)]
    #[test]
    fn redo_writes_a_hard_linked_file_in_place_after_undo() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("a.txt");
        let link = tmp.path().join("b.txt");
        fs::write(&file, "old\n").unwrap();
        fs::hard_link(&file, &link).unwrap();
        let docs = Documents::new(Arc::new(NullSink), Box::new(|_, _| ide_core::LanguageId::plain_text()));
        docs.apply_workspace_edit(&replace_old(&[&file])).unwrap();
        let id = docs.workspace_edits.lock().next;
        docs.undo_workspace_edit(id).unwrap();
        assert_eq!(fs::read_to_string(&link).unwrap(), "old\n");
        docs.redo_workspace_edit(id).unwrap();
        assert_eq!(fs::read_to_string(&link).unwrap(), "new\n");
        docs.undo_workspace_edit(id).unwrap();
        assert_eq!(fs::read_to_string(&link).unwrap(), "old\n");
    }

    /// A snapshot taken while another file was briefly moved onto the path holds that file's bytes:
    /// undo must not write them into the hard-linked file, whose other links keep their text.
    #[cfg(unix)]
    #[test]
    fn a_snapshot_of_another_file_is_not_written_in_place() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("a.txt");
        let link = tmp.path().join("b.txt");
        let other = tmp.path().join("other.txt");
        let aside = tmp.path().join("aside.txt");
        fs::write(&file, "old\n").unwrap();
        fs::hard_link(&file, &link).unwrap();
        fs::write(&other, "other\n").unwrap();
        let docs = Documents::new(Arc::new(NullSink), Box::new(|_, _| ide_core::LanguageId::plain_text()));
        let paths = (file.clone(), other.clone(), aside.clone());
        set_in_place_hook(move |at, _| {
            let (file, other, aside) = &paths;
            match at {
                "backing up" if other.exists() => fs::rename(file, aside).and_then(|()| fs::rename(other, file)),
                "backed up" if aside.exists() => fs::rename(file, other).and_then(|()| fs::rename(aside, file)),
                _ => Ok(()),
            }
        });
        docs.apply_workspace_edit(&WorkspaceEdit {
            files: vec![FileEdit::Edit {
                path: file.clone().into(),
                version: None,
                edits: vec![TextEdit { range: Range::new(Pos::new(0, 0), Pos::new(0, 3)), new_text: "new".into() }],
            }],
            ..Default::default()
        })
        .unwrap();
        set_in_place_hook(|_, _| Ok(()));
        let id = docs.workspace_edits.lock().next;
        assert_eq!(fs::read_to_string(&link).unwrap(), "new\n");
        docs.undo_workspace_edit(id).unwrap();
        assert_eq!(fs::read_to_string(&link).unwrap(), "new\n", "the other file's bytes did not reach the link");
    }

    /// Another file swapped onto the path while undo reads the file, and back before the truncate,
    /// does not change what a failed write puts back: those bytes come from the opened file.
    #[cfg(unix)]
    #[test]
    fn a_failed_in_place_undo_puts_back_the_opened_file_after_a_swap() {
        let (tmp, docs, id, file, link, _) = linked_edit(false);
        let (other, aside) = (tmp.path().join("other.txt"), tmp.path().join("aside.txt"));
        fs::write(&other, "other\n").unwrap();
        let (paths, mut failed) = ((file.clone(), other.clone(), aside), false);
        set_in_place_hook(move |at, _| {
            let (file, other, aside) = &paths;
            match at {
                "checked" => fs::rename(file, aside).and_then(|()| fs::rename(other, file)),
                "copied" => fs::rename(file, other).and_then(|()| fs::rename(aside, file)),
                "truncated" if !failed => {
                    failed = true;
                    Err(std::io::Error::other("injected write failure"))
                }
                _ => Ok(()),
            }
        });
        let error = docs.undo_workspace_edit(id).unwrap_err();
        set_in_place_hook(|_, _| Ok(()));
        assert!(error.message.contains("injected write failure"), "{}", error.message);
        assert_eq!(fs::read_to_string(&file).unwrap(), "new\n");
        assert_eq!(fs::read_to_string(&link).unwrap(), "new\n");
        assert_eq!(fs::read_to_string(&other).unwrap(), "other\n");
    }

    /// A file moved onto the path during the write is left alone even when putting the opened
    /// file's bytes back fails too; those bytes stay in a kept folder that the error names.
    #[cfg(unix)]
    #[test]
    fn a_replacement_is_kept_when_the_opened_file_cannot_be_put_back() {
        let (tmp, docs, id, file, link, _) = linked_edit(false);
        let other = tmp.path().join("other.txt");
        fs::write(&other, "other\n").unwrap();
        let (moved, mut truncations) = ((other.clone(), file.clone()), 0);
        set_in_place_hook(move |at, _| match at {
            "written" => fs::rename(&moved.0, &moved.1),
            "truncated" => {
                truncations += 1;
                if truncations == 2 { Err(std::io::Error::other("injected put-back failure")) } else { Ok(()) }
            }
            _ => Ok(()),
        });
        let error = docs.undo_workspace_edit(id).unwrap_err();
        set_in_place_hook(|_, _| Ok(()));
        assert!(error.message.contains("was replaced while it was being restored"), "{}", error.message);
        assert_eq!(fs::read_to_string(&file).unwrap(), "other\n", "the replacement is not deleted");
        let recovery = PathBuf::from(error.message.split("Recovery files: ").nth(1).expect("the folder is named"));
        let copies: Vec<_> = fs::read_dir(&recovery)
            .unwrap()
            .flatten()
            .filter(|entry| entry.file_name().to_string_lossy().starts_with("in-place-"))
            .map(|entry| fs::read(entry.path()).unwrap())
            .collect();
        assert_eq!(copies, [b"new\n".to_vec()], "the opened file's bytes are kept");
        assert!(fs::read(&link).unwrap().is_empty(), "the opened file is left truncated");
        fs::remove_dir_all(recovery).unwrap();
    }

    fn replace_edit(path: &Path, from: &str, to: &str) -> WorkspaceEdit {
        WorkspaceEdit {
            files: vec![FileEdit::Edit {
                path: path.into(),
                version: None,
                edits: vec![TextEdit {
                    range: Range::new(Pos::new(0, 0), Pos::new(0, from.encode_utf16().count() as u32)),
                    new_text: to.into(),
                }],
            }],
            preconditions: Vec::new(),
        }
    }

    fn transaction_docs() -> (tempfile::TempDir, Arc<Documents>, Arc<Mutex<Vec<IdeEvent>>>) {
        let tmp = tempfile::tempdir().unwrap();
        let events = Arc::new(Mutex::new(Vec::new()));
        let sink = events.clone();
        let docs = Arc::new(Documents::new(
            Arc::new(move |event| sink.lock().push(event)),
            Box::new(|_, _| ide_core::LanguageId::plain_text()),
        ));
        (tmp, docs, events)
    }

    #[test]
    fn transaction_applies_two_edits_as_one_undo_record() {
        let (tmp, docs, events) = transaction_docs();
        let a = tmp.path().join("a.txt");
        let b = tmp.path().join("b.txt");
        fs::write(&a, "old a\n").unwrap();
        fs::write(&b, "old b\n").unwrap();
        let ia = docs.open(&a).unwrap();
        let ib = docs.open(&b).unwrap();
        let tx = docs.begin_workspace_edit_transaction();
        docs.apply_workspace_edit_in_transaction(&tx, &replace_edit(&a, "old a", "new a")).unwrap();
        docs.apply_workspace_edit_in_transaction(&tx, &replace_edit(&b, "old b", "new b")).unwrap();
        let id = docs.commit_workspace_edit_transaction(&tx).unwrap().unwrap();
        assert_eq!(fs::read_to_string(&a).unwrap(), "new a\n");
        assert_eq!(fs::read_to_string(&b).unwrap(), "new b\n");
        let applied: Vec<_> = events
            .lock()
            .iter()
            .filter_map(|event| match event {
                IdeEvent::WorkspaceEditApplied { id, .. } => Some(*id),
                _ => None,
            })
            .collect();
        assert_eq!(applied, vec![id]);
        docs.undo_workspace_edit(id).unwrap();
        assert_eq!(fs::read_to_string(&a).unwrap(), "old a\n");
        assert_eq!(fs::read_to_string(&b).unwrap(), "old b\n");
        assert_eq!(docs.snapshot(ia.id).unwrap().text, "old a\n");
        assert_eq!(docs.snapshot(ib.id).unwrap().text, "old b\n");
    }

    #[test]
    fn transaction_edits_the_same_file_twice_and_undoes_to_the_original() {
        let (tmp, docs, events) = transaction_docs();
        let file = tmp.path().join("file.txt");
        fs::write(&file, "abcde\n").unwrap();
        let info = docs.open(&file).unwrap();
        let tx = docs.begin_workspace_edit_transaction();
        docs.apply_workspace_edit_in_transaction(&tx, &replace_edit(&file, "abc", "xy")).unwrap();
        docs.apply_workspace_edit_in_transaction(&tx, &replace_edit(&file, "xy", "Z")).unwrap();
        let id = docs.commit_workspace_edit_transaction(&tx).unwrap().unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), "Zde\n");
        let applied =
            events.lock().iter().filter(|event| matches!(event, IdeEvent::WorkspaceEditApplied { .. })).count();
        assert_eq!(applied, 1);
        docs.undo_workspace_edit(id).unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), "abcde\n");
        assert_eq!(docs.snapshot(info.id).unwrap().text, "abcde\n");
    }

    #[test]
    fn transaction_rolls_back_when_aborted_after_an_edit() {
        let (tmp, docs, events) = transaction_docs();
        let file = tmp.path().join("file.txt");
        fs::write(&file, "old\n").unwrap();
        let info = docs.open(&file).unwrap();
        let tx = docs.begin_workspace_edit_transaction();
        docs.apply_workspace_edit_in_transaction(&tx, &replace_edit(&file, "old", "new")).unwrap();
        docs.rollback_workspace_edit_transaction(&tx).unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), "old\n");
        assert_eq!(docs.snapshot(info.id).unwrap().text, "old\n");
        assert!(
            !events.lock().iter().any(|event| matches!(event, IdeEvent::WorkspaceEditApplied { .. })),
            "a rolled-back transaction must not leave an undo record"
        );
    }

    #[test]
    fn transaction_does_not_commit_a_failed_second_edit() {
        let (tmp, docs, events) = transaction_docs();
        let a = tmp.path().join("a.txt");
        let b = tmp.path().join("b.txt");
        fs::write(&a, "old a\n").unwrap();
        fs::write(&b, "old b\n").unwrap();
        docs.open(&a).unwrap();
        let ib = docs.open(&b).unwrap();
        let tx = docs.begin_workspace_edit_transaction();
        docs.apply_workspace_edit_in_transaction(&tx, &replace_edit(&a, "old a", "new a")).unwrap();
        let stale = WorkspaceEdit {
            files: vec![FileEdit::Edit {
                path: b.clone().into(),
                version: Some(ib.version as i32 + 1),
                edits: vec![TextEdit { range: Range::new(Pos::new(0, 0), Pos::new(0, 5)), new_text: "new b".into() }],
            }],
            preconditions: Vec::new(),
        };
        assert!(docs.apply_workspace_edit_in_transaction(&tx, &stale).is_err());
        docs.rollback_workspace_edit_transaction(&tx).unwrap();
        assert_eq!(fs::read_to_string(&a).unwrap(), "old a\n");
        assert_eq!(fs::read_to_string(&b).unwrap(), "old b\n");
        assert!(!events.lock().iter().any(|event| matches!(event, IdeEvent::WorkspaceEditApplied { .. })));
    }
}
