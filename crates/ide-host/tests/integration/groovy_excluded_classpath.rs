//! groovy-language-server's classpath leaves out the folders External Libraries leaves out, and a
//! running server gets the new classpath when an exclusion changes, without a restart.
use crate::common;

use ide_host::{Host, HostConfig, ops};
use ide_jsonrpc::{Handler, Peer};
use ide_workspace::settings::SettingsScope;
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::{path::Path, sync::Arc, time::Duration};

/// A groovy-language-server that records the classpaths it is configured with.
#[derive(Default)]
struct Groovy {
    classpaths: Mutex<Vec<Vec<String>>>,
}

impl Groovy {
    fn last(&self) -> Option<Vec<String>> {
        self.classpaths.lock().last().cloned()
    }
}

impl Handler for Groovy {
    fn on_notification(&self, method: &str, p: Value) {
        if method == "workspace/didChangeConfiguration"
            && let Some(paths) = p["settings"]["groovy"]["classpath"].as_array()
        {
            self.classpaths.lock().push(paths.iter().filter_map(|p| p.as_str().map(str::to_owned)).collect());
        }
    }
    fn on_request(&self, method: &str, _: Value) -> Result<Value, (i64, String)> {
        Ok(match method {
            "initialize" => json!({ "capabilities": { "textDocumentSync": 1 } }),
            _ => Value::Null,
        })
    }
}

async fn eventually(what: &str, mut f: impl FnMut() -> bool) {
    for _ in 0..500 {
        if f() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("timed out waiting for {what}");
}

/// A Gradle project at `dir` with the packages `keep` and, in `scratch/clone`, `dep`.
fn project(dir: &Path) {
    for sub in ["", "scratch/clone"] {
        let name = if sub.is_empty() { "keep" } else { "dep" };
        std::fs::create_dir_all(dir.join(sub).join("node_modules").join(name)).unwrap();
        std::fs::write(dir.join(sub).join("package.json"), format!(r#"{{"dependencies":{{"{name}":"1"}}}}"#)).unwrap();
    }
    std::fs::write(dir.join("build.gradle"), "").unwrap();
}

/// Opens the workspace `root` (trusting `trusted`) in window `main` with a groovy server for
/// `dir`'s `Foo.groovy`, once that server is ready.
async fn serve(base: &Path, root: &Path, trusted: &[&Path], dir: &Path) -> (Arc<Host>, Arc<Groovy>) {
    let host = Arc::new(Host::new(HostConfig { local_data_dir: base.join("local"), ..common::host_config(base) }));
    for path in trusted {
        host.set_project_trust(path, true, false).await.unwrap();
    }
    host.open_project("main", root).unwrap();
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let groovy = Arc::new(Groovy::default());
    let state = groovy.clone();
    tokio::spawn(async move {
        let mut peers = Vec::<Peer>::new();
        while let Ok((stream, _)) = listener.accept().await {
            let (r, w) = stream.into_split();
            peers.push(Peer::connect(r, w, state.clone()));
        }
    });
    let cfg: ide_language::LanguageServerConfig = toml::from_str(&format!(
        "name='groovy-language-server'\ncommand='no-process-required'\nconnect='127.0.0.1:{port}'\nroot-markers=['build.gradle']"
    ))
    .unwrap();
    let project = host.project("main").unwrap();
    project.lsp.set_servers_hook(Box::new(move |_, _| vec![cfg.clone()]));
    let path = dir.join("Foo.groovy");
    std::fs::write(&path, "class Foo {}\n").unwrap();
    let doc = ops::doc::doc_open(&host, "main", path.clone()).await.unwrap().id;
    project.lsp.did_open(doc, &path, &ide_core::LanguageId::plain_text(), 0, "class Foo {}\n");
    eventually("the server to be ready", || {
        project
            .lsp
            .servers()
            .iter()
            .any(|s| s.name == "groovy-language-server" && s.status == ide_core::event::ServerStatus::Ready)
    })
    .await;
    (host, groovy)
}

fn lists(classpath: &[String], package: &str) -> bool {
    classpath.iter().any(|p| p.replace('\\', "/").ends_with(&format!("node_modules/{package}")))
}

/// The classpath the server was last configured with lists `keep` and not `dep`.
async fn drops_dep(groovy: &Groovy) {
    eventually("a classpath without the excluded package", || {
        groovy.last().is_some_and(|c| lists(&c, "keep") && !lists(&c, "dep"))
    })
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_pattern_from_the_window_root_leaves_a_nested_projects_classpath() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let (app, module) = (base.join("app"), base.join("app/mod"));
    project(&module);
    ide_workspace::workspace::Workspace::attach(&app, "app", vec![app.clone(), module.clone()]).unwrap();
    let (host, groovy) = serve(&base, &app, &[&app, &module], &module).await;

    ops::project::set_settings(&host, "main", SettingsScope::Project, "files.exclude", r#"["mod/scratch"]"#).unwrap();
    drops_dep(&groovy).await;
    host.close_project("main");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_folder_excluded_from_the_window_leaves_a_nested_projects_classpath() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let (app, module) = (base.join("app"), base.join("app/mod"));
    project(&module);
    ide_workspace::workspace::Workspace::attach(&app, "app", vec![app.clone(), module.clone()]).unwrap();
    let (host, groovy) = serve(&base, &app, &[&app, &module], &module).await;

    ops::project::set_settings(
        &host,
        "main",
        SettingsScope::Project,
        "projectStructure.excluded",
        r#"["mod/scratch"]"#,
    )
    .unwrap();
    drops_dep(&groovy).await;
    host.close_project("main");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_folder_excluded_in_an_attached_project_leaves_its_classpath() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let (app, lib) = (base.join("app"), base.join("lib"));
    std::fs::create_dir_all(&app).unwrap();
    project(&lib);
    ide_workspace::workspace::Workspace::attach(&app, "app", vec![app.clone(), lib.clone()]).unwrap();
    let (host, groovy) = serve(&base, &app, &[&app, &lib], &lib).await;

    // Mark Directory as › Excluded in the attached project.
    ops::project::project_workspace_member_set(
        &host,
        "main",
        lib.clone(),
        "projectStructure.excluded".into(),
        r#"["scratch"]"#.into(),
    )
    .unwrap();
    drops_dep(&groovy).await;
    host.close_project("main");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_nested_project_in_an_excluded_folder_leaves_the_classpath_whole() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let (app, module) = (base.join("app"), base.join("app/modules/mod"));
    project(&module);
    ide_workspace::workspace::Workspace::attach(&app, "app", vec![app.clone(), module.clone()]).unwrap();
    let (host, groovy) = serve(&base, &app, &[&app, &module], &module).await;

    ops::project::set_settings(&host, "main", SettingsScope::Project, "projectStructure.excluded", r#"["modules"]"#)
        .unwrap();
    eventually("a classpath without the excluded project's packages", || {
        groovy.last().is_some_and(|c| !lists(&c, "keep") && !lists(&c, "dep"))
    })
    .await;
    host.close_project("main");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_project_in_a_folder_the_window_skips_keeps_its_own_classpath() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    // An agent worktree the window excludes and git ignores, attached as a project of its own.
    let (app, feature) = (base.join("app"), base.join("app/.worktrees/feature"));
    project(&feature);
    assert!(std::process::Command::new("git").args(["init", "-q"]).current_dir(&app).status().unwrap().success());
    std::fs::write(app.join(".git/info/exclude"), "/.worktrees/\n").unwrap();
    ide_workspace::workspace::Workspace::attach(&app, "app", vec![app.clone(), feature.clone()]).unwrap();
    let (host, groovy) = serve(&base, &app, &[&app, &feature], &feature).await;

    eventually("a classpath with the project's packages", || groovy.last().is_some_and(|c| lists(&c, "keep"))).await;
    host.close_project("main");
}
