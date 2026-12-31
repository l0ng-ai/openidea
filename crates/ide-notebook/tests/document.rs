use std::{collections::HashSet, path::PathBuf};

use ide_core::error::ErrorKind;
use ide_notebook::{NotebookCell, NotebookDocument, NotebookEdit, kernel::KernelOutput};
use serde_json::{Value, json};

const ORIGINAL: &str = r##"{
  "unknownRoot": { "escaped": "\u0061", "number": 1e+02 },
  "nbformat_minor": 5,
  "metadata": {"custom": [true, {"x": "\u03bb"}]},
  "cells": [
    { "unknownCell": {"keep": "\u0041"}, "source": ["\u0061\n", "b\n", "\u0063"], "id": "first", "metadata": {}, "cell_type": "code", "execution_count": null, "outputs": [] },
    { "cell_type": "markdown", "source": "# title", "metadata": {"custom": 3}, "id": "second", "attachments": {"pic.png": {"image/png": "aW1hZ2U="}}, "future": [1, 2] },
    { "cell_type": "vendor.future", "source": ["opaque"], "metadata": {}, "id": "third", "vendor": {"raw": "\u0042"} }
  ],
  "nbformat": 4
}"##;

fn document(text: &str) -> NotebookDocument {
    NotebookDocument::from_text(PathBuf::from("notebook.ipynb"), text.into()).unwrap()
}

fn apply(doc: &mut NotebookDocument, edit: NotebookEdit) {
    let version = doc.version();
    doc.edit(version, edit).unwrap();
}

fn output(kind: &str, content: Value) -> KernelOutput {
    KernelOutput { kind: kind.into(), content, msg_id: "actual-parent-id".into() }
}

fn emit(doc: &mut NotebookDocument, cell: &str, kind: &str, content: Value) -> Vec<String> {
    doc.record_output(cell, &output(kind, content)).unwrap()
}

fn two_code_cells() -> NotebookDocument {
    document(&json!({
        "nbformat": 4, "nbformat_minor": 5, "metadata": {},
        "cells": [
            {"id": "a", "cell_type": "code", "metadata": {}, "source": "a()", "outputs": [], "execution_count": null},
            {"id": "b", "cell_type": "code", "metadata": {}, "source": ["b()"], "outputs": [], "execution_count": null}
        ]
    }).to_string())
}

/// New File named `x.ipynb` creates an empty file: it opens as an empty notebook, saving it
/// unchanged leaves it empty, and an edit saves a real notebook.
#[test]
fn an_empty_file_opens_as_an_empty_notebook() {
    let dir = tempfile::tempdir().unwrap();
    for text in ["", "\n", "\u{feff}"] {
        let path = dir.path().join("new.ipynb");
        std::fs::write(&path, text).unwrap();
        let mut doc = NotebookDocument::load(&path).unwrap();
        let snapshot = doc.snapshot();
        assert!(snapshot.cells.is_empty() && !snapshot.dirty);
        assert_eq!((snapshot.nbformat, snapshot.nbformat_minor), (4, 5));
        doc.save().unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), text.as_bytes());

        apply(&mut doc, NotebookEdit::InsertCell { after: None, cell_type: "code".into() });
        doc.save().unwrap();
        let saved: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!((saved["nbformat"].clone(), saved["cells"].as_array().unwrap().len()), (json!(4), 1));
        assert!(NotebookDocument::load(&path).is_ok());
    }
}

#[test]
fn noop_save_preserves_all_bytes_for_utf8_bom_crlf_and_no_final_newline() {
    let dir = tempfile::tempdir().unwrap();
    let variants = [
        ORIGINAL.to_owned(),
        format!("{}\n", ORIGINAL),
        ORIGINAL.replace('\n', "\r\n"),
        format!("\u{feff}{}\r\n", ORIGINAL.replace('\n', "\r\n")),
    ];
    for (index, text) in variants.iter().enumerate() {
        let path = dir.path().join(format!("{index}.ipynb"));
        std::fs::write(&path, text).unwrap();
        let mut doc = NotebookDocument::load(&path).unwrap();
        assert!(!doc.snapshot().dirty);
        assert_eq!(doc.to_text(), *text);
        let before = doc.version();
        doc.save().unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), text.as_bytes());
        assert_eq!(doc.version(), before);
    }
}

#[test]
fn source_list_edit_preserves_unchanged_elements_and_every_other_byte() {
    let mut doc = document(ORIGINAL);
    apply(&mut doc, NotebookEdit::SetSource { cell: "first".into(), source: "a\nB\nc".into() });
    let expected = ORIGINAL.replace(r#"["\u0061\n", "b\n", "\u0063"]"#, r#"["\u0061\n", "B\n", "\u0063"]"#);
    assert_eq!(doc.to_text(), expected);
    assert!(doc.snapshot().dirty);
    let edited_version = doc.version();
    doc.undo().unwrap();
    assert_eq!(doc.to_text(), ORIGINAL);
    assert!(!doc.snapshot().dirty);
    assert!(doc.version() > edited_version);
    doc.redo().unwrap();
    assert_eq!(doc.to_text(), expected);
}

#[test]
fn string_source_stays_a_string_and_attachments_and_unknown_cells_survive() {
    let mut doc = document(ORIGINAL);
    apply(&mut doc, NotebookEdit::SetSource { cell: "second".into(), source: "new\n标题".into() });
    assert_eq!(doc.to_text(), ORIGINAL.replace(r##""# title""##, r#""new\n标题""#));
    let parsed: Value = serde_json::from_str(&doc.to_text()).unwrap();
    assert!(parsed["cells"][1]["source"].is_string());
    assert_eq!(parsed["cells"][1]["attachments"]["pic.png"]["image/png"], "aW1hZ2U=");
    assert_eq!(parsed["cells"][2]["vendor"]["raw"], "B");
}

#[test]
fn old_minor_and_invalid_or_duplicate_persisted_ids_are_not_repaired_on_load_or_edit() {
    let text = r#"{"nbformat":4,"nbformat_minor":2,"metadata":{},"cells":[{"cell_type":"raw","metadata":{},"source":"one","id":"duplicate"},{"cell_type":"raw","metadata":{},"source":"two","id":"duplicate"},{"cell_type":"raw","metadata":{},"source":"three","id":"bad id"},{"cell_type":"raw","metadata":{},"source":"four"}]}"#;
    let mut doc = document(text);
    let before = doc.snapshot();
    assert_eq!(before.cells.iter().map(|cell| &cell.id).collect::<HashSet<_>>().len(), 4);
    assert_eq!(doc.to_text(), text);
    apply(&mut doc, NotebookEdit::SetSource { cell: before.cells[3].id.clone(), source: "changed".into() });
    let after = doc.snapshot();
    assert_eq!(
        before.cells.iter().map(|cell| &cell.id).collect::<Vec<_>>(),
        after.cells.iter().map(|cell| &cell.id).collect::<Vec<_>>()
    );
    apply(&mut doc, NotebookEdit::InsertCell { after: None, cell_type: "code".into() });
    let parsed: Value = serde_json::from_str(&doc.to_text()).unwrap();
    assert_eq!(parsed["nbformat_minor"], 2);
    assert!(parsed["cells"][0].get("id").is_none());
    assert_eq!(parsed["cells"][1]["id"], "duplicate");
    assert_eq!(parsed["cells"][2]["id"], "duplicate");
    assert_eq!(parsed["cells"][3]["id"], "bad id");
    assert!(parsed["cells"][4].get("id").is_none());
}

#[test]
fn new_cells_get_valid_ids_only_for_minor_five_and_keep_identity_through_history() {
    let mut doc = document(ORIGINAL);
    apply(&mut doc, NotebookEdit::InsertCell { after: Some("first".into()), cell_type: "markdown".into() });
    let inserted = doc.snapshot().cells[1].id.clone();
    let parsed: Value = serde_json::from_str(&doc.to_text()).unwrap();
    assert_eq!(parsed["cells"][1]["id"], inserted);
    assert!(inserted.len() <= 64 && inserted.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'));
    doc.undo().unwrap();
    assert_eq!(doc.to_text(), ORIGINAL);
    doc.redo().unwrap();
    assert_eq!(doc.snapshot().cells[1].id, inserted);
}

#[test]
fn move_and_delete_restore_exact_raw_subtrees_and_container_punctuation() {
    let mut doc = document(ORIGINAL);
    apply(&mut doc, NotebookEdit::MoveCell { cell: "third".into(), before: Some("first".into()) });
    assert_eq!(
        doc.snapshot().cells.iter().map(|cell| cell.id.as_str()).collect::<Vec<_>>(),
        ["third", "first", "second"]
    );
    assert!(doc.to_text().contains(r#""vendor": {"raw": "\u0042"}"#));
    apply(&mut doc, NotebookEdit::DeleteCell { cell: "first".into() });
    assert_eq!(doc.snapshot().cells.iter().map(|cell| cell.id.as_str()).collect::<Vec<_>>(), ["third", "second"]);
    doc.undo().unwrap();
    doc.undo().unwrap();
    assert_eq!(doc.to_text(), ORIGINAL);
    doc.redo().unwrap();
    doc.redo().unwrap();
    assert_eq!(doc.snapshot().cells.iter().map(|cell| cell.id.as_str()).collect::<Vec<_>>(), ["third", "second"]);
}

#[test]
fn delete_last_cell_and_reinsert_into_empty_notebook_are_supported() {
    let text = r#"{"nbformat":4,"nbformat_minor":5,"metadata":{},"cells":[ {"id":"only","cell_type":"raw","source":"x","metadata":{}} ]}"#;
    let mut doc = document(text);
    apply(&mut doc, NotebookEdit::DeleteCell { cell: "only".into() });
    assert_eq!(serde_json::from_str::<Value>(&doc.to_text()).unwrap()["cells"], json!([]));
    doc.undo().unwrap();
    assert_eq!(doc.to_text(), text);
    apply(&mut doc, NotebookEdit::DeleteCell { cell: "only".into() });
    apply(&mut doc, NotebookEdit::InsertCell { after: None, cell_type: "code".into() });
    assert_eq!(doc.snapshot().cells[0].cell_type, "code");
    assert_eq!(doc.snapshot().cells[0].outputs, Vec::<Value>::new());
}

#[test]
fn type_conversion_keeps_unknown_fields_and_restores_removed_fields_exactly() {
    let text =
        ORIGINAL.replace("\"outputs\": []", r#""outputs": [{"output_type":"vendor.output","payload":{"x":"\u0061"}}]"#);
    let mut doc = document(&text);
    apply(&mut doc, NotebookEdit::SetCellType { cell: "first".into(), cell_type: "markdown".into() });
    let converted: Value = serde_json::from_str(&doc.to_text()).unwrap();
    assert!(converted["cells"][0].get("outputs").is_none());
    assert!(converted["cells"][0].get("execution_count").is_none());
    assert_eq!(converted["cells"][0]["unknownCell"]["keep"], "A");
    doc.undo().unwrap();
    assert_eq!(doc.to_text(), text);
    apply(&mut doc, NotebookEdit::SetCellType { cell: "second".into(), cell_type: "code".into() });
    let converted: Value = serde_json::from_str(&doc.to_text()).unwrap();
    assert_eq!(converted["cells"][1]["outputs"], json!([]));
    assert_eq!(converted["cells"][1]["execution_count"], Value::Null);
    assert_eq!(converted["cells"][1]["attachments"]["pic.png"]["image/png"], "aW1hZ2U=");
}

#[test]
fn output_only_revisions_accept_pending_source_edits_but_stale_user_edits_are_rejected() {
    let mut doc = two_code_cells();
    let base = doc.version();
    emit(&mut doc, "a", "stream", json!({"name":"stdout", "text":"hello"}));
    assert!(doc.version() > base);
    doc.edit(base, NotebookEdit::SetSource { cell: "a".into(), source: "new source".into() }).unwrap();
    assert_eq!(doc.snapshot().cells[0].outputs[0]["text"], "hello");
    let current = doc.version();
    let stale = doc.edit(base, NotebookEdit::SetSource { cell: "b".into(), source: "stale".into() }).unwrap_err();
    assert_eq!(stale.kind, ErrorKind::OutOfSync);
    assert_eq!(doc.version(), current);
    let future = doc.edit(current + 1, NotebookEdit::DeleteCell { cell: "a".into() }).unwrap_err();
    assert_eq!(future.kind, ErrorKind::OutOfSync);
    assert_eq!(doc.snapshot().cells[1].source, "b()");
}

#[test]
fn source_undo_preserves_execution_outputs_and_output_does_not_clear_redo() {
    let mut doc = two_code_cells();
    let initial_version = doc.version();
    apply(&mut doc, NotebookEdit::SetSource { cell: "a".into(), source: "print(1)".into() });
    doc.begin_execution("a").unwrap();
    emit(&mut doc, "a", "execute_input", json!({"execution_count": 7}));
    emit(&mut doc, "a", "stream", json!({"name":"stdout", "text":"1\n"}));
    let output_version = doc.version();
    doc.undo().unwrap();
    let state = doc.snapshot();
    assert_eq!(state.cells[0].source, "a()");
    assert_eq!(state.cells[0].execution_count, Some(7));
    assert_eq!(state.cells[0].outputs[0]["text"], "1\n");
    assert!(state.version > output_version && output_version > initial_version);
    emit(&mut doc, "a", "stream", json!({"name":"stderr", "text":"later"}));
    assert!(doc.snapshot().can_redo);
    doc.redo().unwrap();
    let state = doc.snapshot();
    assert_eq!(state.cells[0].source, "print(1)");
    assert_eq!(state.cells[0].outputs[1]["text"], "later");
}

#[test]
fn history_is_rejected_until_execution_batch_is_drained() {
    let mut doc = two_code_cells();
    apply(&mut doc, NotebookEdit::SetSource { cell: "a".into(), source: "changed".into() });
    doc.set_execution_active(true).unwrap();
    assert!(!doc.snapshot().can_undo);
    assert_eq!(doc.undo().unwrap_err().kind, ErrorKind::InvalidInput);
    assert_eq!(doc.redo().unwrap_err().kind, ErrorKind::InvalidInput);
    assert_eq!(doc.reload().unwrap_err().kind, ErrorKind::InvalidInput);
    assert!(doc.set_execution_active(true).is_err());
    doc.set_execution_active(false).unwrap();
    doc.undo().unwrap();
    assert_eq!(doc.snapshot().cells[0].source, "a()");
}

#[test]
fn inserted_cell_redo_retains_outputs_produced_after_its_creation() {
    let mut doc = two_code_cells();
    apply(&mut doc, NotebookEdit::InsertCell { after: None, cell_type: "code".into() });
    let id = doc.snapshot().cells[0].id.clone();
    emit(&mut doc, &id, "stream", json!({"name":"stdout", "text":"keep"}));
    doc.undo().unwrap();
    doc.redo().unwrap();
    assert_eq!(doc.snapshot().cells[0].id, id);
    assert_eq!(doc.snapshot().cells[0].outputs[0]["text"], "keep");
}

#[test]
fn display_updates_reach_earlier_cells_and_never_persist_transient_ids() {
    let mut doc = two_code_cells();
    let display = json!({"data":{"text/plain":"old", "vendor/mime":{"arbitrary":true}}, "metadata":{"custom":1}, "transient":{"display_id":"shared"}, "vendorField": 9});
    emit(&mut doc, "a", "display_data", display.clone());
    emit(&mut doc, "b", "execute_result", {
        let mut value = display;
        value["execution_count"] = json!(3);
        value
    });
    let changed = emit(
        &mut doc,
        "b",
        "update_display_data",
        json!({"data":{"text/plain":"new"}, "metadata":{"custom":2}, "transient":{"display_id":"shared"}}),
    );
    assert_eq!(changed.into_iter().collect::<HashSet<_>>(), HashSet::from(["a".to_owned(), "b".to_owned()]));
    let state = doc.snapshot();
    assert_eq!(state.cells[0].outputs[0]["data"]["text/plain"], "new");
    assert_eq!(state.cells[1].outputs[0]["data"]["text/plain"], "new");
    assert_eq!(state.cells[0].outputs[0]["vendorField"], 9);
    assert_eq!(state.cells[1].outputs[0]["execution_count"], 3);
    assert!(!doc.to_text().contains("display_id"));
    assert!(!doc.to_text().contains("transient"));
}

#[test]
fn deferred_clear_is_applied_only_to_next_output_and_removes_display_targets() {
    let mut doc = two_code_cells();
    emit(
        &mut doc,
        "a",
        "display_data",
        json!({"data":{"text/plain":"old"}, "metadata":{}, "transient":{"display_id":"d"}}),
    );
    let version = doc.version();
    assert!(emit(&mut doc, "a", "clear_output", json!({"wait":true})).is_empty());
    assert_eq!(doc.version(), version);
    assert_eq!(doc.snapshot().cells[0].outputs[0]["data"]["text/plain"], "old");
    emit(&mut doc, "a", "execute_input", json!({"execution_count":2}));
    assert_eq!(doc.snapshot().cells[0].outputs[0]["data"]["text/plain"], "old");
    assert_eq!(emit(&mut doc, "a", "stream", json!({"name":"stdout","text":"replacement"})), ["a"]);
    let state = doc.snapshot();
    assert_eq!(state.cells[0].outputs, vec![json!({"output_type":"stream", "name":"stdout", "text":"replacement"})]);
    assert!(
        emit(
            &mut doc,
            "b",
            "update_display_data",
            json!({"data":{"text/plain":"not resurrected"}, "metadata":{}, "transient":{"display_id":"d"}})
        )
        .is_empty()
    );
    emit(&mut doc, "a", "clear_output", json!({"wait":false}));
    assert_eq!(doc.snapshot().cells[0].outputs, Vec::<Value>::new());
    assert_eq!(doc.snapshot().cells[0].execution_count, Some(2));
}

#[test]
fn streams_merge_only_adjacent_same_names_and_errors_and_mime_data_are_retained() {
    let mut doc = two_code_cells();
    emit(&mut doc, "a", "stream", json!({"name":"stdout", "text":"one"}));
    emit(&mut doc, "a", "stream", json!({"name":"stdout", "text":" two"}));
    emit(&mut doc, "a", "stream", json!({"name":"stderr", "text":"warning"}));
    emit(&mut doc, "a", "stream", json!({"name":"stdout", "text":"three"}));
    emit(
        &mut doc,
        "a",
        "error",
        json!({"ename":"ValueError", "evalue":"bad", "traceback":["line one", "line two"], "vendor":true}),
    );
    emit(
        &mut doc,
        "a",
        "display_data",
        json!({"data":{"image/png":"aW1hZ2U=", "application/vnd.vendor+json":{"x":1}}, "metadata":{"width":100}}),
    );
    let state = doc.snapshot();
    assert_eq!(state.cells[0].outputs[0]["text"], "one two");
    assert_eq!(state.cells[0].outputs[1]["text"], "warning");
    assert_eq!(state.cells[0].outputs[2]["text"], "three");
    assert_eq!(state.cells[0].outputs[3]["traceback"], json!(["line one", "line two"]));
    assert_eq!(state.cells[0].outputs[3]["vendor"], true);
    assert_eq!(state.cells[0].outputs[4]["data"]["application/vnd.vendor+json"]["x"], 1);
}

#[test]
fn saving_writes_the_notebook_file_in_place() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("document.ipynb");
    let twin = dir.path().join("twin.ipynb");
    std::fs::write(&path, ORIGINAL).unwrap();
    std::fs::hard_link(&path, &twin).unwrap();
    let mut doc = NotebookDocument::load(&path).unwrap();
    apply(&mut doc, NotebookEdit::SetSource { cell: "second".into(), source: "saved".into() });
    doc.save().unwrap();
    let twin = std::fs::read_to_string(&twin).unwrap();
    assert!(twin == doc.to_text(), "the other link still reads the notebook from before the save");
}

#[test]
fn save_undo_and_reload_track_the_exact_disk_baseline_and_document_incarnation() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("document.ipynb");
    std::fs::write(&path, ORIGINAL).unwrap();
    let mut doc = NotebookDocument::load(&path).unwrap();
    let id = doc.id().to_owned();
    apply(&mut doc, NotebookEdit::SetSource { cell: "second".into(), source: "saved".into() });
    let saved = doc.to_text();
    assert!(!doc.save().unwrap().dirty);
    assert_eq!(std::fs::read_to_string(&path).unwrap(), saved);
    assert!(doc.undo().unwrap().dirty);
    assert_eq!(doc.to_text(), ORIGINAL);
    let version = doc.version();
    let reloaded = doc.reload().unwrap();
    assert_eq!(reloaded.id, id);
    assert!(reloaded.version > version);
    assert!(!reloaded.dirty && !reloaded.can_undo && !reloaded.can_redo);
    assert_eq!(doc.to_text(), saved);
    assert_ne!(NotebookDocument::load(&path).unwrap().id(), id);
}

#[test]
fn external_conflict_is_detected_even_when_clean_and_failed_save_retains_history() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("conflict.ipynb");
    std::fs::write(&path, ORIGINAL).unwrap();
    let mut doc = NotebookDocument::load(&path).unwrap();
    std::fs::write(&path, format!("{ORIGINAL}\n")).unwrap();
    assert_eq!(doc.save().unwrap_err().kind, ErrorKind::OutOfSync);
    apply(&mut doc, NotebookEdit::SetSource { cell: "second".into(), source: "unsaved".into() });
    let unsaved = doc.to_text();
    let version = doc.version();
    assert_eq!(doc.save().unwrap_err().kind, ErrorKind::OutOfSync);
    assert_eq!(doc.to_text(), unsaved);
    assert_eq!(doc.version(), version);
    assert!(doc.snapshot().dirty && doc.snapshot().can_undo);
    assert_eq!(std::fs::read_to_string(&path).unwrap(), format!("{ORIGINAL}\n"));
    std::fs::remove_file(&path).unwrap();
    assert_eq!(doc.save().unwrap_err().kind, ErrorKind::OutOfSync);
    assert!(!path.exists());
    doc.undo().unwrap();
    assert_eq!(doc.to_text(), ORIGINAL);
}

#[test]
fn malformed_source_duplicate_json_keys_unsupported_format_and_invalid_utf8_are_rejected() {
    for text in [
        ORIGINAL.replace(r#"["\u0061\n", "b\n", "\u0063"]"#, "[123]"),
        ORIGINAL.replace("\"nbformat\": 4", "\"nbformat\": 3"),
        ORIGINAL.replace("\"nbformat\": 4", "\"nbformat\": 4, \"nbformat\": 4"),
    ] {
        assert!(NotebookDocument::from_text(PathBuf::from("invalid.ipynb"), text).is_err());
    }
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("invalid.ipynb");
    std::fs::write(&path, [0xff, 0xfe, 0x80]).unwrap();
    assert!(NotebookDocument::load(&path).is_err());
    assert_eq!(std::fs::read(&path).unwrap(), [0xff, 0xfe, 0x80]);
}

#[test]
fn malformed_kernel_output_does_not_apply_a_pending_clear_or_advance_revision() {
    let mut doc = two_code_cells();
    emit(&mut doc, "a", "stream", json!({"name":"stdout", "text":"keep"}));
    emit(&mut doc, "a", "clear_output", json!({"wait":true}));
    let before = doc.to_text();
    let version = doc.version();
    let error = doc.record_output("a", &output("display_data", json!({"data": {}}))).unwrap_err();
    assert_eq!(error.kind, ErrorKind::InvalidInput);
    assert_eq!(doc.to_text(), before);
    assert_eq!(doc.version(), version);
    emit(&mut doc, "a", "stream", json!({"name":"stdout", "text":"replacement"}));
    assert_eq!(doc.snapshot().cells[0].outputs[0]["text"], "replacement");
}

#[test]
fn late_output_never_recreates_deleted_cells() {
    let mut doc = two_code_cells();
    apply(&mut doc, NotebookEdit::DeleteCell { cell: "a".into() });
    let before = doc.to_text();
    let error = doc.record_output("a", &output("stream", json!({"name":"stdout", "text":"late"}))).unwrap_err();
    assert_eq!(error.kind, ErrorKind::NotFound);
    assert_eq!(doc.to_text(), before);
    assert_eq!(doc.snapshot().cells[0].id, "b");
}

#[test]
fn minor_five_existing_duplicate_and_missing_ids_remain_untouched_after_mutation() {
    let text = ORIGINAL.replace("\"id\": \"second\"", "\"id\": \"first\"").replace(", \"id\": \"third\"", "");
    let mut doc = document(&text);
    let state = doc.snapshot();
    assert_eq!(state.cells.iter().map(|cell| &cell.id).collect::<HashSet<_>>().len(), 3);
    assert_eq!(doc.to_text(), text);
    apply(&mut doc, NotebookEdit::SetSource { cell: state.cells[0].id.clone(), source: "changed".into() });
    apply(&mut doc, NotebookEdit::InsertCell { after: Some(state.cells[2].id.clone()), cell_type: "raw".into() });
    let parsed: Value = serde_json::from_str(&doc.to_text()).unwrap();
    assert_eq!(parsed["cells"][0]["id"], "first");
    assert_eq!(parsed["cells"][1]["id"], "first");
    assert!(parsed["cells"][2].get("id").is_none());
    assert_eq!(parsed["cells"][3]["id"], doc.snapshot().cells[3].id);
}

#[test]
fn edited_crlf_bom_notebook_preserves_every_unaffected_byte() {
    let text = format!("\u{feff}{}\r\n", ORIGINAL.replace('\n', "\r\n"));
    let mut doc = document(&text);
    apply(&mut doc, NotebookEdit::SetSource { cell: "second".into(), source: "edited".into() });
    assert_eq!(doc.to_text(), text.replace(r##""# title""##, r#""edited""#));
    doc.undo().unwrap();
    assert_eq!(doc.to_text(), text);
    assert!(!doc.is_dirty());
}

#[test]
fn ineffective_edits_do_not_create_dirty_state_history_or_revisions() {
    let mut doc = two_code_cells();
    let version = doc.version();
    apply(&mut doc, NotebookEdit::SetSource { cell: "a".into(), source: "a()".into() });
    apply(&mut doc, NotebookEdit::SetCellType { cell: "a".into(), cell_type: "code".into() });
    apply(&mut doc, NotebookEdit::MoveCell { cell: "a".into(), before: Some("a".into()) });
    apply(&mut doc, NotebookEdit::MoveCell { cell: "b".into(), before: None });
    doc.begin_execution("a").unwrap();
    assert!(emit(&mut doc, "a", "clear_output", json!({"wait":false})).is_empty());
    let state = doc.snapshot();
    assert_eq!(state.version, version);
    assert!(!state.dirty && !state.can_undo && !state.can_redo);
}

#[test]
fn explicit_output_replacement_strips_transient_fields_without_discarding_user_redo() {
    let mut doc = two_code_cells();
    apply(&mut doc, NotebookEdit::SetSource { cell: "a".into(), source: "changed".into() });
    doc.undo().unwrap();
    let base = doc.version();
    apply(
        &mut doc,
        NotebookEdit::SetOutputs {
            cell: "a".into(),
            execution_count: Some(4),
            outputs: vec![
                json!({"output_type":"vendor.output", "payload":{"keep":true}, "transient":{"display_id":"not persisted"}}),
            ],
        },
    );
    assert!(doc.version() > base);
    assert!(doc.snapshot().can_redo);
    assert!(!doc.to_text().contains("transient"));
    doc.edit(base, NotebookEdit::SetSource { cell: "b".into(), source: "accepted across output-only revision".into() })
        .unwrap();
    assert_eq!(doc.snapshot().cells[0].outputs[0]["payload"]["keep"], true);
}

#[test]
fn malformed_stored_outputs_and_failed_output_edits_never_modify_the_document() {
    let text =
        ORIGINAL.replace("\"outputs\": []", r#""outputs": [{"output_type":"stream","name":"stdout","text":[123]}]"#);
    assert!(NotebookDocument::from_text(PathBuf::from("invalid.ipynb"), text).is_err());
    let mut doc = two_code_cells();
    let before = doc.to_text();
    let version = doc.version();
    let error = doc
        .edit(
            version,
            NotebookEdit::SetOutputs {
                cell: "a".into(),
                execution_count: Some(1),
                outputs: vec![json!({"output_type":"error","ename":"E","evalue":"bad","traceback":[42]})],
            },
        )
        .unwrap_err();
    assert_eq!(error.kind, ErrorKind::InvalidInput);
    assert_eq!(doc.to_text(), before);
    assert_eq!(doc.version(), version);
}

fn timing(doc: &mut NotebookDocument, cell: &str, key: &str, date: &str) {
    assert_eq!(emit(doc, cell, "execution_timing", json!({"key": key, "date": date})), [cell]);
}

#[test]
fn run_times_are_saved_as_nbformat_execution_metadata_and_replaced_by_the_next_run() {
    let mut doc = document(
        r#"{"nbformat":4,"nbformat_minor":5,"metadata":{},"cells":[{"id":"a","cell_type":"code","metadata":{"tags": ["keep"], "execution": {"shell.execute_reply": "old"}},"source":"a()","outputs":[],"execution_count":null}]}"#,
    );
    let version = doc.version();
    doc.begin_execution("a").unwrap();
    assert!(doc.version() > version, "dropping the old times is a change");
    assert_eq!(doc.snapshot().cells[0].metadata, json!({"tags": ["keep"]}));
    assert!(doc.to_text().contains(r#""tags": ["keep"]"#), "other metadata keeps its bytes");

    timing(&mut doc, "a", "iopub.status.busy", "2026-01-01T00:00:00.000001Z");
    timing(&mut doc, "a", "shell.execute_reply", "2026-01-01T00:00:02.350001Z");
    let saved: Value = serde_json::from_str(&doc.to_text()).unwrap();
    assert_eq!(
        saved["cells"][0]["metadata"],
        json!({"tags": ["keep"], "execution": {
            "iopub.status.busy": "2026-01-01T00:00:00.000001Z",
            "shell.execute_reply": "2026-01-01T00:00:02.350001Z"
        }})
    );
    assert!(NotebookDocument::from_text(PathBuf::from("saved.ipynb"), doc.to_text()).is_ok());

    doc.begin_execution("a").unwrap();
    assert_eq!(doc.snapshot().cells[0].metadata, json!({"tags": ["keep"]}));
}

#[test]
fn run_times_leave_with_the_code_cell_type_and_return_with_undo() {
    let mut doc = two_code_cells();
    timing(&mut doc, "a", "shell.execute_reply", "2026-01-01T00:00:00Z");
    let timed = doc.snapshot().cells[0].metadata.clone();
    apply(&mut doc, NotebookEdit::SetCellType { cell: "a".into(), cell_type: "markdown".into() });
    assert_eq!(doc.snapshot().cells[0].metadata, json!({}));
    doc.undo().unwrap();
    assert_eq!(doc.snapshot().cells[0].metadata, timed);
}

#[test]
fn a_non_object_execution_entry_is_replaced_and_a_malformed_time_changes_nothing() {
    let mut doc = document(
        r#"{"nbformat":4,"nbformat_minor":5,"metadata":{},"cells":[{"id":"a","cell_type":"code","metadata":{"execution":7},"source":"","outputs":[],"execution_count":null}]}"#,
    );
    let before = doc.to_text();
    for content in [json!({}), json!({"key": "shell.execute_reply"}), json!({"key": 1, "date": "x"})] {
        assert!(doc.record_output("a", &output("execution_timing", content)).is_err());
    }
    assert_eq!(doc.to_text(), before);
    timing(&mut doc, "a", "shell.execute_reply", "2026-01-01T00:00:00Z");
    assert_eq!(doc.snapshot().cells[0].metadata["execution"]["shell.execute_reply"], "2026-01-01T00:00:00Z");
}

fn sources(doc: &NotebookDocument) -> Vec<(String, String)> {
    doc.snapshot().cells.into_iter().map(|cell| (cell.id, cell.source)).collect()
}

fn split(cell: &str, above: &str, below: &str) -> NotebookEdit {
    NotebookEdit::SplitCell { cell: cell.into(), above: above.into(), below: below.into() }
}

fn merge(cell: &str, with: &str, source: &str) -> NotebookEdit {
    NotebookEdit::MergeCells { cell: cell.into(), with: with.into(), source: source.into() }
}

#[test]
fn splitting_a_code_cell_keeps_its_run_below_and_is_one_undo_step() {
    let mut doc = document(ORIGINAL);
    emit(&mut doc, "first", "execute_input", json!({"execution_count": 7}));
    emit(&mut doc, "first", "stream", json!({"name": "stdout", "text": "out"}));
    timing(&mut doc, "first", "iopub.status.busy", "2026-01-01T00:00:00.000Z");
    let ran = doc.to_text();

    apply(&mut doc, split("first", "a", "b\nc"));
    let cells = doc.snapshot().cells;
    assert_eq!(cells.len(), 4);
    let (above, below) = (&cells[0], &cells[1]);
    assert_eq!((above.source.as_str(), above.execution_count, above.outputs.len()), ("a", None, 0));
    assert_eq!(above.metadata, json!({}));
    assert_eq!((below.id.as_str(), below.source.as_str()), ("first", "b\nc"));
    assert_eq!((below.execution_count, below.outputs.len()), (Some(7), 1));
    assert_eq!(below.metadata["execution"]["iopub.status.busy"], "2026-01-01T00:00:00.000Z");
    // Both parts keep fields the editor does not know, and the untouched lines their bytes.
    let text = doc.to_text();
    assert_eq!(text.matches(r#""unknownCell": {"keep": "\u0041"}"#).count(), 2);
    assert!(text.contains(r#""\u0063"]"#));
    let saved: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(saved["cells"][0]["id"], above.id);

    doc.undo().unwrap();
    assert_eq!(doc.to_text(), ran);
    doc.redo().unwrap();
    assert_eq!(doc.to_text(), text);
}

#[test]
fn both_parts_of_a_split_markdown_cell_keep_its_images_and_old_notebooks_get_no_ids() {
    let mut doc = document(ORIGINAL);
    apply(&mut doc, split("second", "# title", ""));
    let cells = doc.snapshot().cells;
    assert_eq!(cells[1].attachments, cells[2].attachments);
    assert_eq!(cells[1].attachments["pic.png"]["image/png"], "aW1hZ2U=");

    let old = r#"{"nbformat":4,"nbformat_minor":4,"metadata":{},"cells":[{"cell_type":"raw","source":"x\ny","metadata":{}}]}"#;
    let mut doc = document(old);
    let id = doc.snapshot().cells[0].id.clone();
    apply(&mut doc, split(&id, "x", "y"));
    let saved: Value = serde_json::from_str(&doc.to_text()).unwrap();
    assert_eq!(saved["cells"].as_array().unwrap().len(), 2);
    assert!(saved["cells"].as_array().unwrap().iter().all(|cell| cell.get("id").is_none()));
}

#[test]
fn merging_either_way_keeps_the_current_cell_without_outputs_and_is_one_undo_step() {
    for (cell, with) in [("a", "b"), ("b", "a")] {
        let mut doc = two_code_cells();
        for id in ["a", "b"] {
            emit(&mut doc, id, "execute_input", json!({"execution_count": 1}));
            emit(&mut doc, id, "stream", json!({"name": "stdout", "text": id}));
            timing(&mut doc, id, "iopub.status.busy", "2026-01-01T00:00:00.000Z");
        }
        let ran = doc.to_text();
        apply(&mut doc, merge(cell, with, "a()\n\nb()"));
        assert_eq!(sources(&doc), [(cell.to_owned(), "a()\n\nb()".to_owned())]);
        let merged = &doc.snapshot().cells[0];
        assert_eq!((merged.execution_count, merged.outputs.len()), (None, 0));
        assert_eq!(merged.metadata, json!({}));
        let text = doc.to_text();

        doc.undo().unwrap();
        assert_eq!(doc.to_text(), ran);
        doc.redo().unwrap();
        assert_eq!(doc.to_text(), text);
    }
}

#[test]
fn merged_markdown_cells_keep_the_attachments_of_both_unless_a_name_clashes() {
    let notebook = |first: Value, second: Value| {
        let cell = |id: &str, attachments: Value| {
            let mut cell = json!({"id": id, "cell_type": "markdown", "metadata": {}, "source": id});
            if !attachments.is_null() {
                cell["attachments"] = attachments;
            }
            cell
        };
        document(
            &json!({"nbformat": 4, "nbformat_minor": 5, "metadata": {}, "cells": [cell("a", first), cell("b", second)]})
                .to_string(),
        )
    };
    let (x, y) = (json!({"x.png": {"image/png": "eA=="}}), json!({"y.png": {"image/png": "eQ=="}}));
    let both = json!({"x.png": {"image/png": "eA=="}, "y.png": {"image/png": "eQ=="}});
    for (first, second, expected) in [
        (x.clone(), y.clone(), both),
        (Value::Null, y.clone(), y),
        (x.clone(), Value::Null, x.clone()),
        (x.clone(), x.clone(), x.clone()),
        (Value::Null, Value::Null, json!({})),
    ] {
        let mut doc = notebook(first, second);
        let text = doc.to_text();
        apply(&mut doc, merge("a", "b", "a\n\nb"));
        assert_eq!(doc.snapshot().cells[0].attachments, expected);
        doc.undo().unwrap();
        assert_eq!(doc.to_text(), text);
    }

    let mut doc = notebook(x, json!({"x.png": {"image/png": "other"}}));
    let text = doc.to_text();
    let error = doc.edit(doc.version(), merge("a", "b", "a\n\nb")).unwrap_err();
    assert!(error.message.contains("x.png"), "{}", error.message);
    assert_eq!((doc.to_text(), doc.snapshot().can_undo), (text, false));
}

#[test]
fn cells_that_cannot_be_split_or_merged_are_left_alone() {
    let mut doc = document(ORIGINAL);
    for edit in [
        merge("first", "second", "x"),
        merge("first", "third", "x"),
        merge("first", "first", "x"),
        merge("first", "gone", "x"),
        split("third", "opa", "que"),
        split("gone", "", ""),
    ] {
        assert!(doc.edit(doc.version(), edit).is_err());
    }
    assert_eq!((doc.to_text().as_str(), doc.version()), (ORIGINAL, 1));
}

fn paste(after: Option<&str>, copy: NotebookCell) -> NotebookEdit {
    NotebookEdit::PasteCell { after: after.map(Into::into), copy }
}

#[test]
fn a_pasted_code_cell_keeps_its_run_and_is_one_undo_step() {
    let mut doc = two_code_cells();
    emit(&mut doc, "a", "execute_input", json!({"execution_count": 7}));
    emit(&mut doc, "a", "stream", json!({"name": "stdout", "text": "out"}));
    timing(&mut doc, "a", "iopub.status.busy", "2026-01-01T00:00:00.000Z");
    let ran = doc.to_text();
    let mut copy = doc.snapshot().cells[0].clone();
    copy.source = "a()\n\nπ".into();

    apply(&mut doc, paste(Some("a"), copy.clone()));
    let cells = doc.snapshot().cells;
    assert_eq!(cells.iter().map(|c| c.source.as_str()).collect::<Vec<_>>(), ["a()", "a()\n\nπ", "b()"]);
    let pasted = &cells[1];
    assert_ne!(pasted.id, "a");
    assert_eq!((&pasted.outputs, pasted.execution_count), (&copy.outputs, Some(7)));
    assert_eq!(pasted.metadata, copy.metadata);
    let text = doc.to_text();
    let saved: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(saved["cells"][1]["id"], pasted.id);
    assert_eq!(saved["cells"][1]["source"], json!(["a()\n", "\n", "π"]));
    assert!(saved["cells"][1].get("attachments").is_none());
    NotebookDocument::from_text(PathBuf::from("saved.ipynb"), text.clone()).unwrap();

    doc.undo().unwrap();
    assert_eq!(doc.to_text(), ran);
    doc.redo().unwrap();
    assert_eq!(doc.to_text(), text);
}

#[test]
fn output_of_a_pasted_cell_and_of_its_original_do_not_mix() {
    let mut doc = two_code_cells();
    let display = json!({"data": {"text/plain": "1"}, "metadata": {}, "transient": {"display_id": "x"}});
    emit(&mut doc, "a", "display_data", display);
    let copy = doc.snapshot().cells[0].clone();
    apply(&mut doc, paste(Some("a"), copy));
    let pasted = doc.snapshot().cells[1].id.clone();

    let update = json!({"data": {"text/plain": "2"}, "metadata": {}, "transient": {"display_id": "x"}});
    assert_eq!(emit(&mut doc, "a", "update_display_data", update), ["a"]);
    emit(&mut doc, &pasted, "stream", json!({"name": "stdout", "text": "more"}));
    let cells = doc.snapshot().cells;
    assert_eq!(cells[0].outputs.len(), 1);
    assert_eq!(cells[0].outputs[0]["data"]["text/plain"], "2");
    assert_eq!(cells[1].outputs[0]["data"]["text/plain"], "1");
    assert_eq!(cells[1].outputs.len(), 2);
}

#[test]
fn a_markdown_cell_is_pasted_with_its_images_into_an_empty_old_notebook() {
    let copy = document(ORIGINAL).snapshot().cells[1].clone();
    let mut doc = document(&json!({"nbformat": 4, "nbformat_minor": 4, "metadata": {}, "cells": []}).to_string());
    apply(&mut doc, paste(None, copy));
    let saved: Value = serde_json::from_str(&doc.to_text()).unwrap();
    assert_eq!(
        saved["cells"],
        json!([{
            "cell_type": "markdown", "metadata": {"custom": 3}, "source": ["# title"],
            "attachments": {"pic.png": {"image/png": "aW1hZ2U="}},
        }])
    );
}

#[test]
fn a_cell_the_notebook_cannot_hold_is_not_pasted() {
    let mut doc = document(ORIGINAL);
    let cells = doc.snapshot().cells;
    let code = &cells[0];
    let broken = [
        cells[2].clone(),
        NotebookCell { metadata: json!([]), ..code.clone() },
        NotebookCell { attachments: json!("x"), ..code.clone() },
        NotebookCell { outputs: vec![json!({"data": {}})], ..code.clone() },
    ];
    for copy in broken {
        assert!(doc.edit(doc.version(), paste(Some("first"), copy)).is_err());
    }
    assert!(doc.edit(doc.version(), paste(Some("gone"), code.clone())).is_err());
    assert_eq!(doc.to_text(), ORIGINAL);
    assert!(!doc.snapshot().can_undo);
}
