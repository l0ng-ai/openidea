//! `fs_language`: the language of a file no text document is open for.

use crate::common;

use ide_host::{Host, ops};
use ide_workspace::settings::SettingsScope;
use std::sync::Arc;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn resolves_like_the_text_editor_from_the_files_head() {
    let tmp = tempfile::tempdir().unwrap();
    let base = tmp.path().canonicalize().unwrap();
    let root = base.join("project");
    std::fs::create_dir_all(&root).unwrap();
    for (name, text) in [
        ("app.conf9", "<configuration/>"),
        ("other.conf9", "{}"),
        ("script", "#!/usr/bin/env python3\nprint()\n"),
        ("notes.unknown", "plain"),
    ] {
        std::fs::write(root.join(name), text).unwrap();
    }
    let huge = std::fs::File::create(root.join("huge.conf9")).unwrap();
    huge.set_len(100 << 20).unwrap();
    let host = Arc::new(Host::new(common::host_config(&base)));
    host.trust.decide(&root, true, false).unwrap();
    host.open_project("main", &root).unwrap();
    for (key, value) in [
        ("files.fileTypes", r#"{"xml":{"patterns":["*.conf9"]}}"#),
        ("files.fileTypeOverrides", r#"{"other.conf9":"json"}"#),
    ] {
        ops::project::settings_set(&host, "main", SettingsScope::Project, key.into(), value.into()).await.unwrap();
    }
    // The settings take effect in the background.
    for _ in 0..100 {
        let language = ops::bytes::fs_language(&host, "main", root.join("other.conf9")).await.unwrap();
        if language.as_str() == "json" {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    for (name, expected) in [
        ("app.conf9", "xml"),
        ("huge.conf9", "xml"),
        ("other.conf9", "json"),
        ("script", "python"),
        ("notes.unknown", "plaintext"),
    ] {
        let language = ops::bytes::fs_language(&host, "main", root.join(name)).await.unwrap();
        assert_eq!(language.as_str(), expected, "{name}");
    }
    assert!(ops::bytes::fs_language(&host, "main", root.join("missing.xml")).await.is_err());
}
