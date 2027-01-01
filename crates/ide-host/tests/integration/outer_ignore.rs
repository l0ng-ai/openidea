//! A project below a repository that ignores all of it, or the repositories in it.

use crate::common;
use ide_core::{CancellationToken, RequestId};
use ide_host::Host;
use ide_mcp::ToolRegistry;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

fn git(root: &Path, args: &[&str]) {
    let identity = ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false"];
    let out = std::process::Command::new("git").current_dir(root).args(identity).args(args).output().unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
}

fn write(root: &Path, rel: &str, text: &str) {
    let path = root.join(rel);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
}

/// The files the TODO view's search and Find in Files report, in the project or one folder of it.
async fn search(host: &Host, folder: Option<&Path>) -> Vec<String> {
    let hits = Arc::new(Mutex::new(Vec::new()));
    let out = hits.clone();
    let stream = ide_host::ops::Channel::new(move |event| {
        if let ide_host::ops::search::SearchEvent::File { file } = event {
            out.lock().unwrap().push(file.rel_path);
        }
    });
    ide_host::ops::search::search_start(host, "main", RequestId::next(), query(folder, 1000), stream).await.unwrap();
    let mut found = hits.lock().unwrap().clone();
    found.sort();
    found
}

fn query(folder: Option<&Path>, max: u32) -> ide_search::SearchQuery {
    let scope = match folder {
        Some(path) => serde_json::json!({ "kind": "directory", "path": path }),
        None => serde_json::json!({ "kind": "project" }),
    };
    serde_json::from_value(serde_json::json!({
        "pattern": "TODO", "isRegex": false, "caseSensitive": true, "wholeWord": true,
        "include": [], "exclude": [], "scope": scope, "maxMatches": max
    }))
    .unwrap()
}

/// The `.sql` files the MCP tool `search_file` reports.
async fn search_file(host: &Arc<Host>, root: &Path, paths: &[&str]) -> Vec<String> {
    let (host, root) = (host.clone(), root.to_owned());
    let args = serde_json::json!({ "q": "**/*.sql", "limit": 100, "paths": paths }).to_string();
    let call = move || ide_host::mcp::Registry::new(host).call(&root, "search_file", &args, CancellationToken::new());
    let found = tokio::task::spawn_blocking(call).await.unwrap().unwrap();
    let found: serde_json::Value = serde_json::from_str(&found).unwrap();
    let mut paths: Vec<String> = found["items"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|item| item["filePath"].as_str().unwrap().to_owned())
        .collect();
    paths.sort();
    paths
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn repositories_below_an_outer_repository_are_searched_and_indexed_once() {
    let listed: String = (0..15).map(|i| format!("/proj/r{i}/\n")).collect();
    for rules in ["/proj/*\n".to_owned(), listed + "/proj/mod/\n/proj/mod-sibling/\n/proj/group/sub/\n"] {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let (outer, root) = (base.join("outer"), base.join("outer/proj"));
        write(&outer, ".gitignore", &format!("{rules}build/\n"));
        write(&root, "plain/schema.sql", "-- TODO plain\n");
        write(&root, "plain/view.py", "class PlainView:\n    pass\n");
        write(&root, "plain/build/out.sql", "-- TODO built\n");
        write(&root, "mod/.gitignore", "target/\n");
        write(&root, "mod/a.sql", "-- TODO mod\n");
        write(&root, "mod/view.py", "class ModView:\n    pass\n");
        write(&root, "mod/src/JavaView.java", "class JavaView {\n    void javaCall() {}\n}\n");
        write(&root, "mod/web/view.ts", "export class TsView {}\nexport function tsCall() {}\n");
        write(&root, "mod/target/gen.sql", "-- TODO generated\n");
        for i in 0..15 {
            write(&root, &format!("r{i}/q.sql"), "-- TODO many\n");
        }
        write(&root, "mod/nested/n.sql", "-- TODO nested\n");
        write(&root, "group/sub/s.sql", "-- TODO grouped\n");
        write(&root, "group/loose.sql", "-- TODO loose\n");
        git(&outer, &["init", "-q"]);
        for repo in (0..15).map(|i| format!("r{i}")).chain(["mod/nested", "mod", "group/sub"].map(String::from)) {
            git(&root.join(repo), &["init", "-q"]);
        }
        let module = root.join("mod");
        git(&module, &["add", "a.sql", "view.py", ".gitignore"]);
        git(&module, &["commit", "-qm", "initial"]);
        git(&module, &["worktree", "add", "-qb", "inside", "wt/inside"]);
        git(&module, &["worktree", "add", "-qb", "sibling", "../mod-sibling"]);

        let syntax = std::sync::OnceLock::from(Arc::new(ide_language::Syntax::new()));
        let host = Arc::new(Host::new(ide_host::HostConfig { syntax: Arc::new(syntax), ..common::host_config(&base) }));
        host.trust.decide(&root, true, false).unwrap();
        let project = host.open_project("main", &root).unwrap();
        assert!(project.index.wait_idle(Duration::from_secs(20)));

        let mut expected: Vec<String> = (0..15).map(|i| format!("r{i}/q.sql")).collect();
        expected.extend(["group/sub/s.sql", "mod/a.sql", "mod/nested/n.sql"].map(String::from));
        // An ordinary folder and another checkout of `mod` follow the outer rules.
        let plain = !rules.starts_with("/proj/*");
        if plain {
            expected.extend(["group/loose.sql", "plain/schema.sql"].map(String::from));
        }
        expected.sort();
        let group: Vec<_> = expected.iter().filter(|path| path.starts_with("group/")).cloned().collect();
        assert_eq!(search(&host, None).await, expected, "{rules}");

        assert_eq!(search_file(&host, &root, &[]).await, expected, "{rules}");
        assert_eq!(search_file(&host, &root, &["group/"]).await, group, "{rules}");
        assert_eq!(search_file(&host, &root, &["mod/"]).await, ["mod/a.sql", "mod/nested/n.sql"], "{rules}");

        let mut names: Vec<_> = project.index.find_files(".sql", 100).into_iter().map(|m| m.rel_path).collect();
        let all = names.len();
        names.dedup();
        assert_eq!(names.len(), all);
        assert!(expected.iter().all(|name| names.contains(name)), "{names:?}");
        assert!(!names.iter().any(|name| name.starts_with("mod/wt/")), "{names:?}");
        // No file is open and no language server runs: these come from the index.
        let python = [("PlainView", usize::from(plain)), ("ModView", 1)];
        for (name, count) in
            python.into_iter().chain(["JavaView", "javaCall", "TsView", "tsCall"].map(|name| (name, 1)))
        {
            let found = project.index.find_symbols(name, ide_index::SymbolFilter::All, 10);
            assert_eq!(found.len(), count, "{name} {rules}");
        }
        host.close_project("main");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_repository_another_walk_covers_is_not_reported_twice() {
    // The project takes `deps` back in; `mod/pkg` is attached and so searched on its own.
    for (outer_rules, own_rules, attached, expected) in [
        ("/proj/deps/\n/proj/deps/lib/\n", "!/deps/\n", None, "deps/lib/a.sql"),
        ("/proj/*\n", "", Some("mod/pkg"), "mod/pkg/a.sql"),
    ] {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let (outer, root) = (base.join("outer"), base.join("outer/proj"));
        write(&outer, ".gitignore", outer_rules);
        write(&root, ".gitignore", own_rules);
        write(&root, expected, "-- TODO once\n");
        git(&outer, &["init", "-q"]);
        let repository = if attached.is_some() { "mod" } else { "deps/lib" };
        git(&root.join(repository), &["init", "-q"]);

        let host = Arc::new(Host::new(common::host_config(&base)));
        host.trust.decide(&root, true, false).unwrap();
        let project = host.open_project("main", &root).unwrap();
        if let Some(attached) = attached {
            host.trust.decide(&root.join(attached), true, false).unwrap();
            ide_host::ops::project::attach_workspace(&host, "main", &root.join(attached)).unwrap();
        }
        assert!(project.index.wait_idle(Duration::from_secs(20)));
        assert_eq!(search(&host, None).await, [expected]);
        assert_eq!(search_file(&host, &root, &[]).await, [expected]);
        assert_eq!(search_file(&host, &root, &["mod/", "deps/"]).await, [expected]);
        host.close_project("main");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn replace_all_in_a_folder_changes_a_repository_once_and_keeps_excluded_usages() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let (outer, root) = (base.join("outer"), base.join("outer/proj"));
    write(&outer, ".gitignore", "/proj/*\n");
    write(&root, "group/src/lib/a.sql", "TODO\nTODO\nTODO\n");
    git(&outer, &["init", "-q"]);
    git(&root.join("group/src/lib"), &["init", "-q"]);
    let host = Host::new(common::host_config(&base));
    host.trust.decide(&root, true, false).unwrap();
    host.open_project("main", &root).unwrap();
    let folder = root.join("group/src");
    assert_eq!(search(&host, Some(&folder)).await, ["group/src/lib/a.sql"]);
    let file = root.join("group/src/lib/a.sql");
    let skipped = ide_search::ReplaceTarget {
        path: file.clone().into(),
        only: None,
        skip: Some(vec![ide_core::Pos::new(0, 0)]),
        found: None,
    };
    ide_host::ops::search::replace_in_files(
        &host,
        "main",
        RequestId::next(),
        query(Some(&folder), 2),
        "TODO!".into(),
        false,
        vec![skipped],
        true,
        ide_host::ops::Channel::new(|_| {}),
    )
    .await
    .unwrap();
    assert_eq!(std::fs::read_to_string(file).unwrap(), "TODO\nTODO!\nTODO!\n");
    host.close_project("main");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_projects_own_rules_hide_a_repository_in_an_attached_folder_of_it() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("proj");
    write(&root, ".gitignore", "/group/\n/group/src/lib/\n");
    write(&root, "group/src/lib/a.sql", "-- TODO lib\n");
    git(&root, &["init", "-q"]);
    git(&root.join("group/src/lib"), &["init", "-q"]);
    ide_workspace::workspace::Workspace::attach(&root, "proj", vec![root.clone(), root.join("group")]).unwrap();
    let host = Host::new(common::host_config(&base));
    host.trust.decide(&root, true, false).unwrap();
    host.trust.decide(&root.join("group"), true, false).unwrap();
    host.open_project("main", &root).unwrap();
    let whole = search(&host, None).await;
    let folder = search(&host, Some(&root.join("group/src"))).await;
    assert_eq!((whole.len(), folder.len()), (0, 0), "{whole:?} {folder:?}");
    host.close_project("main");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mcp_and_find_in_files_agree_in_a_workspace_container() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let ws = base.join("ws");
    write(&ws, ".gitignore", "/proj/lib/\n");
    write(&ws, "proj/lib/a.sql", "-- TODO lib\n");
    write(&ws, "other/b.txt", "other\n");
    git(&ws, &["init", "-q"]);
    git(&ws.join("proj/lib"), &["init", "-q"]);
    let members = vec![ws.join("proj"), ws.join("other")];
    ide_workspace::workspace::Workspace::save(&ws, "ws", members.clone(), true).unwrap();
    let host = Arc::new(Host::new(common::host_config(&base)));
    for root in members.iter().chain([&ws]) {
        host.trust.decide(root, true, false).unwrap();
    }
    host.open_project("main", &ws).unwrap();
    let found = search(&host, None).await;
    let mcp = search_file(&host, &ws, &[]).await;
    assert_eq!((found.len(), mcp.len()), (1, 1), "{found:?} {mcp:?}");
    host.close_project("main");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mcp_lists_no_files_of_a_folder_it_only_looks_for_repositories_in() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let (outer, root) = (base.join("outer"), base.join("outer/proj"));
    write(&outer, ".gitignore", "/proj/*\n!*.sql\n");
    write(&root, "group/x.sql", "-- TODO ordinary\n");
    write(&root, "group/lib/y.sql", "-- TODO lib\n");
    git(&outer, &["init", "-q"]);
    git(&root.join("group/lib"), &["init", "-q"]);
    let host = Arc::new(Host::new(common::host_config(&base)));
    host.trust.decide(&root, true, false).unwrap();
    host.open_project("main", &root).unwrap();
    assert_eq!(search(&host, None).await, ["group/lib/y.sql"]);
    assert_eq!(search_file(&host, &root, &[]).await, ["group/lib/y.sql"]);
    host.close_project("main");
}
