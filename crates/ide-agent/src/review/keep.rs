//! Keep: the shown text of a hunk, or of a file, becomes the base. Nothing is written.

use super::{State, Vouched, format, text_hash};
use ide_vcs::diff_hunks;
use std::path::Path;

impl State {
    /// Accepts the hunk at `hunk` (its first line and length in the current text), or every
    /// hunk of the file without one. `false`, with nothing changed, when the file is no longer
    /// what was shown as `revision`.
    pub(super) fn keep(&mut self, path: &Path, revision: u32, hunk: Option<(u32, u32)>) -> bool {
        if self.deleted.contains(path) || self.waits(path) {
            return false;
        }
        let Some(file) = self.files.get(path).filter(|f| f.revision == revision) else { return false };
        let text = file.text.clone();
        let base = match hunk {
            None => text.clone(),
            Some((start, len)) => {
                let base = file.base.as_deref().unwrap_or_default();
                let Some(h) = diff_hunks(base, &text).into_iter().find(|h| h.start == start && h.lines == len) else {
                    return false;
                };
                let new: Vec<_> = text.split_inclusive('\n').collect();
                let mut lines: Vec<_> = base.split_inclusive('\n').collect();
                lines.splice(
                    h.old_start as usize..(h.old_start + h.old_lines) as usize,
                    new[h.start as usize..(h.start + h.lines) as usize].iter().copied(),
                );
                lines.concat()
            }
        };
        self.put(path.to_owned(), Some(base), text.clone());
        // Accepted bytes are the user's from here on, as the disk has them at this moment.
        let disk = std::fs::read(path).ok().and_then(|bytes| format::decode(&bytes));
        match self.files.get_mut(path) {
            // Part of the file: the new base was never on disk as a whole. It keeps the old
            // one's format only while the file is still written that way.
            Some(file) => {
                let now = disk.map(|(_, format)| format);
                file.format = file.format.take().filter(|old| now.is_some_and(|now| old.restorable_in(&now)));
            }
            None => {
                self.left.remove(path);
                match disk.filter(|(on_disk, _)| *on_disk == text) {
                    Some((on_disk, format)) => {
                        let vouched = Vouched { text: text_hash(&on_disk), format: Some(format) };
                        self.vouched.insert(path.to_owned(), vouched);
                    }
                    None => {
                        self.vouched.remove(path);
                    }
                }
            }
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use super::super::{Author, Pending, State};
    use std::path::{Path, PathBuf};

    const BASE: &str = "a\nb\nc\nd\ne\nf\ng\n";
    const EDITED: &str = "A\nb\nc\nD\nD2\ne\nf\nG\n";

    fn path() -> PathBuf {
        PathBuf::from("/project/a.txt")
    }

    fn pending(base: &str, edited: &str) -> State {
        let mut state = State::default();
        state.change(path(), Some(base), edited.into(), Author::Agent);
        state
    }

    fn file(state: &State) -> Option<(Option<&str>, &str, u32)> {
        state.files.get(Path::new(&path())).map(|f| (f.base.as_deref(), f.text.as_str(), f.hunks))
    }

    fn revision(state: &State) -> u32 {
        state.files[&path()].revision
    }

    #[test]
    fn accepts_the_named_hunk_only_and_keeps_the_text() {
        let mut state = pending(BASE, EDITED);
        let shown = revision(&state);
        assert!(state.keep(&path(), shown, Some((3, 2))));
        assert_eq!(file(&state), Some((Some("a\nb\nc\nD\nD2\ne\nf\ng\n"), EDITED, 2)));
        assert!(revision(&state) > shown);
    }

    #[test]
    fn accepts_a_deletion_and_the_last_hunk_leaves_the_queue() {
        let mut state = pending(BASE, "a\nc\nd\ne\nf\ng\n");
        let shown = revision(&state);
        assert!(state.keep(&path(), shown, Some((1, 0))));
        assert_eq!(file(&state), None);
    }

    #[test]
    fn accepts_the_whole_file() {
        let mut state = pending(BASE, EDITED);
        let shown = revision(&state);
        assert!(state.keep(&path(), shown, None));
        assert_eq!(file(&state), None);
    }

    #[test]
    fn keeps_a_new_file() {
        let mut state = State::default();
        state.change(path(), None, "made\n".into(), Author::Agent);
        let shown = revision(&state);
        assert!(state.keep(&path(), shown, Some((0, 1))));
        assert_eq!(file(&state), None);
    }

    #[test]
    fn accepts_the_users_edit_inside_the_hunk_with_it() {
        let mut state = pending(BASE, EDITED);
        state.change(path(), Some(EDITED), EDITED.replace("A\n", "A, fixed\n"), Author::Other);
        let shown = revision(&state);
        assert!(state.keep(&path(), shown, Some((0, 1))));
        assert!(file(&state).unwrap().0.unwrap().starts_with("A, fixed\n"));
    }

    #[test]
    fn refuses_what_was_not_shown() {
        let mut state = pending(BASE, EDITED);
        let shown = revision(&state);
        // The agent rewrote the file since.
        state.change(path(), Some(EDITED), EDITED.replace("A\n", "other\n"), Author::Agent);
        assert!(!state.keep(&path(), shown, Some((0, 1))));
        assert!(!state.keep(&path(), shown, None));
        // Bounds that are no hunk.
        let now = revision(&state);
        assert!(!state.keep(&path(), now, Some((1, 1))));
        assert_eq!(file(&state).unwrap().2, 3);
    }

    #[test]
    fn refuses_a_file_whose_change_waits_for_its_author() {
        let mut state = pending(BASE, EDITED);
        let shown = revision(&state);
        state.pending.push(Pending {
            modified: None,
            edit: super::super::Edit {
                absent: false,
                path: path(),
                origin: super::super::Origin::Disk,
                before: EDITED.into(),
                after: "x\n".into(),
            },
            since: std::time::Instant::now(),
            enabled: Default::default(),
        });
        assert!(!state.keep(&path(), shown, None));
    }

    #[test]
    fn a_kept_hunk_does_not_come_back_as_a_removed_one() {
        let mut state = pending(BASE, EDITED);
        let shown = revision(&state);
        assert!(state.keep(&path(), shown, None));
        state.change(path(), Some(EDITED), BASE.into(), Author::Other);
        state.change(path(), Some(BASE), EDITED.into(), Author::Other);
        assert_eq!(file(&state), None);
    }
}
