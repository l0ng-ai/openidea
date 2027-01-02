//! Protocol tests against in-memory mock language servers.

use ide_core::event::{LspRefreshKind, ServerStatus};
use ide_core::{
    CancellationToken, DocId, FileEdit, IdeEvent, LanguageId, Pos, Range, ServerId, Severity, TaskId, WorkspaceEdit,
};
use ide_jsonrpc::{Handler, NoopHandler, Peer};
use ide_language::{LanguageConfig, LanguageRegistry, LanguageServerConfig};
use ide_lsp::types::*;
use ide_lsp::{KotlinDebugServer, KotlinDebugUnavailable, LaunchError, Launcher, LspManager};
use ide_text::AppliedChange;
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Duration;

// ------------------------------------------------------------------ mock server

#[derive(Default)]
struct MockState {
    caps: Mutex<Value>,
    missing: std::sync::atomic::AtomicBool,
    omit_server_info: std::sync::atomic::AtomicBool,
    version: Mutex<Option<&'static str>>,
    binary: Mutex<Option<PathBuf>>,
    launches: AtomicUsize,
    notifications: Mutex<Vec<(String, Value)>>,
    requests: Mutex<Vec<(String, Value)>>,
    /// Arguments of each `workspace/executeCommand` as they arrive; `requests` are handled in parallel.
    commands: Mutex<Vec<Value>>,
    /// The launch (1-based) that served each `workspace/executeCommand`, with the command.
    commands_by_launch: Mutex<Vec<(usize, String)>>,
    hovers_by_launch: Mutex<Vec<usize>>,
    definitions_by_launch: Mutex<Vec<usize>>,
    /// uri → text as reconstructed by the mock from didOpen/didChange.
    docs: Mutex<HashMap<String, String>>,
    responses: Mutex<HashMap<String, Value>>,
    errors: Mutex<HashMap<String, (i64, String)>>,
    /// Computes a response from the request and the open documents (before `responses`).
    responder: Mutex<Option<Responder>>,
    /// Holds the handling of notifications of this method until the gate opens.
    held: Mutex<Option<(String, Arc<Gate>)>>,
    initialize_gate: Mutex<Option<Arc<Gate>>>,
    launch_gate: Mutex<Option<Arc<Gate>>>,
    peer: Mutex<Option<Peer>>,
}

type Responder = Arc<dyn Fn(&MockState, &str, &Value) -> Option<Value> + Send + Sync>;

impl MockState {
    fn notified(&self, method: &str) -> Vec<Value> {
        self.notifications.lock().iter().filter(|(m, _)| m == method).map(|(_, p)| p.clone()).collect()
    }
    fn requested(&self, method: &str) -> Vec<Value> {
        self.requests.lock().iter().filter(|(m, _)| m == method).map(|(_, p)| p.clone()).collect()
    }
    fn respond(&self, method: &str, v: Value) {
        self.responses.lock().insert(method.to_owned(), v);
    }
    fn peer(&self) -> Peer {
        self.peer.lock().clone().expect("server running")
    }
}

fn utf16_to_byte(text: &str, line: u64, col: u64) -> usize {
    let mut offset = 0;
    for (i, l) in text.split('\n').enumerate() {
        if i as u64 == line {
            let mut units = 0u64;
            for (b, c) in l.char_indices() {
                if units >= col {
                    return offset + b;
                }
                units += c.len_utf16() as u64;
            }
            return offset + l.len();
        }
        offset += l.len() + 1;
    }
    text.len()
}

type MockConnection = Mutex<Option<Peer>>;

struct MockHandler(Arc<MockState>, std::sync::Weak<MockConnection>, usize);

impl Handler for MockHandler {
    fn normalize_incoming(&self, message: &mut Value) {
        if message["method"] == "workspace/executeCommand" {
            self.0.commands.lock().push(message["params"]["arguments"].clone());
        }
    }

    fn on_notification(&self, method: &str, params: Value) {
        let s = &self.0;
        let held = s.held.lock().clone();
        if let Some((m, gate)) = held
            && m == method
        {
            gate.hold();
        }
        // Held throughout: a test that sees the effect (a document, the peer gone) also sees the record.
        let mut log = s.notifications.lock();
        let uri = params["textDocument"]["uri"].as_str().unwrap_or_default().to_owned();
        match method {
            "textDocument/didOpen" => {
                s.docs.lock().insert(uri, params["textDocument"]["text"].as_str().unwrap().to_owned());
            }
            "textDocument/didChange" => {
                let mut docs = s.docs.lock();
                let text = docs.get_mut(&uri).expect("didChange before didOpen");
                for change in params["contentChanges"].as_array().unwrap() {
                    let new = change["text"].as_str().unwrap();
                    match change.get("range") {
                        Some(r) => {
                            let a = utf16_to_byte(
                                text,
                                r["start"]["line"].as_u64().unwrap(),
                                r["start"]["character"].as_u64().unwrap(),
                            );
                            let b = utf16_to_byte(
                                text,
                                r["end"]["line"].as_u64().unwrap(),
                                r["end"]["character"].as_u64().unwrap(),
                            );
                            text.replace_range(a..b, new);
                        }
                        None => *text = new.to_owned(),
                    }
                }
            }
            "textDocument/didClose" => {
                s.docs.lock().remove(&uri);
            }
            "exit" => {
                if let Some(connection) = self.1.upgrade()
                    && let Some(peer) = connection.lock().take()
                {
                    peer.kill();
                }
                let mut latest = s.peer.lock();
                if latest.as_ref().is_some_and(Peer::is_closed) {
                    *latest = None;
                }
            }
            _ => {}
        }
        log.push((method.to_owned(), params));
    }

    fn on_request(&self, method: &str, params: Value) -> Result<Value, (i64, String)> {
        let s = &self.0;
        s.requests.lock().push((method.to_owned(), params.clone()));
        if method == "workspace/executeCommand" {
            s.commands_by_launch.lock().push((self.2, params["command"].as_str().unwrap_or_default().to_owned()));
        } else if method == "textDocument/hover" {
            s.hovers_by_launch.lock().push(self.2);
        } else if method == "textDocument/definition" {
            s.definitions_by_launch.lock().push(self.2);
        }
        match method {
            "initialize" => {
                let gate = s.initialize_gate.lock().take();
                if let Some(gate) = gate {
                    gate.hold();
                }
                if let Some(error) = s.errors.lock().get("initialize").cloned() {
                    return Err(error);
                }
                let mut result = json!({ "capabilities": s.caps.lock().clone() });
                if !s.omit_server_info.load(Ordering::SeqCst) {
                    result["serverInfo"] = json!({ "name": "mock", "version": *s.version.lock() });
                }
                Ok(result)
            }
            "shutdown" => Ok(Value::Null),
            _ => {
                if let Some(error) = s.errors.lock().get(method).cloned() {
                    return Err(error);
                }
                let responder = s.responder.lock().clone();
                if let Some(v) = responder.and_then(|f| f(s, method, &params)) {
                    // A responder answers with an error as `{ "$error": [code, message] }`.
                    if let Some(e) = v.get("$error") {
                        return Err((e[0].as_i64().unwrap(), e[1].as_str().unwrap().to_owned()));
                    }
                    return Ok(v);
                }
                Ok(s.responses.lock().get(method).cloned().unwrap_or(Value::Null))
            }
        }
    }
}

#[derive(Default)]
struct MockLauncher {
    servers: Mutex<HashMap<String, Arc<MockState>>>,
    connections: Mutex<Vec<Arc<MockConnection>>>,
}

impl MockLauncher {
    fn state(&self, name: &str) -> Arc<MockState> {
        self.servers.lock().entry(name.to_owned()).or_default().clone()
    }
}

impl Launcher for MockLauncher {
    fn launch_resolved(
        &self,
        config: &LanguageServerConfig,
        root: &Path,
        handler: Arc<dyn Handler>,
        on_stderr: Box<dyn Fn(String) + Send + Sync>,
        cancel: &ide_core::CancellationToken,
    ) -> Result<(Peer, Option<PathBuf>), LaunchError> {
        self.launch_cancellable(config, root, handler, on_stderr, cancel)
            .map(|peer| (peer, self.state(&config.name).binary.lock().clone()))
    }

    fn launch(
        &self,
        config: &LanguageServerConfig,
        _root: &Path,
        handler: Arc<dyn Handler>,
        _on_stderr: Box<dyn Fn(String) + Send + Sync>,
    ) -> Result<Peer, LaunchError> {
        let state = self.state(&config.name);
        if state.missing.load(Ordering::SeqCst) {
            let gate = state.launch_gate.lock().take();
            if let Some(gate) = gate {
                gate.hold();
            }
            return Err(LaunchError::Missing);
        }
        let launch = state.launches.fetch_add(1, Ordering::SeqCst) + 1;
        state.docs.lock().clear();
        let (client_io, server_io) = tokio::io::duplex(1 << 20);
        let (sr, sw) = tokio::io::split(server_io);
        let connection = Arc::new(Mutex::new(None));
        let server = Peer::connect(sr, sw, Arc::new(MockHandler(state.clone(), Arc::downgrade(&connection), launch)));
        *connection.lock() = Some(server.clone());
        self.connections.lock().push(connection);
        *state.peer.lock() = Some(server);
        let (cr, cw) = tokio::io::split(client_io);
        let client = Peer::connect(cr, cw, handler);
        let gate = state.launch_gate.lock().take();
        if let Some(gate) = gate {
            gate.hold();
        }
        Ok(client)
    }

    fn available(&self, config: &LanguageServerConfig, _root: &Path) -> bool {
        !self.state(&config.name).missing.load(Ordering::SeqCst)
    }
}

// ------------------------------------------------------------------ harness

fn incremental_caps() -> Value {
    json!({
        "textDocumentSync": { "openClose": true, "change": 2, "save": { "includeText": true } },
        "completionProvider": { "resolveProvider": true, "triggerCharacters": ["."] },
        "hoverProvider": true,
        "definitionProvider": true,
        "referencesProvider": true,
        "codeActionProvider": { "resolveProvider": true },
        "renameProvider": { "prepareProvider": true },
        "documentFormattingProvider": true,
        "executeCommandProvider": { "commands": ["mock.run"] },
        "semanticTokensProvider": { "legend": { "tokenTypes": ["function", "variable"], "tokenModifiers": ["declaration"] }, "full": true },
        "codeLensProvider": { "resolveProvider": true },
        "callHierarchyProvider": true,
        "inlayHintProvider": true
    })
}

struct Harness {
    _dir: tempfile::TempDir,
    root: PathBuf,
    mgr: Arc<LspManager>,
    launcher: Arc<MockLauncher>,
    events: Arc<Mutex<Vec<IdeEvent>>>,
    lang: LanguageId,
}

fn server_cfg(name: &str) -> LanguageServerConfig {
    LanguageServerConfig {
        name: name.into(),
        command: name.into(),
        args: vec![],
        env: Default::default(),
        requires_env: Vec::new(),
        root_markers: vec!["mock.toml".into()],
        require_root_marker: false,
        initialization_options: Some(toml::Value::Table(toml::toml! { flag = true nested = { deep = 1 } })),
        settings: None,
        install_hint: Some(format!("install {name}")),
        connect: None,
        fallback: false,
        replaces: Vec::new(),
        dynamic_documents: false,
        language_id: None,
        joins: None,
        files: Vec::new(),
        features: Vec::new(),
        code_action_kinds: Vec::new(),
        max_java: None,
        launch_error: None,
        tsserver_project: false,
        tsserver_project_extras: Default::default(),
        resync_on_configuration: false,
        ignored_progress_token_prefixes: vec![],
        display_name: None,
        pinned: None,
    }
}

fn harness(servers: &[(&str, Value)]) -> Harness {
    harness_with_fallbacks(servers, &[])
}

/// `fallbacks`: servers configured as alternatives to the ones listed before them.
fn harness_with_fallbacks(servers: &[(&str, Value)], fallbacks: &[&str]) -> Harness {
    harness_for("mock", "mk", servers, fallbacks)
}

fn harness_for(lang_id: &str, ext: &str, servers: &[(&str, Value)], fallbacks: &[&str]) -> Harness {
    harness_configured(lang_id, ext, servers, |cfg| cfg.fallback = fallbacks.contains(&cfg.name.as_str()))
}

/// `adjust` changes each server's configuration.
fn harness_configured(
    lang_id: &str,
    ext: &str,
    servers: &[(&str, Value)],
    adjust: impl Fn(&mut LanguageServerConfig),
) -> Harness {
    harness_languages(&[(lang_id, ext, servers)], adjust)
}

/// A language as `(id, extension, servers)`.
type MockLanguage<'a> = (&'a str, &'a str, &'a [(&'a str, Value)]);

/// Several languages; documents open as the first.
fn harness_languages(languages: &[MockLanguage<'_>], adjust: impl Fn(&mut LanguageServerConfig)) -> Harness {
    harness_languages_in(tempfile::tempdir().unwrap(), languages, adjust)
}

fn harness_languages_in(
    dir: tempfile::TempDir,
    languages: &[MockLanguage<'_>],
    adjust: impl Fn(&mut LanguageServerConfig),
) -> Harness {
    // Edits and references report canonical paths.
    let root = ide_core::canonicalize(dir.path()).unwrap();
    let configs = languages
        .iter()
        .map(|(lang_id, ext, servers)| LanguageConfig {
            id: LanguageId::new(*lang_id),
            name: "Mock".into(),
            extensions: vec![ext.to_string()],
            filenames: vec![],
            first_line: None,
            line_comment: None,
            block_comment: None,
            indent: None,
            ui_mode: None,
            framework_ui_modes: Vec::new(),
            framework_files: Vec::new(),
            formatter: None,
            scratch_template: None,
            injections: false,
            rainbow_brackets: Default::default(),
            editing: Default::default(),
            tree_sitter: None,
            language_servers: servers
                .iter()
                .map(|(n, _)| {
                    let mut cfg = server_cfg(n);
                    adjust(&mut cfg);
                    cfg
                })
                .collect(),
            debugger: None,
        })
        .collect();
    let registry = Arc::new(LanguageRegistry::from_configs(configs));
    let launcher = Arc::new(MockLauncher::default());
    for (name, caps) in languages.iter().flat_map(|(_, _, servers)| servers.iter()) {
        *launcher.state(name).caps.lock() = caps.clone();
    }
    let events = Arc::new(Mutex::new(Vec::new()));
    let sink = {
        let events = events.clone();
        Arc::new(move |e: IdeEvent| events.lock().push(e))
    };
    let mgr = LspManager::with_launcher(root.clone(), registry, sink, launcher.clone());
    Harness { _dir: dir, root, mgr, launcher, events, lang: LanguageId::new(languages[0].0) }
}

impl Harness {
    fn open(&self, name: &str, text: &str) -> (DocId, PathBuf) {
        let path = self.root.join(name);
        std::fs::write(&path, text).unwrap();
        let doc = DocId::next();
        self.mgr.did_open(doc, &path, &self.lang, 1, text);
        (doc, path)
    }

    fn statuses(&self, name: &str) -> Vec<ServerStatus> {
        self.events
            .lock()
            .iter()
            .filter_map(|e| match e {
                IdeEvent::LanguageServer { name: n, status, .. } if n == name => Some(*status),
                _ => None,
            })
            .collect()
    }

    /// Whether every instance of `name` was reported as removed from the server list.
    fn removed(&self, name: &str) -> bool {
        let events = self.events.lock();
        let ids: HashSet<ServerId> = events
            .iter()
            .filter_map(|e| match e {
                IdeEvent::LanguageServer { server, name: n, .. } if n == name => Some(*server),
                _ => None,
            })
            .collect();
        !ids.is_empty()
            && ids.iter().all(|id| {
                events.iter().any(|e| matches!(e, IdeEvent::LanguageServerRemoved { server } if server == id))
            })
    }

    async fn wait_status(&self, name: &str, status: ServerStatus) {
        eventually(|| self.statuses(name).last() == Some(&status)).await;
    }
}

/// Waits for `f`; the bound only keeps a broken test from hanging (machines under load are slow).
async fn eventually(mut f: impl FnMut() -> bool) {
    let deadline = std::time::Instant::now() + Duration::from_secs(30);
    while !f() {
        assert!(std::time::Instant::now() < deadline, "condition not reached in time");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// Holds mock request handlers until the test opens it.
#[derive(Default)]
struct Gate {
    entered: std::sync::atomic::AtomicBool,
    open: std::sync::atomic::AtomicBool,
}

impl Gate {
    /// Called from a handler: blocks until [`Gate::open`] (or a generous bound).
    fn hold(&self) {
        self.entered.store(true, Ordering::SeqCst);
        let deadline = std::time::Instant::now() + Duration::from_secs(30);
        while !self.open.load(Ordering::SeqCst) && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(1));
        }
    }
    fn entered(&self) -> bool {
        self.entered.load(Ordering::SeqCst)
    }
    fn open(&self) {
        self.open.store(true, Ordering::SeqCst);
    }
}

fn uri_of(path: &Path) -> String {
    ide_lsp::path_to_uri_string(path)
}

fn rng(l0: u32, c0: u32, l1: u32, c1: u32) -> Range {
    Range::new(Pos::new(l0, c0), Pos::new(l1, c1))
}

fn change(range: Range, text: &str) -> AppliedChange {
    AppliedChange { range, text: text.into() }
}

#[tokio::test(flavor = "multi_thread")]
async fn dart_file_watching_requires_an_explicit_registration() {
    for (language, extension, name, fallback) in
        [("dart", "dart", "dart", false), ("dart", "dart", "alternative-dart", true), ("java", "java", "jdtls", true)]
    {
        let h = harness_for(language, extension, &[(name, incremental_caps())], &[]);
        let (doc, _) = h.open(&format!("open.{extension}"), "x");
        h.wait_status(name, ServerStatus::Ready).await;
        let s = h.launcher.state(name);
        let path = h.root.join(format!("closed.{extension}"));
        let notify = || h.mgr.watched_files_changed(&[], std::slice::from_ref(&path), &[], &[]);
        notify();
        h.mgr.hover(doc, Pos::new(0, 0), Default::default()).await.unwrap();
        assert_eq!(s.notified("workspace/didChangeWatchedFiles").len(), usize::from(fallback), "{name}");
        s.peer()
            .request::<_, Value>(
                "client/registerCapability",
                json!({ "registrations": [{ "id": "watch", "method": "workspace/didChangeWatchedFiles", "registerOptions": { "watchers": [{ "globPattern": "**/*" }] } }] }),
                None,
            )
            .await
            .unwrap();
        notify();
        eventually(|| s.notified("workspace/didChangeWatchedFiles").len() == usize::from(fallback) + 1).await;
        s.peer()
            .request::<_, Value>(
                "client/unregisterCapability",
                json!({ "unregisterations": [{ "id": "watch", "method": "workspace/didChangeWatchedFiles" }] }),
                None,
            )
            .await
            .unwrap();
        notify();
        h.mgr.hover(doc, Pos::new(0, 0), Default::default()).await.unwrap();
        assert_eq!(s.notified("workspace/didChangeWatchedFiles").len(), usize::from(fallback) * 2 + 1, "{name}");
        h.mgr.shutdown_all().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn java_sources_changed_on_disk_send_the_open_files_to_jdtls_again() {
    let h = harness_for("java", "java", &[("jdtls", incremental_caps())], &[]);
    let (_, main) = h.open("Main.java", "class Main { String s = Helper.greet(); }");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    let s = h.launcher.state("jdtls");
    let resent = || {
        s.notified("textDocument/didChange")
            .iter()
            .filter(|v| v["textDocument"]["uri"] == uri_of(&main) && v["contentChanges"][0]["text"].is_string())
            .count()
    };
    // Another tool adds the class the open file refers to.
    let helper = h.root.join("Helper.java");
    h.mgr.watched_files_changed(std::slice::from_ref(&helper), &[], &[], &[]);
    eventually(|| s.notified("workspace/didChangeWatchedFiles").len() == 1).await;
    eventually(|| resent() == 1).await;
    // Files that are not Java sources leave the open files alone.
    h.mgr.watched_files_changed(&[], &[h.root.join("notes.txt")], &[], &[]);
    h.mgr.watched_files_changed(&[], &[h.root.join("pom.xml")], &[], &[]);
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(resent(), 1);
    h.mgr.shutdown_all().await;
}

// jdtls never rebinds a file opened before the Maven import to the imported project: its
// changes drop and its diagnostics go stale. ServiceReady reopens the open Java files.
#[tokio::test(flavor = "multi_thread")]
async fn java_files_open_before_the_import_are_reopened_when_it_finishes() {
    let h = harness_for("java", "java", &[("jdtls", incremental_caps())], &[]);
    let (_, main) = h.open("Main.java", "class Main { String s = Helper.greet(); }");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    let s = h.launcher.state("jdtls");
    let closed =
        || s.notified("textDocument/didClose").iter().filter(|v| v["textDocument"]["uri"] == uri_of(&main)).count();
    let opened =
        || s.notified("textDocument/didOpen").iter().filter(|v| v["textDocument"]["uri"] == uri_of(&main)).count();
    assert_eq!(closed(), 0);
    assert_eq!(opened(), 1);
    s.peer().notify("language/status", json!({"type": "ServiceReady", "message": "ServiceReady"})).unwrap();
    eventually(|| closed() == 1 && opened() == 2).await;
    // The reopen carries the buffer's current text and version.
    let reopen =
        s.notified("textDocument/didOpen").iter().rfind(|v| v["textDocument"]["uri"] == uri_of(&main)).unwrap().clone();
    assert_eq!(reopen["textDocument"]["text"], "class Main { String s = Helper.greet(); }");
    h.mgr.shutdown_all().await;
}

/// A project reload re-imports on jdtls through its command and on java-analyzer, which has none,
/// through the build files it watches, even when they did not change.
#[tokio::test(flavor = "multi_thread")]
async fn project_reload_reimports_on_jdtls_and_java_analyzer() {
    for name in ["jdtls", "java-analyzer"] {
        let h = harness_for("java", "java", &[(name, incremental_caps())], &[]);
        let pom = h.root.join("pom.xml");
        std::fs::write(&pom, "<project/>").unwrap();
        h.open("Main.java", "class Main {}");
        h.wait_status(name, ServerStatus::Ready).await;
        let s = h.launcher.state(name);

        h.mgr.java_analyzer_reimport(std::slice::from_ref(&pom));
        h.mgr.java_update_project_configs(std::slice::from_ref(&pom), None).await.unwrap();
        let watched = || s.notified("workspace/didChangeWatchedFiles");
        let updated = || s.notified("java/projectConfigurationsUpdate");
        if name == "jdtls" {
            eventually(|| updated().len() == 1).await;
            assert_eq!(updated()[0]["identifiers"], json!([{ "uri": uri_of(&pom) }]));
            assert!(watched().is_empty(), "{:?}", watched());
        } else {
            eventually(|| watched().len() == 1).await;
            assert_eq!(watched()[0]["changes"], json!([{ "uri": uri_of(&pom), "type": 2 }]));
            assert!(updated().is_empty(), "{:?}", updated());
        }
        h.mgr.shutdown_all().await;
    }
}

/// A server that announces `java-analyzer/gradleReload` runs Gradle once for a build, however
/// many modules it has; a Maven build is still re-imported through its changed files.
#[tokio::test(flavor = "multi_thread")]
async fn project_reload_reruns_gradle_on_a_server_that_announces_the_reload() {
    let mut caps = incremental_caps();
    caps["experimental"] = json!({ "java-analyzer/gradleReload": true });
    let h = harness_for("java", "java", &[("java-analyzer", caps)], &[]);
    let file = |path: &str| {
        let path = h.root.join(path);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, "").unwrap();
        path
    };
    file("settings.gradle.kts");
    let modules = [file("build.gradle.kts"), file("app/build.gradle.kts"), file("lib/build.gradle")];
    let pom = file("tool/pom.xml");
    h.open("Main.java", "class Main {}");
    h.wait_status("java-analyzer", ServerStatus::Ready).await;
    let s = h.launcher.state("java-analyzer");

    h.mgr.java_analyzer_reimport(&modules);
    let reloads = || s.requested("java-analyzer/gradleReload");
    eventually(|| reloads().len() == 1).await;
    assert_eq!(reloads()[0]["roots"], json!([h.root.to_string_lossy()]));
    assert!(s.notified("workspace/didChangeWatchedFiles").is_empty());

    h.mgr.java_analyzer_reimport(std::slice::from_ref(&pom));
    eventually(|| s.notified("workspace/didChangeWatchedFiles").len() == 1).await;
    assert_eq!(reloads().len(), 1);
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn generated_maven_sources_reach_a_java_server_that_does_not_import_them() {
    let h = harness_for("java", "java", &[("java-analyzer", incremental_caps())], &[]);
    std::fs::write(h.root.join("pom.xml"), "<project/>").unwrap();
    let api = h.root.join("target/generated-sources/openapi/src/main/java/api");
    std::fs::create_dir_all(&api).unwrap();
    let owners = api.join("OwnersApi.java");
    std::fs::write(&owners, "package api; public interface OwnersApi {}").unwrap();
    let (_, main) = h.open("Main.java", "import api.OwnersApi; class Main { OwnersApi owners; }");
    h.wait_status("java-analyzer", ServerStatus::Ready).await;
    let s = h.launcher.state("java-analyzer");
    let resent = || {
        s.notified("textDocument/didChange")
            .iter()
            .filter(|v| v["textDocument"]["uri"] == uri_of(&main) && v["contentChanges"][0]["text"].is_string())
            .count()
    };
    let changes = || -> Vec<(String, u64)> {
        s.notified("workspace/didChangeWatchedFiles")
            .iter()
            .flat_map(|v| v["changes"].as_array().cloned().unwrap_or_default())
            .map(|c| (c["uri"].as_str().unwrap_or_default().to_owned(), c["type"].as_u64().unwrap_or_default()))
            .collect()
    };
    let owners_uri = uri_of(&owners);

    // A Maven build or reload generated the sources while the server ran.
    h.mgr.notify_generated_sources(&h.root).await;
    eventually(|| changes() == vec![(owners_uri.clone(), 1)]).await;
    // The open file that refers to them is checked again.
    eventually(|| resent() == 1).await;
    // Nothing new: nothing sent.
    h.mgr.notify_generated_sources(&h.root).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(changes().len(), 1);
    // Regenerated, then cleaned.
    let file = std::fs::File::options().write(true).open(&owners).unwrap();
    file.set_modified(std::time::SystemTime::now() + Duration::from_secs(5)).unwrap();
    drop(file);
    h.mgr.notify_generated_sources(&h.root).await;
    eventually(|| changes().last() == Some(&(owners_uri.clone(), 2))).await;
    std::fs::remove_file(&owners).unwrap();
    h.mgr.notify_generated_sources(&h.root).await;
    eventually(|| changes().last() == Some(&(owners_uri.clone(), 3))).await;
    h.mgr.shutdown_all().await;
}

// ------------------------------------------------------------------ tests

#[tokio::test(flavor = "multi_thread")]
async fn java_analyzer_counts_nothing_code_vision_counts_itself() {
    let caps = json!({ "textDocumentSync": 2, "codeLensProvider": { "resolveProvider": true } });
    let h = harness_for("java", "java", &[("java-analyzer", caps)], &[]);
    let (doc, _) = h.open("A.java", "interface A {}\n");
    h.wait_status("java-analyzer", ServerStatus::Ready).await;
    let s = h.launcher.state("java-analyzer");
    let range = json!({ "start": { "line": 0, "character": 10 }, "end": { "line": 0, "character": 11 } });
    s.respond(
        "textDocument/codeLens",
        json!([
            { "range": range, "data": { "implementations": false, "uri": "file:///A.java" } },
            { "range": range, "data": { "implementations": true, "uri": "file:///A.java" } },
        ]),
    );
    s.respond(
        "codeLens/resolve",
        json!({ "range": range, "command": { "title": "2 implementation(s)", "command": "" } }),
    );
    assert!(h.mgr.code_lens(doc, false).await.unwrap().is_empty());
    assert!(s.requested("codeLens/resolve").is_empty());
    let lenses = h.mgr.code_lens(doc, true).await.unwrap();
    assert_eq!(lenses.len(), 1);
    assert_eq!(s.requested("codeLens/resolve").len(), 1);
    assert_eq!(s.requested("codeLens/resolve")[0]["data"]["implementations"], true);
}

#[tokio::test(flavor = "multi_thread")]
async fn servers_start_once_the_project_environment_has_loaded() {
    let h = harness(&[("mock", incremental_caps())]);
    // The project's direnv environment (a Nix devshell) is still being read.
    ide_core::project_env::begin_loading(&h.root);
    h.open("a.mk", "x");
    h.wait_status("mock", ServerStatus::Starting).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    let server = h.launcher.state("mock");
    assert_eq!(server.launches.load(Ordering::SeqCst), 0);
    ide_core::project_env::set(&h.root, vec![("OPENIDEA_TEST_DEVSHELL".into(), Some("1".into()))]);
    h.wait_status("mock", ServerStatus::Ready).await;
    assert_eq!(server.launches.load(Ordering::SeqCst), 1);
    ide_core::project_env::remove(&h.root);
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn linked_projects_initialize_separate_language_server_roots() {
    let h = harness(&[("mock", incremental_caps())]);
    let first = tempfile::tempdir().unwrap();
    let second = tempfile::tempdir().unwrap();
    let roots = vec![first.path().to_path_buf(), second.path().to_path_buf()];
    h.mgr.set_content_roots(roots.clone());
    for root in &roots {
        let file = root.join("same.mk");
        std::fs::write(&file, "hello").unwrap();
        h.mgr.did_open(DocId::next(), &file, &h.lang, 1, "hello");
    }
    let server = h.launcher.state("mock");
    eventually(|| server.requested("initialize").len() == 2).await;
    let mut actual: Vec<_> =
        server.requested("initialize").iter().map(|r| r["rootUri"].as_str().unwrap().to_owned()).collect();
    let mut expected: Vec<_> = roots.iter().map(|p| uri_of(p)).collect();
    actual.sort();
    expected.sort();
    assert_eq!(actual, expected);
    h.mgr.shutdown_all().await;
}

fn java_siblings(h: &Harness) -> Vec<PathBuf> {
    ["first", "second"]
        .into_iter()
        .map(|name| {
            let root = h.root.join(name);
            std::fs::create_dir(&root).unwrap();
            std::fs::write(root.join("mock.toml"), "").unwrap();
            let path = root.join("Main.java");
            std::fs::write(&path, "class Main {}").unwrap();
            path
        })
        .collect()
}

/// java-debug starts programs over its jdtls's environment, which may name the user's proxy.
#[tokio::test]
async fn a_java_debug_launch_gets_the_auto_proxy_unless_it_or_its_jdtls_names_one() {
    thread_local! {
        static FORWARDER: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    }
    ide_core::process::set_auto_proxy(|| FORWARDER.get().then(|| "http://127.0.0.1:43210".to_owned()));
    for (server, launch, forwarded) in
        [("OTHER", "PORT", true), ("HTTPS_PROXY", "PORT", false), ("OTHER", "https_proxy", false)]
    {
        let h = harness_configured("java", "java", &[("jdtls", incremental_caps())], |cfg| {
            cfg.env = std::iter::once((server.to_owned(), "mine".to_owned())).collect();
        });
        h.launcher.state("jdtls").respond("workspace/executeCommand", json!(5005));
        let file = h.root.join("Main.java");
        std::fs::write(&file, "class Main {}").unwrap();
        assert_eq!(h.mgr.java_debug_server(&file).await.unwrap(), 5005);
        FORWARDER.set(true);
        let vars = h.mgr.java_debug_auto_proxy(5005, &[launch.to_owned()]);
        FORWARDER.set(false);
        let inherited = ide_core::proxy_settings::PROXY_ENV.iter().any(|n| ide_core::process::host_var_os(n).is_some());
        assert_eq!(!vars.is_empty(), forwarded && !inherited, "{server} {launch}: {vars:?}");
        h.mgr.shutdown_all().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn java_sharing_is_opt_in_and_keeps_module_requests_on_one_instance() {
    for shared in [false, true] {
        let h = harness_for("java", "java", &[("jdtls", incremental_caps())], &[]);
        h.mgr.set_jdtls_shared_hook(Box::new(move || shared));
        let paths = java_siblings(&h);
        std::thread::scope(|scope| {
            for path in &paths {
                scope.spawn(|| h.mgr.did_open(DocId::next(), path, &h.lang, 1, "class Main {}"));
            }
        });
        let state = h.launcher.state("jdtls");
        let count = if shared { 1 } else { 2 };
        eventually(|| state.requested("initialize").len() == count).await;
        assert_eq!(state.launches.load(Ordering::SeqCst), count);
        assert_eq!(h.mgr.servers().len(), count);
        for path in &paths {
            h.mgr.java_classpath(path.parent().unwrap(), false, &Default::default()).await.unwrap();
        }
        let requests = state.requested("workspace/executeCommand");
        let classpaths: Vec<_> = requests.iter().filter(|r| r["command"] == "java.project.getClasspaths").collect();
        assert_eq!(classpaths.len(), 2);
        for path in &paths {
            assert!(classpaths.iter().any(|r| r["arguments"][0] == uri_of(path.parent().unwrap())));
        }
        if shared {
            let init = &state.requested("initialize")[0];
            assert_eq!(init["rootUri"], uri_of(&h.root));
            assert_eq!(init["initializationOptions"]["workspaceFolders"], json!([uri_of(&h.root)]));
        }
        h.mgr.shutdown_all().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn java_sharing_toggle_retires_old_instances_and_reopens_every_document() {
    let h = harness_for("java", "java", &[("jdtls", incremental_caps())], &[]);
    let shared = Arc::new(std::sync::atomic::AtomicBool::new(false));
    h.mgr.set_jdtls_shared_hook(Box::new({
        let shared = shared.clone();
        move || shared.load(Ordering::SeqCst)
    }));
    let paths = java_siblings(&h);
    for path in &paths {
        h.mgr.did_open(DocId::next(), path, &h.lang, 1, "class Main {}");
    }
    let state = h.launcher.state("jdtls");
    eventually(|| state.requested("initialize").len() == 2).await;
    eventually(|| {
        paths
            .iter()
            .all(|path| state.notified("textDocument/didOpen").iter().any(|v| v["textDocument"]["uri"] == uri_of(path)))
    })
    .await;
    let old: Vec<_> = h.mgr.servers().into_iter().map(|s| s.id).collect();
    shared.store(true, Ordering::SeqCst);
    h.mgr.reconfigure().await;
    eventually(|| state.launches.load(Ordering::SeqCst) == 3 && state.docs.lock().len() == 2).await;
    assert_eq!(h.mgr.servers().len(), 1);
    for id in old {
        assert!(
            h.events
                .lock()
                .iter()
                .any(|event| matches!(event, IdeEvent::LanguageServerRemoved {server} if *server == id))
        );
    }
    shared.store(false, Ordering::SeqCst);
    h.mgr.reconfigure().await;
    eventually(|| state.launches.load(Ordering::SeqCst) == 5).await;
    assert_eq!(h.mgr.servers().len(), 2);
    eventually(|| {
        paths.iter().all(|path| {
            state.notified("textDocument/didOpen").iter().filter(|v| v["textDocument"]["uri"] == uri_of(path)).count()
                == 3
        })
    })
    .await;
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn java_sharing_cancels_a_retiring_initialize_before_starting_its_replacement() {
    let h = harness_for("java", "java", &[("jdtls", incremental_caps())], &[]);
    let shared = Arc::new(std::sync::atomic::AtomicBool::new(false));
    h.mgr.set_jdtls_shared_hook(Box::new({
        let shared = shared.clone();
        move || shared.load(Ordering::SeqCst)
    }));
    let state = h.launcher.state("jdtls");
    let gate = Arc::new(Gate::default());
    *state.initialize_gate.lock() = Some(gate.clone());
    let path = java_siblings(&h).remove(0);
    h.mgr.did_open(DocId::next(), &path, &h.lang, 1, "class Main {}");
    eventually(|| gate.entered()).await;
    let old = state.peer();
    shared.store(true, Ordering::SeqCst);
    let switched = tokio::time::timeout(Duration::from_secs(2), h.mgr.reconfigure()).await;
    switched.expect("initialize cancellation must not wait for its response");
    // The retiring transport closes asynchronously; wait for it before releasing
    // the initialize response so the ordering check does not race the close.
    eventually(|| old.is_closed()).await;
    gate.open();
    eventually(|| state.requested("initialize").len() == 2).await;
    assert_eq!(h.mgr.servers().len(), 1);
    assert_eq!(h.mgr.servers()[0].root.as_ref(), h.root.as_path());
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn shared_java_waits_for_an_abandoned_launcher_before_replacing_the_workspace() {
    let h = harness_for("java", "java", &[("jdtls", incremental_caps())], &[]);
    h.mgr.set_jdtls_shared_hook(Box::new(|| true));
    let state = h.launcher.state("jdtls");
    let gate = Arc::new(Gate::default());
    *state.launch_gate.lock() = Some(gate.clone());
    h.open("Main.java", "class Main {}");
    eventually(|| gate.entered()).await;
    let old = state.peer();
    let id = h.mgr.servers()[0].id;
    let external = tempfile::tempdir().unwrap();
    h.mgr.set_content_roots(vec![ide_core::canonicalize(external.path()).unwrap()]);
    eventually(|| h.mgr.servers().iter().all(|s| s.id != id)).await;
    h.open("Another.java", "class Another {}");
    let mut transition = tokio::spawn({
        let manager = h.mgr.clone();
        async move { manager.reconfigure().await }
    });
    let pending = tokio::time::timeout(Duration::from_millis(100), &mut transition).await.is_err();
    let launches = state.launches.load(Ordering::SeqCst);
    let old_alive = !old.is_closed();
    gate.open();
    assert!(pending, "retirement must wait for the launcher to return");
    assert_eq!(launches, 1, "the retiring launcher still owns its peer");
    assert!(old_alive);
    transition.await.unwrap();
    h.mgr.reconfigure().await;
    eventually(|| state.launches.load(Ordering::SeqCst) == 2 && state.docs.lock().len() == 2).await;
    assert!(old.is_closed());
    assert_eq!(h.mgr.servers().len(), 1);
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn java_classpath_waits_for_a_config_restart_that_is_reaping_startup() {
    for (shared, failed) in [(false, false), (true, false), (false, true)] {
        let h = harness_for("java", "java", &[("jdtls", incremental_caps())], &[]);
        let changed = Arc::new(std::sync::atomic::AtomicBool::new(false));
        h.mgr.set_jdtls_shared_hook(Box::new({
            let changed = changed.clone();
            move || shared && changed.load(Ordering::SeqCst)
        }));
        h.mgr.set_config_hook(Box::new({
            let changed = changed.clone();
            move |cfg, _| {
                let changed = changed.load(Ordering::SeqCst);
                cfg.env.insert("MOCK_CONFIG_REVISION".into(), changed.to_string());
                if failed && changed {
                    cfg.launch_error = Some("restart configuration error".into());
                }
            }
        }));
        let state = h.launcher.state("jdtls");
        let gate = Arc::new(Gate::default());
        *state.launch_gate.lock() = Some(gate.clone());
        let path = java_siblings(&h).remove(0);
        h.mgr.did_open(DocId::next(), &path, &h.lang, 1, "class Main {}");
        eventually(|| gate.entered()).await;
        let old = h.mgr.servers()[0].id;
        changed.store(true, Ordering::SeqCst);
        let restarting = tokio::spawn({
            let manager = h.mgr.clone();
            async move { manager.reconfigure().await }
        });
        h.wait_status("jdtls", ServerStatus::Stopped).await;
        let mut query = tokio::spawn({
            let manager = h.mgr.clone();
            async move { manager.java_classpath(path.parent().unwrap(), false, &Default::default()).await }
        });
        let early = tokio::time::timeout(Duration::from_millis(100), &mut query).await;
        gate.open();
        restarting.await.unwrap();
        let result = match early {
            Ok(result) => result.unwrap(),
            Err(_) => query.await.unwrap(),
        };
        if failed {
            assert!(result.unwrap_err().message.contains("restart configuration error"));
        } else {
            assert!(result.is_ok(), "a configuration restart is transient: {result:?}");
            // The module folder resolves to the instance serving its files, not a second one.
            assert_eq!(h.mgr.servers().len(), 1);
            assert_eq!(state.launches.load(Ordering::SeqCst), 2);
            assert_eq!(h.mgr.servers()[0].id != old, shared);
        }
        h.mgr.shutdown_all().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn java_classpath_restart_barrier_wait_remains_cancellable() {
    let h = harness_for("java", "java", &[("jdtls", incremental_caps())], &[]);
    let changed = Arc::new(std::sync::atomic::AtomicBool::new(false));
    h.mgr.set_config_hook(Box::new({
        let changed = changed.clone();
        move |cfg, _| {
            cfg.env.insert("MOCK_CONFIG_REVISION".into(), changed.load(Ordering::SeqCst).to_string());
        }
    }));
    let state = h.launcher.state("jdtls");
    let gate = Arc::new(Gate::default());
    *state.launch_gate.lock() = Some(gate.clone());
    h.open("Main.java", "class Main {}");
    eventually(|| gate.entered()).await;
    changed.store(true, Ordering::SeqCst);
    let restarting = tokio::spawn({
        let manager = h.mgr.clone();
        async move { manager.reconfigure().await }
    });
    h.wait_status("jdtls", ServerStatus::Stopped).await;
    let cancel = CancellationToken::new();
    let mut query = tokio::spawn({
        let manager = h.mgr.clone();
        let root = h.root.clone();
        let cancel = cancel.clone();
        async move { manager.java_classpath(&root, false, &cancel).await }
    });
    let early = tokio::time::timeout(Duration::from_millis(100), &mut query).await;
    let waiting = early.is_err();
    cancel.cancel();
    let result = match early {
        Ok(result) => Ok(result),
        Err(_) => tokio::time::timeout(Duration::from_secs(1), query).await,
    };
    gate.open();
    restarting.await.unwrap();
    assert!(waiting, "the query must wait behind the restart barrier");
    assert_eq!(result.unwrap().unwrap().unwrap_err().kind, ide_core::error::ErrorKind::Cancelled);
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn java_classpath_does_not_retry_permanently_unavailable_servers() {
    for missing in [false, true] {
        let h = harness_for("java", "java", &[("jdtls", incremental_caps())], &[]);
        if missing {
            h.launcher.state("jdtls").missing.store(true, Ordering::SeqCst);
        } else {
            h.mgr.set_config_hook(Box::new(|cfg, _| {
                cfg.launch_error = Some("permanent mock configuration error".into())
            }));
        }
        let result =
            tokio::time::timeout(Duration::from_secs(1), h.mgr.java_classpath(&h.root, false, &Default::default()))
                .await
                .expect("permanent failures must not incur the Java readiness timeout");
        let error = result.unwrap_err();
        assert!(error.message.contains(if missing { "not installed" } else { "permanent mock configuration error" }));
        h.mgr.shutdown_all().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn external_maven_import_joins_the_opened_root_without_replacing_discovery() {
    let h = harness_for("java", "java", &[("jdtls", incremental_caps())], &[]);
    let external = tempfile::tempdir().unwrap();
    let external = ide_core::canonicalize(external.path()).unwrap();
    std::fs::write(external.join("pom.xml"), "<project><artifactId>b</artifactId></project>").unwrap();
    let outside = external.join("src/Main.java");
    std::fs::create_dir_all(outside.parent().unwrap()).unwrap();
    std::fs::write(&outside, "class External {}").unwrap();
    let inside = h.root.join("src/App.java");
    std::fs::create_dir_all(inside.parent().unwrap()).unwrap();
    std::fs::write(&inside, "class App {}").unwrap();
    // An in-root build with its own marker keeps a separate server.
    let nested = h.root.join("nested");
    std::fs::create_dir_all(&nested).unwrap();
    std::fs::write(nested.join("mock.toml"), "").unwrap();
    let nested_file = nested.join("Nested.java");
    std::fs::write(&nested_file, "class Nested {}").unwrap();

    h.mgr.set_jdtls_import_roots(vec![external.clone()]);
    h.mgr.did_open(DocId::next(), &inside, &h.lang, 1, "class App {}");
    h.mgr.did_open(DocId::next(), &outside, &h.lang, 1, "class External {}");
    h.mgr.did_open(DocId::next(), &nested_file, &h.lang, 1, "class Nested {}");
    let state = h.launcher.state("jdtls");
    eventually(|| state.requested("initialize").len() == 2).await;
    let inits = state.requested("initialize");
    let project = inits.iter().find(|init| init["rootUri"] == uri_of(&h.root)).unwrap();
    assert_eq!(project["initializationOptions"]["workspaceFolders"], json!([uri_of(&h.root), uri_of(&external)]));
    assert!(project["initializationOptions"].get("projectConfigurations").is_none());
    assert!(state.requested("initialize").iter().any(|init| init["rootUri"] == uri_of(&nested)));
    assert_eq!(h.mgr.servers().len(), 2);
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn shared_java_external_roots_reach_initialization_queries_and_watches() {
    let h = harness_for("java", "java", &[("jdtls", incremental_caps())], &[]);
    h.mgr.set_jdtls_shared_hook(Box::new(|| true));
    let external = tempfile::tempdir().unwrap();
    let external = ide_core::canonicalize(external.path()).unwrap();
    h.mgr.set_content_roots(vec![external.clone(), external.clone(), h.root.clone()]);
    let file = external.join("External.java");
    std::fs::write(&file, "class External {}").unwrap();
    h.mgr.did_open(DocId::next(), &file, &h.lang, 1, "class External {}");
    let state = h.launcher.state("jdtls");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    let init = &state.requested("initialize")[0];
    assert_eq!(init["initializationOptions"]["workspaceFolders"], json!([uri_of(&h.root), uri_of(&external)]));
    assert_eq!(init["initializationOptions"]["triggerFiles"], json!([uri_of(&file)]));
    let folders: Value = state.peer().request("workspace/workspaceFolders", Value::Null, None).await.unwrap();
    assert_eq!(folders, init["workspaceFolders"]);
    state.peer().request::<_, Value>("client/registerCapability", json!({"registrations":[{
        "id":"external-java", "method":"workspace/didChangeWatchedFiles", "registerOptions":{"watchers":[{"globPattern":"**/*.java"}]}
    }]}), None).await.unwrap();
    let other = external.join("Other.java");
    h.mgr.watched_files_changed(std::slice::from_ref(&other), &[], &[], &[]);
    eventually(|| {
        state.notified("workspace/didChangeWatchedFiles").iter().any(|v| v["changes"][0]["uri"] == uri_of(&other))
    })
    .await;
    h.mgr.set_content_roots(vec![]);
    h.mgr.reconfigure().await;
    eventually(|| state.requested("initialize").len() == 2).await;
    assert_eq!(state.requested("initialize")[1]["initializationOptions"]["workspaceFolders"], json!([uri_of(&h.root)]));
    assert_eq!(h.mgr.servers().len(), 1);
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn trusting_an_existing_java_instance_restarts_it_without_locking_the_registry() {
    for shared in [false, true] {
        let h = harness_for("java", "java", &[("jdtls", incremental_caps())], &[]);
        h.mgr.set_jdtls_shared_hook(Box::new(move || shared));
        h.open("Main.java", "class Main {}");
        h.wait_status("jdtls", ServerStatus::Ready).await;
        let state = h.launcher.state("jdtls");
        h.mgr.set_execution_allowed(false);
        h.mgr.reconfigure().await;
        h.mgr.set_execution_allowed(true);
        eventually(|| state.launches.load(Ordering::SeqCst) == 2 && state.docs.lock().len() == 1).await;
        assert_eq!(h.mgr.servers().len(), 1);
        h.mgr.shutdown_all().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn java_sharing_preserves_other_servers_and_marker_scoped_fallbacks() {
    for fallback in [false, true] {
        let h = harness_for(
            "java",
            "java",
            &[("jdtls", incremental_caps()), ("other", incremental_caps())],
            if fallback { &["other"] } else { &[] },
        );
        h.mgr.set_jdtls_shared_hook(Box::new(|| true));
        h.launcher.state("jdtls").missing.store(fallback, Ordering::SeqCst);
        for path in java_siblings(&h) {
            h.mgr.did_open(DocId::next(), &path, &h.lang, 1, "class Main {}");
        }
        eventually(|| h.launcher.state("other").requested("initialize").len() == 2).await;
        let servers = h.mgr.servers();
        assert_eq!(servers.iter().filter(|s| s.name == "jdtls").count(), 1);
        assert_eq!(servers.iter().filter(|s| s.name == "other").count(), 2);
        assert_eq!(h.launcher.state("jdtls").launches.load(Ordering::SeqCst), usize::from(!fallback));
        h.mgr.shutdown_all().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn virtual_java_documents_opened_during_a_toggle_attach_to_the_successor() {
    let h = harness_for("java", "java", &[("jdtls", incremental_caps())], &[]);
    let shared = Arc::new(std::sync::atomic::AtomicBool::new(false));
    h.mgr.set_jdtls_shared_hook(Box::new({
        let shared = shared.clone();
        move || shared.load(Ordering::SeqCst)
    }));
    let (doc, _) = h.open("Main.java", "class Main {}");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    let state = h.launcher.state("jdtls");
    let uris: Vec<_> = (0..16).map(|n| format!("jdt://contents/project/Virtual{n}.class")).collect();
    state.respond(
        "textDocument/definition",
        json!(
            uris.iter()
                .map(|uri| json!({"uri":uri,"range":{"start":{"line":0,"character":0},"end":{"line":0,"character":1}}}))
                .collect::<Vec<_>>()
        ),
    );
    h.mgr.goto(doc, Pos::default(), GotoKind::Definition).await.unwrap();
    shared.store(true, Ordering::SeqCst);
    // Hold the successor's launch: the old instance is retired and the new one not up yet.
    let gate = Arc::new(Gate::default());
    *state.launch_gate.lock() = Some(gate.clone());
    let toggle = tokio::spawn({
        let manager = h.mgr.clone();
        async move { manager.reconfigure().await }
    });
    eventually(|| gate.entered()).await;
    let mut opened = Vec::new();
    for uri in uris {
        let manager = h.mgr.clone();
        let language = h.lang.clone();
        let doc = DocId::next();
        opened.push((
            doc,
            std::thread::spawn(move || manager.did_open_virtual(doc, &uri, &language, 0, "class Virtual {}")),
        ));
    }
    let docs: Vec<_> = opened
        .into_iter()
        .map(|(doc, thread)| {
            thread.join().unwrap();
            doc
        })
        .collect();
    gate.open();
    toggle.await.unwrap();
    eventually(|| state.docs.lock().len() == docs.len() + 1).await;
    assert_eq!(h.mgr.servers().len(), 1);
    for doc in docs {
        h.mgr.hover(doc, Pos::default(), Default::default()).await.unwrap();
    }
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn files_changed_on_disk_reach_the_servers_of_their_language() {
    let h = harness(&[("mock", incremental_caps())]);
    h.open("a.mk", "x");
    h.wait_status("mock", ServerStatus::Ready).await;
    let s = h.launcher.state("mock");
    // `a.mk` is open on the server: its changes reach it through document sync, not here.
    let (created, modified, removed) = (h.root.join("new.mk"), h.root.join("changed.mk"), h.root.join("old.mk"));
    // Other languages and files outside the server's root are left out.
    let other = h.root.join("notes.txt");
    let outside = tempfile::tempdir().unwrap().path().join("far.mk");
    h.mgr.watched_files_changed(
        &[created.clone(), other],
        &[modified.clone(), outside],
        std::slice::from_ref(&removed),
        &[h.root.join(".venv/lib/site-packages")],
    );
    eventually(|| !s.notified("workspace/didChangeWatchedFiles").is_empty()).await;
    assert_eq!(
        s.notified("workspace/didChangeWatchedFiles")[0]["changes"],
        json!([
            { "uri": uri_of(&created), "type": 1 },
            { "uri": uri_of(&modified), "type": 2 },
            { "uri": uri_of(&removed), "type": 3 },
        ])
    );
    // Nothing of its languages: no notification.
    h.mgr.watched_files_changed(&[h.root.join("b.txt")], &[], &[], &[]);
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    assert_eq!(s.notified("workspace/didChangeWatchedFiles").len(), 1);
    h.mgr.shutdown_all().await;
}

/// jdtls runs the annotation processors itself and writes their output; a Maven build's
/// copy of those files must not reach it as an edit, or jdtls recompiles javac's copy and
/// overwrites its classes with broken ones (#4128).
#[tokio::test(flavor = "multi_thread")]
async fn jdtls_does_not_hear_of_annotation_processor_output() {
    let h = harness_for("java", "java", &[("jdtls", incremental_caps())], &[]);
    let (doc, _) = h.open("Open.java", "class Open {}");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    let s = h.launcher.state("jdtls");
    let source = h.root.join("m/src/main/java/com/x/FooMapping.java");
    let generated = h.root.join("m/target/generated-sources/annotations/com/x/FooMappingImpl.java");
    let test_generated = h.root.join("m/target/generated-test-sources/test-annotations/com/x/T.java");
    h.mgr.watched_files_changed(
        &[test_generated],
        &[generated.clone(), source.clone()],
        std::slice::from_ref(&generated),
        &[h.root.join("m/target/generated-sources/annotations")],
    );
    eventually(|| !s.notified("workspace/didChangeWatchedFiles").is_empty()).await;
    h.mgr.hover(doc, Pos::new(0, 0), Default::default()).await.unwrap();
    assert_eq!(
        s.notified("workspace/didChangeWatchedFiles"),
        vec![json!({ "changes": [{ "uri": uri_of(&source), "type": 2 }] })]
    );
    h.mgr.shutdown_all().await;
}

/// An external change to a document open on the server's current instance reaches it only
/// through the reload's `didChange`: a watched-file change for it too would make a server
/// that re-reads the file on one (csharp-ls) apply the reload and then the diff computed
/// against the pre-reload copy, so it would keep analysing stale content (#1780). A closed
/// file's change is watched as before, and the file is watched again once its document closes.
#[tokio::test(flavor = "multi_thread")]
async fn documents_open_on_a_server_are_left_out_of_watched_file_changes() {
    let h = harness(&[("mock", incremental_caps())]);
    let (doc, path) = h.open("a.mk", "old");
    h.wait_status("mock", ServerStatus::Ready).await;
    let s = h.launcher.state("mock");
    eventually(|| !s.notified("textDocument/didOpen").is_empty()).await;

    // The open document and a closed file changed outside the editor.
    let closed = h.root.join("b.mk");
    h.mgr.watched_files_changed(&[], &[path.clone(), closed.clone()], &[], &[]);
    eventually(|| !s.notified("workspace/didChangeWatchedFiles").is_empty()).await;
    assert_eq!(
        s.notified("workspace/didChangeWatchedFiles")[0]["changes"],
        json!([{ "uri": uri_of(&closed), "type": 2 }])
    );

    // The editor reloads the open buffer from disk; the server hears the new text.
    h.mgr.did_change(doc, 2, &[change(rng(0, 0, 0, 3), "new")], &|| "new".to_owned());
    eventually(|| s.docs.lock().get(uri_of(&path).as_str()).map(String::as_str) == Some("new")).await;

    // Once the document closes, the file is watched again.
    h.mgr.did_close(doc);
    h.mgr.watched_files_changed(&[], std::slice::from_ref(&path), &[], &[]);
    eventually(|| s.notified("workspace/didChangeWatchedFiles").len() == 2).await;
    assert_eq!(
        s.notified("workspace/didChangeWatchedFiles")[1]["changes"],
        json!([{ "uri": uri_of(&path), "type": 2 }])
    );
    h.mgr.shutdown_all().await;
}

/// While a VCS command rewrites the working tree, rust-analyzer hears of watched files only once
/// it ends (#11730); other servers at once.
#[tokio::test(flavor = "multi_thread")]
async fn rust_analyzer_hears_of_watched_files_once_the_vcs_command_ends() {
    for (server, held_back) in [("rust-analyzer", true), ("mock", false)] {
        let h = harness(&[(server, incremental_caps())]);
        h.open("a.mk", "a");
        h.wait_status(server, ServerStatus::Ready).await;
        let s = h.launcher.state(server);
        watch_all(&s).await;
        let held = h.mgr.hold_watched_files();
        let lock = h.root.join("Cargo.lock");
        h.mgr.watched_files_changed(&[], std::slice::from_ref(&lock), &[], &[]);
        if held_back {
            tokio::time::sleep(Duration::from_millis(300)).await;
            assert!(s.notified("workspace/didChangeWatchedFiles").is_empty());
            drop(held);
        }
        eventually(|| !s.notified("workspace/didChangeWatchedFiles").is_empty()).await;
        assert_eq!(
            s.notified("workspace/didChangeWatchedFiles")[0]["changes"],
            json!([{ "uri": uri_of(&lock), "type": 2 }])
        );
        h.mgr.shutdown_all().await;
    }

    // A server restarted meanwhile doesn't hear of what its previous run was to be told.
    let h = harness(&[("rust-analyzer", incremental_caps())]);
    h.open("a.mk", "a");
    h.wait_status("rust-analyzer", ServerStatus::Ready).await;
    let s = h.launcher.state("rust-analyzer");
    watch_all(&s).await;
    let held = h.mgr.hold_watched_files();
    let (stale, fresh) = (h.root.join("stale.mk"), h.root.join("fresh.mk"));
    h.mgr.watched_files_changed(&[], std::slice::from_ref(&stale), &[], &[]);
    let id = h.mgr.servers()[0].id;
    h.mgr.restart(id).await.unwrap();
    drop(held);
    watch_all(&s).await;
    h.mgr.watched_files_changed(&[], std::slice::from_ref(&fresh), &[], &[]);
    eventually(|| !s.notified("workspace/didChangeWatchedFiles").is_empty()).await;
    assert_eq!(
        s.notified("workspace/didChangeWatchedFiles"),
        [json!({ "changes": [{ "uri": uri_of(&fresh), "type": 2 }] })]
    );
    h.mgr.shutdown_all().await;
}

async fn watch_all(s: &MockState) {
    s.peer()
        .request::<_, Value>(
            "client/registerCapability",
            json!({ "registrations": [{ "id": "all", "method": "workspace/didChangeWatchedFiles",
                "registerOptions": { "watchers": [{ "globPattern": "**/*" }] } }] }),
            None,
        )
        .await
        .unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn open_document_watches_keep_deletions_and_renames() {
    for registered in [false, true] {
        let h = harness(&[("mock", incremental_caps())]);
        let (_, path) = h.open("a.mk", "old");
        h.wait_status("mock", ServerStatus::Ready).await;
        let s = h.launcher.state("mock");
        if registered {
            watch_all(&s).await;
        }
        let closed = h.root.join("closed.mk");
        // An atomic replacement is reported as created and still uses document sync.
        h.mgr.watched_files_changed(std::slice::from_ref(&path), &[path.clone(), closed.clone()], &[], &[]);
        eventually(|| !s.notified("workspace/didChangeWatchedFiles").is_empty()).await;
        assert_eq!(
            s.notified("workspace/didChangeWatchedFiles")[0]["changes"],
            json!([{ "uri": uri_of(&closed), "type": 2 }])
        );

        let renamed = h.root.join("renamed.mk");
        std::fs::rename(&path, &renamed).unwrap();
        h.mgr.watched_files_changed(std::slice::from_ref(&renamed), &[], std::slice::from_ref(&path), &[]);
        eventually(|| s.notified("workspace/didChangeWatchedFiles").len() == 2).await;
        assert_eq!(
            s.notified("workspace/didChangeWatchedFiles")[1]["changes"],
            json!([
                { "uri": uri_of(&renamed), "type": 1 },
                { "uri": uri_of(&path), "type": 3 }
            ])
        );
        h.mgr.shutdown_all().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn open_document_watches_resolve_path_aliases() {
    for registered in [false, true] {
        let h = harness(&[("mock", incremental_caps())]);
        let (_, path) = h.open("Mixed.mk", "old");
        h.wait_status("mock", ServerStatus::Ready).await;
        let s = h.launcher.state("mock");
        if registered {
            watch_all(&s).await;
        }
        let mut aliases = vec![path.clone()];
        let case_alias = h.root.join("mixed.mk");
        if ide_core::canonicalize(&case_alias).ok() == Some(path.clone()) {
            aliases.push(case_alias);
        }
        #[cfg(unix)]
        {
            let link = h.root.join("alias.mk");
            std::os::unix::fs::symlink(&path, &link).unwrap();
            aliases.push(link);
        }
        let closed = h.root.join("closed.mk");
        aliases.push(closed.clone());
        h.mgr.watched_files_changed(&[], &aliases, &[], &[]);
        eventually(|| !s.notified("workspace/didChangeWatchedFiles").is_empty()).await;
        assert_eq!(
            s.notified("workspace/didChangeWatchedFiles")[0]["changes"],
            json!([{ "uri": uri_of(&closed), "type": 2 }])
        );
        h.mgr.shutdown_all().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn open_document_watches_are_scoped_to_the_attached_server() {
    let h = harness(&[("mock", incremental_caps()), ("other", incremental_caps())]);
    h.mgr.set_servers_hook(Box::new(|_, configs| configs.iter().filter(|c| c.name == "mock").cloned().collect()));
    let (_, path) = h.open("a.mk", "old");
    h.wait_status("mock", ServerStatus::Ready).await;
    h.mgr.set_servers_hook(Box::new(|_, configs| configs.iter().filter(|c| c.name == "other").cloned().collect()));
    h.open("b.mk", "other");
    h.wait_status("other", ServerStatus::Ready).await;
    let first = h.launcher.state("mock");
    let second = h.launcher.state("other");
    watch_all(&first).await;
    watch_all(&second).await;
    let closed = h.root.join("closed.mk");
    h.mgr.watched_files_changed(&[], &[path.clone(), closed.clone()], &[], &[]);
    eventually(|| {
        !first.notified("workspace/didChangeWatchedFiles").is_empty()
            && !second.notified("workspace/didChangeWatchedFiles").is_empty()
    })
    .await;
    assert_eq!(
        first.notified("workspace/didChangeWatchedFiles")[0]["changes"],
        json!([{ "uri": uri_of(&closed), "type": 2 }])
    );
    assert_eq!(
        second.notified("workspace/didChangeWatchedFiles")[0]["changes"],
        json!([
            { "uri": uri_of(&path), "type": 2 }, { "uri": uri_of(&closed), "type": 2 }
        ])
    );
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn open_document_watches_resume_on_a_restart_without_open_documents() {
    let h = harness(&[("mock", incremental_caps())]);
    let (doc, path) = h.open("a.mk", "old");
    h.wait_status("mock", ServerStatus::Ready).await;
    let s = h.launcher.state("mock");
    let id = h.mgr.servers()[0].id;
    h.mgr.restart(id).await.unwrap();
    let closed = h.root.join("closed.mk");
    h.mgr.watched_files_changed(&[], &[path.clone(), closed.clone()], &[], &[]);
    eventually(|| !s.notified("workspace/didChangeWatchedFiles").is_empty()).await;
    assert_eq!(
        s.notified("workspace/didChangeWatchedFiles")[0]["changes"],
        json!([{ "uri": uri_of(&closed), "type": 2 }])
    );
    h.mgr.did_close(doc);
    h.mgr.restart(id).await.unwrap();
    h.mgr.watched_files_changed(&[], std::slice::from_ref(&path), &[], &[]);
    eventually(|| s.notified("workspace/didChangeWatchedFiles").len() == 2).await;
    assert_eq!(
        s.notified("workspace/didChangeWatchedFiles")[1]["changes"],
        json!([{ "uri": uri_of(&path), "type": 2 }])
    );
    h.mgr.shutdown_all().await;
}

/// Roslyn built its project model when the server started, so a `.cs` file created outside
/// the editor stays outside it: the type it declares remains unresolved until the analyzer
/// restarts (#9159). Its project is reported as changed along with the file, registered
/// watchers or not; a change to an existing file carries no project change.
#[tokio::test(flavor = "multi_thread")]
async fn roslyn_hears_a_new_source_files_project_as_changed() {
    for registered in [false, true] {
        let h = harness_for("csharp", "cs", &[(ROSLYN, incremental_caps())], &[]);
        let project = h.root.join("App.csproj");
        std::fs::write(&project, "<Project />").unwrap();
        h.open("Program.cs", "class Program {}");
        h.wait_status(ROSLYN, ServerStatus::Ready).await;
        let s = h.launcher.state(ROSLYN);
        if registered {
            watch_all(&s).await;
        }
        let created = h.root.join("New.cs");
        h.mgr.watched_files_changed(std::slice::from_ref(&created), &[], &[], &[]);
        eventually(|| !s.notified("workspace/didChangeWatchedFiles").is_empty()).await;
        assert_eq!(
            s.notified("workspace/didChangeWatchedFiles")[0]["changes"],
            json!([
                { "uri": uri_of(&created), "type": 1 },
                { "uri": uri_of(&project), "type": 2 },
            ])
        );
        h.mgr.watched_files_changed(&[], std::slice::from_ref(&created), &[], &[]);
        eventually(|| s.notified("workspace/didChangeWatchedFiles").len() == 2).await;
        assert_eq!(
            s.notified("workspace/didChangeWatchedFiles")[1]["changes"],
            json!([{ "uri": uri_of(&created), "type": 2 }])
        );
        h.mgr.shutdown_all().await;
    }
}

/// A new C# file in a Unity project reloads only the project that owns it: the nearest
/// `.asmdef`/`.asmref`, or the Unity default assembly rules when no definition applies.
#[tokio::test(flavor = "multi_thread")]
async fn roslyn_reports_only_the_owning_unity_project_for_a_new_source_file() {
    let h = harness_for("csharp", "cs", &[(ROSLYN, incremental_caps())], &[]);
    let write = |relative: &str, text: &str| {
        let path = h.root.join(relative);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, text).unwrap();
        path
    };
    write("ProjectSettings/ProjectVersion.txt", "m_EditorVersion: 6000.0.1f1\n");
    let default_project = write("Assembly-CSharp.csproj", "<Project />");
    let editor_project = write("Assembly-CSharp-Editor.csproj", "<Project />");
    let game_project = write("Game.csproj", "<Project />");
    let game_guid = "0123456789abcdef0123456789abcdef";
    write("Assets/Game/Game.asmdef", r#"{"name":"Game"}"#);
    write("Assets/Game/Game.asmdef.meta", &format!("fileFormatVersion: 2\nguid: {game_guid}\n"));
    write("Assets/Shared/Shared.asmref", &format!(r#"{{"reference":"GUID:{game_guid}"}}"#));
    write("Assets/Shared/Shared.asmref.meta", "fileFormatVersion: 2\nguid: ffffffffffffffffffffffffffffffff\n");

    h.open("Player.cs", "class Player {}");
    h.wait_status(ROSLYN, ServerStatus::Ready).await;
    let s = h.launcher.state(ROSLYN);
    let changed = || s.notified("workspace/didChangeWatchedFiles");
    let notify = |created: &[PathBuf]| h.mgr.watched_files_changed(created, &[], &[], &[]);

    let script = write("Assets/Scripts/New.cs", "class New {}");
    notify(std::slice::from_ref(&script));
    eventually(|| changed().len() == 1).await;
    assert_eq!(
        changed()[0]["changes"],
        json!([
            { "uri": uri_of(&script), "type": 1 },
            { "uri": uri_of(&default_project), "type": 2 },
        ])
    );

    let game_script = write("Assets/Game/NewGame.cs", "class NewGame {}");
    notify(std::slice::from_ref(&game_script));
    eventually(|| changed().len() == 2).await;
    assert_eq!(
        changed()[1]["changes"],
        json!([
            { "uri": uri_of(&game_script), "type": 1 },
            { "uri": uri_of(&game_project), "type": 2 },
        ])
    );

    let shared_script = write("Assets/Shared/NewShared.cs", "class NewShared {}");
    notify(std::slice::from_ref(&shared_script));
    eventually(|| changed().len() == 3).await;
    assert_eq!(
        changed()[2]["changes"],
        json!([
            { "uri": uri_of(&shared_script), "type": 1 },
            { "uri": uri_of(&game_project), "type": 2 },
        ])
    );

    let editor_script = write("Assets/Editor/Tool.cs", "class Tool {}");
    notify(std::slice::from_ref(&editor_script));
    eventually(|| changed().len() == 4).await;
    assert_eq!(
        changed()[3]["changes"],
        json!([
            { "uri": uri_of(&editor_script), "type": 1 },
            { "uri": uri_of(&editor_project), "type": 2 },
        ])
    );

    // Outside Assets and without an asmdef, ownership is unclear: keep reporting the projects above.
    let external = write("Tools/External.cs", "class External {}");
    notify(std::slice::from_ref(&external));
    eventually(|| changed().len() == 5).await;
    let reported: Vec<String> = changed()[4]["changes"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|change| change["type"] == 2)
        .map(|change| change["uri"].as_str().unwrap().to_owned())
        .collect();
    let mut expected = vec![uri_of(&default_project), uri_of(&editor_project), uri_of(&game_project)];
    expected.sort();
    assert_eq!(reported, expected);
    h.mgr.shutdown_all().await;
}

/// Roslyn looks for projects only when it starts, so those Unity generates later are opened for
/// it, git-ignored or not (#9925): each once, without the copies in ignored folders. One opened
/// before a project it references is reported as changed to resolve the reference.
#[tokio::test(flavor = "multi_thread")]
async fn roslyn_is_sent_the_projects_created_while_it_runs() {
    for ignored in [false, true] {
        let h = harness_for("csharp", "cs", &[(ROSLYN, incremental_caps())], &[]);
        h.open("Player.cs", "class Player {}");
        h.wait_status(ROSLYN, ServerStatus::Ready).await;
        let s = h.launcher.state(ROSLYN);
        let write = |name: &str, text: &str| {
            let path = h.root.join(name);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, text).unwrap();
            path
        };
        let notify = |created: &[PathBuf], ignored: &[PathBuf]| {
            h.mgr.watched_files_changed_with_ignored(created, &[], &[], &[], [ignored, &[], &[]]);
        };
        let game = write(
            "Game.csproj",
            r#"<Project><ItemGroup><ProjectReference Include="Core.csproj"/></ItemGroup></Project>"#,
        );
        let editor = write("Editor.csproj", "<Project />");
        let solution = write("Game.slnx", "<Solution />");
        let cached = write("Library/PackageCache/Sample.csproj", "<Project />");
        let gone = h.root.join("Gone.csproj");
        let batch = [game.clone(), editor.clone(), game.clone(), solution, gone];
        if ignored {
            notify(&[], &[&batch[..], &[cached]].concat());
        } else {
            notify(&batch, &[cached]);
        }
        eventually(|| !s.notified("project/open").is_empty()).await;
        assert_eq!(s.notified("project/open"), [json!({ "projects": [uri_of(&game), uri_of(&editor)] })]);
        assert!(s.notified("workspace/didChangeWatchedFiles").is_empty());

        let core = write("Core.csproj", "<Project />");
        let batch = [core.clone(), game.clone()];
        if ignored {
            notify(&[], &batch)
        } else {
            notify(&batch, &[])
        }
        eventually(|| !s.notified("workspace/didChangeWatchedFiles").is_empty()).await;
        assert_eq!(s.notified("project/open")[1..], [json!({ "projects": [uri_of(&core)] })]);
        assert_eq!(
            s.notified("workspace/didChangeWatchedFiles"),
            [json!({ "changes": [{ "uri": uri_of(&game), "type": 2 }] })]
        );
        h.mgr.shutdown_all().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn servers_without_document_sync_keep_open_document_watches() {
    let h = harness(&[("mock", json!({ "textDocumentSync": 0 }))]);
    let (_, path) = h.open("a.mk", "old");
    h.wait_status("mock", ServerStatus::Ready).await;
    let s = h.launcher.state("mock");
    let closed = h.root.join("closed.mk");
    h.mgr.watched_files_changed(&[], &[path.clone(), closed.clone()], &[], &[]);
    eventually(|| !s.notified("workspace/didChangeWatchedFiles").is_empty()).await;
    assert_eq!(
        s.notified("workspace/didChangeWatchedFiles")[0]["changes"],
        json!([{ "uri": uri_of(&path), "type": 2 }, { "uri": uri_of(&closed), "type": 2 }])
    );
    h.mgr.shutdown_all().await;
}

/// A server that registers file watchers hears of what they match, inside excluded folders
/// too (`uv add` into `.venv`, `go get` rewriting `go.mod`); folders outside the project
/// that relative patterns name are reported for watching; unregistered, it falls back to
/// its languages' files.
#[tokio::test(flavor = "multi_thread")]
async fn registered_file_watchers_choose_the_changes_a_server_hears_of() {
    let h = harness(&[("mock", incremental_caps())]);
    let roots = Arc::new(Mutex::new(Vec::<Vec<PathBuf>>::new()));
    {
        let roots = roots.clone();
        h.mgr.set_file_watch_roots_hook(Box::new(move |r| roots.lock().push(r)));
    }
    h.open("a.mk", "x");
    h.wait_status("mock", ServerStatus::Ready).await;
    let s = h.launcher.state("mock");
    let outside = tempfile::tempdir().unwrap();
    let outside = ide_core::canonicalize(outside.path()).unwrap();
    let external = outside.join("venv/lib/site-packages");
    s.peer()
        .request::<_, Value>(
            "client/registerCapability",
            json!({ "registrations": [{ "id": "w", "method": "workspace/didChangeWatchedFiles", "registerOptions": { "watchers": [
                { "globPattern": "**/*.{mk,mod}" },
                { "globPattern": "**/pyrightconfig.json", "kind": 2 },
                { "globPattern": "**/site-packages/**" },
                { "globPattern": { "baseUri": uri_of(&external), "pattern": "**" } },
                { "globPattern": { "baseUri": uri_of(&h.root.join("sub")), "pattern": "**" } },
            ] } }] }),
            None,
        )
        .await
        .unwrap();
    assert_eq!(roots.lock().last(), Some(&vec![external.clone()]), "only folders outside the project");

    let sp = h.root.join(".venv/lib/python3.14/site-packages");
    let notified = || s.notified("workspace/didChangeWatchedFiles");
    let ignored = h.root.join(".generated/settings.mk");
    let unmatched = h.root.join(".generated/notes.txt");
    let deleted = h.root.join(".generated/deleted.mk");
    h.mgr.watched_files_changed_with_ignored(
        &[h.root.join("go.mod"), h.root.join("notes.txt"), h.root.join("pyrightconfig.json")],
        &[h.root.join("pyrightconfig.json"), external.join("idna/core.py")],
        &[h.root.join("old.mk"), deleted.clone()],
        &[sp.join("idna"), h.root.join("node_modules/x")],
        [&[ignored.clone(), unmatched], &[], std::slice::from_ref(&deleted)],
    );
    eventually(|| !notified().is_empty()).await;
    assert_eq!(
        notified()[0]["changes"],
        json!([
            { "uri": uri_of(&h.root.join("go.mod")), "type": 1 },
            { "uri": uri_of(&h.root.join("pyrightconfig.json")), "type": 2 },
            { "uri": uri_of(&external.join("idna/core.py")), "type": 2 },
            { "uri": uri_of(&h.root.join("old.mk")), "type": 3 },
            { "uri": uri_of(&sp.join("idna")), "type": 1 },
            { "uri": uri_of(&ignored), "type": 1 },
            { "uri": uri_of(&deleted), "type": 3 },
        ])
    );

    s.peer()
        .request::<_, Value>(
            "client/unregisterCapability",
            json!({ "unregisterations": [{ "id": "w", "method": "workspace/didChangeWatchedFiles" }] }),
            None,
        )
        .await
        .unwrap();
    assert_eq!(roots.lock().last(), Some(&vec![]));
    h.mgr.watched_files_changed_with_ignored(
        &[h.root.join("go.mod"), h.root.join("b.mk")],
        &[],
        std::slice::from_ref(&deleted),
        &[sp.join("idna")],
        [&[ignored], &[], std::slice::from_ref(&deleted)],
    );
    eventually(|| notified().len() == 2).await;
    assert_eq!(notified()[1]["changes"], json!([{ "uri": uri_of(&h.root.join("b.mk")), "type": 1 }]));
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_running_server_reports_a_language_it_is_given_later() {
    // One server for two languages (clangd for C and C++): the UI's server list must learn of the
    // second one, or it keeps checking syntax in files the server already checks.
    let caps = incremental_caps();
    let h = harness_languages(&[("cpp", "cpp", &[("shared", caps.clone())]), ("c", "h", &[("shared", caps)])], |_| {});
    h.open("main.cpp", "int main() {}\n");
    h.wait_status("shared", ServerStatus::Ready).await;
    let languages =
        || h.mgr.servers().into_iter().flat_map(|s| s.languages).map(|l| l.as_str().to_owned()).collect::<Vec<_>>();
    assert_eq!(languages(), ["cpp"]);
    let before = h.statuses("shared").len();

    let path = h.root.join("util.h");
    std::fs::write(&path, "int f();\n").unwrap();
    h.mgr.did_open(DocId::next(), &path, &LanguageId::new("c"), 1, "int f();\n");
    eventually(|| h.statuses("shared").len() > before).await;
    assert_eq!(h.statuses("shared").last(), Some(&ServerStatus::Ready));
    assert_eq!(languages(), ["cpp", "c"]);
    assert_eq!(h.launcher.state("shared").launches.load(Ordering::SeqCst), 1);

    // The same language again changes nothing.
    let after = h.statuses("shared").len();
    h.mgr.did_open(DocId::next(), &path, &LanguageId::new("c"), 1, "int f();\n");
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(h.statuses("shared").len(), after);
}

#[tokio::test(flavor = "multi_thread")]
async fn initialize_and_incremental_sync() {
    let h = harness(&[("mock", incremental_caps())]);
    let (doc, path) = h.open("a.mk", "fn main() {\n}\n");
    h.wait_status("mock", ServerStatus::Ready).await;
    let s = h.launcher.state("mock");

    let init = &s.requested("initialize")[0];
    assert_eq!(init["clientInfo"]["name"], "OpenIDEA");
    assert_eq!(init["capabilities"]["general"]["positionEncodings"], json!(["utf-16"]));
    assert_eq!(init["capabilities"]["textDocument"]["completion"]["completionItem"]["snippetSupport"], true);
    assert_eq!(init["initializationOptions"], json!({ "flag": true, "nested": { "deep": 1 } }));
    assert_eq!(init["rootUri"], json!(uri_of(&h.root)));
    eventually(|| s.notified("initialized").len() == 1).await;
    assert_eq!(h.statuses("mock"), vec![ServerStatus::Starting, ServerStatus::Ready]);

    let uri = uri_of(&path);
    eventually(|| s.docs.lock().get(&uri).map(String::as_str) == Some("fn main() {\n}\n")).await;
    let open = &s.notified("textDocument/didOpen")[0];
    assert_eq!(open["textDocument"]["languageId"], "mock");
    assert_eq!(open["textDocument"]["version"], 1);

    let full = || -> String { panic!("full text must not be needed") };
    h.mgr.did_change(doc, 2, &[change(rng(0, 11, 0, 11), "\n    let é😀 = 1;")], &full);
    h.mgr.did_change(doc, 3, &[change(rng(1, 10, 1, 10), "x"), change(rng(1, 4, 1, 7), "const")], &full);
    let expected = "fn main() {\n    const é😀x = 1;\n}\n";
    eventually(|| s.docs.lock().get(&uri).map(String::as_str) == Some(expected)).await;
    let changes = s.notified("textDocument/didChange");
    assert_eq!(changes.last().unwrap()["textDocument"]["version"], 3);
    assert_eq!(changes.last().unwrap()["contentChanges"].as_array().unwrap().len(), 2);

    h.mgr.did_save(doc, expected);
    eventually(|| s.notified("textDocument/didSave").len() == 1).await;
    assert_eq!(s.notified("textDocument/didSave")[0]["text"], expected);

    h.mgr.did_close(doc);
    eventually(|| s.notified("textDocument/didClose").len() == 1).await;
    assert!(s.docs.lock().is_empty());

    let infos = h.mgr.servers();
    assert_eq!(infos.len(), 1);
    assert_eq!(infos[0].name, "mock");
    assert_eq!(infos[0].root, h.root);
    assert_eq!(infos[0].status, ServerStatus::Ready);
}

/// java-analyzer imports right after `initialize`, so what the import depends on (the selected
/// Maven profiles) is there already.
#[tokio::test(flavor = "multi_thread")]
async fn java_analyzer_initializes_with_its_settings() {
    let h = harness_configured("java", "java", &[("java-analyzer", incremental_caps())], |cfg| {
        cfg.initialization_options = Some(toml::Value::try_from(json!({ "maven": { "useCli": false } })).unwrap());
        cfg.settings = Some(json!({ "maven": { "profiles": ["test"] } }));
    });
    h.open("Main.java", "class Main {}");
    h.wait_status("java-analyzer", ServerStatus::Ready).await;
    let s = h.launcher.state("java-analyzer");
    let expected = json!({ "maven": { "useCli": false, "profiles": ["test"] } });
    assert_eq!(s.requested("initialize")[0]["initializationOptions"], expected);
    eventually(|| !s.notified("workspace/didChangeConfiguration").is_empty()).await;
    assert_eq!(s.notified("workspace/didChangeConfiguration"), vec![json!({ "settings": expected })]);
}

/// Pyright, told the client has workspace folders, asks for its configuration and loads the
/// workspace only after a `workspace/didChangeConfiguration`: every server gets one at startup.
#[tokio::test(flavor = "multi_thread")]
async fn every_server_hears_its_configuration_once_initialized() {
    let cases = [
        (None, None, json!({})),
        (Some(json!({ "flag": true })), None, json!({ "flag": true })),
        (
            None,
            Some(json!({ "python": { "pythonPath": "/venv/bin/python" } })),
            json!({ "python": { "pythonPath": "/venv/bin/python" } }),
        ),
        (Some(json!({ "flag": true })), Some(json!({ "other": 2 })), json!({ "flag": true, "other": 2 })),
    ];
    for (init, settings, expected) in cases {
        let h = harness_configured("mock", "mk", &[("pyright", incremental_caps())], |cfg| {
            cfg.initialization_options = init.clone().map(|v| toml::Value::try_from(v).unwrap());
            cfg.settings = settings.clone();
        });
        h.open("a.mk", "x");
        h.wait_status("pyright", ServerStatus::Ready).await;
        let s = h.launcher.state("pyright");
        eventually(|| !s.notified("workspace/didChangeConfiguration").is_empty()).await;
        assert_eq!(s.notified("workspace/didChangeConfiguration"), vec![json!({ "settings": expected })]);
        let order: Vec<String> = s.notifications.lock().iter().map(|(m, _)| m.clone()).collect();
        let at = |m: &str| order.iter().position(|n| n == m).unwrap();
        assert!(at("initialized") < at("workspace/didChangeConfiguration"));
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn full_sync_and_desync_recovery() {
    let h = harness(&[("full", json!({ "textDocumentSync": 1 })), ("inc", json!({ "textDocumentSync": 2 }))]);
    let (doc, path) = h.open("a.mk", "abc");
    h.wait_status("full", ServerStatus::Ready).await;
    h.wait_status("inc", ServerStatus::Ready).await;
    let (full, inc) = (h.launcher.state("full"), h.launcher.state("inc"));
    let uri = uri_of(&path);
    eventually(|| full.docs.lock().contains_key(&uri) && inc.docs.lock().contains_key(&uri)).await;

    h.mgr.did_change(doc, 2, &[change(rng(0, 3, 0, 3), "d")], &|| unreachable!());
    eventually(|| full.docs.lock()[&uri] == "abcd" && inc.docs.lock()[&uri] == "abcd").await;
    assert!(full.notified("textDocument/didChange")[0]["contentChanges"][0].get("range").is_none());
    assert!(inc.notified("textDocument/didChange")[0]["contentChanges"][0].get("range").is_some());

    // A change that does not fit the tracked text forces a full resync from the source of truth.
    h.mgr.did_change(doc, 3, &[change(rng(7, 0, 7, 0), "zz")], &|| "truth".to_owned());
    eventually(|| full.docs.lock()[&uri] == "truth" && inc.docs.lock()[&uri] == "truth").await;

    // A bulk edit with hundreds of changes (e.g. formatting a minified file) falls back to a
    // full-text notification instead of replaying every edit through `DocText::apply`.
    let many: Vec<AppliedChange> = (0..300).map(|i| change(rng(0, i, 0, i), "x")).collect();
    let expected = format!("{}truth", "x".repeat(300));
    h.mgr.did_change(doc, 4, &many, &|| expected.clone());
    eventually(|| full.docs.lock()[&uri] == expected && inc.docs.lock()[&uri] == expected).await;
    let inc_changes = inc.notified("textDocument/didChange");
    let last = inc_changes.last().unwrap()["contentChanges"].as_array().unwrap();
    assert_eq!(last.len(), 1);
    assert!(last[0].get("range").is_none());
}

#[tokio::test(flavor = "multi_thread")]
async fn java_static_methods_supplement_only_missing_method_proposals() {
    let mut caps = incremental_caps();
    caps["completionProvider"] = json!({});
    caps["executeCommandProvider"] = json!({"commands": ["openidea.java.staticMethods"]});
    let h = harness_for("java", "java", &[("jdtls", caps)], &[]);
    let (doc, _) = h.open("A.java", "Collectors.to");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    let server = h.launcher.state("jdtls");
    server.respond("textDocument/completion", json!([{"label":"var","kind":15}]));
    server.respond(
        "workspace/executeCommand",
        json!([{
            "label":"toList", "kind":2,
            "additionalTextEdits":[{"range":{"start":{"line":0,"character":0},"end":{"line":0,"character":0}},
                                    "newText":"import java.util.stream.Collectors;\n"}]
        }]),
    );
    let list = h.mgr.completion(doc, Pos::new(0, 13), None, Default::default()).await.unwrap();
    assert!(list.items.iter().any(|i| i.label == "var"));
    assert!(list.items.iter().any(|i| i.label == "toList" && i.additional_edits.len() == 1));
    server.respond("textDocument/completion", json!([{"label":"toSet","kind":2}]));
    let list = h.mgr.completion(doc, Pos::new(0, 11), None, Default::default()).await.unwrap();
    assert_eq!(list.items.len(), 1);
    assert_eq!(list.items[0].label, "toSet");
    assert_eq!(
        server
            .requested("workspace/executeCommand")
            .iter()
            .filter(|p| p["command"] == "openidea.java.staticMethods")
            .count(),
        1
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn completion_mapping_merge_and_resolve() {
    let h = harness(&[("a", incremental_caps()), ("b", json!({ "textDocumentSync": 2, "completionProvider": {} }))]);
    let (doc, _) = h.open("a.mk", "let x = foo.ba");
    h.wait_status("a", ServerStatus::Ready).await;
    h.wait_status("b", ServerStatus::Ready).await;
    let (a, b) = (h.launcher.state("a"), h.launcher.state("b"));
    a.respond(
        "textDocument/completion",
        json!({
            "isIncomplete": false,
            "itemDefaults": { "data": { "from": "defaults" } },
            "items": [{
                "label": "bar", "kind": 2, "detail": "fn() -> u8", "labelDetails": { "detail": "()", "description": "u8" },
                "textEdit": { "newText": "bar()$0", "insert": {"start":{"line":0,"character":12},"end":{"line":0,"character":14}},
                              "replace": {"start":{"line":0,"character":12},"end":{"line":0,"character":15}} },
                "insertTextFormat": 2, "sortText": "0001"
            }]
        }),
    );
    b.respond("textDocument/completion", json!({ "isIncomplete": true, "items": [{ "label": "baz" }] }));
    a.respond("completionItem/resolve", json!({
        "label": "bar", "documentation": { "kind": "markdown", "value": "**docs**" },
        "additionalTextEdits": [{ "range": {"start":{"line":0,"character":0},"end":{"line":0,"character":0}}, "newText": "use foo;\n" }]
    }));

    let list = h.mgr.completion(doc, Pos::new(0, 14), Some(".".into()), Default::default()).await.unwrap();
    assert!(list.is_incomplete);
    assert_eq!(list.items.len(), 2);
    let bar = list.items.iter().find(|i| i.label == "bar").unwrap().clone();
    assert_eq!(bar.kind, Some(CompletionKind::Method));
    assert_eq!(bar.insert_text, "bar()$0");
    assert!(bar.is_snippet);
    assert_eq!(bar.label_detail.as_deref(), Some("()"));
    assert_eq!(bar.label_description.as_deref(), Some("u8"));
    assert_eq!(bar.replace_range, Some(rng(0, 12, 0, 14)));
    assert_eq!(bar.replace_range_tab, Some(rng(0, 12, 0, 15)));
    assert_eq!(bar.data, Some(json!({ "from": "defaults" })));
    let baz = list.items.iter().find(|i| i.label == "baz").unwrap();
    assert_eq!(baz.insert_text, "baz");
    assert_ne!(baz.server, bar.server);

    let req = &a.requested("textDocument/completion")[0];
    assert_eq!(req["context"], json!({ "triggerKind": 2, "triggerCharacter": "." }));
    assert_eq!(b.requested("textDocument/completion")[0]["context"], json!({ "triggerKind": 1 }));

    let resolved = h.mgr.resolve_completion(doc, bar.clone()).await.unwrap();
    assert_eq!(resolved.documentation.as_ref().unwrap().value, "**docs**");
    assert_eq!(resolved.additional_edits[0].new_text, "use foo;\n");
    assert_eq!(resolved.insert_text, "bar()$0", "fields absent from the resolve reply are kept");
    assert_eq!(resolved.label_detail.as_deref(), Some("()"));
    assert_eq!(resolved.label_description.as_deref(), Some("u8"));
    assert_eq!(resolved.detail.as_deref(), Some("fn() -> u8"));
    assert_eq!(resolved.replace_range_tab, Some(rng(0, 12, 0, 15)));
    let sent = &a.requested("completionItem/resolve")[0];
    assert_eq!(sent["data"], json!({ "from": "defaults" }));
    assert_eq!(sent["labelDetails"], json!({ "detail": "()", "description": "u8" }));
    assert_eq!(sent["textEdit"]["replace"]["end"]["character"], 15);

    // Server b has no resolve support: the item comes back unchanged.
    let baz2 = h.mgr.resolve_completion(doc, baz.clone()).await.unwrap();
    assert_eq!(baz2.label, "baz");
    assert!(b.requested("completionItem/resolve").is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn inline_completion_only_from_servers_that_advertise_it() {
    let h = harness(&[
        ("plain", incremental_caps()),
        ("ghost", json!({ "textDocumentSync": 2, "inlineCompletionProvider": {} })),
        ("late", json!({ "textDocumentSync": 2 })),
    ]);
    let (doc, _) = h.open("a.mk", "let x = fo");
    for name in ["plain", "ghost", "late"] {
        h.wait_status(name, ServerStatus::Ready).await;
    }
    let (plain, ghost) = (h.launcher.state("plain"), h.launcher.state("ghost"));
    let init = &plain.requested("initialize")[0];
    assert_eq!(init["capabilities"]["textDocument"]["inlineCompletion"], json!({ "dynamicRegistration": true }));
    ghost.respond(
        "textDocument/inlineCompletion",
        json!({ "items": [
            { "insertText": "foo(1)", "range": {"start":{"line":0,"character":8},"end":{"line":0,"character":10}},
              "command": { "title": "accepted", "command": "ghost.accepted", "arguments": [7] } },
            { "insertText": { "kind": "snippet", "value": "foo(${1:a}, $2)$0" }, "filterText": "fo" },
            { "insertText": "" }
        ] }),
    );
    let items = h.mgr.inline_completion(doc, Pos::new(0, 10), true, Default::default()).await.unwrap();
    assert_eq!(items.len(), 2);
    assert_eq!(items[0].insert_text, "foo(1)");
    assert_eq!(items[0].range, Some(rng(0, 8, 0, 10)));
    assert_eq!(items[0].command.as_ref().unwrap().command, "ghost.accepted");
    assert_eq!(items[1].insert_text, "foo(a, )");
    assert_eq!(items[1].filter_text.as_deref(), Some("fo"));
    let req = &ghost.requested("textDocument/inlineCompletion")[0];
    assert_eq!(req["context"], json!({ "triggerKind": 2 }));
    assert_eq!(req["position"], json!({ "line": 0, "character": 10 }));
    assert!(plain.requested("textDocument/inlineCompletion").is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn unsupported_feature_names_the_running_servers_that_lack_it() {
    let h = harness(&[("plain", incremental_caps()), ("other", json!({ "textDocumentSync": 2 }))]);
    let (doc, _) = h.open("a.mk", "let x = fo");
    for name in ["plain", "other"] {
        h.wait_status(name, ServerStatus::Ready).await;
    }
    let e = h.mgr.inline_completion(doc, Pos::new(0, 10), false, Default::default()).await.unwrap_err();
    assert_eq!(e.kind, ide_core::error::ErrorKind::Unavailable);
    assert_eq!(e.message, "plain, other doesn't support inline completion");
    let e = h
        .mgr
        .type_hierarchy(doc, Pos::new(0, 4), HierarchyDirection::Incoming, true, Default::default())
        .await
        .unwrap_err();
    assert_eq!(e.message, "plain, other doesn't support type hierarchy");
}

#[tokio::test(flavor = "multi_thread")]
async fn flutter_outline_follows_the_document_and_the_server_instance() {
    let h = harness(&[("mock", incremental_caps())]);
    let (doc, path) = h.open("a.mk", "Text('x')\n");
    h.wait_status("mock", ServerStatus::Ready).await;
    let refreshes = || {
        h.events
            .lock()
            .iter()
            .filter(|e| matches!(e, IdeEvent::LspRefresh { kind: LspRefreshKind::FlutterOutline, .. }))
            .count()
    };
    let at = json!({"start":{"line":0,"character":0},"end":{"line":0,"character":9}});
    let unit = |children: Value| {
        json!({ "uri": uri_of(&path), "outline": {
            "kind": "DART_ELEMENT", "range": at, "codeRange": at,
            "dartElement": { "kind": "COMPILATION_UNIT", "name": "<unit>" },
            "children": children,
        }})
    };
    let widgets = json!([{ "kind": "NEW_INSTANCE", "className": "Text", "range": at, "codeRange": at }]);
    let peer = h.launcher.state("mock").peer();
    assert!(h.mgr.flutter_outline(doc).is_none());

    peer.notify("dart/textDocument/publishFlutterOutline", unit(widgets.clone())).unwrap();
    eventually(|| refreshes() == 1).await;
    assert_eq!(h.mgr.flutter_outline(doc).unwrap()[0].name, "Text");

    // The widgets are gone from the file: the ordinary structure applies again.
    peer.notify("dart/textDocument/publishFlutterOutline", unit(json!([]))).unwrap();
    eventually(|| refreshes() == 2).await;
    assert!(h.mgr.flutter_outline(doc).is_none());

    peer.notify("dart/textDocument/publishFlutterOutline", unit(widgets.clone())).unwrap();
    eventually(|| refreshes() == 3).await;

    // Reopening starts without the closed document's tree.
    h.mgr.did_close(doc);
    assert!(h.mgr.flutter_outline(doc).is_none());
    let (reopened, _) = h.open("a.mk", "Text('x')\n");
    assert!(h.mgr.flutter_outline(reopened).is_none());
    peer.notify("dart/textDocument/publishFlutterOutline", unit(widgets)).unwrap();
    eventually(|| refreshes() == 4).await;
    assert!(h.mgr.flutter_outline(reopened).is_some());

    // A restarted server has analysed nothing yet.
    let server = h
        .events
        .lock()
        .iter()
        .find_map(|e| match e {
            IdeEvent::LanguageServer { server, name, .. } if name == "mock" => Some(*server),
            _ => None,
        })
        .unwrap();
    h.mgr.restart(server).await.unwrap();
    assert!(h.mgr.flutter_outline(reopened).is_none());
}

#[tokio::test(flavor = "multi_thread")]
async fn property_editor_lists_the_dart_servers_arguments_and_applies_its_edit() {
    let h = harness(&[("dart", incremental_caps())]);
    let (doc, path) = h.open("a.mk", "Text('x')\n");
    h.wait_status("dart", ServerStatus::Ready).await;
    let s = h.launcher.state("dart");
    let arg = |name: &str, extra: Value| {
        let mut a = json!({ "name": name, "hasArgument": false, "isRequired": false, "isNullable": true,
            "isDeprecated": false, "isEditable": true });
        a.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        a
    };
    let at = json!({"start":{"line":0,"character":0},"end":{"line":0,"character":9}});
    s.respond(
        "dart/textDocument/editableArguments",
        json!({ "textDocument": { "uri": uri_of(&path), "version": 1 }, "name": "Text", "range": at, "arguments": [
            arg("data", json!({ "type": "string", "value": "x", "hasArgument": true, "isRequired": true, "isNullable": false })),
            arg("textAlign", json!({ "type": "enum", "options": ["TextAlign.left", "TextAlign.center"] })),
            arg("maxLines", json!({ "type": "int", "value": 2, "hasArgument": true })),
            // An older SDK leaves out flags it doesn't know yet.
            json!({ "name": "softWrap", "type": "bool", "hasArgument": false }),
        ]}),
    );
    let args = h.mgr.editable_arguments(doc, Pos::new(0, 2)).await.unwrap().unwrap();
    assert_eq!(args.name.as_deref(), Some("Text"));
    assert_eq!(
        (args.arguments[0].kind.as_str(), args.arguments[0].value.clone()),
        ("string", Some(ArgumentValue::Text("x".into())))
    );
    assert_eq!(args.arguments[1].options.as_ref().unwrap()[1], "TextAlign.center");
    assert_eq!(args.arguments[1].value, None);
    assert!(args.arguments[3].is_editable && !args.arguments[3].is_deprecated && !args.arguments[3].is_required);
    assert_eq!(args.arguments[2].value, Some(ArgumentValue::Int(2)));
    let asked = s.requested("dart/textDocument/editableArguments");
    assert_eq!(asked[0]["position"], json!({"line":0,"character":2}));

    // The server answers editArgument with null and sends the edit as workspace/applyEdit.
    let applied: Arc<Mutex<Vec<WorkspaceEdit>>> = Arc::default();
    let received = applied.clone();
    h.mgr.set_apply_edit_hook(Box::new(move |e| {
        received.lock().push(e);
        true
    }));
    let uri = uri_of(&path);
    *s.responder.lock() = Some(Arc::new(move |s, method, _| {
        (method == "dart/textDocument/editArgument").then(|| {
            let edit = json!({ "changes": { uri.clone(): [{ "range":
                {"start":{"line":0,"character":5},"end":{"line":0,"character":8}}, "newText": "'y'" }] } });
            let reply: Value = tokio::task::block_in_place(|| {
                tokio::runtime::Handle::current().block_on(s.peer().request(
                    "workspace/applyEdit",
                    json!({ "edit": edit }),
                    None,
                ))
            })
            .unwrap();
            assert_eq!(reply, json!({"applied": true}));
            Value::Null
        })
    }));
    h.mgr.edit_argument(doc, Pos::new(0, 2), "data".into(), Some(ArgumentValue::Text("y".into()))).await.unwrap();
    let sent = s.requested("dart/textDocument/editArgument");
    assert_eq!(sent[0]["edit"], json!({ "name": "data", "newValue": "y" }));
    assert_eq!(sent[0]["position"], json!({"line":0,"character":2}));
    let edits = applied.lock().clone();
    assert!(
        matches!(&edits[..], [e] if matches!(&e.files[0], FileEdit::Edit { edits, .. } if edits[0].new_text == "'y'"))
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn property_editor_has_nothing_without_a_dart_server() {
    let h = harness(&[("mock", incremental_caps())]);
    let (doc, _) = h.open("a.mk", "Text('x')\n");
    h.wait_status("mock", ServerStatus::Ready).await;
    assert!(h.mgr.editable_arguments(doc, Pos::new(0, 2)).await.unwrap().is_none());
    assert!(h.launcher.state("mock").requested("dart/textDocument/editableArguments").is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn tsserver_parameter_hints_keep_literals_and_callbacks_at_utf16_positions() {
    let h = harness_configured("typescript", "ts", &[("mock", incremental_caps())], |cfg| {
        cfg.tsserver_project = true;
    });
    let (doc, _) = h.open("a.ts", r#"run("😀", function () {}, 2, count);"#);
    h.wait_status("mock", ServerStatus::Ready).await;
    h.launcher.state("mock").respond(
        "textDocument/inlayHint",
        json!([
            {"position": {"line": 0, "character": 4}, "kind": 2, "label": "label:"},
            {"position": {"line": 0, "character": 10}, "kind": 2, "label": "task:"},
            {"position": {"line": 0, "character": 26}, "kind": 2, "label": "count:"},
            {"position": {"line": 0, "character": 29}, "kind": 2, "label": "value:"},
        ]),
    );
    let hints = h.mgr.inlay_hints(doc, rng(0, 0, 0, 36)).await.unwrap();
    assert_eq!(
        hints.iter().map(|hint| (hint.position.col, hint.label.as_str())).collect::<Vec<_>>(),
        [(4, "label:"), (10, "task:"), (26, "count:")]
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn web_ls_parameter_hints_are_those_of_the_tsserver_servers() {
    let h = harness(&[("web-ls", incremental_caps())]);
    let (doc, _) = h.open("a.mk", "run(\"a\", count);");
    h.wait_status("web-ls", ServerStatus::Ready).await;
    h.launcher.state("web-ls").respond(
        "textDocument/inlayHint",
        json!([
            {"position": {"line": 0, "character": 4}, "kind": 2, "label": "label:"},
            {"position": {"line": 0, "character": 9}, "kind": 2, "label": "value:"},
        ]),
    );
    let hints = h.mgr.inlay_hints(doc, rng(0, 0, 0, 16)).await.unwrap();
    assert_eq!(hints.iter().map(|hint| hint.label.as_str()).collect::<Vec<_>>(), ["label:"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn source_definition_asks_a_server_that_announces_the_request() {
    let mut caps = incremental_caps();
    caps["experimental"] = json!({ "customSourceDefinitionProvider": true });
    // As with the default settings and no vtsls installed: web-ls takes over from it.
    let h = harness_with_fallbacks(&[("vtsls", json!({})), ("web-ls", caps)], &["web-ls"]);
    h.launcher.state("vtsls").missing.store(true, Ordering::SeqCst);
    let (doc, path) = h.open("a.mk", "shout();");
    h.wait_status("web-ls", ServerStatus::Ready).await;
    let s = h.launcher.state("web-ls");
    let at = |l: u32| json!({"start":{"line":l,"character":0},"end":{"line":l,"character":5}});
    s.respond(
        "custom/textDocument/sourceDefinition",
        json!([{ "targetUri": uri_of(&path.with_file_name("lib.js")), "targetRange": at(3), "targetSelectionRange": at(3) }]),
    );
    let found = h.mgr.source_definition(doc, Pos::new(0, 2), Default::default()).await.unwrap();
    assert_eq!(found.len(), 1, "{found:?}");
    assert_eq!(*found[0].path, *path.with_file_name("lib.js"));
    assert_eq!(found[0].range.start, Pos::new(3, 0));
}

#[tokio::test(flavor = "multi_thread")]
async fn source_definition_runs_the_command_of_vtsls_on_the_working_copy() {
    let mut caps = incremental_caps();
    caps["executeCommandProvider"] = json!({ "commands": ["typescript.goToSourceDefinition"] });
    let h = harness(&[("vtsls", caps)]);
    let (doc, path) = h.open("a.mk", "shout();");
    h.wait_status("vtsls", ServerStatus::Ready).await;
    let s = h.launcher.state("vtsls");
    s.respond("textDocument/definition", Value::Null);
    let _ = h.mgr.revision_definition(doc, "old();", Pos::new(0, 1)).await;
    assert!(h.mgr.is_swapped(&path));
    let at = json!({"start":{"line":3,"character":0},"end":{"line":3,"character":5}});
    s.respond("workspace/executeCommand", json!([{ "uri": uri_of(&path.with_file_name("lib.js")), "range": at }]));
    let found = h.mgr.source_definition(doc, Pos::new(0, 2), Default::default()).await.unwrap();
    assert!(!h.mgr.is_swapped(&path));
    assert_eq!(*found[0].path, *path.with_file_name("lib.js"));
    let sent = s.requested("workspace/executeCommand");
    assert_eq!(sent[0]["command"], "typescript.goToSourceDefinition");
    assert_eq!(sent[0]["arguments"], json!([uri_of(&path), {"line": 0, "character": 2}]));
}

#[tokio::test(flavor = "multi_thread")]
async fn source_definition_is_unavailable_without_a_server_that_has_it() {
    let unavailable = async |h: Harness| {
        let (doc, _) = h.open("a.mk", "shout();");
        h.wait_status("mock", ServerStatus::Ready).await;
        let err = h.mgr.source_definition(doc, Pos::new(0, 2), Default::default()).await.unwrap_err();
        assert_eq!(err.kind, ide_core::error::ErrorKind::Unavailable);
    };
    unavailable(harness(&[("mock", incremental_caps())])).await;
    // One that has it, used for diagnostics only.
    let mut caps = incremental_caps();
    caps["experimental"] = json!({ "customSourceDefinitionProvider": true });
    let only = |cfg: &mut LanguageServerConfig| cfg.features = vec!["diagnostics".into()];
    unavailable(harness_configured("mock", "mk", &[("mock", caps)], only)).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn closing_labels_join_the_inlay_hints_until_the_next_edit() {
    let h = harness(&[("mock", incremental_caps())]);
    let (doc, path) = h.open("a.mk", "Center(\n  child: Text('x'))\n");
    h.wait_status("mock", ServerStatus::Ready).await;
    let s = h.launcher.state("mock");
    s.respond("textDocument/inlayHint", json!([]));
    let refreshes = || {
        h.events
            .lock()
            .iter()
            .filter(|e| matches!(e, IdeEvent::LspRefresh { kind: LspRefreshKind::InlayHints, .. }))
            .count()
    };
    let at = |l0: u32, c0: u32, c1: u32| json!({"start":{"line":l0,"character":c0},"end":{"line":1,"character":c1}});
    let labels = json!({ "uri": uri_of(&path), "labels": [
        { "range": at(1, 9, 18), "label": "Text" },
        { "range": at(0, 0, 19), "label": "Center" },
    ]});
    s.peer().notify("dart/textDocument/publishClosingLabels", labels).unwrap();
    eventually(|| refreshes() == 1).await;
    let whole = Range::new(Pos::new(0, 0), Pos::new(2, 0));
    let hints = h.mgr.inlay_hints(doc, whole).await.unwrap();
    assert_eq!(hints.len(), 1);
    assert_eq!(hints[0].label, "// Text // Center");
    assert_eq!(hints[0].position, Pos::new(1, 19));
    assert_eq!(hints[0].kind, InlayKind::ClosingLabel);
    assert!(h.mgr.inlay_hints(doc, Range::new(Pos::new(0, 0), Pos::new(0, 7))).await.unwrap().is_empty());

    // Edited text: the labels wait for the next analysis.
    h.mgr.did_change(doc, 2, &[change(rng(0, 0, 0, 0), " ")], &|| unreachable!());
    assert!(h.mgr.inlay_hints(doc, whole).await.unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn diagnostics_of_a_swapped_revision_are_not_shown_for_the_working_copy() {
    let h = harness(&[("mock", incremental_caps())]);
    let (doc, path) = h.open("a.mk", "let working = 1;\n");
    h.wait_status("mock", ServerStatus::Ready).await;
    let s = h.launcher.state("mock");
    s.respond("textDocument/definition", Value::Null);
    let publish = |message: &str, version: Option<i64>| {
        let mut params = json!({ "uri": uri_of(&path), "diagnostics": [
            { "range": {"start":{"line":0,"character":4},"end":{"line":0,"character":11}}, "message": message }] });
        if let Some(v) = version {
            params["version"] = json!(v);
        }
        s.peer().notify("textDocument/publishDiagnostics", params).unwrap();
    };

    // The diff pane swaps the file to the revision's text; nothing is found, so it stays swapped.
    let _ = h.mgr.revision_definition(doc, "let revision = 1;\n", Pos::new(0, 5)).await;
    assert!(h.mgr.is_swapped(&path));
    let revision_version = s.notified("textDocument/didChange").last().unwrap()["textDocument"]["version"].as_i64();
    publish("of the revision", None);
    // Notifications are handled in order on the server's connection: give this one time to arrive.
    tokio::time::sleep(Duration::from_millis(200)).await;
    // A later report on the working copy is what shows; the revision's never did.
    assert!(h.mgr.restore_revision_path(&path, false, None));
    publish("late, of the revision", revision_version);
    publish("of the working copy", None);
    eventually(|| shown(&h, &path, "mock").is_some()).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    let reports: Vec<Vec<String>> = h
        .events
        .lock()
        .iter()
        .filter_map(|e| match e {
            IdeEvent::Diagnostics { path: p, items, .. } if **p == *path => {
                Some(items.iter().map(|d| d.message.clone()).collect())
            }
            _ => None,
        })
        .collect();
    assert_eq!(reports, [vec!["of the working copy".to_owned()]]);
}

#[tokio::test(flavor = "multi_thread")]
async fn diagnostics_become_events_and_feed_code_actions() {
    let h = harness(&[("mock", incremental_caps())]);
    let (doc, path) = h.open("a.mk", "let unused = 1;\nlet y = 2;\n");
    h.wait_status("mock", ServerStatus::Ready).await;
    let s = h.launcher.state("mock");
    let diag = |line: u32| {
        json!({
            "range": {"start":{"line":line,"character":4},"end":{"line":line,"character":10}},
            "severity": 2, "code": "W1", "message": "unused variable", "tags": [1], "data": { "fix": line }
        })
    };
    s.peer()
        .notify("textDocument/publishDiagnostics", json!({ "uri": uri_of(&path), "diagnostics": [diag(0), diag(1)] }))
        .unwrap();
    eventually(|| h.events.lock().iter().any(|e| matches!(e, IdeEvent::Diagnostics { .. }))).await;
    {
        let events = h.events.lock();
        let (p, source, items) = events
            .iter()
            .find_map(|e| match e {
                IdeEvent::Diagnostics { path, source, items } => Some((path.clone(), source.clone(), items.clone())),
                _ => None,
            })
            .unwrap();
        assert_eq!(p, path);
        assert_eq!(source, "mock");
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].severity, Severity::Warning);
        assert_eq!(items[0].code.as_deref(), Some("W1"));
        assert!(items[0].unnecessary);
        assert_eq!(items[0].range, rng(0, 4, 0, 10));
    }

    // A reloaded UI asks for them again.
    h.events.lock().clear();
    h.mgr.resend_diagnostics();
    let again = h.events.lock().iter().find_map(|e| match e {
        IdeEvent::Diagnostics { path, items, .. } => Some((path.clone(), items.len())),
        _ => None,
    });
    assert_eq!(again, Some((path.clone().into(), 2)));

    s.respond(
        "textDocument/codeAction",
        json!([
            { "title": "Remove", "kind": "quickfix", "isPreferred": true, "data": { "id": 7 }, "diagnostics": [diag(0)] },
            { "title": "Run", "command": "mock.run", "arguments": [1] }
        ]),
    );
    s.respond(
        "codeAction/resolve",
        json!({
            "title": "Remove", "edit": { "changes": { uri_of(&path): [
                { "range": {"start":{"line":0,"character":0},"end":{"line":1,"character":0}}, "newText": "" } ] } }
        }),
    );
    let actions = h.mgr.code_actions(doc, rng(0, 5, 0, 5), vec!["quickfix".into()]).await.unwrap();
    assert_eq!(actions.len(), 2);
    assert_eq!(actions[0].kind.as_deref(), Some("quickfix"));
    assert!(actions[0].is_preferred);
    assert_eq!(actions[0].diagnostics[0].range, rng(0, 4, 0, 10));
    assert_eq!(actions[0].diagnostics[0].message, "unused variable");
    assert!(actions[1].diagnostics.is_empty());
    assert_eq!(actions[1].command.as_ref().unwrap().command, "mock.run");
    let req = &s.requested("textDocument/codeAction")[0];
    assert_eq!(req["context"]["only"], json!(["quickfix"]));
    let ctx = req["context"]["diagnostics"].as_array().unwrap();
    assert_eq!(ctx.len(), 1, "only diagnostics overlapping the range");
    assert_eq!(ctx[0]["data"], json!({ "fix": 0 }));

    let resolved = h.mgr.resolve_code_action(doc, actions[0].clone()).await.unwrap();
    assert_eq!(s.requested("codeAction/resolve")[0]["data"], json!({ "id": 7 }));
    assert_eq!(s.requested("codeAction/resolve")[0]["diagnostics"], json!([diag(0)]));
    assert_eq!(resolved.diagnostics, actions[0].diagnostics);
    let edit = resolved.edit.unwrap();
    assert!(
        matches!(&edit.files[0], FileEdit::Edit { path: p, edits, .. } if p == &path && edits[0].range == rng(0, 0, 1, 0))
    );

    h.mgr.execute_command(doc, actions[1].command.clone().unwrap()).await.unwrap();
    assert_eq!(s.requested("workspace/executeCommand")[0], json!({ "command": "mock.run", "arguments": [1] }));
    let err = h
        .mgr
        .execute_command(doc, Command { title: "x".into(), command: "other".into(), arguments: vec![] })
        .await
        .unwrap_err();
    assert_eq!(err.kind, ide_core::error::ErrorKind::Unavailable);
}

/// The diagnostics shown last for `path` by `source`, as their messages.
fn shown(h: &Harness, path: &Path, source: &str) -> Option<Vec<String>> {
    h.events.lock().iter().rev().find_map(|e| match e {
        IdeEvent::Diagnostics { path: p, source: s, items } if **p == *path && s == source => {
            Some(items.iter().map(|d| d.message.clone()).collect())
        }
        _ => None,
    })
}

/// Reports a "bad" diagnostic per line containing `bad`, as `textDocument/diagnostic`; answers
/// `unchanged` when the text is what `previousResultId` was computed from.
fn pull_responder() -> Responder {
    Arc::new(|s: &MockState, method: &str, params: &Value| {
        if method != "textDocument/diagnostic" {
            return None;
        }
        let text = s.docs.lock().get(params["textDocument"]["uri"].as_str()?).cloned()?;
        let id = format!("{}", text.len() * 31 + text.matches("bad").count());
        if params["previousResultId"].as_str() == Some(id.as_str()) {
            return Some(json!({ "kind": "unchanged", "resultId": id }));
        }
        let items: Vec<Value> = text
            .lines()
            .enumerate()
            .filter(|(_, l)| l.contains("bad"))
            .map(|(i, _)| {
                json!({ "range": {"start":{"line":i,"character":0},"end":{"line":i,"character":3}},
                        "severity": 1, "message": "bad" })
            })
            .collect();
        Some(json!({ "kind": "full", "resultId": id, "items": items }))
    })
}

#[tokio::test(flavor = "multi_thread")]
async fn pulled_diagnostics_follow_edits_and_join_pushed_ones() {
    let mut pull_caps = incremental_caps();
    pull_caps["diagnosticProvider"] = json!({ "interFileDependencies": false, "workspaceDiagnostics": false });
    let h = harness(&[("mock", pull_caps), ("push", incremental_caps())]);
    let s = h.launcher.state("mock");
    *s.responder.lock() = Some(pull_responder());
    let (doc, path) = h.open("a.mk", "ok\nbad\n");
    h.wait_status("mock", ServerStatus::Ready).await;
    h.wait_status("push", ServerStatus::Ready).await;
    assert!(s.requested("initialize")[0]["capabilities"]["textDocument"]["diagnostic"].is_object());
    eventually(|| shown(&h, &path, "mock") == Some(vec!["bad".into()])).await;
    assert!(h.launcher.state("push").requested("textDocument/diagnostic").is_empty(), "it pulls from providers only");

    // What the server still pushes (rust-analyzer: `cargo check`) shows next to what was pulled.
    let pushed = json!({ "range": {"start":{"line":0,"character":0},"end":{"line":0,"character":2}},
                         "severity": 2, "message": "pushed" });
    s.peer()
        .notify("textDocument/publishDiagnostics", json!({ "uri": uri_of(&path), "diagnostics": [pushed] }))
        .unwrap();
    eventually(|| shown(&h, &path, "mock") == Some(vec!["pushed".into(), "bad".into()])).await;

    // Edits are pulled again once typing pauses.
    h.mgr.did_change(doc, 2, &[change(rng(0, 0, 0, 0), "bad\n")], &|| unreachable!());
    eventually(|| shown(&h, &path, "mock") == Some(vec!["pushed".into(), "bad".into(), "bad".into()])).await;
    // Pulled diagnostics are code actions' context like pushed ones.
    let _ = h.mgr.code_actions(doc, rng(2, 1, 2, 1), vec![]).await;
    let ctx = &s.requested("textDocument/codeAction")[0]["context"]["diagnostics"];
    assert_eq!(ctx.as_array().unwrap().iter().map(|d| d["message"].as_str().unwrap()).collect::<Vec<_>>(), ["bad"]);

    // Saving unchanged text asks with the last result id; `unchanged` keeps what is shown.
    let pulls = s.requested("textDocument/diagnostic").len();
    h.mgr.did_save(doc, "bad\nok\nbad\n");
    eventually(|| s.requested("textDocument/diagnostic").len() > pulls).await;
    let last = s.requested("textDocument/diagnostic").last().cloned().unwrap();
    assert!(last["previousResultId"].is_string());
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(shown(&h, &path, "mock"), Some(vec!["pushed".into(), "bad".into(), "bad".into()]));

    // Closing drops what was pulled; the pushed diagnostics stay the server's to clear.
    h.mgr.did_close(doc);
    eventually(|| shown(&h, &path, "mock") == Some(vec!["pushed".into()])).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_cancelled_pull_is_retried_and_a_refresh_pulls_again() {
    let mut caps = incremental_caps();
    caps["diagnosticProvider"] = json!({ "interFileDependencies": false, "workspaceDiagnostics": false });
    let h = harness(&[("mock", caps)]);
    let s = h.launcher.state("mock");
    *s.responder.lock() = Some(pull_responder());
    // Busy indexing: the server cancels and asks to be asked again.
    s.errors.lock().insert("textDocument/diagnostic".into(), (-32802, "indexing".into()));
    let (_doc, path) = h.open("a.mk", "bad\n");
    h.wait_status("mock", ServerStatus::Ready).await;
    eventually(|| s.requested("textDocument/diagnostic").len() >= 2).await;
    assert_eq!(shown(&h, &path, "mock"), None);
    s.errors.lock().clear();
    eventually(|| shown(&h, &path, "mock") == Some(vec!["bad".into()])).await;

    // `workspace/diagnostic/refresh` (e.g. after a project reload) pulls open files again.
    *s.responder.lock() = Some(Arc::new(|_: &MockState, method: &str, _: &Value| {
        (method == "textDocument/diagnostic").then(|| {
            json!({ "kind": "full", "items": [
            { "range": {"start":{"line":0,"character":0},"end":{"line":0,"character":3}}, "message": "reloaded" } ] })
        })
    }));
    let refreshed: Value = s.peer().request("workspace/diagnostic/refresh", Value::Null, None).await.unwrap();
    assert_eq!(refreshed, Value::Null);
    eventually(|| shown(&h, &path, "mock") == Some(vec!["reloaded".into()])).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_pull_rejected_with_content_modified_is_retried() {
    let mut caps = incremental_caps();
    caps["diagnosticProvider"] = json!({ "interFileDependencies": false, "workspaceDiagnostics": false });
    let h = harness(&[("mock", caps)]);
    let s = h.launcher.state("mock");
    *s.responder.lock() = Some(pull_responder());
    // An edit landed while the server was answering (rust-analyzer): ask again.
    s.errors.lock().insert("textDocument/diagnostic".into(), (-32801, "content modified".into()));
    let (_doc, path) = h.open("a.mk", "bad\n");
    h.wait_status("mock", ServerStatus::Ready).await;
    eventually(|| s.requested("textDocument/diagnostic").len() >= 2).await;
    assert_eq!(shown(&h, &path, "mock"), None);
    s.errors.lock().clear();
    eventually(|| shown(&h, &path, "mock") == Some(vec!["bad".into()])).await;
}

/// Servers whose diagnostics depend on other files (`interFileDependencies`) get the other open
/// files pulled again once typing pauses, not only after a save.
#[tokio::test(flavor = "multi_thread")]
async fn edits_pull_dependent_files_once_typing_pauses() {
    let mut caps = incremental_caps();
    caps["diagnosticProvider"] = json!({ "interFileDependencies": true, "workspaceDiagnostics": false });
    let h = harness(&[("mock", caps)]);
    let s = h.launcher.state("mock");
    *s.responder.lock() = Some(pull_responder());
    let (doc, _) = h.open("a.mk", "ok\n");
    let (_, other_path) = h.open("b.mk", "ok\n");
    h.wait_status("mock", ServerStatus::Ready).await;
    let other = uri_of(&other_path);
    let pulls_of_other =
        || s.requested("textDocument/diagnostic").iter().filter(|p| p["textDocument"]["uri"] == other.as_str()).count();
    eventually(|| pulls_of_other() >= 1).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let before = pulls_of_other();

    for version in 2..12 {
        h.mgr.did_change(doc, version, &[change(rng(0, 0, 0, 0), "x")], &|| unreachable!());
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    eventually(|| pulls_of_other() > before).await;
    tokio::time::sleep(Duration::from_millis(600)).await;
    // One per pause; a stalled runner may split the burst into two.
    let pulls = pulls_of_other() - before;
    assert!((1..=2).contains(&pulls), "{pulls} pulls of the other file for 10 edits");
}

/// Typing in one file does not hold back what another file's own save asked for, even from a
/// server slower than the pauses in typing.
#[tokio::test(flavor = "multi_thread")]
async fn typing_elsewhere_does_not_hold_back_a_saved_files_pull() {
    let mut caps = incremental_caps();
    caps["diagnosticProvider"] = json!({ "interFileDependencies": true, "workspaceDiagnostics": false });
    let h = harness(&[("mock", caps)]);
    let s = h.launcher.state("mock");
    let pull = pull_responder();
    *s.responder.lock() = Some(Arc::new(move |s: &MockState, method: &str, params: &Value| {
        if method == "textDocument/diagnostic"
            && params["textDocument"]["uri"].as_str().is_some_and(|u| u.ends_with("b.mk"))
        {
            std::thread::sleep(Duration::from_millis(600));
        }
        pull(s, method, params)
    }));
    let (typed, _) = h.open("a.mk", "ok\n");
    let (saved, saved_path) = h.open("b.mk", "ok\n");
    h.wait_status("mock", ServerStatus::Ready).await;
    eventually(|| shown(&h, &saved_path, "mock") == Some(vec![])).await;

    h.mgr.did_change(saved, 2, &[change(rng(0, 0, 0, 2), "bad")], &|| unreachable!());
    h.mgr.did_save(saved, "bad\n");
    // Keep typing in the other file with pauses longer than the one that pulls dependents but
    // shorter than the server's answer.
    let mut version = 2;
    let deadline = std::time::Instant::now() + Duration::from_secs(6);
    while shown(&h, &saved_path, "mock") != Some(vec!["bad".into()]) {
        assert!(std::time::Instant::now() < deadline, "the saved file's diagnostics never arrived while typing");
        h.mgr.did_change(typed, version, &[change(rng(0, 0, 0, 0), "x")], &|| unreachable!());
        version += 1;
        tokio::time::sleep(Duration::from_millis(450)).await;
    }
}

/// A file still waiting for an answer when typing elsewhere pauses is pulled again after it.
#[tokio::test(flavor = "multi_thread")]
async fn a_dependent_waiting_for_an_answer_is_pulled_again_after_it() {
    let mut caps = incremental_caps();
    caps["diagnosticProvider"] = json!({ "interFileDependencies": true, "workspaceDiagnostics": false });
    let h = harness(&[("mock", caps)]);
    let s = h.launcher.state("mock");
    let pull = pull_responder();
    *s.responder.lock() = Some(Arc::new(move |s: &MockState, method: &str, params: &Value| {
        if method == "textDocument/diagnostic"
            && params["textDocument"]["uri"].as_str().is_some_and(|u| u.ends_with("b.mk"))
        {
            std::thread::sleep(Duration::from_millis(600));
        }
        pull(s, method, params)
    }));
    let (typed, _) = h.open("a.mk", "ok\n");
    let (saved, saved_path) = h.open("b.mk", "ok\n");
    h.wait_status("mock", ServerStatus::Ready).await;
    eventually(|| shown(&h, &saved_path, "mock") == Some(vec![])).await;
    let saved_uri = uri_of(&saved_path);
    let pulls_of_saved = || {
        s.requested("textDocument/diagnostic").iter().filter(|p| p["textDocument"]["uri"] == saved_uri.as_str()).count()
    };

    h.mgr.did_change(saved, 2, &[change(rng(0, 0, 0, 2), "bad")], &|| unreachable!());
    h.mgr.did_save(saved, "bad\n");
    eventually(|| pulls_of_saved() >= 2).await;
    let before = pulls_of_saved();
    // The pause after this edit comes while the saved file's pull is still being answered.
    h.mgr.did_change(typed, 2, &[change(rng(0, 0, 0, 0), "x")], &|| unreachable!());
    eventually(|| shown(&h, &saved_path, "mock") == Some(vec!["bad".into()])).await;
    eventually(|| pulls_of_saved() == before + 1).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn show_message_request_unknown_action_replies_null() {
    let h = harness(&[("mock", incremental_caps())]);
    h.open("dismiss.mk", "abc\n");
    h.wait_status("mock", ServerStatus::Ready).await;
    let peer = h.launcher.state("mock").peer();
    let request = peer.request(
        "window/showMessageRequest",
        json!({ "type": 2, "message": "Continue?", "actions": [{ "title": "Yes" }] }),
        None,
    );
    tokio::pin!(request);
    let id = loop {
        if let Some(id) = h.events.lock().iter().find_map(|event| match event {
            IdeEvent::LspMessageRequest { id, message, .. } if message == "Continue?" => Some(*id),
            _ => None,
        }) {
            break id;
        }
        tokio::select! {
            _ = &mut request => panic!("showMessageRequest finished before the UI event"),
            _ = tokio::time::sleep(Duration::from_millis(10)) => {}
        }
    };
    // An action that was not offered must not be sent back as a choice.
    assert!(ide_lsp::answer_message_request(id, Some("No".into())));
    let reply: Value = request.await.unwrap();
    assert_eq!(reply, Value::Null);
}

#[tokio::test(flavor = "multi_thread")]
async fn apply_edit_hook_and_server_requests() {
    let h = harness(&[("mock", incremental_caps())]);
    let (_doc, path) = h.open("a.mk", "abc\n");
    h.wait_status("mock", ServerStatus::Ready).await;
    let s = h.launcher.state("mock");
    let applied: Arc<Mutex<Vec<WorkspaceEdit>>> = Arc::default();
    {
        let applied = applied.clone();
        h.mgr.set_apply_edit_hook(Box::new(move |e| {
            applied.lock().push(e);
            true
        }));
    }
    let new_file = h.root.join("new.mk");
    let reply: Value = s
        .peer()
        .request(
            "workspace/applyEdit",
            json!({ "edit": { "documentChanges": [
                { "kind": "create", "uri": uri_of(&new_file) },
                { "textDocument": { "uri": uri_of(&path), "version": 1 },
                  "edits": [{ "range": {"start":{"line":0,"character":1},"end":{"line":0,"character":2}}, "newText": "X" }] }
            ] } }),
            None,
        )
        .await
        .unwrap();
    assert_eq!(reply, json!({ "applied": true }));
    let edits = applied.lock().clone();
    assert_eq!(edits.len(), 1);
    assert_eq!(edits[0].files[0], FileEdit::Create { path: new_file.into(), overwrite: false });
    assert!(
        matches!(&edits[0].files[1], FileEdit::Edit { path: p, edits, .. } if p == &path && edits[0].new_text == "X")
    );

    let peer = s.peer();
    let cfg: Value = peer
        .request(
            "workspace/configuration",
            json!({ "items": [{ "section": "mock" }, { "section": "nested.deep" }, { "section": "nope" }] }),
            None,
        )
        .await
        .unwrap();
    assert_eq!(cfg, json!([{ "flag": true, "nested": { "deep": 1 } }, 1, null]));
    let folders: Value = peer.request("workspace/workspaceFolders", Value::Null, None).await.unwrap();
    assert_eq!(folders[0]["uri"], json!(uri_of(&h.root)));
    let v: Value = peer.request("window/workDoneProgress/create", json!({ "token": "t" }), None).await.unwrap();
    assert_eq!(v, Value::Null);
    let request = peer.request(
        "window/showMessageRequest",
        json!({ "type": 1, "message": "Rename Anyway?", "actions": [{ "title": "Rename Anyway" }, { "title": "Cancel" }] }),
        None,
    );
    tokio::pin!(request);
    let id = loop {
        if let Some(id) = h.events.lock().iter().find_map(|event| match event {
            IdeEvent::LspMessageRequest { id, message, actions, .. } if message == "Rename Anyway?" => {
                assert_eq!(actions, &["Rename Anyway".to_owned(), "Cancel".to_owned()]);
                Some(*id)
            }
            _ => None,
        }) {
            break id;
        }
        tokio::select! {
            _ = &mut request => panic!("showMessageRequest finished before the UI event"),
            _ = tokio::time::sleep(Duration::from_millis(10)) => {}
        }
    };
    assert!(ide_lsp::answer_message_request(id, Some("Rename Anyway".into())));
    let v: Value = request.await.unwrap();
    assert_eq!(v, json!({ "title": "Rename Anyway" }));
    eventually(|| {
        h.events.lock().iter().any(|event| matches!(event, IdeEvent::LspMessageRequestDone { id: done } if *done == id))
    })
    .await;
    let v: Value = peer
        .request(
            "client/registerCapability",
            json!({ "registrations": [{ "id": "1", "method": "textDocument/documentHighlight" }] }),
            None,
        )
        .await
        .unwrap();
    assert_eq!(v, Value::Null);
    assert!(peer.request::<_, Value>("unknown/method", Value::Null, None).await.is_err());

    peer.notify(
        "window/showMessage",
        json!({ "type": 1, "message": "overly long loop turn took 113ms (event handling took 95ms): PrimeCaches" }),
    )
    .unwrap();
    peer.notify("window/showMessage", json!({ "type": 2, "message": "careful" })).unwrap();
    peer.notify("window/showMessage", json!({ "type": 3, "message": "info only" })).unwrap();
    peer.notify("window/logMessage", json!({ "type": 1, "message": "log" })).unwrap();
    eventually(|| {
        h.events.lock().iter().any(|e| matches!(e, IdeEvent::Notify { level: ide_core::event::NotifyLevel::Warning, body: Some(b), .. } if b == "careful"))
    })
    .await;
    let notifies = h.events.lock().iter().filter(|e| matches!(e, IdeEvent::Notify { .. })).count();
    assert_eq!(
        notifies, 1,
        "showMessageRequest is now a question with actions, not a notification; info and developer notices are not surfaced"
    );

    // A JetBrains preview build past its date keeps running but stops serving after a grace
    // period: its status says the build expired (the UI offers the update), once per instance.
    let expired = |e: &IdeEvent| matches!(e, IdeEvent::LanguageServer { status: ide_core::event::ServerStatus::Ready | ide_core::event::ServerStatus::Busy, message: Some(m), .. } if m.contains("has expired"));
    peer.notify(
        "window/showMessage",
        json!({ "type": 2, "message": "Your JetBrains license has expired or is no longer valid. The language server keeps working for a short grace period; renew or activate a license to avoid interruption." }),
    )
    .unwrap();
    peer.notify(
        "window/logMessage",
        json!({ "type": 3, "message": "#LicenseManager - License gate: Parked(reason=GraceExpired)" }),
    )
    .unwrap();
    peer.notify("window/showMessage", json!({ "type": 2, "message": "after" })).unwrap();
    eventually(|| h.events.lock().iter().any(|e| matches!(e, IdeEvent::Notify { body: Some(b), .. } if b == "after")))
        .await;
    assert_eq!(h.events.lock().iter().filter(|e| expired(e)).count(), 1);
    assert!(
        !h.events.lock().iter().any(|e| matches!(e, IdeEvent::Notify { body: Some(b), .. } if b.contains("license"))),
        "the license notice is not shown as is"
    );

    // Dynamically registered capability is now usable.
    s.respond(
        "textDocument/documentHighlight",
        json!([{ "range": {"start":{"line":0,"character":0},"end":{"line":0,"character":3}}, "kind": 3 }]),
    );
    let hl = h.mgr.document_highlights(_doc, Pos::new(0, 1)).await.unwrap();
    assert_eq!(hl[0].kind, HighlightKind::Write);
}

#[tokio::test(flavor = "multi_thread")]
async fn progress_tasks_and_busy_status() {
    let h = harness(&[("mock", incremental_caps())]);
    h.open("a.mk", "x");
    h.wait_status("mock", ServerStatus::Ready).await;
    let peer = h.launcher.state("mock").peer();
    peer.notify(
        "$/progress",
        json!({ "token": 1, "value": { "kind": "begin", "title": "Indexing", "percentage": 0 } }),
    )
    .unwrap();
    peer.notify(
        "$/progress",
        json!({ "token": 1, "value": { "kind": "report", "message": "3/10", "percentage": 30 } }),
    )
    .unwrap();
    h.wait_status("mock", ServerStatus::Busy).await;
    peer.notify("$/progress", json!({ "token": 1, "value": { "kind": "end" } })).unwrap();
    h.wait_status("mock", ServerStatus::Ready).await;
    let tasks: Vec<(String, Option<String>, Option<f32>, bool)> = h
        .events
        .lock()
        .iter()
        .filter_map(|e| match e {
            IdeEvent::Task { title, message, fraction, done, .. } => {
                Some((title.clone(), message.clone(), *fraction, *done))
            }
            _ => None,
        })
        .collect();
    assert_eq!(tasks.len(), 3);
    assert_eq!(tasks[0], ("Indexing".into(), None, Some(0.0), false));
    assert_eq!(tasks[1], ("Indexing".into(), Some("3/10".into()), Some(0.3), false));
    assert!(tasks[2].3);
}

#[tokio::test(start_paused = true)]
async fn a_progress_task_that_stops_reporting_is_marked_but_stays_open() {
    let h = harness(&[("mock", incremental_caps())]);
    h.open("a.mk", "x");
    h.wait_status("mock", ServerStatus::Ready).await;
    let peer = h.launcher.state("mock").peer();
    peer.notify(
        "$/progress",
        json!({ "token": "mvn", "value": {
            "kind": "begin",
            "title": "Initialize Workspace",
            "message": "Importing Maven project(s) - https://maven.example/",
            "percentage": 44,
        } }),
    )
    .unwrap();
    h.wait_status("mock", ServerStatus::Busy).await;
    // The import is blocked on a repository that never answers: nothing reports again.
    tokio::time::advance(Duration::from_secs(200)).await;
    h.wait_status("mock", ServerStatus::Ready).await;
    let marked = h.events.lock().iter().rev().find_map(|e| match e {
        IdeEvent::Task { title, message, fraction, done, .. } if title == "Initialize Workspace" && !done => {
            Some((message.clone(), *fraction))
        }
        _ => None,
    });
    let (message, fraction) = marked.expect("the task stays open");
    let message = message.expect("the last message is kept");
    assert!(message.contains("no progress for 180 s"), "{message}");
    assert_eq!(fraction, Some(0.44), "the bar keeps its last value");
    assert!(
        !h.events
            .lock()
            .iter()
            .any(|e| matches!(e, IdeEvent::Task { title, done: true, .. } if title == "Initialize Workspace")),
        "a stalled task must not be closed"
    );

    // A late report brings it back to Busy and finishes in the same task.
    peer.notify(
        "$/progress",
        json!({ "token": "mvn", "value": { "kind": "report", "message": "halfway", "percentage": 60 } }),
    )
    .unwrap();
    h.wait_status("mock", ServerStatus::Busy).await;
    peer.notify("$/progress", json!({ "token": "mvn", "value": { "kind": "end" } })).unwrap();
    h.wait_status("mock", ServerStatus::Ready).await;
    assert!(
        h.events.lock().iter().any(|e| matches!(e, IdeEvent::Task { title, message: Some(m), done: true, .. } if title == "Initialize Workspace" && m == "halfway")),
        "the same task ends with the final message"
    );
}

/// While a server says it is loading the project (rust-analyzer: `serverStatus`
/// not quiescent) an empty or withdrawn answer is asked again once loading moves
/// on. `$/progress` alone (background indexing, `cargo check`) doesn't wait.
#[tokio::test(flavor = "multi_thread")]
async fn navigation_waits_for_a_server_that_is_still_loading() {
    #[derive(Clone, Copy, Debug)]
    enum Answer {
        Empty,
        ContentModified,
    }
    for answer in [Answer::Empty, Answer::ContentModified] {
        let h = harness(&[("mock", incremental_caps())]);
        let (doc, path) = h.open("a.mk", "fn foo() {}\nfoo();\n");
        h.wait_status("mock", ServerStatus::Ready).await;
        let s = h.launcher.state("mock");
        let peer = s.peer();
        peer.notify("experimental/serverStatus", json!({ "health": "ok", "quiescent": false })).unwrap();
        h.wait_status("mock", ServerStatus::Busy).await;
        if let Answer::ContentModified = answer {
            s.errors.lock().insert("textDocument/definition".into(), (-32801, "content modified".into()));
        }
        let mgr = h.mgr.clone();
        let goto = tokio::spawn(async move { mgr.goto(doc, Pos::new(1, 1), GotoKind::Definition).await });
        eventually(|| !s.requested("textDocument/definition").is_empty()).await;
        assert!(!goto.is_finished(), "{answer:?}: an answer while loading is not final");

        s.errors.lock().clear();
        let r = json!({"start":{"line":0,"character":3},"end":{"line":0,"character":6}});
        s.respond("textDocument/definition", json!({ "uri": uri_of(&path), "range": r }));
        peer.notify("experimental/serverStatus", json!({ "health": "ok", "quiescent": true })).unwrap();
        let defs = tokio::time::timeout(Duration::from_secs(10), goto).await.unwrap().unwrap().unwrap();
        assert_eq!(defs, vec![ide_core::Location::file(path.clone(), rng(0, 3, 0, 6))], "{answer:?}");
        h.wait_status("mock", ServerStatus::Ready).await;
    }

    // Hover documentation the same way.
    let h = harness(&[("mock", incremental_caps())]);
    let (doc, _) = h.open("a.mk", "x");
    h.wait_status("mock", ServerStatus::Ready).await;
    let s = h.launcher.state("mock");
    s.peer().notify("experimental/serverStatus", json!({ "health": "ok", "quiescent": false })).unwrap();
    h.wait_status("mock", ServerStatus::Busy).await;
    let mgr = h.mgr.clone();
    let hover = tokio::spawn(async move { mgr.hover(doc, Pos::new(0, 0), Default::default()).await });
    eventually(|| !s.requested("textDocument/hover").is_empty()).await;
    s.respond("textDocument/hover", json!({ "contents": "docs" }));
    s.peer().notify("experimental/serverStatus", json!({ "health": "ok", "quiescent": true })).unwrap();
    let hover = tokio::time::timeout(Duration::from_secs(10), hover).await.unwrap().unwrap().unwrap();
    assert!(hover.is_some());

    // "Nothing here" is the answer at once: rust-analyzer loaded with `cargo check`
    // running, and a server without `serverStatus` indexing in the background.
    for quiescent in [Some(true), None] {
        let h = harness(&[("mock", incremental_caps())]);
        let (doc, _) = h.open("a.mk", "x");
        h.wait_status("mock", ServerStatus::Ready).await;
        let s = h.launcher.state("mock");
        let peer = s.peer();
        if let Some(q) = quiescent {
            peer.notify("experimental/serverStatus", json!({ "health": "ok", "quiescent": q })).unwrap();
        }
        peer.notify("$/progress", json!({ "token": "bg", "value": { "kind": "begin", "title": "Indexing" } })).unwrap();
        h.wait_status("mock", ServerStatus::Busy).await;
        let defs = tokio::time::timeout(Duration::from_secs(2), h.mgr.goto(doc, Pos::new(0, 0), GotoKind::Definition))
            .await
            .unwrap_or_else(|_| panic!("{quiescent:?}: no wait for background work"))
            .unwrap();
        assert!(defs.is_empty());
        assert_eq!(s.requested("textDocument/definition").len(), 1, "{quiescent:?}");
    }
}

/// vtsls answers from a single-file syntax server until its semantic server has loaded the
/// project: Go to Definition on an imported name leads to the import itself. While vtsls
/// reports `Initializing '…'`, such an answer is asked again once loading ends; afterwards a
/// same-file answer (a local declaration) is final at once.
#[tokio::test(flavor = "multi_thread")]
async fn vtsls_definition_into_its_own_import_waits_for_the_project_to_load() {
    let h = harness_configured("typescript", "ts", &[("vtsls", incremental_caps())], |cfg| cfg.tsserver_project = true);
    std::fs::write(h.root.join("tsconfig.json"), "{}").unwrap();
    let leaf = h.root.join("lib/leaf.ts");
    std::fs::create_dir_all(leaf.parent().unwrap()).unwrap();
    std::fs::write(&leaf, "export const getValue = () => 1;\n").unwrap();
    let (doc, path) = h.open("consumer.ts", "import { getValue } from './lib';\ngetValue();\n");
    h.wait_status("vtsls", ServerStatus::Ready).await;
    let s = h.launcher.state("vtsls");
    let peer = s.peer();
    let begin = json!({ "kind": "begin", "title": "Initializing 'tsconfig.json'" });
    peer.notify("$/progress", json!({ "token": "init", "value": begin })).unwrap();
    h.wait_status("vtsls", ServerStatus::Busy).await;
    let import = json!({"start":{"line":0,"character":9},"end":{"line":0,"character":17}});
    s.respond("textDocument/definition", json!({ "uri": uri_of(&path), "range": import }));
    let mgr = h.mgr.clone();
    let goto = tokio::spawn(async move { mgr.goto(doc, Pos::new(1, 1), GotoKind::Definition).await });
    eventually(|| !s.requested("textDocument/definition").is_empty()).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(!goto.is_finished(), "the import is not the declaration while the project loads");

    let declaration = json!({"start":{"line":0,"character":13},"end":{"line":0,"character":21}});
    s.respond("textDocument/definition", json!({ "uri": uri_of(&leaf), "range": declaration }));
    peer.notify("$/progress", json!({ "token": "init", "value": { "kind": "end" } })).unwrap();
    let defs = tokio::time::timeout(Duration::from_secs(10), goto).await.unwrap().unwrap().unwrap();
    assert_eq!(defs, vec![ide_core::Location::file(leaf.clone(), rng(0, 13, 0, 21))]);

    // Loaded: a declaration in the same file is the answer at once.
    let asked = s.requested("textDocument/definition").len();
    s.respond("textDocument/definition", json!({ "uri": uri_of(&path), "range": import }));
    let defs = tokio::time::timeout(Duration::from_secs(2), h.mgr.goto(doc, Pos::new(0, 10), GotoKind::Definition))
        .await
        .expect("no wait once the project is loaded")
        .unwrap();
    assert_eq!(defs, vec![ide_core::Location::file(path.clone(), rng(0, 9, 0, 17))]);
    assert_eq!(s.requested("textDocument/definition").len(), asked + 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn progress_titled_with_an_executable_path_shows_the_program_name() {
    let h = harness(&[("mock", incremental_caps())]);
    h.open("a.mk", "x");
    h.wait_status("mock", ServerStatus::Ready).await;
    let peer = h.launcher.state("mock").peer();
    let title = "/Users/thomas/Library/Application Support/mbx/bin/cargo check";
    peer.notify("$/progress", json!({ "token": "fc", "value": { "kind": "begin", "title": title } })).unwrap();
    peer.notify("$/progress", json!({ "token": "fc", "value": { "kind": "report", "message": "tauri_plugin (lib)" } }))
        .unwrap();
    peer.notify("$/progress", json!({ "token": "fc", "value": { "kind": "end" } })).unwrap();
    eventually(|| h.events.lock().iter().any(|e| matches!(e, IdeEvent::Task { done: true, .. }))).await;
    let titles: Vec<String> = h
        .events
        .lock()
        .iter()
        .filter_map(|e| match e {
            IdeEvent::Task { title, .. } => Some(title.clone()),
            _ => None,
        })
        .collect();
    assert_eq!(titles, ["cargo check"; 3]);
}

/// PHPantom reuses a fixed token for concurrent requests: begin, begin, end, end.
/// Every task it started ends, and the server reads ready afterwards.
#[tokio::test(flavor = "multi_thread")]
async fn a_progress_token_begun_again_ends_the_task_it_replaces() {
    let h = harness(&[("mock", incremental_caps())]);
    h.open("a.mk", "x");
    h.wait_status("mock", ServerStatus::Ready).await;
    let peer = h.launcher.state("mock").peer();
    let progress =
        |token: &str, kind: &str, title: &str| json!({ "token": token, "value": { "kind": kind, "title": title } });
    for kind in ["begin", "begin", "end", "end"] {
        peer.notify("$/progress", progress("find_references", kind, "Finding references")).unwrap();
    }
    // Notifications are handled in order: once this task ended, so did everything above.
    peer.notify("$/progress", progress("later", "begin", "Indexing")).unwrap();
    peer.notify("$/progress", progress("later", "end", "Indexing")).unwrap();
    eventually(|| {
        h.events.lock().iter().any(|e| matches!(e, IdeEvent::Task { title, done: true, .. } if title == "Indexing"))
    })
    .await;
    let (mut begun, mut ended) = (Vec::new(), Vec::new());
    for e in h.events.lock().iter() {
        if let IdeEvent::Task { id, title, done, .. } = e
            && title == "Finding references"
        {
            if *done { ended.push(*id) } else { begun.push(*id) }
        }
    }
    assert_eq!(begun.len(), 2);
    for id in &begun {
        assert_eq!(ended.iter().filter(|e| *e == id).count(), 1, "every task ends once: {begun:?} {ended:?}");
    }
    h.wait_status("mock", ServerStatus::Ready).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn toml_progress_quirk_ignores_server_tokens_left_open_after_cancel() {
    let registry = LanguageRegistry::load(None).unwrap();
    let php = registry.get(&LanguageId::new("php")).unwrap();
    let quirk = &php.language_servers.iter().find(|s| s.name == "phpantom").unwrap().ignored_progress_token_prefixes;
    let h = harness_configured("php", "php", &[("mock", incremental_caps())], |cfg| {
        cfg.ignored_progress_token_prefixes = quirk.clone();
    });
    let (doc, path) = h.open("a.php", "<?php target();");
    h.wait_status("mock", ServerStatus::Ready).await;
    let server = h.launcher.state("mock");
    let peer = server.peer();
    let progress = |token, kind, title| {
        peer.notify("$/progress", json!({ "token": token, "value": { "kind": kind, "title": title } })).unwrap();
    };
    let method = "textDocument/references";
    let search = || h.mgr.references_streaming(doc, Pos::new(0, 7), true, false, true, Default::default(), None);

    progress("find_references/1", "begin", "Find References");
    progress("find_references", "begin", "Find References");
    progress("goto_implementation/1", "begin", "Go to Implementation");
    progress("find_references_index/1", "begin", "Indexing");
    h.wait_status("mock", ServerStatus::Busy).await;
    server.errors.lock().insert(method.into(), (-32800, "Canceled".into()));
    assert_eq!(search().await.unwrap_err().kind, ide_core::error::ErrorKind::Cancelled);

    server.errors.lock().remove(method);
    server.respond(
        method,
        json!([{
            "uri": uri_of(&path),
            "range": { "start": { "line": 0, "character": 6 }, "end": { "line": 0, "character": 12 } }
        }]),
    );
    progress("find_references/2", "begin", "Find References");
    assert_eq!(search().await.unwrap().locations.len(), 1);
    progress("find_references/2", "end", "Find References");
    progress("find_references_index/1", "end", "Indexing");
    h.wait_status("mock", ServerStatus::Ready).await;

    let events = h.events.lock();
    assert!(!events.iter().any(
        |e| matches!(e, IdeEvent::Task { title, .. } if title == "Find References" || title == "Go to Implementation")
    ));
    assert!(events.iter().any(|e| matches!(e, IdeEvent::Task { title, done: false, .. } if title == "Indexing")));
    assert!(events.iter().any(|e| matches!(e, IdeEvent::Task { title, done: true, .. } if title == "Indexing")));
}

#[tokio::test(flavor = "multi_thread")]
async fn replacing_progress_keeps_cancellation_reports_and_indexing_on_the_new_task() {
    let h = harness(&[("mock", incremental_caps())]);
    let (doc, _) = h.open("a.mk", "target");
    h.wait_status("mock", ServerStatus::Ready).await;
    let s = h.launcher.state("mock");
    let peer = s.peer();
    let begin = |title| json!({ "token": 7, "value": { "kind": "begin", "title": title, "cancellable": true } });
    let task_of = |title: &str| {
        h.events.lock().iter().find_map(|e| match e {
            IdeEvent::Task { id, title: t, done: false, .. } if t == title => Some(*id),
            _ => None,
        })
    };
    peer.notify("$/progress", begin("Old work")).unwrap();
    h.wait_status("mock", ServerStatus::Busy).await;
    let old = task_of("Old work").unwrap();
    let mgr = h.mgr.clone();
    let search = tokio::spawn(async move {
        mgr.references_streaming(doc, Pos::new(0, 1), true, true, true, Default::default(), None).await
    });
    eventually(|| !s.requested("textDocument/references").is_empty()).await;

    peer.notify("$/progress", begin("New work")).unwrap();
    peer.notify(
        "$/progress",
        json!({ "token": 7, "value": { "kind": "report", "message": "Halfway", "percentage": 50 } }),
    )
    .unwrap();
    eventually(|| {
        h.events.lock().iter().any(|e| matches!(e, IdeEvent::Task { title, message: Some(m), fraction: Some(f), done: false, .. } if title == "New work" && m == "Halfway" && *f == 0.5))
    })
    .await;
    let new = task_of("New work").unwrap();
    assert_ne!(old, new);
    assert!(!ide_core::task::cancel(old), "a replaced task cannot cancel its successor");
    assert!(ide_core::task::cancel(new));
    eventually(|| !s.notified("window/workDoneProgress/cancel").is_empty()).await;
    assert_eq!(s.notified("window/workDoneProgress/cancel"), [json!({ "token": 7 })]);
    assert_eq!(h.statuses("mock").last(), Some(&ServerStatus::Busy));
    assert!(!search.is_finished(), "replacement must not release a search waiting for idle");
    let refs =
        h.mgr.references_streaming(doc, Pos::new(0, 1), true, false, true, Default::default(), None).await.unwrap();
    assert_eq!(refs.incomplete, Some(ReferencesIncomplete::Indexing));

    for _ in 0..2 {
        peer.notify("$/progress", json!({ "token": 7, "value": { "kind": "end" } })).unwrap();
    }
    h.wait_status("mock", ServerStatus::Ready).await;
    let refs = tokio::time::timeout(Duration::from_secs(5), search).await.unwrap().unwrap().unwrap();
    assert_eq!(refs.incomplete, None);
    // A later task is a barrier for both end notifications. It starts only after the search
    // finished: one that is still running would see the barrier as indexing.
    peer.notify("$/progress", json!({ "token": "barrier", "value": { "kind": "begin", "title": "Barrier" } })).unwrap();
    peer.notify("$/progress", json!({ "token": "barrier", "value": { "kind": "end" } })).unwrap();
    eventually(|| {
        h.events.lock().iter().any(|e| matches!(e, IdeEvent::Task { title, done: true, .. } if title == "Barrier"))
    })
    .await;
    assert!(!ide_core::task::cancel(new));
    let events = h.events.lock();
    for id in [old, new] {
        assert_eq!(
            events.iter().filter(|e| matches!(e, IdeEvent::Task { id: t, done: true, .. } if *t == id)).count(),
            1
        );
    }
    assert!(
        !events
            .iter()
            .any(|e| matches!(e, IdeEvent::Task { id, message: Some(m), .. } if *id == old && m == "Halfway"))
    );
}

/// A server that ignores `window/workDoneProgress/cancel` (Pyright waiting on a workspace
/// that never loads) does not keep the task "Cancelling…": it ends after a grace period,
/// once, and later reports on the token change nothing. A server that ends it in time ends it.
#[tokio::test(flavor = "multi_thread")]
async fn a_cancelled_progress_the_server_never_ends_ends_on_its_own() {
    let h = harness(&[("mock", incremental_caps())]);
    h.open("a.mk", "x");
    h.wait_status("mock", ServerStatus::Ready).await;
    let s = h.launcher.state("mock");
    let peer = s.peer();
    let begin = |token: &str, title: &str| json!({ "token": token, "value": { "kind": "begin", "title": title, "cancellable": true } });
    let task_of = |title: &str| {
        h.events.lock().iter().find_map(|e| match e {
            IdeEvent::Task { id, title: t, done: false, .. } if t == title => Some(*id),
            _ => None,
        })
    };
    let ends = |task: TaskId| {
        h.events.lock().iter().filter(|e| matches!(e, IdeEvent::Task { id, done: true, .. } if *id == task)).count()
    };
    peer.notify("$/progress", begin("ignored", "Finding references")).unwrap();
    peer.notify("$/progress", begin("honoured", "Indexing")).unwrap();
    eventually(|| task_of("Finding references").is_some() && task_of("Indexing").is_some()).await;
    h.wait_status("mock", ServerStatus::Busy).await;
    let (ignored, honoured) = (task_of("Finding references").unwrap(), task_of("Indexing").unwrap());

    assert!(ide_core::task::cancel(ignored));
    assert!(ide_core::task::cancel(honoured));
    eventually(|| s.notified("window/workDoneProgress/cancel").len() == 2).await;
    peer.notify("$/progress", json!({ "token": "honoured", "value": { "kind": "end" } })).unwrap();
    eventually(|| ends(honoured) == 1).await;
    assert_eq!(ends(ignored), 0, "the server still has its grace period");

    eventually(|| ends(ignored) == 1).await;
    h.wait_status("mock", ServerStatus::Ready).await;
    // Late reports on the token reach no task.
    peer.notify("$/progress", json!({ "token": "ignored", "value": { "kind": "report", "message": "late" } })).unwrap();
    peer.notify("$/progress", json!({ "token": "ignored", "value": { "kind": "end" } })).unwrap();
    peer.notify("$/progress", begin("after", "After")).unwrap();
    eventually(|| task_of("After").is_some()).await;
    assert_eq!(ends(ignored), 1);
    assert_eq!(ends(honoured), 1);
    assert!(!h.events.lock().iter().any(|e| matches!(e, IdeEvent::Task { message: Some(m), .. } if m == "late")));
}

#[tokio::test(flavor = "multi_thread")]
async fn cancelling_a_cancellable_progress_task_asks_the_server_to_stop() {
    let h = harness(&[("mock", incremental_caps())]);
    h.open("a.mk", "x");
    h.wait_status("mock", ServerStatus::Ready).await;
    let s = h.launcher.state("mock");
    let peer = s.peer();
    let begin = |token: Value, cancellable: bool| json!({ "token": token, "value": { "kind": "begin", "title": "Building", "cancellable": cancellable } });
    peer.notify("$/progress", begin(json!(7), true)).unwrap();
    peer.notify("$/progress", begin(json!("plain"), false)).unwrap();
    let task_of = |want: bool| {
        h.events.lock().iter().find_map(|e| match e {
            IdeEvent::Task { id, cancellable, done: false, .. } if *cancellable == want => Some(*id),
            _ => None,
        })
    };
    eventually(|| task_of(true).is_some() && task_of(false).is_some()).await;
    let (cancellable, plain) = (task_of(true).unwrap(), task_of(false).unwrap());
    assert!(!ide_core::task::cancel(plain), "the server did not offer to cancel it");
    assert!(ide_core::task::cancel(cancellable));
    eventually(|| !s.notified("window/workDoneProgress/cancel").is_empty()).await;
    assert_eq!(s.notified("window/workDoneProgress/cancel"), [json!({ "token": 7 })]);
    // Once it ended there is nothing left to cancel.
    peer.notify("$/progress", json!({ "token": 7, "value": { "kind": "end" } })).unwrap();
    eventually(|| {
        h.events.lock().iter().any(|e| matches!(e, IdeEvent::Task { id, done: true, .. } if *id == cancellable))
    })
    .await;
    assert!(!ide_core::task::cancel(cancellable));
}

#[tokio::test(flavor = "multi_thread")]
async fn angular_project_loading_shows_as_progress() {
    let h = harness(&[("mock", incremental_caps())]);
    h.open("a.mk", "x");
    h.wait_status("mock", ServerStatus::Ready).await;
    let peer = h.launcher.state("mock").peer();
    peer.notify("angular/projectLoadingStart", Value::Null).unwrap();
    h.wait_status("mock", ServerStatus::Busy).await;
    peer.notify("angular/projectLoadingFinish", Value::Null).unwrap();
    h.wait_status("mock", ServerStatus::Ready).await;
    let tasks: Vec<(String, bool)> = h
        .events
        .lock()
        .iter()
        .filter_map(|e| match e {
            IdeEvent::Task { title, done, .. } => Some((title.clone(), *done)),
            _ => None,
        })
        .collect();
    assert_eq!(tasks, [("Loading Angular project".into(), false), ("Loading Angular project".into(), true)]);
}

#[tokio::test(flavor = "multi_thread")]
async fn crash_restarts_and_reopens_documents() {
    let h = harness(&[("mock", incremental_caps())]);
    let (doc, path) = h.open("a.mk", "one");
    h.wait_status("mock", ServerStatus::Ready).await;
    let s = h.launcher.state("mock");
    let uri = uri_of(&path);
    eventually(|| s.docs.lock().contains_key(&uri)).await;
    s.peer()
        .notify(
            "textDocument/publishDiagnostics",
            json!({ "uri": uri, "diagnostics": [
        { "range": {"start":{"line":0,"character":0},"end":{"line":0,"character":1}}, "message": "e" }] }),
        )
        .unwrap();
    eventually(|| {
        h.events.lock().iter().any(|e| matches!(e, IdeEvent::Diagnostics { items, .. } if !items.is_empty()))
    })
    .await;

    // Edit while running, then crash.
    h.mgr.did_change(doc, 2, &[change(rng(0, 3, 0, 3), " two")], &|| unreachable!());
    eventually(|| s.docs.lock().get(&uri).map(String::as_str) == Some("one two")).await;
    s.peer().kill();

    eventually(|| h.statuses("mock").contains(&ServerStatus::Crashed)).await;
    // Diagnostics of the dead instance are withdrawn.
    eventually(|| h.events.lock().iter().any(|e| matches!(e, IdeEvent::Diagnostics { items, .. } if items.is_empty())))
        .await;
    eventually(|| s.launches.load(Ordering::SeqCst) == 2).await;
    h.wait_status("mock", ServerStatus::Ready).await;
    eventually(|| s.docs.lock().get(&uri).map(String::as_str) == Some("one two")).await;
    let opens = s.notified("textDocument/didOpen");
    assert_eq!(opens.last().unwrap()["textDocument"]["version"], 2);

    // Features work again on the new instance.
    s.respond("textDocument/hover", json!({ "contents": { "kind": "markdown", "value": "hi" } }));
    let hover = h.mgr.hover(doc, Pos::new(0, 1), Default::default()).await.unwrap().unwrap();
    assert_eq!(hover.contents.value, "hi");
}

/// A restart during a long start (a project import) returns when the instance is up and
/// running, and does not hold up `reconfigure` and `shutdown_all` meanwhile.
#[tokio::test(flavor = "multi_thread")]
async fn restart_does_not_hold_the_reconfigure_lock_while_the_server_starts() {
    let h = harness(&[("mock", incremental_caps())]);
    h.open("a.mk", "x");
    h.wait_status("mock", ServerStatus::Ready).await;
    let s = h.launcher.state("mock");
    let gate = Arc::new(Gate::default());
    *s.initialize_gate.lock() = Some(gate.clone());
    let id = h.mgr.servers()[0].id;
    let restart = tokio::spawn({
        let mgr = h.mgr.clone();
        async move { mgr.restart(id).await }
    });
    eventually(|| gate.entered()).await;
    let reconfigured = tokio::time::timeout(Duration::from_secs(2), h.mgr.reconfigure()).await;
    gate.open();
    reconfigured.expect("a restart still waiting for the server to start must not block reconfigure");
    restart.await.unwrap().unwrap();
    assert_eq!(h.mgr.servers()[0].status, ServerStatus::Ready);
}

#[tokio::test(flavor = "multi_thread")]
async fn gives_up_after_repeated_crashes_and_manual_restart_works() {
    let h = harness(&[("mock", incremental_caps())]);
    h.open("a.mk", "x");
    let s = h.launcher.state("mock");
    let count = |status| h.statuses("mock").iter().filter(|s| **s == status).count();
    for n in 1..=4 {
        // Counted, not the last status: a restart may already have replaced it.
        eventually(|| count(ServerStatus::Ready) == n).await;
        assert_eq!(s.launches.load(Ordering::SeqCst), n);
        s.peer().kill();
        eventually(|| count(ServerStatus::Crashed) == n).await;
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(s.launches.load(Ordering::SeqCst), 4, "initial start + 3 restarts");
    let last = h.events.lock().iter().rev().find_map(|e| match e {
        IdeEvent::LanguageServer { message, .. } => message.clone(),
        _ => None,
    });
    assert!(last.unwrap().contains("restart it manually"));

    let id = h.mgr.servers()[0].id;
    h.mgr.restart(id).await.unwrap();
    assert_eq!(s.launches.load(Ordering::SeqCst), 5);
    assert_eq!(h.mgr.servers()[0].status, ServerStatus::Ready);
}

/// Asking for a file's running server registers one without starting it (#13637).
#[tokio::test(flavor = "multi_thread")]
async fn restarting_a_server_nothing_has_needed_starts_no_process() {
    let h = harness_for("java", "java", &[("mock", incremental_caps())], &[]);
    assert!(!h.mgr.has_java_server(&[h.root.join("A.java")]));
    let id = h.mgr.servers()[0].id;
    assert_eq!(h.mgr.used_servers().len(), 0);
    h.mgr.restart(id).await.unwrap();
    let s = h.launcher.state("mock");
    assert_eq!(s.launches.load(Ordering::SeqCst), 0);

    h.open("A.java", "x");
    h.wait_status("mock", ServerStatus::Ready).await;
    assert_eq!(h.mgr.used_servers().len(), 1);
    // Stopped by the user it stays listed, and a restart starts it.
    h.mgr.stop(id).await.unwrap();
    assert_eq!(h.mgr.used_servers()[0].status, ServerStatus::Stopped);
    h.mgr.restart(id).await.unwrap();
    assert_eq!(s.launches.load(Ordering::SeqCst), 2);
}

/// The timer stops a web server without an open file; what it reported about files nobody opened stays
/// until it runs again or the file changes.
#[tokio::test(flavor = "multi_thread")]
async fn an_unused_web_server_stops_and_starts_with_the_next_file() {
    let h = harness(&[("eslint", incremental_caps()), ("mock", incremental_caps())]);
    let (doc, _) = h.open("a.mk", "one");
    for name in ["eslint", "mock"] {
        h.wait_status(name, ServerStatus::Ready).await;
    }
    let (config, other) = (h.root.join("tsconfig.json"), h.root.join("jsconfig.json"));
    let eslint = h.launcher.state("eslint");
    for path in [&config, &other] {
        let range = json!({"start":{"line":0,"character":0},"end":{"line":0,"character":1}});
        let report = json!({ "uri": uri_of(path), "diagnostics": [{ "range": range, "message": "bad option" }] });
        eslint.peer().notify("textDocument/publishDiagnostics", report).unwrap();
    }
    let shown = |path: &Path| {
        h.events.lock().iter().rev().find_map(|e| match e {
            IdeEvent::Diagnostics { path: p, items, .. } if p == path => Some(items.len()),
            _ => None,
        })
    };
    eventually(|| shown(&config) == Some(1) && shown(&other) == Some(1)).await;

    h.mgr.stop_idle_servers(Duration::ZERO).await;
    assert_eq!(h.launcher.state("eslint").launches.load(Ordering::SeqCst), 1);
    assert!(h.mgr.servers().iter().all(|s| s.status == ServerStatus::Ready), "a file is open");
    h.mgr.did_close(doc);
    h.mgr.stop_idle_servers(Duration::from_secs(60)).await;
    assert!(h.mgr.servers().iter().all(|s| s.status == ServerStatus::Ready), "used a moment ago");

    h.mgr.stop_idle_servers(Duration::ZERO).await;
    let status = |name: &str| h.mgr.servers().into_iter().find(|s| s.name == name).unwrap().status;
    assert_eq!((status("eslint"), status("mock")), (ServerStatus::Stopped, ServerStatus::Ready));
    assert_eq!((shown(&config), shown(&other)), (Some(1), Some(1)));
    h.mgr.watched_files_changed(&[], std::slice::from_ref(&other), &[], &[]);
    assert_eq!((shown(&config), shown(&other)), (Some(1), Some(0)));

    h.open("b.mk", "two");
    eventually(|| eslint.launches.load(Ordering::SeqCst) == 2 && status("eslint") == ServerStatus::Ready).await;
    assert_eq!(shown(&config), Some(0), "the new instance reports it again");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_web_server_with_a_request_or_a_task_is_not_idle() {
    let h = harness(&[("vtsls", incremental_caps())]);
    let (doc, _) = h.open("a.mk", "one");
    h.wait_status("vtsls", ServerStatus::Ready).await;
    h.mgr.did_close(doc);
    let progress = |value: Value| {
        let s = h.launcher.state("vtsls");
        s.peer().notify("$/progress", json!({ "token": "load", "value": value })).unwrap();
    };
    let tasks = |done: bool| {
        h.events
            .lock()
            .iter()
            .any(|e| matches!(e, IdeEvent::Task { title, done: d, .. } if title == "Loading" && *d == done))
    };
    progress(json!({ "kind": "begin", "title": "Loading" }));
    eventually(|| tasks(false)).await;
    h.mgr.stop_idle_servers(Duration::ZERO).await;
    assert_eq!(h.mgr.servers()[0].status, ServerStatus::Busy);
    progress(json!({ "kind": "end" }));
    eventually(|| tasks(true)).await;
    h.mgr.stop_idle_servers(Duration::ZERO).await;
    assert_eq!(h.mgr.servers()[0].status, ServerStatus::Stopped);
}

/// A search asks only running servers: the timer's stop must not cost it symbols. The user's does.
#[tokio::test(flavor = "multi_thread")]
async fn a_symbol_search_starts_servers_the_timer_stopped() {
    let mut caps = incremental_caps();
    caps["workspaceSymbolProvider"] = json!(true);
    let h = harness(&[("vtsls", caps), ("eslint", incremental_caps())]);
    let (vtsls, eslint) = (h.launcher.state("vtsls"), h.launcher.state("eslint"));
    // Like tsserver: no project before a file of it was open.
    *vtsls.responder.lock() = Some(Arc::new(|s: &MockState, method: &str, _: &Value| {
        (method == "workspace/symbol").then(|| {
            let opened = s.notified("textDocument/didOpen");
            if opened.len() < s.launches.load(Ordering::SeqCst) {
                return json!([]);
            }
            json!([{ "name": "Thing", "kind": 5, "location": { "uri": opened[0]["textDocument"]["uri"], "range": {
                "start": {"line": 0, "character": 0}, "end": {"line": 0, "character": 1} } } }])
        })
    }));
    let search = async || h.mgr.workspace_symbols("Thing", Default::default()).await.map(|s| s.len());
    let (doc, path) = h.open("a.mk", "one");
    for name in ["vtsls", "eslint"] {
        h.wait_status(name, ServerStatus::Ready).await;
    }
    h.mgr.did_close(doc);
    h.mgr.stop_idle_servers(Duration::ZERO).await;
    assert!(h.mgr.servers().iter().all(|s| s.status == ServerStatus::Stopped));

    assert_eq!(search().await.unwrap(), 1);
    assert_eq!(vtsls.launches.load(Ordering::SeqCst), 2);
    assert_eq!(eslint.launches.load(Ordering::SeqCst), 1, "it finds no symbols");
    eventually(|| notified_for(&vtsls, &path, "textDocument/didClose") == 2).await;

    let id = h.mgr.servers().iter().find(|s| s.name == "vtsls").unwrap().id;
    h.mgr.stop_idle_servers(Duration::ZERO).await;
    h.mgr.stop(id).await.unwrap();
    assert!(search().await.is_err());
    assert_eq!(vtsls.launches.load(Ordering::SeqCst), 2);
}

/// One malformed diagnostic costs only itself, not the file's other problems.
#[tokio::test(flavor = "multi_thread")]
async fn a_malformed_diagnostic_does_not_drop_the_others() {
    let h = harness(&[("mock", incremental_caps())]);
    let (_, path) = h.open("a.mk", "one");
    h.wait_status("mock", ServerStatus::Ready).await;
    let uri = uri_of(&path);
    let range = json!({"start":{"line":0,"character":0},"end":{"line":0,"character":1}});
    h.launcher
        .state("mock")
        .peer()
        .notify(
            "textDocument/publishDiagnostics",
            json!({ "uri": uri, "diagnostics": [
                { "range": range, "message": "first" },
                { "message": "no range" },
                { "range": range, "message": 7 },
                { "range": range, "message": "last" }] }),
        )
        .unwrap();
    eventually(|| {
        h.events.lock().iter().any(|e| match e {
            IdeEvent::Diagnostics { items, .. } => {
                items.iter().map(|d| d.message.as_str()).collect::<Vec<_>>() == ["first", "last"]
            }
            _ => false,
        })
    })
    .await;
}

/// The `initialize` error is the crash report's reason, not "terminated unexpectedly", and
/// a server that never gets past `initialize` gives up like any other crash loop.
#[tokio::test(flavor = "multi_thread")]
async fn a_failed_initialize_is_reported_with_its_reason_and_gives_up() {
    let h = harness(&[("mock", incremental_caps())]);
    let s = h.launcher.state("mock");
    s.errors.lock().insert("initialize".into(), (-32603, "no workspace".into()));
    h.open("a.mk", "x");
    let count = |status| h.statuses("mock").iter().filter(|s| **s == status).count();
    eventually(|| count(ServerStatus::Crashed) == 4).await;
    let messages: Vec<String> = h
        .events
        .lock()
        .iter()
        .filter_map(|e| match e {
            IdeEvent::LanguageServer { status: ServerStatus::Crashed, message, .. } => message.clone(),
            _ => None,
        })
        .collect();
    assert!(
        messages[0].contains("failed to start: initialize failed (server error -32603: no workspace)"),
        "{messages:?}"
    );
    assert!(messages[0].ends_with("Restarting…"));
    assert!(messages[3].ends_with("restart it manually."), "{messages:?}");
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(s.launches.load(Ordering::SeqCst), 4, "initial start + 3 restarts");
}

/// The client tells servers it retries semantic tokens, inlay hints and code lens that they
/// withdrew with `ContentModified` (`staleRequestSupport`), so it must.
#[tokio::test(flavor = "multi_thread")]
async fn withdrawn_editor_decoration_requests_are_asked_again() {
    let h = harness(&[("mock", incremental_caps())]);
    let (doc, _) = h.open("a.mk", "let x = 1");
    h.wait_status("mock", ServerStatus::Ready).await;
    let s = h.launcher.state("mock");
    let range = json!({"start":{"line":0,"character":0},"end":{"line":0,"character":1}});
    let cases = [
        ("textDocument/semanticTokens/full", json!({ "data": [0, 0, 1, 0, 0] })),
        ("textDocument/inlayHint", json!([{ "position": {"line":0,"character":0}, "label": "x" }])),
        ("textDocument/codeLens", json!([{ "range": range, "command": { "title": "t", "command": "c" } }])),
    ];
    for (method, answer) in cases {
        s.errors.lock().insert(method.into(), (-32801, "content modified".into()));
        let mgr = h.mgr.clone();
        let request = tokio::spawn(async move {
            match method {
                "textDocument/semanticTokens/full" => mgr.semantic_tokens(doc).await.map(|r| r.is_some()),
                "textDocument/inlayHint" => {
                    mgr.inlay_hints(doc, Range::new(Pos::new(0, 0), Pos::new(0, 9))).await.map(|v| v.len() == 1)
                }
                _ => mgr.code_lens(doc, true).await.map(|v| v.len() == 1),
            }
        });
        eventually(|| !s.requested(method).is_empty()).await;
        s.errors.lock().remove(method);
        s.respond(method, answer);
        let answered = tokio::time::timeout(Duration::from_secs(5), request).await.unwrap().unwrap();
        assert!(answered.unwrap_or(false), "{method} was not asked again");
        assert_eq!(s.requested(method).len(), 2, "{method}");
    }
}

/// A server that supports semantic token deltas is asked for one after its first answer, and
/// the edits are applied to the tokens it sent; a delta it can't give falls back to everything.
#[tokio::test(flavor = "multi_thread")]
async fn semantic_tokens_are_updated_with_deltas() {
    let mut caps = incremental_caps();
    caps["semanticTokensProvider"]["full"] = json!({ "delta": true });
    let h = harness(&[("mock", caps)]);
    let (doc, _) = h.open("a.mk", "let x = 1\nlet y = 2");
    h.wait_status("mock", ServerStatus::Ready).await;
    let s = h.launcher.state("mock");
    const FULL: &str = "textDocument/semanticTokens/full";
    const DELTA: &str = "textDocument/semanticTokens/full/delta";

    s.respond(FULL, json!({ "resultId": "1", "data": [0, 4, 1, 1, 1, 1, 4, 1, 1, 1] }));
    assert_eq!(h.mgr.semantic_tokens(doc).await.unwrap().unwrap().data, [0, 4, 1, 1, 1, 1, 4, 1, 1, 1]);
    assert!(s.requested(DELTA).is_empty());

    // `y` loses its declaration modifier and becomes a function.
    s.respond(DELTA, json!({ "resultId": "2", "edits": [{ "start": 8, "deleteCount": 2, "data": [0, 0] }] }));
    assert_eq!(h.mgr.semantic_tokens(doc).await.unwrap().unwrap().data, [0, 4, 1, 1, 1, 1, 4, 1, 0, 0]);
    assert_eq!(s.requested(DELTA)[0]["previousResultId"], "1");
    assert_eq!(s.requested(FULL).len(), 1);

    // The next delta builds on the one before.
    s.respond(DELTA, json!({ "resultId": "3", "edits": [{ "start": 5, "deleteCount": 5 }] }));
    assert_eq!(h.mgr.semantic_tokens(doc).await.unwrap().unwrap().data, [0, 4, 1, 1, 1]);
    assert_eq!(s.requested(DELTA)[1]["previousResultId"], "2");

    // An edit outside the tokens it was computed from: everything is asked for again.
    s.respond(DELTA, json!({ "resultId": "4", "edits": [{ "start": 50, "deleteCount": 1 }] }));
    s.respond(FULL, json!({ "resultId": "5", "data": [1, 4, 1, 0, 0] }));
    assert_eq!(h.mgr.semantic_tokens(doc).await.unwrap().unwrap().data, [1, 4, 1, 0, 0]);
    assert_eq!(s.requested(FULL).len(), 2);

    // So is a delta the server refuses.
    s.errors.lock().insert(DELTA.into(), (-32603, "unknown result id".into()));
    s.respond(FULL, json!({ "data": [0, 0, 3, 0, 0] }));
    assert_eq!(h.mgr.semantic_tokens(doc).await.unwrap().unwrap().data, [0, 0, 3, 0, 0]);
    assert_eq!(s.requested(DELTA).last().unwrap()["previousResultId"], "5");
    assert_eq!(s.requested(FULL).len(), 3);

    // Without a `resultId` there is nothing to build on.
    s.errors.lock().remove(DELTA);
    let deltas = s.requested(DELTA).len();
    h.mgr.semantic_tokens(doc).await.unwrap();
    assert_eq!(s.requested(DELTA).len(), deltas);
    assert_eq!(s.requested(FULL).len(), 4);
}

/// A server that can't send a whole file's tokens (gopls refuses files over 100 KB) but answers
/// ranges: the document is asked by range from then on, without a whole-file request each time.
#[tokio::test(flavor = "multi_thread")]
async fn semantic_tokens_fall_back_to_ranges_when_the_whole_file_fails() {
    let mut caps = incremental_caps();
    caps["semanticTokensProvider"]["range"] = json!(true);
    let h = harness(&[("mock", caps)]);
    let (doc, _) = h.open("a.mk", "let x = 1\nlet y = 2\nlet z = 3");
    h.wait_status("mock", ServerStatus::Ready).await;
    let s = h.launcher.state("mock");
    const FULL: &str = "textDocument/semanticTokens/full";
    const RANGE: &str = "textDocument/semanticTokens/range";

    s.errors.lock().insert(FULL.into(), (0, "semantic tokens: range a.mk too large (258839 > 100000)".into()));
    let answer = h.mgr.semantic_tokens(doc).await.unwrap().unwrap();
    assert!(answer.by_range && answer.data.is_empty());
    assert_eq!(answer.token_types, ["function", "variable"]);

    // Range answers are relative to the start of the file, like whole-file ones.
    s.respond(RANGE, json!({ "data": [1, 4, 1, 1, 1, 1, 4, 1, 0, 0] }));
    let lines = Range::new(Pos::new(1, 0), Pos::new(2, 9));
    let tokens = h.mgr.semantic_tokens_range(doc, lines, CancellationToken::new()).await.unwrap().unwrap();
    assert_eq!(tokens.data, [1, 4, 1, 1, 1, 2, 4, 1, 0, 0]);
    assert_eq!(
        s.requested(RANGE)[0]["range"],
        json!({"start":{"line":1,"character":0},"end":{"line":2,"character":9}})
    );

    // The whole file is not asked again for this server instance.
    assert!(h.mgr.semantic_tokens(doc).await.unwrap().unwrap().by_range);
    assert_eq!(s.requested(FULL).len(), 1);
}

/// Without range support a failed whole-file request stays an error: there is nothing to fall back to.
#[tokio::test(flavor = "multi_thread")]
async fn semantic_tokens_without_range_support_report_the_failure() {
    let h = harness(&[("mock", incremental_caps())]);
    let (doc, _) = h.open("a.mk", "let x = 1");
    h.wait_status("mock", ServerStatus::Ready).await;
    let s = h.launcher.state("mock");
    s.errors.lock().insert("textDocument/semanticTokens/full".into(), (0, "too large".into()));
    assert!(h.mgr.semantic_tokens(doc).await.is_err());
    let lines = Range::new(Pos::new(0, 0), Pos::new(0, 9));
    assert!(h.mgr.semantic_tokens_range(doc, lines, CancellationToken::new()).await.unwrap().is_none());
}

/// A `null` answer for semantic tokens means the server has none, not an error.
#[tokio::test(flavor = "multi_thread")]
async fn semantic_tokens_null_answers_mean_none() {
    let mut caps = incremental_caps();
    caps["semanticTokensProvider"]["full"] = json!({ "delta": true });
    caps["semanticTokensProvider"]["range"] = json!(true);
    let h = harness(&[("mock", caps)]);
    let (doc, _) = h.open("a.mk", "let x = 1");
    h.wait_status("mock", ServerStatus::Ready).await;
    let s = h.launcher.state("mock");
    const FULL: &str = "textDocument/semanticTokens/full";
    const DELTA: &str = "textDocument/semanticTokens/full/delta";
    const RANGE: &str = "textDocument/semanticTokens/range";

    s.respond(FULL, Value::Null);
    assert!(h.mgr.semantic_tokens(doc).await.unwrap().is_none());

    // A cached resultId makes the next call ask for a delta; a `null` delta falls back to a
    // full request, whose `null` answer again means none.
    s.respond(FULL, json!({ "resultId": "1", "data": [0, 4, 1, 1, 1] }));
    assert_eq!(h.mgr.semantic_tokens(doc).await.unwrap().unwrap().data, [0, 4, 1, 1, 1]);
    s.respond(DELTA, Value::Null);
    s.respond(FULL, Value::Null);
    assert!(h.mgr.semantic_tokens(doc).await.unwrap().is_none());
    assert_eq!(s.requested(DELTA).len(), 1);
    assert_eq!(s.requested(FULL).len(), 3);

    s.respond(RANGE, Value::Null);
    let lines = Range::new(Pos::new(0, 0), Pos::new(0, 9));
    assert!(h.mgr.semantic_tokens_range(doc, lines, CancellationToken::new()).await.unwrap().is_none());
}

/// A server disabled in settings while its crash backoff is still sleeping stays gone: the
/// pending restart must not bring it back as a process nothing lists or stops.
#[tokio::test(flavor = "multi_thread")]
async fn a_server_disabled_during_its_crash_backoff_does_not_restart() {
    let h = harness(&[("mock", incremental_caps()), ("other", incremental_caps())]);
    h.open("a.mk", "x");
    h.wait_status("mock", ServerStatus::Ready).await;
    let s = h.launcher.state("mock");
    s.peer().kill();
    eventually(|| h.statuses("mock").contains(&ServerStatus::Crashed)).await;
    h.mgr.set_servers_hook(Box::new(|_, configs| configs.iter().filter(|c| c.name == "other").cloned().collect()));
    h.mgr.reconfigure().await;
    eventually(|| h.removed("mock")).await;
    tokio::time::sleep(Duration::from_millis(1200)).await;
    assert_eq!(s.launches.load(Ordering::SeqCst), 1, "no restart after the server was dropped");
}

/// The whole workspace root deleted: the server can never start again
/// (its cwd is gone), so the crash drops the entry instead of restarting.
#[tokio::test(flavor = "multi_thread")]
async fn a_crash_below_a_deleted_workspace_root_drops_the_server() {
    let h = harness(&[("mock", incremental_caps())]);
    h.open("a.mk", "x");
    h.wait_status("mock", ServerStatus::Ready).await;
    let s = h.launcher.state("mock");

    // A crash on a root that still exists restarts; removing it changes that.
    s.peer().kill();
    eventually(|| h.statuses("mock").contains(&ServerStatus::Crashed)).await;
    eventually(|| s.launches.load(Ordering::SeqCst) == 2).await;
    h.wait_status("mock", ServerStatus::Ready).await;

    std::fs::remove_dir_all(&h.root).unwrap();
    s.peer().kill();
    eventually(|| h.removed("mock")).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(s.launches.load(Ordering::SeqCst), 2, "no restart with a dead working directory");
}

/// The root deleted while a crash backoff is still sleeping: the pending
/// restart must drop the server rather than leave a permanently "Crashed" row.
#[tokio::test(flavor = "multi_thread")]
async fn root_deleted_during_crash_backoff_drops_the_server() {
    let h = harness(&[("mock", incremental_caps())]);
    h.open("a.mk", "x");
    h.wait_status("mock", ServerStatus::Ready).await;
    let s = h.launcher.state("mock");

    // Crash with the root alive: "Crashed" is published before the backoff
    // sleep, so removing the root here lands inside that window.
    s.peer().kill();
    eventually(|| h.statuses("mock").contains(&ServerStatus::Crashed)).await;
    std::fs::remove_dir_all(&h.root).unwrap();
    eventually(|| h.removed("mock")).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(s.launches.load(Ordering::SeqCst), 1, "no restart with a dead working directory");
}

/// A manual restart with the root gone fails instead of spawning into a dead cwd.
#[tokio::test(flavor = "multi_thread")]
async fn restarting_below_a_deleted_workspace_root_fails() {
    let h = harness(&[("mock", incremental_caps())]);
    h.open("a.mk", "x");
    h.wait_status("mock", ServerStatus::Ready).await;
    let id = h.mgr.servers()[0].id;

    std::fs::remove_dir_all(&h.root).unwrap();
    let err = h.mgr.restart(id).await.unwrap_err();
    assert_eq!(err.kind, ide_core::error::ErrorKind::Unavailable);
    assert!(err.message.contains("workspace root"), "{err:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn missing_server_reports_once() {
    let h = harness(&[("ghost", json!({}))]);
    h.launcher.state("ghost").missing.store(true, Ordering::SeqCst);
    let (doc, _) = h.open("a.mk", "x");
    h.wait_status("ghost", ServerStatus::Missing).await;
    h.open("b.mk", "y");
    tokio::time::sleep(Duration::from_millis(100)).await;
    let missing: Vec<Option<String>> = h
        .events
        .lock()
        .iter()
        .filter_map(|e| match e {
            IdeEvent::LanguageServer { status: ServerStatus::Missing, message, .. } => Some(message.clone()),
            _ => None,
        })
        .collect();
    assert_eq!(missing, vec![Some("install ghost".to_owned())]);
    let err = h.mgr.hover(doc, Pos::new(0, 0), Default::default()).await.unwrap_err();
    assert_eq!(err.kind, ide_core::error::ErrorKind::Unavailable);
    assert_eq!(h.mgr.document_symbols(doc).await.unwrap(), None);
    assert!(h.mgr.semantic_tokens(doc).await.unwrap().is_none());
}

#[tokio::test(flavor = "multi_thread")]
async fn checking_a_document_saves_it_and_waits_for_fresh_diagnostics() {
    let h = harness(&[("mock", incremental_caps())]);
    let s = h.launcher.state("mock");
    let (doc, path) = h.open("a.mk", "bad\n");
    h.wait_status("mock", ServerStatus::Ready).await;
    // The server answers the save with a publish, as an on-save check (`cargo check`) does.
    let (server, uri) = (s.clone(), uri_of(&path));
    let publisher = tokio::spawn(async move {
        eventually(|| !server.notified("textDocument/didSave").is_empty()).await;
        let diag = json!({ "range": {"start":{"line":0,"character":0},"end":{"line":0,"character":3}},
                           "severity": 1, "message": "on save" });
        server.peer().notify("textDocument/publishDiagnostics", json!({ "uri": uri, "diagnostics": [diag] })).unwrap();
    });
    let cancel = CancellationToken::new();
    let changed = Some(std::time::Instant::now());
    let check = h.mgr.check_document(doc, changed, Duration::from_secs(20), &cancel).await.unwrap();
    publisher.await.unwrap();
    assert_eq!(check.diagnostics.iter().map(|d| d.message.as_str()).collect::<Vec<_>>(), ["on save"]);
    assert!(check.servers[0].checked && !check.servers[0].incomplete, "{:?}", check.servers);

    // A change the server never answered: what it has is reported as not fresh.
    let changed = Some(std::time::Instant::now());
    let stale = h.mgr.check_document(doc, changed, Duration::from_millis(800), &cancel).await.unwrap();
    assert!(stale.servers[0].checked && stale.servers[0].incomplete, "{:?}", stale.servers);
    assert_eq!(stale.diagnostics.len(), 1);

    // The text changed before the call (the file watcher reloaded it), so the caller saw no
    // change of its own: the old publication is still not fresh.
    h.mgr.did_change(doc, 2, &[change(rng(0, 0, 0, 3), "good")], &|| "good\n".to_owned());
    let reloaded = h.mgr.check_document(doc, None, Duration::from_millis(800), &cancel).await.unwrap();
    assert!(reloaded.servers[0].incomplete, "{:?}", reloaded.servers);

    // A late publication tagged with the old version is no answer for the current text.
    s.peer()
        .notify("textDocument/publishDiagnostics", json!({ "uri": uri_of(&path), "version": 1, "diagnostics": [] }))
        .unwrap();
    let late = h.mgr.check_document(doc, None, Duration::from_millis(800), &cancel).await.unwrap();
    assert!(late.servers[0].incomplete, "{:?}", late.servers);
    // One for the current version is.
    s.peer()
        .notify("textDocument/publishDiagnostics", json!({ "uri": uri_of(&path), "version": 2, "diagnostics": [] }))
        .unwrap();
    let fresh = h.mgr.check_document(doc, None, Duration::from_secs(5), &cancel).await.unwrap();
    assert!(fresh.servers[0].checked && !fresh.servers[0].incomplete, "{:?}", fresh.servers);
}

#[tokio::test(flavor = "multi_thread")]
async fn checking_a_document_reports_servers_that_cannot_check() {
    let cancel = CancellationToken::new();
    let h = harness(&[("ghost", json!({}))]);
    h.launcher.state("ghost").missing.store(true, Ordering::SeqCst);
    let (doc, _) = h.open("a.mk", "x");
    h.wait_status("ghost", ServerStatus::Missing).await;
    let check = h.mgr.check_document(doc, None, Duration::from_secs(5), &cancel).await.unwrap();
    assert!(check.diagnostics.is_empty());
    let s = &check.servers[0];
    assert_eq!((s.name.as_str(), s.status, s.checked), ("ghost", ServerStatus::Missing, false));
    assert_eq!(s.message.as_deref(), Some("install ghost"));

    let h = harness(&[("mock", incremental_caps())]);
    h.mgr.set_config_hook(Box::new(|cfg, _| cfg.launch_error = Some("needs JDK 21".into())));
    let (doc, _) = h.open("a.mk", "x");
    h.wait_status("mock", ServerStatus::Misconfigured).await;
    let check = h.mgr.check_document(doc, None, Duration::from_secs(5), &cancel).await.unwrap();
    assert_eq!(check.servers[0].status, ServerStatus::Misconfigured);
    assert!(check.servers[0].message.as_deref().is_some_and(|m| m.contains("needs JDK 21")), "{:?}", check.servers);
    assert!(!check.servers[0].checked);
}

#[tokio::test(flavor = "multi_thread")]
async fn launch_error_fails_without_starting_the_server() {
    let h = harness(&[("mock", incremental_caps())]);
    h.mgr.set_config_hook(Box::new(|cfg, _| cfg.launch_error = Some("needs JDK 21".into())));
    assert!(!h.mgr.serves_path(&h.root.join("a.mk")), "batch inspection skips it");
    h.open("a.mk", "x");
    // Not a crash: nothing ran, the configuration has to change.
    h.wait_status("mock", ServerStatus::Misconfigured).await;
    assert_eq!(h.launcher.state("mock").launches.load(Ordering::SeqCst), 0);
    let reason = h.events.lock().iter().find_map(|e| match e {
        IdeEvent::LanguageServer { status: ServerStatus::Misconfigured, message, .. } => message.clone(),
        _ => None,
    });
    assert_eq!(reason.as_deref(), Some("needs JDK 21"));
    assert!(!h.statuses("mock").contains(&ServerStatus::Crashed));
}

#[tokio::test(flavor = "multi_thread")]
async fn preparation_refreshes_config_and_survives_unchanged_settings() {
    use std::sync::atomic::AtomicBool;
    let h = harness(&[("mock", incremental_caps())]);
    let prepared = Arc::new(AtomicBool::new(false));
    let started = Arc::new(AtomicUsize::new(0));
    let (release, wait) = std::sync::mpsc::channel();
    let wait = Mutex::new(wait);
    h.mgr.set_config_hook(Box::new({
        let prepared = prepared.clone();
        move |cfg, _| {
            cfg.launch_error = (!prepared.load(Ordering::SeqCst)).then(|| "needs runtime".into());
        }
    }));
    h.mgr.set_prepare_hook(Box::new({
        let started = started.clone();
        move |_, _, cancel| {
            started.fetch_add(1, Ordering::SeqCst);
            wait.lock().recv_timeout(Duration::from_secs(5)).unwrap();
            assert!(!cancel.is_cancelled(), "unchanged settings cancelled preparation");
            prepared.store(true, Ordering::SeqCst);
        }
    }));
    h.open("a.mk", "x");
    eventually(|| started.load(Ordering::SeqCst) > 0).await;
    h.mgr.reconfigure().await;
    release.send(()).unwrap();
    h.wait_status("mock", ServerStatus::Ready).await;
    assert_eq!(started.load(Ordering::SeqCst), 1);
    assert_eq!(h.launcher.state("mock").launches.load(Ordering::SeqCst), 1);
}

/// Intelephense applies the PHP version only to documents it parses after reading its
/// configuration: once that is answered, servers that opt in get their open documents again.
#[tokio::test(flavor = "multi_thread")]
async fn configuration_answer_resyncs_open_documents_of_opted_in_servers() {
    let h = harness_configured("mock", "mk", &[("mock", incremental_caps()), ("extra", incremental_caps())], |cfg| {
        cfg.resync_on_configuration = cfg.name == "mock"
    });
    let (doc, path) = h.open("a.mk", "enum A {}");
    let uri = uri_of(&path);
    let (s, extra) = (h.launcher.state("mock"), h.launcher.state("extra"));
    h.wait_status("mock", ServerStatus::Ready).await;
    h.wait_status("extra", ServerStatus::Ready).await;
    eventually(|| s.docs.lock().contains_key(&uri) && extra.docs.lock().contains_key(&uri)).await;
    h.mgr.did_change(doc, 2, &[change(rng(0, 9, 0, 9), "\n")], &|| unreachable!());
    eventually(|| s.notified("textDocument/didChange").len() == 1).await;

    let items = |section: &str| json!({ "items": [{ "section": section }] });
    let options = json!([{ "flag": true, "nested": { "deep": 1 } }]);
    let answer: Value = extra.peer().request("workspace/configuration", items("extra"), None).await.unwrap();
    assert_eq!(answer, options);
    // The mock handles what arrives in order, answers included: a re-sync sent before the
    // answer would hold it back here.
    let gate = Arc::new(Gate::default());
    *s.held.lock() = Some(("textDocument/didChange".into(), gate.clone()));
    let peer = s.peer();
    let request = peer.request::<_, Value>("workspace/configuration", items("mock"), None);
    let answer = tokio::time::timeout(Duration::from_secs(10), request).await.expect("re-sync sent before the answer");
    assert_eq!(answer.unwrap(), options);
    eventually(|| gate.entered()).await;
    assert_eq!(s.notified("textDocument/didChange").len(), 1);
    gate.open();
    eventually(|| s.notified("textDocument/didChange").len() == 2).await;
    assert_eq!(
        s.notified("textDocument/didChange")[1],
        json!({ "textDocument": { "uri": uri, "version": 2 }, "contentChanges": [{ "text": "enum A {}\n" }] })
    );
    assert_eq!(s.docs.lock()[&uri], "enum A {}\n");

    // A notification sent after both answers reaches the servers after anything they triggered.
    h.mgr.did_save(doc, "enum A {}\n");
    eventually(|| extra.notified("textDocument/didSave").len() == 1 && s.notified("textDocument/didSave").len() == 1)
        .await;
    assert_eq!(s.notified("textDocument/didChange").len(), 2, "one re-sync per answer");
    let methods: Vec<String> = extra.notifications.lock().iter().map(|(m, _)| m.clone()).collect();
    assert_eq!(
        methods,
        [
            "initialized",
            "workspace/didChangeConfiguration",
            "textDocument/didOpen",
            "textDocument/didChange",
            "textDocument/didSave"
        ]
    );
    assert_eq!(s.launches.load(Ordering::SeqCst), 1);
}

/// Godot publishes diagnostics only for documents it is sent: saving one open file re-sends the
/// others, and a returning window re-sends them all after the editor rescanned the project.
#[tokio::test(flavor = "multi_thread")]
async fn editor_attached_servers_recheck_other_open_documents_on_save_and_focus() {
    let h = harness_configured("mock", "mk", &[("mock", incremental_caps())], |cfg| {
        cfg.connect = Some("127.0.0.1:9".into());
    });
    let (doc_a, path_a) = h.open("a.mk", "a");
    let (_doc_b, path_b) = h.open("b.mk", "b");
    let uri_a = uri_of(&path_a);
    let uri_b = uri_of(&path_b);
    let s = h.launcher.state("mock");
    h.wait_status("mock", ServerStatus::Ready).await;
    eventually(|| s.docs.lock().contains_key(&uri_a) && s.docs.lock().contains_key(&uri_b)).await;

    let changes = || s.notified("textDocument/didChange");
    let before_save = changes().len();
    h.mgr.did_save(doc_a, "a");
    eventually(|| changes().len() > before_save).await;
    assert_eq!(changes().last().unwrap()["textDocument"]["uri"], uri_b.as_str());
    assert_eq!(changes().last().unwrap()["contentChanges"][0]["text"], "b");

    let before_focus = changes().len();
    h.mgr.recheck_editor_attached_documents();
    eventually(|| changes().len() >= before_focus + 2).await;
    let after = changes();
    let uris: Vec<&str> = after[before_focus..].iter().map(|v| v["textDocument"]["uri"].as_str().unwrap()).collect();
    assert!(uris.contains(&uri_a.as_str()) && uris.contains(&uri_b.as_str()), "{uris:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn shared_eslint_probes_only_html_for_a_matching_parser() {
    let servers = [("eslint", incremental_caps())];
    let h = harness_languages(&[("javascript", "js", &servers), ("html", "html", &servers)], |cfg| {
        cfg.settings = Some(json!({ "validate": "on" }));
    });
    let (_, script) = h.open("app.js", "alert(1)");
    h.wait_status("eslint", ServerStatus::Ready).await;
    let template = h.root.join("demo.component.html");
    h.mgr.did_open(DocId::next(), &template, &LanguageId::new("html"), 1, "<div/>");
    let items = json!({ "items": [
        { "scopeUri": uri_of(&template), "section": "" },
        { "scopeUri": uri_of(&script), "section": "" },
    ] });
    let response: Value =
        h.launcher.state("eslint").peer().request("workspace/configuration", items, None).await.unwrap();
    assert_eq!(response[0]["validate"], "probe");
    assert_eq!(response[1]["validate"], "on");
    let params = json!({ "textDocument": { "uri": uri_of(&template) } });
    h.launcher.state("eslint").peer().request::<_, Value>("eslint/probeFailed", params, None).await.unwrap();
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn eslint_configuration_includes_workspace_folder() {
    let h = harness_configured("mock", "mk", &[("eslint", incremental_caps()), ("mock", incremental_caps())], |cfg| {
        if cfg.name == "eslint" {
            cfg.settings = Some(json!({ "workingDirectory": { "mode": "auto" } }));
        }
    });
    h.open("a.mk", "x");
    h.wait_status("eslint", ServerStatus::Ready).await;
    h.wait_status("mock", ServerStatus::Ready).await;
    let items = json!({ "items": [{ "section": "" }] });
    let eslint: Value =
        h.launcher.state("eslint").peer().request("workspace/configuration", items.clone(), None).await.unwrap();
    assert_eq!(
        eslint,
        json!([{
            "flag": true,
            "nested": { "deep": 1 },
            "workingDirectory": { "mode": "auto" },
            "workspaceFolder": {
                "uri": uri_of(&h.root),
                "name": h.root.file_name().unwrap().to_string_lossy(),
            },
        }])
    );
    let other: Value = h.launcher.state("mock").peer().request("workspace/configuration", items, None).await.unwrap();
    assert_eq!(other, json!([{ "flag": true, "nested": { "deep": 1 } }]));
}

/// Pyright asks only for `python`: the interpreter is at the top of the options, the analysis
/// settings are under `settings` (#11280).
#[tokio::test(flavor = "multi_thread")]
async fn a_section_kept_in_both_places_is_answered_whole() {
    let h = harness_configured("mock", "mk", &[("mock", incremental_caps())], |cfg| {
        cfg.initialization_options = Some(
            toml::Value::try_from(json!({
                "python": { "pythonPath": "/env/python", "analysis": { "logLevel": "Trace" } },
                "settings": { "python": { "analysis": { "extraPaths": ["/deps/lib"], "logLevel": "Error" } } },
            }))
            .unwrap(),
        );
    });
    h.open("a.mk", "x");
    h.wait_status("mock", ServerStatus::Ready).await;
    let items = json!({ "items": [{ "section": "python" }, { "section": "python.analysis" }] });
    let answer: Value = h.launcher.state("mock").peer().request("workspace/configuration", items, None).await.unwrap();
    let analysis = json!({ "extraPaths": ["/deps/lib"], "logLevel": "Trace" });
    assert_eq!(answer, json!([{ "pythonPath": "/env/python", "analysis": analysis }, analysis]));
}

/// The server's own section is answered with its own settings block, not with the whole
/// configuration wrapped again: Intelephense asks `intelephense` and reads `files` and
/// `environment` off the answer, and the Workspace Configuration editor saves the
/// settings under the server's name (`{"intelephense": {...}}`) (#7609).
#[tokio::test(flavor = "multi_thread")]
async fn the_server_s_own_section_is_answered_with_its_own_block() {
    let h = harness_configured("mock", "mk", &[("mock", incremental_caps())], |cfg| {
        cfg.settings = Some(json!({ "mock": { "files": { "maxSize": 5000000, "exclude": ["**/var/**"] } } }));
    });
    h.open("a.mk", "x");
    h.wait_status("mock", ServerStatus::Ready).await;
    let state = h.launcher.state("mock");
    let items = json!({ "items": [{ "section": "mock" }, { "section": "mock.files" }, { "section": "" }] });
    let answer: Value = state.peer().request("workspace/configuration", items, None).await.unwrap();
    assert_eq!(answer[0], json!({ "files": { "maxSize": 5000000, "exclude": ["**/var/**"] } }));
    // A dotted sub-section is looked up inside the wrapped block.
    assert_eq!(answer[1], json!({ "maxSize": 5000000, "exclude": ["**/var/**"] }));
    // An empty section still names the whole configuration (merged with the defaults).
    assert_eq!(
        answer[2],
        json!({
            "flag": true,
            "mock": { "files": { "maxSize": 5000000, "exclude": ["**/var/**"] } },
            "nested": { "deep": 1 },
        })
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn settings_changes_reach_servers_without_restarts() {
    let h = harness(&[("mock", incremental_caps()), ("extra", incremental_caps())]);
    let settings: Arc<Mutex<Option<Value>>> = Default::default();
    let disabled: Arc<Mutex<Vec<String>>> = Default::default();
    {
        let settings = settings.clone();
        h.mgr.set_config_hook(Box::new(move |cfg, _| cfg.settings = settings.lock().clone()));
    }
    {
        let disabled = disabled.clone();
        h.mgr.set_servers_hook(Box::new(move |_, defined| {
            defined.iter().filter(|c| !disabled.lock().contains(&c.name)).cloned().collect()
        }));
    }
    h.open("a.mk", "x");
    h.wait_status("mock", ServerStatus::Ready).await;
    h.wait_status("extra", ServerStatus::Ready).await;

    // Only `settings` changed: pushed to the running server, which keeps running.
    let s = h.launcher.state("mock");
    *settings.lock() = Some(json!({ "nested": { "other": 2 } }));
    h.mgr.reconfigure().await;
    eventually(|| s.notified("workspace/didChangeConfiguration").len() == 2).await;
    assert_eq!(
        s.notified("workspace/didChangeConfiguration")[1],
        json!({ "settings": { "flag": true, "nested": { "deep": 1, "other": 2 } } })
    );
    assert_eq!(s.launches.load(Ordering::SeqCst), 1);
    let cfg: Value = s
        .peer()
        .request("workspace/configuration", json!({ "items": [{ "section": "nested.other" }] }), None)
        .await
        .unwrap();
    assert_eq!(cfg, json!([2]));

    // Disabled: stopped and forgotten; enabled again: attached to the open document.
    disabled.lock().push("extra".into());
    h.mgr.reconfigure().await;
    assert_eq!(h.mgr.servers().iter().map(|s| s.name.as_str()).collect::<Vec<_>>(), ["mock"]);
    assert_eq!(h.statuses("extra").last(), Some(&ServerStatus::Stopped));
    assert!(h.removed("extra"));
    assert!(!h.removed("mock"));
    disabled.lock().clear();
    h.mgr.reconfigure().await;
    h.wait_status("extra", ServerStatus::Ready).await;
    eventually(|| h.launcher.state("extra").notified("textDocument/didOpen").len() == 2).await;
    assert_eq!(s.launches.load(Ordering::SeqCst), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn java_formatter_profiles_reach_initialization_and_live_configuration_without_restart() {
    let h = harness_configured("java", "java", &[("jdtls", incremental_caps())], |cfg| {
        cfg.initialization_options = Some(
            toml::Value::try_from(json!({
                "settings": {"java": {"autobuild": {"enabled": false}}}
            }))
            .unwrap(),
        );
    });
    let data = tempfile::tempdir().unwrap();
    std::fs::write(h.root.join("custom.xml"), "<profiles/>").unwrap();
    let style = Arc::new(Mutex::new(ide_core::editor_settings::LanguageCodeStyle {
        formatter: Some("intellij".into()),
        formatter_path: Some("custom.xml".into()),
        ..Default::default()
    }));
    h.mgr.set_config_hook(Box::new({
        let style = style.clone();
        let root = h.root.clone();
        let data = data.path().to_path_buf();
        move |cfg, _| ide_lsp::jdtls::configure_formatter(cfg, Some(&style.lock()), &root, &data, None).unwrap()
    }));
    h.open("Main.java", "public class Main {}");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    let state = h.launcher.state("jdtls");
    let init = state.requested("initialize")[0].clone();
    assert_eq!(
        init["initializationOptions"]["settings"]["java"]["format"]["settings"]["profile"],
        "OpenIDEA IntelliJ IDEA"
    );
    for mode in ["custom", "default", "intellij", "default"] {
        style.lock().formatter = Some(mode.into());
        h.mgr.reconfigure().await;
        let expected = match mode {
            "custom" => uri_of(&h.root.join("custom.xml")),
            "intellij" => uri_of(&data.path().join("lsp/jdtls/intellij.xml")),
            _ => String::new(),
        };
        eventually(|| {
            state
                .notified("workspace/didChangeConfiguration")
                .last()
                .is_some_and(|p| p["settings"]["java"]["format"]["settings"]["url"] == expected)
        })
        .await;
        let result: Value = state
            .peer()
            .request(
                "workspace/configuration",
                json!({
                    "items": [{"section": "java.format.settings"}, {"section": "java.autobuild.enabled"}]
                }),
                None,
            )
            .await
            .unwrap();
        assert_eq!(result[0]["url"], expected);
        assert_eq!(result[0]["profile"], if mode == "intellij" { "OpenIDEA IntelliJ IDEA" } else { "" });
        assert_eq!(result[1], false);
        assert_eq!(state.launches.load(Ordering::SeqCst), 1);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn java_source_paths_reach_initialization_live_configuration_and_builds() {
    let h = harness_configured("java", "java", &[("jdtls", incremental_caps())], |cfg| {
        cfg.initialization_options = Some(
            toml::Value::try_from(json!({
                "bundles": [], "settings": {"java": {"project": {"referencedLibraries": ["lib/**/*.jar"]}}}
            }))
            .unwrap(),
        );
    });
    let paths = Arc::new(Mutex::new(Some(vec!["src/main/java".into()])));
    h.mgr.set_config_hook(Box::new({
        let paths = paths.clone();
        move |cfg, _| ide_lsp::jdtls::configure_source_paths(cfg, paths.lock().clone())
    }));
    let (_, file) = h.open("Main.java", "public class Main {}");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    let state = h.launcher.state("jdtls");
    let init = state.requested("initialize")[0].clone();
    assert_eq!(init["initializationOptions"]["settings"]["java"]["project"]["sourcePaths"], json!(["src/main/java"]));
    assert_eq!(init["initializationOptions"]["triggerFiles"], json!([uri_of(&file)]));
    *paths.lock() = Some(vec!["generated".into(), "tests".into()]);
    h.mgr.reconfigure().await;
    eventually(|| {
        state
            .notified("workspace/didChangeConfiguration")
            .last()
            .is_some_and(|p| p["settings"]["java"]["project"]["sourcePaths"] == json!(["generated", "tests"]))
    })
    .await;
    let notification = state.notified("workspace/didChangeConfiguration").pop().unwrap();
    assert_eq!(notification["settings"]["java"]["project"]["referencedLibraries"], json!(["lib/**/*.jar"]));
    assert_eq!(state.launches.load(Ordering::SeqCst), 1);
    state.respond("java/buildWorkspace", json!(1));
    assert_eq!(
        h.mgr.java_build(&h.root, false, &Default::default()).await.unwrap(),
        ide_lsp::jdtls::JavaBuildStatus::Succeeded
    );
    assert_eq!(state.requested("java/buildWorkspace"), vec![json!(false)]);

    // Removing the last hint restores importer inference. Omitting a setting
    // in didChangeConfiguration would retain jdtls's previous preference.
    *paths.lock() = None;
    h.mgr.reconfigure().await;
    eventually(|| state.launches.load(Ordering::SeqCst) == 2).await;
    h.wait_status("jdtls", ServerStatus::Ready).await;
    let init = state.requested("initialize").pop().unwrap();
    assert!(init["initializationOptions"]["settings"]["java"]["project"].get("sourcePaths").is_none());
    assert_eq!(init["initializationOptions"]["triggerFiles"], json!([uri_of(&file)]));
}

#[tokio::test(flavor = "multi_thread")]
async fn java_build_waits_for_a_reconfigured_server_to_restart() {
    let h = harness_for("java", "java", &[("jdtls", incremental_caps())], &[]);
    h.open("App.java", "class App {}\n");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    let state = h.launcher.state("jdtls");
    state.respond("java/buildWorkspace", json!(1));
    let gate = Arc::new(Gate::default());
    *state.held.lock() = Some(("exit".into(), gate.clone()));
    h.mgr.set_config_hook(Box::new(|cfg, _| cfg.args.push("--new-configuration".into())));
    let reconfigure = tokio::spawn({
        let mgr = h.mgr.clone();
        async move { mgr.reconfigure().await }
    });
    eventually(|| gate.entered()).await;
    let mut build = tokio::spawn({
        let (mgr, root) = (h.mgr.clone(), h.root.clone());
        async move { mgr.java_build(&root, false, &Default::default()).await }
    });
    let early = tokio::time::timeout(Duration::from_millis(100), &mut build).await;
    gate.open();
    reconfigure.await.unwrap();
    assert!(early.is_err(), "a planned restart must not fail a pending build: {early:?}");
    assert_eq!(build.await.unwrap().unwrap(), ide_lsp::jdtls::JavaBuildStatus::Succeeded);
    assert_eq!(state.launches.load(Ordering::SeqCst), 2);
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn java_overlapping_windows_coordinate_autobuild_and_explicit_builds() {
    let configure = |cfg: &mut LanguageServerConfig| {
        cfg.settings = Some(json!({"java": {"autobuild": {"enabled": true}}}));
    };
    let parent = harness_configured("java", "java", &[("jdtls", incremental_caps())], configure);
    let child = harness_languages_in(
        tempfile::tempdir_in(&parent.root).unwrap(),
        &[("java", "java", &[("jdtls", incremental_caps())])],
        configure,
    );
    let coordinator = Arc::new(ide_lsp::JavaBuildCoordinator::default());
    parent.mgr.set_java_build_coordinator(coordinator.clone());
    child.mgr.set_java_build_coordinator(coordinator);
    parent.open("Parent.java", "class Parent {}");
    parent.wait_status("jdtls", ServerStatus::Ready).await;
    child.open("Child.java", "class Child {}");
    child.wait_status("jdtls", ServerStatus::Ready).await;
    let (primary, secondary) = (parent.launcher.state("jdtls"), child.launcher.state("jdtls"));
    assert_eq!(
        primary.requested("initialize")[0]["initializationOptions"]["settings"]["java"]["autobuild"]["enabled"],
        true
    );
    assert_eq!(
        secondary.requested("initialize")[0]["initializationOptions"]["settings"]["java"]["autobuild"]["enabled"],
        false
    );
    child.mgr.reconfigure().await;
    assert_eq!(secondary.launches.load(Ordering::SeqCst), 1);

    primary.respond("workspace/executeCommand", json!({}));
    primary.peer().notify("language/status", json!({"type": "ServiceReady", "message": "ServiceReady"})).unwrap();
    secondary.respond("java/buildWorkspace", json!(1));
    assert_eq!(
        child.mgr.java_build(&child.root, false, &Default::default()).await.unwrap(),
        ide_lsp::jdtls::JavaBuildStatus::Succeeded
    );
    assert!(primary.requested("workspace/executeCommand").iter().any(|p| p["command"] == "java.project.getClasspaths"));
    eventually(|| {
        primary
            .notified("workspace/didChangeConfiguration")
            .last()
            .is_some_and(|p| p["settings"]["java"]["autobuild"]["enabled"] == true)
    })
    .await;
    assert!(
        primary
            .notified("workspace/didChangeConfiguration")
            .iter()
            .any(|p| p["settings"]["java"]["autobuild"]["enabled"] == false)
    );
    assert!(
        secondary
            .notified("workspace/didChangeConfiguration")
            .iter()
            .all(|p| p["settings"]["java"]["autobuild"]["enabled"] == false)
    );
    // Down is published before the JVM has exited. A child build must wait
    // for the old writer to release the workspace, not just for that status.
    let exit = Arc::new(Gate::default());
    *primary.held.lock() = Some(("exit".into(), exit.clone()));
    let shutdown = tokio::spawn({
        let mgr = parent.mgr.clone();
        async move { mgr.shutdown_all().await }
    });
    eventually(|| exit.entered()).await;
    let mut build = tokio::spawn({
        let (mgr, root) = (child.mgr.clone(), child.root.clone());
        async move { mgr.java_build(&root, false, &Default::default()).await }
    });
    let early = tokio::time::timeout(Duration::from_millis(100), &mut build).await;
    exit.open();
    shutdown.await.unwrap();
    assert!(early.is_err(), "the child must wait for the first writer to exit: {early:?}");
    assert_eq!(build.await.unwrap().unwrap(), ide_lsp::jdtls::JavaBuildStatus::Succeeded);
    eventually(|| {
        secondary
            .notified("workspace/didChangeConfiguration")
            .last()
            .is_some_and(|p| p["settings"]["java"]["autobuild"]["enabled"] == true)
    })
    .await;
    child.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn java_build_asks_for_a_full_build_when_rebuilding() {
    let h = harness_for("java", "java", &[("jdtls", incremental_caps())], &[]);
    let state = h.launcher.state("jdtls");
    state.respond("java/buildWorkspace", json!(1));
    assert_eq!(
        h.mgr.java_build(&h.root, true, &Default::default()).await.unwrap(),
        ide_lsp::jdtls::JavaBuildStatus::Succeeded
    );
    assert_eq!(state.requested("java/buildWorkspace"), vec![json!(true)]);
}

#[tokio::test(flavor = "multi_thread")]
async fn unmanaged_java_run_imports_sources_without_an_open_editor() {
    let h = harness_for("java", "java", &[("jdtls", incremental_caps())], &[]);
    std::fs::create_dir_all(h.root.join("src/demo")).unwrap();
    let file = h.root.join("src/demo/Main.java");
    std::fs::write(&file, "package demo; public class Main {}").unwrap();
    h.mgr.set_config_hook(Box::new(|cfg, _| {
        ide_lsp::jdtls::configure_source_paths(cfg, Some(vec!["src".into()]));
    }));
    let state = h.launcher.state("jdtls");
    state.respond("java/buildWorkspace", json!(1));
    assert_eq!(
        h.mgr.java_build(&h.root, false, &Default::default()).await.unwrap(),
        ide_lsp::jdtls::JavaBuildStatus::Succeeded
    );
    assert_eq!(state.requested("initialize")[0]["initializationOptions"]["triggerFiles"], json!([uri_of(&file)]));
    assert!(state.notified("textDocument/didOpen").is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn java_launch_serializes_the_classpath_with_the_build_lock() {
    let h = harness_for("java", "java", &[("jdtls", incremental_caps())], &[]);
    let (_, _file) = h.open("Main.java", "public class Main {}");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    let state = h.launcher.state("jdtls");
    state.respond("java/buildWorkspace", json!(1));

    // A launch with a build re-takes the lock after java_build has released it.
    let info = tokio::time::timeout(
        Duration::from_secs(30),
        h.mgr.java_launch(&h.root, false, true, false, false, &Default::default()),
    )
    .await
    .expect("java_launch deadlocked on the build lock")
    .unwrap();
    assert!(info.class_paths.is_empty());

    // The delegated external build holds the lock while java_launch resolves the
    // classpath; java_launch must not re-take it, or the launch would deadlock.
    let guard = h.mgr.java_external_build(&h.root, &Default::default()).await.unwrap();
    tokio::time::timeout(
        Duration::from_secs(30),
        h.mgr.java_launch(&h.root, false, false, false, true, &Default::default()),
    )
    .await
    .expect("java_launch deadlocked on the delegated external build's lock")
    .unwrap();
    drop(guard);
    let commands: Vec<_> = state
        .requested("workspace/executeCommand")
        .iter()
        .filter_map(|p| p["command"].as_str().map(str::to_owned))
        .collect();
    assert!(commands.contains(&"java.project.getClasspaths".to_owned()));
}

#[tokio::test(flavor = "multi_thread")]
async fn java_launch_scopes_build_status_and_does_not_wait_for_unrelated_errors() {
    use ide_lsp::jdtls::JavaBuildStatus;

    let h = harness_for("java", "java", &[("jdtls", incremental_caps())], &[]);
    h.open("Main.java", "class Main {}");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    let state = h.launcher.state("jdtls");
    state.respond("java/buildWorkspace", json!(2));
    let web = h.root.join("web");
    let classpath = json!({"classpaths": [web.join("target/classes"), h.root.join("service/target/classes")]});
    for (path, test, expected, classpaths_available) in [
        ("other/src/main/java/Other.java", false, JavaBuildStatus::Succeeded, true),
        ("other/src/main/java/Other.java", false, JavaBuildStatus::Succeeded, true),
        ("web/src/test/java/MainTest.java", false, JavaBuildStatus::Succeeded, true),
        ("web/src/test/java/MainTest.java", true, JavaBuildStatus::WithErrors, true),
        ("service/src/test/java/ServiceTest.java", true, JavaBuildStatus::Succeeded, true),
        ("service/src/main/java/Service.java", false, JavaBuildStatus::WithErrors, true),
        ("web/src/main/java/Main.java", false, JavaBuildStatus::WithErrors, true),
        ("other/src/main/java/Other.java", false, JavaBuildStatus::WithErrors, false),
    ] {
        state.respond("workspace/executeCommand", classpath.clone());
        if !classpaths_available {
            state.errors.lock().insert("workspace/executeCommand".into(), (-32603, "classpath unavailable".into()));
        }
        let file = h.root.join(path);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, "broken").unwrap();
        let diag = json!({"range": {"start":{"line":0,"character":0},"end":{"line":0,"character":1}},
            "severity": 1, "message": path});
        state
            .peer()
            .notify("textDocument/publishDiagnostics", json!({"uri": uri_of(&file), "diagnostics": [diag]}))
            .unwrap();
        eventually(|| diagnostics_for(&h, &file) == 1).await;
        let info = tokio::time::timeout(
            Duration::from_secs(1),
            h.mgr.java_launch(&web, test, true, false, false, &Default::default()),
        )
        .await
        .expect("an already-published error must not incur the diagnostics wait")
        .unwrap();
        assert_eq!(info.build, Some(expected), "{path}, test={test}, classpath={classpaths_available}");
        assert_eq!(info.error_count, u32::from(expected == JavaBuildStatus::WithErrors));
        state
            .peer()
            .notify("textDocument/publishDiagnostics", json!({"uri": uri_of(&file), "diagnostics": []}))
            .unwrap();
        eventually(|| diagnostics_for(&h, &file) == 2).await;
        h.events.lock().clear();
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn delegated_java_launch_retains_scoped_errors_without_a_jdt_build() {
    use ide_lsp::jdtls::JavaBuildStatus;

    let h = harness_for("java", "java", &[("jdtls", incremental_caps())], &[]);
    h.open("Main.java", "class Main {}");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    let state = h.launcher.state("jdtls");
    let web = h.root.join("web");
    state.respond(
        "workspace/executeCommand",
        json!({"classpaths": [web.join("target/classes"), h.root.join("service/target/classes")]}),
    );
    for (path, test, errors) in [
        ("web/src/main/java/Main.java", false, 1),
        ("web/src/test/java/MainTest.java", false, 0),
        ("web/src/test/java/MainTest.java", true, 1),
        ("service/src/main/java/Service.java", false, 1),
        ("service/src/test/java/ServiceTest.java", true, 0),
        ("other/src/main/java/Other.java", false, 0),
    ] {
        let file = h.root.join(path);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, "System.out.println(missingName);").unwrap();
        let diag = json!({"range": {"start":{"line":0,"character":19},"end":{"line":0,"character":30}},
            "severity": 1, "message": "missingName cannot be resolved to a variable"});
        state
            .peer()
            .notify("textDocument/publishDiagnostics", json!({"uri": uri_of(&file), "diagnostics": [diag]}))
            .unwrap();
        eventually(|| diagnostics_for(&h, &file) == 1).await;
        let guard = h.mgr.java_external_build(&web, &Default::default()).await.unwrap();
        let info = h.mgr.java_launch(&web, test, false, false, true, &Default::default()).await.unwrap();
        drop(guard);
        assert_eq!(info.error_count, errors, "{path}, test={test}");
        assert_eq!(info.build, (errors > 0).then_some(JavaBuildStatus::WithErrors));
        if errors > 0 {
            assert_eq!(info.errors[0].message, "missingName cannot be resolved to a variable");
        }
        state
            .peer()
            .notify("textDocument/publishDiagnostics", json!({"uri": uri_of(&file), "diagnostics": []}))
            .unwrap();
        eventually(|| diagnostics_for(&h, &file) == 2).await;
        h.events.lock().clear();
    }
    assert!(state.requested("java/buildWorkspace").is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn open_java_files_are_checked_again_after_a_project_update() {
    let h = harness_for("java", "java", &[("jdtls", incremental_caps())], &[]);
    let (_, a) = h.open("A.java", "class A {}");
    let (_, b) = h.open("B.java", "class B {}");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    let state = h.launcher.state("jdtls");
    let refreshed = || {
        let mut uris: Vec<Value> = state
            .requested("workspace/executeCommand")
            .iter()
            .filter(|p| p["command"] == "java.project.refreshDiagnostics")
            .map(|p| {
                assert_eq!(p["arguments"][1], "thisFile");
                p["arguments"][0].clone()
            })
            .collect();
        uris.sort_by_key(|u| u.to_string());
        uris
    };
    // Other status messages leave the documents alone.
    state
        .peer()
        .notify("language/status", json!({ "type": "Message", "message": "Updating project configurations..." }))
        .unwrap();
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(refreshed().is_empty());

    state.peer().notify("language/status", json!({ "type": "ProjectStatus", "message": "OK" })).unwrap();
    let mut expected = vec![json!(uri_of(&a)), json!(uri_of(&b))];
    expected.sort_by_key(|u| u.to_string());
    eventually(|| refreshed() == expected).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn closed_java_files_with_diagnostics_are_refreshed_on_service_ready_and_project_update() {
    let mut caps = incremental_caps();
    caps["executeCommandProvider"]["commands"].as_array_mut().unwrap().push(json!("java.project.refreshDiagnostics"));
    let h = harness_for("java", "java", &[("jdtls", caps)], &[]);
    let (_, open) = h.open("Open.java", "class Open {}");
    let closed = h.root.join("Closed.java");
    std::fs::write(&closed, "class Closed {}").unwrap();

    // Wait for the server to initialize, before ServiceReady.
    h.wait_status("jdtls", ServerStatus::Ready).await;
    let state = h.launcher.state("jdtls");
    let diag = json!({
        "range": {"start": {"line": 0, "character": 0}, "end": {"line": 0, "character": 5}},
        "severity": 1,
        "message": "stale error before import"
    });
    state
        .peer()
        .notify("textDocument/publishDiagnostics", json!({ "uri": uri_of(&closed), "diagnostics": [diag] }))
        .unwrap();
    eventually(|| diagnostics_for(&h, &closed) == 1).await;

    let refreshed_uris = || {
        state
            .requested("workspace/executeCommand")
            .iter()
            .filter(|p| p["command"] == "java.project.refreshDiagnostics")
            .map(|p| {
                assert_eq!(p["arguments"][1], "thisFile");
                p["arguments"][0].clone()
            })
            .collect::<Vec<_>>()
    };

    state.peer().notify("language/status", json!({ "type": "ServiceReady", "message": "ServiceReady" })).unwrap();
    eventually(|| refreshed_uris().contains(&json!(uri_of(&closed)))).await;

    // A ProjectStatus update also refreshes closed files that still hold diagnostics.
    state.peer().notify("language/status", json!({ "type": "ProjectStatus", "message": "OK" })).unwrap();
    eventually(|| {
        let uris = refreshed_uris();
        uris.iter().filter(|u| **u == json!(uri_of(&closed))).count() >= 2 && uris.contains(&json!(uri_of(&open)))
    })
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_project_update_refreshes_java_libraries_tokens_and_inheritance() {
    let h = harness_for("java", "java", &[("jdtls", incremental_caps())], &[]);
    let _ = h.open("A.java", "class A { private String name; }");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    let state = h.launcher.state("jdtls");
    let refreshes = || {
        h.events
            .lock()
            .iter()
            .filter_map(|e| match e {
                IdeEvent::LspRefresh { kind, .. } => Some(*kind),
                _ => None,
            })
            .collect::<Vec<_>>()
    };
    state
        .peer()
        .notify("language/status", json!({ "type": "Message", "message": "Updating project configurations..." }))
        .unwrap();
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(refreshes().is_empty());

    // A later import may add tokens and implementation targets to open editors.
    state.peer().notify("language/status", json!({ "type": "ProjectStatus", "message": "OK" })).unwrap();
    eventually(|| {
        refreshes() == [LspRefreshKind::JavaClasspath, LspRefreshKind::SemanticTokens, LspRefreshKind::Inheritance]
    })
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_project_update_attaches_maven_generated_sources_before_rechecking() {
    let mut caps = incremental_caps();
    caps["executeCommandProvider"]["commands"].as_array_mut().unwrap().push(json!("openidea.java.generatedSources"));
    let h = harness_for("java", "java", &[("jdtls", caps)], &[]);
    let (_, _) = h.open("App.java", "package com.example;\nclass App {}");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    let write = |rel: &str, text: &str| {
        let path = h.root.join(rel);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    };
    write("pom.xml", "<project><artifactId>app</artifactId></project>");
    write(
        "target/generated-sources/protobuf/java/com/example/hello/Hello.java",
        "package com.example.hello;\npublic class Hello {}",
    );
    write(
        "target/generated-sources/protobuf/grpc-java/com/example/hello/HelloGrpc.java",
        "package com.example.hello;\npublic class HelloGrpc {}",
    );
    write(
        "target/generated-sources/annotations/com/example/hello/HelloMapperImpl.java",
        "package com.example.hello;\nclass HelloMapperImpl {}",
    );
    let state = h.launcher.state("jdtls");
    state.peer().notify("language/status", json!({ "type": "ProjectStatus", "message": "OK" })).unwrap();
    eventually(|| {
        let requests = state.requested("workspace/executeCommand");
        let generated = requests.iter().position(|p| p["command"] == "openidea.java.generatedSources");
        let refresh = requests.iter().position(|p| p["command"] == "java.project.refreshDiagnostics");
        matches!((generated, refresh), (Some(generated), Some(refresh)) if generated < refresh)
    })
    .await;
    let requests = state.requested("workspace/executeCommand");
    let generated = requests.iter().find(|p| p["command"] == "openidea.java.generatedSources").unwrap();
    let paths: Vec<_> = generated["arguments"]
        .as_array()
        .unwrap()
        .iter()
        .map(|arg| (PathBuf::from(arg["path"].as_str().unwrap()), arg["test"].as_bool().unwrap()))
        .collect();
    assert_eq!(
        paths,
        vec![
            (h.root.join("target/generated-sources/protobuf/grpc-java"), false),
            (h.root.join("target/generated-sources/protobuf/java"), false),
        ]
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn library_classes_in_jars_open_as_their_source_or_decompiled() {
    use std::io::Write;
    let jar = |path: &Path, entries: &[(&str, &str)]| {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let mut zip = zip::ZipWriter::new(std::fs::File::create(path).unwrap());
        for (name, text) in entries {
            zip.start_file(*name, zip::write::SimpleFileOptions::default()).unwrap();
            zip.write_all(text.as_bytes()).unwrap();
        }
        zip.finish().unwrap();
    };
    let repo = tempfile::tempdir().unwrap();
    let dir = repo.path().join("org/springframework/boot/spring-boot/3.5.16");
    let source = "package org.springframework.boot\n\ninline fun <reified T : Any> runApplication(vararg args: String) =\n    SpringApplication.run(T::class.java, *args)\n";
    jar(
        &dir.join("spring-boot-3.5.16.jar"),
        &[("org/springframework/boot/SpringApplicationExtensionsKt.class", "\u{0}")],
    );
    jar(
        &dir.join("spring-boot-3.5.16-sources.jar"),
        &[("org/springframework/boot/SpringApplicationExtensions.kt", source)],
    );
    let other = repo.path().join("acme/lib/1.0/lib-1.0.jar");
    jar(&other, &[("acme/Thing.class", "\u{0}")]);
    let jar_uri = |jar: &Path, entry: &str| format!("jar://{}!/{entry}", uri_of(jar).trim_start_matches("file://"));
    let r = |l: u32, c0: u32, c1: u32| json!({"start":{"line":l,"character":c0},"end":{"line":l,"character":c1}});

    let mut caps = incremental_caps();
    caps["workspace"] = json!({ "textDocumentContent": { "schemes": ["jar"] } });
    caps["executeCommandProvider"] = json!({ "commands": ["decompile"] });
    let h = harness_for("kotlin", "kt", &[("kotlin-lsp", caps)], &[]);
    let (doc, _) = h.open("Main.kt", "fun main(args: Array<String>) {\n    runApplication<App>(*args)\n}\n");
    h.wait_status("kotlin-lsp", ServerStatus::Ready).await;
    let s = h.launcher.state("kotlin-lsp");

    // A class with a cached sources jar: navigation lands on the declaration in its source.
    let class =
        jar_uri(&dir.join("spring-boot-3.5.16.jar"), "org/springframework/boot/SpringApplicationExtensionsKt.class");
    s.respond("textDocument/definition", json!({ "uri": class, "range": r(7, 43, 57) }));
    let defs = h.mgr.goto(doc, Pos::new(1, 8), GotoKind::Definition).await.unwrap();
    let sources =
        jar_uri(&dir.join("spring-boot-3.5.16-sources.jar"), "org/springframework/boot/SpringApplicationExtensions.kt");
    assert_eq!(
        defs,
        vec![ide_core::Location { path: sources.clone().into(), range: rng(2, 29, 2, 43), uri: Some(sources.clone()) }]
    );
    let vd = h.mgr.virtual_document(&sources).await.unwrap();
    assert_eq!((vd.text.as_str(), vd.title.as_str(), vd.decompiled), (source, "SpringApplicationExtensions.kt", false));
    assert_eq!(vd.language_id.as_str(), "kotlin");
    // The class URI itself (from usages, say) shows the same source.
    assert_eq!(h.mgr.virtual_document(&class).await.unwrap().text, source);
    assert!(s.requested("workspace/executeCommand").is_empty(), "no server round trip for cached sources");

    // No sources jar: the server's `decompile` command.
    let thing = jar_uri(&other, "acme/Thing.class");
    s.respond("textDocument/definition", json!({ "uri": thing, "range": r(0, 6, 11) }));
    let defs = h.mgr.goto(doc, Pos::new(1, 8), GotoKind::Definition).await.unwrap();
    assert_eq!(defs[0].uri.as_deref(), Some(thing.as_str()), "kept as the server returned it");
    s.respond("workspace/executeCommand", json!({ "code": "package acme\n\nclass Thing", "language": "kotlin" }));
    let vd = h.mgr.virtual_document(&thing).await.unwrap();
    assert_eq!(vd.text, "package acme\n\nclass Thing");
    let asked = s.requested("workspace/executeCommand");
    assert!(s.requested("workspace/textDocumentContent").is_empty());
    assert_eq!(asked[0], json!({ "command": "decompile", "arguments": [thing] }));
}

#[tokio::test(flavor = "multi_thread")]
async fn library_classes_without_sources_open_decompiled_by_a_running_jdtls() {
    use std::io::Write;
    let repo = tempfile::tempdir().unwrap();
    let jar = ide_core::canonicalize(repo.path()).unwrap().join("acme/lib/1.0/lib-1.0.jar");
    std::fs::create_dir_all(jar.parent().unwrap()).unwrap();
    let mut zip = zip::ZipWriter::new(std::fs::File::create(&jar).unwrap());
    zip.start_file("acme/Thing.class", zip::write::SimpleFileOptions::default()).unwrap();
    zip.write_all(b"\0").unwrap();
    zip.finish().unwrap();
    let class = format!("jar://{}!/acme/Thing.class", uri_of(&jar).trim_start_matches("file://"));
    // jdtls writes the portable path (forward slashes on Windows too), each `/` escaped.
    let escaped = jar.to_string_lossy().replace('\\', "/").replace('/', "%5C/");
    let jdt = format!("jdt://contents/lib-1.0.jar/acme/Thing.class?=app/{escaped}%3Cacme%28Thing.class");
    let decompiled =
        "package acme;\n\npublic class Thing {\n   public void run() {\n      System.out.println();\n   }\n}\n";

    let mut kotlin = incremental_caps();
    kotlin["executeCommandProvider"] = json!({ "commands": ["decompile"] });
    let mut java = incremental_caps();
    java["workspaceSymbolProvider"] = json!(true);
    let h =
        harness_languages(&[("kotlin", "kt", &[("kotlin-lsp", kotlin)]), ("java", "java", &[("jdtls", java)])], |_| {});
    let (doc, _) = h.open("Main.kt", "val thing = Thing()\n");
    h.wait_status("kotlin-lsp", ServerStatus::Ready).await;
    let k = h.launcher.state("kotlin-lsp");
    k.respond(
        "textDocument/definition",
        json!({ "uri": class, "range": {"start":{"line":0,"character":6},"end":{"line":0,"character":11}} }),
    );
    let r = json!({"start":{"line":2,"character":13},"end":{"line":2,"character":18}});

    // jdtls not running: the Kotlin server's own target and decompiler.
    let defs = h.mgr.goto(doc, Pos::new(0, 14), GotoKind::Definition).await.unwrap();
    assert_eq!(defs[0].uri.as_deref(), Some(class.as_str()));

    let path = h.root.join("Sample.java");
    std::fs::write(&path, "class Sample {}").unwrap();
    h.mgr.did_open(DocId::next(), &path, &LanguageId::new("java"), 1, "class Sample {}");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    let j = h.launcher.state("jdtls");
    j.respond(
        "workspace/symbol",
        json!([{ "name": "Thing", "kind": 5, "containerName": "acme", "location": { "uri": jdt, "range": r } }]),
    );
    j.respond("java/classFileContents", json!(decompiled));

    let defs = h.mgr.goto(doc, Pos::new(0, 14), GotoKind::Definition).await.unwrap();
    assert_eq!(
        defs,
        vec![ide_core::Location { path: jdt.clone().into(), range: rng(2, 13, 2, 18), uri: Some(jdt.clone()) }]
    );
    assert_eq!(j.requested("workspace/symbol")[0]["query"], "acme.Thing");
    let vd = h.mgr.virtual_document(&jdt).await.unwrap();
    assert_eq!(vd.text, decompiled);
    assert!(k.requested("workspace/executeCommand").is_empty(), "the Kotlin stub is not asked for");
}

#[tokio::test(flavor = "multi_thread")]
async fn alternative_java_server_uses_lsp_without_jdt_commands() {
    let h = harness_for("java", "java", &[("kmp-lsp", incremental_caps())], &[]);
    let (doc, path) = h.open("Sample.java", "class Sample {}");
    h.wait_status("kmp-lsp", ServerStatus::Ready).await;
    assert!(h.mgr.hover(doc, Pos::new(0, 7), Default::default()).await.is_ok());
    let error = h.mgr.java_debug_server(&path).await.unwrap_err();
    assert_eq!(error.kind, ide_core::error::ErrorKind::Unavailable);
    assert!(error.message.contains("jdtls"));
    assert!(h.launcher.state("kmp-lsp").requested("workspace/executeCommand").is_empty());
}

async fn jvm_inspect_harness() -> (Harness, Arc<MockState>, ide_lsp::JdtJvmInspector) {
    let h = harness_for("java", "java", &[("jdtls", incremental_caps())], &[]);
    let (_, path) = h.open("Sample.java", "class Sample {}");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    let inspector = ide_lsp::JdtJvmInspector::new(h.mgr.clone(), path);
    let state = h.launcher.state("jdtls");
    (h, state, inspector)
}

fn attach_target(generation: u64) -> ide_jvm_inspect::VmTarget {
    ide_jvm_inspect::VmTarget { pid: None, attach_host: Some("localhost".into()), attach_port: Some(5005), generation }
}

#[tokio::test(flavor = "multi_thread")]
async fn jvm_inspect_instances_round_trip() {
    use ide_jvm_inspect::{JvmInspector, JvmValue};
    let (_h, s, inspector) = jvm_inspect_harness().await;
    s.respond("workspace/executeCommand", json!({"ok": [{"kind": "object", "id": 7, "typeName": "Foo"}]}));
    let found = inspector.instances(&attach_target(3), "com.acme.Foo", 25).await.unwrap();
    assert_eq!(found, vec![JvmValue::Object { id: 7, type_name: "Foo".into() }]);
    let asked = s.requested("workspace/executeCommand");
    assert_eq!(asked[0]["command"], "openidea.jvm.instances");
    assert_eq!(
        asked[0]["arguments"],
        json!([{"pid": null, "host": "localhost", "port": 5005, "generation": 3}, "com.acme.Foo", 25])
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn jvm_inspect_commands_carry_their_arguments_and_decode_their_replies() {
    use ide_jvm_inspect::{ClassCount, JvmField, JvmInspector, JvmReferrer, JvmValue, VmTarget};
    let (_h, s, inspector) = jvm_inspect_harness().await;
    let launch = VmTarget { pid: Some(4242), attach_host: None, attach_port: None, generation: 9 };
    let target = json!({"pid": 4242, "host": null, "port": null, "generation": 9});

    s.respond("workspace/executeCommand", json!({"ok": [{"name": "int[]", "instances": 12}]}));
    let counts = inspector.class_counts(&launch).await.unwrap();
    assert_eq!(counts, vec![ClassCount { name: "int[]".into(), instances: 12 }]);

    // gson leaves out null members: a long string has no `text`.
    s.respond(
        "workspace/executeCommand",
        json!({"ok": [{"name": "[0]", "value": {"kind": "string", "id": 9, "length": 50000000}}]}),
    );
    let fields = inspector.fields(&launch, 5).await.unwrap();
    assert_eq!(
        fields,
        vec![JvmField { name: "[0]".into(), value: JvmValue::Str { id: 9, text: None, length: 50_000_000 } }]
    );

    s.respond(
        "workspace/executeCommand",
        json!({"ok": [{"value": {"kind": "array", "id": 3, "typeName": "Object[]", "length": 2}, "via": ["[1]"]}]}),
    );
    let referrers = inspector.referrers(&launch, 5, 50).await.unwrap();
    assert_eq!(
        referrers,
        vec![JvmReferrer {
            value: JvmValue::Array { id: 3, type_name: "Object[]".into(), length: 2 },
            via: vec!["[1]".into()]
        }]
    );

    let asked = s.requested("workspace/executeCommand");
    let seen: Vec<_> = asked.iter().map(|p| (p["command"].clone(), p["arguments"].clone())).collect();
    assert_eq!(
        seen,
        vec![
            (json!("openidea.jvm.classes"), json!([target])),
            (json!("openidea.jvm.fields"), json!([target, 5])),
            (json!("openidea.jvm.referrers"), json!([target, 5, 50])),
        ]
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn jvm_inspect_error_maps_to_inspect_error() {
    use ide_jvm_inspect::{InspectError, JvmInspector};
    let (_h, s, inspector) = jvm_inspect_harness().await;
    let target = attach_target(1);
    let cases = [
        (json!({"error": "stale"}), InspectError::Stale),
        (json!({"error": "collected", "detail": "gone"}), InspectError::Collected),
        (json!({"error": "classNotLoaded"}), InspectError::ClassNotLoaded),
        (json!({"error": "notSuspended"}), InspectError::NotSuspended),
        (json!({"error": "vmNotFound"}), InspectError::VmNotFound),
        (json!({"error": "timedOut"}), InspectError::TimedOut),
        (json!({"error": "unsupported", "detail": "x"}), InspectError::Unsupported("x".into())),
    ];
    for (reply, expected) in cases {
        s.respond("workspace/executeCommand", reply.clone());
        assert_eq!(inspector.fields(&target, 1).await.unwrap_err(), expected, "{reply}");
    }
    s.respond("workspace/executeCommand", json!({"error": "surprise", "detail": "d"}));
    assert!(
        matches!(inspector.fields(&target, 1).await.unwrap_err(), InspectError::Failed(m) if m.contains("surprise"))
    );
    s.respond("workspace/executeCommand", json!("neither"));
    assert!(matches!(inspector.fields(&target, 1).await.unwrap_err(), InspectError::Failed(_)));
}

#[tokio::test(flavor = "multi_thread")]
async fn jvm_inspect_missing_bundle_is_unsupported() {
    use ide_jvm_inspect::{InspectError, JvmInspector};
    let (_h, s, inspector) = jvm_inspect_harness().await;
    s.errors.lock().insert(
        "workspace/executeCommand".into(),
        (-32603, "No delegateCommandHandler for openidea.jvm.classes".into()),
    );
    assert_eq!(
        inspector.class_counts(&attach_target(1)).await.unwrap_err(),
        InspectError::Unsupported("the JVM inspector bundle is not loaded".into())
    );
}

/// The bundle waits without bound on the JDT LS thread pool, so the client never has two commands
/// in flight.
#[tokio::test(flavor = "multi_thread")]
async fn jvm_inspect_sends_one_command_at_a_time() {
    use ide_jvm_inspect::JvmInspector;
    let (_h, s, inspector) = jvm_inspect_harness().await;
    let in_flight = Arc::new(AtomicUsize::new(0));
    let most = Arc::new(AtomicUsize::new(0));
    *s.responder.lock() = Some(Arc::new({
        let (in_flight, most) = (in_flight.clone(), most.clone());
        move |_, method, _| {
            (method == "workspace/executeCommand").then(|| {
                most.fetch_max(in_flight.fetch_add(1, Ordering::SeqCst) + 1, Ordering::SeqCst);
                std::thread::sleep(Duration::from_millis(80));
                in_flight.fetch_sub(1, Ordering::SeqCst);
                json!({"ok": []})
            })
        }
    }));
    let target = attach_target(1);
    let (a, b, c) =
        tokio::join!(inspector.fields(&target, 1), inspector.fields(&target, 2), inspector.fields(&target, 3));
    assert!(a.is_ok() && b.is_ok() && c.is_ok());
    assert_eq!(s.requested("workspace/executeCommand").len(), 3);
    assert_eq!(most.load(Ordering::SeqCst), 1);
}

async fn stream_harness() -> (Harness, Arc<MockState>, ide_lsp::JdtStreamTracer) {
    let h = harness_for("java", "java", &[("jdtls", incremental_caps())], &[]);
    let (_, path) = h.open("Sample.java", "class Sample {}");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    let tracer = ide_lsp::JdtStreamTracer::new(h.mgr.clone(), path);
    let state = h.launcher.state("jdtls");
    (h, state, tracer)
}

fn stream_launch_target() -> ide_jvm_inspect::VmTarget {
    ide_jvm_inspect::VmTarget { pid: Some(42), attach_host: None, attach_port: None, generation: 3 }
}

#[tokio::test(flavor = "multi_thread")]
async fn stream_commands_send_target_then_named_fields() {
    use ide_jvm_inspect::StreamTracer;
    let (_h, s, tracer) = stream_harness().await;
    let target = stream_launch_target();
    let target_json = json!({"pid": 42, "host": null, "port": null, "generation": 3});
    let plan = json!({"root": {"line": 14}});

    s.respond("workspace/executeCommand", json!({"ok": {"traceId": 3}}));
    assert_eq!(tracer.arm(&target, 7, &plan, 500, "t1").await.unwrap(), 3);
    s.respond(
        "workspace/executeCommand",
        json!({"ok": {"state": "running", "records": 1, "dropped": 0, "elapsedMs": 2}}),
    );
    tracer.wait(&target, 3, 250).await.unwrap();
    s.respond("workspace/executeCommand", json!({"ok": {"records": 9}}));
    assert_eq!(tracer.stop(&target, 3).await.unwrap(), 9);
    s.respond("workspace/executeCommand", json!({"ok": {"state": "stopped"}}));
    tracer.abort(&target, 3).await.unwrap();
    s.respond(
        "workspace/executeCommand",
        json!({"ok": {"records": [], "dropped": 0, "terminal": {"kind": "void"}, "skippedBreakpoints": 0,
                      "sequentialized": false}}),
    );
    tracer.collect(&target, 3, 2).await.unwrap();
    s.respond("workspace/executeCommand", json!({"ok": {}}));
    tracer.release(&target, 3).await.unwrap();
    s.respond("workspace/executeCommand", json!({"ok": {}}));
    tracer.release_armed(&target, "t1").await.unwrap();

    let asked = s.requested("workspace/executeCommand");
    let seen: Vec<_> = asked.iter().map(|p| (p["command"].clone(), p["arguments"].clone())).collect();
    assert_eq!(
        seen,
        vec![
            (
                json!("openidea.jvm.stream.arm"),
                json!([target_json, {"threadId": 7, "plan": plan, "budget": 500, "token": "t1"}])
            ),
            (json!("openidea.jvm.stream.wait"), json!([target_json, {"traceId": 3, "ms": 250}])),
            (json!("openidea.jvm.stream.stop"), json!([target_json, {"traceId": 3}])),
            (json!("openidea.jvm.stream.abort"), json!([target_json, {"traceId": 3}])),
            (json!("openidea.jvm.stream.collect"), json!([target_json, {"traceId": 3}])),
            (json!("openidea.jvm.stream.release"), json!([target_json, {"traceId": 3}])),
            (json!("openidea.jvm.stream.release"), json!([target_json, {"token": "t1"}])),
        ]
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn stream_wait_decodes_states() {
    use ide_jvm_inspect::{StreamTracer, TraceState};
    let (_h, s, tracer) = stream_harness().await;
    let target = stream_launch_target();
    let cases = [
        (
            json!({"state": "running", "records": 10, "dropped": 0, "elapsedMs": 5}),
            TraceState::Running { records: 10, dropped: 0, elapsed_ms: 5 },
        ),
        (
            json!({"state": "parked", "records": 50000, "dropped": 950000, "elapsedMs": 96}),
            TraceState::Parked { records: 50000, dropped: 950000 },
        ),
        (
            json!({"state": "failed", "records": 4, "dropped": 0, "elapsedMs": 12, "detail": "missed map"}),
            TraceState::Failed { detail: "missed map".into() },
        ),
        (
            json!({"state": "cancelled", "records": 0, "dropped": 0, "elapsedMs": 12,
                   "detail": "cancelled before the terminal ran"}),
            TraceState::Cancelled { detail: "cancelled before the terminal ran".into() },
        ),
    ];
    for (ok, expected) in cases {
        s.respond("workspace/executeCommand", json!({"ok": ok}));
        assert_eq!(tracer.wait(&target, 1, 10).await.unwrap(), expected, "{ok}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn stream_abort_decodes_every_state() {
    use ide_jvm_inspect::{AbortState, StreamTracer};
    let (_h, s, tracer) = stream_harness().await;
    let target = stream_launch_target();
    let cases = [
        (json!({"state": "interrupted"}), AbortState::Interrupted),
        (json!({"state": "stopped"}), AbortState::Stopped),
        (
            json!({"state": "stuck", "holders": [{"threadId": 42, "name": "worker-1"}]}),
            AbortState::Stuck { holders: vec![(42, "worker-1".into())] },
        ),
        (json!({"state": "cancelled"}), AbortState::Cancelled),
        (json!({"state": "finished"}), AbortState::Finished),
    ];
    for (ok, expected) in cases {
        s.respond("workspace/executeCommand", json!({"ok": ok}));
        assert_eq!(tracer.abort(&target, 1).await.unwrap(), expected, "{ok}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn stream_errors_map() {
    use ide_jvm_inspect::{InspectError, StreamTracer};
    let (_h, s, tracer) = stream_harness().await;
    let target = stream_launch_target();
    let cases = [
        (
            json!({"error": "notAtChainStart", "detail": "line 14 is not where the statement starts"}),
            InspectError::NotAtChainStart("line 14 is not where the statement starts".into()),
        ),
        (json!({"error": "busy", "detail": "trace 2 is running"}), InspectError::Busy),
        (json!({"error": "noTrace", "detail": "no trace 9 on this VM"}), InspectError::NoTrace),
        (json!({"error": "noSession", "detail": "x"}), InspectError::NoSession),
        (json!({"error": "stale", "detail": "no thread 77"}), InspectError::Stale),
        (json!({"error": "notSuspended", "detail": "thread 1 is running"}), InspectError::NotSuspended),
        (json!({"error": "unsupported", "detail": "xs is a List"}), InspectError::Unsupported("xs is a List".into())),
        (
            json!({"error": "badArgument", "detail": "budget must be 1 or more"}),
            InspectError::Failed("budget must be 1 or more".into()),
        ),
        (json!({"error": "failed", "detail": "missed filter"}), InspectError::Failed("missed filter".into())),
        (json!({"error": "surprise", "detail": "d"}), InspectError::Failed("surprise: d".into())),
    ];
    for (reply, expected) in cases {
        s.respond("workspace/executeCommand", reply.clone());
        assert_eq!(tracer.arm(&target, 1, &json!({}), 10, "t").await.unwrap_err(), expected, "{reply}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn stream_missing_bundle_is_unsupported() {
    use ide_jvm_inspect::{InspectError, StreamTracer};
    let (_h, s, tracer) = stream_harness().await;
    s.errors.lock().insert(
        "workspace/executeCommand".into(),
        (-32603, "No delegateCommandHandler for openidea.jvm.stream.wait".into()),
    );
    assert_eq!(
        tracer.wait(&stream_launch_target(), 1, 10).await.unwrap_err(),
        InspectError::Unsupported("the JVM inspector bundle is not loaded".into())
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn stream_collect_decodes() {
    use ide_jvm_inspect::{CollectedTerminal, JvmValue, StreamTracer};
    let (_h, s, tracer) = stream_harness().await;
    let target = stream_launch_target();
    s.respond(
        "workspace/executeCommand",
        json!({"ok": {
            "records": [
                {"step": 0, "value": {"kind": "boxed", "id": 1, "typeName": "java.lang.Integer", "text": "5"}},
                {"step": 1, "value": {"kind": "string", "id": 2, "text": "5", "length": 1}},
            ],
            "dropped": 4,
            "terminal": {"kind": "threw",
                         "exception": {"kind": "object", "id": 9, "typeName": "java.lang.ArithmeticException"}},
            "skippedBreakpoints": 1,
            "sequentialized": true,
        }}),
    );
    let collected = tracer.collect(&target, 3, 2).await.unwrap();
    assert_eq!(
        collected.records,
        vec![
            (0, JvmValue::Boxed { id: 1, type_name: "java.lang.Integer".into(), text: "5".into() }),
            (1, JvmValue::Str { id: 2, text: Some("5".into()), length: 1 }),
        ]
    );
    assert_eq!(collected.dropped, 4);
    assert_eq!(
        collected.terminal,
        CollectedTerminal::Threw(JvmValue::Object { id: 9, type_name: "java.lang.ArithmeticException".into() })
    );
    assert_eq!(collected.skipped_breakpoints, 1);
    assert!(collected.sequentialized);

    s.respond(
        "workspace/executeCommand",
        json!({"ok": {"records": [], "dropped": 0,
                      "terminal": {"kind": "value", "value": {"kind": "object", "id": 19, "typeName": "java.util.ArrayList"}},
                      "skippedBreakpoints": 0, "sequentialized": false}}),
    );
    assert_eq!(
        tracer.collect(&target, 3, 2).await.unwrap().terminal,
        CollectedTerminal::Value(JvmValue::Object { id: 19, type_name: "java.util.ArrayList".into() })
    );
    s.respond(
        "workspace/executeCommand",
        json!({"ok": {"records": [], "dropped": 0, "terminal": {"kind": "void"},
                      "skippedBreakpoints": 0, "sequentialized": false}}),
    );
    assert_eq!(tracer.collect(&target, 3, 2).await.unwrap().terminal, CollectedTerminal::Void);
}

#[tokio::test(flavor = "multi_thread")]
async fn stream_collect_fails_cleanly_on_a_step_beyond_u16() {
    use ide_jvm_inspect::{InspectError, StreamTracer};
    let (_h, s, tracer) = stream_harness().await;
    s.respond(
        "workspace/executeCommand",
        json!({"ok": {"records": [{"step": 70000, "value": {"kind": "null"}}], "dropped": 0,
                      "terminal": {"kind": "void"}, "skippedBreakpoints": 0, "sequentialized": false}}),
    );
    let error = tracer.collect(&stream_launch_target(), 3, 2).await.unwrap_err();
    assert!(matches!(error, InspectError::Failed(ref m) if m.contains("malformed")), "{error:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn exception_breakpoints_send_the_whole_list_and_decode_states() {
    use ide_jvm_inspect::{ExceptionArmState, ExceptionClassBreakpoints, ExceptionClassSpec};
    let h = harness_for("java", "java", &[("jdtls", incremental_caps())], &[]);
    let (_, path) = h.open("Sample.java", "class Sample {}");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    let s = h.launcher.state("jdtls");
    let client = ide_lsp::JdtExceptionBreakpoints::new(h.mgr.clone(), path);
    let specs = [
        ExceptionClassSpec {
            id: "a".into(),
            class_name: "com.acme.Boom".into(),
            caught: true,
            uncaught: false,
            enabled: true,
            class_filters: vec!["com.acme.*".into()],
            class_exclusion_filters: vec![],
        },
        ExceptionClassSpec {
            id: "b".into(),
            class_name: "java.lang.IllegalStateException".into(),
            caught: true,
            uncaught: true,
            enabled: false,
            class_filters: vec![],
            class_exclusion_filters: vec!["*Test".into()],
        },
    ];
    s.respond(
        "workspace/executeCommand",
        json!({"ok": [{"id": "a", "state": "pending"}, {"id": "b", "state": "disabled"}]}),
    );
    let states = client.set(&stream_launch_target(), &specs).await.unwrap();
    assert_eq!(states, vec![("a".into(), ExceptionArmState::Pending), ("b".into(), ExceptionArmState::Disabled)]);
    let asked = s.requested("workspace/executeCommand");
    assert_eq!(asked[0]["command"], "openidea.jvm.exceptions.set");
    assert_eq!(
        asked[0]["arguments"],
        json!([
            {"pid": 42, "host": null, "port": null, "generation": 3},
            {"breakpoints": [
                {"id": "a", "className": "com.acme.Boom", "caught": true, "uncaught": false, "enabled": true,
                 "classFilters": ["com.acme.*"], "classExclusionFilters": []},
                {"id": "b", "className": "java.lang.IllegalStateException", "caught": true, "uncaught": true,
                 "enabled": false, "classFilters": [], "classExclusionFilters": ["*Test"]},
            ]},
        ])
    );

    s.respond("workspace/executeCommand", json!({"error": "noSession", "detail": "hotCodeReplace is never?"}));
    assert_eq!(
        client.set(&stream_launch_target(), &specs).await.unwrap_err(),
        ide_jvm_inspect::InspectError::NoSession
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn class_redefiner_sends_the_files_and_decodes_the_refusal() {
    use ide_jvm_inspect::{ClassRedefiner, RedefinedClasses};
    let h = harness_for("java", "java", &[("jdtls", incremental_caps())], &[]);
    let (_, path) = h.open("Sample.java", "class Sample {}");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    let s = h.launcher.state("jdtls");
    let client = ide_lsp::JdtClassRedefiner::new(h.mgr.clone(), path);
    let files = [PathBuf::from("/out/A.class")];
    s.respond("workspace/executeCommand", json!({"ok": {"classes": ["a.A"]}}));
    let reloaded = client.redefine(&stream_launch_target(), &files).await.unwrap();
    assert_eq!(reloaded, RedefinedClasses { classes: vec!["a.A".into()], error: None });
    let asked = s.requested("workspace/executeCommand");
    assert_eq!(asked[0]["command"], "openidea.jvm.redefine");
    assert_eq!(
        asked[0]["arguments"],
        json!([{"pid": 42, "host": null, "port": null, "generation": 3}, {"files": ["/out/A.class"]}])
    );
    s.respond("workspace/executeCommand", json!({"ok": {"classes": ["a.A"], "error": "Add method not implemented"}}));
    let refused = client.redefine(&stream_launch_target(), &files).await.unwrap();
    assert_eq!(refused.error.as_deref(), Some("Add method not implemented"));
}

#[tokio::test(flavor = "multi_thread")]
async fn exception_class_at_asks_the_extension_and_is_none_without_it() {
    let mut caps = incremental_caps();
    caps["executeCommandProvider"] = json!({"commands": ["openidea.java.exceptionType"]});
    let h = harness_for("java", "java", &[("jdtls", caps)], &[]);
    let (doc, path) = h.open("Main.java", "class Main {\n  void f() { throw new Failure(); }\n}");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    let s = h.launcher.state("jdtls");
    s.respond("workspace/executeCommand", json!({"qualifiedName": "app.Main$Failure", "displayName": "Failure"}));
    let found = h.mgr.exception_class_at(doc, Pos::new(1, 23), Default::default()).await.unwrap();
    assert_eq!(
        found,
        Some(ide_lsp::types::ExceptionClassRef {
            qualified_name: "app.Main$Failure".into(),
            display_name: "Failure".into()
        })
    );
    let asked = s.requested("workspace/executeCommand");
    assert_eq!(asked[0]["command"], "openidea.java.exceptionType");
    assert_eq!(asked[0]["arguments"], json!([uri_of(&path), 1, 23]));
    s.respond("workspace/executeCommand", json!(null));
    assert_eq!(h.mgr.exception_class_at(doc, Pos::new(0, 1), Default::default()).await.unwrap(), None);

    let plain = harness_for("java", "java", &[("jdtls", incremental_caps())], &[]);
    let (doc, _) = plain.open("Main.java", "class Main {}");
    plain.wait_status("jdtls", ServerStatus::Ready).await;
    assert_eq!(plain.mgr.exception_class_at(doc, Pos::new(0, 7), Default::default()).await.unwrap(), None);
    assert!(plain.launcher.state("jdtls").requested("workspace/executeCommand").is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn debug_server_port_maps_to_module() {
    let h = harness_for("java", "java", &[("jdtls", incremental_caps())], &[]);
    let (_, path) = h.open("Sample.java", "class Sample {}");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    h.launcher.state("jdtls").respond("workspace/executeCommand", json!(4711));
    assert_eq!(h.mgr.java_debug_server_module(4711), None);
    assert_eq!(h.mgr.java_debug_server(&path).await.unwrap(), 4711);
    assert_eq!(h.mgr.java_debug_server_module(4711), Some(path));
    assert_eq!(h.mgr.java_debug_server_module(4712), None);
}

#[tokio::test(flavor = "multi_thread")]
async fn java_project_name_comes_from_java_debug_main_class_resolution() {
    let h = harness_for("java", "java", &[("jdtls", incremental_caps())], &[]);
    let (_, path) = h.open("Sample.java", "class Sample {}");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    let found = json!([{ "mainClass": "a.Sample", "projectName": "com.example-sample", "filePath": "/p/Sample.java" }]);
    h.launcher.state("jdtls").respond("workspace/executeCommand", found);
    assert_eq!(h.mgr.java_project_name(&path, Some("a.Sample")).await.unwrap().as_deref(), Some("com.example-sample"));
    let sent = h.launcher.state("jdtls").requested("workspace/executeCommand");
    assert_eq!(sent.last().unwrap()["command"], "vscode.java.resolveMainClass");
    assert!(sent.last().unwrap()["arguments"][0].as_str().unwrap().starts_with("file://"));
}

#[tokio::test(flavor = "multi_thread")]
async fn fallback_servers_only_run_when_the_preferred_one_is_missing() {
    // Preferred installed: the alternative is never started.
    let h = harness_with_fallbacks(&[("main", incremental_caps()), ("alt", incremental_caps())], &["alt"]);
    let (doc, _) = h.open("a.mk", "x");
    h.wait_status("main", ServerStatus::Ready).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(h.statuses("alt").is_empty());
    assert!(h.mgr.hover(doc, Pos::new(0, 0), Default::default()).await.is_ok());

    // Preferred missing: open documents move to the alternative.
    let h = harness_with_fallbacks(&[("ghost", json!({})), ("alt", incremental_caps())], &["alt"]);
    h.launcher.state("ghost").missing.store(true, Ordering::SeqCst);
    let (doc, path) = h.open("a.mk", "x");
    h.wait_status("ghost", ServerStatus::Missing).await;
    h.wait_status("alt", ServerStatus::Ready).await;
    let uri = uri_of(&path);
    eventually(|| h.launcher.state("alt").docs.lock().contains_key(&uri)).await;
    let (_, other) = h.open("b.mk", "y");
    let other = uri_of(&other);
    eventually(|| h.launcher.state("alt").docs.lock().contains_key(&other)).await;
    assert!(h.mgr.hover(doc, Pos::new(0, 0), Default::default()).await.is_ok());
}

/// A server that is installed but cannot run (crashed for good, or its configuration
/// can't launch it) hides its fallbacks no longer than one that is missing.
#[tokio::test(flavor = "multi_thread")]
async fn fallback_servers_take_over_from_a_preferred_one_that_crashed_for_good() {
    let h = harness_with_fallbacks(&[("main", incremental_caps()), ("alt", incremental_caps())], &["alt"]);
    let (doc, path) = h.open("a.mk", "x");
    let main = h.launcher.state("main");
    let count = |status| h.statuses("main").iter().filter(|s| **s == status).count();
    for n in 1..=4 {
        eventually(|| count(ServerStatus::Ready) == n).await;
        // Restarting after a crash is not giving up: the fallback stays away.
        assert!(h.statuses("alt").is_empty(), "alt started after crash {}", n - 1);
        main.peer().kill();
        eventually(|| count(ServerStatus::Crashed) == n).await;
    }
    h.wait_status("alt", ServerStatus::Ready).await;
    let uri = uri_of(&path);
    eventually(|| h.launcher.state("alt").docs.lock().contains_key(&uri)).await;
    assert!(h.mgr.hover(doc, Pos::new(0, 0), Default::default()).await.is_ok());

    // Restarting the preferred one by hand gives the documents back to it.
    let id = h.mgr.servers().into_iter().find(|s| s.name == "main").unwrap().id;
    h.mgr.restart(id).await.unwrap();
    eventually(|| h.removed("alt")).await;
    assert_eq!(h.mgr.servers().iter().filter(|s| s.name == "alt").count(), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn fallback_servers_take_over_from_a_preferred_one_that_cannot_be_launched() {
    let h = harness_with_fallbacks(&[("main", incremental_caps()), ("alt", incremental_caps())], &["alt"]);
    h.mgr.set_config_hook(Box::new(|cfg, _| {
        if cfg.name == "main" {
            cfg.launch_error = Some("needs JDK 21".into());
        }
    }));
    let (doc, path) = h.open("a.mk", "x");
    h.wait_status("main", ServerStatus::Misconfigured).await;
    h.wait_status("alt", ServerStatus::Ready).await;
    let uri = uri_of(&path);
    eventually(|| h.launcher.state("alt").docs.lock().contains_key(&uri)).await;
    assert!(h.mgr.hover(doc, Pos::new(0, 0), Default::default()).await.is_ok());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_server_requiring_a_root_marker_serves_only_files_below_one() {
    // `framework` next to `main` (one instance for the whole project), like the
    // Angular server next to vtsls.
    let servers = [("main", incremental_caps()), ("framework", incremental_caps())];
    let h = harness_configured("mock", "mk", &servers, |cfg| match cfg.name.as_str() {
        "framework" => cfg.require_root_marker = true,
        _ => cfg.root_markers.clear(),
    });
    for dir in ["plain", "app"] {
        std::fs::create_dir_all(h.root.join(dir)).unwrap();
    }
    std::fs::write(h.root.join("app/mock.toml"), "").unwrap();
    let (_, plain) = h.open("plain/a.mk", "x");
    h.wait_status("main", ServerStatus::Ready).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(h.statuses("framework").is_empty());

    let (_, app) = h.open("app/b.mk", "y");
    h.wait_status("framework", ServerStatus::Ready).await;
    let framework = h.launcher.state("framework");
    eventually(|| framework.docs.lock().contains_key(&uri_of(&app))).await;
    assert!(!framework.docs.lock().contains_key(&uri_of(&plain)));
    eventually(|| h.launcher.state("main").docs.lock().len() == 2).await;

    // It stands in for no other server: with `ghost` missing, its fallback serves too.
    let servers = [("ghost", json!({})), ("framework", incremental_caps()), ("alt", incremental_caps())];
    let h = harness_configured("mock", "mk", &servers, |cfg| match cfg.name.as_str() {
        "framework" => cfg.require_root_marker = true,
        "alt" => cfg.fallback = true,
        _ => {}
    });
    h.launcher.state("ghost").missing.store(true, Ordering::SeqCst);
    std::fs::write(h.root.join("mock.toml"), "").unwrap();
    h.open("a.mk", "x");
    h.wait_status("framework", ServerStatus::Ready).await;
    h.wait_status("alt", ServerStatus::Ready).await;
}

/// #4061: an Angular template opened under another spelling of the project's
/// (canonical) path, other letter case on macOS or a symlinked folder, still
/// gets the Angular server, which answers hover and Go to Declaration there.
#[tokio::test(flavor = "multi_thread")]
async fn a_framework_server_serves_files_spelt_differently_from_the_project() {
    let h = harness_configured("mock", "html", &[("framework", incremental_caps())], |cfg| {
        cfg.root_markers = vec!["angular.json".into()];
        cfg.require_root_marker = true;
    });
    std::fs::write(h.root.join("angular.json"), "{}").unwrap();
    let app = h.root.join("apps/myapp/src/app");
    std::fs::create_dir_all(&app).unwrap();
    let (template, component) = (app.join("example.component.html"), app.join("example.component.ts"));
    std::fs::write(&template, "<button (click)=\"onConfirm()\">Confirm</button>\n").unwrap();
    std::fs::write(&component, "export class ExampleComponent {\n  onConfirm() {}\n}\n").unwrap();
    let framework = h.launcher.state("framework");
    framework.respond("textDocument/hover", json!({ "contents": "(method) ExampleComponent.onConfirm(): void" }));
    let target = Range::new(Pos::new(1, 2), Pos::new(1, 11));
    let range = json!({ "start": { "line": 1, "character": 2 }, "end": { "line": 1, "character": 11 } });
    framework.respond("textDocument/definition", json!([{ "uri": uri_of(&component), "range": range }]));

    #[cfg(unix)]
    let links = tempfile::tempdir().unwrap();
    let mut spellings = Vec::new();
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&h.root, links.path().join("linked")).unwrap();
        spellings.push(links.path().join("linked").join(template.strip_prefix(&h.root).unwrap()));
    }
    // Only on a case-insensitive disk (macOS, Windows).
    let upper = PathBuf::from(template.to_string_lossy().to_uppercase());
    if upper.exists() {
        spellings.push(upper);
    }
    for path in spellings {
        let doc = DocId::next();
        h.mgr.did_open(doc, &path, &h.lang, 1, "<button (click)=\"onConfirm()\">Confirm</button>\n");
        eventually(|| framework.docs.lock().contains_key(&uri_of(&path))).await;
        let hover = h.mgr.hover(doc, Pos::new(0, 20), Default::default()).await.unwrap();
        assert!(hover.is_some_and(|h| h.contents.value.contains("onConfirm")), "{}", path.display());
        let defs = h.mgr.goto(doc, Pos::new(0, 20), GotoKind::Definition).await.unwrap();
        assert_eq!((&*defs[0].path, defs[0].range), (component.as_path(), target), "{}", path.display());
    }
    assert_eq!(h.statuses("framework").iter().filter(|s| **s == ServerStatus::Starting).count(), 1);
}

/// A server that `replaces` another (a PHP server with its own Laravel support and
/// `laravel-lsp`) keeps it away while it serves, and only then.
#[tokio::test(flavor = "multi_thread")]
async fn a_replaced_server_stays_away_while_its_replacement_serves() {
    let servers = [("main", incremental_caps()), ("alt", incremental_caps()), ("framework", incremental_caps())];
    let configure = |cfg: &mut LanguageServerConfig| match cfg.name.as_str() {
        "alt" => {
            cfg.fallback = true;
            cfg.replaces = vec!["framework".into()];
        }
        "framework" => cfg.require_root_marker = true,
        _ => {}
    };
    let h = harness_configured("mock", "mk", &servers, configure);
    let disabled: Arc<Mutex<Vec<String>>> = Default::default();
    {
        let disabled = disabled.clone();
        h.mgr.set_servers_hook(Box::new(move |_, defined| {
            defined.iter().filter(|c| !disabled.lock().contains(&c.name)).cloned().collect()
        }));
    }
    std::fs::write(h.root.join("mock.toml"), "").unwrap();
    let (_, path) = h.open("a.mk", "x");
    let uri = uri_of(&path);

    // The preferred server serves: the framework's server joins it, the alternative stays away.
    h.wait_status("main", ServerStatus::Ready).await;
    h.wait_status("framework", ServerStatus::Ready).await;
    eventually(|| h.launcher.state("framework").docs.lock().contains_key(&uri)).await;
    assert!(h.statuses("alt").is_empty());

    // The alternative takes over: the server it replaces closes the document and stops.
    disabled.lock().push("main".into());
    h.mgr.reconfigure().await;
    h.wait_status("alt", ServerStatus::Ready).await;
    eventually(|| h.launcher.state("alt").docs.lock().contains_key(&uri)).await;
    assert!(!h.launcher.state("framework").notified("textDocument/didClose").is_empty());
    assert_eq!(h.statuses("framework").last(), Some(&ServerStatus::Stopped));
    assert_eq!(h.mgr.servers().iter().map(|s| s.name.as_str()).collect::<Vec<_>>(), ["alt"]);

    // The preferred server again: the framework's server comes back with it.
    disabled.lock().clear();
    h.mgr.reconfigure().await;
    h.wait_status("main", ServerStatus::Ready).await;
    eventually(|| h.statuses("framework").last() == Some(&ServerStatus::Ready)).await;
    assert_eq!(h.statuses("alt").last(), Some(&ServerStatus::Stopped));

    // A preferred server that is not installed: the alternative replaces the framework's
    // server although that one attached first.
    let servers = [("ghost", json!({})), ("alt", incremental_caps()), ("framework", incremental_caps())];
    let h = harness_configured("mock", "mk", &servers, configure);
    h.launcher.state("ghost").missing.store(true, Ordering::SeqCst);
    std::fs::write(h.root.join("mock.toml"), "").unwrap();
    let (_, path) = h.open("a.mk", "x");
    let uri = uri_of(&path);
    h.wait_status("ghost", ServerStatus::Missing).await;
    h.wait_status("alt", ServerStatus::Ready).await;
    eventually(|| h.launcher.state("alt").docs.lock().contains_key(&uri)).await;
    eventually(|| !h.mgr.servers().iter().any(|s| s.name == "framework")).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_fallback_leaves_when_the_preferred_server_is_enabled_again() {
    let h = harness_with_fallbacks(&[("main", incremental_caps()), ("alt", incremental_caps())], &["alt"]);
    let disabled: Arc<Mutex<Vec<String>>> = Default::default();
    {
        let disabled = disabled.clone();
        h.mgr.set_servers_hook(Box::new(move |_, defined| {
            defined.iter().filter(|c| !disabled.lock().contains(&c.name)).cloned().collect()
        }));
    }
    let (doc, path) = h.open("a.mk", "x");
    let uri = uri_of(&path);
    h.wait_status("main", ServerStatus::Ready).await;
    assert!(h.statuses("alt").is_empty());

    // Preferred disabled: the fallback takes over the open document.
    disabled.lock().push("main".into());
    h.mgr.reconfigure().await;
    h.wait_status("alt", ServerStatus::Ready).await;
    eventually(|| h.launcher.state("alt").docs.lock().contains_key(&uri)).await;
    assert_eq!(h.mgr.servers().iter().map(|s| s.name.as_str()).collect::<Vec<_>>(), ["alt"]);
    assert!(h.removed("main"));

    // Enabled again: the fallback closes the document and stops.
    disabled.lock().clear();
    h.mgr.reconfigure().await;
    h.wait_status("main", ServerStatus::Ready).await;
    eventually(|| h.launcher.state("main").docs.lock().contains_key(&uri)).await;
    assert!(!h.launcher.state("alt").notified("textDocument/didClose").is_empty());
    assert_eq!(h.statuses("alt").last(), Some(&ServerStatus::Stopped));
    assert!(h.removed("alt"));
    assert_eq!(h.mgr.servers().iter().map(|s| s.name.as_str()).collect::<Vec<_>>(), ["main"]);
    assert!(h.mgr.hover(doc, Pos::new(0, 0), Default::default()).await.is_ok());
    assert_eq!(h.launcher.state("alt").requested("textDocument/hover").len(), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn implementations_per_position() {
    let caps = json!({ "textDocumentSync": 1, "implementationProvider": true });
    let h = harness(&[("mock", caps)]);
    let (doc, path) = h.open("a.mk", "iface A {}\nimpl B {}\nimpl C {}\n");
    h.wait_status("mock", ServerStatus::Ready).await;
    let s = h.launcher.state("mock");
    let uri = uri_of(&path);
    *s.responder.lock() = Some(Arc::new(move |_, method, params| {
        if method != "textDocument/implementation" {
            return None;
        }
        // Line 0 is implemented on lines 1 and 2; nothing else is.
        Some(match params["position"]["line"].as_u64() {
            Some(0) => json!([
                { "uri": uri, "range": {"start":{"line":1,"character":5},"end":{"line":1,"character":6}} },
                { "uri": uri, "range": {"start":{"line":2,"character":5},"end":{"line":2,"character":6}} },
            ]),
            _ => json!([]),
        })
    }));
    let found = h.mgr.implementations(doc, &[Pos::new(0, 6), Pos::new(1, 5)], Default::default()).await.unwrap();
    assert_eq!(found.len(), 2);
    assert_eq!(found[0].iter().map(|l| l.range.start.line).collect::<Vec<_>>(), vec![1, 2]);
    assert!(found[1].is_empty());
    assert!(h.mgr.implementations(doc, &[], Default::default()).await.unwrap().is_empty());

    let cancel = ide_core::CancellationToken::new();
    cancel.cancel();
    let err = h.mgr.implementations(doc, &[Pos::new(0, 6)], cancel).await.unwrap_err();
    assert_eq!(err.kind, ide_core::error::ErrorKind::Cancelled);
}

/// Rust's ↑ gutter markers: the trait of an impl block (definition) and the trait method of an impl
/// method (declaration) are asked per position, each with its own request method.
#[tokio::test(flavor = "multi_thread")]
async fn goto_each_asks_the_requested_method_per_position() {
    let caps = json!({ "textDocumentSync": 1, "declarationProvider": true });
    let h = harness(&[("mock", caps)]);
    let (doc, path) = h.open("a.mk", "trait A { fn f(); }\nimpl A for B { fn f() {} }\n");
    h.wait_status("mock", ServerStatus::Ready).await;
    let s = h.launcher.state("mock");
    let uri = uri_of(&path);
    *s.responder.lock() = Some(Arc::new(move |_, method, params| {
        if method != "textDocument/declaration" {
            return None;
        }
        // The method on line 1 is declared on line 0; nothing else is.
        Some(match params["position"]["line"].as_u64() {
            Some(1) => {
                json!([{ "uri": uri, "range": {"start":{"line":0,"character":14},"end":{"line":0,"character":15}} }])
            }
            _ => json!([]),
        })
    }));
    let found = h
        .mgr
        .goto_each(GotoKind::Declaration, doc, &[Pos::new(1, 20), Pos::new(0, 14)], Default::default())
        .await
        .unwrap();
    assert_eq!(found.len(), 2);
    assert_eq!(found[0].iter().map(|l| l.range.start.line).collect::<Vec<_>>(), vec![0]);
    assert!(found[1].is_empty());
    assert_eq!(s.requested("textDocument/declaration").len(), 2);
    // A cancelled pass asks nothing more.
    let cancelled = CancellationToken::new();
    cancelled.cancel();
    let err = h.mgr.goto_each(GotoKind::Declaration, doc, &[Pos::new(1, 20)], cancelled).await.unwrap_err();
    assert_eq!(err.kind, ide_core::error::ErrorKind::Cancelled);
    assert_eq!(s.requested("textDocument/declaration").len(), 2);
    // The server does not advertise definitions: an unavailable server is not "no declarations".
    let err = h.mgr.goto_each(GotoKind::Definition, doc, &[Pos::new(1, 20)], Default::default()).await.unwrap_err();
    assert_eq!(err.kind, ide_core::error::ErrorKind::Unavailable);
}

#[tokio::test]
async fn implementation_progress_ends_on_cancel_without_server_end() {
    implementation_progress_ends_with_request(false).await;
}

#[tokio::test]
async fn implementation_progress_ends_on_timeout_without_server_end() {
    implementation_progress_ends_with_request(true).await;
}

async fn implementation_progress_ends_with_request(timeout: bool) {
    let caps = json!({ "textDocumentSync": 1, "implementationProvider": true });
    let h = harness_for("php", "php", &[("mock", caps)], &[]);
    let (doc, path) = h.open("a.php", "<?php\ninterface A {}\nclass B implements A {}\n");
    h.wait_status("mock", ServerStatus::Ready).await;
    let server = h.launcher.state("mock");
    let method = "textDocument/implementation";
    let gate = Arc::new(Gate::default());
    let uri = uri_of(&path);
    *server.responder.lock() =
        Some(Arc::new({
            let gate = gate.clone();
            move |server, requested, params| {
                if requested != method {
                    return None;
                }
                let token = &params["workDoneToken"];
                let peer = server.peer();
                peer.notify("$/progress", json!({
                "token": token, "value": { "kind": "begin", "title": "Go to Implementation", "cancellable": false }
            })).unwrap();
                if params["position"]["character"] == 10 {
                    peer.notify(
                        "$/progress",
                        json!({
                            "token": token, "value": { "kind": "report", "percentage": 88 }
                        }),
                    )
                    .unwrap();
                    gate.hold();
                }
                // The mock answers without sending `end`.
                Some(json!([{
                    "uri": uri,
                    "range": { "start": { "line": 2, "character": 6 }, "end": { "line": 2, "character": 7 } }
                }]))
            }
        }));

    let mgr = h.mgr.clone();
    let batch = tokio::spawn(async move {
        mgr.implementations(doc, &[Pos::new(1, 10), Pos::new(2, 6)], Default::default()).await.unwrap()
    });
    let task_events = || {
        h.events
            .lock()
            .iter()
            .filter_map(|e| match e {
                IdeEvent::Task { id, title, done, fraction, cancellable, .. } if title == "Go to Implementation" => {
                    Some((*id, *done, *fraction, *cancellable))
                }
                _ => None,
            })
            .collect::<Vec<_>>()
    };
    eventually(|| {
        let events = task_events();
        gate.entered() && events.iter().any(|e| e.2 == Some(0.88)) && events.iter().any(|(_, done, _, _)| *done)
    })
    .await;
    let scanning = task_events().into_iter().find(|e| e.2 == Some(0.88)).expect("scan reported 88%");
    let (task, _, _, cancellable) = scanning;
    assert!(cancellable);
    assert!(!task_events().iter().any(|(id, done, _, _)| *id == task && *done));
    let requests = server.requested(method);
    assert_eq!(requests.len(), 2);
    assert_ne!(requests[0]["workDoneToken"], requests[1]["workDoneToken"]);

    if timeout {
        tokio::time::pause();
        tokio::time::advance(Duration::from_secs(31)).await;
        tokio::time::resume();
    } else {
        assert!(ide_core::task::cancel(task));
    }
    let found = batch.await.unwrap();
    gate.open();
    eventually(|| !server.notified("$/cancelRequest").is_empty()).await;
    assert!(found[0].is_empty());
    assert_eq!(found[1][0].range.start.line, 2);
    assert!(!ide_core::task::cancel(task));
    assert_eq!(task_events().iter().filter(|(id, done, _, _)| *id == task && *done).count(), 1);

    // Late progress for either retired token must not bring back its task.
    let before = task_events();
    let peer = server.peer();
    for request in requests {
        peer.notify(
            "$/progress",
            json!({
                "token": request["workDoneToken"], "value": { "kind": "begin", "title": "Go to Implementation" }
            }),
        )
        .unwrap();
    }
    peer.notify("$/progress", json!({ "token": "index", "value": { "kind": "begin", "title": "Indexing" } })).unwrap();
    h.wait_status("mock", ServerStatus::Busy).await;
    assert_eq!(task_events(), before);
    peer.notify("$/progress", json!({ "token": "index", "value": { "kind": "end" } })).unwrap();
    h.wait_status("mock", ServerStatus::Ready).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn java_implementations_come_from_sources_first() {
    let caps = json!({
        "textDocumentSync": 1,
        "implementationProvider": true,
        "executeCommandProvider": { "commands": ["openidea.java.implementations"] },
    });
    let h = harness_for("java", "java", &[("jdtls", caps)], &[]);
    let (doc, path) = h.open("Repo.java", "interface Repo {}\nclass A implements Repo {}\nclass B {}\nclass C {}\n");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    let s = h.launcher.state("jdtls");
    let uri = uri_of(&path);
    let at = move |lines: &[u32]| {
        lines
            .iter()
            .map(|&l| json!({ "uri": uri, "range": {"start":{"line":l,"character":6},"end":{"line":l,"character":7}} }))
            .collect::<Value>()
    };
    *s.responder.lock() = Some(Arc::new(move |_, method, params| match method {
        // Line 0 is declared in the sources; line 2 in a dependency, which implements it on line 3.
        "workspace/executeCommand" => Some(match params["arguments"][1].as_u64() {
            Some(0) => json!({ "locations": at(&[1]), "complete": true }),
            Some(2) => json!({ "locations": at(&[1]), "complete": false }),
            _ => json!({ "locations": [], "complete": true }),
        }),
        "textDocument/implementation" => Some(at(&[3, 1])),
        _ => None,
    }));
    let lines = |locs: &[ide_core::Location]| locs.iter().map(|l| l.range.start.line).collect::<Vec<_>>();
    let found = h.mgr.goto(doc, Pos::new(0, 10), GotoKind::Implementation).await.unwrap();
    assert_eq!(lines(&found), vec![1]);
    let markers = h.mgr.implementations(doc, &[Pos::new(0, 10)], Default::default()).await.unwrap();
    assert_eq!(lines(&markers[0]), vec![1]);
    assert!(s.requested("textDocument/implementation").is_empty(), "no search through the dependencies");
    let asked = s.requested("workspace/executeCommand");
    assert_eq!(asked[0]["command"], "openidea.java.implementations");
    assert_eq!((asked[0]["arguments"][1].clone(), asked[0]["arguments"][2].clone()), (json!(0), json!(10)));

    // A dependency's type: those in the sources first, then the dependencies' too.
    let partial = Mutex::new(Vec::new());
    let found = h
        .mgr
        .goto_implementation(doc, Pos::new(2, 6), Default::default(), &|locs| partial.lock().push(lines(&locs)))
        .await
        .unwrap();
    assert_eq!(*partial.lock(), vec![vec![1]]);
    assert_eq!(lines(&found), vec![1, 3]);
    assert_eq!(s.requested("textDocument/implementation").len(), 1);
    // Without a receiver for the first ones (gutter markers), just all of them.
    let found = h.mgr.goto(doc, Pos::new(2, 6), GotoKind::Implementation).await.unwrap();
    assert_eq!(lines(&found), vec![3, 1]);
    assert_eq!(s.requested("textDocument/implementation").len(), 2);

    // None in the sources: the standard request, with the dependencies.
    let partial = Mutex::new(Vec::new());
    let found = h
        .mgr
        .goto_implementation(doc, Pos::new(3, 6), Default::default(), &|locs| partial.lock().push(lines(&locs)))
        .await
        .unwrap();
    assert!(partial.lock().is_empty());
    assert_eq!(lines(&found), vec![3, 1]);
    assert_eq!(s.requested("textDocument/implementation").len(), 3);
}

#[tokio::test(flavor = "multi_thread")]
async fn java_library_class_markers_take_one_request() {
    const MARKERS: &str = "openidea.java.implementationMarkers";
    let library = "jdt://contents/lib.jar/zoo/Repo.class?=p/lib.jar%3Czoo%28Repo.class";
    let text = "package zoo;\ninterface Repo {\n    void save();\n}\n";
    let own = "jdt://contents/lib.jar/zoo/RepoImpl.class?=p/lib.jar%3Czoo%28RepoImpl.class";
    for commands in [json!([MARKERS]), json!([])] {
        let supported = commands != json!([]);
        let caps = json!({
            "textDocumentSync": 1,
            "implementationProvider": true,
            "executeCommandProvider": { "commands": commands },
        });
        let h = harness_for("java", "java", &[("jdtls", caps)], &[]);
        h.open("App.java", "class App {}\n");
        h.wait_status("jdtls", ServerStatus::Ready).await;
        let s = h.launcher.state("jdtls");
        *s.responder.lock() = Some(Arc::new(move |_, method, params| match method {
            "java/classFileContents" => Some(json!(text)),
            "workspace/executeCommand" if params["command"] == MARKERS => {
                let zero = json!({ "start": { "line": 0, "character": 0 }, "end": { "line": 0, "character": 0 } });
                Some(json!([[{ "uri": own, "range": zero }], []]))
            }
            _ => None,
        }));
        h.mgr.virtual_document(library).await.unwrap();
        let doc = DocId::next();
        h.mgr.did_open_virtual(doc, library, &h.lang, 1, text);
        let at = [Pos::new(1, 10), Pos::new(2, 9)];
        let found = h.mgr.goto_each(GotoKind::Implementation, doc, &at, Default::default()).await;
        if supported {
            let found = found.unwrap();
            assert_eq!(found[0].iter().map(|l| l.uri.as_deref()).collect::<Vec<_>>(), [Some(own)]);
            assert!(found[1].is_empty());
            let asked: Vec<_> =
                s.requested("workspace/executeCommand").into_iter().filter(|r| r["command"] == MARKERS).collect();
            assert_eq!(asked.len(), 1);
            assert_eq!(asked[0]["arguments"], json!([library, [[1, 10], [2, 9]]]));
        } else {
            assert_eq!(found.unwrap_err().kind, ide_core::error::ErrorKind::Unavailable);
        }
        assert!(s.requested("textDocument/implementation").is_empty(), "no search through the JDK");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn java_dependency_implementations_point_at_the_method() {
    let caps = json!({
        "textDocumentSync": 1,
        "implementationProvider": true,
        "executeCommandProvider": { "commands": ["openidea.java.implementations", "openidea.java.implementationLocations"] },
    });
    let h = harness_for("java", "java", &[("jdtls", caps)], &[]);
    let (doc, _) = h.open("Repo.java", "interface Repo {\n    void save(String item);\n}\n");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    let s = h.launcher.state("jdtls");
    let class_uri = "jdt://contents/lib.jar/zoo/RepoImpl.java?=p/lib.jar%3Czoo%28RepoImpl.class";
    let method = json!({
        "uri": class_uri,
        "range": {"start":{"line":4,"character":4},"end":{"line":6,"character":5}},
    });
    let at_zero = json!({
        "uri": class_uri,
        "range": {"start":{"line":0,"character":0},"end":{"line":0,"character":0}},
    });
    let refined = method.clone();
    *s.responder.lock() = Some(Arc::new(move |_, method, params| match method {
        "workspace/executeCommand" if params["command"] == "openidea.java.implementations" => {
            Some(json!({ "locations": [], "complete": false }))
        }
        "workspace/executeCommand" if params["command"] == "openidea.java.implementationLocations" => {
            assert_eq!(params["arguments"][3], json!([class_uri]));
            Some(json!({ "locations": [refined] }))
        }
        "textDocument/implementation" => Some(json!([at_zero])),
        _ => None,
    }));
    let partial = Mutex::new(Vec::new());
    let found = h
        .mgr
        .goto_implementation(doc, Pos::new(1, 9), Default::default(), &|locs| partial.lock().push(locs.to_vec()))
        .await
        .unwrap();
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].uri.as_deref(), Some(class_uri));
    assert_eq!(found[0].range.start.line, 4);
    assert_eq!(s.requested("textDocument/implementation").len(), 1);
    let commands = s.requested("workspace/executeCommand");
    assert!(commands.iter().any(|r| r["command"] == "openidea.java.implementationLocations"));
}

#[tokio::test(flavor = "multi_thread")]
async fn formatting_a_snapshot_never_changes_an_open_document() {
    let caps = json!({
        "positionEncoding": "utf-8",
        "textDocumentSync": { "openClose": true, "change": 2 },
        "documentFormattingProvider": true,
    });
    let h = harness(&[("mock", caps)]);
    let (_, path) = h.open("a.mk", "different working text\n");
    h.wait_status("mock", ServerStatus::Ready).await;
    let s = h.launcher.state("mock");
    s.respond(
        "textDocument/formatting",
        json!([{ "range": { "start": { "line": 0, "character": 4 }, "end": { "line": 0, "character": 5 } }, "newText": "X" }]),
    );
    let options = FormatOptions {
        tab_size: 2,
        insert_spaces: true,
        on_save: false,
        tool: None,
        lsp_only: false,
        indent_chosen: false,
    };
    let edits = h.mgr.format_text(&path, &LanguageId("mock".into()), "🙂b\n", options).await.unwrap();
    assert_eq!(edits, vec![ide_core::TextEdit { range: rng(0, 2, 0, 3), new_text: "X".into() }]);

    let uri = uri_of(&path);
    let requests = s.requested("textDocument/formatting");
    let shadow = requests[0]["textDocument"]["uri"].as_str().unwrap();
    assert_ne!(shadow, uri);
    let opens = s.notified("textDocument/didOpen");
    let snapshot = opens.iter().find(|n| n["textDocument"]["uri"] == shadow).unwrap();
    assert_eq!(snapshot["textDocument"]["text"], "🙂b\n");
    assert!(s.notified("textDocument/didChange").is_empty());
    eventually(|| uris(&s.notified("textDocument/didClose")) == vec![shadow.to_owned()]).await;
    assert!(s.docs.lock().contains_key(&uri));
}

#[tokio::test(flavor = "multi_thread")]
async fn snapshot_diagnostics_retries_when_the_server_withdraws_a_pull() {
    for code in [-32801, -32802] {
        let mut caps = incremental_caps();
        caps["diagnosticProvider"] = json!({ "interFileDependencies": false, "workspaceDiagnostics": false });
        let h = harness(&[("mock", caps)]);
        let s = h.launcher.state("mock");
        *s.responder.lock() = Some(pull_responder());
        s.errors.lock().insert("textDocument/diagnostic".into(), (code, "retry".into()));
        let path = h.root.join("a.mk");
        std::fs::write(&path, "clean disk\n").unwrap();
        let (mgr, request_path, language) = (h.mgr.clone(), path.clone(), h.lang.clone());
        let request = tokio::spawn(async move {
            mgr.snapshot_diagnostics(&request_path, &language, "bad\n", false, &CancellationToken::new()).await
        });

        // The first request was withdrawn, and the retry is now in flight. Stop withdrawing.
        eventually(|| s.requested("textDocument/diagnostic").len() >= 2).await;
        s.errors.lock().clear();
        let items = request.await.unwrap().unwrap();
        assert_eq!(items.iter().map(|d| d.message.as_str()).collect::<Vec<_>>(), ["bad"]);
        assert_eq!(items[0].range, rng(0, 0, 0, 3));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "clean disk\n");
        let requests = uris(&s.requested("textDocument/diagnostic"));
        let shadow = &requests[0];
        assert_ne!(shadow, &uri_of(&path));
        assert!(requests.iter().all(|uri| uri == shadow));
        assert_eq!(uris(&s.notified("textDocument/didOpen")), vec![shadow.clone()]);
        eventually(|| uris(&s.notified("textDocument/didClose")) == vec![shadow.clone()]).await;
        assert_eq!(shown(&h, &path, "mock"), None);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn cancelling_a_withdrawn_snapshot_diagnostics_pull_stops_retries() {
    let mut caps = incremental_caps();
    caps["diagnosticProvider"] = json!({ "interFileDependencies": false, "workspaceDiagnostics": false });
    let h = harness(&[("mock", caps)]);
    let s = h.launcher.state("mock");
    s.errors.lock().insert("textDocument/diagnostic".into(), (-32801, "content modified".into()));
    let path = h.root.join("a.mk");
    std::fs::write(&path, "clean disk\n").unwrap();
    let token = CancellationToken::new();
    let (mgr, language, cancel) = (h.mgr.clone(), h.lang.clone(), token.clone());
    let request =
        tokio::spawn(async move { mgr.snapshot_diagnostics(&path, &language, "bad\n", false, &cancel).await });
    eventually(|| s.requested("textDocument/diagnostic").len() >= 2).await;
    token.cancel();
    assert_eq!(request.await.unwrap().unwrap_err().kind, ide_core::error::ErrorKind::Cancelled);
    let count = s.requested("textDocument/diagnostic").len();
    tokio::time::sleep(Duration::from_millis(350)).await;
    assert_eq!(s.requested("textDocument/diagnostic").len(), count);
    let opens = uris(&s.notified("textDocument/didOpen"));
    assert_eq!(opens.len(), 1);
    eventually(|| uris(&s.notified("textDocument/didClose")) == opens).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn snapshot_diagnostics_retries_are_bounded_when_the_server_stays_busy() {
    let mut caps = incremental_caps();
    caps["diagnosticProvider"] = json!({ "interFileDependencies": false, "workspaceDiagnostics": false });
    let h = harness(&[("mock", caps)]);
    let s = h.launcher.state("mock");
    s.errors.lock().insert("textDocument/diagnostic".into(), (-32802, "indexing".into()));
    let path = h.root.join("a.mk");
    std::fs::write(&path, "clean disk\n").unwrap();
    let token = CancellationToken::new();
    let result = tokio::time::timeout(
        Duration::from_secs(5),
        h.mgr.snapshot_diagnostics(&path, &h.lang, "bad\n", false, &token),
    )
    .await
    .expect("a withdrawn diagnostic pull must not retry indefinitely");
    assert!(result.is_err(), "a withdrawn response is not a clean report");
    assert!(s.requested("textDocument/diagnostic").len() >= 2);
    let opens = uris(&s.notified("textDocument/didOpen"));
    assert_eq!(opens.len(), 1);
    eventually(|| uris(&s.notified("textDocument/didClose")) == opens).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn snapshot_diagnostics_collect_pull_and_push_without_publishing_problems() {
    let mut pull_caps = incremental_caps();
    pull_caps["diagnosticProvider"] = json!({ "interFileDependencies": false, "workspaceDiagnostics": false });
    let mut push_caps = incremental_caps();
    push_caps["positionEncoding"] = json!("utf-8");
    let h = harness(&[("mock", pull_caps), ("push", push_caps)]);
    let pull = h.launcher.state("mock");
    *pull.responder.lock() = Some(pull_responder());
    let (_, path) = h.open("a.mk", "clean editor\n");
    h.wait_status("mock", ServerStatus::Ready).await;
    h.wait_status("push", ServerStatus::Ready).await;
    let push = h.launcher.state("push");
    let live = uri_of(&path);
    let shadow = || {
        push.notified("textDocument/didOpen")
            .into_iter()
            .find(|n| n["textDocument"]["text"] == "🙂bad\n")
            .and_then(|n| n["textDocument"]["uri"].as_str().map(str::to_owned))
    };
    let send = async {
        eventually(|| shadow().is_some()).await;
        let uri = shadow().unwrap();
        for (version, message) in [(1, "wrong version"), (0, "snapshot only")] {
            push.peer()
                .notify(
                    "textDocument/publishDiagnostics",
                    json!({
                        "uri": uri, "version": version, "diagnostics": [{
                            "range": {"start": {"line":0,"character":4}, "end": {"line":0,"character":7}},
                            "severity": 2, "message": message
                        }]
                    }),
                )
                .unwrap();
        }
        uri
    };
    let language = LanguageId("mock".into());
    let cancel = Default::default();
    let (result, shadow) = tokio::join!(h.mgr.snapshot_diagnostics(&path, &language, "🙂bad\n", false, &cancel), send);
    assert_ne!(shadow, live);
    let mut items = result.unwrap();
    items.sort_by(|a, b| a.message.cmp(&b.message));
    assert_eq!(items.iter().map(|d| d.message.as_str()).collect::<Vec<_>>(), ["bad", "snapshot only"]);
    assert_eq!(items[1].range, rng(0, 2, 0, 5));
    eventually(|| uris(&push.notified("textDocument/didClose")) == vec![shadow.clone()]).await;
    assert!(uris(&push.notified("textDocument/didChange")).is_empty());
    assert!(push.docs.lock().contains_key(&live));
    assert!(!h.events.lock().iter().any(|event| matches!(
        event,
        IdeEvent::Diagnostics { items, .. } if !items.is_empty()
    )));
}

fn pull_caps() -> Value {
    let mut caps = incremental_caps();
    caps["diagnosticProvider"] = json!({ "interFileDependencies": false, "workspaceDiagnostics": false });
    caps
}

/// A server that sees the text twice, under the file's name and a copy's, reports declarations
/// the file doesn't have twice: a snapshot the editor already shows is checked as that document.
#[tokio::test(flavor = "multi_thread")]
async fn a_snapshot_equal_to_the_open_document_is_checked_as_that_document() {
    let h = harness(&[("mock", pull_caps())]);
    let s = h.launcher.state("mock");
    *s.responder.lock() = Some(pull_responder());
    let (_, path) = h.open("a.mk", "bad\n");
    h.wait_status("mock", ServerStatus::Ready).await;
    let uri = uri_of(&path);

    let items = h.mgr.snapshot_diagnostics(&path, &h.lang, "bad\r\n", false, &Default::default()).await.unwrap();
    assert_eq!(items.iter().map(|d| d.message.as_str()).collect::<Vec<_>>(), ["bad"]);
    assert_eq!(uris(&s.notified("textDocument/didOpen")), std::slice::from_ref(&uri));
    assert!(s.notified("textDocument/didClose").is_empty());
    assert!(uris(&s.requested("textDocument/diagnostic")).iter().all(|asked| *asked == uri));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_snapshot_equal_to_the_closed_file_is_checked_as_that_file_without_publishing_problems() {
    let h = harness(&[("mock", pull_caps())]);
    let s = h.launcher.state("mock");
    *s.responder.lock() = Some(pull_responder());
    let path = h.root.join("a.mk");
    let uri = uri_of(&path);
    let items = h.mgr.snapshot_diagnostics(&path, &h.lang, "bad\n", true, &Default::default()).await.unwrap();
    assert_eq!(items.iter().map(|d| d.message.as_str()).collect::<Vec<_>>(), ["bad"]);
    assert_eq!(uris(&s.notified("textDocument/didOpen")), std::slice::from_ref(&uri));
    eventually(|| uris(&s.notified("textDocument/didClose")) == std::slice::from_ref(&uri)).await;
    assert_eq!(shown(&h, &path, "mock"), None);
}

/// Its configuration can name files by path, which a copy under another name would not match.
#[tokio::test(flavor = "multi_thread")]
async fn eslint_checks_a_snapshot_under_the_files_own_path_beside_the_open_document() {
    let h = harness(&[("eslint", pull_caps())]);
    let s = h.launcher.state("eslint");
    *s.responder.lock() = Some(pull_responder());
    let (_, path) = h.open("a.mk", "newer\n");
    h.wait_status("eslint", ServerStatus::Ready).await;

    let items = h.mgr.snapshot_diagnostics(&path, &h.lang, "bad\n", false, &Default::default()).await.unwrap();
    assert_eq!(items.iter().map(|d| d.message.as_str()).collect::<Vec<_>>(), ["bad"]);
    let opened = uris(&s.notified("textDocument/didOpen"));
    assert_eq!(opened.len(), 2);
    assert_eq!(opened[1].split_once('?').map(|(file, _)| file), Some(uri_of(&path).as_str()));
    eventually(|| uris(&s.notified("textDocument/didClose")) == opened[1..]).await;
    assert!(s.notified("textDocument/didChange").is_empty());
}

/// What a server published is not known to be about the text it has now.
#[tokio::test(flavor = "multi_thread")]
async fn a_server_that_publishes_checks_a_copy_of_a_snapshot_equal_to_the_document() {
    let h = harness(&[("push", incremental_caps())]);
    let s = h.launcher.state("push");
    let (_, path) = h.open("a.mk", "bad\n");
    h.wait_status("push", ServerStatus::Ready).await;
    h.mgr.snapshot_diagnostics(&path, &h.lang, "bad\n", false, &Default::default()).await.unwrap();
    let opened = uris(&s.notified("textDocument/didOpen"));
    assert_eq!(opened.len(), 2);
    assert_ne!(opened[1], uri_of(&path));
}

/// The answer is about the text at the time: an edit made meanwhile must not pass for it.
#[tokio::test(flavor = "multi_thread")]
async fn a_snapshot_is_checked_again_as_a_copy_when_the_document_changes_meanwhile() {
    let h = harness(&[("mock", pull_caps())]);
    let s = h.launcher.state("mock");
    *s.responder.lock() = Some(pull_responder());
    let (doc, path) = h.open("a.mk", "bad\n");
    h.wait_status("mock", ServerStatus::Ready).await;
    // The document's own first check is not the one to hold.
    eventually(|| shown(&h, &path, "mock") == Some(vec!["bad".into()])).await;
    let uri = uri_of(&path);
    let gate = Arc::new(Gate::default());
    let (held, live, answer) = (gate.clone(), uri.clone(), pull_responder());
    *s.responder.lock() = Some(Arc::new(move |s, method, params| {
        if method == "textDocument/diagnostic" && params["textDocument"]["uri"] == live {
            held.hold();
        }
        answer(s, method, params)
    }));
    let edit = async {
        eventually(|| gate.entered()).await;
        h.mgr.did_change(doc, 2, &[change(rng(0, 0, 0, 3), "clean")], &|| unreachable!());
        gate.open();
    };
    let cancel = Default::default();
    let (items, ()) = tokio::join!(h.mgr.snapshot_diagnostics(&path, &h.lang, "bad\n", false, &cancel), edit);
    assert_eq!(items.unwrap().iter().map(|d| d.message.as_str()).collect::<Vec<_>>(), ["bad"]);
    assert_eq!(uris(&s.notified("textDocument/didOpen")).len(), 2, "the copy");
}

/// java-analyzer over the files on disk and the open ones: a class is reported in every file
/// declaring it but the first, copies coming last, and `workspace/symbol` lists them all, with the
/// fields (`int Name;`) of that name.
fn java_duplicates(root: &Path) -> Responder {
    let root = root.to_path_buf();
    Arc::new(move |s, method, params| {
        let mut files: Vec<(String, String)> = std::fs::read_dir(&root)
            .unwrap()
            .map(|e| e.unwrap().path())
            .map(|p| (uri_of(&p), std::fs::read_to_string(&p).unwrap()))
            .collect();
        files.sort();
        for (uri, text) in s.docs.lock().iter() {
            match files.iter_mut().find(|(known, _)| known == uri) {
                Some(file) => file.1 = text.clone(),
                None => files.push((uri.clone(), text.clone())),
            }
        }
        let classes = |text: &str| -> Vec<(usize, String)> {
            let named = |(i, l): (usize, &str)| Some((i, l.strip_prefix("class ")?.split(' ').next()?.to_owned()));
            text.lines().enumerate().filter_map(named).collect()
        };
        match method {
            "workspace/symbol" => {
                let named = |(uri, text): &(String, String)| {
                    let query = params["query"].as_str().unwrap();
                    let class = classes(text).iter().any(|(_, c)| c == query);
                    (class || text.contains(&format!("int {query};"))).then(|| {
                        json!({ "name": query, "kind": if class { 5 } else { 8 }, "containerName": "demo", "location": { "uri": uri, "range": {
                            "start": {"line": 0, "character": 0}, "end": {"line": 0, "character": 0} } } })
                    })
                };
                Some(files.iter().filter_map(named).collect())
            }
            "textDocument/diagnostic" => {
                let at = files.iter().position(|(uri, _)| params["textDocument"]["uri"] == *uri).unwrap();
                let mut seen: Vec<String> =
                    files[..at].iter().flat_map(|(_, text)| classes(text)).map(|(_, c)| c).collect();
                let mut items = Vec::new();
                for (line, class) in classes(&files[at].1) {
                    if seen.contains(&class) {
                        items.push(json!({ "range": {
                            "start": {"line": line, "character": 6}, "end": {"line": line, "character": 6 + class.len()} },
                            "severity": 1, "code": "duplicate-class", "message": format!("duplicate class: demo.{class}") }));
                    }
                    seen.push(class);
                }
                Some(json!({ "kind": "full", "items": items }))
            }
            _ => None,
        }
    })
}

/// An open document whose file is gone still counts, and so does a file reached through a link.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_java_snapshot_knows_deleted_open_files_and_linked_paths() {
    let (two, staged) = ("class Two {}\n", "class Two { }\n");
    let mut caps = pull_caps();
    caps["workspaceSymbolProvider"] = json!(true);
    let h = harness_for("java", "java", &[("java-analyzer", caps)], &[]);
    std::fs::create_dir(h.root.join("src")).unwrap();
    std::fs::write(h.root.join("src/Two.java"), two).unwrap();
    *h.launcher.state("java-analyzer").responder.lock() = Some(java_duplicates(&h.root.join("src")));
    std::os::unix::fs::symlink(h.root.join("src"), h.root.join("link")).unwrap();
    let check = async |path: &str| {
        let path = h.root.join(path);
        h.mgr.snapshot_diagnostics(&path, &h.lang, staged, false, &Default::default()).await.unwrap().len()
    };
    assert_eq!(check("src/Two.java").await, 0);
    assert_eq!(check("link/Two.java").await, 0, "through a link");

    let (_, other) = h.open("src/Z.java", two);
    h.wait_status("java-analyzer", ServerStatus::Ready).await;
    if other.exists() {
        std::fs::remove_file(&other).unwrap();
    }
    assert_eq!(check("src/Two.java").await, 1, "open but deleted");
}

/// Such a server has the text the document was opened with.
#[tokio::test(flavor = "multi_thread")]
async fn a_server_that_takes_no_changes_checks_a_copy_of_the_edited_document() {
    let mut caps = pull_caps();
    caps["textDocumentSync"] = json!({ "openClose": true, "change": 0 });
    let h = harness(&[("mock", caps)]);
    *h.launcher.state("mock").responder.lock() = Some(pull_responder());
    let (doc, path) = h.open("a.mk", "clean\n");
    h.wait_status("mock", ServerStatus::Ready).await;
    h.mgr.did_change(doc, 2, &[change(rng(0, 0, 0, 5), "bad")], &|| unreachable!());
    let items = h.mgr.snapshot_diagnostics(&path, &h.lang, "bad\n", false, &Default::default()).await.unwrap();
    assert_eq!(items.len(), 1);
}

/// One of the two answers failing must not hide what the other has.
#[tokio::test(flavor = "multi_thread")]
async fn a_java_snapshot_keeps_the_findings_of_the_answer_that_did_not_fail() {
    for own_fails in [true, false] {
        let h = harness_for("java", "java", &[("java-analyzer", pull_caps())], &[]);
        let s = h.launcher.state("java-analyzer");
        *s.responder.lock() = Some(pull_responder());
        let (_, path) = h.open("Two.java", "bad\n");
        h.wait_status("java-analyzer", ServerStatus::Ready).await;
        eventually(|| shown(&h, &path, "java-analyzer") == Some(vec!["bad".into()])).await;
        let (live, answer) = (uri_of(&path), pull_responder());
        *s.responder.lock() = Some(Arc::new(move |s, method, params| {
            let fails = method == "textDocument/diagnostic" && (params["textDocument"]["uri"] == live) == own_fails;
            if fails { Some(json!({ "items": "not a list" })) } else { answer(s, method, params) }
        }));
        let items = h.mgr.snapshot_diagnostics(&path, &h.lang, "bad\n", false, &Default::default()).await.unwrap();
        assert_eq!(items.len(), 1, "own fails: {own_fails}");
    }
}

/// A copy that could not be checked is a failed check when the file itself has nothing to show for it.
#[tokio::test(flavor = "multi_thread")]
async fn a_java_snapshot_fails_when_only_hints_are_known() {
    for (severity, fails) in [(None, true), (Some(4), true), (Some(3), true), (Some(2), false), (Some(1), false)] {
        let h = harness_for("java", "java", &[("java-analyzer", pull_caps())], &[]);
        let (_, path) = h.open("Two.java", "class Two {}\n");
        h.wait_status("java-analyzer", ServerStatus::Ready).await;
        let live = uri_of(&path);
        *h.launcher.state("java-analyzer").responder.lock() = Some(Arc::new(move |_, method, params| {
            (method == "textDocument/diagnostic").then(|| {
                let item = |severity: i32| {
                    json!({ "range": {"start":{"line":0,"character":0},"end":{"line":0,"character":5}},
                            "severity": severity, "message": "found" })
                };
                let own = params["textDocument"]["uri"] == live;
                let items: Vec<_> = severity.into_iter().map(item).collect();
                json!({ "kind": "full", "items": if own { json!(items) } else { json!("not a list") } })
            })
        }));
        let checked = h.mgr.snapshot_diagnostics(&path, &h.lang, "class Two {}\n", false, &Default::default()).await;
        assert_eq!(checked.is_err(), fails, "{severity:?}");
    }
}

/// What the file declares after an edit is no reason to drop what the copy was reported for before.
#[tokio::test(flavor = "multi_thread")]
async fn a_java_snapshot_keeps_duplicates_when_the_document_changes_meanwhile() {
    let mut caps = pull_caps();
    caps["workspaceSymbolProvider"] = json!(true);
    let h = harness_for("java", "java", &[("java-analyzer", caps)], &[]);
    let s = h.launcher.state("java-analyzer");
    let (doc, path) = h.open("One.java", "class One {}\n");
    h.wait_status("java-analyzer", ServerStatus::Ready).await;
    let gate = Arc::new(Gate::default());
    let (held, answer) = (gate.clone(), java_duplicates(&h.root));
    *s.responder.lock() = Some(Arc::new(move |s, method, params| {
        if method == "workspace/symbol" && params["query"] == "One" {
            held.hold();
        }
        answer(s, method, params)
    }));
    let edit = async {
        eventually(|| gate.entered()).await;
        h.mgr.did_change(doc, 2, &[change(rng(1, 0, 1, 0), "class Helper {}\n")], &|| unreachable!());
        gate.open();
    };
    let staged = "class One { }\nclass Helper {}\nclass Helper { }\n";
    let cancel = Default::default();
    let (items, ()) = tokio::join!(h.mgr.snapshot_diagnostics(&path, &h.lang, staged, false, &cancel), edit);
    let lines: Vec<_> = items.unwrap().iter().map(|d| d.range.start.line).collect();
    assert!(lines.contains(&2), "{lines:?}");
}

/// The server a document from outside the project is read from is the last configured one that
/// named it, not the last to answer.
#[tokio::test(flavor = "multi_thread")]
async fn a_symbols_virtual_document_is_read_from_the_same_server_whichever_answers_last() {
    let uri = "lib:/p/Outer.mk";
    let caps = json!({
        "workspaceSymbolProvider": true,
        "textDocumentSync": 1,
        "workspace": { "textDocumentContent": { "schemes": ["lib"] } },
    });
    for late in ["first", "second"] {
        let h = harness(&[("first", caps.clone()), ("second", caps.clone())]);
        h.open("a.mk", "a\n");
        let gate = Arc::new(Gate::default());
        for name in ["first", "second"] {
            h.wait_status(name, ServerStatus::Ready).await;
            let gate = gate.clone();
            *h.launcher.state(name).responder.lock() = Some(Arc::new(move |_, method, _| match method {
                "workspace/symbol" => {
                    if name == late {
                        gate.hold();
                    }
                    Some(json!([{ "name": "Outer", "kind": 5, "location": { "uri": uri, "range": {
                        "start": {"line": 0, "character": 0}, "end": {"line": 0, "character": 0} } } }]))
                }
                "workspace/textDocumentContent" => Some(json!({ "text": format!("from {name}\n") })),
                _ => None,
            }));
        }
        let early = h.launcher.state(if late == "first" { "second" } else { "first" });
        let answer = async {
            eventually(|| gate.entered() && !early.requested("workspace/symbol").is_empty()).await;
            // The other answer is on its way; let it be handled first.
            tokio::time::sleep(Duration::from_millis(200)).await;
            gate.open();
        };
        let (symbols, ()) = tokio::join!(h.mgr.workspace_symbols("Outer", CancellationToken::new()), answer);
        assert_eq!(symbols.unwrap().len(), 2);
        assert_eq!(h.mgr.virtual_document(uri).await.unwrap().text, "from second\n", "{late} answers last");
    }
}

/// The file a snapshot stands in for is no other declaration of its classes; another file is,
/// whichever of the two java-analyzer reports it in.
#[tokio::test(flavor = "multi_thread")]
async fn a_java_snapshot_reports_only_classes_another_file_declares() {
    let two = "package demo;\nclass Two {}\nclass Helper {}\n";
    let staged = "package demo;\nclass Two { }\nclass Helper {}\n";
    let other = "package demo;\nclass Helper {}\n";
    // What is checked, the files on disk, the snapshot of the first and the lines reported.
    type Case<'a> = (&'a str, &'a [(&'a str, &'a str)], &'a str, &'a [u32]);
    let cases: &[Case] = &[
        ("the committed file", &[("Two.java", two)], two, &[]),
        ("a partly staged file", &[("Two.java", two)], staged, &[]),
        ("an earlier file", &[("Two.java", two), ("A.java", other)], two, &[2]),
        ("a later file", &[("Two.java", two), ("Z.java", other)], two, &[2]),
        ("an earlier file, partly staged", &[("Two.java", two), ("A.java", other)], staged, &[2]),
        ("a later file, partly staged", &[("Two.java", two), ("Z.java", other)], staged, &[2]),
        ("the working file dropped it", &[("Two.java", "class Two {}\n"), ("Z.java", other)], staged, &[2]),
        ("twice in the snapshot", &[("Two.java", "class Two {}\n")], "class Two {}\nclass Two { }\n", &[1]),
        ("twice, neither in the file", &[("Two.java", "class Two {}\n")], "class Helper {}\nclass Helper { }\n", &[1]),
        ("twice, a field in the file", &[("Two.java", "int Helper;\n")], "class Helper {}\nclass Helper { }\n", &[1]),
        ("a file named like a copy", &[("Two.java", two), (".openidea-Extra.java", other)], staged, &[2]),
    ];
    // An executable under another server's name, and a server that can't list symbols.
    let servers = [("java-analyzer", true), ("jdtls", true), ("java-analyzer", false)];
    for (case, files, snapshot, lines) in cases {
        for ((server, symbols), open) in servers.into_iter().flat_map(|s| [(s, false), (s, true)]) {
            // Without symbols it can't tell, and what the copy is reported for stays.
            if !symbols && *case != cases[0].0 {
                continue;
            }
            let mut caps = pull_caps();
            caps["workspaceSymbolProvider"] = json!(symbols);
            let h = harness_configured("java", "java", &[(server, caps)], |cfg| {
                cfg.command = "/tools/java-analyzer".into()
            });
            for (name, text) in *files {
                std::fs::write(h.root.join(name), text).unwrap();
            }
            *h.launcher.state(server).responder.lock() = Some(java_duplicates(&h.root));
            let path = h.root.join("Two.java");
            if open {
                h.open("Two.java", files[0].1);
                h.wait_status(server, ServerStatus::Ready).await;
            }
            let on_disk = !open && *snapshot == files[0].1;
            let items =
                h.mgr.snapshot_diagnostics(&path, &h.lang, snapshot, on_disk, &Default::default()).await.unwrap();
            let found: Vec<_> = items.iter().map(|d| d.range.start.line).collect();
            assert_eq!(found, if symbols { *lines } else { &[1, 2] }, "{case}, {server}, {symbols}, open: {open}");
            h.mgr.shutdown_all().await;
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn snapshot_completion_asks_a_transient_copy_and_leaves_the_live_document() {
    let caps = json!({
        "positionEncoding": "utf-8",
        "textDocumentSync": { "openClose": true, "change": 2 },
        "completionProvider": {},
    });
    let h = harness(&[("mock", caps)]);
    let (_, path) = h.open("a.mk", "the live editor\n");
    h.wait_status("mock", ServerStatus::Ready).await;
    let s = h.launcher.state("mock");
    let uri = uri_of(&path);
    let live = uri.clone();
    *s.responder.lock() = Some(Arc::new(move |_, method, params| {
        (method == "textDocument/completion").then(|| {
            assert_ne!(params["textDocument"]["uri"], live);
            // UTF-16 column 4 after the emoji is UTF-8 byte 6.
            assert_eq!(params["position"], json!({ "line": 1, "character": 6 }));
            json!([{ "label": "total", "kind": 5 }])
        })
    }));
    let items = h
        .mgr
        .snapshot_completion(&path, &LanguageId("mock".into()), "a\n🙂o.\nb", Pos::new(1, 4), &Default::default())
        .await
        .unwrap();
    assert_eq!(
        items.iter().map(|i| (i.label.as_str(), i.kind)).collect::<Vec<_>>(),
        [("total", Some(CompletionKind::Field))]
    );
    assert!(s.notified("textDocument/didChange").is_empty());
    eventually(|| s.notified("textDocument/didClose").len() == 1).await;
    let opened: Vec<_> =
        s.notified("textDocument/didOpen").into_iter().filter(|notice| notice["textDocument"]["uri"] != uri).collect();
    assert_eq!(opened.len(), 1);
    assert_eq!(opened[0]["textDocument"]["text"], "a\n🙂o.\nb");
    assert!(s.docs.lock().contains_key(&uri));
}

#[tokio::test(flavor = "multi_thread")]
async fn source_actions_use_snapshot_text_and_accept_only_its_passive_edits() {
    let caps = json!({
        "positionEncoding": "utf-8",
        "textDocumentSync": { "openClose": true, "change": 2 },
        "codeActionProvider": { "resolveProvider": true },
    });
    let h = harness(&[("mock", caps)]);
    let (_, path) = h.open("a.mk", "the live editor\n");
    h.wait_status("mock", ServerStatus::Ready).await;
    let s = h.launcher.state("mock");
    let uri = uri_of(&path);
    let original = uri.clone();
    *s.responder.lock() = Some(Arc::new(move |_, method, params| {
        let edit = json!({ "range": {
            "start": { "line": 0, "character": 4 }, "end": { "line": 0, "character": 5 }
        }, "newText": "X" });
        match method {
            "textDocument/codeAction" => {
                let shadow = params["textDocument"]["uri"].as_str().unwrap();
                assert_ne!(shadow, original);
                assert_eq!(params["range"]["end"], json!({ "line": 0, "character": 5 }));
                assert_eq!(params["context"]["diagnostics"], json!([]));
                let kind = params["context"]["only"][0].as_str().unwrap();
                if kind == "source.fixAll" {
                    return Some(json!([{ "title": "Cleanup", "kind": kind, "edit": { "documentChanges": [{
                        "textDocument": { "uri": shadow, "version": 0 }, "edits": [edit]
                    }] }}]));
                }
                assert_eq!(kind, "source.organizeImports");
                Some(json!([
                    { "title": "Cross-file edit", "kind": kind, "isPreferred": true,
                      "edit": { "changes": { shadow: [edit.clone()], original.clone(): [edit.clone()] } } },
                    { "title": "Command", "kind": kind, "isPreferred": true,
                      "command": { "title": "Command", "command": "mock.organize" },
                      "edit": { "changes": { shadow: [edit] } } },
                    { "title": "Organize", "kind": kind, "data": { "snapshot": shadow } }
                ]))
            }
            "codeAction/resolve" => {
                let shadow = params["data"]["snapshot"].as_str().unwrap();
                // Like vtsls: the resolved edit comes with a server-internal notification command.
                Some(json!({ "title": "Organize", "edit": { "changes": { shadow: [edit] } },
                             "command": { "title": "", "command": "_mock.didOrganize" } }))
            }
            _ => None,
        }
    }));
    for kind in ["source.organizeImports", "source.fixAll"] {
        let edits = h
            .mgr
            .source_action_text(&path, &LanguageId("mock".into()), "🙂b", kind, &Default::default())
            .await
            .unwrap();
        assert_eq!(edits, vec![ide_core::TextEdit { range: rng(0, 2, 0, 3), new_text: "X".into() }]);
    }
    assert!(s.requested("workspace/executeCommand").is_empty());
    assert!(s.notified("textDocument/didChange").is_empty());
    eventually(|| s.notified("textDocument/didClose").len() == 2).await;
    let snapshots: Vec<_> =
        s.notified("textDocument/didOpen").into_iter().filter(|notice| notice["textDocument"]["uri"] != uri).collect();
    assert_eq!(snapshots.len(), 2);
    assert!(snapshots.iter().all(|notice| notice["textDocument"]["text"] == "🙂b"));
    assert!(s.docs.lock().contains_key(&uri));
}

#[tokio::test(flavor = "multi_thread")]
async fn navigation_rename_format_and_decorations() {
    let h = harness(&[("mock", incremental_caps())]);
    let (doc, path) = h.open("a.mk", "fn foo() {}\nfoo();\n");
    h.wait_status("mock", ServerStatus::Ready).await;
    let s = h.launcher.state("mock");
    let uri = uri_of(&path);
    let r = |l0: u32, c0: u32, l1: u32, c1: u32| json!({"start":{"line":l0,"character":c0},"end":{"line":l1,"character":c1}});

    s.respond(
        "textDocument/definition",
        json!([{ "targetUri": uri, "targetRange": r(0,0,0,11), "targetSelectionRange": r(0,3,0,6) }]),
    );
    let defs = h.mgr.goto(doc, Pos::new(1, 1), GotoKind::Definition).await.unwrap();
    assert_eq!(defs, vec![ide_core::Location::file(path.clone(), rng(0, 3, 0, 6))]);
    let err = h.mgr.goto(doc, Pos::new(1, 1), GotoKind::TypeDefinition).await.unwrap_err();
    assert_eq!(err.kind, ide_core::error::ErrorKind::Unavailable);

    s.respond("textDocument/references", json!([{ "uri": uri, "range": r(0,3,0,6) }, { "uri": uri, "range": r(1,0,1,3) }, { "uri": uri, "range": r(1,0,1,3) }]));
    let refs = h
        .mgr
        .references_streaming(doc, Pos::new(1, 1), true, true, true, Default::default(), None)
        .await
        .unwrap()
        .locations;
    assert_eq!(refs.len(), 2);
    assert_eq!(s.requested("textDocument/references")[0]["context"]["includeDeclaration"], true);

    s.respond("textDocument/prepareRename", json!({ "range": r(1,0,1,3), "placeholder": "foo" }));
    assert_eq!(h.mgr.prepare_rename(doc, Pos::new(1, 1)).await.unwrap(), Some(rng(1, 0, 1, 3)));
    s.respond("textDocument/rename", json!({ "changes": { uri.clone(): [{ "range": r(0,3,0,6), "newText": "bar" }, { "range": r(1,0,1,3), "newText": "bar" }] } }));
    let edit = h.mgr.rename(doc, Pos::new(1, 1), "bar".into(), Default::default()).await.unwrap().edit;
    assert!(matches!(&edit.files[0], FileEdit::Edit { edits, .. } if edits.len() == 2));
    assert_eq!(s.requested("textDocument/rename")[0]["newName"], "bar");

    assert!(h.mgr.can_format(doc).await.unwrap());
    s.respond("textDocument/formatting", json!([{ "range": r(0,10,0,11), "newText": "\n}" }]));
    let edits = h
        .mgr
        .format(
            doc,
            None,
            FormatOptions {
                tab_size: 2,
                insert_spaces: true,
                on_save: false,
                tool: None,
                lsp_only: false,
                indent_chosen: false,
            },
        )
        .await
        .unwrap();
    assert_eq!(edits[0].range, rng(0, 10, 0, 11));
    assert_eq!(s.requested("textDocument/formatting")[0]["options"], json!({ "tabSize": 2, "insertSpaces": true }));
    assert!(
        h.mgr
            .format(
                doc,
                Some(rng(0, 0, 1, 0)),
                FormatOptions {
                    tab_size: 2,
                    insert_spaces: true,
                    on_save: false,
                    tool: None,
                    lsp_only: false,
                    indent_chosen: false
                }
            )
            .await
            .is_err()
    );

    s.respond("textDocument/semanticTokens/full", json!({ "data": [0, 3, 3, 0, 1, 1, 0, 3, 0, 0] }));
    let tokens = h.mgr.semantic_tokens(doc).await.unwrap().unwrap();
    assert_eq!(tokens.data, vec![0, 3, 3, 0, 1, 1, 0, 3, 0, 0]);
    assert_eq!(tokens.token_types, vec!["function", "variable"]);

    s.respond("textDocument/codeLens", json!([{ "range": r(0,0,0,2), "data": 1 }, { "range": r(1,0,1,2), "command": { "title": "Run", "command": "mock.run" } }]));
    s.respond(
        "codeLens/resolve",
        json!({ "range": r(0,0,0,2), "command": { "title": "1 reference", "command": "mock.refs" } }),
    );
    let lenses = h.mgr.code_lens(doc, true).await.unwrap();
    assert_eq!(lenses.len(), 2);
    assert_eq!(lenses[0].command.as_ref().unwrap().title, "1 reference");
    assert_eq!(s.requested("codeLens/resolve").len(), 1);

    s.respond(
        "textDocument/inlayHint",
        json!([{ "position": {"line":1,"character":5}, "label": [{"value": "x:"}], "kind": 2, "paddingRight": true }]),
    );
    let hints = h.mgr.inlay_hints(doc, rng(0, 0, 2, 0)).await.unwrap();
    assert_eq!(hints[0].label, "x:");
    assert_eq!(hints[0].kind, InlayKind::Parameter);

    // Nothing to prepare at the position: NotFound, so the UI can retry at the enclosing declaration.
    s.respond("textDocument/prepareCallHierarchy", json!(null));
    let err =
        h.mgr.call_hierarchy(doc, Pos::new(0, 1), HierarchyDirection::Incoming, Default::default()).await.unwrap_err();
    assert_eq!(err.kind, ide_core::error::ErrorKind::NotFound);

    let item = json!({ "name": "foo", "kind": 12, "uri": uri, "range": r(0,0,0,11), "selectionRange": r(0,3,0,6), "data": "id" });
    s.respond("textDocument/prepareCallHierarchy", json!([item]));
    s.respond("callHierarchy/incomingCalls", json!([{ "from": { "name": "main", "kind": 12, "uri": uri, "range": r(1,0,1,6), "selectionRange": r(1,0,1,3) }, "fromRanges": [r(1,0,1,3)] }]));
    let hierarchy =
        h.mgr.call_hierarchy(doc, Pos::new(0, 4), HierarchyDirection::Incoming, Default::default()).await.unwrap();
    let root = hierarchy.root.expect("the prepared item");
    assert_eq!((root.name.as_str(), root.selection_range), ("foo", rng(0, 3, 0, 6)));
    assert_eq!(root.path.to_path_buf(), path);
    let calls = hierarchy.items;
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].name, "main");
    assert_eq!(calls[0].from_ranges, vec![rng(1, 0, 1, 3)]);
    assert_eq!(s.requested("callHierarchy/incomingCalls")[0]["item"]["data"], "id");

    // Outgoing calls of each prepared item are in that item's file.
    let other = path.with_file_name("b.mk");
    let second =
        json!({ "name": "foo", "kind": 12, "uri": uri_of(&other), "range": r(4,0,4,11), "selectionRange": r(4,3,4,6) });
    s.respond("textDocument/prepareCallHierarchy", json!([item, second]));
    s.respond("callHierarchy/outgoingCalls", json!([{ "to": { "name": "bar", "kind": 12, "uri": uri, "range": r(2,0,2,6), "selectionRange": r(2,0,2,3) }, "fromRanges": [r(0,8,0,11)] }]));
    let callees = h
        .mgr
        .call_hierarchy(doc, Pos::new(0, 4), HierarchyDirection::Outgoing, Default::default())
        .await
        .unwrap()
        .items;
    let from: Vec<_> = callees.iter().map(|c| c.from_path.clone().map(|p| p.into_path_buf())).collect();
    assert_eq!(from, [Some(path.clone()), Some(other)]);

    // No documentSymbolProvider → None so callers fall back to tree-sitter.
    assert_eq!(h.mgr.document_symbols(doc).await.unwrap(), None);
}

/// The edits of `edit` in `path`, by range.
fn edits_in(edit: &WorkspaceEdit, path: &Path) -> Vec<(Range, String)> {
    edit.files
        .iter()
        .filter_map(|f| match f {
            FileEdit::Edit { path: p, edits, .. } if p.to_path_buf() == path => {
                Some(edits.iter().map(|e| (e.range, e.new_text.clone())))
            }
            _ => None,
        })
        .flatten()
        .collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn rename_merges_the_servers_that_can_rename_there() {
    // `ts` can't rename inside a template string (its `prepareRename` is null), `ng` can.
    let h = harness(&[("ts", incremental_caps()), ("ng", incremental_caps())]);
    let (doc, path) = h.open("a.mk", "template: `{{ title }}`\ntitle = 1\n");
    h.wait_status("ts", ServerStatus::Ready).await;
    h.wait_status("ng", ServerStatus::Ready).await;
    let html = h.root.join("a.html");
    let (uri, html_uri) = (uri_of(&path), uri_of(&html));
    let r = |l: u32, c0: u32, c1: u32| json!({"start":{"line":l,"character":c0},"end":{"line":l,"character":c1}});
    let ng = h.launcher.state("ng");
    ng.respond("textDocument/prepareRename", json!({ "range": r(0, 14, 19), "placeholder": "title" }));
    ng.respond(
        "textDocument/rename",
        json!({ "changes": {
            uri.clone(): [{ "range": r(0, 14, 19), "newText": "heading" }, { "range": r(1, 0, 5), "newText": "heading" }],
            html_uri: [{ "range": r(0, 3, 8), "newText": "heading" }],
        } }),
    );

    assert_eq!(h.mgr.prepare_rename(doc, Pos::new(0, 15)).await.unwrap(), Some(rng(0, 14, 0, 19)));
    let edit = h.mgr.rename(doc, Pos::new(0, 15), "heading".into(), Default::default()).await.unwrap().edit;
    assert_eq!(edits_in(&edit, &path).len(), 2);
    assert!(h.launcher.state("ts").requested("textDocument/rename").is_empty());

    // Both can rename the declaration: `ng` adds what `ts` doesn't see, and
    // `ts`'s own edits win where both change the same text.
    let ts = h.launcher.state("ts");
    ts.respond("textDocument/prepareRename", json!({ "range": r(1, 0, 5), "placeholder": "title" }));
    ts.respond(
        "textDocument/rename",
        json!({ "changes": { uri: [{ "range": r(1, 0, 5), "newText": "heading: x" }] } }),
    );
    let edit = h.mgr.rename(doc, Pos::new(1, 2), "heading".into(), Default::default()).await.unwrap().edit;
    assert_eq!(edits_in(&edit, &path), [(rng(0, 14, 0, 19), "heading".into()), (rng(1, 0, 1, 5), "heading: x".into())]);
    assert_eq!(edits_in(&edit, &html), [(rng(0, 3, 0, 8), "heading".into())]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_rename_the_server_withdraws_while_analysing_is_asked_again_then_explained() {
    let h = harness(&[("dart", incremental_caps())]);
    let (doc, path) = h.open("a.mk", "count = 1\n");
    h.wait_status("dart", ServerStatus::Ready).await;
    let dart = h.launcher.state("dart");
    let r = json!({"start":{"line":0,"character":0},"end":{"line":0,"character":5}});
    dart.respond("textDocument/rename", json!({ "changes": { uri_of(&path): [{ "range": r, "newText": "total" }] } }));
    // Withdrawn while the server analyses an edit, then answered.
    dart.errors.lock().insert("textDocument/rename".into(), (-32801, "Document was modified".into()));
    let renaming = {
        let mgr = h.mgr.clone();
        tokio::spawn(async move { mgr.rename(doc, Pos::new(0, 1), "total".into(), Default::default()).await })
    };
    tokio::time::sleep(std::time::Duration::from_millis(400)).await;
    dart.errors.lock().clear();
    let edit = renaming.await.unwrap().unwrap().edit;
    assert_eq!(edits_in(&edit, &path), [(rng(0, 0, 0, 5), "total".into())]);
    assert!(dart.requested("textDocument/rename").len() >= 2);

    // Withdrawn every time: an error that says so, not a silent cancellation.
    dart.errors.lock().insert("textDocument/rename".into(), (-32801, "Document was modified".into()));
    let err = h.mgr.rename(doc, Pos::new(0, 1), "total".into(), Default::default()).await.unwrap_err();
    assert_ne!(err.kind, ide_core::error::ErrorKind::Cancelled);
    assert!(err.message.contains("try again"), "{}", err.message);
}

#[tokio::test(flavor = "multi_thread")]
async fn angular_server_is_asked_about_typescript_only_in_component_templates() {
    let servers = [("vtsls", incremental_caps()), ("angular-language-server", incremental_caps())];
    let h = harness_for("typescript", "ts", &servers, &[]);
    let (doc, _) = h.open("a.ts", "@Component({ template: '<p>{{ title }}</p>' })\nclass A { title = 1; }\n");
    h.wait_status("vtsls", ServerStatus::Ready).await;
    h.wait_status("angular-language-server", ServerStatus::Ready).await;
    let ng = h.launcher.state("angular-language-server");
    let asked = |method: &str| ng.requested(method).len();
    let mgr = &h.mgr;
    let ask = |pos: Pos| async move {
        mgr.completion(doc, pos, None, Default::default()).await.unwrap();
        mgr.hover(doc, pos, Default::default()).await.unwrap();
        mgr.goto(doc, pos, GotoKind::Definition).await.unwrap();
    };

    // In the class: vtsls alone, though it has no answer.
    ask(Pos::new(1, 12)).await;
    assert_eq!(
        (asked("textDocument/completion"), asked("textDocument/hover"), asked("textDocument/definition")),
        (0, 0, 0)
    );
    // In the template: the Angular server too.
    ask(Pos::new(0, 31)).await;
    assert_eq!(
        (asked("textDocument/completion"), asked("textDocument/hover"), asked("textDocument/definition")),
        (1, 1, 1)
    );

    // Inlay hints only where Angular is imported.
    let lines = rng(0, 0, 2, 0);
    h.mgr.inlay_hints(doc, lines).await.unwrap();
    assert_eq!(asked("textDocument/inlayHint"), 0);
    let (doc, _) = h.open("b.ts", "import { Component } from '@angular/core';\n");
    h.mgr.inlay_hints(doc, lines).await.unwrap();
    assert_eq!(asked("textDocument/inlayHint"), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn angular_references_leave_out_the_declaration_unless_asked() {
    let servers = [("vtsls", incremental_caps()), ("angular-language-server", incremental_caps())];
    let h = harness_for("typescript", "ts", &servers, &[]);
    let (doc, path) = h.open("a.ts", "class A { title = 1; }\n");
    h.wait_status("vtsls", ServerStatus::Ready).await;
    h.wait_status("angular-language-server", ServerStatus::Ready).await;
    let html = h.root.join("a.html");
    let declaration =
        json!({ "uri": uri_of(&path), "range": {"start":{"line":0,"character":10},"end":{"line":0,"character":15}} });
    let usage =
        json!({ "uri": uri_of(&html), "range": {"start":{"line":0,"character":3},"end":{"line":0,"character":8}} });
    // Like ngserver, it lists the declaration whatever `includeDeclaration` says;
    // vtsls knows where it is.
    let ng = h.launcher.state("angular-language-server");
    ng.respond("textDocument/references", json!([declaration, usage]));
    let vtsls = h.launcher.state("vtsls");
    vtsls.respond("textDocument/definition", json!([declaration]));

    let mgr = &h.mgr;
    let found = |include_declaration: bool| async move {
        let refs = mgr
            .references_streaming(doc, Pos::new(0, 11), include_declaration, false, true, Default::default(), None)
            .await;
        let mut v: Vec<(PathBuf, Range)> =
            refs.unwrap().locations.iter().map(|l| (l.path.to_path_buf(), l.range)).collect();
        v.sort();
        v
    };
    assert_eq!(found(false).await, [(html.clone(), rng(0, 3, 0, 8))]);
    assert_eq!(found(true).await, [(html, rng(0, 3, 0, 8)), (path, rng(0, 10, 0, 15))]);
    assert_eq!(vtsls.requested("textDocument/definition").len(), 1);
}

const COMPONENT: &str = "@Component({ templateUrl: './a.html' })\nclass A { title = 1; }\n";
/// `title` in [`COMPONENT`]'s class.
const TITLE: Pos = Pos { line: 1, col: 11 };

/// A component with `template` open in vtsls, which renames `title` in the class to `heading`,
/// and in an Angular server that can't rename: the harness, the document, its path and the template's.
async fn angular_component(template: &str) -> (Harness, DocId, PathBuf, PathBuf) {
    let servers = [("vtsls", incremental_caps()), ("angular-language-server", incremental_caps())];
    let h = harness_for("typescript", "ts", &servers, &[]);
    let html = h.root.join("a.html");
    std::fs::write(&html, template).unwrap();
    let (doc, path) = h.open("a.ts", COMPONENT);
    h.wait_status("vtsls", ServerStatus::Ready).await;
    h.wait_status("angular-language-server", ServerStatus::Ready).await;
    let title = lsp_rng(1, 10, 15);
    let vtsls = h.launcher.state("vtsls");
    vtsls.respond("textDocument/prepareRename", json!({ "range": title, "placeholder": "title" }));
    vtsls.respond(
        "textDocument/rename",
        json!({ "changes": { uri_of(&path): [{ "range": title, "newText": "heading" }] } }),
    );
    (h, doc, path, html)
}

fn lsp_rng(line: u32, from: u32, to: u32) -> Value {
    json!({ "start": { "line": line, "character": from }, "end": { "line": line, "character": to } })
}

#[tokio::test(flavor = "multi_thread")]
async fn a_rename_the_angular_server_refuses_changes_the_template_usages_it_finds() {
    let (h, doc, path, html) =
        angular_component("<p title=\"title\">{{ title }}</p><app-b [label]=\"title\" />\n").await;
    let spec = h.root.join("a.spec.ts");
    std::fs::write(&spec, "new A().title;\n").unwrap();
    let at = |path: &Path, from: u32, to: u32| json!({ "uri": uri_of(path), "range": lsp_rng(0, from, to) });
    h.launcher.state("angular-language-server").respond(
        "textDocument/references",
        // The last two are not the name in a template: an aliased binding and TypeScript, which is vtsls's.
        json!([at(&html, 20, 25), at(&html, 48, 53), at(&html, 40, 45), at(&spec, 8, 13)]),
    );
    // It refuses in `prepareRename`, or only in `rename`.
    for prepared in [Value::Null, json!({ "range": lsp_rng(1, 10, 15), "placeholder": "title" })] {
        h.launcher.state("angular-language-server").respond("textDocument/prepareRename", prepared);
        let renamed = h.mgr.rename(doc, TITLE, "heading".into(), Default::default()).await.unwrap();
        assert_eq!(edits_in(&renamed.edit, &path), [(rng(1, 10, 1, 15), "heading".into())]);
        assert_eq!(
            edits_in(&renamed.edit, &html),
            [(rng(0, 20, 0, 25), "heading".into()), (rng(0, 48, 0, 53), "heading".into())]
        );
        assert_eq!(edits_in(&renamed.edit, &spec), []);
        assert_eq!(renamed.incomplete, None);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_rename_is_incomplete_while_the_components_template_still_names_the_symbol() {
    // Without `strictTemplates` the server doesn't look inside blocks.
    let (h, doc, _, html) = angular_component("{{ title }}\n@if (ok) { {{ title }} }\n").await;
    let usage = json!({ "uri": uri_of(&html), "range": lsp_rng(0, 3, 8) });
    h.launcher.state("angular-language-server").respond("textDocument/references", json!([usage]));
    let renamed = h.mgr.rename(doc, TITLE, "heading".into(), Default::default()).await.unwrap();
    assert_eq!(edits_in(&renamed.edit, &html), [(rng(0, 3, 0, 8), "heading".into())]);
    assert_eq!(renamed.incomplete, Some(ReferencesIncomplete::ServerFailed));
}

#[tokio::test(flavor = "multi_thread")]
async fn template_edits_are_for_the_text_the_editor_has_open() {
    let (h, doc, _, html) = angular_component("on disk\n").await;
    let (template, _) = h.open("a.html", "{{ title }}\n");
    h.mgr.did_change(template, 4, &[change(rng(0, 0, 0, 0), " ")], &|| " {{ title }}\n".to_owned());
    let usage = json!({ "uri": uri_of(&html), "range": lsp_rng(0, 4, 9) });
    h.launcher.state("angular-language-server").respond("textDocument/references", json!([usage]));
    let renamed = h.mgr.rename(doc, TITLE, "heading".into(), Default::default()).await.unwrap();
    let version = renamed.edit.files.iter().find_map(|f| match f {
        FileEdit::Edit { path, version, .. } if **path == *html => Some(*version),
        _ => None,
    });
    assert_eq!(version, Some(Some(4)));
    assert_eq!(renamed.incomplete, None);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_file_that_changes_during_a_rename_beside_angular_voids_it() {
    // While the references are looked for, while the Angular server renames, and in a template
    // that is only checked for what is left.
    for (held, found, undone) in [
        ("textDocument/references", true, false),
        ("textDocument/rename", true, false),
        ("textDocument/rename", true, true),
        ("textDocument/references", false, false),
    ] {
        let (h, doc, _, html) = angular_component("on disk\n").await;
        let (template, _) = h.open("a.html", "{{ a.title }}\n");
        let gate = Arc::new(Gate::default());
        let (hold, uri) = (gate.clone(), uri_of(&html));
        *h.launcher.state("angular-language-server").responder.lock() = Some(Arc::new(move |_, method, _| {
            if method == held {
                hold.hold();
            }
            match method {
                "textDocument/prepareRename" if held == "textDocument/rename" => Some(lsp_rng(1, 10, 15)),
                "textDocument/rename" => {
                    let edit = json!([{ "range": lsp_rng(0, 5, 10), "newText": "heading" }]);
                    Some(json!({ "changes": { uri.clone(): edit } }))
                }
                "textDocument/references" if found => Some(json!([{ "uri": uri, "range": lsp_rng(0, 5, 10) }])),
                _ => None,
            }
        }));
        let edited = async {
            eventually(|| gate.entered()).await;
            h.mgr.did_change(template, 2, &[change(rng(0, 3, 0, 4), "b")], &|| unreachable!());
            if undone {
                h.mgr.did_change(template, 3, &[change(rng(0, 3, 0, 4), "a")], &|| unreachable!());
            }
            gate.open();
        };
        let rename = h.mgr.rename(doc, TITLE, "heading".into(), Default::default());
        let (renamed, ()) = tokio::join!(rename, edited);
        assert_eq!(renamed.unwrap_err().kind, ide_core::error::ErrorKind::OutOfSync, "{held} {found} {undone}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_rename_vtsls_fails_leaves_the_templates_alone_too() {
    let (h, doc, _, html) = angular_component("{{ title }}\n").await;
    h.launcher.state("vtsls").errors.lock().insert("textDocument/rename".into(), (-32603, "failed".into()));
    let ng = h.launcher.state("angular-language-server");
    ng.respond("textDocument/prepareRename", lsp_rng(1, 10, 15));
    let edit = json!([{ "range": lsp_rng(0, 3, 8), "newText": "heading" }]);
    ng.respond("textDocument/rename", json!({ "changes": { uri_of(&html): edit } }));
    assert!(h.mgr.rename(doc, TITLE, "heading".into(), Default::default()).await.is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn without_angular_a_server_that_cannot_prepare_a_rename_is_not_asked_for_it() {
    let h = harness_for("typescript", "ts", &[("vtsls", incremental_caps()), ("other", incremental_caps())], &[]);
    let (doc, path) = h.open("a.ts", COMPONENT);
    h.wait_status("vtsls", ServerStatus::Ready).await;
    h.wait_status("other", ServerStatus::Ready).await;
    let (vtsls, other) = (h.launcher.state("vtsls"), h.launcher.state("other"));
    vtsls.errors.lock().insert("textDocument/prepareRename".into(), (-32603, "failed".into()));
    other.respond("textDocument/prepareRename", lsp_rng(1, 10, 15));
    let edit = json!([{ "range": lsp_rng(1, 10, 15), "newText": "heading" }]);
    other.respond("textDocument/rename", json!({ "changes": { uri_of(&path): edit } }));
    let renamed = h.mgr.rename(doc, TITLE, "heading".into(), Default::default()).await.unwrap();
    assert_eq!(edits_in(&renamed.edit, &path).len(), 1);
    assert!(vtsls.requested("textDocument/rename").is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_parameter_property_is_renamed_in_templates() {
    let (h, _, _, html) = angular_component("{{ api }}\n").await;
    let source = "@Component({ templateUrl: './a.html' })\nclass B { constructor(public api: Api) { api.go(); } }\n";
    let (doc, path) = h.open("b.mts", source);
    let vtsls = h.launcher.state("vtsls");
    vtsls.respond("textDocument/hover", json!({ "contents": "(parameter) api: Api" }));
    let edits = [lsp_rng(1, 29, 32), lsp_rng(1, 41, 44)].map(|range| json!({ "range": range, "newText": "http" }));
    vtsls.respond("textDocument/rename", json!({ "changes": { uri_of(&path): edits } }));
    let usage = json!({ "uri": uri_of(&html), "range": lsp_rng(0, 3, 6) });
    h.launcher.state("angular-language-server").respond("textDocument/references", json!([usage]));
    let renamed = h.mgr.rename(doc, Pos::new(1, 42), "http".into(), Default::default()).await.unwrap();
    assert_eq!(edits_in(&renamed.edit, &html), [(rng(0, 3, 0, 6), "http".into())]);
    // The template is found from a `.mts` component too.
    h.launcher.state("angular-language-server").respond("textDocument/references", json!([]));
    let renamed = h.mgr.rename(doc, Pos::new(1, 42), "http".into(), Default::default()).await.unwrap();
    assert_eq!(renamed.incomplete, Some(ReferencesIncomplete::ServerFailed));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_local_rename_says_nothing_of_the_templates() {
    let (h, doc, path, _) = angular_component("{{ title }}\n").await;
    h.launcher.state("vtsls").respond("textDocument/hover", json!({ "contents": "(parameter) title: number" }));
    let ng = h.launcher.state("angular-language-server");
    for failed in [false, true] {
        if failed {
            ng.errors.lock().insert("textDocument/prepareRename".into(), (-32603, "failed".into()));
        }
        let renamed = h.mgr.rename(doc, TITLE, "heading".into(), Default::default()).await.unwrap();
        assert_eq!(edits_in(&renamed.edit, &path).len(), 1);
        assert_eq!(renamed.incomplete, None);
        assert!(ng.requested("textDocument/references").is_empty());
    }
}

/// The Angular server renames the template: what is applied when the TypeScript server doesn't.
#[tokio::test(flavor = "multi_thread")]
async fn the_angular_servers_edit_beside_a_typescript_server_without_one() {
    for (case, applied) in [("empty", true), ("typescript-language-server", true), ("exits", false)] {
        let name = if case == "typescript-language-server" { case } else { "vtsls" };
        let servers = [(name, incremental_caps()), ("angular-language-server", incremental_caps())];
        let h = harness_for("typescript", "ts", &servers, &[]);
        let html = h.root.join("a.html");
        std::fs::write(&html, "{{ title }}\n").unwrap();
        let (doc, _) = h.open("a.ts", COMPONENT);
        h.wait_status(name, ServerStatus::Ready).await;
        h.wait_status("angular-language-server", ServerStatus::Ready).await;
        let (ts, ng) = (h.launcher.state(name), h.launcher.state("angular-language-server"));
        ng.respond("textDocument/prepareRename", lsp_rng(1, 10, 15));
        let edit = json!([{ "range": lsp_rng(0, 3, 8), "newText": "heading" }]);
        ng.respond("textDocument/rename", json!({ "changes": { uri_of(&html): edit } }));
        ts.respond("textDocument/prepareRename", lsp_rng(1, 10, 15));
        match case {
            "exits" => {
                *ts.responder.lock() = Some(Arc::new(|s, method, _| {
                    if method == "textDocument/rename" {
                        s.peer().kill();
                    }
                    None
                }));
            }
            "typescript-language-server" => {
                ts.errors.lock().insert("textDocument/prepareRename".into(), (-32603, "failed".into()));
            }
            _ => {}
        }
        let renamed = h.mgr.rename(doc, TITLE, "heading".into(), Default::default()).await;
        let edits = renamed.map(|r| edits_in(&r.edit, &html).len()).unwrap_or_default();
        assert_eq!(edits, usize::from(applied), "{case}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_tag_rename_is_the_html_servers_whatever_the_angular_server_does() {
    let servers =
        [("vscode-html-language-server", incremental_caps()), ("angular-language-server", incremental_caps())];
    for failed in [false, true] {
        let h = harness_for("html", "html", &servers, &[]);
        let (doc, path) = h.open("a.html", "<p>{{ p }}</p>\n");
        h.wait_status("vscode-html-language-server", ServerStatus::Ready).await;
        h.wait_status("angular-language-server", ServerStatus::Ready).await;
        let (html, ng) = (h.launcher.state("vscode-html-language-server"), h.launcher.state("angular-language-server"));
        html.respond("textDocument/prepareRename", lsp_rng(0, 1, 2));
        ng.respond("textDocument/prepareRename", lsp_rng(0, 1, 2));
        let edits = [lsp_rng(0, 1, 2), lsp_rng(0, 12, 13)].map(|range| json!({ "range": range, "newText": "b" }));
        html.respond("textDocument/rename", json!({ "changes": { uri_of(&path): edits } }));
        if failed {
            ng.errors.lock().insert("textDocument/rename".into(), (-32603, "failed".into()));
        }
        let renamed = h.mgr.rename(doc, Pos::new(0, 1), "b".into(), Default::default()).await.unwrap();
        assert_eq!(edits_in(&renamed.edit, &path).len(), 2);
        assert_eq!(renamed.incomplete, None);
        assert!(ng.requested("textDocument/references").is_empty());
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_rename_the_angular_server_fails_is_incomplete() {
    let (h, doc, path, _) = angular_component("{{ title }}\n").await;
    let ng = h.launcher.state("angular-language-server");
    for method in ["textDocument/prepareRename", "textDocument/rename"] {
        ng.respond("textDocument/prepareRename", json!({ "range": lsp_rng(1, 10, 15), "placeholder": "title" }));
        ng.errors.lock().clear();
        ng.errors.lock().insert(method.into(), (-32603, "failed".into()));
        let renamed = h.mgr.rename(doc, TITLE, "heading".into(), Default::default()).await.unwrap();
        assert_eq!(edits_in(&renamed.edit, &path).len(), 1, "{method}");
        assert_eq!(renamed.incomplete, Some(ReferencesIncomplete::ServerFailed), "{method}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn css_references_leave_out_the_selector_where_css_modules_kit_defines_it() {
    let servers = [("vscode-css-language-server", incremental_caps()), ("vtsls", incremental_caps())];
    let h = harness_for("css", "css", &servers, &[]);
    let (doc, path) = h.open("a.module.css", ".button { color: red; }\n");
    h.wait_status("vscode-css-language-server", ServerStatus::Ready).await;
    h.wait_status("vtsls", ServerStatus::Ready).await;
    let tsx = h.root.join("a.tsx");
    let at = |uri: &str, line: u32, from: u32, to: u32| json!({ "uri": uri, "range": {"start":{"line":line,"character":from},"end":{"line":line,"character":to}} });
    let (css, tsx_uri) = (uri_of(&path), uri_of(&tsx));
    // The CSS server lists the rule itself (`.button`) whatever `includeDeclaration` says;
    // CSS Modules Kit (vtsls) defines the class at `button` and lists the TSX use.
    h.launcher.state("vscode-css-language-server").respond("textDocument/references", json!([at(&css, 0, 0, 7)]));
    let vtsls = h.launcher.state("vtsls");
    vtsls.respond("textDocument/references", json!([at(&tsx_uri, 4, 30, 36)]));
    vtsls.respond("textDocument/definition", json!([at(&css, 0, 1, 7)]));
    let mgr = &h.mgr;
    let found = |include_declaration: bool| async move {
        let refs =
            mgr.references_streaming(doc, Pos::new(0, 3), include_declaration, false, true, Default::default(), None);
        let mut v: Vec<(PathBuf, Range)> =
            refs.await.unwrap().locations.iter().map(|l| (l.path.to_path_buf(), l.range)).collect();
        v.sort();
        v
    };
    assert_eq!(found(false).await, [(tsx.clone(), rng(4, 30, 4, 36))]);
    // Asked for the declaration, vtsls lists it once, as the class name.
    vtsls.respond("textDocument/references", json!([at(&css, 0, 1, 7), at(&tsx_uri, 4, 30, 36)]));
    assert_eq!(found(true).await, [(path.clone(), rng(0, 1, 0, 7)), (tsx, rng(4, 30, 4, 36))]);

    // Rename: CSS Modules Kit's edit, not the CSS server's, which would replace `.button`.
    let css_server = h.launcher.state("vscode-css-language-server");
    let range = |from: u32, to: u32| json!({"start":{"line":0,"character":from},"end":{"line":0,"character":to}});
    css_server.respond("textDocument/prepareRename", range(0, 7));
    css_server.respond(
        "textDocument/rename",
        json!({ "changes": { css.clone(): [{ "range": range(0, 7), "newText": "primary" }] } }),
    );
    vtsls.respond("textDocument/prepareRename", range(1, 7));
    vtsls.respond(
        "textDocument/rename",
        json!({ "changes": { css.clone(): [{ "range": range(1, 7), "newText": "primary" }] } }),
    );
    let edit = h.mgr.rename(doc, Pos::new(0, 3), "primary".into(), Default::default()).await.unwrap().edit;
    assert!(
        matches!(&edit.files[..], [FileEdit::Edit { edits, .. }] if edits.len() == 1 && edits[0].range == rng(0, 1, 0, 7)),
        "{edit:?}"
    );
    assert!(css_server.requested("textDocument/rename").is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn utf8_server_positions_are_converted() {
    let h = harness(&[(
        "u8",
        json!({ "positionEncoding": "utf-8", "textDocumentSync": 2, "hoverProvider": true, "definitionProvider": true }),
    )]);
    let (doc, path) = h.open("a.mk", "é😀x = é😀x\n");
    h.wait_status("u8", ServerStatus::Ready).await;
    let s = h.launcher.state("u8");
    let uri = uri_of(&path);
    s.respond(
        "textDocument/definition",
        json!([{ "uri": uri, "range": {"start":{"line":0,"character":0},"end":{"line":0,"character":7}} }]),
    );
    // UTF-16 col 3 ("x" after "é😀") is byte 6.
    let defs = h.mgr.goto(doc, Pos::new(0, 3), GotoKind::Definition).await.unwrap();
    assert_eq!(s.requested("textDocument/definition")[0]["position"], json!({ "line": 0, "character": 6 }));
    assert_eq!(defs[0].range, rng(0, 0, 0, 4));
    // didChange ranges are converted too.
    h.mgr.did_change(doc, 2, &[change(rng(0, 4, 0, 4), "y")], &|| unreachable!());
    eventually(|| !s.notified("textDocument/didChange").is_empty()).await;
    assert_eq!(s.notified("textDocument/didChange")[0]["contentChanges"][0]["range"]["start"]["character"], 7);
}

#[tokio::test(flavor = "multi_thread")]
async fn cancellation_is_propagated() {
    let h = harness(&[("mock", incremental_caps())]);
    let (doc, _) = h.open("a.mk", "x");
    h.wait_status("mock", ServerStatus::Ready).await;
    let token = ide_core::CancellationToken::new();
    token.cancel();
    let err = h.mgr.hover(doc, Pos::new(0, 0), token).await.unwrap_err();
    assert_eq!(err.kind, ide_core::error::ErrorKind::Cancelled);
}

#[tokio::test(flavor = "multi_thread")]
async fn code_action_query_reports_advertised_kinds_and_cancels() {
    let mut caps = incremental_caps();
    caps["codeActionProvider"] = json!({ "codeActionKinds": ["quickfix", "refactor.extract", "refactor.inline"] });
    let h = harness(&[("mock", caps)]);
    let (doc, _) = h.open("a.mk", "let x = 1;\n");
    h.wait_status("mock", ServerStatus::Ready).await;
    let s = h.launcher.state("mock");
    s.respond(
        "textDocument/codeAction",
        json!([{ "title": "Extract into variable", "kind": "refactor.extract.variable" }]),
    );

    let q = h
        .mgr
        .code_action_query(doc, rng(0, 8, 0, 9), vec!["refactor".into()], ide_core::CancellationToken::new())
        .await
        .unwrap();
    assert_eq!(q.actions.len(), 1);
    assert_eq!(q.actions[0].kind.as_deref(), Some("refactor.extract.variable"));
    assert_eq!(q.advertised_kinds, Some(vec!["quickfix".into(), "refactor.extract".into(), "refactor.inline".into()]));
    assert_eq!(s.requested("textDocument/codeAction")[0]["context"]["only"], json!(["refactor"]));

    let token = ide_core::CancellationToken::new();
    token.cancel();
    let err = h.mgr.code_action_query(doc, rng(0, 8, 0, 9), vec![], token).await.unwrap_err();
    assert_eq!(err.kind, ide_core::error::ErrorKind::Cancelled);
}

#[tokio::test(flavor = "multi_thread")]
async fn code_action_query_without_listed_kinds() {
    let h = harness(&[("mock", incremental_caps())]);
    let (doc, _) = h.open("a.mk", "x");
    h.wait_status("mock", ServerStatus::Ready).await;
    let q = h.mgr.code_action_query(doc, rng(0, 0, 0, 0), vec![], ide_core::CancellationToken::new()).await.unwrap();
    assert!(q.actions.is_empty());
    assert_eq!(q.advertised_kinds, None, "`codeActionProvider` without `codeActionKinds` may return any kind");
}

#[tokio::test(flavor = "multi_thread")]
async fn features_limit_what_a_server_is_used_for() {
    // A refactoring-only server listed first, announcing everything the main one does.
    let h = harness_configured("mock", "mk", &[("rope", incremental_caps()), ("main", incremental_caps())], |cfg| {
        if cfg.name == "rope" {
            cfg.features = vec!["code-action".into()];
            cfg.code_action_kinds = vec!["refactor".into()];
        }
    });
    let (doc, path) = h.open("a.mk", "let x = 1;\n");
    for name in ["rope", "main"] {
        h.wait_status(name, ServerStatus::Ready).await;
    }
    let (rope, main) = (h.launcher.state("rope"), h.launcher.state("main"));
    for s in [&rope, &main] {
        s.respond("textDocument/hover", json!({ "contents": "x" }));
        s.respond("textDocument/formatting", json!([]));
    }

    h.mgr.hover(doc, Pos::new(0, 4), Default::default()).await.unwrap();
    assert_eq!(main.requested("textDocument/hover").len(), 1);
    h.mgr
        .format(
            doc,
            None,
            FormatOptions {
                tab_size: 2,
                insert_spaces: true,
                on_save: false,
                tool: None,
                lsp_only: false,
                indent_chosen: false,
            },
        )
        .await
        .unwrap();
    assert_eq!(main.requested("textDocument/formatting").len(), 1);
    assert!(rope.requested("textDocument/hover").is_empty() && rope.requested("textDocument/formatting").is_empty());

    rope.respond(
        "textDocument/codeAction",
        json!([
            { "title": "Organize imports", "kind": "source.organizeImports" },
            { "title": "Extract variable", "kind": "refactor.extract.variable" },
            { "title": "Run", "command": "mock.run" }
        ]),
    );
    main.respond("textDocument/codeAction", json!([{ "title": "Fix", "kind": "quickfix" }]));
    let q = h.mgr.code_action_query(doc, rng(0, 8, 0, 9), vec![], ide_core::CancellationToken::new()).await.unwrap();
    let mut titles: Vec<&str> = q.actions.iter().map(|a| a.title.as_str()).collect();
    titles.sort();
    assert_eq!(titles, ["Extract variable", "Fix"], "rope's other kinds and bare commands are dropped");

    let diag =
        json!([{ "range": {"start":{"line":0,"character":4},"end":{"line":0,"character":5}}, "message": "unused" }]);
    rope.peer()
        .notify("textDocument/publishDiagnostics", json!({ "uri": uri_of(&path), "diagnostics": diag }))
        .unwrap();
    main.peer()
        .notify("textDocument/publishDiagnostics", json!({ "uri": uri_of(&path), "diagnostics": diag }))
        .unwrap();
    eventually(|| {
        h.events.lock().iter().any(|e| matches!(e, IdeEvent::Diagnostics { source, .. } if source == "main"))
    })
    .await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(!h.events.lock().iter().any(|e| matches!(e, IdeEvent::Diagnostics { source, .. } if source == "rope")));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stopped_server_starts_again_when_a_file_it_serves_opens() {
    let h = harness(&[("mock", incremental_caps())]);
    let (_, a) = h.open("a.mk", "x");
    h.wait_status("mock", ServerStatus::Ready).await;
    let s = h.launcher.state("mock");
    let id = h.mgr.servers()[0].id;
    tokio::time::timeout(Duration::from_secs(5), h.mgr.stop(id)).await.unwrap().unwrap();
    assert_eq!(s.requested("shutdown").len(), 1);
    assert_eq!(s.notified("exit").len(), 1);
    assert_eq!(h.statuses("mock").last(), Some(&ServerStatus::Stopped));
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(s.launches.load(Ordering::SeqCst), 1, "stays down until needed");

    let (_, b) = h.open("b.mk", "y");
    h.wait_status("mock", ServerStatus::Ready).await;
    assert_eq!(s.launches.load(Ordering::SeqCst), 2);
    let opened: Vec<Value> =
        s.notified("textDocument/didOpen").iter().map(|p| p["textDocument"]["uri"].clone()).collect();
    assert!(opened.contains(&json!(uri_of(&a))) && opened.contains(&json!(uri_of(&b))), "{opened:?}");
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn shutdown_all_stops_gracefully() {
    let h = harness(&[("mock", incremental_caps())]);
    h.open("a.mk", "x");
    h.wait_status("mock", ServerStatus::Ready).await;
    let s = h.launcher.state("mock");
    tokio::time::timeout(Duration::from_secs(5), h.mgr.shutdown_all()).await.unwrap();
    assert_eq!(s.requested("shutdown").len(), 1);
    assert_eq!(s.notified("exit").len(), 1);
    assert_eq!(h.statuses("mock").last(), Some(&ServerStatus::Stopped));
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(s.launches.load(Ordering::SeqCst), 1, "no restart after shutdown");
    // Opening more documents after shutdown does not start servers.
    h.open("b.mk", "y");
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(s.launches.load(Ordering::SeqCst), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn noop_handler_is_usable_for_raw_peers() {
    // Sanity check that the public jsonrpc API composes with the launcher seam.
    let (a, b) = tokio::io::duplex(1024);
    let (ar, aw) = tokio::io::split(a);
    let (br, bw) = tokio::io::split(b);
    let _server = Peer::connect(br, bw, Arc::new(MockHandler(Arc::default(), std::sync::Weak::new(), 0)));
    let client = Peer::connect(ar, aw, Arc::new(NoopHandler));
    let v: Value = client.request("shutdown", (), None).await.unwrap();
    assert_eq!(v, Value::Null);
}

// ------------------------------------------------------------------ virtual documents

#[tokio::test(flavor = "multi_thread")]
async fn csharp_metadata_navigation_and_generated_documents() {
    let mut caps = incremental_caps();
    caps["diagnosticProvider"] = json!({ "interFileDependencies": false, "workspaceDiagnostics": false });
    let h = harness_for("csharp", "cs", &[("other-csharp", incremental_caps()), ("csharp-ls", caps)], &[]);
    let (doc, path) = h.open("Player.cs", "class Player : MonoBehaviour {}\n");
    h.wait_status("other-csharp", ServerStatus::Ready).await;
    h.wait_status("csharp-ls", ServerStatus::Ready).await;
    let s = h.launcher.state("csharp-ls");
    let other = h.launcher.state("other-csharp");
    eventually(|| !s.requested("textDocument/diagnostic").is_empty()).await;
    assert_eq!(s.requested("initialize")[0]["capabilities"]["experimental"]["csharp"]["metadataUris"], true);
    assert!(other.requested("initialize")[0]["capabilities"]["experimental"]["csharp"].is_null());

    let uri = "csharp:/D:/My%20Game/Game.csproj/decompiled/UnityEngine.MonoBehaviour.cs";
    let text = "namespace UnityEngine;\npublic class MonoBehaviour {\n    public void CancelInvoke() {}\n}\n";
    s.respond("csharp/metadata", json!({ "assemblyName": "UnityEngine.CoreModule", "source": text }));
    // Both Location and LocationLink preserve the server's type/member selection.
    for (response, range) in [
        (
            json!({ "uri": uri.replace("%20", " "), "range": {"start":{"line":1,"character":13},"end":{"line":1,"character":26}} }),
            rng(1, 13, 1, 26),
        ),
        (
            json!([{ "targetUri": uri, "targetRange": {"start":{"line":0,"character":0},"end":{"line":3,"character":1}}, "targetSelectionRange": {"start":{"line":2,"character":16},"end":{"line":2,"character":28}} }]),
            rng(2, 16, 2, 28),
        ),
    ] {
        s.respond("textDocument/definition", response);
        let defs = h.mgr.goto(doc, Pos::new(0, 16), GotoKind::Definition).await.unwrap();
        assert_eq!(defs, vec![ide_core::Location { path: uri.into(), range, uri: Some(uri.into()) }]);
        let vd = h.mgr.virtual_document(uri).await.unwrap();
        assert_eq!(vd.text, text);
        assert_eq!(vd.title, "UnityEngine.MonoBehaviour.cs");
        assert_eq!(vd.language_id.as_str(), "csharp");
        assert_eq!(vd.description.as_deref(), Some("UnityEngine.CoreModule"));
        assert!(vd.decompiled);
    }
    assert_eq!(s.requested("csharp/metadata"), vec![json!({"textDocument":{"uri":uri}})]);
    assert!(other.requested("csharp/metadata").is_empty());

    let vdoc = DocId::next();
    h.mgr.did_open_virtual(vdoc, uri, &h.lang, 0, text);
    eventually(|| s.docs.lock().contains_key(uri)).await;
    s.respond("textDocument/hover", json!({"contents":"class MonoBehaviour"}));
    h.mgr.hover(vdoc, Pos::new(1, 13), Default::default()).await.unwrap();
    assert_eq!(s.requested("textDocument/hover").last().unwrap()["textDocument"]["uri"], uri);
    assert!(other.requested("textDocument/hover").is_empty());
    h.mgr.did_close(vdoc);
    eventually(|| !s.docs.lock().contains_key(uri)).await;
    assert!(s.notified("textDocument/didChange").is_empty());

    // Generated sources use the same request but are not decompiled, even under a directory named decompiled.
    let generated = "csharp:/work/decompiled/Game.csproj/generated/Generator/Player.g.cs";
    s.respond("csharp/metadata", json!({"source":"partial class Player {}"}));
    let vd = h.mgr.virtual_document(generated).await.unwrap();
    assert_eq!(vd.title, "Player.g.cs");
    assert_eq!(vd.language_id.as_str(), "csharp");
    assert!(vd.description.is_none());
    assert!(!vd.decompiled);
    // Generated and ordinary source still get diagnostics; decompiled assemblies do not.
    let generated_doc = DocId::next();
    h.mgr.did_open_virtual(generated_doc, generated, &vd.language_id, 0, &vd.text);
    eventually(|| s.requested("textDocument/diagnostic").iter().any(|p| p["textDocument"]["uri"] == generated)).await;
    assert!(s.requested("textDocument/diagnostic").iter().all(|p| p["textDocument"]["uri"] != uri));
    h.mgr.did_close(generated_doc);

    // Ordinary definitions still resolve to a disk path.
    s.respond(
        "textDocument/definition",
        json!({"uri":uri_of(&path),"range":{"start":{"line":0,"character":6},"end":{"line":0,"character":12}}}),
    );
    let defs = h.mgr.goto(doc, Pos::new(0, 6), GotoKind::Definition).await.unwrap();
    assert_eq!(defs[0].path, path);
    assert!(defs[0].uri.is_none());
}

#[tokio::test(flavor = "multi_thread")]
async fn csharp_metadata_failures_can_be_retried() {
    let h = harness_for("csharp", "cs", &[("csharp-ls", incremental_caps())], &[]);
    h.open("App.cs", "class App {}\n");
    h.wait_status("csharp-ls", ServerStatus::Ready).await;
    let s = h.launcher.state("csharp-ls");
    let uri = "csharp:/work/App.csproj/decompiled/System.String.cs";
    for response in [Value::Null, json!({"source":""})] {
        s.respond("csharp/metadata", response);
        let err = h.mgr.virtual_document(uri).await.unwrap_err();
        assert_eq!(err.kind, ide_core::error::ErrorKind::NotFound);
        assert!(err.message.contains("System.String.cs"));
    }
    s.errors.lock().insert("csharp/metadata".into(), (-32603, "decompilation failed".into()));
    assert!(h.mgr.virtual_document(uri).await.unwrap_err().message.contains("decompilation failed"));
    s.errors.lock().remove("csharp/metadata");
    s.respond("csharp/metadata", json!({"source":"public class String {}", "assemblyName":""}));
    let vd = h.mgr.virtual_document(uri).await.unwrap();
    assert!(vd.decompiled);
    assert!(vd.description.is_none());
    assert_eq!(s.requested("csharp/metadata").len(), 4);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_cancelled_type_hierarchy_stops_the_servers_subtypes_search() {
    let mut caps = incremental_caps();
    caps["typeHierarchyProvider"] = json!(true);
    let h = harness(&[("mock", caps)]);
    let (doc, path) = h.open("a.mk", "type Thing\n");
    h.wait_status("mock", ServerStatus::Ready).await;
    let s = h.launcher.state("mock");
    let r = json!({ "start": { "line": 0, "character": 5 }, "end": { "line": 0, "character": 10 } });
    s.respond(
        "textDocument/prepareTypeHierarchy",
        json!([{ "name": "Thing", "kind": 11, "uri": uri_of(&path), "range": r, "selectionRange": r }]),
    );
    let gate = Arc::new(Gate::default());
    let held = gate.clone();
    *s.responder.lock() = Some(Arc::new(move |_, method, _| {
        if method == "typeHierarchy/subtypes" {
            held.hold();
        }
        None
    }));
    let cancel = ide_core::CancellationToken::new();
    let search = tokio::spawn({
        let (mgr, cancel) = (h.mgr.clone(), cancel.clone());
        async move { mgr.type_hierarchy(doc, Pos::new(0, 6), HierarchyDirection::Outgoing, true, cancel).await }
    });
    eventually(|| gate.entered()).await;
    cancel.cancel();
    // Returns while the server still holds the answer, and tells the server to stop.
    let err = search.await.unwrap().unwrap_err();
    assert_eq!(err.kind, ide_core::error::ErrorKind::Cancelled);
    eventually(|| !s.notified("$/cancelRequest").is_empty()).await;
    gate.open();
}

#[tokio::test(flavor = "multi_thread")]
async fn virtual_locations_and_text_document_content() {
    let mut caps = incremental_caps();
    caps["typeHierarchyProvider"] = json!(true);
    caps["workspace"] = json!({ "textDocumentContent": { "schemes": ["mocklib"] } });
    let h = harness(&[("mock", caps)]);
    let (doc, path) = h.open("a.mk", "use Thing;\n");
    h.wait_status("mock", ServerStatus::Ready).await;
    let s = h.launcher.state("mock");
    let r = |l0: u32, c0: u32, l1: u32, c1: u32| json!({"start":{"line":l0,"character":c0},"end":{"line":l1,"character":c1}});
    let lib = "mocklib://deps/lib-1.0/Thing.mk";

    // Non-file targets are kept (as virtual locations) instead of dropped.
    s.respond("textDocument/definition", json!({ "uri": lib, "range": r(2, 4, 2, 9) }));
    let defs = h.mgr.goto(doc, Pos::new(0, 5), GotoKind::Definition).await.unwrap();
    assert_eq!(defs, vec![ide_core::Location { path: lib.into(), range: rng(2, 4, 2, 9), uri: Some(lib.to_owned()) }]);
    s.respond(
        "textDocument/references",
        json!([{ "uri": uri_of(&path), "range": r(0, 4, 0, 9) }, { "uri": lib, "range": r(2, 4, 2, 9) }]),
    );
    let refs = h
        .mgr
        .references_streaming(doc, Pos::new(0, 5), true, true, true, Default::default(), None)
        .await
        .unwrap()
        .locations;
    assert_eq!(refs.iter().map(|l| l.uri.is_some()).collect::<Vec<_>>(), vec![false, true]);
    s.respond(
        "textDocument/prepareTypeHierarchy",
        json!([{ "name": "Thing", "kind": 5, "uri": uri_of(&path), "range": r(0,0,0,1), "selectionRange": r(0,0,0,1) }]),
    );
    s.respond(
        "typeHierarchy/supertypes",
        json!([{ "name": "Base", "kind": 5, "uri": lib, "range": r(1,0,3,1), "selectionRange": r(1,6,1,10) }]),
    );
    let hierarchy = h
        .mgr
        .type_hierarchy(doc, Pos::new(0, 5), HierarchyDirection::Incoming, true, Default::default())
        .await
        .unwrap();
    assert_eq!(hierarchy.root.unwrap().name, "Thing");
    let supers = hierarchy.items;
    assert_eq!(supers[0].uri.as_deref(), Some(lib));
    assert_eq!(supers[0].selection_range, rng(1, 6, 1, 10));
    let candidate =
        json!({ "name": "Thing", "kind": 5, "uri": uri_of(&path), "range": r(0,0,0,1), "selectionRange": r(0,0,0,1) });
    s.respond("textDocument/prepareTypeHierarchy", json!([candidate, candidate]));
    let several = h
        .mgr
        .type_hierarchy(doc, Pos::new(0, 5), HierarchyDirection::Incoming, true, Default::default())
        .await
        .unwrap();
    assert!(several.root.is_none());
    assert!(!several.items.is_empty());

    // Contents come from `workspace/textDocumentContent` and are cached.
    s.respond("workspace/textDocumentContent", json!({ "text": "// lib\npub struct Base;\npub struct Thing;\n" }));
    let vd = h.mgr.virtual_document(lib).await.unwrap();
    assert_eq!(vd.title, "Thing.mk");
    assert_eq!(vd.language_id.as_str(), "mock");
    assert!(!vd.decompiled);
    assert_eq!(h.mgr.virtual_document(lib).await.unwrap(), vd);
    let asked = s.requested("workspace/textDocumentContent");
    assert_eq!(asked.len(), 1);
    assert_eq!(asked[0]["uri"], lib);

    // Opened read-only on the owning server: didOpen with the URI, requests
    // inside it use it, closing sends didClose; never didChange.
    let vdoc = DocId::next();
    h.mgr.did_open_virtual(vdoc, lib, &vd.language_id, 0, &vd.text);
    eventually(|| s.docs.lock().contains_key(lib)).await;
    s.respond("textDocument/hover", json!({ "contents": { "kind": "markdown", "value": "struct Thing" } }));
    let hover = h.mgr.hover(vdoc, Pos::new(2, 12), Default::default()).await.unwrap().unwrap();
    assert_eq!(hover.contents.value, "struct Thing");
    assert_eq!(s.requested("textDocument/hover").last().unwrap()["textDocument"]["uri"], lib);
    h.mgr.did_close(vdoc);
    eventually(|| !s.docs.lock().contains_key(lib)).await;
    assert!(s.notified("textDocument/didChange").iter().all(|p| p["textDocument"]["uri"] != lib));

    // Unknown schemes nobody serves fail cleanly.
    assert!(h.mgr.virtual_document("other://x/y.mk").await.is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn jdt_class_file_contents() {
    let h = harness_for("java", "java", &[("jdtls", incremental_caps())], &[]);
    let (doc, _) = h.open("App.java", "import org.example.Lib;\n");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    let s = h.launcher.state("jdtls");
    let jdt = "jdt://contents/lib-1.0.jar/org.example/Lib.class?=demo/%5C/m2%5C/lib-1.0.jar%3Corg.example%28Lib.class";
    s.respond(
        "textDocument/definition",
        json!([{ "uri": jdt, "range": { "start": { "line": 3, "character": 13 }, "end": { "line": 3, "character": 16 } } }]),
    );
    let defs = h.mgr.goto(doc, Pos::new(0, 20), GotoKind::Definition).await.unwrap();
    assert_eq!(defs[0].uri.as_deref(), Some(jdt));

    s.respond(
        "java/classFileContents",
        json!("// Source code is unavailable, and was generated by the Fernflower decompiler.\npackage org.example;\n\npublic class Lib {}\n"),
    );
    let vd = h.mgr.virtual_document(jdt).await.unwrap();
    assert_eq!(s.requested("java/classFileContents")[0], json!({ "uri": jdt }));
    assert!(vd.decompiled);
    assert_eq!(vd.title, "Lib.class");
    assert_eq!(vd.language_id.as_str(), "java");
    assert_eq!(vd.description.as_deref(), Some("/m2/lib-1.0.jar"));
    let source_uri = jdt.replace("Lib.class", "WithSources.class");
    s.respond(
        "java/classFileContents",
        json!("/* Copyright library author */\npackage org.example;\npublic class WithSources {}"),
    );
    let source = h.mgr.virtual_document(&source_uri).await.unwrap();
    assert!(!source.decompiled);
    assert_eq!(source.title, "WithSources.java");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_recompiled_class_file_is_decompiled_again() {
    let h = harness_for("java", "java", &[("jdtls", incremental_caps())], &[]);
    h.open("App.java", "class App {}\n");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    let s = h.launcher.state("jdtls");
    let class = h.root.join("App.class");
    std::fs::write(&class, b"old").unwrap();
    let uri = uri_of(&class);
    // jdtls keeps what it decompiled from a path until its cache is dropped.
    let kept: Arc<Mutex<Option<String>>> = Arc::default();
    *s.responder.lock() = Some(Arc::new({
        let class = class.clone();
        move |_, method, params| match method {
            "java/classFileContents" => {
                let read = || format!("class App {{}} // {}", std::fs::read_to_string(&class).unwrap());
                Some(json!(kept.lock().get_or_insert_with(read).clone()))
            }
            "workspace/executeCommand" if params["command"] == "openidea.java.refreshArchives" => {
                assert!(params["arguments"][0].is_string(), "without an archive the command keeps the sources");
                *kept.lock() = None;
                Some(json!(0))
            }
            _ => None,
        }
    }));
    assert_eq!(h.mgr.virtual_document(&uri).await.unwrap().text, "class App {} // old");
    assert!(!h.mgr.library_class_changed(&uri));
    let modified = std::fs::metadata(&class).unwrap().modified().unwrap();
    std::fs::write(&class, b"new").unwrap();
    let file = std::fs::File::options().write(true).open(&class).unwrap();
    file.set_modified(modified + Duration::from_secs(5)).unwrap();
    assert!(h.mgr.library_class_changed(&uri));
    assert_eq!(h.mgr.virtual_document(&uri).await.unwrap().text, "class App {} // new");
    let refreshes = || {
        s.requested("workspace/executeCommand")
            .iter()
            .filter(|p| p["command"] == "openidea.java.refreshArchives")
            .count()
    };
    assert_eq!(refreshes(), 1);
    h.mgr.virtual_document(&uri).await.unwrap();
    assert_eq!(refreshes(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn jdt_library_sources_reload_with_the_attachment_encoding() {
    let h = harness_for("java", "java", &[("jdtls", incremental_caps())], &[]);
    h.open("App.java", "import example.encoding.EncodingSample;\n");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    let s = h.launcher.state("jdtls");
    let jdt = "jdt://contents/encoding-sample-1.0.jar/example.encoding/EncodingSample.class?=demo/%5C/m2%5C/encoding-sample-1.0.jar%3Cexample.encoding%28EncodingSample.class";

    // The mock jdtls decodes the GBK attachment with the configured charset:
    // until the encoding is updated, the text arrives garbled (U+FFFD).
    let source = "package example.encoding;\n\n/** 中文编码测试。 */\npublic final class EncodingSample {}";
    let garbled =
        "package example.encoding;\n\n/** \u{FFFD}\u{FFFD}\u{FFFD}\u{FFFD} */\npublic final class EncodingSample {}";
    let attachment_encoding: Arc<Mutex<Option<String>>> = Arc::default();
    *s.responder.lock() = Some(Arc::new({
        let encoding = attachment_encoding.clone();
        move |_, method, params| match method {
            "java/classFileContents" => {
                let text = if encoding.lock().as_deref() == Some("gbk") { source } else { garbled };
                Some(json!(text))
            }
            "workspace/executeCommand" => match params["command"].as_str()? {
                "java.project.resolveSourceAttachment" => Some(json!({
                    "errorMessage": null,
                    "attributes": {
                        "jarPath": "/m2/encoding-sample-1.0.jar",
                        "sourceAttachmentPath": "/m2/encoding-sample-1.0-sources.jar",
                        "sourceAttachmentEncoding": encoding.lock().clone(),
                        "canEditEncoding": true,
                    }
                })),
                "java.project.updateSourceAttachment" => {
                    let attrs = &params["arguments"][0]["attributes"];
                    *encoding.lock() = attrs["sourceAttachmentEncoding"].as_str().map(str::to_owned);
                    Some(json!({ "errorMessage": null, "attributes": null }))
                }
                _ => None,
            },
            _ => None,
        }
    }));

    let vd = h.mgr.virtual_document(jdt).await.unwrap();
    assert_eq!(vd.text, garbled);
    assert_eq!(vd.encoding, "utf-8", "no attachment encoding configured yet");
    assert!(vd.can_reload_encoding);

    let reloaded = h.mgr.reload_virtual(jdt, "gbk").await.unwrap();
    assert_eq!(reloaded.text, source);
    assert_eq!(reloaded.encoding, "gbk");
    assert!(reloaded.can_reload_encoding);
    // The update kept the attachment path (omitting it would drop the sources)
    // and set the encoding; the contents were fetched again.
    let updates: Vec<Value> = s
        .requested("workspace/executeCommand")
        .into_iter()
        .filter(|p| p["command"] == "java.project.updateSourceAttachment")
        .collect();
    assert_eq!(updates.len(), 1);
    assert_eq!(updates[0]["arguments"][0]["classFileUri"], jdt);
    assert_eq!(updates[0]["arguments"][0]["attributes"]["sourceAttachmentPath"], "/m2/encoding-sample-1.0-sources.jar");
    assert_eq!(updates[0]["arguments"][0]["attributes"]["sourceAttachmentEncoding"], "gbk");
    assert!(s.requested("java/classFileContents").len() >= 2);
    // The cache serves the re-decoded text without another round trip.
    assert_eq!(h.mgr.virtual_document(jdt).await.unwrap().text, source);
    // Round trip back to UTF-8.
    let back = h.mgr.reload_virtual(jdt, "utf-8").await.unwrap();
    assert_eq!(back.text, garbled);
    assert_eq!(back.encoding, "utf-8");
}

#[tokio::test(flavor = "multi_thread")]
async fn jdt_reload_waits_for_the_maven_container_refresh() {
    let h = harness_for("java", "java", &[("jdtls", incremental_caps())], &[]);
    h.open("App.java", "class App {}\n");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    let s = h.launcher.state("jdtls");
    let jdt = "jdt://contents/lib.jar/p/Lib.class?=demo/%5C/m2%5C/lib.jar%3Cp%28Lib.class";
    // m2e persists and refreshes the container in a background job: resolve
    // keeps reporting the old encoding for a few calls after the update.
    let state: Arc<Mutex<(Option<String>, usize)>> = Arc::default();
    *s.responder.lock() = Some(Arc::new({
        let state = state.clone();
        move |_, method, params| match method {
            "java/classFileContents" => {
                let enc = state.lock().0.clone();
                Some(json!(if enc.as_deref() == Some("gbk") {
                    "package p; /** 中文 */ class Lib {}"
                } else {
                    "package p; /** \u{FFFD} */ class Lib {}"
                }))
            }
            "workspace/executeCommand" => match params["command"].as_str()? {
                "java.project.resolveSourceAttachment" => {
                    let mut st = state.lock();
                    st.1 += 1;
                    let reported = if st.1 > 2 { st.0.clone() } else { None };
                    Some(json!({
                        "attributes": {
                            "sourceAttachmentPath": "/m2/lib-sources.jar",
                            "sourceAttachmentEncoding": reported,
                            "canEditEncoding": true,
                        }
                    }))
                }
                "java.project.updateSourceAttachment" => {
                    let mut st = state.lock();
                    st.0 = params["arguments"][0]["attributes"]["sourceAttachmentEncoding"].as_str().map(str::to_owned);
                    st.1 = 0;
                    Some(json!({ "errorMessage": null }))
                }
                _ => None,
            },
            _ => None,
        }
    }));
    let vd = h.mgr.virtual_document(jdt).await.unwrap();
    assert!(vd.text.contains('\u{FFFD}'));
    let reloaded = h.mgr.reload_virtual(jdt, "gbk").await.unwrap();
    assert_eq!(reloaded.text, "package p; /** 中文 */ class Lib {}");
    assert_eq!(reloaded.encoding, "gbk");
    assert!(state.lock().1 >= 3, "polled until the container reported the new encoding");
}

#[tokio::test(flavor = "multi_thread")]
async fn jdt_reload_retries_when_a_restored_container_ignores_the_update() {
    let h = harness_for("java", "java", &[("jdtls", incremental_caps())], &[]);
    h.open("App.java", "class App {}\n");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    let s = h.launcher.state("jdtls");
    let jdt = "jdt://contents/lib.jar/p/Lib.class?=demo/%5C/m2%5C/lib.jar%3Cp%28Lib.class";
    // jdtls replaces the encoding attribute by reference equality: an entry
    // restored from the saved container state keeps the old value on the first
    // update (a duplicate attribute is appended); only a second update, after
    // the container was refreshed, applies the new one.
    let state: Arc<Mutex<(Option<String>, usize)>> = Arc::default();
    *s.responder.lock() = Some(Arc::new({
        let state = state.clone();
        move |_, method, params| match method {
            "java/classFileContents" => {
                let enc = state.lock().0.clone();
                Some(json!(if enc.as_deref() == Some("gbk") {
                    "package p; /** 中文 */ class Lib {}"
                } else {
                    "package p; /** \u{FFFD} */ class Lib {}"
                }))
            }
            "workspace/executeCommand" => match params["command"].as_str()? {
                "java.project.resolveSourceAttachment" => Some(json!({
                    "attributes": {
                        "sourceAttachmentPath": "/m2/lib-sources.jar",
                        "sourceAttachmentEncoding": state.lock().0.clone(),
                        "canEditEncoding": true,
                    }
                })),
                "java.project.updateSourceAttachment" => {
                    let mut st = state.lock();
                    st.1 += 1;
                    if st.1 > 1 {
                        st.0 = params["arguments"][0]["attributes"]["sourceAttachmentEncoding"]
                            .as_str()
                            .map(str::to_owned);
                    }
                    Some(json!({ "errorMessage": null }))
                }
                _ => None,
            },
            _ => None,
        }
    }));
    let vd = h.mgr.virtual_document(jdt).await.unwrap();
    assert!(vd.text.contains('\u{FFFD}'));
    let reloaded = h.mgr.reload_virtual(jdt, "gbk").await.unwrap();
    assert_eq!(reloaded.text, "package p; /** 中文 */ class Lib {}");
    assert_eq!(reloaded.encoding, "gbk");
    let updates: Vec<Value> = s
        .requested("workspace/executeCommand")
        .into_iter()
        .filter(|p| p["command"] == "java.project.updateSourceAttachment")
        .collect();
    assert_eq!(updates.len(), 2, "the ignored first update was retried once");
    assert!(updates.iter().all(|u| u["arguments"][0]["attributes"]["sourceAttachmentPath"] == "/m2/lib-sources.jar"));
}

#[tokio::test(flavor = "multi_thread")]
async fn jdt_reload_reads_the_attachment_when_the_server_buffer_is_stale() {
    use std::io::Write;
    let tmp = tempfile::tempdir().unwrap();
    let sources = tmp.path().join("lib-sources.jar");
    let source = "package p; /** 中文 */ class Lib {}";
    let gbk = encoding_rs::GBK.encode(source).0.into_owned();
    let mut zip = zip::ZipWriter::new(std::fs::File::create(&sources).unwrap());
    zip.start_file("p/Lib.java", zip::write::SimpleFileOptions::default()).unwrap();
    zip.write_all(&gbk).unwrap();
    zip.finish().unwrap();

    let h = harness_for("java", "java", &[("jdtls", incremental_caps())], &[]);
    h.open("App.java", "class App {}\n");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    let s = h.launcher.state("jdtls");
    let jdt = "jdt://contents/lib.jar/p/Lib.class?=demo/%5C/m2%5C/lib.jar%3Cp%28Lib.class";
    // JDT caches the decoded buffer of a class file: even after the attachment
    // encoding is updated, classFileContents keeps returning the old decoding.
    let encoding: Arc<Mutex<Option<String>>> = Arc::default();
    *s.responder.lock() = Some(Arc::new({
        let encoding = encoding.clone();
        let sources = sources.clone();
        move |_, method, params| match method {
            "java/classFileContents" => Some(json!("package p; /** \u{FFFD} */ class Lib {}")),
            "workspace/executeCommand" => match params["command"].as_str()? {
                "java.project.resolveSourceAttachment" => Some(json!({
                    "attributes": {
                        "sourceAttachmentPath": sources.to_string_lossy(),
                        "sourceAttachmentEncoding": encoding.lock().clone(),
                        "canEditEncoding": true,
                    }
                })),
                "java.project.updateSourceAttachment" => {
                    *encoding.lock() =
                        params["arguments"][0]["attributes"]["sourceAttachmentEncoding"].as_str().map(str::to_owned);
                    Some(json!({ "errorMessage": null }))
                }
                _ => None,
            },
            _ => None,
        }
    }));
    let vd = h.mgr.virtual_document(jdt).await.unwrap();
    assert!(vd.text.contains('\u{FFFD}'));
    let reloaded = h.mgr.reload_virtual(jdt, "gbk").await.unwrap();
    assert_eq!(reloaded.text, source, "read from the attachment, not the stale server buffer");
    assert_eq!(reloaded.encoding, "gbk");
    assert!(reloaded.can_reload_encoding);
}

#[tokio::test(flavor = "multi_thread")]
async fn jdt_reload_is_refused_when_the_sources_cannot_be_re_decoded() {
    let h = harness_for("java", "java", &[("jdtls", incremental_caps())], &[]);
    h.open("App.java", "class App {}\n");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    let s = h.launcher.state("jdtls");
    let class =
        |name: &str| format!("jdt://contents/lib.jar/p/{name}.class?=demo/%5C/m2%5C/lib.jar%3Cp%28{name}.class");
    s.respond("java/classFileContents", json!("package p;\npublic class Lib {}"));

    // A container that does not allow editing the attachment encoding.
    *s.responder.lock() = Some(Arc::new(|_, method, params| match method {
        "workspace/executeCommand" if params["command"] == "java.project.resolveSourceAttachment" => Some(json!({
            "attributes": { "sourceAttachmentPath": "/m2/lib-sources.jar", "canEditEncoding": false }
        })),
        _ => None,
    }));
    let vd = h.mgr.virtual_document(&class("ReadOnly")).await.unwrap();
    assert!(!vd.can_reload_encoding);
    let err = h.mgr.reload_virtual(&class("ReadOnly"), "gbk").await.unwrap_err();
    assert!(err.message.contains("cannot be changed"), "{err}");

    // Decompiled content has no attached sources to re-decode.
    *s.responder.lock() = Some(Arc::new(|_, method, params| match method {
        "workspace/executeCommand" if params["command"] == "java.project.resolveSourceAttachment" => Some(json!({
            "attributes": { "sourceAttachmentPath": null, "canEditEncoding": true }
        })),
        _ => None,
    }));
    s.respond(
        "java/classFileContents",
        json!("// Source code is decompiled from a .class file using FernFlower decompiler (from Intellij IDEA).\npackage p;\npublic class Lib {}"),
    );
    let decompiled = h.mgr.virtual_document(&class("Decompiled")).await.unwrap();
    assert!(decompiled.decompiled && !decompiled.can_reload_encoding);
    let err = h.mgr.reload_virtual(&class("Decompiled"), "gbk").await.unwrap_err();
    assert!(err.message.contains("no attached sources"), "{err}");

    // The resolve command fails (unqueryable container): no reload offered.
    s.errors.lock().insert("workspace/executeCommand".into(), (-32603, "unsupported".into()));
    let unresolved = h.mgr.virtual_document(&class("Unresolved")).await.unwrap();
    assert_eq!(unresolved.encoding, "utf-8");
    assert!(!unresolved.can_reload_encoding);
    let err = h.mgr.reload_virtual(&class("Unresolved"), "gbk").await.unwrap_err();
    assert!(err.message.contains("cannot resolve"), "{err}");

    // Server-generated content of other schemes cannot be re-decoded at all.
    let err = h.mgr.reload_virtual("csharp:/p/App.csproj/decompiled/Lib.cs", "gbk").await.unwrap_err();
    assert!(err.message.contains("generated by a language server"), "{err}");
    // Unknown encodings are refused before any server round trip.
    assert!(h.mgr.reload_virtual(&class("ReadOnly"), "not-an-encoding").await.is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn jar_library_sources_reload_with_another_encoding() {
    use std::io::Write;
    let repo = tempfile::tempdir().unwrap();
    let dir = repo.path().join("com/example/encoding-sample/1.0.0");
    std::fs::create_dir_all(&dir).unwrap();
    let source = "package example.encoding\n\n/** 中文编码测试。 */\nfun message() = \"中文编码测试：是否启用\"\n";
    let gbk = encoding_rs::GBK.encode(source).0.into_owned();
    let jar_bytes = |path: &Path, entries: &[(&str, &[u8])]| {
        let mut zip = zip::ZipWriter::new(std::fs::File::create(path).unwrap());
        for (name, bytes) in entries {
            zip.start_file(*name, zip::write::SimpleFileOptions::default()).unwrap();
            zip.write_all(bytes).unwrap();
        }
        zip.finish().unwrap();
    };
    jar_bytes(&dir.join("encoding-sample-1.0.jar"), &[("example/encoding/EncodingSampleKt.class", b"\0")]);
    jar_bytes(&dir.join("encoding-sample-1.0-sources.jar"), &[("example/encoding/EncodingSample.kt", &gbk)]);
    let jar_uri = |jar: &Path, entry: &str| format!("jar://{}!/{entry}", uri_of(jar).trim_start_matches("file://"));

    let h = harness_for("kotlin", "kt", &[("kotlin-lsp", incremental_caps())], &[]);
    h.open("Main.kt", "fun main() {}\n");
    h.wait_status("kotlin-lsp", ServerStatus::Ready).await;
    let class = jar_uri(&dir.join("encoding-sample-1.0.jar"), "example/encoding/EncodingSampleKt.class");
    let entry = jar_uri(&dir.join("encoding-sample-1.0-sources.jar"), "example/encoding/EncodingSample.kt");

    let vd = h.mgr.virtual_document(&class).await.unwrap();
    assert_eq!(vd.text, source);
    assert_eq!(vd.encoding, "gbk");
    assert!(vd.can_reload_encoding);
    // An explicit encoding wins over detection, even when it garbles the text.
    let forced = h.mgr.reload_virtual(&class, "utf-8").await.unwrap();
    assert!(forced.text.contains('\u{FFFD}'));
    assert_eq!(forced.encoding, "utf-8");
    let back = h.mgr.reload_virtual(&class, "gbk").await.unwrap();
    assert_eq!((back.text.as_str(), back.encoding.as_str()), (source, "gbk"));
    // Non-class entries reload the same way.
    let entry_vd = h.mgr.virtual_document(&entry).await.unwrap();
    assert_eq!((entry_vd.text.as_str(), entry_vd.encoding.as_str()), (source, "gbk"));
    let entry_reload = h.mgr.reload_virtual(&entry, "gbk").await.unwrap();
    assert_eq!(entry_reload.text, source);
    // Missing sources fail cleanly.
    let missing = jar_uri(&dir.join("encoding-sample-1.0.jar"), "example/encoding/Missing.class");
    assert!(h.mgr.reload_virtual(&missing, "gbk").await.is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn class_file_opening_routes_archive_and_output_classes() {
    let mut caps = incremental_caps();
    caps["workspaceSymbolProvider"] = json!(true);
    let h = harness_for(
        "java",
        "java",
        &[("jdtls", caps), ("java-analyzer", json!({"experimental":{"java-analyzer/classFile":true}}))],
        &[],
    );
    h.open("App.java", "class App {}\n");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    let s = h.launcher.state("jdtls");
    let jdt = "jdt://contents/lib.jar/p/Outer.java?=demo/%5C/m2%5C/lib.jar%3Cp%28Outer.class";
    s.respond("workspace/symbol", json!([
        {"name":"Outer", "kind":5, "location":{"uri":jdt,"range":{"start":{"line":0,"character":0},"end":{"line":0,"character":0}}}}
    ]));
    let archive = Some((PathBuf::from("/m2/lib.jar"), "p/Outer$1.class".into()));
    let unused_name = || async { panic!("jdtls does not need the internal class name") };
    assert_eq!(
        h.mgr.java_class_file(Path::new("/m2/lib.jar!/p/Outer$1.class"), archive, unused_name()).await.unwrap(),
        jdt
    );
    assert!(
        h.mgr
            .java_class_file(
                Path::new("/other/lib.jar!/p/Outer.class"),
                Some(("/other/lib.jar".into(), "p/Outer.class".into())),
                unused_name(),
            )
            .await
            .is_err()
    );

    // An output class opens as its decompiled class document even when the project source exists.
    let sources = h.root.join("src/main/java");
    std::fs::create_dir_all(sources.join("p")).unwrap();
    std::fs::write(sources.join("p/Outer.java"), "package p; class Outer {} ").unwrap();
    s.respond("java/classFileContents", json!("// Source code is decompiled from a .class file using FernFlower decompiler (from Intellij IDEA).\npackage p;\npublic class Outer {}"));
    for class in ["Outer", "Outer$Nested", "Outer$1"] {
        let path = h.root.join(format!("target/classes/p/{class}.class"));
        assert_eq!(h.mgr.java_class_file(&path, None, unused_name()).await.unwrap(), uri_of(&path));
    }
    let path = h.root.join("build/classes/java/main/p/Missing.class");
    let uri = uri_of(&path);
    assert_eq!(h.mgr.java_class_file(&path, None, unused_name()).await.unwrap(), uri);
    let vd = h.mgr.virtual_document(&uri).await.unwrap();
    assert!(vd.decompiled);
    assert_eq!(vd.language_id.as_str(), "java");
    assert_eq!(vd.title, "Missing.class");
    assert!(s.requested("java/classFileContents").iter().any(|p| p["uri"] == uri));
    assert!(h.launcher.state("java-analyzer").requested("java-analyzer/classFile").is_empty());
}

/// Writes the archive `path` with `entries`.
fn write_zip(path: &Path, entries: &[(&str, &str)]) {
    use std::io::Write;
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    let mut zip = zip::ZipWriter::new(std::fs::File::create(path).unwrap());
    for (name, text) in entries {
        zip.start_file(*name, zip::write::SimpleFileOptions::default()).unwrap();
        zip.write_all(text.as_bytes()).unwrap();
    }
    zip.finish().unwrap();
}

/// A source opened from a library's archive is the server's document of its class, from that very
/// archive: no server knows the archive entry, so nothing in it could be navigated. Only with the
/// entry's own text: another JDK's class or a decompiled one would show other code.
#[tokio::test(flavor = "multi_thread")]
async fn library_sources_open_as_the_class_document_of_jdtls() {
    let mut caps = incremental_caps();
    caps["workspaceSymbolProvider"] = json!(true);
    let h = harness_for("java", "java", &[("jdtls", caps)], &[]);
    h.open("App.java", "class App {}\n");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    let s = h.launcher.state("jdtls");
    let source = "package p.q;\n\n/** A library class. */\npublic class Lib {}\n";
    let newer = "package p.q;\n\n/** A library class. */\npublic class Lib {\n    public static Lib of() { return new Lib(); }\n}\n";
    for file in [
        "jdk/lib/jrt-fs.jar",
        "other/lib/jrt-fs.jar",
        "newer/lib/jrt-fs.jar",
        "files-2.1/g/a/1/aa/a-1.jar",
        "files-2.1/g/b/1/aa/b-1.jar",
    ] {
        let file = h.root.join(file);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, "").unwrap();
    }
    let with_crlf = source.replace('\n', "\r\n");
    write_zip(&h.root.join("jdk/lib/src.zip"), &[("java.base/p/q/Lib.java", &with_crlf)]);
    write_zip(&h.root.join("other/lib/src.zip"), &[("java.base/p/q/Lib.java", source)]);
    write_zip(&h.root.join("newer/lib/src.zip"), &[("java.base/p/q/Lib.java", newer)]);
    write_zip(&h.root.join("files-2.1/g/a/1/bb/a-1-sources.jar"), &[("p/q/Lib.java", source)]);
    write_zip(&h.root.join("files-2.1/g/b/1/bb/b-1-sources.jar"), &[("p/q/Lib.java", source)]);
    let jdt = |container: &str, jar: &str, tail: &str| {
        let jar = h.root.join(jar).to_string_lossy().replace('\\', "/").replace('/', "%5C/");
        format!("jdt://contents/{container}/p.q/Lib.class?=demo/{jar}{tail}%3Cp.q%28Lib.class")
    };
    let module = jdt("java.base", "jdk/lib/jrt-fs.jar", "%60java.base");
    let jar = jdt("a-1.jar", "files-2.1/g/a/1/aa/a-1.jar", "");
    let unattached = jdt("b-1.jar", "files-2.1/g/b/1/aa/b-1.jar", "");
    let range = json!({"start":{"line":0,"character":0},"end":{"line":0,"character":0}});
    s.respond(
        "workspace/symbol",
        json!([
            {"name":"Lib", "kind":5, "location":{"uri":module,"range":range}},
            {"name":"Lib", "kind":5, "location":{"uri":jar,"range":range}},
            {"name":"Lib", "kind":5, "location":{"uri":unattached,"range":range}}
        ]),
    );
    s.respond("java/classFileContents", json!(source));
    let open = |archive: &str, entry: &'static str| {
        let archive = h.root.join(archive);
        let mgr = h.mgr.clone();
        async move { mgr.java_library_source(&archive, entry).await.map(|(uri, _)| uri) }
    };
    assert_eq!(open("jdk/lib/src.zip", "java.base/p/q/Lib.java").await.unwrap(), module);
    assert_eq!(open("files-2.1/g/a/1/bb/a-1-sources.jar", "p/q/Lib.java").await.unwrap(), jar);
    assert!(open("other/a-2-sources.jar", "p/q/Lib.java").await.is_err());
    // The server has the classes of its own JDK only: another JDK's source is its class when
    // they read the same, and else opens as itself.
    let other_jdk = h.mgr.java_library_source(&h.root.join("other/lib/src.zip"), "java.base/p/q/Lib.java").await;
    assert_eq!(other_jdk.unwrap(), (module, Some(h.root.join("jdk/lib/src.zip"))));
    assert!(open("newer/lib/src.zip", "java.base/p/q/Lib.java").await.is_err());
    assert!(open("jdk/lib/src.zip", "java.base/p/q/package-info.java").await.is_err());
    // Without the sources attached, jdtls decompiles the class: the source opens as itself.
    s.respond("java/classFileContents", json!("// Decompiled\npackage p.q;\n\npublic class Lib {\n}\n"));
    assert!(open("files-2.1/g/b/1/bb/b-1-sources.jar", "p/q/Lib.java").await.is_err());
}

/// java-analyzer finds a class by its name whatever the archive is, so its answer counts only
/// when its source comes from the archive the user opened, and reads as the source opened.
#[tokio::test(flavor = "multi_thread")]
async fn library_sources_open_as_the_class_document_of_java_analyzer() {
    let caps = json!({"experimental":{"java-analyzer/classFile":true,"java-analyzer/sourceOrigin":true}});
    let h = harness_for("java", "java", &[("java-analyzer", caps)], &[]);
    h.open("App.java", "class App {}\n");
    h.wait_status("java-analyzer", ServerStatus::Ready).await;
    let s = h.launcher.state("java-analyzer");
    let entry = "java.base/java/util/Collections.java";
    let source = "package java.util;\n\npublic class Collections {}\n";
    let (zip, other_jdk, newer_jdk) =
        (h.root.join("src.zip"), h.root.join("other/src.zip"), h.root.join("newer/src.zip"));
    write_zip(&zip, &[(entry, source)]);
    write_zip(&other_jdk, &[(entry, source)]);
    write_zip(&newer_jdk, &[(entry, "package java.util;\n\npublic class Collections {\n    void added() {}\n}\n")]);
    let zip = ide_core::canonicalize(&zip).unwrap();
    let cached: PathBuf = ["cache", "java", "util", "Collections.java"].iter().fold(h.root.clone(), |p, s| p.join(s));
    std::fs::create_dir_all(cached.parent().unwrap()).unwrap();
    std::fs::write(&cached, source).unwrap();
    s.respond("java-analyzer/classFile", json!({ "uri": uri_of(&cached) }));
    s.respond("java-analyzer/sourceOrigin", json!({ "archive": uri_of(&zip), "entry": entry, "decompiled": false }));
    let cached = ide_core::ipc_path::to_ipc(&cached);
    assert_eq!(h.mgr.java_library_source(&zip, entry).await.unwrap(), (cached.clone(), None));
    assert_eq!(s.requested("java-analyzer/classFile")[0]["entry"], "java/util/Collections.class");
    assert_eq!(h.mgr.java_library_source(&other_jdk, entry).await.unwrap(), (cached, Some(zip)));
    assert!(h.mgr.java_library_source(&newer_jdk, entry).await.is_err());
    let other_jar = h.root.join("other/lib-sources.jar");
    assert!(h.mgr.java_library_source(&other_jar, "java/util/Collections.java").await.is_err());
}

/// #8613: with no build file at the project root (modules linked from below it), an output
/// class opens through the jdtls of its module, as the module's sources do.
#[tokio::test(flavor = "multi_thread")]
async fn class_file_opening_finds_the_module_jdtls_below_a_root_without_a_build() {
    let h = harness_for(
        "java",
        "java",
        &[("java-analyzer", json!({"experimental":{"java-analyzer/classFile":true}})), ("jdtls", incremental_caps())],
        &["jdtls"],
    );
    h.launcher.state("java-analyzer").missing.store(true, Ordering::SeqCst);
    std::fs::create_dir_all(h.root.join("app/src")).unwrap();
    std::fs::write(h.root.join("app/mock.toml"), "").unwrap();
    h.open("app/src/App.java", "class App {}\n");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    let path = h.root.join("app/target/classes/p/App.class");
    let unused_name = || async { panic!("jdtls does not need the internal class name") };
    assert_eq!(h.mgr.java_class_file(&path, None, unused_name()).await.unwrap(), uri_of(&path));
    assert_eq!(h.statuses("jdtls").iter().filter(|s| **s == ServerStatus::Starting).count(), 1);
    // A module none of whose sources is open: its preferred server turns out missing first.
    std::fs::create_dir_all(h.root.join("lib")).unwrap();
    std::fs::write(h.root.join("lib/mock.toml"), "").unwrap();
    let path = h.root.join("lib/target/classes/p/Lib.class");
    assert_eq!(h.mgr.java_class_file(&path, None, unused_name()).await.unwrap(), uri_of(&path));

    // A jdtls serving the root keeps opening the modules' classes, as on main.
    let h = harness_for(
        "java",
        "java",
        &[("java-analyzer", json!({"experimental":{"java-analyzer/classFile":true}})), ("jdtls", incremental_caps())],
        &["jdtls"],
    );
    h.launcher.state("java-analyzer").missing.store(true, Ordering::SeqCst);
    std::fs::create_dir_all(h.root.join("lib")).unwrap();
    std::fs::write(h.root.join("lib/mock.toml"), "").unwrap();
    h.open("Root.java", "class Root {}\n");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    let path = h.root.join("lib/target/classes/p/Lib.class");
    assert_eq!(h.mgr.java_class_file(&path, None, unused_name()).await.unwrap(), uri_of(&path));
    assert_eq!(h.statuses("jdtls").iter().filter(|s| **s == ServerStatus::Starting).count(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn archive_class_opening_asks_the_module_jdtls_below_a_root_without_a_build() {
    let jdt = "jdt://contents/lib.jar/p/Outer.java?=demo/%5C/m2%5C/lib.jar%3Cp%28Outer.class";
    let other = "jdt://contents/lib-1.jar/p/Outer.java?=demo/%5C/m2%5C/lib-1.jar%3Cp%28Outer.class";
    let archive = || Some((PathBuf::from("/m2/lib.jar"), "p/Outer.class".to_owned()));
    let path = Path::new("/m2/lib.jar!/p/Outer.class");
    let unused_name = || async { panic!("archive entries do not need the internal class name") };
    // The module's jdtls knows the jar; it doesn't (its first answer is empty), so the root's starts;
    // or the module knows only another jar's class of that name, which doesn't count.
    for case in ["module", "root", "other jar"] {
        let mut caps = incremental_caps();
        caps["workspaceSymbolProvider"] = json!(true);
        let h = harness_for(
            "java",
            "java",
            &[("java-analyzer", json!({"experimental":{"java-analyzer/classFile":true}})), ("jdtls", caps)],
            &["jdtls"],
        );
        h.launcher.state("java-analyzer").missing.store(true, Ordering::SeqCst);
        std::fs::create_dir_all(h.root.join("app/src")).unwrap();
        std::fs::write(h.root.join("app/mock.toml"), "").unwrap();
        h.open("app/src/App.java", "class App {}\n");
        h.wait_status("jdtls", ServerStatus::Ready).await;
        let s = h.launcher.state("jdtls");
        let asked = Arc::new(AtomicUsize::new(0));
        *s.responder.lock() = Some(Arc::new({
            let asked = asked.clone();
            move |_: &MockState, method: &str, params: &Value| {
                match method {
                "java/classFileContents" => Some(json!("package p;\n\nclass Outer {}\n")),
                "workspace/executeCommand" if params["command"] == "java.project.resolveSourceAttachment" => {
                    Some(json!({"errorMessage": null, "attributes": {"sourceAttachmentPath": "/m2/lib-sources.jar", "sourceAttachmentEncoding": "utf-8", "canEditEncoding": true}}))
                }
                _ => (method == "workspace/symbol").then(|| {
                    let first = asked.fetch_add(1, Ordering::SeqCst) == 0;
                    let uri = if case == "other jar" { other } else { jdt };
                    if case == "root" && first {
                        return json!([]);
                    }
                    json!([{"name":"Outer", "kind":5, "location":{"uri":uri,"range":{"start":{"line":0,"character":0},"end":{"line":0,"character":0}}}}])
                }),
            }
            }
        }));
        let opened = h.mgr.java_class_file(path, archive(), unused_name()).await;
        if case == "other jar" {
            assert!(opened.unwrap_err().message.contains("could not resolve"), "{case}");
        } else {
            assert_eq!(opened.unwrap(), jdt, "{case}");
            // The opened class reads its text.
            let doc = h.mgr.virtual_document(jdt).await.unwrap();
            assert_eq!(doc.text, "package p;\n\nclass Outer {}\n", "{case}");
        }
        let starts = h.statuses("jdtls").iter().filter(|s| **s == ServerStatus::Starting).count();
        assert_eq!(starts, if case == "module" { 1 } else { 2 }, "{case}");
    }
}

/// Commands about a `jdt:` class go to the jdtls that served it, also once the root's jdtls runs.
#[tokio::test(flavor = "multi_thread")]
async fn jdt_class_commands_go_to_the_jdtls_that_served_the_class() {
    let jdt = "jdt://contents/lib.jar/p/Outer.java?=demo/%5C/m2%5C/lib.jar%3Cp%28Outer.class";
    let mut caps = incremental_caps();
    caps["workspaceSymbolProvider"] = json!(true);
    let h = harness_for(
        "java",
        "java",
        &[("java-analyzer", json!({"experimental":{"java-analyzer/classFile":true}})), ("jdtls", caps)],
        &["jdtls"],
    );
    h.launcher.state("java-analyzer").missing.store(true, Ordering::SeqCst);
    std::fs::create_dir_all(h.root.join("app/src")).unwrap();
    std::fs::write(h.root.join("app/mock.toml"), "").unwrap();
    h.open("app/src/App.java", "class App {}\n");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    let s = h.launcher.state("jdtls");
    let encoding: Arc<Mutex<Option<String>>> = Arc::default();
    *s.responder.lock() = Some(Arc::new({
        let encoding = encoding.clone();
        move |_: &MockState, method: &str, params: &Value| match method {
            "java/classFileContents" => Some(json!("package p;\n\nclass Outer {}\n")),
            "workspace/symbol" => Some(
                json!([{"name":"Outer", "kind":5, "location":{"uri":jdt,"range":{"start":{"line":0,"character":0},"end":{"line":0,"character":0}}}}]),
            ),
            "workspace/executeCommand" => match params["command"].as_str()? {
                "java.project.resolveSourceAttachment" => Some(json!({"attributes": {
                    "sourceAttachmentPath": "/m2/lib-sources.jar",
                    "sourceAttachmentEncoding": encoding.lock().clone(),
                    "canEditEncoding": true,
                }})),
                "java.project.updateSourceAttachment" => {
                    *encoding.lock() =
                        params["arguments"][0]["attributes"]["sourceAttachmentEncoding"].as_str().map(str::to_owned);
                    Some(json!({ "errorMessage": null }))
                }
                _ => None,
            },
            _ => None,
        }
    }));
    let path = Path::new("/m2/lib.jar!/p/Outer.class");
    let archive = Some((PathBuf::from("/m2/lib.jar"), "p/Outer.class".to_owned()));
    let unused_name = async { panic!("archive entries do not need the internal class name") };
    assert_eq!(h.mgr.java_class_file(path, archive, unused_name).await.unwrap(), jdt);
    h.mgr.virtual_document(jdt).await.unwrap();
    // The root's own jdtls starts for a source at the root.
    h.open("Root.java", "class Root {}\n");
    eventually(|| h.statuses("jdtls").iter().filter(|s| **s == ServerStatus::Ready).count() == 2).await;
    // The root's jdtls naming the shown class in a symbol answer doesn't take it over.
    h.mgr.workspace_symbols("p.Outer", CancellationToken::new()).await.unwrap();
    h.mgr.reload_virtual(jdt, "gbk").await.unwrap();
    // Attach Sources.
    let tmp = tempfile::tempdir().unwrap();
    let sources = tmp.path().join("lib-sources.jar");
    let mut zip = zip::ZipWriter::new(std::fs::File::create(&sources).unwrap());
    zip.start_file("p/Outer.java", zip::write::SimpleFileOptions::default()).unwrap();
    std::io::Write::write_all(&mut zip, b"package p;\n\nclass Outer {}\n").unwrap();
    zip.finish().unwrap();
    let cancel = CancellationToken::new();
    assert!(h.mgr.library_source_location(jdt, sources, Pos::new(2, 7), &cancel).await.unwrap().is_some());
    let commands = s.commands_by_launch.lock().clone();
    let updates = commands.iter().filter(|(_, c)| c == "java.project.updateSourceAttachment").count();
    assert!(updates >= 2, "{commands:?}");
    assert!(commands.iter().all(|(launch, _)| *launch == 1), "{commands:?}");
    // Once that instance stopped, the running root's jdtls answers, as on `main`, rather than that one
    // being started again.
    let module =
        || h.mgr.servers().into_iter().find(|s| s.name == "jdtls" && s.root.as_ref() == h.root.join("app")).unwrap().id;
    h.mgr.stop(module()).await.unwrap();
    let before = s.commands_by_launch.lock().len();
    h.mgr.reload_virtual(jdt, "utf-8").await.unwrap();
    let reload = s.commands_by_launch.lock()[before..].to_vec();
    assert!(!reload.is_empty() && reload.iter().all(|(launch, _)| *launch == 2), "{reload:?}");
    assert_eq!(s.launches.load(Ordering::SeqCst), 2);
    // Stopped again and read meanwhile, the text comes from the root's jdtls, which is also asked
    // about the attachment, and then answers its commands: the stopped one stays down.
    h.mgr.stop(module()).await.unwrap();
    let before = s.commands_by_launch.lock().len();
    h.mgr.invalidate_library_archives(&HashSet::from([PathBuf::from("/m2/lib.jar")]));
    h.mgr.virtual_document(jdt).await.unwrap();
    h.mgr.reload_virtual(jdt, "gbk").await.unwrap();
    let read = s.commands_by_launch.lock()[before..].to_vec();
    assert!(!read.is_empty() && read.iter().all(|(launch, _)| *launch == 2), "{read:?}");
    assert_eq!(s.launches.load(Ordering::SeqCst), 2);
}

const SERVED_JDT: &str = "jdt://contents/lib.jar/p/Outer.java?=demo/%5C/m2%5C/lib.jar%3Cp%28Outer.class";

/// A module's jdtls served `SERVED_JDT`'s text, and the root's own jdtls runs as well; with the
/// module's instance.
async fn jdt_class_served_by_a_module() -> (Harness, Arc<MockState>, ServerId) {
    let mut caps = incremental_caps();
    caps["workspaceSymbolProvider"] = json!(true);
    caps["executeCommandProvider"]["commands"] = json!(["mock.run", "openidea.java.configuration"]);
    let h = harness_for(
        "java",
        "java",
        &[("java-analyzer", json!({"experimental":{"java-analyzer/classFile":true}})), ("jdtls", caps)],
        &["jdtls"],
    );
    h.launcher.state("java-analyzer").missing.store(true, Ordering::SeqCst);
    std::fs::create_dir_all(h.root.join("app/src")).unwrap();
    std::fs::write(h.root.join("app/mock.toml"), "").unwrap();
    h.open("app/src/App.java", "class App {}\n");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    let s = h.launcher.state("jdtls");
    let sources = h.root.join("lib-sources.jar");
    let mut zip = zip::ZipWriter::new(std::fs::File::create(&sources).unwrap());
    zip.start_file("p/Outer.java", zip::write::SimpleFileOptions::default()).unwrap();
    std::io::Write::write_all(&mut zip, b"package p;\n\nclass Outer {}\n").unwrap();
    zip.finish().unwrap();
    let encoding: Arc<Mutex<Option<String>>> = Arc::default();
    *s.responder.lock() = Some(Arc::new({
        let encoding = encoding.clone();
        move |_: &MockState, method: &str, params: &Value| match method {
            "java/classFileContents" => Some(json!("package p;\n\nclass Outer {}\n")),
            "workspace/symbol" => Some(
                json!([{"name":"Outer", "kind":5, "location":{"uri":SERVED_JDT,"range":{"start":{"line":0,"character":0},"end":{"line":0,"character":0}}}}]),
            ),
            "workspace/executeCommand" => match params["command"].as_str()? {
                "java.project.resolveSourceAttachment" => Some(json!({"attributes": {
                    "sourceAttachmentPath": sources,
                    "sourceAttachmentEncoding": encoding.lock().clone(),
                    "canEditEncoding": true,
                }})),
                "java.project.updateSourceAttachment" => {
                    *encoding.lock() =
                        params["arguments"][0]["attributes"]["sourceAttachmentEncoding"].as_str().map(str::to_owned);
                    Some(json!({ "errorMessage": null }))
                }
                _ => None,
            },
            _ => None,
        }
    }));
    h.mgr.virtual_document(SERVED_JDT).await.unwrap();
    h.open("Root.java", "class Root {}\n");
    eventually(|| h.statuses("jdtls").iter().filter(|s| **s == ServerStatus::Ready).count() == 2).await;
    let module =
        h.mgr.servers().into_iter().find(|s| s.name == "jdtls" && s.root.as_ref() == h.root.join("app")).unwrap().id;
    (h, s, module)
}

struct DocumentSync(Arc<LspManager>);
impl ide_workspace::documents::DocumentObserver for DocumentSync {
    fn closed(&self, doc: DocId, _: &Path) {
        self.0.did_close(doc);
    }
    fn virtual_opened(&self, info: &ide_workspace::DocumentInfo, provider: ServerId) {
        self.0.did_open_virtual_from(
            info.id,
            info.uri.as_deref().unwrap(),
            &info.language,
            info.version,
            &info.text,
            Some(provider),
        );
    }
    fn changed(
        &self,
        doc: DocId,
        _: &Path,
        version: u32,
        changes: &[ide_text::AppliedChange],
        full_text: &dyn Fn() -> String,
    ) {
        self.0.did_change(doc, version, changes, full_text);
    }
    fn virtual_reloaded(
        &self,
        doc: DocId,
        _: &Path,
        version: u32,
        changes: &[ide_text::AppliedChange],
        full_text: &dyn Fn() -> String,
        provider: ServerId,
    ) {
        self.0.did_reload_virtual(doc, version, changes, full_text, provider);
    }
}

fn jdt_documents(manager: &Arc<LspManager>) -> Arc<ide_workspace::Documents> {
    let documents =
        Arc::new(ide_workspace::Documents::new(Arc::new(ide_core::NullSink), Box::new(|_, _| LanguageId::new("java"))));
    documents.add_observer(Arc::new(DocumentSync(manager.clone())));
    let recovered = Arc::downgrade(&documents);
    manager.set_jdt_recovery_hook(Box::new(move |doc, content, replace| {
        let Some(documents) = recovered.upgrade() else { return };
        let vd = content.document;
        let _ = documents.replace_virtual_from_if(doc, &vd.text, &vd.encoding, vd.has_bom, content.provider, replace);
    }));
    documents
}

fn open_fetched_jdt(documents: &ide_workspace::Documents, content: ide_lsp::VirtualDocumentContent) -> DocId {
    let vd = content.document;
    documents
        .open_virtual_from(
            &vd.uri,
            vd.language_id,
            &vd.text,
            &vd.encoding,
            vd.has_bom,
            vd.can_reload_encoding,
            content.provider,
        )
        .unwrap()
        .id
}

#[tokio::test(flavor = "multi_thread")]
async fn jdt_reload_keeps_navigation_after_reenabling() {
    assert_jdt_orphan_recovers(false).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn jdt_reload_recovers_when_a_provider_retires_between_fetch_and_attach() {
    assert_jdt_orphan_recovers(true).await;
}

async fn assert_jdt_orphan_recovers(open_after_retirement: bool) {
    let h = harness_for("java", "java", &[("jdtls", incremental_caps())], &[]);
    let (source, _) = h.open("App.java", "class App {}");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    let documents = jdt_documents(&h.mgr);
    let state = h.launcher.state("jdtls");
    let initial_text = "package p;\nclass Outer { /* ORIGINAL */ }";
    let replacement_text = "package p;\nclass Outer { /* REPLACEMENT */ }";
    state.responses.lock().insert("java/classFileContents".into(), json!(initial_text));
    let initial = h.mgr.virtual_document_with_provider(SERVED_JDT).await.unwrap();
    let retired = initial.provider.unwrap();
    let mut fetched = Some(initial);
    let original_doc = if open_after_retirement {
        // The virtual open itself must recover when no source file brings up JDT LS.
        h.mgr.did_close(source);
        None
    } else {
        let doc = open_fetched_jdt(&documents, fetched.take().unwrap());
        h.mgr.hover(doc, Pos::new(1, 7), CancellationToken::new()).await.unwrap();
        assert_eq!(*state.hovers_by_launch.lock(), vec![1]);
        Some(doc)
    };

    let enabled = Arc::new(AtomicBool::new(false));
    h.mgr.set_servers_hook(Box::new({
        let enabled = enabled.clone();
        move |_, configured| if enabled.load(Ordering::SeqCst) { configured.to_vec() } else { Vec::new() }
    }));
    h.mgr.reconfigure().await;
    assert!(h.mgr.servers().is_empty());
    if let Some(doc) = original_doc {
        assert!(h.mgr.document_servers(doc).is_empty());
        assert_eq!(documents.snapshot(doc).unwrap().text, initial_text);
    }

    state.responses.lock().insert("java/classFileContents".into(), json!(replacement_text));
    enabled.store(true, Ordering::SeqCst);
    h.mgr.reconfigure().await;
    if open_after_retirement {
        assert!(h.mgr.servers().is_empty());
    }
    let doc = original_doc.unwrap_or_else(|| open_fetched_jdt(&documents, fetched.take().unwrap()));
    eventually(|| h.mgr.servers().iter().any(|s| s.id != retired && s.status == ServerStatus::Ready)).await;
    let replacement = h.mgr.servers().into_iter().find(|s| s.name == "jdtls").unwrap().id;

    eventually(|| h.mgr.document_servers(doc) == vec![replacement]).await;
    assert_eq!(documents.snapshot(doc).unwrap().text, replacement_text);
    h.mgr.hover(doc, Pos::new(1, 7), CancellationToken::new()).await.unwrap();
    assert_eq!(state.hovers_by_launch.lock().last(), Some(&2));
    assert_eq!(state.docs.lock().get(SERVED_JDT).map(String::as_str), Some(replacement_text));
}

#[tokio::test(flavor = "multi_thread")]
async fn jdt_reload_keeps_the_new_text_provider_when_the_old_module_restarts() {
    assert_jdt_reload_switches_open_document_provider(false, false).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn jdt_reload_can_switch_provider_without_a_text_edit() {
    assert_jdt_reload_switches_open_document_provider(true, false).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn jdt_reload_keeps_the_new_text_provider_after_archive_invalidation() {
    assert_jdt_reload_switches_open_document_provider(false, true).await;
}

async fn assert_jdt_reload_switches_open_document_provider(unchanged_text: bool, invalidate_archive: bool) {
    let (h, state, module) = jdt_class_served_by_a_module().await;
    let documents = jdt_documents(&h.mgr);
    let initial = h.mgr.virtual_document_with_provider(SERVED_JDT).await.unwrap();
    let original = initial.document;
    let doc = documents
        .open_virtual_from(
            SERVED_JDT,
            original.language_id,
            &original.text,
            &original.encoding,
            original.has_bom,
            true,
            initial.provider,
        )
        .unwrap()
        .id;
    assert_eq!(h.mgr.document_servers(doc), vec![module]);
    let root = h.mgr.servers().into_iter().find(|s| s.name == "jdtls" && s.root.as_ref() == h.root).unwrap().id;
    let root_sources = h.root.join("root-sources.jar");
    let mut zip = zip::ZipWriter::new(std::fs::File::create(&root_sources).unwrap());
    zip.start_file("p/Outer.java", zip::write::SimpleFileOptions::default()).unwrap();
    let root_source = if unchanged_text {
        original.text.as_str()
    } else {
        "package p;\nclass Outer { /* ROOT */\n    @Value(\"${demo.flag}\") String flag;\n}"
    };
    std::io::Write::write_all(&mut zip, root_source.as_bytes()).unwrap();
    zip.finish().unwrap();
    let module_sources = h.root.join("lib-sources.jar");
    let encodings = Mutex::new(HashMap::<usize, String>::new());
    let refreshed_source = root_source.to_owned();
    *state.responder.lock() = Some(Arc::new(move |s: &MockState, method: &str, params: &Value| {
        if method == "java/classFileContents" {
            return Some(json!(refreshed_source));
        }
        if method != "workspace/executeCommand" {
            return None;
        }
        let launch = s.commands_by_launch.lock().last().unwrap().0;
        match params["command"].as_str()? {
            "java.project.resolveSourceAttachment" => Some(json!({"attributes": {
                "sourceAttachmentPath": if launch == 2 { &root_sources } else { &module_sources },
                "sourceAttachmentEncoding": encodings.lock().get(&launch).cloned(),
                "canEditEncoding": true,
            }})),
            "java.project.updateSourceAttachment" => {
                let encoding = params["arguments"][0]["attributes"]["sourceAttachmentEncoding"].as_str()?;
                encodings.lock().insert(launch, encoding.to_owned());
                Some(json!({"errorMessage": null}))
            }
            "openidea.java.configuration" => Some(json!({"keys": [], "locations": []})),
            _ => None,
        }
    }));

    h.mgr.stop(module).await.unwrap();
    let opens = state.notified("textDocument/didOpen").len();
    let content = h.mgr.reload_virtual_with_provider(SERVED_JDT, "utf-8", Some(doc)).await.unwrap();
    let shown = content.document;
    assert_eq!(shown.text, root_source);
    if invalidate_archive {
        h.mgr.invalidate_library_archives(&[PathBuf::from("/m2/lib.jar")].into_iter().collect());
    }
    documents.replace_virtual_from(doc, &shown.text, &shown.encoding, shown.has_bom, content.provider).unwrap();
    h.open("app/src/Other.java", "class Other {}\n");
    eventually(|| {
        state.launches.load(Ordering::SeqCst) == 3 && h.statuses("jdtls").last() == Some(&ServerStatus::Ready)
    })
    .await;
    h.mgr.hover(doc, Pos::new(1, 7), CancellationToken::new()).await.unwrap();
    assert_eq!(*state.hovers_by_launch.lock(), vec![2]);
    assert!(
        state
            .notified("textDocument/didOpen")
            .iter()
            .skip(opens)
            .any(|p| p["textDocument"]["uri"] == SERVED_JDT && p["textDocument"]["text"] == root_source)
    );
    assert_eq!(h.mgr.document_servers(doc), vec![root]);
    let before = state.commands_by_launch.lock().len();
    let reloaded = h.mgr.reload_virtual_with_provider(SERVED_JDT, "gbk", Some(doc)).await.unwrap();
    let commands = state.commands_by_launch.lock()[before..].to_vec();
    assert_eq!(reloaded.document.text, root_source, "{commands:?}");
    assert_eq!(reloaded.provider, Some(root));
    assert!(!commands.is_empty() && commands.iter().all(|(launch, _)| *launch == 2), "{commands:?}");

    if invalidate_archive {
        let archives = [PathBuf::from("/m2/lib.jar")].into_iter().collect();
        h.mgr.invalidate_library_archives(&archives);
        let before = state.commands_by_launch.lock().len();
        h.mgr.goto(doc, Pos::new(1, 7), GotoKind::Definition).await.unwrap();
        assert_eq!(*state.definitions_by_launch.lock(), vec![2]);
        assert_eq!(
            &state.commands_by_launch.lock()[before..],
            &[(2, "openidea.java.methodReferenceDefinition".to_owned())]
        );
        let before = state.commands_by_launch.lock().len();
        h.mgr.goto(doc, Pos::new(2, 17), GotoKind::Definition).await.unwrap();
        assert!(state.commands_by_launch.lock()[before..].contains(&(2, "openidea.java.configuration".to_owned())));
        assert_eq!(*state.definitions_by_launch.lock(), vec![2, 2]);
        let before = state.commands_by_launch.lock().len();
        let requests_before = state.requests.lock().len();
        let cancel = CancellationToken::new();
        let sources = h.root.join("root-sources.jar");
        let location =
            h.mgr.library_source_location(SERVED_JDT, sources, Pos::new(1, 7), &cancel).await.unwrap().unwrap();
        assert_eq!(location.range.start, Pos::new(1, 6));
        assert!(!state.requests.lock()[requests_before..].iter().any(|(method, _)| method == "java/classFileContents"));
        assert_eq!(
            &state.commands_by_launch.lock()[before..],
            &[(2, "java.project.updateSourceAttachment".to_owned())]
        );

        let before = state.commands_by_launch.lock().len();
        h.mgr.java_refresh_archives(&[h.root.join("app/src/Other.java")], &archives).await.unwrap();
        let mut refresh = state.commands_by_launch.lock()[before..].to_vec();
        refresh.sort();
        assert_eq!(
            refresh,
            vec![(2, "openidea.java.refreshArchives".into()), (3, "openidea.java.refreshArchives".into())]
        );
        let refreshed = h.mgr.refresh_virtual(doc, SERVED_JDT).await.unwrap();
        assert_eq!(refreshed.provider, Some(root));
        assert_eq!(refreshed.document.text, root_source);
    }
}

/// When the jdtls that served a `jdt:` class cannot start again, its commands take the root's route,
/// and the class opens on the instance that last returned it.
#[tokio::test(flavor = "multi_thread")]
async fn jdt_class_commands_take_the_root_route_when_the_classs_jdtls_cannot_start() {
    let (h, s, module) = jdt_class_served_by_a_module().await;
    h.mgr.stop(module).await.unwrap();
    s.missing.store(true, Ordering::SeqCst);
    // A module source opened meanwhile tries to start it again.
    h.open("app/src/Other.java", "class Other {}\n");
    eventually(|| h.statuses("jdtls").contains(&ServerStatus::Missing)).await;
    // It still last returned the class: its commands take the root's route.
    let before = s.commands_by_launch.lock().len();
    h.mgr.reload_virtual(SERVED_JDT, "gbk").await.unwrap();
    let commands = s.commands_by_launch.lock()[before..].to_vec();
    assert!(!commands.is_empty() && commands.iter().all(|(launch, _)| *launch == 2), "{commands:?}");
    // Only the root's jdtls answers now, so it last returned the class.
    h.mgr.workspace_symbols("p.Outer", CancellationToken::new()).await.unwrap();
    // The class opens there (the module's instance cannot receive it), also once the instance that
    // gave up is stopped again.
    for stopped in [false, true] {
        if stopped {
            h.mgr.stop(module).await.unwrap();
        }
        s.docs.lock().clear();
        h.mgr.did_open_virtual(DocId::next(), SERVED_JDT, &h.lang, 0, "package p;\n\nclass Outer {}\n");
        eventually(|| s.docs.lock().contains_key(SERVED_JDT)).await;
    }
}

/// When the jdtls that served a `jdt:` class does not start in time while the root's jdtls was down
/// and has started again meanwhile, its commands take the root's route: Reload with Encoding waits
/// for it once, not once per command.
#[tokio::test]
async fn jdt_class_commands_take_the_root_route_when_the_classs_jdtls_is_not_ready_in_time() {
    let (h, s, module) = jdt_class_served_by_a_module().await;
    let root =
        h.mgr.servers().into_iter().find(|s| s.name == "jdtls" && s.root.as_ref() == h.root.as_path()).unwrap().id;
    h.mgr.stop(module).await.unwrap();
    h.mgr.stop(root).await.unwrap();
    tokio::time::pause();
    let gate = Arc::new(Gate::default());
    *s.initialize_gate.lock() = Some(gate.clone());
    let reload = tokio::spawn({
        let manager = h.mgr.clone();
        async move { manager.reload_virtual(SERVED_JDT, "gbk").await }
    });
    // The module's restart hangs in `initialize` (on a blocking thread: the paused clock stays).
    let deadline = std::time::Instant::now() + Duration::from_secs(30);
    while !gate.entered() && std::time::Instant::now() < deadline {
        tokio::task::yield_now().await;
        std::thread::sleep(Duration::from_millis(1));
    }
    assert!(gate.entered(), "the module's jdtls was not started again");
    // Meanwhile the root's jdtls starts again for a source at the root.
    h.open("Root.java", "class Root {}\n");
    let deadline = std::time::Instant::now() + Duration::from_secs(30);
    while s.launches.load(Ordering::SeqCst) < 4 || h.statuses("jdtls").last() != Some(&ServerStatus::Ready) {
        assert!(std::time::Instant::now() < deadline, "the root's jdtls did not start again");
        tokio::time::advance(Duration::from_millis(1)).await;
        std::thread::sleep(Duration::from_millis(1));
    }
    let before = s.commands_by_launch.lock().len();
    tokio::time::advance(Duration::from_secs(241)).await;
    // Time moves on as it would (timers fire on the next millisecond), but nowhere near another wait.
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    while !reload.is_finished() && std::time::Instant::now() < deadline {
        tokio::time::advance(Duration::from_millis(1)).await;
        std::thread::sleep(Duration::from_millis(1));
    }
    let finished = reload.is_finished();
    gate.open();
    assert!(finished, "Reload with Encoding waited again after the jdtls's startup time ran out");
    reload.await.unwrap().unwrap();
    let commands = s.commands_by_launch.lock()[before..].to_vec();
    assert!(!commands.is_empty() && commands.iter().all(|(launch, _)| *launch == 4), "{commands:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn class_file_opening_starts_java_analyzer_for_archive_classes() {
    const METHOD: &str = "java-analyzer/classFile";
    for with_jdtls in [false, true] {
        let mut servers = vec![("java-analyzer", json!({"experimental":{METHOD:true}}))];
        if with_jdtls {
            servers.insert(0, ("jdtls", incremental_caps()));
        }
        let h = harness_for("java", "java", &servers, &["java-analyzer"]);
        h.launcher.state("jdtls").missing.store(true, Ordering::SeqCst);
        let server = h.launcher.state("java-analyzer");
        let source = h.root.join("cache with spaces/p/Outer.java");
        server.respond(METHOD, json!({"uri":uri_of(&source)}));
        let archive = h.root.join("external Maven cache/lib.jar");
        let entry = "META-INF/versions/17/p/Outer$Inner.class";
        let path = PathBuf::from(format!("{}!/{entry}", archive.display()));
        let opened = h
            .mgr
            .java_class_file(&path, Some((archive.clone(), entry.into())), async {
                panic!("archive entries do not need the internal class name")
            })
            .await
            .unwrap();
        assert_eq!(Path::new(&opened), source);
        assert_eq!(server.requested(METHOD), [json!({"archive":uri_of(&archive), "entry":entry})]);
        assert!(server.requested("workspace/textDocumentContent").is_empty());
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn class_file_opening_routes_disk_classes_by_internal_name() {
    const METHOD: &str = "java-analyzer/classFile";
    let h = harness_for("java", "java", &[("java-analyzer", json!({"experimental":{METHOD:true}}))], &[]);
    let server = h.launcher.state("java-analyzer");
    let source = h.root.join("src/main/java/p/Outer.java");
    server.respond(METHOD, json!({"uri":uri_of(&source)}));
    let output = h.root.join("target/classes");
    let class = output.join("p/Outer$Inner.class");
    let moved = h.root.join("moved.class");
    let internal_name = || async { Ok("p/Outer$Inner".into()) };
    for path in [&class, &moved] {
        assert_eq!(Path::new(&h.mgr.java_class_file(path, None, internal_name()).await.unwrap()), source);
    }
    assert_eq!(
        server.requested(METHOD),
        [json!({"archive":uri_of(&output), "entry":"p/Outer$Inner.class"}), json!({"binaryName":"p.Outer$Inner"})]
    );
    server.respond(METHOD, Value::Null);
    assert_eq!(
        h.mgr.java_class_file(&class, None, internal_name()).await.unwrap_err().kind,
        ide_core::error::ErrorKind::NotFound
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn will_and_did_rename_files_honour_filters() {
    let mut caps = incremental_caps();
    caps["workspace"] = json!({ "fileOperations": {
        "willRename": { "filters": [
            { "scheme": "file", "pattern": { "glob": "**/*.mk", "matches": "file" } },
            { "scheme": "file", "pattern": { "glob": "**", "matches": "folder" } }
        ] },
        "didRename": { "filters": [{ "pattern": { "glob": "**/*.mk" } }] }
    }});
    let h = harness(&[("mock", caps)]);
    std::fs::create_dir_all(h.root.join("pkg")).unwrap();
    let util = h.root.join("pkg/util.mk");
    let main = h.root.join("main.mk");
    std::fs::write(&util, "fn util() {}\n").unwrap();
    std::fs::write(&main, "use pkg/util;\n").unwrap();
    let s = h.launcher.state("mock");
    let r = |l0: u32, c0: u32, l1: u32, c1: u32| json!({"start":{"line":l0,"character":c0},"end":{"line":l1,"character":c1}});
    s.respond(
        "workspace/willRenameFiles",
        json!({ "changes": { uri_of(&main): [{ "range": r(0,4,0,7), "newText": "lib" }] } }),
    );

    // Nothing open yet: the server is started for the moved file's language,
    // and the file is opened just for the request (tsserver needs a project).
    let to = h.root.join("lib/util.mk");
    let result =
        h.mgr.will_rename_files(&[(util.clone(), to.clone())], ide_core::CancellationToken::new()).await.unwrap();
    assert_eq!(result.servers, vec!["mock".to_owned()]);
    assert!(result.errors.is_empty());
    match &result.edit.files[..] {
        [FileEdit::Edit { path, edits, .. }] => {
            assert_eq!(path, &main);
            assert_eq!(edits[0].range, rng(0, 4, 0, 7));
            assert_eq!(edits[0].new_text, "lib");
        }
        other => panic!("unexpected edit {other:?}"),
    }
    let req = &s.requested("workspace/willRenameFiles")[0];
    assert_eq!(req["files"], json!([{ "oldUri": uri_of(&util), "newUri": uri_of(&to) }]));
    assert_eq!(s.notified("textDocument/didOpen")[0]["textDocument"]["uri"], uri_of(&util));
    eventually(|| !s.notified("textDocument/didClose").is_empty()).await;
    assert_eq!(s.notified("textDocument/didClose")[0]["textDocument"]["uri"], uri_of(&util));

    // Folders match the folder filter; files of other types match nothing.
    let dir_to = h.root.join("lib");
    h.mgr.will_rename_files(&[(h.root.join("pkg"), dir_to.clone())], ide_core::CancellationToken::new()).await.unwrap();
    assert_eq!(s.requested("workspace/willRenameFiles")[1]["files"][0]["newUri"], uri_of(&dir_to));
    let txt = h.root.join("notes.txt");
    std::fs::write(&txt, "x").unwrap();
    let none = h
        .mgr
        .will_rename_files(&[(txt.clone(), h.root.join("n.txt"))], ide_core::CancellationToken::new())
        .await
        .unwrap();
    assert!(none.servers.is_empty() && none.edit.files.is_empty());
    assert_eq!(s.requested("workspace/willRenameFiles").len(), 2);

    // didRenameFiles after the move, filtered the same way.
    std::fs::create_dir_all(h.root.join("lib")).unwrap();
    std::fs::rename(&util, &to).unwrap();
    std::fs::rename(&txt, h.root.join("n.txt")).unwrap();
    h.mgr.did_rename_files(&[(util.clone(), to.clone()), (txt, h.root.join("n.txt"))]);
    eventually(|| !s.notified("workspace/didRenameFiles").is_empty()).await;
    assert_eq!(
        s.notified("workspace/didRenameFiles")[0]["files"],
        json!([{ "oldUri": uri_of(&util), "newUri": uri_of(&to) }])
    );

    // Servers without fileOperations are never asked.
    let plain = harness(&[("plain", incremental_caps())]);
    let f = plain.root.join("a.mk");
    std::fs::write(&f, "x").unwrap();
    let r = plain
        .mgr
        .will_rename_files(&[(f.clone(), plain.root.join("b.mk"))], ide_core::CancellationToken::new())
        .await
        .unwrap();
    assert!(r.servers.is_empty());
    assert!(plain.launcher.state("plain").requested("workspace/willRenameFiles").is_empty());
    assert_eq!(
        s.requested("initialize")[0]["capabilities"]["workspace"]["fileOperations"],
        json!({ "dynamicRegistration": true, "willRename": true, "didRename": true })
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn will_rename_files_asks_tsserver_when_the_server_has_no_file_operations() {
    // vtsls: no `willRename` filters, but tsserver's `getEditsForFileRename` through its command.
    let mut caps = incremental_caps();
    caps["executeCommandProvider"] = json!({ "commands": ["typescript.tsserverRequest"] });
    let h = harness_configured("typescript", "ts", &[("vtsls", caps)], |cfg| cfg.tsserver_project = true);
    let money = h.root.join("money.ts");
    let index = h.root.join("index.ts");
    std::fs::write(&money, "export const one = 1;\n").unwrap();
    std::fs::write(&index, "import { one } from \"./money\";\n").unwrap();
    let s = h.launcher.state("vtsls");
    *s.responder.lock() = Some(Arc::new(move |_, method, p| {
        (method == "workspace/executeCommand" && p["arguments"][0] == "getEditsForFileRename").then(|| {
            json!({ "success": true, "body": [{ "fileName": p["arguments"][1]["oldFilePath"].as_str().unwrap().replace("money.ts", "index.ts"),
                "textChanges": [{ "start": { "line": 1, "offset": 22 }, "end": { "line": 1, "offset": 29 }, "newText": "./lib/money" }] }] })
        })
    }));
    let to = h.root.join("lib/money.ts");
    let result =
        h.mgr.will_rename_files(&[(money.clone(), to.clone())], ide_core::CancellationToken::new()).await.unwrap();
    assert_eq!(result.servers, vec!["vtsls".to_owned()]);
    assert!(result.errors.is_empty(), "{:?}", result.errors);
    match &result.edit.files[..] {
        [FileEdit::Edit { path, edits, version: None }] => {
            assert_eq!(path, &index);
            assert_eq!(edits[0].range, rng(0, 21, 0, 28));
            assert_eq!(edits[0].new_text, "./lib/money");
        }
        other => panic!("unexpected edit {other:?}"),
    }
    let asked = s.requested("workspace/executeCommand");
    let asked = asked.iter().find(|r| r["arguments"][0] == "getEditsForFileRename").unwrap();
    assert_eq!(asked["arguments"][1], json!({ "oldFilePath": money, "newFilePath": to }));
}

// ------------------------------------------------------------------ inspect code

struct InspectTestHost {
    mgr: Arc<LspManager>,
    lang: LanguageId,
}

impl ide_lsp::InspectHost for InspectTestHost {
    fn open(&self, path: &Path) -> ide_core::IdeResult<(DocId, bool)> {
        let text = std::fs::read_to_string(path).map_err(|e| ide_core::IdeError::internal(e.to_string()))?;
        let doc = DocId::next();
        self.mgr.did_open(doc, path, &self.lang, 1, &text);
        Ok((doc, false))
    }
    fn close(&self, doc: DocId) {
        self.mgr.did_close(doc);
    }
}

fn inspect_opts() -> ide_lsp::InspectOptions {
    ide_lsp::InspectOptions { concurrency: 2, timeout: Duration::from_secs(5), settle: Duration::from_millis(50) }
}

async fn inspect(h: &Harness, lang: &str, files: Vec<PathBuf>) -> Vec<(PathBuf, ide_lsp::FileInspection)> {
    let host = Arc::new(InspectTestHost { mgr: h.mgr.clone(), lang: LanguageId::new(lang) });
    let out = Mutex::new(Vec::new());
    h.mgr
        .inspect_files(host, files, inspect_opts(), ide_core::CancellationToken::new(), &|p, r| out.lock().push((p, r)))
        .await;
    let mut out = out.into_inner();
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out
}

#[tokio::test(flavor = "multi_thread")]
async fn inspect_waits_for_published_diagnostics_and_closes_files() {
    let h = harness(&[("mock", incremental_caps())]);
    let a = h.root.join("a.mk");
    let b = h.root.join("b.mk");
    std::fs::write(&a, "let unused = 1;\n").unwrap();
    std::fs::write(&b, "ok\n").unwrap();
    let s = h.launcher.state("mock");
    // The "server" publishes for every file it gets opened: one problem in a.mk, none in b.mk.
    let publisher = {
        let s = s.clone();
        let (a, b) = (a.clone(), b.clone());
        tokio::spawn(async move {
            let mut done = Vec::new();
            for _ in 0..500 {
                for open in s.notified("textDocument/didOpen") {
                    let uri = open["textDocument"]["uri"].as_str().unwrap().to_owned();
                    if done.contains(&uri) {
                        continue;
                    }
                    let diags = if uri == uri_of(&a) {
                        json!([{ "range": {"start":{"line":0,"character":4},"end":{"line":0,"character":10}},
                                 "severity": 2, "message": "unused variable" }])
                    } else {
                        assert_eq!(uri, uri_of(&b));
                        json!([])
                    };
                    s.peer()
                        .notify("textDocument/publishDiagnostics", json!({ "uri": uri, "diagnostics": diags }))
                        .unwrap();
                    done.push(uri);
                }
                if done.len() == 2 {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
    };
    let results = inspect(&h, "mock", vec![a.clone(), b.clone()]).await;
    publisher.await.unwrap();
    assert_eq!(results.len(), 2);
    match &results[0].1 {
        ide_lsp::FileInspection::Inspected(items) => {
            assert_eq!(items.len(), 1);
            assert_eq!(items[0].message, "unused variable");
            assert_eq!(items[0].severity, Severity::Warning);
            assert_eq!(items[0].source.as_deref(), Some("mock"));
            assert_eq!(items[0].range, rng(0, 4, 0, 10));
        }
        other => panic!("unexpected {other:?}"),
    }
    assert!(matches!(&results[1].1, ide_lsp::FileInspection::Inspected(items) if items.is_empty()));
    // Transient documents are closed again.
    eventually(|| s.notified("textDocument/didClose").len() == 2).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn inspect_pulls_diagnostics_when_the_server_supports_it() {
    let mut caps = incremental_caps();
    caps["diagnosticProvider"] = json!({ "interFileDependencies": false, "workspaceDiagnostics": false });
    let h = harness(&[("mock", caps)]);
    let a = h.root.join("a.mk");
    std::fs::write(&a, "x\n").unwrap();
    let s = h.launcher.state("mock");
    s.respond(
        "textDocument/diagnostic",
        json!({ "kind": "full", "items": [{ "range": {"start":{"line":0,"character":0},"end":{"line":0,"character":1}},
                                           "severity": 1, "message": "bad x", "source": "mockc" }] }),
    );
    let results = inspect(&h, "mock", vec![a.clone()]).await;
    match &results[0].1 {
        ide_lsp::FileInspection::Inspected(items) => {
            assert_eq!(items.len(), 1);
            assert_eq!(items[0].severity, Severity::Error);
            assert_eq!(items[0].source.as_deref(), Some("mockc"));
        }
        other => panic!("unexpected {other:?}"),
    }
    assert_eq!(s.requested("textDocument/diagnostic")[0]["textDocument"]["uri"], json!(uri_of(&a)));
}

#[tokio::test(flavor = "multi_thread")]
async fn inspect_reports_files_without_a_server() {
    let h = harness(&[("mock", incremental_caps())]);
    let txt = h.root.join("notes.txt");
    std::fs::write(&txt, "hello\n").unwrap();
    assert!(!h.mgr.serves_path(&txt));
    assert!(h.mgr.serves_path(&h.root.join("a.mk")));
    let results = inspect(&h, "plaintext", vec![txt]).await;
    assert!(matches!(results[0].1, ide_lsp::FileInspection::NoServer));
}

#[tokio::test(flavor = "multi_thread")]
async fn css_family_configuration_returns_default_objects() {
    for language in ["css", "scss", "less"] {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_path_buf();
        let registry = Arc::new(LanguageRegistry::load(None).unwrap());
        let launcher = Arc::new(MockLauncher::default());
        let state = launcher.state("vscode-css-language-server");
        *state.caps.lock() = incremental_caps();
        let mgr = LspManager::with_launcher(root.clone(), registry, Arc::new(|_| {}), launcher);
        let path = root.join(format!("a.{language}"));
        let text = ".qa { colr: red; }";
        std::fs::write(&path, text).unwrap();
        mgr.did_open(DocId::next(), &path, &LanguageId::new(language), 1, text);
        eventually(|| !state.notified("textDocument/didOpen").is_empty()).await;
        let reply: Value = state
            .peer()
            .request(
                "workspace/configuration",
                json!({ "items": [
            { "section": "css", "scopeUri": uri_of(&path) },
            { "section": "scss", "scopeUri": uri_of(&path) },
            { "section": "less", "scopeUri": uri_of(&path) },
            { "section": "unknown" }
        ] }),
                None,
            )
            .await
            .unwrap();
        assert_eq!(reply, json!([{}, {}, {}, null]), "{language}");
        assert_eq!(state.requested("initialize")[0]["initializationOptions"]["provideFormatter"], true);
    }
}

// ------------------------------------------------------------------ references beyond the analysis scope

const WORD: &str = "target";

/// Locations of [`WORD`] in `text` (ASCII, so UTF-16 columns are byte offsets).
fn occurrences(uri: &str, text: &str) -> Vec<Value> {
    let mut out = Vec::new();
    for (line, l) in text.lines().enumerate() {
        for (col, _) in l.match_indices(WORD) {
            let end = col + WORD.len();
            out.push(json!({ "uri": uri, "range": {
                "start": { "line": line, "character": col }, "end": { "line": line, "character": end } } }));
        }
    }
    out
}

/// A server that only analyses its open documents (minus `blind` URIs), like
/// Pyright for files outside its `include`.
fn open_files_only(blind: Vec<String>) -> Responder {
    Arc::new(move |s, method, params| {
        let docs: Vec<(String, String)> =
            s.docs.lock().iter().filter(|(u, _)| !blind.contains(u)).map(|(u, t)| (u.clone(), t.clone())).collect();
        let locs = || docs.iter().flat_map(|(u, t)| occurrences(u, t));
        match method {
            "textDocument/references" => Some(Value::Array(locs().collect())),
            "textDocument/rename" => {
                let mut changes = serde_json::Map::new();
                for loc in locs() {
                    let edits = changes.entry(loc["uri"].as_str().unwrap()).or_insert_with(|| json!([]));
                    edits.as_array_mut().unwrap().push(json!({ "range": loc["range"], "newText": "renamed" }));
                }
                Some(json!({ "changes": changes }))
            }
            "textDocument/prepareCallHierarchy" => {
                let uri = &params["textDocument"]["uri"];
                let at = json!({ "start": { "line": 0, "character": 0 }, "end": { "line": 0, "character": 1 } });
                Some(json!([{ "name": WORD, "kind": 12, "uri": uri, "range": at, "selectionRange": at }]))
            }
            "callHierarchy/incomingCalls" => Some(Value::Array(
                locs()
                    .map(|l| {
                        let from = json!({ "name": "caller", "kind": 12, "uri": l["uri"], "range": l["range"], "selectionRange": l["range"] });
                        json!({ "from": from, "fromRanges": [l["range"]] })
                    })
                    .collect(),
            )),
            _ => None,
        }
    })
}

/// Candidate files: those directly under the root that contain the word; records the queries.
fn grep_candidates(h: &Harness) -> Arc<Mutex<Vec<ide_lsp::CandidateQuery>>> {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let log = seen.clone();
    h.mgr.set_candidates_hook(Box::new(move |q, _| {
        log.lock().push(q.clone());
        let mut files: Vec<PathBuf> = std::fs::read_dir(&q.root)
            .unwrap()
            .flatten()
            .map(|e| e.path())
            .filter(|p| std::fs::read_to_string(p).is_ok_and(|t| t.contains(&q.word)))
            .collect();
        files.sort();
        ide_lsp::CandidateFiles { files, limit_hit: false }
    }));
    seen
}

fn uris(params: &[Value]) -> Vec<String> {
    params.iter().map(|p| p["textDocument"]["uri"].as_str().unwrap().to_owned()).collect()
}

fn diagnostics_for(h: &Harness, path: &Path) -> usize {
    h.events.lock().iter().filter(|e| matches!(e, IdeEvent::Diagnostics { path: p, .. } if p == path)).count()
}

fn scope_harness() -> (Harness, Arc<MockState>) {
    let h = harness(&[("mock", incremental_caps())]);
    let s = h.launcher.state("mock");
    *s.responder.lock() = Some(open_files_only(vec![]));
    (h, s)
}

#[tokio::test(flavor = "multi_thread")]
async fn indexed_sources_are_not_widened_but_outside_callers_are() {
    for classified in [false, true] {
        for outside in [false, true] {
            let mut caps = incremental_caps();
            caps["executeCommandProvider"]["commands"] = if classified {
                json!(["openidea.workspace.coveredFiles", "openidea.java.usages"])
            } else {
                json!(["openidea.workspace.coveredFiles"])
            };
            let h = harness_for("java", "java", &[("jdtls", caps)], &[]);
            let s = h.launcher.state("jdtls");
            let caller = h.root.join("Caller.java");
            let decoy = h.root.join("Unrelated.java");
            let extra = h.root.join("Outside.java");
            std::fs::write(&caller, "target();").unwrap();
            std::fs::write(&decoy, "target").unwrap();
            if outside {
                std::fs::write(&extra, "target();").unwrap();
            }
            let covered = vec![uri_of(&caller), uri_of(&decoy)];
            let indexed = uri_of(&caller);
            *s.responder.lock() = Some(Arc::new(move |s, method, params| {
                if method == "workspace/executeCommand" && params["command"] == "openidea.workspace.coveredFiles" {
                    return Some(json!(covered));
                }
                let model = MockState::default();
                *model.docs.lock() = s.docs.lock().clone();
                model.docs.lock().insert(indexed.clone(), "target();".into());
                let responder = open_files_only(vec![]);
                if method == "workspace/executeCommand" && params["command"] == "openidea.java.usages" {
                    let refs = responder(&model, "textDocument/references", params).unwrap();
                    return Some(Value::Array(
                        refs.as_array()
                            .unwrap()
                            .iter()
                            .map(|location| json!({ "location": location, "kind": "unknown", "access": "read" }))
                            .collect(),
                    ));
                }
                responder(&model, method, params)
            }));
            grep_candidates(&h);
            let (doc, _) = h.open("Target.java", "def target\n");
            h.wait_status("jdtls", ServerStatus::Ready).await;
            let refs = h
                .mgr
                .references_streaming(doc, Pos::new(0, 5), true, true, false, Default::default(), None)
                .await
                .unwrap();
            assert!(refs.locations.iter().any(|l| l.path == caller));
            assert_eq!(refs.locations.iter().any(|l| l.path == extra), outside);
            assert_eq!(refs.incomplete, None);
            let calls = h
                .mgr
                .call_hierarchy(doc, Pos::new(0, 5), HierarchyDirection::Incoming, Default::default())
                .await
                .unwrap();
            assert!(calls.items.iter().any(|i| i.path == caller));
            assert_eq!(calls.items.iter().any(|i| i.path == extra), outside);
            assert_eq!(calls.incomplete, None);
            let rounds = if outside { 2 } else { 1 };
            assert_eq!(s.requested("callHierarchy/incomingCalls").len(), rounds);
            if classified {
                assert_eq!(
                    s.requested("workspace/executeCommand")
                        .iter()
                        .filter(|p| p["command"] == "openidea.java.usages")
                        .count(),
                    rounds
                );
                assert_eq!(refs.classified.len(), refs.locations.len());
            } else {
                assert_eq!(s.requested("textDocument/references").len(), rounds);
            }
            eventually(|| s.docs.lock().len() == 1).await;
            let opened = uris(&s.notified("textDocument/didOpen"));
            assert!(!opened.contains(&uri_of(&caller)));
            assert!(!opened.contains(&uri_of(&decoy)));
            assert_eq!(opened.contains(&uri_of(&extra)), outside);
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn vtsls_project_info_skips_covered_files_during_widening() {
    for outside in [false, true] {
        let mut caps = incremental_caps();
        caps["executeCommandProvider"]["commands"] = json!(["typescript.tsserverRequest"]);
        let h = harness_configured("typescript", "ts", &[("vtsls", caps)], |cfg| cfg.tsserver_project = true);
        let s = h.launcher.state("vtsls");
        std::fs::write(h.root.join("tsconfig.json"), "{}").unwrap();
        let caller = h.root.join("caller.ts");
        let decoy = h.root.join("decoy.ts");
        let extra = h.root.join("outside.ts");
        std::fs::write(&caller, "target();").unwrap();
        std::fs::write(&decoy, "// target comment").unwrap();
        if outside {
            std::fs::write(&extra, "target();").unwrap();
        }
        let target_file = h.root.join("target.ts");
        let file_names = vec![
            target_file.to_string_lossy().into_owned(),
            caller.to_string_lossy().into_owned(),
            decoy.to_string_lossy().into_owned(),
        ];
        let indexed = uri_of(&caller);
        *s.responder.lock() = Some(Arc::new(move |s, method, params| {
            if method == "workspace/executeCommand"
                && params["command"] == "typescript.tsserverRequest"
                && params["arguments"][0] == "projectInfo"
            {
                return Some(json!({ "success": true, "body": { "fileNames": file_names } }));
            }
            let model = MockState::default();
            *model.docs.lock() = s.docs.lock().clone();
            model.docs.lock().insert(indexed.clone(), "target();".into());
            open_files_only(vec![])(&model, method, params)
        }));
        grep_candidates(&h);
        let (doc, _) = h.open("target.ts", "function target() {}\n");
        h.wait_status("vtsls", ServerStatus::Ready).await;
        let refs = h
            .mgr
            .references_streaming(doc, Pos::new(0, 10), true, true, false, Default::default(), None)
            .await
            .unwrap();
        assert!(refs.locations.iter().any(|l| l.path == caller));
        assert_eq!(refs.locations.iter().any(|l| l.path == extra), outside);
        assert_eq!(refs.incomplete, None);
        assert_eq!(s.requested("textDocument/references").len(), if outside { 2 } else { 1 });
        eventually(|| s.docs.lock().len() == 1).await;
        let opened = uris(&s.notified("textDocument/didOpen"));
        assert!(!opened.contains(&uri_of(&caller)));
        assert!(!opened.contains(&uri_of(&decoy)));
        assert_eq!(opened.contains(&uri_of(&extra)), outside);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn vue_server_reuses_companion_vtsls_project_info_during_widening() {
    let vue_caps = incremental_caps();
    let mut vtsls_caps = incremental_caps();
    vtsls_caps["executeCommandProvider"]["commands"] = json!(["typescript.tsserverRequest"]);
    let h = harness_configured("vue", "vue", &[("vue-language-server", vue_caps), ("vtsls", vtsls_caps)], |cfg| {
        cfg.tsserver_project = cfg.name == "vtsls"
    });
    let vue = h.launcher.state("vue-language-server");
    let vtsls = h.launcher.state("vtsls");
    std::fs::write(h.root.join("tsconfig.json"), "{}").unwrap();
    let decoy = h.root.join("Other.vue");
    std::fs::write(&decoy, "<template>target</template>").unwrap();
    let app = h.root.join("App.vue");
    let file_names = vec![app.to_string_lossy().into_owned(), decoy.to_string_lossy().into_owned()];
    *vue.responder.lock() = Some(open_files_only(vec![]));
    *vtsls.responder.lock() = Some(Arc::new(move |s, method, params| {
        if method == "workspace/executeCommand"
            && params["command"] == "typescript.tsserverRequest"
            && params["arguments"][0] == "projectInfo"
        {
            return Some(json!({ "success": true, "body": { "fileNames": file_names } }));
        }
        open_files_only(vec![])(s, method, params)
    }));
    grep_candidates(&h);
    let (doc, _) = h.open("App.vue", "<script>const target = 1;</script>\n");
    h.wait_status("vue-language-server", ServerStatus::Ready).await;
    h.wait_status("vtsls", ServerStatus::Ready).await;
    let refs =
        h.mgr.references_streaming(doc, Pos::new(0, 15), true, true, false, Default::default(), None).await.unwrap();
    assert_eq!(refs.incomplete, None);
    assert_eq!(vue.requested("textDocument/references").len(), 1);
    assert_eq!(vtsls.requested("textDocument/references").len(), 1);
    assert!(!uris(&vue.notified("textDocument/didOpen")).contains(&uri_of(&decoy)));
    assert!(!uris(&vtsls.notified("textDocument/didOpen")).contains(&uri_of(&decoy)));
}

#[tokio::test(flavor = "multi_thread")]
async fn unavailable_scope_capability_keeps_widening_and_incomplete_signals() {
    for response in [json!(null), json!([false]), json!([])] {
        let mut caps = incremental_caps();
        caps["executeCommandProvider"]["commands"] = json!(["openidea.workspace.coveredFiles"]);
        let h = harness(&[("mock", caps)]);
        let s = h.launcher.state("mock");
        *s.responder.lock() = Some(open_files_only(vec![]));
        s.respond("workspace/executeCommand", response);
        h.mgr.set_candidates_hook(Box::new(|q, _| ide_lsp::CandidateFiles {
            files: vec![q.root.join("b.mk")],
            limit_hit: true,
        }));
        std::fs::write(h.root.join("b.mk"), "target\n").unwrap();
        let (doc, _) = h.open("a.mk", "def target\n");
        h.wait_status("mock", ServerStatus::Ready).await;
        expect_all(incomplete_reports(&h, doc).await, Some(ReferencesIncomplete::TooManyFiles));
        assert_eq!(s.requested("textDocument/references").len(), 2);
        assert_eq!(s.requested("callHierarchy/incomingCalls").len(), 2);
    }
}

/// A common name is mentioned by more files than a search opens, but a server that reports its
/// analysis scope already covers most of them: only those beyond it count toward the limit.
#[tokio::test(flavor = "multi_thread")]
async fn covered_candidates_do_not_count_toward_the_open_limit() {
    for covers_all in [true, false] {
        let mut caps = incremental_caps();
        caps["executeCommandProvider"]["commands"] = json!(["openidea.workspace.coveredFiles"]);
        let h = harness(&[("mock", caps)]);
        let s = h.launcher.state("mock");
        let files: Vec<PathBuf> = (0..ide_lsp::MAX_CANDIDATES + 100)
            .map(|i| {
                let path = h.root.join(format!("f{i:03}.mk"));
                std::fs::write(&path, "target\n").unwrap();
                path
            })
            .collect();
        let covered: Vec<String> = if covers_all { files.iter().map(|f| uri_of(f)).collect() } else { vec![] };
        let responder = open_files_only(vec![]);
        *s.responder.lock() = Some(Arc::new(move |s, method, params| {
            if method == "workspace/executeCommand" {
                return Some(json!(covered));
            }
            responder(s, method, params)
        }));
        let seen = grep_candidates(&h);
        let (doc, _) = h.open("a.mk", "def target\n");
        h.wait_status("mock", ServerStatus::Ready).await;
        let refs =
            h.mgr.references_streaming(doc, Pos::new(0, 5), true, true, true, Default::default(), None).await.unwrap();
        assert!(seen.lock().iter().all(|q| q.limit > ide_lsp::MAX_CANDIDATES));
        let opened = s.notified("textDocument/didOpen").len() - 1;
        if covers_all {
            assert_eq!(refs.incomplete, None);
            assert_eq!(opened, 0);
            assert_eq!(s.requested("textDocument/references").len(), 1);
        } else {
            assert_eq!(refs.incomplete, Some(ReferencesIncomplete::TooManyFiles));
            assert_eq!(opened, ide_lsp::MAX_CANDIDATES);
        }
    }
}

/// Find Usages in Go: gopls's document highlights, asked once per file, tell which references
/// write the symbol. A file it doesn't answer for keeps its usages, unclassified.
#[tokio::test(flavor = "multi_thread")]
async fn go_usages_are_classified_by_document_highlights() {
    let mut caps = incremental_caps();
    caps["documentHighlightProvider"] = json!(true);
    let h = harness_for("go", "go", &[("gopls", caps)], &[]);
    let other = h.root.join("other.go");
    let silent = h.root.join("silent.go");
    std::fs::write(&other, "package a\n\nvar _ = port\n").unwrap();
    std::fs::write(&silent, "package a\n\nvar _ = port\n").unwrap();
    let (doc, path) = h.open("a.go", "package a\n\nvar port = 1\n\nfunc f() { port = port }\n");
    h.wait_status("gopls", ServerStatus::Ready).await;
    let s = h.launcher.state("gopls");
    let r = |line: u32, col: u32| json!({ "start": { "line": line, "character": col }, "end": { "line": line, "character": col + 4 } });
    let (main_uri, other_uri) = (uri_of(&path), uri_of(&other));
    s.respond(
        "textDocument/references",
        json!([
            { "uri": main_uri, "range": r(4, 11) },
            { "uri": main_uri, "range": r(4, 18) },
            { "uri": other_uri, "range": r(2, 8) },
            { "uri": uri_of(&silent), "range": r(2, 8) },
        ]),
    );
    let written = Arc::new(AtomicBool::new(true));
    *s.responder.lock() = Some(Arc::new({
        let written = written.clone();
        move |_, method, params| {
            if method != "textDocument/documentHighlight" {
                return None;
            }
            let uri = params["textDocument"]["uri"].as_str().unwrap();
            let write = if written.load(Ordering::SeqCst) { 3 } else { 2 };
            Some(if uri == main_uri {
                json!([
                    { "range": r(2, 4), "kind": 3 },
                    { "range": r(4, 11), "kind": write },
                    { "range": r(4, 18), "kind": 2 },
                ])
            } else if uri == other_uri {
                json!([{ "range": r(2, 8), "kind": 2 }])
            } else {
                Value::Null
            })
        }
    }));
    let usages = || h.mgr.references_streaming(doc, Pos::new(4, 12), false, true, true, Default::default(), None);

    let refs = usages().await.unwrap();
    assert_eq!(refs.locations.len(), 4);
    assert_eq!(
        refs.classified.iter().map(|c| &c.location).collect::<Vec<_>>(),
        refs.locations.iter().collect::<Vec<_>>()
    );
    let access = |path: &Path, line, col| {
        let hit =
            refs.classified.iter().find(|c| *c.location.path == *path && c.location.range.start == Pos::new(line, col));
        format!("{:?}", hit.unwrap().access.as_ref().unwrap())
    };
    assert_eq!(access(&path, 4, 11), "Write");
    assert_eq!(access(&path, 4, 18), "Read");
    assert_eq!(access(&other, 2, 8), "Read");
    assert_eq!(access(&silent, 2, 8), "Unknown");
    assert_eq!(s.requested("textDocument/documentHighlight").len(), 3);

    // Nothing written, as for a function: there is nothing to filter by.
    written.store(false, Ordering::SeqCst);
    assert!(usages().await.unwrap().classified.is_empty());
}

/// Files under the directories a server analyses fully are not read to find candidates.
#[tokio::test(flavor = "multi_thread")]
async fn candidates_skip_the_directories_the_server_covers() {
    for (commands, reported) in [
        (json!(["openidea.workspace.coveredFiles", "openidea.workspace.coveredRoots"]), json!(["src"])),
        // Java's own URI form, as java-usages sends it: `file:/p/src`.
        (json!(["openidea.workspace.coveredFiles", "openidea.workspace.coveredRoots"]), json!(["java"])),
        (json!(["openidea.workspace.coveredFiles", "openidea.workspace.coveredRoots"]), json!(null)),
        (json!(["openidea.workspace.coveredFiles"]), json!(["src"])),
    ] {
        let mut caps = incremental_caps();
        caps["executeCommandProvider"]["commands"] = commands.clone();
        let h = harness(&[("mock", caps)]);
        let s = h.launcher.state("mock");
        let src = h.root.join("src");
        let uri = |style: &Value| match style.as_str() {
            Some("java") => format!("file:{}", uri_of(&src).strip_prefix("file://").unwrap()),
            _ => uri_of(&src),
        };
        let roots = reported.as_array().map(|r| r.iter().map(|style| json!(uri(style))).collect::<Vec<_>>());
        let responder = open_files_only(vec![]);
        *s.responder.lock() = Some(Arc::new(move |s, method, params| {
            if method == "workspace/executeCommand" {
                return Some(match params["command"].as_str() {
                    Some("openidea.workspace.coveredRoots") => roots.clone().map_or(json!(null), Value::Array),
                    _ => json!([]),
                });
            }
            responder(s, method, params)
        }));
        let seen = grep_candidates(&h);
        let (doc, _) = h.open("a.mk", "def target\n");
        h.wait_status("mock", ServerStatus::Ready).await;
        h.mgr.references_streaming(doc, Pos::new(0, 5), true, true, true, Default::default(), None).await.unwrap();
        let skipped: Vec<Vec<PathBuf>> = seen.lock().iter().map(|q| q.skip.clone()).collect();
        let expected = if commands.as_array().unwrap().len() == 2 && reported.is_array() { vec![src] } else { vec![] };
        assert_eq!(skipped, vec![expected], "{commands} {reported}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn references_stream_before_candidate_discovery_finishes() {
    for cancel_after_first in [false, true] {
        let (h, s) = scope_harness();
        let (doc, a) = h.open("a.mk", "def target\n");
        let b = h.root.join("b.mk");
        std::fs::write(&b, "call target\n").unwrap();
        h.wait_status("mock", ServerStatus::Ready).await;
        eventually(|| s.docs.lock().len() == 1).await;

        // The candidate scan can finish only after the first answer reaches the caller.
        let (release, wait) = std::sync::mpsc::channel();
        let wait = Mutex::new(Some(wait));
        h.mgr.set_candidates_hook(Box::new(move |q, _| {
            let _ = wait.lock().take().unwrap().recv_timeout(Duration::from_secs(5));
            ide_lsp::CandidateFiles { files: vec![q.root.join("b.mk")], limit_hit: false }
        }));
        let cancel = CancellationToken::new();
        let release = Mutex::new(Some(release));
        let shown = |refs: References| {
            assert_eq!(refs.locations.len(), 1);
            assert_eq!(refs.locations[0].path.to_path_buf(), a);
            if cancel_after_first {
                cancel.cancel();
            }
            release.lock().take().expect("duplicate first batch").send(()).expect("candidate scan already finished");
        };
        let result =
            h.mgr.references_streaming(doc, Pos::new(0, 5), true, true, true, cancel.clone(), Some(&shown)).await;
        assert!(release.lock().is_none());
        if cancel_after_first {
            assert_eq!(result.unwrap_err().kind, ide_core::error::ErrorKind::Cancelled);
            assert_eq!(s.requested("textDocument/references").len(), 1);
            assert_eq!(s.notified("textDocument/didOpen").len(), 1);
        } else {
            let refs = result.unwrap();
            let mut paths: Vec<_> = refs.locations.iter().map(|l| l.path.to_path_buf()).collect();
            paths.sort();
            assert_eq!(paths, [a, b]);
            assert_eq!(refs.incomplete, None);
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn references_stream_only_the_retry_when_indexing_replaces_virtual_results() {
    let (h, s) = scope_harness();
    grep_candidates(&h);
    let (doc, path) = h.open("a.mk", "def target\n");
    h.wait_status("mock", ServerStatus::Ready).await;
    let peer = s.peer();
    peer.notify("$/progress", json!({ "token": "idx", "value": { "kind": "begin", "title": "Indexing" } })).unwrap();
    h.wait_status("mock", ServerStatus::Busy).await;
    // A virtual location is displayable but doesn't cover any workspace file, so the query retries.
    let first = AtomicBool::new(true);
    *s.responder.lock() = Some(Arc::new(move |_, method, _| {
        if method != "textDocument/references" {
            return None;
        }
        if first.swap(false, Ordering::SeqCst) {
            peer.notify("$/progress", json!({ "token": "idx", "value": { "kind": "end" } })).unwrap();
            Some(json!(occurrences("jdt://contents/lib/Temporary.class", WORD)))
        } else {
            Some(json!(occurrences(&uri_of(&path), "def target\n")))
        }
    }));
    let partials = Mutex::new(Vec::new());
    let shown = |refs: References| partials.lock().push(refs.locations);
    let refs = h
        .mgr
        .references_streaming(doc, Pos::new(0, 5), true, true, true, Default::default(), Some(&shown))
        .await
        .unwrap();
    assert_eq!(s.requested("textDocument/references").len(), 2);
    assert_eq!(refs.locations.len(), 1);
    assert!(refs.locations[0].uri.is_none());
    assert_eq!(*partials.lock(), [refs.locations]);
}

#[tokio::test(flavor = "multi_thread")]
async fn references_open_unopened_files_that_mention_the_name() {
    let (h, s) = scope_harness();
    let seen = grep_candidates(&h);
    let b = h.root.join("b.mk");
    let c = h.root.join("c.mk");
    std::fs::write(&b, "call target\n").unwrap();
    std::fs::write(&c, "nothing here\n").unwrap();
    let (doc, a) = h.open("a.mk", "def target\n");
    let (_, d) = h.open("d.mk", "use target\n");
    h.wait_status("mock", ServerStatus::Ready).await;
    eventually(|| s.docs.lock().len() == 2).await;

    let partial = Mutex::new(Vec::new());
    let shown = |found: ide_lsp::types::References| {
        let mut paths: Vec<PathBuf> = found.locations.iter().map(|l| l.path.to_path_buf()).collect();
        paths.sort();
        partial.lock().push(paths);
    };
    let refs = h
        .mgr
        .references_streaming(doc, Pos::new(0, 5), true, true, true, Default::default(), Some(&shown))
        .await
        .unwrap();
    let mut paths: Vec<PathBuf> = refs.locations.iter().map(|l| l.path.to_path_buf()).collect();
    paths.sort();
    assert_eq!(paths, vec![a.clone(), b.clone(), d.clone()]);
    assert_eq!(refs.incomplete, None);
    // What the server found in the open files is shown before the candidate files are searched.
    assert_eq!(*partial.lock(), vec![vec![a.clone(), d.clone()]]);

    let q = seen.lock()[0].clone();
    assert_eq!((q.word.as_str(), q.root.as_path(), q.limit), (WORD, h.root.as_path(), ide_lsp::MAX_CANDIDATES));
    assert_eq!(q.languages, vec![h.lang.clone()]);

    // Only the unopened candidate was opened (from disk), then closed again.
    let opens = s.notified("textDocument/didOpen");
    let temp: Vec<&Value> = opens.iter().filter(|p| p["textDocument"]["uri"] == uri_of(&b)).collect();
    assert_eq!(temp.len(), 1);
    assert_eq!(temp[0]["textDocument"]["version"], 0);
    assert_eq!(temp[0]["textDocument"]["text"], "call target\n");
    assert!(!uris(&opens).contains(&uri_of(&c)));
    assert_eq!(uris(&opens).iter().filter(|u| **u == uri_of(&d)).count(), 1);
    eventually(|| uris(&s.notified("textDocument/didClose")) == vec![uri_of(&b)]).await;
    assert_eq!(s.requested("textDocument/references").len(), 2);
    assert_eq!(s.docs.lock().len(), 2);

    // When every candidate file is already in the answer, no second request is made.
    std::fs::remove_file(&b).unwrap();
    h.mgr.references_streaming(doc, Pos::new(0, 5), true, true, true, Default::default(), None).await.unwrap();
    assert_eq!(s.requested("textDocument/references").len(), 3);

    // Without project_wide only the server's scope counts: no project search.
    std::fs::write(&b, "call target\n").unwrap();
    let refs =
        h.mgr.references_streaming(doc, Pos::new(0, 5), true, false, true, Default::default(), None).await.unwrap();
    assert_eq!(refs.locations.len(), 2);
    assert_eq!(seen.lock().len(), 2);
}

/// A Go project: the module at the root, `tools` replacing it with `../` and `other` requiring a
/// published copy. The mock answers a definition in `tools` like gopls in that module's view.
fn go_modules_harness() -> (Harness, Arc<MockState>, PathBuf, PathBuf, PathBuf, PathBuf) {
    let h = harness_for("go", "go", &[("gopls", incremental_caps())], &[]);
    let s = h.launcher.state("gopls");
    let write = |rel: &str, text: &str| {
        let path = h.root.join(rel);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, text).unwrap();
        path
    };
    write("go.mod", "module example.com/app\n");
    write("tools/go.mod", "module example.com/tools\n\nreplace example.com/app => ../\n");
    write("other/go.mod", "module example.com/other\n\nrequire example.com/app v1.0.0\n");
    let same = write("same.go", "package app\nvar x = New()\n");
    // Line 1 uses the declaration; line 2 is a local `New` of the tools module.
    let tools = write("tools/gen.go", "package tools\nvar a = app.New()\nfunc New() {}\n");
    write("other/o.go", "package other\nvar b = app.New()\n");
    // Built for plan9 only: outside gopls' default view of the root module.
    let plan9 = write("boot_plan9.go", "package app\nfunc boot() { New() }\n");
    let decl = h.root.join("a.go");
    let candidates = vec![same.clone(), tools.clone(), h.root.join("other/o.go"), plan9.clone()];
    h.mgr.set_candidates_hook(Box::new(move |_, _| ide_lsp::CandidateFiles {
        files: candidates.clone(),
        limit_hit: false,
    }));
    let at = |line: u32, col: u32| json!({ "start": { "line": line, "character": col }, "end": { "line": line, "character": col + 3 } });
    let (decl_uri, same_uri, tools_uri, plan9_uri) = (uri_of(&decl), uri_of(&same), uri_of(&tools), uri_of(&plan9));
    let span = |line: u32, from: u32, to: u32| json!({ "start": { "line": line, "character": from }, "end": { "line": line, "character": to } });
    *s.responder.lock() = Some(Arc::new(move |_, method, params| {
        let uri = params["textDocument"]["uri"].as_str().unwrap_or_default().to_owned();
        let line = params["position"]["line"].as_u64().unwrap_or(0);
        match method {
            // The view of the root module: the declaration and its usage in same.go.
            "textDocument/references" => Some(json!([
                { "uri": decl_uri, "range": at(0, 5) },
                { "uri": same_uri, "range": at(1, 8) },
            ])),
            "textDocument/rename" => Some(json!({ "changes": {
                decl_uri.clone(): [{ "range": at(0, 5), "newText": "Make" }],
                same_uri.clone(): [{ "range": at(1, 8), "newText": "Make" }],
            } })),
            "textDocument/definition" if uri == decl_uri => Some(json!({ "uri": decl_uri, "range": at(0, 5) })),
            "textDocument/definition" if uri == tools_uri && line == 1 => {
                Some(json!({ "uri": decl_uri, "range": at(0, 5) }))
            }
            "textDocument/definition" if uri == tools_uri => Some(json!({ "uri": tools_uri, "range": at(2, 5) })),
            "textDocument/definition" if uri == plan9_uri => Some(json!({ "uri": decl_uri, "range": at(0, 5) })),
            "textDocument/documentSymbol" if uri == tools_uri => Some(json!([
                { "name": "a", "kind": 13, "range": span(1, 0, 17), "selectionRange": span(1, 4, 5) },
                { "name": "New", "kind": 12, "range": span(2, 0, 13), "selectionRange": span(2, 5, 8) },
            ])),
            "textDocument/documentSymbol" if uri == plan9_uri => Some(json!([
                { "name": "boot", "kind": 12, "range": span(1, 0, 20), "selectionRange": span(1, 5, 9) },
            ])),
            "textDocument/prepareCallHierarchy" => Some(
                json!([{ "name": "New", "kind": 12, "uri": decl_uri, "range": span(0, 0, 13), "selectionRange": at(0, 5) }]),
            ),
            "callHierarchy/incomingCalls" => Some(json!([{
                "from": { "name": "x", "kind": 13, "uri": same_uri, "range": span(1, 0, 13), "selectionRange": span(1, 4, 5) },
                "fromRanges": [at(1, 8)],
            }])),
            _ => None,
        }
    }));
    (h, s, decl, same, tools, plan9)
}

#[tokio::test(flavor = "multi_thread")]
async fn go_searches_resolve_other_modules_that_replace_the_declarations_module() {
    let (h, s, decl, same, tools, plan9) = go_modules_harness();
    let (doc, _) = h.open("a.go", "func New() {}\n");
    h.wait_status("gopls", ServerStatus::Ready).await;
    eventually(|| s.docs.lock().len() == 1).await;

    let partials = Arc::new(Mutex::new(Vec::new()));
    let seen = partials.clone();
    let partial = move |r: ide_lsp::types::References| seen.lock().push(r.locations.len());
    let refs = h
        .mgr
        .references_streaming(doc, Pos::new(0, 5), true, true, true, Default::default(), Some(&partial))
        .await
        .unwrap();
    let mut found: Vec<(PathBuf, u32)> =
        refs.locations.iter().map(|l| (l.path.to_path_buf(), l.range.start.line)).collect();
    found.sort();
    let mut want = vec![(decl.clone(), 0), (same.clone(), 1), (tools.clone(), 1), (plan9.clone(), 1)];
    want.sort();
    assert_eq!(found, want);
    // Those in gopls' reach arrive first.
    assert_eq!(*partials.lock(), [2]);
    // Only the module replacing the declaration's module was opened, never the root module's file.
    let opened = uris(&s.notified("textDocument/didOpen"));
    assert!(opened.contains(&uri_of(&tools)));
    assert!(opened.contains(&uri_of(&plan9)));
    assert!(!opened.contains(&uri_of(&same)));
    assert!(!opened.iter().any(|u| u.ends_with("other/o.go")));
    assert_eq!(s.requested("textDocument/references").len(), 1);

    let renamed = h.mgr.rename(doc, Pos::new(0, 5), "Make".into(), Default::default()).await.unwrap();
    let mut edited: Vec<(PathBuf, Vec<u32>)> = renamed
        .edit
        .files
        .iter()
        .filter_map(|f| match f {
            ide_core::FileEdit::Edit { path, edits, .. } => {
                Some((path.to_path_buf(), edits.iter().map(|e| e.range.start.line).collect()))
            }
            _ => None,
        })
        .collect();
    edited.sort();
    let mut want = vec![(decl, vec![0]), (same, vec![1]), (tools, vec![1]), (plan9, vec![1])];
    want.sort();
    assert_eq!(edited, want);
}

#[tokio::test(flavor = "multi_thread")]
async fn go_incoming_calls_include_callers_beyond_the_search() {
    let (h, s, _, same, tools, plan9) = go_modules_harness();
    let (doc, _) = h.open("a.go", "func New() {}\n");
    h.wait_status("gopls", ServerStatus::Ready).await;
    eventually(|| s.docs.lock().len() == 1).await;

    let calls =
        h.mgr.call_hierarchy(doc, Pos::new(0, 5), HierarchyDirection::Incoming, Default::default()).await.unwrap();
    let mut callers: Vec<(PathBuf, String, Vec<u32>)> = calls
        .items
        .iter()
        .map(|i| (i.path.to_path_buf(), i.name.clone(), i.from_ranges.iter().map(|r| r.start.line).collect()))
        .collect();
    callers.sort();
    let mut want = vec![
        (same, "x".to_owned(), vec![1]),
        (tools, "a".to_owned(), vec![1]),
        (plan9.clone(), "boot".to_owned(), vec![1]),
    ];
    want.sort();
    assert_eq!(callers, want);
    let boot = calls.items.iter().find(|i| i.name == "boot").unwrap();
    assert_eq!((boot.selection_range.start, boot.from_ranges[0].start), (Pos::new(1, 5), Pos::new(1, 14)));
}

#[tokio::test(flavor = "multi_thread")]
async fn go_searches_open_nothing_when_no_other_module_uses_the_declaration() {
    let (h, s, _, same, _, plan9) = go_modules_harness();
    std::fs::write(h.root.join("tools/go.mod"), "module example.com/tools\n").unwrap();
    std::fs::remove_file(&plan9).unwrap();
    let (doc, _) = h.open("a.go", "func New() {}\n");
    h.wait_status("gopls", ServerStatus::Ready).await;
    eventually(|| s.docs.lock().len() == 1).await;

    let refs =
        h.mgr.references_streaming(doc, Pos::new(0, 5), true, true, true, Default::default(), None).await.unwrap();
    assert_eq!(refs.locations.len(), 2);
    assert_eq!(uris(&s.notified("textDocument/didOpen")).len(), 1, "only a.go");
    assert!(s.requested("textDocument/definition").len() <= 1);
    assert!(!uris(&s.notified("textDocument/didOpen")).contains(&uri_of(&same)));
}

#[tokio::test(flavor = "multi_thread")]
async fn references_never_reopen_or_close_the_users_files() {
    let h = harness(&[("mock", incremental_caps())]);
    let s = h.launcher.state("mock");
    grep_candidates(&h);
    let (doc, _) = h.open("a.mk", "def target\n");
    // Open, mentions the name, but the server does not report it.
    let (_, d) = h.open("d.mk", "use target\n");
    *s.responder.lock() = Some(open_files_only(vec![uri_of(&d)]));
    h.wait_status("mock", ServerStatus::Ready).await;
    eventually(|| s.docs.lock().len() == 2).await;

    let refs =
        h.mgr.references_streaming(doc, Pos::new(0, 5), true, true, true, Default::default(), None).await.unwrap();
    assert_eq!(refs.locations.len(), 1);
    assert_eq!(uris(&s.notified("textDocument/didOpen")).iter().filter(|u| **u == uri_of(&d)).count(), 1);
    assert!(s.notified("textDocument/didClose").is_empty());
    assert_eq!(s.requested("textDocument/references").len(), 1);
    assert!(s.docs.lock().contains_key(&uri_of(&d)));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_references_search_does_not_hold_docs_while_serialising_did_open() {
    let (h, s) = scope_harness();
    grep_candidates(&h);
    // Quotes force JSON escaping; the open phase is long enough that a docs lock
    // held across serialising every candidate stalls did_change.
    let body = format!("target {}\n", "\"".repeat(256 * 1024));
    for i in 0..40 {
        std::fs::write(h.root.join(format!("c{i:02}.mk")), &body).unwrap();
    }
    let (doc, _) = h.open("a.mk", "def target\n");
    let (typed, _) = h.open("d.mk", "use target\n");
    h.wait_status("mock", ServerStatus::Ready).await;
    eventually(|| s.docs.lock().len() == 2).await;

    let mgr = h.mgr.clone();
    let search = tokio::spawn(async move {
        mgr.references_streaming(doc, Pos::new(0, 5), true, true, true, Default::default(), None).await
    });

    let mut version = 2u32;
    let mut text = "use target\n".to_owned();
    let mut slowest = Duration::ZERO;
    let deadline = std::time::Instant::now() + Duration::from_secs(30);
    while !search.is_finished() && std::time::Instant::now() < deadline {
        let ch = if version.is_multiple_of(2) { "x" } else { "u" };
        text.replace_range(0..1, ch);
        let snapshot = text.clone();
        let started = std::time::Instant::now();
        h.mgr.did_change(typed, version, &[change(rng(0, 0, 0, 1), ch)], &|| snapshot.clone());
        slowest = slowest.max(started.elapsed());
        version += 1;
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
    search.await.unwrap().unwrap();
    let candidate_opens =
        s.notified("textDocument/didOpen").iter().filter(|p| p["textDocument"]["version"] == 0).count();
    assert!(candidate_opens >= 40, "the search must open the candidate files, got {candidate_opens}");
    // Before the fix this waited several seconds while every candidate was serialised under `docs`.
    assert!(slowest < Duration::from_millis(500), "did_change waited {slowest:?} while candidate files were opened");
}

#[tokio::test(flavor = "multi_thread")]
async fn references_report_a_capped_candidate_search() {
    let (h, s) = scope_harness();
    h.mgr.set_candidates_hook(Box::new(|q, _| ide_lsp::CandidateFiles {
        files: vec![q.root.join("b.mk")],
        limit_hit: true,
    }));
    std::fs::write(h.root.join("b.mk"), "target\n").unwrap();
    let (doc, _) = h.open("a.mk", "def target\n");
    h.wait_status("mock", ServerStatus::Ready).await;
    eventually(|| s.docs.lock().len() == 1).await;
    let refs =
        h.mgr.references_streaming(doc, Pos::new(0, 5), true, true, true, Default::default(), None).await.unwrap();
    assert_eq!(refs.locations.len(), 2);
    assert_eq!(refs.incomplete, Some(ReferencesIncomplete::TooManyFiles));
}

#[tokio::test(flavor = "multi_thread")]
async fn java_library_scope_requires_server_support_and_an_explicit_request() {
    const METHOD: &str = "java-analyzer/findUsages";
    for supported in [false, true] {
        let mut caps = incremental_caps();
        if supported {
            caps["experimental"] = json!({"java-analyzer/findUsagesInLibraries": true});
        }
        let h = harness_for("java", "java", &[("java-analyzer", caps)], &[]);
        let s = h.launcher.state("java-analyzer");
        let (doc, path) = h.open("App.java", "target();");
        h.wait_status("java-analyzer", ServerStatus::Ready).await;
        let range = json!({"start":{"line":0,"character":0},"end":{"line":0,"character":6}});
        let project = json!({"uri":uri_of(&path), "range":range});
        let library = json!({"uri":uri_of(&h.root.join("Lib.java")), "range":range});
        s.respond("textDocument/references", json!([project]));
        s.respond(METHOD, json!({"usages":[{"location":project},{"location":library}],"complete":false}));

        let search = |libraries| {
            h.mgr.references_streaming(doc, Pos::new(0, 1), false, true, libraries, Default::default(), None)
        };
        let first = search(false).await.unwrap();
        assert_eq!(first.libraries_skipped, supported);
        assert_eq!(first.locations.len(), 1);
        assert!(s.requested(METHOD).is_empty());

        let all = search(true).await.unwrap();
        assert!(!all.libraries_skipped);
        // Says whether the answer covers them: a server without the search has the project's alone.
        assert_eq!((first.libraries_searched, all.libraries_searched), (false, supported));
        if !supported {
            assert_eq!(all.locations, first.locations);
            assert!(s.requested(METHOD).is_empty());
            continue;
        }
        assert_eq!(all.locations.len(), 2);
        assert_eq!(all.incomplete, Some(ReferencesIncomplete::TooManyFiles));
        assert_eq!(s.requested(METHOD)[0]["scope"], "all");
        assert_eq!(s.requested(METHOD)[0]["includeDeclaration"], false);

        s.respond(METHOD, json!({"usages": [], "complete": "invalid"}));
        let malformed = search(true).await.unwrap();
        assert_eq!(malformed.locations, first.locations);
        assert_eq!(malformed.incomplete, Some(ReferencesIncomplete::FilesSkipped));
    }
}

/// Only a number that is shown may leave usages out. A java-analyzer that can't leave them out gets
/// the standard request, which waits behind what the user asks for.
#[tokio::test(flavor = "multi_thread")]
async fn java_usage_counts_skip_unrelated_modules_only_when_asked_and_supported() {
    const METHOD: &str = "java-analyzer/findUsages";
    for (version, announced, skips) in [
        (Some("0.3.40"), true, true),
        (Some("0.3.40+local.1"), true, true),
        (Some("0.10.0"), true, true),
        (Some("0.3.40-rc.1"), true, false),
        (Some("1"), true, false),
        (Some("0.3.40"), false, false),
        (Some("0.3.39"), true, false),
        (Some("unknown"), true, false),
        (None, true, false),
    ] {
        let mut caps = incremental_caps();
        caps["experimental"] = json!({ METHOD: announced });
        let h = harness_for("java", "java", &[("java-analyzer", caps)], &[]);
        let s = h.launcher.state("java-analyzer");
        *s.version.lock() = version;
        let (doc, path) = h.open("App.java", "target();");
        h.wait_status("java-analyzer", ServerStatus::Ready).await;
        let at = |line: u32| json!({"uri": uri_of(&path), "range": {"start": {"line": line, "character": 0}, "end": {"line": line, "character": 6}}});
        s.respond("textDocument/references", json!([at(0), at(1)]));
        s.respond(METHOD, json!({"usages": [{"location": at(0)}], "complete": true}));
        let search = |count_only| {
            h.mgr.references_or_count(doc, Pos::new(0, 1), false, false, false, count_only, Default::default(), None)
        };

        assert_eq!(search(false).await.unwrap().locations.len(), 2);
        assert!(s.requested(METHOD).is_empty(), "{version:?}");
        let counted = search(true).await.unwrap();
        assert_eq!(counted.incomplete, None);
        let standard = s.requested("textDocument/references");
        if skips {
            assert_eq!(counted.locations.len(), 1, "{version:?}");
            assert_eq!(standard.len(), 1);
            let mut params = standard[0].clone();
            params.as_object_mut().unwrap().remove("context");
            params["scope"] = "sources".into();
            params["includeDeclaration"] = false.into();
            params["skipUnrelatedModules"] = true.into();
            assert_eq!(s.requested(METHOD), [params]);
            // What the server registers later doesn't change its version.
            s.peer()
                .request::<_, Value>(
                    "client/registerCapability",
                    json!({ "registrations": [{ "id": "t", "method": "textDocument/semanticTokens", "registerOptions": { "full": true } }] }),
                    None,
                )
                .await
                .unwrap();
            assert_eq!(search(true).await.unwrap().locations.len(), 1);
            assert_eq!(s.requested(METHOD).len(), 2);
        } else {
            assert_eq!(counted.locations.len(), 2, "{version:?}");
            assert!(s.requested(METHOD).is_empty(), "{version:?}");
            assert_eq!(standard.len(), 2);
            assert_eq!(standard[0], standard[1]);
        }
    }
}

/// jdtls has a URI per project of the workspace for a library class: an open one keeps its own in
/// the answers, so its declaration is not a jump to the same source in another tab.
#[tokio::test(flavor = "multi_thread")]
async fn a_library_class_keeps_its_uri_when_jdtls_answers_from_another_project() {
    let uri = |project: &str, class: &str| {
        format!("jdt://contents/lib.jar/p/{class}.java?={project}/%5C/m2%5C/lib.jar%3Cp%28{class}.class")
    };
    let mut caps = incremental_caps();
    caps["definitionProvider"] = json!(true);
    caps["callHierarchyProvider"] = json!(true);
    caps["typeHierarchyProvider"] = json!(true);
    caps["executeCommandProvider"] = json!({"commands": ["openidea.java.usages"]});
    let h = harness_for("java", "java", &[("jdtls", caps)], &[]);
    let s = h.launcher.state("jdtls");
    h.open("App.java", "class App {}\n");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    let range = json!({"start":{"line":0,"character":6},"end":{"line":0,"character":9}});
    let at = |class: &str| json!({"uri": uri("core", class), "range": range});
    s.respond("textDocument/definition", json!([at("Lib")]));
    s.respond(
        "workspace/executeCommand",
        json!([{"location": at("Lib"), "kind": "unknown"}, {"location": at("Other"), "kind": "unknown"}]),
    );
    let text = "class Lib { Lib next; }";
    s.respond("java/classFileContents", json!(text));
    let doc = DocId::next();
    h.mgr.did_open_virtual(doc, &uri("app", "Lib"), &h.lang, 0, text);
    let pos = Pos::new(0, 7);
    let uris = |locs: &[ide_core::Location]| locs.iter().map(|l| l.uri.clone().unwrap()).collect::<Vec<_>>();
    let declaration = h.mgr.goto(doc, pos, GotoKind::Definition).await.unwrap();
    assert_eq!(uris(&declaration), [uri("app", "Lib")]);
    let usages = h.mgr.references_streaming(doc, pos, false, true, true, Default::default(), None).await.unwrap();
    assert_eq!(uris(&usages.locations), [uri("app", "Lib"), uri("core", "Other")]);
    assert_eq!(usages.classified[0].location, usages.locations[0]);

    let item = json!([{"name": "Lib", "kind": 5, "uri": uri("core", "Lib"), "range": range, "selectionRange": range}]);
    s.respond("textDocument/prepareCallHierarchy", item.clone());
    let calls = h.mgr.call_hierarchy(doc, pos, HierarchyDirection::Outgoing, Default::default()).await.unwrap();
    assert_eq!(calls.root.unwrap().uri.unwrap(), uri("app", "Lib"));
    s.respond("textDocument/prepareTypeHierarchy", item);
    let types = h.mgr.type_hierarchy(doc, pos, HierarchyDirection::Outgoing, true, Default::default()).await.unwrap();
    assert_eq!(types.root.unwrap().uri.unwrap(), uri("app", "Lib"));

    // `new Lib()`: jdtls names the type and gives the constructor's place.
    let member = json!({"start":{"line":3,"character":4},"end":{"line":3,"character":7}});
    let symbol = |kind: u32, selection: &Value, children: Value| json!({"name": "Lib", "kind": kind, "range": selection, "selectionRange": selection, "children": children});
    s.respond(
        "textDocument/prepareTypeHierarchy",
        json!([{"name": "Lib", "kind": 5, "uri": uri("core", "Lib"), "range": member, "selectionRange": member,
            "data": {"method": "=core/<p(Lib.class[Lib~Lib"}}]),
    );
    s.respond("textDocument/documentSymbol", json!([symbol(5, &range, json!([symbol(9, &member, json!([]))]))]));
    let types = h.mgr.type_hierarchy(doc, pos, HierarchyDirection::Outgoing, true, Default::default()).await.unwrap();
    let root = types.root.unwrap();
    assert_eq!((root.uri.unwrap(), root.selection_range), (uri("app", "Lib"), rng(0, 6, 0, 9)));
    let symbols = s.requested("textDocument/documentSymbol").len();
    let list = h.mgr.type_hierarchy(doc, pos, HierarchyDirection::Outgoing, false, Default::default()).await.unwrap();
    assert!(list.root.is_none());
    assert_eq!(s.requested("textDocument/documentSymbol").len(), symbols);
}

/// java-analyzer searches the dependencies but not the JDK: its classes that mention a JDK
/// symbol are opened for the search, and closed again.
#[tokio::test(flavor = "multi_thread")]
async fn java_usages_in_the_jdk_come_from_its_classes_opened_for_the_search() {
    let mut caps = incremental_caps();
    caps["definitionProvider"] = json!(true);
    caps["experimental"] = json!({
        "java-analyzer/findUsagesInLibraries": true, "java-analyzer/classFile": true, "java-analyzer/sourceOrigin": true
    });
    let h = harness_for("java", "java", &[("java-analyzer", caps)], &[]);
    let s = h.launcher.state("java-analyzer");
    let jdk = tempfile::tempdir().unwrap();
    let jdk = ide_core::canonicalize(jdk.path()).unwrap();
    let cached = jdk.join("cache/java/util");
    std::fs::create_dir_all(&cached).unwrap();
    let sources = jdk.join("src.zip");
    let mut zip = zip::ZipWriter::new(std::fs::File::create(&sources).unwrap());
    for (name, text) in [("Declares", "void target();"), ("Uses", "{ target(); }"), ("Other", "{ targets(); }")] {
        std::fs::write(cached.join(format!("{name}.java")), text).unwrap();
        let options = zip::write::SimpleFileOptions::default();
        zip.start_file(format!("java.base/java/util/{name}.java"), options).unwrap();
        std::io::Write::write_all(&mut zip, text.as_bytes()).unwrap();
    }
    zip.finish().unwrap();
    let range = json!({"start":{"line":0,"character":5},"end":{"line":0,"character":11}});
    let declaration = json!({"uri": uri_of(&cached.join("Declares.java")), "range": range});
    let declared_in_jdk = Arc::new(AtomicBool::new(true));
    let unresolved = Arc::new(AtomicBool::new(false));
    let (in_jdk, archive, missing) = (declared_in_jdk.clone(), uri_of(&sources), unresolved.clone());
    let project = uri_of(&h.root.join("App.java"));
    *s.responder.lock() = Some(Arc::new(move |s, method, params| match method {
        "textDocument/references" => {
            Some(Value::Array(s.docs.lock().iter().flat_map(|(uri, text)| occurrences(uri, text)).collect()))
        }
        "textDocument/definition" if in_jdk.load(Ordering::SeqCst) => Some(declaration.clone()),
        "textDocument/definition" => Some(json!({"uri": project, "range": range})),
        "java-analyzer/findUsages" => Some(json!({"usages": [], "complete": true})),
        "java-analyzer/sourceOrigin" => {
            Some(json!({"archive": archive, "entry": "java.base/java/util/Declares.java", "decompiled": false}))
        }
        "java-analyzer/classFile" => {
            let class = params["entry"].as_str().unwrap().rsplit('/').next().unwrap().replace(".class", ".java");
            if missing.load(Ordering::SeqCst) && class == "Uses.java" {
                return Some(Value::Null);
            }
            Some(json!({"uri": uri_of(&cached.join(class))}))
        }
        _ => None,
    }));
    let (doc, _) = h.open("App.java", "target();");
    h.wait_status("java-analyzer", ServerStatus::Ready).await;
    eventually(|| s.docs.lock().len() == 1).await;
    let partials = Mutex::new(Vec::new());
    let shown = |r: References| partials.lock().push(r);
    let search = |libraries| {
        h.mgr.references_streaming(doc, Pos::new(0, 1), false, true, libraries, Default::default(), Some(&shown))
    };
    let names = |r: &References| {
        let mut names: Vec<_> =
            r.locations.iter().map(|l| l.path.file_name().unwrap().to_string_lossy().into_owned()).collect();
        names.sort();
        names
    };
    let all = search(true).await.unwrap();
    // The mock lists the declaration too; a longer name is no mention.
    assert_eq!(names(&all), ["App.java", "Declares.java", "Uses.java"]);
    assert_eq!(all.incomplete, None);
    assert!(partials.lock().iter().all(|r| names(r) == ["App.java"] && r.libraries_searched));
    assert_eq!(s.requested("java-analyzer/classFile").len(), 2);
    // The JDK's classes are asked for by the sources they were found in: java-analyzer finds
    // them by name in its own JDK, whatever the archive.
    assert_eq!(s.requested("java-analyzer/classFile")[0]["archive"], json!(uri_of(&sources)));
    eventually(|| s.docs.lock().len() == 1).await;
    // Nothing in the JDK uses the project's own symbols, and Project Files leave it out.
    assert_eq!(names(&search(false).await.unwrap()), ["App.java"]);
    declared_in_jdk.store(false, Ordering::SeqCst);
    assert_eq!(names(&search(true).await.unwrap()), ["App.java"]);
    assert_eq!(s.requested("java-analyzer/classFile").len(), 2);
    // A class the server can't open leaves its usages out: the result says it is incomplete.
    declared_in_jdk.store(true, Ordering::SeqCst);
    unresolved.store(true, Ordering::SeqCst);
    let partial = search(true).await.unwrap();
    assert_eq!(names(&partial), ["App.java", "Declares.java"]);
    assert_eq!(partial.incomplete, Some(ReferencesIncomplete::FilesSkipped));
}

/// The Java command must participate in the same widening contract as standard LSP.
#[tokio::test(flavor = "multi_thread")]
async fn classified_java_references_widen_without_losing_metadata() {
    let mut caps = incremental_caps();
    caps["executeCommandProvider"] = json!({"commands": ["openidea.java.usages"]});
    let h = harness_for("java", "java", &[("jdtls", caps)], &[]);
    let s = h.launcher.state("jdtls");
    *s.responder.lock() = Some(Arc::new(|s, method, _| {
        (method == "workspace/executeCommand").then(|| {
            let docs = s.docs.lock();
            let access = if docs.len() == 1 { "read" } else { "readWrite" };
            Value::Array(
                docs.iter()
                    .flat_map(|(uri, text)| {
                        occurrences(uri, text)
                            .into_iter()
                            .map(|location| json!({"location": location, "kind": "field", "access": access}))
                    })
                    .collect(),
            )
        })
    }));
    let b = h.root.join("b.java");
    std::fs::write(&b, "target++;").unwrap();
    let (doc, _) = h.open("a.java", "int target;");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    eventually(|| s.docs.lock().len() == 1).await;
    let seen = grep_candidates(&h);
    let scoped =
        h.mgr.references_streaming(doc, Pos::new(0, 5), true, false, true, Default::default(), None).await.unwrap();
    assert_eq!(scoped.locations.len(), 1);
    assert!(seen.lock().is_empty());
    let refs =
        h.mgr.references_streaming(doc, Pos::new(0, 5), true, true, true, Default::default(), None).await.unwrap();
    assert_eq!(refs.locations.len(), 2);
    assert_eq!(refs.classified.len(), 2);
    assert!(refs.classified.iter().all(|r| matches!(r.access, Some(ReferenceAccess::ReadWrite))));
    assert!(refs.classified.iter().all(|r| matches!(r.kind, ReferenceKind::Field)));
    assert_eq!(refs.incomplete, None);
    // Scoped; then the sources, widened; then the dependencies too.
    assert_eq!(s.requested("workspace/executeCommand").len(), 4);
    assert!(s.requested("textDocument/references").is_empty());
    eventually(|| uris(&s.notified("textDocument/didClose")) == vec![uri_of(&b)]).await;
    for limit_hit in [true, false] {
        let skipped = h.root.join("large.java");
        std::fs::write(&skipped, " ".repeat((1 << 20) + 1)).unwrap();
        h.mgr.set_candidates_hook(Box::new(move |_, _| ide_lsp::CandidateFiles {
            files: vec![skipped.clone()],
            limit_hit,
        }));
        let refs =
            h.mgr.references_streaming(doc, Pos::new(0, 5), true, true, true, Default::default(), None).await.unwrap();
        assert_eq!(
            refs.incomplete,
            Some(if limit_hit { ReferencesIncomplete::TooManyFiles } else { ReferencesIncomplete::FilesSkipped })
        );
    }
}

/// Usage counts probe many symbols at once: without `libraries` they search the sources alone.
#[tokio::test(flavor = "multi_thread")]
async fn scoped_java_usages_search_the_sources_unless_libraries_are_asked_for() {
    let mut caps = incremental_caps();
    caps["executeCommandProvider"] = json!({"commands": ["openidea.java.usages"]});
    let h = harness_for("java", "java", &[("jdtls", caps)], &[]);
    let s = h.launcher.state("jdtls");
    s.respond("workspace/executeCommand", json!([]));
    let (doc, _) = h.open("a.java", "int target;");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    let seen = grep_candidates(&h);
    for libraries in [false, true] {
        let refs = h
            .mgr
            .references_streaming(doc, Pos::new(0, 5), false, false, libraries, Default::default(), None)
            .await
            .unwrap();
        assert_eq!(refs.libraries_skipped, !libraries);
        let requested = s.requested("workspace/executeCommand");
        let arguments = requested.last().unwrap()["arguments"].as_array().unwrap().clone();
        assert_eq!(arguments.get(4) == Some(&json!("sources")), !libraries);
        assert_eq!(arguments.len(), if libraries { 4 } else { 5 });
    }
    assert!(seen.lock().is_empty());
}

/// jdtls' searches wait for its index themselves, and it reports background work (builds,
/// validation) for long stretches: a method nothing calls is answered at once meanwhile.
#[tokio::test(flavor = "multi_thread")]
async fn java_usages_of_an_unused_method_do_not_wait_for_background_work() {
    let mut caps = incremental_caps();
    caps["executeCommandProvider"] = json!({"commands": ["openidea.java.usages"]});
    let h = harness_for("java", "java", &[("jdtls", caps)], &[]);
    let s = h.launcher.state("jdtls");
    s.respond("workspace/executeCommand", json!([]));
    let (doc, _) = h.open("a.java", "void unused() {}");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    s.peer()
        .notify("$/progress", json!({ "token": "build", "value": { "kind": "begin", "title": "Building" } }))
        .unwrap();
    h.wait_status("jdtls", ServerStatus::Busy).await;
    // Until the project is imported, finding nothing may only mean it is not indexed yet.
    let refs =
        h.mgr.references_streaming(doc, Pos::new(0, 6), true, false, true, Default::default(), None).await.unwrap();
    assert_eq!(refs.incomplete, Some(ReferencesIncomplete::Indexing));
    s.peer().notify("language/status", json!({"type": "ServiceReady", "message": "ServiceReady"})).unwrap();
    for _ in 0..200 {
        let refs =
            h.mgr.references_streaming(doc, Pos::new(0, 6), true, false, true, Default::default(), None).await.unwrap();
        if refs.incomplete.is_none() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let started = std::time::Instant::now();
    let refs =
        h.mgr.references_streaming(doc, Pos::new(0, 6), true, true, true, Default::default(), None).await.unwrap();
    assert!(started.elapsed() < Duration::from_secs(2), "waited {:?}", started.elapsed());
    assert!(refs.locations.is_empty());
    assert_eq!(refs.incomplete, None);
}

/// A library method's usages in the sources are shown before the dependencies and the JDK
/// are searched, which takes seconds; scope widening searches the sources alone again.
#[tokio::test(flavor = "multi_thread")]
async fn java_usages_in_the_sources_arrive_before_the_dependencies() {
    let mut caps = incremental_caps();
    caps["executeCommandProvider"] = json!({"commands": ["openidea.java.usages"]});
    let h = harness_for("java", "java", &[("jdtls", caps)], &[]);
    let s = h.launcher.state("jdtls");
    let library = json!({"uri": "jdt://contents/lib.jar/lib/Lib.class", "range": {
        "start": {"line": 3, "character": 4}, "end": {"line": 3, "character": 10}}});
    *s.responder.lock() = Some(Arc::new(move |s, method, params| {
        (method == "workspace/executeCommand").then(|| {
            let sources = params["arguments"].get(4) == Some(&json!("sources"));
            let mut rows: Vec<Value> = s
                .docs
                .lock()
                .iter()
                .flat_map(|(uri, text)| occurrences(uri, text))
                .map(|location| json!({"location": location, "kind": "unknown"}))
                .chain((!sources).then(|| json!({"location": library, "kind": "unknown", "text": "    target();"})))
                .collect();
            rows.reverse();
            Value::Array(rows)
        })
    }));
    let b = h.root.join("b.java");
    std::fs::write(&b, "target();").unwrap();
    grep_candidates(&h);
    let (doc, a) = h.open("a.java", "int target;");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    eventually(|| s.docs.lock().len() == 1).await;
    let partials = Mutex::new(Vec::new());
    let refs = h
        .mgr
        .references_streaming(
            doc,
            Pos::new(0, 5),
            true,
            true,
            true,
            Default::default(),
            Some(&|r| partials.lock().push(r)),
        )
        .await
        .unwrap();
    let partials = partials.into_inner();
    assert_eq!(partials.len(), 2);
    let paths =
        |r: &References| r.locations.iter().map(|l| (l.path.to_path_buf(), l.uri.is_some())).collect::<Vec<_>>();
    // The open file's usages, then the sources' once the candidate files were searched.
    assert_eq!(paths(&partials[0]), [(a.clone(), false)]);
    let mut shown = paths(&partials[1]);
    shown.sort();
    assert_eq!(shown, [(a.clone(), false), (b.clone(), false)]);
    assert_eq!(partials[1].classified.len(), 2);
    // All of them, those in the sources first.
    assert_eq!(refs.locations.len(), 3);
    assert!(refs.locations[..2].iter().all(|l| l.uri.is_none()));
    assert!(refs.locations[2].uri.is_some());
    // The server gives a library class's line along.
    let line = |r: &References| r.classified.iter().find(|c| c.location.uri.is_some()).and_then(|c| c.text.clone());
    assert_eq!(line(&refs).as_deref(), Some("    target();"));
    assert!(!refs.libraries_skipped);
    assert!(refs.libraries_searched && partials.iter().all(|r| r.libraries_searched));
    let scopes: Vec<_> =
        s.requested("workspace/executeCommand").iter().map(|p| p["arguments"].get(4).cloned()).collect();
    assert_eq!(scopes, [Some(json!("sources")), Some(json!("sources")), None]);
    // Without the libraries: the sources alone, widened, the open file's shown first.
    let partials = Mutex::new(Vec::new());
    let project = h
        .mgr
        .references_streaming(
            doc,
            Pos::new(0, 5),
            true,
            true,
            false,
            Default::default(),
            Some(&|r| partials.lock().push(r)),
        )
        .await
        .unwrap();
    let partials = partials.into_inner();
    assert_eq!(partials.iter().map(paths).collect::<Vec<_>>(), [[(a.clone(), false)]]);
    assert!(project.libraries_skipped && !project.libraries_searched);
    assert_eq!(project.locations.len(), 2);
    assert!(project.locations.iter().all(|l| l.uri.is_none()));
    let scopes: Vec<_> =
        s.requested("workspace/executeCommand")[3..].iter().map(|p| p["arguments"].get(4).cloned()).collect();
    assert_eq!(scopes, [Some(json!("sources")), Some(json!("sources"))]);
    // Scoped probes (code lenses) search everything at once.
    let scoped =
        h.mgr.references_streaming(doc, Pos::new(0, 5), true, false, true, Default::default(), None).await.unwrap();
    assert_eq!(scoped.locations.len(), 2);
}

#[tokio::test(flavor = "multi_thread")]
async fn failed_java_command_falls_back_to_unclassified_native_references() {
    for project_wide in [false, true] {
        let mut caps = incremental_caps();
        caps["executeCommandProvider"] = json!({"commands": ["openidea.java.usages"]});
        let h = harness_for("java", "java", &[("jdtls", caps)], &[]);
        let s = h.launcher.state("jdtls");
        s.errors.lock().insert("workspace/executeCommand".into(), (-32603, "NoSuchMethodError".into()));
        *s.responder.lock() = Some(open_files_only(Vec::new()));
        let (doc, path) = h.open("a.java", "int target;");
        h.wait_status("jdtls", ServerStatus::Ready).await;
        eventually(|| s.docs.lock().len() == 1).await;
        let refs = h
            .mgr
            .references_streaming(doc, Pos::new(0, 5), true, project_wide, true, Default::default(), None)
            .await
            .unwrap();
        assert_eq!(refs.locations.len(), 1);
        assert_eq!(refs.locations[0].path, path);
        assert!(refs.classified.is_empty());
        assert_eq!(s.requested("workspace/executeCommand").len(), 1);
        assert_eq!(s.requested("textDocument/references").len(), 1);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn failed_widened_java_command_retries_with_native_references() {
    let mut caps = incremental_caps();
    caps["executeCommandProvider"] = json!({"commands": ["openidea.java.usages"]});
    let h = harness_for("java", "java", &[("jdtls", caps)], &[]);
    let s = h.launcher.state("jdtls");
    let native = open_files_only(Vec::new());
    *s.responder.lock() = Some(Arc::new(move |s, method, params| {
        if method == "workspace/executeCommand" {
            // The initial query succeeds, but the next extension query fails.
            s.errors.lock().insert(method.into(), (-32603, "reflection failed".into()));
            return Some(Value::Array(
                s.docs
                    .lock()
                    .iter()
                    .flat_map(|(uri, text)| {
                        occurrences(uri, text)
                            .into_iter()
                            .map(|location| json!({"location": location, "kind": "field", "access": "read"}))
                    })
                    .collect(),
            ));
        }
        native(s, method, params)
    }));
    std::fs::write(h.root.join("b.java"), "target++;").unwrap();
    grep_candidates(&h);
    let (doc, _) = h.open("a.java", "int target;");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    eventually(|| s.docs.lock().len() == 1).await;
    let refs =
        h.mgr.references_streaming(doc, Pos::new(0, 5), true, true, true, Default::default(), None).await.unwrap();
    assert_eq!(refs.locations.len(), 2);
    assert!(refs.classified.is_empty());
    assert_eq!(s.requested("workspace/executeCommand").len(), 2);
    assert_eq!(s.requested("textDocument/references").len(), 2);
}

#[tokio::test(flavor = "multi_thread")]
async fn superseded_java_command_does_not_fall_back() {
    let mut caps = incremental_caps();
    caps["executeCommandProvider"] = json!({"commands": ["openidea.java.usages"]});
    let h = harness_for("java", "java", &[("jdtls", caps)], &[]);
    let s = h.launcher.state("jdtls");
    let (doc, _) = h.open("a.java", "int target;");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    let mgr = Arc::downgrade(&h.mgr);
    *s.responder.lock() = Some(Arc::new(move |_, method, _| {
        if method != "workspace/executeCommand" {
            return None;
        }
        mgr.upgrade().unwrap().did_change(doc, 2, &[change(rng(0, 0, 0, 0), " ")], &|| unreachable!());
        // Invalid extension response after the source version changed.
        Some(json!({"failed": true}))
    }));
    let err =
        h.mgr.references_streaming(doc, Pos::new(0, 5), true, false, true, Default::default(), None).await.unwrap_err();
    assert_eq!(err.kind, ide_core::error::ErrorKind::Cancelled);
    assert!(s.requested("textDocument/references").is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn cancelled_java_command_does_not_fall_back() {
    let mut caps = incremental_caps();
    caps["executeCommandProvider"] = json!({"commands": ["openidea.java.usages"]});
    let h = harness_for("java", "java", &[("jdtls", caps)], &[]);
    let s = h.launcher.state("jdtls");
    s.errors.lock().insert("workspace/executeCommand".into(), (-32800, "cancelled".into()));
    let (doc, _) = h.open("a.java", "int target;");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    let err =
        h.mgr.references_streaming(doc, Pos::new(0, 5), true, false, true, Default::default(), None).await.unwrap_err();
    assert_eq!(err.kind, ide_core::error::ErrorKind::Cancelled);
    assert!(s.requested("textDocument/references").is_empty());
}

/// What each search widened with candidate files reports for the symbol at the start of `doc`.
async fn incomplete_reports(h: &Harness, doc: DocId) -> Vec<(&'static str, Option<ReferencesIncomplete>)> {
    let at = Pos::new(0, 5);
    let cancel = ide_core::CancellationToken::new;
    vec![
        ("references", h.mgr.references_streaming(doc, at, true, true, true, cancel(), None).await.unwrap().incomplete),
        ("rename", h.mgr.rename(doc, at, "renamed".into(), cancel()).await.unwrap().incomplete),
        ("callers", h.mgr.call_hierarchy(doc, at, HierarchyDirection::Incoming, cancel()).await.unwrap().incomplete),
    ]
}

fn expect_all(reports: Vec<(&'static str, Option<ReferencesIncomplete>)>, want: Option<ReferencesIncomplete>) {
    for (search, got) in reports {
        assert_eq!(got, want, "{search}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn every_widened_search_reports_a_capped_candidate_search() {
    let (h, s) = scope_harness();
    h.mgr.set_candidates_hook(Box::new(|q, _| ide_lsp::CandidateFiles {
        files: vec![q.root.join("b.mk")],
        limit_hit: true,
    }));
    std::fs::write(h.root.join("b.mk"), "target\n").unwrap();
    let (doc, _) = h.open("a.mk", "def target\n");
    h.wait_status("mock", ServerStatus::Ready).await;
    eventually(|| s.docs.lock().len() == 1).await;
    expect_all(incomplete_reports(&h, doc).await, Some(ReferencesIncomplete::TooManyFiles));
}

#[tokio::test(flavor = "multi_thread")]
async fn every_widened_search_reports_candidates_it_could_not_open() {
    let oversized = "target\n".repeat(200_000);
    // Name, content (`None`: not on disk), whether the search misses it.
    let cases: [(&str, Option<&[u8]>, bool); 4] = [
        ("large.mk", Some(oversized.as_bytes()), true),
        ("binary.mk", Some(b"target \xff\xfe\n"), true),
        ("deleted.mk", None, false),
        ("small.mk", Some(b"target\n"), false),
    ];
    for (name, content, missed) in cases {
        let (h, s) = scope_harness();
        let file = h.root.join(name);
        if let Some(content) = content {
            std::fs::write(&file, content).unwrap();
        }
        let listed = file.clone();
        h.mgr.set_candidates_hook(Box::new(move |_, _| ide_lsp::CandidateFiles {
            files: vec![listed.clone()],
            limit_hit: false,
        }));
        let (doc, _) = h.open("a.mk", "def target\n");
        h.wait_status("mock", ServerStatus::Ready).await;
        eventually(|| s.docs.lock().len() == 1).await;
        let want = missed.then_some(ReferencesIncomplete::FilesSkipped);
        for (search, got) in incomplete_reports(&h, doc).await {
            assert_eq!(got, want, "{name}: {search}");
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_large_file_the_user_has_open_is_not_reported_as_skipped() {
    let (h, s) = scope_harness();
    let large = "target\n".repeat(200_000);
    let (_, path) = h.open("large.mk", &large);
    let (doc, _) = h.open("a.mk", "def target\n");
    h.wait_status("mock", ServerStatus::Ready).await;
    eventually(|| s.docs.lock().len() == 2).await;
    h.mgr.set_candidates_hook(Box::new(move |_, _| ide_lsp::CandidateFiles {
        files: vec![path.clone()],
        limit_hit: false,
    }));
    // `covered` would hide the file: answer as if the server had not listed it.
    *s.responder.lock() = Some(open_files_only(vec![uri_of(&h.root.join("large.mk"))]));
    expect_all(incomplete_reports(&h, doc).await, None);
}

#[tokio::test(flavor = "multi_thread")]
async fn rename_and_callers_can_be_cancelled() {
    let (h, s) = scope_harness();
    h.mgr.set_candidates_hook(Box::new(|_, cancel| {
        while !cancel.is_cancelled() {
            std::thread::sleep(Duration::from_millis(5));
        }
        ide_lsp::CandidateFiles::default()
    }));
    let (doc, _) = h.open("a.mk", "def target\n");
    h.wait_status("mock", ServerStatus::Ready).await;
    eventually(|| s.docs.lock().len() == 1).await;
    let cancel_later = || {
        let cancel = ide_core::CancellationToken::new();
        let later = cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(100)).await;
            later.cancel();
        });
        cancel
    };
    let err = h.mgr.rename(doc, Pos::new(0, 5), "renamed".into(), cancel_later()).await.unwrap_err();
    assert_eq!(err.kind, ide_core::error::ErrorKind::Cancelled);
    let err =
        h.mgr.call_hierarchy(doc, Pos::new(0, 5), HierarchyDirection::Incoming, cancel_later()).await.unwrap_err();
    assert_eq!(err.kind, ide_core::error::ErrorKind::Cancelled);
}

#[tokio::test(flavor = "multi_thread")]
async fn failing_initial_references_cancels_the_candidate_search() {
    let (h, s) = scope_harness();
    let entered = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let cancelled = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let entered_hook = entered.clone();
    let seen = cancelled.clone();
    h.mgr.set_candidates_hook(Box::new(move |_, cancel| {
        entered_hook.store(true, Ordering::SeqCst);
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while !cancel.is_cancelled() && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(5));
        }
        seen.store(cancel.is_cancelled(), Ordering::SeqCst);
        ide_lsp::CandidateFiles::default()
    }));
    let entered_resp = entered.clone();
    *s.responder.lock() = Some(Arc::new(move |_, method, _| {
        if method == "textDocument/references" {
            let deadline = std::time::Instant::now() + Duration::from_secs(5);
            while !entered_resp.load(Ordering::SeqCst) && std::time::Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(5));
            }
            return Some(json!("invalid-references-payload"));
        }
        None
    }));
    let (doc, _) = h.open("a.mk", "def target\n");
    h.wait_status("mock", ServerStatus::Ready).await;
    let err =
        h.mgr.references_streaming(doc, Pos::new(0, 5), true, true, true, Default::default(), None).await.unwrap_err();
    assert_eq!(err.kind, ide_core::error::ErrorKind::Protocol);
    assert!(entered.load(Ordering::SeqCst), "candidate search must have started before the error");
    assert!(cancelled.load(Ordering::SeqCst), "candidate search must stop when initial references fail");
}

#[tokio::test(flavor = "multi_thread")]
async fn roslyn_skips_candidate_widening_when_workspace_solution_is_present() {
    for setup in ["root-slnx", "subdir-csproj", "razor-with-slnx"] {
        let h = if setup == "razor-with-slnx" {
            harness_for("razor", "cshtml", &[(ROSLYN, incremental_caps())], &[])
        } else {
            harness_for("csharp", "cs", &[(ROSLYN, incremental_caps())], &[])
        };
        match setup {
            "root-slnx" | "razor-with-slnx" => std::fs::write(h.root.join("App.slnx"), "<Solution />").unwrap(),
            "subdir-csproj" => {
                std::fs::create_dir_all(h.root.join("src/App")).unwrap();
                std::fs::write(h.root.join("src/App/App.csproj"), "<Project />").unwrap();
            }
            _ => unreachable!(),
        }
        let other = h.root.join("Other.cs");
        std::fs::write(&other, "class Other { void M() => Target(); }\n").unwrap();
        let hook_called = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let called = hook_called.clone();
        h.mgr.set_candidates_hook(Box::new(move |_, _| {
            called.store(true, Ordering::SeqCst);
            ide_lsp::CandidateFiles { files: vec![other.clone()], limit_hit: false }
        }));
        let (doc, path) = if setup == "razor-with-slnx" {
            h.open("Index.cshtml", "<p>@Target</p>\n")
        } else {
            h.open("Main.cs", "class Main { void Target() {} }\n")
        };
        h.wait_status(ROSLYN, ServerStatus::Ready).await;
        let s = h.launcher.state(ROSLYN);
        let col = if setup == "razor-with-slnx" { 4 } else { 18 };
        s.respond(
            "textDocument/references",
            json!([{
                "uri": uri_of(&path),
                "range": { "start": { "line": 0, "character": col }, "end": { "line": 0, "character": col + 6 } }
            }]),
        );
        let refs = h
            .mgr
            .references_streaming(doc, Pos::new(0, col), true, true, false, Default::default(), None)
            .await
            .unwrap();
        assert_eq!(refs.locations.len(), 1, "{setup}");
        assert!(
            !hook_called.load(Ordering::SeqCst),
            "{setup}: solution/project-backed Roslyn search must not scan disk candidates"
        );
        assert_eq!(s.requested("textDocument/references").len(), 1, "{setup}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn roslyn_widens_loose_csharp_files_without_workspace_projects() {
    for has_fsproj in [false, true] {
        let h = harness_for("csharp", "cs", &[(ROSLYN, incremental_caps())], &[]);
        if has_fsproj {
            std::fs::write(h.root.join("Tool.fsproj"), "<Project />").unwrap();
        }
        let other = h.root.join("Other.cs");
        std::fs::write(&other, "class Other { void M() => Target(); }\n").unwrap();
        let hook_called = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let called = hook_called.clone();
        h.mgr.set_candidates_hook(Box::new(move |_, _| {
            called.store(true, Ordering::SeqCst);
            ide_lsp::CandidateFiles { files: vec![other.clone()], limit_hit: false }
        }));
        let (doc, path) = h.open("Main.cs", "class Main { void Target() {} }\n");
        h.wait_status(ROSLYN, ServerStatus::Ready).await;
        let s = h.launcher.state(ROSLYN);
        s.respond(
            "textDocument/references",
            json!([{
                "uri": uri_of(&path),
                "range": { "start": { "line": 0, "character": 18 }, "end": { "line": 0, "character": 24 } }
            }]),
        );
        let _ = h.mgr.references_streaming(doc, Pos::new(0, 18), true, true, false, Default::default(), None).await;
        assert!(
            hook_called.load(Ordering::SeqCst),
            "loose C# workspace (fsproj={has_fsproj}) should still widen candidates"
        );
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn cancelling_a_references_search_stops_the_candidate_search_and_closes_files() {
    let (h, s) = scope_harness();
    h.mgr.set_candidates_hook(Box::new(|_, cancel| {
        while !cancel.is_cancelled() {
            std::thread::sleep(Duration::from_millis(5));
        }
        ide_lsp::CandidateFiles::default()
    }));
    let (doc, _) = h.open("a.mk", "def target\n");
    h.wait_status("mock", ServerStatus::Ready).await;
    let cancel = ide_core::CancellationToken::new();
    let later = cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(100)).await;
        later.cancel();
    });
    let err = h.mgr.references_streaming(doc, Pos::new(0, 5), true, true, true, cancel, None).await.unwrap_err();
    assert_eq!(err.kind, ide_core::error::ErrorKind::Cancelled);

    // Cancelled while the server answers with a file opened for the search.
    let b = h.root.join("b.mk");
    std::fs::write(&b, "call target\n").unwrap();
    grep_candidates(&h);
    let slow = uri_of(&b);
    let inner = open_files_only(vec![]);
    let gate = Arc::new(Gate::default());
    let held = gate.clone();
    *s.responder.lock() = Some(Arc::new(move |s, method, params| {
        if s.docs.lock().contains_key(&slow) {
            held.hold();
        }
        inner(s, method, params)
    }));
    let cancel = ide_core::CancellationToken::new();
    let mgr = h.mgr.clone();
    let search = tokio::spawn({
        let cancel = cancel.clone();
        async move { mgr.references_streaming(doc, Pos::new(0, 5), true, true, true, cancel, None).await }
    });
    eventually(|| gate.entered()).await;
    cancel.cancel();
    // Returns while the server still holds the answer.
    let err = search.await.unwrap().unwrap_err();
    assert_eq!(err.kind, ide_core::error::ErrorKind::Cancelled);
    eventually(|| uris(&s.notified("textDocument/didClose")) == vec![uri_of(&b)]).await;
    gate.open();
}

#[tokio::test(flavor = "multi_thread")]
async fn diagnostics_of_files_opened_for_a_search_stay_out_of_problems() {
    let h = harness(&[("mock", incremental_caps())]);
    let s = h.launcher.state("mock");
    grep_candidates(&h);
    let b = h.root.join("b.mk");
    std::fs::write(&b, "call target\n").unwrap();
    let (doc, a) = h.open("a.mk", "def target\n");
    let diag = json!([{ "range": {"start":{"line":0,"character":0},"end":{"line":0,"character":1}}, "message": "e" }]);
    let inner = open_files_only(vec![]);
    let (temp, user, d) = (uri_of(&b), uri_of(&a), diag.clone());
    *s.responder.lock() = Some(Arc::new(move |s, method, params| {
        if s.docs.lock().contains_key(&temp) {
            for uri in [&temp, &user] {
                s.peer().notify("textDocument/publishDiagnostics", json!({ "uri": uri, "diagnostics": d })).unwrap();
            }
        }
        inner(s, method, params)
    }));
    h.wait_status("mock", ServerStatus::Ready).await;
    eventually(|| s.docs.lock().len() == 1).await;

    let refs =
        h.mgr.references_streaming(doc, Pos::new(0, 5), true, true, true, Default::default(), None).await.unwrap();
    assert_eq!(refs.locations.len(), 2);
    // Published right after the didClose (analysis still running): dropped too.
    s.peer().notify("textDocument/publishDiagnostics", json!({ "uri": uri_of(&b), "diagnostics": diag })).unwrap();
    s.peer().notify("textDocument/publishDiagnostics", json!({ "uri": uri_of(&a), "diagnostics": [] })).unwrap();
    eventually(|| diagnostics_for(&h, &a) == 2).await;
    assert_eq!(diagnostics_for(&h, &b), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn opening_a_file_during_a_search_takes_it_over() {
    let h = harness(&[("mock", incremental_caps())]);
    let s = h.launcher.state("mock");
    grep_candidates(&h);
    let b = h.root.join("b.mk");
    std::fs::write(&b, "call target\n").unwrap();
    let (doc, _) = h.open("a.mk", "def target\n");
    let slow = uri_of(&b);
    let inner = open_files_only(vec![]);
    let gate = Arc::new(Gate::default());
    let held = gate.clone();
    *s.responder.lock() = Some(Arc::new(move |s, method, params| {
        if s.docs.lock().get(&slow).is_some_and(|t| t.starts_with("call")) {
            held.hold();
        }
        inner(s, method, params)
    }));
    h.wait_status("mock", ServerStatus::Ready).await;
    eventually(|| s.docs.lock().len() == 1).await;

    let mgr = h.mgr.clone();
    let search = tokio::spawn(async move {
        mgr.references_streaming(doc, Pos::new(0, 5), true, true, true, Default::default(), None).await
    });
    // The server answers with the copy opened for the search.
    eventually(|| gate.entered()).await;
    let user_doc = DocId::next();
    h.mgr.did_open(user_doc, &b, &h.lang, 7, "edited target\n");
    eventually(|| s.docs.lock().get(&uri_of(&b)).map(String::as_str) == Some("edited target\n")).await;
    gate.open();
    search.await.unwrap().unwrap();

    // The temporary copy was closed before the user's didOpen, and the user's stays open.
    let events: Vec<(String, Value)> = s
        .notifications
        .lock()
        .iter()
        .filter(|(m, p)| m.starts_with("textDocument/did") && p["textDocument"]["uri"] == uri_of(&b))
        .map(|(m, p)| (m.clone(), p["textDocument"]["version"].clone()))
        .collect();
    assert_eq!(
        events,
        vec![
            ("textDocument/didOpen".to_owned(), json!(0)),
            ("textDocument/didClose".to_owned(), Value::Null),
            ("textDocument/didOpen".to_owned(), json!(7)),
        ]
    );
    assert_eq!(s.docs.lock().get(&uri_of(&b)).map(String::as_str), Some("edited target\n"));
    // Its diagnostics are the user's again.
    s.peer().notify("textDocument/publishDiagnostics", json!({ "uri": uri_of(&b), "diagnostics": [] })).unwrap();
    eventually(|| diagnostics_for(&h, &b) == 1).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn an_empty_answer_while_indexing_is_retried_when_indexing_ends() {
    let h = harness(&[("mock", incremental_caps())]);
    let s = h.launcher.state("mock");
    let (doc, path) = h.open("a.mk", "def target\n");
    h.wait_status("mock", ServerStatus::Ready).await;
    let peer = s.peer();
    peer.notify("$/progress", json!({ "token": "idx", "value": { "kind": "begin", "title": "Indexing" } })).unwrap();
    h.wait_status("mock", ServerStatus::Busy).await;
    // Nothing found while indexing; indexing ends once that answer is out.
    s.respond("textDocument/references", Value::Array(occurrences(&uri_of(&path), "def target\n")));
    let answered = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let first = answered.clone();
    *s.responder.lock() = Some(Arc::new(move |_, method, _| {
        (method == "textDocument/references" && !first.swap(true, Ordering::SeqCst)).then(|| json!([]))
    }));
    tokio::spawn(async move {
        eventually(|| answered.load(Ordering::SeqCst)).await;
        peer.notify("$/progress", json!({ "token": "idx", "value": { "kind": "end" } })).unwrap();
    });
    let refs =
        h.mgr.references_streaming(doc, Pos::new(0, 5), true, true, true, Default::default(), None).await.unwrap();
    assert_eq!(refs.locations.len(), 1);
    assert_eq!(refs.incomplete, None);
    assert_eq!(s.requested("textDocument/references").len(), 2);

    // While the server works, results are taken as they are; finding nothing is flagged.
    s.peer()
        .notify("$/progress", json!({ "token": "again", "value": { "kind": "begin", "title": "Indexing" } }))
        .unwrap();
    h.wait_status("mock", ServerStatus::Busy).await;
    let refs =
        h.mgr.references_streaming(doc, Pos::new(0, 5), true, true, true, Default::default(), None).await.unwrap();
    assert_eq!((refs.locations.len(), refs.incomplete), (1, None));
    s.respond("textDocument/references", json!([]));
    let refs =
        h.mgr.references_streaming(doc, Pos::new(0, 5), true, false, true, Default::default(), None).await.unwrap();
    assert_eq!(refs.locations.len(), 0);
    assert_eq!(refs.incomplete, Some(ReferencesIncomplete::Indexing));
}

#[tokio::test(flavor = "multi_thread")]
async fn rename_edits_files_outside_the_analysis_scope() {
    let (h, s) = scope_harness();
    grep_candidates(&h);
    let b = h.root.join("b.mk");
    std::fs::write(&b, "call target\n").unwrap();
    let (doc, a) = h.open("a.mk", "def target\n");
    h.wait_status("mock", ServerStatus::Ready).await;
    eventually(|| s.docs.lock().len() == 1).await;
    let edit = h.mgr.rename(doc, Pos::new(0, 5), "renamed".into(), Default::default()).await.unwrap().edit;
    let mut paths: Vec<PathBuf> = edit
        .files
        .iter()
        .map(|f| match f {
            FileEdit::Edit { path, .. } => path.to_path_buf(),
            _ => panic!("unexpected {f:?}"),
        })
        .collect();
    paths.sort();
    assert_eq!(paths, vec![a, b.clone()]);
    eventually(|| uris(&s.notified("textDocument/didClose")) == vec![uri_of(&b)]).await;
}

/// tsserver project registrations sent through vtsls, without the `geterr` that follows the first.
fn project_requests(s: &MockState) -> Vec<Value> {
    s.requested("workspace/executeCommand").into_iter().filter(|r| r["arguments"][0] != "geterr").collect()
}

#[tokio::test]
async fn external_projects_are_capability_gated_and_follow_lifecycle() {
    for capable in [false, true] {
        let mut caps = incremental_caps();
        caps["executeCommandProvider"] = json!({ "commands": if capable {
            vec!["typescript.tsserverRequest"]
        } else { vec!["_typescript.organizeImports"] } });
        let h = harness_configured("typescript", "ts", &[("arbitrary-name", caps)], |cfg| {
            cfg.tsserver_project = true;
        });
        let s = h.launcher.state("arbitrary-name");
        s.respond("workspace/executeCommand", json!({ "success": true, "body": true }));
        std::fs::write(h.root.join("unopened.ts"), "export const helper = 1;").unwrap();
        h.open("main.ts", "helper");
        h.wait_status("arbitrary-name", ServerStatus::Ready).await;
        if !capable {
            assert!(s.requested("workspace/executeCommand").is_empty());
            h.mgr.shutdown_all().await;
            assert!(s.requested("workspace/executeCommand").is_empty());
            continue;
        }
        let requests = project_requests(&s);
        assert_eq!(requests[0]["arguments"][0], "openExternalProject");
        assert_eq!(requests[0]["arguments"][1]["rootFiles"].as_array().unwrap().len(), 2);
        assert_eq!(s.docs.lock().len(), 1, "registration must not open source documents");
        std::fs::write(h.root.join("new.ts"), "export const newHelper = 1;").unwrap();
        h.mgr.project_files_changed([&h.root.join("new.ts")]);
        eventually(|| project_requests(&s).len() >= 2).await;
        assert_eq!(project_requests(&s)[1]["arguments"][1]["rootFiles"].as_array().unwrap().len(), 3);
        std::fs::rename(h.root.join("new.ts"), h.root.join("renamed.ts")).unwrap();
        h.mgr.project_files_changed([&h.root.join("renamed.ts")]);
        eventually(|| project_requests(&s).len() >= 3).await;
        assert!(project_requests(&s)[2].to_string().contains("renamed.ts"));
        std::fs::remove_file(h.root.join("renamed.ts")).unwrap();
        h.mgr.project_files_changed([&h.root.join("renamed.ts")]);
        eventually(|| project_requests(&s).len() >= 4).await;
        let id = h.mgr.servers()[0].id;
        h.mgr.restart(id).await.unwrap();
        h.wait_status("arbitrary-name", ServerStatus::Ready).await;
        eventually(|| {
            s.requested("workspace/executeCommand")
                .iter()
                .filter(|r| r["arguments"][0] == "openExternalProject")
                .count()
                >= 5
        })
        .await;
        std::fs::write(h.root.join("tsconfig.json"), "{}").unwrap();
        h.mgr.project_files_changed([&h.root.join("tsconfig.json")]);
        eventually(|| {
            s.requested("workspace/executeCommand")
                .iter()
                .filter(|r| r["arguments"][0] == "closeExternalProject")
                .count()
                >= 2
        })
        .await;
        h.mgr.shutdown_all().await;
    }
}

#[tokio::test]
async fn external_projects_carry_plugin_files_and_module_aliases() {
    let mut caps = incremental_caps();
    caps["executeCommandProvider"] = json!({ "commands": ["typescript.tsserverRequest"] });
    let h = harness_configured("vue", "vue", &[("vtsls", caps)], |cfg| {
        cfg.tsserver_project = true;
        cfg.tsserver_project_extras.extensions = vec!["vue".into()];
        cfg.tsserver_project_extras.paths.insert("@/*".into(), vec!["/project/src/*".into()]);
    });
    let s = h.launcher.state("vtsls");
    s.respond("workspace/executeCommand", json!({ "success": true, "body": true }));
    s.respond("textDocument/references", json!([]));
    // vtsls answers from one file until its project reports diagnostics: loading till then,
    // so an empty usage count is not final.
    let diagnostics = Arc::new(Gate::default());
    let gate = diagnostics.clone();
    *s.responder.lock() = Some(Arc::new(move |_, method, params| {
        if method == "workspace/executeCommand" && params["arguments"][0] == "geterr" {
            gate.hold();
            return Some(Value::Null);
        }
        None
    }));
    std::fs::write(h.root.join("format.js"), "export const sum = 1;").unwrap();
    let (doc, app) = h.open("App.vue", "<script>import { sum } from '@/format'</script>");
    h.wait_status("vtsls", ServerStatus::Busy).await;
    eventually(|| diagnostics.entered()).await;
    let geterr = s.requested("workspace/executeCommand").into_iter().find(|r| r["arguments"][0] == "geterr").unwrap();
    assert_eq!(geterr["arguments"][1]["files"], json!([app]), "an open file has a project in tsserver");
    assert_eq!(geterr["arguments"][2]["isAsync"], true);
    let refs =
        h.mgr.references_streaming(doc, Pos::new(0, 18), false, false, true, Default::default(), None).await.unwrap();
    assert_eq!(refs.incomplete, Some(ReferencesIncomplete::Indexing));
    diagnostics.open();
    h.wait_status("vtsls", ServerStatus::Ready).await;
    let refs =
        h.mgr.references_streaming(doc, Pos::new(0, 18), false, false, true, Default::default(), None).await.unwrap();
    assert_eq!(refs.incomplete, None);
    let requests = s.requested("workspace/executeCommand");
    let args = &requests[0]["arguments"][1];
    assert_eq!(requests[0]["arguments"][0], "openExternalProject");
    assert_eq!(args["rootFiles"].as_array().unwrap().len(), 2, "{args}");
    assert_eq!(args["options"]["paths"], json!({ "@/*": ["/project/src/*"] }));
    std::fs::write(h.root.join("Cart.vue"), "<script></script>").unwrap();
    h.mgr.project_files_changed([&h.root.join("Cart.vue")]);
    eventually(|| project_requests(&s).len() >= 2).await;
    assert!(project_requests(&s)[1].to_string().contains("Cart.vue"));
    assert_eq!(s.requested("workspace/executeCommand").len(), 3, "geterr only after the first registration");
    h.mgr.shutdown_all().await;
}

#[tokio::test]
async fn external_projects_take_and_drop_script_libraries() {
    let mut caps = incremental_caps();
    caps["executeCommandProvider"] = json!({ "commands": ["typescript.tsserverRequest"] });
    let h = harness_configured("javascript", "js", &[("vtsls", caps)], |cfg| cfg.tsserver_project = true);
    let s = h.launcher.state("vtsls");
    s.respond("workspace/executeCommand", json!({ "success": true, "body": true }));
    let outside = tempfile::tempdir().unwrap();
    let (types, helper) = (outside.path().join("types.d.ts"), outside.path().join("helper.js"));
    std::fs::write(&types, "declare const App: string;").unwrap();
    std::fs::write(&helper, "function help() {}").unwrap();
    h.open("main.js", "App");
    h.wait_status("vtsls", ServerStatus::Ready).await;
    let registered = |n: usize| {
        let args = project_requests(&s)[n]["arguments"][1].clone();
        let files: Vec<PathBuf> =
            args["rootFiles"].as_array().unwrap().iter().map(|f| f["fileName"].as_str().unwrap().into()).collect();
        (files, args["options"].clone())
    };
    let (sources, plain) = registered(0);
    assert_eq!((plain["moduleDetection"].as_str(), plain.get("lib")), (Some("force"), None));

    // Two contributors are merged; setting the same again asks for nothing.
    let first = ide_lsp::ScriptLibraries {
        files: vec![types.clone(), outside.path().join("missing.d.ts")],
        lib: vec!["lib.es2020.d.ts".into()],
        shared_globals: false,
    };
    h.mgr.set_script_libraries("a", first.clone());
    eventually(|| project_requests(&s).len() >= 2).await;
    let (files, options) = registered(1);
    assert_eq!(files.len(), sources.len() + 1);
    assert!(files.contains(&types));
    assert_eq!((&options["lib"], &options["moduleDetection"]), (&json!(["lib.es2020.d.ts"]), &json!("force")));
    // The open files are checked again: once for the first registration, once for the change.
    let checks = || s.requested("workspace/executeCommand").iter().filter(|r| r["arguments"][0] == "geterr").count();
    eventually(|| checks() == 2).await;
    h.mgr.set_script_libraries("a", first);
    let second = ide_lsp::ScriptLibraries { files: vec![helper.clone()], shared_globals: true, ..Default::default() };
    h.mgr.set_script_libraries("b", second);
    eventually(|| project_requests(&s).len() >= 3).await;
    let (files, options) = registered(2);
    assert!(files.contains(&types) && files.contains(&helper));
    assert_eq!((&options["lib"], &options["moduleDetection"]), (&json!(["lib.es2020.d.ts"]), &json!("legacy")));

    // Options alone count as a change too.
    let options_only = ide_lsp::ScriptLibraries { shared_globals: true, ..Default::default() };
    h.mgr.set_script_libraries("a", options_only);
    eventually(|| project_requests(&s).len() >= 4).await;
    assert_eq!(registered(3).1.get("lib"), None);

    h.mgr.set_script_libraries("a", Default::default());
    h.mgr.set_script_libraries("b", Default::default());
    eventually(|| project_requests(&s).len() >= 5).await;
    assert_eq!(registered(4), (sources, plain));

    // A tree with its own configuration takes none.
    std::fs::write(h.root.join("jsconfig.json"), "{}").unwrap();
    h.mgr.set_script_libraries("b", ide_lsp::ScriptLibraries { files: vec![helper], ..Default::default() });
    eventually(|| project_requests(&s).len() >= 6).await;
    assert_eq!(project_requests(&s)[5]["arguments"][0], "closeExternalProject");
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn gopls_interactive_command_validates_before_execution_and_applies_edits() {
    let mut caps = incremental_caps();
    caps["experimental"] = json!({"interactiveResolveProvider": {"kinds": ["command"]}});
    caps["executeCommandProvider"] = json!({"commands": ["gopls.implement_interface", "gopls.add_test"]});
    let h = harness(&[("gopls", caps)]);
    let (doc, path) = h.open("probe.mk", "type T struct{}\n");
    h.wait_status("gopls", ServerStatus::Ready).await;
    let s = h.launcher.state("gopls");
    let server = h.mgr.servers()[0].id;
    assert_eq!(
        s.requested("initialize")[0]["capabilities"]["experimental"]["interactiveResolve"],
        json!({"inputTypes": ["string", "enum", "lazyEnum", "file"]})
    );
    let new_file = h.root.join("probe_test.go");
    let insert = |text: &str| json!({"range": {"start": {"line": 0, "character": 0}, "end": {"line": 0, "character": 0}}, "newText": text});
    // As gopls sends them: the open file at the version it was sent, and a new file at version 0,
    // as every file gopls read from disk.
    let implemented = json!({"documentChanges": [{"textDocument": {"uri": uri_of(&path), "version": 1}, "edits": [insert("// generated\n")]}]});
    let test_added = json!({"documentChanges": [{"kind": "create", "uri": uri_of(&new_file)}, {
        "textDocument": {"uri": uri_of(&new_file), "version": 0},
        "edits": [insert("package probe_test\n"), insert("\nimport \"testing\"\n")]
    }]});
    *s.responder.lock() = Some(Arc::new(move |s, method, p| {
        if method == "command/resolve" {
            let valid = p["formAnswers"][0]["value"] == "pkg.I";
            return Some(if valid {
                json!({"command": p["command"], "arguments": p["arguments"], "formAnswers": p["formAnswers"]})
            } else {
                json!({"command": p["command"], "arguments": p["arguments"], "formFields": [{"id": "interface", "description": "Enter interface", "required": true, "type": {"kind": "string"}, "error": if p["formAnswers"].as_array().is_some_and(|a| !a.is_empty()) { "Unknown interface" } else { "" }}]})
            });
        }
        if method == "workspace/executeCommand" {
            let edit = if p["command"] == "gopls.add_test" {
                test_added.clone()
            } else {
                assert_eq!(p["formAnswers"], json!([{"id": "interface", "value": "pkg.I"}]));
                implemented.clone()
            };
            let reply: Value = tokio::task::block_in_place(|| {
                tokio::runtime::Handle::current().block_on(s.peer().request(
                    "workspace/applyEdit",
                    json!({ "edit": edit }),
                    None,
                ))
            })
            .unwrap();
            assert_eq!(reply, json!({"applied": true}));
            return Some(Value::Null);
        }
        None
    }));
    let applied = Arc::new(Mutex::new(Vec::new()));
    let received = applied.clone();
    // The project's documents answer, as the IDE's hook does.
    let documents =
        ide_workspace::Documents::new(Arc::new(ide_core::NullSink), Box::new(|_, _| LanguageId::plain_text()));
    h.mgr.set_apply_edit_hook(Box::new(move |edit| {
        received.lock().push(edit.clone());
        documents.apply_server_edit(edit).is_ok()
    }));
    let command = Command {
        title: "Implement".into(),
        command: "gopls.implement_interface".into(),
        arguments: vec![json!({"location": 1})],
    };
    let token = ide_core::CancellationToken::new;
    let initial = h.mgr.resolve_command(doc, server, command.clone(), vec![], token()).await.unwrap().unwrap();
    assert_eq!(initial.form_fields[0].description, "Enter interface");
    let invalid = h
        .mgr
        .resolve_command(
            doc,
            server,
            command.clone(),
            vec![FormAnswer { id: "interface".into(), value: "bad".into() }],
            token(),
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(invalid.form_fields[0].error.as_deref(), Some("Unknown interface"));
    assert!(applied.lock().is_empty());
    assert!(s.requested("workspace/executeCommand").is_empty());
    let cancelled = token();
    cancelled.cancel();
    let err = h.mgr.resolve_command(doc, server, command.clone(), vec![], cancelled).await.unwrap_err();
    assert_eq!(err.kind, ide_core::error::ErrorKind::Cancelled);
    let cancelled = token();
    cancelled.cancel();
    let err = h.mgr.execute_action_command(doc, server, command.clone(), vec![], cancelled).await.unwrap_err();
    assert_eq!(err.kind, ide_core::error::ErrorKind::Cancelled);
    assert!(applied.lock().is_empty());
    assert!(s.requested("workspace/executeCommand").is_empty());
    let validated = h
        .mgr
        .resolve_command(
            doc,
            server,
            command,
            vec![FormAnswer { id: "interface".into(), value: "pkg.I".into() }],
            token(),
        )
        .await
        .unwrap()
        .unwrap();
    assert!(validated.form_fields.is_empty());
    h.mgr.execute_action_command(doc, server, validated.command, validated.form_answers, token()).await.unwrap();
    assert_eq!(applied.lock().len(), 1);
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "// generated\ntype T struct{}\n");
    let created = h
        .mgr
        .execute_action_command(
            doc,
            server,
            Command { title: "Test".into(), command: "gopls.add_test".into(), arguments: vec![] },
            vec![],
            token(),
        )
        .await
        .unwrap();
    assert_eq!(created, vec![new_file.clone()]);
    // A created file takes the system line separator (CRLF on Windows).
    assert_eq!(
        std::fs::read_to_string(&new_file).unwrap().replace("\r\n", "\n"),
        "package probe_test\n\nimport \"testing\"\n"
    );
}

/// gopls asks the remaining interactive input types for its newer refactorings: `enum` (a
/// static choice, e.g. a struct-tag naming rule), `lazyEnum` (a symbol search the client
/// queries with `interactive/listEnum`) and `file` (a document URI). The client capability
/// advertises all of them, their forms parse, and the entries round-trip.
#[tokio::test(flavor = "multi_thread")]
async fn gopls_interactive_enum_lazy_enum_and_file_fields_are_supported() {
    let mut caps = incremental_caps();
    caps["experimental"] = json!({"interactiveResolveProvider": {"kinds": ["command"]}});
    caps["executeCommandProvider"] = json!({"commands": ["gopls.modify_tags"]});
    let h = harness(&[("gopls", caps)]);
    let (doc, _) = h.open("probe.mk", "type T struct{}\n");
    h.wait_status("gopls", ServerStatus::Ready).await;
    let s = h.launcher.state("gopls");
    let server = h.mgr.servers()[0].id;
    assert_eq!(
        s.requested("initialize")[0]["capabilities"]["experimental"]["interactiveResolve"],
        json!({"inputTypes": ["string", "enum", "lazyEnum", "file"]})
    );
    *s.responder.lock() = Some(Arc::new(move |_, method, p| {
        if method == "command/resolve" {
            return Some(json!({
                "command": p["command"], "arguments": p["arguments"],
                "formFields": [
                    {"id": "transform", "description": "Naming convention", "required": true,
                     "type": {"kind": "enum", "entries": [{"value": "snakecase", "description": "snake_case"}, {"value": "camelcase", "description": "camelCase"}]},
                     "default": "camelcase"},
                    {"id": "interface", "description": "Interface", "required": true,
                     "type": {"kind": "lazyEnum", "source": "workspaceSymbol", "config": {"kinds": [11]}}},
                    {"id": "output", "description": "Output file", "required": false,
                     "type": {"kind": "file", "existence": 3, "type": 1, "filters": ["go"]}},
                ],
            }));
        }
        if method == "interactive/listEnum" {
            assert_eq!(p["source"], json!("workspaceSymbol"));
            assert_eq!(p["config"], json!({"kinds": [11]}));
            return Some(json!([{ "value": "io.Reader", "description": "interface io.Reader" }]));
        }
        None
    }));
    let token = ide_core::CancellationToken::new;
    let command = Command { title: "Tags".into(), command: "gopls.modify_tags".into(), arguments: vec![] };
    let form = h.mgr.resolve_command(doc, server, command, vec![], token()).await.unwrap().unwrap();
    let [transform, interface, output] = &form.form_fields[..] else { panic!("three fields") };
    assert_eq!(transform.id, "transform");
    match &transform.field_type {
        FormFieldType::Enum { entries } => {
            assert_eq!(entries[0].value, "snakecase");
            assert_eq!(entries[0].description, "snake_case");
        }
        other => panic!("enum field: {other:?}"),
    }
    match &interface.field_type {
        FormFieldType::LazyEnum { source, config } => {
            assert_eq!(source, "workspaceSymbol");
            assert_eq!(config.as_ref().unwrap(), &json!({"kinds": [11]}));
        }
        other => panic!("lazyEnum field: {other:?}"),
    }
    match &output.field_type {
        FormFieldType::File { existence, file_type, filters } => {
            assert_eq!(*existence, 3);
            assert_eq!(*file_type, 1);
            assert_eq!(filters, &["go"]);
        }
        other => panic!("file field: {other:?}"),
    }
    // A lazyEnum's entries come from the server as the user types, echoing source and config.
    let entries = h
        .mgr
        .resolve_enum(
            doc,
            server,
            EnumQuery { source: "workspaceSymbol".into(), config: Some(json!({"kinds": [11]})), query: "read".into() },
            token(),
        )
        .await
        .unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].value, "io.Reader");
    assert_eq!(entries[0].description, "interface io.Reader");
    assert_eq!(s.requested("interactive/listEnum")[0]["query"], json!("read"));
    // A server without interactive resolution resolves nothing instead of erroring.
    let plain = harness(&[("plain", incremental_caps())]);
    let (pdoc, _) = plain.open("probe.mk", "x\n");
    plain.wait_status("plain", ServerStatus::Ready).await;
    let pserver = plain.mgr.servers()[0].id;
    let entries = plain
        .mgr
        .resolve_enum(
            pdoc,
            pserver,
            EnumQuery { source: "workspaceSymbol".into(), config: None, query: String::new() },
            token(),
        )
        .await
        .unwrap();
    assert!(entries.is_empty());
    // A kind the client does not render (bool, number, list) still refuses the command.
    *s.responder.lock() = Some(Arc::new(move |_, method, p| {
        if method == "command/resolve" {
            return Some(json!({
                "command": p["command"], "arguments": p["arguments"],
                "formFields": [{"id": "count", "description": "Times", "required": false, "type": {"kind": "number"}}],
            }));
        }
        None
    }));
    let command = Command { title: "Tags".into(), command: "gopls.modify_tags".into(), arguments: vec![] };
    let err = h.mgr.resolve_command(doc, server, command, vec![], token()).await.unwrap_err();
    assert!(err.message.contains("unsupported command input type"), "{err}");
    h.mgr.shutdown_all().await;
    plain.mgr.shutdown_all().await;
}

/// bash-language-server formats a whole file with `Position.create(Number.MAX_VALUE,
/// Number.MAX_VALUE)` as its end, a float far past `u32` on the wire.
#[tokio::test(flavor = "multi_thread")]
async fn a_formatting_answer_past_the_u32_range_is_kept() {
    let h = harness(&[("mock", incremental_caps())]);
    let (doc, _) = h.open("probe.mk", "if true; then\n      echo hi\nfi\n");
    h.wait_status("mock", ServerStatus::Ready).await;
    let s = h.launcher.state("mock");
    let end = json!({ "line": f64::MAX, "character": f64::MAX });
    s.respond(
        "textDocument/formatting",
        json!([{ "range": { "start": { "line": 0, "character": 0 }, "end": end }, "newText": "if true; then\n  echo hi\nfi\n" }]),
    );
    let options = FormatOptions {
        tab_size: 2,
        insert_spaces: true,
        on_save: false,
        tool: None,
        lsp_only: false,
        indent_chosen: false,
    };
    let edits = h.mgr.format(doc, None, options).await.unwrap();
    // Applying it clamps the end to the document's.
    assert_eq!(edits.len(), 1);
    assert_eq!(edits[0].range, rng(0, 0, u32::MAX, u32::MAX));
    assert_eq!(edits[0].new_text, "if true; then\n  echo hi\nfi\n");
}

#[tokio::test(flavor = "multi_thread")]
async fn an_edit_to_apply_with_positions_past_the_u32_range_is_kept() {
    let h = harness(&[("mock", incremental_caps())]);
    let (_, path) = h.open("probe.mk", "x\n");
    h.wait_status("mock", ServerStatus::Ready).await;
    let s = h.launcher.state("mock");
    let applied = Arc::new(Mutex::new(Vec::new()));
    let received = applied.clone();
    h.mgr.set_apply_edit_hook(Box::new(move |edit| {
        received.lock().push(edit);
        true
    }));
    let range = json!({ "start": { "line": -1, "character": 2.5 }, "end": { "line": f64::MAX, "character": 1e10 } });
    let edit = json!({ "changes": { uri_of(&path): [{ "range": range, "newText": "" }] } });
    let reply: Result<Value, _> = s.peer().request("workspace/applyEdit", json!({ "edit": edit }), None).await;
    assert_eq!(reply.unwrap(), json!({ "applied": true }));
    let applied = applied.lock();
    let FileEdit::Edit { edits, .. } = &applied[0].files[0] else { panic!("{:?}", applied[0]) };
    assert_eq!(edits[0].range, rng(0, 2, u32::MAX, u32::MAX));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_diagnostic_past_the_u32_range_is_kept() {
    let h = harness(&[("mock", incremental_caps())]);
    let (_, path) = h.open("a.mk", "x\n");
    h.wait_status("mock", ServerStatus::Ready).await;
    let s = h.launcher.state("mock");
    let range = json!({ "start": { "line": 0, "character": 0 }, "end": { "line": f64::MAX, "character": f64::MAX } });
    let diagnostic = json!({ "range": range, "message": "whole file" });
    s.peer()
        .notify("textDocument/publishDiagnostics", json!({ "uri": uri_of(&path), "diagnostics": [diagnostic] }))
        .unwrap();
    eventually(|| h.events.lock().iter().any(|e| matches!(e, IdeEvent::Diagnostics { .. }))).await;
    let items = h
        .events
        .lock()
        .iter()
        .find_map(|e| match e {
            IdeEvent::Diagnostics { items, .. } => Some(items.clone()),
            _ => None,
        })
        .unwrap();
    assert_eq!(items.len(), 1, "{items:?}");
    assert_eq!(items[0].range, rng(0, 0, u32::MAX, u32::MAX));
}

#[tokio::test(flavor = "multi_thread")]
async fn interactive_capability_is_scoped_to_gopls() {
    let h = harness(&[("mock", incremental_caps())]);
    let (doc, _) = h.open("probe.mk", "x\n");
    h.wait_status("mock", ServerStatus::Ready).await;
    let s = h.launcher.state("mock");
    let experimental = &s.requested("initialize")[0]["capabilities"]["experimental"];
    assert!(experimental.get("interactiveResolve").is_none(), "{experimental}");
    let form = h
        .mgr
        .resolve_command(
            doc,
            h.mgr.servers()[0].id,
            Command { title: "Run".into(), command: "mock.run".into(), arguments: vec![json!(1)] },
            vec![],
            ide_core::CancellationToken::new(),
        )
        .await
        .unwrap();
    assert!(form.is_none());
    assert!(s.requested("command/resolve").is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn formatting_provider_selection_tracks_dynamic_registration() {
    let h = harness(&[("mock", json!({ "textDocumentSync": 1, "documentRangeFormattingProvider": true }))]);
    let (doc, _) = h.open("a.mk", "hello\n");
    h.wait_status("mock", ServerStatus::Ready).await;
    assert!(!h.mgr.can_format(doc).await.unwrap(), "a range provider alone cannot format the whole document");
    let peer = h.launcher.state("mock").peer();
    peer.request::<_, Value>(
        "client/registerCapability",
        json!({"registrations": [
            {"id": "formatter", "method": "textDocument/formatting"}
        ]}),
        None,
    )
    .await
    .unwrap();
    assert!(h.mgr.can_format(doc).await.unwrap());
    peer.request::<_, Value>(
        "client/unregisterCapability",
        json!({"unregisterations": [
            {"id": "formatter", "method": "textDocument/formatting"}
        ]}),
        None,
    )
    .await
    .unwrap();
    assert!(!h.mgr.can_format(doc).await.unwrap());
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn apple_clangd_warns_for_tidy_config_once_across_languages_and_restarts() {
    for language in ["c", "cpp", "objective-c", "objective-cpp"] {
        let h = harness_for(language, "src", &[("clangd", incremental_caps())], &[]);
        *h.launcher.state("clangd").binary.lock() = Some(PathBuf::from("/usr/bin/clangd"));
        std::fs::write(h.root.join(".clang-tidy"), "Checks: '-*,modernize-use-nullptr'").unwrap();
        h.open("main.src", "int *p = 0;");
        eventually(|| h.events.lock().iter().any(|e| matches!(e, IdeEvent::LanguageServerWarning { .. }))).await;
        let id = h.mgr.servers()[0].id;
        h.mgr.restart(id).await.unwrap();
        h.wait_status("clangd", ServerStatus::Ready).await;
        h.open("other.src", "int *p = 0;");
        h.mgr.shutdown_all().await;
        let events = h.events.lock();
        let warnings: Vec<_> = events
            .iter()
            .filter_map(|e| match e {
                IdeEvent::LanguageServerWarning { name, message, install_tool } => Some((name, message, install_tool)),
                _ => None,
            })
            .collect();
        assert_eq!(warnings.len(), 1, "{language}");
        assert_eq!(warnings[0].0, "clangd");
        assert!(warnings[0].1.contains(".clang-tidy"));
        assert_eq!(warnings[0].2, "clangd");
    }
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn clang_tidy_warning_requires_apple_binary_and_a_config() {
    for (binary, config) in [
        ("/usr/bin/clangd", false),
        ("/opt/homebrew/opt/llvm/bin/clangd", true),
        ("/Users/me/Library/Application Support/openidea/tools/clangd/bin/clangd", true),
    ] {
        let h = harness_for("cpp", "cpp", &[("clangd", incremental_caps())], &[]);
        *h.launcher.state("clangd").binary.lock() = Some(PathBuf::from(binary));
        if config {
            std::fs::write(h.root.join(".clang-tidy"), "Checks: '-*,modernize-use-nullptr'").unwrap();
        }
        h.open("main.cpp", "int *p = 0;");
        h.wait_status("clangd", ServerStatus::Ready).await;
        h.mgr.shutdown_all().await;
        assert!(!h.events.lock().iter().any(|e| matches!(e, IdeEvent::LanguageServerWarning { .. })), "{binary}");
    }
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn clang_tidy_config_for_a_later_opened_file_warns_on_a_running_server() {
    let h = harness_for("cpp", "cpp", &[("clangd", incremental_caps())], &[]);
    *h.launcher.state("clangd").binary.lock() = Some(PathBuf::from("/usr/bin/clangd"));
    h.open("main.cpp", "int *p = 0;");
    h.wait_status("clangd", ServerStatus::Ready).await;
    assert!(!h.events.lock().iter().any(|e| matches!(e, IdeEvent::LanguageServerWarning { .. })));
    std::fs::create_dir(h.root.join("nested")).unwrap();
    std::fs::write(h.root.join("nested/.clang-tidy"), "Checks: '-*,modernize-use-nullptr'").unwrap();
    h.open("nested/other.cpp", "int *p = 0;");
    eventually(|| h.events.lock().iter().any(|e| matches!(e, IdeEvent::LanguageServerWarning { .. }))).await;
    assert_eq!(h.mgr.servers().len(), 1);
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn configuration_definition_uses_java_without_yaml_definition_capability() {
    let mut caps = incremental_caps();
    caps["executeCommandProvider"] = json!({"commands": ["openidea.java.configuration"]});
    let h = harness_for("java", "java", &[("jdtls", caps)], &[]);
    std::fs::write(h.root.join("pom.xml"), "<project/>").unwrap();
    let s = h.launcher.state("jdtls");
    let target = uri_of(&h.root.join("Settings.java"));
    s.respond("workspace/executeCommand", json!({
        "locations": [{"uri": target, "range": {"start": {"line": 2, "character": 4}, "end": {"line": 2, "character": 11}}}],
        "keys": [{"name": "app.timeOut", "relaxed": true}], "roots": []
    }));
    let path = h.root.join("application.yml");
    let doc = DocId::next();
    h.mgr.did_open(doc, &path, &LanguageId::new("yaml"), 1, "app:\n  time-out: 5\n");
    let locations = h.mgr.goto(doc, Pos::new(1, 4), GotoKind::Definition).await.unwrap();
    assert_eq!(locations.len(), 1);
    assert_eq!(locations[0].range.start, Pos::new(2, 4));
    assert_eq!(s.requested("workspace/executeCommand")[0]["arguments"][1], "app.time-out");
    assert!(s.requested("textDocument/definition").is_empty());
}

/// java-analyzer answers Spring Boot configuration files itself; they are opened on it for
/// Go to Declaration and Find Usages, with the editor's text, and closed again.
#[tokio::test(flavor = "multi_thread")]
async fn spring_configuration_navigation_asks_java_analyzer_for_its_files() {
    let h = harness_for(
        "java",
        "java",
        &[("java-analyzer", incremental_caps()), ("jdtls", incremental_caps())],
        &["jdtls"],
    );
    std::fs::write(h.root.join("pom.xml"), "<project/>").unwrap();
    let s = h.launcher.state("java-analyzer");
    let field = uri_of(&h.root.join("AppProps.java"));
    let range = json!({"start": {"line": 6, "character": 16}, "end": {"line": 6, "character": 23}});
    s.respond("textDocument/definition", json!([{"uri": field, "range": range}]));
    s.respond("textDocument/references", json!([{"uri": uri_of(&h.root.join("Uses.java")), "range": range}]));
    let open = |name: &str, language: &str, text: &str| {
        let path = h.root.join(name);
        std::fs::write(&path, "stale on disk").unwrap();
        let doc = DocId::next();
        h.mgr.did_open(doc, &path, &LanguageId::new(language), 1, text);
        (doc, path)
    };

    // Navigation never starts it: until something else does, the file's own servers answer.
    let (doc, yaml) = open("application.yml", "yaml", "app:\n  timeout: 5\n");
    assert!(h.mgr.goto(doc, Pos::new(1, 4), GotoKind::Definition).await.unwrap_or_default().is_empty());
    assert!(h.statuses("java-analyzer").is_empty());
    h.open("AppProps.java", "class AppProps {}");
    h.wait_status("java-analyzer", ServerStatus::Ready).await;

    let found = h.mgr.goto(doc, Pos::new(1, 4), GotoKind::Definition).await.unwrap();
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].range.start, Pos::new(6, 16));
    let opened = s.notified("textDocument/didOpen");
    let sent = opened.iter().find(|v| v["textDocument"]["uri"] == uri_of(&yaml)).expect("opened on java-analyzer");
    assert_eq!(sent["textDocument"]["text"], "app:\n  timeout: 5\n");
    assert_eq!(s.requested("textDocument/definition")[0]["position"], json!({"line": 1, "character": 4}));
    eventually(|| s.notified("textDocument/didClose").iter().any(|v| v["textDocument"]["uri"] == uri_of(&yaml))).await;

    let (doc, _) = open("bootstrap-prod.properties", "properties", "app.timeout=5\n");
    let refs =
        h.mgr.references_streaming(doc, Pos::new(0, 6), false, true, true, Default::default(), None).await.unwrap();
    assert_eq!(refs.locations.len(), 1);
    assert_eq!(s.requested("textDocument/references")[0]["context"]["includeDeclaration"], false);

    // A key that no member is bound to goes to the code that reads it by name (`@Value`).
    s.respond("textDocument/definition", Value::Null);
    let elsewhere = json!({"uri": uri_of(&h.root.join("application-dev.yml")), "range": range});
    let read = json!({"uri": uri_of(&h.root.join("Uses.java")), "range": range});
    s.respond("textDocument/references", json!([elsewhere, read]));
    let (doc, _) = open("application-dev.yml", "yaml", "sucEnable: true\n");
    let found = h.mgr.goto(doc, Pos::new(0, 3), GotoKind::Definition).await.unwrap();
    assert_eq!(found.iter().map(|l| l.path.to_path_buf()).collect::<Vec<_>>(), [h.root.join("Uses.java")]);

    // Other YAML is not sent, and jdtls is never started for any of it.
    let asked = s.requested("textDocument/definition").len();
    let (doc, other) = open("deployment.yml", "yaml", "app:\n  timeout: 5\n");
    assert!(h.mgr.goto(doc, Pos::new(1, 4), GotoKind::Definition).await.unwrap_or_default().is_empty());
    assert_eq!(s.requested("textDocument/definition").len(), asked);
    assert!(!s.notified("textDocument/didOpen").iter().any(|v| v["textDocument"]["uri"] == uri_of(&other)));
    assert!(h.statuses("jdtls").is_empty());
    h.mgr.shutdown_all().await;
}

/// Where java-analyzer is turned off or not installed, the files are left to their own servers.
#[tokio::test(flavor = "multi_thread")]
async fn spring_configuration_navigation_skips_java_analyzer_when_it_is_not_the_java_server() {
    for missing in [false, true] {
        let h = harness_for(
            "java",
            "java",
            &[("java-analyzer", incremental_caps()), ("jdtls", incremental_caps())],
            &["jdtls"],
        );
        std::fs::write(h.root.join("pom.xml"), "<project/>").unwrap();
        if missing {
            h.launcher.state("java-analyzer").missing.store(true, Ordering::SeqCst);
        } else {
            h.mgr.set_servers_hook(Box::new(|_, configs| {
                configs.iter().filter(|c| c.name != "java-analyzer").cloned().collect()
            }));
        }
        let path = h.root.join("application.yml");
        std::fs::write(&path, "app:\n  timeout: 5\n").unwrap();
        let doc = DocId::next();
        h.mgr.did_open(doc, &path, &LanguageId::new("yaml"), 1, "app:\n  timeout: 5\n");
        let found = h.mgr.goto(doc, Pos::new(1, 4), GotoKind::Definition).await.unwrap_or_default();
        assert!(found.is_empty(), "missing={missing}");
        let s = h.launcher.state("java-analyzer");
        assert!(s.notified("textDocument/didOpen").is_empty() && s.requested("textDocument/definition").is_empty());
        if !missing {
            assert!(h.statuses("java-analyzer").is_empty());
        }
        h.mgr.shutdown_all().await;
    }
}

const SPRING_YAML: &str = "app:\n  timeout: 5\n";

fn app_props_field(h: &Harness) -> Value {
    json!([{"uri": uri_of(&h.root.join("AppProps.java")), "range": {
        "start": {"line": 6, "character": 16}, "end": {"line": 6, "character": 23}}}])
}

/// Opens `application.yml` as YAML once java-analyzer is ready.
async fn open_spring_yaml(h: &Harness) -> (DocId, PathBuf) {
    std::fs::write(h.root.join("pom.xml"), "<project/>").unwrap();
    h.open("AppProps.java", "class AppProps {}");
    h.wait_status("java-analyzer", ServerStatus::Ready).await;
    let yaml = h.root.join("application.yml");
    std::fs::write(&yaml, SPRING_YAML).unwrap();
    let doc = DocId::next();
    h.mgr.did_open(doc, &yaml, &LanguageId::new("yaml"), 1, SPRING_YAML);
    (doc, yaml)
}

fn notified_for(s: &MockState, path: &Path, method: &str) -> usize {
    s.notified(method).iter().filter(|v| v["textDocument"]["uri"] == uri_of(path)).count()
}

/// Navigation left out of java-analyzer's features is not asked of it.
#[tokio::test(flavor = "multi_thread")]
async fn spring_configuration_navigation_follows_java_analyzer_features() {
    let h = harness_configured("java", "java", &[("java-analyzer", incremental_caps())], |cfg| {
        cfg.features = vec!["diagnostics".into()];
    });
    let s = h.launcher.state("java-analyzer");
    s.respond("textDocument/definition", app_props_field(&h));
    let (doc, yaml) = open_spring_yaml(&h).await;
    assert!(h.mgr.goto(doc, Pos::new(1, 4), GotoKind::Definition).await.unwrap_or_default().is_empty());
    assert_eq!(notified_for(&s, &yaml, "textDocument/didOpen"), 0);
    assert!(s.requested("textDocument/definition").is_empty());
    h.mgr.shutdown_all().await;
}

/// While a request holds the file on java-analyzer, another one would share text it may not
/// have: it leaves the file to its own servers. An answer the server withdraws is not a
/// cancelled navigation either.
#[tokio::test(flavor = "multi_thread")]
async fn spring_configuration_navigation_does_not_share_a_held_file() {
    let h = harness_for("java", "java", &[("java-analyzer", incremental_caps())], &[]);
    let s = h.launcher.state("java-analyzer");
    let gate = Arc::new(Gate::default());
    let (held, answer) = (gate.clone(), app_props_field(&h));
    *s.responder.lock() = Some(Arc::new(move |_, method, _| {
        (method == "textDocument/definition").then(|| {
            held.hold();
            answer.clone()
        })
    }));
    let (doc, yaml) = open_spring_yaml(&h).await;
    let first = h.mgr.goto(doc, Pos::new(1, 4), GotoKind::Definition);
    let second = async {
        eventually(|| gate.entered()).await;
        let found = h.mgr.goto(doc, Pos::new(1, 4), GotoKind::Definition).await.unwrap_or_default();
        gate.open();
        found
    };
    let (first, second) = tokio::join!(first, second);
    assert_eq!(first.unwrap().len(), 1);
    assert!(second.is_empty());
    assert_eq!(s.requested("textDocument/definition").len(), 1);
    assert_eq!(notified_for(&s, &yaml, "textDocument/didOpen"), 1);

    *s.responder.lock() = None;
    s.errors.lock().insert("textDocument/definition".into(), (-32801, "content modified".into()));
    // No YAML server here: the navigation goes on to report that, not a cancellation.
    let withdrawn = h.mgr.goto(doc, Pos::new(1, 4), GotoKind::Definition).await;
    assert!(withdrawn.is_err_and(|e| e.kind == ide_core::error::ErrorKind::Unavailable));
    h.mgr.shutdown_all().await;
}

/// A java-analyzer that stops answering holds up the YAML server's answer only briefly.
#[tokio::test(flavor = "multi_thread")]
async fn spring_configuration_navigation_does_not_wait_long_for_a_stuck_java_analyzer() {
    let (ja, yaml_ls) = ([("java-analyzer", incremental_caps())], [("yaml-ls", incremental_caps())]);
    let h = harness_languages(&[("java", "java", &ja), ("yaml", "yml", &yaml_ls)], |_| {});
    let s = h.launcher.state("java-analyzer");
    let gate = Arc::new(Gate::default());
    let held = gate.clone();
    *s.responder.lock() = Some(Arc::new(move |_, method, _| {
        (method == "textDocument/definition").then(|| {
            held.hold();
            Value::Null
        })
    }));
    let key = json!({"uri": uri_of(&h.root.join("application.yml")), "range": {
        "start": {"line": 1, "character": 2}, "end": {"line": 1, "character": 9}}});
    h.launcher.state("yaml-ls").respond("textDocument/definition", key);
    let (doc, _) = open_spring_yaml(&h).await;
    h.wait_status("yaml-ls", ServerStatus::Ready).await;
    let started = std::time::Instant::now();
    let found = h.mgr.goto(doc, Pos::new(1, 4), GotoKind::Definition).await.unwrap();
    let waited = started.elapsed();
    gate.open();
    assert!(gate.entered());
    assert_eq!(found.len(), 1);
    assert!(waited < Duration::from_secs(5), "{waited:?}");
    h.mgr.shutdown_all().await;
}

/// With java-analyzer configured for YAML too, the editor's document is not closed under it.
#[tokio::test(flavor = "multi_thread")]
async fn spring_configuration_navigation_keeps_a_document_open_on_java_analyzer() {
    let ja = [("java-analyzer", incremental_caps())];
    let h = harness_languages(&[("java", "java", &ja), ("yaml", "yml", &ja)], |_| {});
    let s = h.launcher.state("java-analyzer");
    s.respond("textDocument/definition", app_props_field(&h));
    let (doc, yaml) = open_spring_yaml(&h).await;
    eventually(|| notified_for(&s, &yaml, "textDocument/didOpen") == 1).await;
    assert_eq!(h.mgr.goto(doc, Pos::new(1, 4), GotoKind::Definition).await.unwrap().len(), 1);
    assert_eq!(notified_for(&s, &yaml, "textDocument/didOpen"), 1);
    assert_eq!(notified_for(&s, &yaml, "textDocument/didClose"), 0);
    h.mgr.shutdown_all().await;
}

/// With the shipped definitions, java-analyzer completes Spring Boot's YAML next to the YAML
/// server, keys still navigate to one place, and other YAML is not sent to it.
#[tokio::test(flavor = "multi_thread")]
async fn spring_configuration_yaml_is_completed_by_java_analyzer() {
    let dir = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(dir.path()).unwrap();
    std::fs::write(root.join("pom.xml"), "<project/>").unwrap();
    let registry = Arc::new(LanguageRegistry::load(None).unwrap());
    let launcher = Arc::new(MockLauncher::default());
    let (java, yaml) = (launcher.state("java-analyzer"), launcher.state("yaml-language-server"));
    for server in [&java, &yaml] {
        *server.caps.lock() = incremental_caps();
    }
    let port = json!([{"uri": uri_of(&root.join("ServerProperties.java")),
        "range": {"start": {"line": 3, "character": 4}, "end": {"line": 3, "character": 8}}}]);
    java.respond("textDocument/completion", json!([{"label": "port", "kind": 10}]));
    java.respond("textDocument/definition", port.clone());
    java.respond("textDocument/references", port);
    for method in ["completion", "definition", "references"] {
        yaml.respond(&format!("textDocument/{method}"), json!([]));
    }
    let mgr = LspManager::with_launcher(root.clone(), registry, Arc::new(|_| {}), launcher.clone());
    let open = |name: &str| {
        let (doc, path, text) = (DocId::next(), root.join(name), "server:\n  po");
        std::fs::write(&path, text).unwrap();
        mgr.did_open(doc, &path, &LanguageId::new("yaml"), 1, text);
        (doc, path)
    };
    let at = Pos::new(1, 3);

    let (other, other_path) = open("deployment.yml");
    eventually(|| notified_for(&yaml, &other_path, "textDocument/didOpen") == 1).await;
    assert!(mgr.completion(other, at, None, Default::default()).await.unwrap().items.is_empty());

    for name in ["application.yml", "application-dev.yaml", "bootstrap.yml"] {
        let (doc, path) = open(name);
        eventually(|| [&java, &yaml].iter().all(|s| notified_for(s, &path, "textDocument/didOpen") == 1)).await;
        let list = mgr.completion(doc, at, None, Default::default()).await.unwrap();
        assert_eq!(list.items.iter().map(|i| i.label.as_str()).collect::<Vec<_>>(), ["port"], "{name}");
        assert_eq!(mgr.goto(doc, at, GotoKind::Definition).await.unwrap().len(), 1, "{name}");
        let found = mgr.references_streaming(doc, at, true, true, true, Default::default(), None).await.unwrap();
        assert_eq!(found.locations.len(), 1, "{name}");
    }
    assert_eq!(notified_for(&java, &other_path, "textDocument/didOpen"), 0);
    assert!(launcher.state("jdtls").requested("initialize").is_empty());
    mgr.shutdown_all().await;
}

/// A Spring Boot YAML an editor shows is open on java-analyzer with the shipped definitions. A key
/// that only code reads by name goes to that code there too, and the document stays open.
/// A `.properties` file is not open there, and is opened for the request.
#[tokio::test(flavor = "multi_thread")]
async fn spring_configuration_key_of_an_open_yaml_goes_to_the_code_that_reads_it() {
    let dir = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(dir.path()).unwrap();
    std::fs::write(root.join("pom.xml"), "<project/>").unwrap();
    let registry = Arc::new(LanguageRegistry::load(None).unwrap());
    let launcher = Arc::new(MockLauncher::default());
    let (java, yaml) = (launcher.state("java-analyzer"), launcher.state("yaml-language-server"));
    for server in [&java, &yaml] {
        *server.caps.lock() = incremental_caps();
    }
    let range = json!({"start": {"line": 3, "character": 4}, "end": {"line": 3, "character": 8}});
    let elsewhere = json!({"uri": uri_of(&root.join("application-prod.yml")), "range": range});
    let read = json!({"uri": uri_of(&root.join("Uses.java")), "range": range});
    java.respond("textDocument/definition", Value::Null);
    java.respond("textDocument/references", json!([elsewhere, read]));
    let mgr = LspManager::with_launcher(root.clone(), registry, Arc::new(|_| {}), launcher.clone());
    let open = |name: &str, language: &str, text: &str| {
        let (doc, path) = (DocId::next(), root.join(name));
        std::fs::write(&path, text).unwrap();
        mgr.did_open(doc, &path, &LanguageId::new(language), 1, text);
        (doc, path)
    };
    let paths = |found: Vec<ide_core::Location>| found.iter().map(|l| l.path.to_path_buf()).collect::<Vec<_>>();

    let (doc, path) = open("application.yml", "yaml", SPRING_YAML);
    eventually(|| notified_for(&java, &path, "textDocument/didOpen") == 1).await;
    let found = mgr.goto(doc, Pos::new(1, 4), GotoKind::Definition).await.unwrap();
    assert_eq!(paths(found), [root.join("Uses.java")]);
    // Only a key has readers, not its value.
    assert!(mgr.goto(doc, Pos::new(1, 11), GotoKind::Definition).await.unwrap().is_empty());
    assert_eq!(java.requested("textDocument/references").len(), 1);

    // An edit reaches the server first, and the key is looked up where it is now.
    let text = format!("a: 1\n{SPRING_YAML}");
    mgr.did_change(doc, 2, &[change(rng(0, 0, 0, 0), "a: 1\n")], &|| text.clone());
    let found = mgr.goto(doc, Pos::new(2, 4), GotoKind::Definition).await.unwrap();
    assert_eq!(paths(found), [root.join("Uses.java")]);
    for method in ["textDocument/definition", "textDocument/references"] {
        assert_eq!(java.requested(method).last().unwrap()["position"], json!({"line": 2, "character": 4}), "{method}");
    }
    assert_eq!(
        java.requested("textDocument/references").last().unwrap()["context"],
        json!({ "includeDeclaration": false })
    );
    assert_eq!(notified_for(&java, &path, "textDocument/didOpen"), 1);
    assert_eq!(notified_for(&java, &path, "textDocument/didClose"), 0);

    // An edit while either request is answered: the old position finds nothing.
    for (held, version, line) in [("textDocument/definition", 3, 2), ("textDocument/references", 4, 3)] {
        let gate = Arc::new(Gate::default());
        let hold = gate.clone();
        *java.responder.lock() = Some(Arc::new(move |_, method, _| {
            if method == held {
                hold.hold();
            }
            None
        }));
        let asked = java.requested("textDocument/references").len();
        let text = format!("{}a: 1\n{SPRING_YAML}", "b: 1\n".repeat(line as usize - 1));
        let edited = async {
            eventually(|| gate.entered()).await;
            mgr.did_change(doc, version, &[change(rng(0, 0, 0, 0), "b: 1\n")], &|| text.clone());
            gate.open();
        };
        let (found, ()) = tokio::join!(mgr.goto(doc, Pos::new(line, 4), GotoKind::Definition), edited);
        assert!(found.unwrap().is_empty(), "{held}");
        assert_eq!(java.requested("textDocument/references").len() - asked, usize::from(version == 4));
    }
    *java.responder.lock() = None;

    // Only java-analyzer finding nothing itself leads to the readers, not another server doing so.
    yaml.respond("textDocument/definition", Value::Null);
    let asked = java.requested("textDocument/references").len();
    java.errors.lock().insert("textDocument/definition".into(), (-32603, "internal error".into()));
    assert!(mgr.goto(doc, Pos::new(4, 4), GotoKind::Definition).await.unwrap().is_empty());
    assert_eq!(java.requested("textDocument/references").len(), asked);
    java.errors.lock().clear();
    assert_eq!(paths(mgr.goto(doc, Pos::new(4, 4), GotoKind::Definition).await.unwrap()), [root.join("Uses.java")]);

    let (doc, path) = open("application.properties", "properties", "app.timeout=5\n");
    assert_eq!(notified_for(&java, &path, "textDocument/didOpen"), 0);
    let found = mgr.goto(doc, Pos::new(0, 6), GotoKind::Definition).await.unwrap();
    assert_eq!(paths(found), [root.join("Uses.java")]);
    eventually(|| notified_for(&java, &path, "textDocument/didClose") == 1).await;
    assert_eq!(notified_for(&java, &path, "textDocument/didOpen"), 1);
    mgr.shutdown_all().await;
}

/// The position belongs to the version it was asked at: any change since, also one that leaves the
/// same text, finds no readers.
#[tokio::test(flavor = "multi_thread")]
async fn spring_configuration_key_position_is_not_used_after_an_edit() {
    let dir = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(dir.path()).unwrap();
    let registry = Arc::new(LanguageRegistry::load(None).unwrap());
    let launcher = Arc::new(MockLauncher::default());
    let java = launcher.state("java-analyzer");
    *java.caps.lock() = incremental_caps();
    java.respond("textDocument/definition", Value::Null);
    let range = json!({"start": {"line": 3, "character": 4}, "end": {"line": 3, "character": 8}});
    java.respond("textDocument/references", json!([{"uri": uri_of(&root.join("Uses.java")), "range": range}]));
    let (path, yaml) = (root.join("application.yml"), LanguageId::new("yaml"));
    std::fs::write(root.join("pom.xml"), "<project/>").unwrap();
    std::fs::write(&path, SPRING_YAML).unwrap();
    let mgr = LspManager::with_launcher(root, registry, Arc::new(|_| {}), launcher.clone());
    let mut doc = DocId::next();
    mgr.did_open(doc, &path, &yaml, 1, SPRING_YAML);
    eventually(|| notified_for(&java, &path, "textDocument/didOpen") == 1).await;
    assert_eq!(mgr.goto(doc, Pos::new(1, 4), GotoKind::Definition).await.unwrap().len(), 1);
    let asked = java.requested("textDocument/references").len();
    let edit = |doc, version, old: u32, new: &str| {
        let text = SPRING_YAML.replace("timeout", new);
        mgr.did_change(doc, version, &[change(rng(1, 2, 1, 2 + old), new)], &|| text.clone());
    };

    // The key is renamed before any server is asked.
    let mut found = Box::pin(mgr.goto(doc, Pos::new(1, 4), GotoKind::Definition));
    assert!(futures::poll!(&mut found).is_pending());
    edit(doc, 2, 7, "port");
    assert!(found.await.unwrap().is_empty());
    edit(doc, 3, 4, "timeout");

    // The same text again while the definition is looked up: edited and undone, then reopened.
    for reopen in [false, true] {
        let gate = Arc::new(Gate::default());
        let hold = gate.clone();
        *java.responder.lock() = Some(Arc::new(move |_, method, _| {
            if method == "textDocument/definition" {
                hold.hold();
            }
            None
        }));
        let old = doc;
        let changed = async {
            eventually(|| gate.entered()).await;
            if reopen {
                mgr.did_close(old);
                doc = DocId::next();
                mgr.did_open(doc, &path, &yaml, 5, SPRING_YAML);
            } else {
                edit(old, 4, 7, "port");
                edit(old, 5, 4, "timeout");
            }
            gate.open();
        };
        let (found, ()) = tokio::join!(mgr.goto(old, Pos::new(1, 4), GotoKind::Definition), changed);
        assert!(found.unwrap_or_default().is_empty(), "reopen: {reopen}");
    }
    assert_eq!(java.requested("textDocument/references").len(), asked);
    *java.responder.lock() = None;
    assert_eq!(mgr.goto(doc, Pos::new(1, 4), GotoKind::Definition).await.unwrap().len(), 1);
    mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn configuration_usages_merge_native_and_unsaved_profiles_without_sibling_modules() {
    let mut caps = incremental_caps();
    caps["executeCommandProvider"] = json!({"commands": ["openidea.java.configuration"]});
    let h = harness_for("java", "java", &[("jdtls", caps)], &[]);
    let s = h.launcher.state("jdtls");
    let (doc, path) = h.open("Settings.java", "int timeOut;");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    let root = uri_of(&h.root);
    s.respond(
        "workspace/executeCommand",
        json!({
            "locations": [], "keys": [{"name": "app.timeOut", "relaxed": true}], "roots": [root]
        }),
    );
    s.respond(
        "textDocument/references",
        json!([{"uri": uri_of(&path), "range": {
            "start": {"line": 3, "character": 0}, "end": {"line": 3, "character": 7}
        }}]),
    );
    std::fs::write(h.root.join("application.yml"), "app:\n  time-out: 1\n").unwrap();
    std::fs::write(h.root.join("application-prod.properties"), "app.time-out=2\n").unwrap();
    let overlay = h.root.join("application-dev.yml");
    std::fs::write(&overlay, "app:\n  old: 3\n").unwrap();
    h.mgr.did_open(DocId::next(), &overlay, &LanguageId::new("yaml"), 1, "app:\n  time-out: 3\n");
    let sibling = h.root.join("other");
    std::fs::create_dir(&sibling).unwrap();
    std::fs::write(sibling.join("pom.xml"), "<project/>").unwrap();
    std::fs::write(sibling.join("application.yml"), "app:\n  time-out: wrong\n").unwrap();
    h.mgr.did_open(
        DocId::next(),
        &sibling.join("application.yml"),
        &LanguageId::new("yaml"),
        1,
        "app:\n  time-out: still-wrong\n",
    );
    let scoped =
        h.mgr.references_streaming(doc, Pos::new(0, 6), false, false, true, Default::default(), None).await.unwrap();
    assert_eq!(scoped.locations.len(), 1);
    assert!(s.requested("workspace/executeCommand").is_empty());
    let refs =
        h.mgr.references_streaming(doc, Pos::new(0, 6), false, true, true, Default::default(), None).await.unwrap();
    assert_eq!(refs.locations.len(), 4, "{refs:?}");
    assert!(refs.locations.iter().all(|l| !l.path.to_path_buf().starts_with(&sibling)));
    assert!(refs.locations.iter().any(|l| l.path.to_path_buf() == overlay));
    assert_eq!(refs.incomplete, None);
}

/// The configuration index is rebuilt after Java changes, which can take seconds: Show Usages
/// shows the Java usages meanwhile, then adds the configuration ones.
#[tokio::test(flavor = "multi_thread")]
async fn java_usages_arrive_before_configuration_usages() {
    let mut caps = incremental_caps();
    caps["executeCommandProvider"] = json!({"commands": ["openidea.java.usages", "openidea.java.configuration"]});
    let h = harness_for("java", "java", &[("jdtls", caps)], &[]);
    let s = h.launcher.state("jdtls");
    let yaml = h.root.join("application.yml");
    std::fs::write(&yaml, "app:\n  target: 1\n").unwrap();
    let property = json!({"uri": uri_of(&yaml), "range": {
        "start": {"line": 1, "character": 2}, "end": {"line": 1, "character": 8}}});
    let gate = Arc::new(Gate::default());
    let held = gate.clone();
    *s.responder.lock() = Some(Arc::new(move |s, method, params| {
        (method == "workspace/executeCommand").then(|| {
            if params["command"] == "openidea.java.configuration" {
                held.hold();
                return json!({"locations": [property.clone()], "keys": [{"name": "app.target", "relaxed": true}], "roots": []});
            }
            let docs = s.docs.lock();
            let rows = docs.iter().flat_map(|(uri, text)| occurrences(uri, text));
            Value::Array(rows.map(|location| json!({"location": location, "kind": "unknown"})).collect())
        })
    }));
    let (doc, a) = h.open("a.java", "int target;");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    eventually(|| s.docs.lock().len() == 1).await;
    let partials = Mutex::new(Vec::<References>::new());
    let push = |r| partials.lock().push(r);
    let search = h.mgr.references_streaming(doc, Pos::new(0, 5), true, true, false, Default::default(), Some(&push));
    let release = async {
        eventually(|| !partials.lock().is_empty()).await;
        assert!(gate.entered(), "shown before the configuration lookup started");
        gate.open();
    };
    let (refs, ()) = tokio::join!(search, release);
    let refs = refs.unwrap();
    let partials = partials.into_inner();
    assert_eq!(partials.len(), 1);
    let paths = |r: &References| r.locations.iter().map(|l| l.path.to_path_buf()).collect::<Vec<_>>();
    assert_eq!(paths(&partials[0]), std::slice::from_ref(&a));
    assert_eq!(partials[0].classified.len(), 1);
    assert_eq!(paths(&refs), [a, yaml]);
}

#[tokio::test(flavor = "multi_thread")]
async fn configuration_extension_failure_preserves_native_java_navigation() {
    let mut caps = incremental_caps();
    caps["executeCommandProvider"] = json!({"commands": ["openidea.java.configuration"]});
    let h = harness_for("java", "java", &[("jdtls", caps)], &[]);
    let s = h.launcher.state("jdtls");
    let (doc, path) = h.open("Settings.java", "@Value(\"${app.port}\") int port;");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    s.errors.lock().insert("workspace/executeCommand".into(), (-32603, "old server".into()));
    s.respond(
        "textDocument/definition",
        json!({"uri": uri_of(&path), "range": {
            "start": {"line": 0, "character": 1}, "end": {"line": 0, "character": 6}
        }}),
    );
    let result = h.mgr.goto(doc, Pos::new(0, 12), GotoKind::Definition).await.unwrap();
    assert_eq!(result.len(), 1);
    assert_eq!(s.requested("workspace/executeCommand").len(), 1);
    assert_eq!(s.requested("textDocument/definition").len(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn configuration_placeholder_definition_lands_in_spring_xml_and_properties() {
    let h = harness_for("java", "java", &[("jdtls", incremental_caps())], &[]);
    let s = h.launcher.state("jdtls");
    std::fs::write(h.root.join("pom.xml"), "<project/>").unwrap();
    let resources = h.root.join("src/main/resources");
    std::fs::create_dir_all(&resources).unwrap();
    std::fs::write(
        resources.join("context.xml"),
        r#"<beans><util:properties id="db"><prop key="db.user">sa</prop></util:properties></beans>"#,
    )
    .unwrap();
    std::fs::write(h.root.join("db.properties"), "db.user=root\n").unwrap();
    let config = h.root.join("application.yml");
    let doc = DocId::next();
    h.mgr.did_open(doc, &config, &LanguageId::new("yaml"), 1, "spring:\n  datasource:\n    username: ${db.user}\n");
    let locations = h.mgr.goto(doc, Pos::new(2, 16), GotoKind::Definition).await.unwrap();
    // The Java extension is not needed: the declarations come from the XML
    // wiring and the properties file, and the open YAML never matches itself.
    assert_eq!(locations.len(), 2, "{locations:?}");
    assert!(locations.iter().any(|l| l.path.to_path_buf() == resources.join("context.xml")));
    assert!(locations.iter().any(|l| l.path.to_path_buf() == h.root.join("db.properties")));
    assert!(s.requested("workspace/executeCommand").is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn configuration_placeholders_use_java_module_roots_and_utf16_columns() {
    let mut caps = incremental_caps();
    caps["executeCommandProvider"] = json!({"commands": ["openidea.java.configuration"]});
    let h = harness_for("java", "java", &[("jdtls", caps)], &[]);
    std::fs::write(
        h.root.join("pom.xml"),
        "<project><packaging>pom</packaging><modules><module>child</module></modules></project>",
    )
    .unwrap();
    let child = h.root.join("child");
    let resources = child.join("src/main/resources");
    std::fs::create_dir_all(&resources).unwrap();
    std::fs::write(child.join("pom.xml"), "<project/>").unwrap();
    let definition = resources.join("application.properties");
    std::fs::write(&definition, "db.user=sa\n").unwrap();
    let sibling = h.root.join("sibling");
    std::fs::create_dir(&sibling).unwrap();
    std::fs::write(sibling.join("pom.xml"), "<project/>").unwrap();
    std::fs::write(sibling.join("application.properties"), "db.user=wrong\n").unwrap();
    h.launcher.state("jdtls").respond("workspace/executeCommand", json!({
        "locations": [], "keys": [], "roots": [uri_of(&h.root), uri_of(&child), uri_of(&child.join("src/main/java"))]
    }));
    for (file, language, text) in [
        ("references.properties", "properties", "message=你好😀 ${db.user}"),
        ("references.yml", "yaml", "message: 你好😀 ${db.user}"),
        ("context.xml", "xml", "<bean value=\"你好😀 ${db.user}\"/>"),
    ] {
        let doc = DocId::next();
        h.mgr.did_open(doc, &h.root.join(file), &LanguageId::new(language), 1, text);
        let col = text[..text.find("db.user").unwrap()].encode_utf16().count() as u32;
        let locations = h.mgr.goto(doc, Pos::new(0, col + 2), GotoKind::Definition).await.unwrap();
        assert_eq!(locations.len(), 1, "{file}: {locations:?}");
        assert_eq!(locations[0].path.to_path_buf(), definition);
        assert_eq!(locations[0].range.start, Pos::new(0, 0));
        assert_eq!(locations[0].range.end, Pos::new(0, 7));
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn configuration_file_list_refreshes_on_watched_changes_and_renames() {
    let h = harness_for("java", "java", &[("jdtls", incremental_caps())], &[]);
    std::fs::write(h.root.join("pom.xml"), "<project/>").unwrap();
    let child = h.root.join("child");
    std::fs::create_dir(&child).unwrap();
    std::fs::write(child.join("pom.xml"), "<project/>").unwrap();
    let file = child.join("application.properties");
    std::fs::write(&file, "db.user=sa\n").unwrap();
    let doc = DocId::next();
    h.mgr.did_open(doc, &child.join("reference.yml"), &LanguageId::new("yaml"), 1, "message: ${db.user}");
    assert_eq!(h.mgr.goto(doc, Pos::new(0, 13), GotoKind::Definition).await.unwrap().len(), 1);
    let profile = child.join("application-dev.properties");
    std::fs::write(&profile, "db.user=dev\n").unwrap();
    // No notification yet: the existing file list is reused.
    assert_eq!(h.mgr.goto(doc, Pos::new(0, 13), GotoKind::Definition).await.unwrap().len(), 1);
    h.mgr.watched_files_changed(std::slice::from_ref(&profile), &[], &[], &[]);
    assert_eq!(h.mgr.goto(doc, Pos::new(0, 13), GotoKind::Definition).await.unwrap().len(), 2);
    std::fs::write(&profile, "db.user=development\n").unwrap();
    h.mgr.watched_files_changed(&[], std::slice::from_ref(&profile), &[], &[]);
    assert_eq!(h.mgr.goto(doc, Pos::new(0, 13), GotoKind::Definition).await.unwrap().len(), 2);
    let renamed = child.join("application-test.properties");
    std::fs::rename(&profile, &renamed).unwrap();
    h.mgr.did_rename_files(&[(profile, renamed.clone())]);
    let locations = h.mgr.goto(doc, Pos::new(0, 13), GotoKind::Definition).await.unwrap();
    assert_eq!(locations.len(), 2);
    assert!(locations.iter().any(|l| l.path.to_path_buf() == renamed));
    std::fs::remove_file(&renamed).unwrap();
    h.mgr.watched_files_changed(&[], &[], &[renamed], &[]);
    assert_eq!(h.mgr.goto(doc, Pos::new(0, 13), GotoKind::Definition).await.unwrap().len(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn configuration_placeholder_definition_merges_java_members_with_xml_declarations() {
    let mut caps = incremental_caps();
    caps["executeCommandProvider"] = json!({"commands": ["openidea.java.configuration"]});
    let h = harness_for("java", "java", &[("jdtls", caps)], &[]);
    std::fs::write(h.root.join("pom.xml"), "<project/>").unwrap();
    std::fs::write(h.root.join("context.xml"), r#"<beans><prop key="db.user">sa</prop></beans>"#).unwrap();
    let s = h.launcher.state("jdtls");
    let target = uri_of(&h.root.join("Db.java"));
    s.respond(
        "workspace/executeCommand",
        json!({
            "locations": [{"uri": target, "range": {"start": {"line": 1, "character": 4}, "end": {"line": 1, "character": 8}}}],
            "keys": [{"name": "db.user", "relaxed": true}], "roots": []
        }),
    );
    let config = h.root.join("application.yml");
    let doc = DocId::next();
    h.mgr.did_open(doc, &config, &LanguageId::new("yaml"), 1, "spring:\n  datasource:\n    username: ${db.user}\n");
    let locations = h.mgr.goto(doc, Pos::new(2, 16), GotoKind::Definition).await.unwrap();
    // A bound Java member and the XML declaration are both candidates.
    assert_eq!(locations.len(), 2, "{locations:?}");
    assert!(locations.iter().any(|l| l.range.start == Pos::new(1, 4)));
    assert!(locations.iter().any(|l| l.path.to_path_buf() == h.root.join("context.xml")));
}

#[tokio::test(flavor = "multi_thread")]
async fn configuration_placeholder_definition_survives_a_failing_java_extension() {
    let mut caps = incremental_caps();
    caps["executeCommandProvider"] = json!({"commands": ["openidea.java.configuration"]});
    let h = harness_for("java", "java", &[("jdtls", caps)], &[]);
    std::fs::write(h.root.join("pom.xml"), "<project/>").unwrap();
    std::fs::write(h.root.join("context.xml"), r#"<beans><prop key="db.user">sa</prop></beans>"#).unwrap();
    let s = h.launcher.state("jdtls");
    s.errors.lock().insert("workspace/executeCommand".into(), (-32603, "old server".into()));
    let config = h.root.join("application.yml");
    let doc = DocId::next();
    h.mgr.did_open(doc, &config, &LanguageId::new("yaml"), 1, "spring:\n  datasource:\n    username: ${db.user}\n");
    let locations = h.mgr.goto(doc, Pos::new(2, 16), GotoKind::Definition).await.unwrap();
    // The XML declaration still answers when the Java extension fails.
    assert_eq!(locations.len(), 1, "{locations:?}");
    assert!(locations.iter().any(|l| l.path.to_path_buf() == h.root.join("context.xml")));
}

#[tokio::test(flavor = "multi_thread")]
async fn configuration_key_definition_stays_java_only() {
    let mut caps = incremental_caps();
    caps["executeCommandProvider"] = json!({"commands": ["openidea.java.configuration"]});
    let h = harness_for("java", "java", &[("jdtls", caps)], &[]);
    std::fs::write(h.root.join("pom.xml"), "<project/>").unwrap();
    std::fs::write(h.root.join("context.xml"), r#"<beans><prop key="spring.datasource.username">sa</prop></beans>"#)
        .unwrap();
    let s = h.launcher.state("jdtls");
    let target = uri_of(&h.root.join("Settings.java"));
    s.respond(
        "workspace/executeCommand",
        json!({
            "locations": [{"uri": target, "range": {"start": {"line": 2, "character": 4}, "end": {"line": 2, "character": 11}}}],
            "keys": [{"name": "spring.datasource.username", "relaxed": true}], "roots": []
        }),
    );
    let config = h.root.join("application.yml");
    let doc = DocId::next();
    h.mgr.did_open(doc, &config, &LanguageId::new("yaml"), 1, "spring:\n  datasource:\n    username: sa\n");
    let locations = h.mgr.goto(doc, Pos::new(2, 6), GotoKind::Definition).await.unwrap();
    // A key keeps the Java-only definition path; the XML declaration is not a candidate.
    assert_eq!(locations.len(), 1, "{locations:?}");
    assert_eq!(locations[0].range.start, Pos::new(2, 4));
    assert_eq!(s.requested("workspace/executeCommand")[0]["arguments"][1], "spring.datasource.username");
}

#[tokio::test(flavor = "multi_thread")]
async fn configuration_definition_on_an_xml_property_asks_java() {
    let mut caps = incremental_caps();
    caps["executeCommandProvider"] = json!({"commands": ["openidea.java.configuration"]});
    let h = harness_for("java", "java", &[("jdtls", caps)], &[]);
    std::fs::write(h.root.join("pom.xml"), "<project/>").unwrap();
    let s = h.launcher.state("jdtls");
    let target = uri_of(&h.root.join("Db.java"));
    s.respond(
        "workspace/executeCommand",
        json!({
            "locations": [{"uri": target, "range": {"start": {"line": 1, "character": 4}, "end": {"line": 1, "character": 8}}}],
            "keys": [{"name": "db.user", "relaxed": true}], "roots": []
        }),
    );
    let xml = h.root.join("context.xml");
    let doc = DocId::next();
    h.mgr.did_open(doc, &xml, &LanguageId::new("xml"), 1, "<beans><prop key=\"db.user\">sa</prop></beans>\n");
    let locations = h.mgr.goto(doc, Pos::new(0, 19), GotoKind::Definition).await.unwrap();
    // A Spring XML declaration is a configuration site: it navigates to the
    // binding member through the Java index.
    assert_eq!(locations.len(), 1, "{locations:?}");
    assert_eq!(s.requested("workspace/executeCommand")[0]["arguments"][1], "db.user");
}

#[tokio::test(flavor = "multi_thread")]
async fn configuration_prewarm_starts_java_without_an_open_editor_and_waits_for_import() {
    let mut caps = incremental_caps();
    caps["executeCommandProvider"] = json!({"commands": ["openidea.java.configuration.warmup"]});
    let h = harness_for("java", "java", &[("jdtls", caps)], &[]);
    std::fs::write(h.root.join("pom.xml"), "<project/>").unwrap();
    let s = h.launcher.state("jdtls");
    h.mgr.prewarm_java_configuration();
    h.mgr.prewarm_java_configuration();
    h.wait_status("jdtls", ServerStatus::Ready).await;
    assert_eq!(s.launches.load(Ordering::SeqCst), 1);
    assert!(s.requested("workspace/executeCommand").is_empty());
    let config = h.root.join("application.yml");
    h.mgr.did_open(DocId::next(), &config, &LanguageId::new("yaml"), 1, "app: {}\n");
    s.peer().notify("language/status", json!({"type": "ServiceReady"})).unwrap();
    eventually(|| {
        s.requested("workspace/executeCommand").iter().any(|p| p["command"] == "openidea.java.configuration.warmup")
    })
    .await;
    let requests = s.requested("workspace/executeCommand");
    let warmup = requests.iter().find(|p| p["command"] == "openidea.java.configuration.warmup").unwrap();
    assert_eq!(warmup["arguments"], json!(["start", [uri_of(&config)]]));
    assert!(s.notified("textDocument/didOpen").is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn configuration_prewarm_respects_trust_shutdown_and_non_java_roots() {
    let mut fixtures = Vec::new();
    for mode in ["untrusted", "closed", "non-java"] {
        let h = harness_for("java", "java", &[("jdtls", incremental_caps())], &[]);
        if mode != "non-java" {
            std::fs::write(h.root.join("pom.xml"), "<project/>").unwrap();
        }
        if mode == "untrusted" {
            h.mgr.set_execution_allowed(false);
        }
        h.mgr.prewarm_java_configuration();
        if mode == "closed" {
            h.mgr.shutdown_all().await;
        }
        fixtures.push(h);
    }
    tokio::time::sleep(Duration::from_millis(2200)).await;
    for h in fixtures {
        assert_eq!(h.launcher.state("jdtls").launches.load(Ordering::SeqCst), 0);
    }
}

/// The configuration command indexes the whole project, so Go to Definition (and
/// every Ctrl+hover probe) consults it only inside a key argument; ordinary Java
/// symbols in a Spring file go straight to JDT.
#[tokio::test(flavor = "multi_thread")]
async fn java_definition_consults_configuration_only_inside_key_arguments() {
    let mut caps = incremental_caps();
    caps["executeCommandProvider"] = json!({"commands": ["openidea.java.configuration"]});
    let h = harness_for("java", "java", &[("jdtls", caps)], &[]);
    let s = h.launcher.state("jdtls");
    let text = "class A {\n  @Value(\"${app.port}\") int port;\n  String a() { return env.getProperty(Keys.HOST) + x.getValue(); }\n}\n";
    let (doc, path) = h.open("A.java", text);
    h.wait_status("jdtls", ServerStatus::Ready).await;
    s.respond("workspace/executeCommand", json!({"locations": [], "keys": [], "roots": []}));
    s.respond(
        "textDocument/definition",
        json!({"uri": uri_of(&path), "range": {
            "start": {"line": 0, "character": 6}, "end": {"line": 0, "character": 7}
        }}),
    );
    // Field type, field name, method name, the lookup's receiver and name, another call.
    for pos in [Pos::new(1, 24), Pos::new(1, 28), Pos::new(2, 9), Pos::new(2, 22), Pos::new(2, 28), Pos::new(2, 53)] {
        assert_eq!(h.mgr.goto(doc, pos, GotoKind::Definition).await.unwrap().len(), 1, "{pos:?}");
    }
    assert!(s.requested("workspace/executeCommand").is_empty());
    assert_eq!(s.requested("textDocument/definition").len(), 6);
    // Inside a placeholder and a constant lookup key: configuration first, JDT as fallback.
    for pos in [Pos::new(1, 13), Pos::new(2, 41)] {
        h.mgr.goto(doc, pos, GotoKind::Definition).await.unwrap();
    }
    assert_eq!(s.requested("workspace/executeCommand").len(), 2);
}

/// JDT LS aborts its Maven import on Windows when the project holds a file with a
/// reserved device name (`nul` left by `2>nul`); the error names those files there
/// and stays silent elsewhere, where such names are ordinary files.
#[tokio::test(flavor = "multi_thread")]
async fn jdtls_import_failure_names_reserved_device_files_on_windows() {
    let h = harness_for("java", "java", &[("jdtls", incremental_caps())], &[]);
    let s = h.launcher.state("jdtls");
    std::fs::write(h.root.join("pom.xml"), "<project/>").unwrap();
    // A file named `nul` cannot be created through the Win32 namespace; on Windows use the verbatim path.
    let nul = if cfg!(windows) && !h.root.to_string_lossy().starts_with(r"\\?\") {
        PathBuf::from(format!(r"\\?\{}", h.root.join("nul").display()))
    } else {
        h.root.join("nul")
    };
    std::fs::write(&nul, "54 bytes").unwrap();
    h.open("A.java", "class A {}");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    let failure = "Initialization failed | java.lang.IllegalArgumentException: Path must include project and resource name: /demo | at UnifiedTree.createChildNodeFromFileSystem(UnifiedTree.java:320)";
    for _ in 0..2 {
        s.peer().notify("window/logMessage", json!({ "type": 1, "message": failure })).unwrap();
    }
    s.peer().notify("window/showMessage", json!({ "type": 2, "message": "after" })).unwrap();
    eventually(|| h.events.lock().iter().any(|e| matches!(e, IdeEvent::Notify { body: Some(b), .. } if b == "after")))
        .await;
    // The scan runs off the RPC thread; give it time to report.
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    let failures: Vec<String> = h
        .events
        .lock()
        .iter()
        .filter_map(|e| match e {
            IdeEvent::Notify { title, body: Some(b), .. } if title == "Java project import failed" => Some(b.clone()),
            _ => None,
        })
        .collect();
    if cfg!(windows) {
        assert_eq!(failures.len(), 1, "reported once: {failures:?}");
        assert!(failures[0].contains("nul"), "{failures:?}");
    } else {
        assert!(failures.is_empty(), "{failures:?}");
    }
    let _ = std::fs::remove_file(&nul);
}

#[tokio::test(flavor = "multi_thread")]
async fn gradle_incompatible_jdk_log_is_surfaced_once_across_message_channels() {
    let h = harness_for("java", "java", &[("jdtls", incremental_caps())], &[]);
    let s = h.launcher.state("jdtls");
    h.open("A.java", "class A {}");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    let failure = "Can't use Java 27.0.1.0.3 and Gradle 9.7.1 to import Gradle project kotlin-gradle.";
    for _ in 0..2 {
        s.peer()
            .notify(
                "window/logMessage",
                json!({ "type": 1, "message": format!("{failure}\njava.lang.Exception: details stay in the log") }),
            )
            .unwrap();
    }
    eventually(|| h.events.lock().iter().any(|e| matches!(e, IdeEvent::Notify { body: Some(b), .. } if b == failure)))
        .await;
    s.peer().notify("window/showMessage", json!({ "type": 1, "message": failure })).unwrap();
    s.peer().notify("window/logMessage", json!({ "type": 1, "message": "unrelated internal error" })).unwrap();
    s.peer().notify("window/showMessage", json!({ "type": 2, "message": "after" })).unwrap();
    eventually(|| h.events.lock().iter().any(|e| matches!(e, IdeEvent::Notify { body: Some(b), .. } if b == "after")))
        .await;
    let events = h.events.lock();
    let messages: Vec<_> = events
        .iter()
        .filter_map(|e| match e {
            IdeEvent::Notify { body: Some(body), .. } => Some(body.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(messages, vec![failure, "after"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_failed_gradle_sync_is_surfaced_once_unless_an_incompatible_jdk_explains_it() {
    let h = harness_for("java", "java", &[("jdtls", incremental_caps())], &[]);
    let s = h.launcher.state("jdtls");
    h.open("A.java", "class A {}");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    let sync = |project: &str, cause: &str| {
        format!(
            "Nov 25, 2026, 2:00:14 PM Synchronize project {project} failed due to an error connecting to the Gradle build.\n\
             org.gradle.tooling.BuildActionFailureException: The supplied phased action failed with an exception.\n\
             \tat org.gradle.tooling.internal.consumer.DefaultPhasedBuildActionExecuter.run(DefaultPhasedBuildActionExecuter.java:68)\n\
             Caused by: java.lang.IllegalArgumentException: {cause}\n\
             \tat org.gradle.groovy.scripts.DefaultScript.apply(DefaultScript.java:133)"
        )
    };
    // jdtls logs it below error level, and again on every sync.
    for _ in 0..2 {
        let message = sync("repro", "Unable to determine constructor argument #2");
        s.peer().notify("window/logMessage", json!({ "type": 3, "message": message })).unwrap();
    }
    // An incompatible JDK fails the sync too, and jdtls then says so with its own fix.
    s.peer()
        .notify(
            "window/logMessage",
            json!({ "type": 3, "message": sync("old", "Unsupported class file major version 71") }),
        )
        .unwrap();
    let jdk = "Can't use Java 27.0.1 and Gradle 7.5.1 to import Gradle project old.";
    s.peer()
        .notify("window/logMessage", json!({ "type": 1, "message": format!("{jdk}\njava.lang.Exception: details") }))
        .unwrap();
    let notes = || -> Vec<(String, String)> {
        h.events
            .lock()
            .iter()
            .filter_map(|e| match e {
                IdeEvent::Notify { title, body: Some(b), .. } => Some((title.clone(), b.clone())),
                _ => None,
            })
            .collect()
    };
    eventually(|| notes().iter().any(|(t, _)| t == "Gradle project sync failed")).await;
    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    let notes = notes();
    let synced: Vec<_> =
        notes.iter().filter(|(t, _)| t == "Gradle project sync failed").map(|(_, b)| b.as_str()).collect();
    assert_eq!(synced.len(), 1, "{notes:?}");
    assert!(synced[0].starts_with("Gradle could not sync repro. "), "{notes:?}");
    assert!(synced[0].ends_with(" Cause: Unable to determine constructor argument #2"), "{notes:?}");
    assert!(notes.iter().any(|(_, b)| b == jdk), "{notes:?}");
}

/// Pull Members Up / Push Members Down: the extension's answers, refusals and edits.
#[tokio::test(flavor = "multi_thread")]
async fn java_hierarchy_refactorings_use_the_extension_commands() {
    let mut caps = incremental_caps();
    caps["executeCommandProvider"] =
        json!({"commands": ["openidea.java.hierarchy.members", "openidea.java.hierarchy.refactor"]});
    let h = harness_for("java", "java", &[("jdtls", caps)], &[]);
    let s = h.launcher.state("jdtls");
    *s.responder.lock() = Some(Arc::new(|_, method, params| {
        if method != "workspace/executeCommand" {
            return None;
        }
        let args = params["arguments"].as_array().unwrap();
        let uri = args[0].clone();
        Some(match (params["command"].as_str().unwrap(), args[1].as_u64().unwrap()) {
            (_, 9) => json!({"refused": "Type has no super types."}),
            ("openidea.java.hierarchy.members", _) => json!({
                "className": "Dog",
                "targets": [{"id": "=p/src<{Animal.java[Animal", "name": "Animal", "qualifiedName": "Animal", "interface": false}],
                "members": [{"id": "=p/src<{Dog.java[Dog~bark", "label": "bark() : String", "kind": "method", "selected": true, "abstractable": true}],
            }),
            _ => json!({
                "problems": [{"severity": "warning", "message": "The visibility of field 'tail' will be changed to package."}],
                "edit": {"changes": {uri.as_str().unwrap(): [
                    {"range": {"start": {"line": 0, "character": 0}, "end": {"line": 0, "character": 5}}, "newText": "class"}
                ]}},
            }),
        })
    }));
    let text =
        format!("class Dog extends Animal {{ String bark() {{ return \"\"; }} }}{}class Lonely {{}}", "\n".repeat(9));
    let (doc, path) = h.open("Dog.java", &text);
    h.wait_status("jdtls", ServerStatus::Ready).await;
    eventually(|| s.docs.lock().len() == 1).await;

    let info =
        h.mgr.hierarchy_members(doc, Pos::new(0, 35), HierarchyRefactoring::PullUp, Default::default()).await.unwrap();
    assert_eq!(info.class_name, "Dog");
    assert_eq!(info.targets[0].name, "Animal");
    assert!(info.members[0].selected && info.members[0].abstractable);
    assert_eq!(info.members[0].kind, HierarchyMemberKind::Method);
    let sent = s.requested("workspace/executeCommand");
    assert_eq!(sent[0]["arguments"], json!([uri_of(&path), 0, 35, "pullUp"]));

    let choices = vec![HierarchyChoice { id: info.members[0].id.clone(), make_abstract: true }];
    let done = h
        .mgr
        .hierarchy_refactor(
            doc,
            Pos::new(0, 35),
            HierarchyRefactoring::PushDown,
            Some(info.targets[0].id.clone()),
            choices,
            Default::default(),
        )
        .await
        .unwrap();
    assert_eq!(done.problems[0].severity, ProblemSeverity::Warning);
    let edit = done.edit.unwrap();
    assert!(matches!(&edit.files[..], [FileEdit::Edit { path: p, edits, .. }] if p == &path && edits.len() == 1));
    let sent = s.requested("workspace/executeCommand");
    assert_eq!(
        sent[1]["arguments"],
        json!([uri_of(&path), 0, 35, "pushDown", "=p/src<{Animal.java[Animal",
            [{"id": "=p/src<{Dog.java[Dog~bark", "abstract": true}]])
    );

    let refused = h.mgr.hierarchy_members(doc, Pos::new(9, 0), HierarchyRefactoring::PullUp, Default::default()).await;
    let e = refused.unwrap_err();
    assert_eq!(e.kind, ide_core::error::ErrorKind::InvalidInput);
    assert_eq!(e.message, "Type has no super types.");
}

#[tokio::test(flavor = "multi_thread")]
async fn hierarchy_refactorings_name_the_servers_without_them() {
    let h = harness(&[("plain", incremental_caps())]);
    let (doc, _) = h.open("a.mk", "class A {}");
    h.wait_status("plain", ServerStatus::Ready).await;
    let e = h
        .mgr
        .hierarchy_members(doc, Pos::new(0, 6), HierarchyRefactoring::PullUp, Default::default())
        .await
        .unwrap_err();
    assert_eq!(e.kind, ide_core::error::ErrorKind::Unavailable);
    assert_eq!(e.message, "plain doesn't support Pull Members Up");
}

// ------------------------------------------------------------------ kotlin-lsp debug server

type KotlinDebug = Result<KotlinDebugServer, KotlinDebugUnavailable>;

fn kotlin_lsp_harness() -> (Harness, Arc<MockState>) {
    let h = harness_for("kotlin", "kt", &[("kotlin-lsp", incremental_caps())], &[]);
    let s = h.launcher.state("kotlin-lsp");
    s.respond("workspace/executeCommand", json!(4711));
    (h, s)
}

fn spawn_kotlin_debug_server(
    h: &Harness,
    path: &Path,
    import_wait: Duration,
    cancel: &CancellationToken,
) -> tokio::task::JoinHandle<KotlinDebug> {
    let (mgr, path, cancel) = (h.mgr.clone(), path.to_owned(), cancel.clone());
    tokio::spawn(async move { mgr.kotlin_debug_server(&path, import_wait, &cancel).await })
}

async fn joined(debug: tokio::task::JoinHandle<KotlinDebug>) -> KotlinDebug {
    tokio::time::timeout(Duration::from_secs(10), debug).await.expect("kotlin_debug_server returned").unwrap()
}

fn import_progress(s: &MockState, value: Value) {
    s.peer().notify("$/progress", json!({ "token": "import", "value": value })).unwrap();
}

fn import_finished(s: &MockState, folders: &[(&Path, &str)]) {
    let folders: Vec<Value> = folders
        .iter()
        .map(|(dir, status)| json!({ "folderUri": format!("{}/", uri_of(dir)), "tool": "gradle", "status": status }))
        .collect();
    s.peer().notify("intellij/workspaceImportState", json!({ "phase": "FINISHED", "folders": folders })).unwrap();
}

fn debug_server_requests(s: &MockState) -> Vec<Value> {
    s.requested("workspace/executeCommand")
}

/// One line of kotlin-lsp's `intellij/importLog` (the build tool's output while importing),
/// then a `window/showMessage` waited for: the handler has seen the line once it shows.
async fn import_log(h: &Harness, s: &MockState, line: &str) {
    static SYNC: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    let sync = format!("sync {}", SYNC.fetch_add(1, std::sync::atomic::Ordering::Relaxed));
    let peer = s.peer();
    peer.notify("intellij/importLog", json!({ "type": 3, "message": line })).unwrap();
    peer.notify("window/showMessage", json!({ "type": 2, "message": sync })).unwrap();
    eventually(|| h.events.lock().iter().any(|e| matches!(e, IdeEvent::Notify { body: Some(b), .. } if *b == sync)))
        .await;
}

/// The messages of the open "Importing" task's events, in order.
fn import_task_messages(h: &Harness) -> Vec<Option<String>> {
    h.events
        .lock()
        .iter()
        .filter_map(|e| match e {
            IdeEvent::Task { title, message, done: false, .. } if title == "Importing" => Some(message.clone()),
            _ => None,
        })
        .collect()
}

#[tokio::test(start_paused = true)]
async fn kotlin_import_output_keeps_the_import_task_alive_and_names_the_gradle_step() {
    let (h, s) = kotlin_lsp_harness();
    h.open("Main.kt", "fun main() {}");
    h.wait_status("kotlin-lsp", ServerStatus::Ready).await;
    // Output before any import task: nothing to update.
    import_log(&h, &s, "> Task :app:preBuild UP-TO-DATE").await;
    assert!(import_task_messages(&h).is_empty());

    import_progress(&s, json!({ "kind": "begin", "title": "Importing" }));
    h.wait_status("kotlin-lsp", ServerStatus::Busy).await;
    import_log(&h, &s, "> Task :feature-home:compileReleaseJavaWithJavac").await;
    assert_eq!(
        import_task_messages(&h).last(),
        Some(&Some("> Task :feature-home:compileReleaseJavaWithJavac".to_owned()))
    );
    import_log(&h, &s, "> Configure project :feature-home").await;
    assert_eq!(import_task_messages(&h).last(), Some(&Some("> Configure project :feature-home".to_owned())));

    // Other output sends no event but counts as activity: the task outlives the stale window.
    let events = import_task_messages(&h).len();
    for _ in 0..3 {
        tokio::time::advance(Duration::from_secs(100)).await;
        import_log(&h, &s, "Note: Some input files use unchecked or unsafe operations.").await;
    }
    assert_eq!(import_task_messages(&h).len(), events, "a plain output line sends no task event");
    assert_eq!(h.statuses("kotlin-lsp").last(), Some(&ServerStatus::Busy));
    assert!(!import_task_messages(&h).iter().flatten().any(|m| m.contains("no progress")));

    // No output at all: marked stuck, keeping the last step.
    tokio::time::advance(Duration::from_secs(200)).await;
    h.wait_status("kotlin-lsp", ServerStatus::Ready).await;
    let stalled = import_task_messages(&h).last().cloned().flatten().unwrap();
    assert_eq!(stalled, "> Configure project :feature-home — no progress for 180 s");

    // Output again clears the mark, even without a step.
    import_log(&h, &s, "BUILD SUCCESSFUL in 12m 3s").await;
    h.wait_status("kotlin-lsp", ServerStatus::Busy).await;
    assert_eq!(import_task_messages(&h).last(), Some(&Some("> Configure project :feature-home".to_owned())));

    // The import finishes normally; output after it touches no task.
    import_progress(&s, json!({ "kind": "end" }));
    h.wait_status("kotlin-lsp", ServerStatus::Ready).await;
    let events = import_task_messages(&h).len();
    import_log(&h, &s, "> Task :app:late").await;
    assert_eq!(import_task_messages(&h).len(), events);
    assert_eq!(h.statuses("kotlin-lsp").last(), Some(&ServerStatus::Ready));
}

#[tokio::test(flavor = "multi_thread")]
async fn gradle_running_out_of_heap_during_a_kotlin_import_warns_once() {
    let (h, s) = kotlin_lsp_harness();
    h.open("Main.kt", "fun main() {}");
    h.wait_status("kotlin-lsp", ServerStatus::Ready).await;
    let warnings = |h: &Harness| -> Vec<String> {
        h.events
            .lock()
            .iter()
            .filter_map(|e| match e {
                IdeEvent::Notify { level: ide_core::event::NotifyLevel::Warning, title, body: Some(b) }
                    if title == "Gradle ran out of memory" =>
                {
                    Some(b.clone())
                }
                _ => None,
            })
            .collect()
    };
    for line in ["> Task :app:compileKotlin", "BUILD SUCCESSFUL", "Daemon will be stopped at the end of the build"] {
        import_log(&h, &s, line).await;
    }
    assert!(warnings(&h).is_empty(), "ordinary output warns about nothing");

    // Gradle's message, line by line, as kotlin-lsp forwards it; then the same again and a
    // stack trace from another worker.
    for _ in 0..2 {
        for line in [
            "The Daemon will expire after the build after running out of JVM heap space.",
            "The project memory settings are likely not configured or are configured to an insufficient value.",
            "These settings can be adjusted by setting 'org.gradle.jvmargs' in 'gradle.properties'.",
            "The currently configured max heap space is '4 GiB' and the configured max metaspace is '384 MiB'.",
        ] {
            import_log(&h, &s, line).await;
        }
    }
    import_log(&h, &s, "Caused by: java.lang.OutOfMemoryError: Java heap space").await;
    let warnings = warnings(&h);
    assert_eq!(warnings.len(), 1, "{warnings:?}");
    assert!(warnings[0].contains("(configured max heap: 4 GiB)"), "{}", warnings[0]);
    assert!(warnings[0].contains("org.gradle.jvmargs in gradle.properties"), "{}", warnings[0]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_failed_kotlin_import_warns_once_with_its_cause() {
    let (h, s) = kotlin_lsp_harness();
    h.open("Main.kt", "fun main() {}");
    h.wait_status("kotlin-lsp", ServerStatus::Ready).await;
    let warnings = |h: &Harness| -> Vec<String> {
        h.events
            .lock()
            .iter()
            .filter_map(|e| match e {
                IdeEvent::Notify { title, body: Some(b), .. } if title == "Kotlin project import failed" => {
                    Some(b.clone())
                }
                _ => None,
            })
            .collect()
    };
    import_finished(&s, &[(&h.root, "SUCCESS")]);
    import_log(&h, &s, "[ERROR] \tCould not find artifact org.acme:lib:jar:9 in central").await;
    assert!(warnings(&h).is_empty(), "a successful import warns about nothing");

    for _ in 0..2 {
        import_finished(&s, &[(&h.root, "FAILED")]);
    }
    import_log(&h, &s, "[INFO] after").await;
    let warnings = warnings(&h);
    assert_eq!(warnings.len(), 1, "{warnings:?}");
    assert!(warnings[0].contains("Could not find artifact org.acme:lib:jar:9 in central"), "{}", warnings[0]);
}

#[tokio::test(flavor = "multi_thread")]
async fn gradle_out_of_memory_without_the_heap_line_still_warns() {
    let (h, s) = kotlin_lsp_harness();
    h.open("Main.kt", "fun main() {}");
    h.wait_status("kotlin-lsp", ServerStatus::Ready).await;
    s.peer()
        .notify(
            "intellij/importLog",
            json!({ "type": 2, "message": "java.lang.OutOfMemoryError: GC overhead limit exceeded" }),
        )
        .unwrap();
    eventually(|| {
        h.events.lock().iter().any(|e| {
            matches!(e, IdeEvent::Notify { title, body: Some(b), .. }
                if title == "Gradle ran out of memory" && !b.contains("configured max heap") && b.contains("gradle.properties"))
        })
    })
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn waits_for_the_import_before_starting_the_debug_server() {
    // kotlin-lsp sends the progress end and FINISHED within the same millisecond, in either order.
    for finished_first in [false, true] {
        let (h, s) = kotlin_lsp_harness();
        let main = h.root.join("Main.kt");
        std::fs::write(&main, "fun main() {}").unwrap();
        let debug = spawn_kotlin_debug_server(&h, &main, Duration::from_secs(10), &CancellationToken::new());
        h.wait_status("kotlin-lsp", ServerStatus::Ready).await;
        // Repeats every few seconds while the project stays usable: never waited for.
        s.peer()
            .notify("$/progress", json!({ "token": "index", "value": { "kind": "begin", "title": "Indexing" } }))
            .unwrap();
        import_progress(&s, json!({ "kind": "begin", "title": "Importing" }));
        h.wait_status("kotlin-lsp", ServerStatus::Busy).await;
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(debug_server_requests(&s).is_empty(), "started while importing");

        if finished_first {
            import_finished(&s, &[(&h.root, "SUCCESS")]);
            tokio::time::sleep(Duration::from_millis(200)).await;
            assert!(debug_server_requests(&s).is_empty(), "started while the Importing task runs");
            import_progress(&s, json!({ "kind": "end" }));
        } else {
            import_progress(&s, json!({ "kind": "end" }));
            tokio::time::sleep(Duration::from_millis(200)).await;
            assert!(debug_server_requests(&s).is_empty(), "started before FINISHED");
            import_finished(&s, &[(&h.root, "SUCCESS")]);
        }

        assert_eq!(joined(debug).await, Ok(KotlinDebugServer { port: 4711, root: h.root.clone() }));
        assert_eq!(
            debug_server_requests(&s),
            vec![json!({ "command": "start_debug_server", "arguments": [uri_of(&h.root)] })],
            "finished_first: {finished_first}"
        );
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn still_importing_after_the_wait_is_reported() {
    let (h, s) = kotlin_lsp_harness();
    let r = h.mgr.kotlin_debug_server(&h.root, Duration::from_millis(200), &CancellationToken::new()).await;
    assert_eq!(r, Err(KotlinDebugUnavailable::StillImporting));
    assert!(debug_server_requests(&s).is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn cancelling_the_import_wait_reports_still_importing() {
    let (h, s) = kotlin_lsp_harness();
    let cancel = CancellationToken::new();
    let debug = spawn_kotlin_debug_server(&h, &h.root, Duration::from_secs(60), &cancel);
    h.wait_status("kotlin-lsp", ServerStatus::Ready).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(!debug.is_finished());
    cancel.cancel();
    assert_eq!(joined(debug).await, Err(KotlinDebugUnavailable::StillImporting));
    assert!(debug_server_requests(&s).is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_failed_import_of_the_module_is_reported() {
    // Another module that failed does not keep this one from debugging.
    for other_module_failed in [false, true] {
        let (h, s) = kotlin_lsp_harness();
        let main = h.root.join("app/Main.kt");
        let debug = spawn_kotlin_debug_server(&h, &main, Duration::from_secs(10), &CancellationToken::new());
        h.wait_status("kotlin-lsp", ServerStatus::Ready).await;
        let lib = h.root.join("lib");
        let (folders, expected) = if other_module_failed {
            (
                vec![(h.root.as_path(), "SUCCESS"), (lib.as_path(), "FAILED")],
                Ok(KotlinDebugServer { port: 4711, root: h.root.clone() }),
            )
        } else {
            (vec![(h.root.as_path(), "FAILED")], Err(KotlinDebugUnavailable::ImportFailed))
        };
        import_finished(&s, &folders);
        assert_eq!(joined(debug).await, expected, "other_module_failed: {other_module_failed}");
    }
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_failed_import_is_reported_through_a_symlinked_root() {
    // The debugged path names the root through a symlink, the folder URI names its target,
    // and the file does not exist yet.
    let (h, s) = kotlin_lsp_harness();
    let links = tempfile::tempdir().unwrap();
    let link = links.path().join("project");
    std::os::unix::fs::symlink(&h.root, &link).unwrap();
    let debug =
        spawn_kotlin_debug_server(&h, &link.join("app/Main.kt"), Duration::from_secs(10), &CancellationToken::new());
    h.wait_status("kotlin-lsp", ServerStatus::Ready).await;
    import_finished(&s, &[(&h.root, "FAILED")]);
    assert_eq!(joined(debug).await, Err(KotlinDebugUnavailable::ImportFailed));
}

#[tokio::test(flavor = "multi_thread")]
async fn an_older_finished_import_does_not_count_after_a_restart() {
    let (h, s) = kotlin_lsp_harness();
    let debug = spawn_kotlin_debug_server(&h, &h.root, Duration::from_secs(10), &CancellationToken::new());
    h.wait_status("kotlin-lsp", ServerStatus::Ready).await;
    import_finished(&s, &[(&h.root, "SUCCESS")]);
    assert!(joined(debug).await.is_ok());

    let id = h.mgr.servers()[0].id;
    h.mgr.restart(id).await.unwrap();
    let r = h.mgr.kotlin_debug_server(&h.root, Duration::from_millis(300), &CancellationToken::new()).await;
    assert_eq!(r, Err(KotlinDebugUnavailable::StillImporting));
    assert_eq!(debug_server_requests(&s).len(), 1);

    let debug = spawn_kotlin_debug_server(&h, &h.root, Duration::from_secs(10), &CancellationToken::new());
    import_finished(&s, &[(&h.root, "SUCCESS")]);
    assert_eq!(joined(debug).await, Ok(KotlinDebugServer { port: 4711, root: h.root.clone() }));
    assert_eq!(debug_server_requests(&s).len(), 2);
}

#[tokio::test(flavor = "multi_thread")]
async fn without_kotlin_lsp_the_reason_is_not_configured() {
    let wait = Duration::from_secs(1);
    let cancel = CancellationToken::new();
    let h = harness_for("kotlin", "kt", &[("kotlin-language-server", incremental_caps())], &[]);
    assert_eq!(h.mgr.kotlin_debug_server(&h.root, wait, &cancel).await, Err(KotlinDebugUnavailable::NotConfigured));

    let (h, s) = kotlin_lsp_harness();
    s.missing.store(true, Ordering::SeqCst);
    assert_eq!(h.mgr.kotlin_debug_server(&h.root, wait, &cancel).await, Err(KotlinDebugUnavailable::NotInstalled));

    let (h, _) = kotlin_lsp_harness();
    h.mgr.set_config_hook(Box::new(|cfg, _| cfg.launch_error = Some("needs JDK 21".into())));
    assert_eq!(
        h.mgr.kotlin_debug_server(&h.root, wait, &cancel).await,
        Err(KotlinDebugUnavailable::NotStarted("needs JDK 21".into()))
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_debug_server_error_is_reported() {
    let (h, s) = kotlin_lsp_harness();
    s.errors.lock().insert("workspace/executeCommand".into(), (-32603, "boom".into()));
    let debug = spawn_kotlin_debug_server(&h, &h.root, Duration::from_secs(10), &CancellationToken::new());
    h.wait_status("kotlin-lsp", ServerStatus::Ready).await;
    import_finished(&s, &[(&h.root, "SUCCESS")]);
    match joined(debug).await {
        Err(KotlinDebugUnavailable::Failed(m)) => assert!(m.contains("boom"), "{m}"),
        other => panic!("{other:?}"),
    }

    s.errors.lock().clear();
    for port in [json!(0), json!(65536), json!("4711"), Value::Null] {
        s.respond("workspace/executeCommand", port.clone());
        match h.mgr.kotlin_debug_server(&h.root, Duration::from_secs(1), &CancellationToken::new()).await {
            Err(KotlinDebugUnavailable::Failed(m)) => {
                assert_eq!(m, format!("unexpected debug server port: {port}"))
            }
            other => panic!("{port}: {other:?}"),
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn injected_documents_route_and_resolve_without_exposing_virtual_files() {
    for encoding in ["utf-16", "utf-8"] {
        let mut caps = incremental_caps();
        caps["positionEncoding"] = json!(encoding);
        caps["signatureHelpProvider"] = json!({});
        for cap in
            ["declarationProvider", "typeDefinitionProvider", "implementationProvider", "documentHighlightProvider"]
        {
            caps[cap] = json!(true);
        }
        let mut h = harness_for("sql", "sql", &[("embedded", caps)], &[]);
        let builtins = LanguageRegistry::load(None).unwrap();
        let mut sql = builtins.get(&LanguageId::new("sql")).unwrap();
        sql.language_servers = vec![server_cfg("embedded")];
        let mut native = builtins.get(&LanguageId::plain_text()).unwrap();
        native.language_servers = vec![server_cfg("host")];
        *h.launcher.state("host").caps.lock() = incremental_caps();
        h.launcher.state("host").respond("textDocument/completion", json!([{"label":"native"}]));
        let events = h.events.clone();
        h.mgr = LspManager::with_launcher(
            h.root.clone(),
            Arc::new(LanguageRegistry::from_configs(vec![sql, native])),
            Arc::new(move |e| events.lock().push(e)),
            h.launcher.clone(),
        );
        let state = h.launcher.state("embedded");
        *state.responder.lock() = Some(Arc::new(|_, method, p| {
            let whole = json!({"start":{"line":0,"character":0},"end":{"line":0,"character":99}});
            let uri = p["textDocument"]["uri"].clone();
            Some(match method {
                "textDocument/completion" => {
                    json!([{"label":"one","textEdit":{"range":whole,"newText":"ONE"},"data":{"id":7},"command":{"title":"run","command":"mock.run"}}])
                }
                "completionItem/resolve" => {
                    assert_eq!(p["data"], json!({"id":7}));
                    assert_eq!(p["command"]["command"], "mock.run");
                    json!({"label":"one","detail":"resolved"})
                }
                "textDocument/hover" => json!({"contents":"SQL","range":whole}),
                "textDocument/signatureHelp" => json!({"signatures":[{"label":"sql()"}]}),
                "textDocument/definition"
                | "textDocument/declaration"
                | "textDocument/typeDefinition"
                | "textDocument/implementation" => json!([
                    {"uri":uri,"range":whole},
                    {"uri":uri,"range":{"start":{"line":0,"character":0},"end":{"line":0,"character":1}}}
                ]),
                "textDocument/references" => json!([{"uri":uri,"range":whole}]),
                "textDocument/documentHighlight" => json!([{"range":whole}]),
                "textDocument/codeAction" => json!([{"title":"fix","data":{"uri":uri}}]),
                "codeAction/resolve" => json!({"title":"fix","edit":{"documentChanges":[
                    {"textDocument":{"uri":p["data"]["uri"],"version":1},"edits":[{"range":{"start":{"line":0,"character":4},"end":{"line":0,"character":7}},"newText":"ONE"}]},
                    {"kind":"create","uri":p["data"]["uri"]}
                ]},"command":{"title":"run","command":"mock.run"}}),
                _ => Value::Null,
            })
        }));
        h.mgr.set_injection_provider(Arc::new(|_, _, _, text| {
            text.match_indices("[[")
                .filter_map(|(start, _)| {
                    let end = start + 2 + text[start + 2..].find("]]")?;
                    Some(ide_lsp::InjectedRange {
                        range: Range::new(
                            Pos::new(0, text[..start + 2].encode_utf16().count() as u32),
                            Pos::new(0, text[..end].encode_utf16().count() as u32),
                        ),
                        language: LanguageId::new("sql"),
                    })
                })
                .collect()
        }));
        let host = DocId::next();
        let path = h.root.join("host.java");
        let source = "😀[[one]] [[two]]";
        h.mgr.did_open(host, &path, &LanguageId::plain_text(), 1, source);
        h.mgr.refresh_injections(host).await.unwrap();
        let doc = h.mgr.injected_document(host, Pos::new(0, 5));
        let second = h.mgr.injected_document(host, Pos::new(0, 13));
        assert_ne!(doc, host);
        assert_ne!(doc, second, "separate SQL fragments must not share a document");
        assert_eq!(h.mgr.injected_document(host, Pos::new(0, 7)), host);
        assert_eq!(
            h.mgr.completion(host, Pos::new(0, 1), None, Default::default()).await.unwrap().items[0].label,
            "native"
        );
        let item = h.mgr.completion(doc, Pos::new(0, 5), None, Default::default()).await.unwrap().items.remove(0);
        assert_eq!(item.replace_range, Some(rng(0, 4, 0, 7)));
        let resolved = h.mgr.resolve_completion(host, item).await.unwrap();
        assert_eq!(resolved.detail.as_deref(), Some("resolved"));
        h.mgr.execute_command(host, resolved.command.clone().unwrap()).await.unwrap();
        assert_eq!(state.requested("workspace/executeCommand")[0]["command"], "mock.run");
        assert_eq!(
            h.mgr.hover(doc, Pos::new(0, 5), Default::default()).await.unwrap().unwrap().range,
            Some(rng(0, 4, 0, 7))
        );
        assert!(h.mgr.signature_help(doc, Pos::new(0, 5)).await.unwrap().is_some());
        for kind in [GotoKind::Definition, GotoKind::Declaration, GotoKind::TypeDefinition, GotoKind::Implementation] {
            let locations = h.mgr.goto(doc, Pos::new(0, 5), kind).await.unwrap();
            assert_eq!(locations.len(), 1);
            assert_eq!(locations[0].path.0, path);
            assert_eq!(locations[0].range, rng(0, 4, 0, 7));
        }
        let refs =
            h.mgr.references_streaming(doc, Pos::new(0, 5), true, false, true, Default::default(), None).await.unwrap();
        assert_eq!(refs.locations[0].path.0, path);
        let highlights = h.mgr.document_highlights(doc, Pos::new(0, 5)).await.unwrap();
        assert_eq!(highlights[0].range, rng(0, 4, 0, 7));
        let action = h.mgr.code_actions(doc, rng(0, 5, 0, 5), vec![]).await.unwrap().remove(0);
        let action = h.mgr.resolve_code_action(host, action).await.unwrap();
        let edit = action.edit.unwrap();
        assert_eq!(edit.files.len(), 1, "resource operations on virtual paths are dropped");
        assert!(
            matches!(&edit.files[0],FileEdit::Edit {path:p,edits,..} if p.0 == path && edits[0].range == rng(0,4,0,7))
        );
        let command = action.command.unwrap();
        assert!(h.mgr.provides_command(host, Some(action.server), &command.command).await);
        assert!(
            h.mgr
                .resolve_command(host, action.server, command.clone(), vec![], Default::default())
                .await
                .unwrap()
                .is_none()
        );
        h.mgr.execute_action_command(host, action.server, command, vec![], Default::default()).await.unwrap();
        eventually(|| state.docs.lock().len() == 2).await;
        assert!(state.docs.lock().values().any(|t| t == "    one          "));
        assert!(state.docs.lock().values().any(|t| t == "            two  "));
        let virtual_uris: Vec<_> = state.docs.lock().iter().map(|(u, t)| (u.clone(), t.clone())).collect();
        for (uri, text) in &virtual_uris {
            let col = if text.contains("one") { 4 } else { 12 };
            state.peer().notify("textDocument/publishDiagnostics", json!({"uri":uri,"version":1,"diagnostics":[
                {"range":{"start":{"line":0,"character":col},"end":{"line":0,"character":col+3}},"message":"embedded"},
                {"range":{"start":{"line":0,"character":0},"end":{"line":0,"character":1}},"message":"outside"}
            ]})).unwrap();
        }
        let diagnostics = || {
            h.events
                .lock()
                .iter()
                .rev()
                .find_map(|e| match e {
                    IdeEvent::Diagnostics { path: p, source, items } if p.0 == path && source == "embedded" => {
                        Some(items.clone())
                    }
                    _ => None,
                })
                .unwrap_or_default()
        };
        eventually(|| diagnostics().len() == 2).await;
        assert!(diagnostics().iter().all(|d| d.source.as_deref() == Some("embedded")));
        h.mgr.did_change(host, 2, &[AppliedChange { range: rng(0, 4, 0, 7), text: "ONE".into() }], &|| {
            "😀[[ONE]] [[two]]".into()
        });
        assert_eq!(h.mgr.injected_document(host, Pos::new(0, 5)), host, "stale ranges cannot route");
        h.mgr.refresh_injections(host).await.unwrap();
        assert_eq!(h.mgr.injected_document(host, Pos::new(0, 5)), doc);
        eventually(|| state.docs.lock().values().any(|t| t == "    ONE          ")).await;
        assert!(h.mgr.resolve_completion(host, resolved).await.is_err(), "old completions cannot resolve after edits");
        h.mgr.set_injections(host, 2, vec![]);
        eventually(|| diagnostics().is_empty()).await;
        assert!(h.events.lock().iter().all(
            |e| !matches!(e,IdeEvent::Diagnostics {path,..} if path.0.to_string_lossy().contains(".openidea-injected-"))
        ));
        h.mgr.did_close(host);
        eventually(|| state.docs.lock().is_empty()).await;
        h.mgr.shutdown_all().await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn missing_injected_server_uses_the_normal_single_install_notification() {
    let h = harness_for("sql", "sql", &[("embedded", incremental_caps())], &[]);
    h.launcher.state("embedded").missing.store(true, Ordering::SeqCst);
    let host = DocId::next();
    let path = h.root.join("host.java");
    h.mgr.did_open(host, &path, &LanguageId::plain_text(), 1, "sql");
    let ranges = || vec![ide_lsp::InjectedRange { range: rng(0, 0, 0, 3), language: LanguageId::new("sql") }];
    h.mgr.set_injections(host, 1, ranges());
    h.wait_status("embedded", ServerStatus::Missing).await;
    for version in 2..10 {
        h.mgr.did_change(host, version, &[], &|| "sql".into());
        h.mgr.set_injections(host, version, ranges());
    }
    assert_eq!(h.mgr.servers().len(), 1);
    assert_eq!(h.statuses("embedded").iter().filter(|s| **s == ServerStatus::Missing).count(), 1);
    h.mgr.did_close(host);
    h.mgr.shutdown_all().await;
}

/// #2248: `go.mod` files are served by gopls with the language id it
/// understands, and its pushed diagnostics reach the Problems view.
#[tokio::test(flavor = "multi_thread")]
async fn gomod_files_are_served_by_gopls() {
    let dir = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(dir.path()).unwrap();
    let registry = Arc::new(LanguageRegistry::load(None).unwrap());
    // The bundled configs route Go files of every kind to gopls.
    for lang in ["go", "go.mod", "go.work"] {
        let cfg = registry.get(&LanguageId::new(lang)).unwrap_or_else(|| panic!("{lang} has no language definition"));
        assert!(cfg.language_servers.iter().any(|s| s.name == "gopls"), "{lang} is not served by gopls");
    }
    let launcher = Arc::new(MockLauncher::default());
    *launcher.state("gopls").caps.lock() = incremental_caps();
    let events = Arc::new(Mutex::new(Vec::new()));
    let sink = {
        let events = events.clone();
        Arc::new(move |e: IdeEvent| events.lock().push(e))
    };
    let mgr = LspManager::with_launcher(root.clone(), registry, sink, launcher.clone());
    let text = "module example.com/app\n\ngo 1.22\n";
    let path = root.join("go.mod");
    std::fs::write(&path, text).unwrap();
    assert!(mgr.serves_path(&path));
    mgr.did_open(DocId::next(), &path, &LanguageId::new("go.mod"), 1, text);
    let gopls = launcher.state("gopls");
    eventually(|| !gopls.notified("textDocument/didOpen").is_empty()).await;
    // gopls only treats the file as a module file for the `go.mod` id.
    let opened = &gopls.notified("textDocument/didOpen")[0]["textDocument"];
    assert_eq!(opened["languageId"], json!("go.mod"));
    // The module root (the go.mod itself is the marker) scopes the server.
    let init = &gopls.requested("initialize")[0];
    assert_eq!(init["rootUri"], json!(uri_of(&root)));
    // Same startup options as when a `.go` file launches the server first.
    assert_eq!(init["initializationOptions"]["semanticTokens"], json!(true));
    // Pushed go.mod diagnostics surface with gopls as their source.
    gopls
        .peer()
        .notify(
            "textDocument/publishDiagnostics",
            json!({ "uri": uri_of(&path), "diagnostics": [{
                "range": {"start": {"line": 2, "character": 3}, "end": {"line": 2, "character": 7}},
                "severity": 1, "message": "missing requirement", "source": "gopls" }] }),
        )
        .unwrap();
    eventually(|| {
        events
            .lock()
            .iter()
            .any(|e| matches!(e, IdeEvent::Diagnostics { path: p, source, .. } if p.0 == path && source == "gopls"))
    })
    .await;
    let items = events
        .lock()
        .iter()
        .filter_map(|e| match e {
            IdeEvent::Diagnostics { path: p, items, .. } if p.0 == path => Some(items.clone()),
            _ => None,
        })
        .next_back()
        .unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].message, "missing requirement");
    mgr.shutdown_all().await;
}

// ------------------------------------------------------------------ notebooks

fn notebook_caps() -> Value {
    let mut caps = incremental_caps();
    caps["notebookDocumentSync"] = json!({
        "notebookSelector": [{
            "notebook": { "scheme": "file", "notebookType": "jupyter-notebook" },
            "cells": [{ "language": "python" }]
        }]
    });
    caps
}

fn cells(cells: &[(&str, &str)]) -> Vec<ide_lsp::NotebookCell> {
    cells.iter().map(|(id, source)| ide_lsp::NotebookCell { id: (*id).into(), source: (*source).into() }).collect()
}

fn cell_texts(open: &Value) -> Vec<(String, String)> {
    open["cellTextDocuments"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| (c["uri"].as_str().unwrap().to_owned(), c["text"].as_str().unwrap().to_owned()))
        .collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn notebook_cells_are_documents_of_the_servers_that_sync_notebooks() {
    let h = harness_for("python", "py", &[("nb", notebook_caps()), ("plain", incremental_caps())], &[]);
    let path = h.root.join("analysis.ipynb");
    let python = LanguageId::new("python");
    h.mgr.sync_notebook(&path, &python, &cells(&[("a", "import os\n"), ("b", "os.pa")]));
    h.wait_status("nb", ServerStatus::Ready).await;
    h.wait_status("plain", ServerStatus::Ready).await;
    let (nb, plain) = (h.launcher.state("nb"), h.launcher.state("plain"));
    eventually(|| !nb.notified("notebookDocument/didOpen").is_empty()).await;

    let docs = h.mgr.notebook_cells(&path);
    assert_eq!(docs.iter().map(|d| d.cell.as_str()).collect::<Vec<_>>(), ["a", "b"]);
    assert_eq!(docs[0].uri, ide_lsp::cell_uri(&path, "a"));
    let open = &nb.notified("notebookDocument/didOpen")[0];
    assert_eq!(open["notebookDocument"]["uri"], uri_of(&path));
    assert_eq!(open["notebookDocument"]["notebookType"], "jupyter-notebook");
    assert_eq!(open["notebookDocument"]["cells"][1], json!({ "kind": 2, "document": docs[1].uri }));
    assert_eq!(
        cell_texts(open),
        [(docs[0].uri.clone(), "import os\n".to_owned()), (docs[1].uri.clone(), "os.pa".to_owned())]
    );
    assert!(plain.notified("notebookDocument/didOpen").is_empty() && plain.notified("textDocument/didOpen").is_empty());

    // Requests address a cell like a file, and go only to the server it is open on.
    nb.respond("textDocument/completion", json!({ "isIncomplete": false, "items": [{ "label": "path" }] }));
    plain.respond("textDocument/completion", json!({ "isIncomplete": false, "items": [{ "label": "wrong" }] }));
    let list = h.mgr.completion(docs[1].doc, Pos::new(0, 5), None, Default::default()).await.unwrap();
    assert_eq!(list.items.iter().map(|i| i.label.as_str()).collect::<Vec<_>>(), ["path"]);
    assert_eq!(nb.requested("textDocument/completion")[0]["textDocument"]["uri"], docs[1].uri);
    assert!(plain.requested("textDocument/completion").is_empty());

    // Its diagnostics are reported under the cell's URI.
    nb.peer()
        .notify(
            "textDocument/publishDiagnostics",
            json!({ "uri": docs[1].uri, "diagnostics": [{
                "range": {"start":{"line":0,"character":3},"end":{"line":0,"character":5}}, "message": "no attribute pa"
            }] }),
        )
        .unwrap();
    let cell_path = PathBuf::from(&docs[1].uri);
    eventually(|| {
        h.events
            .lock()
            .iter()
            .any(|e| matches!(e, IdeEvent::Diagnostics { path, items, .. } if path.0 == cell_path && items.len() == 1))
    })
    .await;

    h.mgr.close_notebook(&path);
    eventually(|| !nb.notified("notebookDocument/didClose").is_empty()).await;
    assert_eq!(nb.notified("notebookDocument/didClose")[0]["cellTextDocuments"].as_array().unwrap().len(), 2);
    assert!(h.mgr.notebook_cells(&path).is_empty());
    assert!(h.mgr.completion(docs[1].doc, Pos::new(0, 5), None, Default::default()).await.is_err());
    let last = h
        .events
        .lock()
        .iter()
        .filter_map(|e| match e {
            IdeEvent::Diagnostics { path, items, source } if path.0 == cell_path && source == "nb" => Some(items.len()),
            _ => None,
        })
        .next_back();
    assert_eq!(last, Some(0), "a closed notebook's diagnostics are cleared");
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn notebook_edits_change_cell_text_and_reorders_reopen_it() {
    let h = harness_for("python", "py", &[("nb", notebook_caps())], &[]);
    let path = h.root.join("n.ipynb");
    let python = LanguageId::new("python");
    h.mgr.sync_notebook(&path, &python, &cells(&[("a", "x = 1\n"), ("b", "print(x)\n")]));
    h.wait_status("nb", ServerStatus::Ready).await;
    let nb = h.launcher.state("nb");
    eventually(|| nb.notified("notebookDocument/didOpen").len() == 1).await;
    let before = h.mgr.notebook_cells(&path);

    // Typing in one cell sends only that cell's text.
    h.mgr.sync_notebook(&path, &python, &cells(&[("a", "x = 1\n"), ("b", "print(x + 1)\n")]));
    h.mgr.sync_notebook(&path, &python, &cells(&[("a", "x = 1\n"), ("b", "print(x + 1)\n")]));
    eventually(|| !nb.notified("notebookDocument/didChange").is_empty()).await;
    let changes = nb.notified("notebookDocument/didChange");
    assert_eq!(changes.len(), 1, "an unchanged notebook sends nothing");
    let content = &changes[0]["change"]["cells"]["textContent"];
    assert_eq!(content.as_array().unwrap().len(), 1);
    assert_eq!(content[0]["document"]["uri"], before[1].uri);
    assert_eq!(content[0]["changes"], json!([{ "text": "print(x + 1)\n" }]));
    assert_eq!(changes[0]["notebookDocument"]["version"], 2);

    // Inserting and moving cells reopens the notebook; kept cells keep their documents.
    h.mgr.sync_notebook(&path, &python, &cells(&[("c", "import math\n"), ("b", "print(x + 1)\n"), ("a", "x = 1\n")]));
    eventually(|| nb.notified("notebookDocument/didOpen").len() == 2).await;
    assert_eq!(nb.notified("notebookDocument/didClose").len(), 1);
    let after = h.mgr.notebook_cells(&path);
    assert_eq!(after.iter().map(|d| d.cell.as_str()).collect::<Vec<_>>(), ["c", "b", "a"]);
    assert_eq!((after[1].doc, after[2].doc), (before[1].doc, before[0].doc));
    let reopened = &nb.notified("notebookDocument/didOpen")[1];
    assert_eq!(
        cell_texts(reopened).into_iter().map(|(_, t)| t).collect::<Vec<_>>(),
        ["import math\n", "print(x + 1)\n", "x = 1\n"]
    );

    // A restarted server gets the notebook again.
    let launches = nb.launches.load(Ordering::SeqCst);
    let server = h.mgr.servers()[0].id;
    h.mgr.restart(server).await.unwrap();
    eventually(|| nb.launches.load(Ordering::SeqCst) > launches && nb.notified("notebookDocument/didOpen").len() == 3)
        .await;
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn external_go_file_reuses_module_and_reopens_after_restart() {
    let h = harness_configured("go", "go", &[("gopls", incremental_caps())], |cfg| {
        cfg.root_markers = vec!["go.work".into(), "go.mod".into()];
    });
    h.launcher.state("gopls").omit_server_info.store(true, Ordering::SeqCst);
    let module = h.root.join("service");
    std::fs::create_dir_all(&module).unwrap();
    std::fs::write(module.join("go.mod"), "module example.test/service\n").unwrap();
    h.open("service/main.go", "package service\n");
    h.wait_status("gopls", ServerStatus::Ready).await;
    let cache = tempfile::tempdir().unwrap();
    let external = cache.path().join("dependency.go");
    std::fs::write(&external, "package dependency\n").unwrap();
    let doc = DocId::next();
    h.mgr.did_open(doc, &external, &h.lang, 1, "package dependency\n");
    let state = h.launcher.state("gopls");
    let opened_external = || {
        state.notified("textDocument/didOpen").iter().filter(|p| p["textDocument"]["uri"] == uri_of(&external)).count()
    };
    eventually(|| opened_external() == 1).await;
    assert_eq!(state.launches.load(Ordering::SeqCst), 1);
    let id = h.mgr.servers()[0].id;
    h.mgr.restart(id).await.unwrap();
    eventually(|| opened_external() == 2).await;
    assert_eq!(state.launches.load(Ordering::SeqCst), 2);
    assert_eq!(h.mgr.servers().len(), 1);
    let inits = state.requested("initialize");
    assert_eq!(inits.len(), 2);
    assert!(inits.iter().all(|p| p["rootUri"] == uri_of(&module)));
    h.mgr.shutdown_all().await;
}

/// A plugin's request (`language-servers` in the plugin API) reaches the running server
/// named in the language definition: only the server's own methods, and never a start.
#[tokio::test(flavor = "multi_thread")]
async fn a_plugin_request_reaches_only_a_running_servers_own_methods() {
    let servers = [("main", incremental_caps()), ("alt", incremental_caps())];
    let h = harness_for("mock", "mk", &servers, &["alt"]);
    let _ = h.open("a.mk", "x");
    h.wait_status("main", ServerStatus::Ready).await;
    let s = h.launcher.state("main");
    s.respond("mock/routes", json!([{ "uri": "/users", "name": "users.index" }]));
    let cancel = CancellationToken::new();
    let timeout = Duration::from_secs(5);

    // A request: the params arrive, the result comes back.
    let routes = h
        .mgr
        .server_request(&h.root, "main", "mock/routes", Some(json!({ "method": "GET" })), &cancel, timeout)
        .await
        .unwrap();
    assert_eq!(routes, json!([{ "uri": "/users", "name": "users.index" }]));
    assert_eq!(s.requested("mock/routes"), [json!({ "method": "GET" })]);

    // A notification.
    h.mgr.server_notify(&h.root, "main", "mock/changed", Some(json!({ "what": "routes" }))).unwrap();
    eventually(|| s.notified("mock/changed") == [json!({ "what": "routes" })]).await;

    // LSP's own methods are refused before anything is sent.
    for method in ["textDocument/hover", "workspace/executeCommand", "$/cancelRequest", "shutdown", "initialize"] {
        let before = (s.requested(method).len(), s.notified(method).len());
        let e = h.mgr.server_request(&h.root, "main", method, None, &cancel, timeout).await.unwrap_err();
        assert_eq!(e.kind, ide_core::error::ErrorKind::InvalidInput, "{method}");
        assert_eq!(
            h.mgr.server_notify(&h.root, "main", method, None).unwrap_err().kind,
            ide_core::error::ErrorKind::InvalidInput
        );
        assert_eq!((s.requested(method).len(), s.notified(method).len()), before, "{method}");
    }

    // A server that is defined but not running is not started; an unknown name is the same.
    for server in ["alt", "nobody"] {
        let e = h.mgr.server_request(&h.root, server, "mock/routes", None, &cancel, timeout).await.unwrap_err();
        assert_eq!(e.kind, ide_core::error::ErrorKind::NotFound, "{server}");
        assert_eq!(
            h.mgr.server_notify(&h.root, server, "mock/changed", None).unwrap_err().kind,
            ide_core::error::ErrorKind::NotFound
        );
    }
    assert_eq!(h.launcher.state("alt").launches.load(Ordering::SeqCst), 0);
    assert!(h.statuses("alt").is_empty());

    // A cancelled invocation ends the request.
    cancel.cancel();
    let e = h.mgr.server_request(&h.root, "main", "mock/routes", None, &cancel, timeout).await.unwrap_err();
    assert_eq!(e.kind, ide_core::error::ErrorKind::Cancelled);
}

/// A server that advertises `experimental.phoxite.refactor` gets Pull Members Up / Push
/// Members Down as its own `phoxite/refactor/*` requests, whatever its name.
#[tokio::test(flavor = "multi_thread")]
async fn hierarchy_refactorings_use_phoxites_requests_when_the_server_advertises_them() {
    let mut caps = incremental_caps();
    caps["experimental"] = json!({ "phoxite": { "laravel": true, "refactor": true } });
    let h = harness_for("php", "php", &[("any-name", caps)], &[]);
    let s = h.launcher.state("any-name");
    *s.responder.lock() = Some(Arc::new(|_, method, params| {
        let uri = params["uri"].clone();
        match (method, params["position"]["line"].as_u64()) {
            ("phoxite/refactor/hierarchyMembers", Some(0)) => Some(json!({
                "className": "Dog",
                "targets": [{ "id": "App\\Animal", "name": "Animal", "qualifiedName": "App\\Animal", "interface": false }],
                "members": [
                    { "id": "method:bark", "label": "bark(): string", "kind": "method", "selected": true, "abstractable": true },
                    { "id": "constant:LEGS", "label": "LEGS", "kind": "field", "selected": false, "abstractable": false },
                ],
            })),
            ("phoxite/refactor/hierarchy", _) => Some(json!({
                "problems": [{ "severity": "warning", "message": "bark() uses $tail, which stays in Dog" }],
                "edit": { "changes": { uri.as_str().unwrap(): [
                    { "range": { "start": { "line": 0, "character": 0 }, "end": { "line": 0, "character": 5 } }, "newText": "<?php" }
                ] } },
            })),
            _ => None,
        }
    }));
    let text =
        format!("<?php class Dog extends Animal {{ function bark(): string {{ return ''; }} }}{}", "\n".repeat(9));
    let (doc, path) = h.open("Dog.php", &text);
    h.wait_status("any-name", ServerStatus::Ready).await;
    eventually(|| s.docs.lock().len() == 1).await;

    let info =
        h.mgr.hierarchy_members(doc, Pos::new(0, 40), HierarchyRefactoring::PullUp, Default::default()).await.unwrap();
    assert_eq!((info.class_name.as_str(), info.targets[0].qualified_name.as_str()), ("Dog", "App\\Animal"));
    assert!(info.members[0].selected && info.members[0].abstractable);
    assert_eq!(
        info.members.iter().map(|m| m.kind).collect::<Vec<_>>(),
        [HierarchyMemberKind::Method, HierarchyMemberKind::Field]
    );
    assert_eq!(
        s.requested("phoxite/refactor/hierarchyMembers"),
        [json!({ "uri": uri_of(&path), "position": { "line": 0, "character": 40 }, "kind": "pullUp" })]
    );

    let choices = vec![HierarchyChoice { id: "method:bark".into(), make_abstract: true }];
    let done = h
        .mgr
        .hierarchy_refactor(
            doc,
            Pos::new(0, 40),
            HierarchyRefactoring::PullUp,
            Some("App\\Animal".into()),
            choices,
            Default::default(),
        )
        .await
        .unwrap();
    assert_eq!(done.problems[0].severity, ProblemSeverity::Warning);
    let edit = done.edit.unwrap();
    assert!(matches!(&edit.files[..], [FileEdit::Edit { path: p, edits, .. }] if p == &path && edits.len() == 1));
    assert_eq!(
        s.requested("phoxite/refactor/hierarchy"),
        [json!({
            "uri": uri_of(&path), "position": { "line": 0, "character": 40 }, "kind": "pullUp",
            "target": "App\\Animal", "choices": [{ "id": "method:bark", "makeAbstract": true }],
        })]
    );
    assert!(s.requested("workspace/executeCommand").is_empty(), "not the JDT extension's commands");

    // The server refuses a position with `RequestFailed` and a message for the user.
    let refusal = (-32803, "'Dog' has no parent class or interface in the project".to_owned());
    s.errors.lock().insert("phoxite/refactor/hierarchyMembers".into(), refusal);
    let refused = h.mgr.hierarchy_members(doc, Pos::new(9, 0), HierarchyRefactoring::PullUp, Default::default()).await;
    let e = refused.unwrap_err();
    assert_eq!(e.kind, ide_core::error::ErrorKind::InvalidInput);
    assert_eq!(e.message, "'Dog' has no parent class or interface in the project");

    // Any other error is the server failing, not a reason to show as the user's mistake.
    s.errors.lock().insert("phoxite/refactor/hierarchyMembers".into(), (-32603, "index out of bounds".to_owned()));
    let failed = h.mgr.hierarchy_members(doc, Pos::new(9, 0), HierarchyRefactoring::PullUp, Default::default()).await;
    let e = failed.unwrap_err();
    assert_eq!(e.kind, ide_core::error::ErrorKind::Protocol);
    assert_eq!(e.message, "any-name: index out of bounds");
}

#[tokio::test(flavor = "multi_thread")]
async fn switch_source_header_asks_clangd_and_only_clangd() {
    let h = harness_for("objective-c", "m", &[("clangd", incremental_caps())], &[]);
    let (doc, path) = h.open("Foo.m", "#import \"Foo.h\"\n");
    h.wait_status("clangd", ServerStatus::Ready).await;
    let s = h.launcher.state("clangd");
    let header = h.root.join("Foo.h");
    s.respond("textDocument/switchSourceHeader", json!(uri_of(&header)));
    assert_eq!(h.mgr.switch_source_header(doc, CancellationToken::new()).await.unwrap(), Some(header));
    assert_eq!(s.requested("textDocument/switchSourceHeader"), vec![json!({ "uri": uri_of(&path) })]);
    // clangd found nothing: the editor falls back to a file of the same name.
    s.respond("textDocument/switchSourceHeader", Value::Null);
    assert_eq!(h.mgr.switch_source_header(doc, CancellationToken::new()).await.unwrap(), None);
    h.mgr.shutdown_all().await;

    // Another server is never sent clangd's extension.
    let h = harness_for("objective-c", "m", &[("mock", incremental_caps())], &[]);
    let (doc, _) = h.open("Foo.m", "");
    h.wait_status("mock", ServerStatus::Ready).await;
    assert_eq!(h.mgr.switch_source_header(doc, CancellationToken::new()).await.unwrap(), None);
    assert!(h.launcher.state("mock").requested("textDocument/switchSourceHeader").is_empty());
    h.mgr.shutdown_all().await;
}

/// A Svelte component's file references come from svelte-language-server's
/// `$/getComponentReferences` (by-position params: the bare URI); another server is never asked.
#[tokio::test(flavor = "multi_thread")]
async fn svelte_component_references_ask_the_svelte_server() {
    const METHOD: &str = "$/getComponentReferences";
    let h = harness_for("svelte", "svelte", &[("svelte-language-server", incremental_caps())], &[]);
    let (doc, path) = h.open("Button.svelte", "<button>a</button>\n");
    h.wait_status("svelte-language-server", ServerStatus::Ready).await;
    let s = h.launcher.state("svelte-language-server");
    let app = h.root.join("App.svelte");
    std::fs::write(&app, "<script>\n  import Button from './Button.svelte';\n</script>\n<Button />\n").unwrap();
    let r = |l: u32, c0: u32, c1: u32| json!({"start":{"line":l,"character":c0},"end":{"line":l,"character":c1}});
    s.respond(
        METHOD,
        json!([{ "uri": uri_of(&app), "range": r(1, 9, 15) }, { "uri": uri_of(&app), "range": r(3, 1, 7) }]),
    );
    let found = h.mgr.file_references(doc, CancellationToken::new()).await.unwrap();
    assert_eq!(
        found.iter().map(|l| (l.path.to_path_buf(), l.range.start)).collect::<Vec<_>>(),
        [(app.clone(), Pos::new(1, 9)), (app, Pos::new(3, 1))]
    );
    assert_eq!(s.requested(METHOD), vec![json!([uri_of(&path)])]);
    s.respond(METHOD, Value::Null);
    assert!(h.mgr.file_references(doc, CancellationToken::new()).await.unwrap().is_empty());
    h.mgr.shutdown_all().await;

    let h = harness_for("svelte", "svelte", &[("mock", incremental_caps())], &[]);
    let (doc, _) = h.open("Button.svelte", "");
    h.wait_status("mock", ServerStatus::Ready).await;
    let e = h.mgr.file_references(doc, CancellationToken::new()).await.unwrap_err();
    assert_eq!(e.kind, ide_core::error::ErrorKind::Unavailable);
    assert!(h.launcher.state("mock").requested(METHOD).is_empty());
    h.mgr.shutdown_all().await;
}

/// C-family files go to sourcekit-lsp in an Xcode project with a BSP config (`buildServer.json`),
/// which hands them to clangd with the build's flags; elsewhere, and when sourcekit-lsp is missing,
/// to plain clangd. Uses the shipped language definitions.
#[tokio::test(flavor = "multi_thread")]
async fn c_family_files_use_sourcekit_lsp_only_with_an_xcode_bsp_config() {
    let registry = LanguageRegistry::load(None).unwrap();
    for (language, ext) in [("c", "h"), ("cpp", "cpp"), ("objective-c", "m"), ("objective-cpp", "mm")] {
        let shipped = registry.get(&LanguageId::new(language)).unwrap().language_servers;
        let names: Vec<_> = shipped.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(names, ["sourcekit-lsp", "clangd"], "{language}");
        let servers = [("sourcekit-lsp", incremental_caps()), ("clangd", incremental_caps())];
        let as_shipped = |cfg: &mut LanguageServerConfig| {
            let real = shipped.iter().find(|c| c.name == cfg.name).unwrap();
            cfg.root_markers = real.root_markers.clone();
            cfg.require_root_marker = real.require_root_marker;
            cfg.replaces = real.replaces.clone();
        };
        let file = format!("Foo.{ext}");

        // A plain folder, or one with only compile_commands.json: clangd alone.
        let h = harness_configured(language, ext, &servers, as_shipped);
        std::fs::write(h.root.join("compile_commands.json"), "[]").unwrap();
        h.open(&file, "");
        h.wait_status("clangd", ServerStatus::Ready).await;
        assert!(h.statuses("sourcekit-lsp").is_empty(), "{language}");
        h.mgr.shutdown_all().await;

        // An Xcode project with buildServer.json: sourcekit-lsp alone, rooted at the config.
        let h = harness_configured(language, ext, &servers, as_shipped);
        std::fs::write(h.root.join("buildServer.json"), "{}").unwrap();
        let (_, path) = h.open(&file, "");
        h.wait_status("sourcekit-lsp", ServerStatus::Ready).await;
        eventually(|| h.launcher.state("sourcekit-lsp").docs.lock().contains_key(&uri_of(&path))).await;
        assert!(h.statuses("clangd").is_empty(), "{language}");
        assert_eq!(h.mgr.servers().iter().map(|s| s.root.clone()).collect::<Vec<_>>(), std::slice::from_ref(&h.root));
        h.mgr.shutdown_all().await;

        // sourcekit-lsp not installed: clangd still serves.
        let h = harness_configured(language, ext, &servers, as_shipped);
        h.launcher.state("sourcekit-lsp").missing.store(true, Ordering::SeqCst);
        std::fs::write(h.root.join("buildServer.json"), "{}").unwrap();
        h.open(&file, "");
        h.wait_status("sourcekit-lsp", ServerStatus::Missing).await;
        h.wait_status("clangd", ServerStatus::Ready).await;
        h.mgr.shutdown_all().await;
    }
}

/// kotlin-lsp imports the project model of a `workspace.json` (its JSON importer, written
/// e.g. by a Bazel sync). It is a root marker, so that file — the outermost one — roots the
/// server even when a nested module carries its own Gradle/Maven build file. Repositories
/// without a `workspace.json` are rooted as before. Uses the shipped Kotlin definition.
#[tokio::test(flavor = "multi_thread")]
async fn kotlin_lsp_roots_at_a_workspace_json() {
    let registry = LanguageRegistry::load(None).unwrap();
    let shipped = registry.get(&LanguageId::new("kotlin")).unwrap().language_servers;
    let kotlin_lsp = shipped.iter().find(|c| c.name == "kotlin-lsp").unwrap();
    assert_eq!(kotlin_lsp.root_markers[0], "workspace.json");
    let servers = [("kotlin-lsp", incremental_caps())];
    let as_shipped = |cfg: &mut LanguageServerConfig| {
        cfg.root_markers = kotlin_lsp.root_markers.clone();
        cfg.require_root_marker = kotlin_lsp.require_root_marker;
    };
    let open_nested_kotlin_file = |h: &Harness| {
        let file = h.root.join("plugins/a/src/main/kotlin/A.kt");
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, "class A {}").unwrap();
        std::fs::write(h.root.join("plugins/a/pom.xml"), "").unwrap();
        h.mgr.did_open(DocId::next(), &file, &h.lang, 1, "class A {}");
    };

    // <root>/workspace.json wins over the nested pom.xml: one server at the root.
    let h = harness_configured("kotlin", "kt", &servers, as_shipped);
    std::fs::write(h.root.join("workspace.json"), "{}").unwrap();
    open_nested_kotlin_file(&h);
    h.wait_status("kotlin-lsp", ServerStatus::Ready).await;
    let inits = h.launcher.state("kotlin-lsp").requested("initialize");
    assert_eq!(inits.len(), 1, "{inits:?}");
    assert_eq!(inits[0]["rootUri"], uri_of(&h.root));
    assert_eq!(h.mgr.servers().iter().map(|s| s.root.clone()).collect::<Vec<_>>(), std::slice::from_ref(&h.root));
    h.mgr.shutdown_all().await;

    // Without a workspace.json, the nested pom.xml roots its own server, as before.
    let h = harness_configured("kotlin", "kt", &servers, as_shipped);
    open_nested_kotlin_file(&h);
    h.wait_status("kotlin-lsp", ServerStatus::Ready).await;
    let inits = h.launcher.state("kotlin-lsp").requested("initialize");
    assert_eq!(inits.len(), 1, "{inits:?}");
    assert_eq!(inits[0]["rootUri"], uri_of(&h.root.join("plugins/a")));
    h.mgr.shutdown_all().await;
}
/// A `dynamic-documents` server registers for documents of another language by selector:
/// it is sent those, opened before or after, and keeps the capabilities it started with
/// when it takes the registrations back.
#[tokio::test(flavor = "multi_thread")]
async fn a_server_is_sent_the_documents_it_registers_a_selector_for() {
    let mut caps = incremental_caps();
    caps["textDocumentSync"]["openClose"] = json!(false);
    let h =
        harness_languages(&[("code", "cd", &[("fw", caps)]), ("data", "dt", &[("own", incremental_caps())])], |cfg| {
            cfg.dynamic_documents = cfg.name == "fw";
        });
    let data = LanguageId::new("data");
    let open_data = |name: &str| {
        let path = h.root.join(name);
        std::fs::write(&path, "x").unwrap();
        h.mgr.did_open(DocId::next(), &path, &data, 1, "x");
        path
    };
    let (code, _) = h.open("a.cd", "x");
    let before = open_data("before.dt");
    let unrelated = open_data("notes.txt");
    h.wait_status("fw", ServerStatus::Ready).await;
    h.wait_status("own", ServerStatus::Ready).await;
    let (fw, own) = (h.launcher.state("fw"), h.launcher.state("own"));
    let dynamic = |s: &MockState| {
        s.requested("initialize")[0]["capabilities"]["textDocument"]["synchronization"]["dynamicRegistration"].clone()
    };
    assert_eq!((dynamic(&fw), dynamic(&own)), (json!(true), json!(false)));
    eventually(|| own.docs.lock().contains_key(&uri_of(&before))).await;
    assert!(!fw.docs.lock().contains_key(&uri_of(&before)));

    let selector = json!({ "documentSelector": [{ "scheme": "file", "pattern": "**/*.dt" }] });
    let registrations: Vec<Value> = ["textDocument/didOpen", "textDocument/hover"]
        .iter()
        .map(|method| json!({ "id": format!("data:{method}"), "method": method, "registerOptions": selector }))
        .collect();
    fw.peer()
        .request::<_, Value>("client/registerCapability", json!({ "registrations": registrations }), None)
        .await
        .unwrap();
    eventually(|| fw.docs.lock().contains_key(&uri_of(&before))).await;
    let told = fw.notified("textDocument/didOpen");
    let opened = told.iter().find(|o| o["textDocument"]["uri"] == json!(uri_of(&before))).unwrap();
    assert_eq!(opened["textDocument"]["languageId"], "data");
    let after = open_data("after.dt");
    eventually(|| fw.docs.lock().contains_key(&uri_of(&after))).await;
    // Its own server keeps the documents, and one the selector doesn't name stays with it alone.
    eventually(|| own.docs.lock().contains_key(&uri_of(&after)) && own.docs.lock().contains_key(&uri_of(&unrelated)))
        .await;
    assert!(!fw.docs.lock().contains_key(&uri_of(&unrelated)));
    // The server list names the language among the ones it serves.
    let served = h.mgr.servers().into_iter().find(|s| s.name == "fw").unwrap().languages;
    assert!(served.contains(&data), "{served:?}");

    // Taken back: existing documents close, later ones stay local, and hover still works for code.
    let gone: Vec<Value> = registrations.iter().map(|r| json!({ "id": r["id"], "method": r["method"] })).collect();
    fw.peer()
        .request::<_, Value>("client/unregisterCapability", json!({ "unregisterations": gone }), None)
        .await
        .unwrap();
    eventually(|| !fw.docs.lock().contains_key(&uri_of(&before)) && !fw.docs.lock().contains_key(&uri_of(&after)))
        .await;
    let later = open_data("later.dt");
    eventually(|| own.docs.lock().contains_key(&uri_of(&later))).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(!fw.docs.lock().contains_key(&uri_of(&later)));
    let asked = fw.requested("textDocument/hover").len();
    assert!(h.mgr.hover(code, Pos::new(0, 0), Default::default()).await.is_ok());
    assert_eq!(fw.requested("textDocument/hover").len(), asked + 1);
    h.mgr.shutdown_all().await;
}

/// A server that knows a language's documents under another id (a PHP server on a
/// Blade view) is told that one; the others are told the language's own.
#[tokio::test(flavor = "multi_thread")]
async fn a_server_is_told_the_language_id_it_knows_the_documents_by() {
    let servers = [("known", incremental_caps()), ("own", incremental_caps())];
    let h = harness_languages(&[("view", "vw", &servers), ("base", "bs", &servers)], |cfg| {
        if cfg.name == "known" {
            cfg.language_id = Some("base".into());
        }
    });
    let told = |server: &str, path: &Path| -> Option<Value> {
        let uri = json!(uri_of(path));
        let opened = h.launcher.state(server).notified("textDocument/didOpen");
        opened.iter().find(|o| o["textDocument"]["uri"] == uri).map(|o| o["textDocument"]["languageId"].clone())
    };
    // Opened before the servers run, once they do, and as the other language.
    let (_, first) = h.open("a.vw", "one");
    h.wait_status("known", ServerStatus::Ready).await;
    h.wait_status("own", ServerStatus::Ready).await;
    let (_, second) = h.open("b.vw", "two");
    let base = h.root.join("c.bs");
    std::fs::write(&base, "three").unwrap();
    h.mgr.did_open(DocId::next(), &base, &LanguageId::new("base"), 1, "three");
    eventually(|| told("known", &base).is_some() && told("own", &base).is_some()).await;
    for view in [&first, &second] {
        assert_eq!(told("known", view), Some(json!("base")), "{}", view.display());
        assert_eq!(told("own", view), Some(json!("view")), "{}", view.display());
    }
    assert_eq!((told("known", &base), told("own", &base)), (Some(json!("base")), Some(json!("base"))));
    // One process each, for both languages.
    assert_eq!(h.launcher.state("known").requested("initialize").len(), 1);
    h.mgr.shutdown_all().await;
}

/// A server that reads a Blade view as PHP checks its markup as PHP's inline HTML, where a
/// commented-out `<script>` or an echo inside one is a JavaScript error (#9262): those
/// HTML/CSS/JavaScript reports are dropped, its PHP ones kept. A server that knows Blade keeps all.
#[tokio::test(flavor = "multi_thread")]
async fn a_server_reading_a_blade_view_as_php_reports_no_markup_problems() {
    let servers = [("as-php", incremental_caps()), ("knows-blade", incremental_caps())];
    let h = harness_languages(&[("blade", "bv", &servers)], |cfg| {
        if cfg.name == "as-php" {
            cfg.language_id = Some("php".into());
        }
    });
    let (_, path) = h.open("show.bv", "{{-- <script> --}}\n<?php $x = ; ?>\n");
    h.wait_status("as-php", ServerStatus::Ready).await;
    h.wait_status("knows-blade", ServerStatus::Ready).await;
    let diag = |line: u32, source: &str| {
        json!({
            "range": {"start":{"line":line,"character":0},"end":{"line":line,"character":1}},
            "severity": 1, "source": source, "message": "Expression expected."
        })
    };
    let all = json!([diag(0, "javascript"), diag(0, "css"), diag(0, "html"), diag(1, "intelephense")]);
    for server in ["as-php", "knows-blade"] {
        h.launcher
            .state(server)
            .peer()
            .notify("textDocument/publishDiagnostics", json!({ "uri": uri_of(&path), "diagnostics": all }))
            .unwrap();
    }
    let reported = |server: &str| {
        h.events.lock().iter().rev().find_map(|e| match e {
            IdeEvent::Diagnostics { path: p, source, items } if p == &path && source == server => Some(items.len()),
            _ => None,
        })
    };
    eventually(|| reported("as-php").is_some() && reported("knows-blade").is_some()).await;
    assert_eq!(reported("as-php"), Some(1));
    assert_eq!(reported("knows-blade"), Some(4));
    h.mgr.shutdown_all().await;
}

/// `code` is served by `main`, or by `alt` while `main` is missing; `tpl` by `own`, and by
/// `alt` wherever `alt` is the server of `code` (`joins`), for the files `files` names.
fn joining_harness(files: &[&str]) -> Harness {
    let caps = incremental_caps;
    let h = harness_languages(
        &[("tpl", "tp", &[("own", caps()), ("alt", caps())]), ("code", "cd", &[("main", caps()), ("alt", caps())])],
        |cfg| {
            if cfg.name == "alt" {
                cfg.fallback = true;
                cfg.joins = Some("code".into());
                cfg.files = files.iter().map(|f| f.to_string()).collect();
            }
        },
    );
    std::fs::write(h.root.join("mock.toml"), "").unwrap();
    h
}

#[tokio::test(flavor = "multi_thread")]
async fn a_joining_server_reads_the_files_only_while_it_serves_the_other_language() {
    let opened =
        |h: &Harness, server: &str, path: &Path| h.launcher.state(server).docs.lock().contains_key(&uri_of(path));

    // The other language has its preferred server: the template is not sent to the alternative,
    // which never starts.
    let h = joining_harness(&[]);
    let (_, template) = h.open("page.tp", "x");
    h.wait_status("own", ServerStatus::Ready).await;
    h.wait_status("main", ServerStatus::Ready).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(h.statuses("alt").is_empty());
    assert!(opened(&h, "own", &template) && !opened(&h, "main", &template));
    h.mgr.shutdown_all().await;

    // The preferred one is missing: the alternative serves the other language, so it reads
    // the template too, opened before any file of that language.
    let h = joining_harness(&[]);
    h.launcher.state("main").missing.store(true, Ordering::SeqCst);
    let (_, template) = h.open("page.tp", "x");
    h.wait_status("main", ServerStatus::Missing).await;
    h.wait_status("alt", ServerStatus::Ready).await;
    eventually(|| opened(&h, "alt", &template)).await;
    eventually(|| opened(&h, "own", &template)).await;
    let code = h.root.join("a.cd");
    std::fs::write(&code, "y").unwrap();
    h.mgr.did_open(DocId::next(), &code, &LanguageId::new("code"), 1, "y");
    let (_, later) = h.open("later.tp", "z");
    eventually(|| opened(&h, "alt", &code) && opened(&h, "alt", &later)).await;
    assert!(!opened(&h, "own", &code));
    // One process for both languages.
    assert_eq!(h.launcher.state("alt").requested("initialize").len(), 1);
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn two_languages_cannot_join_each_others_joined_server() {
    let h = harness_languages(
        &[
            ("tpl", "tp", &[("own", incremental_caps()), ("to-code", incremental_caps())]),
            ("code", "cd", &[("to-tpl", incremental_caps())]),
        ],
        |cfg| {
            cfg.joins = match cfg.name.as_str() {
                "to-code" => Some("code".into()),
                "to-tpl" => Some("tpl".into()),
                _ => None,
            };
        },
    );
    std::fs::write(h.root.join("mock.toml"), "").unwrap();
    h.open("page.tp", "x");
    h.wait_status("own", ServerStatus::Ready).await;
    assert!(h.statuses("to-code").is_empty() && h.statuses("to-tpl").is_empty());
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_joining_server_is_left_alone_outside_its_root_markers_and_files() {
    // No root marker of the server above the file: the other language's servers are not
    // started for a template, however they would fare.
    let h = joining_harness(&[]);
    std::fs::remove_file(h.root.join("mock.toml")).unwrap();
    h.launcher.state("main").missing.store(true, Ordering::SeqCst);
    h.open("page.tp", "x");
    h.wait_status("own", ServerStatus::Ready).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(h.statuses("main").is_empty() && h.statuses("alt").is_empty());
    h.mgr.shutdown_all().await;

    // Only the files its patterns name.
    let h = joining_harness(&["**/lang/**/*.tp"]);
    h.launcher.state("main").missing.store(true, Ordering::SeqCst);
    std::fs::create_dir_all(h.root.join("lang/en")).unwrap();
    let (_, named) = h.open("lang/en/messages.tp", "x");
    let (_, other) = h.open("language.tp", "y");
    h.wait_status("alt", ServerStatus::Ready).await;
    let alt = h.launcher.state("alt");
    eventually(|| alt.docs.lock().contains_key(&uri_of(&named))).await;
    h.wait_status("own", ServerStatus::Ready).await;
    eventually(|| h.launcher.state("own").docs.lock().contains_key(&uri_of(&other))).await;
    assert!(!alt.docs.lock().contains_key(&uri_of(&other)));
    h.mgr.shutdown_all().await;
}

// ------------------------------------------------------------------ Razor

const ROSLYN: &str = "roslyn-language-server";
const HTML: &str = "vscode-html-language-server";

/// Razor documents served by a mock Roslyn, whose HTML goes to a mock HTML server. The HTML
/// server answers a hover with the virtual document's text as it has it, and the position
/// it was asked about.
fn razor_harness() -> Harness {
    let h = harness_languages(
        &[("razor", "cshtml", &[(ROSLYN, incremental_caps())]), ("html", "html", &[(HTML, incremental_caps())])],
        |_| {},
    );
    *h.launcher.state(HTML).responder.lock() = Some(Arc::new(|s, method, params| {
        let uri = params["textDocument"]["uri"].as_str()?.to_owned();
        let range = json!({ "start": params["position"], "end": params["position"] });
        match method {
            "textDocument/hover" => Some(json!({ "contents": s.docs.lock().get(&uri).cloned(), "range": range })),
            "textDocument/definition" => Some(json!([{ "uri": uri, "range": range }])),
            _ => None,
        }
    }));
    h
}

/// Roslyn's `razor/updateHtml`; false when the client turns it down.
async fn update_html(roslyn: &MockState, uri: &str, checksum: &str, text: &str) -> bool {
    let params = json!({ "textDocument": { "uri": uri }, "checksum": checksum, "text": text });
    roslyn.peer().request::<_, Value>("razor/updateHtml", params, None).await.is_ok()
}

/// Sends the update until the client takes it, as Roslyn publishes HTML again after a turn-down.
async fn update_html_until_taken(roslyn: &MockState, uri: &str, checksum: &str, text: &str) {
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while !update_html(roslyn, uri, checksum, text).await {
        assert!(std::time::Instant::now() < deadline, "the update for {checksum} was never taken");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// A request Roslyn forwards to the client for the HTML with `checksum`.
async fn forward(roslyn: &MockState, method: &str, uri: &str, checksum: &str, line: u32, character: u32) -> Value {
    let request = json!({ "textDocument": { "uri": uri }, "position": { "line": line, "character": character } });
    let params = json!({ "textDocument": { "uri": uri }, "checksum": checksum, "request": request });
    roslyn.peer().request(method, params, None).await.unwrap()
}

fn server_id(h: &Harness, name: &str) -> ServerId {
    h.mgr.servers().into_iter().find(|s| s.name == name).unwrap().id
}

#[tokio::test(flavor = "multi_thread")]
async fn razor_html_requests_are_answered_on_the_html_they_were_made_for() {
    let h = razor_harness();
    let (doc, path) = h.open("Index.cshtml", "<p>@Model.Name</p>");
    h.wait_status(ROSLYN, ServerStatus::Ready).await;
    // Started with the Razor document, before anything is forwarded.
    h.wait_status(HTML, ServerStatus::Ready).await;
    let roslyn = h.launcher.state(ROSLYN);
    let html = h.launcher.state(HTML);
    let uri = uri_of(&path);
    let virtual_uri = format!("{uri}__virtual.html?razor");
    let virtual_opens = || {
        html.notified("textDocument/didOpen").iter().filter(|p| p["textDocument"]["uri"] == json!(virtual_uri)).count()
    };
    let hover = |checksum: &'static str| {
        let (roslyn, uri) = (roslyn.clone(), uri.clone());
        async move { forward(&roslyn, "textDocument/hover", &uri, checksum, 0, 1).await }
    };

    // Requests run concurrently: one can arrive before the update it was made with, and waits.
    let early = tokio::spawn(hover("a"));
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(!early.is_finished());
    update_html(&roslyn, &uri, "a", "<p>a</p>").await;
    assert_eq!(early.await.unwrap()["contents"], "<p>a</p>");
    assert_eq!(html.notified("textDocument/didOpen")[0]["textDocument"]["uri"], json!(virtual_uri));

    // Requests for two versions at once: each is answered on its own HTML, or not at all.
    update_html(&roslyn, &uri, "b", "<p>b</p>").await;
    let (b, c) = tokio::join!(hover("b"), async {
        update_html(&roslyn, &uri, "c", "<p>c</p>").await;
        hover("c").await
    });
    assert!(b.is_null() || b["contents"] == "<p>b</p>", "{b}");
    assert_eq!(c["contents"], "<p>c</p>");
    // HTML that has changed since gets the empty answer right away; Roslyn asks again.
    let started = std::time::Instant::now();
    assert_eq!(hover("a").await, Value::Null);
    assert!(started.elapsed() < Duration::from_secs(2));
    // The same HTML again (an undo) is current again.
    update_html(&roslyn, &uri, "a", "<p>a</p>").await;
    assert_eq!(hover("a").await["contents"], "<p>a</p>");
    let versions: Vec<Value> =
        html.notified("textDocument/didChange").iter().map(|p| p["textDocument"]["version"].clone()).collect();
    assert!(versions.windows(2).all(|w| w[0].as_i64() < w[1].as_i64()), "{versions:?}");

    // Positions are UTF-16 on both sides, astral characters included; answers name the Razor document.
    update_html(&roslyn, &uri, "d", "<p>😀<b>x</b></p>").await;
    let answer = forward(&roslyn, "textDocument/definition", &uri, "d", 0, 5).await;
    assert_eq!(
        answer,
        json!([{ "uri": uri, "range": { "start": { "line": 0, "character": 5 }, "end": { "line": 0, "character": 5 } } }])
    );
    assert_eq!(html.requested("textDocument/definition")[0]["position"], json!({ "line": 0, "character": 5 }));

    // A real file named as the Razor tooling names the HTML is open on the same HTML server,
    // under its own URI.
    let real = h.root.join("Index.cshtml__virtual.html");
    std::fs::write(&real, "<i>real</i>").unwrap();
    h.mgr.did_open(DocId::next(), &real, &LanguageId::new("html"), 1, "<i>real</i>");
    eventually(|| html.docs.lock().get(&uri_of(&real)).is_some_and(|t| t == "<i>real</i>")).await;
    assert_eq!(html.docs.lock().get(&virtual_uri).map(String::as_str), Some("<p>😀<b>x</b></p>"));
    assert_ne!(uri_of(&real), virtual_uri);

    // The HTML server reports problems in the virtual document, which aren't the user's; the
    // real file keeps its own.
    let diagnostic = json!({ "range": { "start": { "line": 0, "character": 0 }, "end": { "line": 0, "character": 1 } }, "message": "m" });
    let publish = |uri: &str| {
        let params = json!({ "uri": uri, "diagnostics": [diagnostic.clone()] });
        html.peer().notify("textDocument/publishDiagnostics", params).unwrap();
    };
    publish(&virtual_uri);
    publish(&uri_of(&real));
    let reported = || -> Vec<PathBuf> {
        h.events
            .lock()
            .iter()
            .filter_map(|e| match e {
                IdeEvent::Diagnostics { path, items, .. } if !items.is_empty() => Some(path.to_path_buf()),
                _ => None,
            })
            .collect()
    };
    eventually(|| !reported().is_empty()).await;
    assert_eq!(reported(), vec![real]);

    // A restarted HTML server gets the virtual document again.
    h.mgr.restart(server_id(&h, HTML)).await.unwrap();
    assert_eq!(hover("d").await["contents"], "<p>😀<b>x</b></p>");
    assert_eq!(virtual_opens(), 2);

    // A restarted Roslyn: HTML from the instance before isn't used, even with the same checksum.
    h.mgr.restart(server_id(&h, ROSLYN)).await.unwrap();
    eventually(|| roslyn.notified("textDocument/didOpen").len() == 2).await;
    let pending = tokio::spawn(hover("d"));
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(!pending.is_finished());
    update_html(&roslyn, &uri, "d", "<p>new</p>").await;
    assert_eq!(pending.await.unwrap()["contents"], "<p>new</p>");

    // Closed: the virtual document goes, and an update arriving late doesn't bring it back.
    h.mgr.did_close(doc);
    eventually(|| {
        html.notified("textDocument/didClose").iter().any(|p| p["textDocument"]["uri"] == json!(virtual_uri))
    })
    .await;
    eventually(|| roslyn.requested("razor/documentClosed").iter().any(|p| p["uri"] == json!(uri))).await;
    // Turned down until Roslyn has acknowledged the close, ignored after.
    update_html(&roslyn, &uri, "e", "<p>late</p>").await;
    assert_eq!(hover("e").await, Value::Null);
    // Reopened: a fresh start.
    let opens = virtual_opens();
    h.mgr.did_open(DocId::next(), &path, &h.lang, 1, "<p>@Model.Name</p>");
    eventually(|| roslyn.notified("textDocument/didOpen").len() == 3).await;
    update_html_until_taken(&roslyn, &uri, "f", "<p>f</p>").await;
    assert_eq!(hover("f").await["contents"], "<p>f</p>");
    assert_eq!(virtual_opens(), opens + 1);
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn razor_updates_for_an_open_closed_since_are_turned_down_until_roslyn_acknowledges_the_close() {
    let h = razor_harness();
    // Roslyn takes a while to acknowledge a close.
    *h.launcher.state(ROSLYN).responder.lock() = Some(Arc::new(|_, method, _| {
        (method == "razor/documentClosed").then(|| {
            std::thread::sleep(Duration::from_millis(400));
            Value::Null
        })
    }));
    let (doc, path) = h.open("Index.cshtml", "<p>@Model.Name</p>");
    h.wait_status(ROSLYN, ServerStatus::Ready).await;
    let roslyn = h.launcher.state(ROSLYN);
    let uri = uri_of(&path);
    assert!(update_html(&roslyn, &uri, "a", "<p>a</p>").await);
    h.mgr.did_close(doc);
    h.mgr.did_open(DocId::next(), &path, &h.lang, 2, "<p>@Model.Name</p>");
    // Made before Roslyn saw the close: for the open before, which is gone.
    assert!(!update_html(&roslyn, &uri, "b", "<p>b</p>").await);
    eventually(|| !roslyn.requested("razor/documentClosed").is_empty()).await;
    update_html_until_taken(&roslyn, &uri, "c", "<p>c</p>").await;
    assert_eq!(forward(&roslyn, "textDocument/hover", &uri, "c", 0, 1).await["contents"], "<p>c</p>");
    h.mgr.shutdown_all().await;
}

/// Project-wide references searches that open `Other.cshtml` for Roslyn and hold it while Roslyn
/// answers: the answers with it open wait in turn at `gates` (none past them).
fn razor_search_harness(gates: Vec<Arc<Gate>>) -> (Harness, PathBuf) {
    let h = razor_harness();
    let other = h.root.join("Other.cshtml");
    std::fs::write(&other, "<p>@target</p>").unwrap();
    // Its mentions are never in Roslyn's answers, so every search opens it to look.
    let base = open_files_only(vec![uri_of(&other)]);
    let answered = std::sync::atomic::AtomicUsize::new(0);
    *h.launcher.state(ROSLYN).responder.lock() = Some(Arc::new(move |s, method, params| {
        if method == "textDocument/references" && s.docs.lock().keys().any(|u| u.ends_with("Other.cshtml")) {
            let turn = answered.fetch_add(1, Ordering::SeqCst);
            if let Some(gate) = gates.get(turn) {
                gate.hold();
            }
        }
        base(s, method, params)
    }));
    grep_candidates(&h);
    (h, other)
}

#[tokio::test(flavor = "multi_thread")]
async fn razor_documents_opened_for_a_search_are_released_by_whoever_holds_them_last() {
    // The answers with `Other.cshtml` open: the first search's second one; the second search's
    // first and second ones; the third search's second one.
    let gates: Vec<Arc<Gate>> = (0..4).map(|_| Arc::new(Gate::default())).collect();
    gates[1].open();
    let (h, other) = razor_search_harness(gates.clone());
    let (doc, _) = h.open("Index.cshtml", "<p>@target</p>");
    h.wait_status(ROSLYN, ServerStatus::Ready).await;
    let roslyn = h.launcher.state(ROSLYN);
    let other_uri = uri_of(&other);
    let closed = || roslyn.requested("razor/documentClosed").iter().filter(|p| p["uri"] == json!(other_uri)).count();
    let held = || roslyn.docs.lock().contains_key(&other_uri);
    let search = || {
        let mgr = h.mgr.clone();
        tokio::spawn(async move {
            // Project-wide: files beyond Roslyn's own answer are opened for it.
            mgr.references_streaming(doc, Pos::new(0, 5), true, true, true, Default::default(), None).await
        })
    };

    // Two searches hold it; the one that opened it lets go first.
    let first = search();
    eventually(|| gates[0].entered()).await;
    assert!(held());
    let second = search();
    eventually(|| gates[2].entered()).await;
    gates[0].open();
    first.await.unwrap().unwrap();
    assert!(held(), "the second search still holds it");
    assert_eq!(closed(), 0);
    gates[2].open();
    second.await.unwrap().unwrap();
    eventually(|| !held()).await;
    eventually(|| closed() == 1).await;

    // An editor takes it over while a search holds it, and closes it after the search ends.
    let third = search();
    eventually(|| gates[3].entered()).await;
    let editor = DocId::next();
    h.mgr.did_open(editor, &other, &h.lang, 1, "<p>@target</p>");
    gates[3].open();
    third.await.unwrap().unwrap();
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(held());
    assert_eq!(closed(), 1, "the editor still has it");
    h.mgr.did_close(editor);
    eventually(|| closed() == 2).await;
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn razor_snapshot_formatting_follows_the_selectors_for_the_snapshot_sent() {
    let mut caps = incremental_caps();
    caps.as_object_mut().unwrap().remove("documentFormattingProvider");
    let h = harness_languages(&[("razor", "cshtml", &[(ROSLYN, caps)])], |_| {});
    let (doc, path) = h.open("Index.cshtml", "<p>@x</p>");
    h.wait_status(ROSLYN, ServerStatus::Ready).await;
    let s = h.launcher.state(ROSLYN);
    let registrations = json!({ "registrations": [{ "id": "1", "method": "textDocument/formatting",
        "registerOptions": { "documentSelector": [{ "pattern": "**/Index.cshtml" }] } }] });
    s.peer().request::<_, Value>("client/registerCapability", registrations, None).await.unwrap();
    let options = || FormatOptions {
        tab_size: 4,
        insert_spaces: true,
        on_save: false,
        tool: None,
        lsp_only: false,
        indent_chosen: false,
    };
    s.respond("textDocument/formatting", json!([]));
    // The document itself is selected; a snapshot of it (`.openidea-format-…-Index.cshtml`) isn't.
    h.mgr.format(doc, None, options()).await.unwrap();
    let razor = LanguageId::new("razor");
    assert!(!h.mgr.can_format_text(&path, &razor).await);
    assert!(h.mgr.format_text(&path, &razor, "<p>@x</p>", options()).await.is_err());
    assert_eq!(s.requested("textDocument/formatting").len(), 1);
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn razor_registrations_apply_to_razor_documents_and_not_to_csharp_ones_on_the_same_server() {
    let mut caps = incremental_caps();
    caps["completionProvider"] = json!({ "triggerCharacters": ["."] });
    caps["codeActionProvider"] = json!(true);
    caps.as_object_mut().unwrap().remove("documentFormattingProvider");
    let h = harness_languages(
        &[("razor", "cshtml", &[(ROSLYN, caps.clone())]), ("csharp", "cs", &[(ROSLYN, caps)])],
        |_| {},
    );
    let (razor, razor_path) = h.open("Index.cshtml", "<p>@x</p>");
    let cs_path = h.root.join("Home.cs");
    std::fs::write(&cs_path, "class Home {}").unwrap();
    let csharp = DocId::next();
    let csharp_language = LanguageId::new("csharp");
    h.mgr.did_open(csharp, &cs_path, &csharp_language, 1, "class Home {}");
    h.wait_status(ROSLYN, ServerStatus::Ready).await;
    assert_eq!(h.mgr.servers().len(), 1, "one Roslyn for both");
    let s = h.launcher.state(ROSLYN);
    let selector = json!([{ "language": "aspnetcorerazor", "pattern": "**/*.{razor,cshtml}" }]);
    let registrations = json!({ "registrations": [
        { "id": "1", "method": "textDocument/completion",
          "registerOptions": { "documentSelector": selector, "resolveProvider": true, "triggerCharacters": ["@"] } },
        { "id": "2", "method": "textDocument/codeAction",
          "registerOptions": { "documentSelector": selector, "resolveProvider": true } },
        { "id": "3", "method": "textDocument/formatting", "registerOptions": { "documentSelector": selector } },
        // Selects no document, rather than every one.
        { "id": "4", "method": "textDocument/rangeFormatting", "registerOptions": { "documentSelector": [] } },
    ]});
    s.peer().request::<_, Value>("client/registerCapability", registrations, None).await.unwrap();

    s.respond("textDocument/completion", json!([{ "label": "Model" }]));
    s.respond("completionItem/resolve", json!({ "label": "Model", "detail": "resolved" }));
    s.respond("textDocument/codeAction", json!([{ "title": "Fix", "kind": "quickfix", "data": 7 }]));
    s.respond("codeAction/resolve", json!({ "title": "Fix", "kind": "quickfix", "edit": { "changes": {} } }));
    for (doc, resolves) in [(razor, true), (csharp, false)] {
        let completions = s.requested("completionItem/resolve").len();
        let list = h.mgr.completion(doc, Pos::new(0, 1), None, Default::default()).await.unwrap();
        let resolved = h.mgr.resolve_completion(doc, list.items[0].clone()).await.unwrap();
        assert_eq!(resolved.detail.as_deref(), resolves.then_some("resolved"));
        assert_eq!(s.requested("completionItem/resolve").len(), completions + usize::from(resolves));

        let actions = s.requested("codeAction/resolve").len();
        let action = h.mgr.code_actions(doc, rng(0, 0, 0, 0), vec![]).await.unwrap().remove(0);
        h.mgr.resolve_code_action(doc, action).await.unwrap();
        assert_eq!(s.requested("codeAction/resolve").len(), actions + usize::from(resolves));
    }

    let options = || FormatOptions {
        tab_size: 4,
        insert_spaces: true,
        on_save: false,
        tool: None,
        lsp_only: false,
        indent_chosen: false,
    };
    let razor_language = LanguageId::new("razor");
    assert!(h.mgr.can_format_text(&razor_path, &razor_language).await);
    assert!(!h.mgr.can_format_text(&cs_path, &csharp_language).await);
    s.respond("textDocument/formatting", json!([]));
    h.mgr.format_text(&razor_path, &razor_language, "<p>@x</p>", options()).await.unwrap();
    let snapshot = s.requested("textDocument/formatting")[0]["textDocument"]["uri"].clone();
    // The snapshot is a Razor document while it's open: Roslyn is told when it closes.
    eventually(|| s.requested("razor/documentClosed").iter().any(|p| p["uri"] == snapshot)).await;
    for doc in [razor, csharp] {
        assert!(h.mgr.format(doc, Some(rng(0, 0, 0, 1)), options()).await.is_err());
    }
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn spring_bean_markers_come_from_the_server_that_declares_them() {
    let mut caps = incremental_caps();
    caps["positionEncoding"] = json!("utf-8");
    caps["experimental"] = json!({ "java-analyzer/springBeanMarkers": true });
    let h = harness(&[("beans", caps), ("plain", incremental_caps())]);
    // "é😀" is 3 UTF-16 units and 6 bytes before `clock`.
    let (doc, path) = h.open("a.mk", "é😀clock;\nclass App {}\n");
    for name in ["beans", "plain"] {
        h.wait_status(name, ServerStatus::Ready).await;
    }
    let (beans, plain) = (h.launcher.state("beans"), h.launcher.state("plain"));
    eventually(|| !beans.notified("textDocument/didOpen").is_empty()).await;
    let init = &beans.requested("initialize")[0];
    assert_eq!(init["capabilities"]["experimental"]["java-analyzer/springBeanMarkersChanged"], true);
    let at = |l: u32, c0: u32, c1: u32| json!({"start":{"line":l,"character":c0},"end":{"line":l,"character":c1}});
    beans.respond(
        "java-analyzer/springBeanMarkers",
        json!({ "markers": [
            { "range": at(0, 6, 11), "name": "clock", "direction": "toBean", "targets": [
                { "location": { "uri": uri_of(&path), "range": at(1, 6, 9) }, "label": "App", "resolution": "resolved" },
                { "location": { "uri": uri_of(&path), "range": at(0, 0, 2) }, "label": "é", "resolution": "candidate" },
            ] },
            { "range": at(1, 6, 9), "name": "App", "direction": "toInjectionPoint", "targets": [] },
        ] }),
    );
    let markers = h.mgr.spring_bean_markers(doc, Default::default()).await.unwrap().unwrap();
    assert_eq!(
        beans.requested("java-analyzer/springBeanMarkers")[0],
        json!({ "textDocument": { "uri": uri_of(&path) } })
    );
    assert!(plain.requested("java-analyzer/springBeanMarkers").is_empty());
    // The marker without targets is dropped; positions are UTF-16 in every file.
    assert_eq!(markers.len(), 1);
    assert_eq!(markers[0].range, rng(0, 3, 0, 8));
    assert_eq!(markers[0].direction, SpringBeanDirection::ToBean);
    assert_eq!(markers[0].targets[0].location.range, rng(1, 6, 1, 9));
    assert_eq!(markers[0].targets[1].location.range, rng(0, 0, 0, 1));
    assert_eq!(markers[0].targets[1].resolution, SpringBeanResolution::Candidate);

    let refreshes = || {
        h.events
            .lock()
            .iter()
            .filter(|e| matches!(e, IdeEvent::LspRefresh { kind: LspRefreshKind::SpringBeanMarkers, .. }))
            .count()
    };
    beans.peer().notify("java-analyzer/springBeanMarkersChanged", json!({})).unwrap();
    eventually(|| refreshes() == 1).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn spring_bean_markers_ask_no_server_without_the_capability() {
    let h = harness(&[("plain", incremental_caps())]);
    let (doc, _) = h.open("a.mk", "class App {}\n");
    // Not ready yet: no wait for it to start.
    assert_eq!(h.mgr.spring_bean_markers(doc, Default::default()).await.unwrap(), None);
    h.wait_status("plain", ServerStatus::Ready).await;
    let plain = h.launcher.state("plain");
    eventually(|| !plain.notified("textDocument/didOpen").is_empty()).await;
    assert_eq!(h.mgr.spring_bean_markers(doc, Default::default()).await.unwrap(), None);
    assert!(plain.requested("java-analyzer/springBeanMarkers").is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn spring_bean_markers_follow_the_servers_features() {
    let mut caps = incremental_caps();
    caps["experimental"] = json!({ "java-analyzer/springBeanMarkers": true });
    // Used for diagnostics only: no navigation from it, bean markers included.
    let h = harness_configured("mock", "mk", &[("beans", caps)], |cfg| cfg.features = vec!["diagnostics".into()]);
    let (doc, _) = h.open("a.mk", "class App {}\n");
    h.wait_status("beans", ServerStatus::Ready).await;
    let beans = h.launcher.state("beans");
    eventually(|| !beans.notified("textDocument/didOpen").is_empty()).await;
    assert_eq!(h.mgr.spring_bean_markers(doc, Default::default()).await.unwrap(), None);
    assert!(beans.requested("java-analyzer/springBeanMarkers").is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn extract_interface_uses_java_analyzer_when_advertised() {
    let mut ja_caps = incremental_caps();
    ja_caps["positionEncoding"] = json!("utf-8");
    ja_caps["experimental"] = json!({
        "java-analyzer/extractInterfaceInfo": true,
        "java-analyzer/extractInterface": true,
    });
    let h = harness_configured("java", "java", &[("java-analyzer", ja_caps), ("jdtls", incremental_caps())], |_| {});
    // "/* 😀 */ " is 9 UTF-16 units (😀 = 2) and 11 UTF-8 bytes (😀 = 4).
    let (doc, path) =
        h.open("MainImpl.java", "package app;\n/* 😀 */ public class MainImpl {\n    public void hello() {}\n}\n");
    for name in ["java-analyzer", "jdtls"] {
        h.wait_status(name, ServerStatus::Ready).await;
    }
    let (ja, jdtls) = (h.launcher.state("java-analyzer"), h.launcher.state("jdtls"));
    eventually(|| !ja.notified("textDocument/didOpen").is_empty()).await;

    // Caret on `MainImpl`: UTF-16 col 22 -> UTF-8 byte col 24.
    let caret = Pos::new(1, 22);
    ja.respond(
        "java-analyzer/extractInterfaceInfo",
        json!({
            "interfaceName": "Main",
            "members": [{
                "name": "hello",
                "typeName": "void",
                "parameters": [],
                "handleIdentifier": "hello()",
            }],
            "packages": ["app"],
        }),
    );
    let info = h.mgr.extract_interface_info(doc, caret, Default::default()).await.unwrap();
    assert_eq!(info.class_name, "MainImpl");
    assert_eq!(info.members.len(), 1);
    assert_eq!(info.members[0].handle_identifier, "hello()");
    assert_eq!(
        ja.requested("java-analyzer/extractInterfaceInfo")[0],
        json!({ "textDocument": { "uri": uri_of(&path) }, "position": { "line": 1, "character": 24 } })
    );
    assert!(jdtls.requested("java/checkExtractInterfaceStatus").is_empty());

    // Null info (e.g. caret outside a class name) reports InvalidInput rather than a protocol error.
    ja.respond("java-analyzer/extractInterfaceInfo", Value::Null);
    let err = h.mgr.extract_interface_info(doc, Pos::new(0, 0), Default::default()).await.unwrap_err();
    assert_eq!(err.kind, ide_core::error::ErrorKind::InvalidInput);

    // Edit request sends handles + recovered package and converts CreateFile + TextDocumentEdit.
    let iface_path = path.with_file_name("Main.java");
    let iface_uri = uri_of(&iface_path);
    ja.respond(
        "java-analyzer/extractInterface",
        json!({
            "edit": {
                "documentChanges": [
                    { "kind": "create", "uri": iface_uri },
                    {
                        "textDocument": { "uri": iface_uri, "version": null },
                        "edits": [{
                            "range": { "start": { "line": 0, "character": 0 }, "end": { "line": 0, "character": 0 } },
                            "newText": "package app;\n\npublic interface Main {\n    void hello();\n}\n",
                        }],
                    },
                    {
                        "textDocument": { "uri": uri_of(&path), "version": null },
                        "edits": [{
                            "range": { "start": { "line": 1, "character": 32 }, "end": { "line": 1, "character": 32 } },
                            "newText": " implements Main",
                        }],
                    },
                ],
            },
            "problems": [],
        }),
    );
    let pkg: Value = serde_json::from_str(&info.packages[0]).unwrap();
    let res = h
        .mgr
        .extract_interface(doc, caret, vec!["hello()".into()], "Main".into(), pkg, None, Default::default())
        .await
        .unwrap();
    assert!(res.problems.is_empty());
    assert!(res.confirmation.is_none());
    let edit = res.edit.expect("expected workspace edit");
    assert!(matches!(&edit.files[0], FileEdit::Create { path: p, .. } if p.as_ref() == iface_path.as_path()));
    // UTF-8 byte col 32 on line 1 (`/* 😀 */ public class MainImpl|`) converts back to UTF-16 col 30.
    assert!(matches!(
        &edit.files[2],
        FileEdit::Edit { edits, .. } if edits[0].range == rng(1, 30, 1, 30) && edits[0].new_text == " implements Main"
    ));
    assert_eq!(
        ja.requested("java-analyzer/extractInterface")[0],
        json!({
            "textDocument": { "uri": uri_of(&path) },
            "position": { "line": 1, "character": 24 },
            "name": "Main",
            "package": "app",
            "members": ["hello()"],
        })
    );
    assert!(jdtls.requested("java/getRefactorEdit").is_empty());

    // Pre-cancelled token returns Cancelled without falling back to jdtls.
    let cancel = CancellationToken::new();
    cancel.cancel();
    let err = h.mgr.extract_interface_info(doc, caret, cancel).await.unwrap_err();
    assert_eq!(err.kind, ide_core::error::ErrorKind::Cancelled);
    assert!(jdtls.requested("java/checkExtractInterfaceStatus").is_empty());

    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn extract_interface_falls_back_to_jdtls_without_capability() {
    // Older java-analyzer without the experimental capability: route to jdtls instead.
    let h = harness_configured(
        "java",
        "java",
        &[("java-analyzer", incremental_caps()), ("jdtls", incremental_caps())],
        |_| {},
    );
    let (doc, path) = h.open("Shape.java", "package a;\npublic class Shape { public double area() { return 0; } }\n");
    for name in ["java-analyzer", "jdtls"] {
        h.wait_status(name, ServerStatus::Ready).await;
    }
    let (ja, jdtls) = (h.launcher.state("java-analyzer"), h.launcher.state("jdtls"));
    eventually(|| !jdtls.notified("textDocument/didOpen").is_empty()).await;

    jdtls.respond(
        "java/checkExtractInterfaceStatus",
        json!({
            "subTypeName": "Shape",
            "members": [{ "name": "area", "typeName": "double", "parameters": [], "handleIdentifier": "h1" }],
            "destinationResponse": { "destinations": [{ "displayName": "a", "isParentOfSelectedFile": true }] },
        }),
    );
    let info = h.mgr.extract_interface_info(doc, Pos::new(1, 13), Default::default()).await.unwrap();
    assert_eq!(info.class_name, "Shape");
    assert_eq!(jdtls.requested("java/checkExtractInterfaceStatus").len(), 1);
    assert!(ja.requested("java-analyzer/extractInterfaceInfo").is_empty());

    jdtls.respond(
        "java/getRefactorEdit",
        json!({
            "edit": { "changes": { uri_of(&path): [] } },
        }),
    );
    let pkg: Value = serde_json::from_str(&info.packages[0]).unwrap();
    let res = h
        .mgr
        .extract_interface(doc, Pos::new(1, 13), vec!["h1".into()], "HasArea".into(), pkg, None, Default::default())
        .await
        .unwrap();
    assert!(res.edit.is_some());
    assert_eq!(jdtls.requested("java/getRefactorEdit").len(), 1);
    assert!(ja.requested("java-analyzer/extractInterface").is_empty());
    h.mgr.shutdown_all().await;

    // Without jdtls and without the capability, reports Unavailable.
    let h = harness_configured("java", "java", &[("java-analyzer", incremental_caps())], |_| {});
    let (doc, _) = h.open("Shape.java", "package a;\npublic class Shape {}\n");
    h.wait_status("java-analyzer", ServerStatus::Ready).await;
    let err = h.mgr.extract_interface_info(doc, Pos::new(1, 13), Default::default()).await.unwrap_err();
    assert_eq!(err.kind, ide_core::error::ErrorKind::Unavailable);
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn cancelling_imported_java_libraries_stops_a_slow_classpath_request() {
    let h = harness_configured("java", "java", &[("jdtls", incremental_caps())], |_| {});
    h.open("Main.java", "class Main {}");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    let server = h.launcher.state("jdtls");
    let gate = Arc::new(Gate::default());
    let held = gate.clone();
    *server.responder.lock() = Some(Arc::new(move |_, method, params| {
        (method == "workspace/executeCommand" && params["command"] == "java.project.getClasspaths").then(|| {
            held.hold();
            Value::Null
        })
    }));
    let revision = h.mgr.java_classpath_revision();
    server.peer().notify("language/status", json!({"type":"ServiceReady"})).unwrap();
    eventually(|| h.mgr.java_classpath_revision() > revision).await;
    let cancel = CancellationToken::new();
    let scan = h.mgr.imported_java_libraries(vec![h.root.clone()], &cancel);
    let stop = async {
        eventually(|| gate.entered()).await;
        cancel.cancel();
    };
    let result = tokio::time::timeout(Duration::from_secs(5), async { tokio::join!(scan, stop) }).await;
    gate.open();
    assert!(result.unwrap().0.is_empty());
    eventually(|| !server.notified("$/cancelRequest").is_empty()).await;
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn imported_java_libraries_follow_running_servers_only() {
    for (name, method) in [("java-analyzer", "java-analyzer/projectClasspath"), ("jdtls", "workspace/executeCommand")] {
        let h = harness_configured("java", "java", &[(name, incremental_caps())], |_| {});
        let cancel = CancellationToken::new();
        let modules = vec![h.root.clone()];
        assert!(h.mgr.imported_java_libraries(modules.clone(), &cancel).await.is_empty());
        assert!(h.mgr.servers().is_empty());
        h.open("Main.java", "class Main {}");
        h.wait_status(name, ServerStatus::Ready).await;
        let server = h.launcher.state(name);
        let revision = h.mgr.java_classpath_revision();
        if name == "jdtls" {
            server.respond(method, json!({"classpaths": ["/main.jar"], "modulepaths": ["/test.jar"]}));
            server.peer().notify("language/status", json!({"type":"ServiceReady"})).unwrap();
        } else {
            server.respond(method, json!({"classPaths": ["/main.jar"], "modulePaths": ["/test.jar"]}));
            server.peer().notify("$/progress", json!({"token":"java-analyzer/load", "value":{"kind":"end"}})).unwrap();
        }
        eventually(|| h.mgr.java_classpath_revision() > revision).await;
        let paths = h.mgr.imported_java_libraries(modules, &cancel).await;
        assert_eq!(paths[&h.root], [PathBuf::from("/main.jar"), PathBuf::from("/test.jar")]);
        let requests = server.requested(method);
        if name == "jdtls" {
            let req = requests.iter().find(|r| r["command"] == "java.project.getClasspaths").unwrap();
            assert_eq!(req["arguments"][1], r#"{"scope":"test"}"#);
        } else {
            assert_eq!(requests[0]["scope"], "test");
        }
        h.mgr.shutdown_all().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn library_source_origin_asks_running_java_analyzer_only() {
    const METHOD: &str = "java-analyzer/sourceOrigin";
    let h = harness_configured(
        "java",
        "java",
        &[("jdtls", incremental_caps()), ("java-analyzer", json!({"experimental":{METHOD:true}}))],
        |_| {},
    );
    let cached = h.root.join("cache dir/sources/src/0123456789abcdef/org/demo/Foo.java");
    // Revealing a cached file neither starts a server nor adds a route.
    assert_eq!(h.mgr.java_source_origin(&cached).await.unwrap(), None);
    assert!(h.mgr.servers().is_empty());

    h.open("Main.java", "class Main {}\n");
    for name in ["jdtls", "java-analyzer"] {
        h.wait_status(name, ServerStatus::Ready).await;
    }
    let server = h.launcher.state("java-analyzer");
    let m2 = h.root.join("m2");
    let (sources, jar) = (m2.join("foo-1.0-sources.jar"), m2.join("foo-1.0.jar"));
    server.respond(
        METHOD,
        json!({"archive":uri_of(&sources), "entry":"org/demo/Foo.java", "binaryArchive":uri_of(&jar), "decompiled":false}),
    );
    assert_eq!(
        h.mgr.java_source_origin(&cached).await.unwrap(),
        Some(LibrarySourceOrigin {
            archive: sources.to_string_lossy().into_owned(),
            entry: "org/demo/Foo.java".into(),
            binary_archive: Some(jar.to_string_lossy().into_owned()),
            decompiled: false,
        })
    );
    assert_eq!(server.requested(METHOD), [json!({"uri":uri_of(&cached)})]);
    assert!(h.launcher.state("jdtls").requested(METHOD).is_empty());

    // A generated stub has no sources jar; files outside the cache have no origin.
    server.respond(METHOD, json!({"archive":uri_of(&jar), "entry":"org/demo/Foo.class", "decompiled":true}));
    let stub = h.mgr.java_source_origin(&cached).await.unwrap().unwrap();
    assert_eq!((stub.entry.as_str(), stub.binary_archive, stub.decompiled), ("org/demo/Foo.class", None, true));
    server.respond(METHOD, Value::Null);
    assert_eq!(h.mgr.java_source_origin(&h.root.join("Main.java")).await.unwrap(), None);
}

#[tokio::test(flavor = "multi_thread")]
async fn java_attach_sources_replaces_stub_and_replays_after_restart() {
    const ORIGIN: &str = "java-analyzer/sourceOrigin";
    const ATTACH: &str = "java-analyzer/attachSources";
    let h = harness_configured(
        "java",
        "java",
        &[("java-analyzer", json!({"experimental": {ORIGIN: true, ATTACH: true}}))],
        |_| {},
    );
    h.open("Main.java", "class Main {}\n");
    h.wait_status("java-analyzer", ServerStatus::Ready).await;

    let cache_dir = h.root.join("cache/sources/stubs/0123456789abcdef/org/demo");
    std::fs::create_dir_all(&cache_dir).unwrap();
    let cached = cache_dir.join("Foo.java");
    std::fs::write(&cached, "package org.demo;\npublic class Foo {\n    public void greet() {}\n}\n").unwrap();
    let m2 = h.root.join("m2");
    std::fs::create_dir_all(&m2).unwrap();
    let jar = m2.join("foo-1.0.jar");
    let sources = m2.join("foo-1.0-sources.jar");
    std::fs::write(&jar, b"").unwrap();
    std::fs::write(&sources, b"").unwrap();

    let server = h.launcher.state("java-analyzer");
    let attached = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let (jar_c, sources_c, cached_c, attached_c) = (jar.clone(), sources.clone(), cached.clone(), attached.clone());
    *server.responder.lock() = Some(Arc::new(move |_s, method, _params| match method {
        ORIGIN => {
            if attached_c.load(std::sync::atomic::Ordering::Acquire) {
                Some(json!({
                    "archive": uri_of(&sources_c),
                    "entry": "org/demo/Foo.java",
                    "binaryArchive": uri_of(&jar_c),
                    "decompiled": false,
                }))
            } else {
                Some(json!({
                    "archive": uri_of(&jar_c),
                    "entry": "org/demo/Foo.class",
                    "decompiled": true,
                }))
            }
        }
        ATTACH => {
            attached_c.store(true, std::sync::atomic::Ordering::Release);
            std::fs::write(
                &cached_c,
                "package org.demo;\n/** Real docs */\npublic class Foo {\n    // comment\n    public void greet() {\n        System.out.println();\n    }\n}\n",
            )
            .unwrap();
            Some(json!({ "attached": true, "sources": uri_of(&sources_c) }))
        }
        _ => None,
    }));

    let (loc, attached_jar, attached_src) = h
        .mgr
        .java_attach_library_sources(&cached, Some(sources.clone()), Pos::new(2, 18), &Default::default())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(PathBuf::from(loc.path.as_os_str()), cached);
    assert_eq!(loc.range.start.line, 4);
    assert_eq!(attached_jar, jar);
    assert_eq!(attached_src, sources);
    assert_eq!(server.requested(ATTACH).len(), 1);
    assert_eq!(h.mgr.java_source_attachments().get(&jar), Some(&sources));

    // Restarting java-analyzer replays remembered attachments before announcing Ready.
    let replayed = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let replayed_c = replayed.clone();
    h.mgr.set_java_sources_replayed_hook(Box::new(move || {
        replayed_c.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    }));
    attached.store(false, std::sync::atomic::Ordering::Release);
    let sid = h.mgr.servers()[0].id;
    h.mgr.restart(sid).await.unwrap();
    h.wait_status("java-analyzer", ServerStatus::Ready).await;
    assert_eq!(server.requested(ATTACH).len(), 2);
    assert_eq!(server.requested(ATTACH)[1], json!({ "archive": uri_of(&jar), "sources": uri_of(&sources) }));
    assert_eq!(replayed.load(std::sync::atomic::Ordering::SeqCst), 1);
    let after = h.mgr.java_source_origin(&cached).await.unwrap().unwrap();
    assert!(!after.decompiled);
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn change_signature_uses_java_analyzer_when_advertised() {
    let mut ja_caps = incremental_caps();
    ja_caps["positionEncoding"] = json!("utf-8");
    ja_caps["experimental"] = json!({
        "java-analyzer/changeSignatureInfo": true,
        "java-analyzer/changeSignature": true,
    });
    let h = harness_configured("java", "java", &[("java-analyzer", ja_caps), ("jdtls", incremental_caps())], |_| {});
    // "/* 😀 */ " is 9 UTF-16 units (😀 = 2) and 11 UTF-8 bytes (😀 = 4).
    let (doc, path) = h
        .open("Shape.java", "package app;\n/* 😀 */ public class Shape {\n    public void scale(String label) {}\n}\n");
    for name in ["java-analyzer", "jdtls"] {
        h.wait_status(name, ServerStatus::Ready).await;
    }
    let (ja, jdtls) = (h.launcher.state("java-analyzer"), h.launcher.state("jdtls"));
    eventually(|| !ja.notified("textDocument/didOpen").is_empty()).await;

    // Caret on `scale` (the line is ASCII, so the UTF-16 and UTF-8 columns agree).
    let caret = Pos::new(2, 24);
    ja.respond(
        "java-analyzer/changeSignatureInfo",
        json!({
            "isConstructor": false,
            "modifier": "public",
            "returnType": "void",
            "methodName": "scale",
            "parameters": [{ "name": "label", "type": "String" }],
            "exceptions": [],
        }),
    );
    let info = h.mgr.change_signature_info(doc, caret, Default::default()).await.unwrap();
    assert_eq!(info.method_name, "scale");
    assert_eq!(info.parameters[0].type_name, "String");
    assert_eq!(info.parameters[0].original_index, 0);
    assert!(!info.delegate_supported);
    assert_eq!(
        ja.requested("java-analyzer/changeSignatureInfo")[0],
        json!({
            "textDocument": { "uri": uri_of(&path) },
            "position": { "line": 2, "character": 24 },
        })
    );
    assert!(jdtls.requested("java/getChangeSignatureInfo").is_empty());

    // The stateless Edit keeps the warning together with the edit; no confirmation token.
    ja.respond(
        "java-analyzer/changeSignature",
        json!({
            "edit": {
                "changes": {
                    uri_of(&path): [{
                        "range": { "start": { "line": 2, "character": 30 }, "end": { "line": 2, "character": 30 } },
                        "newText": ", boolean round",
                    }],
                },
            },
            "problems": [{ "severity": "warning", "message": "Calls with method references may need review" }],
        }),
    );
    let signature = MethodSignature {
        method_identifier: String::new(),
        modifier: "public".to_owned(),
        return_type: "void".to_owned(),
        method_name: "scale".to_owned(),
        parameters: vec![
            SignatureParameter {
                type_name: "String".to_owned(),
                name: "label".to_owned(),
                default_value: String::new(),
                original_index: 0,
            },
            SignatureParameter {
                type_name: "boolean".to_owned(),
                name: "round".to_owned(),
                default_value: "false".to_owned(),
                original_index: -1,
            },
        ],
        exceptions: Vec::new(),
        is_constructor: false,
        delegate_supported: false,
    };
    let res = h.mgr.change_signature(doc, caret, signature, true, None, Default::default()).await.unwrap();
    assert_eq!(res.problems[0].severity, ProblemSeverity::Warning);
    assert!(res.edit.is_some());
    assert!(res.confirmation.is_none());
    assert_eq!(
        ja.requested("java-analyzer/changeSignature")[0],
        json!({
            "textDocument": { "uri": uri_of(&path) },
            "position": { "line": 2, "character": 24 },
            "isConstructor": false,
            "modifier": "public",
            "returnType": "void",
            "methodName": "scale",
            "parameters": [
                { "name": "label", "type": "String" },
                { "name": "round", "type": "boolean", "defaultValue": "false" },
            ],
            "exceptions": [],
        })
    );
    assert!(jdtls.requested("java/getRefactorEdit").is_empty());

    let cancel = CancellationToken::new();
    cancel.cancel();
    let err = h.mgr.change_signature_info(doc, caret, cancel).await.unwrap_err();
    assert_eq!(err.kind, ide_core::error::ErrorKind::Cancelled);
    assert!(jdtls.requested("java/getChangeSignatureInfo").is_empty());
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn change_signature_without_the_dialog_on_java_analyzer_names_the_in_place_flow() {
    let h = harness_configured("java", "java", &[("java-analyzer", incremental_caps())], |_| {});
    let (doc, _) = h.open("Shape.java", "package app;\nclass Shape {\n    void scale(String label) {}\n}\n");
    h.wait_status("java-analyzer", ServerStatus::Ready).await;
    let err = h.mgr.change_signature_info(doc, Pos::new(2, 10), Default::default()).await.unwrap_err();
    assert_eq!(err.kind, ide_core::error::ErrorKind::Unavailable);
    assert!(err.message.starts_with("java-analyzer doesn't support the Change Signature dialog"), "{}", err.message);
    assert!(err.message.contains("Update usages"), "{}", err.message);
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn change_signature_falls_back_to_jdtls_without_both_capabilities() {
    let mut ja_caps = incremental_caps();
    ja_caps["experimental"] = json!({ "java-analyzer/changeSignatureInfo": true });
    let h = harness_configured("java", "java", &[("java-analyzer", ja_caps), ("jdtls", incremental_caps())], |_| {});
    let (doc, _) = h.open("Shape.java", "package app;\nclass Shape {\n    void scale(String label) {}\n}\n");
    for name in ["java-analyzer", "jdtls"] {
        h.wait_status(name, ServerStatus::Ready).await;
    }
    let (ja, jdtls) = (h.launcher.state("java-analyzer"), h.launcher.state("jdtls"));
    jdtls.respond(
        "java/getChangeSignatureInfo",
        json!({
            "methodIdentifier": "=p/src<app{Shape.java[Shape~scale~QString;",
            "modifier": "",
            "returnType": "void",
            "methodName": "scale",
            "parameters": [{ "type": "String", "name": "label", "defaultValue": "null", "originalIndex": 0 }],
            "exceptions": [],
        }),
    );
    let info = h.mgr.change_signature_info(doc, Pos::new(2, 10), Default::default()).await.unwrap();
    assert_eq!(info.method_name, "scale");
    assert!(info.delegate_supported);
    assert!(ja.requested("java-analyzer/changeSignatureInfo").is_empty());
    assert_eq!(jdtls.requested("java/getChangeSignatureInfo").len(), 1);
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn hierarchy_uses_java_analyzer_when_advertised() {
    let mut ja_caps = incremental_caps();
    ja_caps["positionEncoding"] = json!("utf-8");
    ja_caps["experimental"] = json!({
        "java-analyzer/pullUpInfo": true,
        "java-analyzer/pullUp": true,
        "java-analyzer/pushDownInfo": true,
        "java-analyzer/pushDown": true,
    });
    let h = harness_configured("java", "java", &[("java-analyzer", ja_caps), ("jdtls", incremental_caps())], |_| {});
    let (doc, path) = h.open(
        "Dog.java",
        "package app;\npublic class Dog extends Animal {\n    int tail;\n    int wag() { return tail; }\n}\n",
    );
    for name in ["java-analyzer", "jdtls"] {
        h.wait_status(name, ServerStatus::Ready).await;
    }
    let (ja, jdtls) = (h.launcher.state("java-analyzer"), h.launcher.state("jdtls"));
    eventually(|| !ja.notified("textDocument/didOpen").is_empty()).await;
    let caret = Pos::new(1, 13);

    ja.respond(
        "java-analyzer/pullUpInfo",
        json!({
            "className": "Dog",
            "targets": [{
                "id": "app.Animal", "name": "Animal", "qualifiedName": "app.Animal", "interface": false,
            }],
            "members": [{
                "id": "method:wag()", "label": "wag() : int", "kind": "method", "selected": true, "abstractable": true,
            }],
        }),
    );
    let info = h.mgr.hierarchy_members(doc, caret, HierarchyRefactoring::PullUp, Default::default()).await.unwrap();
    assert_eq!(info.class_name, "Dog");
    assert_eq!(info.members[0].id, "method:wag()");
    assert_eq!(
        ja.requested("java-analyzer/pullUpInfo")[0],
        json!({ "textDocument": { "uri": uri_of(&path) }, "position": { "line": 1, "character": 13 } })
    );
    assert!(jdtls.requested("workspace/executeCommand").is_empty());

    ja.respond(
        "java-analyzer/pullUp",
        json!({
            "edit": { "changes": {
                uri_of(&path): [{
                    "range": { "start": { "line": 2, "character": 0 }, "end": { "line": 2, "character": 0 } },
                    "newText": "",
                }],
            } },
            "problems": [],
        }),
    );
    let res = h
        .mgr
        .hierarchy_refactor(
            doc,
            caret,
            HierarchyRefactoring::PullUp,
            Some("app.Animal".to_owned()),
            vec![HierarchyChoice { id: "method:wag()".to_owned(), make_abstract: false }],
            Default::default(),
        )
        .await
        .unwrap();
    assert!(res.problems.is_empty());
    assert!(res.edit.is_some());
    assert_eq!(
        ja.requested("java-analyzer/pullUp")[0],
        json!({
            "textDocument": { "uri": uri_of(&path) },
            "position": { "line": 1, "character": 13 },
            "target": "app.Animal",
            "members": [{ "id": "method:wag()", "makeAbstract": false }],
        })
    );

    ja.respond(
        "java-analyzer/pushDownInfo",
        json!({
            "className": "Animal",
            "targets": [{
                "id": "app.Dog", "name": "Dog", "qualifiedName": "app.Dog", "interface": false,
            }],
            "members": [{
                "id": "method:wag()", "label": "wag() : int", "kind": "method", "selected": true, "abstractable": true,
            }],
        }),
    );
    let pushed = h.mgr.hierarchy_members(doc, caret, HierarchyRefactoring::PushDown, Default::default()).await.unwrap();
    assert_eq!(pushed.class_name, "Animal");
    assert!(jdtls.requested("workspace/executeCommand").is_empty());

    ja.respond(
        "java-analyzer/pushDown",
        json!({
            "edit": { "changes": {} },
            "problems": [{ "severity": "warning", "message": "Review the subclasses" }],
        }),
    );
    let res = h
        .mgr
        .hierarchy_refactor(
            doc,
            caret,
            HierarchyRefactoring::PushDown,
            None,
            vec![HierarchyChoice { id: "method:wag()".to_owned(), make_abstract: false }],
            Default::default(),
        )
        .await
        .unwrap();
    assert_eq!(res.problems[0].severity, ProblemSeverity::Warning);
    assert!(res.edit.is_some());
    assert_eq!(
        ja.requested("java-analyzer/pushDown")[0],
        json!({
            "textDocument": { "uri": uri_of(&path) },
            "position": { "line": 1, "character": 13 },
            "target": null,
            "members": [{ "id": "method:wag()", "makeAbstract": false }],
        })
    );

    let cancel = CancellationToken::new();
    cancel.cancel();
    let err = h.mgr.hierarchy_members(doc, caret, HierarchyRefactoring::PullUp, cancel).await.unwrap_err();
    assert_eq!(err.kind, ide_core::error::ErrorKind::Cancelled);
    assert!(jdtls.requested("workspace/executeCommand").is_empty());
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn hierarchy_falls_back_to_jdtls_without_both_capabilities() {
    let mut ja_caps = incremental_caps();
    ja_caps["experimental"] = json!({ "java-analyzer/pullUpInfo": true });
    let mut jdtls_caps = incremental_caps();
    jdtls_caps["executeCommandProvider"] = json!({
        "commands": ["openidea.java.hierarchy.members", "openidea.java.hierarchy.refactor"],
    });
    let h = harness_configured("java", "java", &[("java-analyzer", ja_caps), ("jdtls", jdtls_caps)], |_| {});
    let (doc, _) =
        h.open("Dog.java", "package app;\npublic class Dog extends Animal {\n    int wag() { return 1; }\n}\n");
    for name in ["java-analyzer", "jdtls"] {
        h.wait_status(name, ServerStatus::Ready).await;
    }
    let (ja, jdtls) = (h.launcher.state("java-analyzer"), h.launcher.state("jdtls"));
    jdtls.respond(
        "workspace/executeCommand",
        json!({
            "className": "Dog",
            "targets": [{
                "id": "app.Animal", "name": "Animal", "qualifiedName": "app.Animal", "interface": false,
            }],
            "members": [{
                "id": "method:wag()", "label": "wag() : int", "kind": "method", "selected": true, "abstractable": true,
            }],
        }),
    );
    let info =
        h.mgr.hierarchy_members(doc, Pos::new(1, 13), HierarchyRefactoring::PullUp, Default::default()).await.unwrap();
    assert_eq!(info.class_name, "Dog");
    assert!(ja.requested("java-analyzer/pullUpInfo").is_empty());
    assert_eq!(jdtls.requested("workspace/executeCommand").len(), 1);
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn initialize_sends_active_locale_and_restarts_on_locale_change() {
    let h = harness_for("java", "java", &[("java-analyzer", incremental_caps())], &[]);
    let locale = Arc::new(Mutex::new(String::from("zh")));
    {
        let locale = locale.clone();
        h.mgr.set_locale_hook(Box::new(move || locale.lock().clone()));
    }
    h.open("StreamReader.java", "class StreamReader {}\n");
    h.wait_status("java-analyzer", ServerStatus::Ready).await;
    let state = h.launcher.state("java-analyzer");
    assert_eq!(state.requested("initialize")[0]["locale"], "zh-CN");

    // Reconfiguring without a locale or config change does not restart the server.
    h.mgr.reconfigure().await;
    assert_eq!(state.requested("initialize").len(), 1);

    // Switching the UI locale restarts the server with the new BCP 47 tag.
    *locale.lock() = "en".into();
    h.mgr.reconfigure().await;
    eventually(|| state.requested("initialize").len() == 2).await;
    h.wait_status("java-analyzer", ServerStatus::Ready).await;
    assert_eq!(state.requested("initialize")[1]["locale"], "en");

    // Switching to Traditional Chinese restarts with zh-TW.
    *locale.lock() = "zh-TW".into();
    h.mgr.reconfigure().await;
    eventually(|| state.requested("initialize").len() == 3).await;
    h.wait_status("java-analyzer", ServerStatus::Ready).await;
    assert_eq!(state.requested("initialize")[2]["locale"], "zh-TW");
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn move_uses_java_analyzer_when_advertised() {
    let mut ja_caps = incremental_caps();
    ja_caps["positionEncoding"] = json!("utf-8");
    ja_caps["experimental"] = json!({
        "java-analyzer/moveInfo": true,
        "java-analyzer/move": true,
    });
    let h = harness_configured("java", "java", &[("java-analyzer", ja_caps), ("jdtls", incremental_caps())], |_| {});
    let (doc, path) = h.open("Dog.java", "package app;\npublic class Dog {\n}\n");
    for name in ["java-analyzer", "jdtls"] {
        h.wait_status(name, ServerStatus::Ready).await;
    }
    let (ja, jdtls) = (h.launcher.state("java-analyzer"), h.launcher.state("jdtls"));
    eventually(|| !ja.notified("textDocument/didOpen").is_empty()).await;
    let caret = Pos::new(1, 13);
    let at = |l0: u32, c0: u32, l1: u32, c1: u32| json!({"start":{"line":l0,"character":c0},"end":{"line":l1,"character":c1}});

    ja.respond(
        "java-analyzer/moveInfo",
        json!({
            "kind": "type",
            "label": "app.Dog",
            "topLevel": true,
            "destinations": [{ "kind": "newFile", "id": "newFile", "name": "NewDog" }],
        }),
    );
    let info = h.mgr.java_move_info(doc, caret, Default::default()).await.unwrap();
    assert_eq!(info.kind, MoveKind::Type);
    assert_eq!(info.label, "app.Dog");
    assert!(info.top_level);
    assert_eq!(info.destinations[0].name, "NewDog");
    assert_eq!(
        ja.requested("java-analyzer/moveInfo")[0],
        json!({ "textDocument": { "uri": uri_of(&path) }, "position": { "line": 1, "character": 13 } })
    );
    assert!(jdtls.requested("java/getMoveDestinations").is_empty());

    ja.respond(
        "java-analyzer/move",
        json!({
            "edit": { "changes": {
                uri_of(&path): [{ "range": at(1, 0, 1, 0), "newText": "" }],
            } },
            "problems": [{
                "severity": "warning", "message": "Review this call",
                "location": { "uri": uri_of(&path), "range": at(1, 13, 1, 16) },
            }],
        }),
    );
    let res = h
        .mgr
        .java_move_refactor(
            doc,
            caret,
            MoveKind::Type,
            MoveChoice { kind: "newFile".to_owned(), id: "newFile".to_owned(), name: "NewDog".to_owned() },
            Default::default(),
        )
        .await
        .unwrap();
    assert_eq!(res.problems[0].severity, ProblemSeverity::Warning);
    let location = res.problems[0].location.as_ref().expect("the problem location is converted");
    assert_eq!(location.path, path);
    assert_eq!(location.range, rng(1, 13, 1, 16));
    assert!(res.edit.is_some());
    assert!(res.confirmation.is_none());
    assert_eq!(
        ja.requested("java-analyzer/move")[0],
        json!({
            "textDocument": { "uri": uri_of(&path) },
            "position": { "line": 1, "character": 13 },
            "kind": "type",
            "destination": { "kind": "newFile", "id": "newFile", "name": "NewDog" },
        })
    );
    assert!(jdtls.requested("java/move").is_empty());
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn move_sends_the_element_kind_and_a_client_chosen_class() {
    let mut ja_caps = incremental_caps();
    ja_caps["positionEncoding"] = json!("utf-8");
    ja_caps["experimental"] = json!({
        "java-analyzer/moveInfo": true,
        "java-analyzer/move": true,
    });
    let h = harness_configured("java", "java", &[("java-analyzer", ja_caps)], |_| {});
    let (doc, path) = h.open("Dog.java", "package app;\nclass Dog {\n    static void bark() {}\n}\n");
    h.wait_status("java-analyzer", ServerStatus::Ready).await;
    let ja = h.launcher.state("java-analyzer");
    eventually(|| !ja.notified("textDocument/didOpen").is_empty()).await;
    let caret = Pos::new(2, 15);
    let at = |l0: u32, c0: u32, l1: u32, c1: u32| json!({"start":{"line":l0,"character":c0},"end":{"line":l1,"character":c1}});

    // A static member has no local destinations: the class comes from workspace/symbol.
    ja.respond(
        "java-analyzer/moveInfo",
        json!({ "kind": "staticMember", "label": "app.Dog.bark()", "destinations": [] }),
    );
    let info = h.mgr.java_move_info(doc, caret, Default::default()).await.unwrap();
    assert_eq!(info.kind, MoveKind::StaticMember);
    assert!(info.destinations.is_empty());
    assert!(!info.top_level);

    ja.respond(
        "java-analyzer/move",
        json!({ "edit": { "changes": { uri_of(&path): [{ "range": at(2, 0, 2, 0), "newText": "" }] } } }),
    );
    h.mgr
        .java_move_refactor(
            doc,
            caret,
            MoveKind::StaticMember,
            MoveChoice { kind: "class".to_owned(), id: "app.Cat".to_owned(), name: String::new() },
            Default::default(),
        )
        .await
        .unwrap();
    assert_eq!(
        ja.requested("java-analyzer/move")[0],
        json!({
            "textDocument": { "uri": uri_of(&path) },
            "position": { "line": 2, "character": 15 },
            "kind": "staticMember",
            "destination": { "kind": "class", "id": "app.Cat", "name": "" },
        })
    );
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn move_without_the_pair_on_java_analyzer_says_so() {
    let h = harness_configured("java", "java", &[("java-analyzer", incremental_caps())], |_| {});
    let (doc, _) = h.open("Dog.java", "package app;\nclass Dog {\n    int bark() { return 1; }\n}\n");
    h.wait_status("java-analyzer", ServerStatus::Ready).await;
    let err = h.mgr.java_move_info(doc, Pos::new(2, 9), Default::default()).await.unwrap_err();
    assert_eq!(err.kind, ide_core::error::ErrorKind::Unavailable);
    assert!(err.message.starts_with("java-analyzer doesn't support Move"), "{}", err.message);
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn spring_aop_markers_come_from_the_server_that_declares_them() {
    let mut caps = incremental_caps();
    caps["positionEncoding"] = json!("utf-8");
    caps["experimental"] = json!({ "java-analyzer/springAopMarkers": true });
    let h = harness(&[("aop", caps), ("plain", incremental_caps())]);
    // "é😀" is 3 UTF-16 units and 6 bytes before `clock`.
    let (doc, path) = h.open("a.mk", "é😀clock;\nclass App {}\n");
    for name in ["aop", "plain"] {
        h.wait_status(name, ServerStatus::Ready).await;
    }
    let (aop, plain) = (h.launcher.state("aop"), h.launcher.state("plain"));
    eventually(|| !aop.notified("textDocument/didOpen").is_empty()).await;
    let init = &aop.requested("initialize")[0];
    assert_eq!(init["capabilities"]["experimental"]["java-analyzer/springAopMarkersChanged"], true);
    let at = |l: u32, c0: u32, c1: u32| json!({"start":{"line":l,"character":c0},"end":{"line":l,"character":c1}});
    aop.respond(
        "java-analyzer/springAopMarkers",
        json!({ "markers": [
            { "range": at(0, 6, 11), "name": "clock", "direction": "toAdvice", "targetCount": 2, "targets": [
                { "location": { "uri": uri_of(&path), "range": at(1, 6, 9) }, "label": "logBefore", "adviceKind": "before", "order": 1 },
                { "location": { "uri": uri_of(&path), "range": at(0, 0, 2) }, "label": "é", "adviceKind": "around", "order": null },
            ] },
            { "range": at(1, 6, 9), "name": "App", "direction": "toAdvised", "targetCount": 1, "targets": [] },
            { "range": at(1, 0, 3), "name": "App", "direction": "toAdvised", "targetCount": 0, "targets": [] },
        ] }),
    );
    let markers = h.mgr.spring_aop_markers(doc, Default::default()).await.unwrap().unwrap();
    assert_eq!(aop.requested("java-analyzer/springAopMarkers")[0], json!({ "textDocument": { "uri": uri_of(&path) } }));
    assert!(plain.requested("java-analyzer/springAopMarkers").is_empty());
    // A marker with no targets is dropped; positions are UTF-16 in every file.
    assert_eq!(markers.len(), 2);
    assert_eq!(markers[0].range, rng(0, 3, 0, 8));
    assert_eq!(markers[0].direction, SpringAopDirection::ToAdvice);
    assert_eq!(markers[0].target_count, 2);
    assert_eq!(markers[0].targets[0].location.range, rng(1, 6, 1, 9));
    assert_eq!(markers[0].targets[0].advice_kind, Some(SpringAopAdviceKind::Before));
    assert_eq!(markers[0].targets[0].order, Some(1));
    assert_eq!(markers[0].targets[1].location.range, rng(0, 0, 0, 1));
    assert_eq!(markers[0].targets[1].advice_kind, Some(SpringAopAdviceKind::Around));
    assert_eq!(markers[0].targets[1].order, None);
    // A `toAdvised` marker is kept by its count, though its targets are fetched lazily.
    assert_eq!(markers[1].direction, SpringAopDirection::ToAdvised);
    assert_eq!(markers[1].target_count, 1);
    assert!(markers[1].targets.is_empty());

    let refreshes = || {
        h.events
            .lock()
            .iter()
            .filter(|e| matches!(e, IdeEvent::LspRefresh { kind: LspRefreshKind::SpringAopMarkers, .. }))
            .count()
    };
    aop.peer().notify("java-analyzer/springAopMarkersChanged", json!({})).unwrap();
    eventually(|| refreshes() == 1).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn spring_aop_markers_ask_no_server_without_the_capability() {
    let h = harness(&[("plain", incremental_caps())]);
    let (doc, _) = h.open("a.mk", "class App {}\n");
    // Not ready yet: no wait for it to start.
    assert_eq!(h.mgr.spring_aop_markers(doc, Default::default()).await.unwrap(), None);
    h.wait_status("plain", ServerStatus::Ready).await;
    let plain = h.launcher.state("plain");
    eventually(|| !plain.notified("textDocument/didOpen").is_empty()).await;
    assert_eq!(h.mgr.spring_aop_markers(doc, Default::default()).await.unwrap(), None);
    assert!(plain.requested("java-analyzer/springAopMarkers").is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn spring_aop_markers_follow_the_servers_features() {
    let mut caps = incremental_caps();
    caps["experimental"] = json!({ "java-analyzer/springAopMarkers": true });
    // Used for diagnostics only: no navigation from it, AOP markers included.
    let h = harness_configured("mock", "mk", &[("aop", caps)], |cfg| cfg.features = vec!["diagnostics".into()]);
    let (doc, _) = h.open("a.mk", "class App {}\n");
    h.wait_status("aop", ServerStatus::Ready).await;
    let aop = h.launcher.state("aop");
    eventually(|| !aop.notified("textDocument/didOpen").is_empty()).await;
    assert_eq!(h.mgr.spring_aop_markers(doc, Default::default()).await.unwrap(), None);
    assert!(aop.requested("java-analyzer/springAopMarkers").is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn spring_event_markers_come_from_the_server_that_declares_them() {
    let mut caps = incremental_caps();
    caps["positionEncoding"] = json!("utf-8");
    caps["experimental"] = json!({ "java-analyzer/springEventMarkers": true });
    let h = harness(&[("events", caps), ("plain", incremental_caps())]);
    // "é😀" is 3 UTF-16 units and 6 bytes before `publish`.
    let (doc, path) = h.open("a.mk", "é😀publish;\nclass App {}\n");
    for name in ["events", "plain"] {
        h.wait_status(name, ServerStatus::Ready).await;
    }
    let (events, plain) = (h.launcher.state("events"), h.launcher.state("plain"));
    eventually(|| !events.notified("textDocument/didOpen").is_empty()).await;
    let init = &events.requested("initialize")[0];
    assert_eq!(init["capabilities"]["experimental"]["java-analyzer/springEventMarkersChanged"], true);
    let at = |l: u32, c0: u32, c1: u32| json!({"start":{"line":l,"character":c0},"end":{"line":l,"character":c1}});
    events.respond(
        "java-analyzer/springEventMarkers",
        json!({ "markers": [
            { "range": at(0, 6, 13), "name": "publish", "direction": "toListener", "targets": [
                { "location": { "uri": uri_of(&path), "range": at(1, 6, 9) }, "label": "App.on" },
            ] },
            { "range": at(1, 6, 9), "name": "App", "direction": "toPublisher", "targets": [
                { "location": { "uri": uri_of(&path), "range": at(0, 6, 13) }, "label": "Shop.place" },
            ] },
            { "range": at(1, 0, 5), "name": "class", "direction": "toPublisher", "targets": [] },
        ] }),
    );
    let markers = h.mgr.spring_event_markers(doc, Default::default()).await.unwrap().unwrap();
    assert_eq!(
        events.requested("java-analyzer/springEventMarkers")[0],
        json!({ "textDocument": { "uri": uri_of(&path) } })
    );
    assert!(plain.requested("java-analyzer/springEventMarkers").is_empty());
    // A marker with no targets is dropped; positions are UTF-16 in every file.
    assert_eq!(markers.len(), 2);
    assert_eq!(markers[0].range, rng(0, 3, 0, 10));
    assert_eq!(markers[0].direction, SpringEventDirection::ToListener);
    assert_eq!(markers[0].targets[0].label, "App.on");
    assert_eq!(markers[0].targets[0].location.range, rng(1, 6, 1, 9));
    assert_eq!(markers[1].direction, SpringEventDirection::ToPublisher);
    assert_eq!(markers[1].targets[0].location.range, rng(0, 3, 0, 10));

    let refreshes = || {
        h.events
            .lock()
            .iter()
            .filter(|e| matches!(e, IdeEvent::LspRefresh { kind: LspRefreshKind::SpringEventMarkers, .. }))
            .count()
    };
    events.peer().notify("java-analyzer/springEventMarkersChanged", json!({})).unwrap();
    eventually(|| refreshes() == 1).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn spring_event_markers_ask_no_server_without_the_capability() {
    let h = harness(&[("plain", incremental_caps())]);
    let (doc, path) = h.open("a.mk", "class App {}\n");
    // Not ready yet: no wait for it to start.
    assert_eq!(h.mgr.spring_event_markers(doc, Default::default()).await.unwrap(), None);
    h.wait_status("plain", ServerStatus::Ready).await;
    let plain = h.launcher.state("plain");
    eventually(|| !plain.notified("textDocument/didOpen").is_empty()).await;
    // A diff click with no target keeps the revision for subsequent hovers.
    plain.respond("textDocument/definition", Value::Null);
    h.mgr.revision_definition(doc, "class Old {}\n", Pos::new(0, 6)).await.unwrap();
    assert!(h.mgr.is_swapped(&path));
    let changes = plain.notified("textDocument/didChange").len();
    assert_eq!(h.mgr.spring_event_markers(doc, Default::default()).await.unwrap(), None);
    assert!(h.mgr.is_swapped(&path));
    assert_eq!(plain.notified("textDocument/didChange").len(), changes);
    assert!(plain.requested("java-analyzer/springEventMarkers").is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn spring_event_markers_follow_the_servers_features() {
    let mut caps = incremental_caps();
    caps["experimental"] = json!({ "java-analyzer/springEventMarkers": true });
    // Used for diagnostics only: no navigation from it, event markers included.
    let h = harness_configured("mock", "mk", &[("events", caps)], |cfg| cfg.features = vec!["diagnostics".into()]);
    let (doc, _) = h.open("a.mk", "class App {}\n");
    h.wait_status("events", ServerStatus::Ready).await;
    let events = h.launcher.state("events");
    eventually(|| !events.notified("textDocument/didOpen").is_empty()).await;
    assert_eq!(h.mgr.spring_event_markers(doc, Default::default()).await.unwrap(), None);
    assert!(events.requested("java-analyzer/springEventMarkers").is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn spring_event_markers_never_describe_a_swapped_revision() {
    const METHOD: &str = "java-analyzer/springEventMarkers";
    let mut caps = incremental_caps();
    caps["experimental"] = json!({ METHOD: true });
    let h = harness(&[("events", caps)]);
    let (doc, path) = h.open("a.mk", "let working = 1;\n");
    h.wait_status("events", ServerStatus::Ready).await;
    let events = h.launcher.state("events");
    eventually(|| !events.notified("textDocument/didOpen").is_empty()).await;
    events.respond("textDocument/definition", Value::Null);
    events.respond(METHOD, json!({ "markers": [] }));
    let last_text = || {
        let changes = events.notified("textDocument/didChange");
        changes.last().unwrap()["contentChanges"][0]["text"].as_str().unwrap().to_owned()
    };

    // A click in a diff found nothing, so the servers still hold the revision's text: the working
    // copy goes back before the editor's markers are asked for.
    let revision = "let revision = 1;\n";
    h.mgr.revision_definition(doc, revision, Pos::new(0, 5)).await.unwrap();
    assert!(h.mgr.is_swapped(&path));
    assert_eq!(h.mgr.spring_event_markers(doc, Default::default()).await.unwrap(), Some(Vec::new()));
    assert!(!h.mgr.is_swapped(&path));
    assert_eq!(last_text(), "let working = 1;\n");
    assert_eq!(events.requested(METHOD).len(), 1);

    // While that click is still being answered the revision stays, and the markers are not asked for.
    let gate = Arc::new(Gate::default());
    let held = gate.clone();
    *events.responder.lock() = Some(Arc::new(move |_, method, _| {
        if method == "textDocument/definition" {
            held.hold();
        }
        None
    }));
    let mgr = h.mgr.clone();
    let click = tokio::spawn(async move { mgr.revision_definition(doc, revision, Pos::new(0, 5)).await });
    eventually(|| gate.entered()).await;
    let busy = h.mgr.spring_event_markers(doc, Default::default()).await;
    let asked = events.requested(METHOD).len();
    let swapped = h.mgr.is_swapped(&path);
    gate.open();
    click.await.unwrap().unwrap();
    assert_eq!(busy.unwrap_err().kind, ide_core::error::ErrorKind::Cancelled);
    assert!(swapped);
    assert_eq!(asked, 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn spring_aop_advised_fetches_the_advised_methods_lazily() {
    let mut caps = incremental_caps();
    caps["positionEncoding"] = json!("utf-8");
    caps["experimental"] = json!({ "java-analyzer/springAopMarkers": true, "java-analyzer/springAopAdvised": true });
    let h = harness(&[("aop", caps), ("plain", incremental_caps())]);
    // "é😀" is 3 UTF-16 units and 6 bytes before `clock`.
    let (doc, path) = h.open("a.mk", "é😀clock;\nclass App {}\n");
    for name in ["aop", "plain"] {
        h.wait_status(name, ServerStatus::Ready).await;
    }
    let (aop, plain) = (h.launcher.state("aop"), h.launcher.state("plain"));
    eventually(|| !aop.notified("textDocument/didOpen").is_empty()).await;
    let at = |l: u32, c0: u32, c1: u32| json!({"start":{"line":l,"character":c0},"end":{"line":l,"character":c1}});
    aop.respond(
        "java-analyzer/springAopAdvised",
        json!({ "targets": [
            { "location": { "uri": uri_of(&path), "range": at(1, 6, 9) }, "label": "App.clock", "adviceKind": null, "order": null },
        ] }),
    );
    // The IDE position is UTF-16; the negotiated encoding is UTF-8.
    let targets = h.mgr.spring_aop_advised(doc, Pos::new(0, 3), Default::default()).await.unwrap().unwrap();
    assert_eq!(
        aop.requested("java-analyzer/springAopAdvised")[0],
        json!({ "textDocument": { "uri": uri_of(&path) }, "position": { "line": 0, "character": 6 } })
    );
    assert!(plain.requested("java-analyzer/springAopAdvised").is_empty());
    // Locations are converted back to UTF-16.
    assert_eq!(targets.len(), 1);
    assert_eq!(targets[0].label, "App.clock");
    assert_eq!(targets[0].location.path, path);
    assert_eq!(targets[0].location.range, rng(1, 6, 1, 9));
    assert_eq!(targets[0].advice_kind, None);
    assert_eq!(targets[0].order, None);
    // A position that is not an advice method's name answers no targets.
    aop.respond("java-analyzer/springAopAdvised", json!({ "targets": [] }));
    let empty = h.mgr.spring_aop_advised(doc, Pos::new(1, 6), Default::default()).await.unwrap();
    assert_eq!(empty, Some(Vec::new()));
}

#[tokio::test(flavor = "multi_thread")]
async fn spring_aop_advised_drops_an_answer_for_older_text() {
    let mut caps = incremental_caps();
    caps["experimental"] = json!({ "java-analyzer/springAopAdvised": true });
    let h = harness(&[("aop", caps)]);
    let (doc, path) = h.open("a.mk", "class App {}\n");
    h.wait_status("aop", ServerStatus::Ready).await;
    let aop = h.launcher.state("aop");
    eventually(|| !aop.notified("textDocument/didOpen").is_empty()).await;
    // The answer is held until the test has edited the document under the request.
    let (release, released) = std::sync::mpsc::channel::<()>();
    let released = Mutex::new(released);
    let uri = uri_of(&path);
    *aop.responder.lock() = Some(Arc::new(move |_, method, _| {
        (method == "java-analyzer/springAopAdvised").then(|| {
            released.lock().recv().unwrap();
            json!({ "targets": [{
                "location": { "uri": uri, "range": { "start": {"line": 0, "character": 0}, "end": {"line": 0, "character": 5} } },
                "label": "App",
                "adviceKind": null,
                "order": null,
            }] })
        })
    }));
    let pending = tokio::spawn({
        let mgr = h.mgr.clone();
        async move { mgr.spring_aop_advised(doc, Pos::new(0, 6), Default::default()).await }
    });
    eventually(|| !aop.requested("java-analyzer/springAopAdvised").is_empty()).await;
    // Targets are read against the text the request was made for: an edit since drops them.
    h.mgr.did_change(doc, 2, &[change(rng(0, 6, 0, 9), "AppTwo")], &|| "class AppTwo {}\n".to_owned());
    release.send(()).unwrap();
    let err = pending.await.unwrap().unwrap_err();
    assert_eq!(err.kind, ide_core::error::ErrorKind::Cancelled);
}

#[tokio::test(flavor = "multi_thread")]
async fn spring_aop_advised_asks_no_server_without_the_capability() {
    // Markers without the lazy request: the marker capability alone does not opt in.
    let mut caps = incremental_caps();
    caps["experimental"] = json!({ "java-analyzer/springAopMarkers": true });
    let h = harness(&[("plain", caps)]);
    let (doc, _) = h.open("a.mk", "class App {}\n");
    // Not ready yet: no wait for it to start.
    assert_eq!(h.mgr.spring_aop_advised(doc, Pos::new(0, 0), Default::default()).await.unwrap(), None);
    h.wait_status("plain", ServerStatus::Ready).await;
    let plain = h.launcher.state("plain");
    eventually(|| !plain.notified("textDocument/didOpen").is_empty()).await;
    assert_eq!(h.mgr.spring_aop_advised(doc, Pos::new(0, 0), Default::default()).await.unwrap(), None);
    assert!(plain.requested("java-analyzer/springAopAdvised").is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn spring_aop_advised_follows_the_servers_features() {
    let mut caps = incremental_caps();
    caps["experimental"] = json!({ "java-analyzer/springAopAdvised": true });
    // Used for diagnostics only: no navigation from it, the lazy request included.
    let h = harness_configured("mock", "mk", &[("aop", caps)], |cfg| cfg.features = vec!["diagnostics".into()]);
    let (doc, _) = h.open("a.mk", "class App {}\n");
    h.wait_status("aop", ServerStatus::Ready).await;
    let aop = h.launcher.state("aop");
    eventually(|| !aop.notified("textDocument/didOpen").is_empty()).await;
    assert_eq!(h.mgr.spring_aop_advised(doc, Pos::new(0, 0), Default::default()).await.unwrap(), None);
    assert!(aop.requested("java-analyzer/springAopAdvised").is_empty());
}

fn symbol_caps() -> Value {
    json!({ "textDocumentSync": 1, "documentSymbolProvider": true })
}

fn one_symbol(name: &str) -> Value {
    let span = json!({ "start": { "line": 0, "character": 0 }, "end": { "line": 0, "character": 3 } });
    json!([{ "name": name, "kind": 12, "range": span, "selectionRange": span }])
}

/// Opens a document on a ready server whose next `documentSymbol` answers wait for the gate.
async fn gated_symbols(h: &Harness, answer: impl Fn(usize) -> Value + Send + Sync + 'static) -> (DocId, Arc<Gate>) {
    let server = h.launcher.state("mock");
    server.respond("textDocument/documentSymbol", one_symbol("warm"));
    let (doc, _) = h.open("a.mk", "abc");
    h.mgr.document_symbols(doc).await.unwrap();
    let gate = Arc::new(Gate::default());
    let held = gate.clone();
    let calls = AtomicUsize::new(0);
    *server.responder.lock() = Some(Arc::new(move |_, method, _| {
        (method == "textDocument/documentSymbol").then(|| {
            let n = calls.fetch_add(1, Ordering::SeqCst);
            held.hold();
            answer(n)
        })
    }));
    server.requests.lock().clear();
    (doc, gate)
}

#[tokio::test(flavor = "multi_thread")]
async fn concurrent_document_symbols_share_one_request() {
    let h = harness(&[("mock", symbol_caps())]);
    let server = h.launcher.state("mock");
    let (doc, gate) = gated_symbols(&h, |_| one_symbol("a")).await;
    let mut a = std::pin::pin!(h.mgr.document_symbols(doc));
    assert!(futures::poll!(a.as_mut()).is_pending());
    eventually(|| gate.entered()).await;
    let mut b = std::pin::pin!(h.mgr.document_symbols(doc));
    assert!(futures::poll!(b.as_mut()).is_pending());
    gate.open();
    let (a, b) = (a.await.unwrap().unwrap(), b.await.unwrap().unwrap());
    assert_eq!(a[0].name, "a");
    assert_eq!(a, b, "the joined caller gets the same outline");
    assert_eq!(server.requested("textDocument/documentSymbol").len(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn document_symbols_answered_before_are_asked_again() {
    let h = harness(&[("mock", symbol_caps())]);
    let server = h.launcher.state("mock");
    let (doc, _) = h.open("a.mk", "abc");
    // Same text, another answer: jdtls reports Lombok members once its build has run.
    server.respond("textDocument/documentSymbol", one_symbol("a"));
    assert_eq!(h.mgr.document_symbols(doc).await.unwrap().unwrap()[0].name, "a");
    server.respond("textDocument/documentSymbol", one_symbol("b"));
    assert_eq!(h.mgr.document_symbols(doc).await.unwrap().unwrap()[0].name, "b");
    assert_eq!(server.requested("textDocument/documentSymbol").len(), 2);
}

#[tokio::test(flavor = "multi_thread")]
async fn document_symbols_after_an_edit_or_new_diagnostics_dont_join_the_earlier_request() {
    let h = harness(&[("mock", symbol_caps())]);
    let server = h.launcher.state("mock");
    let (doc, gate) = gated_symbols(&h, |_| one_symbol("a")).await;
    let path = h.root.join("a.mk");
    let asked = || server.requested("textDocument/documentSymbol").len();

    let mut first = std::pin::pin!(h.mgr.document_symbols(doc));
    assert!(futures::poll!(first.as_mut()).is_pending());
    eventually(|| gate.entered()).await;
    h.mgr.did_change(doc, 2, &[change(rng(0, 0, 0, 3), "xyz")], &|| "xyz".to_owned());
    let mut edited = std::pin::pin!(h.mgr.document_symbols(doc));
    assert!(futures::poll!(edited.as_mut()).is_pending());
    server
        .peer()
        .notify(
            "textDocument/publishDiagnostics",
            json!({ "uri": uri_of(&path), "diagnostics": [{
            "range": { "start": { "line": 0, "character": 0 }, "end": { "line": 0, "character": 1 } },
            "message": "rebuilt",
        }] }),
        )
        .unwrap();
    eventually(|| h.events.lock().iter().any(|e| matches!(e, IdeEvent::Diagnostics { .. }))).await;
    let rebuilt = h.mgr.document_symbols(doc);
    gate.open();
    let (a, b, c) = tokio::join!(first, edited, rebuilt);
    assert!(a.is_ok() && b.is_ok() && c.is_ok());
    assert_eq!(asked(), 3, "a new version, then a new analysis, each ask again");
}

#[tokio::test(flavor = "multi_thread")]
async fn empty_or_failed_document_symbols_are_asked_again() {
    let h = harness(&[("mock", symbol_caps())]);
    let server = h.launcher.state("mock");
    let (doc, _) = h.open("a.mk", "abc");
    let asked = || server.requested("textDocument/documentSymbol").len();
    server.respond("textDocument/documentSymbol", json!([]));
    assert_eq!(h.mgr.document_symbols(doc).await.unwrap(), Some(Vec::new()));
    server.errors.lock().insert("textDocument/documentSymbol".into(), (-32603, "busy".into()));
    assert!(h.mgr.document_symbols(doc).await.is_err());
    server.errors.lock().clear();
    server.respond("textDocument/documentSymbol", one_symbol("a"));
    assert_eq!(h.mgr.document_symbols(doc).await.unwrap().unwrap()[0].name, "a");
    assert_eq!(asked(), 3);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_caller_giving_up_leaves_the_shared_document_symbols_request_to_the_others() {
    let h = harness(&[("mock", symbol_caps())]);
    let server = h.launcher.state("mock");
    let (doc, gate) = gated_symbols(&h, |_| one_symbol("a")).await;
    let mut dropped = Box::pin(h.mgr.document_symbols(doc));
    assert!(futures::poll!(dropped.as_mut()).is_pending());
    eventually(|| gate.entered()).await;
    let mut kept = std::pin::pin!(h.mgr.document_symbols(doc));
    assert!(futures::poll!(kept.as_mut()).is_pending());
    drop(dropped);
    gate.open();
    assert_eq!(kept.await.unwrap().unwrap()[0].name, "a");
    assert_eq!(server.requested("textDocument/documentSymbol").len(), 1);
    assert!(server.notified("$/cancelRequest").is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn document_symbols_are_cancelled_when_every_caller_gives_up() {
    let h = harness(&[("mock", symbol_caps())]);
    let server = h.launcher.state("mock");
    let (doc, gate) = gated_symbols(&h, |_| one_symbol("a")).await;
    let mut a = Box::pin(h.mgr.document_symbols(doc));
    assert!(futures::poll!(a.as_mut()).is_pending());
    eventually(|| gate.entered()).await;
    let mut b = Box::pin(h.mgr.document_symbols(doc));
    assert!(futures::poll!(b.as_mut()).is_pending());
    drop((a, b));
    gate.open();
    eventually(|| !server.notified("$/cancelRequest").is_empty()).await;
    assert_eq!(server.requested("textDocument/documentSymbol").len(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_late_caller_asks_again_when_the_shared_document_symbols_request_fails() {
    let h = harness(&[("mock", symbol_caps())]);
    let server = h.launcher.state("mock");
    let (doc, gate) =
        gated_symbols(&h, |n| if n == 0 { json!({ "$error": [-32603, "busy"] }) } else { one_symbol("a") }).await;
    let mut first = std::pin::pin!(h.mgr.document_symbols(doc));
    assert!(futures::poll!(first.as_mut()).is_pending());
    eventually(|| gate.entered()).await;
    let mut late = std::pin::pin!(h.mgr.document_symbols(doc));
    assert!(futures::poll!(late.as_mut()).is_pending());
    gate.open();
    assert!(first.await.is_err());
    assert_eq!(late.await.unwrap().unwrap()[0].name, "a");
    assert_eq!(server.requested("textDocument/documentSymbol").len(), 2);
}

#[tokio::test(flavor = "multi_thread")]
async fn document_symbols_after_a_progress_end_dont_join_the_earlier_request() {
    let h = harness(&[("mock", symbol_caps())]);
    let server = h.launcher.state("mock");
    let (doc, gate) = gated_symbols(&h, |_| one_symbol("a")).await;
    let mut first = std::pin::pin!(h.mgr.document_symbols(doc));
    assert!(futures::poll!(first.as_mut()).is_pending());
    eventually(|| gate.entered()).await;
    // Indexing ran while the request was in flight: its answer may miss what was found.
    let peer = server.peer();
    peer.notify("$/progress", json!({ "token": 1, "value": { "kind": "begin", "title": "Indexing" } })).unwrap();
    h.wait_status("mock", ServerStatus::Busy).await;
    peer.notify("$/progress", json!({ "token": 1, "value": { "kind": "end" } })).unwrap();
    h.wait_status("mock", ServerStatus::Ready).await;
    let after = h.mgr.document_symbols(doc);
    gate.open();
    let (a, b) = tokio::join!(first, after);
    assert!(a.is_ok() && b.is_ok());
    assert_eq!(server.requested("textDocument/documentSymbol").len(), 2);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_late_caller_asks_again_only_within_its_own_timeout() {
    let h = harness(&[("mock", symbol_caps())]);
    let (doc, gate) = gated_symbols(&h, |_| one_symbol("a")).await;
    // The server doesn't answer until the shared request has timed out.
    let mut first = std::pin::pin!(h.mgr.document_symbols(doc));
    assert!(futures::poll!(first.as_mut()).is_pending());
    eventually(|| gate.entered()).await;
    let started = std::time::Instant::now();
    let (a, late) = tokio::join!(first, h.mgr.document_symbols(doc));
    let waited = started.elapsed();
    gate.open();
    assert!(a.is_err() && late.is_err());
    // Its own timeout is 10 s; a second full timeout after the shared one would take 20 s.
    assert!(waited < Duration::from_secs(15), "the late caller waited {waited:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn jdk_source_reuses_module_instead_of_starting_a_whole_project_import() {
    let h = harness_configured("java", "java", &[("java-analyzer", incremental_caps())], |cfg| {
        cfg.root_markers = vec!["pom.xml".into()];
    });
    // Probing the Java configuration registers a route without starting it.
    assert!(!h.mgr.java_served_by_jdtls(&h.root));
    let module = h.root.join("app");
    std::fs::create_dir(&module).unwrap();
    std::fs::write(module.join("pom.xml"), "<project/>").unwrap();
    let (main, _) = h.open("app/Main.java", "class Main {}");
    h.wait_status("java-analyzer", ServerStatus::Ready).await;

    let cache = tempfile::tempdir().unwrap();
    let source = DocId::next();
    h.mgr.did_open(source, &cache.path().join("ArrayList.java"), &h.lang, 1, "class ArrayList {}");
    assert_eq!(h.mgr.document_servers(source), h.mgr.document_servers(main));
    assert_eq!(h.launcher.state("java-analyzer").launches.load(Ordering::SeqCst), 1);
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn linked_maven_projects_side_by_side_share_one_java_analyzer() {
    // #9493: three independent Maven projects (no aggregator POM above them) linked in the
    // opened folder. Each would otherwise get its own server, and the others' classes
    // would resolve to library copies instead of workspace sources.
    for linked in [false, true] {
        let h = harness_configured("java", "java", &[("java-analyzer", incremental_caps())], |cfg| {
            cfg.root_markers = vec!["pom.xml".into()];
        });
        let mut files = vec![];
        for name in ["framework", "product", "app"] {
            let dir = h.root.join(name);
            std::fs::create_dir_all(dir.join("src")).unwrap();
            std::fs::write(dir.join("pom.xml"), "<project/>").unwrap();
            let file = dir.join("src/Main.java");
            std::fs::write(&file, "class Main {}").unwrap();
            files.push(file);
        }
        if linked {
            h.mgr.set_linked_build_roots(["framework", "product", "app"].map(|n| h.root.join(n)).to_vec());
        }
        for file in &files {
            h.mgr.did_open(DocId::next(), file, &h.lang, 1, "class Main {}");
        }
        let state = h.launcher.state("java-analyzer");
        let expected = if linked { 1 } else { 3 };
        eventually(|| state.requested("initialize").len() == expected).await;
        let roots: Vec<_> = state.requested("initialize").iter().map(|init| init["rootUri"].clone()).collect();
        if linked {
            assert_eq!(roots, vec![json!(uri_of(&h.root))]);
        } else {
            assert!(!roots.contains(&json!(uri_of(&h.root))), "{roots:?}");
        }
        assert_eq!(h.mgr.servers().len(), expected);
        h.mgr.shutdown_all().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn linking_maven_projects_replaces_their_own_java_analyzers() {
    let h = harness_configured("java", "java", &[("java-analyzer", incremental_caps())], |cfg| {
        cfg.root_markers = vec!["pom.xml".into()];
    });
    let dirs = ["app", "framework", "tools"].map(|n| h.root.join(n));
    let files = java_projects(&dirs, 3);
    let docs: Vec<_> = files.iter().map(|_| DocId::next()).collect();
    for (doc, file) in docs.iter().zip(&files) {
        h.mgr.did_open(*doc, file, &h.lang, 1, "class Main {}");
    }
    let state = h.launcher.state("java-analyzer");
    eventually(|| h.mgr.servers().iter().filter(|s| s.status == ServerStatus::Ready).count() == 3).await;
    // An edit that isn't saved.
    let edited = "class Main { int x; }";
    h.mgr.did_change(docs[0], 2, &[change(rng(0, 12, 0, 12), " int x; ")], &|| unreachable!());
    let roots = || {
        let mut roots: Vec<PathBuf> = h.mgr.servers().iter().map(|s| s.root.clone().into()).collect();
        roots.sort();
        roots
    };
    let id_of = |root: &Path| h.mgr.servers().iter().find(|s| *s.root == *root).map(|s| s.id);
    let tools = id_of(&dirs[2]);

    // One linked project has nobody to share with.
    h.mgr.set_linked_build_roots(dirs[..1].to_vec());
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(roots(), dirs);
    assert_eq!(state.requested("initialize").len(), 3);

    // The linked two move to one server with their unsaved text; the third keeps its own.
    h.mgr.set_linked_build_roots(dirs[..2].to_vec());
    eventually(|| roots() == [h.root.clone(), dirs[2].clone()]).await;
    eventually(|| notified_for(&state, &files[0], "textDocument/didOpen") == 2).await;
    eventually(|| notified_for(&state, &files[1], "textDocument/didOpen") == 2).await;
    let reopened = state.notified("textDocument/didOpen");
    let reopened = reopened.iter().rfind(|v| v["textDocument"]["uri"] == uri_of(&files[0])).unwrap();
    assert_eq!(reopened["textDocument"]["text"], edited);
    assert_eq!(notified_for(&state, &files[2], "textDocument/didOpen"), 1);
    assert_eq!(id_of(&dirs[2]), tools);

    // A project that joins later leaves the shared server running.
    let shared = id_of(&h.root);
    h.mgr.set_linked_build_roots(dirs.to_vec());
    eventually(|| roots() == [h.root.clone()]).await;
    eventually(|| notified_for(&state, &files[2], "textDocument/didOpen") == 2).await;
    assert_eq!(id_of(&h.root), shared);
    assert_eq!(notified_for(&state, &files[0], "textDocument/didOpen"), 2);

    // One that leaves gets its own; the others still share the running one.
    let started = state.requested("initialize").len();
    h.mgr.set_linked_build_roots(dirs[..2].to_vec());
    eventually(|| roots() == [h.root.clone(), dirs[2].clone()]).await;
    eventually(|| notified_for(&state, &files[2], "textDocument/didOpen") == 3).await;
    assert_eq!(id_of(&h.root), shared);
    assert_eq!(state.requested("initialize").len(), started + 1);
    assert_eq!(notified_for(&state, &files[0], "textDocument/didOpen"), 2);

    // Unlinked: each has its own again and nothing stays on the shared one.
    h.mgr.set_linked_build_roots(vec![]);
    eventually(|| roots() == dirs).await;
    eventually(|| files.iter().all(|f| notified_for(&state, f, "textDocument/didOpen") == 3)).await;
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_file_leaves_the_server_of_the_project_it_moved_out_of() {
    for entry in ["unlink", "marker added", "marker removed", "excluded", "content root"] {
        let h = harness_configured("java", "java", &[("java-analyzer", incremental_caps())], |cfg| {
            cfg.root_markers = vec!["pom.xml".into()];
        });
        let dirs = ["app", "framework", "tools"].map(|n| h.root.join(n));
        let poms = if matches!(entry, "marker added" | "content root") { 0 } else { 3 };
        let files = java_projects(&dirs, poms);
        if entry == "unlink" {
            h.mgr.set_linked_build_roots(dirs.to_vec());
        }
        let docs: Vec<_> = files.iter().map(|_| DocId::next()).collect();
        for (doc, file) in docs.iter().zip(&files) {
            h.mgr.did_open(*doc, file, &h.lang, 1, "class Main {}");
        }
        let started = if matches!(entry, "marker removed" | "excluded") { 3 } else { 1 };
        let ready = || h.mgr.servers().iter().filter(|s| s.status == ServerStatus::Ready).count();
        eventually(|| ready() == started).await;
        let state = h.launcher.state("java-analyzer");
        let old = h.mgr.document_servers(docs[2]);
        let others = [h.mgr.document_servers(docs[0]), h.mgr.document_servers(docs[1])];
        // An edit that isn't saved.
        h.mgr.did_change(docs[2], 2, &[change(rng(0, 12, 0, 12), " int x; ")], &|| unreachable!());
        // The servers of this test share one log: these come before what the next server gets.
        eventually(|| files.iter().all(|f| notified_for(&state, f, "textDocument/didOpen") == 1)).await;

        match entry {
            "unlink" => h.mgr.set_linked_build_roots(dirs[..2].to_vec()),
            "marker added" => std::fs::write(dirs[2].join("pom.xml"), "<project/>").unwrap(),
            "marker removed" => std::fs::remove_file(dirs[2].join("pom.xml")).unwrap(),
            "excluded" => h.mgr.set_java_build_exclusions(&["/tools".into()]),
            _ => h.mgr.set_content_roots(vec![dirs[2].clone()]),
        }
        h.mgr.reconfigure().await;
        eventually(|| ready() == started + 1).await;
        eventually(|| notified_for(&state, &files[2], "textDocument/didOpen") == 2).await;

        let now = h.mgr.document_servers(docs[2]);
        assert_eq!(now.len(), 1, "{entry}");
        assert_ne!(now, old, "{entry}");
        eventually(|| notified_for(&state, &files[2], "textDocument/didClose") == 1).await;
        let opened = state.notified("textDocument/didOpen");
        let opened = opened.iter().rfind(|v| v["textDocument"]["uri"] == uri_of(&files[2])).unwrap();
        assert_eq!(opened["textDocument"]["text"], "class Main { int x; }", "{entry}");
        // The other files stay where they were, on servers that keep running.
        assert_eq!([h.mgr.document_servers(docs[0]), h.mgr.document_servers(docs[1])], others, "{entry}");
        for file in &files[..2] {
            assert_eq!(notified_for(&state, file, "textDocument/didOpen"), 1, "{entry}");
            assert_eq!(notified_for(&state, file, "textDocument/didClose"), 0, "{entry}");
        }
        assert!(state.requested("shutdown").is_empty(), "{entry}");
        h.mgr.shutdown_all().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn linking_maven_projects_leaves_unrelated_java_analyzers_alone() {
    let h = harness_configured("java", "java", &[("java-analyzer", incremental_caps())], |cfg| {
        cfg.root_markers = vec!["pom.xml".into()];
    });
    let dirs = ["app", "framework", "stopped", "tools"].map(|n| h.root.join(n));
    let files = java_projects(&dirs, 4);
    for file in &files {
        h.mgr.did_open(DocId::next(), file, &h.lang, 1, "class Main {}");
    }
    // A library source: no project of its own, served by whichever server runs.
    let outside = tempfile::tempdir().unwrap();
    let library = ide_core::canonicalize(outside.path()).unwrap().join("Library.java");
    std::fs::write(&library, "class Library {}").unwrap();
    let ready = || h.mgr.servers().iter().filter(|s| s.status == ServerStatus::Ready).count();
    eventually(|| ready() == 4).await;
    let library_doc = DocId::next();
    h.mgr.did_open(library_doc, &library, &h.lang, 1, "class Library {}");
    let state = h.launcher.state("java-analyzer");
    let id_of = |root: &Path| h.mgr.servers().iter().find(|s| *s.root == *root).map(|s| s.id);
    assert_eq!(h.mgr.document_servers(library_doc), [id_of(&dirs[0]).unwrap()]);
    h.mgr.stop(id_of(&dirs[2]).unwrap()).await.unwrap();
    let tools = id_of(&dirs[3]);

    h.mgr.set_linked_build_roots(dirs[..2].to_vec());
    eventually(|| id_of(&h.root).is_some() && id_of(&dirs[0]).is_none() && id_of(&dirs[1]).is_none()).await;
    eventually(|| ready() == 2).await;
    h.mgr.reconfigure().await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    // Four, and the shared one: the stopped server stays down, the other keeps running.
    assert_eq!(state.requested("initialize").len(), 5);
    assert_eq!(id_of(&dirs[3]), tools);
    // The library source follows the project it was opened from.
    assert_eq!(h.mgr.document_servers(library_doc), [id_of(&h.root).unwrap()]);
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_shared_java_analyzer_with_only_library_sources_open_outlives_unlinking() {
    let h = harness_configured("java", "java", &[("java-analyzer", incremental_caps())], |cfg| {
        cfg.root_markers = vec!["pom.xml".into()];
    });
    let dirs = ["app", "framework"].map(|n| h.root.join(n));
    let files = java_projects(&dirs, 2);
    h.mgr.set_linked_build_roots(dirs.to_vec());
    let project_doc = DocId::next();
    h.mgr.did_open(project_doc, &files[0], &h.lang, 1, "class Main {}");
    eventually(|| h.mgr.servers().iter().any(|s| s.status == ServerStatus::Ready)).await;
    let outside = tempfile::tempdir().unwrap();
    let library = ide_core::canonicalize(outside.path()).unwrap().join("Library.java");
    std::fs::write(&library, "class Library {}").unwrap();
    let library_doc = DocId::next();
    h.mgr.did_open(library_doc, &library, &h.lang, 1, "class Library {}");
    h.mgr.did_close(project_doc);
    let server = h.mgr.document_servers(library_doc);

    h.mgr.set_linked_build_roots(vec![]);
    h.mgr.reconfigure().await;
    assert_eq!(h.mgr.document_servers(library_doc), server);
    assert!(h.launcher.state("java-analyzer").requested("shutdown").is_empty());
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn linking_a_maven_project_keeps_what_the_shared_java_analyzer_reported() {
    let h = harness_configured("java", "java", &[("java-analyzer", incremental_caps())], |cfg| {
        cfg.root_markers = vec!["pom.xml".into()];
    });
    let dirs = ["app", "framework", "tools"].map(|n| h.root.join(n));
    let files = java_projects(&dirs, 3);
    let ready = || h.mgr.servers().iter().filter(|s| s.status == ServerStatus::Ready).count();
    let state = h.launcher.state("java-analyzer");
    let file = files[2].clone();
    let publish = |peer: &Peer, message: &str| {
        let diagnostics =
            json!([{ "range": {"start":{"line":0,"character":0},"end":{"line":0,"character":5}}, "message": message }]);
        let params = json!({ "uri": uri_of(&file), "diagnostics": diagnostics });
        peer.notify("textDocument/publishDiagnostics", params).unwrap();
    };
    let reported = || {
        let events = h.events.lock();
        let last = events.iter().rev().find_map(|e| match e {
            IdeEvent::Diagnostics { path, items, .. } if **path == *file => {
                Some(items.iter().map(|d| d.message.clone()).collect::<Vec<_>>())
            }
            _ => None,
        });
        last.unwrap_or_default()
    };
    h.mgr.set_linked_build_roots(dirs[..2].to_vec());
    h.mgr.did_open(DocId::next(), &files[2], &h.lang, 1, "class Main {}");
    eventually(|| ready() == 1).await;
    publish(&state.peer(), "own");
    eventually(|| reported() == ["own"]).await;
    h.mgr.did_open(DocId::next(), &files[0], &h.lang, 1, "class Main {}");
    eventually(|| ready() == 2).await;
    // The shared server reports the file before its own server has stopped.
    publish(&state.peer(), "shared");
    eventually(|| reported() == ["shared"]).await;

    h.mgr.set_linked_build_roots(dirs.to_vec());
    eventually(|| ready() == 1 && h.mgr.servers().len() == 1).await;
    eventually(|| reported() == ["shared"]).await;
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn an_unlinked_projects_file_shows_only_what_its_own_java_analyzer_reports() {
    let h = harness_configured("java", "java", &[("java-analyzer", incremental_caps())], |cfg| {
        cfg.root_markers = vec!["pom.xml".into()];
    });
    let dirs = ["app", "framework", "tools"].map(|n| h.root.join(n));
    let files = java_projects(&dirs, 3);
    h.mgr.set_linked_build_roots(dirs.to_vec());
    let docs: Vec<_> = files.iter().map(|_| DocId::next()).collect();
    for (doc, file) in docs.iter().zip(&files) {
        h.mgr.did_open(*doc, file, &h.lang, 1, "class Main {}");
    }
    let ready = || h.mgr.servers().iter().filter(|s| s.status == ServerStatus::Ready).count();
    eventually(|| ready() == 1).await;
    let state = h.launcher.state("java-analyzer");
    let publish = |peer: &Peer, file: &Path, messages: &[&str]| {
        let range = json!({"start":{"line":0,"character":0},"end":{"line":0,"character":5}});
        let diagnostics: Vec<_> = messages.iter().map(|m| json!({ "range": range, "message": m })).collect();
        let params = json!({ "uri": uri_of(file), "diagnostics": diagnostics });
        peer.notify("textDocument/publishDiagnostics", params).unwrap();
    };
    let shown = |file: &Path| shown(&h, file, "java-analyzer");
    let only = |message: &str| Some(vec![message.to_owned()]);
    let shared = state.peer();
    let shared_id = h.mgr.servers()[0].id;
    for file in &files {
        publish(&shared, file, &["shared"]);
    }
    eventually(|| files.iter().all(|f| shown(f) == only("shared"))).await;

    h.mgr.set_linked_build_roots(dirs[..2].to_vec());
    eventually(|| ready() == 2 && h.mgr.document_servers(docs[2]).len() == 1).await;
    eventually(|| shown(&files[2]) == Some(vec![])).await;
    publish(&state.peer(), &files[2], &["own"]);
    eventually(|| shown(&files[2]) == only("own")).await;

    // Late reports: the answer to `didClose`, then the analysis that was running.
    // Closing and opening the file does not let them in.
    h.mgr.did_close(docs[2]);
    let reopened = DocId::next();
    h.mgr.did_open(reopened, &files[2], &h.lang, 1, "class Main {}");
    assert_eq!(h.mgr.document_servers(reopened).len(), 1);
    let hold = h.mgr.hold_notifications(shared_id).unwrap();
    hold.open();
    for (n, late) in [&[][..], &["shared"]].into_iter().enumerate() {
        publish(&shared, &files[2], late);
        eventually(|| hold.handled() == n + 1).await;
        assert_eq!(shown(&files[2]), only("own"));
    }
    // As when the UI reloads.
    h.mgr.resend_diagnostics();
    assert_eq!(files.iter().map(|f| shown(f)).collect::<Vec<_>>(), [only("shared"), only("shared"), only("own")]);
    h.mgr.stop(shared_id).await.unwrap();
    assert_eq!(files.iter().map(|f| shown(f)).collect::<Vec<_>>(), [Some(vec![]), Some(vec![]), only("own")]);
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_file_joining_a_java_analyzer_brings_back_no_old_problems_of_others() {
    let h = harness_configured("java", "java", &[("java-analyzer", incremental_caps())], |cfg| {
        cfg.root_markers = vec!["pom.xml".into()];
    });
    let dirs = ["app", "framework", "joining", "tools"].map(|n| h.root.join(n));
    let files = java_projects(&dirs, 4);
    h.mgr.set_linked_build_roots(dirs[..2].to_vec());
    let ready = || h.mgr.servers().iter().filter(|s| s.status == ServerStatus::Ready).count();
    let state = h.launcher.state("java-analyzer");
    let publish = |peer: &Peer, message: &str| {
        let range = json!({"start":{"line":0,"character":0},"end":{"line":0,"character":5}});
        let diagnostics = json!([{ "range": range, "message": message }]);
        peer.notify("textDocument/publishDiagnostics", json!({ "uri": uri_of(&files[3]), "diagnostics": diagnostics }))
            .unwrap();
    };
    let shown = |message: &str| shown(&h, &files[3], "java-analyzer") == Some(vec![message.to_owned()]);
    h.mgr.did_open(DocId::next(), &files[0], &h.lang, 1, "class Main {}");
    eventually(|| ready() == 1).await;
    publish(&state.peer(), "old");
    eventually(|| shown("old")).await;
    let joining = DocId::next();
    h.mgr.did_open(joining, &files[2], &h.lang, 1, "class Main {}");
    eventually(|| ready() == 2).await;
    h.mgr.did_open(DocId::next(), &files[3], &h.lang, 1, "class Main {}");
    eventually(|| ready() == 3).await;
    publish(&state.peer(), "own");
    eventually(|| shown("own")).await;

    std::fs::remove_file(dirs[2].join("pom.xml")).unwrap();
    h.mgr.reconfigure().await;
    let shared = h.mgr.servers().iter().find(|s| *s.root == *h.root).unwrap().id;
    assert_eq!(h.mgr.document_servers(joining), [shared]);
    assert!(shown("own"));
    h.mgr.shutdown_all().await;
}

/// A server that turns out to be missing reconciles the open files beside `reconfigure`.
#[tokio::test(flavor = "multi_thread")]
async fn a_file_moving_back_while_it_leaves_keeps_a_server() {
    let languages: [MockLanguage; 3] = [
        ("java", "java", &[("java-analyzer", incremental_caps())]),
        ("other", "other", &[]),
        ("ghost", "ghost", &[("ghost", json!({}))]),
    ];
    let h = harness_languages(&languages, |cfg| cfg.root_markers = vec!["pom.xml".into()]);
    h.launcher.state("ghost").missing.store(true, Ordering::SeqCst);
    let module = h.root.join("module");
    std::fs::create_dir_all(&module).unwrap();
    // The files are looked at in any order: with this many, some other file follows a Java one.
    let docs: Arc<Vec<DocId>> = Arc::new((0..8).map(|_| DocId::next()).collect());
    for (n, doc) in docs.iter().enumerate() {
        h.mgr.did_open(*doc, &module.join(format!("Main{n}.java")), &h.lang, 1, "");
    }
    h.wait_status("java-analyzer", ServerStatus::Ready).await;
    let at_root = h.mgr.document_servers(docs[0]);
    for n in 0..32 {
        h.mgr.did_open(DocId::next(), &h.root.join(format!("{n}.other")), &LanguageId::new("other"), 1, "");
    }
    // Pauses the first pass once it has seen a Java file, with all of them on both servers.
    let gate = Arc::new(Gate::default());
    let seen = std::sync::atomic::AtomicBool::new(false);
    let paused = std::sync::atomic::AtomicBool::new(false);
    h.mgr.set_servers_hook(Box::new({
        let (mgr, gate, docs) = (Arc::downgrade(&h.mgr), gate.clone(), docs.clone());
        move |language, defined| {
            let on_both =
                || mgr.upgrade().is_some_and(|mgr| docs.iter().all(|doc| mgr.document_servers(*doc).len() == 2));
            match language.as_str() {
                "java" if on_both() => seen.store(true, Ordering::SeqCst),
                "other" if seen.load(Ordering::SeqCst) && !paused.swap(true, Ordering::SeqCst) => gate.hold(),
                _ => {}
            }
            defined.to_vec()
        }
    }));
    std::fs::write(module.join("pom.xml"), "<project/>").unwrap();
    h.mgr.did_open(DocId::next(), &h.root.join("a.ghost"), &LanguageId::new("ghost"), 1, "");
    eventually(|| gate.entered()).await;
    std::fs::remove_file(module.join("pom.xml")).unwrap();
    let mut back = tokio::spawn({
        let mgr = h.mgr.clone();
        async move { mgr.reconfigure().await }
    });
    // It waits for the first pass, or it has run in the middle of it.
    let early = tokio::time::timeout(Duration::from_millis(500), &mut back).await.is_ok();
    gate.open();
    if !early {
        back.await.unwrap();
    }
    tokio::time::sleep(Duration::from_millis(200)).await;
    for doc in docs.iter() {
        assert_eq!(h.mgr.document_servers(*doc), at_root);
    }
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_file_back_on_a_restarted_java_analyzer_is_pulled_at_once() {
    let mut caps = incremental_caps();
    caps["diagnosticProvider"] = json!({ "interFileDependencies": false, "workspaceDiagnostics": false });
    let h = harness_configured("java", "java", &[("java-analyzer", caps)], |cfg| {
        cfg.root_markers = vec!["pom.xml".into()];
    });
    let dirs = ["app", "framework", "tools"].map(|n| h.root.join(n));
    let files = java_projects(&dirs, 3);
    h.mgr.set_linked_build_roots(dirs.to_vec());
    let docs = [DocId::next(), DocId::next()];
    h.mgr.did_open(docs[0], &files[0], &h.lang, 1, "class Main {}");
    h.mgr.did_open(docs[1], &files[2], &h.lang, 1, "class Main {}");
    let ready = || h.mgr.servers().iter().filter(|s| s.status == ServerStatus::Ready).count();
    eventually(|| ready() == 1).await;
    let shared = h.mgr.document_servers(docs[1]);
    let state = h.launcher.state("java-analyzer");
    let pulls = || {
        let asked = state.requested("textDocument/diagnostic");
        asked.iter().filter(|v| v["textDocument"]["uri"] == uri_of(&files[2])).count()
    };
    eventually(|| pulls() == 1).await;
    h.mgr.set_linked_build_roots(dirs[..2].to_vec());
    eventually(|| pulls() == 2).await;

    // Linked again while the shared server restarts.
    let gate = Arc::new(Gate::default());
    *state.initialize_gate.lock() = Some(gate.clone());
    let restart = tokio::spawn({
        let (mgr, id) = (h.mgr.clone(), shared[0]);
        async move { mgr.restart(id).await }
    });
    eventually(|| gate.entered()).await;
    h.mgr.set_linked_build_roots(dirs.to_vec());
    eventually(|| h.mgr.document_servers(docs[1]) == shared).await;
    gate.open();
    restart.await.unwrap().unwrap();
    eventually(|| pulls() == 3).await;
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_file_back_on_the_shared_java_analyzer_is_unchecked_until_it_reports() {
    let h = harness_configured("java", "java", &[("java-analyzer", incremental_caps())], |cfg| {
        cfg.root_markers = vec!["pom.xml".into()];
    });
    let dirs = ["app", "framework", "tools"].map(|n| h.root.join(n));
    let files = java_projects(&dirs, 3);
    h.mgr.set_linked_build_roots(dirs.to_vec());
    let doc = DocId::next();
    h.mgr.did_open(doc, &files[2], &h.lang, 1, "class Main {}");
    let ready = || h.mgr.servers().iter().filter(|s| s.status == ServerStatus::Ready).count();
    eventually(|| ready() == 1).await;
    let shared = h.mgr.document_servers(doc);
    h.mgr.did_change(doc, 2, &[change(rng(0, 12, 0, 12), " int x; ")], &|| unreachable!());
    let state = h.launcher.state("java-analyzer");
    let report = json!({ "uri": uri_of(&files[2]), "version": 2, "diagnostics": [] });
    let peer = state.peer();
    peer.notify("textDocument/publishDiagnostics", report.clone()).unwrap();
    let check = async |wait: u64| {
        let (wait, cancel) = (Duration::from_millis(wait), CancellationToken::new());
        h.mgr.check_document(doc, None, wait, &cancel).await.unwrap().servers[0].incomplete
    };
    assert!(!check(5000).await);
    h.mgr.set_linked_build_roots(dirs[..2].to_vec());
    eventually(|| ready() == 2 && h.mgr.document_servers(doc).len() == 1).await;
    h.mgr.set_linked_build_roots(dirs.to_vec());
    eventually(|| h.mgr.servers().len() == 1 && h.mgr.document_servers(doc) == shared).await;

    assert!(check(300).await);
    peer.notify("textDocument/publishDiagnostics", report).unwrap();
    assert!(!check(5000).await);
    h.mgr.shutdown_all().await;
}

/// With the shipped definitions, where YAML joins java-analyzer.
#[tokio::test(flavor = "multi_thread")]
async fn unlinking_a_project_with_only_its_files_open_keeps_the_shared_java_analyzer() {
    let dir = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(dir.path()).unwrap();
    let dirs = ["app", "framework", "tools"].map(|n| root.join(n));
    let files = java_projects(&dirs, 3);
    let launcher = Arc::new(MockLauncher::default());
    let java = launcher.state("java-analyzer");
    *java.caps.lock() = incremental_caps();
    let registry = Arc::new(LanguageRegistry::load(None).unwrap());
    let mgr = LspManager::with_launcher(root.clone(), registry, Arc::new(|_| {}), launcher);
    mgr.set_linked_build_roots(dirs.to_vec());
    let yaml = dirs[2].join("src/application.yml");
    std::fs::write(&yaml, "server:\n").unwrap();
    for (path, language, text) in [(&files[2], "java", "class Main {}"), (&yaml, "yaml", "server:\n")] {
        mgr.did_open(DocId::next(), path, &LanguageId::new(language), 1, text);
        eventually(|| notified_for(&java, path, "textDocument/didOpen") == 1).await;
    }
    mgr.set_linked_build_roots(dirs[..2].to_vec());
    for path in [&files[2], &yaml] {
        eventually(|| notified_for(&java, path, "textDocument/didOpen") == 2).await;
        eventually(|| notified_for(&java, path, "textDocument/didClose") == 1).await;
    }
    mgr.reconfigure().await;
    let roots = mgr.servers().into_iter().filter(|s| s.name == "java-analyzer").map(|s| s.root.to_path_buf());
    assert_eq!(roots.collect::<Vec<_>>(), [root, dirs[2].clone()]);
    assert!(java.requested("shutdown").is_empty());
    mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_jdtls_whose_last_file_moved_to_another_stops() {
    let h = harness_configured("java", "java", &[("jdtls", incremental_caps())], |cfg| cfg.fallback = true);
    let module = h.root.join("module");
    let files = java_projects(std::slice::from_ref(&module), 0);
    let doc = DocId::next();
    h.mgr.did_open(doc, &files[0], &h.lang, 1, "class Main {}");
    h.wait_status("jdtls", ServerStatus::Ready).await;
    let former = h.mgr.document_servers(doc);

    h.mgr.set_content_roots(vec![module.clone()]);
    h.mgr.reconfigure().await;
    let servers = h.mgr.servers();
    assert_eq!(servers.iter().map(|s| s.root.to_path_buf()).collect::<Vec<_>>(), [module]);
    assert_eq!(h.mgr.document_servers(doc), [servers[0].id]);
    assert_ne!(h.mgr.document_servers(doc), former);
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_classpath_request_waits_for_the_java_analyzer_that_takes_over() {
    let h = harness_configured("java", "java", &[("java-analyzer", incremental_caps())], |cfg| {
        cfg.root_markers = vec!["pom.xml".into()];
    });
    let dirs = ["app", "framework"].map(|n| h.root.join(n));
    let files = java_projects(&dirs, 2);
    let state = h.launcher.state("java-analyzer");
    state.respond("java-analyzer/projectClasspath", json!({ "classPaths": ["/classes"] }));
    let gate = Arc::new(Gate::default());
    *state.initialize_gate.lock() = Some(gate.clone());
    let query = tokio::spawn({
        let (mgr, file) = (h.mgr.clone(), files[0].clone());
        async move { mgr.java_server_classpath(&file, false, &Default::default()).await }
    });
    eventually(|| gate.entered()).await;
    h.mgr.set_linked_build_roots(dirs.to_vec());
    eventually(|| !h.mgr.servers().iter().any(|s| *s.root == *dirs[0])).await;
    gate.open();
    let found = tokio::time::timeout(Duration::from_secs(10), query).await.unwrap().unwrap().unwrap();
    assert_eq!(found.unwrap().classpath.class_paths, ["/classes"]);
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_classpath_request_answers_nothing_when_the_server_has_no_module_for_the_path() {
    let h = harness_configured("java", "java", &[("java-analyzer", incremental_caps())], |cfg| {
        cfg.root_markers = vec!["pom.xml".into()];
    });
    let module = h.root.join("service-a-boot");
    java_projects(std::slice::from_ref(&module), 1);
    let state = h.launcher.state("java-analyzer");
    let message = format!("{} does not belong to any module of the project", module.display());
    state.errors.lock().insert("java-analyzer/projectClasspath".into(), (-32803, message));
    let found = h.mgr.java_server_classpath(&module, false, &Default::default()).await.unwrap();
    assert_eq!(state.requested("java-analyzer/projectClasspath").len(), 1);
    assert_eq!(found, None);
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_classpath_request_ends_when_the_opened_folder_is_gone() {
    let h = harness_configured("java", "java", &[("java-analyzer", incremental_caps())], |cfg| {
        cfg.root_markers = vec!["pom.xml".into()];
    });
    std::fs::remove_dir_all(&h.root).unwrap();
    let cancel = ide_core::CancellationToken::new();
    let query = tokio::spawn({
        let (mgr, file, cancel) = (h.mgr.clone(), h.root.join("Main.java"), cancel.clone());
        async move { mgr.java_server_classpath(&file, false, &cancel).await }
    });
    let found = tokio::time::timeout(Duration::from_secs(5), query).await;
    cancel.cancel();
    assert_eq!(found.expect("still waiting").unwrap().unwrap(), None);
}

#[tokio::test(flavor = "multi_thread")]
async fn debug_uses_jdtls_when_linking_replaces_a_missing_java_analyzer() {
    let servers = [("java-analyzer", incremental_caps()), ("jdtls", incremental_caps())];
    let h = harness_configured("java", "java", &servers, |cfg| {
        cfg.root_markers = vec!["pom.xml".into()];
        cfg.fallback = cfg.name == "jdtls";
    });
    let dirs = ["app", "framework"].map(|n| h.root.join(n));
    let files = java_projects(&dirs, 2);
    let state = h.launcher.state("java-analyzer");
    state.missing.store(true, Ordering::SeqCst);
    let gate = Arc::new(Gate::default());
    *state.launch_gate.lock() = Some(gate.clone());
    let debug = tokio::spawn({
        let (mgr, file) = (h.mgr.clone(), files[0].clone());
        async move { mgr.java_debug_uses_analyzer(&file).await }
    });
    eventually(|| gate.entered()).await;
    h.mgr.set_linked_build_roots(dirs.to_vec());
    let uses_analyzer = tokio::time::timeout(Duration::from_secs(10), debug).await;
    gate.open();
    assert!(!uses_analyzer.unwrap().unwrap().unwrap());
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn restarting_a_java_analyzer_that_linking_replaces_is_not_a_failure() {
    let h = harness_configured("java", "java", &[("java-analyzer", incremental_caps())], |cfg| {
        cfg.root_markers = vec!["pom.xml".into()];
    });
    let dirs = ["app", "framework"].map(|n| h.root.join(n));
    let files = java_projects(&dirs, 2);
    h.mgr.did_open(DocId::next(), &files[0], &h.lang, 1, "class Main {}");
    eventually(|| h.mgr.servers().iter().any(|s| s.status == ServerStatus::Ready)).await;
    let gate = Arc::new(Gate::default());
    *h.launcher.state("java-analyzer").initialize_gate.lock() = Some(gate.clone());
    let own = h.mgr.servers()[0].id;
    let restart = tokio::spawn({
        let mgr = h.mgr.clone();
        async move { mgr.restart(own).await }
    });
    eventually(|| gate.entered()).await;
    h.mgr.set_linked_build_roots(dirs.to_vec());
    eventually(|| !h.mgr.servers().iter().any(|s| s.id == own)).await;
    gate.open();
    tokio::time::timeout(Duration::from_secs(10), restart).await.unwrap().unwrap().unwrap();
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn restarting_a_java_analyzer_whose_folder_goes_away_is_a_failure() {
    let h = harness_configured("java", "java", &[("java-analyzer", incremental_caps())], |cfg| {
        cfg.root_markers = vec!["pom.xml".into()];
    });
    let dir = h.root.join("app");
    let files = java_projects(std::slice::from_ref(&dir), 1);
    h.mgr.did_open(DocId::next(), &files[0], &h.lang, 1, "class Main {}");
    eventually(|| h.mgr.servers().iter().any(|s| s.status == ServerStatus::Ready)).await;
    let state = h.launcher.state("java-analyzer");
    let gate = Arc::new(Gate::default());
    *state.initialize_gate.lock() = Some(gate.clone());
    let own = h.mgr.servers()[0].id;
    let restart = tokio::spawn({
        let mgr = h.mgr.clone();
        async move { mgr.restart(own).await }
    });
    eventually(|| gate.entered()).await;
    std::fs::remove_dir_all(&dir).unwrap();
    state.peer.lock().take().unwrap().kill();
    let restarted = tokio::time::timeout(Duration::from_secs(10), restart).await;
    gate.open();
    assert!(restarted.unwrap().unwrap().is_err());
    assert!(!h.mgr.servers().iter().any(|s| s.id == own));
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn unlinking_a_workspace_member_keeps_the_members_own_java_analyzers() {
    // Members are content roots: linked or not, each is served from its own folder.
    let h = harness_configured("java", "java", &[("java-analyzer", incremental_caps())], |cfg| {
        cfg.root_markers = vec!["pom.xml".into(), "build.xml".into()];
    });
    let members = ["a", "b"].map(|n| h.root.join(n));
    let files = java_projects(&members, 0);
    h.mgr.set_content_roots(members.to_vec());
    h.mgr.set_linked_build_roots(members.to_vec());
    for file in &files {
        h.mgr.did_open(DocId::next(), file, &h.lang, 1, "class Main {}");
    }
    let state = h.launcher.state("java-analyzer");
    eventually(|| state.requested("initialize").len() == 2).await;
    h.mgr.set_linked_build_roots(members[..1].to_vec());
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(state.requested("initialize").len(), 2);
    assert!(state.requested("shutdown").is_empty());
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn linking_another_maven_project_keeps_the_opened_projects_java_analyzer() {
    // The opened folder is a Maven project itself: its server already imports the ones inside.
    let h = harness_configured("java", "java", &[("java-analyzer", incremental_caps())], |cfg| {
        cfg.root_markers = vec!["pom.xml".into()];
    });
    let dirs = [h.root.clone(), h.root.join("a"), h.root.join("b")];
    let files = java_projects(&dirs, 3);
    h.mgr.set_linked_build_roots(dirs[..2].to_vec());
    h.mgr.did_open(DocId::next(), &files[0], &h.lang, 1, "class Main {}");
    let state = h.launcher.state("java-analyzer");
    eventually(|| state.requested("initialize").len() == 1).await;
    h.mgr.set_linked_build_roots(dirs.to_vec());
    tokio::time::sleep(Duration::from_millis(300)).await;
    h.mgr.set_linked_build_roots(dirs[..2].to_vec());
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(state.requested("initialize").len(), 1);
    assert!(state.requested("shutdown").is_empty());
    h.mgr.shutdown_all().await;
}

/// Two workspace projects with a `Main.java`; those in `poms` have a `pom.xml`, the others a `build.xml`.
fn java_projects(dirs: &[PathBuf], poms: usize) -> Vec<PathBuf> {
    let mut files = vec![];
    for (i, dir) in dirs.iter().enumerate() {
        std::fs::create_dir_all(dir.join("src")).unwrap();
        let marker = if i < poms { "pom.xml" } else { "build.xml" };
        std::fs::write(dir.join(marker), "<project/>").unwrap();
        let file = dir.join("src/Main.java");
        std::fs::write(&file, "class Main {}").unwrap();
        files.push(file);
    }
    files
}

fn folder_uris(init: &Value) -> Vec<Value> {
    init["workspaceFolders"].as_array().unwrap().iter().map(|f| f["uri"].clone()).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn java_analyzer_imports_independent_builds_below_a_maven_root() {
    let h = harness_configured("java", "java", &[("java-analyzer", incremental_caps())], |cfg| {
        cfg.root_markers = vec!["pom.xml".into(), "settings.gradle.kts".into()];
    });
    let write = |name: &str, text: &str| {
        let path = h.root.join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    };
    write(
        "pom.xml",
        r#"<project xmlns="http://maven.apache.org/POM/4.0.0"><modules><module>./app</module></modules></project>"#,
    );
    write("app/pom.xml", "<project><modules><module>core</module></modules></project>");
    write("app/core/pom.xml", "<project/>");
    write("tools/pom.xml", "<project><subprojects><subproject>cli</subproject></subprojects></project>");
    write("tools/cli/pom.xml", "<project/>");
    write("unlinked/settings.gradle", "");
    write("sub-project/settings.gradle.kts", "");
    write("sub-project/lib/build.gradle.kts", "");
    write("scratch/settings.gradle", "");
    write("target/pom.xml", "<project/>");
    write("checkout/.git", "gitdir: ../.git/worktrees/checkout");
    write("checkout/pom.xml", "<project/>");
    write(".gitignore", "ignored/\n");
    write("ignored/pom.xml", "<project/>");
    h.mgr.set_java_build_exclusions(&["/scratch".into()]);
    h.mgr.set_linked_build_roots(vec![h.root.join("sub-project")]);
    for file in ["app/src/Main.java", "sub-project/src/Main.java"] {
        write(file, "class Main {}");
        h.mgr.did_open(DocId::next(), &h.root.join(file), &h.lang, 1, "class Main {}");
    }
    let state = h.launcher.state("java-analyzer");
    eventually(|| !state.requested("initialize").is_empty()).await;
    let init = &state.requested("initialize")[0];
    assert_eq!(h.mgr.servers().len(), 1);
    assert_eq!(init["rootUri"], json!(uri_of(&h.root)));
    assert_eq!(
        folder_uris(init),
        [json!(uri_of(&h.root)), json!(uri_of(&h.root.join("sub-project"))), json!(uri_of(&h.root.join("tools")))]
    );
    let folders: Value = state.peer().request("workspace/workspaceFolders", Value::Null, None).await.unwrap();
    assert_eq!(folders, init["workspaceFolders"]);
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn workspace_members_with_maven_projects_share_one_java_analyzer() {
    // #8224: a workspace window whose members are Maven projects, here outside the window's
    // folder. Each member would otherwise get its own server, and classes from another member
    // would resolve to library copies instead of workspace sources.
    for (poms, shared) in [(2, true), (1, false), (0, false)] {
        let h = harness_configured("java", "java", &[("java-analyzer", incremental_caps())], |cfg| {
            cfg.root_markers = vec!["pom.xml".into(), "build.xml".into()];
        });
        let outside = tempfile::tempdir().unwrap();
        let outside = ide_core::canonicalize(outside.path()).unwrap();
        let members = vec![outside.join("app"), outside.join("framework")];
        let files = java_projects(&members, poms);
        h.mgr.set_content_roots(members.clone());
        h.mgr.set_java_workspace_projects(members.clone());
        for file in &files {
            h.mgr.did_open(DocId::next(), file, &h.lang, 1, "class Main {}");
        }
        let state = h.launcher.state("java-analyzer");
        let expected = if shared { 1 } else { 2 };
        eventually(|| state.requested("initialize").len() == expected).await;
        let inits = state.requested("initialize");
        if shared {
            assert_eq!(inits[0]["rootUri"], json!(uri_of(&h.root)));
            assert_eq!(folder_uris(&inits[0]), members.iter().map(|m| json!(uri_of(m))).collect::<Vec<_>>());
        } else {
            let roots: Vec<_> = inits.iter().map(|init| init["rootUri"].clone()).collect();
            assert!(!roots.contains(&json!(uri_of(&h.root))), "{roots:?}");
        }
        assert_eq!(h.mgr.servers().len(), expected);
        h.mgr.shutdown_all().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn an_attached_workspace_shares_one_java_analyzer_with_the_opened_project() {
    // The opened project is the first member, another project is attached beside it.
    let h = harness_configured("java", "java", &[("java-analyzer", incremental_caps())], |cfg| {
        cfg.root_markers = vec!["pom.xml".into()];
    });
    let outside = tempfile::tempdir().unwrap();
    let other = ide_core::canonicalize(outside.path()).unwrap().join("lib");
    let root = ide_core::canonicalize(&h.root).unwrap();
    let files = java_projects(&[root.clone(), other.clone()], 2);
    h.mgr.set_content_roots(vec![other.clone()]);
    h.mgr.set_linked_build_roots(vec![root.clone(), other.clone()]);
    h.mgr.set_java_workspace_projects(vec![root.clone(), other.clone()]);
    for file in &files {
        h.mgr.did_open(DocId::next(), file, &h.lang, 1, "class Main {}");
    }
    let state = h.launcher.state("java-analyzer");
    eventually(|| state.requested("initialize").len() == 1).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    let inits = state.requested("initialize");
    assert_eq!(inits.len(), 1);
    assert_eq!(inits[0]["rootUri"], json!(uri_of(&h.root)));
    let mut expected = vec![json!(uri_of(&root)), json!(uri_of(&other))];
    expected.sort_by_key(|uri| uri.to_string());
    assert_eq!(folder_uris(&inits[0]), expected);
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_member_gaining_a_pom_moves_open_files_to_the_shared_java_analyzer() {
    // The running servers get their workspace folders only at start: a member that becomes a
    // Maven project restarts them, and the open files reattach to the shared one.
    let h = harness_configured("java", "java", &[("java-analyzer", incremental_caps())], |cfg| {
        cfg.root_markers = vec!["pom.xml".into(), "build.xml".into()];
    });
    let outside = tempfile::tempdir().unwrap();
    let outside = ide_core::canonicalize(outside.path()).unwrap();
    let members = vec![outside.join("app"), outside.join("framework")];
    let files = java_projects(&members, 1);
    h.mgr.set_content_roots(members.clone());
    h.mgr.set_java_workspace_projects(members.clone());
    for file in &files {
        h.mgr.did_open(DocId::next(), file, &h.lang, 1, "class Main {}");
    }
    let state = h.launcher.state("java-analyzer");
    eventually(|| state.requested("initialize").len() == 2).await;

    // A change elsewhere keeps the servers.
    h.mgr.java_build_files_changed(&[outside.join("framework/src/Main.java")]);
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(h.mgr.servers().len(), 2);

    let pom = outside.join("framework/pom.xml");
    std::fs::write(&pom, "<project/>").unwrap();
    h.mgr.java_build_files_changed(std::slice::from_ref(&pom));
    eventually(|| state.requested("initialize").len() == 3).await;
    eventually(|| h.mgr.servers().len() == 1).await;
    let init = state.requested("initialize").pop().unwrap();
    assert_eq!(init["rootUri"], json!(uri_of(&h.root)));
    assert_eq!(folder_uris(&init), members.iter().map(|m| json!(uri_of(m))).collect::<Vec<_>>());
    // Each open file is opened again, on the shared server.
    for file in &files {
        eventually(|| notified_for(&state, file, "textDocument/didOpen") == 2).await;
    }

    // Removing it splits them again.
    std::fs::remove_file(&pom).unwrap();
    h.mgr.java_build_files_changed(&[pom]);
    eventually(|| h.mgr.servers().len() == 2).await;
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_member_folder_created_after_opening_joins_the_shared_java_analyzer() {
    let h = harness_configured("java", "java", &[("java-analyzer", incremental_caps())], |cfg| {
        cfg.root_markers = vec!["pom.xml".into()];
    });
    let outside = tempfile::tempdir().unwrap();
    let outside = ide_core::canonicalize(outside.path()).unwrap();
    let members = vec![outside.join("app"), outside.join("framework")];
    let files = java_projects(&members[..1], 1);
    h.mgr.set_content_roots(members.clone());
    // `framework` doesn't exist yet.
    h.mgr.set_java_workspace_projects(members.clone());
    h.mgr.did_open(DocId::next(), &files[0], &h.lang, 1, "class Main {}");
    let state = h.launcher.state("java-analyzer");
    eventually(|| state.requested("initialize").len() == 1).await;
    assert_eq!(state.requested("initialize")[0]["rootUri"], json!(uri_of(&members[0])));

    java_projects(&members[1..], 1);
    h.mgr.java_build_files_changed(&[members[1].join("pom.xml")]);
    eventually(|| state.requested("initialize").len() == 2).await;
    let init = state.requested("initialize").pop().unwrap();
    assert_eq!(init["rootUri"], json!(uri_of(&h.root)));
    assert_eq!(folder_uris(&init), members.iter().map(|m| json!(uri_of(m))).collect::<Vec<_>>());
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_nested_non_maven_workspace_member_keeps_its_own_java_analyzer() {
    let h = harness_configured("java", "java", &[("java-analyzer", incremental_caps())], |cfg| {
        cfg.root_markers = vec!["pom.xml".into(), "build.xml".into()];
    });
    let outside = tempfile::tempdir().unwrap();
    let outside = ide_core::canonicalize(outside.path()).unwrap();
    let members = vec![outside.join("app"), outside.join("lib"), outside.join("app/nested")];
    let files = java_projects(&members, 2);
    h.mgr.set_content_roots(members.clone());
    h.mgr.set_java_workspace_projects(members.clone());
    for file in &files {
        h.mgr.did_open(DocId::next(), file, &h.lang, 1, "class Main {}");
    }
    let state = h.launcher.state("java-analyzer");
    eventually(|| state.requested("initialize").len() == 2).await;
    let inits = state.requested("initialize");
    let shared = inits.iter().find(|init| init["rootUri"] == uri_of(&h.root)).unwrap();
    assert_eq!(folder_uris(shared), [json!(uri_of(&members[0])), json!(uri_of(&members[1]))]);
    assert!(inits.iter().any(|init| init["rootUri"] == uri_of(&members[2])));
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_gradle_primary_keeps_its_analyzer_when_attached_maven_members_share_one() {
    let h = harness_configured("java", "java", &[("java-analyzer", incremental_caps())], |cfg| {
        cfg.root_markers = vec!["pom.xml".into(), "build.gradle".into()];
    });
    let outside = tempfile::tempdir().unwrap();
    let outside = ide_core::canonicalize(outside.path()).unwrap();
    let members = vec![outside.join("maven-a"), outside.join("maven-b"), h.root.clone()];
    let files = java_projects(&members, 2);
    std::fs::write(h.root.join("build.gradle"), "plugins { id 'java' }").unwrap();
    h.mgr.set_content_roots(members[..2].to_vec());
    h.mgr.set_java_workspace_projects(members.clone());
    let docs: Vec<_> = files
        .iter()
        .map(|file| {
            let doc = DocId::next();
            h.mgr.did_open(doc, file, &h.lang, 1, "class Main {}");
            doc
        })
        .collect();
    assert_eq!(h.mgr.document_servers(docs[0]).len(), 1);
    assert_eq!(h.mgr.document_servers(docs[0]), h.mgr.document_servers(docs[1]));
    assert_eq!(h.mgr.document_servers(docs[2]).len(), 1);
    assert_ne!(h.mgr.document_servers(docs[0]), h.mgr.document_servers(docs[2]));

    let state = h.launcher.state("java-analyzer");
    eventually(|| state.requested("initialize").len() == 2).await;
    let folders: Vec<_> = state.requested("initialize").iter().map(folder_uris).collect();
    assert!(folders.contains(&vec![json!(uri_of(&members[0])), json!(uri_of(&members[1]))]));
    assert!(folders.contains(&vec![json!(uri_of(&h.root))]));
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn removing_a_member_folder_stops_sharing_its_java_analyzer() {
    let h = harness_configured("java", "java", &[("java-analyzer", incremental_caps())], |cfg| {
        cfg.root_markers = vec!["pom.xml".into()];
    });
    let outside = tempfile::tempdir().unwrap();
    let outside = ide_core::canonicalize(outside.path()).unwrap();
    let members = vec![outside.join("app"), outside.join("lib")];
    let files = java_projects(&members, 2);
    h.mgr.set_content_roots(members.clone());
    h.mgr.set_java_workspace_projects(members.clone());
    h.mgr.did_open(DocId::next(), &files[0], &h.lang, 1, "class Main {}");
    let state = h.launcher.state("java-analyzer");
    eventually(|| state.requested("initialize").len() == 1).await;
    assert_eq!(folder_uris(&state.requested("initialize")[0]).len(), 2);

    std::fs::remove_dir_all(&members[1]).unwrap();
    h.mgr.java_build_files_changed(&[members[1].clone(), members[1].join("pom.xml")]);
    eventually(|| state.requested("initialize").iter().any(|init| init["rootUri"] == uri_of(&members[0]))).await;
    let init = state.requested("initialize").pop().unwrap();
    assert_eq!(folder_uris(&init), [json!(uri_of(&members[0]))]);
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn roslyn_reloads_a_startup_project_when_its_reference_appears() {
    let h = harness_for("csharp", "cs", &[(ROSLYN, incremental_caps())], &[]);
    let game = h.root.join("Game.csproj");
    std::fs::write(&game, r#"<Project><ItemGroup><ProjectReference Include="Core.csproj"/></ItemGroup></Project>"#)
        .unwrap();
    h.open("Player.cs", "class Player {}");
    h.wait_status(ROSLYN, ServerStatus::Ready).await;
    let s = h.launcher.state(ROSLYN);
    let core = h.root.join("Core.csproj");
    std::fs::write(&core, "<Project />").unwrap();
    h.mgr.watched_files_changed(std::slice::from_ref(&core), &[], &[], &[]);
    eventually(|| !s.notified("project/open").is_empty()).await;
    assert_eq!(s.notified("project/open"), [json!({ "projects": [uri_of(&core)] })]);
    eventually(|| !s.notified("workspace/didChangeWatchedFiles").is_empty()).await;
    assert_eq!(
        s.notified("workspace/didChangeWatchedFiles"),
        [json!({ "changes": [{ "uri": uri_of(&game), "type": 2 }] })]
    );
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn linked_gradle_builds_side_by_side_share_one_java_analyzer() {
    // #10564: independent Gradle builds side by side (no aggregator above them) share one
    // java-analyzer rooted at the opened folder, so navigation between them lands on workspace
    // sources instead of decompiled jar classes.
    let h = harness_configured("java", "java", &[("java-analyzer", incremental_caps())], |cfg| {
        cfg.root_markers = vec!["settings.gradle".into()];
    });
    let mut files = vec![];
    for name in ["framework", "product", "app"] {
        let dir = h.root.join(name);
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::write(dir.join("settings.gradle"), "").unwrap();
        let file = dir.join("src/Main.java");
        std::fs::write(&file, "class Main {}").unwrap();
        files.push(file);
    }
    h.mgr.set_linked_build_roots(["framework", "product", "app"].map(|n| h.root.join(n)).to_vec());
    for file in &files {
        h.mgr.did_open(DocId::next(), file, &h.lang, 1, "class Main {}");
    }
    let state = h.launcher.state("java-analyzer");
    eventually(|| state.requested("initialize").len() == 1).await;
    let roots: Vec<_> = state.requested("initialize").iter().map(|init| init["rootUri"].clone()).collect();
    assert_eq!(roots, vec![json!(uri_of(&h.root))]);
    assert_eq!(h.mgr.servers().len(), 1);
    h.mgr.shutdown_all().await;
}

/// What a revision pane's document relies on when it is read again while a revision request on it
/// runs: restoring with `check_busy` leaves that request its text, and the next request with the
/// pane's new text swaps that text in.
#[tokio::test(flavor = "multi_thread")]
async fn a_busy_revision_request_keeps_its_text_and_the_next_one_swaps_a_new_text_in() {
    let h = harness(&[("mock", incremental_caps())]);
    let (doc, path) = h.open("a.mk", "let working = 1;\n");
    h.wait_status("mock", ServerStatus::Ready).await;
    let s = h.launcher.state("mock");
    eventually(|| !s.notified("textDocument/didOpen").is_empty()).await;
    s.respond("textDocument/definition", Value::Null);
    let sent = || {
        let changes = s.notified("textDocument/didChange");
        changes.last().unwrap()["contentChanges"][0]["text"].as_str().unwrap().to_owned()
    };
    let gate = Arc::new(Gate::default());
    let held = gate.clone();
    *s.responder.lock() = Some(Arc::new(move |_, method, _| {
        if method == "textDocument/definition" {
            held.hold();
        }
        None
    }));

    let mgr = h.mgr.clone();
    let click = tokio::spawn(async move { mgr.revision_definition(doc, "let old = 1;\n", Pos::new(0, 5)).await });
    eventually(|| gate.entered()).await;
    assert!(!h.mgr.restore_revision_path(&path, true, None));
    assert!(h.mgr.is_swapped(&path));
    assert_eq!(sent(), "let old = 1;\n");
    gate.open();
    click.await.unwrap().unwrap();

    h.mgr.revision_definition(doc, "let new = 1;\n", Pos::new(0, 5)).await.unwrap();
    assert_eq!(sent(), "let new = 1;\n");
    assert!(h.mgr.restore_revision_path(&path, true, None));
    eventually(|| sent() == "let working = 1;\n").await;
}

/// The excluded folders reach java-analyzer with `initialize`, which imports right after it, and
/// change without a restart. The ones its own options name stay.
#[tokio::test(flavor = "multi_thread")]
async fn java_analyzer_receives_the_excluded_folders() {
    const CHANGED: &str = "workspace/didChangeConfiguration";
    let h = harness_configured("java", "java", &[("java-analyzer", incremental_caps())], |_| {});
    let folders = Arc::new(std::sync::Mutex::new(vec![h.root.join("copy")]));
    let configured = folders.clone();
    h.mgr.set_config_hook(Box::new(move |cfg, _| {
        cfg.initialization_options = Some(serde_json::from_value(json!({ "excludedFolders": ["own"] })).unwrap());
        ide_sdk::apply::configure_java_analyzer_exclusions(cfg, configured.lock().unwrap().clone());
    }));
    h.open("Main.java", "class Main {}\n");
    h.wait_status("java-analyzer", ServerStatus::Ready).await;
    let server = h.launcher.state("java-analyzer");
    let excluded = json!(["own", h.root.join("copy")]);
    assert_eq!(server.requested("initialize")[0]["initializationOptions"]["excludedFolders"], excluded);
    eventually(|| !server.notified(CHANGED).is_empty()).await;

    // An unchanged list is not sent again.
    let sent = server.notified(CHANGED).len();
    h.mgr.reconfigure().await;
    folders.lock().unwrap().clear();
    h.mgr.reconfigure().await;
    eventually(|| server.notified(CHANGED).len() > sent).await;
    assert_eq!(server.notified(CHANGED).len(), sent + 1);
    assert_eq!(server.notified(CHANGED)[sent]["settings"]["excludedFolders"], json!(["own"]));
    assert_eq!(server.requested("initialize").len(), 1);
    h.mgr.shutdown_all().await;
}

/// java-analyzer ignores `referencedLibraries`: Project Structure libraries reach it through
/// `replaceLibraries`, at startup, after a change, when withdrawn and again after a restart.
#[tokio::test(flavor = "multi_thread")]
async fn java_analyzer_receives_project_structure_libraries() {
    use ide_core::settings::{DependencyScope, ProjectLibrary};
    const REPLACE: &str = "java-analyzer/replaceLibraries";
    let h = harness_configured("java", "java", &[("java-analyzer", incremental_caps())], |_| {});
    let jar = |name: &str| {
        let path = h.root.join(name);
        std::fs::write(&path, b"").unwrap();
        path
    };
    let (app, junit, servlet) = (jar("app.jar"), jar("junit.jar"), jar("servlet.jar"));
    let library = |name: &str, scope| ProjectLibrary {
        name: name.into(),
        classes: vec![name.into()],
        scope,
        ..Default::default()
    };
    let libraries = Arc::new(std::sync::Mutex::new(vec![
        library("app.jar", DependencyScope::Compile),
        library("app.jar", DependencyScope::Compile),
        library("junit.jar", DependencyScope::Test),
        library("servlet.jar", DependencyScope::Provided),
    ]));
    let (configured, root) = (libraries.clone(), h.root.clone());
    h.mgr.set_config_hook(Box::new(move |cfg, _| {
        ide_sdk::apply::configure_java_analyzer_libraries(cfg, &root, &configured.lock().unwrap());
    }));
    let module = h.root.join("app");
    std::fs::create_dir(&module).unwrap();
    std::fs::write(module.join("pom.xml"), "<project/>").unwrap();
    h.open("Main.java", "class Main {}\n");
    h.wait_status("java-analyzer", ServerStatus::Ready).await;

    let server = h.launcher.state("java-analyzer");
    eventually(|| server.requested(REPLACE).len() == 1).await;
    let libraries_json = json!([
        { "path": app, "test": false },
        { "path": junit, "test": true },
        { "path": servlet, "test": false },
    ]);
    // The opened folder and every module below it.
    assert_eq!(
        server.requested(REPLACE)[0],
        json!({ "projects": [
            { "uri": uri_of(&h.root), "libraries": libraries_json },
            { "uri": uri_of(&module), "libraries": libraries_json },
        ] })
    );

    let settings: Value = server.peer().request("workspace/configuration", json!({"items":[{}]}), None).await.unwrap();
    assert!(settings[0].pointer("/openidea/libraries").is_none());
    assert!(settings[0].pointer("/openidea/modules").is_none());

    // An unchanged list is not sent again.
    h.mgr.reconfigure().await;
    libraries.lock().unwrap().truncate(1);
    h.mgr.reconfigure().await;
    eventually(|| server.requested(REPLACE).len() == 2).await;
    assert_eq!(server.requested(REPLACE)[1]["projects"][0]["libraries"], json!([{ "path": app, "test": false }]));

    libraries.lock().unwrap().clear();
    h.mgr.reconfigure().await;
    eventually(|| server.requested(REPLACE).len() == 3).await;
    assert_eq!(server.requested(REPLACE)[2], json!({ "projects": [] }));

    libraries.lock().unwrap().push(library("app.jar", DependencyScope::Compile));
    h.mgr.reconfigure().await;
    eventually(|| server.requested(REPLACE).len() == 4).await;
    // Pre-0.3.26 analyzers reject the request but still serve the project.
    server.errors.lock().insert(REPLACE.into(), (-32601, "Method not found".into()));
    let id = h.mgr.servers()[0].id;
    h.mgr.restart(id).await.unwrap();
    h.wait_status("java-analyzer", ServerStatus::Ready).await;
    eventually(|| server.requested(REPLACE).len() == 5).await;
    assert_eq!(h.mgr.servers()[0].status, ServerStatus::Ready);
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn asmdef_completion_and_diagnostics_use_the_cached_project_model() {
    let h = harness_for("jsonc", "asmdef", &[], &[]);
    let write = |relative: &str, text: &str| {
        let path = h.root.join(relative);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, text).unwrap();
        path
    };
    write("ProjectSettings/ProjectVersion.txt", "m_EditorVersion: 6000.0.1f1\n");
    write("Assets/Scripts/Self.asmdef", r#"{"name":"Self"}"#);
    write("Assets/Scripts/Self.asmdef.meta", "fileFormatVersion: 2\nguid: 33333333333333333333333333333333\n");
    let game = write("Assets/Scripts/Game.asmdef", r#"{"name":"Game","references":["Self",""]}"#);
    let text = std::fs::read_to_string(&game).unwrap();
    let doc = DocId::next();
    h.mgr.did_open(doc, &game, &h.lang, 1, &text);

    let offset = text.find(r#"""]}"#).unwrap() + 1;
    let list = h.mgr.completion(doc, Pos::new(0, offset as u32), None, Default::default()).await.unwrap();
    assert!(list.items.is_empty(), "no other project assembly exists yet");

    let kit = write("Assets/Scripts/Kit.asmdef", r#"{"name":"Kit"}"#);
    write("Assets/Scripts/Kit.asmdef.meta", "fileFormatVersion: 2\nguid: 22222222222222222222222222222222\n");
    h.mgr.watched_files_changed(std::slice::from_ref(&kit), &[], &[], &[]);
    let list = h.mgr.completion(doc, Pos::new(0, offset as u32), None, Default::default()).await.unwrap();
    let labels: Vec<&str> = list.items.iter().map(|item| item.label.as_str()).collect();
    assert_eq!(
        labels,
        ["GUID:22222222222222222222222222222222", "Kit"],
        "self and already referenced assemblies are excluded; names and GUIDs are offered"
    );
    let item = list.items.iter().find(|item| item.label == "Kit").unwrap();
    assert_eq!(item.kind, Some(CompletionKind::Module));
    assert_eq!(item.replace_range, Some(rng(0, offset as u32, 0, offset as u32)));
    assert_eq!(item.server, ServerId(0));

    // Assemblies referenced by GUID are not suggested again by name.
    let guid_text = r#"{"name":"Game","references":["GUID:22222222222222222222222222222222",""]}"#;
    let guid_doc = DocId::next();
    h.mgr.did_open(guid_doc, &game, &h.lang, 1, guid_text);
    let guid_offset = guid_text.find(r#"""]"#).unwrap() + 1;
    let list = h.mgr.completion(guid_doc, Pos::new(0, guid_offset as u32), None, Default::default()).await.unwrap();
    let labels: Vec<&str> = list.items.iter().map(|item| item.label.as_str()).collect();
    assert!(labels.contains(&"Self"), "{labels:?}");
    assert!(labels.contains(&"GUID:33333333333333333333333333333333"), "{labels:?}");
    assert!(!labels.contains(&"Kit"), "{labels:?}");
    assert!(!labels.contains(&"GUID:22222222222222222222222222222222"), "{labels:?}");

    let platform_text = r#"{"name":"Game","includePlatforms":[""]}"#;
    std::fs::write(&game, platform_text).unwrap();
    let platform_doc = DocId::next();
    h.mgr.did_open(platform_doc, &game, &h.lang, 1, platform_text);
    let offset = platform_text.find(r#"[""]"#).unwrap() + 2;
    let list = h.mgr.completion(platform_doc, Pos::new(0, offset as u32), None, Default::default()).await.unwrap();
    let labels: Vec<&str> = list.items.iter().map(|item| item.label.as_str()).collect();
    assert!(labels.contains(&"Editor"), "{labels:?}");
    assert!(labels.contains(&"Android"), "{labels:?}");
    assert!(labels.contains(&"WebGL"), "{labels:?}");
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn asmdef_completion_deduplicates_items_from_the_json_server() {
    let h = harness_for("jsonc", "asmdef", &[("json", incremental_caps())], &[]);
    let dir = h.root.join("Assets/Scripts");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::create_dir_all(h.root.join("ProjectSettings")).unwrap();
    std::fs::write(h.root.join("ProjectSettings/ProjectVersion.txt"), "m_EditorVersion: 6000.0.1f1\n").unwrap();
    let path = dir.join("Game.asmdef");
    let text = r#"{"name":"Game","includePlatforms":[""]}"#;
    std::fs::write(&path, text).unwrap();
    let doc = DocId::next();
    h.mgr.did_open(doc, &path, &h.lang, 1, text);
    h.wait_status("json", ServerStatus::Ready).await;
    h.launcher.state("json").respond(
        "textDocument/completion",
        json!({
            "isIncomplete": false,
            "items": [
                { "label": "Android" },
                { "label": "JSON Server Only" },
            ]
        }),
    );
    let offset = text.find(r#"[""]"#).unwrap() + 2;
    let list = h.mgr.completion(doc, Pos::new(0, offset as u32), None, Default::default()).await.unwrap();
    let labels: Vec<&str> = list.items.iter().map(|item| item.label.as_str()).collect();
    assert_eq!(labels.iter().filter(|label| **label == "Android").count(), 1, "{labels:?}");
    assert!(labels.contains(&"JSON Server Only"), "{labels:?}");
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn asmdef_diagnostics_are_published_on_open_change_and_resend() {
    let h = harness_for("jsonc", "asmdef", &[], &[]);
    let dir = h.root.join("Assets/Scripts");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::create_dir_all(h.root.join("ProjectSettings")).unwrap();
    std::fs::write(h.root.join("ProjectSettings/ProjectVersion.txt"), "m_EditorVersion: 6000.0.1f1\n").unwrap();
    std::fs::write(dir.join("Core.asmdef"), r#"{"name":"Core"}"#).unwrap();
    let path = dir.join("Broken.asmdef");
    let text = r#"{"rootNamespace": 1, "bogus": true, "references": ["Missing", "Core"]}"#;
    std::fs::write(&path, text).unwrap();
    let doc = DocId::next();
    h.mgr.did_open(doc, &path, &h.lang, 1, text);
    let items = || {
        h.events.lock().iter().rev().find_map(|event| match event {
            IdeEvent::Diagnostics { path: p, source, items } if p.0 == path && source == "unity-asmdef" => {
                Some(items.clone())
            }
            _ => None,
        })
    };
    let published = items().expect("asmdef diagnostics were published");
    let messages: Vec<&str> = published.iter().map(|item| item.message.as_str()).collect();
    assert!(messages.iter().any(|m| m.contains("Missing required field \"name\"")), "{messages:?}");
    assert!(messages.iter().any(|m| m.contains("Unknown field \"bogus\"")), "{messages:?}");
    assert!(messages.iter().any(|m| m.contains("Unknown assembly reference \"Missing\"")), "{messages:?}");
    assert!(!messages.iter().any(|m| m.contains("Unknown assembly reference \"Core\"")), "{messages:?}");

    let fixed = r#"{"name":"Broken","references":["Core"]}"#;
    h.mgr.did_change(doc, 2, &[AppliedChange { range: rng(0, 0, 0, text.len() as u32), text: fixed.into() }], &|| {
        fixed.into()
    });
    let published = items().expect("change re-published asmdef diagnostics");
    assert!(published.is_empty(), "{published:?}");

    h.events.lock().clear();
    h.mgr.resend_diagnostics();
    assert!(h.events.lock().iter().any(|event| matches!(
        event,
        IdeEvent::Diagnostics { path: p, source, items } if p.0 == path && source == "unity-asmdef" && items.is_empty()
    )));
    h.mgr.shutdown_all().await;
}

/// Unity go-to-definition reuses a lazy GUID index and follows watched `.meta` changes.
#[tokio::test(flavor = "multi_thread")]
async fn unity_guid_navigation_uses_the_index_and_follows_watcher_events() {
    let h = harness_for("csharp", "cs", &[(ROSLYN, incremental_caps())], &[]);
    let write_asset = |relative: &str, guid: &str| {
        let asset = h.root.join(relative);
        std::fs::create_dir_all(asset.parent().unwrap()).unwrap();
        std::fs::write(&asset, "").unwrap();
        let meta = h.root.join(format!("{relative}.meta"));
        std::fs::write(&meta, format!("fileFormatVersion: 2\nguid: {guid}\n")).unwrap();
        (asset, meta)
    };
    let first_guid = "0123456789abcdef0123456789abcdef";
    let second_guid = "ffffffffffffffffffffffffffffffff";
    let (first, first_meta) = write_asset("Assets/Core/First.cs", first_guid);
    let text = format!("  m_Script: {{fileID: 11500000, guid: {first_guid}, type: 3}}");
    let (scene, _) = h.open("Assets/Scene.unity", &text);
    let offset = text.find(first_guid).unwrap();
    let pos = Pos::new(0, offset as u32);
    let found = h.mgr.goto(scene, pos, GotoKind::Definition).await.unwrap();
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].path.to_path_buf(), first);

    // The repeat lookup answers from the index without walking the disk again.
    std::fs::remove_file(&first_meta).unwrap();
    let found = h.mgr.goto(scene, pos, GotoKind::Definition).await.unwrap();
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].path.to_path_buf(), first);

    let (second, second_meta) = write_asset("Assets/Core/Second.cs", second_guid);
    h.mgr.watched_files_changed(&[second_meta], &[], &[first_meta], &[]);
    let text = format!("  m_Script: {{fileID: 11500000, guid: {second_guid}, type: 3}}");
    let (doc, _) = h.open("Assets/Scene2.unity", &text);
    let offset = text.find(second_guid).unwrap();
    let found = h.mgr.goto(doc, Pos::new(0, offset as u32), GotoKind::Definition).await.unwrap();
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].path.to_path_buf(), second);

    // A rescan drops the cache so a file created without a watcher event is found again.
    let third_guid = "33333333333333333333333333333333";
    let (third, _) = write_asset("Assets/Core/Third.cs", third_guid);
    h.mgr.watched_files_rescanned();
    let text = format!("  m_Script: {{fileID: 11500000, guid: {third_guid}, type: 3}}");
    let (doc, _) = h.open("Assets/Scene3.unity", &text);
    let offset = text.find(third_guid).unwrap();
    let found = h.mgr.goto(doc, Pos::new(0, offset as u32), GotoKind::Definition).await.unwrap();
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].path.to_path_buf(), third);
    h.mgr.shutdown_all().await;
}

/// svelte-language-server is told the editor's text of the project's TS/JS files
/// (`$/onDidChangeTsOrJsFile`), and to read one again once its last document closes.
#[tokio::test(flavor = "multi_thread")]
async fn svelte_server_follows_typescript_documents() {
    const METHOD: &str = "$/onDidChangeTsOrJsFile";
    let svelte_servers = [("svelte-language-server", incremental_caps())];
    let ts_servers = [("ts", incremental_caps())];
    let h = harness_languages(&[("svelte", "svelte", &svelte_servers), ("typescript", "ts", &ts_servers)], |_| {});
    let svelte = h.launcher.state("svelte-language-server");
    let (app_doc, _) = h.open("App.svelte", "<script lang=\"ts\">import { value } from './util';</script>\n");
    eventually(|| !svelte.notified("textDocument/didOpen").is_empty()).await;

    let util = h.root.join("util.ts");
    std::fs::write(&util, "export const value = 1;\n").unwrap();
    let util_doc = DocId::next();
    h.mgr.did_open(util_doc, &util, &LanguageId::new("typescript"), 1, "export const value = 1;\n");
    let ts = h.launcher.state("ts");
    eventually(|| !ts.notified("textDocument/didOpen").is_empty()).await;
    h.mgr.did_change(util_doc, 2, &[AppliedChange { range: rng(0, 21, 0, 22), text: "'a'".into() }], &|| {
        "export const value = 'a';\n".into()
    });
    eventually(|| !svelte.notified(METHOD).is_empty()).await;
    assert_eq!(
        svelte.notified(METHOD),
        [json!({ "uri": uri_of(&util), "changes": [{ "text": "export const value = 'a';\n" }] })]
    );
    // The TypeScript server keeps its own sync; Svelte files go through `didChange`.
    eventually(|| ts.notified("textDocument/didChange").len() == 1).await;
    h.mgr.did_change(app_doc, 2, &[AppliedChange { range: rng(0, 0, 0, 0), text: " ".into() }], &|| unreachable!());
    eventually(|| svelte.notified("textDocument/didChange").len() == 1).await;

    h.mgr.did_close(util_doc);
    eventually(|| svelte.notified(METHOD).len() == 2).await;
    assert_eq!(svelte.notified(METHOD)[1], json!({ "uri": uri_of(&util) }));
    assert!(svelte.notified("textDocument/didOpen").iter().all(|p| p["textDocument"]["uri"] != uri_of(&util)));
    h.mgr.shutdown_all().await;
}

/// A TS file opened under another letter case is still the Svelte server's, which knows it
/// by its real path (the one TypeScript resolved from the component's import).
#[cfg(windows)]
#[tokio::test(flavor = "multi_thread")]
async fn svelte_server_follows_typescript_documents_opened_under_another_case() {
    const METHOD: &str = "$/onDidChangeTsOrJsFile";
    let svelte_servers = [("svelte-language-server", incremental_caps())];
    let h = harness_languages(&[("svelte", "svelte", &svelte_servers), ("typescript", "ts", &[])], |_| {});
    let svelte = h.launcher.state("svelte-language-server");
    h.open("App.svelte", "<script lang=\"ts\">import { value } from './util';</script>\n");
    eventually(|| !svelte.notified("textDocument/didOpen").is_empty()).await;

    let util = h.root.join("util.ts");
    std::fs::write(&util, "export const value = 1;\n").unwrap();
    let folder = h.root.file_name().unwrap().to_string_lossy().to_uppercase();
    let respelled = h.root.with_file_name(folder).join("util.ts");
    assert_ne!(respelled, util);
    let util_doc = DocId::next();
    h.mgr.did_open(util_doc, &respelled, &LanguageId::new("typescript"), 1, "export const value = 1;\n");
    h.mgr.did_change(util_doc, 2, &[AppliedChange { range: rng(0, 21, 0, 22), text: "2".into() }], &|| {
        "export const value = 2;\n".into()
    });
    eventually(|| !svelte.notified(METHOD).is_empty()).await;
    assert_eq!(
        svelte.notified(METHOD),
        [json!({ "uri": uri_of(&util), "changes": [{ "text": "export const value = 2;\n" }] })]
    );
    h.mgr.did_close(util_doc);
    eventually(|| svelte.notified(METHOD).len() == 2).await;
    assert_eq!(svelte.notified(METHOD)[1], json!({ "uri": uri_of(&util) }));
    h.mgr.shutdown_all().await;
}

/// svelte-language-server has no `workspace/willRenameFiles`: its `$/getEditsForFileRename` is
/// asked for each move, then for the way back; what the other servers already update is left out.
#[tokio::test(flavor = "multi_thread")]
async fn svelte_server_edits_join_a_file_move() {
    const METHOD: &str = "$/getEditsForFileRename";
    let mut ts_caps = incremental_caps();
    ts_caps["workspace"] = json!({ "fileOperations": {
        "willRename": { "filters": [{ "scheme": "file", "pattern": { "glob": "**/*.ts", "matches": "file" } }] }
    }});
    let svelte_servers = [("svelte-language-server", incremental_caps())];
    let ts_servers = [("ts", ts_caps)];
    let h = harness_languages(&[("svelte", "svelte", &svelte_servers), ("typescript", "ts", &ts_servers)], |_| {});
    let (_, app) = h.open("App.svelte", "<script lang=\"ts\">\n  import { value } from './util';\n</script>\n");
    let main = h.root.join("main.ts");
    std::fs::write(&main, "import { value } from './util';\n").unwrap();
    let util = h.root.join("util.ts");
    std::fs::write(&util, "export const value = 1;\n").unwrap();
    let to = h.root.join("lib/util.ts");
    let r = |l: u32, c0: u32, c1: u32| json!({"start":{"line":l,"character":c0},"end":{"line":l,"character":c1}});
    h.launcher.state("ts").respond(
        "workspace/willRenameFiles",
        json!({ "changes": { uri_of(&main): [{ "range": r(0, 23, 29), "newText": "./lib/util" }] } }),
    );
    let svelte = h.launcher.state("svelte-language-server");
    eventually(|| !svelte.notified("textDocument/didOpen").is_empty()).await;
    svelte.respond(
        METHOD,
        json!({ "documentChanges": [
            { "textDocument": { "uri": uri_of(&main), "version": null },
              "edits": [{ "range": r(0, 23, 29), "newText": "./lib/util" }] },
            { "textDocument": { "uri": uri_of(&app), "version": null },
              "edits": [{ "range": r(1, 25, 31), "newText": "./lib/util" }] },
            // The moved file's own imports, named by where it goes.
            { "textDocument": { "uri": uri_of(&to), "version": null },
              "edits": [{ "range": r(0, 0, 0), "newText": "// moved\n" }] }
        ] }),
    );

    let result = h.mgr.will_rename_files(&[(util.clone(), to.clone())], CancellationToken::new()).await.unwrap();
    assert!(result.servers.contains(&"svelte-language-server".to_owned()), "{:?}", result.servers);
    assert!(result.errors.is_empty(), "{:?}", result.errors);
    // Then the way back, which restores its project (the answer is not used).
    assert_eq!(
        svelte.requested(METHOD),
        [
            json!({ "oldUri": uri_of(&util), "newUri": uri_of(&to) }),
            json!({ "oldUri": uri_of(&to), "newUri": uri_of(&util) })
        ]
    );
    let edits = |path: &Path| -> Vec<(Range, String)> {
        result
            .edit
            .files
            .iter()
            .filter_map(|f| match f {
                FileEdit::Edit { path: p, edits, .. } if p.to_path_buf() == path => Some(edits.clone()),
                _ => None,
            })
            .flatten()
            .map(|e| (e.range, e.new_text))
            .collect()
    };
    assert_eq!(edits(&main), [(rng(0, 23, 0, 29), "./lib/util".to_owned())]);
    assert_eq!(edits(&app), [(rng(1, 25, 1, 31), "./lib/util".to_owned())]);
    assert_eq!(edits(&util), [(rng(0, 0, 0, 0), "// moved\n".to_owned())]);
    assert!(edits(&to).is_empty());
    h.mgr.shutdown_all().await;
}

/// A notification delayed until after its instance is cleaned up must not mark the
/// restarted server Busy or revive diagnostics of a file the new instance never publishes.
#[tokio::test(flavor = "multi_thread")]
async fn stale_generation_notifications_do_not_revive_busy_or_closed_file_diagnostics() {
    let h = harness(&[("mock", incremental_caps())]);
    let (_open, open_path) = h.open("open.mk", "let x = 1;\n");
    let (closed, closed_path) = h.open("closed.mk", "let y = 2;\n");
    h.wait_status("mock", ServerStatus::Ready).await;
    let s = h.launcher.state("mock");
    h.mgr.did_close(closed);
    eventually(|| !s.docs.lock().contains_key(&uri_of(&closed_path))).await;

    let id = h.mgr.servers()[0].id;
    let hold = h.mgr.hold_notifications(id).expect("server running");
    let batch: Vec<Value> = (0..200)
        .map(|line| {
            json!({
                "range": {"start":{"line": 0, "character": 0},"end":{"line": 0, "character": 1}},
                "message": format!("batch {line}")
            })
        })
        .collect();
    s.peer()
        .notify("textDocument/publishDiagnostics", json!({ "uri": uri_of(&open_path), "diagnostics": batch }))
        .unwrap();
    eventually(|| hold.entered()).await;
    s.peer()
        .notify("$/progress", json!({ "token": "index", "value": { "kind": "begin", "title": "Indexing" } }))
        .unwrap();
    s.peer()
        .notify(
            "textDocument/publishDiagnostics",
            json!({ "uri": uri_of(&closed_path), "diagnostics": [{
                "range": {"start":{"line":0,"character":0},"end":{"line":0,"character":1}},
                "message": "closed file"
            }] }),
        )
        .unwrap();
    // The reader queues notifications; give it time to enqueue the two that follow the held one.
    tokio::time::sleep(Duration::from_millis(100)).await;
    s.peer().kill();

    eventually(|| s.launches.load(Ordering::SeqCst) == 2).await;
    h.wait_status("mock", ServerStatus::Ready).await;
    assert_eq!(h.mgr.servers()[0].status, ServerStatus::Ready);

    hold.open();
    eventually(|| hold.handled() >= 3).await;
    assert_eq!(
        h.mgr.servers()[0].status,
        ServerStatus::Ready,
        "a delayed progress begin from the closed generation must not keep the restarted server Busy"
    );
    let closed_shown = shown(&h, &closed_path, "mock").unwrap_or_default();
    assert!(
        closed_shown.is_empty(),
        "a delayed publishDiagnostics for a closed file must not revive problems: {closed_shown:?}"
    );
    h.mgr.shutdown_all().await;
}

/// A delayed outline or closing-label publication from a closed generation must not
/// replace what the restarted instance has already stored for the open document.
#[tokio::test(flavor = "multi_thread")]
async fn stale_generation_outline_and_closing_labels_do_not_overwrite_stored_state() {
    let h = harness(&[("mock", incremental_caps())]);
    let (doc, path) = h.open("a.mk", "Center(\n  child: Text('x'))\n");
    h.wait_status("mock", ServerStatus::Ready).await;
    let s = h.launcher.state("mock");
    s.respond("textDocument/inlayHint", json!([]));
    let at = json!({"start":{"line":0,"character":0},"end":{"line":0,"character":9}});
    let unit = |class: &str| {
        json!({ "uri": uri_of(&path), "outline": {
            "kind": "DART_ELEMENT", "range": at, "codeRange": at,
            "dartElement": { "kind": "COMPILATION_UNIT", "name": "<unit>" },
            "children": [{ "kind": "NEW_INSTANCE", "className": class, "range": at, "codeRange": at }],
        }})
    };
    let labels = |label: &str| {
        json!({ "uri": uri_of(&path), "labels": [
            { "range": {"start":{"line":1,"character":9},"end":{"line":1,"character":18}}, "label": label },
        ]})
    };
    let whole = Range::new(Pos::new(0, 0), Pos::new(2, 0));
    let outline_name = || h.mgr.flutter_outline(doc).and_then(|items| items.first().map(|i| i.name.clone()));
    let closing_label = |hints: Vec<InlayHint>| {
        hints.into_iter().find(|hint| hint.kind == InlayKind::ClosingLabel).map(|hint| hint.label)
    };
    let wait_closing = |expected: &'static str| {
        let mgr = h.mgr.clone();
        async move {
            let deadline = std::time::Instant::now() + Duration::from_secs(30);
            loop {
                let label = closing_label(mgr.inlay_hints(doc, whole).await.unwrap_or_default());
                if label.as_deref() == Some(expected) {
                    return;
                }
                assert!(std::time::Instant::now() < deadline, "closing label {expected} not reached in time");
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }
    };

    s.peer().notify("dart/textDocument/publishFlutterOutline", unit("Text")).unwrap();
    s.peer().notify("dart/textDocument/publishClosingLabels", labels("Text")).unwrap();
    eventually(|| outline_name().as_deref() == Some("Text")).await;
    wait_closing("// Text").await;

    let id = h.mgr.servers()[0].id;
    let hold = h.mgr.hold_notifications(id).expect("server running");
    s.peer().notify("dart/textDocument/publishFlutterOutline", unit("Icon")).unwrap();
    eventually(|| hold.entered()).await;
    s.peer().notify("dart/textDocument/publishClosingLabels", labels("Center")).unwrap();
    tokio::time::sleep(Duration::from_millis(100)).await;
    s.peer().kill();

    eventually(|| s.launches.load(Ordering::SeqCst) == 2).await;
    h.wait_status("mock", ServerStatus::Ready).await;
    s.respond("textDocument/inlayHint", json!([]));
    s.peer().notify("dart/textDocument/publishFlutterOutline", unit("Column")).unwrap();
    s.peer().notify("dart/textDocument/publishClosingLabels", labels("Column")).unwrap();
    eventually(|| outline_name().as_deref() == Some("Column")).await;
    wait_closing("// Column").await;

    hold.open();
    eventually(|| hold.handled() >= 2).await;
    assert_eq!(
        outline_name().as_deref(),
        Some("Column"),
        "a delayed publishFlutterOutline from the closed generation must not overwrite the stored outline"
    );
    assert_eq!(
        closing_label(h.mgr.inlay_hints(doc, whole).await.unwrap()).as_deref(),
        Some("// Column"),
        "a delayed publishClosingLabels from the closed generation must not overwrite the stored labels"
    );
    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn lsp_only_range_format_uses_ready_server_and_does_not_wait_for_startup() {
    let mut caps = incremental_caps();
    caps["documentRangeFormattingProvider"] = json!(true);
    let h = harness(&[("mock", caps)]);
    let s = h.launcher.state("mock");
    let gate = Arc::new(Gate::default());
    *s.initialize_gate.lock() = Some(gate.clone());
    let (doc, _) = h.open("a.mk", "if (ok) {\ndoIt();\n}\n");
    eventually(|| gate.entered()).await;

    let options = FormatOptions {
        tab_size: 4,
        insert_spaces: true,
        on_save: false,
        tool: None,
        lsp_only: true,
        indent_chosen: false,
    };
    let range = Some(rng(0, 0, 2, 1));

    // While the server is still starting, lsp_only returns immediately rather than waiting START_WAIT.
    let started = std::time::Instant::now();
    assert!(h.mgr.format(doc, range, options.clone()).await.is_err());
    assert!(started.elapsed() < Duration::from_secs(1), "lsp_only waited {:?}", started.elapsed());

    gate.open();
    h.wait_status("mock", ServerStatus::Ready).await;
    s.respond(
        "textDocument/rangeFormatting",
        json!([{ "range": { "start": { "line": 1, "character": 0 }, "end": { "line": 1, "character": 0 } }, "newText": "    " }]),
    );
    let edits = h.mgr.format(doc, range, options).await.unwrap();
    assert_eq!(edits, vec![ide_core::TextEdit { range: rng(1, 0, 1, 0), new_text: "    ".into() }]);
    assert_eq!(s.requested("textDocument/rangeFormatting").len(), 1);
    h.mgr.shutdown_all().await;
}

/// `dockerfile-utils` code 23 on `.` / `..` destinations is dropped before storing diagnostics
/// so both live `publishDiagnostics` events and `Inspect Code` (`document_diagnostics`) see only
/// genuine invalid destinations like `not_a_dir`.
#[tokio::test(flavor = "multi_thread")]
async fn dockerfile_utils_code_23_sanitizes_dot_destinations_for_publish_and_inspect() {
    let h =
        harness_configured("dockerfile", "Dockerfile", &[("dockerfile-language-server", incremental_caps())], |_| {});
    let text = "FROM golang:1.23\nCOPY go.mod go.sum .\nCOPY go.mod go.sum not_a_dir\n";
    let (doc, path) = h.open("Dockerfile", text);
    h.wait_status("dockerfile-language-server", ServerStatus::Ready).await;
    let s = h.launcher.state("dockerfile-language-server");
    eventually(|| !s.notified("textDocument/didOpen").is_empty()).await;

    let msg =
        "When using COPY with more than one source file, the destination must be a directory and end with a / or a \\";
    s.peer()
        .notify(
            "textDocument/publishDiagnostics",
            json!({
                "uri": uri_of(&path),
                "diagnostics": [
                    {
                        "range": { "start": { "line": 1, "character": 19 }, "end": { "line": 1, "character": 20 } },
                        "severity": 1,
                        "code": 23,
                        "source": "dockerfile-utils",
                        "message": msg
                    },
                    {
                        "range": { "start": { "line": 2, "character": 19 }, "end": { "line": 2, "character": 28 } },
                        "severity": 1,
                        "code": 23,
                        "source": "dockerfile-utils",
                        "message": msg
                    }
                ]
            }),
        )
        .unwrap();

    eventually(|| h.events.lock().iter().any(|e| matches!(e, IdeEvent::Diagnostics { path: p, .. } if **p == *path)))
        .await;

    let emitted = h
        .events
        .lock()
        .iter()
        .rev()
        .find_map(|e| match e {
            IdeEvent::Diagnostics { path: p, items, .. } if **p == *path => Some(items.clone()),
            _ => None,
        })
        .expect("diagnostics event");
    assert_eq!(emitted.len(), 1, "expected `.` false positive to be filtered from live publishDiagnostics");
    assert_eq!(emitted[0].range.start.line, 2);
    assert_eq!(emitted[0].severity, Severity::Error);

    let inspected = h
        .mgr
        .document_diagnostics(doc, None, inspect_opts(), &CancellationToken::new())
        .await
        .unwrap()
        .expect("inspect result");
    assert_eq!(inspected.len(), 1, "expected `.` false positive to be filtered from Inspect Code");
    assert_eq!(inspected[0].range.start.line, 2);
    assert_eq!(inspected[0].severity, Severity::Error);

    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn json_and_yaml_servers_report_the_schemas_of_a_document() {
    let url = "https://json.schemastore.org/package.json";
    for (language, server, method, answer, none) in [
        (
            "json",
            "vscode-json-language-server",
            "json/languageStatus",
            json!({ "schemas": [url] }),
            json!({ "schemas": [] }),
        ),
        ("yaml", "yaml-language-server", "yaml/get/jsonSchema", json!([{ "name": "npm", "uri": url }]), json!([])),
    ] {
        // Another server of the language is not asked.
        let h = harness_for(language, language, &[("other", incremental_caps()), (server, incremental_caps())], &[]);
        let (doc, path) = h.open(&format!("package.{language}"), "");
        h.wait_status(server, ServerStatus::Ready).await;
        let s = h.launcher.state(server);
        s.respond(method, answer);
        assert_eq!(h.mgr.document_schemas(doc).await.unwrap(), [url]);
        assert_eq!(s.requested(method)[0], json!([uri_of(&path)]));
        s.respond(method, none);
        assert!(h.mgr.document_schemas(doc).await.unwrap().is_empty());
        assert!(h.launcher.state("other").requested(method).is_empty());
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn document_schemas_need_a_json_or_yaml_server() {
    let h = harness(&[("mock", incremental_caps())]);
    let (doc, _) = h.open("a.mk", "");
    h.wait_status("mock", ServerStatus::Ready).await;
    assert_eq!(h.mgr.document_schemas(doc).await.unwrap_err().kind, ide_core::error::ErrorKind::Unavailable);
}

#[tokio::test(flavor = "multi_thread")]
async fn roslyn_defers_background_queries_and_fast_fallbacks_until_projects_load() {
    let caps = json!({
        "textDocumentSync": 2,
        "referencesProvider": true,
        "inlayHintProvider": true,
        "codeLensProvider": true,
        "documentHighlightProvider": true,
        "codeActionProvider": true,
        "semanticTokensProvider": {
            "legend": { "tokenTypes": ["class"], "tokenModifiers": [] },
            "full": true,
            "range": true,
        },
        "diagnosticProvider": { "interFileDependencies": true, "workspaceDiagnostics": false },
    });
    let h = harness_for("csharp", "cs", &[(ROSLYN, caps)], &[]);
    std::fs::write(h.root.join("Game.slnx"), "<Solution />").unwrap();
    let (doc, _) = h.open("Program.cs", "public static class App {\n    public const string Key = \"k\";\n}\n");
    h.wait_status(ROSLYN, ServerStatus::Ready).await;

    let s = h.launcher.state(ROSLYN);
    let peer = s.peer();
    let uri = uri_of(&h.root.join("Program.cs"));
    s.respond(
        "textDocument/references",
        json!([{
            "uri": uri,
            "range": { "start": { "line": 1, "character": 24 }, "end": { "line": 1, "character": 27 } },
        }]),
    );
    s.respond("textDocument/diagnostic", json!({ "kind": "full", "items": [] }));
    s.respond("textDocument/semanticTokens/full", json!({ "data": [0, 20, 3, 0, 0] }));
    s.respond("textDocument/semanticTokens/range", json!({ "data": [0, 20, 3, 0, 0] }));
    s.respond(
        "textDocument/documentHighlight",
        json!([{ "range": { "start": { "line": 1, "character": 24 }, "end": { "line": 1, "character": 27 } } }]),
    );
    s.respond("textDocument/codeAction", json!([{ "title": "Quick fix" }]));

    // Phase 1: Roslyn is actively loading the solution (`$/progress` active, before `projectInitializationComplete`).
    peer.notify("$/progress", json!({ "token": "load", "value": { "kind": "begin", "title": "Loading Game.slnx" } }))
        .unwrap();
    h.wait_status(ROSLYN, ServerStatus::Busy).await;
    let diag_before = s.requested("textDocument/diagnostic").len();

    // Passive background queries are deferred while projects load.
    let full_range = Range { start: Pos { line: 0, col: 0 }, end: Pos { line: 2, col: 0 } };
    assert!(h.mgr.inlay_hints(doc, full_range).await.unwrap().is_empty());
    assert!(h.mgr.code_lens(doc, true).await.unwrap().is_empty());
    assert!(h.mgr.semantic_tokens(doc).await.unwrap().is_none());
    assert!(h.mgr.semantic_tokens_range(doc, full_range, CancellationToken::new()).await.unwrap().is_none());
    assert!(s.requested("textDocument/inlayHint").is_empty());
    assert!(s.requested("textDocument/codeLens").is_empty());
    assert!(s.requested("textDocument/semanticTokens/full").is_empty());
    assert!(s.requested("textDocument/semanticTokens/range").is_empty());
    // Explicit user actions (highlights / Alt+Enter code actions) are not swallowed.
    assert_eq!(h.mgr.document_highlights(doc, Pos { line: 1, col: 24 }).await.unwrap().len(), 1);
    assert_eq!(h.mgr.code_actions(doc, full_range, vec![]).await.unwrap().len(), 1);

    // Project-wide usages fast-fail with Unavailable so the UI falls back to filtered syntax search immediately.
    let err = h
        .mgr
        .references_streaming(doc, Pos { line: 1, col: 24 }, false, true, false, CancellationToken::new(), None)
        .await
        .unwrap_err();
    assert_eq!(err.kind, ide_core::error::ErrorKind::Unavailable);
    // Scoped (Code Vision) usages return empty Indexing without hitting Roslyn.
    let scoped = h
        .mgr
        .references_streaming(doc, Pos { line: 1, col: 24 }, false, false, false, CancellationToken::new(), None)
        .await
        .unwrap();
    assert!(scoped.locations.is_empty());
    assert_eq!(scoped.incomplete, Some(ide_lsp::types::ReferencesIncomplete::Indexing));
    assert!(s.requested("textDocument/references").is_empty());
    // The MCP tools wait for the projects instead.
    let wait = |timeout| {
        let cancel = CancellationToken::new();
        let mgr = &h.mgr;
        async move { mgr.wait_loaded(doc, "referencesProvider", false, timeout, &cancel).await.unwrap() }
    };
    assert_eq!(wait(Duration::from_millis(50)).await, [ROSLYN]);

    // Failsafe: if progress ends even without `projectInitializationComplete`, Roslyn is not permanently locked out.
    peer.notify("$/progress", json!({ "token": "load", "value": { "kind": "end" } })).unwrap();
    h.wait_status(ROSLYN, ServerStatus::Ready).await;
    assert!(h.mgr.semantic_tokens(doc).await.unwrap().is_some());
    assert!(wait(Duration::from_secs(5)).await.is_empty());

    // Phase 2: `projectInitializationComplete` refreshes diagnostics/hints/lenses/tokens and prevents later
    // `$/progress` spells from deferring background queries or fast-failing references again.
    peer.notify("workspace/projectInitializationComplete", json!({})).unwrap();
    eventually(|| s.requested("textDocument/diagnostic").len() > diag_before).await;
    eventually(|| {
        h.events
            .lock()
            .iter()
            .any(|e| matches!(e, IdeEvent::LspRefresh { kind: ide_core::event::LspRefreshKind::SemanticTokens, .. }))
    })
    .await;

    peer.notify("$/progress", json!({ "token": "later", "value": { "kind": "begin", "title": "Analyzing" } })).unwrap();
    h.wait_status(ROSLYN, ServerStatus::Busy).await;
    assert!(h.mgr.semantic_tokens_range(doc, full_range, CancellationToken::new()).await.unwrap().is_some());
    let found = h
        .mgr
        .references_streaming(doc, Pos { line: 1, col: 24 }, false, true, false, CancellationToken::new(), None)
        .await
        .unwrap();
    assert_eq!(found.locations.len(), 1);
    assert_eq!(s.requested("textDocument/references").len(), 1);

    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn references_partial_result_token_streams_batches_and_merges_final_response() {
    let h = harness(&[("mock", incremental_caps())]);
    let (doc, a) = h.open("a.mk", "fn foo() {}\nfoo();\n");
    let b = h.root.join("b.mk");
    std::fs::write(&b, "foo();\n").unwrap();
    let c = h.root.join("c.mk");
    std::fs::write(&c, "foo();\n").unwrap();
    h.wait_status("mock", ServerStatus::Ready).await;

    let loc = |path: &Path, line: u32| {
        json!({
            "uri": uri_of(path),
            "range": { "start": { "line": line, "character": 0 }, "end": { "line": line, "character": 3 } }
        })
    };
    let loc_a = loc(&a, 1);
    let loc_b = loc(&b, 0);
    let loc_c = loc(&c, 0);
    // Unescaped virtual URI + huge float character to verify `normalize_uris` and `clamp_positions`.
    let loc_virtual = json!({
        "uri": "csharp:/My Assembly/Foo.cs",
        "range": { "start": { "line": 0, "character": 0 }, "end": { "line": 0, "character": 9_999_999_999_999.0 } }
    });

    let gate1 = Arc::new(Gate::default());
    let gate2 = Arc::new(Gate::default());
    let s = h.launcher.state("mock");
    let loc_a_cl = loc_a.clone();
    let loc_b_cl = loc_b.clone();
    let loc_c_cl = loc_c.clone();
    let loc_v_cl = loc_virtual.clone();
    let gate1_srv = gate1.clone();
    let gate2_srv = gate2.clone();
    let call_num = Arc::new(AtomicUsize::new(0));
    let call_num_srv = call_num.clone();
    *s.responder.lock() = Some(Arc::new(move |state, method, params| {
        if method != "textDocument/references" {
            return None;
        }
        let n = call_num_srv.fetch_add(1, Ordering::SeqCst);
        let Some(token) = params.get("partialResultToken").and_then(Value::as_str) else {
            return Some(json!([loc_a_cl, loc_b_cl, loc_c_cl]));
        };
        let peer = state.peer();
        if n == 0 {
            peer.notify("$/progress", json!({ "token": token, "value": [loc_a_cl] })).unwrap();
            gate1_srv.hold();
            peer.notify("$/progress", json!({ "token": token, "value": [loc_b_cl, loc_v_cl] })).unwrap();
            gate2_srv.hold();
            // Include a duplicate of loc_b alongside the final tail loc_c to verify deduplication.
            Some(json!([loc_b_cl, loc_c_cl]))
        } else {
            // Pure LSP 3.17 mode: all results via `$/progress`, final response is `null`.
            peer.notify("$/progress", json!({ "token": token, "value": [loc_a_cl, loc_b_cl] })).unwrap();
            Some(Value::Null)
        }
    }));

    let partials: Arc<Mutex<Vec<usize>>> = Arc::new(Mutex::new(Vec::new()));
    let partials_cb = partials.clone();
    let gate1_cb = gate1.clone();
    let gate2_cb = gate2.clone();
    let on_partial = move |refs: References| {
        let len = refs.locations.len();
        partials_cb.lock().push(len);
        if len >= 1 {
            gate1_cb.open();
        }
        if len >= 3 {
            gate2_cb.open();
        }
    };
    let found = h
        .mgr
        .references_streaming(doc, Pos::new(0, 3), false, true, false, CancellationToken::new(), Some(&on_partial))
        .await
        .unwrap();

    assert_eq!(found.locations.len(), 4);
    assert!(found.locations.iter().any(|l| l.uri.as_deref() == Some("csharp:/My%20Assembly/Foo.cs")));
    let seen_partials = partials.lock().clone();
    assert!(
        seen_partials.contains(&1) && seen_partials.contains(&3),
        "expected deterministic partial updates [1, 3], got {seen_partials:?}"
    );
    // Partial result `$/progress` must not surface as a background Task bar.
    assert!(
        !h.events.lock().iter().any(|e| matches!(e, IdeEvent::Task { .. })),
        "partialResultToken progress leaked as IdeEvent::Task"
    );
    let first_req = s.requested("textDocument/references")[0].clone();
    assert!(first_req.get("partialResultToken").and_then(Value::as_str).is_some());

    // Pure LSP 3.17 mode (`null` final response after `$/progress` batch).
    let noop = |_: References| {};
    let pure = h
        .mgr
        .references_streaming(doc, Pos::new(0, 3), false, true, false, CancellationToken::new(), Some(&noop))
        .await
        .unwrap();
    assert_eq!(pure.locations.len(), 2);

    // Scoped probes (`project_wide = false`, e.g. Code Vision) must never send `partialResultToken`,
    // even when the caller supplies a partial callback.
    let scoped = h
        .mgr
        .references_streaming(doc, Pos::new(0, 3), false, false, false, CancellationToken::new(), Some(&noop))
        .await
        .unwrap();
    assert_eq!(scoped.locations.len(), 3);
    let third_req = s.requested("textDocument/references")[2].clone();
    assert!(third_req.get("partialResultToken").is_none());

    h.mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn references_partial_result_token_preserves_first_pass_during_widening() {
    let h = harness(&[("mock", incremental_caps())]);
    let (doc, a) = h.open("a.mk", "fn foo() {}\nfoo();\n");
    let b = h.root.join("b.mk");
    std::fs::write(&b, "foo();\n").unwrap();
    let c = h.root.join("c.mk");
    std::fs::write(&c, "foo();\n").unwrap();
    h.wait_status("mock", ServerStatus::Ready).await;

    let c_cand = c.clone();
    h.mgr.set_candidates_hook(Box::new(move |_, _| ide_lsp::CandidateFiles {
        files: vec![c_cand.clone()],
        limit_hit: false,
    }));

    let loc = |path: &Path, line: u32| {
        json!({
            "uri": uri_of(path),
            "range": { "start": { "line": line, "character": 0 }, "end": { "line": line, "character": 3 } }
        })
    };
    let loc_a = loc(&a, 1);
    let loc_b = loc(&b, 0);
    let loc_c = loc(&c, 0);

    let pass2_gate = Arc::new(Gate::default());
    let pass2_gate_srv = pass2_gate.clone();
    let calls = Arc::new(AtomicUsize::new(0));
    let calls_srv = calls.clone();
    let s = h.launcher.state("mock");
    *s.responder.lock() = Some(Arc::new(move |state, method, params| {
        if method != "textDocument/references" {
            return None;
        }
        let n = calls_srv.fetch_add(1, Ordering::SeqCst);
        let token = params.get("partialResultToken").and_then(Value::as_str).unwrap();
        let peer = state.peer();
        if n == 0 {
            peer.notify("$/progress", json!({ "token": token, "value": [loc_a, loc_b] })).unwrap();
            Some(json!([]))
        } else {
            peer.notify("$/progress", json!({ "token": token, "value": [loc_c] })).unwrap();
            pass2_gate_srv.hold();
            Some(json!([]))
        }
    }));

    let seen_counts: Arc<Mutex<Vec<usize>>> = Arc::new(Mutex::new(Vec::new()));
    let seen_cb = seen_counts.clone();
    let pass2_gate_cb = pass2_gate.clone();
    let on_partial = move |refs: References| {
        let len = refs.locations.len();
        seen_cb.lock().push(len);
        if len >= 3 {
            pass2_gate_cb.open();
        }
    };
    let found = h
        .mgr
        .references_streaming(doc, Pos::new(0, 3), false, true, false, CancellationToken::new(), Some(&on_partial))
        .await
        .unwrap();

    assert_eq!(found.locations.len(), 3);
    let counts = seen_counts.lock().clone();
    assert!(counts.contains(&3), "expected widened streaming update with 3 locations, got {counts:?}");
    // Monotonic: pass 2 streaming must never shrink the already-shown pass 1 results (2 -> 1).
    for pair in counts.windows(2) {
        assert!(pair[1] >= pair[0], "partial results shrank during widening: {counts:?}");
    }

    h.mgr.shutdown_all().await;
}

/// `basedpyright` `reportCallIssue` missing-argument errors for cross-file Pydantic `Field(<default>, ...)`
/// fields are dropped when every reported parameter has a positional default, and rewritten when a
/// genuinely required field (`Field(...)`) is also missing. Multiple calls to the same model share
/// one `textDocument/definition` lookup, and both live `publishDiagnostics` and `Inspect Code` agree.
#[tokio::test(flavor = "multi_thread")]
async fn basedpyright_pydantic_positional_field_defaults_sanitized_across_files() {
    let caps = json!({
        "textDocumentSync": 2,
        "definitionProvider": true,
    });
    let h = harness_configured("python", "py", &[("basedpyright", caps)], |_| {});

    let registry_path = h.root.join("registry.py");
    std::fs::write(
        &registry_path,
        concat!(
            "from typing import Any, Optional\n",
            "from pydantic import BaseModel, Field\n",
            "\n",
            "class ToolResult(BaseModel):\n",
            "    success: bool = Field(..., description=\"required\")\n",
            "    output: Any = Field(None, description=\"optional\")\n",
            "    error: Optional[str] = Field(None, description=\"optional\")\n",
            "    truncated: bool = Field(False, description=\"optional\")\n",
        ),
    )
    .unwrap();

    let handler_src = concat!(
        "from registry import ToolResult\n",
        "\n",
        "def run():\n",
        "    a = ToolResult(success=False, error=\"bad\")\n",
        "    b = ToolResult(success=False, error=\"again\")\n",
        "    c = ToolResult(error=\"missing success\")\n",
        "    return a, b, c\n",
    );
    let (doc, handler_path) = h.open("handler.py", handler_src);
    h.wait_status("basedpyright", ServerStatus::Ready).await;
    let s = h.launcher.state("basedpyright");
    eventually(|| !s.notified("textDocument/didOpen").is_empty()).await;

    let reg_uri = uri_of(&registry_path);
    *s.responder.lock() = Some(Arc::new(move |_, method, _| {
        if method == "textDocument/definition" {
            return Some(json!([{
                "uri": reg_uri,
                "range": { "start": { "line": 3, "character": 6 }, "end": { "line": 3, "character": 16 } }
            }]));
        }
        None
    }));

    s.peer()
        .notify(
            "textDocument/publishDiagnostics",
            json!({
                "uri": uri_of(&handler_path),
                "diagnostics": [
                    {
                        "range": { "start": { "line": 3, "character": 8 }, "end": { "line": 3, "character": 46 } },
                        "severity": 1,
                        "code": "reportCallIssue",
                        "source": "basedpyright",
                        "message": "Arguments missing for parameters \"output\", \"truncated\""
                    },
                    {
                        "range": { "start": { "line": 4, "character": 8 }, "end": { "line": 4, "character": 48 } },
                        "severity": 1,
                        "code": "reportCallIssue",
                        "source": "basedpyright",
                        "message": "Arguments missing for parameters \"output\", \"truncated\""
                    },
                    {
                        "range": { "start": { "line": 5, "character": 8 }, "end": { "line": 5, "character": 43 } },
                        "severity": 1,
                        "code": "reportCallIssue",
                        "source": "basedpyright",
                        "message": "Arguments missing for parameters \"success\", \"output\", \"truncated\""
                    }
                ]
            }),
        )
        .unwrap();

    eventually(|| {
        h.events.lock().iter().any(|e| matches!(e, IdeEvent::Diagnostics { path: p, .. } if **p == *handler_path))
    })
    .await;

    let emitted = h
        .events
        .lock()
        .iter()
        .rev()
        .find_map(|e| match e {
            IdeEvent::Diagnostics { path: p, items, .. } if **p == *handler_path => Some(items.clone()),
            _ => None,
        })
        .expect("diagnostics event");
    assert_eq!(emitted.len(), 1, "expected the two false positives to be dropped, leaving only missing `success`");
    assert_eq!(emitted[0].range.start.line, 5);
    assert_eq!(emitted[0].message, "Argument missing for parameter \"success\"");
    assert_eq!(
        s.requested("textDocument/definition").len(),
        1,
        "repeated calls to ToolResult in one publish must share a single definition request"
    );

    let inspected = h
        .mgr
        .document_diagnostics(doc, None, inspect_opts(), &CancellationToken::new())
        .await
        .unwrap()
        .expect("inspect result");
    assert_eq!(inspected.len(), 1);
    assert_eq!(inspected[0].range.start.line, 5);
    assert_eq!(inspected[0].message, "Argument missing for parameter \"success\"");

    h.mgr.shutdown_all().await;
}

/// Cross-file inheritance (`caller.py` -> `sub.py` -> `base.py` -> `pydantic.BaseModel`)
/// walks base classes via transient definition lookups and respects subclass overrides
/// that make an inherited field required again.
#[tokio::test(flavor = "multi_thread")]
async fn basedpyright_pydantic_positional_defaults_follow_cross_file_inheritance() {
    let caps = json!({
        "textDocumentSync": 2,
        "definitionProvider": true,
    });
    let h = harness_configured("python", "py", &[("basedpyright", caps)], |_| {});

    let base_path = h.root.join("base.py");
    std::fs::write(
        &base_path,
        concat!(
            "from typing import Any, Optional\n",
            "from pydantic import BaseModel, Field\n",
            "\n",
            "class BaseResult(BaseModel):\n",
            "    output: Any = Field(None)\n",
            "    title: Optional[str] = Field(None)\n",
        ),
    )
    .unwrap();

    let sub_path = h.root.join("sub.py");
    std::fs::write(
        &sub_path,
        concat!(
            "from pydantic import Field\n",
            "from base import BaseResult\n",
            "\n",
            "class SubResult(BaseResult):\n",
            "    title: str = Field(...)\n",
            "    extra: bool = Field(False)\n",
        ),
    )
    .unwrap();

    let caller_src = "from sub import SubResult\n\ndef run():\n    return SubResult()\n";
    let (_, caller_path) = h.open("caller.py", caller_src);
    h.wait_status("basedpyright", ServerStatus::Ready).await;
    let s = h.launcher.state("basedpyright");
    eventually(|| !s.notified("textDocument/didOpen").is_empty()).await;

    let caller_uri = uri_of(&caller_path);
    let sub_uri = uri_of(&sub_path);
    let base_uri = uri_of(&base_path);
    *s.responder.lock() = Some(Arc::new(move |_, method, params| {
        if method != "textDocument/definition" {
            return None;
        }
        let uri = params["textDocument"]["uri"].as_str()?;
        if uri == caller_uri {
            return Some(json!([{
                "uri": sub_uri,
                "range": { "start": { "line": 3, "character": 6 }, "end": { "line": 3, "character": 15 } }
            }]));
        }
        if uri == sub_uri {
            return Some(json!([{
                "uri": base_uri,
                "range": { "start": { "line": 3, "character": 6 }, "end": { "line": 3, "character": 16 } }
            }]));
        }
        None
    }));

    s.peer()
        .notify(
            "textDocument/publishDiagnostics",
            json!({
                "uri": uri_of(&caller_path),
                "diagnostics": [
                    {
                        "range": { "start": { "line": 3, "character": 11 }, "end": { "line": 3, "character": 22 } },
                        "severity": 1,
                        "code": "reportCallIssue",
                        "source": "basedpyright",
                        "message": "Arguments missing for parameters \"output\", \"title\", \"extra\""
                    }
                ]
            }),
        )
        .unwrap();

    eventually(|| {
        h.events.lock().iter().any(|e| matches!(e, IdeEvent::Diagnostics { path: p, .. } if **p == *caller_path))
    })
    .await;

    let emitted = h
        .events
        .lock()
        .iter()
        .rev()
        .find_map(|e| match e {
            IdeEvent::Diagnostics { path: p, items, .. } if **p == *caller_path => Some(items.clone()),
            _ => None,
        })
        .expect("diagnostics event");
    assert_eq!(emitted.len(), 1);
    assert_eq!(emitted[0].message, "Argument missing for parameter \"title\"");

    h.mgr.shutdown_all().await;
}

/// Cross-file models with a custom `def __init__` and plain Python functions are never suppressed.
#[tokio::test(flavor = "multi_thread")]
async fn basedpyright_keeps_missing_arguments_for_custom_init_and_functions() {
    let caps = json!({
        "textDocumentSync": 2,
        "definitionProvider": true,
    });
    let h = harness_configured("python", "py", &[("basedpyright", caps)], |_| {});

    let defs_path = h.root.join("defs.py");
    std::fs::write(
        &defs_path,
        concat!(
            "from typing import Optional\n",
            "from pydantic import BaseModel, Field\n",
            "\n",
            "class CustomInit(BaseModel):\n",
            "    x: Optional[str] = Field(None)\n",
            "    def __init__(self, x: str):\n",
            "        super().__init__(x=x)\n",
            "\n",
            "def helper(x: int):\n",
            "    return x\n",
        ),
    )
    .unwrap();

    let caller_src = "from defs import CustomInit, helper\n\ndef run():\n    a = CustomInit()\n    b = helper()\n";
    let (_, caller_path) = h.open("caller.py", caller_src);
    h.wait_status("basedpyright", ServerStatus::Ready).await;
    let s = h.launcher.state("basedpyright");
    eventually(|| !s.notified("textDocument/didOpen").is_empty()).await;

    let defs_uri = uri_of(&defs_path);
    *s.responder.lock() = Some(Arc::new(move |_, method, params| {
        if method != "textDocument/definition" {
            return None;
        }
        let line = params["position"]["line"].as_u64()?;
        let target_line = if line == 3 { 3 } else { 8 };
        Some(json!([{
            "uri": defs_uri,
            "range": { "start": { "line": target_line, "character": 0 }, "end": { "line": target_line, "character": 1 } }
        }]))
    }));

    s.peer()
        .notify(
            "textDocument/publishDiagnostics",
            json!({
                "uri": uri_of(&caller_path),
                "diagnostics": [
                    {
                        "range": { "start": { "line": 3, "character": 8 }, "end": { "line": 3, "character": 20 } },
                        "severity": 1,
                        "code": "reportCallIssue",
                        "source": "basedpyright",
                        "message": "Argument missing for parameter \"x\""
                    },
                    {
                        "range": { "start": { "line": 4, "character": 8 }, "end": { "line": 4, "character": 16 } },
                        "severity": 1,
                        "code": "reportCallIssue",
                        "source": "basedpyright",
                        "message": "Argument missing for parameter \"x\""
                    }
                ]
            }),
        )
        .unwrap();

    eventually(|| {
        h.events.lock().iter().any(|e| matches!(e, IdeEvent::Diagnostics { path: p, .. } if **p == *caller_path))
    })
    .await;

    let emitted = h
        .events
        .lock()
        .iter()
        .rev()
        .find_map(|e| match e {
            IdeEvent::Diagnostics { path: p, items, .. } if **p == *caller_path => Some(items.clone()),
            _ => None,
        })
        .expect("diagnostics event");
    assert_eq!(emitted.len(), 2, "custom __init__ and plain function errors must not be dropped");

    h.mgr.shutdown_all().await;
}

/// Built-in `languages/dockerfile.toml` pairs `dockerfile-language-server` (1st) with
/// `docker-language-server` (2nd): hovering a keyword short-circuits on the 1st server (0 requests
/// to the 2nd), while hovering a `FROM` image where the 1st returns `null` falls through to the 2nd.
#[tokio::test(flavor = "multi_thread")]
async fn dockerfile_dual_lsp_hover_short_circuits_keywords_and_falls_through_on_image() {
    let builtin = LanguageRegistry::load(None).unwrap();
    let dockerfile = builtin.get(&LanguageId::new("dockerfile")).expect("builtin dockerfile language").clone();
    assert_eq!(
        dockerfile.language_servers.iter().map(|s| s.name.as_str()).collect::<Vec<_>>(),
        vec!["dockerfile-language-server", "docker-language-server"],
        "dockerfile.toml must pair dockerfile-language-server first and docker-language-server second"
    );

    let dir = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(dir.path()).unwrap();
    let registry = Arc::new(LanguageRegistry::from_configs(vec![dockerfile]));
    let launcher = Arc::new(MockLauncher::default());
    let caps = json!({
        "textDocumentSync": 1,
        "hoverProvider": true,
    });
    *launcher.state("dockerfile-language-server").caps.lock() = caps.clone();
    *launcher.state("docker-language-server").caps.lock() = caps;

    let legacy = launcher.state("dockerfile-language-server");
    *legacy.responder.lock() = Some(Arc::new(|_, method, params| {
        if method != "textDocument/hover" {
            return None;
        }
        let col = params["position"]["character"].as_u64().unwrap_or(0);
        if col < 4 {
            Some(json!({ "contents": { "kind": "markdown", "value": "**FROM** instruction docs" } }))
        } else {
            Some(Value::Null)
        }
    }));

    let modern = launcher.state("docker-language-server");
    *modern.responder.lock() = Some(Arc::new(|_, method, _| {
        if method != "textDocument/hover" {
            return None;
        }
        Some(json!({ "contents": { "kind": "markdown", "value": "image hover from second server: golang:1.23" } }))
    }));

    let events = Arc::new(Mutex::new(Vec::new()));
    let sink = {
        let events = events.clone();
        Arc::new(move |e: IdeEvent| events.lock().push(e))
    };
    let mgr = LspManager::with_launcher(root.clone(), registry, sink, launcher.clone());
    let path = root.join("Dockerfile");
    let text = "FROM golang:1.23 AS builder\n";
    std::fs::write(&path, text).unwrap();
    let doc = DocId::next();
    mgr.did_open(doc, &path, &LanguageId::new("dockerfile"), 1, text);
    eventually(|| {
        let ready: Vec<_> =
            mgr.servers().into_iter().filter(|s| s.status == ServerStatus::Ready).map(|s| s.name).collect();
        ready.iter().any(|n| n == "dockerfile-language-server") && ready.iter().any(|n| n == "docker-language-server")
    })
    .await;

    // 1. Hover on `FROM` keyword -> 1st server answers and short-circuits; 2nd gets 0 hover requests.
    let kw_hover = mgr.hover(doc, Pos::new(0, 1), CancellationToken::new()).await.unwrap().expect("keyword hover");
    assert!(kw_hover.contents.value.contains("FROM"), "unexpected keyword hover: {}", kw_hover.contents.value);
    assert_eq!(modern.requested("textDocument/hover").len(), 0, "2nd server must not be queried on keyword hover");

    // 2. Hover on `golang:1.23` -> 1st returns null, falls through to 2nd.
    let img_hover = mgr.hover(doc, Pos::new(0, 8), CancellationToken::new()).await.unwrap().expect("image hover");
    assert!(
        img_hover.contents.value.contains("second server"),
        "expected hover from the second server, got: {}",
        img_hover.contents.value
    );
    assert_eq!(modern.requested("textDocument/hover").len(), 1);

    mgr.shutdown_all().await;
}

/// Built-in defaults keep the networked Docker Hub tag hints and Docker Scout vulnerability
/// scanning off; user settings can opt back in without changing the language definition.
#[test]
fn dockerfile_language_server_defaults_keep_network_features_off_and_settings_enable_them() {
    let builtin = LanguageRegistry::load(None).unwrap();
    let dockerfile = builtin.get(&LanguageId::new("dockerfile")).expect("builtin dockerfile language").clone();
    let modern = dockerfile
        .language_servers
        .iter()
        .find(|s| s.name == "docker-language-server")
        .expect("docker-language-server paired with dockerfile");
    assert_eq!(
        modern.features,
        vec!["diagnostics".to_owned(), "code-action".to_owned(), "hover".to_owned()],
        "Docker Hub tag inlay hints must be off by default"
    );
    let mut modern_cfg = modern.clone();
    let options = serde_json::to_value(modern_cfg.initialization_options.as_ref().expect("default options")).unwrap();
    assert_eq!(
        options.pointer("/docker/lsp/experimental/vulnerabilityScanning"),
        Some(&json!(false)),
        "Docker Scout vulnerability scanning must be off by default"
    );

    // The settings.toml snippet from the docs opts both features back in.
    let layer: toml::Table = toml::from_str(
        r#"
[languageServers.docker-language-server]
features = ["diagnostics", "code-action", "hover", "inlay-hint"]

[languageServers.docker-language-server.initializationOptions.docker.lsp.experimental]
vulnerabilityScanning = true
"#,
    )
    .unwrap();
    let settings: ide_core::settings::Settings = serde_json::from_value(serde_json::to_value(layer).unwrap()).unwrap();
    ide_sdk::apply::server_protocol_overrides(&mut modern_cfg, &settings);
    assert!(
        modern_cfg.features.iter().any(|f| f == "inlay-hint"),
        "user settings must be able to enable Docker Hub tag hints"
    );
    let options = serde_json::to_value(modern_cfg.initialization_options.as_ref().unwrap()).unwrap();
    assert_eq!(
        options.pointer("/docker/lsp/experimental/vulnerabilityScanning"),
        Some(&json!(true)),
        "user settings must be able to enable Docker Scout"
    );
    assert_eq!(
        options.pointer("/docker/lsp/experimental/scout/vulnerabilites"),
        Some(&json!(true)),
        "enabling scanning keeps the Scout defaults"
    );
}

/// Online mode restricts diagnostics to `docker-language-server` (silencing legacy pushes);
/// offline fallback restores diagnostics on `dockerfile-language-server` (with `.` sanitization).
#[tokio::test(flavor = "multi_thread")]
async fn dockerfile_dual_lsp_diagnostics_gate_online_and_offline() {
    let builtin = LanguageRegistry::load(None).unwrap();
    let dockerfile = builtin.get(&LanguageId::new("dockerfile")).expect("builtin dockerfile language").clone();
    assert_eq!(dockerfile.language_servers.len(), 2, "expected paired Dockerfile language servers");

    let dir = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(dir.path()).unwrap();
    let registry = Arc::new(LanguageRegistry::from_configs(vec![dockerfile]));
    let launcher = Arc::new(MockLauncher::default());
    *launcher.state("dockerfile-language-server").caps.lock() = incremental_caps();
    *launcher.state("docker-language-server").caps.lock() = incremental_caps();

    let events = Arc::new(Mutex::new(Vec::new()));
    let sink = {
        let events = events.clone();
        Arc::new(move |e: IdeEvent| events.lock().push(e))
    };
    let mgr = LspManager::with_launcher(root.clone(), registry, sink, launcher.clone());

    let online = Arc::new(AtomicBool::new(true));
    let online_hook = online.clone();
    mgr.set_config_hook(Box::new(move |cfg, _| {
        if cfg.name == "dockerfile-language-server"
            && !online_hook.load(Ordering::Acquire)
            && !cfg.features.iter().any(|f| f == "diagnostics")
        {
            cfg.features.push("diagnostics".into());
        }
    }));

    let path = root.join("Dockerfile");
    let text = "FROM golang:1.23\nCOPY go.mod go.sum .\nCOPY go.mod go.sum bad\n";
    std::fs::write(&path, text).unwrap();
    let doc = DocId::next();
    mgr.did_open(doc, &path, &LanguageId::new("dockerfile"), 1, text);
    eventually(|| mgr.servers().iter().filter(|s| s.status == ServerStatus::Ready).count() == 2).await;

    let legacy = launcher.state("dockerfile-language-server");
    let modern = launcher.state("docker-language-server");
    eventually(|| !legacy.notified("textDocument/didOpen").is_empty()).await;
    eventually(|| !modern.notified("textDocument/didOpen").is_empty()).await;

    // Online: both publish diagnostics, ONLY docker-language-server reaches UI.
    let legacy_msg =
        "When using COPY with more than one source file, the destination must be a directory and end with a / or a \\";
    legacy
        .peer()
        .notify(
            "textDocument/publishDiagnostics",
            json!({
                "uri": uri_of(&path),
                "diagnostics": [{
                    "range": { "start": { "line": 2, "character": 19 }, "end": { "line": 2, "character": 22 } },
                    "severity": 1,
                    "code": 23,
                    "source": "dockerfile-utils",
                    "message": legacy_msg
                }]
            }),
        )
        .unwrap();
    modern
        .peer()
        .notify(
            "textDocument/publishDiagnostics",
            json!({
                "uri": uri_of(&path),
                "diagnostics": [{
                    "range": { "start": { "line": 0, "character": 0 }, "end": { "line": 0, "character": 16 } },
                    "severity": 2,
                    "code": "FromAsCasing",
                    "source": "docker-language-server",
                    "message": "buildkit check"
                }]
            }),
        )
        .unwrap();

    eventually(|| {
        events.lock().iter().any(|e| {
            matches!(e, IdeEvent::Diagnostics { path: p, source, items } if **p == *path && source == "docker-language-server" && items.len() == 1)
        })
    })
    .await;
    assert!(
        !events.lock().iter().any(|e| matches!(e, IdeEvent::Diagnostics { source, items, .. } if source == "dockerfile-language-server" && !items.is_empty())),
        "legacy diagnostics must be gated off while online"
    );

    // Offline fallback: flip to offline, reconfigure, legacy publishes `.` + `bad`, only `bad` arrives.
    online.store(false, Ordering::Release);
    mgr.reconfigure().await;
    eventually(|| {
        mgr.servers().iter().any(|s| s.name == "dockerfile-language-server" && s.status == ServerStatus::Ready)
            && legacy.launches.load(Ordering::SeqCst) >= 2
    })
    .await;
    eventually(|| legacy.notified("textDocument/didOpen").len() >= 2).await;

    legacy
        .peer()
        .notify(
            "textDocument/publishDiagnostics",
            json!({
                "uri": uri_of(&path),
                "diagnostics": [
                    {
                        "range": { "start": { "line": 1, "character": 19 }, "end": { "line": 1, "character": 20 } },
                        "severity": 1,
                        "code": 23,
                        "source": "dockerfile-utils",
                        "message": legacy_msg
                    },
                    {
                        "range": { "start": { "line": 2, "character": 19 }, "end": { "line": 2, "character": 22 } },
                        "severity": 1,
                        "code": 23,
                        "source": "dockerfile-utils",
                        "message": legacy_msg
                    }
                ]
            }),
        )
        .unwrap();

    eventually(|| {
        events.lock().iter().any(|e| {
            matches!(e, IdeEvent::Diagnostics { path: p, source, items } if **p == *path && source == "dockerfile-language-server" && !items.is_empty())
        })
    })
    .await;
    let offline_items = events
        .lock()
        .iter()
        .rev()
        .find_map(|e| match e {
            IdeEvent::Diagnostics { path: p, source, items }
                if **p == *path && source == "dockerfile-language-server" =>
            {
                Some(items.clone())
            }
            _ => None,
        })
        .unwrap();
    assert_eq!(offline_items.len(), 1);
    assert_eq!(offline_items[0].range.start.line, 2);

    // Manual restart invokes the restart hook so cached Buildx probes are invalidated.
    let restarted = Arc::new(Mutex::new(Vec::<String>::new()));
    let restarted_hook = restarted.clone();
    mgr.set_restart_hook(Box::new(move |name| {
        restarted_hook.lock().push(name.to_owned());
    }));
    let modern_id = mgr.servers().into_iter().find(|s| s.name == "docker-language-server").unwrap().id;
    mgr.restart(modern_id).await.unwrap();
    assert!(restarted.lock().iter().any(|n| n == "docker-language-server"));

    // did_save on Dockerfile invokes dockerfile_probe_hook and reconfigures ONLY when state flips.
    let launches_before = legacy.launches.load(Ordering::SeqCst);
    let should_flip = Arc::new(AtomicBool::new(false));
    let flip_flag = should_flip.clone();
    let probe_calls = Arc::new(AtomicUsize::new(0));
    let probe_calls_hook = probe_calls.clone();
    mgr.set_dockerfile_probe_hook(Box::new(move |_| {
        probe_calls_hook.fetch_add(1, Ordering::SeqCst);
        flip_flag.swap(false, Ordering::AcqRel)
    }));
    mgr.did_save(doc, text);
    eventually(|| probe_calls.load(Ordering::SeqCst) == 1).await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(
        legacy.launches.load(Ordering::SeqCst),
        launches_before,
        "steady probe on did_save must not restart servers"
    );

    // Now flip back to online on save -> reconfigure_soon() restarts legacy without diagnostics.
    online.store(true, Ordering::Release);
    should_flip.store(true, Ordering::Release);
    mgr.did_save(doc, text);
    eventually(|| probe_calls.load(Ordering::SeqCst) == 2).await;
    eventually(|| legacy.launches.load(Ordering::SeqCst) > launches_before).await;

    mgr.shutdown_all().await;
}

/// A rename check of `a.ts`, which the editor has open, and `b.ts`: `step` runs in the server before
/// each tsserver request with the number of `updateOpen` requests so far. Returns those requests.
async fn rename_check_requests(
    h: &Harness,
    a: DocId,
    step: impl Fn(&str, usize) -> Option<Value> + Send + Sync + 'static,
) -> (Vec<Value>, ide_core::IdeResult<RenameCheck>) {
    let s = h.launcher.state("vtsls");
    let paths = [h.root.join("a.ts"), h.root.join("b.ts")];
    let names = paths.clone();
    let updates = Arc::new(AtomicUsize::new(0));
    *s.responder.lock() = Some(Arc::new(move |_, method, params| {
        if method != "workspace/executeCommand" {
            return None;
        }
        let command = params["arguments"][0].as_str().unwrap();
        let update = usize::from(command == "updateOpen");
        let count = updates.fetch_add(update, Ordering::SeqCst) + update;
        if let Some(answer) = step(command, count) {
            return Some(answer);
        }
        let body = if command == "projectInfo" { json!({ "fileNames": names }) } else { json!([]) };
        Some(json!({ "success": true, "body": body }))
    }));
    let edits = vec![ide_core::TextEdit { range: rng(0, 0, 0, 3), new_text: "new".into() }];
    let files = paths.iter().map(|p| FileEdit::Edit { path: p.clone().into(), edits: edits.clone(), version: None });
    let baseline =
        h.mgr.rename_baseline(a, WorkspaceEdit { files: files.collect(), ..Default::default() }).await.unwrap();
    std::fs::write(&paths[1], "new();").unwrap();
    h.mgr.did_change(a, 2, &[change(rng(0, 0, 0, 3), "new")], &|| unreachable!());
    let check = h.mgr.rename_check_after(a, baseline.token).await;
    let commands = s.commands.lock();
    let updates = commands.iter().filter(|c| c[0] == "updateOpen").map(|c| c[1].clone());
    (updates.collect(), check)
}

fn rename_check_harness() -> (Harness, DocId) {
    let mut caps = incremental_caps();
    caps["executeCommandProvider"]["commands"] = json!(["typescript.tsserverRequest"]);
    let h = harness_configured("typescript", "ts", &[("vtsls", caps)], |cfg| cfg.tsserver_project = true);
    std::fs::write(h.root.join("b.ts"), "old();").unwrap();
    let (a, _) = h.open("a.ts", "old();");
    (h, a)
}

/// Typed text reaches vtsls before the text is put back or after it, however much is typed.
#[tokio::test(flavor = "multi_thread")]
async fn a_rename_check_puts_the_text_back_once_while_the_user_types() {
    let (h, a) = rename_check_harness();
    h.wait_status("vtsls", ServerStatus::Ready).await;
    let mgr = h.mgr.clone();
    let version = Mutex::new(2);
    let (updates, check) = rename_check_requests(&h, a, move |_, count| {
        if count > 0 {
            let mut version = version.lock();
            *version += 1;
            mgr.did_change(a, *version, &[change(rng(0, 0, 0, 0), "x")], &|| unreachable!());
        }
        None
    })
    .await;
    assert!(check.is_err(), "the text changed: {check:?}");
    // vtsls passes typed text on before any request but `updateOpen`, which would otherwise insert it twice.
    let s = h.launcher.state("vtsls");
    let commands: Vec<Value> = s.commands.lock().iter().map(|c| c[0].clone()).collect();
    assert_eq!(commands[commands.len() - 3..], ["status", "updateOpen", "updateOpen"]);
    assert_eq!(updates.len(), 3, "{updates:?}");
    assert!(updates[1]["openFiles"][0]["fileContent"].as_str().unwrap().ends_with("xnew();"), "{updates:?}");
    // tsserver fails an assertion, and vtsls exits, when a file it does not have open is closed.
    assert!(updates[1].get("closedFiles").is_none(), "{updates:?}");
    assert_eq!(updates[2], json!({ "closedFiles": [h.root.join("b.ts")] }));
    assert_eq!(s.launches.load(Ordering::SeqCst), 1);
}

/// Tabs opened or closed while tsserver holds the old text belong to the editor from then on.
#[tokio::test(flavor = "multi_thread")]
async fn a_rename_check_leaves_tabs_opened_or_closed_meanwhile_to_the_editor() {
    for (during, close_again) in [(1, false), (1, true), (2, true)] {
        let (h, a) = rename_check_harness();
        h.wait_status("vtsls", ServerStatus::Ready).await;
        let (mgr, b, lang) = (h.mgr.clone(), h.root.join("b.ts"), h.lang.clone());
        let (updates, _) = rename_check_requests(&h, a, move |command, count| {
            if command != "updateOpen" || count != during {
                return None;
            }
            let doc = DocId::next();
            mgr.did_open(doc, &b, &lang, 1, "new();");
            if close_again {
                mgr.did_change(doc, 2, &[change(rng(0, 0, 0, 0), " ")], &|| unreachable!());
                mgr.did_close(doc);
            }
            std::fs::write(b.with_file_name("a.ts"), "new();").unwrap();
            mgr.did_close(a);
            None
        })
        .await;
        let closed = &updates.last().unwrap()["closedFiles"];
        assert_eq!(*closed, if close_again { json!([h.root.join("b.ts")]) } else { json!([]) });
        assert_eq!(updates.len(), 3, "{updates:?}");
        // Closed in the editor during the check, `a.ts` stays closed. `b.ts` is opened first in case the
        // editor closed it in tsserver, and closed unless the editor has it open.
        let files: Vec<&Value> = updates[1]["openFiles"].as_array().unwrap().iter().map(|f| &f["file"]).collect();
        let (a, b) = (json!(h.root.join("a.ts")), json!(h.root.join("b.ts")));
        assert_eq!(files, if during == 1 { vec![&b] } else { vec![&a, &b] });
    }
}

/// Diagnostics vtsls computed while tsserver held the old text would stay in Problems, also those of a
/// file the rename does not change.
#[tokio::test(flavor = "multi_thread")]
async fn a_rename_check_has_open_files_diagnosed_again_whether_it_succeeds_or_not() {
    for fails in [false, true] {
        let (h, a) = rename_check_harness();
        h.open("c.ts", "other();");
        h.wait_status("vtsls", ServerStatus::Ready).await;
        let (_, check) = rename_check_requests(&h, a, move |command, count| {
            (fails && count == 1 && command == "semanticDiagnosticsSync").then(|| json!({ "success": false }))
        })
        .await;
        assert_eq!(check.is_err(), fails, "{check:?}");
        let s = h.launcher.state("vtsls");
        let again = || {
            let empty = |p: &Value| p["contentChanges"] == json!([]);
            let changes: Vec<Value> = s.notified("textDocument/didChange").into_iter().filter(empty).collect();
            uris(&changes).into_iter().collect::<HashSet<_>>()
        };
        let open = HashSet::from([uri_of(&h.root.join("a.ts")), uri_of(&h.root.join("c.ts"))]);
        eventually(|| again() == open).await;
        assert_eq!(s.docs.lock()[&uri_of(&h.root.join("a.ts"))], "new();");
    }
}
