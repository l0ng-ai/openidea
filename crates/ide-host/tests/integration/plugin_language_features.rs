//! The API 1.4 fixture exercises every kind through the real component runtime and editor ops.
use crate::common;

use ide_core::{CancellationToken, Pos, Range, RequestId};
use ide_host::plugins::{Consent, HostWorkspace, PluginHost, set_editor_providers};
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
    let root = dunce::canonicalize(tmp.path()).unwrap().join("project");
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
        ops::lsp::lsp_completion(&host, "main", RequestId(89), toml_doc.id, Pos::default(), None)
            .await
            .unwrap_err()
            .kind,
        ide_core::error::ErrorKind::Unavailable
    );
    let sql_path = root.join("q.sql");
    std::fs::write(&sql_path, "SELECT 1;").unwrap();
    let sql_doc = ops::doc::doc_open(&host, "main", sql_path).await.unwrap();
    assert!(ops::lsp::lsp_completion(&host, "main", RequestId(90), sql_doc.id, Pos::default(), None).await.is_ok());
    assert_eq!(
        ops::lsp::lsp_signature_help(&host, "main", doc.id, Pos::default()).await.unwrap().unwrap().signatures[0]
            .parameters,
        vec![(6, 11)]
    );
    assert_eq!(ops::lsp::lsp_document_highlights(&host, "main", doc.id, Pos::default()).await.unwrap().len(), 1);
    let links = ops::lsp::lsp_document_links(&host, "main", doc.id).await.unwrap();
    assert_eq!(links.len(), 2);
    assert_eq!(links[0].path.as_ref().unwrap().0, root.join("next.txt"));
    let lenses = ops::lsp::lsp_code_lens(&host, "main", doc.id).await.unwrap();
    assert_eq!(lenses.len(), 1, "undeclared command was dropped");
    ops::lsp::lsp_execute_command(&host, "main", doc.id, lenses[0].command.clone().unwrap()).await.unwrap();
    assert_eq!(p.run_command(ID, "state", None, Invocation::default()).unwrap().as_deref(), Some("lens"));
    let outline = ops::doc::doc_outline(&host, "main", doc.id).await.unwrap();
    assert_eq!(outline[0].name, "Outer");
    assert_eq!(outline[0].children[0].name, "Inner");
    assert_eq!(ops::doc::doc_folding(&host, "main", doc.id).await.unwrap()[0].end_line, 2);
    assert_eq!(ops::doc::doc_selection_ranges(&host, "main", doc.id, 0).await.unwrap().len(), 2);
    for kind in [ide_lsp::types::GotoKind::Implementation, ide_lsp::types::GotoKind::TypeDefinition] {
        assert_eq!(ops::lsp::lsp_goto(&host, "main", doc.id, Pos::default(), kind).await.unwrap().len(), 1);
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
    let options = ide_lsp::types::FormatOptions { tab_size: 2, insert_spaces: true, on_save: false, tool: None };
    let formatted =
        ops::lsp::lsp_format(&host, "main", doc.id, Some(Range::new(Pos::default(), Pos::new(0, 5))), options)
            .await
            .unwrap();
    assert_eq!(formatted[0].new_text, "formatted");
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
    assert!(ops::lsp::plugin_formatters(&host, "main").unwrap().is_empty());
    set_editor_providers(None);
}

#[tokio::test(flavor = "multi_thread")]
async fn markdown_formats_the_fence_body_with_the_selected_language_provider() {
    let _providers = crate::common::editor_providers_guard();
    let tmp = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(tmp.path()).unwrap().join("project");
    std::fs::create_dir(&root).unwrap();
    let host = &Host::new(common::host_config(tmp.path()));
    host.open_project("main", &root).unwrap();
    let p = plugins(tmp.path());
    set_editor_providers(Some(&p));
    let select = |id| {
        host.project("main")
            .unwrap()
            .settings
            .set(
                ide_workspace::SettingsScope::Project,
                "languages.pluginFormatters",
                serde_json::json!({"markdown":id,"sql":ID}),
            )
            .unwrap();
    };
    select(ID);
    let active = "#   Title\n\n> ```sql\n> select x\n> ```\n\n```text\nuntouched.\n```\n\n";
    let disabled = "<!-- @formatter:off -->\n\n#   Preserved\n\n```sql\nselect y\n```\n\n";
    let resume = "<!-- @formatter:ON -->\n\n#   After\n";
    let source = format!("{active}{disabled}{resume}");
    let expected = format!(
        "{}{disabled}{}",
        active.replace("#   Title", "# Title").replace("select x", "formatted"),
        resume.replace("#   After", "# After")
    );
    let opts = ide_lsp::types::FormatOptions { tab_size: 4, insert_spaces: true, on_save: false, tool: None };
    let path = root.join("injected.md");
    std::fs::write(&path, &source).unwrap();
    let doc = ops::doc::doc_open(host, "main", path.clone()).await.unwrap();
    let format = |range, options| ops::lsp::lsp_format(host, "main", doc.id, range, options);
    // Restricted Mode does not run host fence formatters or filter the outer provider's edits.
    host.set_project_trust(&root, false, false).await.unwrap();
    let outer_only = source.replace("#   ", "# ");
    let mut buffer = ide_text::Document::new(&source);
    buffer.apply_edits(&format(None, opts.clone()).await.unwrap()).unwrap();
    assert_eq!(buffer.text(), outer_only);
    host.set_project_trust(&root, true, false).await.unwrap();

    // The same guest without the declaration is an ordinary Markdown formatter.
    const PLAIN: &str = "test.plain-formatter";
    let package = tmp.path().join("plain");
    std::fs::create_dir_all(package.join("dist")).unwrap();
    std::fs::copy(fixture().join("dist/plugin.wasm"), package.join("dist/plugin.wasm")).unwrap();
    std::fs::write(package.join("plugin.toml"), format!(
        "id='{PLAIN}'\nname='Plain'\nversion='1.0.0'\nengines.openidea='^1.21'\nwasm='dist/plugin.wasm'\n[[contributes.providers]]\nkinds=['formatting']\nlanguages=['markdown']"
    )).unwrap();
    p.install_from_dir(&package, &Consent::all()).unwrap();
    select(PLAIN);
    // Raw settings cannot opt in a provider that never declared support.
    let settings = &host.project("main").unwrap().settings;
    settings
        .set(
            ide_workspace::SettingsScope::Project,
            "plugins",
            serde_json::json!({(PLAIN): {"formatMarkdownCodeFences": true}}),
        )
        .unwrap();
    let mut buffer = ide_text::Document::new(&source);
    buffer.apply_edits(&format(None, opts.clone()).await.unwrap()).unwrap();
    assert_eq!(buffer.text(), outer_only);
    select(ID);
    settings
        .set(
            ide_workspace::SettingsScope::Project,
            "plugins",
            serde_json::json!({(ID): {"formatMarkdownCodeFences": false}}),
        )
        .unwrap();
    let mut buffer = ide_text::Document::new(&source);
    buffer.apply_edits(&format(None, opts.clone()).await.unwrap()).unwrap();
    assert_eq!(buffer.text(), outer_only);
    let reports_fences = |id| {
        ops::lsp::plugin_formatters(host, "main")
            .unwrap()
            .into_iter()
            .find(|c| c.id == id)
            .unwrap()
            .markdown_code_fences
    };
    assert!(!reports_fences(ID));
    settings.set(ide_workspace::SettingsScope::Project, "plugins", serde_json::json!({})).unwrap();
    assert!(reports_fences(ID));
    assert!(!reports_fences(PLAIN));
    let mut buffer = ide_text::Document::new(&source);
    buffer.apply_edits(&format(None, opts.clone()).await.unwrap()).unwrap();
    assert_eq!(buffer.text(), expected);
    let selection = Range::new(Pos::new(3, 2), Pos::new(4, 0));
    let mut buffer = ide_text::Document::new(&source);
    buffer.apply_edits(&format(Some(selection), opts.clone()).await.unwrap()).unwrap();
    assert_eq!(buffer.text(), source.replace("select x", "formatted"));
    let off = u32::try_from(active.lines().count()).unwrap();
    let selection = Range::new(Pos::new(off + 2, 0), Pos::new(off + 6, 0));
    assert!(format(Some(selection), opts.clone()).await.unwrap().is_empty());

    settings
        .set(
            ide_workspace::SettingsScope::Project,
            "plugins",
            serde_json::json!({(ID): {"respectFormatterTags": false}}),
        )
        .unwrap();
    let mut buffer = ide_text::Document::new(&source);
    buffer.apply_edits(&format(None, opts.clone()).await.unwrap()).unwrap();
    assert_eq!(buffer.text(), outer_only.replace("select x", "formatted").replace("select y", "formatted"));
    settings.set(ide_workspace::SettingsScope::Project, "plugins", serde_json::json!({})).unwrap();

    let on_save = ide_lsp::types::FormatOptions { on_save: true, ..opts };
    assert!(format(None, on_save.clone()).await.unwrap().is_empty());
    host.project("main")
        .unwrap()
        .settings
        .set(ide_workspace::SettingsScope::Project, "editor.formatOnSave", serde_json::json!(true))
        .unwrap();
    let mut buffer = ide_text::Document::new(&source);
    buffer.apply_edits(&format(None, on_save).await.unwrap()).unwrap();
    assert_eq!(buffer.text(), expected);
    assert_eq!(std::fs::read_to_string(path).unwrap(), source);

    // An outer edit may introduce a fence, but cannot choose input for another formatter.
    let input = "example placeholder";
    let opts = ide_lsp::types::FormatOptions { tab_size: 4, insert_spaces: true, on_save: false, tool: None };
    let edits =
        ops::lsp::lsp_format_text(host, "main", root.join("placeholder.md"), input.into(), opts.clone()).await.unwrap();
    let mut buffer = ide_text::Document::new(input);
    buffer.apply_edits(&edits).unwrap();
    assert_eq!(buffer.text(), "```sql\nselect example\n```\n");

    let path = root.join("python-examples.md");
    let source = concat!(
        "```python\nvalues=['alpha','beta',]\nsize=  len(values)\nmessage='hello'\n```\n\n",
        "```py\nprint(  1 )\nresult=(\n```\n\n",
        "```python\na=[1,2,]\nb=(1,2,)\nd={\"key\":1,}\ne=f(1,2,)\nf=items [1:2]\ng=items [ 1 :  3 ]\nh=1 .real\n```\n",
    );
    let expected = concat!(
        "```python\nvalues = ['alpha', 'beta', ]\nsize = len(values)\nmessage = 'hello'\n```\n\n",
        "```py\nprint(1)\nresult = (\n```\n\n",
        "```python\na = [1, 2, ]\nb = (1, 2,)\nd = {\"key\": 1, }\ne = f(1, 2, )\nf = items[1:2]\ng = items[1:  3]\nh = 1 .real\n```\n",
    );
    let edits = ops::lsp::lsp_format_text(host, "main", path.clone(), source.into(), opts.clone()).await.unwrap();
    let mut buffer = ide_text::Document::new(source);
    buffer.apply_edits(&edits).unwrap();
    assert_eq!(buffer.text(), expected);
    assert!(
        ops::lsp::lsp_format_text(host, "main", path.clone(), expected.into(), opts.clone()).await.unwrap().is_empty()
    );

    let path = root.join("python-operators.md");
    let source = "```python\na%=2\nb**=2\nc<<=1\n```\n\n```python\nmessage='alpha,beta\n```\n";
    let edits = ops::lsp::lsp_format_text(host, "main", path, source.into(), opts.clone()).await.unwrap();
    let mut buffer = ide_text::Document::new(source);
    buffer.apply_edits(&edits).unwrap();
    assert_eq!(buffer.text(), "```python\na %= 2\nb **= 2\nc <<= 1\n```\n\n```python\nmessage='alpha,beta\n```\n");

    let source = "- Example\n\n  ```python\n  x=1\n\n  kept=3\n  ```\n";
    let path = root.join("python-indented.md");
    std::fs::write(&path, source).unwrap();
    let doc = ops::doc::doc_open(host, "main", path).await.unwrap();
    let empty = Range::new(Pos::new(3, 3), Pos::new(3, 3));
    assert!(ops::lsp::lsp_format(host, "main", doc.id, Some(empty), opts.clone()).await.unwrap().is_empty());
    let selection = Range::new(Pos::new(3, 2), Pos::new(3, 5));
    let mut buffer = ide_text::Document::new(source);
    buffer
        .apply_edits(&ops::lsp::lsp_format(host, "main", doc.id, Some(selection), opts.clone()).await.unwrap())
        .unwrap();
    assert_eq!(buffer.text(), source.replace("x=1", "x = 1"));

    let path = root.join("python-quoted-suite.md");
    let source = "> ```python\n> if ready: run()\n> else: stop()\n> ```\n";
    let edits = ops::lsp::lsp_format_text(host, "main", path, source.into(), opts.clone()).await.unwrap();
    let mut buffer = ide_text::Document::new(source);
    buffer.apply_edits(&edits).unwrap();
    assert_eq!(buffer.text(), "> ```python\n> if ready:\n>     run()\n> else:\n>     stop()\n> ```\n");

    let path = root.join("python-quoted-selection.md");
    let source = "> ```python\n> import x\n> y=2\n> ```\n";
    std::fs::write(&path, source).unwrap();
    let doc = ops::doc::doc_open(host, "main", path).await.unwrap();
    let selection = Range::new(Pos::new(1, 2), Pos::new(1, 10));
    let edits = Box::pin(ops::lsp::lsp_format(host, "main", doc.id, Some(selection), opts.clone())).await.unwrap();
    assert!(
        edits.iter().all(|edit| selection.start <= edit.range.start && edit.range.end <= selection.end),
        "{edits:?}"
    );
    let mut buffer = ide_text::Document::new(source);
    buffer.apply_edits(&edits).unwrap();
    assert_eq!(buffer.text(), "> ```python\n> import x\n>\n> y=2\n> ```\n");

    let path = root.join("python-quoted-blank.md");
    let source = "> ```python\n> x=1\n>\n> y=2\n> ```\n";
    let edits = Box::pin(ops::lsp::lsp_format_text(host, "main", path, source.into(), opts.clone())).await.unwrap();
    let mut buffer = ide_text::Document::new(source);
    buffer.apply_edits(&edits).unwrap();
    assert_eq!(buffer.text(), "> ```python\n> x = 1\n>\n> y = 2\n> ```\n");

    let path = root.join("python-suite-selection.md");
    let source = "```python\nif ready:\n  a=1\n  b=2\n```\n";
    std::fs::write(&path, source).unwrap();
    let doc = ops::doc::doc_open(host, "main", path).await.unwrap();
    let selection = Range::new(Pos::new(2, 0), Pos::new(2, 5));
    let mut buffer = ide_text::Document::new(source);
    buffer
        .apply_edits(&ops::lsp::lsp_format(host, "main", doc.id, Some(selection), opts.clone()).await.unwrap())
        .unwrap();
    assert_eq!(buffer.text(), source.replace("a=1", "a = 1"));

    let path = root.join("python-selection.md");
    let selection_source = "```python\nlabel='😀'; value=  2\nkept=3\n```\n";
    std::fs::write(&path, selection_source).unwrap();
    let doc = ops::doc::doc_open(host, "main", path).await.unwrap();
    let from = Pos::new(1, "label='😀'; ".encode_utf16().count() as u32);
    let selection = Range::new(from, Pos::new(2, 0));
    let mut buffer = ide_text::Document::new(selection_source);
    buffer
        .apply_edits(&ops::lsp::lsp_format(host, "main", doc.id, Some(selection), opts.clone()).await.unwrap())
        .unwrap();
    assert_eq!(buffer.text(), "```python\nlabel='😀'; value = 2\nkept=3\n```\n");

    let source = "```python\ndef f(a=1, b:int=2):\n    return (lambda x=1: x)(x=2)\n```\n";
    for (style, parameter, argument) in [
        (serde_json::json!({}), "=", "="),
        (serde_json::json!({"pythonSpaceAroundEqInKeywordArgument": true}), "=", " = "),
        (serde_json::json!({"pythonSpaceAroundEqInNamedParameter": true}), " = ", "="),
        (
            serde_json::json!({"pythonSpaceAroundEqInNamedParameter": true, "pythonSpaceAroundEqInKeywordArgument": true}),
            " = ",
            " = ",
        ),
    ] {
        host.project("main")
            .unwrap()
            .settings
            .set(ide_workspace::SettingsScope::Project, "plugins", serde_json::json!({(ID): style}))
            .unwrap();
        let changes =
            Box::pin(ops::lsp::lsp_format_text(host, "main", root.join("spacing.md"), source.into(), opts.clone()))
                .await
                .unwrap();
        let mut buffer = ide_text::Document::new(source);
        buffer.apply_edits(&changes).unwrap();
        assert_eq!(
            buffer.text(),
            format!(
                "```python\ndef f(a{parameter}1, b: int = 2):\n    return (lambda x{parameter}1: x)(x{argument}2)\n```\n"
            )
        );
    }

    let dir = root.join("python-style");
    std::fs::create_dir(&dir).unwrap();
    std::fs::write(dir.join(".editorconfig"), "root = true\n\n[*.py]\nmax_line_length = 12\n").unwrap();
    host.project("main")
        .unwrap()
        .settings
        .set(
            ide_workspace::SettingsScope::Project,
            "editor.codeStyle.languages.python.hardWrapAt",
            serde_json::json!(11),
        )
        .unwrap();
    let source = "```python\nfn('abc',1)\nfn('ééé',1)\n```\n";
    let edits =
        ops::lsp::lsp_format_text(host, "main", root.join("no-style.md"), source.into(), opts.clone()).await.unwrap();
    let mut buffer = ide_text::Document::new(source);
    buffer.apply_edits(&edits).unwrap();
    assert_eq!(buffer.text(), "```python\nfn('abc',\n   1)\nfn('ééé',\n   1)\n```\n");
    let edits = ops::lsp::lsp_format_text(host, "main", dir.join("style.md"), source.into(), opts).await.unwrap();
    let mut buffer = ide_text::Document::new(source);
    buffer.apply_edits(&edits).unwrap();
    assert_eq!(buffer.text(), "```python\nfn('abc', 1)\nfn('ééé', 1)\n```\n");
    set_editor_providers(None);
}

#[tokio::test(flavor = "multi_thread")]
async fn format_context_is_file_scoped_and_cleared_even_after_a_guest_error() {
    use ide_plugin::language_features::FormatOptions;
    use ide_workspace::SettingsScope;
    use serde_json::json;

    let tmp = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(tmp.path()).unwrap();
    let host = Arc::new(Host::new(common::host_config(tmp.path())));
    let p = plugins(tmp.path());
    p.set_workspace(Some(Arc::new(HostWorkspace(Arc::downgrade(&host)))));
    let a = root.join("a");
    let b = root.join("b");
    for (window, root, value) in [("a", &a, "alpha"), ("b", &b, "beta")] {
        std::fs::create_dir(root).unwrap();
        host.open_project(window, root).unwrap();
        host.project(window)
            .unwrap()
            .settings
            .set(SettingsScope::Project, "plugins", json!({ (ID): { "formatScope": value } }))
            .unwrap();
    }
    p.run_command(ID, "run", Some("retained"), Invocation::default()).unwrap();
    let format = |root: &Path, margin, text: &str| {
        let doc =
            ProviderDocument { path: root.join("file.txt"), language: "text".into(), version: 1, text: text.into() };
        p.language_format(
            ID,
            Some(root.to_owned()),
            &doc,
            None,
            FormatOptions { tab_size: 4, insert_spaces: true, right_margin: Some(margin) },
        )
    };
    for (root, margin, expected) in [(&a, 72, "72|alpha|none"), (&b, 40, "40|beta|none"), (&a, 72, "72|alpha|none")] {
        assert_eq!(format(root, margin, "format-context").unwrap()[0].new_text, expected);
        let result = p.run_command(ID, "format-context", None, Invocation::default()).unwrap();
        assert_eq!(result.as_deref(), Some("none|global|none|retained"));
    }
    assert!(format(&b, 40, "format-context-error").unwrap_err().message.contains("40|beta|none"));
    let result = p.run_command(ID, "format-context", None, Invocation::default()).unwrap();
    assert_eq!(result.as_deref(), Some("none|global|none|retained"));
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
            ide_plugin::language_features::FormatOptions { tab_size: 4, insert_spaces: true, right_margin: None }
        )
        .unwrap()[0]
            .new_text,
        "formatted"
    );
    assert!(p.language_signature_help(&doc, Pos::default()).is_none());
    assert!(p.info_of(ID).unwrap().stats.slow_calls > 0);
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
    let items = step("completion", ops::lsp::lsp_completion(host, "main", RequestId(91), doc.id, Pos::new(0, 5), None))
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
        ops::lsp::lsp_completion(host, "main", RequestId(92), doc.id, Pos::new(0, 2), None),
    )
    .await
    .unwrap();
    assert_eq!(fake.requests.lock().iter().filter(|(m, _)| m == "textDocument/completion").count(), before);
    let defs = step(
        "declaration",
        ops::lsp::lsp_goto(host, "main", doc.id, Pos::new(0, 5), ide_lsp::types::GotoKind::Declaration),
    )
    .await;
    // Declaration isn't advertised; definition exercises mapping without a plugin definition provider.
    assert!(defs.is_err());
    let defs = step(
        "definition",
        ops::lsp::lsp_goto(host, "main", doc.id, Pos::new(0, 5), ide_lsp::types::GotoKind::Definition),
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
        ops::lsp::lsp_completion(host, "main", RequestId(94), doc.id, Pos::new(0, 5), None),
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
    let outer = dunce::canonicalize(tmp.path()).unwrap().join("outer");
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
