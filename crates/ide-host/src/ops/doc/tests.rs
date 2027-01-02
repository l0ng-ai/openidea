use super::*;
use crate::{HostConfig, Project};
use ide_core::{IdeEvent, TextChange};
use parking_lot::Mutex;
use std::{path::Path, sync::Arc};

struct Fixture {
    host: Host,
    project: Arc<Project>,
    events: Arc<Mutex<Vec<IdeEvent>>>,
    path: PathBuf,
    outside: PathBuf,
    _temp: tempfile::TempDir,
}

impl Fixture {
    fn new() -> Self {
        let f = Self::with_background_sync();
        // Keep background unwatched-file polling out of focus-sync tests so they exercise `doc_sync_from_disk` directly.
        f.project.stop_unwatched_document_sync();
        f
    }

    fn with_background_sync() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("project");
        // Keep watcher delivery out of these tests: the op must recover it itself.
        let excluded = root.join("node_modules");
        std::fs::create_dir_all(&excluded).unwrap();
        let path = excluded.join("file.txt");
        let outside = base.join("outside.txt");
        std::fs::write(&path, "original\n").unwrap();
        std::fs::write(&outside, "outside\n").unwrap();
        let events = Arc::new(Mutex::new(Vec::new()));
        let captured = events.clone();
        let host = Host::new(HostConfig {
            sink_for: Box::new(move |_| {
                let events = captured.clone();
                Arc::new(move |event| events.lock().push(event))
            }),
            ..HostConfig::for_test(&base)
        });
        let project = host.open_project("main", &root).unwrap();
        Self { _temp: temp, host, project, events, path, outside }
    }

    async fn open(&self, path: &Path) -> DocumentInfo {
        doc_open(&self.host, "main", path.to_path_buf()).await.unwrap()
    }

    async fn sync(&self) {
        doc_sync_from_disk(&self.host, "main").await.unwrap();
    }

    fn document_events(&self) -> Vec<IdeEvent> {
        self.events
            .lock()
            .iter()
            .filter(|e| {
                matches!(e, IdeEvent::DocPatched { .. } | IdeEvent::DocDirty { .. } | IdeEvent::DocDiskConflict { .. })
            })
            .cloned()
            .collect()
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn changed_clean_document_reloads_once() {
    let f = Fixture::new();
    let original = f.open(&f.path).await;
    std::fs::write(&f.path, "externally changed\n").unwrap();
    f.sync().await;
    let loaded = f.project.documents.snapshot(original.id).unwrap();
    assert_eq!(loaded.text, "externally changed\n");
    assert!(!loaded.dirty);
    assert!(loaded.version > original.version);
    f.events.lock().clear();
    f.sync().await;
    assert_eq!(f.project.documents.snapshot(original.id).unwrap().version, loaded.version);
    assert!(f.document_events().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_closed_file_gets_the_changes_of_an_open_one() {
    use crate::ops::fs::{KnownText, TextDiff, fs_diff_texts, fs_stamps};
    let f = Fixture::new();
    let diff = async |text: &str, disk: Option<&[u8]>| {
        match disk {
            Some(bytes) => std::fs::write(&f.path, bytes).unwrap(),
            None => std::fs::remove_file(&f.path).unwrap(),
        }
        let files = vec![KnownText { path: f.path.clone(), text: text.into() }];
        fs_diff_texts(&f.host, "main", files).await.unwrap().remove(0)
    };
    // Few enough lines to compare within `ide_text::DIFF_BUDGET` on a busy machine: past it the two
    // results may be coarser in different places.
    let rewritten = |name: &str, at: usize| {
        (0..60).map(|i| if i == at { "run()\n".into() } else { format!("{name}{i}()\n") }).collect::<String>()
    };
    for (old, new) in [
        ("a()\nb()\nc()\na()\n".to_owned(), "c()\nb()\nd()\nd()\n".to_owned()),
        ("a\n}\n\nb\n}\n".into(), "a\n}\n\nnew\n}\n\nb\n}\n".into()),
        (rewritten("old", 25), rewritten("new", 26)),
        ("one\r\ntwo\r\n".into(), "zero\r\none\r\ntwo\r\n".into()),
        ("one\ntwo\n".into(), String::new()),
    ] {
        std::fs::write(&f.path, &old).unwrap();
        let doc = f.open(&f.path).await.id;
        f.sync().await;
        let text = f.project.documents.snapshot(doc).unwrap().text;
        f.events.lock().clear();
        let got = diff(&text, Some(new.as_bytes())).await;
        if new.len() == old.len() {
            // As in `rearrange_returns_utf16_edits_that_put_methods_in_order`: the scan skips a file of
            // the same length and timestamp.
            let file = std::fs::File::options().write(true).open(&f.path).unwrap();
            file.set_modified(std::time::SystemTime::now() + std::time::Duration::from_secs(2)).unwrap();
        }
        f.sync().await;
        let events = f.document_events();
        let [IdeEvent::DocPatched { changes, .. }] = events.as_slice() else { panic!("{events:?}") };
        assert_eq!(got, TextDiff::Changes(changes.clone()), "{old:?}");
    }

    assert_eq!(diff("same\n", Some(b"same\n")).await, TextDiff::Changes(vec![]));
    let whole = TextChange { from: 0, to: 0, insert: "new\n".into() };
    assert_eq!(diff("", Some(b"new\n")).await, TextDiff::Changes(vec![whole]));
    assert_eq!(diff("one\n", Some(b"\x00\x01\x02binary\x00")).await, TextDiff::NoText);
    let large = vec![b'x'; ide_vfs::LARGE_FILE_THRESHOLD as usize + 1];
    assert_eq!(diff("one\n", Some(&large)).await, TextDiff::NoText);

    let stamp = async || fs_stamps(&f.host, vec![f.path.clone()]).await.unwrap().remove(0);
    let before = stamp().await;
    assert!(before.is_some());
    assert_eq!(stamp().await, before);
    std::fs::write(&f.path, "one\n").unwrap();
    assert_ne!(stamp().await, before);
    assert_eq!(diff("one\n", None).await, TextDiff::Unread);
    assert_eq!(stamp().await, None);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn unchanged_document_has_no_patch_or_event() {
    let f = Fixture::new();
    let original = f.open(&f.path).await;
    f.events.lock().clear();
    f.sync().await;
    let loaded = f.project.documents.snapshot(original.id).unwrap();
    assert_eq!(loaded.text, original.text);
    assert_eq!(loaded.version, original.version);
    assert!(f.document_events().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn dirty_document_keeps_edits_and_warns_once() {
    let f = Fixture::new();
    let original = f.open(&f.path).await;
    doc_edit(
        &f.host,
        "main",
        original.id,
        original.version,
        ChangeSet { changes: vec![TextChange { from: 0, to: 0, insert: "local ".into() }] },
    )
    .await
    .unwrap();
    f.events.lock().clear();
    std::fs::write(&f.path, "external replacement\n").unwrap();
    f.sync().await;
    let loaded = f.project.documents.snapshot(original.id).unwrap();
    assert_eq!(loaded.text, "local original\n");
    assert!(loaded.dirty);
    assert!(matches!(f.document_events().as_slice(), [IdeEvent::DocDiskConflict { .. }]));
    f.events.lock().clear();
    f.sync().await;
    assert!(f.document_events().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn save_as_copies_the_current_buffer_and_leaves_the_source_on_disk() {
    let f = Fixture::new();
    let original = f.open(&f.path).await;
    doc_edit(
        &f.host,
        "main",
        original.id,
        original.version,
        ChangeSet { changes: vec![TextChange { from: 0, to: 0, insert: "local ".into() }] },
    )
    .await
    .unwrap();
    let target = f.outside.with_extension("copy.txt");
    std::fs::write(&target, "old\n").unwrap();
    let error = doc_copy_as(&f.host, "main", original.id, target.clone()).await.unwrap_err();
    assert_eq!(error.kind, ide_core::error::ErrorKind::AlreadyExists);
    assert_eq!(std::fs::read_to_string(&target).unwrap(), "old\n");
    std::fs::remove_file(&target).unwrap();

    assert!(doc_copy_as(&f.host, "main", original.id, target.clone()).await.unwrap());

    assert_eq!(std::fs::read_to_string(&f.path).unwrap(), "original\n");
    assert_eq!(std::fs::read_to_string(&target).unwrap(), "local original\n");
    let source = f.project.documents.snapshot(original.id).unwrap();
    assert_eq!(source.path, f.path);
    assert_eq!(source.text, "local original\n");
    assert!(source.dirty);
    let copy = f.open(&target).await;
    assert_ne!(copy.id, original.id);
    assert_eq!(copy.text, "local original\n");
    assert!(!copy.dirty);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn deleted_document_keeps_its_buffer_and_other_documents_still_reload() {
    let f = Fixture::new();
    let original = f.open(&f.path).await;
    let outside = f.open(&f.outside).await;
    std::fs::remove_file(&f.path).unwrap();
    std::fs::write(&f.outside, "outside changed after deletion\n").unwrap();
    f.sync().await;
    let loaded = f.project.documents.snapshot(original.id).unwrap();
    assert_eq!(loaded.text, original.text);
    assert_eq!(loaded.version, original.version);
    assert_eq!(f.project.documents.snapshot(outside.id).unwrap().text, "outside changed after deletion\n");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn outside_project_document_reloads() {
    let f = Fixture::new();
    assert!(!f.outside.starts_with(&f.project.root));
    let original = f.open(&f.outside).await;
    std::fs::write(&f.outside, "outside changed externally\n").unwrap();
    f.sync().await;
    assert_eq!(f.project.documents.snapshot(original.id).unwrap().text, "outside changed externally\n");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn open_external_document_reloads_without_window_focus() {
    let f = Fixture::with_background_sync();
    let original = f.open(&f.outside).await;
    std::fs::write(&f.outside, "newly materialized source\n").unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let loaded = f.project.documents.snapshot(original.id).unwrap();
            if loaded.text == "newly materialized source\n" {
                assert!(!loaded.dirty);
                assert!(loaded.version > original.version);
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("open external file should refresh while the IDE is still focused");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn open_generated_document_reloads_without_window_focus() {
    let f = Fixture::with_background_sync();
    let generated = f.project.root.join("target/generated-sources/OwnersApi.java");
    std::fs::create_dir_all(generated.parent().unwrap()).unwrap();
    std::fs::write(&generated, "interface OwnersApi { void listOwners(String lastName); }\n").unwrap();
    let original = f.open(&generated).await;
    let rewritten = "interface OwnersApi { void listOwners(String lastName, String city); }\n";
    std::fs::write(&generated, rewritten).unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let loaded = f.project.documents.snapshot(original.id).unwrap();
            if loaded.text == rewritten {
                assert!(!loaded.dirty);
                assert!(loaded.version > original.version);
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("an open generated source should refresh while the IDE is still focused");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn dirty_unwatched_documents_keep_edits_on_background_sync() {
    let f = Fixture::with_background_sync();
    let mut dirty = Vec::new();
    for path in [&f.outside, &f.path] {
        let original = f.open(path).await;
        doc_edit(
            &f.host,
            "main",
            original.id,
            original.version,
            ChangeSet { changes: vec![TextChange { from: 0, to: 0, insert: "local ".into() }] },
        )
        .await
        .unwrap();
        std::fs::write(path, "external replacement\n").unwrap();
        dirty.push((original.id, format!("local {}", original.text)));
    }
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let events = f.document_events();
            if dirty.iter().all(|(id, _)| {
                events.iter().any(|event| matches!(event, IdeEvent::DocDiskConflict { doc, .. } if doc == id))
            }) {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("background sync should report both conflicts");
    for (id, expected) in dirty {
        let loaded = f.project.documents.snapshot(id).unwrap();
        assert_eq!(loaded.text, expected);
        assert!(loaded.dirty);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn setting_defaults_on_and_disabled_sync_keeps_buffer() {
    let f = Fixture::new();
    assert!(f.project.settings.effective().files.sync_on_focus);
    assert!(serde_json::from_value::<ide_core::settings::FileSettings>(serde_json::json!({})).unwrap().sync_on_focus);
    let original = f.open(&f.outside).await;
    f.project.settings.set(ide_workspace::settings::SettingsScope::Project, "files.syncOnFocus", false.into()).unwrap();
    std::fs::write(&f.outside, "external change while disabled\n").unwrap();
    f.sync().await;
    assert_eq!(f.project.documents.snapshot(original.id).unwrap().version, original.version);
    f.project.settings.set(ide_workspace::settings::SettingsScope::Project, "files.syncOnFocus", true.into()).unwrap();
    f.sync().await;
    assert_eq!(f.project.documents.snapshot(original.id).unwrap().text, "external change while disabled\n");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn properties_reload_preserves_native_to_ascii_decoding() {
    let f = Fixture::new();
    let path = f.outside.with_extension("properties");
    std::fs::write(&path, "key=\\u4F60\n").unwrap();
    let mut defaults = (*f.project.documents.file_defaults()).clone();
    defaults.native_to_ascii = true;
    f.project.documents.set_file_defaults(defaults);
    let original = f.open(&path).await;
    assert_eq!(original.text, "key=你\n");
    std::fs::write(&path, "key=\\u4E16\\u754C\n").unwrap();
    f.sync().await;
    assert_eq!(f.project.documents.snapshot(original.id).unwrap().text, "key=世界\n");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn binary_and_virtual_documents_are_skipped() {
    let f = Fixture::new();
    let path = f.outside.with_extension("bin");
    std::fs::write(&path, b"\0\0binary payload").unwrap();
    let binary = f.open(&path).await;
    assert!(binary.read_only);
    let virtual_doc = f
        .project
        .documents
        .open_virtual("test://virtual", ide_core::LanguageId::plain_text(), "virtual", "utf-8", false, false)
        .unwrap();
    std::fs::write(&path, "now ordinary text").unwrap();
    f.events.lock().clear();
    f.sync().await;
    assert_eq!(f.project.documents.snapshot(binary.id).unwrap().version, binary.version);
    assert_eq!(f.project.documents.snapshot(virtual_doc.id).unwrap().text, "virtual");
    assert!(f.document_events().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn synchronization_only_changes_the_calling_windows_documents() {
    let f = Fixture::new();
    let original = f.open(&f.outside).await;
    let other_root = f.outside.parent().unwrap().join("other-project");
    std::fs::create_dir(&other_root).unwrap();
    let other = f.host.open_project("other", &other_root).unwrap();
    other.stop_unwatched_document_sync();
    let other_doc = doc_open(&f.host, "other", f.outside.clone()).await.unwrap();
    std::fs::write(&f.outside, "external change in shared file\n").unwrap();
    f.sync().await;
    assert_eq!(f.project.documents.snapshot(original.id).unwrap().text, "external change in shared file\n");
    assert_eq!(other.documents.snapshot(other_doc.id).unwrap().text, other_doc.text);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rearrange_returns_utf16_edits_that_put_methods_in_order() {
    let f = Fixture::new();
    let path = f.project.root.join("board.py");
    let text = "class Board:\n    def 移动(self):\n        return '→'\n\n    def __init__(self):\n        self.名前 = 1  # 初始化\n";
    std::fs::write(&path, text).unwrap();
    let doc = f.open(&path).await.id;
    let edits = doc_rearrange(&f.host, "main", doc).await.unwrap();
    let mut rearranged = ide_text::Document::new(text);
    rearranged.apply_edits(&edits).unwrap();
    assert_eq!(
        rearranged.text(),
        "class Board:\n    def __init__(self):\n        self.名前 = 1  # 初始化\n\n    def 移动(self):\n        return '→'\n"
    );
    // Already in order, or broken: nothing to do.
    // The reordered text has the original's length: move the mtime, or a scan that lands in the
    // same timestamp tick (common on Windows) keeps the old buffer.
    let write_later = |text: &str, secs: u64| {
        std::fs::write(&path, text).unwrap();
        let file = std::fs::File::options().write(true).open(&path).unwrap();
        file.set_modified(std::time::SystemTime::now() + std::time::Duration::from_secs(secs)).unwrap();
    };
    write_later(&rearranged.text(), 2);
    f.sync().await;
    assert!(doc_rearrange(&f.host, "main", doc).await.unwrap().is_empty());
    write_later("class A:\n    def b(self\n    def __init__(self): ...\n", 4);
    f.sync().await;
    assert!(doc_rearrange(&f.host, "main", doc).await.unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rearrange_returns_java_member_edits_and_is_idempotent() {
    let f = Fixture::new();
    let path = f.project.root.join("A.java");
    let text = "class A {\n  private void validate() {}\n  public A() {}\n  public void generate() {}\n}\n";
    std::fs::write(&path, text).unwrap();
    let doc = f.open(&path).await.id;
    let edits = doc_rearrange(&f.host, "main", doc).await.unwrap();
    let mut rearranged = ide_text::Document::new(text);
    rearranged.apply_edits(&edits).unwrap();
    assert_eq!(
        rearranged.text(),
        "class A {\n  public A() {}\n  private void validate() {}\n  public void generate() {}\n}\n"
    );
    std::fs::write(&path, rearranged.text()).unwrap();
    f.sync().await;
    assert!(doc_rearrange(&f.host, "main", doc).await.unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn selection_ranges_share_the_text_for_normal_and_large_documents() {
    let f = Fixture::new();
    let text = "first line\nsecond word here\nthird\n";
    let offset = text.find("word").unwrap() as u32;
    let path = f.project.root.join("notes.txt");
    std::fs::write(&path, text).unwrap();
    let doc = f.open(&path).await.id;
    let before = f.project.documents.text_view(doc).unwrap();
    assert!(!before.large);
    let ranges = doc_selection_ranges(&f.host, "main", doc, offset).await.unwrap();
    assert!(!ranges.is_empty());
    // A second call at the same version gives the same chain and shares the cached text.
    assert_eq!(doc_selection_ranges(&f.host, "main", doc, offset).await.unwrap(), ranges);
    let after = f.project.documents.text_view(doc).unwrap();
    assert!(Arc::ptr_eq(&before.text, &after.text), "the query must not copy the text again");

    // Above the code-insight limit the syntax path is plain text: the same chain from the same text.
    let mut defaults = (*f.project.documents.file_defaults()).clone();
    defaults.max_code_insight_bytes = 4;
    f.project.documents.set_file_defaults(defaults);
    let large_path = f.project.root.join("large.txt");
    std::fs::write(&large_path, text).unwrap();
    let large = f.open(&large_path).await.id;
    assert!(f.project.documents.text_view(large).unwrap().large);
    assert_eq!(doc_selection_ranges(&f.host, "main", large, offset).await.unwrap(), ranges);
}

const MAPPINGS_CHANGED: &str = "editor.encodings.mappings";

impl Fixture {
    fn project_settings(&self) -> PathBuf {
        self.project.settings.file(ide_workspace::settings::SettingsScope::Project).unwrap().to_path_buf()
    }

    fn mappings_changed(&self) -> usize {
        let events = self.events.lock();
        events.iter().filter(|e| matches!(e, IdeEvent::SettingsChanged { key } if key == MAPPINGS_CHANGED)).count()
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn remembered_encoding_is_written_once_and_used_when_the_file_is_reopened() {
    let f = Fixture::new();
    let settings = f.project_settings();
    std::fs::write(&f.path, "ação\n").unwrap();
    let doc = f.open(&f.path).await;
    assert_eq!(doc.encoding, "utf-8");
    // Changing the encoding alone (Reload from Disk, an RPC client) keeps nothing.
    doc_set_encoding(&f.host, "main", doc.id, "iso-8859-15".into(), true).await.unwrap();
    assert!(!settings.exists());

    doc_remember_encoding(&f.host, "main", doc.id).await.unwrap();
    let written = std::fs::read_to_string(&settings).unwrap();
    assert_eq!(written, "[editor.encodings.mappings]\n\"node_modules/file.txt\" = \"iso-8859-15\"\n");
    assert_eq!(f.mappings_changed(), 1);

    // The same choice again leaves the file alone.
    let stamp = std::fs::metadata(&settings).unwrap().modified().unwrap();
    doc_remember_encoding(&f.host, "main", doc.id).await.unwrap();
    assert_eq!(std::fs::read_to_string(&settings).unwrap(), written);
    assert_eq!(std::fs::metadata(&settings).unwrap().modified().unwrap(), stamp);
    assert_eq!(f.mappings_changed(), 1);

    doc_close(&f.host, "main", doc.id).await.unwrap();
    let reopened = f.open(&f.path).await;
    assert_eq!((reopened.encoding.as_str(), reopened.text.as_str()), ("iso-8859-15", "aÃ§Ã£o\n"));

    // A file outside the project has no place in the project's settings.
    let outside = f.open(&f.outside).await;
    doc_set_encoding(&f.host, "main", outside.id, "iso-8859-15".into(), true).await.unwrap();
    doc_remember_encoding(&f.host, "main", outside.id).await.unwrap();
    assert_eq!(std::fs::read_to_string(&settings).unwrap(), written);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn converted_encoding_is_remembered_once_the_file_is_saved_in_it() {
    let f = Fixture::new();
    let settings = f.project_settings();
    std::fs::write(&f.path, "ação\n").unwrap();
    let doc = f.open(&f.path).await;
    doc_set_encoding(&f.host, "main", doc.id, "iso-8859-15".into(), false).await.unwrap();
    doc_remember_encoding(&f.host, "main", doc.id).await.unwrap();
    // The file is still UTF-8 on disk: closing without saving must not leave it mapped.
    assert!(!settings.exists());
    doc_close(&f.host, "main", doc.id).await.unwrap();
    let reopened = f.open(&f.path).await;
    assert_eq!((reopened.encoding.as_str(), reopened.text.as_str()), ("utf-8", "ação\n"));

    doc_set_encoding(&f.host, "main", reopened.id, "iso-8859-15".into(), false).await.unwrap();
    doc_remember_encoding(&f.host, "main", reopened.id).await.unwrap();
    doc_save(&f.host, "main", reopened.id).await.unwrap();
    assert_eq!(std::fs::read(&f.path).unwrap(), b"a\xe7\xe3o\n");
    assert_eq!(
        std::fs::read_to_string(&settings).unwrap(),
        "[editor.encodings.mappings]\n\"node_modules/file.txt\" = \"iso-8859-15\"\n"
    );
    assert_eq!(f.mappings_changed(), 1);
    // Later saves keep nothing more.
    doc_save(&f.host, "main", reopened.id).await.unwrap();
    assert_eq!(f.mappings_changed(), 1);

    doc_close(&f.host, "main", reopened.id).await.unwrap();
    let again = f.open(&f.path).await;
    assert_eq!((again.encoding.as_str(), again.text.as_str()), ("iso-8859-15", "ação\n"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn encoding_stays_changed_when_it_cannot_be_remembered() {
    let f = Fixture::new();
    let settings = f.project_settings();
    std::fs::create_dir_all(settings.parent().unwrap()).unwrap();
    std::fs::write(&settings, "[editor\n").unwrap();
    let doc = f.open(&f.path).await;
    doc_set_encoding(&f.host, "main", doc.id, "iso-8859-15".into(), true).await.unwrap();

    let err = doc_remember_encoding(&f.host, "main", doc.id).await.unwrap_err();
    assert_eq!(err.kind, ide_core::error::ErrorKind::InvalidInput);
    assert_eq!(std::fs::read_to_string(&settings).unwrap(), "[editor\n");
    assert_eq!(f.project.documents.snapshot(doc.id).unwrap().encoding, "iso-8859-15");
    assert_eq!(f.mappings_changed(), 0);
}
