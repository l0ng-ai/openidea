//! The project's `.openidea/settings.toml`, changed on disk outside the Settings UI (by hand,
//! `git pull`, a tool), applies without a reopen.
use crate::common;

use ide_core::settings::ProjectStructureSettings;
use ide_core::{IdeEvent, SharedSink};
use ide_host::{Host, HostConfig, ops};
use ide_workspace::settings::SettingsScope;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// Waits up to 10 s for `done`.
async fn until(done: impl Fn() -> bool) -> bool {
    for _ in 0..100 {
        if done() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    done()
}

fn write(file: &Path, text: &str) {
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(file, text).unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_external_edit_of_the_project_settings_file_applies_without_a_reopen() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("project");
    for file in ["src/main.txt", "gen/gen.txt"] {
        write(&root.join(file), "needle\n");
    }
    // The settings keys the project's windows are told about.
    let told: Arc<Mutex<Vec<String>>> = Arc::default();
    let into = told.clone();
    let sink: SharedSink = Arc::new(move |event: IdeEvent| match event {
        IdeEvent::SettingsChanged { key } => into.lock().unwrap().push(key),
        IdeEvent::ProjectRootsChanged { .. } => into.lock().unwrap().push("roots".into()),
        _ => {}
    });
    let host = Host::new(HostConfig {
        local_data_dir: base.join("local"),
        sink_for: Box::new(move |_| sink.clone()),
        ..common::host_config(&base)
    })
    .shared();
    host.trust.decide(&root, true, false).unwrap();
    let project = host.open_project("main", &root).unwrap();
    assert!(project.index.wait_idle(Duration::from_secs(20)));
    assert_eq!(project.index.files_named("gen.txt").len(), 1);
    let file = root.join(".openidea/settings.toml");
    let tab_size = || project.settings.effective().editor.tab_size;

    write(&file, "[editor]\ntabSize = 7\n\n[projectStructure]\nexcluded = [\"gen\"]\n");
    assert!(until(|| tab_size() == 7).await, "the edit was not applied");
    assert!(until(|| told.lock().unwrap().contains(&"roots".to_owned())).await);
    let mut keys = told.lock().unwrap().clone();
    keys.sort();
    assert_eq!(keys, ["editor", "projectStructure", "roots"]);
    // The excluded folder leaves the index.
    assert!(
        until(|| project.index.wait_idle(Duration::from_secs(1)) && project.index.files_named("gen.txt").is_empty())
            .await
    );

    // Not valid: the settings in effect stay, and nobody is told.
    told.lock().unwrap().clear();
    write(&file, "[editor\ntabSize = 3\n");
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert_eq!(tab_size(), 7);
    assert!(told.lock().unwrap().is_empty());
    // Fixed: only what changed since the last good file applies.
    write(&file, "[editor]\ntabSize = 3\n\n[projectStructure]\nexcluded = [\"gen\"]\n");
    assert!(until(|| tab_size() == 3).await, "the fixed file was not applied");
    // The windows are told after the settings take effect.
    assert!(until(|| !told.lock().unwrap().is_empty()).await);
    assert_eq!(*told.lock().unwrap(), ["editor"]);

    // The Settings UI's own write is applied once, not again when the watcher sees it.
    told.lock().unwrap().clear();
    ops::project::settings_set(&host, "main", SettingsScope::Project, "editor.tabSize".into(), "5".into())
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert_eq!(tab_size(), 5);
    assert_eq!(*told.lock().unwrap(), ["editor.tabSize"]);

    // A plugin's Project Structure stays merged under the reloaded file's own.
    let bazel = ProjectStructureSettings { excluded: vec!["src".into()], ..Default::default() };
    assert!(project.settings.set_contribution("bazel", bazel));
    told.lock().unwrap().clear();
    write(&file, "[editor]\ntabSize = 4\n");
    assert!(until(|| tab_size() == 4).await, "the edit was not applied");
    assert_eq!(project.settings.effective().project_structure.excluded, ["src"]);
    assert!(project.settings.own().project_structure.excluded.is_empty());
    assert!(until(|| told.lock().unwrap().contains(&"roots".to_owned())).await);
    // The folder the file no longer excludes is indexed again; the contributed one is not.
    assert!(
        until(|| project.index.wait_idle(Duration::from_secs(1))
            && project.index.files_named("gen.txt").len() == 1
            && project.index.files_named("main.txt").is_empty())
        .await
    );
    host.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn warns_when_a_project_file_edit_reveals_or_hides_an_upload_target() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("project");
    let file = root.join(".openidea/settings.toml");
    write(
        &base.join("config/settings.toml"),
        r#"[deployment]
autoUpload = "always"
servers = [{ id = "prod", name = "Production" }]
"#,
    );
    let hidden = r#"[deployment]
defaultServer = "prod"
defaultScope = "global"
servers = [{ id = "dev", name = "Production" }]
"#;
    write(&file, hidden);
    let (notify, mut events) = tokio::sync::mpsc::unbounded_channel();
    let sink: SharedSink = Arc::new(move |event: IdeEvent| {
        if let IdeEvent::Notify { title, .. } = event
            && title == "Automatic upload targets changed"
        {
            let _ = notify.send(());
        }
    });
    let host =
        Host::new(HostConfig { sink_for: Box::new(move |_| sink.clone()), ..common::host_config(&base) }).shared();
    host.trust.decide(&root, true, false).unwrap();
    let project = host.open_project("main", &root).unwrap();
    assert!(project.index.wait_idle(Duration::from_secs(20)));
    for (text, expected) in [(hidden.replace("Production", "QA"), "prod"), (hidden.to_owned(), "")] {
        write(&file, &text);
        tokio::time::timeout(Duration::from_secs(10), events.recv()).await.unwrap().unwrap();
        assert_eq!(project.settings.effective().deployment.default_server, expected);
    }
    // Apply may run before the watcher, and a hand edit to the global file has no watcher.
    let global = base.join("config/settings.toml");
    let renamed = std::fs::read_to_string(&global).unwrap().replace("Production", "Live");
    write(&global, &renamed);
    let layers = ops::project::settings_deployment_layers(&host, "main").await.unwrap();
    assert_eq!(layers[1].default_server, "prod");
    assert_eq!(ops::project::settings_get_global(&host).await.deployment, layers[0]);
    assert_eq!(ops::project::settings_get(&host, "main").await.deployment, layers[1]);
    events.try_recv().unwrap();
    write(&global, &renamed.replace("Live", "Site"));
    ops::project::settings_deployment_layers(&host, "main").await.unwrap();
    assert!(events.try_recv().is_err(), "a name alone does not change the destination");
    host.shutdown().await;
}
