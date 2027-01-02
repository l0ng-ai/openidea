//! java-analyzer is started with the project encoding of File Encodings, and started again when
//! that encoding changes.
use crate::common;

use ide_core::{IdeEvent, RequestId, event::ServerStatus};
use ide_host::{Host, HostConfig, ops};
use ide_jsonrpc::{Handler, Peer};
use ide_workspace::settings::SettingsScope;
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

/// A java-analyzer that records the root and the `encoding` option of each start.
#[derive(Default)]
pub(crate) struct Analyzer {
    pub(crate) starts: Mutex<Vec<(PathBuf, Value)>>,
    /// The `workspaceFolders` of the last start.
    pub(crate) folders: Mutex<Value>,
    /// The answer to `workspace/willRenameFiles`: an edit, "error", "late" (after the IDE gave up),
    /// an answer in an array: withdrawn once, then given; or `{ "package", "skip" }`: that package
    /// for the moved files, except one, where the text the server has says.
    pub(crate) rename_edit: Mutex<Value>,
    /// How many times it was asked.
    pub(crate) renames: Mutex<usize>,
    /// The text of the open documents, by URI.
    pub(crate) texts: Mutex<BTreeMap<String, String>>,
    /// The settings of each `workspace/didChangeConfiguration`.
    pub(crate) configurations: Mutex<Vec<Value>>,
    /// The options of each `textDocument/formatting`.
    pub(crate) formats: Mutex<Vec<Value>>,
    /// The bodies of the notifications shown to the user.
    pub(crate) notices: Mutex<Vec<String>>,
}

impl Analyzer {
    /// Reads files that aren't open in an encoding the IDE doesn't know about.
    fn package_edits(&self, moved: &Value, package: &str, skip: &str) -> Value {
        let mut files = Vec::new();
        for file in moved["files"].as_array().unwrap() {
            let path = url::Url::parse(file["oldUri"].as_str().unwrap()).unwrap().to_file_path().unwrap();
            match std::fs::read_dir(&path) {
                Ok(entries) => files.extend(entries.map(|e| e.unwrap().path())),
                Err(_) => files.push(path),
            }
        }
        let texts = self.texts.lock();
        let mut changes = serde_json::Map::new();
        for file in files.iter().filter(|f| f.extension().is_some_and(|e| e == "java") && !f.ends_with(skip)) {
            let uri = url::Url::from_file_path(file).unwrap().to_string();
            let own = || std::fs::read(file).unwrap().iter().map(|b| char::from(*b)).collect();
            let text = texts.get(&uri).cloned().unwrap_or_else(own);
            let (line, first) = text.lines().enumerate().find(|(_, l)| l.contains("package ")).unwrap();
            let column = |text: &str| first[..first.find(text).unwrap()].encode_utf16().count();
            let (start, end) = (column("package ") + "package ".len(), column(";"));
            let range =
                json!({ "start": { "line": line, "character": start }, "end": { "line": line, "character": end } });
            changes.insert(uri, json!([{ "range": range, "newText": package }]));
        }
        json!({ "changes": changes })
    }
}

impl Handler for Analyzer {
    fn on_notification(&self, method: &str, p: Value) {
        let uri = || p["textDocument"]["uri"].as_str().unwrap().to_owned();
        let text = |v: &Value| v["text"].as_str().unwrap().to_owned();
        let mut texts = self.texts.lock();
        match method {
            "textDocument/didOpen" => assert_eq!(texts.insert(uri(), text(&p["textDocument"])), None, "opened twice"),
            "textDocument/didChange" => drop(texts.insert(uri(), text(&p["contentChanges"][0]))),
            "workspace/didChangeConfiguration" => self.configurations.lock().push(p["settings"].clone()),
            "textDocument/didClose" => assert!(texts.remove(&uri()).is_some(), "closed twice"),
            _ => {}
        }
    }
    fn on_request(&self, method: &str, p: Value) -> Result<Value, (i64, String)> {
        Ok(match method {
            "initialize" => {
                let root = p["rootPath"].as_str().unwrap().into();
                *self.folders.lock() = p["workspaceFolders"].clone();
                self.starts.lock().push((root, p["initializationOptions"]["encoding"].clone()));
                let filters = json!({ "filters": [{ "pattern": { "glob": "**" } }] });
                json!({ "capabilities": {
                    "textDocumentSync": 1,
                    "documentFormattingProvider": true,
                    "workspace": { "fileOperations": { "willRename": filters } },
                } })
            }
            "textDocument/formatting" => {
                self.formats.lock().push(p["options"].clone());
                Value::Null
            }
            "workspace/willRenameFiles" => {
                *self.renames.lock() += 1;
                let mut answer = self.rename_edit.lock();
                if let Some(edit) = answer.get(0).cloned() {
                    *answer = edit;
                    return Err((-32801, "content modified".into()));
                }
                let answer = answer.clone();
                if let Some(package) = answer["package"].as_str() {
                    return Ok(self.package_edits(&p, package, answer["skip"].as_str().unwrap_or("-")));
                }
                match answer.as_str() {
                    Some("error") => return Err((-32603, "cannot rename".into())),
                    Some(_) => std::thread::sleep(Duration::from_secs(12)),
                    None => {}
                }
                answer
            }
            _ => Value::Null,
        })
    }
}

pub(crate) async fn eventually(what: &str, mut f: impl FnMut() -> bool) {
    for _ in 0..500 {
        if f() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("timed out waiting for {what}");
}

pub(crate) fn java_project(dir: &Path) -> PathBuf {
    std::fs::create_dir_all(dir).unwrap();
    std::fs::write(dir.join("pom.xml"), "<project/>").unwrap();
    let file = dir.join("Main.java");
    std::fs::write(&file, "class Main {}\n").unwrap();
    file
}

/// Opens `root` in window `main`, its Java files served by the returned server.
pub(crate) async fn open(base: &Path, root: &Path, trusted: &[&Path]) -> (Arc<Host>, Arc<Analyzer>) {
    let analyzer = Arc::new(Analyzer::default());
    let shown = analyzer.clone();
    let host = Arc::new(Host::new(HostConfig {
        sink_for: Box::new(move |_| {
            let shown = shown.clone();
            Arc::new(move |e: IdeEvent| {
                if let IdeEvent::Notify { body: Some(body), .. } = e {
                    shown.notices.lock().push(body);
                }
            })
        }),
        ..common::host_config(base)
    }));
    for path in trusted {
        host.set_project_trust(path, true, false).await.unwrap();
    }
    host.open_project("main", root).unwrap();
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let state = analyzer.clone();
    tokio::spawn(async move {
        let mut peers = Vec::<Peer>::new();
        while let Ok((stream, _)) = listener.accept().await {
            let (r, w) = stream.into_split();
            peers.push(Peer::connect(r, w, state.clone()));
        }
    });
    let cfg: ide_language::LanguageServerConfig = toml::from_str(&format!(
        "name='java-analyzer'\ncommand='no-process-required'\nconnect='127.0.0.1:{port}'\nroot-markers=['pom.xml','build.gradle']"
    ))
    .unwrap();
    host.project("main").unwrap().lsp.set_servers_hook(Box::new(move |language, _| {
        // Another language has a server of its own, which isn't there.
        if language.as_str() == "java" { vec![cfg.clone()] } else { Vec::new() }
    }));
    (host, analyzer)
}

pub(crate) async fn open_file(host: &Host, file: &Path) {
    let doc = ops::doc::doc_open(host, "main", file.to_path_buf()).await.unwrap().id;
    let project = host.project("main").unwrap();
    let text = project.documents.snapshot(doc).unwrap().text;
    project.lsp.did_open(doc, file, &ide_core::LanguageId::new("java"), 0, &text);
}

pub(crate) fn set(host: &Host, key: &str, value: &str) {
    ops::project::set_settings(host, "main", SettingsScope::Project, key, value).unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn only_a_changed_project_encoding_starts_java_analyzer_again() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let app = base.join("app");
    let file = java_project(&app);
    let (host, analyzer) = open(&base, &app, &[&app]).await;
    let encodings = || analyzer.starts.lock().iter().map(|(_, encoding)| encoding.clone()).collect::<Vec<_>>();
    let ready = || host.project("main").unwrap().lsp.servers().iter().all(|s| s.status == ServerStatus::Ready);

    open_file(&host, &file).await;
    eventually("the first start", || encodings() == [Value::Null] && ready()).await;

    set(&host, "editor.encodings.project", r#""gbk""#);
    eventually("a start with the new encoding", || encodings() == [Value::Null, json!("gbk")] && ready()).await;

    // Neither the same encoding again, the other encodings nor another editor setting.
    set(&host, "editor.encodings.project", r#""GBK""#);
    set(&host, "editor.encodings.global", r#""big5""#);
    set(&host, "editor.encodings.properties", r#""big5""#);
    set(&host, "editor.codeStyle.hardWrapAt", "100");
    host.project("main").unwrap().lsp.reconfigure().await;
    assert_eq!(encodings(), [Value::Null, json!("gbk")]);

    set(&host, "editor.encodings.project", r#""utf-8""#);
    eventually("a start without an encoding", || encodings() == [Value::Null, json!("gbk"), Value::Null]).await;
    host.close_project("main");
}

/// Members of a workspace window: a java-analyzer of one member takes that member's encoding; the
/// one the Maven members share has a single `encoding`, the window's.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_shared_java_analyzer_takes_the_windows_encoding() {
    for shared in [false, true] {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let (window, a, b) = (base.join("window"), base.join("a"), base.join("b"));
        std::fs::create_dir_all(&window).unwrap();
        let file = java_project(&a);
        java_project(&b);
        if !shared {
            std::fs::remove_file(b.join("pom.xml")).unwrap();
        }
        for (dir, encoding) in [(&window, "big5"), (&a, "gbk"), (&b, "shift_jis")] {
            std::fs::create_dir_all(dir.join(".openidea")).unwrap();
            let settings = format!("[editor.encodings]\nproject = \"{encoding}\"\n");
            std::fs::write(dir.join(".openidea/settings.toml"), settings).unwrap();
        }
        ide_workspace::workspace::Workspace::save(&window, "window", vec![a.clone(), b.clone()], true).unwrap();
        let (host, analyzer) = open(&base, &window, &[&window, &a, &b]).await;
        open_file(&host, &file).await;
        let expected = if shared { (window, json!("big5")) } else { (a, json!("gbk")) };
        eventually("the start", || !analyzer.starts.lock().is_empty()).await;
        assert_eq!(*analyzer.starts.lock(), [expected]);
        host.close_project("main");
    }
}

/// The real server: `JAVA_ANALYZER` names its executable (0.3.19 or later).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "needs java-analyzer"]
async fn hover_shows_the_comment_of_a_closed_gbk_source() {
    let binary = std::env::var("JAVA_ANALYZER").expect("JAVA_ANALYZER");
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let app = base.join("app");
    let sources = app.join("src/main/java/demo");
    std::fs::create_dir_all(&sources).unwrap();
    std::fs::write(
        app.join("pom.xml"),
        "<project><modelVersion>4.0.0</modelVersion><groupId>demo</groupId><artifactId>demo</artifactId><version>1</version></project>",
    )
    .unwrap();
    let service = "package demo;\npublic class Service {\n    /** 批量处理 */\n    public void run() {}\n}\n";
    std::fs::write(sources.join("Service.java"), encoding_rs::GBK.encode(service).0).unwrap();
    let batch = sources.join("Batch.java");
    std::fs::write(&batch, "package demo;\nclass Batch {\n    void go(Service s) { s.run(); }\n}\n").unwrap();

    let events = Arc::new(Mutex::new(Vec::new()));
    let sink = events.clone();
    let host = Arc::new(Host::new(HostConfig {
        sink_for: Box::new(move |_| {
            let events = sink.clone();
            Arc::new(move |e: IdeEvent| events.lock().push(e))
        }),
        ..common::host_config(&base)
    }));
    host.set_project_trust(&app, true, false).await.unwrap();
    host.open_project("main", &app).unwrap();
    set(&host, "languageServers.java-analyzer.command", &json!(binary).to_string());
    let doc = ops::doc::doc_open(&host, "main", batch).await.unwrap().id;
    let hover = async |expected: &str| {
        let mut last = String::new();
        for _ in 0..120 {
            let pos = ide_core::text::Pos { line: 2, col: 28 };
            if let Ok(Some(hover)) = ops::lsp::lsp_hover(&host, "main", RequestId::next(), doc, pos).await {
                last = format!("{hover:?}");
                if last.contains(expected) {
                    return;
                }
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        panic!("no {expected:?} in the hover: {last}; {:?}", events.lock());
    };
    // Nothing configured: java-analyzer reads the file as UTF-8.
    hover("\u{fffd}").await;
    set(&host, "editor.encodings.project", r#""gbk""#);
    hover("批量处理").await;
    host.close_project("main");
}
