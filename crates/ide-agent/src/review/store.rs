//! The queue on disk, `<store_dir>/review/`: an index and the texts it names by their hash.
//! It outlives the IDE, so whatever cannot be read back with certainty is left out: an entry
//! without its true base must never be offered for Undo.

use super::{Author, State, hunk_count, read};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Component, PathBuf};

const INDEX: &str = "index.json";
const VERSION: u32 = 1;
/// A text younger than this may be waiting for another process to write the index naming it.
const ORPHAN_AGE: std::time::Duration = std::time::Duration::from_secs(24 * 60 * 60);

/// The queue as it goes to disk: texts in full.
#[derive(Default, PartialEq)]
pub(super) struct Saved {
    pub files: BTreeMap<PathBuf, SavedFile>,
    pub heads: BTreeMap<PathBuf, Option<String>>,
    /// A turn on review was under way: what changed since the last write is its agent's.
    pub mid_turn: bool,
}

#[derive(PartialEq)]
pub(super) struct SavedFile {
    /// `None`: there was no file before the agent.
    base: Option<String>,
    /// What the file held last.
    text: String,
    confirmed: bool,
}

#[derive(Serialize, Deserialize)]
struct Index {
    version: u32,
    root: PathBuf,
    mid_turn: bool,
    heads: BTreeMap<PathBuf, Option<String>>,
    files: Vec<Entry>,
}

#[derive(Serialize, Deserialize)]
struct Entry {
    path: PathBuf,
    base: Option<String>,
    text: String,
    confirmed: bool,
}

pub(super) struct Store {
    dir: PathBuf,
    root: PathBuf,
    /// Texts this process wrote or read: only those are its own to remove, as another process
    /// may share the store.
    texts: BTreeSet<String>,
    /// It has held entries here: another process's index is not one to remove for being
    /// nothing to this one.
    mine: bool,
}

fn hash(text: &str) -> String {
    blake3::hash(text.as_bytes()).to_hex().to_string()
}

impl Store {
    pub fn new(dir: PathBuf, root: PathBuf) -> Self {
        Self { dir, root, texts: BTreeSet::new(), mine: false }
    }

    pub fn write(&mut self, saved: &Saved) -> std::io::Result<()> {
        let index = self.dir.join(INDEX);
        if saved.files.is_empty() {
            if !self.mine {
                return Ok(());
            }
            match std::fs::remove_file(&index) {
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e),
                _ => {}
            }
            self.sweep(&BTreeSet::new());
            return Ok(());
        }
        std::fs::create_dir_all(&self.dir)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&self.dir, std::fs::Permissions::from_mode(0o700))?;
        }
        let atomic = |path: &std::path::Path, bytes: &[u8]| {
            ide_vfs::write_atomic(path, bytes).map(drop).map_err(|e| std::io::Error::other(e.message))
        };
        let mut used = BTreeSet::new();
        let mut put = |text: &str| -> std::io::Result<String> {
            let name = hash(text);
            let path = self.dir.join(&name);
            if !path.exists() {
                atomic(&path, text.as_bytes())?;
            }
            used.insert(name.clone());
            Ok(name)
        };
        let mut files = Vec::new();
        for (path, file) in &saved.files {
            // A path JSON cannot spell is not worth losing the others over.
            if path.to_str().is_none() {
                continue;
            }
            files.push(Entry {
                path: path.clone(),
                base: file.base.as_deref().map(&mut put).transpose()?,
                text: put(&file.text)?,
                confirmed: file.confirmed,
            });
        }
        let heads = saved.heads.clone();
        let whole = Index { version: VERSION, root: self.root.clone(), mid_turn: saved.mid_turn, heads, files };
        atomic(&index, &serde_json::to_vec(&whole)?)?;
        self.mine = true;
        self.sweep(&used);
        Ok(())
    }

    fn sweep(&mut self, used: &BTreeSet<String>) {
        for name in self.texts.difference(used) {
            let _ = std::fs::remove_file(self.dir.join(name));
        }
        self.texts = used.clone();
    }

    /// Removes the texts a crash or an overwritten index left without a name. Only old ones:
    /// a process still holding such a text writes it again, seeing it gone.
    fn remove_orphans(&self, named: &BTreeSet<&str>) {
        let Ok(entries) = std::fs::read_dir(&self.dir) else { return };
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(name) = name.to_str() else { continue };
            let is_text = name.len() == blake3::OUT_LEN * 2 && name.bytes().all(|b| b.is_ascii_hexdigit());
            let old = entry.metadata().and_then(|m| m.modified()).ok().and_then(|at| at.elapsed().ok());
            if is_text && !named.contains(name) && old.is_some_and(|age| age > ORPHAN_AGE) {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }

    /// The queue as last written. An index that cannot be read is set aside and nothing comes
    /// of it; so is an entry whose texts are not what the index names.
    pub fn read(&mut self) -> Option<Saved> {
        let index = self.dir.join(INDEX);
        let bytes = match std::fs::read(&index) {
            Ok(bytes) => bytes,
            Err(e) => {
                if e.kind() == std::io::ErrorKind::NotFound {
                    self.remove_orphans(&BTreeSet::new());
                }
                return None;
            }
        };
        let whole: Index = match serde_json::from_slice::<Index>(&bytes) {
            Ok(whole) if whole.version == VERSION => whole,
            _ => {
                tracing::warn!("unreadable review queue: {}", index.display());
                let _ = std::fs::rename(&index, self.dir.join("index.json.unread"));
                return None;
            }
        };
        if whole.root != self.root {
            return None;
        }
        self.mine = true;
        let named = whole.files.iter().flat_map(|e| e.base.iter().chain([&e.text])).map(String::as_str).collect();
        self.remove_orphans(&named);
        let mut text = |name: &str| {
            let text = std::fs::read_to_string(self.dir.join(name)).ok()?;
            let true_to_name = hash(&text) == name;
            if true_to_name {
                self.texts.insert(name.to_owned());
            }
            true_to_name.then_some(text)
        };
        let mut saved = Saved { mid_turn: whole.mid_turn, heads: whole.heads, ..Default::default() };
        for entry in whole.files {
            // `starts_with` alone lets `..` climb out, and Undo writes to this path.
            let climbs = entry.path.components().any(|c| c == Component::ParentDir);
            if climbs || !entry.path.starts_with(&self.root) {
                continue;
            }
            let base = match &entry.base {
                Some(name) => match text(name) {
                    Some(base) => Some(base),
                    None => continue,
                },
                None => None,
            };
            let Some(last) = text(&entry.text) else { continue };
            saved.files.insert(entry.path, SavedFile { base, text: last, confirmed: entry.confirmed });
        }
        Some(saved)
    }
}

impl State {
    /// What of the queue outlives the process. A buffer not yet saved is lost with it, so its
    /// file is kept as the two last matched.
    pub(super) fn saved(&self) -> Saved {
        let mut files: BTreeMap<_, _> = self
            .files
            .iter()
            .filter(|(path, _)| !self.deleted.contains(*path) && !self.unsaved.contains_key(*path))
            .map(|(path, f)| {
                (path.clone(), SavedFile { base: f.base.clone(), text: f.text.clone(), confirmed: f.confirmed })
            })
            .collect();
        for (path, unsaved) in &self.unsaved {
            if let Some(base) = &unsaved.base
                && hunk_count(base.as_deref(), &unsaved.disk) > 0
            {
                let confirmed = self.files.get(path).is_some_and(|f| f.confirmed);
                files.insert(path.clone(), SavedFile { base: base.clone(), text: unsaved.disk.clone(), confirmed });
            }
        }
        let mid_turn = !self.background.is_empty() || self.turns.values().any(|t| t.enabled);
        Saved { files, heads: self.heads.clone(), mid_turn }
    }

    /// Takes a saved queue back, comparing each file with what it holds now.
    pub(super) fn restore(&mut self, saved: Saved) {
        for (path, file) in saved.files {
            // Gone, binary or grown too big: nothing to decide on.
            let Some(now) = read(&path) else { continue };
            self.put(path.clone(), file.base.clone(), file.text.clone());
            if let Some(entry) = self.files.get_mut(&path) {
                entry.confirmed = file.confirmed;
            }
            if now == file.text {
                continue;
            }
            if file.base.is_none() {
                // Still a file that was not there before, but whose text is anyone's.
                self.put(path.clone(), None, now);
                if let Some(entry) = self.files.get_mut(&path) {
                    entry.confirmed = false;
                }
                continue;
            }
            let author = if saved.mid_turn { Author::Agent } else { Author::Other };
            self.change(path, Some(&file.text), now, author);
        }
        // After a broken turn nobody can say who moved `HEAD`: its hunks go on waiting.
        if !saved.mid_turn {
            self.heads = saved.heads;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::{Author, State};
    use super::*;
    use std::path::{Path, PathBuf};

    struct Project {
        _tmp: tempfile::TempDir,
        root: PathBuf,
        dir: PathBuf,
    }

    fn project() -> Project {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir_all(&root).unwrap();
        Project { _tmp: tmp, root, dir: base.join("store/review") }
    }

    const BASE: &str = "a\nb\nc\nd\n";
    const EDITED: &str = "A\nb\nc\nD\n";

    impl Project {
        fn write(&self, name: &str, text: &str) -> PathBuf {
            let path = self.root.join(name);
            std::fs::write(&path, text).unwrap();
            path
        }

        /// A queue in which the agent turned `BASE` into `EDITED`.
        fn pending(&self) -> (State, PathBuf) {
            let path = self.write("a", EDITED);
            let mut state = State::default();
            state.change(path.clone(), Some(BASE), EDITED.into(), Author::Agent);
            (state, path)
        }

        fn save(&self, state: &State, mid_turn: bool) {
            let mut saved = state.saved();
            saved.mid_turn = mid_turn;
            Store::new(self.dir.clone(), self.root.clone()).write(&saved).unwrap();
        }

        fn reopen(&self) -> State {
            let mut state = State::default();
            if let Some(saved) = Store::new(self.dir.clone(), self.root.clone()).read() {
                state.restore(saved);
            }
            state
        }
    }

    #[test]
    fn a_broken_turn_leaves_commits_unread_so_their_hunks_wait() {
        let p = project();
        let (mut state, _) = p.pending();
        state.heads.insert(p.root.clone(), Some("abc".into()));
        for mid_turn in [false, true] {
            p.save(&state, mid_turn);
            assert_eq!(p.reopen().heads.is_empty(), mid_turn);
        }
    }

    fn hunks(state: &State, path: &Path) -> Option<(Option<String>, u32)> {
        state.files.get(path).map(|f| (f.base.clone(), f.hunks))
    }

    #[test]
    fn a_partial_keep_outlives_the_ide() {
        let p = project();
        let (mut state, path) = p.pending();
        let revision = state.files[&path].revision;
        assert!(state.keep(&path, revision, Some((0, 1))));
        p.save(&state, false);
        assert_eq!(hunks(&p.reopen(), &path), Some((Some("A\nb\nc\nd\n".into()), 1)));
    }

    #[test]
    fn a_change_made_while_closed_is_the_agents_only_after_a_broken_turn() {
        for mid_turn in [false, true] {
            let p = project();
            let (state, path) = p.pending();
            p.save(&state, mid_turn);
            p.write("a", "A\nB\nc\nD\n");
            let pending = if mid_turn { BASE } else { "a\nB\nc\nd\n" };
            let back = p.reopen();
            assert_eq!(back.files[&path].base.as_deref(), Some(pending), "mid turn: {mid_turn}");
        }
    }

    #[test]
    fn a_new_file_rewritten_while_closed_is_no_longer_surely_the_agents() {
        let p = project();
        let path = p.write("made", "agent\n");
        let mut state = State::default();
        state.change(path.clone(), None, "agent\n".into(), Author::Agent);
        state.confirm(&path);
        p.save(&state, false);
        assert!(p.reopen().files[&path].confirmed);
        p.write("made", "someone else's\n");
        assert!(!p.reopen().files[&path].confirmed);
    }

    #[test]
    fn a_deleted_file_is_forgotten() {
        let p = project();
        let (state, path) = p.pending();
        p.save(&state, false);
        std::fs::remove_file(&path).unwrap();
        assert!(p.reopen().files.is_empty());
    }

    #[test]
    fn what_cannot_be_read_back_is_left_out() {
        for damage in ["index", "blob", "missing", "version"] {
            let p = project();
            let (state, _) = p.pending();
            p.save(&state, false);
            let index = p.dir.join("index.json");
            let blob = p.dir.join(blake3::hash(BASE.as_bytes()).to_hex().as_str());
            match damage {
                "index" => std::fs::write(&index, "{ nonsense").unwrap(),
                "blob" => std::fs::write(&blob, "another base\n").unwrap(),
                "missing" => std::fs::remove_file(&blob).unwrap(),
                _ => {
                    let text = std::fs::read_to_string(&index).unwrap();
                    std::fs::write(&index, text.replace("\"version\":1", "\"version\":99")).unwrap();
                }
            }
            assert!(p.reopen().files.is_empty(), "{damage}");
            // An index this version cannot read is set aside, not overwritten.
            let kept = p.dir.join("index.json.unread");
            assert_eq!(kept.exists(), matches!(damage, "index" | "version"), "{damage}");
        }
    }

    #[test]
    fn another_checkouts_queue_is_not_taken() {
        let p = project();
        let (state, _) = p.pending();
        p.save(&state, false);
        let other = project();
        assert!(Store::new(p.dir.clone(), other.root.clone()).read().is_none());
    }

    #[test]
    fn texts_leave_with_their_entries_and_stay_the_owners() {
        let p = project();
        let (mut state, path) = p.pending();
        let mut store = Store::new(p.dir.clone(), p.root.clone());
        store.write(&state.saved()).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&p.dir).unwrap().permissions().mode() & 0o777, 0o700);
        }
        assert_eq!(std::fs::read_dir(&p.dir).unwrap().count(), 3);
        let revision = state.files[&path].revision;
        assert!(state.keep(&path, revision, None));
        store.write(&state.saved()).unwrap();
        assert_eq!(std::fs::read_dir(&p.dir).unwrap().count(), 0);
    }

    #[test]
    fn an_entry_whose_path_climbs_out_is_left_out() {
        let p = project();
        let (state, path) = p.pending();
        p.save(&state, false);
        std::fs::write(p.root.parent().unwrap().join("outside"), EDITED).unwrap();
        let index = p.dir.join("index.json");
        let text = std::fs::read_to_string(&index).unwrap();
        let climbing = p.root.join("../outside");
        let spelled = |path: &Path| serde_json::to_string(path).unwrap();
        std::fs::write(&index, text.replace(&spelled(&path), &spelled(&climbing))).unwrap();
        assert!(p.reopen().files.is_empty());
    }

    #[test]
    fn old_texts_no_index_names_are_removed_on_load() {
        let p = project();
        let (state, _) = p.pending();
        p.save(&state, false);
        let old = std::time::SystemTime::now() - ORPHAN_AGE * 2;
        let put = |name: &str, aged: bool| {
            let path = p.dir.join(name);
            std::fs::write(&path, name).unwrap();
            if aged {
                std::fs::File::options().write(true).open(&path).unwrap().set_modified(old).unwrap();
            }
            path
        };
        let orphan = put(&hash("left behind"), true);
        // Another process writes its texts before the index that names them.
        let fresh = put(&hash("being written"), false);
        let foreign = put("index.json.unread", true);
        let named = p.dir.join(hash(BASE));
        std::fs::File::options().write(true).open(&named).unwrap().set_modified(old).unwrap();

        let other = project();
        assert!(Store::new(p.dir.clone(), other.root.clone()).read().is_none());
        assert!(orphan.exists(), "another checkout's store is not this one's to clean");

        assert_eq!(p.reopen().files.len(), 1);
        assert!(!orphan.exists());
        assert!(fresh.exists() && foreign.exists() && named.exists());

        // With nothing left to decide there is no index, and old texts name nothing.
        std::fs::remove_file(p.dir.join("index.json")).unwrap();
        let orphan = put(&hash("left behind"), true);
        p.reopen();
        assert!(!orphan.exists() && fresh.exists());
    }

    #[test]
    fn a_buffer_not_yet_saved_is_kept_as_the_file_holds_it() {
        let p = project();
        let (mut state, path) = p.pending();
        state.edit(super::super::Edit {
            absent: false,
            path: path.clone(),
            origin: super::super::Origin::User,
            before: EDITED.into(),
            after: "A\nb\ntyped\nD\n".into(),
        });
        p.save(&state, false);
        assert_eq!(hunks(&p.reopen(), &path), Some((Some(BASE.into()), 2)));
    }
}
