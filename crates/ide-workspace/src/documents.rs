use crate::editorconfig::{EditorConfig, EditorConfigProps};
use crate::file_defaults::{EncodingSource, FileDefaults};
use ide_core::error::ErrorKind;
use ide_core::{ChangeSet, DocId, IdeError, IdeEvent, IdeResult, LanguageId, ServerId, SharedSink, TextEdit};
use ide_text::{AppliedChange, ByteEdit, Document, LineEnding};
use parking_lot::{Mutex, ReentrantMutex, RwLock};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::cell::OnceCell;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::SystemTime;

/// What the UI needs to show an opened document.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DocumentInfo {
    pub id: DocId,
    pub path: ide_core::IpcPath,
    pub text: String,
    pub version: u32,
    pub language: LanguageId,
    pub encoding: String,
    pub has_bom: bool,
    pub line_ending: LineEnding,
    pub read_only: bool,
    pub dirty: bool,
    /// Whether "Reload with Encoding" can re-decode this document's source
    /// bytes: true for files and virtual documents the backend can re-read
    /// (archive entries, JDT sources with an editable attachment encoding,
    /// Git revisions); false for server-generated content (decompiled code).
    pub can_reload_encoding: bool,
    /// Marks files above the editor's code insight size limit for reduced editor
    /// features such as disabling language servers and folding.
    #[specta(optional)]
    pub large: bool,
    /// File exceeds the hard editing limit independently of the code insight preference.
    #[serde(default)]
    #[specta(optional)]
    pub too_large: bool,
    /// Effective `.editorconfig` properties, when any section applies.
    #[specta(optional)]
    pub editorconfig: Option<EditorConfigProps>,
    /// Set for read-only virtual documents (library classes a language server
    /// provides, e.g. `jdt://…`); `path` then holds the same URI.
    #[specta(optional)]
    pub uri: Option<String>,
    /// CodeMirror mode replacing the language's own one (an Angular project's
    /// HTML templates).
    #[specta(optional)]
    pub ui_mode: Option<String>,
}

/// The language and CodeMirror mode a file is shown with, like `DocumentInfo`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DocumentLanguage {
    pub language: LanguageId,
    /// CodeMirror mode replacing the language's own one (`DocumentInfo::ui_mode`).
    #[specta(optional)]
    pub ui_mode: Option<String>,
}

/// Encoding and BOM currently applied to an open document.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DocumentEncoding {
    pub encoding: String,
    pub has_bom: bool,
}

/// Current text and identity of a document, for analyses (outline, folding).
#[derive(Clone, Debug)]
pub struct TextSnapshot {
    pub version: u32,
    pub language: LanguageId,
    pub large: bool,
    pub text: String,
}

/// Snapshot for hot analysis commands: the text is shared, not copied per caller.
#[derive(Clone, Debug)]
pub struct TextView {
    pub version: u32,
    pub language: LanguageId,
    pub large: bool,
    pub text: Arc<String>,
}

/// Language of a file from its path and first line (hashbangs).
pub type DetectLanguage = dyn Fn(&Path, Option<&str>) -> LanguageId + Send + Sync;

/// CodeMirror mode of a file replacing its language's own one; `None` keeps it.
pub type DetectUiMode = dyn Fn(&Path, &LanguageId) -> Option<String> + Send + Sync;

struct DocumentPatch<'a> {
    base_version: u32,
    changes: ChangeSet,
    applied: &'a [AppliedChange],
    edits: &'a [ByteEdit],
    workspace_edit: bool,
}

/// Most closed files whose decoded text is cached.
const CLOSED_FILE_CACHE_MAX_ENTRIES: usize = 256;
/// Most decoded text bytes kept in the closed-file cache.
const CLOSED_FILE_CACHE_MAX_BYTES: usize = 32 * 1024 * 1024;
/// Closed files larger than this on disk are read but not cached.
const CLOSED_FILE_CACHE_MAX_FILE_BYTES: u64 = ide_vfs::LARGE_FILE_THRESHOLD;

/// Length and modification time of a file, the cache key of its decoded text.
#[derive(Clone, Copy, PartialEq, Eq)]
struct FileStamp {
    len: u64,
    modified: Option<SystemTime>,
}

impl FileStamp {
    fn of(meta: &std::fs::Metadata) -> Self {
        Self { len: meta.len(), modified: meta.modified().ok() }
    }
}

struct CachedClosedFile {
    stamp: FileStamp,
    loaded: ide_vfs::LoadedText,
    bytes: usize,
    last_used: u64,
}

/// Bounded cache of decoded closed-file text, keyed by path and stamped with length and mtime.
/// Every read stats the file first; entries are dropped when their stamp changes, when a file
/// watcher reports a change, and least recently used first when over the count or size limit.
struct ClosedFileTextCache {
    entries: HashMap<PathBuf, CachedClosedFile>,
    total_bytes: usize,
    clock: u64,
    max_entries: usize,
    max_bytes: usize,
    max_file_bytes: u64,
}

impl ClosedFileTextCache {
    fn new(max_entries: usize, max_bytes: usize, max_file_bytes: u64) -> Self {
        Self { entries: HashMap::new(), total_bytes: 0, clock: 0, max_entries, max_bytes, max_file_bytes }
    }

    fn get(&mut self, key: &Path, stamp: FileStamp) -> Option<ide_vfs::LoadedText> {
        match self.entries.get(key).map(|entry| entry.stamp) {
            Some(entry_stamp) if entry_stamp == stamp => {}
            Some(_) => {
                self.remove(key);
                return None;
            }
            None => return None,
        }
        self.clock += 1;
        let clock = self.clock;
        let entry = self.entries.get_mut(key).expect("entry was found above");
        entry.last_used = clock;
        Some(entry.loaded.clone())
    }

    fn insert(&mut self, key: PathBuf, stamp: FileStamp, loaded: ide_vfs::LoadedText) {
        let bytes = loaded.text.len();
        self.remove(&key);
        if bytes > self.max_bytes || self.max_entries == 0 {
            return;
        }
        self.clock += 1;
        self.entries.insert(key, CachedClosedFile { stamp, loaded, bytes, last_used: self.clock });
        self.total_bytes += bytes;
        self.evict();
    }

    fn evict(&mut self) {
        while self.entries.len() > self.max_entries || self.total_bytes > self.max_bytes {
            let oldest = self.entries.iter().min_by_key(|(_, entry)| entry.last_used).map(|(key, _)| key.clone());
            let Some(oldest) = oldest else { break };
            self.remove(&oldest);
        }
    }

    fn remove(&mut self, key: &Path) {
        if let Some(entry) = self.entries.remove(key) {
            self.total_bytes -= entry.bytes;
        }
    }

    fn remove_paths(&mut self, paths: &[PathBuf]) {
        let dropped: Vec<PathBuf> = self
            .entries
            .keys()
            .filter(|key| paths.iter().any(|path| key.as_path() == path.as_path() || key.starts_with(path)))
            .cloned()
            .collect();
        for key in dropped {
            self.remove(&key);
        }
    }

    fn clear(&mut self) {
        self.entries.clear();
        self.total_bytes = 0;
    }
}

/// Registry of open documents keyed by path, with ref-counting so split
/// editors on the same file share one buffer.
///
/// Every document has its own lock; operations on one document are serialized
/// and observers see them in version order.
pub struct Documents {
    /// Workspace transactions hold this across preflight/commit/rollback; ordinary
    /// operations re-enter it while accessing the individual document locks.
    operations: ReentrantMutex<()>,
    workspace_edits: Arc<Mutex<workspace_edit::History>>,
    workspace_edit_active: std::sync::atomic::AtomicBool,
    file_move_active: std::sync::atomic::AtomicBool,
    registry: Mutex<Registry>,
    observers: RwLock<Vec<Arc<dyn DocumentObserver>>>,
    sink: SharedSink,
    detect_language: Box<DetectLanguage>,
    detect_ui_mode: Box<DetectUiMode>,
    editorconfig: EditorConfig,
    /// Shared so readers get a cheap snapshot; writers copy it only when a reader still holds it.
    defaults: RwLock<Arc<FileDefaults>>,
    /// Decoded closed-file reads, keyed by path and stamped with size + mtime.
    closed_file_text: Mutex<ClosedFileTextCache>,
    /// Integration-test stall of the next save's disk write. Empty in production.
    save_io_block: Mutex<Option<SaveIoBlock>>,
}

/// Holds the next [`Documents::save`] in its disk write until `release` delivers a message.
#[doc(hidden)]
pub struct SaveIoBlock {
    pub entered: std::sync::mpsc::Sender<()>,
    pub release: std::sync::mpsc::Receiver<()>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EditOrigin {
    User,
    Disk,
    AgentTool,
    Ide,
}

/// Hook so other subsystems (LSP sync, local history) observe document life-cycle
/// without `ide-workspace` depending on them.
///
/// Callbacks run synchronously while the document is locked (which keeps them
/// in version order); they must be quick and must not call back into
/// [`Documents`]: `saved` may run without the project-wide operations lock, and a
/// thread holding that lock may be waiting for this document. Callbacks for
/// different documents may run concurrently. Binary and too-large documents are
/// not reported to observers.
pub trait DocumentObserver: Send + Sync {
    fn moved(&self, _from: &Path, _to: &Path) {}
    /// Undo or redo of a workspace edit, or the rollback of a failed one, is about to write what
    /// is at or under `roots`. `restored` follows, whatever comes of it.
    fn restoring(&self, _roots: &[PathBuf]) {}
    /// Each path of `files` was put back from the copy beside it, after any `moved`. Closed files
    /// among them are not reported otherwise.
    fn restored(&self, _files: &[(PathBuf, PathBuf)]) {}
    /// Only observers needing both versions should pay for materializing the two ropes.
    fn observes_text(&self, _path: &Path) -> bool {
        false
    }
    fn text_changed(&self, _path: &Path, _origin: EditOrigin, _before: &str, _after: &str) {}
    fn opened(&self, _info: &DocumentInfo) {}
    fn virtual_opened(&self, info: &DocumentInfo, _provider: ServerId) {
        self.opened(info);
    }
    fn changed(
        &self,
        _doc: DocId,
        _path: &Path,
        _version: u32,
        _changes: &[AppliedChange],
        _full_text: &dyn Fn() -> String,
    ) {
    }
    /// A virtual replacement from a language server. Its provider can change even with identical text.
    fn virtual_reloaded(
        &self,
        doc: DocId,
        path: &Path,
        version: u32,
        changes: &[AppliedChange],
        full_text: &dyn Fn() -> String,
        _provider: ServerId,
    ) {
        if !changes.is_empty() {
            self.changed(doc, path, version, changes, full_text);
        }
    }
    /// The same changes as the preceding [`DocumentObserver::changed`] call, in
    /// byte coordinates of the `\n`-normalized text (incremental re-parsing).
    fn edited(&self, _doc: DocId, _version: u32, _edits: &[ByteEdit]) {}
    /// `bytes`: the file as the save left it.
    fn saved(&self, _doc: DocId, _path: &Path, _text: &str, _bytes: &[u8]) {}
    fn closed(&self, _doc: DocId, _path: &Path) {}
}

mod workspace_edit;

type Slot = Arc<Mutex<DocState>>;

#[derive(Default)]
struct Registry {
    docs: HashMap<DocId, RegEntry>,
    /// Both the path as given and its canonical form map to the document.
    by_key: HashMap<PathBuf, DocId>,
}

struct RegEntry {
    slot: Slot,
    refs: u32,
    keys: Vec<PathBuf>,
    /// Disk path eligible for external sync (`None` for virtual, untitled, binary or archive buffers).
    syncable_path: Option<PathBuf>,
}

#[derive(Clone)]
struct DocState {
    path: PathBuf,
    doc: Document,
    language: LanguageId,
    ui_mode: Option<String>,
    encoding: String,
    has_bom: bool,
    native_to_ascii: bool,
    read_only: bool,
    /// Analysis observers register when the document opens, so this stays fixed until close.
    large: bool,
    too_large: bool,
    editorconfig: Option<EditorConfigProps>,
    /// Observers were told about this document (not binary / too large).
    observed: bool,
    binary: bool,
    dirty: bool,
    can_reload_encoding: bool,
    /// The user picked `encoding`; reloads keep it instead of detecting again.
    encoding_chosen: bool,
    /// The user converted the text to `encoding`; it is theirs to keep once a save writes it.
    encoding_unsaved: bool,
    /// Disk state we last loaded or wrote; changes matching it are our own.
    disk_mtime: f64,
    disk_len: u64,
    /// The file changed on disk while this buffer had unsaved changes; autosave leaves it
    /// alone until the user saves explicitly or the buffer is reloaded.
    disk_conflict: bool,
    /// External changes seen while the buffer had unsaved changes (each `disk_conflict`), so an
    /// undo of a refactoring can tell a write by another program from the IDE's own saves.
    external_writes: u64,
    /// Text as of that disk state: an edit that returns to it (undo) leaves the document clean.
    /// `None` above the fixed snapshot budget, for virtual documents, and once a pending encoding,
    /// line-ending or BOM change makes the buffer differ from the file whatever the text.
    clean_text: Option<Document>,
    /// Normalized text of the current document version, shared by snapshot callers.
    cached_text: Option<(u32, Arc<String>)>,
    closed: bool,
    /// URI of a virtual document (no file behind it).
    uri: Option<String>,
}

impl DocState {
    /// The buffer matches the file on disk again, read or written at `mtime`.
    fn synced(&mut self, mtime: f64, source_bytes: u64) {
        self.disk_mtime = mtime;
        self.disk_len = source_bytes;
        self.disk_conflict = false;
        self.clean_text = clean_snapshot(&self.doc, source_bytes);
    }

    /// The bytes saving `doc` with this document's encoding, BOM and conversion would write.
    fn bytes_for_save(&self, doc: &Document) -> IdeResult<Vec<u8>> {
        let text = doc.text_for_save();
        Ok(if self.native_to_ascii {
            ide_vfs::encode_properties_ascii(&text).into_bytes()
        } else {
            ide_vfs::encode(&text, &self.encoding, self.has_bom)?
        })
    }

    /// Whether the file changed on disk since the buffer last matched it. A moved stamp with the
    /// same bytes (touch, a tool rewriting the file unchanged) is no change and its stamp is adopted. Reads the file
    /// only when the mtime moved but the length did not; without a clean text to compare (large
    /// files, a pending encoding, line-ending or BOM change, a reported conflict) a moved stamp counts.
    fn changed_on_disk(&mut self, meta: &std::fs::Metadata) -> bool {
        let mtime = ide_vfs::mtime_ms(meta);
        if mtime == self.disk_mtime && meta.len() == self.disk_len {
            return false;
        }
        let same_bytes = meta.len() == self.disk_len
            && self.clean_text.as_ref().is_some_and(|clean| {
                self.bytes_for_save(clean).is_ok_and(|bytes| std::fs::read(&self.path).is_ok_and(|disk| disk == bytes))
            });
        if same_bytes {
            self.disk_mtime = mtime;
        }
        !same_bytes
    }
}

/// A file as a document of it starts out.
struct Opened {
    loaded: ide_vfs::LoadedText,
    encoding_chosen: bool,
    editorconfig: Option<EditorConfigProps>,
    doc: Document,
    encoding: String,
    has_bom: bool,
    native_to_ascii: bool,
}

const CLEAN_SNAPSHOT_LIMIT: u64 = 5 * 1024 * 1024;
/// Documents above this many text bytes are not retained by [`Documents::text_view`].
const TEXT_CACHE_LIMIT: usize = 5 * 1024 * 1024;

fn clean_snapshot(doc: &Document, source_bytes: u64) -> Option<Document> {
    (source_bytes <= CLEAN_SNAPSHOT_LIMIT).then(|| doc.clone())
}

fn keys_for(path: &Path) -> Vec<PathBuf> {
    let mut keys = vec![path.to_path_buf()];
    if let Ok(canonical) = ide_core::canonicalize(path)
        && canonical != path
    {
        keys.push(canonical);
    }
    keys
}

fn canonicalize_document_path(path: &Path) -> std::io::Result<PathBuf> {
    #[cfg(test)]
    tests::before_canonicalize(path);
    ide_core::canonicalize(path)
}

fn absolute(path: &Path) -> PathBuf {
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir().map(|d| d.join(path)).unwrap_or_else(|_| path.to_path_buf())
    }
}

/// Whether the file became binary under a text buffer. Decoding in a given encoding never reports
/// binary content, so the head is checked as detection does, except for UTF-16 text, which holds
/// NUL bytes; a buffer already holding such bytes was opened as text on purpose.
fn turned_binary(st: &DocState, loaded: &ide_vfs::LoadedText) -> IdeResult<bool> {
    Ok(!loaded.binary
        && !loaded.encoding.starts_with("utf-16")
        && ide_vfs::probe(&st.path)?.binary
        && !st.bytes_for_save(&st.doc).is_ok_and(|bytes| ide_vfs::looks_binary(&bytes)))
}

fn disk_len(path: &Path) -> u64 {
    std::fs::metadata(path).map(|m| m.len()).unwrap_or(0)
}

/// Whether the file holds what saving `doc` would write; a buffer that can't be encoded counts.
fn disk_holds(doc: &Document, encoding: &str, has_bom: bool, path: &Path) -> bool {
    ide_vfs::encode(&doc.text_for_save(), encoding, has_bom)
        .map(|bytes| bytes == std::fs::read(path).unwrap_or_default())
        .unwrap_or(true)
}

/// A [`disk_holds`] result taken outside the document lock, with the state it was taken from.
struct DiskCheck {
    path: PathBuf,
    version: u32,
    line_ending: LineEnding,
    encoding: String,
    has_bom: bool,
    disk_mtime: f64,
    disk_len: u64,
    same: bool,
}

impl DiskCheck {
    /// The buffer, its encoding and the disk stamp it was synced with are still the ones checked.
    fn still_applies(&self, st: &DocState) -> bool {
        self.path == st.path
            && self.version == st.doc.version()
            && self.line_ending == st.doc.line_ending()
            && self.encoding == st.encoding
            && self.has_bom == st.has_bom
            && self.disk_mtime == st.disk_mtime
            && self.disk_len == st.disk_len
    }
}

/// EditorConfig takes precedence over File Encodings for legacy text and ASCII labels.
/// UTF-16 is detected, not assumed; invalid UTF-8 still uses the File Encodings fallback.
fn configured_fallback<'a>(
    defaults: &'a FileDefaults,
    path: &Path,
    editorconfig: Option<&EditorConfigProps>,
) -> Option<ide_vfs::Fallback<'a>> {
    let path = absolute(path);
    let charset = editorconfig.filter(|_| defaults.editorconfig).and_then(EditorConfigProps::encoding);
    let inherited = defaults.inherited_encoding_for(&path);
    let fallback = if inherited.source == EncodingSource::Folder && charset.is_some() {
        defaults.project_encoding_for(&path).fallback()
    } else {
        inherited.fallback()
    };
    match charset {
        Some(("utf-8", _)) => fallback.map(|f| ide_vfs::Fallback { ascii: false, ..f }),
        Some((encoding, _)) if !encoding.starts_with("utf-16") => Some(ide_vfs::Fallback { encoding, ascii: true }),
        _ => fallback,
    }
}

fn read_only_error(path: &Path) -> IdeError {
    IdeError::new(ErrorKind::PermissionDenied, format!("{} is read-only", path.display()))
}

/// The synthetic key of an unsaved new-file buffer (`untitled:Untitled-1`);
/// minted by [`Documents::open_untitled`], replaced by a real path on save.
fn is_untitled(path: &Path) -> bool {
    path.to_str().is_some_and(|p| p.starts_with("untitled:"))
}

impl Documents {
    pub fn new(sink: SharedSink, detect_language: Box<DetectLanguage>) -> Self {
        Self {
            operations: ReentrantMutex::new(()),
            workspace_edits: Arc::default(),
            workspace_edit_active: std::sync::atomic::AtomicBool::new(false),
            file_move_active: std::sync::atomic::AtomicBool::new(false),
            registry: Mutex::default(),
            observers: RwLock::default(),
            sink,
            detect_language,
            detect_ui_mode: Box::new(|_, _| None),
            editorconfig: EditorConfig::new(),
            defaults: RwLock::default(),
            closed_file_text: Mutex::new(ClosedFileTextCache::new(
                CLOSED_FILE_CACHE_MAX_ENTRIES,
                CLOSED_FILE_CACHE_MAX_BYTES,
                CLOSED_FILE_CACHE_MAX_FILE_BYTES,
            )),
            save_io_block: Mutex::new(None),
        }
    }

    /// Stalls the next save's disk write. For integration tests only.
    #[doc(hidden)]
    pub fn test_block_save_io(&self, block: SaveIoBlock) {
        *self.save_io_block.lock() = Some(block);
    }

    fn wait_save_io_block(&self) {
        let block = self.save_io_block.lock().take();
        if let Some(block) = block {
            let _ = block.entered.send(());
            let _ = block.release.recv();
        }
    }

    /// Detects per-file CodeMirror modes (framework templates) besides languages.
    pub fn with_ui_mode_detection(mut self, detect_ui_mode: Box<DetectUiMode>) -> Self {
        self.detect_ui_mode = detect_ui_mode;
        self
    }

    /// The language and mode `path` gets when opened, without opening it (previews, diffs
    /// of other revisions), detected from `first_line` (hashbangs) or, without one, the
    /// first line of its open buffer or of the file on disk.
    pub fn language_of(&self, path: &Path, first_line: Option<&str>) -> DocumentLanguage {
        let current = match first_line {
            Some(_) => None,
            None => self.text_of(path).or_else(|| first_line_on_disk(path)),
        };
        let first_line = first_line.or(current.as_deref()).and_then(|l| l.lines().next());
        let language = (self.detect_language)(path, first_line);
        let ui_mode = (self.detect_ui_mode)(path, &language);
        DocumentLanguage { language, ui_mode }
    }

    /// Settings-derived defaults for new files, fallback decoding and EditorConfig support.
    pub fn set_file_defaults(&self, defaults: FileDefaults) {
        *self.defaults.write() = Arc::new(defaults);
        self.closed_file_text.lock().clear();
    }

    /// The settings changed: `defaults` replace the current ones, except for what the build
    /// model contributed.
    pub fn set_settings_defaults(&self, defaults: FileDefaults) {
        {
            let mut current = self.defaults.write();
            let current = Arc::make_mut(&mut current);
            let pom_encodings = std::mem::take(&mut current.pom_encodings);
            *current = FileDefaults { pom_encodings, ..defaults };
        }
        self.closed_file_text.lock().clear();
    }

    /// Source encodings of the Maven modules (see [`FileDefaults::pom_encodings`]), from the build model.
    /// The build model is read after the window restored its editors, so open files below a folder
    /// whose encoding changed are decoded again (see [`Documents::reload_encodings_under`]).
    pub fn set_pom_encodings(&self, encodings: Vec<(PathBuf, String)>) {
        let changed: Vec<PathBuf> = {
            let mut defaults = self.defaults.write();
            let defaults = Arc::make_mut(&mut defaults);
            // Hashed: a reactor has one entry per module, and every build model load sets them all.
            let old: HashSet<&(PathBuf, String)> = defaults.pom_encodings.iter().collect();
            let new: HashSet<&(PathBuf, String)> =
                if old.is_empty() { HashSet::new() } else { encodings.iter().collect() };
            let mut changed: Vec<PathBuf> = defaults
                .pom_encodings
                .iter()
                .chain(&encodings)
                .filter(|entry| old.is_empty() || !(old.contains(entry) && new.contains(entry)))
                .map(|(dir, _)| dir.clone())
                .collect();
            changed.dedup();
            defaults.pom_encodings = encodings;
            changed
        };
        self.closed_file_text.lock().clear();
        self.reload_encodings_under(&changed);
    }

    /// Reads clean files below `folders` again when the encoding configured for them is no longer
    /// the one they were decoded with. Files with unsaved changes or an encoding the user chose
    /// keep theirs.
    pub fn reload_encodings_under(&self, folders: &[PathBuf]) {
        if folders.is_empty() {
            return;
        }
        for id in self.open_documents() {
            let result = self.with_doc(id, |st| {
                let path = absolute(&st.path);
                if st.dirty
                    || st.uri.is_some()
                    || st.binary
                    || st.encoding_chosen
                    || !folders.iter().any(|dir| path.starts_with(dir))
                {
                    return Ok(());
                }
                let defaults = self.file_defaults();
                let loaded = Self::load_with_defaults(&st.path, &defaults, st.editorconfig.as_ref())?.0;
                if loaded.binary || loaded.encoding == st.encoding {
                    return Ok(());
                }
                let before = Self::encoding_state(st);
                st.encoding = loaded.encoding;
                st.has_bom = loaded.has_bom;
                self.replace_locked(id, st, &loaded.text)?;
                st.synced(loaded.mtime_ms, loaded.source_bytes);
                self.announce_encoding(id, st, before);
                Ok(())
            });
            if let Err(e) = result {
                tracing::warn!("reload encoding {id}: {e}");
            }
        }
    }

    /// Re-decode only clean properties buffers after the conversion setting changes.
    /// Runs on the host's blocking pool; dirty documents retain their current codec.
    pub fn reload_properties(&self) {
        for id in self.open_documents() {
            let result = self.with_doc(id, |st| {
                let defaults = self.file_defaults();
                let enabled = defaults.native_to_ascii_for(&st.path);
                if st.dirty || st.uri.is_some() || st.binary || enabled == st.native_to_ascii {
                    return Ok(());
                }
                let loaded = Self::load_as(&st.path, &st.encoding, enabled)?;
                self.replace_locked(id, st, &loaded.text)?;
                st.native_to_ascii = enabled;
                st.synced(loaded.mtime_ms, loaded.source_bytes);
                Ok(())
            });
            if let Err(e) = result {
                tracing::warn!("reload properties {id}: {e}");
            }
        }
    }

    pub fn native_to_ascii_for(&self, path: &Path) -> bool {
        if let Some(id) = self.by_path(path)
            && let Ok(enabled) = self.with_doc(id, |st| Ok(st.native_to_ascii))
        {
            return enabled;
        }
        self.file_defaults().native_to_ascii_for(path)
    }

    fn load_as(path: &Path, encoding: &str, native_to_ascii: bool) -> IdeResult<ide_vfs::LoadedText> {
        let mut loaded = if native_to_ascii {
            let detected = ide_vfs::load_text(path)?;
            // Converted files are ASCII even when the selected source charset is UTF-16.
            if detected.text.is_ascii() && !detected.binary && detected.encoding == "utf-8" {
                detected
            } else {
                ide_vfs::load_text_as(path, encoding)?
            }
        } else {
            ide_vfs::load_text_as(path, encoding)?
        };
        if native_to_ascii {
            loaded.text = ide_vfs::decode_properties_escapes(&loaded.text);
        }
        Ok(loaded)
    }

    /// Closed-file readers use the same decoding as document opening. Decoded text is cached
    /// while the file's length and mtime stay the same; open buffers are never served from here.
    pub fn load_file(&self, path: &Path) -> IdeResult<ide_vfs::LoadedText> {
        let key = absolute(path);
        let max_file_bytes = self.closed_file_text.lock().max_file_bytes;
        let stamp = std::fs::metadata(&key)
            .ok()
            .filter(|meta| meta.is_file() && meta.len() <= max_file_bytes)
            .map(|meta| FileStamp::of(&meta));
        if let Some(stamp) = stamp
            && let Some(loaded) = self.closed_file_text.lock().get(&key, stamp)
        {
            return Ok(loaded);
        }
        if stamp.is_none() {
            self.closed_file_text.lock().remove(&key);
        }
        let defaults = self.file_defaults();
        let loaded = Self::load_with_defaults(path, &defaults, self.editorconfig_for(path, &defaults).as_ref())?.0;
        if let Some(stamp) = stamp {
            // Cache only when the file on disk did not change between the stat above and the read.
            let unchanged = std::fs::metadata(&key).ok().is_some_and(|meta| {
                meta.is_file()
                    && FileStamp::of(&meta) == stamp
                    && loaded.source_bytes == stamp.len
                    && ide_vfs::mtime_ms(&meta) == loaded.mtime_ms
            });
            if unchanged {
                self.closed_file_text.lock().insert(key, stamp, loaded.clone());
            }
        }
        Ok(loaded)
    }

    /// Drops cached closed-file text for `paths` (and folders below them). An `.editorconfig`
    /// change can re-decode every file, so it clears the whole cache.
    pub fn invalidate_closed_file_text(&self, paths: &[PathBuf]) {
        if paths.is_empty() {
            return;
        }
        if paths.iter().any(|path| path.file_name().is_some_and(|name| name == crate::editorconfig::FILE_NAME)) {
            self.closed_file_text.lock().clear();
            return;
        }
        let mut keys = Vec::with_capacity(paths.len() * 2);
        for path in paths {
            let key = absolute(path);
            if let Ok(canonical) = ide_core::canonicalize(path)
                && canonical != key
            {
                keys.push(canonical);
            }
            keys.push(key);
        }
        self.closed_file_text.lock().remove_paths(&keys);
    }

    /// Drops every cached closed-file text, for a watcher that dropped events.
    pub fn clear_closed_file_text(&self) {
        self.closed_file_text.lock().clear();
    }

    /// Encoding of `bytes`, a revision of `path`, with the same rules as opening the file.
    pub fn detect_encoding(&self, path: &Path, bytes: &[u8]) -> &'static encoding_rs::Encoding {
        let defaults = self.file_defaults();
        let editorconfig = self.editorconfig_for(path, &defaults);
        let configured = defaults.configured_encoding_for(&absolute(path));
        if configured.source == EncodingSource::File
            && let Some(enc) = encoding_rs::Encoding::for_label(configured.label.as_bytes())
            && !enc.decode_with_bom_removal(bytes).0.contains(char::REPLACEMENT_CHARACTER)
        {
            return enc;
        }
        ide_vfs::detect_encoding(bytes, configured_fallback(&defaults, path, editorconfig.as_ref()))
    }

    fn editorconfig_for(&self, path: &Path, defaults: &FileDefaults) -> Option<EditorConfigProps> {
        if !defaults.editorconfig || ide_vfs::is_archive_path(path) {
            return None;
        }
        self.editorconfig.resolve(&absolute(path))
    }

    /// Fallback encoding for closed-file search; ASCII relabelling does not affect its text.
    pub fn configured_encoding_for(&self, path: &Path) -> Option<String> {
        let defaults = self.file_defaults();
        let editorconfig = self.editorconfig_for(path, &defaults);
        let configured = defaults.configured_encoding_for(&absolute(path));
        if configured.source == EncodingSource::File {
            return Some(configured.label.to_owned());
        }
        configured_fallback(&defaults, path, editorconfig.as_ref()).map(|f| f.encoding.to_owned())
    }

    /// Decodes already-read, bounded dependency bytes using the same text rules
    /// as opening this path. This lets archive search reuse its bounded reader
    /// without reopening/decompressing an entry to obtain editor coordinates.
    pub fn decode_search_bytes(&self, path: &Path, bytes: &[u8]) -> Option<String> {
        // Content search does not force a binary entry open as text.
        if ide_vfs::looks_binary(bytes) {
            return None;
        }
        let defaults = self.file_defaults();
        let native_to_ascii = defaults.native_to_ascii_for(path);
        let configured = defaults.configured_encoding_for(&absolute(path));
        if configured.source == EncodingSource::File {
            let enc = encoding_rs::Encoding::for_label(configured.label.trim().as_bytes())?;
            // As load_as: native-to-ascii files may contain only ASCII even if
            // the selected source charset is UTF-16. Honor a matching BOM.
            let ascii = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(bytes);
            let mut text = if native_to_ascii && ascii.is_ascii() {
                std::str::from_utf8(ascii).ok()?.to_owned()
            } else {
                let body = match encoding_rs::Encoding::for_bom(bytes) {
                    Some((bom, len)) if bom == enc => &bytes[len..],
                    _ => bytes,
                };
                enc.decode_without_bom_handling(body).0.into_owned()
            };
            if native_to_ascii {
                text = ide_vfs::decode_properties_escapes(&text);
            }
            // As load_with_defaults, drop an obsolete explicit encoding choice
            // if decoding it would display replacement characters.
            if !text.contains(char::REPLACEMENT_CHARACTER) {
                return Some(text);
            }
        }
        let editorconfig = self.editorconfig_for(path, &defaults);
        let fallback = configured_fallback(&defaults, path, editorconfig.as_ref());
        let mut text = ide_vfs::decode_text(bytes, fallback.map(|f| f.encoding))?;
        if native_to_ascii {
            text = ide_vfs::decode_properties_escapes(&text);
        }
        Some(text)
    }

    /// Bounded closed-file snapshots use the same project defaults as open documents.
    pub fn load_file_bounded(&self, path: &Path, max_bytes: usize) -> IdeResult<ide_vfs::LoadedText> {
        let defaults = self.file_defaults();
        let editorconfig = self.editorconfig_for(path, &defaults);
        let mut loaded =
            ide_vfs::load_text_bounded(path, configured_fallback(&defaults, path, editorconfig.as_ref()), max_bytes)?;
        if !loaded.binary && defaults.native_to_ascii_for(path) {
            loaded.text = ide_vfs::decode_properties_escapes(&loaded.text);
        }
        Ok(loaded.with_code_insight_limit(defaults.max_code_insight_bytes))
    }

    pub fn load_file_as(&self, path: &Path, encoding: &str, native_to_ascii: bool) -> IdeResult<ide_vfs::LoadedText> {
        Self::load_as(path, encoding, native_to_ascii)
            .map(|loaded| loaded.with_code_insight_limit(self.max_code_insight_bytes()))
    }

    /// Loads `path` as the settings say. `true`: decoded in the encoding chosen for this
    /// very file, as "Reload with Encoding" does, instead of detecting it.
    fn load_with_defaults(
        path: &Path,
        defaults: &FileDefaults,
        editorconfig: Option<&EditorConfigProps>,
    ) -> IdeResult<(ide_vfs::LoadedText, bool)> {
        let path_abs = absolute(path);
        let configured = defaults.configured_encoding_for(&path_abs);
        if configured.source == EncodingSource::File {
            let loaded = Self::load_as(path, configured.label, defaults.native_to_ascii_for(path))?
                .with_code_insight_limit(defaults.max_code_insight_bytes);
            // The bytes are not text in that encoding (the file changed outside the IDE):
            // open it as if nothing was chosen, rather than show and save broken characters.
            // A single-byte encoding decodes any bytes, so this only catches the others.
            if !loaded.text.contains(char::REPLACEMENT_CHARACTER) {
                return Ok((loaded, true));
            }
        }
        let fallback = configured_fallback(defaults, path, editorconfig);
        let mut loaded = ide_vfs::load_text_with_fallback(path, fallback)?;
        if !loaded.binary && defaults.native_to_ascii_for(path) {
            loaded.text = ide_vfs::decode_properties_escapes(&loaded.text);
        }
        Ok((loaded.with_code_insight_limit(defaults.max_code_insight_bytes), false))
    }

    /// The current defaults, as a cheap shared snapshot: later settings changes do not
    /// alter it, and readers must not hold it to keep settings fresh.
    pub fn file_defaults(&self) -> Arc<FileDefaults> {
        self.defaults.read().clone()
    }

    /// Maximum source bytes for analysis of a disk file or an in-memory snapshot.
    pub fn max_code_insight_bytes(&self) -> u64 {
        self.defaults.read().max_code_insight_bytes
    }

    pub fn add_observer(&self, observer: std::sync::Arc<dyn DocumentObserver>) {
        self.observers.write().push(observer);
    }

    fn observers(&self) -> Vec<Arc<dyn DocumentObserver>> {
        self.observers.read().clone()
    }

    fn slot(&self, doc: DocId) -> IdeResult<Slot> {
        self.registry
            .lock()
            .docs
            .get(&doc)
            .map(|e| e.slot.clone())
            .ok_or_else(|| IdeError::not_found(format!("document {doc} is not open")))
    }

    /// Locks a document, failing if it was closed concurrently.
    fn with_doc<T>(&self, doc: DocId, f: impl FnOnce(&mut DocState) -> IdeResult<T>) -> IdeResult<T> {
        let _operation = self.operations.lock();
        let slot = self.slot(doc)?;
        let mut st = slot.lock();
        if st.closed {
            return Err(IdeError::not_found(format!("document {doc} is not open")));
        }
        f(&mut st)
    }

    /// EditorConfig resolver shared by every document of the project.
    pub fn editorconfig(&self) -> &EditorConfig {
        &self.editorconfig
    }

    fn info(id: DocId, st: &DocState) -> DocumentInfo {
        Self::info_with_text(id, st, st.doc.text())
    }

    fn info_with_text(id: DocId, st: &DocState, text: String) -> DocumentInfo {
        DocumentInfo {
            id,
            path: st.path.clone().into(),
            text,
            version: st.doc.version(),
            language: st.language.clone(),
            encoding: st.encoding.clone(),
            has_bom: st.has_bom,
            line_ending: st.doc.line_ending(),
            read_only: st.read_only,
            dirty: st.dirty,
            can_reload_encoding: st.can_reload_encoding,
            large: st.large,
            too_large: st.too_large,
            editorconfig: st.editorconfig.clone(),
            uri: st.uri.clone(),
            ui_mode: st.ui_mode.clone(),
        }
    }

    fn lookup(reg: &Registry, path: &Path) -> Option<DocId> {
        if let Some(id) = reg.by_key.get(path) {
            return Some(*id);
        }
        if reg.docs.is_empty() {
            return None;
        }
        canonicalize_document_path(path).ok().and_then(|c| reg.by_key.get(&c).copied())
    }

    /// What opening `path` would make of the file, without registering a document.
    fn as_opened(&self, path: &Path) -> IdeResult<Opened> {
        let defaults = self.file_defaults();
        let editorconfig = self.editorconfig_for(path, &defaults);
        let (loaded, encoding_chosen) = Self::load_with_defaults(path, &defaults, editorconfig.as_ref())?;
        let editorconfig = editorconfig.filter(|_| !loaded.binary);
        let empty_file = !ide_vfs::is_archive_path(path) && std::fs::metadata(path).is_ok_and(|m| m.len() == 0);
        let mut doc = Document::new(&loaded.text);
        let (mut encoding, mut has_bom) = (loaded.encoding.clone(), loaded.has_bom);
        // An empty file has nothing to detect: Code Style / File Encodings defaults apply.
        if empty_file && !loaded.binary {
            doc.set_line_ending(defaults.line_ending);
            if !encoding_chosen {
                let configured = defaults.configured_encoding_for(&absolute(path));
                encoding = match configured.source {
                    EncodingSource::Folder => configured.label.to_owned(),
                    _ => defaults.encoding.clone(),
                };
                has_bom = encoding == "utf-8" && defaults.utf8_bom;
            }
        }
        if let Some(ec) = &editorconfig {
            if let Some(le) = ec.end_of_line {
                doc.set_line_ending(le);
            }
            if let Some((enc, bom)) = ec.encoding()
                && empty_file
                && !encoding_chosen
            {
                (encoding, has_bom) = (enc.to_owned(), bom);
            }
        }
        let native_to_ascii = !loaded.binary && defaults.native_to_ascii_for(path);
        Ok(Opened { loaded, encoding_chosen, editorconfig, doc, encoding, has_bom, native_to_ascii })
    }

    /// Opens (or re-references) the document at `path`.
    pub fn open(&self, path: &Path) -> IdeResult<DocumentInfo> {
        let _operation = self.operations.lock();
        if let Some(info) = self.reopen(path) {
            return Ok(info);
        }
        let Opened { loaded, encoding_chosen, editorconfig, doc, encoding, has_bom, native_to_ascii } =
            self.as_opened(path)?;
        let language = (self.detect_language)(path, loaded.text.lines().next());
        let ui_mode = (self.detect_ui_mode)(path, &language);
        // Archive entries (`<jar>!/<entry>`) are read-only and kept from language
        // servers and Local History, which only know real files.
        let in_archive = ide_vfs::is_archive_path(path);
        let meta = if in_archive { None } else { std::fs::metadata(path).ok() };
        let writable = !in_archive && meta.as_ref().map(|m| !m.permissions().readonly()).unwrap_or(true);
        let observed = !(loaded.binary || loaded.too_large || in_archive);
        // The loaded text doubles as the IPC copy when normalization had nothing
        // to do, so a huge file is held at most twice (rope + response).
        let ipc_text = (!loaded.text.contains('\r')).then_some(loaded.text);
        let clean_text = clean_snapshot(&doc, loaded.source_bytes);
        let state = DocState {
            path: path.to_path_buf(),
            doc,
            language,
            ui_mode,
            encoding,
            has_bom,
            native_to_ascii,
            read_only: !observed || !writable,
            large: loaded.large,
            too_large: loaded.too_large,
            editorconfig,
            observed,
            binary: loaded.binary,
            dirty: false,
            can_reload_encoding: true,
            encoding_chosen,
            encoding_unsaved: false,
            disk_mtime: loaded.mtime_ms,
            disk_len: loaded.source_bytes,
            disk_conflict: false,
            external_writes: 0,
            clean_text,
            cached_text: None,
            closed: false,
            uri: None,
        };
        let slot: Slot = Arc::new(Mutex::new(state));
        let st = slot.lock();
        let id = {
            let mut reg = self.registry.lock();
            if Self::lookup(&reg, path).is_some() {
                // Lost a race with a concurrent open of the same file.
                drop(reg);
                drop(st);
                return self.reopen(path).ok_or_else(|| IdeError::internal("document vanished while opening"));
            }
            let id = DocId::next();
            let keys = keys_for(path);
            for k in &keys {
                reg.by_key.insert(k.clone(), id);
            }
            let syncable_path = (!loaded.binary && !in_archive).then(|| path.to_path_buf());
            reg.docs.insert(id, RegEntry { slot: slot.clone(), refs: 1, keys, syncable_path });
            id
        };
        let info = match ipc_text {
            Some(text) => Self::info_with_text(id, &st, text),
            None => Self::info(id, &st),
        };
        if st.observed {
            for o in self.observers() {
                o.opened(&info);
            }
        }
        Ok(info)
    }

    /// Opens (or re-references) a read-only virtual document: contents a
    /// language server provides for a non-`file:` URI. It is keyed by the URI,
    /// never touches the disk and cannot be edited or saved. `encoding` /
    /// `has_bom` describe how the content was decoded (not a guess);
    /// `can_reload_encoding` tells whether [`Documents::replace_virtual`] can
    /// re-decode it ("Reload with Encoding").
    pub fn open_virtual(
        &self,
        uri: &str,
        language: LanguageId,
        text: &str,
        encoding: &str,
        has_bom: bool,
        can_reload_encoding: bool,
    ) -> IdeResult<DocumentInfo> {
        self.open_virtual_from(uri, language, text, encoding, has_bom, can_reload_encoding, None)
    }

    /// Opens a virtual document with the provider of the fetched copy.
    #[allow(clippy::too_many_arguments)]
    pub fn open_virtual_from(
        &self,
        uri: &str,
        language: LanguageId,
        text: &str,
        encoding: &str,
        has_bom: bool,
        can_reload_encoding: bool,
        provider: Option<ServerId>,
    ) -> IdeResult<DocumentInfo> {
        let _operation = self.operations.lock();
        let key = PathBuf::from(uri);
        if let Some(info) = self.reopen(&key) {
            return Ok(info);
        }
        let max_code_insight_bytes = self.max_code_insight_bytes();
        let state = DocState {
            path: key.clone(),
            doc: Document::new(text),
            language,
            ui_mode: None,
            encoding: encoding.into(),
            has_bom,
            native_to_ascii: false,
            read_only: true,
            large: text.len() as u64 > max_code_insight_bytes,
            too_large: false,
            editorconfig: None,
            observed: true,
            binary: false,
            dirty: false,
            can_reload_encoding,
            encoding_chosen: false,
            encoding_unsaved: false,
            disk_mtime: 0.0,
            disk_len: 0,
            disk_conflict: false,
            external_writes: 0,
            clean_text: None,
            cached_text: None,
            closed: false,
            uri: Some(uri.to_owned()),
        };
        let slot: Slot = Arc::new(Mutex::new(state));
        let st = slot.lock();
        let id = {
            let mut reg = self.registry.lock();
            if reg.by_key.contains_key(&key) {
                drop(reg);
                drop(st);
                return self.reopen(&key).ok_or_else(|| IdeError::internal("document vanished while opening"));
            }
            let id = DocId::next();
            reg.by_key.insert(key.clone(), id);
            reg.docs.insert(id, RegEntry { slot: slot.clone(), refs: 1, keys: vec![key], syncable_path: None });
            id
        };
        let info = Self::info(id, &st);
        for o in self.observers() {
            if let Some(provider) = provider {
                o.virtual_opened(&info, provider);
            } else {
                o.opened(&info);
            }
        }
        Ok(info)
    }

    /// Opens (or re-references) an editable buffer without a file behind it:
    /// a new-file tab ("Untitled-1"). Keyed by an `untitled:` URI like virtual
    /// documents, so it never touches the disk until [`Documents::save_as`]
    /// gives it a path (which also re-detects the language). Encoding, BOM and
    /// line ending come from the file defaults. `name` re-references an
    /// existing buffer (`Some("untitled:Untitled-1")`); `None` mints the
    /// first free one.
    pub fn open_untitled(&self, name: Option<&str>) -> IdeResult<DocumentInfo> {
        let _operation = self.operations.lock();
        let key = name.map(PathBuf::from).unwrap_or_else(|| self.next_untitled_key());
        if let Some(info) = self.reopen(&key) {
            return Ok(info);
        }
        self.create_untitled_locked(key, "", false, 1)
    }

    fn create_untitled_locked(&self, key: PathBuf, text: &str, dirty: bool, refs: u32) -> IdeResult<DocumentInfo> {
        let defaults = self.file_defaults();
        let mut doc = Document::new(text);
        doc.set_line_ending(defaults.line_ending);
        let state = DocState {
            path: key.clone(),
            doc,
            language: LanguageId::plain_text(),
            ui_mode: None,
            encoding: defaults.encoding.clone(),
            has_bom: defaults.encoding == "utf-8" && defaults.utf8_bom,
            native_to_ascii: false,
            read_only: false,
            large: false,
            too_large: false,
            editorconfig: None,
            observed: true,
            binary: false,
            dirty,
            can_reload_encoding: false,
            encoding_chosen: false,
            encoding_unsaved: false,
            disk_mtime: 0.0,
            disk_len: 0,
            disk_conflict: false,
            external_writes: 0,
            clean_text: None,
            cached_text: None,
            closed: false,
            uri: Some(key.to_string_lossy().into_owned()),
        };
        let slot: Slot = Arc::new(Mutex::new(state));
        let st = slot.lock();
        let id = {
            let mut reg = self.registry.lock();
            if reg.by_key.contains_key(&key) {
                return Err(IdeError::internal("untitled document key already in use"));
            }
            let id = DocId::next();
            reg.by_key.insert(key.clone(), id);
            reg.docs.insert(id, RegEntry { slot: slot.clone(), refs, keys: vec![key], syncable_path: None });
            id
        };
        let info = Self::info(id, &st);
        for o in self.observers() {
            o.opened(&info);
        }
        Ok(info)
    }

    /// The first free `untitled:Untitled-N` key.
    fn next_untitled_key(&self) -> PathBuf {
        let reg = self.registry.lock();
        let mut n = 1;
        while reg.by_key.contains_key(&PathBuf::from(format!("untitled:Untitled-{n}"))) {
            n += 1;
        }
        PathBuf::from(format!("untitled:Untitled-{n}"))
    }

    fn reopen(&self, path: &Path) -> Option<DocumentInfo> {
        let slot = {
            let mut reg = self.registry.lock();
            let id = Self::lookup(&reg, path)?;
            let entry = reg.docs.get_mut(&id)?;
            entry.refs += 1;
            (id, entry.slot.clone())
        };
        let st = slot.1.lock();
        Some(Self::info(slot.0, &st))
    }

    pub fn close(&self, doc: DocId) {
        let _operation = self.operations.lock();
        let slot = {
            let mut reg = self.registry.lock();
            let Some(entry) = reg.docs.get_mut(&doc) else { return };
            entry.refs = entry.refs.saturating_sub(1);
            if entry.refs > 0 {
                return;
            }
            let entry = reg.docs.remove(&doc).expect("present");
            for k in &entry.keys {
                if reg.by_key.get(k) == Some(&doc) {
                    reg.by_key.remove(k);
                }
            }
            entry.slot
        };
        let mut st = slot.lock();
        st.closed = true;
        // A buffer closed with changes (Don't Save) has nothing left to save.
        self.set_dirty(doc, &mut st, false);
        if st.observed {
            for o in self.observers() {
                o.closed(doc, &st.path);
            }
        }
    }

    /// Releases client-held document references when a remote window disconnects:
    /// clean documents close so external changes on disk are picked up cleanly on
    /// reopen, while dirty buffers remain registered (`refs = 0`) so reconnecting
    /// after a dropped connection keeps unsaved edits without leaking refcounts.
    pub fn release_client_refs(&self) {
        let _operation = self.operations.lock();
        let mut to_close = Vec::new();
        {
            let mut reg = self.registry.lock();
            let ids: Vec<DocId> = reg.docs.keys().copied().collect();
            for id in ids {
                let dirty = reg.docs.get(&id).is_some_and(|e| e.slot.lock().dirty);
                if dirty {
                    if let Some(entry) = reg.docs.get_mut(&id) {
                        entry.refs = 0;
                    }
                } else if let Some(entry) = reg.docs.remove(&id) {
                    for k in &entry.keys {
                        if reg.by_key.get(k) == Some(&id) {
                            reg.by_key.remove(k);
                        }
                    }
                    to_close.push((id, entry.slot));
                }
            }
        }
        let observers = self.observers();
        for (doc, slot) in to_close {
            let mut st = slot.lock();
            st.closed = true;
            if st.observed {
                for o in &observers {
                    o.closed(doc, &st.path);
                }
            }
        }
    }

    fn set_dirty(&self, doc: DocId, st: &mut DocState, dirty: bool) {
        if st.dirty != dirty {
            st.dirty = dirty;
            self.sink.emit(IdeEvent::DocDirty { doc, dirty, version: st.doc.version() });
        }
    }

    fn text_change(&self, st: &DocState, before: Document, origin: EditOrigin) {
        if !st.observed {
            return;
        }
        let old = OnceCell::<String>::new();
        let new = OnceCell::<String>::new();
        for observer in self.observers.read().iter().filter(|o| o.observes_text(&st.path)) {
            observer.text_changed(
                &st.path,
                origin,
                old.get_or_init(|| before.text()),
                new.get_or_init(|| st.doc.text()),
            );
        }
    }

    fn notify_changed(
        &self,
        doc: DocId,
        st: &DocState,
        applied: &[AppliedChange],
        edits: &[ByteEdit],
        provider: Option<ServerId>,
    ) {
        if !st.observed {
            return;
        }
        // Several observers (language servers, linters) may ask for the whole
        // text of the same edit: convert the rope once and hand out copies.
        let text = OnceCell::new();
        let full_text = || text.get_or_init(|| st.doc.text()).clone();
        for o in self.observers() {
            if let Some(provider) = provider {
                o.virtual_reloaded(doc, &st.path, st.doc.version(), applied, &full_text, provider);
            } else {
                o.changed(doc, &st.path, st.doc.version(), applied, &full_text);
            }
            if provider.is_none() || !applied.is_empty() {
                o.edited(doc, st.doc.version(), edits);
            }
        }
    }

    /// Applies an edit from the UI. Returns the new version.
    pub fn edit(&self, doc: DocId, base_version: u32, changes: ChangeSet) -> IdeResult<u32> {
        self.with_doc(doc, |st| {
            if st.read_only {
                tracing::warn!("edit rejected: {} is read-only", st.path.display());
                return Err(read_only_error(&st.path));
            }
            let before = st.doc.clone();
            let (applied, edits) = st.doc.apply_detailed(base_version, &changes).inspect_err(|e| {
                // A stale version is routine (the UI rebases); anything else makes the editor drop the edit.
                if e.kind != ErrorKind::OutOfSync {
                    tracing::warn!("edit of {} rejected: {e}", st.path.display());
                }
            })?;
            let dirty = !st.clean_text.as_ref().is_some_and(|clean| clean.same_text(&st.doc));
            self.set_dirty(doc, st, dirty);
            self.text_change(st, before, EditOrigin::User);
            self.notify_changed(doc, st, &applied, &edits, None);
            Ok(st.doc.version())
        })
    }

    /// Applies a backend-originated edit and emits `IdeEvent::DocPatched`.
    pub fn apply_edits(&self, doc: DocId, edits: &[TextEdit]) -> IdeResult<u32> {
        self.apply_edits_from(doc, edits, EditOrigin::User)
    }

    fn apply_edits_from(&self, doc: DocId, edits: &[TextEdit], origin: EditOrigin) -> IdeResult<u32> {
        self.with_doc(doc, |st| {
            if st.read_only {
                return Err(read_only_error(&st.path));
            }
            if edits.is_empty() {
                return Ok(st.doc.version());
            }
            let base_version = st.doc.version();
            let before = st.doc.clone();
            let (set, applied, bytes) = st.doc.apply_edits_detailed(edits)?;
            self.text_change(st, before, origin);
            self.patched(
                doc,
                st,
                DocumentPatch { base_version, changes: set, applied: &applied, edits: &bytes, workspace_edit: false },
                None,
            );
            self.set_dirty(doc, st, true);
            Ok(st.doc.version())
        })
    }

    /// [`apply_edits`](Self::apply_edits) only if the document is still at
    /// `version` (checked under the document's lock). `Ok(None)` when it
    /// changed since; nothing is applied then.
    pub fn apply_edits_at(&self, doc: DocId, version: u32, edits: &[TextEdit]) -> IdeResult<Option<u32>> {
        self.versioned_edits(doc, version, edits, false)
    }

    /// [`apply_edits_at`](Self::apply_edits_at) for a background caller (a plugin
    /// event, not a command in the editor): the editor gets no Undo entry for it,
    /// and it isn't reported back as a local change.
    pub fn apply_background_edits_at(&self, doc: DocId, version: u32, edits: &[TextEdit]) -> IdeResult<Option<u32>> {
        self.versioned_edits(doc, version, edits, true)
    }

    fn versioned_edits(
        &self,
        doc: DocId,
        version: u32,
        edits: &[TextEdit],
        background: bool,
    ) -> IdeResult<Option<u32>> {
        self.with_doc(doc, |st| {
            if st.doc.version() != version {
                return Ok(None);
            }
            if st.read_only {
                return Err(read_only_error(&st.path));
            }
            if edits.is_empty() {
                return Ok(Some(version));
            }
            let before = st.doc.clone();
            let (set, applied, bytes) = st.doc.apply_edits_detailed(edits)?;
            self.text_change(st, before, EditOrigin::User);
            self.patched(
                doc,
                st,
                DocumentPatch {
                    base_version: version,
                    changes: set,
                    applied: &applied,
                    edits: &bytes,
                    workspace_edit: background,
                },
                None,
            );
            self.set_dirty(doc, st, true);
            Ok(Some(st.doc.version()))
        })
    }

    fn patched(&self, doc: DocId, st: &DocState, patch: DocumentPatch<'_>, provider: Option<ServerId>) {
        self.notify_changed(doc, st, patch.applied, patch.edits, provider);
        self.sink.emit(IdeEvent::DocPatched {
            doc,
            base_version: patch.base_version,
            version: st.doc.version(),
            changes: patch.changes.changes,
            workspace_edit: patch.workspace_edit
                || self.workspace_edit_active.load(std::sync::atomic::Ordering::Relaxed),
        });
    }

    /// Minimal-diff replacement; no event when the text is unchanged.
    fn replace_locked(&self, doc: DocId, st: &mut DocState, text: &str) -> IdeResult<bool> {
        self.replace_locked_from(doc, st, text, None, EditOrigin::Disk)
    }

    fn replace_locked_from(
        &self,
        doc: DocId,
        st: &mut DocState,
        text: &str,
        provider: Option<ServerId>,
        origin: EditOrigin,
    ) -> IdeResult<bool> {
        let set = st.doc.diff(text);
        if set.changes.is_empty() {
            if provider.is_some() {
                self.notify_changed(doc, st, &[], &[], provider);
            }
            return Ok(false);
        }
        let base_version = st.doc.version();
        let before = st.doc.clone();
        let (applied, edits) = st.doc.apply_detailed(base_version, &set)?;
        self.text_change(st, before, origin);
        self.patched(
            doc,
            st,
            DocumentPatch { base_version, changes: set, applied: &applied, edits: &edits, workspace_edit: false },
            provider,
        );
        Ok(true)
    }

    /// Replaces the whole text (minimal diff) and emits `IdeEvent::DocPatched`.
    pub fn replace_all(&self, doc: DocId, text: &str) -> IdeResult<u32> {
        self.with_doc(doc, |st| {
            if st.read_only {
                return Err(read_only_error(&st.path));
            }
            if self.replace_locked_from(doc, st, text, None, EditOrigin::User)? {
                self.set_dirty(doc, st, true);
            }
            Ok(st.doc.version())
        })
    }

    /// Writes the document with its original encoding, BOM and line ending.
    /// A clean document is not rewritten.
    pub fn save(&self, doc: DocId) -> IdeResult<()> {
        self.save_document(doc, false).map(|_| ())
    }

    /// [`save`](Self::save), or [`autosave`](Self::autosave) with `autosave`, giving the bytes
    /// written; `None` when nothing was.
    pub fn save_written(&self, doc: DocId, autosave: bool) -> IdeResult<(bool, Option<Vec<u8>>)> {
        self.save_document(doc, autosave)
    }

    /// An automatic save (switching tabs, the window losing focus): `false` when the file changed
    /// on disk after this buffer was edited, which only an explicit save may overwrite.
    pub fn autosave(&self, doc: DocId) -> IdeResult<bool> {
        Ok(self.save_document(doc, true)?.0)
    }

    /// Checks under `operations`, then writes, records the save and notifies observers holding only
    /// the document lock, so edits of other documents can proceed meanwhile.
    fn save_document(&self, doc: DocId, autosave: bool) -> IdeResult<(bool, Option<Vec<u8>>)> {
        let slot;
        let mut st;
        {
            let _operation = self.operations.lock();
            slot = self.slot(doc)?;
            st = slot.lock();
            if st.closed {
                return Err(IdeError::not_found(format!("document {doc} is not open")));
            }
            if autosave {
                self.check_disk_conflict(doc, &mut st);
                if st.dirty && st.disk_conflict {
                    return Ok((false, None));
                }
            }
            if !st.dirty || st.uri.is_some() {
                return Ok((true, None));
            }
        }
        self.wait_save_io_block();
        let written = self.write(doc, &mut st)?;
        Ok((true, written))
    }

    /// An unsaved buffer whose file another program wrote or deleted: the watcher event may not
    /// have arrived yet, so check the file now. A deletion is only noticed here (the watcher
    /// passes documents created and modified paths only), and must not be recreated by autosave.
    fn check_disk_conflict(&self, doc: DocId, st: &mut DocState) {
        if st.dirty && !st.disk_conflict && st.uri.is_none() {
            match std::fs::metadata(&st.path) {
                Ok(meta) if st.changed_on_disk(&meta) => self.disk_conflict(doc, st, Some(&meta)),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => self.disk_conflict(doc, st, None),
                _ => {}
            }
        }
    }

    /// `meta`: the file's new state, `None` when it no longer exists.
    fn disk_conflict(&self, doc: DocId, st: &mut DocState, meta: Option<&std::fs::Metadata>) {
        if let Some(meta) = meta {
            st.disk_mtime = ide_vfs::mtime_ms(meta);
            st.disk_len = meta.len();
        }
        st.disk_conflict = true;
        st.external_writes += 1;
        // The text read before no longer matches the file: undoing back to it is not clean.
        st.clean_text = None;
        self.sink.emit(IdeEvent::DocDiskConflict {
            doc,
            path: st.path.to_string_lossy().into_owned(),
            deleted: meta.is_none(),
        });
    }

    /// The bytes written, `None` when the document needed no save.
    fn write(&self, doc: DocId, st: &mut DocState) -> IdeResult<Option<Vec<u8>>> {
        {
            if !st.dirty || st.uri.is_some() {
                return Ok(None);
            }
            let (mtime, bytes) = Self::save_buffer(st, &st.path)?;
            self.closed_file_text.lock().remove(&absolute(&st.path));
            st.synced(mtime, disk_len(&st.path));
            self.set_dirty(doc, st, false);
            if st.observed {
                let text = st.doc.text();
                for o in self.observers() {
                    o.saved(doc, &st.path, &text, &bytes);
                }
            }
            Ok(Some(bytes))
        }
    }

    /// Writes the current buffer with its encoding, BOM, line ending and file-type conversion.
    /// Returns the new mtime and the bytes the file holds after the save.
    fn save_buffer(st: &DocState, target: &Path) -> IdeResult<(f64, Vec<u8>)> {
        if st.native_to_ascii {
            ide_vfs::save_properties_text(target, &st.doc.text_for_save())
        } else {
            let bytes = st.bytes_for_save(&st.doc)?;
            Ok((ide_vfs::save_file(target, &bytes)?, bytes))
        }
    }

    /// [`save_buffer`](Self::save_buffer), creating missing parent folders.
    fn write_to(st: &DocState, target: &Path) -> IdeResult<(f64, Vec<u8>)> {
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent)?;
        }
        Self::save_buffer(st, target)
    }

    /// Save As for an untitled buffer: writes it to `target` (creating missing
    /// parent folders) and turns it into a regular file document — the buffer
    /// keeps its identity (undo history, version), the registry is re-keyed and
    /// the language is re-detected from the new path. The target path must not
    /// be open as another document.
    pub fn save_as(&self, doc: DocId, target: &Path) -> IdeResult<DocumentInfo> {
        let _operation = self.operations.lock();
        // The caller picks a real file path; an `untitled:` key is never one
        // (and must not be resolved against the working directory either).
        if is_untitled(target) {
            return Err(IdeError::invalid("cannot save over an untitled buffer"));
        }
        let target = absolute(target);
        {
            let reg = self.registry.lock();
            if let Some(other) = Self::lookup(&reg, &target)
                && other != doc
            {
                return Err(IdeError::invalid(format!("{} is already open", target.display())));
            }
        }
        self.with_doc(doc, |st| {
            if st.uri.is_none() || !is_untitled(&st.path) {
                return Err(IdeError::invalid("only an untitled document can be saved to a new path"));
            }
            let (mtime, bytes) = Self::write_to(st, &target)?;
            self.closed_file_text.lock().remove(&target);
            // Re-key the registry before anyone opens the new path in parallel.
            let keys = keys_for(&target);
            {
                let mut reg = self.registry.lock();
                let old_keys = match reg.docs.get_mut(&doc) {
                    Some(entry) => std::mem::take(&mut entry.keys),
                    None => return Err(IdeError::not_found("document closed while saving")),
                };
                for k in &old_keys {
                    if reg.by_key.get(k) == Some(&doc) {
                        reg.by_key.remove(k);
                    }
                }
                for k in &keys {
                    reg.by_key.insert(k.clone(), doc);
                }
                if let Some(entry) = reg.docs.get_mut(&doc) {
                    entry.keys = keys;
                    entry.syncable_path = (!ide_vfs::is_archive_path(&target)).then(|| target.clone());
                }
            }
            let old_path = std::mem::replace(&mut st.path, target.clone());
            st.uri = None;
            let defaults = self.file_defaults();
            let first_line = st.doc.text();
            let first_line = first_line.lines().next();
            let language = (self.detect_language)(&st.path, first_line);
            let ui_mode = (self.detect_ui_mode)(&st.path, &language);
            let language_changed = language != st.language;
            st.language = language.clone();
            st.ui_mode = ui_mode;
            st.editorconfig = if defaults.editorconfig { self.editorconfig.resolve(&st.path) } else { None };
            st.native_to_ascii = defaults.native_to_ascii_for(&st.path);
            st.synced(mtime, disk_len(&st.path));
            self.set_dirty(doc, st, false);
            let info = Self::info(doc, st);
            if st.observed {
                for o in self.observers() {
                    o.closed(doc, &old_path);
                    o.opened(&info);
                    o.saved(doc, &st.path, &st.doc.text(), &bytes);
                }
            }
            if language_changed {
                self.sink.emit(IdeEvent::DocLanguage { doc, language, ui_mode: st.ui_mode.clone() });
            }
            Ok(info)
        })
    }

    /// Copies the document without changing the source: an unmodified one as its file's bytes, as a
    /// closed file is copied, one with unsaved changes as its buffer. An existing target is never overwritten.
    pub fn copy_as(&self, doc: DocId, target: &Path) -> IdeResult<bool> {
        // Keep the operation lock across the target check and write so opening cannot race the copy.
        let _operation = self.operations.lock();
        if is_untitled(target) {
            return Err(IdeError::invalid("cannot copy over an untitled buffer"));
        }
        let target = absolute(target);
        {
            let reg = self.registry.lock();
            match Self::lookup(&reg, &target) {
                Some(other) if other != doc => {
                    return Err(IdeError::invalid(format!("{} is already open", target.display())));
                }
                Some(_) => return Ok(false),
                None => {}
            }
        }
        let slot = self.slot(doc)?;
        let st = slot.lock();
        if st.closed {
            return Err(IdeError::not_found(format!("document {doc} is not open")));
        }
        if st.uri.is_some() || ide_vfs::is_archive_path(&st.path) {
            return Err(IdeError::invalid("only a file document can be copied to a new path"));
        }
        // Claims the name, so whatever exists there is refused; `write_to` would replace it.
        ide_vfs::create_file(&target)?;
        // Re-encoding a clean buffer would unify mixed line endings and empty a binary file opened as text.
        let copied = if st.dirty || st.disk_conflict || !st.path.is_file() {
            Self::write_to(&st, &target).map(|_| ())
        } else {
            std::fs::copy(&st.path, &target).map(|_| ()).map_err(IdeError::from)
        };
        copied.inspect_err(|_| {
            let _ = std::fs::remove_file(&target);
        })?;
        self.closed_file_text.lock().remove(&target);
        Ok(true)
    }

    /// Whether any open document still has unsaved edits.
    ///
    /// Slots are locked only after the registry lock is dropped. `save_as` holds a slot and then
    /// locks the registry, so the opposite order deadlocks.
    pub fn has_unsaved_changes(&self) -> bool {
        let slots: Vec<Slot> = {
            let reg = self.registry.lock();
            reg.docs.values().map(|e| e.slot.clone()).collect()
        };
        slots.iter().any(|slot| slot.lock().dirty)
    }

    /// Saves every dirty document; reports the first failure after trying all.
    pub fn save_all(&self) -> IdeResult<()> {
        let ids: Vec<DocId> = self.registry.lock().docs.keys().copied().collect();
        let mut first_err = None;
        for id in ids {
            match self.save(id) {
                Ok(()) => {}
                Err(e) if e.kind == ErrorKind::NotFound && self.slot(id).is_err() => {} // closed meanwhile
                Err(e) => {
                    tracing::warn!("save {id}: {e}");
                    first_err.get_or_insert(e);
                }
            }
        }
        first_err.map_or(Ok(()), Err)
    }

    /// Full snapshot for resync after `OutOfSync`.
    pub fn snapshot(&self, doc: DocId) -> IdeResult<DocumentInfo> {
        self.with_doc(doc, |st| Ok(Self::info(doc, st)))
    }

    /// Text, version and language only (cheaper than [`Documents::snapshot`]).
    pub fn text_snapshot(&self, doc: DocId) -> IdeResult<TextSnapshot> {
        self.with_doc(doc, |st| {
            Ok(TextSnapshot {
                version: st.doc.version(),
                language: st.language.clone(),
                large: st.large,
                text: st.doc.text(),
            })
        })
    }

    /// Like [`Documents::text_snapshot`], but the text is cached per document version and
    /// handed out as a shared `Arc`, so the burst of outline/folding/facts commands after one
    /// edit copies the rope at most once. Documents above `TEXT_CACHE_LIMIT` are built fresh
    /// and not retained.
    pub fn text_view(&self, doc: DocId) -> IdeResult<TextView> {
        self.with_doc(doc, |st| {
            let version = st.doc.version();
            if let Some((cached_version, text)) = &st.cached_text
                && *cached_version == version
            {
                return Ok(TextView {
                    version,
                    language: st.language.clone(),
                    large: st.large,
                    text: Arc::clone(text),
                });
            }
            let text = Arc::new(st.doc.text());
            if !st.large && text.len() <= TEXT_CACHE_LIMIT {
                st.cached_text = Some((version, Arc::clone(&text)));
            } else {
                st.cached_text = None;
            }
            Ok(TextView { version, language: st.language.clone(), large: st.large, text })
        })
    }

    pub fn by_path(&self, path: &Path) -> Option<DocId> {
        {
            let reg = self.registry.lock();
            if let Some(id) = reg.by_key.get(path) {
                return Some(*id);
            }
            if reg.docs.is_empty() {
                return None;
            }
        }
        let canonical = canonicalize_document_path(path);
        let reg = self.registry.lock();
        if let Some(id) = reg.by_key.get(path) {
            return Some(*id);
        }
        canonical.ok().and_then(|c| (c != path).then(|| reg.by_key.get(&c).copied()).flatten())
    }

    /// Current text of an open document; `None` if not open (callers read disk).
    pub fn text_of(&self, path: &Path) -> Option<String> {
        let id = self.by_path(path)?;
        self.with_doc(id, |st| Ok(st.doc.text())).ok()
    }

    /// Search overlays include closed properties files when their disk spelling
    /// differs from the text that opening the document would display.
    pub fn search_text_of(&self, path: &Path) -> Option<String> {
        self.search_text_at(path).map(|(text, _)| text)
    }

    /// [`Self::search_text_of`], and for an open document its id and the version of the text.
    pub fn search_text_at(&self, path: &Path) -> Option<(String, Option<(DocId, u32)>)> {
        if let Some(id) = self.by_path(path)
            && let Ok((text, version)) = self.with_doc(id, |st| Ok((st.doc.text(), st.doc.version())))
        {
            return Some((text, Some((id, version))));
        }
        // Closed files skip a second `by_path`; conversion comes from defaults.
        if !self.file_defaults().native_to_ascii_for(path) {
            return None;
        }
        let loaded = self.load_file(path).ok()?;
        (!loaded.binary && !loaded.too_large)
            .then(|| (ide_text::normalize_line_endings(&loaded.text).into_owned(), None))
    }

    /// Toggle Read-only Attribute: sets the file's writable bit and, when the
    /// file is open, whether its document accepts edits. Returns the resulting
    /// read-only state.
    pub fn set_writable(&self, path: &Path, writable: bool) -> IdeResult<bool> {
        let open = self.by_path(path);
        if let Some(id) = open
            && self.with_doc(id, |st| Ok(st.uri.is_some()))?
        {
            return Err(IdeError::invalid("library documents are always read-only"));
        }
        ide_vfs::set_writable(path, writable)?;
        match open {
            Some(id) => self.with_doc(id, |st| {
                st.read_only = !st.observed || !writable;
                Ok(st.read_only)
            }),
            None => Ok(!writable),
        }
    }

    /// The text an edit of the file at `path` starts from: its unsaved buffer's, else the
    /// file's. Fails for anything but a regular file, and for an unsaved buffer whose file
    /// changed underneath, which has no single current text.
    pub fn current_text(&self, path: &Path) -> IdeResult<String> {
        let stale = || IdeError::new(ErrorKind::OutOfSync, format!("{} changed on disk", path.display()));
        if !std::fs::symlink_metadata(path).is_ok_and(|m| m.is_file()) {
            return Err(stale());
        }
        // Read without opening or closing anything: a buffer kept for a disconnected client has
        // no reference, and closing after a read would drop it with its unsaved text.
        match self.by_path(path) {
            Some(id) => self.with_doc(id, |state| {
                self.check_disk_conflict(id, state);
                if state.dirty && state.disk_conflict {
                    return Err(stale());
                }
                Ok(state.doc.text())
            }),
            None => Ok(self.as_opened(path)?.doc.text()),
        }
    }

    /// The bytes saving `text`, with `\n` line breaks, would put in the file of `path`: in the
    /// encoding, with the BOM and the line endings its document has, or would open with. `None`
    /// when that cannot be told. Only reads: no document is opened, referenced or closed.
    pub fn bytes_as_saved(&self, path: &Path, text: &str) -> Option<Vec<u8>> {
        if !std::fs::symlink_metadata(path).is_ok_and(|m| m.is_file()) {
            return None;
        }
        let encode = |line_ending: LineEnding, encoding: &str, has_bom: bool, native_to_ascii: bool| {
            let text = text.replace('\n', line_ending.as_str());
            Ok(if native_to_ascii {
                ide_vfs::encode_properties_ascii(&text).into_bytes()
            } else {
                ide_vfs::encode(&text, encoding, has_bom)?
            })
        };
        let bytes: IdeResult<Vec<u8>> = match self.by_path(path) {
            Some(id) => {
                self.with_doc(id, |st| encode(st.doc.line_ending(), &st.encoding, st.has_bom, st.native_to_ascii))
            }
            None => self.as_opened(path).and_then(|opened| {
                if opened.loaded.binary {
                    return Err(IdeError::invalid("binary file"));
                }
                encode(opened.doc.line_ending(), &opened.encoding, opened.has_bom, opened.native_to_ascii)
            }),
        };
        bytes.ok()
    }

    /// Whether the document has unsaved changes.
    pub fn is_dirty(&self, doc: DocId) -> IdeResult<bool> {
        self.with_doc(doc, |st| Ok(st.dirty))
    }

    /// Path and version for navigation queries, without copying document text.
    pub fn identity(&self, doc: DocId) -> IdeResult<(PathBuf, u32)> {
        self.with_doc(doc, |st| Ok((st.path.clone(), st.doc.version())))
    }

    /// Current generation without copying the document text.
    pub fn version(&self, doc: DocId) -> IdeResult<u32> {
        self.with_doc(doc, |st| Ok(st.doc.version()))
    }

    /// Language of an open document, without copying its text.
    pub fn language(&self, doc: DocId) -> IdeResult<LanguageId> {
        self.with_doc(doc, |st| Ok(st.language.clone()))
    }

    /// One line of an open document, without copying its text.
    pub fn line(&self, doc: DocId, line: u32) -> IdeResult<Option<String>> {
        self.with_doc(doc, |st| Ok(st.doc.line(line)))
    }

    /// Ids of all open documents.
    pub fn open_documents(&self) -> Vec<DocId> {
        self.registry.lock().docs.keys().copied().collect()
    }

    /// Detects the language and UI mode of every open file again (file type
    /// associations changed, a framework's root marker appeared or went). A
    /// document whose language or mode changes is reported as
    /// [`IdeEvent::DocLanguage`]; one whose language changes is also reopened
    /// for the observers, so it moves to the matching language servers and
    /// syntax tree. Returns the changed documents.
    pub fn redetect_languages(&self) -> Vec<DocId> {
        let _operation = self.operations.lock();
        let slots: Vec<(DocId, Slot)> = self.registry.lock().docs.iter().map(|(id, e)| (*id, e.slot.clone())).collect();
        let mut changed = Vec::new();
        for (id, slot) in slots {
            let mut st = slot.lock();
            if st.closed || st.uri.is_some() {
                continue;
            }
            let text = st.doc.text();
            let language = (self.detect_language)(&st.path, text.lines().next());
            let ui_mode = (self.detect_ui_mode)(&st.path, &language);
            if language == st.language && ui_mode == st.ui_mode {
                continue;
            }
            st.ui_mode = ui_mode;
            if language != st.language {
                st.language = language.clone();
                if st.observed {
                    let info = Self::info_with_text(id, &st, text);
                    for o in self.observers() {
                        o.closed(id, &st.path);
                        o.opened(&info);
                    }
                }
            }
            self.sink.emit(IdeEvent::DocLanguage { doc: id, language, ui_mode: st.ui_mode.clone() });
            changed.push(id);
        }
        changed
    }

    /// Changes the line ending used on save; marks the document dirty.
    pub fn set_line_ending(&self, doc: DocId, le: LineEnding) -> IdeResult<()> {
        self.with_doc(doc, |st| {
            if st.doc.line_ending() == le {
                return Ok(());
            }
            if st.read_only {
                return Err(read_only_error(&st.path));
            }
            st.doc.set_line_ending(le);
            st.clean_text = None;
            self.set_dirty(doc, st, true);
            Ok(())
        })
    }

    /// Changes the document's encoding. `reload`: re-decode the file on disk with
    /// it (refused while there are unsaved changes); otherwise convert: the text
    /// is kept and the next save writes it in the new encoding.
    pub fn set_encoding(&self, doc: DocId, encoding: &str, reload: bool) -> IdeResult<DocumentEncoding> {
        self.with_doc(doc, |st| {
            if st.uri.is_some() && !is_untitled(&st.path) {
                return Err(read_only_error(&st.path));
            }
            if reload && st.uri.is_some() {
                return Err(IdeError::invalid("save the file before reloading it with another encoding"));
            }
            ide_vfs::encode("", encoding, false)?;
            if reload {
                if st.dirty {
                    return Err(IdeError::invalid("save or revert the unsaved changes before reloading"));
                }
                let defaults = self.file_defaults();
                let enabled = defaults.native_to_ascii_for(&st.path);
                let before = Self::encoding_state(st);
                let loaded = Self::load_as(&st.path, encoding, enabled)?;
                st.native_to_ascii = enabled;
                st.encoding = loaded.encoding.clone();
                st.encoding_chosen = true;
                st.has_bom = loaded.has_bom;
                self.take_disk_text(doc, st, &loaded, before)?;
                return Ok(DocumentEncoding { encoding: st.encoding.clone(), has_bom: st.has_bom });
            }
            if st.read_only {
                return Err(read_only_error(&st.path));
            }
            let utf16 = encoding.starts_with("utf-16");
            let has_bom = utf16 || (st.has_bom && encoding == "utf-8");
            // Fails (with the offending character) when the text is not representable.
            if !st.native_to_ascii {
                ide_vfs::encode(&st.doc.text_for_save(), encoding, has_bom)?;
            }
            st.encoding = encoding.to_owned();
            st.encoding_chosen = true;
            st.has_bom = has_bom;
            st.clean_text = None;
            self.set_dirty(doc, st, true);
            Ok(DocumentEncoding { encoding: st.encoding.clone(), has_bom: st.has_bom })
        })
    }

    /// Whether the encoding the user chose for `doc` is still to reach its file: the text was
    /// converted and not saved. It is then reported by [`Documents::take_saved_encodings`]
    /// once a save has written it.
    pub fn keep_encoding_when_saved(&self, doc: DocId) -> IdeResult<bool> {
        self.with_doc(doc, |st| {
            st.encoding_unsaved = st.dirty;
            Ok(st.dirty)
        })
    }

    /// The files saved in the encoding their text was converted to since
    /// [`Documents::keep_encoding_when_saved`], with that encoding. Each is reported once.
    pub fn take_saved_encodings(&self) -> Vec<(PathBuf, String)> {
        let ids: Vec<DocId> = self.registry.lock().docs.keys().copied().collect();
        let saved = |id| {
            self.with_doc(id, |st| {
                let saved = st.encoding_unsaved && !st.dirty;
                st.encoding_unsaved &= st.dirty;
                Ok(saved.then(|| (st.path.clone(), st.encoding.clone())))
            })
        };
        ids.into_iter().filter_map(|id| saved(id).ok().flatten()).collect()
    }

    /// The encoding, BOM and line ending the editor shows for a document.
    fn encoding_state(st: &DocState) -> (String, bool, LineEnding) {
        (st.encoding.clone(), st.has_bom, st.doc.line_ending())
    }

    /// The editor reads these at open; no reply carries a change made by a reload back, so
    /// tell it when `before` no longer holds.
    fn announce_encoding(&self, doc: DocId, st: &DocState, before: (String, bool, LineEnding)) {
        if before != Self::encoding_state(st) {
            self.sink.emit(IdeEvent::DocEncoding {
                doc,
                encoding: st.encoding.clone(),
                has_bom: st.has_bom,
                line_ending: st.doc.line_ending().name().to_owned(),
            });
        }
    }

    /// Another program can make the file read-only or writable without touching its text or
    /// stamp (`chmod`, a VCS sync). Binary, too large and archive documents stay read-only.
    fn follow_read_only(&self, doc: DocId, st: &mut DocState, meta: &std::fs::Metadata) {
        let read_only = !st.observed || meta.permissions().readonly();
        if read_only != st.read_only {
            st.read_only = read_only;
            self.sink.emit(IdeEvent::DocReadOnly { doc, read_only });
        }
    }

    /// The buffer takes its file's text, just read from disk again, with the line separator found
    /// in it (`.editorconfig`'s when it sets one) and the file's read-only state. `before`: what
    /// the editor shows, for `announce_encoding`.
    fn take_disk_text(
        &self,
        doc: DocId,
        st: &mut DocState,
        loaded: &ide_vfs::LoadedText,
        before: (String, bool, LineEnding),
    ) -> IdeResult<()> {
        let ec_eol = st.editorconfig.as_ref().and_then(|ec| ec.end_of_line);
        // Text without a line break has no separator to find: the buffer keeps its own, which for
        // an empty file came from the settings.
        let found = loaded.text.contains(['\n', '\r']).then(|| LineEnding::detect(&loaded.text));
        if let Some(le) = ec_eol.or(found) {
            st.doc.set_line_ending(le);
        }
        self.replace_locked(doc, st, &loaded.text)?;
        st.synced(loaded.mtime_ms, loaded.source_bytes);
        // Reloading is not an edit: the buffer matches the file again.
        self.set_dirty(doc, st, false);
        self.announce_encoding(doc, st, before);
        if let Ok(meta) = std::fs::metadata(&st.path) {
            self.follow_read_only(doc, st, &meta);
        }
        Ok(())
    }

    /// Load Changes from Disk: drops the buffer's unsaved changes and reads its file again in
    /// the buffer's encoding, after the file changed on disk (`IdeEvent::DocDiskConflict`).
    pub fn discard_and_reload(&self, doc: DocId) -> IdeResult<()> {
        self.with_doc(doc, |st| {
            if st.uri.is_some() || st.binary {
                return Err(IdeError::invalid("only a file's text can be reloaded from disk"));
            }
            let before = Self::encoding_state(st);
            let loaded = Self::load_as(&st.path, &st.encoding, st.native_to_ascii)?;
            st.has_bom = loaded.has_bom;
            st.encoding_unsaved = false;
            self.take_disk_text(doc, st, &loaded, before)
        })
    }

    /// The URI of a virtual document, or `None` for a file-backed one.
    pub fn virtual_uri(&self, doc: DocId) -> IdeResult<Option<String>> {
        self.with_doc(doc, |st| Ok(st.uri.clone()))
    }

    /// Whether this is an untitled (new-file) buffer: editable, no file behind
    /// it until [`Documents::save_as`].
    pub fn is_untitled(&self, doc: DocId) -> IdeResult<bool> {
        self.with_doc(doc, |st| Ok(is_untitled(&st.path)))
    }

    /// The open untitled buffers as `(key, text, dirty)`, for the last window
    /// to carry when it leaves the project's document registry.
    pub fn untitled_buffers(&self) -> Vec<(String, String, bool)> {
        let slots: Vec<Slot> = self.registry.lock().docs.values().map(|e| e.slot.clone()).collect();
        let mut out = Vec::new();
        for slot in slots {
            let st = slot.lock();
            if !st.closed && is_untitled(&st.path) {
                out.push((st.path.to_string_lossy().into_owned(), st.doc.text(), st.dirty));
            }
        }
        out
    }

    /// Recreates an untitled buffer carried over from the window's previous
    /// project. Returns the key to reopen, allocating a fresh name on collision.
    pub fn restore_untitled_buffer(&self, key: &str, text: &str, dirty: bool) -> IdeResult<String> {
        let _operation = self.operations.lock();
        let preferred = PathBuf::from(key);
        let actual =
            if self.registry.lock().by_key.contains_key(&preferred) { self.next_untitled_key() } else { preferred };
        // The tab acquires the first reference when it reopens this key.
        let key = actual.to_string_lossy().into_owned();
        self.create_untitled_locked(actual, text, dirty, 0)?;
        Ok(key)
    }

    /// Re-decoded content of a virtual document ("Reload with Encoding"):
    /// replaces the text and the encoding label, keeping the document
    /// read-only and clean. The caller re-reads the origin (archive entry,
    /// language server, Git blob) with the chosen encoding first.
    pub fn replace_virtual(
        &self,
        doc: DocId,
        text: &str,
        encoding: &str,
        has_bom: bool,
    ) -> IdeResult<DocumentEncoding> {
        self.replace_virtual_from(doc, text, encoding, has_bom, None)
    }

    /// Replaces a virtual document and reports its text provider within the same document lock.
    pub fn replace_virtual_from(
        &self,
        doc: DocId,
        text: &str,
        encoding: &str,
        has_bom: bool,
        provider: Option<ServerId>,
    ) -> IdeResult<DocumentEncoding> {
        self.replace_virtual_from_if(doc, text, encoding, has_bom, provider, || true)
    }

    /// Checks the replacement condition while holding the document lock.
    pub fn replace_virtual_from_if(
        &self,
        doc: DocId,
        text: &str,
        encoding: &str,
        has_bom: bool,
        provider: Option<ServerId>,
        replace: impl FnOnce() -> bool,
    ) -> IdeResult<DocumentEncoding> {
        self.with_doc(doc, |st| {
            if st.uri.is_none() {
                return Err(IdeError::invalid("not a virtual document"));
            }
            if !replace() {
                return Err(IdeError::cancelled());
            }
            self.replace_virtual_locked(doc, st, text, encoding, has_bom, provider)
        })
    }

    /// "Reload with Encoding" of a virtual document: [`Self::replace_virtual_from`], and the
    /// encoding stays the user's choice when the document is read from its origin again.
    pub fn reload_virtual_with_encoding(
        &self,
        doc: DocId,
        text: &str,
        encoding: &str,
        has_bom: bool,
        provider: Option<ServerId>,
    ) -> IdeResult<DocumentEncoding> {
        self.with_doc(doc, |st| {
            if st.uri.is_none() {
                return Err(IdeError::invalid("not a virtual document"));
            }
            let reloaded = self.replace_virtual_locked(doc, st, text, encoding, has_bom, provider)?;
            st.encoding_chosen = true;
            Ok(reloaded)
        })
    }

    /// The encoding the user chose for `doc` ("Reload with Encoding"), `None` when it was detected.
    pub fn chosen_encoding(&self, doc: DocId) -> IdeResult<Option<String>> {
        self.with_doc(doc, |st| Ok(st.encoding_chosen.then(|| st.encoding.clone())))
    }

    /// A virtual document's origin read again (a Git revision that moved): takes `text`,
    /// `encoding`, the BOM and the line ending found in `text` when any of them differs, and
    /// tells the editor about a changed encoding, BOM or line ending (`DocEncoding`). `chosen`
    /// is the encoding the text was read in as the user's choice ([`Self::chosen_encoding`]);
    /// refused when that is no longer the document's choice, or when `proceed` says no.
    /// Returns whether anything changed.
    pub fn replace_virtual_if_changed(
        &self,
        doc: DocId,
        text: &str,
        encoding: &str,
        has_bom: bool,
        chosen: Option<&str>,
        proceed: impl FnOnce() -> bool,
    ) -> IdeResult<bool> {
        self.with_doc(doc, |st| {
            if st.uri.is_none() {
                return Err(IdeError::invalid("not a virtual document"));
            }
            if !proceed() || (st.encoding_chosen && chosen != Some(st.encoding.as_str())) {
                return Err(IdeError::cancelled());
            }
            if st.encoding == encoding
                && st.has_bom == has_bom
                && st.doc.line_ending() == LineEnding::detect(text)
                && st.doc.text() == ide_text::normalize_line_endings(text)
            {
                return Ok(false);
            }
            let before = Self::encoding_state(st);
            self.replace_virtual_locked(doc, st, text, encoding, has_bom, None)?;
            self.announce_encoding(doc, st, before);
            Ok(true)
        })
    }

    fn replace_virtual_locked(
        &self,
        doc: DocId,
        st: &mut DocState,
        text: &str,
        encoding: &str,
        has_bom: bool,
        provider: Option<ServerId>,
    ) -> IdeResult<DocumentEncoding> {
        ide_vfs::encode("", encoding, false)?;
        st.doc.set_line_ending(LineEnding::detect(text));
        self.replace_locked_from(doc, st, text, provider, EditOrigin::Disk)?;
        st.encoding = encoding.to_owned();
        st.has_bom = has_bom;
        // Reloading is not an edit: the buffer matches its source again.
        self.set_dirty(doc, st, false);
        Ok(DocumentEncoding { encoding: st.encoding.clone(), has_bom: st.has_bom })
    }

    /// Adds or removes the BOM on a UTF-8 document; the change is written on save.
    pub fn set_bom(&self, doc: DocId, has_bom: bool) -> IdeResult<DocumentEncoding> {
        self.with_doc(doc, |st| {
            if st.read_only || (st.uri.is_some() && !is_untitled(&st.path)) {
                return Err(read_only_error(&st.path));
            }
            if st.encoding != "utf-8" || st.native_to_ascii {
                return Err(IdeError::invalid("the BOM can only be changed for UTF-8 documents"));
            }
            if st.has_bom != has_bom {
                st.has_bom = has_bom;
                st.clean_text = None;
                self.set_dirty(doc, st, true);
            }
            Ok(DocumentEncoding { encoding: st.encoding.clone(), has_bom: st.has_bom })
        })
    }

    /// Re-checks open file buffers, including files outside the watched roots.
    /// Call from a blocking worker; unchanged files only need their metadata.
    pub fn sync_from_disk(&self) {
        self.sync_open_documents(false, |_| true);
    }

    /// Refreshes clean buffers after an IDE operation rewrites files. Such an
    /// operation can preserve both file length and the timestamp's millisecond.
    /// The open document's selected codec is retained.
    pub fn sync_after_disk_change(&self) {
        self.sync_open_documents(true, |_| true);
    }

    /// Whether any open disk-backed text document is outside `is_watched`.
    /// In-memory check only: locks the registry, never individual document slots or disk.
    pub fn has_unwatched_documents(&self, is_watched: impl Fn(&Path) -> bool) -> bool {
        self.registry
            .lock()
            .docs
            .values()
            .filter_map(|entry| entry.syncable_path.as_deref())
            .any(|path| !is_watched(path))
    }

    /// Checks only open files not covered by a document watcher, for example
    /// dependency sources or generated files in excluded build folders.
    pub fn sync_unwatched_from_disk(&self, is_watched: impl Fn(&Path) -> bool) {
        self.sync_open_documents(false, |path| !is_watched(path));
    }

    /// A file watcher dropped events: re-checks the open files it covers (under the path they
    /// were opened with or its canonical form) the way their own events would have, so a
    /// matching `(mtime, length)` stamp is not trusted.
    pub fn on_events_dropped(&self, covers: impl Fn(&Path) -> bool) {
        self.clear_closed_file_text();
        let paths: Vec<PathBuf> = self
            .registry
            .lock()
            .docs
            .values()
            .filter(|entry| entry.keys.iter().any(|key| covers(key)))
            .filter_map(|entry| entry.syncable_path.clone())
            .collect();
        self.reload_from_disk(&paths, false, false);
    }

    fn sync_open_documents(&self, force_clean: bool, include: impl Fn(&Path) -> bool) {
        let slots: Vec<Slot> = self.registry.lock().docs.values().map(|e| e.slot.clone()).collect();
        let paths: Vec<PathBuf> = slots
            .iter()
            .filter_map(|slot| {
                let st = slot.lock();
                (!st.closed && st.uri.is_none() && !st.binary && !ide_vfs::is_archive_path(&st.path))
                    .then(|| st.path.clone())
            })
            .filter(|path| include(path))
            .collect();
        self.reload_from_disk(&paths, force_clean, true);
    }

    /// Re-reads from disk after an external change. Clean documents reload
    /// silently; dirty ones are left alone and reported via `IdeEvent::DocDiskConflict`.
    /// Changes matching our own last save are ignored.
    pub fn on_disk_changed(&self, paths: &[PathBuf]) {
        self.invalidate_closed_file_text(paths);
        self.reload_from_disk(paths, false, false);
    }

    /// The byte comparison `reload_from_disk` makes for a clean document whose stamp still
    /// matches, done without holding the locks: encoding the buffer and reading the file take
    /// time proportional to its size. `None` when that comparison won't be needed.
    fn check_disk_bytes(&self, id: DocId) -> Option<DiskCheck> {
        let (doc, mut check) = self
            .with_doc(id, |st| {
                let needed = !st.dirty
                    && !st.disk_conflict
                    && !st.native_to_ascii
                    && !st.binary
                    && st.uri.is_none()
                    && !ide_vfs::is_archive_path(&st.path)
                    && st.disk_len != 0;
                Ok(needed.then(|| {
                    let check = DiskCheck {
                        path: st.path.clone(),
                        version: st.doc.version(),
                        line_ending: st.doc.line_ending(),
                        encoding: st.encoding.clone(),
                        has_bom: st.has_bom,
                        disk_mtime: st.disk_mtime,
                        disk_len: st.disk_len,
                        same: false,
                    };
                    (st.doc.clone(), check)
                }))
            })
            .ok()
            .flatten()?;
        let meta = std::fs::metadata(&check.path).ok()?;
        if ide_vfs::mtime_ms(&meta) != check.disk_mtime || meta.len() != check.disk_len {
            return None;
        }
        check.same = disk_holds(&doc, &check.encoding, check.has_bom, &check.path);
        Some(check)
    }

    /// `dedup`: blind scans skip files whose `(mtime, length)` stamp still matches.
    fn reload_from_disk(&self, paths: &[PathBuf], force_clean: bool, dedup: bool) {
        for path in paths {
            let Some(id) = self.by_path(path) else { continue };
            let checked = (!dedup && !force_clean).then(|| self.check_disk_bytes(id)).flatten();
            let result = self.with_doc(id, |st| {
                if st.uri.is_some() || st.binary || ide_vfs::is_archive_path(&st.path) {
                    return Ok(());
                }
                let Ok(meta) = std::fs::metadata(&st.path) else { return Ok(()) };
                // Before the stamp checks below: a permission change alone does not move it.
                self.follow_read_only(id, st, &meta);
                let mtime = ide_vfs::mtime_ms(&meta);
                let unchanged = mtime == st.disk_mtime && meta.len() == st.disk_len;
                // Blind scans trust the stamp. OS events are authoritative, but they also
                // echo our own saves: a clean document whose stamp matches is re-checked by
                // bytes — an external write that preserved both length and mtime differs
                // from what saving this buffer would write, our own save's echo does not.
                // That comparison was made before taking the lock, unless the buffer changed since.
                // Native-to-ascii properties documents and dirty documents keep the stamp
                // dedup: the former's disk bytes legitimately differ from the buffer text,
                // the latter, and a reported conflict, warn once per disk state.
                // An unchanged empty file has nothing to compare; re-decoding it would drop the
                // encoding and BOM that opening chose from the file defaults.
                if unchanged
                    && (meta.len() == 0
                        || st.disk_conflict
                        || ((!force_clean || st.dirty)
                            && (dedup
                                || st.dirty
                                || st.native_to_ascii
                                || match &checked {
                                    Some(check) if check.still_applies(st) => check.same,
                                    _ => disk_holds(&st.doc, &st.encoding, st.has_bom, &st.path),
                                })))
                {
                    return Ok(());
                }
                if st.dirty {
                    if !st.changed_on_disk(&meta) {
                        return Ok(());
                    }
                    self.disk_conflict(id, st, Some(&meta));
                    return Ok(());
                }
                let defaults = self.file_defaults();
                let loaded = if force_clean {
                    Self::load_as(&st.path, &st.encoding, st.native_to_ascii)?
                } else {
                    let native_to_ascii = defaults.native_to_ascii_for(&st.path);
                    let loaded = if st.encoding_chosen {
                        Self::load_as(&st.path, &st.encoding, native_to_ascii)?
                    } else {
                        Self::load_with_defaults(&st.path, &defaults, st.editorconfig.as_ref())?.0
                    };
                    st.native_to_ascii = native_to_ascii;
                    loaded
                };
                if st.binary {
                    st.disk_mtime = loaded.mtime_ms;
                    st.disk_len = disk_len(&st.path);
                    st.disk_conflict = false;
                    return Ok(());
                }
                // Keep the text, and keep autosave from writing it over the binary file.
                if loaded.binary || turned_binary(st, &loaded)? {
                    self.disk_conflict(id, st, Some(&meta));
                    return Ok(());
                }
                let before = Self::encoding_state(st);
                st.encoding = loaded.encoding.clone();
                st.has_bom = loaded.has_bom;
                self.take_disk_text(id, st, &loaded, before)
            });
            if let Err(e) = result {
                tracing::warn!("reload {}: {e}", path.display());
            }
        }
    }
}

/// The first line of a file, read no further than a hashbang needs; `None` when it can't be read.
fn first_line_on_disk(path: &Path) -> Option<String> {
    use std::io::{BufRead, Read};
    let mut line = String::new();
    std::io::BufReader::new(std::fs::File::open(path).ok()?.take(1024)).read_line(&mut line).ok()?;
    Some(line)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_core::{NullSink, TextChange};
    use std::fs;
    use std::sync::mpsc;
    use std::thread;
    use std::time::{Duration, Instant};

    type CanonicalizeHook = Box<dyn FnMut(&Path)>;

    thread_local! {
        static BEFORE_CANONICALIZE: std::cell::RefCell<Option<CanonicalizeHook>> =
            const { std::cell::RefCell::new(None) };
    }

    pub(super) fn before_canonicalize(path: &Path) {
        BEFORE_CANONICALIZE.with(|hook| {
            if let Some(hook) = hook.borrow_mut().as_mut() {
                hook(path);
            }
        });
    }

    #[cfg(unix)]
    fn set_before_canonicalize(hook: impl FnMut(&Path) + 'static) {
        BEFORE_CANONICALIZE.with(|slot| *slot.borrow_mut() = Some(Box::new(hook)));
    }

    #[cfg(unix)]
    fn clear_before_canonicalize() {
        BEFORE_CANONICALIZE.with(|slot| *slot.borrow_mut() = None);
    }

    #[test]
    fn has_unsaved_changes_locks_slots_after_releasing_the_registry() {
        let docs = Arc::new(Documents::new(Arc::new(NullSink), Box::new(|_, _| LanguageId::plain_text())));
        let info = docs.open_untitled(None).unwrap();
        assert!(!docs.has_unsaved_changes());
        let slot = docs.registry.lock().docs.get(&info.id).unwrap().slot.clone();
        slot.lock().dirty = true;
        assert!(docs.has_unsaved_changes());

        // `save_as` holds the slot, then locks the registry. Hold both here so the checker
        // blocks inside `has_unsaved_changes` (on the registry) before it can touch the slot.
        let registry_guard = docs.registry.lock();
        let slot_guard = slot.lock();
        let docs_for_check = Arc::clone(&docs);
        let (tx, rx) = mpsc::channel();
        let checker = thread::spawn(move || {
            tx.send(docs_for_check.has_unsaved_changes()).unwrap();
        });
        drop(registry_guard);

        let wait_until = Instant::now() + Duration::from_millis(200);
        while Instant::now() < wait_until && !docs.registry.is_locked() {
            thread::sleep(Duration::from_millis(5));
        }
        assert!(
            matches!(rx.try_recv(), Err(mpsc::TryRecvError::Empty)),
            "has_unsaved_changes returned while its document slot was still locked"
        );
        // Must make progress while the slot stays locked. The old order keeps the registry
        // and blocks here; releasing the slot afterwards lets the checker finish either way.
        let acquired = docs.registry.try_lock_for(Duration::from_millis(500));
        let acquired_registry = acquired.is_some();
        drop(acquired);
        drop(slot_guard);
        let reported = rx.recv_timeout(Duration::from_secs(2));
        checker.join().unwrap();
        assert!(acquired_registry, "has_unsaved_changes held the registry while waiting for a document slot");
        assert!(reported.expect("has_unsaved_changes did not return"));
    }

    fn test_docs() -> Documents {
        Documents::new(Arc::new(NullSink), Box::new(|_, _| LanguageId::plain_text()))
    }

    #[test]
    fn text_view_shares_text_per_version() {
        let docs = test_docs();
        let info = docs.open_untitled(None).unwrap();
        let first = docs.text_view(info.id).unwrap();
        let second = docs.text_view(info.id).unwrap();
        assert!(Arc::ptr_eq(&first.text, &second.text), "the same version must share one text");
        assert_eq!(first.version, second.version);

        let edit = ChangeSet { changes: vec![TextChange { from: 0, to: 0, insert: "one\n".into() }] };
        let version = docs.edit(info.id, info.version, edit).unwrap();
        let edited = docs.text_view(info.id).unwrap();
        assert_eq!((edited.version, edited.text.as_str()), (version, "one\n"));
        assert!(!Arc::ptr_eq(&first.text, &edited.text), "an edit must hand out a new text");

        // Changing the line ending only affects saves: the cached text stays.
        let current = docs.snapshot(info.id).unwrap().line_ending;
        let other = if current == LineEnding::CrLf { LineEnding::Lf } else { LineEnding::CrLf };
        docs.set_line_ending(info.id, other).unwrap();
        let after_ending = docs.text_view(info.id).unwrap();
        assert!(Arc::ptr_eq(&edited.text, &after_ending.text));
        assert_eq!(after_ending.text.as_str(), "one\n");

        docs.replace_all(info.id, "two\n").unwrap();
        let replaced = docs.text_view(info.id).unwrap();
        assert_eq!(replaced.text.as_str(), "two\n");
        assert!(!Arc::ptr_eq(&after_ending.text, &replaced.text));
    }

    #[test]
    fn text_view_does_not_retain_large_documents() {
        let docs = test_docs();
        let mut defaults = (*docs.file_defaults()).clone();
        defaults.max_code_insight_bytes = 4;
        docs.set_file_defaults(defaults);
        let text = "class Big:\n    pass\n";
        let info = docs.open_virtual("test://big.py", LanguageId::plain_text(), text, "utf-8", false, false).unwrap();
        let view = docs.text_view(info.id).unwrap();
        assert!(view.large);
        assert_eq!(view.text.as_str(), text);
        let cached = docs.registry.lock().docs.get(&info.id).unwrap().slot.lock().cached_text.clone();
        assert!(cached.is_none(), "large documents must not retain a text copy");
    }

    #[test]
    fn by_path_finds_open_documents_including_canonicalized_paths() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let docs = test_docs();
        let path = root.join("open.txt");
        std::fs::write(&path, "buffer\n").unwrap();
        let info = docs.open(&path).unwrap();

        assert_eq!(docs.by_path(&path), Some(info.id));
        assert_eq!(docs.text_of(&path).as_deref(), Some("buffer\n"));
        assert_eq!(docs.search_text_of(&path).as_deref(), Some("buffer\n"));

        let closed = root.join("closed.txt");
        std::fs::write(&closed, "disk\n").unwrap();
        assert_eq!(docs.by_path(&closed), None);
        assert_eq!(docs.text_of(&closed), None);

        #[cfg(unix)]
        {
            let link = root.join("link.txt");
            std::os::unix::fs::symlink(&path, &link).unwrap();
            assert_ne!(link, path);
            assert_eq!(docs.by_path(&link), Some(info.id), "symlink path must resolve to the open document");
            assert_eq!(docs.text_of(&link).as_deref(), Some("buffer\n"));
            assert_eq!(docs.search_text_of(&link).as_deref(), Some("buffer\n"));
        }
    }

    #[cfg(unix)]
    #[test]
    fn by_path_releases_registry_before_canonicalize() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let docs = Arc::new(test_docs());
        let path = root.join("open.txt");
        std::fs::write(&path, "x\n").unwrap();
        let info = docs.open(&path).unwrap();
        let link = root.join("link.txt");
        std::os::unix::fs::symlink(&path, &link).unwrap();

        let (started_tx, started_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let docs_for_lookup = Arc::clone(&docs);
        let link_for_lookup = link.clone();
        let lookup = thread::spawn(move || {
            set_before_canonicalize(move |_| {
                started_tx.send(()).unwrap();
                release_rx.recv_timeout(Duration::from_secs(2)).expect("canonicalize hook was not released");
            });
            let found = docs_for_lookup.by_path(&link_for_lookup);
            clear_before_canonicalize();
            found
        });

        started_rx.recv_timeout(Duration::from_secs(2)).expect("by_path did not canonicalize the symlink");
        // If by_path still holds the registry across canonicalize, this times out.
        let acquired = docs.registry.try_lock_for(Duration::from_millis(500));
        let acquired_registry = acquired.is_some();
        drop(acquired);
        release_tx.send(()).unwrap();
        let found = lookup.join().unwrap();
        assert!(acquired_registry, "by_path held the document registry across canonicalize");
        assert_eq!(found, Some(info.id));
    }

    #[test]
    fn closed_file_loads_are_cached_and_follow_length_and_mtime() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let docs = test_docs();
        let path = root.join("decl.py");
        fs::write(&path, "aaaa").unwrap();
        assert_eq!(docs.load_file(&path).unwrap().text, "aaaa");
        assert_eq!(docs.closed_file_text.lock().entries.len(), 1);

        // Same length and restored mtime: the cached text is served without reading the file again.
        let old = fs::metadata(&path).unwrap().modified().unwrap();
        fs::write(&path, "bbbb").unwrap();
        fs::File::options().write(true).open(&path).unwrap().set_modified(old).unwrap();
        assert_eq!(docs.load_file(&path).unwrap().text, "aaaa");

        // A changed mtime reloads the same-length file.
        fs::write(&path, "cccc").unwrap();
        fs::File::options().write(true).open(&path).unwrap().set_modified(old + Duration::from_secs(2)).unwrap();
        assert_eq!(docs.load_file(&path).unwrap().text, "cccc");

        // A changed length also reloads.
        fs::write(&path, "longer text\n").unwrap();
        assert_eq!(docs.load_file(&path).unwrap().text, "longer text\n");
    }

    #[test]
    fn closed_file_cache_is_bounded_and_evicts_least_recently_used() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let docs = test_docs();
        {
            let mut cache = docs.closed_file_text.lock();
            cache.max_entries = 2;
        }
        let files: Vec<PathBuf> = (0..3).map(|i| root.join(format!("f{i}.py"))).collect();
        for (i, path) in files.iter().enumerate() {
            fs::write(path, format!("file {i}")).unwrap();
        }
        for path in &files[..2] {
            docs.load_file(path).unwrap();
        }
        // Touch the first so the second is least recently used.
        docs.load_file(&files[0]).unwrap();
        docs.load_file(&files[2]).unwrap();
        {
            let cache = docs.closed_file_text.lock();
            assert_eq!(cache.entries.len(), 2);
            assert!(cache.entries.contains_key(&absolute(&files[0])));
            assert!(cache.entries.contains_key(&absolute(&files[2])));
            assert!(!cache.entries.contains_key(&absolute(&files[1])));
            assert!(cache.total_bytes <= cache.max_bytes);
        }

        // Total decoded text bytes are bounded too.
        let docs = test_docs();
        {
            let mut cache = docs.closed_file_text.lock();
            cache.max_bytes = 10;
        }
        let first = root.join("one.py");
        let second = root.join("two.py");
        fs::write(&first, "12345678").unwrap();
        fs::write(&second, "abcdefgh").unwrap();
        docs.load_file(&first).unwrap();
        docs.load_file(&second).unwrap();
        {
            let cache = docs.closed_file_text.lock();
            assert_eq!(cache.entries.len(), 1);
            assert_eq!(cache.total_bytes, 8);
            assert!(cache.entries.contains_key(&absolute(&second)));
        }

        // Huge files and non-regular paths are read but not cached.
        let docs = test_docs();
        {
            let mut cache = docs.closed_file_text.lock();
            cache.max_file_bytes = 8;
        }
        let big = root.join("big.py");
        fs::write(&big, "0123456789").unwrap();
        assert_eq!(docs.load_file(&big).unwrap().text, "0123456789");
        assert!(docs.closed_file_text.lock().entries.is_empty());
        assert!(docs.load_file(&root).is_err());
        assert!(docs.closed_file_text.lock().entries.is_empty());
    }

    #[test]
    fn open_document_wins_and_saving_invalidates_closed_file_cache() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let docs = test_docs();
        let path = root.join("a.py");
        fs::write(&path, "disk\n").unwrap();
        assert_eq!(docs.load_file(&path).unwrap().text, "disk\n");

        let doc = docs.open(&path).unwrap();
        docs.replace_all(doc.id, "edit\n").unwrap();
        assert_eq!(docs.text_of(&path).as_deref(), Some("edit\n"));
        // Editing the buffer does not change the closed-file cache.
        assert_eq!(docs.load_file(&path).unwrap().text, "disk\n");

        docs.save(doc.id).unwrap();
        assert!(!docs.closed_file_text.lock().entries.contains_key(&absolute(&path)));
        assert_eq!(docs.load_file(&path).unwrap().text, "edit\n");
    }

    #[test]
    fn closed_file_cache_invalidates_on_fs_changes_editorconfig_and_preset_changes() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let docs = test_docs();
        let path = root.join("a.py");
        fs::write(&path, "aaaa").unwrap();
        docs.load_file(&path).unwrap();

        // A change reported by the watcher drops the entry even when its stamp matches.
        let old = fs::metadata(&path).unwrap().modified().unwrap();
        fs::write(&path, "bbbb").unwrap();
        fs::File::options().write(true).open(&path).unwrap().set_modified(old).unwrap();
        assert_eq!(docs.load_file(&path).unwrap().text, "aaaa");
        docs.on_disk_changed(std::slice::from_ref(&path));
        assert!(docs.closed_file_text.lock().entries.is_empty());
        assert_eq!(docs.load_file(&path).unwrap().text, "bbbb");

        // An editorconfig change can re-decode every file: every entry is dropped.
        let other = root.join("b.py");
        fs::write(&other, "other").unwrap();
        docs.load_file(&other).unwrap();
        assert!(!docs.closed_file_text.lock().entries.is_empty());
        docs.on_disk_changed(&[root.join(".editorconfig")]);
        assert!(docs.closed_file_text.lock().entries.is_empty());

        // Removed folders drop every entry below them.
        let nested = root.join("pkg/mod.py");
        fs::create_dir_all(nested.parent().unwrap()).unwrap();
        fs::write(&nested, "module").unwrap();
        docs.load_file(&nested).unwrap();
        docs.invalidate_closed_file_text(&[root.join("pkg")]);
        assert!(docs.closed_file_text.lock().entries.is_empty());

        // Dropped events drop every entry.
        docs.load_file(&other).unwrap();
        docs.on_events_dropped(|_| true);
        assert!(docs.closed_file_text.lock().entries.is_empty());

        // Decoding defaults changed: cached text is dropped too.
        docs.load_file(&other).unwrap();
        let mut defaults = (*docs.file_defaults()).clone();
        defaults.editorconfig = !defaults.editorconfig;
        docs.set_file_defaults(defaults);
        assert!(docs.closed_file_text.lock().entries.is_empty());

        docs.load_file(&other).unwrap();
        docs.set_settings_defaults((*docs.file_defaults()).clone());
        assert!(docs.closed_file_text.lock().entries.is_empty());
    }

    #[test]
    fn cached_closed_file_keeps_first_load_decoding_and_editorconfig() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let docs = test_docs();
        fs::write(root.join(".editorconfig"), "root = true\n[*.java]\ncharset = iso-8859-15\n").unwrap();
        let path = root.join("A.java");
        fs::write(&path, b"// a\xe7\xe3o \xa4\n").unwrap();

        let first = docs.load_file(&path).unwrap();
        assert_eq!((first.text.as_str(), first.encoding.as_str()), ("// ação €\n", "iso-8859-15"));
        let second = docs.load_file(&path).unwrap();
        assert_eq!((second.text.as_str(), second.encoding.as_str()), ("// ação €\n", "iso-8859-15"));

        docs.on_disk_changed(&[root.join(".editorconfig")]);
        assert!(docs.closed_file_text.lock().entries.is_empty());
    }
}
