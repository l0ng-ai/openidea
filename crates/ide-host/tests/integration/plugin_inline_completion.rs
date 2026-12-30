//! Inline completion (ghost text): the language servers' variants and every
//! plugin's are one list (API 1.26 `inline-suggestions-provider` gives several
//! per plugin), and a late plugin does not hold back the servers' variants.
use crate::common;

use ide_core::{Pos, RequestId};
use ide_host::plugins::{Consent, HostWorkspace, PluginHost, set_editor_providers};
use ide_host::{Host, HostConfig, ops};
use ide_jsonrpc::{Handler, Peer};
use ide_plugin::{Invocation, Limits};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};
use std::{path::Path, sync::Arc};

fn fixture() -> std::path::PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/ai-completion")
}

/// A language server for plain text answering inline completion with `items`.
struct Server {
    items: Mutex<Value>,
}

impl Handler for Server {
    fn on_notification(&self, _: &str, _: Value) {}
    fn on_request(&self, method: &str, _: Value) -> Result<Value, (i64, String)> {
        Ok(match method {
            "initialize" => json!({"capabilities": {
                "textDocumentSync": {"openClose": true, "change": 1},
                "inlineCompletionProvider": {}
            }}),
            "textDocument/inlineCompletion" => json!({"items": self.items.lock().clone()}),
            _ => Value::Null,
        })
    }
}

/// The plugin's completion endpoint: `body` after `delay` milliseconds.
fn endpoint(body: &'static str, delay: Arc<AtomicU64>) -> u16 {
    use std::io::{BufRead, BufReader, Read, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let delay = delay.clone();
            std::thread::spawn(move || {
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut len = 0;
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap_or(0) == 0 || line == "\r\n" {
                        break;
                    }
                    if let Some(v) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                        len = v.trim().parse().unwrap_or(0);
                    }
                }
                let _ = reader.read_exact(&mut vec![0; len]);
                std::thread::sleep(Duration::from_millis(delay.load(Ordering::SeqCst)));
                let mut stream = stream;
                let _ = write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
            });
        }
    });
    port
}

#[tokio::test(flavor = "multi_thread")]
async fn the_servers_and_plugins_variants_are_one_list() {
    let _providers = crate::common::editor_providers_guard();
    let tmp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(tmp.path()).unwrap().join("project");
    std::fs::create_dir(&root).unwrap();
    let host =
        Arc::new(Host::new(HostConfig { local_data_dir: tmp.path().join("local"), ..common::host_config(tmp.path()) }));
    host.open_project("main", &root).unwrap();
    ops::project::project_trust_set(&host, root.clone(), true, false).await.unwrap();

    let p = Arc::new(
        PluginHost::new(tmp.path().join("plugins"), Arc::new(|_: Option<&str>, _| {}), Limits::default()).unwrap(),
    );
    p.install_from_dir(&fixture(), &Consent::all()).unwrap();
    p.set_workspace(Some(Arc::new(HostWorkspace(Arc::downgrade(&host)))));
    set_editor_providers(Some(&p));
    let delay = Arc::new(AtomicU64::new(0));
    let port = endpoint(r#"{"choices":[{"text":"b"},{"text":"c"}]}"#, delay.clone());
    p.run_command(
        "test.ai-completion",
        "set-endpoint",
        Some(&format!("http://localhost:{port}")),
        Invocation::default(),
    )
    .unwrap();

    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let lsp_port = listener.local_addr().unwrap().port();
    let server = Arc::new(Server { items: Mutex::new(json!([{"insertText": "a"}, {"insertText": "b"}])) });
    let peers = Arc::new(Mutex::new(Vec::<Peer>::new()));
    let (accepted, state) = (peers.clone(), server.clone());
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let (r, w) = stream.into_split();
            accepted.lock().push(Peer::connect(r, w, state.clone()));
        }
    });
    let cfg: ide_language::LanguageServerConfig =
        toml::from_str(&format!("name='text-server'\ncommand='no-process-required'\nconnect='127.0.0.1:{lsp_port}'"))
            .unwrap();
    host.project("main").unwrap().lsp.set_servers_hook(Box::new(move |_, _| vec![cfg.clone()]));

    let path = root.join("a.txt");
    std::fs::write(&path, "let x = ").unwrap();
    let doc = ops::doc::doc_open(&host, "main", path).await.unwrap();
    let mut request = 0;
    let mut ask = async || {
        request += 1;
        let started = Instant::now();
        let items = ops::lsp::lsp_inline_completion(&host, "main", RequestId(request), doc.id, Pos::new(0, 8), false)
            .await
            .unwrap();
        (items.into_iter().map(|i| i.insert_text).collect::<Vec<_>>(), started.elapsed())
    };

    // The servers' variants, then the plugin's two (its "b" is already listed).
    assert_eq!(ask().await.0, ["a", "b", "c"]);

    // A late plugin: the servers' variants after a short grace, not after the plugin.
    delay.store(3_000, Ordering::SeqCst);
    let (items, took) = ask().await;
    assert_eq!(items, ["a", "b"]);
    assert!(took < Duration::from_secs(2), "{took:?}");

    // The servers have nothing: the plugin is waited for.
    delay.store(300, Ordering::SeqCst);
    *server.items.lock() = json!([]);
    assert_eq!(ask().await.0, ["b", "c"]);

    // `.noai` in the project root suppresses inline completion live; removing it restores it.
    std::fs::write(root.join(ide_core::ai_policy::NOAI_FILE), "").unwrap();
    assert!(ask().await.0.is_empty());
    std::fs::remove_file(root.join(ide_core::ai_policy::NOAI_FILE)).unwrap();
    assert_eq!(ask().await.0, ["b", "c"]);

    // The global AI switch suppresses inline completion too, without a restart.
    let global = ide_workspace::SettingsScope::Global;
    host.global_settings.set(global, "ai.enabled", json!(false)).unwrap();
    assert!(ask().await.0.is_empty());
    host.global_settings.set(global, "ai.enabled", json!(true)).unwrap();
    assert_eq!(ask().await.0, ["b", "c"]);

    set_editor_providers(None);
}

/// Cut short, ghost text would insert only part of what the plugin suggested.
#[test]
fn a_suggestion_over_the_limit_is_left_out_not_cut() {
    let tmp = tempfile::tempdir().unwrap();
    let p = PluginHost::new(tmp.path().join("plugins"), Arc::new(|_: Option<&str>, _| {}), Limits::default()).unwrap();
    p.install_from_dir(&fixture(), &Consent::all()).unwrap();
    let (fits, over) = ("a".repeat(64 << 10), "b".repeat((64 << 10) + 1));
    // Nine suggestions: the one left out doesn't let the ninth in, past the eight that count.
    let texts = [over, fits].into_iter().chain((1..=7).map(|n| n.to_string()));
    let body = json!({"choices": texts.map(|t| json!({"text": t})).collect::<Vec<_>>()}).to_string();
    let port = endpoint(body.leak(), Arc::default());
    p.run_command(
        "test.ai-completion",
        "set-endpoint",
        Some(&format!("http://localhost:{port}")),
        Invocation::default(),
    )
    .unwrap();
    let doc = ide_plugin::ProviderDocument {
        path: tmp.path().join("a.txt"),
        language: "text".into(),
        version: 1,
        text: "let x = ".into(),
    };
    let items = p.provide_inline_completion(&doc, Pos::new(0, 8), &ide_core::CancellationToken::new());
    let texts: Vec<_> = items.iter().map(|(_, s)| (&s.insert_text[..1], s.insert_text.len())).collect();
    assert_eq!(texts, [("a", 64 << 10), ("1", 1), ("2", 1), ("3", 1), ("4", 1), ("5", 1), ("6", 1)]);
}
