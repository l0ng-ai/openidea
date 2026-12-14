use crate::common;

use ide_core::{ChangeSet, RequestId, TextChange};
use ide_host::{Host, ops};
use ide_workspace::workspace::Workspace;
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn java_launch_builds_the_owning_workspace_reactor() {
    use ide_run::BuildPolicy;
    use ide_workspace::{SettingsStore, settings::SettingsScope};
    use std::{fs, os::unix::fs::PermissionsExt};

    let temp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(temp.path()).unwrap();
    let config_dir = base.join("config");
    let primary = base.join("primary");
    let sibling = base.join("spring");
    let nested = primary.join("nested");
    let roots = [&primary, &sibling, &nested];
    for (i, root) in roots.into_iter().enumerate() {
        fs::create_dir_all(root.join("app")).unwrap();
        fs::write(
            root.join("pom.xml"),
            format!("<project><groupId>demo</groupId><artifactId>reactor-{i}</artifactId><version>1</version><packaging>pom</packaging><modules><module>app</module></modules></project>"),
        )
        .unwrap();
        fs::write(
            root.join("app/pom.xml"),
            format!("<project><parent><groupId>demo</groupId><artifactId>reactor-{i}</artifactId><version>1</version></parent><artifactId>app</artifactId></project>"),
        )
        .unwrap();
        let wrapper = root.join("mvnw");
        fs::write(
            &wrapper,
            r#"#!/bin/sh
set -eu
printf '%s\n' "$*" >> calls
mkdir -p app/target/classes
case " $* " in *" test-compile "*) mkdir -p app/target/test-classes;; esac
scope=runtime
for arg in "$@"; do
  case "$arg" in
    -DincludeScope=*) scope="${arg#*=}";;
  esac
done
for arg in "$@"; do
  case "$arg" in
    -Dmdep.outputFile=*)
      touch "app/$scope.jar"
      printf '%s\n' "$PWD/app/$scope.jar" > "app/${arg#*=}";;
  esac
done
"#,
        )
        .unwrap();
        fs::set_permissions(wrapper, fs::Permissions::from_mode(0o755)).unwrap();
        SettingsStore::load(&config_dir, Some(root))
            .set(
                SettingsScope::Project,
                "languages.java.maven.activeProfiles",
                serde_json::json!(format!("member-{i}")),
            )
            .unwrap();
    }
    // Exercise the build-tool classpath fallback without starting an installed server.
    let global = SettingsStore::load(&config_dir, None);
    for server in ["jdtls", "java-analyzer", "kmp-lsp"] {
        global
            .set(SettingsScope::Global, &format!("languageServers.{server}.enabled"), serde_json::json!(false))
            .unwrap();
    }
    let host = Host::new(common::host_config(&base));
    for root in roots {
        host.trust.decide(root, true, false).unwrap();
    }
    host.open_project("main", &primary).unwrap();
    for root in [&sibling, &nested] {
        ops::project::attach_workspace(&host, "main", root).unwrap();
    }
    for (index, root) in roots.into_iter().enumerate() {
        let module = if root == &sibling { root.join("app") } else { root.strip_prefix(&primary).unwrap().join("app") };
        let test = index != 0;
        let events = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = events.clone();
        let channel = ops::Channel::new(move |event: ide_build::compile::BuildEvent| sink.lock().unwrap().push(event));
        let info = ops::java::java_resolve_launch(
            &host,
            "main",
            module,
            test,
            false,
            BuildPolicy::Make,
            RequestId::next(),
            channel,
        )
        .await
        .unwrap();
        // The build streams its command and progress while it runs.
        use ide_build::compile::BuildEvent;
        let events = events.lock().unwrap();
        assert!(
            events.iter().any(|e| matches!(e, BuildEvent::Step { command, .. } if command.contains("-pl app -am"))),
            "{events:?}"
        );
        assert!(
            events
                .iter()
                .any(|e| matches!(e, BuildEvent::Progress { message, .. } if message == "Resolving the classpath")),
            "{events:?}"
        );
        let out = root.join("app/target").join(if test { "test-classes" } else { "classes" });
        let jar = root.join("app").join(if test { "test.jar" } else { "runtime.jar" });
        assert!(info.class_paths.iter().any(|p| std::path::Path::new(p) == out));
        assert!(info.class_paths.iter().any(|p| std::path::Path::new(p) == jar));
        let calls = fs::read_to_string(root.join("calls")).unwrap();
        // This Maven records no build model for the IDE's Java build, so Maven builds the module.
        assert!(calls.lines().next().unwrap().contains("-Dopenidea.build.model="), "{calls}");
        assert!(calls.lines().nth(1).unwrap().contains("-pl app -am"), "{calls}");
        assert!(calls.lines().all(|line| line.contains(&format!("-P member-{index}"))), "{calls}");
        assert!(calls.contains(":build-classpath"), "{calls}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn linked_projects_share_navigation_but_keep_files_repositories_and_run_directories() {
    let temp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(temp.path()).unwrap();
    let roots = vec![base.join("frontend"), base.join("backend")];
    for (index, root) in roots.iter().enumerate() {
        std::fs::create_dir(root).unwrap();
        assert!(std::process::Command::new("git").args(["init", "-q"]).current_dir(root).status().unwrap().success());
        std::fs::write(root.join("same.txt"), format!("shared needle {index}\n")).unwrap();
        std::fs::write(root.join("package.json"), r#"{"scripts":{"test":"echo test"}}"#).unwrap();
    }
    let root = base.join("workspace");
    Workspace::save(&root, "Full stack", vec![roots[0].clone()], true).unwrap();
    let host = Host::new(common::host_config(&base));
    std::fs::write(root.join("internal-needle.txt"), "needle").unwrap();
    host.trust.decide(&root, true, false).unwrap();
    for member in &roots {
        host.trust.decide(member, true, false).unwrap();
    }
    let project = host.open_project("main", &root).unwrap();
    assert_eq!(ops::project::info(&project).name, "Full stack");
    assert_eq!(ops::project::attach_workspace(&host, "main", &roots[1]).unwrap().as_ref(), root.as_path());
    ops::project::attach_workspace(&host, "main", &roots[1]).unwrap();
    assert_eq!(project.content_roots(), roots);
    assert!(!root.join(".openidea/.gitignore").exists());
    assert!(project.index.wait_idle(Duration::from_secs(10)));
    assert!(project.index.find_files("internal-needle", 100).is_empty());
    assert!(project.index.find_files("workspace.json", 100).is_empty());
    assert_eq!(project.index.find_files("same.txt", 100).len(), 2);
    for _ in 0..500 {
        if project.repos().all().len() == 2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(project.repos().all().len(), 2);
    let configs = ops::run::configs(&host, "main").unwrap();
    for member in &roots {
        assert!(configs.iter().any(|c| c.cwd.as_ref().is_some_and(|cwd| &**cwd == member)));
    }
    let mut ids = configs.iter().map(|c| c.id.clone()).collect::<Vec<_>>();
    ids.sort();
    ids.dedup();
    assert_eq!(ids.len(), configs.len());
    let a = ops::doc::doc_open(&host, "main", roots[0].join("same.txt")).await.unwrap();
    let b = ops::doc::doc_open(&host, "main", roots[1].join("same.txt")).await.unwrap();
    assert_ne!(a.id, b.id);
    ops::doc::doc_edit(
        &host,
        "main",
        a.id,
        a.version,
        ChangeSet { changes: vec![TextChange { from: 0, to: 0, insert: "unsaved ".into() }] },
    )
    .await
    .unwrap();
    let hits = Arc::new(Mutex::new(Vec::new()));
    let out = hits.clone();
    let query = serde_json::from_value(serde_json::json!({"pattern":"needle", "isRegex":false, "caseSensitive":false,"wholeWord":false,"include":[],"exclude":[],"scope":{"kind":"project"},"maxMatches":100})).unwrap();
    ops::search::search_start(
        &host,
        "main",
        RequestId::next(),
        query,
        ops::Channel::new(move |event| {
            if let ops::search::SearchEvent::File { file } = event {
                out.lock().unwrap().push(file);
            }
        }),
    )
    .await
    .unwrap();
    assert_eq!(hits.lock().unwrap().len(), 2);
    let found = hits.lock().unwrap().iter().map(|f| f.rel_path.clone()).collect::<Vec<_>>();
    assert!(found.contains(&"frontend/same.txt".to_owned()));
    assert!(found.contains(&"backend/same.txt".to_owned()));
    let updated = ops::project::save_workspace(&host, "main", "Frontend", vec![roots[0].clone()]).unwrap();
    assert_eq!(updated.workspace.unwrap().projects, vec![roots[0].clone()]);
    assert_eq!(project.content_roots(), vec![roots[0].clone()]);
    assert!(project.documents.text_of(&roots[0].join("same.txt")).unwrap().starts_with("unsaved"));
    assert!(roots[1].join("same.txt").exists());
    assert!(!roots[1].join(".openidea").exists());
    let invalid = base.join("invalid");
    std::fs::create_dir_all(invalid.join(".openidea")).unwrap();
    std::fs::write(invalid.join(ide_workspace::workspace::FILE), "broken").unwrap();
    assert!(host.open_project("main", &invalid).is_err());
    assert!(Arc::ptr_eq(&host.project("main").unwrap(), &project));
    host.close_project("main");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_project_attached_inside_the_root_is_searched_and_indexed_once() {
    let temp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(temp.path()).unwrap();
    let root = base.join("app");
    // `.wt/feature` is its own repository, which the outer one ignores; `lib` is not ignored.
    let (ignored, covered) = (root.join(".wt/feature"), root.join("lib"));
    for dir in [&root, &ignored, &covered] {
        std::fs::create_dir_all(dir).unwrap();
    }
    for repo in [&root, &ignored] {
        assert!(std::process::Command::new("git").args(["init", "-q"]).current_dir(repo).status().unwrap().success());
    }
    std::fs::write(root.join(".git/info/exclude"), "/.wt/\n").unwrap();
    std::fs::write(root.join("main.txt"), "needle\n").unwrap();
    std::fs::write(ignored.join("feature.txt"), "needle\n").unwrap();
    std::fs::write(covered.join("lib.txt"), "needle\n").unwrap();
    let host = Host::new(common::host_config(&base));
    for dir in [&root, &ignored, &covered] {
        host.trust.decide(dir, true, false).unwrap();
    }
    let project = host.open_project("main", &root).unwrap();
    ops::project::attach_workspace(&host, "main", &ignored).unwrap();
    ops::project::attach_workspace(&host, "main", &covered).unwrap();
    assert_eq!(project.content_roots(), vec![ignored.clone()], "the root's walk covers `lib`");

    assert!(project.index.wait_idle(Duration::from_secs(10)));
    let files = project.index.find_files(".txt", 100);
    let mut indexed = files.iter().map(|f| f.rel_path.clone()).collect::<Vec<_>>();
    indexed.sort();
    assert_eq!(indexed, [".wt/feature/feature.txt", "lib/lib.txt", "main.txt"]);

    let hits = Arc::new(Mutex::new(Vec::new()));
    let out = hits.clone();
    let query = serde_json::from_value(serde_json::json!({"pattern":"needle", "isRegex":false, "caseSensitive":false,"wholeWord":false,"include":[],"exclude":[],"scope":{"kind":"project"},"maxMatches":100})).unwrap();
    ops::search::search_start(
        &host,
        "main",
        RequestId::next(),
        query,
        ops::Channel::new(move |event| {
            if let ops::search::SearchEvent::File { file } = event {
                out.lock().unwrap().push(file.rel_path);
            }
        }),
    )
    .await
    .unwrap();
    let mut found = hits.lock().unwrap().clone();
    found.sort();
    assert_eq!(found, [".wt/feature/feature.txt", "lib/lib.txt", "main.txt"]);
    host.close_project("main");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn python_effective_interpreter_falls_back_to_the_primary_project() {
    let temp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(temp.path()).unwrap();
    let primary = base.join("primary");
    let venv_python =
        if cfg!(windows) { primary.join(".venv/Scripts/python.exe") } else { primary.join(".venv/bin/python") };
    std::fs::create_dir_all(venv_python.parent().unwrap()).unwrap();
    std::fs::write(primary.join(".venv/pyvenv.cfg"), "home = /usr/bin\n").unwrap();
    std::fs::write(&venv_python, "").unwrap();
    let member = base.join("attached");
    std::fs::create_dir_all(member.join("src")).unwrap();
    // The primary project with an attached folder (the "attach" flow, not a container workspace).
    Workspace::attach(&primary, "Primary", vec![primary.clone(), member.clone()]).unwrap();
    let host = Host::new(common::host_config(&base));
    host.trust.decide(&primary, true, false).unwrap();
    host.trust.decide(&member, true, false).unwrap();
    host.open_project("main", &primary).unwrap();
    let python = |near: Option<&std::path::Path>| {
        futures::executor::block_on(ops::sdk::sdk_python_effective(&host, "main", near.map(|p| p.to_path_buf())))
            .unwrap()
            .map(|p| p.into_path_buf())
    };
    // The primary project's own virtualenv, and the bare member inheriting it.
    assert_eq!(python(Some(&primary)), Some(venv_python.clone()));
    assert_eq!(python(Some(&member.join("src"))), Some(venv_python.clone()));
    // The member's own settings win: an explicit interpreter configured for it
    // (its file is created here — a missing one would be skipped as invalid).
    let configured = member.join("selected").join(if cfg!(windows) { "python.exe" } else { "python" });
    std::fs::create_dir_all(configured.parent().unwrap()).unwrap();
    std::fs::write(&configured, "").unwrap();
    ide_workspace::SettingsStore::load(&base.join("config"), Some(&member))
        .set(
            ide_workspace::SettingsScope::Project,
            "languages.python.interpreter",
            serde_json::to_value(configured.to_string_lossy().into_owned()).unwrap(),
        )
        .unwrap();
    assert_eq!(python(Some(&member.join("src"))), Some(configured));
    // A workspace file that fails to load (a corrupt one, say) falls back to the
    // primary project's interpreter instead of failing the whole command.
    let workspace_file = primary.join(ide_workspace::workspace::FILE);
    let valid = std::fs::read(&workspace_file).unwrap();
    std::fs::write(&workspace_file, b"{not json").unwrap();
    assert_eq!(python(Some(&member.join("src"))), Some(venv_python.clone()));
    std::fs::write(&workspace_file, valid).unwrap();
    host.close_project("main");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn php_language_level_follows_the_member_of_the_file() {
    use ide_sdk::php::{PhpLanguageLevel, PhpLevelSource};
    let temp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(temp.path()).unwrap();
    let (api, legacy) = (base.join("api"), base.join("legacy"));
    for (member, composer) in [
        (&api, r#"{"require": {"php": "^7.4"}}"#),
        (&legacy, r#"{"require": {"php": "^7.4"}, "config": {"platform": {"php": "8.0.5"}}}"#),
    ] {
        std::fs::create_dir(member).unwrap();
        std::fs::write(member.join("composer.json"), composer).unwrap();
    }
    let root = base.join("workspace");
    Workspace::save(&root, "PHP", vec![api.clone(), legacy.clone()], true).unwrap();
    std::fs::write(root.join("composer.json"), r#"{"require": {"php": "^8.2"}}"#).unwrap();
    let config_dir = base.join("config");
    ide_workspace::SettingsStore::load(&config_dir, Some(&legacy))
        .set(ide_workspace::SettingsScope::Project, "languages.php.languageLevel", "8.3".into())
        .unwrap();
    let host = Host::new(common::host_config(&base));
    host.trust.decide(&root, true, false).unwrap();
    host.open_project("main", &root).unwrap();
    let found = |version: &str, source| Some(PhpLanguageLevel { version: version.into(), source });
    let level = async |path: std::path::PathBuf| ops::sdk::sdk_php_language_level(&host, "main", path).await.unwrap();

    let level_of_api = level(api.join("src/Invoice.php")).await;
    assert_eq!(level_of_api.effective, found("7.4.0", PhpLevelSource::Require));
    assert_eq!(level_of_api.auto, level_of_api.effective);
    assert_eq!(level_of_api.member.as_deref(), Some(api.as_path()));
    // The member's own settings, not the workspace's.
    let level_of_legacy = level(legacy.join("index.php")).await;
    assert_eq!(level_of_legacy.effective, found("8.3.0", PhpLevelSource::Settings));
    assert_eq!(level_of_legacy.auto, found("8.0.5", PhpLevelSource::Platform));
    // Outside every member: the workspace's own.
    let level_elsewhere = level(base.join("elsewhere.php")).await;
    assert_eq!(level_elsewhere.effective, found("8.2.0", PhpLevelSource::Require));
    assert_eq!(level_elsewhere.member, None);
    host.close_project("main");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn build_tool_availability_follows_workspace_members_and_trust() {
    let temp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(temp.path()).unwrap();
    let members: Vec<_> = ["first", "second"].into_iter().map(|name| base.join(name)).collect();
    for member in &members {
        std::fs::create_dir(member).unwrap();
        std::fs::write(member.join("pom.xml"), "<project><artifactId>app</artifactId></project>").unwrap();
        std::fs::write(member.join("build.gradle"), "").unwrap();
    }
    let root = base.join("workspace");
    Workspace::save(&root, "Build tools", members.clone(), true).unwrap();
    let host = Host::new(common::host_config(&base));
    for member in &members {
        host.trust.decide(member, true, false).unwrap();
    }
    host.open_project("main", &root).unwrap();
    assert!(ops::build::build_model(&host, "main").await.is_err());
    host.close_project("main");
    host.trust.decide(&root, true, false).unwrap();
    host.open_project("main", &root).unwrap();
    let model = ops::build::build_model(&host, "main").await.unwrap();
    assert_eq!(model.maven.unwrap().projects.len(), 2);
    assert_eq!(model.gradle.len(), 2);
    ops::project::save_workspace(&host, "main", "One member", vec![members[1].clone()]).unwrap();
    let model = ops::build::build_model(&host, "main").await.unwrap();
    assert_eq!(model.maven.unwrap().projects[0].dir, ide_core::ipc_path::to_ipc(&members[1]));
    assert_eq!(model.gradle.len(), 1);
    host.close_project("main");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn attach_and_detach_preserve_the_primary_project_session() {
    let temp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(temp.path()).unwrap();
    let roots = vec![base.join("primary"), base.join("other")];
    for root in &roots {
        std::fs::create_dir(root).unwrap();
        std::fs::write(root.join("same.txt"), "needle").unwrap();
        std::fs::write(root.join("package.json"), r#"{"scripts":{"test":"echo test"}}"#).unwrap();
    }
    let host = Host::new(common::host_config(&base));
    host.trust.decide(&roots[0], true, false).unwrap();
    let project = host.open_project("main", &roots[0]).unwrap();
    assert!(project.index.wait_idle(Duration::from_secs(10)));
    let configs = ops::run::configs(&host, "main").unwrap();
    assert!(!configs.is_empty());
    let cache = project.build_cache_dir();
    let doc = ops::doc::doc_open(&host, "main", roots[0].join("same.txt")).await.unwrap();
    ops::doc::doc_edit(
        &host,
        "main",
        doc.id,
        doc.version,
        ChangeSet { changes: vec![TextChange { from: 0, to: 0, insert: "unsaved ".into() }] },
    )
    .await
    .unwrap();
    assert!(ops::project::attach_workspace(&host, "main", &roots[1]).is_err());
    host.trust.decide(&roots[1], false, false).unwrap();
    assert!(ops::project::attach_workspace(&host, "main", &roots[1]).is_err());
    assert!(!roots[0].join(ide_workspace::workspace::FILE).exists());
    let existing_index = &project.index as *const _;
    host.trust.decide(&roots[1], true, false).unwrap();
    assert_eq!(ops::project::attach_workspace(&host, "main", &roots[1]).unwrap().as_ref(), roots[0]);
    assert!(Arc::ptr_eq(&host.project("main").unwrap(), &project));
    assert_eq!(&host.project("main").unwrap().index as *const _, existing_index);
    assert_eq!(project.root, roots[0]);
    assert_eq!(project.build_cache_dir(), cache);
    assert!(!base.join("data/workspaces").exists());
    assert_eq!(Workspace::load(&roots[0]).unwrap().unwrap().projects, roots);
    assert!(
        std::fs::read_to_string(roots[0].join(".openidea/.gitignore")).unwrap().lines().any(|l| l == "/workspace.json")
    );
    assert_eq!(project.content_roots(), vec![roots[1].clone()]);
    let attached = ops::project::info(&project);
    assert_eq!(attached.name, "primary");
    assert_eq!(attached.display_name, "primary, other");
    ops::project::set_settings(
        &host,
        "main",
        ide_workspace::SettingsScope::Project,
        "general.projectName",
        &serde_json::to_string(&attached.name).unwrap(),
    )
    .unwrap();
    assert_eq!(ops::project::info(&project).display_name, "primary, other");
    let restricted = base.join("restricted");
    std::fs::create_dir(&restricted).unwrap();
    host.trust.decide(&restricted, false, false).unwrap();
    assert!(
        ops::project::save_workspace(&host, "main", "Primary", vec![roots[0].clone(), roots[1].clone(), restricted])
            .is_err()
    );
    let all = ops::run::configs(&host, "main").unwrap();
    assert_eq!(all.len(), configs.len() * 2);
    for config in &configs {
        assert_eq!(all.iter().filter(|c| c.id == config.id).count(), 1);
    }
    assert!(project.index.wait_idle(Duration::from_secs(10)));
    assert_eq!(project.index.find_files("same.txt", 100).len(), 2);
    let hits = Arc::new(Mutex::new(Vec::new()));
    let out = hits.clone();
    let query = serde_json::from_value(serde_json::json!({"pattern":"needle", "isRegex":false,"caseSensitive":false,"wholeWord":false,"include":[],"exclude":[],"scope":{"kind":"project"},"maxMatches":100})).unwrap();
    ops::search::search_start(
        &host,
        "main",
        RequestId::next(),
        query,
        ops::Channel::new(move |event| {
            if let ops::search::SearchEvent::File { file } = event {
                out.lock().unwrap().push(file);
            }
        }),
    )
    .await
    .unwrap();
    assert_eq!(hits.lock().unwrap().len(), 2);
    assert!(ops::project::save_workspace(&host, "main", "Primary", vec![roots[1].clone()]).is_err());
    let updated = ops::project::save_workspace(&host, "main", "Primary", vec![roots[0].clone()]).unwrap();
    assert!(updated.workspace.is_none());
    assert_eq!(updated.name, "primary");
    assert_eq!(updated.root.as_ref(), roots[0]);
    assert!(!roots[0].join(ide_workspace::workspace::FILE).exists());
    assert!(project.content_roots().is_empty());
    assert_eq!(
        ops::run::configs(&host, "main").unwrap().iter().map(|c| &c.id).collect::<Vec<_>>(),
        configs.iter().map(|c| &c.id).collect::<Vec<_>>()
    );
    assert!(project.documents.text_of(&roots[0].join("same.txt")).unwrap().starts_with("unsaved"));
    assert!(project.index.wait_idle(Duration::from_secs(10)));
    assert_eq!(project.index.find_files("same.txt", 100).len(), 1);
    let nested = roots[0].join("nested");
    std::fs::create_dir(&nested).unwrap();
    std::fs::write(nested.join("same.txt"), "needle").unwrap();
    host.trust.decide(&nested, true, false).unwrap();
    Workspace::attach(&nested, "Nested", vec![nested.clone()]).unwrap();
    ops::project::attach_workspace(&host, "main", &nested).unwrap();
    assert!(project.content_roots().is_empty());
    let container = base.join("container");
    Workspace::save(&container, "Container", vec![], true).unwrap();
    host.trust.decide(&container, true, false).unwrap();
    assert!(ops::project::attach_workspace(&host, "main", &container).is_err());
    host.close_project("main");
    let reopened = host.open_project("main", &roots[0]).unwrap();
    assert_eq!(ops::project::info(&reopened).name, "primary");
    assert_eq!(ops::project::info(&reopened).display_name, "primary, nested");
    host.set_project_trust(&nested, false, false).await.unwrap();
    assert!(!reopened.is_trusted());
    host.close_project("main");
}

/// Issue #7433: a member whose folder is gone (its checkout moved up a level) can be removed,
/// and the folder it moved to can be attached, under the same name, before or after that.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_member_whose_folder_is_gone_can_be_removed_and_its_new_folder_attached() {
    let temp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(temp.path()).unwrap();
    let primary = base.join("primary");
    let moved_to = base.join("sapp");
    let gone = moved_to.join("sapp");
    std::fs::create_dir_all(&primary).unwrap();
    std::fs::create_dir_all(&gone).unwrap();
    std::fs::write(gone.join("pom.xml"), "<project/>").unwrap();
    let host = Host::new(common::host_config(&base));
    for root in [&primary, &gone, &moved_to] {
        host.trust.decide(root, true, false).unwrap();
    }
    let project = host.open_project("main", &primary).unwrap();
    ops::project::attach_workspace(&host, "main", &gone).unwrap();
    // The checkout moves up a level: `sapp/sapp` is gone, its files are in `sapp`.
    std::fs::rename(gone.join("pom.xml"), moved_to.join("pom.xml")).unwrap();
    std::fs::remove_dir(&gone).unwrap();

    // The folder it moved to, named the same, is attached while the old entry is still there.
    ops::project::attach_workspace(&host, "main", &moved_to).unwrap();
    let members = Workspace::load(&primary).unwrap().unwrap().projects;
    assert_eq!(members, [primary.clone(), gone.clone(), moved_to.clone()]);
    assert!(ops::project::info(&project).workspace.is_some());

    // Remove from Workspace of the gone member.
    ops::project::save_workspace(&host, "main", "primary", vec![primary.clone(), moved_to.clone()]).unwrap();
    assert_eq!(Workspace::load(&primary).unwrap().unwrap().projects, [primary.clone(), moved_to.clone()]);

    // Removed first, then attached again.
    ops::project::save_workspace(&host, "main", "primary", vec![primary.clone()]).unwrap();
    ops::project::attach_workspace(&host, "main", &moved_to).unwrap();
    assert_eq!(Workspace::load(&primary).unwrap().unwrap().projects, [primary, moved_to]);
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_initial_import_leaves_maven_members_whose_last_sync_still_holds() {
    use ide_workspace::{SettingsStore, settings::SettingsScope};
    use std::{collections::BTreeSet, fs, os::unix::fs::PermissionsExt};

    let temp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(temp.path()).unwrap();
    let config_dir = base.join("config");
    let calls = base.join("calls");
    let pom = |artifact: &str| {
        format!("<project><groupId>g</groupId><artifactId>{artifact}</artifactId><version>1</version></project>")
    };
    let members: Vec<_> = ["first", "second", "third"].into_iter().map(|name| base.join(name)).collect();
    for member in &members {
        let name = member.file_name().unwrap().to_str().unwrap();
        fs::create_dir_all(member).unwrap();
        fs::write(member.join("pom.xml"), pom(name)).unwrap();
        // The first member's Maven edits the second's POM when asked to, as a build running meanwhile would.
        let edit = format!(
            "[ -f '{0}' ] && rm '{0}' && printf '%s' '{1}' > '{2}'",
            base.join("edit").display(),
            pom("edited"),
            members[1].join("pom.xml").display()
        );
        let script = format!(
            "#!/bin/sh\n# Apache Maven Wrapper startup batch script (a stand-in)\necho {name} >> '{}'\n{}\n{}\n[ -f '{}' ] && exit 1\nexit 0\n",
            calls.display(),
            // The effective POM and the tree of the project the POM names, as Maven prints them.
            "a=$(sed -n 's:.*<artifactId>\\([^<]*\\)</artifactId>.*:\\1:p' pom.xml | head -n1)\n\
             for x in \"$@\"; do case \"$x\" in -Doutput=*) printf '<project><groupId>g</groupId><artifactId>%s</artifactId></project>' \"$a\" > \"${x#-Doutput=}\";; esac; done\n\
             printf '[INFO] --- dependency:3.8.1:tree (default-cli) @ %s ---\\n[INFO] g:%s:jar:1\\n' \"$a\" \"$a\"",
            match name {
                // Holds until cancelled when asked to, as a long Maven run would.
                "first" => format!(
                    "{edit}\n[ -f '{0}' ] && rm '{0}' && touch '{1}' && sleep 30",
                    base.join("hang").display(),
                    base.join("started").display(),
                ),
                // Stands for another window that just wrote a failed (or a later) sync of every other member.
                "third" => format!(
                    "[ -f '{0}' ] && rm '{0}' && while IFS= read -r d; do perl -pi -e 's/\"error\":null/\"error\":\"failed elsewhere\"/' \"$d/maven.json\"; printf '[\"extra\"]' > \"$d/maven-profiles.json\"; printf false > \"$d/maven-offline.json\"; done < '{1}'\n\
                     [ -f '{2}' ] && rm '{2}' && while IFS= read -r d; do perl -pi -e 's/\"at_ms\":[0-9.e+]+/\"at_ms\":9999999999999.0/' \"$d/maven.json\"; printf '[\"extra\"]' > \"$d/maven-profiles.json\"; printf false > \"$d/maven-offline.json\"; done < '{1}'",
                    base.join("corrupt").display(),
                    base.join("others").display(),
                    base.join("later").display(),
                ),
                _ => String::new(),
            },
            base.join(format!("fail-{name}")).display(),
        );
        let wrapper = member.join("mvnw");
        fs::write(&wrapper, script).unwrap();
        fs::set_permissions(wrapper, fs::Permissions::from_mode(0o755)).unwrap();
    }
    // Offline, the sync reads the effective POM only with a help plugin in the local repository.
    let repo = base.join("repo");
    let help = repo.join("org/apache/maven/plugins/maven-help-plugin/3.5.1");
    fs::create_dir_all(&help).unwrap();
    fs::write(help.join("maven-help-plugin-3.5.1.jar"), "").unwrap();
    let global = SettingsStore::load(&config_dir, None);
    global.set(SettingsScope::Global, "languages.java.maven.localRepository", serde_json::json!(repo)).unwrap();
    for server in ["jdtls", "java-analyzer", "kmp-lsp"] {
        global
            .set(SettingsScope::Global, &format!("languageServers.{server}.enabled"), serde_json::json!(false))
            .unwrap();
    }
    let root = base.join("workspace");
    Workspace::save(&root, "Import", members.clone(), true).unwrap();
    let host = Host::new(common::host_config(&base));
    host.trust.decide(&root, true, false).unwrap();
    for member in &members {
        host.trust.decide(member, true, false).unwrap();
    }
    host.open_project("main", &root).unwrap();
    let ipc = |i: usize| ide_core::ipc_path::to_ipc(&members[i]);
    let sync = |dir: Option<String>, profiles: &[&str], offline: bool, skip_current: bool| {
        let profiles = profiles.iter().map(|p| p.to_string()).collect();
        let channel = ops::Channel::new(|_: ide_build::SyncProgress| {});
        ops::build::build_sync(
            &host,
            "main",
            ide_build::BuildTool::Maven,
            RequestId::next(),
            offline,
            profiles,
            dir,
            channel,
            false,
            skip_current,
        )
    };
    // The members whose Maven ran since the last call.
    let launched = || {
        let ran: BTreeSet<String> = fs::read_to_string(&calls).unwrap_or_default().lines().map(str::to_owned).collect();
        let _ = fs::remove_file(&calls);
        ran.into_iter().collect::<Vec<_>>()
    };
    sync(None, &[], true, false).await.unwrap();
    assert_eq!(launched(), ["first", "second", "third"]);
    // A new window's import of each member, and of all at once.
    for i in 0..3 {
        sync(Some(ipc(i)), &[], true, true).await.unwrap();
    }
    sync(None, &[], true, true).await.unwrap();
    assert!(launched().is_empty());
    // Reload All runs every member.
    sync(None, &[], true, false).await.unwrap();
    assert_eq!(launched().len(), 3);

    // A build file changed since the sync, also while the same import ran an earlier member.
    fs::write(members[0].join("pom.xml"), pom("changed")).unwrap();
    fs::write(base.join("edit"), "").unwrap();
    sync(None, &[], true, true).await.unwrap();
    assert_eq!(launched(), ["first", "second"]);
    sync(None, &[], true, true).await.unwrap();
    assert!(launched().is_empty());

    // Other profiles or offline mode than the last sync's.
    sync(Some(ipc(0)), &["extra"], true, true).await.unwrap();
    assert_eq!(launched(), ["first"]);
    sync(Some(ipc(0)), &["extra"], true, true).await.unwrap();
    assert!(launched().is_empty());
    sync(Some(ipc(0)), &[], true, true).await.unwrap();
    assert_eq!(launched(), ["first"]);
    sync(Some(ipc(2)), &[], false, true).await.unwrap();
    assert_eq!(launched(), ["third"]);
    // A request for all members runs only those it would run differently.
    sync(None, &[], true, true).await.unwrap();
    assert_eq!(launched(), ["third"]);

    // The user settings file Maven reads: another file, or the same one edited.
    let settings = base.join("settings.xml");
    fs::write(&settings, "<settings/>").unwrap();
    SettingsStore::load(&config_dir, Some(&members[2]))
        .set(SettingsScope::Project, "languages.java.maven.userSettings", serde_json::json!(settings))
        .unwrap();
    sync(Some(ipc(2)), &[], true, true).await.unwrap();
    assert_eq!(launched(), ["third"]);
    sync(Some(ipc(2)), &[], true, true).await.unwrap();
    assert!(launched().is_empty());
    fs::write(&settings, "<settings><offline>true</offline></settings>").unwrap();
    sync(Some(ipc(2)), &[], true, true).await.unwrap();
    assert_eq!(launched(), ["third"]);

    // The wrapper's distribution.
    let wrapper = members[0].join(".mvn/wrapper");
    fs::create_dir_all(&wrapper).unwrap();
    fs::write(wrapper.join("maven-wrapper.properties"), "distributionUrl=3.8.8").unwrap();
    sync(Some(ipc(0)), &[], true, true).await.unwrap();
    assert_eq!(launched(), ["first"]);
    fs::write(wrapper.join("maven-wrapper.properties"), "distributionUrl=3.9.9").unwrap();
    sync(Some(ipc(0)), &[], true, true).await.unwrap();
    assert_eq!(launched(), ["first"]);
    sync(Some(ipc(0)), &[], true, true).await.unwrap();
    assert!(launched().is_empty());
    // `.mvn/maven.config` arguments that can name files Maven reads or ask for updates: never reused.
    fs::write(members[0].join("ci.xml"), "<settings/>").unwrap();
    for config in [
        "-s=ci.xml\n",
        "-U\n",
        "-Pdev\n-s\nci.xml\n",
        "-Ddummy=true -s ci.xml\n",
        "-Ddummy=true\r-s\rci.xml\r",
        "# comment\r-s\rci.xml\r",
    ] {
        fs::write(members[0].join(".mvn/maven.config"), config).unwrap();
        sync(Some(ipc(0)), &[], true, true).await.unwrap();
        sync(Some(ipc(0)), &[], true, true).await.unwrap();
        assert_eq!(fs::read_to_string(&calls).unwrap().lines().count(), 2, "{config}");
        launched();
    }
    fs::write(members[0].join(".mvn/maven.config"), "-Pdev\n-D\nskipTests\n-T4\n").unwrap();
    sync(Some(ipc(0)), &[], true, true).await.unwrap();
    assert_eq!(launched(), ["first"]);
    sync(Some(ipc(0)), &[], true, true).await.unwrap();
    assert!(launched().is_empty());
    // Nothing else in `.mvn` counts.
    fs::write(wrapper.join("maven-wrapper.jar"), "jar").unwrap();
    sync(Some(ipc(0)), &[], true, true).await.unwrap();
    assert!(launched().is_empty());

    // Updating snapshots online checks the repositories on every sync.
    SettingsStore::load(&config_dir, Some(&members[1]))
        .set(SettingsScope::Project, "languages.java.maven.updateSnapshots", serde_json::json!(true))
        .unwrap();
    let runs = || {
        let count = fs::read_to_string(&calls).unwrap_or_default().lines().count();
        let _ = fs::remove_file(&calls);
        count
    };
    sync(Some(ipc(1)), &[], false, true).await.unwrap();
    sync(Some(ipc(1)), &[], false, true).await.unwrap();
    assert_eq!(runs(), 2);
    // Offline there is nothing to update.
    sync(Some(ipc(1)), &[], true, true).await.unwrap();
    sync(Some(ipc(1)), &[], true, true).await.unwrap();
    assert_eq!(runs(), 1);

    // Another window syncs members this request left out, after they were checked, with other
    // choices: those run in full, with this request's choices saved again.
    let key = |root: &std::path::Path| {
        let hash = root
            .to_string_lossy()
            .bytes()
            .fold(0xcbf29ce484222325u64, |h, b| (h ^ u64::from(b)).wrapping_mul(0x100000001b3));
        format!("{hash:016x}")
    };
    let window_cache = host.project("main").unwrap().build_cache_dir();
    let others: Vec<_> = members[..2].iter().map(|m| window_cache.join(key(m))).collect();
    assert!(others.iter().all(|d| d.join("maven.json").exists()));
    fs::write(
        base.join("others"),
        others.iter().map(|d| d.display().to_string()).map(|d| d + "\n").collect::<String>(),
    )
    .unwrap();
    let corrupt = base.join("corrupt");
    fs::write(&corrupt, "").unwrap();
    fs::write(members[2].join("pom.xml"), pom("third-changed")).unwrap();
    sync(None, &[], true, true).await.unwrap();
    assert!(!corrupt.exists());
    assert_eq!(launched(), ["first", "second", "third"]);
    for dir in &others {
        assert!(ide_build::maven_profiles(dir).is_empty());
        assert!(ide_build::maven_offline(dir));
    }
    sync(None, &[], true, true).await.unwrap();
    assert!(launched().is_empty());
    // Cancelled while it runs that member again: the other window's sync stays with its choices.
    fs::write(&corrupt, "").unwrap();
    fs::write(base.join("hang"), "").unwrap();
    fs::write(members[2].join("pom.xml"), pom("third-again")).unwrap();
    let id = RequestId::next();
    let started = base.join("started");
    let cancelled = async {
        while !started.exists() {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        ops::project::cancel_request(&host, id);
    };
    let run = ops::build::build_sync(
        &host,
        "main",
        ide_build::BuildTool::Maven,
        id,
        true,
        vec![],
        None,
        ops::Channel::new(|_: ide_build::SyncProgress| {}),
        false,
        true,
    );
    let (result, ()) = tokio::join!(run, cancelled);
    assert!(result.is_err());
    assert_eq!(ide_build::maven_profiles(&others[0]), ["extra"]);
    assert!(!ide_build::maven_offline(&others[0]));
    launched();
    sync(None, &[], true, true).await.unwrap();
    launched();
    // Another window's sync of those members that succeeds meanwhile stays, as it would after
    // a run of every member.
    sync(None, &[], true, true).await.unwrap();
    assert!(launched().is_empty());
    fs::write(base.join("later"), "").unwrap();
    fs::write(members[2].join("pom.xml"), pom("third-later")).unwrap();
    sync(None, &[], true, true).await.unwrap();
    assert_eq!(launched(), ["third"]);
    for dir in &others {
        assert_eq!(ide_build::maven_profiles(dir), ["extra"]);
        assert!(!ide_build::maven_offline(dir));
    }

    // A failed sync, and a cache written before its inputs were recorded.
    fs::write(base.join("fail-second"), "").unwrap();
    let failed = sync(Some(ipc(1)), &[], true, false).await.unwrap();
    assert!(failed.unwrap().maven.unwrap().sync_error.is_some());
    fs::remove_file(base.join("fail-second")).unwrap();
    launched();
    sync(Some(ipc(1)), &[], true, true).await.unwrap();
    assert_eq!(launched(), ["second"]);
    let mut stripped = 0;
    let mut dirs = vec![base.clone()];
    while let Some(dir) = dirs.pop() {
        for path in fs::read_dir(dir).unwrap().flatten().map(|e| e.path()) {
            if path.is_dir() {
                dirs.push(path);
            } else if path.file_name().is_some_and(|name| name == "maven.json") {
                let mut json: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
                stripped += usize::from(json.as_object_mut().unwrap().remove("inputs").is_some());
                fs::write(&path, serde_json::to_vec(&json).unwrap()).unwrap();
            }
        }
    }
    assert_eq!(stripped, 3);
    sync(Some(ipc(1)), &[], true, true).await.unwrap();
    assert_eq!(launched(), ["second"]);
}
