use ide_core::{ChangeSet, FileEdit, FileMove, LanguageId, NullSink, Pos, Range, TextChange, TextEdit, WorkspaceEdit};
use ide_core::{IdeEvent, error::ErrorKind};
use ide_workspace::Documents;
use parking_lot::Mutex;
use std::path::Path;
use std::sync::Arc;

fn documents() -> Documents {
    Documents::new(Arc::new(NullSink), Box::new(|_, _| LanguageId::plain_text()))
}

fn meta(path: &std::path::Path) -> std::path::PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push(".meta");
    name.into()
}

fn unity_project() -> tempfile::TempDir {
    let tmp = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(tmp.path().join("Assets")).unwrap();
    std::fs::create_dir_all(tmp.path().join("ProjectSettings")).unwrap();
    std::fs::write(tmp.path().join("ProjectSettings/ProjectVersion.txt"), "m_EditorVersion: 2022.3.40f1\n").unwrap();
    tmp
}

#[test]
fn unity_rename_chain_and_delete_share_metadata_undo() {
    let tmp = unity_project();
    let original = tmp.path().join("Assets/Player.cs");
    let renamed = tmp.path().join("Assets/Hero.cs");
    std::fs::write(&original, "old").unwrap();
    std::fs::write(meta(&original), "guid: unchanged").unwrap();
    let (docs, events) = recorded_documents();
    docs.apply_workspace_edit(&WorkspaceEdit {
        files: vec![
            FileEdit::Rename { from: original.clone().into(), to: renamed.clone().into() },
            FileEdit::Delete { path: renamed.clone().into(), recursive: false },
        ],
        ..Default::default()
    })
    .unwrap();
    for path in [&original, &renamed, &meta(&original), &meta(&renamed)] {
        assert!(!path.exists(), "{} should be removed", path.display());
    }
    docs.undo_workspace_edit(undo_id(&events)).unwrap();
    assert_eq!(std::fs::read_to_string(&original).unwrap(), "old");
    assert_eq!(std::fs::read_to_string(meta(&original)).unwrap(), "guid: unchanged");
    assert!(!renamed.exists() && !meta(&renamed).exists());
}

#[test]
fn unity_metadata_conflict_keeps_earlier_edits_unchanged() {
    let tmp = unity_project();
    let original = tmp.path().join("Assets/Player.cs");
    let renamed = tmp.path().join("Assets/Hero.cs");
    std::fs::write(&original, "old").unwrap();
    std::fs::write(meta(&original), "guid: original").unwrap();
    std::fs::write(meta(&renamed), "guid: orphan").unwrap();
    assert!(
        documents()
            .apply_workspace_edit(&WorkspaceEdit {
                files: vec![
                    edit(&original, "new"),
                    FileEdit::Rename { from: original.clone().into(), to: renamed.clone().into() }
                ],
                ..Default::default()
            })
            .is_err()
    );
    assert_eq!(std::fs::read_to_string(&original).unwrap(), "old");
    assert_eq!(std::fs::read_to_string(meta(&original)).unwrap(), "guid: original");
    assert_eq!(std::fs::read_to_string(meta(&renamed)).unwrap(), "guid: orphan");
}

#[test]
fn unity_folder_rename_then_child_rename_preserves_metadata() {
    let tmp = unity_project();
    let folder = tmp.path().join("Assets/Before");
    let moved = tmp.path().join("Assets/After");
    std::fs::create_dir(&folder).unwrap();
    std::fs::write(meta(&folder), "folder guid").unwrap();
    std::fs::write(folder.join("Player.cs"), "old").unwrap();
    std::fs::write(meta(&folder.join("Player.cs")), "script guid").unwrap();
    let (docs, events) = recorded_documents();
    docs.apply_workspace_edit(&WorkspaceEdit {
        files: vec![
            FileEdit::Rename { from: folder.clone().into(), to: moved.clone().into() },
            FileEdit::Rename { from: moved.join("Player.cs").into(), to: moved.join("Hero.cs").into() },
        ],
        ..Default::default()
    })
    .unwrap();
    assert_eq!(std::fs::read_to_string(meta(&moved)).unwrap(), "folder guid");
    assert_eq!(std::fs::read_to_string(meta(&moved.join("Hero.cs"))).unwrap(), "script guid");
    assert!(!meta(&moved.join("Player.cs")).exists());
    docs.undo_workspace_edit(undo_id(&events)).unwrap();
    assert_eq!(std::fs::read_to_string(meta(&folder.join("Player.cs"))).unwrap(), "script guid");
    assert!(!moved.exists() && !meta(&moved).exists());
}

fn edit(path: &Path, text: &str) -> FileEdit {
    FileEdit::Edit {
        path: path.to_owned().into(),
        version: None,
        edits: vec![TextEdit { range: Range::new(Pos::new(0, 0), Pos::new(0, 3)), new_text: text.into() }],
    }
}

/// A refactoring writes a file in place, so its other hard links see the change; undoing it
/// must put the old text back the same way rather than replace only this path.
#[cfg(unix)]
#[test]
fn undo_restores_a_hard_linked_file_in_place() {
    let tmp = tempfile::tempdir().unwrap();
    let file = tmp.path().join("a.txt");
    let link = tmp.path().join("b.txt");
    std::fs::write(&file, "old\n").unwrap();
    std::fs::hard_link(&file, &link).unwrap();
    let (docs, events) = recorded_documents();
    docs.apply_workspace_edit(&WorkspaceEdit { files: vec![edit(&file, "new")], ..Default::default() }).unwrap();
    assert_eq!(std::fs::read_to_string(&link).unwrap(), "new\n");
    docs.undo_workspace_edit(undo_id(&events)).unwrap();
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "old\n");
    assert_eq!(std::fs::read_to_string(&link).unwrap(), "old\n");
}

/// Undo of a path another file was moved to puts a copy back, and leaves that other file's
/// hard links with their own text.
#[cfg(unix)]
#[test]
fn undo_does_not_write_into_a_file_moved_onto_the_path() {
    let tmp = tempfile::tempdir().unwrap();
    let [a, b, c, link] = ["a.txt", "b.txt", "c.txt", "link.txt"].map(|name| tmp.path().join(name));
    std::fs::write(&a, "aaa\n").unwrap();
    std::fs::write(&c, "ccc\n").unwrap();
    std::fs::hard_link(&c, &link).unwrap();
    let (docs, events) = recorded_documents();
    docs.apply_workspace_edit(&WorkspaceEdit {
        files: vec![
            FileEdit::Rename { from: a.clone().into(), to: b.clone().into() },
            FileEdit::Rename { from: c.clone().into(), to: a.clone().into() },
        ],
        ..Default::default()
    })
    .unwrap();
    docs.undo_workspace_edit(undo_id(&events)).unwrap();
    assert_eq!(std::fs::read_to_string(&a).unwrap(), "aaa\n");
    assert_eq!(std::fs::read_to_string(&c).unwrap(), "ccc\n");
    assert!(!b.exists());
    assert_eq!(std::fs::read_to_string(&link).unwrap(), "ccc\n");
}

/// The copy kept while a hard-linked file is written in place goes with the undo snapshot, not
/// beside the file, so a folder that allows no new file can still be undone.
#[cfg(unix)]
#[test]
fn undo_restores_a_hard_linked_file_in_a_read_only_folder() {
    use std::os::unix::fs::PermissionsExt;

    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path().join("dir");
    std::fs::create_dir(&dir).unwrap();
    let file = dir.join("a.txt");
    let link = tmp.path().join("b.txt");
    std::fs::write(&file, "old\n").unwrap();
    std::fs::hard_link(&file, &link).unwrap();
    let (docs, events) = recorded_documents();
    docs.apply_workspace_edit(&WorkspaceEdit { files: vec![edit(&file, "new")], ..Default::default() }).unwrap();
    std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o555)).unwrap();
    // Privileged test runners can bypass directory permissions.
    if std::fs::File::create(dir.join("probe")).is_ok() {
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        return;
    }
    let undone = docs.undo_workspace_edit(undo_id(&events));
    std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755)).unwrap();

    undone.unwrap();
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "old\n");
    assert_eq!(std::fs::read_to_string(&link).unwrap(), "old\n");
    assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1, "no copy left behind");
}

/// A file with no other link is replaced on undo, as before, not truncated and written in place.
#[cfg(unix)]
#[test]
fn undo_replaces_a_file_with_one_link() {
    use std::os::unix::fs::MetadataExt;

    let tmp = tempfile::tempdir().unwrap();
    let file = tmp.path().join("a.txt");
    std::fs::write(&file, "old\n").unwrap();
    let (docs, events) = recorded_documents();
    docs.apply_workspace_edit(&WorkspaceEdit { files: vec![edit(&file, "new")], ..Default::default() }).unwrap();
    // Held open, the edited file keeps its inode number from being reused.
    let mut edited = std::fs::File::open(&file).unwrap();
    docs.undo_workspace_edit(undo_id(&events)).unwrap();
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "old\n");
    assert_ne!(std::fs::metadata(&file).unwrap().ino(), edited.metadata().unwrap().ino());
    let mut text = String::new();
    std::io::Read::read_to_string(&mut edited, &mut text).unwrap();
    assert_eq!(text, "new\n", "the edited file was replaced, not written");
}

#[test]
fn later_failure_preserves_disk_and_unsaved_buffer() {
    let tmp = tempfile::tempdir().unwrap();
    let first = tmp.path().join("first.txt");
    let missing = tmp.path().join("missing.txt");
    std::fs::write(&first, "old\n").unwrap();
    let docs = documents();
    let info = docs.open(&first).unwrap();
    docs.edit(info.id, info.version, ChangeSet { changes: vec![TextChange { from: 0, to: 3, insert: "own".into() }] })
        .unwrap();
    let result = docs.apply_workspace_edit(&WorkspaceEdit {
        files: vec![edit(&first, "new"), edit(&missing, "bad")],
        ..Default::default()
    });
    assert!(result.is_err());
    assert_eq!(std::fs::read_to_string(&first).unwrap(), "old\n");
    let after = docs.snapshot(info.id).unwrap();
    assert_eq!(after.text, "own\n");
    assert!(after.dirty);
}

/// Undoing a workspace edit keeps the warning about a file changed on disk under unsaved
/// edits: autosave still leaves the external change alone.
#[test]
fn rollback_keeps_a_disk_conflict_of_an_unsaved_buffer() {
    let tmp = tempfile::tempdir().unwrap();
    let first = tmp.path().join("first.txt");
    std::fs::write(&first, "old\n").unwrap();
    let (docs, events) = recorded_documents();
    let info = docs.open(&first).unwrap();
    docs.edit(info.id, info.version, ChangeSet { changes: vec![TextChange { from: 0, to: 3, insert: "own".into() }] })
        .unwrap();
    // An external write under the unsaved buffer, warned about before the refactoring.
    let mtime = std::fs::metadata(&first).unwrap().modified().unwrap() + std::time::Duration::from_secs(2);
    std::fs::write(&first, "ext\n").unwrap();
    std::fs::File::options().write(true).open(&first).unwrap().set_modified(mtime).unwrap();
    docs.on_disk_changed(std::slice::from_ref(&first));
    docs.apply_workspace_edit(&WorkspaceEdit { files: vec![edit(&first, "new")], ..Default::default() }).unwrap();
    docs.undo_workspace_edit(undo_id(&events)).unwrap();
    let snap = docs.snapshot(info.id).unwrap();
    assert_eq!(snap.text, "own\n");
    assert!(snap.dirty);
    assert!(!docs.autosave(info.id).unwrap(), "autosave must not overwrite the external change");
    assert_eq!(std::fs::read_to_string(&first).unwrap(), "ext\n");
}

#[test]
fn create_conflict_does_not_modify_earlier_files() {
    let tmp = tempfile::tempdir().unwrap();
    let first = tmp.path().join("first.txt");
    let existing = tmp.path().join("exists.txt");
    std::fs::write(&first, "old\n").unwrap();
    std::fs::write(&existing, "keep").unwrap();
    let docs = documents();
    let result = docs.apply_workspace_edit(&WorkspaceEdit {
        files: vec![edit(&first, "new"), FileEdit::Create { path: existing.clone().into(), overwrite: false }],
        ..Default::default()
    });
    assert!(result.is_err());
    assert_eq!(std::fs::read_to_string(&first).unwrap(), "old\n");
    assert_eq!(std::fs::read_to_string(existing).unwrap(), "keep");
}

fn recorded_documents() -> (Documents, Arc<Mutex<Vec<IdeEvent>>>) {
    let events = Arc::new(Mutex::new(Vec::new()));
    let sink = events.clone();
    (Documents::new(Arc::new(move |event| sink.lock().push(event)), Box::new(|_, _| LanguageId::plain_text())), events)
}

fn undo_id(events: &Mutex<Vec<IdeEvent>>) -> u32 {
    events
        .lock()
        .iter()
        .rev()
        .find_map(|event| match event {
            IdeEvent::WorkspaceEditApplied { id, .. } => Some(*id),
            _ => None,
        })
        .expect("successful transaction has one undo record")
}

#[test]
fn applied_event_lists_the_files_the_edit_renamed() {
    for by_agent in [false, true] {
        let tmp = tempfile::tempdir().unwrap();
        let from = tmp.path().join("ListPrice.java");
        let to = tmp.path().join("BasePrice.java");
        let user = tmp.path().join("BulkDiscount.java");
        std::fs::write(&from, "old").unwrap();
        std::fs::write(&user, "old\n").unwrap();
        let (docs, events) = recorded_documents();
        let edit = WorkspaceEdit {
            files: vec![edit(&user, "new"), FileEdit::Rename { from: from.clone().into(), to: to.clone().into() }],
            ..Default::default()
        };
        if by_agent { docs.apply_agent_workspace_edit(&edit) } else { docs.apply_workspace_edit(&edit) }.unwrap();
        let moves = events
            .lock()
            .iter()
            .find_map(|event| match event {
                IdeEvent::WorkspaceEditApplied { moves, .. } => Some(moves.clone()),
                _ => None,
            })
            .unwrap();
        assert_eq!(moves, vec![FileMove { from: from.into(), to: to.into() }], "by_agent: {by_agent}");
    }
}

#[test]
fn applied_event_lists_no_moves_for_text_edits() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("a.txt");
    std::fs::write(&path, "old\n").unwrap();
    let (docs, events) = recorded_documents();
    docs.apply_workspace_edit(&WorkspaceEdit { files: vec![edit(&path, "new")], ..Default::default() }).unwrap();
    assert!(
        events.lock().iter().any(|e| matches!(e, IdeEvent::WorkspaceEditApplied { moves, .. } if moves.is_empty()))
    );
}

#[test]
fn undo_keeps_the_encoding_chosen_for_a_file_opened_after_the_edit() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("legacy.txt");
    std::fs::write(&path, b"abc\xC3\xA9").unwrap();
    let (docs, events) = recorded_documents();
    docs.apply_workspace_edit(&WorkspaceEdit { files: vec![edit(&path, "new")], ..Default::default() }).unwrap();
    let info = docs.open(&path).unwrap();
    docs.set_encoding(info.id, "windows-1252", true).unwrap();
    assert_eq!(docs.snapshot(info.id).unwrap().text, "newÃ©");
    docs.undo_workspace_edit(undo_id(&events)).unwrap();
    let snapshot = docs.snapshot(info.id).unwrap();
    assert_eq!((snapshot.text.as_str(), snapshot.encoding.as_str()), ("abcÃ©", "windows-1252"));
}

#[test]
fn undo_keeps_the_editorconfig_charset_of_a_file_opened_after_the_edit() {
    let tmp = tempfile::tempdir().unwrap();
    std::fs::write(tmp.path().join(".editorconfig"), "root = true\n[*.txt]\ncharset = iso-8859-15\n").unwrap();
    let path = tmp.path().join("legacy.txt");
    std::fs::write(&path, b"abc\xA4").unwrap();
    let (docs, events) = recorded_documents();
    docs.apply_workspace_edit(&WorkspaceEdit { files: vec![edit(&path, "new")], ..Default::default() }).unwrap();
    let info = docs.open(&path).unwrap();
    assert_eq!((info.text.as_str(), info.encoding.as_str()), ("new€", "iso-8859-15"));
    docs.undo_workspace_edit(undo_id(&events)).unwrap();
    let snapshot = docs.snapshot(info.id).unwrap();
    assert_eq!((snapshot.text.as_str(), snapshot.encoding.as_str()), ("abc€", "iso-8859-15"));
}

#[test]
fn stale_document_version_rejects_the_whole_edit() {
    let tmp = tempfile::tempdir().unwrap();
    let a = tmp.path().join("a.txt");
    let b = tmp.path().join("b.txt");
    std::fs::write(&a, "old\n").unwrap();
    std::fs::write(&b, "old\n").unwrap();
    let docs = documents();
    let info = docs.open(&b).unwrap();
    docs.edit(info.id, 0, ChangeSet { changes: vec![TextChange { from: 0, to: 0, insert: "own ".into() }] }).unwrap();
    let mut second = edit(&b, "new");
    if let FileEdit::Edit { version, .. } = &mut second {
        *version = Some(0);
    }
    let result =
        docs.apply_workspace_edit(&WorkspaceEdit { files: vec![edit(&a, "new"), second], ..Default::default() });
    assert_eq!(result.unwrap_err().kind, ErrorKind::OutOfSync);
    assert_eq!(std::fs::read_to_string(&a).unwrap(), "old\n");
    assert_eq!(docs.snapshot(info.id).unwrap().text, "own old\n");
    assert!(docs.is_dirty(info.id).unwrap());
}

#[test]
fn matching_document_version_is_applied() {
    let tmp = tempfile::tempdir().unwrap();
    let a = tmp.path().join("a.txt");
    std::fs::write(&a, "old\n").unwrap();
    let docs = documents();
    let info = docs.open(&a).unwrap();
    let mut operation = edit(&a, "new");
    if let FileEdit::Edit { version, .. } = &mut operation {
        *version = Some(info.version as i32);
    }
    docs.apply_workspace_edit(&WorkspaceEdit { files: vec![operation], ..Default::default() }).unwrap();
    assert_eq!(docs.snapshot(info.id).unwrap().text, "new\n");
    assert_eq!(std::fs::read_to_string(a).unwrap(), "new\n");
}

#[test]
fn versioned_edit_of_a_closed_file_is_guarded_by_its_preconditions() {
    // gopls versions every file of a rename, including ones the editor never opened.
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("closed.txt");
    std::fs::write(&path, "old\n").unwrap();
    let docs = documents();
    let versioned = || {
        let mut operation = edit(&path, "new");
        if let FileEdit::Edit { version, .. } = &mut operation {
            *version = Some(0);
        }
        WorkspaceEdit { files: vec![operation], ..Default::default() }
    };
    // Without a snapshot of what the server saw, a version for a closed file can't be trusted.
    assert_eq!(docs.apply_workspace_edit(&versioned()).unwrap_err().kind, ErrorKind::OutOfSync);
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "old\n");

    let mut changed = versioned();
    docs.prepare_workspace_edit(&mut changed).unwrap();
    std::fs::write(&path, "own\n").unwrap();
    assert_eq!(docs.apply_workspace_edit(&changed).unwrap_err().kind, ErrorKind::OutOfSync);
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "own\n");

    std::fs::write(&path, "old\n").unwrap();
    let mut prepared = versioned();
    docs.prepare_workspace_edit(&mut prepared).unwrap();
    docs.apply_workspace_edit(&prepared).unwrap();
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "new\n");
}

#[test]
fn a_server_edit_versions_files_the_editor_never_opened() {
    let tmp = tempfile::tempdir().unwrap();
    let open = tmp.path().join("open.txt");
    let created = tmp.path().join("created.txt");
    std::fs::write(&open, "old\n").unwrap();
    let docs = documents();
    let info = docs.open(&open).unwrap();
    let versioned = |path: &Path, version: u32, edits: Vec<TextEdit>| FileEdit::Edit {
        path: path.to_owned().into(),
        edits,
        version: Some(version as i32),
    };
    let insert =
        |text: &str| vec![TextEdit { range: Range::new(Pos::new(0, 0), Pos::new(0, 0)), new_text: text.into() }];
    let replace = vec![TextEdit { range: Range::new(Pos::new(0, 0), Pos::new(0, 3)), new_text: "new".into() }];
    // gopls's "Extract declarations to new file": the open file at its version, and a new file it
    // versions 0, as every file it read from disk.
    let extract = |version| WorkspaceEdit {
        files: vec![
            versioned(&open, version, replace.clone()),
            FileEdit::Create { path: created.clone().into(), overwrite: false },
            versioned(&created, 0, insert("moved\n")),
        ],
        ..Default::default()
    };
    // Made before the user typed, it is refused as before.
    let typed = docs
        .edit(
            info.id,
            info.version,
            ChangeSet { changes: vec![TextChange { from: 4, to: 4, insert: "more\n".into() }] },
        )
        .unwrap();
    assert_eq!(docs.apply_server_edit(extract(info.version)).unwrap_err().kind, ErrorKind::OutOfSync);
    assert!(!created.exists());
    docs.apply_server_edit(extract(typed)).unwrap();
    assert_eq!(docs.snapshot(info.id).unwrap().text, "new\nmore\n");
    // A created file takes the system line separator (CRLF on Windows).
    assert_eq!(std::fs::read_to_string(&created).unwrap().replace("\r\n", "\n"), "moved\n");
}

#[test]
fn unversioned_preview_rejects_changed_disk_and_dirty_buffers() {
    let tmp = tempfile::tempdir().unwrap();
    for open in [false, true] {
        let path = tmp.path().join(if open { "open.txt" } else { "closed.txt" });
        std::fs::write(&path, "old\n").unwrap();
        let docs = documents();
        let info = open.then(|| docs.open(&path).unwrap());
        let mut change = WorkspaceEdit { files: vec![edit(&path, "new")], ..Default::default() };
        docs.prepare_workspace_edit(&mut change).unwrap();
        if let Some(info) = &info {
            docs.edit(
                info.id,
                info.version,
                ChangeSet { changes: vec![TextChange { from: 0, to: 3, insert: "own".into() }] },
            )
            .unwrap();
        } else {
            std::fs::write(&path, "own\n").unwrap();
        }
        let original = change.preconditions.clone();
        docs.prepare_workspace_edit(&mut change).unwrap();
        assert_eq!(change.preconditions, original, "resolution must not refresh an old preview's guard");
        assert_eq!(docs.apply_workspace_edit(&change).unwrap_err().kind, ErrorKind::OutOfSync);
        if let Some(info) = info {
            assert_eq!(docs.snapshot(info.id).unwrap().text, "own\n");
            assert_eq!(std::fs::read_to_string(&path).unwrap(), "old\n");
        } else {
            assert_eq!(std::fs::read_to_string(&path).unwrap(), "own\n");
        }
    }
}

#[test]
fn saving_between_preview_and_apply_keeps_the_edit_valid() {
    let tmp = tempfile::tempdir().unwrap();
    // A new scratch (empty on disk) and an edited file, saved after the edit was computed.
    for (name, disk, typed) in [("scratch.c", "", "int\n"), ("a.txt", "old\n", "own")] {
        let path = tmp.path().join(name);
        std::fs::write(&path, disk).unwrap();
        let docs = documents();
        let info = docs.open(&path).unwrap();
        let replace = if disk.is_empty() { 0 } else { 3 };
        docs.edit(
            info.id,
            info.version,
            ChangeSet { changes: vec![TextChange { from: 0, to: replace, insert: typed.into() }] },
        )
        .unwrap();
        let mut change = WorkspaceEdit { files: vec![edit(&path, "new")], ..Default::default() };
        docs.prepare_workspace_edit(&mut change).unwrap();
        docs.save(info.id).unwrap();
        docs.apply_workspace_edit(&change).unwrap_or_else(|e| panic!("{name}: {e}"));
        assert!(docs.snapshot(info.id).unwrap().text.starts_with("new"), "{name}");
        // A real change after the preview still invalidates it.
        let mut change = WorkspaceEdit { files: vec![edit(&path, "xyz")], ..Default::default() };
        docs.prepare_workspace_edit(&mut change).unwrap();
        let version = docs.snapshot(info.id).unwrap().version;
        docs.edit(info.id, version, ChangeSet { changes: vec![TextChange { from: 0, to: 0, insert: "!".into() }] })
            .unwrap();
        docs.save(info.id).unwrap();
        assert!(docs.apply_workspace_edit(&change).is_err(), "{name}");
    }
}

#[test]
fn grouped_undo_restores_open_closed_and_unsaved_files() {
    let tmp = tempfile::tempdir().unwrap();
    let a = tmp.path().join("a.txt");
    let b = tmp.path().join("b.txt");
    let c = tmp.path().join("c.txt");
    for path in [&a, &b, &c] {
        std::fs::write(path, "old\r\n").unwrap();
    }
    let (docs, events) = recorded_documents();
    let dirty = docs.open(&a).unwrap();
    let clean = docs.open(&b).unwrap();
    docs.edit(dirty.id, 0, ChangeSet { changes: vec![TextChange { from: 0, to: 3, insert: "own".into() }] }).unwrap();
    let change =
        WorkspaceEdit { files: [&a, &b, &c].into_iter().map(|p| edit(p, "new")).collect(), ..Default::default() };
    docs.apply_workspace_edit(&change).unwrap();
    assert_eq!(docs.snapshot(dirty.id).unwrap().text, "new\n");
    assert!(docs.is_dirty(dirty.id).unwrap());
    assert_eq!(std::fs::read(&a).unwrap(), b"old\r\n", "unrelated unsaved work is not saved");
    assert_eq!(std::fs::read(&c).unwrap(), b"new\r\n");
    let opened_later = docs.open(&c).unwrap();
    let id = undo_id(&events);
    docs.undo_workspace_edit(id).unwrap();
    assert_eq!(docs.snapshot(dirty.id).unwrap().text, "own\n");
    assert!(docs.is_dirty(dirty.id).unwrap());
    for info in [clean, opened_later] {
        assert_eq!(docs.snapshot(info.id).unwrap().text, "old\n");
        assert!(!docs.is_dirty(info.id).unwrap());
    }
    for path in [&a, &b, &c] {
        assert_eq!(std::fs::read(path).unwrap(), b"old\r\n");
    }
    assert!(docs.undo_workspace_edit(id).is_err());
}

#[test]
fn undo_refuses_later_changes_and_retains_the_record() {
    let tmp = tempfile::tempdir().unwrap();
    let a = tmp.path().join("a.txt");
    std::fs::write(&a, "old\n").unwrap();
    let (docs, events) = recorded_documents();
    docs.apply_workspace_edit(&WorkspaceEdit { files: vec![edit(&a, "new")], ..Default::default() }).unwrap();
    let id = undo_id(&events);
    std::fs::write(&a, "own\n").unwrap();
    assert_eq!(docs.undo_workspace_edit(id).unwrap_err().kind, ErrorKind::OutOfSync);
    assert_eq!(std::fs::read_to_string(&a).unwrap(), "own\n");
    std::fs::write(&a, "new\n").unwrap();
    docs.undo_workspace_edit(id).unwrap();
    assert_eq!(std::fs::read_to_string(a).unwrap(), "old\n");
}

/// An open file with unsaved typing, refactored: its buffer holds `new`, the disk still `old`.
fn refactored_unsaved(path: &Path) -> (Documents, Arc<Mutex<Vec<IdeEvent>>>, ide_core::DocId) {
    std::fs::write(path, "old\n").unwrap();
    let (docs, events) = recorded_documents();
    let info = docs.open(path).unwrap();
    docs.edit(info.id, info.version, ChangeSet { changes: vec![TextChange { from: 0, to: 3, insert: "own".into() }] })
        .unwrap();
    docs.apply_workspace_edit(&WorkspaceEdit { files: vec![edit(path, "new")], ..Default::default() }).unwrap();
    assert_eq!(docs.snapshot(info.id).unwrap().text, "new\n");
    (docs, events, info.id)
}

fn type_text(docs: &Documents, id: ide_core::DocId, text: &str) {
    let snapshot = docs.snapshot(id).unwrap();
    let to = snapshot.text.encode_utf16().count() as u32;
    docs.edit(id, snapshot.version, ChangeSet { changes: vec![TextChange { from: 0, to, insert: text.into() }] })
        .unwrap();
}

#[test]
fn undo_keeps_an_external_write_under_an_unsaved_buffer() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("a.txt");
    let (docs, events, id) = refactored_unsaved(&path);
    // Not reported by a watcher: undo itself notices the write.
    std::fs::write(&path, "external\n").unwrap();
    assert_eq!(docs.undo_workspace_edit(undo_id(&events)).unwrap_err().kind, ErrorKind::OutOfSync);
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "external\n");
    assert_eq!(docs.snapshot(id).unwrap().text, "new\n");
}

#[test]
fn undo_after_saving_and_undoing_the_typing_is_allowed() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("a.txt");
    let (docs, events, id) = refactored_unsaved(&path);
    type_text(&docs, id, "typed later\n");
    docs.save(id).unwrap();
    // The typing undone: the buffer is back to the refactoring's text, the IDE's own save on disk.
    type_text(&docs, id, "new\n");
    docs.undo_workspace_edit(undo_id(&events)).unwrap();
    assert_eq!(docs.snapshot(id).unwrap().text, "own\n");
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "old\n");
}

#[test]
fn undo_allows_a_disk_conflict_from_before_the_refactoring() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("a.txt");
    std::fs::write(&path, "old\n").unwrap();
    let (docs, events) = recorded_documents();
    let info = docs.open(&path).unwrap();
    type_text(&docs, info.id, "own\n");
    std::fs::write(&path, "external\n").unwrap();
    assert!(!docs.autosave(info.id).unwrap(), "the external write is a disk conflict");
    docs.apply_workspace_edit(&WorkspaceEdit { files: vec![edit(&path, "new")], ..Default::default() }).unwrap();
    docs.undo_workspace_edit(undo_id(&events)).unwrap();
    assert_eq!(docs.snapshot(info.id).unwrap().text, "own\n");
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "external\n");
}

#[test]
fn redo_keeps_an_external_write_made_after_the_undo() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("a.txt");
    let (docs, events, id) = refactored_unsaved(&path);
    let undo = undo_id(&events);
    docs.undo_workspace_edit(undo).unwrap();
    std::fs::write(&path, "external\n").unwrap();
    assert_eq!(docs.redo_workspace_edit(undo).unwrap_err().kind, ErrorKind::OutOfSync);
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "external\n");
    assert_eq!(docs.snapshot(id).unwrap().text, "own\n");
}

#[test]
fn ordered_resource_operations_and_binary_deletion_are_undoable() {
    let tmp = tempfile::tempdir().unwrap();
    let created = tmp.path().join("new/deep/file.txt");
    let renamed = tmp.path().join("renamed.txt");
    let deleted = tmp.path().join("binary.dat");
    let overwritten = tmp.path().join("overwrite.txt");
    std::fs::write(&deleted, [0, 255, 1, 128]).unwrap();
    std::fs::write(&overwritten, [255, 254, 65, 0]).unwrap();
    let (docs, events) = recorded_documents();
    let change = WorkspaceEdit {
        files: vec![
            FileEdit::Create { path: created.clone().into(), overwrite: false },
            edit(&created, "hello"),
            FileEdit::Rename { from: created.clone().into(), to: renamed.clone().into() },
            FileEdit::Delete { path: deleted.clone().into(), recursive: false },
            FileEdit::Create { path: overwritten.clone().into(), overwrite: true },
        ],
        ..Default::default()
    };
    docs.apply_workspace_edit(&change).unwrap();
    assert_eq!(std::fs::read_to_string(&renamed).unwrap(), "hello");
    assert!(!deleted.exists());
    assert!(std::fs::read(&overwritten).unwrap().is_empty());
    docs.undo_workspace_edit(undo_id(&events)).unwrap();
    assert!(!tmp.path().join("new").exists());
    assert!(!renamed.exists());
    assert_eq!(std::fs::read(deleted).unwrap(), [0, 255, 1, 128]);
    assert_eq!(std::fs::read(overwritten).unwrap(), [255, 254, 65, 0]);
}

#[test]
fn nonrecursive_directory_delete_is_rejected_before_any_write() {
    let tmp = tempfile::tempdir().unwrap();
    let a = tmp.path().join("a.txt");
    let dir = tmp.path().join("directory");
    std::fs::write(&a, "old\n").unwrap();
    std::fs::create_dir(&dir).unwrap();
    std::fs::write(dir.join("keep.txt"), "keep").unwrap();
    let change = WorkspaceEdit {
        files: vec![edit(&a, "new"), FileEdit::Delete { path: dir.clone().into(), recursive: false }],
        ..Default::default()
    };
    assert!(documents().apply_workspace_edit(&change).is_err());
    assert_eq!(std::fs::read_to_string(a).unwrap(), "old\n");
    assert!(dir.join("keep.txt").exists());
}

#[test]
fn external_write_not_yet_seen_by_watcher_is_not_overwritten() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("a.txt");
    std::fs::write(&path, "old\n").unwrap();
    let docs = documents();
    let info = docs.open(&path).unwrap();
    std::fs::write(&path, "own\n").unwrap();
    let mut change = WorkspaceEdit { files: vec![edit(&path, "new")], ..Default::default() };
    docs.prepare_workspace_edit(&mut change).unwrap();
    assert_eq!(docs.apply_workspace_edit(&change).unwrap_err().kind, ErrorKind::OutOfSync);
    assert_eq!(std::fs::read_to_string(path).unwrap(), "own\n");
    assert_eq!(docs.snapshot(info.id).unwrap().text, "old\n");
}

#[test]
fn an_unmodified_native_to_ascii_buffer_matches_its_escaped_file() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("messages_fr.properties");
    std::fs::write(&path, "greeting=Caf\\u00e9\nfarewell=Au revoir\n").unwrap();
    let docs = documents();
    let mut defaults = (*docs.file_defaults()).clone();
    defaults.native_to_ascii = true;
    docs.set_file_defaults(defaults);
    let info = docs.open(&path).unwrap();
    assert_eq!(info.text, "greeting=Café\nfarewell=Au revoir\n");
    // The key on line 1 renamed, as Rename does with text occurrences.
    let rename = FileEdit::Edit {
        path: path.clone().into(),
        version: None,
        edits: vec![TextEdit { range: Range::new(Pos::new(1, 0), Pos::new(1, 8)), new_text: "goodbye".into() }],
    };
    docs.apply_workspace_edit(&WorkspaceEdit { files: vec![rename], ..Default::default() }).unwrap();
    assert_eq!(docs.snapshot(info.id).unwrap().text, "greeting=Café\ngoodbye=Au revoir\n");
    let disk = std::fs::read_to_string(&path).unwrap();
    assert!(disk.is_ascii() && disk.ends_with("\ngoodbye=Au revoir\n"), "{disk:?}");
}

#[cfg(unix)]
#[test]
fn undo_restores_deleted_directory_with_symlinks_and_permissions() {
    use std::os::unix::fs::{PermissionsExt, symlink};
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path().join("tree");
    std::fs::create_dir(&dir).unwrap();
    std::fs::write(dir.join("script"), "old\n").unwrap();
    std::fs::set_permissions(dir.join("script"), std::fs::Permissions::from_mode(0o751)).unwrap();
    symlink("missing-target", dir.join("link")).unwrap();
    let (docs, events) = recorded_documents();
    docs.apply_workspace_edit(&WorkspaceEdit {
        files: vec![FileEdit::Delete { path: dir.clone().into(), recursive: true }],
        ..Default::default()
    })
    .unwrap();
    assert!(!dir.exists());
    docs.undo_workspace_edit(undo_id(&events)).unwrap();
    assert_eq!(std::fs::read(dir.join("script")).unwrap(), b"old\n");
    assert_eq!(std::fs::metadata(dir.join("script")).unwrap().permissions().mode() & 0o777, 0o751);
    assert_eq!(std::fs::read_link(dir.join("link")).unwrap(), Path::new("missing-target"));
}

#[cfg(unix)]
#[test]
fn preflight_never_writes_through_copied_or_moved_symlinks() {
    use std::os::unix::fs::symlink;
    let tmp = tempfile::tempdir().unwrap();
    let target = tmp.path().join("target.txt");
    let link = tmp.path().join("link.txt");
    let moved = tmp.path().join("moved.txt");
    std::fs::write(&target, "old\n").unwrap();
    symlink(&target, &link).unwrap();
    let docs = documents();
    for files in [
        vec![FileEdit::Create { path: link.clone().into(), overwrite: true }],
        vec![FileEdit::Rename { from: link.clone().into(), to: moved.clone().into() }, edit(&moved, "new")],
    ] {
        assert!(docs.apply_workspace_edit(&WorkspaceEdit { files, ..Default::default() }).is_err());
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "old\n");
        assert!(std::fs::symlink_metadata(&link).unwrap().file_type().is_symlink());
        assert!(!moved.exists());
    }
}

#[test]
fn rename_after_restoring_inplace_typing_saves_but_real_unsaved_work_stays_dirty() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("main.ts");
    std::fs::write(&path, "old").unwrap();
    let (docs, events) = recorded_documents();
    let info = docs.open(&path).unwrap();
    for (version, text) in [(0, "own"), (1, "old")] {
        docs.edit(info.id, version, ChangeSet { changes: vec![TextChange { from: 0, to: 3, insert: text.into() }] })
            .unwrap();
    }
    // Typing reverted to the text on disk leaves the document clean.
    assert!(!docs.snapshot(info.id).unwrap().dirty);
    docs.apply_workspace_edit(&WorkspaceEdit { files: vec![edit(&path, "new")], ..Default::default() }).unwrap();
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "new");
    assert!(!docs.snapshot(info.id).unwrap().dirty);
    let id = undo_id(&events);
    docs.undo_workspace_edit(id).unwrap();
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "old");
    assert!(!docs.snapshot(info.id).unwrap().dirty, "restoring saved bytes must clear a stale dirty flag");
    docs.redo_workspace_edit(id).unwrap();
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "new");
    assert!(!docs.snapshot(info.id).unwrap().dirty);
    docs.edit(
        info.id,
        docs.version(info.id).unwrap(),
        ChangeSet { changes: vec![TextChange { from: 3, to: 3, insert: " own".into() }] },
    )
    .unwrap();
    assert_eq!(docs.undo_workspace_edit(id).unwrap_err().kind, ErrorKind::OutOfSync);
}

#[test]
fn duplicate_edits_keep_versions_and_apply_one_replacement() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("main.cpp");
    std::fs::write(&path, "old").unwrap();
    let docs = documents();
    let info = docs.open(&path).unwrap();
    let mut versioned = edit(&path, "new_long");
    if let FileEdit::Edit { version, .. } = &mut versioned {
        *version = Some(info.version as i32);
    }
    let mut workspace = WorkspaceEdit { files: vec![edit(&path, "new_long"), versioned], ..Default::default() };
    workspace.deduplicate();
    assert_eq!(workspace.files.len(), 1);
    assert!(matches!(workspace.files[0], FileEdit::Edit { version: Some(0), .. }));
    docs.apply_workspace_edit(&workspace).unwrap();
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "new_long");

    let mut conflicting = workspace.files[0].clone();
    if let FileEdit::Edit { version, .. } = &mut conflicting {
        *version = Some(99);
    }
    workspace.files.push(conflicting);
    workspace.deduplicate();
    assert_eq!(workspace.files.len(), 2, "deduplication must not discard incompatible versions");
    assert_eq!(docs.apply_workspace_edit(&workspace).unwrap_err().kind, ErrorKind::OutOfSync);
    assert_eq!(std::fs::read_to_string(path).unwrap(), "new_long");
}

#[test]
fn repeated_inserts_at_one_position_all_apply_once_per_entry() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("main.ts");
    std::fs::write(&path, "f(").unwrap();
    let docs = documents();
    let close = TextEdit { range: Range::new(Pos::new(0, 2), Pos::new(0, 2)), new_text: ")".into() };
    let entry = FileEdit::Edit { path: path.clone().into(), version: None, edits: vec![close.clone(), close] };
    docs.apply_workspace_edit(&WorkspaceEdit { files: vec![entry.clone(), entry], ..Default::default() }).unwrap();
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "f())");
}

#[test]
fn undo_accepts_typing_that_was_reverted_to_the_saved_refactoring() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("main.ts");
    std::fs::write(&path, "old").unwrap();
    let (docs, events) = recorded_documents();
    let info = docs.open(&path).unwrap();
    docs.apply_workspace_edit(&WorkspaceEdit { files: vec![edit(&path, "new")], ..Default::default() }).unwrap();
    let id = undo_id(&events);
    for text in ["own", "new"] {
        docs.edit(
            info.id,
            docs.version(info.id).unwrap(),
            ChangeSet { changes: vec![TextChange { from: 0, to: 3, insert: text.into() }] },
        )
        .unwrap();
    }
    // Typing reverted to the saved refactoring leaves the document clean.
    assert!(!docs.snapshot(info.id).unwrap().dirty);
    docs.undo_workspace_edit(id).unwrap();
    assert_eq!(std::fs::read_to_string(path).unwrap(), "old");
    assert_eq!(docs.snapshot(info.id).unwrap().text, "old");
    assert!(!docs.snapshot(info.id).unwrap().dirty);
}

#[cfg(unix)]
#[test]
fn replacing_a_symlink_then_editing_the_new_file_never_writes_its_old_target() {
    let tmp = tempfile::tempdir().unwrap();
    let target = tmp.path().join("precious.txt");
    let link = tmp.path().join("new.txt");
    std::fs::write(&target, "old target\n").unwrap();
    std::os::unix::fs::symlink(&target, &link).unwrap();
    let (docs, events) = recorded_documents();
    let target_doc = docs.open(&target).unwrap();
    let mut edit = WorkspaceEdit {
        files: vec![
            FileEdit::Delete { path: link.clone().into(), recursive: false },
            FileEdit::Create { path: link.clone().into(), overwrite: false },
            FileEdit::Edit {
                path: link.clone().into(),
                version: None,
                edits: vec![TextEdit { range: Range::point(Pos::new(0, 0)), new_text: "new file\n".into() }],
            },
        ],
        ..Default::default()
    };
    docs.prepare_workspace_edit(&mut edit).unwrap();
    docs.apply_workspace_edit(&edit).unwrap();
    assert_eq!(std::fs::read_to_string(&target).unwrap(), "old target\n");
    assert_eq!(docs.snapshot(target_doc.id).unwrap().text, "old target\n");
    assert_eq!(std::fs::read_to_string(&link).unwrap(), "new file\n");
    assert!(!std::fs::symlink_metadata(&link).unwrap().file_type().is_symlink());
    let id = undo_id(&events);
    docs.undo_workspace_edit(id).unwrap();
    assert_eq!(std::fs::read_link(&link).unwrap(), target);
    docs.redo_workspace_edit(id).unwrap();
    assert_eq!(std::fs::read_to_string(&target).unwrap(), "old target\n");
    assert_eq!(std::fs::read_to_string(&link).unwrap(), "new file\n");
}

#[cfg(unix)]
#[test]
fn replacing_a_directory_symlink_does_not_resolve_later_child_paths_through_its_old_target() {
    for alias in 0..3 {
        let tmp = tempfile::tempdir().unwrap();
        let target = tmp.path().join("precious");
        let link = tmp.path().join("new");
        std::fs::create_dir(&target).unwrap();
        std::fs::write(target.join("file.txt"), "old target\n").unwrap();
        std::os::unix::fs::symlink(&target, &link).unwrap();
        let alternate = tmp.path().join("alternate");
        std::os::unix::fs::symlink(tmp.path(), &alternate).unwrap();
        let shortcut = tmp.path().join("shortcut");
        std::os::unix::fs::symlink(&link, &shortcut).unwrap();
        let edited = match alias {
            0 => link.join("file.txt"),
            1 => alternate.join("new/file.txt"),
            _ => shortcut.join("file.txt"),
        };
        let docs = documents();
        let mut edit = WorkspaceEdit {
            files: vec![
                FileEdit::Delete { path: link.clone().into(), recursive: false },
                FileEdit::Create { path: link.join("file.txt").into(), overwrite: false },
                FileEdit::Edit {
                    path: edited.into(),
                    version: None,
                    edits: vec![TextEdit { range: Range::point(Pos::new(0, 0)), new_text: "new file\n".into() }],
                },
            ],
            ..Default::default()
        };
        docs.prepare_workspace_edit(&mut edit).unwrap();
        docs.apply_workspace_edit(&edit).unwrap();
        assert_eq!(std::fs::read_to_string(target.join("file.txt")).unwrap(), "old target\n");
        assert_eq!(std::fs::read_to_string(link.join("file.txt")).unwrap(), "new file\n");
    }
}

#[test]
fn an_overwritten_open_file_keeps_the_editorconfig_charset() {
    let tmp = tempfile::tempdir().unwrap();
    std::fs::write(tmp.path().join(".editorconfig"), "root = true\n[*.java]\ncharset = utf-8\n").unwrap();
    let path = tmp.path().join("A.java");
    std::fs::write(&path, "class A {}\n").unwrap();
    let docs = documents();
    let mut defaults = (*docs.file_defaults()).clone();
    defaults.project_fallback = "iso-8859-15".into();
    docs.set_file_defaults(defaults);
    let doc = docs.open(&path).unwrap();
    assert_eq!(doc.encoding, "utf-8");

    docs.apply_workspace_edit(&WorkspaceEdit {
        files: vec![FileEdit::Create { path: path.clone().into(), overwrite: true }],
        ..Default::default()
    })
    .unwrap();

    assert_eq!(docs.snapshot(doc.id).unwrap().encoding, "utf-8");
}
