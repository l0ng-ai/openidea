//! Code Style › Java › Formatting profile sets the indentation java-analyzer reformats with, unless
//! one was chosen for the file in the status bar.
use crate::common;
use crate::java_analyzer_encoding::{eventually, java_project, open, open_file, set};

use ide_core::{CancellationToken, event::ServerStatus};
use ide_host::{Host, mcp::Registry, ops};
use ide_lsp::types::FormatOptions;
use ide_mcp::ToolRegistry;
use serde_json::{Value, json};
use std::{path::Path, sync::Arc, time::Duration};

const JAVA: &str = "editor.codeStyle.languages.java";

/// As the editor sends it: 2 spaces chosen in the status bar, or Java's default.
fn request(chosen: bool) -> FormatOptions {
    let tab_size = if chosen { 2 } else { 4 };
    serde_json::from_value(json!({ "tabSize": tab_size, "insertSpaces": true, "indentChosen": chosen })).unwrap()
}

async fn agent_reformats(host: &Arc<Host>, root: &Path) {
    let (host, root) = (host.clone(), root.to_path_buf());
    let call = move || {
        let args = json!({ "files": ["Main.java"] }).to_string();
        Registry::new(host).call(&root, "reformat_file", &args, CancellationToken::new()).map(|_| ())
    };
    assert!(tokio::task::spawn_blocking(call).await.unwrap().is_ok());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_java_profile_sets_the_indent_of_requests_without_a_chosen_one() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let app = base.join("app");
    let file = java_project(&app);
    let (host, analyzer) = open(&base, &app, &[&app]).await;
    open_file(&host, &file).await;
    eventually("the start", || {
        let servers = host.project("main").unwrap().lsp.servers();
        !servers.is_empty() && servers.iter().all(|s| s.status == ServerStatus::Ready)
    })
    .await;
    let doc = ops::doc::doc_open(&host, "main", file.clone()).await.unwrap().id;

    let spaces = |size: u32| json!({ "tabSize": size, "insertSpaces": true });
    for (java, indent) in [
        (json!({ "formatter": "intellij" }), spaces(4)),
        (json!({ "formatter": "intellij", "tabSize": 3, "indent": 3 }), spaces(3)),
        (json!({ "formatter": "intellij", "useTab": true }), json!({ "tabSize": 4, "insertSpaces": false })),
    ] {
        set(&host, JAVA, &java.to_string());
        host.project("main").unwrap().lsp.reconfigure().await;
        analyzer.formats.lock().clear();
        for chosen in [true, false] {
            ops::lsp::lsp_format(&host, "main", doc, None, request(chosen)).await.unwrap();
        }
        agent_reformats(&host, &app).await;
        assert_eq!(*analyzer.formats.lock(), [spaces(2), indent.clone(), indent], "{java}");
    }
    // As settings, java-analyzer would put them over every request.
    for settings in analyzer.configurations.lock().iter() {
        let format = settings["format"].as_object().cloned().unwrap_or_default();
        assert!(format.keys().all(|key| key == "max_line_length"), "{settings}");
    }
    host.close_project("main");
}

/// The real server: `JAVA_ANALYZER` names its executable.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "needs java-analyzer"]
async fn reformat_keeps_the_chosen_indent_with_a_java_profile() {
    let binary = std::env::var("JAVA_ANALYZER").expect("JAVA_ANALYZER");
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let window = base.join("window");
    let source = "class Main {\n  void f() {\n    g( );\n  }\n}\n";
    let profile = |char: &str| {
        let key = "org.eclipse.jdt.core.formatter.tabulation";
        format!(
            r#"<profiles><profile><setting id="{key}.char" value="{char}"/><setting id="{key}.size" value="3"/></profile></profiles>"#
        )
    };
    let files = ["plain", "editorconfig"].map(|name| {
        let file = java_project(&window.join(name));
        std::fs::write(&file, source).unwrap();
        file
    });
    std::fs::write(
        window.join("editorconfig/.editorconfig"),
        "root = true\n[*.java]\nindent_style = space\nindent_size = 1\n",
    )
    .unwrap();
    std::fs::write(window.join("spaces.xml"), profile("space")).unwrap();
    std::fs::write(window.join("tabs.xml"), profile("tab")).unwrap();
    let host = Arc::new(Host::new(common::host_config(&base)));
    host.set_project_trust(&window, true, false).await.unwrap();
    host.open_project("main", &window).unwrap();
    set(&host, "languageServers.java-analyzer.command", &json!(binary).to_string());

    let custom = |path: &str| json!({ "formatter": "custom", "formatterPath": path });
    let none = Value::Null;
    // The indent without and with 2 spaces chosen; `.editorconfig` and explicit server settings win.
    for (java, own, indents) in [
        (json!({}), &none, ["    ", "  "]),
        (json!({ "formatter": "intellij" }), &none, ["    ", "  "]),
        (json!({ "formatter": "intellij", "tabSize": 3, "indent": 3 }), &none, ["   ", "  "]),
        (custom("spaces.xml"), &none, ["   ", "  "]),
        (custom("tabs.xml"), &none, ["\t", "  "]),
        (custom("tabs.xml"), &json!({ "format": { "indent_style": "space", "indent_size": 5 } }), ["     ", "     "]),
        (json!({}), &none, ["    ", "  "]),
    ] {
        set(&host, JAVA, &java.to_string());
        set(&host, "languageServers.java-analyzer.settings", &own.to_string());
        host.project("main").unwrap().lsp.reconfigure().await;
        for (chosen, indent) in [(false, indents[0]), (true, indents[1])] {
            for (file, indent) in files.iter().zip([indent, " "]) {
                let expected = format!("\n{indent}void f() {{\n{indent}{indent}g();\n{indent}}}\n");
                let mut last = None;
                for _ in 0..120 {
                    last = reformatted(&host, file, source, request(chosen)).await.ok();
                    if last.as_ref().is_some_and(|text| text.contains(&expected)) {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(250)).await;
                }
                assert!(
                    last.as_ref().is_some_and(|t| t.contains(&expected)),
                    "{java} {own} {chosen} {file:?}: {last:?}"
                );
            }
        }
    }
    host.close_project("main");
}

async fn reformatted(host: &Host, file: &Path, source: &str, options: FormatOptions) -> ide_core::IdeResult<String> {
    let doc = ops::doc::doc_open(host, "main", file.to_path_buf()).await.unwrap().id;
    let edits = ops::lsp::lsp_format(host, "main", doc, None, options).await?;
    let mut formatted = ide_text::Document::new(source);
    formatted.apply_edits(&edits).unwrap();
    Ok(formatted.text())
}
