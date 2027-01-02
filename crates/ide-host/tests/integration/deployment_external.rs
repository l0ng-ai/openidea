//! Automatic upload set to Always: files other programs change below an open project reach the
//! default deployment server through the project's watcher.

use crate::common;

use ide_host::Host;
use ide_workspace::settings::SettingsScope;
use std::{path::Path, time::Duration};

async fn wait_for(file: &Path, text: &str) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    while std::fs::read_to_string(file).ok().as_deref() != Some(text) {
        assert!(tokio::time::Instant::now() < deadline, "{} never became {text:?}", file.display());
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn files_changed_outside_the_ide_are_uploaded() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let (root, server, prepared) = (base.join("project"), base.join("server"), base.join("prepared"));
    for dir in [&root, &server, &prepared.join("deep/node_modules")] {
        std::fs::create_dir_all(dir).unwrap();
    }
    std::fs::write(root.join("a.txt"), "v1").unwrap();
    std::fs::write(root.join(".gitignore"), "*.log\n").unwrap();
    std::fs::write(prepared.join("deep/b.txt"), "moved").unwrap();
    std::fs::write(prepared.join("deep/c.log"), "ignored").unwrap();
    std::fs::write(prepared.join("deep/node_modules/d.js"), "excluded").unwrap();

    let host = Host::new(common::host_config(&base)).shared();
    host.trust.decide(&root, true, false).unwrap();
    let project = host.open_project("main", &root).unwrap();
    for (key, value) in [
        (
            "deployment.servers",
            serde_json::json!([{ "id": "s", "name": "s", "kind": "local", "rootPath": server, "mappings": [{}] }]),
        ),
        ("deployment.defaultServer", serde_json::json!("s")),
        ("deployment.autoUpload", serde_json::json!("always")),
    ] {
        project.settings.set(SettingsScope::Project, key, value).unwrap();
    }

    std::fs::write(root.join("a.txt"), "changed by a tool").unwrap();
    wait_for(&server.join("a.txt"), "changed by a tool").await;

    // A folder moved in brings its files, without the ignored and excluded ones.
    std::fs::rename(&prepared, root.join("moved")).unwrap();
    wait_for(&server.join("moved/deep/b.txt"), "moved").await;
    for dir in ["node_modules", "logs.log"] {
        let dir = root.join(dir);
        std::fs::create_dir(&dir).unwrap();
        std::fs::write(dir.join("e.txt"), "generated").unwrap();
    }
    // Uploaded after that folder, so its files would be there by now.
    std::fs::write(root.join("last.txt"), "last").unwrap();
    wait_for(&server.join("last.txt"), "last").await;
    assert!(!server.join("moved/deep/c.log").exists());
    assert!(!server.join("moved/deep/node_modules").exists());
    assert!(!server.join("node_modules").exists());
    assert!(!server.join("logs.log").exists());
}

/// Git Log › Deployment: the commit's content goes out, whatever the working tree has now.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn files_of_a_commit_are_uploaded_as_they_were_in_it() {
    use ide_host::ops::deploy::{RevisionFile, deploy_upload_revisions};
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let (root, server) = (base.join("project"), base.join("server"));
    std::fs::create_dir_all(root.join("src")).unwrap();
    std::fs::create_dir_all(root.join("private")).unwrap();
    std::fs::create_dir(&server).unwrap();
    let git = |args: &[&str]| {
        let out = std::process::Command::new("git").current_dir(&root).args(args).output().unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8(out.stdout).unwrap().trim().to_owned()
    };
    git(&["init", "-b", "main"]);
    for (key, value) in [
        ("user.name", "Test"),
        ("user.email", "test@example.com"),
        ("commit.gpgsign", "false"),
        ("core.autocrlf", "false"),
    ] {
        git(&["config", key, value]);
    }
    std::fs::write(root.join("src/a.bin"), [0, 159, 146, 150]).unwrap();
    std::fs::write(root.join("src/removed later.txt"), "v1\n").unwrap();
    std::fs::write(root.join("private/key"), "secret").unwrap();
    git(&["add", "."]);
    git(&["commit", "-m", "first"]);
    let first = git(&["rev-parse", "HEAD"]);
    std::fs::write(root.join("src/a.bin"), "working tree").unwrap();
    std::fs::remove_file(root.join("src/removed later.txt")).unwrap();

    let host = Host::new(common::host_config(&base)).shared();
    host.trust.decide(&root, true, false).unwrap();
    let project = host.open_project("main", &root).unwrap();
    for _ in 0..500 {
        if !project.repos().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let servers = serde_json::json!([{
        "id": "s", "name": "s", "kind": "local", "rootPath": server,
        "mappings": [{ "deployment": "app" }], "excludedPaths": ["app/private"],
    }]);
    project.settings.set(SettingsScope::Project, "deployment.servers", servers).unwrap();

    let file = |path: &str, revision: Option<&str>| RevisionFile {
        path: root.join(path).into(),
        revision: revision.map(str::to_owned),
    };
    let files = vec![
        file("src/a.bin", Some(&first)),
        file("src/removed later.txt", Some(&first)),
        file("private/key", Some(&first)),
        file("src/gone.txt", None),
        file("src/never.txt", Some(&first)),
    ];
    let report = deploy_upload_revisions("main", &host, files, Some("s".into()), ide_core::RequestId(1)).await.unwrap();
    assert_eq!((report.files, report.skipped), (2, 3), "{report:?}");
    assert!(report.errors.is_empty(), "{report:?}");
    assert_eq!(std::fs::read(server.join("app/src/a.bin")).unwrap(), [0, 159, 146, 150]);
    assert_eq!(std::fs::read_to_string(server.join("app/src/removed later.txt")).unwrap(), "v1\n");
    assert!(!server.join("app/private").exists());
    assert_eq!(std::fs::read_to_string(root.join("src/a.bin")).unwrap(), "working tree");
}

#[test]
fn automatic_upload_targets_survive_server_scope_changes() {
    use ide_workspace::settings::SettingsStore;
    let config = tempfile::tempdir().unwrap();
    let first = tempfile::tempdir().unwrap();
    let second = tempfile::tempdir().unwrap();
    let local = first.path().join(".openidea/settings.toml");
    std::fs::create_dir_all(local.parent().unwrap()).unwrap();
    let prod = r#"{ id="prod", name="Production", rootPath="/live" }"#;
    let copy = r#"{ id="prod", name="Production", rootPath="/test" }"#;
    let prev = r#"{ id="prev", name="Preview", rootPath="/preview" }"#;
    let dev = r#"{ id="dev", name="Dev", rootPath="/dev" }"#;
    let both = format!("{prod},{prev}");
    let targets = |project: Option<&Path>| {
        let settings = SettingsStore::load(config.path(), project).effective();
        assert_eq!(settings.deployment.auto_upload, ide_core::remote_settings::AutoUpload::Always);
        ide_remote::default_targets(&settings)
            .iter()
            .map(|id| ide_remote::service::server(&settings, Some(id)).unwrap().root_path)
            .collect::<Vec<_>>()
    };
    for (case, global, project, default, scope, expected) in [
        ("globals only", both.as_str(), None, None, None, vec!["/live"]),
        ("project only", "", Some(dev), Some("dev"), None, vec!["/dev"]),
        ("project hides inherited default", &both, Some(dev), None, None, vec![]),
        ("legacy empty list", &both, Some(""), None, None, vec![]),
        ("legacy group", &both, Some(copy), Some("pair"), None, vec!["/test"]),
        ("legacy stale default", &both, Some(dev), Some("prod"), None, vec![]),
        ("legacy copied id", &both, Some(copy), Some("prod"), None, vec!["/test"]),
        ("Git removed the copy", &both, Some(""), Some("prod"), None, vec![]),
        ("hand edited", &both, Some(dev), Some("missing"), None, vec![]),
        ("no default", &both, Some(dev), Some(""), None, vec![]),
        ("first project server", &both, Some(dev), Some("prod"), Some("global"), vec!["/live"]),
        ("move Preview in", prod, Some(prev), Some("prod"), Some("global"), vec!["/live"]),
        ("move Production in", prev, Some(prod), Some("prod"), Some("project"), vec!["/live"]),
        ("last server out", &both, None, Some("prod"), Some("global"), vec!["/live"]),
        ("global group", &both, Some(dev), Some("pair"), Some("global"), vec!["/live", "/preview"]),
        ("global group loses Preview", prod, Some(prev), Some("pair"), Some("global"), vec!["/live"]),
        ("Git removed the list", &both, None, Some("prod"), Some("project"), vec![]),
        ("global shadowed", &both, Some(copy), Some("prod"), Some("global"), vec![]),
    ] {
        let user = format!(
            r#"[deployment]
autoUpload = "always"
servers = [{global}]
groups = [{{ id="pair", servers=["prod","prev"] }}]
defaultServer = "prod"
"#
        );
        std::fs::write(config.path().join("settings.toml"), user).unwrap();
        let mut file = "[deployment]\n".to_string();
        if let Some(rows) = project {
            file.push_str(&format!("servers = [{rows}]\n"));
        }
        if let Some(id) = default {
            file.push_str(&format!("defaultServer = {id:?}\n"));
        }
        if let Some(scope) = scope {
            file.push_str(&format!("defaultScope = {scope:?}\n"));
        }
        std::fs::write(&local, &file).unwrap();
        assert_eq!(targets(Some(first.path())), expected, "{case}");
        let other = if global.contains(prod) { vec!["/live"] } else { vec![] };
        assert_eq!(targets(Some(second.path())), other, "{case}");
        assert_eq!(targets(None), other, "{case}");
        assert_eq!(std::fs::read_to_string(&local).unwrap(), file);
    }
}
