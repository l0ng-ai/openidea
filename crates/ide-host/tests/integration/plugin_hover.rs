use ide_core::Pos;
use ide_host::plugins::{Consent, PluginHost};
use ide_plugin::{Limits, ProviderDocument};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

fn fixture_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/hover")
}

fn host(dir: &Path) -> PluginHost {
    let limits = Limits { edit_soft: Duration::from_secs(5), edit_hard: Duration::from_secs(10), ..Limits::default() };
    PluginHost::new(dir.join("plugins"), Arc::new(|_: Option<&str>, _| {}), limits).unwrap()
}

fn doc(dir: &Path, language: &str, text: &str) -> ProviderDocument {
    ProviderDocument { path: dir.join("Order.php"), language: language.into(), version: 1, text: text.into() }
}

const ORDER: &str = "<?php\nclass Order\n{\n    public function user() {}\n}\n$order->user;\n$order->total;\n";

#[test]
fn a_declared_name_gets_the_plugins_hover() {
    let tmp = tempfile::tempdir().unwrap();
    let host = host(tmp.path());
    host.install_from_dir(&fixture_dir(), &Consent::all()).unwrap();
    let hovers = host.provide_hover(&doc(tmp.path(), "php", ORDER), Pos::new(5, 10));
    assert_eq!(hovers.len(), 1);
    assert_eq!(hovers[0].markdown, "**user** · declared on line 4");
    let range = hovers[0].range.unwrap();
    assert_eq!((range.start.line, range.start.col, range.end.line, range.end.col), (5, 8, 5, 12));
    assert!(host.provide_hover(&doc(tmp.path(), "php", ORDER), Pos::new(6, 10)).is_empty());
}

#[test]
fn only_declared_languages_are_asked() {
    let tmp = tempfile::tempdir().unwrap();
    let host = host(tmp.path());
    host.install_from_dir(&fixture_dir(), &Consent::all()).unwrap();
    assert!(host.provide_hover(&doc(tmp.path(), "javascript", ORDER), Pos::new(5, 10)).is_empty());
}

#[test]
fn the_kind_needs_plugin_api_1_3() {
    let tmp = tempfile::tempdir().unwrap();
    let host = host(tmp.path());
    let pkg = tmp.path().join("old");
    std::fs::create_dir_all(pkg.join("dist")).unwrap();
    std::fs::copy(fixture_dir().join("dist/plugin.wasm"), pkg.join("dist/plugin.wasm")).unwrap();
    let manifest = std::fs::read_to_string(fixture_dir().join("plugin.toml")).unwrap();
    std::fs::write(pkg.join("plugin.toml"), manifest.replace("\"^1.3\"", "\"^1.0\"")).unwrap();
    let err = host.install_from_dir(&pkg, &Consent::all()).unwrap_err();
    assert!(err.message.contains("new in plugin API 1.3"), "{}", err.message);
}

#[test]
fn deferred_hover_requires_grant_and_preserves_the_existing_provider() {
    let temp = tempfile::tempdir().unwrap();
    let host = host(temp.path());
    let fixture = fixture_dir().with_file_name("hover-append");
    host.install_from_dir(&fixture, &Consent::all()).unwrap();

    let doc = doc(temp.path(), "java", "class Widget {}");
    let markup = ide_lsp::types::Markup { kind: "markdown".into(), value: "Creates a widget.".into() };
    let cancel = ide_core::CancellationToken::new();
    let run = |language, cancel: &ide_core::CancellationToken| {
        host.provide_hover_append(&doc.path, language, markup.clone(), ide_plugin::Invocation::default(), cancel)
    };

    assert_eq!(host.provide_hover(&doc, Pos::new(0, 6))[0].markdown, "Immediate fixture content");
    assert_eq!(run("java", &cancel), ["Delayed documentation fixture"]);
    assert!(run("php", &cancel).is_empty());
    let closed = ide_core::CancellationToken::new();
    closed.cancel();
    assert!(run("java", &closed).is_empty());

    host.set_capability("test.hover-append", "code.semantics", false).unwrap();
    assert!(run("java", &cancel).is_empty());
}

#[test]
fn deferred_hover_respects_the_documents_project_when_active_elsewhere() {
    let temp = tempfile::tempdir().unwrap();
    let host = host(temp.path());
    host.set_project_policy(Arc::new(|_| true));
    let first = temp.path().join("first");
    let second = temp.path().join("second");
    for root in [&first, &second] {
        std::fs::create_dir_all(root).unwrap();
        host.sync_project(root);
    }
    let fixture = fixture_dir().with_file_name("hover-append");
    host.install_from_dir(&fixture, &Consent::all()).unwrap();
    let key = ide_host::plugins::local_project_key(&second);
    host.set_enabled_for_project("test.hover-append", &key, Some(false), false).unwrap();
    let run = |root: &Path| {
        host.provide_hover_append(
            &root.join("Widget.java"),
            "java",
            ide_lsp::types::Markup { kind: "markdown".into(), value: "Creates a widget.".into() },
            ide_plugin::Invocation::default(),
            &ide_core::CancellationToken::new(),
        )
    };
    assert_eq!(run(&first), ["Delayed documentation fixture"]);
    assert!(run(&second).is_empty());
}

#[test]
fn rendered_doc_provider_returns_alternate_html_under_editor_read() {
    let temp = tempfile::tempdir().unwrap();
    let host = host(temp.path());
    host.install_from_dir(&fixture_dir().with_file_name("rendered-doc"), &Consent::all()).unwrap();
    let doc = ide_plugin::RenderedDoc {
        path: temp.path().join("A.java"),
        language: "java".into(),
        style: "block".into(),
        start: 3,
        end: 24,
        text: "/** Doc. */".into(),
        html: "<p>Doc.</p>".into(),
    };
    let cancel = ide_core::CancellationToken::new();
    let run = |doc: &ide_plugin::RenderedDoc| {
        host.provide_rendered_doc(&doc.path, doc, ide_plugin::Invocation::default(), &cancel)
    };
    assert_eq!(run(&doc).as_deref(), Some("<p>Translated documentation of 3</p>"));
    let other = ide_plugin::RenderedDoc { language: "rust".into(), ..doc.clone() };
    assert!(run(&other).is_none());
    host.set_capability("test.rendered-doc", "editor.read", false).unwrap();
    assert!(run(&doc).is_none());
}
