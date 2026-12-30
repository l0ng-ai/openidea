//! The queued files, with the size of their texts kept count of.

use super::File;
use std::collections::BTreeMap;
use std::ops::Deref;
use std::path::{Path, PathBuf};

/// What the queue's texts may take up together, both sides of every file: they are all held in
/// memory, and gone through whenever the queue is written down.
pub(super) const MAX_BYTES: usize = 64 << 20;

#[derive(Default)]
pub(super) struct Files {
    map: BTreeMap<PathBuf, File>,
    bytes: usize,
}

fn size(base: Option<&str>, text: &str) -> usize {
    base.map_or(0, str::len) + text.len()
}

impl File {
    fn size(&self) -> usize {
        size(self.base.as_deref(), &self.text)
    }
}

/// Read as the map it is; changed only by what keeps the count.
impl Deref for Files {
    type Target = BTreeMap<PathBuf, File>;

    fn deref(&self) -> &Self::Target {
        &self.map
    }
}

impl Files {
    /// Whether a new file of these texts stays within the limit.
    pub fn has_room(&self, base: Option<&str>, text: &str) -> bool {
        self.bytes + size(base, text) <= MAX_BYTES
    }

    pub fn insert(&mut self, path: PathBuf, file: File) {
        self.bytes += file.size();
        if let Some(previous) = self.map.insert(path, file) {
            self.bytes -= previous.size();
        }
    }

    pub fn remove(&mut self, path: &Path) -> Option<File> {
        let file = self.map.remove(path)?;
        self.bytes -= file.size();
        Some(file)
    }

    /// For a file's marks. Its texts change by `insert`.
    pub fn get_mut(&mut self, path: &Path) -> Option<&mut File> {
        self.map.get_mut(path)
    }
}

#[cfg(test)]
mod tests {
    use super::super::{Author, State};
    use super::MAX_BYTES;
    use std::path::PathBuf;

    const QUARTER: usize = MAX_BYTES / 4;

    fn path(name: &str) -> PathBuf {
        PathBuf::from("/project").join(name)
    }

    fn text(letter: &str, len: usize) -> String {
        letter.repeat(len)
    }

    fn agent(state: &mut State, name: &str, before: Option<&str>, after: &str) {
        state.change(path(name), before, after.into(), Author::Agent);
    }

    /// The whole room but a byte, on both sides of two files.
    fn full() -> State {
        let mut state = State::default();
        agent(&mut state, "a", Some(&text("o", QUARTER)), &text("n", QUARTER));
        agent(&mut state, "b", Some(&text("o", QUARTER)), &text("n", QUARTER - 1));
        state
    }

    fn queued(state: &State) -> Vec<&str> {
        state.files.keys().map(|p| p.file_name().unwrap().to_str().unwrap()).collect()
    }

    #[test]
    fn a_file_there_is_no_room_for_is_left_out_and_a_smaller_one_is_not() {
        let mut state = full();
        agent(&mut state, "c", Some("o"), "n");
        agent(&mut state, "d", None, "n");
        assert_eq!(queued(&state), ["a", "b", "d"]);
        assert!(state.left_out.contains(&path("c")));
        assert_eq!(state.files.bytes, MAX_BYTES);
    }

    #[test]
    fn a_file_left_out_stays_out_when_there_is_room_again() {
        let mut state = full();
        agent(&mut state, "c", Some("o"), "n\n");
        let revision = state.files[&path("a")].revision;
        assert!(state.keep(&path("a"), revision, None));
        // Its text before the agent would now be one the agent wrote.
        agent(&mut state, "c", Some("n\n"), "n\nmore\n");
        agent(&mut state, "d", Some("o"), "n");
        assert_eq!(queued(&state), ["b", "d"]);
    }

    #[test]
    fn a_waiting_file_grows_past_the_limit_with_its_base() {
        let mut state = full();
        let longer = text("n", QUARTER * 2);
        agent(&mut state, "a", Some(&text("n", QUARTER)), &longer);
        assert_eq!(state.files[&path("a")].text.len(), longer.len());
        assert_eq!(state.files[&path("a")].base.as_deref(), Some(text("o", QUARTER).as_str()));
        assert!(state.files.bytes > MAX_BYTES);
        agent(&mut state, "c", None, "n");
        assert_eq!(queued(&state), ["a", "b"]);
    }

    #[test]
    fn an_undone_change_comes_back_to_a_full_queue() {
        let mut state = full();
        let (old, new) = (text("o", QUARTER), text("n", QUARTER));
        state.change(path("a"), Some(&new), old.clone(), Author::Other);
        agent(&mut state, "d", None, &text("n", QUARTER * 2));
        assert_eq!(queued(&state), ["b", "d"]);
        state.change(path("a"), Some(&old), new, Author::Other);
        assert_eq!(state.files[&path("a")].base, Some(old));
    }

    #[test]
    fn the_size_follows_every_way_in_and_out() {
        let mut state = State::default();
        agent(&mut state, "a", Some("one\n"), "two\nthree\n");
        assert_eq!(state.files.bytes, 14);
        agent(&mut state, "a", Some("two\nthree\n"), "two\n");
        assert_eq!(state.files.bytes, 8);
        agent(&mut state, "b", None, "new\n");
        assert_eq!(state.files.bytes, 12);
        let file = state.files.remove(&path("a")).unwrap();
        assert_eq!(state.files.bytes, 4);
        state.files.insert(path("c"), file);
        assert_eq!(state.files.bytes, 12);
        state.forget_deleted(&path("b"));
        let revision = state.files[&path("c")].revision;
        assert!(state.keep(&path("c"), revision, None));
        assert_eq!((state.files.len(), state.files.bytes), (0, 0));
    }
}
