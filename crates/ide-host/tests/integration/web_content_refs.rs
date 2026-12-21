//! `fs_resolve_reference` on a `/`-rooted path in a web project: the server serves it from the
//! web content folder, so a JSP include (`<jsp:include page="/jsp/a.jsp"/>`), a `page`/`url`
//! attribute or an `href` reaches the file under `WebRoot/` (#8975).

use crate::common;

use ide_core::IpcPath;
use ide_host::{Host, ops};
use ide_workspace::SettingsScope;
use serde_json::json;
use std::path::{Path, PathBuf};
use std::sync::Arc;

const WINDOW: &str = "main";

struct Opened {
    host: Arc<Host>,
    root: PathBuf,
    _tmp: tempfile::TempDir,
}

/// Opens a project whose web content folder holds files the root does not.
async fn open(web_root: &str, with_descriptor: bool) -> Opened {
    let tmp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(tmp.path()).unwrap().join("proj");
    let web = root.join(web_root);
    std::fs::create_dir_all(web.join("jsp")).unwrap();
    if with_descriptor {
        std::fs::create_dir_all(web.join("WEB-INF")).unwrap();
        std::fs::write(web.join("WEB-INF/web.xml"), "<web-app/>").unwrap();
    }
    std::fs::write(web.join("jsp/included.jsp"), "<%-- included --%>").unwrap();
    std::fs::write(web.join("index.html"), "<p>web</p>").unwrap();
    // The same name at the project root: the server answers `/` with the web content folder.
    std::fs::write(root.join("index.html"), "<p>root</p>").unwrap();

    let app = tmp.path().join("app");
    let host = Arc::new(Host::new(common::host_config(&app)));
    host.trust.decide(&root, true, false).unwrap();
    ops::project::open(&host, WINDOW, &root).await.unwrap();
    Opened { host, root, _tmp: tmp }
}

async fn resolve(p: &Opened, from: &Path, value: &str) -> Option<PathBuf> {
    ops::nav::fs_resolve_reference(&p.host, WINDOW, IpcPath::from(from.to_path_buf()), value.to_owned())
        .await
        .unwrap()
        .map(|p| p.0)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_root_relative_path_reaches_the_web_content_folder() {
    // Eclipse's deployment assembly, or a `WEB-INF/web.xml`, marks `WebRoot` as the web root.
    let p = open("WebRoot", true).await;
    let page = p.root.join("WebRoot/page.jsp");

    let included = resolve(&p, &page, "/jsp/included.jsp").await;
    assert_eq!(included, Some(p.root.join("WebRoot/jsp/included.jsp")), "`/jsp/…` from the web root");

    // `/` is what the server answers with, so the web content folder wins over the project root.
    assert_eq!(resolve(&p, &page, "/index.html").await, Some(p.root.join("WebRoot/index.html")));

    // A path relative to the file still resolves next to it.
    assert_eq!(resolve(&p, &page, "jsp/included.jsp").await, Some(p.root.join("WebRoot/jsp/included.jsp")));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_web_facet_names_the_web_content_folder() {
    // A configured Web facet: its folder, and its descriptor's folder when it names no root.
    let p = open("site", true).await;
    p.host
        .project(WINDOW)
        .unwrap()
        .settings
        .set(
            SettingsScope::Project,
            "projectStructure.facets",
            json!([
                { "kind": "web", "module": ".", "descriptor": "", "webRoot": "site" },
                { "kind": "web", "module": ".", "descriptor": "site/WEB-INF/web.xml", "webRoot": "" },
            ]),
        )
        .unwrap();
    let page = p.root.join("WebRoot/page.jsp");

    assert_eq!(resolve(&p, &page, "/jsp/included.jsp").await, Some(p.root.join("site/jsp/included.jsp")));
    assert_eq!(resolve(&p, &page, "/index.html").await, Some(p.root.join("site/index.html")));
}
