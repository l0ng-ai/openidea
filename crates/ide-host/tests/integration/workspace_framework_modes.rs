//! A template of a workspace project gets its framework's mode, as its language server does.
use crate::common;

use ide_host::{Host, HostConfig};
use std::path::Path;

fn host(base: &Path) -> Host {
    Host::new(HostConfig { local_data_dir: base.join("local"), ..common::host_config(base) })
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn templates_of_an_attached_project_open_in_its_framework_mode() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let (api, web) = (base.join("api"), base.join("web"));
    for (file, text) in [
        (api.join("pom.xml"), "<project/>"),
        (api.join("src/main/resources/static/index.html"), "<p>{{ plain }}</p>"),
        (web.join("angular.json"), "{}"),
        (web.join("src/app/cart.html"), "@if (ready()) { <p>{{ total() }}</p> }"),
    ] {
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, text).unwrap();
    }
    ide_workspace::workspace::Workspace::attach(&api, "api", vec![api.clone(), web.clone()]).unwrap();
    let host = host(&base);
    host.trust.decide(&api, true, false).unwrap();
    host.open_project("main", &api).unwrap();
    let project = host.project("main").unwrap();

    let mode = |path: &Path| project.documents.open(path).unwrap().ui_mode;
    assert_eq!(mode(&web.join("src/app/cart.html")).as_deref(), Some("Angular Template"));
    // The opened project has no Angular marker: its pages stay plain HTML.
    assert_eq!(mode(&api.join("src/main/resources/static/index.html")), None);
}
