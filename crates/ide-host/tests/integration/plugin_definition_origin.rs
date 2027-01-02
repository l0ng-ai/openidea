//! API 1.28 `definition-origin-provider`: a plugin names the hover source range.
use ide_core::{Pos, Range};
use ide_host::plugins::{Consent, PluginHost};
use ide_plugin::{Limits, ProviderDocument};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

fn fixture_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/definition-origin")
}

fn host(dir: &Path) -> PluginHost {
    let limits = Limits { edit_soft: Duration::from_secs(5), edit_hard: Duration::from_secs(10), ..Limits::default() };
    PluginHost::new(dir.join("plugins"), Arc::new(|_: Option<&str>, _| {}), limits).unwrap()
}

fn doc(dir: &Path, text: &str) -> ProviderDocument {
    ProviderDocument { path: dir.join("page.wxml"), language: "xml".into(), version: 1, text: text.into() }
}

const PAGE: &str = r#"<view class="header-notification-icon" />"#;

#[test]
fn a_hyphenated_class_returns_the_whole_origin_range() {
    let tmp = tempfile::tempdir().unwrap();
    let host = host(tmp.path());
    host.install_from_dir(&fixture_dir(), &Consent::all()).unwrap();
    let document = doc(tmp.path(), PAGE);
    let start = PAGE.find("header-notification-icon").unwrap() as u32;
    for col in [start, start + 6, start + 7, start + 20, start + 23] {
        let (targets, origin) = host.provide_definition_with_origin(&document, Pos::new(0, col));
        assert_eq!(targets.len(), 1, "col {col}");
        assert_eq!(origin, Some(Range::new(Pos::new(0, start), Pos::new(0, start + 24))), "col {col}");
    }
}

#[test]
fn a_plugin_without_the_export_returns_no_origin() {
    let tmp = tempfile::tempdir().unwrap();
    let host = host(tmp.path());
    let symbols = Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/symbols");
    host.install_from_dir(&symbols, &Consent::all()).unwrap();
    let document = ProviderDocument {
        path: tmp.path().join("Main.java"),
        language: "java".into(),
        version: 1,
        text: "class OrderService {}".into(),
    };
    let (_, origin) = host.provide_definition_with_origin(&document, Pos::new(0, 8));
    assert_eq!(origin, None);
}
