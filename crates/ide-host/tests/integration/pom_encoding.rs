//! Maven's `project.build.sourceEncoding` is the encoding of the module's sources,
//! without becoming a user choice or overriding EditorConfig.

use crate::common;

use ide_host::{Host, ops};
use ide_workspace::settings::SettingsScope;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

fn write(root: &Path, rel: &str, value: &str) {
    let path = root.join(rel);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, value).unwrap();
}

fn pom(root: &Path, module: &str, artifact: &str, properties: &str) {
    write(
        root,
        &format!("{module}/pom.xml"),
        &format!(
            r#"<project><parent><groupId>demo</groupId><artifactId>parent</artifactId><version>1.0</version></parent>
              <artifactId>{artifact}</artifactId>{properties}</project>"#
        ),
    );
}

fn fixture(root: &Path) {
    write(
        root,
        "pom.xml",
        r#"<project><groupId>demo</groupId><artifactId>parent</artifactId><version>1.0</version>
          <packaging>pom</packaging><modules><module>legacy</module><module>modern</module><module>windows</module><module>unknown</module><module>plain</module></modules>
        </project>"#,
    );
    pom(
        root,
        "legacy",
        "legacy",
        "<properties><project.build.sourceEncoding>ISO8859_15</project.build.sourceEncoding></properties>",
    );
    pom(
        root,
        "modern",
        "modern",
        "<properties><project.build.sourceEncoding>UTF-8</project.build.sourceEncoding></properties>",
    );
    pom(
        root,
        "windows",
        "windows",
        "<properties><project.build.sourceEncoding>Cp1252</project.build.sourceEncoding></properties>",
    );
    pom(
        root,
        "unknown",
        "unknown",
        "<properties><project.build.sourceEncoding>X-NO-SUCH-CHARSET</project.build.sourceEncoding></properties>",
    );
    pom(root, "plain", "plain", "");
    for module in ["legacy", "modern", "windows", "unknown", "plain"] {
        write(root, &format!("{module}/src/main/java/A.java"), "class A {}\n");
        write(root, &format!("{module}/src/main/java/B.java"), "class B {}\n");
    }
}

fn open_test_host(tmp: &Path) -> Arc<Host> {
    Arc::new(Host::new(common::host_config(tmp)))
}

async fn opened(host: &Host, window: &str, path: PathBuf) -> String {
    ops::doc::doc_open(host, window, path).await.unwrap().encoding
}

/// The build model is read in the background after the project opens.
async fn pom_encodings_loaded(host: &Host, window: &str) {
    let project = host.project(window).unwrap();
    for _ in 0..400 {
        if !project.documents.file_defaults().pom_encodings.is_empty() {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    panic!("the POM source encodings were not loaded");
}

#[test]
fn maven_source_encoding_configures_the_modules_sources() {
    let tmp = tempfile::tempdir().unwrap();
    let project = ide_core::canonicalize(tmp.path()).unwrap().join("project");
    fs::create_dir_all(&project).unwrap();
    fixture(&project);
    let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
    runtime.block_on(async {
        let host = open_test_host(tmp.path());
        host.trust.decide(&project, true, false).unwrap();
        host.open_project("main", &project).unwrap();
        // A file the window restores before the build model is read is decoded again afterwards.
        let early = opened(&host, "main", project.join("legacy/src/main/java/A.java")).await;
        pom_encodings_loaded(&host, "main").await;
        let doc =
            host.project("main").unwrap().documents.by_path(&project.join("legacy/src/main/java/A.java")).unwrap();
        // The open file is decoded again after the encodings are stored, not under the same lock.
        let mut now = String::new();
        for _ in 0..400 {
            now = host.project("main").unwrap().documents.snapshot(doc).unwrap().encoding;
            if now == "iso-8859-15" {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
        assert_eq!(now, "iso-8859-15", "opened as {early}");
        assert_eq!(opened(&host, "main", project.join("windows/src/main/java/A.java")).await, "windows-1252");
        for unchanged in ["modern", "unknown", "plain"] {
            assert_eq!(
                opened(&host, "main", project.join(format!("{unchanged}/src/main/java/A.java"))).await,
                "utf-8",
                "{unchanged}"
            );
        }
    });
}

#[test]
fn settings_reloads_keep_the_pom_encodings_and_utf8_in_a_pom_is_a_choice() {
    let tmp = tempfile::tempdir().unwrap();
    let project = ide_core::canonicalize(tmp.path()).unwrap().join("project");
    fs::create_dir_all(&project).unwrap();
    fixture(&project);
    write(&project, "plain/src/main/java/C.java", "class C {}\n");
    let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
    runtime.block_on(async {
        let host = open_test_host(tmp.path());
        host.trust.decide(&project, true, false).unwrap();
        host.open_project("main", &project).unwrap();
        pom_encodings_loaded(&host, "main").await;

        ops::project::set_settings(&host, "main", SettingsScope::Project, "editor.encodings.project", "\"gbk\"")
            .unwrap();

        assert_eq!(opened(&host, "main", project.join("legacy/src/main/java/B.java")).await, "iso-8859-15");
        assert_eq!(
            opened(&host, "main", project.join("modern/src/main/java/B.java")).await,
            "utf-8",
            "UTF-8 in the POM is a choice too"
        );
        assert_eq!(opened(&host, "main", project.join("plain/src/main/java/C.java")).await, "gbk");
    });
}

#[test]
fn editorconfig_wins_over_the_pom_source_encoding() {
    let tmp = tempfile::tempdir().unwrap();
    let project = ide_core::canonicalize(tmp.path()).unwrap().join("project");
    fs::create_dir_all(&project).unwrap();
    fixture(&project);
    write(&project, ".editorconfig", "root = true\n[legacy/src/**]\ncharset = windows-1252\n");
    let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
    runtime.block_on(async {
        let host = open_test_host(tmp.path());
        host.trust.decide(&project, true, false).unwrap();
        host.open_project("main", &project).unwrap();
        pom_encodings_loaded(&host, "main").await;
        assert_eq!(opened(&host, "main", project.join("legacy/src/main/java/A.java")).await, "windows-1252");
    });
}
