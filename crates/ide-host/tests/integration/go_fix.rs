//! Commit Checks › Run go fix, against the real `go`; skipped without Go 1.26 or later.

use crate::common;

use ide_core::{IdeResult, RequestId};
use ide_host::{Host, ops};
use ide_workspace::SettingsScope;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;

fn has_go_fix_diff() -> bool {
    let version = Command::new("go").args(["env", "GOVERSION"]).env("GOTOOLCHAIN", "local").output();
    version.is_ok_and(|out| {
        let version = String::from_utf8_lossy(&out.stdout);
        let minor = version.trim().strip_prefix("go1.").and_then(|v| v.split(['.', 'r', 'b']).next()?.parse().ok());
        minor.is_some_and(|minor: u32| minor >= 26)
    })
}

fn write(path: &Path, text: &str) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
}

async fn open(base: &Path, trusted: bool) -> (Arc<Host>, PathBuf) {
    let root = base.join("app");
    write(&root.join("go.mod"), "module example.com/app\n\ngo 1.26\n");
    let host = Arc::new(Host::new(common::host_config(&base.join("host"))));
    host.set_project_trust(&root, trusted, false).await.unwrap();
    host.open_project("main", &root).unwrap();
    (host, root)
}

/// `text` with the edits for the file at `path`, which holds something else.
async fn fix(host: &Host, path: &Path, text: &str) -> IdeResult<String> {
    write(path, "package other\n");
    let edits = ops::lsp::go_fix_text(host, "main", path.to_owned(), text.to_owned(), RequestId(1)).await?;
    assert_eq!(std::fs::read_to_string(path).unwrap(), "package other\n", "the file is not written");
    let mut fixed = ide_text::Document::new(text);
    fixed.apply_edits(&edits).unwrap();
    Ok(fixed.text())
}

#[tokio::test(flavor = "multi_thread")]
async fn fixes_the_snapshot_of_a_go_file_with_the_projects_build_tags() {
    if !has_go_fix_diff() {
        return;
    }
    let tmp = tempfile::tempdir().unwrap();
    let (host, root) = open(&ide_core::canonicalize(tmp.path()).unwrap(), true).await;
    let text = "package app\n\nvar é, X interface{} = \"é\", 1\n";
    assert_eq!(fix(&host, &root.join("a.go"), text).await.unwrap(), text.replace("interface{}", "any"));

    let tagged = "//go:build extra\n\npackage tagged\n\nvar X interface{}\n";
    let file = root.join("tagged/a.go");
    assert!(fix(&host, &file, tagged).await.is_err(), "no file of the package is built");
    let tag = serde_json::json!("extra").to_string();
    ops::project::set_settings(&host, "main", SettingsScope::Project, "languages.go.buildTags.custom", &tag).unwrap();
    assert_eq!(fix(&host, &file, tagged).await.unwrap(), tagged.replace("interface{}", "any"));
}

#[tokio::test(flavor = "multi_thread")]
async fn leaves_other_files_vendored_packages_and_untrusted_projects_alone() {
    let tmp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(tmp.path()).unwrap();
    let (host, root) = open(&base, true).await;
    let text = "package app\n\nvar X interface{}\n";
    for name in ["notes.txt", "vendor/example.com/x/x.go"] {
        assert_eq!(fix(&host, &root.join(name), text).await.unwrap(), text, "{name}");
    }
    let (host, root) = open(&base.join("untrusted"), false).await;
    assert!(fix(&host, &root.join("a.go"), text).await.is_err());
}
