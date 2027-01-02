//! Code Style › Java › Hard wrap at reaches java-analyzer, which wraps long lines there.
use crate::common;
use crate::java_analyzer_encoding::{eventually, java_project, open, open_file, set};

use ide_core::event::ServerStatus;
use ide_host::{Host, ops};
use ide_lsp::types::FormatOptions;
use serde_json::{Value, json};
use std::{path::Path, sync::Arc, time::Duration};

const JAVA: &str = "editor.codeStyle.languages.java";

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_running_java_analyzer_gets_the_java_hard_wrap() {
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

    // Not sent: java-analyzer wraps nothing by default, and this one always has a value.
    set(&host, "editor.codeStyle.hardWrapAt", "90");
    host.project("main").unwrap().lsp.reconfigure().await;
    let mut expected = Vec::new();
    for (java, width) in
        [(r#"{"hardWrapAt":100}"#, json!(100)), (r#"{"hardWrapAt":160}"#, json!(160)), ("{}", Value::Null)]
    {
        set(&host, JAVA, java);
        host.project("main").unwrap().lsp.reconfigure().await;
        expected.push(width);
        let sent = || {
            let mut widths: Vec<_> =
                analyzer.configurations.lock().iter().map(|s| s["format"]["max_line_length"].clone()).collect();
            widths.dedup();
            // What the start itself sent.
            widths.into_iter().skip_while(Value::is_null).collect::<Vec<_>>()
        };
        eventually(&format!("{expected:?}"), || sent() == expected).await;
    }
    assert_eq!(analyzer.starts.lock().len(), 1);
    host.close_project("main");
}

/// The real server: `JAVA_ANALYZER` names its executable. Three projects side by side, two of them with
/// a width in `.editorconfig`.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "needs java-analyzer"]
async fn reformat_wraps_at_the_java_hard_wrap_where_editorconfig_names_no_width() {
    let binary = std::env::var("JAVA_ANALYZER").expect("JAVA_ANALYZER");
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let window = base.join("window");
    let line = r#"        convert(name, file.getAbsolutePath() + File.separator + name + ".json", target + File.separator + name + ".bin");"#;
    assert_eq!(line.len(), 121);
    let source = format!("class Main {{\n    void f() {{\n{line}\n    }}\n}}\n");
    let files = [("a", Some(80)), ("b", Some(160)), ("c", None)].map(|(name, width)| {
        let file = java_project(&window.join(name));
        std::fs::write(&file, &source).unwrap();
        if let Some(width) = width {
            let config = format!("root = true\n[*.java]\nmax_line_length = {width}\n");
            std::fs::write(window.join(name).join(".editorconfig"), config).unwrap();
        }
        file
    });
    let host = Arc::new(Host::new(common::host_config(&base)));
    host.set_project_trust(&window, true, false).await.unwrap();
    host.open_project("main", &window).unwrap();
    set(&host, "languageServers.java-analyzer.command", &json!(binary).to_string());

    // The longest line of each project's file; 79 and 57 are the last break before 80 or 100, and 60.
    let steps = [
        ("{}", [79, 121, 121]),
        (r#"{"hardWrapAt":100}"#, [79, 121, 79]),
        (r#"{"hardWrapAt":60}"#, [79, 121, 57]),
        (r#"{"hardWrapAt":160}"#, [79, 121, 121]),
        (r#"{"hardWrapAt":100}"#, [79, 121, 79]),
        ("{}", [79, 121, 121]),
    ];
    for (java, widths) in steps {
        set(&host, JAVA, java);
        host.project("main").unwrap().lsp.reconfigure().await;
        for (file, width) in files.iter().zip(widths) {
            let mut last = longest_line(&host, file, &source).await;
            for _ in 0..240 {
                if last.as_ref().is_ok_and(|longest| *longest == width) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(250)).await;
                last = longest_line(&host, file, &source).await;
            }
            println!("{java} {}: {last:?}", file.strip_prefix(&window).unwrap().display());
            assert!(last.as_ref().is_ok_and(|longest| *longest == width), "{java} {file:?}: {last:?}, not {width}");
        }
    }
    host.close_project("main");
}

async fn longest_line(host: &Host, file: &Path, source: &str) -> ide_core::IdeResult<usize> {
    let doc = ops::doc::doc_open(host, "main", file.to_path_buf()).await.unwrap().id;
    let options = FormatOptions {
        tab_size: 4,
        insert_spaces: true,
        on_save: false,
        tool: None,
        lsp_only: false,
        indent_chosen: false,
    };
    let edits = ops::lsp::lsp_format(host, "main", doc, None, options).await?;
    let mut formatted = ide_text::Document::new(source);
    formatted.apply_edits(&edits).unwrap();
    Ok(formatted.text().lines().map(str::len).max().unwrap())
}
