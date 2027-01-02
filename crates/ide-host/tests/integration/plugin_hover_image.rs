//! API 1.28 `hover-image-provider`: a plugin names a picture of the project, and the host decides
//! whether the hover shows it. The text stays in every case.
use crate::common;

use ide_core::{Pos, RequestId};
use ide_host::plugins::{Consent, HostWorkspace, PluginHost, set_editor_providers};
use ide_host::{Host, HostConfig, ops};
use ide_lsp::types::Hover;
use ide_plugin::{Limits, ProviderDocument};
use ide_workspace::workspace::Workspace;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::Duration;

const PLUGIN: &str = "test.hover-image";

fn fixture(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures").join(name)
}

fn plugins(base: &Path, name: &str) -> Arc<PluginHost> {
    let limits = Limits { edit_soft: Duration::from_secs(5), edit_hard: Duration::from_secs(10), ..Limits::default() };
    let plugins = Arc::new(PluginHost::new(base.join("plugins"), Arc::new(|_: Option<&str>, _| {}), limits).unwrap());
    plugins.install_from_dir(&fixture(name), &Consent::all()).unwrap();
    plugins
}

struct Fixture {
    tmp: tempfile::TempDir,
    root: PathBuf,
    host: Arc<Host>,
    plugins: Arc<PluginHost>,
    pages: AtomicU32,
    _providers: common::EditorProvidersGuard,
}

impl Fixture {
    fn new() -> Self {
        let _providers = common::editor_providers_guard();
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap().join("project");
        std::fs::create_dir_all(root.join("assets")).unwrap();
        let config = HostConfig { local_data_dir: tmp.path().join("local"), ..common::host_config(tmp.path()) };
        let host = Arc::new(Host::new(config));
        host.open_project("main", &root).unwrap();
        let plugins = plugins(tmp.path(), "hover-image");
        plugins.set_workspace(Some(Arc::new(HostWorkspace(Arc::downgrade(&host)))));
        set_editor_providers(Some(&plugins));
        Self { tmp, root, host, plugins, pages: AtomicU32::new(0), _providers }
    }

    async fn trusted() -> Self {
        let f = Self::new();
        ops::project::project_trust_set(&f.host, f.root.clone(), true, false).await.unwrap();
        f
    }

    /// The hover over `<image src="{src}"/>` in a page of the project.
    async fn hover(&self, src: &str) -> Hover {
        let page = self.root.join(format!("page{}.xml", self.pages.fetch_add(1, Ordering::Relaxed)));
        std::fs::write(&page, format!("<image src=\"{src}\"/>")).unwrap();
        let doc = ops::doc::doc_open(&self.host, "main", page).await.unwrap().id;
        let hover = ops::lsp::lsp_hover(&self.host, "main", RequestId::next(), doc, Pos::new(0, 14)).await.unwrap();
        let hover = hover.expect("the text shows with or without the picture");
        assert_eq!(hover.contents.value, format!("Image `{src}`"));
        hover
    }

    /// The hover's picture, as the thumbnail reads it.
    async fn shown(&self, src: &str) -> (PathBuf, u32, u32) {
        let image = self.hover(src).await.image.unwrap_or_else(|| panic!("no picture for {src}"));
        let path: PathBuf = image.path.into();
        let url = ops::bytes::fs_read_image(&self.host, path.clone()).await.unwrap();
        assert!(url.starts_with("data:image/"), "{src}");
        (path, image.width, image.height)
    }

    async fn shows_text_only(&self, src: &str) {
        assert_eq!(self.hover(src).await.image, None, "{src}");
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        set_editor_providers(None);
    }
}

fn picture(path: &Path, width: u32, height: u32) {
    image::RgbImage::new(width, height).save(path).unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_picture_of_a_trusted_project_shows_with_its_size() {
    let f = Fixture::trusted().await;
    for name in ["logo.png", "photo.jpg", "anim.gif", "shot.webp"] {
        let file = f.root.join("assets").join(name);
        picture(&file, 30, 20);
        for src in [format!("assets/{name}"), format!("./assets/../assets/{name}"), ide_core::ipc_path::to_ipc(&file)] {
            assert_eq!(f.shown(&src).await, (file.clone(), 30, 20), "{src}");
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_picture_needs_the_grant_and_a_trusted_project() {
    let f = Fixture::new();
    picture(&f.root.join("assets/logo.png"), 30, 20);
    f.shows_text_only("assets/logo.png").await;

    ops::project::project_trust_set(&f.host, f.root.clone(), true, false).await.unwrap();
    assert!(f.hover("assets/logo.png").await.image.is_some());

    f.plugins.set_capability(PLUGIN, "project.read", false).unwrap();
    f.shows_text_only("assets/logo.png").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_picture_of_a_workspace_member_shows() {
    let f = Fixture::trusted().await;
    let member = f.root.with_file_name("member");
    std::fs::create_dir(&member).unwrap();
    let file = member.join("logo.png");
    picture(&file, 30, 20);
    let absolute = ide_core::ipc_path::to_ipc(&file);
    f.shows_text_only(&absolute).await;

    Workspace::attach(&f.root, "shop", vec![f.root.clone(), member]).unwrap();
    for src in [absolute.as_str(), "logo.png"] {
        assert_eq!(f.shown(src).await, (file.clone(), 30, 20), "{src}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_path_that_is_no_picture_of_the_project_leaves_the_text() {
    let f = Fixture::trusted().await;
    let outside = f.root.with_file_name("outside.png");
    picture(&outside, 30, 20);
    std::fs::create_dir(f.root.join("folder.png")).unwrap();
    std::fs::write(f.root.join("text.png"), "not an image").unwrap();
    std::fs::write(f.root.join("icon.svg"), r#"<svg xmlns="http://www.w3.org/2000/svg" width="3" height="2"/>"#)
        .unwrap();
    picture(&f.root.join("assets/logo.png"), 30, 20);
    for name in ["logo.txt", "logo.bmp"] {
        std::fs::copy(f.root.join("assets/logo.png"), f.root.join(name)).unwrap();
    }
    let mut refused = vec![
        "../outside.png".to_owned(),
        ide_core::ipc_path::to_ipc(&outside),
        "https://example.com/logo.png".into(),
        "file:///assets/logo.png".into(),
        "data:image/png;base64,iVBORw0KGgo=".into(),
        "assets/missing.png".into(),
        "folder.png".into(),
        "text.png".into(),
        "icon.svg".into(),
        "logo.txt".into(),
        "logo.bmp".into(),
    ];
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&outside, f.root.join("link.png")).unwrap();
        std::os::unix::fs::symlink(f.tmp.path(), f.root.join("linked")).unwrap();
        refused.extend(["link.png".to_owned(), "linked/outside.png".to_owned()]);
    }
    for src in refused {
        f.shows_text_only(&src).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_picture_over_the_limits_leaves_the_text() {
    let f = Fixture::trusted().await;
    let file = f.root.join("assets/large.png");
    picture(&file, 30, 20);
    let resize = |len: u64| std::fs::File::options().write(true).open(&file).unwrap().set_len(len).unwrap();
    resize(10 << 20);
    assert_eq!(f.shown("assets/large.png").await, (file.clone(), 30, 20));
    resize((10 << 20) + 1);
    f.shows_text_only("assets/large.png").await;

    // The size a GIF states is enough to refuse it: nothing is decoded.
    let wide = f.root.join("assets/wide.gif");
    picture(&wide, 30, 20);
    let mut gif = std::fs::read(&wide).unwrap();
    let mut state = |width: u16, height: u16| {
        gif[6..8].copy_from_slice(&width.to_le_bytes());
        gif[8..10].copy_from_slice(&height.to_le_bytes());
        std::fs::write(&wide, &gif).unwrap();
    };
    state(8192, 4096);
    assert!(f.hover("assets/wide.gif").await.image.is_some());
    state(8192, 4097);
    f.shows_text_only("assets/wide.gif").await;
}

#[test]
fn a_plugin_with_only_the_text_export_names_no_picture() {
    let tmp = tempfile::tempdir().unwrap();
    let plugins = plugins(tmp.path(), "hover");
    let doc = ProviderDocument {
        path: tmp.path().join("Order.php"),
        language: "php".into(),
        version: 1,
        text: "<?php\nfunction user() {}\nuser();\n".into(),
    };
    let hovers = plugins.provide_hover(&doc, Pos::new(2, 1));
    assert_eq!(hovers.len(), 1);
    assert_eq!((hovers[0].markdown.as_str(), hovers[0].image.as_deref()), ("**user** · declared on line 2", None));
}
