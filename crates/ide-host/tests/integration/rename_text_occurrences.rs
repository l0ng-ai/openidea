//! Rename's "Search for text occurrences": whole-word, case-sensitive occurrences of the old name
//! in the project's non-code files, merged into the server's rename edit.
use crate::common;

use ide_core::{ChangeSet, FileEdit, IdeEvent, Pos, Range, RequestId, TextChange, TextEdit, WorkspaceEdit};
use ide_host::{Host, HostConfig, ops};
use parking_lot::Mutex;
use std::path::Path;
use std::sync::Arc;

fn relative(root: &Path, path: &Path) -> String {
    path.strip_prefix(root).unwrap().to_string_lossy().replace('\\', "/")
}

fn write(root: &Path, rel: &str, text: impl AsRef<[u8]>) {
    let path = root.join(rel);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
}

/// A rename edit on `rel`'s first `old` occurrence, as a language server would answer it.
fn rename_edit(root: &Path, rel: &str, old: &str, new: &str) -> WorkspaceEdit {
    let path = root.join(rel);
    let text = std::fs::read_to_string(&path).unwrap();
    let byte = text.find(old).unwrap();
    let before = &text[..byte];
    let line = before.matches('\n').count() as u32;
    let line_start = before.rfind('\n').map_or(0, |i| i + 1);
    let col = text[line_start..byte].encode_utf16().count() as u32;
    let range = Range::new(Pos::new(line, col), Pos::new(line, col + old.encode_utf16().count() as u32));
    WorkspaceEdit {
        files: vec![FileEdit::Edit {
            path: path.into(),
            edits: vec![TextEdit { range, new_text: new.into() }],
            version: None,
        }],
        ..Default::default()
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn text_occurrences_are_whole_word_case_sensitive_and_only_in_non_code_files() {
    let tmp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(tmp.path()).unwrap().join("project");
    write(&root, "src/app.py", "from lib import load_user\n\nload_user()\n");
    write(&root, "src/other.py", "# load_user\nx = \"load_user\"\nload_user = 1\n");
    let readme = "# load_user docs\nload_user_id stays\nLoad_User stays\n😀 load_user\né → load_user\n";
    write(&root, "README.md", readme);
    let notes = "load_user\r\nsecond load_user here\r\n";
    write(&root, "notes.txt", notes);
    let bom = "\u{feff}load_user\r\n";
    write(&root, "bom.txt", bom);
    let data = "{\"name\": \"load_user\", \"load_user_id\": 1}\n";
    write(&root, "data.json", data);
    write(&root, ".gitignore", "ignored/\n");
    write(&root, "ignored/notes.md", "load_user\n");
    write(&root, "skip.ipynb", "{\"cells\": [], \"metadata\": {\"load_user\": true}}\n");
    let png = b"\x89PNG\r\n\x1a\nload_user\x00";
    write(&root, "logo.png", png);
    #[cfg(unix)]
    {
        let outside = tmp.path().join("outside.md");
        std::fs::write(&outside, "load_user\n").unwrap();
        std::os::unix::fs::symlink(&outside, root.join("link.md")).unwrap();
    }

    let events: Arc<Mutex<Vec<IdeEvent>>> = Arc::default();
    let sink = events.clone();
    let host = Host::new(HostConfig {
        sink_for: Box::new(move |_| {
            let sink = sink.clone();
            Arc::new(move |e| sink.lock().push(e))
        }),
        ..common::host_config(&tmp.path().join("ide"))
    });
    host.trust.decide(&root, true, false).unwrap();
    host.open_project("main", &root).unwrap();

    let edit = rename_edit(&root, "src/app.py", "load_user", "fetch_user");
    let result = ops::refactor::refactor_text_occurrence_edits(
        &host,
        "main",
        RequestId(1),
        "load_user".into(),
        "fetch_user".into(),
        edit.clone(),
    )
    .await
    .unwrap();

    // Only non-code files, whole-word and case-sensitive; code files (comments and strings too)
    // are left to the server, ignored files, binaries, notebooks and links out of the project
    // are skipped.
    let mut paths: Vec<String> = result.occurrences.iter().map(|o| relative(&root, &o.path)).collect();
    paths.sort();
    assert_eq!(paths, ["README.md", "README.md", "README.md", "bom.txt", "data.json", "notes.txt", "notes.txt"]);
    assert!(
        result
            .occurrences
            .windows(2)
            .all(|w| { w[0].path < w[1].path || (w[0].path == w[1].path && w[0].range.start <= w[1].range.start) })
    );
    let of = |name: &str| -> Vec<(u32, u32, u32, String)> {
        result
            .occurrences
            .iter()
            .filter(|o| relative(&root, &o.path) == name)
            .map(|o| (o.range.start.line, o.range.start.col, o.range.end.col, o.line.clone()))
            .collect()
    };
    assert_eq!(
        of("README.md"),
        vec![
            (0, 2, 11, "# load_user docs".to_owned()),
            (3, 3, 12, "😀 load_user".to_owned()),
            (4, 4, 13, "é → load_user".to_owned()),
        ]
    );
    assert_eq!(
        of("notes.txt"),
        vec![(0, 0, 9, "load_user".to_owned()), (1, 7, 16, "second load_user here".to_owned()),]
    );
    assert_eq!(of("bom.txt"), vec![(0, 0, 9, "load_user".to_owned())]);
    assert_eq!(of("data.json"), vec![(0, 10, 19, "{\"name\": \"load_user\", \"load_user_id\": 1}".to_owned())]);

    let mut files: Vec<String> = result
        .edit
        .files
        .iter()
        .map(|f| match f {
            FileEdit::Edit { path, .. } => relative(&root, path),
            _ => panic!("unexpected file operation"),
        })
        .collect();
    files.sort();
    assert_eq!(files, ["README.md", "bom.txt", "data.json", "notes.txt", "src/app.py"]);
    let edits_for = |name: &str| -> Vec<TextEdit> {
        result
            .edit
            .files
            .iter()
            .find_map(|f| match f {
                FileEdit::Edit { path, edits, .. } if relative(&root, path) == name => Some(edits.clone()),
                _ => None,
            })
            .unwrap()
    };
    assert_eq!(edits_for("README.md").len(), 3);
    for name in ["README.md", "bom.txt", "data.json", "notes.txt"] {
        assert!(edits_for(name).iter().all(|e| e.new_text == "fetch_user"), "{name}");
    }
    assert_eq!(
        edits_for("src/app.py"),
        match &edit.files[0] {
            FileEdit::Edit { edits, .. } => edits.clone(),
            _ => unreachable!(),
        }
    );
    let mut pre: Vec<String> = result.edit.preconditions.iter().map(|p| relative(&root, &p.path)).collect();
    pre.sort();
    assert_eq!(pre, ["README.md", "bom.txt", "data.json", "notes.txt"]);

    // Applying changes the server's file and the non-code files, and one undo restores them.
    ops::lsp::apply_workspace_edit(&host, "main", result.edit).await.unwrap();
    assert_eq!(
        std::fs::read_to_string(root.join("src/app.py")).unwrap(),
        "from lib import fetch_user\n\nload_user()\n"
    );
    assert_eq!(
        std::fs::read_to_string(root.join("src/other.py")).unwrap(),
        "# load_user\nx = \"load_user\"\nload_user = 1\n"
    );
    assert_eq!(
        std::fs::read_to_string(root.join("README.md")).unwrap(),
        "# fetch_user docs\nload_user_id stays\nLoad_User stays\n😀 fetch_user\né → fetch_user\n"
    );
    assert_eq!(std::fs::read_to_string(root.join("notes.txt")).unwrap(), "fetch_user\r\nsecond fetch_user here\r\n");
    assert_eq!(std::fs::read_to_string(root.join("bom.txt")).unwrap(), "\u{feff}fetch_user\r\n");
    assert_eq!(
        std::fs::read_to_string(root.join("data.json")).unwrap(),
        "{\"name\": \"fetch_user\", \"load_user_id\": 1}\n"
    );
    assert_eq!(std::fs::read_to_string(root.join("ignored/notes.md")).unwrap(), "load_user\n");
    assert_eq!(std::fs::read(root.join("logo.png")).unwrap(), &png[..]);
    assert_eq!(
        std::fs::read_to_string(root.join("skip.ipynb")).unwrap(),
        "{\"cells\": [], \"metadata\": {\"load_user\": true}}\n"
    );
    let id = events
        .lock()
        .iter()
        .rev()
        .find_map(|e| match e {
            IdeEvent::WorkspaceEditApplied { id, .. } => Some(*id),
            _ => None,
        })
        .unwrap();
    ops::lsp::undo_workspace_edit(&host, "main", id).await.unwrap();
    assert_eq!(std::fs::read_to_string(root.join("src/app.py")).unwrap(), "from lib import load_user\n\nload_user()\n");
    assert_eq!(std::fs::read_to_string(root.join("README.md")).unwrap(), readme);
    assert_eq!(std::fs::read_to_string(root.join("notes.txt")).unwrap(), notes);
    assert_eq!(std::fs::read_to_string(root.join("bom.txt")).unwrap(), bom);
    assert_eq!(std::fs::read_to_string(root.join("data.json")).unwrap(), data);

    // A matched file changed after the edit was made: applying fails and writes nothing.
    let edit = rename_edit(&root, "src/app.py", "load_user", "fetch_user");
    let stale = ops::refactor::refactor_text_occurrence_edits(
        &host,
        "main",
        RequestId(2),
        "load_user".into(),
        "fetch_user".into(),
        edit,
    )
    .await
    .unwrap();
    std::fs::write(root.join("README.md"), "changed after the preview\n").unwrap();
    ops::lsp::apply_workspace_edit(&host, "main", stale.edit).await.unwrap_err();
    assert_eq!(std::fs::read_to_string(root.join("README.md")).unwrap(), "changed after the preview\n");
    assert_eq!(std::fs::read_to_string(root.join("notes.txt")).unwrap(), notes);
    host.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn unsaved_buffers_are_searched_and_edited() {
    let tmp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(tmp.path()).unwrap().join("project");
    write(&root, "src/app.py", "load_user = 1\n");
    let live = root.join("live.md");
    std::fs::write(&live, "nothing here\n").unwrap();
    let host = Host::new(common::host_config(&tmp.path().join("ide")));
    host.trust.decide(&root, true, false).unwrap();
    host.open_project("main", &root).unwrap();
    let doc = ops::doc::doc_open(&host, "main", live.clone()).await.unwrap();
    let changes = ChangeSet { changes: vec![TextChange { from: 0, to: 0, insert: "load_user\n".into() }] };
    ops::doc::doc_edit(&host, "main", doc.id, doc.version, changes).await.unwrap();

    let edit = rename_edit(&root, "src/app.py", "load_user", "fetch_user");
    let result = ops::refactor::refactor_text_occurrence_edits(
        &host,
        "main",
        RequestId(1),
        "load_user".into(),
        "fetch_user".into(),
        edit,
    )
    .await
    .unwrap();
    assert_eq!(result.occurrences.len(), 1);
    let found = &result.occurrences[0];
    assert_eq!(relative(&root, &found.path), "live.md");
    assert_eq!((found.range.start.line, found.range.start.col, found.range.end.col), (0, 0, 9));
    assert_eq!(found.line, "load_user");

    ops::lsp::apply_workspace_edit(&host, "main", result.edit).await.unwrap();
    assert_eq!(ops::doc::doc_snapshot(&host, "main", doc.id).await.unwrap().text, "fetch_user\nnothing here\n");
    assert_eq!(std::fs::read_to_string(&live).unwrap(), "nothing here\n", "the buffer stays unsaved");
    host.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn nothing_to_search_returns_the_edit_unchanged() {
    let tmp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(tmp.path()).unwrap().join("project");
    write(&root, "src/app.py", "load_user = 1\n");
    let host = Host::new(common::host_config(&tmp.path().join("ide")));
    host.trust.decide(&root, true, false).unwrap();
    host.open_project("main", &root).unwrap();
    let edit = rename_edit(&root, "src/app.py", "load_user", "fetch_user");

    for (old, new) in [("", "fetch_user"), ("load_user", "load_user")] {
        let result = ops::refactor::refactor_text_occurrence_edits(
            &host,
            "main",
            RequestId(1),
            old.into(),
            new.into(),
            edit.clone(),
        )
        .await
        .unwrap();
        assert!(result.occurrences.is_empty(), "{old} -> {new}");
        assert_eq!(result.edit, edit, "{old} -> {new}");
    }
    // A file operation alone renames no symbol.
    let moved = WorkspaceEdit {
        files: vec![FileEdit::Rename { from: root.join("src/app.py").into(), to: root.join("src/main.py").into() }],
        ..Default::default()
    };
    let result = ops::refactor::refactor_text_occurrence_edits(
        &host,
        "main",
        RequestId(2),
        "load_user".into(),
        "fetch_user".into(),
        moved.clone(),
    )
    .await
    .unwrap();
    assert!(result.occurrences.is_empty());
    assert_eq!(result.edit, moved);

    // No non-code file names it.
    let result = ops::refactor::refactor_text_occurrence_edits(
        &host,
        "main",
        RequestId(3),
        "load_user".into(),
        "fetch_user".into(),
        edit.clone(),
    )
    .await
    .unwrap();
    assert!(result.occurrences.is_empty());
    assert_eq!(result.edit, edit);

    // LightEdit: loose files have no project to search.
    let light = Host::new(common::host_config(&tmp.path().join("ide-light")));
    light.open_light("main", &root.join("src/app.py")).unwrap();
    let result = ops::refactor::refactor_text_occurrence_edits(
        &light,
        "main",
        RequestId(4),
        "load_user".into(),
        "fetch_user".into(),
        edit.clone(),
    )
    .await
    .unwrap();
    assert!(result.occurrences.is_empty());
    assert_eq!(result.edit, edit);
    light.shutdown().await;
    host.shutdown().await;
}
