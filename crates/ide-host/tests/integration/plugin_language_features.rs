//! The API 1.4 fixture exercises every kind through the real component runtime and editor ops.
use crate::common;

use ide_core::{CancellationToken, LanguageId, Pos, Range, RequestId};
use ide_host::plugins::{Consent, HostWorkspace, PluginHost, ProviderKind, set_editor_providers};
use ide_host::{Host, HostConfig, ops};
use ide_plugin::{Invocation, Limits, ProviderDocument};
use std::{path::Path, sync::Arc, time::Duration};
const ID: &str = "test.language-features";
fn fixture() -> std::path::PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/language-features")
}
fn plugins(base: &Path) -> Arc<PluginHost> {
    let p = Arc::new(
        PluginHost::new(
            base.join("plugins"),
            Arc::new(|_: Option<&str>, _| {}),
            Limits { edit_soft: Duration::from_secs(3), edit_hard: Duration::from_secs(5), ..Default::default() },
        )
        .unwrap(),
    );
    p.install_from_dir(&fixture(), &Consent::all()).unwrap();
    p
}
fn plugin_with_manifest(base: &Path, manifest: &str) -> Arc<PluginHost> {
    let package = base.join("package");
    std::fs::create_dir_all(package.join("dist")).unwrap();
    std::fs::copy(fixture().join("dist/plugin.wasm"), package.join("dist/plugin.wasm")).unwrap();
    std::fs::write(package.join("plugin.toml"), manifest).unwrap();
    let p = Arc::new(
        PluginHost::new(
            base.join("plugins"),
            Arc::new(|_: Option<&str>, _| {}),
            Limits { edit_soft: Duration::from_secs(3), edit_hard: Duration::from_secs(5), ..Default::default() },
        )
        .unwrap(),
    );
    p.install_from_dir(&package, &Consent::all()).unwrap();
    p
}
#[tokio::test(flavor = "multi_thread")]
async fn completion_triggers_include_plugin_declarations_without_a_language_server() {
    let _providers = common::editor_providers_guard();
    let tmp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(tmp.path()).unwrap().join("project");
    std::fs::create_dir(&root).unwrap();
    let host =
        Arc::new(Host::new(HostConfig { local_data_dir: tmp.path().join("local"), ..common::host_config(tmp.path()) }));
    host.open_project("main", &root).unwrap();
    ops::project::project_trust_set(&host, root.clone(), true, false).await.unwrap();
    let p = plugin_with_manifest(
        tmp.path(),
        r#"id = 'test.language-features'
name = 'Language features fixture'
version = '0.1.0'
engines.openidea = '^1.28'
wasm = 'dist/plugin.wasm'
capabilities.optional = ['project.read']

[[contributes.providers]]
kinds = ['completion']
languages = ['plaintext']
triggerCharacters = ['"']
"#,
    );
    set_editor_providers(Some(&p));
    let path = root.join("a.txt");
    std::fs::write(&path, "include {\n  \"\"\n}\n").unwrap();
    let doc = ops::doc::doc_open(&host, "main", path).await.unwrap();
    assert_eq!(ops::lsp::lsp_completion_triggers(&host, "main", doc.id).await.unwrap(), vec!["\"".to_string()]);
}
#[test]
fn provides_for_accounts_for_injections_only_for_feature_document_kinds() {
    let tmp = tempfile::tempdir().unwrap();
    let p = plugin_with_manifest(
        tmp.path(),
        r#"id = 'other'
name = 'Other fixture'
version = '0.1.0'
engines.openidea = '^1.14'
wasm = 'dist/plugin.wasm'
capabilities.optional = ['project.read']

[[contributes.providers]]
kinds = ['injections']
languages = ['text']

[[contributes.providers]]
kinds = ['colors']
languages = ['sql']

[[contributes.providers]]
kinds = ['line-markers']
languages = ['sql']
"#,
    );
    assert!(p.provides_for(ProviderKind::Injections, "text"));
    assert!(!p.provides_for(ProviderKind::Injections, "sql"));
    assert!(p.provides_for(ProviderKind::Colors, "sql"));
    assert!(!p.provides_for(ProviderKind::Colors, "rust"));
    assert!(!p.provides_for(ProviderKind::HoverActions, "text"));
    // `text` gets colors only through its injected documents.
    assert!(p.provides_for(ProviderKind::Colors, "text"));
    // Completion counts an injection-capable document as covered without any completion provider.
    assert!(p.provides_for(ProviderKind::Completion, "text"));
    assert!(!p.provides_for(ProviderKind::Completion, "rust"));
    // Line markers never read injected documents.
    assert!(!p.provides_for(ProviderKind::LineMarkers, "text"));
}

#[test]
fn language_feature_kinds_without_providers_skip_injections_and_feature_documents() {
    let tmp = tempfile::tempdir().unwrap();
    let p = plugin_with_manifest(
        tmp.path(),
        r#"id = 'test.language-features'
name = 'Language features fixture'
version = '0.1.0'
engines.openidea = '^1.14'
wasm = 'dist/plugin.wasm'
capabilities.optional = ['project.read']

[[contributes.providers]]
kinds = ['injections']
languages = ['log']
"#,
    );
    let doc =
        ProviderDocument { path: tmp.path().join("a.log"), language: "log".into(), version: 1, text: "line\n".into() };
    assert!(p.provides_for(ProviderKind::Injections, "log"));
    assert!(!p.provides_for(ProviderKind::Colors, "log"));
    assert!(!p.provides_for(ProviderKind::GutterActions, "log"));
    assert!(!p.provides_for(ProviderKind::HoverActions, "log"));
    assert!(p.language_colors(&doc).is_empty());
    assert!(p.language_gutter_actions(&doc, None).0.is_empty());
    assert!(p.language_hover_actions(&doc, None).is_empty());
    // No colors/gutter/hover provider exists anywhere, so even the injections provider is not asked.
    assert_eq!(p.info_of(ID).unwrap().stats.calls, 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn language_visuals_keep_injections_from_a_matching_provider() {
    let _providers = crate::common::editor_providers_guard();
    let tmp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(tmp.path()).unwrap().join("project");
    std::fs::create_dir(&root).unwrap();
    let host =
        Arc::new(Host::new(HostConfig { local_data_dir: tmp.path().join("local"), ..common::host_config(tmp.path()) }));
    host.open_project("main", &root).unwrap();
    ops::project::project_trust_set(&host, root.clone(), true, false).await.unwrap();
    let p = plugin_with_manifest(
        tmp.path(),
        r#"id = 'test.language-features'
name = 'Language features fixture'
version = '0.1.0'
engines.openidea = '^1.14'
wasm = 'dist/plugin.wasm'
capabilities.optional = ['project.read']

[[contributes.providers]]
kinds = ['injections']
languages = ['log']
"#,
    );
    p.set_workspace(Some(Arc::new(HostWorkspace(Arc::downgrade(&host)))));
    set_editor_providers(Some(&p));
    let path = root.join("a.log");
    std::fs::write(&path, "xx[[sql]]zz").unwrap();
    let doc = ops::doc::doc_open(&host, "main", path).await.unwrap();
    // Avoid launching a SQL server for the injected range.
    host.project("main").unwrap().lsp.set_servers_hook(Box::new(|_, _| Vec::new()));
    let visuals = ops::lsp::plugin_language_visuals(&host, "main", doc.id).await.unwrap();
    assert_eq!(visuals.injections.len(), 1);
    assert_eq!(visuals.injections[0].language.as_str(), "sql");
    assert!(visuals.colors.is_empty());
    assert!(visuals.gutter_actions.is_empty());
    assert!(visuals.hover_actions.is_empty());
    assert!(p.info_of(ID).unwrap().stats.calls >= 1);
    set_editor_providers(None);
}

#[tokio::test(flavor = "multi_thread")]
async fn language_visuals_skip_undeclared_languages_and_clear_injections() {
    let _providers = crate::common::editor_providers_guard();
    let tmp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(tmp.path()).unwrap().join("project");
    std::fs::create_dir(&root).unwrap();
    let host =
        Arc::new(Host::new(HostConfig { local_data_dir: tmp.path().join("local"), ..common::host_config(tmp.path()) }));
    host.open_project("main", &root).unwrap();
    ops::project::project_trust_set(&host, root.clone(), true, false).await.unwrap();
    let p = plugin_with_manifest(
        tmp.path(),
        r#"id = 'test.language-features'
name = 'Language features fixture'
version = '0.1.0'
engines.openidea = '^1.14'
wasm = 'dist/plugin.wasm'
capabilities.optional = ['project.read']

[[contributes.providers]]
kinds = ['injections', 'colors', 'gutter-actions', 'hover-actions']
languages = ['x-other']
"#,
    );
    p.set_workspace(Some(Arc::new(HostWorkspace(Arc::downgrade(&host)))));
    set_editor_providers(Some(&p));
    // The plugin serves x-other, not log.
    assert!(p.provides_for(ProviderKind::Colors, "x-other"));
    assert!(!p.provides_for(ProviderKind::Injections, "log"));
    assert!(!p.provides_for(ProviderKind::Colors, "log"));
    assert!(!p.provides_for(ProviderKind::GutterActions, "log"));
    assert!(!p.provides_for(ProviderKind::HoverActions, "log"));
    assert!(!p.provides_for(ProviderKind::LineMarkers, "log"));
    let path = root.join("a.log");
    std::fs::write(&path, "line\n").unwrap();
    let doc = ops::doc::doc_open(&host, "main", path).await.unwrap();
    let project = host.project("main").unwrap();
    let cfg: ide_language::LanguageServerConfig =
        toml::from_str("name='missing-sql'\ncommand='openidea-test-missing-sql'").unwrap();
    project.lsp.set_servers_hook(Box::new(
        move |language, _| if language.as_str() == "sql" { vec![cfg.clone()] } else { Vec::new() },
    ));
    let version = project.documents.version(doc.id).unwrap();
    project.lsp.set_injections(
        doc.id,
        version,
        vec![ide_lsp::InjectedRange {
            range: Range::new(Pos::new(0, 0), Pos::new(0, 2)),
            language: LanguageId::new("sql"),
        }],
    );
    assert_ne!(project.lsp.injected_document(doc.id, Pos::new(0, 1)), doc.id);
    let visuals = ops::lsp::plugin_language_visuals(&host, "main", doc.id).await.unwrap();
    assert_eq!(visuals.version, u64::from(version));
    assert!(visuals.injections.is_empty());
    assert!(visuals.colors.is_empty());
    assert!(visuals.gutter_actions.is_empty());
    assert!(visuals.hover_actions.is_empty());
    assert!(visuals.late_gutter_actions.is_empty());
    assert_eq!(project.lsp.injected_document(doc.id, Pos::new(0, 1)), doc.id);
    // Provider queries for the same undeclared language ask no plugin either.
    let markers = ops::lsp::plugin_line_markers(&host, "main", doc.id).await.unwrap();
    assert!(markers.markers.is_empty());
    assert!(markers.late.is_empty());
    let actions = ops::lsp::plugin_gutter_actions(&host, "main", doc.id).await.unwrap();
    assert!(actions.actions.is_empty());
    assert!(actions.late.is_empty());
    assert_eq!(p.info_of(ID).unwrap().stats.calls, 0);
    set_editor_providers(None);
}

#[tokio::test(flavor = "multi_thread")]
async fn language_visuals_serve_declared_language_providers() {
    let _providers = crate::common::editor_providers_guard();
    let tmp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(tmp.path()).unwrap().join("project");
    std::fs::create_dir(&root).unwrap();
    let host =
        Arc::new(Host::new(HostConfig { local_data_dir: tmp.path().join("local"), ..common::host_config(tmp.path()) }));
    host.open_project("main", &root).unwrap();
    ops::project::project_trust_set(&host, root.clone(), true, false).await.unwrap();
    let p = plugins(tmp.path());
    p.set_workspace(Some(Arc::new(HostWorkspace(Arc::downgrade(&host)))));
    set_editor_providers(Some(&p));
    let path = root.join("a.txt");
    std::fs::write(&path, "build\nnext\nend").unwrap();
    let doc = ops::doc::doc_open(&host, "main", path).await.unwrap();
    let visuals = ops::lsp::plugin_language_visuals(&host, "main", doc.id).await.unwrap();
    assert!(visuals.injections.is_empty());
    assert_eq!(visuals.colors.len(), 1);
    assert_eq!(visuals.gutter_actions.len(), 1);
    assert_eq!(visuals.hover_actions.len(), 1);
    assert!(visuals.late_gutter_actions.is_empty());
    assert!(p.info_of(ID).unwrap().stats.calls > 0);
    set_editor_providers(None);
}

#[test]
fn injections_route_only_declared_embedded_providers_and_filter_diagnostics() {
    let tmp = tempfile::tempdir().unwrap();
    let p = plugins(tmp.path());
    let doc = ProviderDocument {
        path: tmp.path().join("a.txt"),
        language: "text".into(),
        version: 9,
        text: "xx[[sql]]zz".into(),
    };
    assert_eq!(p.provide_injections(&doc).len(), 1);
    let items = p.provide_completion(&doc, Pos::new(0, 5), None);
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].1.label, "sql:    sql    ");
    assert!(p.provide_completion(&doc, Pos::new(0, 1), None).is_empty());
    assert_eq!(p.provide_hover(&doc, Pos::new(0, 5))[0].markdown, "sql:    sql    ");
    let diagnostics = p.provide_diagnostics(&doc, &CancellationToken::new());
    assert_eq!(diagnostics.len(), 1);
    assert_eq!(diagnostics[0].1.len(), 1);
    assert_eq!(diagnostics[0].1[0].range, Range::new(Pos::new(0, 4), Pos::new(0, 7)));
    assert!(p.language_signature_help(&ProviderDocument { language: "rust".into(), ..doc }, Pos::default()).is_none());
}
#[test]
fn every_new_kind_requires_api4_at_install() {
    let tmp = tempfile::tempdir().unwrap();
    let p = plugins(tmp.path());
    let package = tmp.path().join("old");
    std::fs::create_dir_all(package.join("dist")).unwrap();
    std::fs::copy(fixture().join("dist/plugin.wasm"), package.join("dist/plugin.wasm")).unwrap();
    let header = "id='old'\nname='Old'\nversion='1.0.0'\nengines.openidea='^1.3'\nwasm='dist/plugin.wasm'\n";
    for kind in [
        "formatting",
        "signature-help",
        "document-highlights",
        "document-links",
        "code-lenses",
        "selection-ranges",
        "folding",
        "colors",
        "document-symbols",
        "implementation",
        "type-definition",
        "gutter-actions",
        "injections",
    ] {
        std::fs::write(
            package.join("plugin.toml"),
            format!("{header}\n[[contributes.providers]]\nkinds=['{kind}']\nlanguages=['text']"),
        )
        .unwrap();
        assert!(p.install_from_dir(&package, &Consent::all()).is_err(), "{kind}");
    }
}
#[tokio::test(flavor = "multi_thread")]
async fn editor_ops_merge_the_fixture_format_selection_and_execute_owned_commands() {
    let _providers = crate::common::editor_providers_guard();
    let tmp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(tmp.path()).unwrap().join("project");
    std::fs::create_dir(&root).unwrap();
    let host =
        Arc::new(Host::new(HostConfig { local_data_dir: tmp.path().join("local"), ..common::host_config(tmp.path()) }));
    host.open_project("main", &root).unwrap();
    let p = plugins(tmp.path());
    p.set_workspace(Some(Arc::new(HostWorkspace(Arc::downgrade(&host)))));
    set_editor_providers(Some(&p));
    let generation = host.project("main").unwrap().lsp.injection_generation();
    drop(plugins(&tmp.path().join("unrelated")));
    assert_eq!(host.project("main").unwrap().lsp.injection_generation(), generation);
    let path = root.join("a.txt");
    std::fs::write(&path, "value\nnext\nend").unwrap();
    let doc = ops::doc::doc_open(&host, "main", path.clone()).await.unwrap();
    // `a.toml` has neither a language server, a completion plugin, nor an injection plugin, so `Unavailable` is preserved.
    let toml_path = root.join("a.toml");
    std::fs::write(&toml_path, "k = 1\n").unwrap();
    let toml_doc = ops::doc::doc_open(&host, "main", toml_path).await.unwrap();
    assert_eq!(
        ops::lsp::lsp_completion(
            &host,
            "main",
            RequestId(89),
            toml_doc.id,
            Pos::default(),
            None,
            ops::Channel::new(|_| {})
        )
        .await
        .unwrap_err()
        .kind,
        ide_core::error::ErrorKind::Unavailable
    );
    let sql_path = root.join("q.sql");
    std::fs::write(&sql_path, "SELECT 1;").unwrap();
    let sql_doc = ops::doc::doc_open(&host, "main", sql_path).await.unwrap();
    assert!(
        ops::lsp::lsp_completion(
            &host,
            "main",
            RequestId(90),
            sql_doc.id,
            Pos::default(),
            None,
            ops::Channel::new(|_| {})
        )
        .await
        .is_ok()
    );
    assert_eq!(
        ops::lsp::lsp_signature_help(&host, "main", doc.id, Pos::default()).await.unwrap().unwrap().signatures[0]
            .parameters,
        vec![(6, 11)]
    );
    assert_eq!(ops::lsp::lsp_document_highlights(&host, "main", doc.id, Pos::default()).await.unwrap().len(), 1);
    let links = ops::lsp::lsp_document_links(&host, "main", doc.id).await.unwrap();
    assert_eq!(links.len(), 2);
    assert_eq!(links[0].path.as_ref().unwrap().0, root.join("next.txt"));
    let lenses = ops::lsp::lsp_code_lens(&host, "main", doc.id, true).await.unwrap();
    assert_eq!(lenses.len(), 1, "undeclared command was dropped");
    ops::lsp::lsp_execute_command(&host, "main", doc.id, lenses[0].command.clone().unwrap()).await.unwrap();
    assert_eq!(p.run_command(ID, "state", None, Invocation::default()).unwrap().as_deref(), Some("lens"));
    let outline = ops::doc::doc_outline(&host, "main", doc.id).await.unwrap();
    assert_eq!(outline[0].name, "Outer");
    assert_eq!(outline[0].children[0].name, "Inner");
    assert_eq!(ops::doc::doc_folding(&host, "main", doc.id).await.unwrap()[0].end_line, 2);
    assert_eq!(ops::doc::doc_selection_ranges(&host, "main", doc.id, 0).await.unwrap().len(), 2);
    for kind in [ide_lsp::types::GotoKind::Implementation, ide_lsp::types::GotoKind::TypeDefinition] {
        assert_eq!(ops::lsp::lsp_goto(&host, "main", doc.id, Pos::default(), kind, Some(true)).await.unwrap().len(), 1);
    }
    assert_eq!(
        ops::lsp::lsp_goto_implementation(
            &host,
            "main",
            RequestId(1),
            doc.id,
            Pos::default(),
            ide_host::ops::Channel::new(|_| {})
        )
        .await
        .unwrap()
        .len(),
        1
    );
    let visuals = ops::lsp::plugin_language_visuals(&host, "main", doc.id).await.unwrap();
    assert_eq!(visuals.colors.len(), 1);
    assert_eq!(visuals.gutter_actions.len(), 1);
    assert_eq!(visuals.hover_actions.len(), 1);
    assert_eq!(visuals.hover_actions[0].1.command, "run");
    assert_eq!(visuals.hover_actions[0].1.end_line, 2);
    assert_eq!(
        ops::lsp::plugin_color_presentations(&host, "main", doc.id, ID.into(), visuals.colors[0].1.clone())
            .await
            .unwrap(),
        ["red-plaintext", "#ff0000"]
    );
    let project = host.project("main").unwrap();
    project
        .settings
        .set(
            ide_workspace::settings::SettingsScope::Project,
            "languages.pluginFormatters",
            serde_json::json!({doc.language.as_str():ID}),
        )
        .unwrap();
    let options =
        ide_lsp::types::FormatOptions { tab_size: 2, insert_spaces: true, on_save: false, tool: None, lsp_only: false };
    let formatted =
        ops::lsp::lsp_format(&host, "main", doc.id, Some(Range::new(Pos::default(), Pos::new(0, 5))), options.clone())
            .await
            .unwrap();
    assert_eq!(formatted[0].new_text, "formatted");
    let lsp_only = ide_lsp::types::FormatOptions { lsp_only: true, ..options };
    assert!(
        ops::lsp::lsp_format(&host, "main", doc.id, Some(Range::new(Pos::default(), Pos::new(0, 5))), lsp_only)
            .await
            .is_err(),
        "lsp_only must bypass plugin formatters and fall back when no range-formatting LSP server is running"
    );
    // The same editor ops are exposed by the server dispatcher, with no desktop provider call.
    let dispatcher = ide_host::rpc::Dispatcher::standard();
    assert!(dispatcher.commands().contains(&"plugin_language_visuals"));

    let base = tmp.path().join("server");
    let peer_slot = Arc::new(std::sync::OnceLock::new());
    let remote = ide_host::plugins::remote_host::RemotePlugins::start(&base, &host, peer_slot.clone()).unwrap();
    let mut dispatcher = ide_host::rpc::Dispatcher::standard();
    remote.register(&mut dispatcher);
    let (client_io, server_io) = tokio::io::duplex(1 << 20);
    let (sr, sw) = tokio::io::split(server_io);
    tokio::spawn(ide_host::rpc::serve(host.clone(), dispatcher, peer_slot, sr, sw));
    struct Client;
    impl ide_jsonrpc::Handler for Client {
        fn on_notification(&self, _: &str, _: serde_json::Value) {}
        fn on_request(&self, method: &str, _: serde_json::Value) -> Result<serde_json::Value, (i64, String)> {
            Err((ide_jsonrpc::codes::METHOD_NOT_FOUND, method.to_owned()))
        }
    }
    let (cr, cw) = tokio::io::split(client_io);
    let peer = ide_jsonrpc::Peer::connect(cr, cw, Arc::new(Client));
    let _: serde_json::Value =
        peer.request("initialize", serde_json::json!({"version":ide_host::rpc::PROTOCOL_VERSION}), None).await.unwrap();
    async fn invoke(peer: &ide_jsonrpc::Peer, cmd: &str, args: serde_json::Value) -> serde_json::Value {
        peer.request(
            "invoke",
            serde_json::to_value(ide_host::rpc::Invoke { window: "main".into(), cmd: cmd.into(), args }).unwrap(),
            None,
        )
        .await
        .unwrap()
    }
    invoke(&peer, "project_trust_set", serde_json::json!({"path":root,"trusted":true,"folder":false})).await;
    let files = serde_json::json!({ID:p.remote_package_files(ID).unwrap()});
    let synced = invoke(
        &peer,
        ide_host::plugins::remote_host::SYNC_PACKAGES,
        serde_json::json!({"packages":p.remote_packages(),"files":files}),
    )
    .await;
    assert_eq!(synced["failed"], serde_json::json!([]), "{synced}");
    let listed = invoke(&peer, "plugin_formatters", serde_json::json!({})).await;
    assert_eq!(listed[0]["id"], ID);
    let visual = invoke(&peer, "plugin_language_visuals", serde_json::json!({"doc":doc.id})).await;
    assert_eq!(visual["gutterActions"].as_array().unwrap().len(), 1);
    // A server that turns out missing (here `taplo`, `sqls`) re-attaches the open documents to the
    // servers the hook returns by then: a still-open `q.sql` could reach the fake SQL server.
    ops::doc::doc_close(&host, "main", sql_doc.id).await.unwrap();
    set_editor_providers(Some(&p));
    injected_lsp(&host, &p, &root, &peer).await;
    p.set_enabled(ID, false).unwrap();
    assert!(ops::lsp::plugin_formatters().unwrap().is_empty());
    set_editor_providers(None);
}

#[test]
fn formatting_uses_the_command_budget_while_editor_calls_can_expire() {
    let tmp = tempfile::tempdir().unwrap();
    let p = PluginHost::new(
        tmp.path().join("plugins"),
        Arc::new(|_: Option<&str>, _| {}),
        Limits { edit_soft: Duration::ZERO, ..Default::default() },
    )
    .unwrap();
    p.install_from_dir(&fixture(), &Consent::all()).unwrap();
    let doc =
        ProviderDocument { path: tmp.path().join("a.txt"), language: "text".into(), version: 1, text: "value".into() };
    assert_eq!(
        p.language_format(
            ID,
            None,
            &doc,
            None,
            ide_plugin::language_features::FormatOptions { tab_size: 4, insert_spaces: true }
        )
        .unwrap()[0]
            .new_text,
        "formatted"
    );
    assert!(p.language_signature_help(&doc, Pos::default()).is_none());
    assert!(p.info_of(ID).unwrap().stats.slow_calls > 0);
    // Navigation the user waits for isn't dropped with them; the gutter markers' requests are.
    assert!(!p.language_implementation(&doc, Pos::default()).is_empty());
    assert!(!p.language_type_definition(&doc, Pos::default()).is_empty());
    assert!(p.language_implementation_markers(&doc, Pos::default()).is_empty());
}

// Same TCP fake-server pattern as plugin_refactoring; the real Wasm export supplies the range.
async fn injected_lsp(host: &Host, plugins: &PluginHost, root: &Path, remote: &ide_jsonrpc::Peer) {
    use ide_jsonrpc::{Handler, Peer};
    use parking_lot::Mutex;
    use serde_json::{Value, json};
    #[derive(Default)]
    struct Fake {
        docs: Mutex<std::collections::HashMap<String, String>>,
        requests: Mutex<Vec<(String, Value)>>,
    }
    impl Handler for Fake {
        fn on_notification(&self, method: &str, p: Value) {
            let uri = p["textDocument"]["uri"].as_str().unwrap_or_default().to_owned();
            match method {
                "textDocument/didOpen" => {
                    self.docs.lock().insert(uri, p["textDocument"]["text"].as_str().unwrap().into());
                }
                "textDocument/didChange" => {
                    self.docs.lock().insert(uri, p["contentChanges"][0]["text"].as_str().unwrap().into());
                }
                "textDocument/didClose" => {
                    self.docs.lock().remove(&uri);
                }
                _ => {}
            }
        }
        fn on_request(&self, method: &str, p: Value) -> Result<Value, (i64, String)> {
            self.requests.lock().push((method.to_owned(), p.clone()));
            Ok(match method {
                "initialize" => {
                    json!({"capabilities": {"textDocumentSync": {"openClose":true,"change":1}, "completionProvider":{"resolveProvider":true}, "hoverProvider":true, "definitionProvider":true}})
                }
                "textDocument/completion" => json!([{"label":"embedded-server", "data":{"identity":7}}]),
                "completionItem/resolve" => {
                    assert_eq!(p["data"], json!({"identity":7}));
                    json!({"label":"embedded-server", "detail":"resolved"})
                }
                "textDocument/hover" => {
                    json!({"contents":"embedded hover", "range":{"start":{"line":0,"character":0},"end":{"line":0,"character":99}}})
                }
                "textDocument/definition" => {
                    json!({"uri":p["textDocument"]["uri"], "range":{"start":{"line":0,"character":0},"end":{"line":0,"character":99}}})
                }
                _ => Value::Null,
            })
        }
    }
    // A stalled step fails with its name instead of hanging the test (and the CI job).
    async fn step<T>(name: &str, f: impl std::future::Future<Output = T>) -> T {
        tokio::time::timeout(Duration::from_secs(30), f).await.unwrap_or_else(|_| panic!("{name} timed out"))
    }
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let fake = Arc::new(Fake::default());
    let peers = Arc::new(Mutex::new(Vec::<Peer>::new()));
    let (accepted, state) = (peers.clone(), fake.clone());
    let task = tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let (r, w) = stream.into_split();
            accepted.lock().push(Peer::connect(r, w, state.clone()));
        }
    });
    let cfg: ide_language::LanguageServerConfig =
        toml::from_str(&format!("name='injected-sql'\ncommand='no-process-required'\nconnect='127.0.0.1:{port}'"))
            .unwrap();
    let project = host.project("main").unwrap();
    project.lsp.set_servers_hook(Box::new(
        move |language, _| if language.as_str() == "sql" { vec![cfg.clone()] } else { Vec::new() },
    ));
    let path = root.join("injection.txt");
    std::fs::write(&path, "😀[[sql]] tail").unwrap();
    let doc = step("open", ops::doc::doc_open(host, "main", path.clone())).await.unwrap();
    let items = step(
        "completion",
        ops::lsp::lsp_completion(host, "main", RequestId(91), doc.id, Pos::new(0, 5), None, ops::Channel::new(|_| {})),
    )
    .await
    .unwrap();
    let item = items.items.into_iter().find(|i| i.label == "embedded-server").unwrap();
    assert_eq!(
        step("completion resolve", ops::lsp::lsp_resolve_completion(host, "main", doc.id, item))
            .await
            .unwrap()
            .detail
            .as_deref(),
        Some("resolved")
    );
    let opened = fake.docs.lock().clone();
    assert_eq!(opened.len(), 1);
    assert_eq!(opened.values().next().unwrap(), "    sql       ");
    let virtual_uri = opened.keys().next().unwrap().clone();
    assert!(!ide_lsp::uri_to_path(&virtual_uri).unwrap().exists());
    let before = fake.requests.lock().iter().filter(|(m, _)| m == "textDocument/completion").count();
    step(
        "completion outside the injection",
        ops::lsp::lsp_completion(host, "main", RequestId(92), doc.id, Pos::new(0, 2), None, ops::Channel::new(|_| {})),
    )
    .await
    .unwrap();
    assert_eq!(fake.requests.lock().iter().filter(|(m, _)| m == "textDocument/completion").count(), before);
    let defs = step(
        "declaration",
        ops::lsp::lsp_goto(host, "main", doc.id, Pos::new(0, 5), ide_lsp::types::GotoKind::Declaration, Some(true)),
    )
    .await;
    // Declaration isn't advertised; definition exercises mapping without a plugin definition provider.
    assert!(defs.is_err());
    let defs = step(
        "definition",
        ops::lsp::lsp_goto(host, "main", doc.id, Pos::new(0, 5), ide_lsp::types::GotoKind::Definition, Some(true)),
    )
    .await
    .unwrap();
    assert_eq!(defs[0].path.0, path);
    assert_eq!(defs[0].range, Range::new(Pos::new(0, 4), Pos::new(0, 7)));
    let hover: Value = step(
        "remote hover",
        remote.request(
            "invoke",
            json!({"window":"main","cmd":"lsp_hover","args":{"request":93,"doc":doc.id,"pos":{"line":0,"col":5}}}),
            None,
        ),
    )
    .await
    .unwrap();
    assert!(hover.to_string().contains("embedded hover"), "{hover}");
    step(
        "edit",
        ops::doc::doc_edit(
            host,
            "main",
            doc.id,
            doc.version,
            ide_core::ChangeSet { changes: vec![ide_core::TextChange { from: 4, to: 7, insert: "SQL".into() }] },
        ),
    )
    .await
    .unwrap();
    step(
        "completion after the edit",
        ops::lsp::lsp_completion(host, "main", RequestId(94), doc.id, Pos::new(0, 5), None, ops::Channel::new(|_| {})),
    )
    .await
    .unwrap();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while fake.docs.lock().get(&virtual_uri).is_none_or(|s| s != "    SQL       ") {
        assert!(tokio::time::Instant::now() < deadline);
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    plugins.set_enabled(ID, false).unwrap();
    while !fake.docs.lock().is_empty() {
        assert!(tokio::time::Instant::now() < deadline);
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(project.lsp.injected_document(doc.id, Pos::new(0, 5)), doc.id);
    step("close", ops::doc::doc_close(host, "main", doc.id)).await.unwrap();
    step("shutdown", project.lsp.shutdown_all()).await;
    project.lsp.set_servers_hook(Box::new(|_, _| Vec::new()));
    task.abort();
    let _ = task.await;
    for peer in peers.lock().drain(..) {
        peer.kill();
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn host_language_for_path_resolves_builtins_user_types_and_plugin_languages() {
    let tmp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(tmp.path()).unwrap().join("project");
    std::fs::create_dir(&root).unwrap();
    let host =
        Arc::new(Host::new(HostConfig { local_data_dir: tmp.path().join("local"), ..common::host_config(tmp.path()) }));

    let query_pkg = tmp.path().join("query");
    std::fs::create_dir_all(query_pkg.join("dist")).unwrap();
    std::fs::copy(fixture().join("dist/plugin.wasm"), query_pkg.join("dist/plugin.wasm")).unwrap();
    std::fs::write(
        query_pkg.join("plugin.toml"),
        r#"id = 'test.language-features'
name = 'Language features fixture'
version = '0.1.0'
engines.openidea = '^1.28'
wasm = 'dist/plugin.wasm'
capabilities.optional = []

[[contributes.commands]]
id = 'language-for-path'
title = 'Language for path'
"#,
    )
    .unwrap();

    let language_pkg = tmp.path().join("ansible-language");
    std::fs::create_dir_all(language_pkg.join("languages")).unwrap();
    std::fs::write(
        language_pkg.join("languages/ansible.toml"),
        r#"id = "ansible-sources"
name = "Ansible sources"
extensions = ["sources"]
filenames = ["hosts", "inventory"]
"#,
    )
    .unwrap();
    std::fs::write(
        language_pkg.join("plugin.toml"),
        r#"id = 'test.ansible-language'
name = 'Ansible language'
version = '0.1.0'
engines.openidea = '^1.28'

[[contributes.languages]]
path = 'languages/ansible.toml'
"#,
    )
    .unwrap();

    let p = Arc::new(
        PluginHost::new(
            tmp.path().join("plugins"),
            Arc::new(|_: Option<&str>, _| {}),
            Limits { edit_soft: Duration::from_secs(3), edit_hard: Duration::from_secs(5), ..Default::default() },
        )
        .unwrap(),
    );
    p.install_from_dir(&query_pkg, &Consent::all()).unwrap();
    p.install_from_dir(&language_pkg, &Consent::all()).unwrap();
    host.languages.attach_plugins(p.language_store().clone());
    p.set_workspace(Some(Arc::new(HostWorkspace(Arc::downgrade(&host)))));
    host.set_plugin_host(&p);
    let second = ide_core::canonicalize(tmp.path()).unwrap().join("second");
    std::fs::create_dir(&second).unwrap();
    host.open_project("main", &root).unwrap();
    host.open_project("second", &second).unwrap();

    let project = host.project("main").unwrap();
    let types = ide_language::FileTypes {
        associations: [(
            "ansible-sources".to_owned(),
            ide_core::settings::FileTypeAssociation { patterns: vec!["*.ansible".into()], ..Default::default() },
        )]
        .into(),
        ..Default::default()
    };
    project.languages.set_file_types(types);

    let inv = Invocation { client: Some("main".into()), workspace_root: Some(root.clone()), ..Default::default() };
    let language = |path: &str| p.run_command(ID, "language-for-path", Some(path), inv.clone()).unwrap();
    for (path, expected) in [
        ("site.yml", Some("yaml")),
        ("SITE.YML", Some("yaml")),
        ("daemon.json", Some("json")),
        ("app.service", Some("ini")),
        ("config.toml", Some("toml")),
        ("index.d.ts", Some("typescript")),
        ("page.html.tmpl", Some("html")),
        ("Cargo.lock", Some("toml")),
        ("cargo.lock", Some("toml")),
        (".gitconfig", Some("ini")),
        (".GITCONFIG", Some("ini")),
        ("foo.sources", Some("ansible-sources")),
        ("hosts", Some("ansible-sources")),
        ("inventory", Some("ansible-sources")),
        ("foo.ansible", Some("ansible-sources")),
        ("foo.unknown", None),
        ("notes.txt", None),
        ("", None),
        ("/", None),
        ("foo/..", None),
    ] {
        assert_eq!(language(path), expected.map(str::to_owned), "{path}");
    }

    // Works without a project (activation/timer context), including plugin languages.
    let windowless = |path: &str| p.run_command(ID, "language-for-path", Some(path), Invocation::default()).unwrap();
    assert_eq!(windowless("app.service"), Some("ini".into()));
    assert_eq!(windowless("foo.sources"), Some("ansible-sources".into()));

    // A project override that disables the language plugin hides its language there only.
    let key = ide_host::plugins::local_project_key(&root);
    let second_inv =
        Invocation { client: Some("second".into()), workspace_root: Some(second.clone()), ..Default::default() };
    p.set_enabled_for_project("test.ansible-language", &key, Some(false), false).unwrap();
    assert_eq!(language("foo.sources"), None);
    assert_eq!(language("site.yml"), Some("yaml".into()));
    assert_eq!(windowless("foo.sources"), Some("ansible-sources".into()));
    assert_eq!(
        p.run_command(ID, "language-for-path", Some("foo.sources"), second_inv.clone()).unwrap(),
        Some("ansible-sources".into())
    );
    p.set_enabled_for_project("test.ansible-language", &key, None, false).unwrap();
    assert_eq!(language("foo.sources"), Some("ansible-sources".into()));

    // Disabled globally: absent from the windowless/global registry too.
    p.set_enabled("test.ansible-language", false).unwrap();
    assert_eq!(windowless("foo.sources"), None);
    assert_eq!(windowless("site.yml"), Some("yaml".into()));
}

#[test]
fn language_for_path_requires_api_1_28_in_the_manifest() {
    let tmp = tempfile::tempdir().unwrap();
    let p = plugin_with_manifest(
        tmp.path(),
        r#"id = 'test.language-features'
name = 'Language features fixture'
version = '0.1.0'
engines.openidea = '^1.27'
wasm = 'dist/plugin.wasm'
capabilities.optional = []

[[contributes.commands]]
id = 'language-for-path'
title = 'Language for path'
"#,
    );
    assert_eq!(p.run_command(ID, "language-for-path", Some("site.yml"), Invocation::default()).unwrap(), None);
}

/// Two open projects, one inside the other.
struct Nested {
    roots: Vec<std::path::PathBuf>,
}
impl ide_host::plugins::PluginWorkspace for Nested {
    fn projects(&self) -> Vec<std::path::PathBuf> {
        self.roots.clone()
    }
    fn buffer_text(&self, _: &Path) -> Option<String> {
        None
    }
    fn document(&self, _: &Path) -> Option<(u64, String)> {
        None
    }
    fn apply_edits(&self, _: &Path, _: u64, _: &[ide_core::TextEdit], _: bool) -> Result<u64, ide_plugin::HostError> {
        Err(ide_plugin::HostError::NotFound("not open".into()))
    }
    fn trusted(&self, _: &Path) -> bool {
        true
    }
    fn project_of(&self, _: &str) -> Option<std::path::PathBuf> {
        None
    }
    fn publish_diagnostics(
        &self,
        _: &str,
        _: &Path,
        _: Vec<ide_core::Diagnostic>,
    ) -> Result<(), ide_plugin::HostError> {
        Ok(())
    }
}

#[test]
fn gutter_actions_see_the_editors_window_project() {
    let tmp = tempfile::tempdir().unwrap();
    let outer = ide_core::canonicalize(tmp.path()).unwrap().join("outer");
    let inner = outer.join("inner");
    std::fs::create_dir_all(&inner).unwrap();
    let p = plugins(tmp.path());
    p.set_workspace(Some(Arc::new(Nested { roots: vec![outer.clone(), inner.clone()] })));
    let doc = ProviderDocument {
        path: inner.join("Taskfile.txt"),
        language: "text".into(),
        version: 1,
        text: "build\n".into(),
    };
    let argument = |project: Option<&Path>| {
        let actions = p.language_gutter_actions(&doc, project).0;
        assert_eq!(actions.len(), 1);
        actions[0].1.argument.clone().unwrap()
    };
    // The outer project's window: the file is its, though the inner project holds it too. Compared
    // as paths: the plugin sees Windows paths `/`-separated.
    assert_eq!(Path::new(&argument(Some(&outer))), outer);
    assert_eq!(Path::new(&argument(Some(&inner))), inner);
    // No window, or a root that is no open project: no invoking project.
    assert_eq!(argument(None), "gutter");
    assert_eq!(argument(Some(&tmp.path().join("elsewhere"))), "gutter");
}

/// A gutter-actions call dropped by the edit-path budget is reported by plugin, not answered as
/// "no actions": the editor asks again instead of showing none.
#[test]
fn gutter_actions_report_the_plugins_too_late_to_answer() {
    let tmp = tempfile::tempdir().unwrap();
    let p = PluginHost::new(
        tmp.path().join("plugins"),
        Arc::new(|_: Option<&str>, _| {}),
        Limits { edit_soft: Duration::ZERO, ..Default::default() },
    )
    .unwrap();
    p.install_from_dir(&fixture(), &Consent::all()).unwrap();
    let doc = ProviderDocument {
        path: tmp.path().join("a.txt"),
        language: "text".into(),
        version: 1,
        text: "build\n".into(),
    };
    let (actions, late) = p.language_gutter_actions(&doc, None);
    assert!(actions.is_empty());
    assert_eq!(late, [ID]);
    // In time: answered, nothing late.
    let on_time = tempfile::tempdir().unwrap();
    let (actions, late) = plugins(on_time.path()).language_gutter_actions(&doc, None);
    assert_eq!((actions.len(), late.len()), (1, 0));
}
