//! `cargo bench -p ide-jsonrpc`: serializing and sending JSON-RPC messages.

use criterion::{Criterion, black_box, criterion_group, criterion_main};
use ide_jsonrpc::{Handler, NoopHandler, Peer};
use serde::Serialize;
use serde_json::{Value, json};
use std::sync::{Arc, mpsc};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DidChange {
    text_document: Versioned,
    content_changes: Vec<Change>,
}

#[derive(Serialize)]
struct Versioned {
    uri: String,
    version: i32,
}

#[derive(Serialize)]
struct Change {
    range: Range,
    text: String,
}

#[derive(Serialize)]
struct Range {
    start: Position,
    end: Position,
}

#[derive(Serialize)]
struct Position {
    line: u32,
    character: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DidOpen {
    text_document: Document,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Document {
    uri: String,
    language_id: &'static str,
    version: i32,
    text: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Item {
    label: String,
    kind: u8,
    detail: String,
    sort_text: String,
    insert_text: String,
}

const URI: &str = "file:///workspace/src/main/java/com/example/Service.java";

/// Source-like text, so quotes, backslashes and newlines are escaped about as often as in code.
fn document(bytes: usize) -> DidOpen {
    let mut text = String::with_capacity(bytes + 128);
    let mut line = 0;
    while text.len() < bytes {
        text.push_str(&format!("    var name{line} = \"value \\n {line}\"; // the user's entry\n"));
        line += 1;
    }
    text.truncate(bytes);
    DidOpen { text_document: Document { uri: URI.into(), language_id: "java", version: 1, text } }
}

fn keystroke() -> DidChange {
    let at = || Position { line: 120, character: 16 };
    DidChange {
        text_document: Versioned { uri: URI.into(), version: 7 },
        content_changes: vec![Change { range: Range { start: at(), end: at() }, text: "findUserByName(name)".into() }],
    }
}

fn items(count: usize) -> Vec<Item> {
    (0..count)
        .map(|i| Item {
            label: format!("findUserByName{i}"),
            kind: 2,
            detail: format!("com.example.UserRepository.findUserByName{i}(String)"),
            sort_text: format!("{i:08}"),
            insert_text: format!("findUserByName{i}(${{1:name}})"),
        })
        .collect()
}

fn prepare<P: Serialize>(c: &mut Criterion, id: &str, method: &str, params: &P) {
    assert!(Peer::prepare_notify(method, params).is_ok());
    c.bench_function(id, |b| b.iter(|| Peer::prepare_notify(method, black_box(params)).unwrap()));
}

/// Reports each notification and echoes each request.
struct Server(mpsc::Sender<usize>);

impl Handler for Server {
    fn on_notification(&self, _: &str, params: Value) {
        let text = params["textDocument"]["text"].as_str().map_or(0, str::len);
        let _ = self.0.send(text);
    }

    fn on_request(&self, _: &str, params: Value) -> Result<Value, (i64, String)> {
        Ok(params)
    }
}

fn transport(c: &mut Criterion) {
    let text_1mb = document(1 << 20);
    let items_10k = items(10_000);
    prepare(c, "jsonrpc/prepare_notify/small", "textDocument/didChange", &keystroke());
    prepare(c, "jsonrpc/prepare_notify/text_1mb", "textDocument/didOpen", &text_1mb);
    prepare(c, "jsonrpc/prepare_notify/text_5mb", "textDocument/didOpen", &document(5 << 20));
    prepare(c, "jsonrpc/prepare_notify/items_10k", "textDocument/completion", &items_10k);

    let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
    let _runtime = runtime.enter();
    let (near, far) = tokio::io::duplex(1 << 20);
    let (near_read, near_write) = tokio::io::split(near);
    let (far_read, far_write) = tokio::io::split(far);
    let (seen, received) = mpsc::channel();
    let client = Peer::connect(near_read, near_write, Arc::new(NoopHandler));
    let _server = Peer::connect(far_read, far_write, Arc::new(Server(seen)));

    let notify = || {
        client.notify("textDocument/didOpen", black_box(&text_1mb)).unwrap();
        received.recv().unwrap()
    };
    assert_eq!(notify(), 1 << 20);
    c.bench_function("jsonrpc/roundtrip/notify_text_1mb", |b| b.iter(notify));

    let echo = || {
        let request = client.request::<_, Value>("echo", black_box(&items_10k), None);
        runtime.block_on(request).unwrap()
    };
    assert_eq!(echo(), json!(items_10k));
    c.bench_function("jsonrpc/roundtrip/echo_items_10k", |b| b.iter(echo));
}

criterion_group!(benches, transport);
criterion_main!(benches);
