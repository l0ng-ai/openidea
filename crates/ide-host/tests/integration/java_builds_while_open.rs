//! The Maven and Gradle builds sharing a java-analyzer follow the builds that appear in, or go
//! from, the open folder.
use crate::java_analyzer_encoding::{Analyzer, eventually, open, open_file};

use ide_host::{Host, ops};
use ide_workspace::settings::SettingsScope;
use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

const BUILDS: [(&str, &str); 2] = [("pom.xml", "<project/>"), ("build.gradle", "")];

fn java_build(dir: &Path, (name, text): (&str, &str)) -> PathBuf {
    std::fs::create_dir_all(dir).unwrap();
    let file = dir.join("Main.java");
    std::fs::write(&file, "class Main {}\n").unwrap();
    std::fs::write(dir.join(name), text).unwrap();
    file
}

/// A folder open with `builds` in it; `a`'s source is open and its java-analyzer started.
async fn open_with(build: (&str, &str), builds: &[&str]) -> (tempfile::TempDir, PathBuf, Arc<Host>, Arc<Analyzer>) {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("window");
    for dir in builds {
        java_build(&root.join(dir), build);
    }
    let (host, analyzer) = open(&base, &root, &[&root]).await;
    open_file(&host, &root.join("a/Main.java")).await;
    eventually("the first start", || starts(&analyzer).len() == 1).await;
    (temp, root, host, analyzer)
}

fn starts(analyzer: &Analyzer) -> Vec<PathBuf> {
    analyzer.starts.lock().iter().map(|(root, _)| root.clone()).collect()
}

fn servers(host: &Host) -> usize {
    host.project("main").unwrap().lsp.servers().len()
}

/// Longer than the watcher takes to deliver a batch.
async fn settle() {
    tokio::time::sleep(Duration::from_millis(2500)).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn builds_created_together_join_one_java_analyzer_and_leave_it_when_removed() {
    for build in BUILDS {
        let (_temp, root, host, analyzer) = open_with(build, &["a"]).await;
        assert_eq!(starts(&analyzer), [root.join("a")]);
        // As a checkout does.
        for n in 0..20 {
            java_build(&root.join(format!("new{n}")), build);
        }
        eventually("the shared start", || starts(&analyzer) == [root.join("a"), root.clone()]).await;
        eventually("the own server to stop", || servers(&host) == 1).await;
        open_file(&host, &root.join("new7/Main.java")).await;
        settle().await;
        assert_eq!(starts(&analyzer), [root.join("a"), root.clone()], "one start for all of them");

        for n in 0..20 {
            std::fs::remove_dir_all(root.join(format!("new{n}"))).unwrap();
        }
        let own_starts = || starts(&analyzer).iter().filter(|start| **start == root.join("a")).count();
        eventually("an own server again", || own_starts() == 2).await;
        host.close_project("main");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_shared_java_analyzer_keeps_running_while_builds_come_and_change() {
    for build in BUILDS {
        let (temp, root, host, analyzer) = open_with(build, &["a", "b"]).await;
        assert_eq!(starts(&analyzer), std::slice::from_ref(&root));
        // Not builds of the project: Git metadata, dependencies, build output.
        for dir in [".git/x", "node_modules/x", "a/target/x"] {
            java_build(&root.join(dir), build);
        }
        std::fs::write(root.join("a").join(build.0), format!("{}\n", build.1)).unwrap();
        settle().await;
        assert_eq!(starts(&analyzer), std::slice::from_ref(&root));

        // A folder moved in is one event for the folder; its files join the running server.
        let outside = temp.path().join("outside");
        java_build(&outside, build);
        std::fs::rename(&outside, root.join("c")).unwrap();
        settle().await;
        open_file(&host, &root.join("c/Main.java")).await;
        settle().await;
        assert_eq!(starts(&analyzer), std::slice::from_ref(&root));

        // And one moved out: two builds still share it.
        std::fs::rename(root.join("c"), &outside).unwrap();
        settle().await;
        assert_eq!(starts(&analyzer), std::slice::from_ref(&root));
        std::fs::rename(root.join("b"), temp.path().join("b")).unwrap();
        eventually("an own server", || starts(&analyzer).contains(&root.join("a"))).await;
        host.close_project("main");
    }
}

/// The java-analyzers serving each open file.
fn attached(host: &Host) -> Vec<usize> {
    let project = host.project("main").unwrap();
    project.documents.open_documents().into_iter().map(|doc| project.lsp.document_servers(doc).len()).collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_single_build_coming_or_going_keeps_each_file_on_one_java_analyzer() {
    for build in BUILDS {
        let (_temp, root, host, analyzer) = open_with(build, &["a"]).await;
        std::fs::remove_file(root.join("a").join(build.0)).unwrap();
        settle().await;
        assert_eq!(attached(&host), [1]);
        java_build(&root.join("a"), build);
        settle().await;
        assert_eq!(attached(&host), [1]);
        assert_eq!(starts(&analyzer), [root.join("a")]);
        host.close_project("main");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_file_of_an_unlinked_build_leaves_the_java_analyzer_the_others_share() {
    for (build, key, unlinked, linked) in [
        (BUILDS[0], "languages.java.maven.unlinkedProjects", r#"["a/pom.xml"]"#, "[]"),
        (BUILDS[1], "languages.java.gradle.linkedProjects", r#"["b", "c"]"#, r#"["a", "b", "c"]"#),
    ] {
        let (_temp, root, host, analyzer) = open_with(build, &["a", "b", "c"]).await;
        for dir in ["b", "c"] {
            open_file(&host, &root.join(dir).join("Main.java")).await;
        }
        assert_eq!(starts(&analyzer), std::slice::from_ref(&root));
        let set = async |value: &str| {
            let (host, value) = (host.clone(), value.to_owned());
            ops::project::settings_set(&host, "main", SettingsScope::Project, key.into(), value).await.unwrap();
        };
        set(unlinked).await;
        eventually("an own server", || starts(&analyzer) == [root.clone(), root.join("a")]).await;
        settle().await;
        assert_eq!(attached(&host), [1, 1, 1], "{key}");
        assert_eq!(servers(&host), 2, "{key}");

        set(linked).await;
        eventually("the own server to stop", || servers(&host) == 1).await;
        settle().await;
        assert_eq!(attached(&host), [1, 1, 1], "{key}");
        assert_eq!(starts(&analyzer), [root.clone(), root.join("a")], "the shared one kept running");
        host.close_project("main");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_ignored_build_leaves_the_shared_java_analyzer_when_removed() {
    let build = BUILDS[0];
    let (_temp, root, host, analyzer) = open_with(build, &["a"]).await;
    std::fs::create_dir(root.join(".git")).unwrap();
    std::fs::write(root.join(".gitignore"), "/scratch\n").unwrap();
    settle().await;
    java_build(&root.join("scratch"), build);
    eventually("the shared start", || starts(&analyzer).contains(&root)).await;
    std::fs::remove_dir_all(root.join("scratch")).unwrap();
    eventually("the own server", || starts(&analyzer) == [root.join("a"), root.clone(), root.join("a")]).await;
    host.close_project("main");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_output_folder_marked_after_its_pom_leaves_the_shared_java_analyzer() {
    let build = BUILDS[0];
    let (_temp, root, host, analyzer) = open_with(build, &["a"]).await;
    java_build(&root.join("classes/archetype-resources"), build);
    eventually("the shared start", || starts(&analyzer).contains(&root)).await;
    std::fs::write(
        root.join(".classpath"),
        "<classpath><classpathentry kind=\"output\" path=\"classes\"/></classpath>",
    )
    .unwrap();
    eventually("the own server", || starts(&analyzer) == [root.join("a"), root.clone(), root.join("a")]).await;
    host.close_project("main");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_linked_alternate_pom_shares_again_when_its_folder_returns() {
    let build = BUILDS[0];
    let (temp, root, host, analyzer) = open_with(build, &["a"]).await;
    java_build(&root.join("b"), ("pom-local.xml", "<project/>"));
    link(&host, "b/pom-local.xml").await;
    eventually("the shared start", || starts(&analyzer) == [root.join("a"), root.clone()]).await;
    let away = temp.path().join("away");
    std::fs::rename(root.join("b"), &away).unwrap();
    eventually("the own server", || starts(&analyzer).len() == 3).await;
    std::fs::rename(&away, root.join("b")).unwrap();
    eventually("the shared server again", || starts(&analyzer).len() == 4).await;
    assert_eq!(starts(&analyzer)[2..], [root.join("a"), root.clone()]);
    host.close_project("main");
}

async fn link(host: &Arc<Host>, pom: &str) {
    let key = "languages.java.maven.linkedProjects";
    let value = serde_json::json!([pom]).to_string();
    ops::project::settings_set(host, "main", SettingsScope::Project, key.into(), value).await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_linked_build_in_a_hidden_folder_counts_while_its_pom_is_there() {
    let build = BUILDS[0];
    let (_temp, root, host, analyzer) = open_with(build, &["a", ".tools"]).await;
    link(&host, ".tools/pom.xml").await;
    eventually("the shared start", || starts(&analyzer) == [root.join("a"), root.clone()]).await;
    std::fs::remove_file(root.join(".tools/pom.xml")).unwrap();
    eventually("the own server", || starts(&analyzer).len() == 3).await;
    std::fs::write(root.join(".tools/pom.xml"), build.1).unwrap();
    eventually("the shared server again", || starts(&analyzer).len() == 4).await;
    assert_eq!(starts(&analyzer)[2..], [root.join("a"), root.clone()]);
    host.close_project("main");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_unrelated_build_leaves_a_separate_nested_server_running() {
    let build = BUILDS[0];
    let (_temp, root, host, analyzer) = open_with(build, &["a", "tools/src/main/demo"]).await;
    // Not a root marker, so the build inside it keeps a server of its own.
    java_build(&root.join("tools"), ("pom-local.xml", "<project/>"));
    link(&host, "tools/pom-local.xml").await;
    eventually("the shared start", || starts(&analyzer).contains(&root)).await;
    let demo = root.join("tools/src/main/demo");
    open_file(&host, &demo.join("Main.java")).await;
    eventually("the nested start", || starts(&analyzer).contains(&demo)).await;
    java_build(&root.join("new"), build);
    settle().await;
    assert_eq!(starts(&analyzer), [root.join("a"), root.clone(), demo]);
    host.close_project("main");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_restart_imports_a_gradle_build_created_below_the_open_project() {
    let (_temp, root, host, analyzer) = open_with(BUILDS[0], &["", "a"]).await;
    java_build(&root.join("tools"), ("settings.gradle", ""));
    settle().await;
    assert_eq!(starts(&analyzer), std::slice::from_ref(&root), "one build needs no other server");
    let lsp = host.project("main").unwrap().lsp.clone();
    lsp.restart(lsp.servers()[0].id).await.unwrap();
    eventually("the restart", || starts(&analyzer).len() == 2).await;
    assert!(analyzer.folders.lock().to_string().contains("/window/tools"), "{}", analyzer.folders.lock());
    host.close_project("main");
}
