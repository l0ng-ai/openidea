//! The queue on disk, `<store_dir>/review/`: an index and the texts it names by their hash.
//! It outlives the IDE, so whatever cannot be read back with certainty is left out: an entry
//! without its true base must never be offered for Undo.

use super::{Author, Left, State, format::Format, hunk_count, read};
use ide_vcs::Repo;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Component, Path, PathBuf};

const INDEX: &str = "index.json";
const VERSION: u32 = 1;
/// A text younger than this may be waiting for another process to write the index naming it.
const ORPHAN_AGE: std::time::Duration = std::time::Duration::from_secs(24 * 60 * 60);

/// The queue as it goes to disk: texts in full.
#[derive(Default, PartialEq)]
pub(super) struct Saved {
    pub files: BTreeMap<PathBuf, SavedFile>,
    pub heads: BTreeMap<PathBuf, Option<String>>,
    pub repos: BTreeMap<PathBuf, Mark>,
    /// A turn on review was under way: what changed since the last write is its agent's.
    pub mid_turn: bool,
    /// The working copy the files are in, when it is not just the project.
    pub checkout: Option<PathBuf>,
    pub left: BTreeMap<PathBuf, Left>,
}

/// What tells a repository from another one later found at its path.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
pub(super) struct Mark {
    head: Option<String>,
    /// The git directory's inode and creation time, where the file system has the latter:
    /// an inode alone is soon given to a new directory.
    dir: Option<(u64, u64)>,
}

/// How far a saved entry of a repository can still be believed.
#[derive(Clone, Copy, PartialEq)]
enum Trust {
    Whole,
    /// Nothing tells the repository apart: only a file still holding its last text.
    Unchanged,
    Nothing,
}

impl Mark {
    pub fn of(repo: &Repo, head: Option<String>) -> Self {
        Self { head, dir: repo.metadata_dirs().ok().and_then(|[dir, _]| identity(&dir)) }
    }

    fn trust(&self, root: &Path) -> Trust {
        // A repository further up is not the one that was here.
        let Some(repo) = Repo::discover(root)
            .ok()
            .flatten()
            .filter(|r| ide_core::canonicalize(r.root()).is_ok_and(|found| found == root))
        else {
            return Trust::Nothing;
        };
        let now = Self::of(&repo, None).dir;
        let same = self.dir.zip(now).map(|(was, now)| was == now);
        // A new clone of the same repository has the commit, so the directory is asked too.
        if same == Some(false) {
            return Trust::Nothing;
        }
        match &self.head {
            Some(head) if repo.contains_commit_id(head).unwrap_or(false) => Trust::Whole,
            Some(_) => Trust::Nothing,
            None if same == Some(true) => Trust::Whole,
            None => Trust::Unchanged,
        }
    }
}

fn identity(dir: &Path) -> Option<(u64, u64)> {
    let meta = std::fs::metadata(dir).ok()?;
    let created = meta.created().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?;
    #[cfg(unix)]
    let inode = std::os::unix::fs::MetadataExt::ino(&meta);
    #[cfg(not(unix))]
    let inode = 0;
    Some((inode, u64::try_from(created.as_nanos()).ok()?))
}

#[derive(PartialEq)]
pub(super) struct SavedFile {
    /// `None`: there was no file before the agent.
    base: Option<String>,
    /// What the file held last.
    text: String,
    confirmed: bool,
    format: Option<Format>,
}

#[derive(Serialize, Deserialize)]
struct Index {
    version: u32,
    root: PathBuf,
    mid_turn: bool,
    #[serde(default)]
    checkout: Option<PathBuf>,
    #[serde(default)]
    left: BTreeMap<PathBuf, Left>,
    heads: BTreeMap<PathBuf, Option<String>>,
    #[serde(default)]
    repos: BTreeMap<PathBuf, Mark>,
    files: Vec<Entry>,
}

#[derive(Serialize, Deserialize)]
struct Entry {
    path: PathBuf,
    base: Option<String>,
    text: String,
    confirmed: bool,
    #[serde(default)]
    format: Option<Format>,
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
        if saved.files.is_empty() && saved.left.is_empty() {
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
                format: file.format.clone(),
            });
        }
        let heads = saved.heads.clone();
        let repos = saved.repos.clone();
        let (mid_turn, checkout) = (saved.mid_turn, saved.checkout.clone());
        let left =
            saved.left.iter().filter(|(p, _)| p.to_str().is_some()).map(|(p, l)| (p.clone(), l.clone())).collect();
        let whole = Index { version: VERSION, root: self.root.clone(), mid_turn, checkout, left, heads, repos, files };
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
        // Only a working copy around the project widens where an entry may point.
        let checkout = whole.checkout.filter(|c| self.root.starts_with(c) && c.join(".git").exists());
        let bound = checkout.clone().unwrap_or_else(|| self.root.clone());
        let mut saved = Saved {
            mid_turn: whole.mid_turn,
            heads: whole.heads,
            repos: whole.repos,
            checkout,
            left: whole.left,
            ..Default::default()
        };
        for entry in whole.files {
            // `starts_with` alone lets `..` climb out, and Undo writes to this path.
            let climbs = entry.path.components().any(|c| c == Component::ParentDir);
            if climbs || !entry.path.starts_with(&bound) {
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
            let file = SavedFile { base, text: last, confirmed: entry.confirmed, format: entry.format };
            saved.files.insert(entry.path, file);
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
                let (base, text, format) = (f.base.clone(), f.text.clone(), f.format.clone());
                (path.clone(), SavedFile { base, text, confirmed: f.confirmed, format })
            })
            .collect();
        for (path, unsaved) in &self.unsaved {
            if let Some(base) = &unsaved.base
                && hunk_count(base.as_deref(), &unsaved.disk) > 0
            {
                let file = self.files.get(path);
                let confirmed = file.is_some_and(|f| f.confirmed);
                let format = file.and_then(|f| f.format.clone());
                let (base, text) = (base.clone(), unsaved.disk.clone());
                files.insert(path.clone(), SavedFile { base, text, confirmed, format });
            }
        }
        let mid_turn = self.mid_turn();
        let (checkout, left) = (self.checkout.clone(), self.left.clone());
        Saved { files, heads: self.heads.clone(), repos: self.repos.clone(), mid_turn, checkout, left }
    }

    /// Takes a saved queue back, comparing each file with what it holds now.
    pub(super) fn restore(&mut self, saved: Saved) {
        self.checkout = saved.checkout;
        self.left = saved.left;
        let trusted: BTreeMap<_, _> = saved.repos.iter().map(|(root, mark)| (root, mark.trust(root))).collect();
        for (path, file) in saved.files {
            // The innermost repository's word; a file of none has nothing to vouch for it.
            let trust = trusted
                .iter()
                .filter(|(root, _)| path.starts_with(root))
                .max_by_key(|(root, _)| root.components().count())
                .map_or(Trust::Unchanged, |(_, trust)| *trust);
            if trust == Trust::Nothing {
                continue;
            }
            // Gone, binary or grown too big: nothing to decide on.
            let Some(now) = read(&path) else { continue };
            self.put(path.clone(), file.base.clone(), file.text.clone());
            if let Some(entry) = self.files.get_mut(&path) {
                entry.confirmed = file.confirmed;
                entry.format = file.format;
            }
            if now == file.text {
                continue;
            }
            if trust == Trust::Unchanged {
                self.files.remove(&path);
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
            self.heads.retain(|root, _| {
                let root = ide_core::canonicalize(root).unwrap_or_else(|_| root.clone());
                trusted.get(&root) != Some(&Trust::Nothing)
            });
        }
        self.repos = saved
            .repos
            .iter()
            .filter(|(root, _)| trusted[root] != Trust::Nothing)
            .map(|(r, m)| (r.clone(), m.clone()))
            .collect();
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
        git(&root, &["init", "-q"]);
        Project { _tmp: tmp, root, dir: base.join("store/review") }
    }

    const BASE: &str = "a\nb\nc\nd\n";
    const EDITED: &str = "A\nb\nc\nD\n";

    fn git(dir: &Path, args: &[&str]) {
        let status = std::process::Command::new("git")
            .args(["-c", "user.name=t", "-c", "user.email=t@localhost", "-c", "commit.gpgsign=false"])
            .args(args)
            .current_dir(dir)
            .output()
            .unwrap();
        assert!(status.status.success(), "{args:?}: {}", String::from_utf8_lossy(&status.stderr));
    }

    fn commit(dir: &Path, message: &str) {
        git(dir, &["add", "-A"]);
        git(dir, &["commit", "-qm", message, "--allow-empty"]);
    }

    impl Project {
        /// Records the repository as a turn on review does.
        fn see(&self, state: &mut State) {
            let repo = ide_vcs::Repo::discover(&self.root).unwrap().unwrap();
            let step = state.head(&repo).unwrap();
            state.apply_head(step);
        }

        /// The folder goes and another repository takes its path, its file holding other text.
        fn recreate(&self, committed: bool) {
            std::fs::remove_dir_all(&self.root).unwrap();
            std::fs::create_dir_all(&self.root).unwrap();
            git(&self.root, &["init", "-q"]);
            if committed {
                self.write("other", "unrelated\n");
                commit(&self.root, "another");
            }
            self.write("a", "A\nsomething else\n");
        }

        fn write(&self, name: &str, text: &str) -> PathBuf {
            let path = self.root.join(name);
            std::fs::write(&path, text).unwrap();
            path
        }

        /// A queue in which the agent turned `BASE` into `EDITED`.
        fn pending(&self) -> (State, PathBuf) {
            let path = self.write("a", EDITED);
            let mut state = State::default();
            self.see(&mut state);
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

    #[test]
    fn a_background_command_alone_is_not_a_turn_under_way() {
        let p = project();
        let (mut state, _) = p.pending();
        state.background.insert("task".into());
        assert!(!state.saved().mid_turn);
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
        p.see(&mut state);
        state.change(path.clone(), None, "agent\n".into(), Author::Agent);
        state.confirm(&path);
        p.save(&state, false);
        assert!(p.reopen().files[&path].confirmed);
        p.write("made", "someone else's\n");
        assert!(!p.reopen().files[&path].confirmed);
    }

    #[test]
    fn a_queue_saved_before_there_was_a_limit_comes_back_whole() {
        let p = project();
        let text = "n".repeat(super::super::files::MAX_BYTES / 9);
        let mut saved = Saved::default();
        for i in 0..10 {
            let path = p.write(&i.to_string(), &format!("{i}{text}"));
            let file = SavedFile { base: None, text: format!("{i}{text}"), confirmed: true, format: None };
            saved.files.insert(path, file);
        }
        Store::new(p.dir.clone(), p.root.clone()).write(&saved).unwrap();
        let mut back = p.reopen();
        assert_eq!(back.files.len(), 10);
        back.change(
            p.root.join("late"),
            None,
            "agent
"
            .into(),
            Author::Agent,
        );
        assert_eq!(back.files.len(), 10);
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
    fn a_repository_recreated_at_the_same_path_takes_no_queue_back() {
        for (before, after) in [(true, true), (true, false), (false, true), (false, false)] {
            let p = project();
            if before {
                commit(&p.root, "first");
            }
            let (state, _) = p.pending();
            // After a broken turn every difference would pass for the agent's.
            p.save(&state, true);
            p.recreate(after);
            assert!(p.reopen().files.is_empty(), "commits before: {before}, after: {after}");
        }
    }

    #[test]
    fn a_fresh_clone_at_the_same_path_takes_no_queue_back() {
        let p = project();
        p.write("a", BASE);
        commit(&p.root, "first");
        let (state, _) = p.pending();
        p.save(&state, true);
        let clone = p.root.with_file_name("clone");
        git(p.root.parent().unwrap(), &["clone", "-q", "project", "clone"]);
        std::fs::remove_dir_all(&p.root).unwrap();
        std::fs::rename(clone, &p.root).unwrap();
        p.write("a", "A\nsomething else\n");
        assert!(p.reopen().files.is_empty());
    }

    #[test]
    fn a_folder_no_longer_a_repository_takes_no_queue_back() {
        let p = project();
        commit(&p.root, "first");
        let (state, _) = p.pending();
        p.save(&state, false);
        std::fs::remove_dir_all(p.root.join(".git")).unwrap();
        assert!(p.reopen().files.is_empty());
    }

    #[test]
    fn a_repository_nothing_tells_apart_keeps_only_unchanged_files() {
        for changed in [false, true] {
            let p = project();
            let (mut state, path) = p.pending();
            state.repos.values_mut().for_each(|mark| mark.dir = None);
            p.save(&state, true);
            if changed {
                p.write("a", "A\nB\nc\nD\n");
            }
            assert_eq!(p.reopen().files.contains_key(&path), !changed);
        }
    }

    #[test]
    fn git_work_while_closed_keeps_the_queue() {
        for work in ["commit", "amend", "reset", "checkout", "rebase", "first commit"] {
            let p = project();
            if work != "first commit" {
                commit(&p.root, "first");
                git(&p.root, &["branch", "-q", "other"]);
                commit(&p.root, "second");
            }
            let (state, path) = p.pending();
            p.save(&state, false);
            match work {
                "amend" => git(&p.root, &["commit", "-q", "--amend", "--allow-empty", "-m", "amended"]),
                "reset" => git(&p.root, &["reset", "-q", "--soft", "HEAD~1"]),
                "checkout" => git(&p.root, &["checkout", "-q", "other"]),
                "rebase" => git(&p.root, &["rebase", "-q", "--force-rebase", "HEAD~1"]),
                _ => commit(&p.root, "while closed"),
            }
            // "commit" takes the file with it; the agent's text stays on disk either way.
            p.write("a", EDITED);
            assert!(p.reopen().files.contains_key(&path), "{work}");
        }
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
