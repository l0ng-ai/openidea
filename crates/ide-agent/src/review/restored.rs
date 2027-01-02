//! Hunks that left the queue by their text going back to the base, kept until the IDE exits:
//! when exactly that text returns to that place (undo of an Undo, redo, a reload taken back,
//! `git stash pop`), the hunk waits for a decision again instead of counting as the user's edit.

use ide_vcs::{LineHunk, diff_hunks};
use std::collections::{BTreeMap, VecDeque};
use std::path::{Path, PathBuf};

const MAX_PER_FILE: usize = 200;
const MAX_BYTES: usize = 64 << 20;

struct Hunk {
    /// Order of removal, the oldest forgotten first.
    seq: u64,
    /// Line in the file's latest text where `base` now stands.
    at: usize,
    base: String,
    /// The hunk's last text before it was gone.
    text: String,
    /// The hunk was a whole file that did not exist before the agent.
    new_file: bool,
    /// An edit of the agent's named the file.
    confirmed: bool,
}

struct File {
    /// The latest text, to compare the next one with when the file has left the queue.
    text: String,
    hunks: VecDeque<Hunk>,
}

#[derive(Default)]
pub(super) struct Memory {
    files: BTreeMap<PathBuf, File>,
    seq: u64,
}

pub(super) struct Restored {
    /// The new text with the returned hunks still at their base: the rest of the change.
    pub rest: String,
    /// The file is new again.
    pub new_file: bool,
    /// An edit of the agent's named the file while each of the hunks waited.
    pub confirmed: bool,
}

fn lines(text: &str) -> Vec<&str> {
    text.split_inclusive('\n').collect()
}

/// Where line `at` of the old text is after `edits`.
fn moved(at: usize, edits: &[LineHunk]) -> usize {
    edits
        .iter()
        .filter(|e| (e.old_start + e.old_lines) as usize <= at && !(e.old_lines == 0 && e.old_start as usize == at))
        .fold(at, |at, e| at + e.lines as usize - e.old_lines as usize)
}

fn touches(edit: &LineHunk, start: usize, len: usize) -> bool {
    let (from, old) = (edit.old_start as usize, edit.old_lines as usize);
    if len == 0 || old == 0 { start <= from && from <= start + len } else { from < start + len && from + old > start }
}

impl Memory {
    pub fn paths(&self) -> impl Iterator<Item = &PathBuf> {
        self.files.keys()
    }

    pub fn text(&self, path: &Path) -> Option<&str> {
        self.files.get(path).map(|f| f.text.as_str())
    }

    /// Takes the hunks whose text `after` brought back to their places.
    pub fn restore(&mut self, path: &Path, before: &str, after: &str) -> Option<Restored> {
        let file = self.files.get_mut(path)?;
        if before.is_empty()
            && let Some(i) = file.hunks.iter().rposition(|h| h.new_file && h.text == after)
        {
            let confirmed = file.hunks.remove(i).is_some_and(|h| h.confirmed);
            return Some(Restored { rest: String::new(), new_file: true, confirmed });
        }
        let edits = diff_hunks(before, after);
        let (old, new) = (lines(before), lines(after));
        // Ranges of `after` and the base text they stand for.
        let mut found: Vec<(usize, usize, String)> = Vec::new();
        let mut confirmed = true;
        for i in (0..file.hunks.len()).rev() {
            let h = &file.hunks[i];
            if h.new_file {
                continue;
            }
            let (base, text) = (lines(&h.base), lines(&h.text));
            let to = moved(h.at, &edits);
            let end = to + text.len();
            let returned = edits.iter().any(|e| touches(e, h.at, base.len()))
                && old.get(h.at..h.at + base.len()) == Some(&base[..])
                && new.get(to..end) == Some(&text[..])
                // The line below tells an inserted or removed block from one that was there already.
                && new.get(end) == old.get(h.at + base.len());
            if returned && found.iter().all(|(from, until, _)| end <= *from || to >= *until) {
                found.push((to, end, h.base.clone()));
                confirmed &= h.confirmed;
                file.hunks.remove(i);
            }
        }
        if found.is_empty() {
            return None;
        }
        found.sort_by_key(|(from, ..)| std::cmp::Reverse(*from));
        let mut rest: Vec<&str> = new;
        for (from, until, base) in &found {
            rest.splice(*from..*until, lines(base));
        }
        Some(Restored { rest: rest.concat(), new_file: false, confirmed })
    }

    /// Moves the remembered places along with a change of the file.
    pub fn follow(&mut self, path: &Path, before: &str, after: &str) {
        let Some(file) = self.files.get_mut(path) else { return };
        if file.hunks.is_empty() {
            self.files.remove(path);
            return;
        }
        let edits = diff_hunks(before, after);
        for h in &mut file.hunks {
            h.at = moved(h.at, &edits);
        }
        after.clone_into(&mut file.text);
    }

    /// Remembers the pending hunks of `base..before` that the change to `after` took back to base.
    pub fn record(&mut self, path: &Path, base: Option<&str>, before: &str, after: &str, confirmed: bool) {
        let mut gone = Vec::new();
        match base {
            None if after.is_empty() && !before.is_empty() => {
                gone.push((0, String::new(), before.to_owned()));
            }
            None => {}
            Some(base) => {
                let edits = diff_hunks(before, after);
                let (old, new) = (lines(before), lines(after));
                for h in diff_hunks(base, before) {
                    let (start, len) = (h.start as usize, h.lines as usize);
                    if !edits.iter().any(|e| touches(e, start, len)) {
                        continue;
                    }
                    let was = lines(&h.old_text);
                    let to = moved(start, &edits);
                    let end = to + was.len();
                    if new.get(to..end) == Some(&was[..]) && new.get(end) == old.get(start + len) {
                        gone.push((to, h.old_text.clone(), old[start..start + len].concat()));
                    }
                }
            }
        }
        if gone.is_empty() {
            return;
        }
        let file =
            self.files.entry(path.to_owned()).or_insert_with(|| File { text: String::new(), hunks: VecDeque::new() });
        after.clone_into(&mut file.text);
        for (at, old, text) in gone {
            self.seq += 1;
            file.hunks.push_back(Hunk { seq: self.seq, at, base: old, text, new_file: base.is_none(), confirmed });
            if file.hunks.len() > MAX_PER_FILE {
                file.hunks.pop_front();
            }
        }
        self.trim();
    }

    fn trim(&mut self) {
        let size = |f: &File| f.text.len() + f.hunks.iter().map(|h| h.base.len() + h.text.len()).sum::<usize>();
        let mut total: usize = self.files.values().map(size).sum();
        while total > MAX_BYTES {
            let Some(path) = self
                .files
                .iter()
                .filter_map(|(path, f)| Some((f.hunks.front()?.seq, path)))
                .min()
                .map(|(_, path)| path.clone())
            else {
                return;
            };
            let Some(file) = self.files.get_mut(&path) else { return };
            let before = size(file);
            file.hunks.pop_front();
            if file.hunks.is_empty() {
                self.files.remove(&path);
                total -= before;
            } else {
                total -= before - size(file);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::{Author, State};
    use super::MAX_PER_FILE;
    use std::path::{Path, PathBuf};

    const BASE: &str = "a\nold\nb\nc\nd\n";
    const EDITED: &str = "a\nnew\nb\nc\nd\n";

    fn path() -> PathBuf {
        PathBuf::from("/project/a.txt")
    }

    /// The queue after the agent turned `base` into `edited`.
    fn pending(base: &str, edited: &str) -> State {
        let mut state = State::default();
        state.change(path(), Some(base), edited.into(), Author::Agent);
        state
    }

    fn user(state: &mut State, before: &str, after: &str) {
        state.change(path(), Some(before), after.into(), Author::Other);
    }

    fn base(state: &State) -> Option<(Option<&str>, u32)> {
        state.files.get(Path::new(&path())).map(|f| (f.base.as_deref(), f.hunks))
    }

    #[test]
    fn the_exact_text_coming_back_brings_the_hunk_back() {
        let mut state = pending(BASE, EDITED);
        user(&mut state, EDITED, BASE);
        assert_eq!(base(&state), None);
        user(&mut state, BASE, EDITED);
        assert_eq!(base(&state), Some((Some(BASE), 1)));
        // Redo and undo again.
        user(&mut state, EDITED, BASE);
        user(&mut state, BASE, EDITED);
        assert_eq!(base(&state), Some((Some(BASE), 1)));
    }

    #[test]
    fn the_place_follows_edits_above_it() {
        let mut state = pending(BASE, EDITED);
        user(&mut state, EDITED, BASE);
        user(&mut state, BASE, "0\n1\na\nold\nb\nc\nd\n");
        user(&mut state, "0\n1\na\nold\nb\nc\nd\n", "0\n1\na\nnew\nb\nc\nd\n");
        assert_eq!(base(&state), Some((Some("0\n1\na\nold\nb\nc\nd\n"), 1)));
    }

    #[test]
    fn other_text_or_another_place_is_the_users_own() {
        let mut state = pending(BASE, EDITED);
        user(&mut state, EDITED, BASE);
        user(&mut state, BASE, "a\nnewer\nb\nc\nd\n");
        assert_eq!(base(&state), None);
        let mut state = pending(BASE, EDITED);
        user(&mut state, EDITED, BASE);
        user(&mut state, BASE, "a\nold\nb\nnew\nd\n");
        assert_eq!(base(&state), None);
    }

    #[test]
    fn undoing_the_users_own_edit_makes_no_hunk() {
        let mut state = pending(BASE, EDITED);
        user(&mut state, EDITED, "a\nnew\nb\nmine\nd\n");
        user(&mut state, "a\nnew\nb\nmine\nd\n", EDITED);
        assert_eq!(base(&state), Some((Some(BASE), 1)));
    }

    #[test]
    fn added_and_deleted_hunks_come_back() {
        let added = "a\nold\nx\ny\nb\nc\nd\n";
        let mut state = pending(BASE, added);
        user(&mut state, added, BASE);
        user(&mut state, BASE, added);
        assert_eq!(base(&state), Some((Some(BASE), 1)));

        let deleted = "a\nc\nd\n";
        let mut state = pending(BASE, deleted);
        user(&mut state, deleted, BASE);
        assert_eq!(base(&state), None);
        user(&mut state, BASE, deleted);
        assert_eq!(base(&state), Some((Some(BASE), 1)));
    }

    #[test]
    fn several_hunks_come_back_in_one_edit_beside_pending_ones() {
        let base_text = "a\nb\nc\nd\ne\nf\ng\n";
        let edited = "A\nA2\nb\nc\nD\ne\nf\nG\n";
        let undone = "a\nb\nc\nd\ne\nf\nG\n";
        let mut state = pending(base_text, edited);
        user(&mut state, edited, undone);
        assert_eq!(base(&state), Some((Some(base_text), 1)));
        user(&mut state, undone, edited);
        assert_eq!(base(&state), Some((Some(base_text), 3)));
    }

    #[test]
    fn an_emptied_new_file_comes_back_as_new() {
        let mut state = State::default();
        state.change(path(), None, "made\n".into(), Author::Agent);
        // `None` above is "there was no file".
        assert_eq!(base(&state), Some((None, 1)));
        user(&mut state, "made\n", "");
        assert_eq!(base(&state), None);
        user(&mut state, "", "made\n");
        assert_eq!(base(&state), Some((None, 1)));
    }

    #[test]
    fn a_file_remembers_its_last_two_hundred_hunks() {
        let lines = |mark: &dyn Fn(usize) -> &'static str| -> String {
            (0..MAX_PER_FILE + 1).map(|i| format!("{}{i}\nsame {i}\n", mark(i))).collect()
        };
        let base_text = lines(&|_| "old ");
        let edited = lines(&|_| "new ");
        let mut state = pending(&base_text, &edited);
        let mut current = edited.clone();
        for i in 0..=MAX_PER_FILE {
            let next = current.replacen(&format!("new {i}\n"), &format!("old {i}\n"), 1);
            user(&mut state, &current, &next);
            current = next;
        }
        assert_eq!(base(&state), None);
        let first = current.replacen("old 0\n", "new 0\n", 1);
        user(&mut state, &current, &first);
        assert_eq!(base(&state), None);
        let last = first.replacen(&format!("old {MAX_PER_FILE}\n"), &format!("new {MAX_PER_FILE}\n"), 1);
        user(&mut state, &first, &last);
        assert_eq!(base(&state).unwrap().1, 1);
    }

    #[test]
    fn the_oldest_hunks_are_forgotten_past_the_total_size() {
        let mut state = State::default();
        let (old, new) = ("o".repeat(8 << 20), "n".repeat(8 << 20));
        let files: Vec<_> = (0..4).map(|i| PathBuf::from(format!("/project/{i}"))).collect();
        for file in &files {
            state.change(file.clone(), Some(&old), new.clone(), Author::Agent);
            state.change(file.clone(), Some(&new), old.clone(), Author::Other);
        }
        state.change(files[0].clone(), Some(&old), new.clone(), Author::Other);
        assert!(!state.files.contains_key(&files[0]));
        state.change(files[3].clone(), Some(&old), new.clone(), Author::Other);
        assert!(state.files.contains_key(&files[3]));
    }

    #[test]
    fn a_file_something_can_come_back_to_is_remembered_without_keeping_the_queue_active() {
        let mut state = pending(BASE, EDITED);
        user(&mut state, EDITED, BASE);
        assert!(!state.active());
        assert_eq!(state.removed.paths().count(), 1);
    }
}
