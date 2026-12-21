//! Each project of a workspace keeps its own excluded folders: they apply below that project only.
use crate::common;

use ide_core::RequestId;
use ide_host::{Host, HostConfig, ops};
use ide_workspace::settings::SettingsScope;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

fn host(base: &Path) -> Host {
    Host::new(HostConfig { local_data_dir: base.join("local"), ..common::host_config(base) })
}

/// Files containing `needle` that Find in Files reports, by path.
async fn found(host: &Host) -> Vec<PathBuf> {
    scoped(host, ide_search::SearchScope::Project, &[]).await
}

async fn scoped(host: &Host, scope: ide_search::SearchScope, exclude: &[&str]) -> Vec<PathBuf> {
    let hits = Arc::new(Mutex::new(Vec::new()));
    let out = hits.clone();
    let query = serde_json::from_value(serde_json::json!({"pattern": "needle", "isRegex": false, "caseSensitive": false, "wholeWord": false, "include": [], "exclude": exclude, "scope": scope, "maxMatches": 100})).unwrap();
    let channel = ops::Channel::new(move |event| {
        if let ops::search::SearchEvent::File { file } = event {
            out.lock().unwrap().push(file.path.0);
        }
    });
    ops::search::search_start(host, "main", RequestId::next(), query, channel).await.unwrap();
    let mut paths = std::mem::take(&mut *hits.lock().unwrap());
    paths.sort();
    paths
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn explicit_directory_search_enters_only_the_selected_exclusion() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let (app, member) = (base.join("app"), base.join("member"));
    let nested = app.join("nested");
    for root in [&app, &member, &nested] {
        for file in ["src.txt", "gen/sub/keep.txt", "gen/sub/skip.log", "gen/private/hidden.txt", "gen/.git/hidden.txt"]
        {
            let file = root.join(file);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, "needle").unwrap();
        }
        // The external member's display name is also a valid path in the main project.
        let mut marks = vec!["gen", "gen/private"];
        if root == &app {
            marks.push("member/gen");
        }
        ide_workspace::SettingsStore::load(&base.join("config"), Some(root))
            .set(SettingsScope::Project, "projectStructure.excluded", serde_json::json!(marks))
            .unwrap();
    }
    ide_workspace::workspace::Workspace::attach(&app, "app", vec![app.clone(), member.clone(), nested.clone()])
        .unwrap();
    let host = host(&base);
    host.trust.decide(&app, true, false).unwrap();
    host.open_project("main", &app).unwrap();

    assert_eq!(found(&host).await, [nested.join("src.txt"), app.join("src.txt"), member.join("src.txt")]);
    for root in [&app, &member, &nested] {
        let scope = |dir: &str| ide_search::SearchScope::Directory { path: root.join(dir).into() };
        for selected in ["gen", "gen/sub"] {
            assert_eq!(scoped(&host, scope(selected), &["*.log"]).await, [root.join("gen/sub/keep.txt")]);
        }
        assert!(scoped(&host, scope("gen/.git"), &[]).await.is_empty());
        // A mask supplied by the user still wins, even if identical to the project mark.
        let mask = if root == &app {
            "gen/**"
        } else if root == &member {
            "member/gen/**"
        } else {
            "nested/gen/**"
        };
        assert!(scoped(&host, scope("gen"), &[mask]).await.is_empty());
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&app, nested.join("gen/out")).unwrap();
        let scope = ide_search::SearchScope::Directory { path: "nested/gen/out".into() };
        assert!(scoped(&host, scope, &[]).await.is_empty());
    }
    host.shutdown().await;
}

/// The folders of `dir` the Project view shows as excluded.
async fn excluded(host: &Host, dir: &Path) -> Vec<String> {
    let entries = ops::fs::fs_read_dir(host, "main", dir.to_path_buf()).await.unwrap();
    entries.into_iter().filter(|e| e.excluded).map(|e| e.name).collect()
}

fn indexed(host: &Host, name: &str) -> Vec<PathBuf> {
    let project = host.project("main").unwrap();
    assert!(project.index.wait_idle(Duration::from_secs(20)));
    project.index.files_named(name)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn attached_projects_keep_their_own_excluded_folders() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let (app, lib) = (base.join("app"), base.join("lib"));
    // Both projects have a `gen` and a `dist` folder.
    for root in [&app, &lib] {
        for dir in ["gen", "dist", "src"] {
            std::fs::create_dir_all(root.join(dir)).unwrap();
            std::fs::write(root.join(dir).join(format!("{dir}.txt")), "needle\n").unwrap();
        }
    }
    let config = base.join("config");
    // `lib` excluded its `dist` when it was opened on its own.
    ide_workspace::SettingsStore::load(&config, Some(&lib))
        .set(SettingsScope::Project, "projectStructure.excluded", serde_json::json!(["dist"]))
        .unwrap();
    ide_workspace::workspace::Workspace::attach(&app, "app", vec![app.clone(), lib.clone()]).unwrap();

    let host = host(&base);
    host.trust.decide(&app, true, false).unwrap();
    host.trust.decide(&lib, true, false).unwrap();
    host.open_project("main", &app).unwrap();
    ops::project::set_settings(&host, "main", SettingsScope::Project, "projectStructure.excluded", r#"["gen"]"#)
        .unwrap();
    host.project("main").unwrap().refresh_index_scope();

    let expect = |paths: &[&str]| paths.iter().map(|p| base.join(p)).collect::<Vec<_>>();
    // `app` excludes its `gen`, `lib` its `dist`: neither reaches into the other project.
    assert_eq!(
        found(&host).await,
        expect(&["app/dist/dist.txt", "app/src/src.txt", "lib/gen/gen.txt", "lib/src/src.txt"])
    );
    assert_eq!(excluded(&host, &app).await, ["gen"]);
    assert_eq!(excluded(&host, &lib).await, ["dist"]);
    assert_eq!(indexed(&host, "gen.txt"), expect(&["lib/gen/gen.txt"]));
    assert_eq!(indexed(&host, "dist.txt"), expect(&["app/dist/dist.txt"]));

    // `lib` changes its exclusions in its own window: the workspace follows.
    host.open_project("lib", &lib).unwrap();
    ops::project::set_settings(&host, "lib", SettingsScope::Project, "projectStructure.excluded", "[]").unwrap();
    let project = host.project("main").unwrap();
    let expected_dist = expect(&["app/dist/dist.txt", "lib/dist/dist.txt"]);
    // The exclusion can update before the index rescan has been queued.
    for _ in 0..100 {
        if project.index.files_named("dist.txt") == expected_dist {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(excluded(&host, &lib).await.is_empty());
    assert_eq!(indexed(&host, "dist.txt"), expected_dist);
    ops::project::set_settings(&host, "lib", SettingsScope::Project, "projectStructure.excluded", r#"["dist"]"#)
        .unwrap();
    host.shutdown().await;

    // Reopened: each project's exclusions come back from its own settings.
    let host = self::host(&base);
    host.open_project("main", &app).unwrap();
    assert_eq!(
        found(&host).await,
        expect(&["app/dist/dist.txt", "app/src/src.txt", "lib/gen/gen.txt", "lib/src/src.txt"])
    );
    assert_eq!(indexed(&host, "dist.txt"), expect(&["app/dist/dist.txt"]));
    host.shutdown().await;
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn excluding_a_members_directory_symlink_keeps_its_target_visible() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let (app, member) = (base.join("app"), base.join("member"));
    std::fs::create_dir(&app).unwrap();
    std::fs::create_dir_all(member.join("src/alias")).unwrap();
    std::fs::create_dir_all(member.join("nested/.git")).unwrap();
    std::fs::create_dir(member.join("nested/alias")).unwrap();
    std::fs::write(member.join("src/alias/probe.txt"), "needle\n").unwrap();
    std::os::unix::fs::symlink("src/alias", member.join("alias")).unwrap();
    ide_workspace::SettingsStore::load(&base.join("config"), Some(&member))
        .set(SettingsScope::Project, "projectStructure.excluded", serde_json::json!(["alias"]))
        .unwrap();
    ide_workspace::workspace::Workspace::attach(&app, "app", vec![app.clone(), member.clone()]).unwrap();

    let host = host(&base);
    host.trust.decide(&app, true, false).unwrap();
    host.open_project("main", &app).unwrap();
    assert_eq!(excluded(&host, &member).await, ["alias"]);
    assert!(excluded(&host, &member.join("src")).await.is_empty(), "src/alias is not the excluded link");
    assert_eq!(excluded(&host, &member.join("alias")).await, ["probe.txt"]);
    let selected = |dir: &str| ide_search::SearchScope::Directory { path: member.join(dir).into() };
    assert_eq!(scoped(&host, selected("alias"), &[]).await, [member.join("alias/probe.txt")]);
    let target = [member.join("src/alias/probe.txt")];
    assert_eq!(found(&host).await, target);
    assert_eq!(indexed(&host, "probe.txt"), target);
    assert!(
        !excluded(&host, &member.join("nested")).await.contains(&"alias".to_owned()),
        "a nested repository is not an exclusion root"
    );
    host.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mark_directory_as_excluded_writes_the_attached_projects_settings() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let (app, lib, other) = (base.join("app"), base.join("lib"), base.join("other"));
    for dir in [app.join("gen"), lib.join("gen"), other.clone()] {
        std::fs::create_dir_all(dir).unwrap();
    }
    ide_workspace::workspace::Workspace::attach(&app, "app", vec![app.clone(), lib.clone()]).unwrap();
    let host = Arc::new(host(&base));
    host.trust.decide(&app, true, false).unwrap();
    host.open_project("main", &app).unwrap();

    let members = ops::project::project_workspace_members(&host, "main").unwrap();
    assert_eq!(members.iter().map(|m| &m.root.0).collect::<Vec<_>>(), [&lib]);
    assert!(members[0].structure.excluded.is_empty());

    let set = |root: &Path, key: &str, value: &str| {
        ops::project::project_workspace_member_set(&host, "main", root.to_path_buf(), key.into(), value.into())
    };
    set(&lib, "projectStructure.excluded", r#"["gen"]"#).unwrap();
    // Only Project Structure keys of the workspace's attached projects.
    assert!(set(&other, "projectStructure.excluded", r#"["gen"]"#).is_err());
    assert!(set(&lib, "editor.fontSize", "20").is_err());

    let saved = ide_workspace::SettingsStore::load(&base.join("config"), Some(&lib));
    assert_eq!(saved.effective().project_structure.excluded, ["gen"]);
    let project = host.project("main").unwrap();
    for _ in 0..100 {
        if project.exclude_globs_in(&lib).contains(&"/gen".to_owned()) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(excluded(&host, &lib).await, ["gen"]);
    assert!(excluded(&host, &app).await.is_empty(), "the open project keeps its own");
    assert!(
        ide_workspace::SettingsStore::load(&base.join("config"), Some(&app))
            .effective()
            .project_structure
            .excluded
            .is_empty()
    );
    host.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_excluded_file_is_left_out_of_find_in_files_and_the_index() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let (app, lib) = (base.join("app"), base.join("lib"));
    // Both projects have a `package-lock.json` at their root.
    for root in [&app, &lib] {
        std::fs::create_dir_all(root.join("src")).unwrap();
        for file in ["package-lock.json", "package.json", "src/a.ts"] {
            std::fs::write(root.join(file), "needle\n").unwrap();
        }
    }
    ide_workspace::workspace::Workspace::attach(&app, "app", vec![app.clone(), lib.clone()]).unwrap();

    let host = host(&base);
    host.trust.decide(&app, true, false).unwrap();
    host.trust.decide(&lib, true, false).unwrap();
    host.open_project("main", &app).unwrap();
    // Mark File as › Excluded on `app/package-lock.json`.
    ops::project::set_settings(
        &host,
        "main",
        SettingsScope::Project,
        "projectStructure.excluded",
        r#"["package-lock.json"]"#,
    )
    .unwrap();
    host.project("main").unwrap().refresh_index_scope();

    let expect = |paths: &[&str]| paths.iter().map(|p| base.join(p)).collect::<Vec<_>>();
    // Only that file: `package.json` beside it and the other project's lock file are searched.
    assert_eq!(
        found(&host).await,
        expect(&["app/package.json", "app/src/a.ts", "lib/package-lock.json", "lib/package.json", "lib/src/a.ts"])
    );
    assert_eq!(excluded(&host, &app).await, ["package-lock.json"]);
    assert!(excluded(&host, &lib).await.is_empty());
    assert_eq!(indexed(&host, "package-lock.json"), expect(&["lib/package-lock.json"]));
    host.shutdown().await;
}
