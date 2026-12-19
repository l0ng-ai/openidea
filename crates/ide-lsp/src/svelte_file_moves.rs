//! Reference updates for moved files from svelte-language-server, which has no
//! `workspace/willRenameFiles`. Its `$/getEditsForFileRename` (what VS Code's Svelte extension
//! asks after a move) updates the imports in Svelte files, and the imports of Svelte files in
//! TypeScript ones, which tsserver doesn't see. The IDE asks it before the move, with the other
//! servers, and keeps what they didn't already update.

use crate::uri::path_to_uri;
use crate::{LspManager, Target};
use ide_core::{FileEdit, IpcPath, TextEdit, WorkspaceEdit};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

pub(crate) const SERVER: &str = "svelte-language-server";
pub(crate) const METHOD: &str = "$/getEditsForFileRename";

/// The request for moving `from` to `to` (one move each: the server takes a single one).
pub(crate) fn request(from: &Path, to: &Path) -> Value {
    json!({ "oldUri": path_to_uri(from), "newUri": path_to_uri(to) })
}

/// Where `path` is before `moves` (from → to, folder?) when the server named it by where it goes:
/// it gives the edits of a moved file's own imports for the new path. The edits are made before
/// the move.
fn before_move(path: &Path, moves: &[(PathBuf, PathBuf, bool)]) -> PathBuf {
    for (from, to, is_dir) in moves {
        if path == to {
            return from.clone();
        }
        if *is_dir && let Ok(rest) = path.strip_prefix(to) {
            return from.join(rest);
        }
    }
    path.to_path_buf()
}

fn overlaps(a: &TextEdit, b: &TextEdit) -> bool {
    a.range == b.range || (a.range.start < b.range.end && b.range.start < a.range.end)
}

/// Adds the Svelte server's `svelte` edits to `edit`, from the other servers, leaving out those
/// they already make (tsserver updates the same TypeScript imports).
pub(crate) fn merge(edit: &mut WorkspaceEdit, svelte: WorkspaceEdit, moves: &[(PathBuf, PathBuf, bool)]) {
    for file in svelte.files {
        let FileEdit::Edit { path, edits, .. } = file else { continue };
        let path: IpcPath = before_move(&path, moves).into();
        // A server may name a file in several entries (one per move).
        let edits: Vec<TextEdit> = edits
            .into_iter()
            .filter(|e| {
                !edit.files.iter().any(|f| match f {
                    FileEdit::Edit { path: p, edits, .. } => *p == path && edits.iter().any(|o| overlaps(e, o)),
                    _ => false,
                })
            })
            .collect();
        if edits.is_empty() {
            continue;
        }
        let existing = edit.files.iter_mut().find_map(|f| match f {
            FileEdit::Edit { path: p, edits, .. } if *p == path => Some(edits),
            _ => None,
        });
        match existing {
            Some(existing) => existing.extend(edits),
            None => edit.files.push(FileEdit::Edit { path, edits, version: None }),
        }
    }
}

impl LspManager {
    /// Sends the documents open on `t` at or in `from` again. Asked for a folder's move, the
    /// server drops the documents in it, and asking for the way back reopens none: it would read
    /// them from the disk, without their unsaved text.
    pub(crate) fn reopen_svelte_documents(&self, t: &Target, from: &Path) {
        let docs = self.docs.lock();
        for d in docs.values().filter(|d| d.notebook.is_none() && d.path.starts_with(from)) {
            if !d.servers.iter().any(|a| a.server.id == t.server.id && a.opened_gen == Some(t.run.generation)) {
                continue;
            }
            let language_id = self.languages.server_language_id(&d.language, &t.server.name);
            if let Err(e) = t.run.peer.notify("textDocument/didOpen", d.did_open_params(&language_id)) {
                tracing::debug!("{}: didOpen: {e}", t.server.name);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_core::{Pos, Range};

    fn text_edit(line: u32, start: u32, end: u32, text: &str) -> TextEdit {
        TextEdit { range: Range::new(Pos::new(line, start), Pos::new(line, end)), new_text: text.into() }
    }

    fn file(path: &str, edits: Vec<TextEdit>) -> FileEdit {
        FileEdit::Edit { path: PathBuf::from(path).into(), edits, version: None }
    }

    #[test]
    fn asks_for_one_move() {
        let request = request(Path::new("/p/src/Button.svelte"), Path::new("/p/src/ui/Button.svelte"));
        assert_eq!(request["oldUri"], json!(path_to_uri(Path::new("/p/src/Button.svelte"))));
        assert_eq!(request["newUri"], json!(path_to_uri(Path::new("/p/src/ui/Button.svelte"))));
    }

    #[test]
    fn keeps_svelte_edits_the_other_servers_do_not_make() {
        let moves = [(PathBuf::from("/p/src/util.ts"), PathBuf::from("/p/src/lib/util.ts"), false)];
        let mut edit = WorkspaceEdit {
            files: vec![file("/p/src/main.ts", vec![text_edit(0, 23, 29, "./lib/util")])],
            ..Default::default()
        };
        let svelte = WorkspaceEdit {
            files: vec![
                // tsserver made this one already; the import of a Svelte file it doesn't see.
                file("/p/src/main.ts", vec![text_edit(0, 23, 29, "./lib/util"), text_edit(1, 17, 31, "./App.svelte")]),
                file("/p/src/App.svelte", vec![text_edit(2, 25, 31, "./lib/util")]),
                file("/p/src/Empty.svelte", vec![]),
            ],
            ..Default::default()
        };
        merge(&mut edit, svelte, &moves);
        assert_eq!(
            edit.files,
            vec![
                file("/p/src/main.ts", vec![text_edit(0, 23, 29, "./lib/util"), text_edit(1, 17, 31, "./App.svelte")]),
                file("/p/src/App.svelte", vec![text_edit(2, 25, 31, "./lib/util")]),
            ]
        );
    }

    #[test]
    fn leaves_out_edits_any_entry_for_the_file_makes() {
        let moves = [
            (PathBuf::from("/p/src/a.ts"), PathBuf::from("/p/src/lib/a.ts"), false),
            (PathBuf::from("/p/src/b.ts"), PathBuf::from("/p/src/lib/b.ts"), false),
        ];
        let mut edit = WorkspaceEdit {
            files: vec![
                file("/p/src/main.ts", vec![text_edit(0, 18, 21, "./lib/a")]),
                file("/p/src/main.ts", vec![text_edit(1, 18, 21, "./lib/b")]),
            ],
            ..Default::default()
        };
        let svelte = WorkspaceEdit {
            files: vec![
                file("/p/src/main.ts", vec![text_edit(0, 18, 21, "./lib/a.js")]),
                file("/p/src/main.ts", vec![text_edit(1, 18, 21, "./lib/b.js")]),
            ],
            ..Default::default()
        };
        let before = edit.files.clone();
        merge(&mut edit, svelte, &moves);
        assert_eq!(edit.files, before);
    }

    #[test]
    fn edits_a_moved_file_where_it_is_before_the_move() {
        let moves = [
            (PathBuf::from("/p/src/App.svelte"), PathBuf::from("/p/src/app/App.svelte"), false),
            (PathBuf::from("/p/src/widgets"), PathBuf::from("/p/src/ui"), true),
        ];
        let mut edit = WorkspaceEdit::default();
        let svelte = WorkspaceEdit {
            files: vec![
                file("/p/src/app/App.svelte", vec![text_edit(1, 25, 31, "../util")]),
                file("/p/src/ui/Card.svelte", vec![text_edit(1, 25, 32, "../util")]),
            ],
            ..Default::default()
        };
        merge(&mut edit, svelte, &moves);
        assert_eq!(
            edit.files,
            vec![
                file("/p/src/App.svelte", vec![text_edit(1, 25, 31, "../util")]),
                file("/p/src/widgets/Card.svelte", vec![text_edit(1, 25, 32, "../util")]),
            ]
        );
    }
}
