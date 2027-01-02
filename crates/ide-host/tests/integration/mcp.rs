use crate::common;

use ide_core::{
    CancellationToken, ChangeSet, Diagnostic, IdeEvent, Pos, Range, Severity, TextChange, event::McpUiRequest,
};
use ide_db::{DataSource, DbDriver};
use ide_host::mcp::{BackgroundProjects, FileProblems, FocusedEditor, Registry};
use ide_host::{Host, HostConfig};
use ide_mcp::ToolRegistry;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::Arc;

struct Harness {
    host: Arc<Host>,
    root: PathBuf,
    tmp: tempfile::TempDir,
    /// Every event, with the window whose sink it was emitted on.
    events: Arc<std::sync::Mutex<Vec<(String, IdeEvent)>>>,
}
impl Harness {
    fn new() -> Self {
        Self::for_host(true)
    }

    fn for_host(local_desktop: bool) -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap().join("project");
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::write(root.join("src/a.txt"), "old text\nneedle needle\n").unwrap();
        std::fs::write(root.join("src/b.txt"), "needle\n").unwrap();
        std::fs::create_dir_all(root.join("ignored")).unwrap();
        std::fs::write(root.join("ignored/a.txt"), "needle\n").unwrap();
        std::fs::write(root.join(".gitignore"), "ignored/\n").unwrap();
        let events = Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = events.clone();
        let host = Host::new(HostConfig {
            sink_for: Box::new(move |window| {
                let (window, events) = (window.to_owned(), sink.clone());
                Arc::new(move |e| events.lock().unwrap().push((window.clone(), e)))
            }),
            local_data_dir: tmp.path().join("local"),
            ..common::host_config(tmp.path())
        });
        let host = Arc::new(if local_desktop { host.with_local_desktop() } else { host });
        host.open_project("main", &root).unwrap();
        Self { host, root, tmp, events }
    }
    async fn trust(&self) {
        self.host.set_project_trust(&self.root, true, false).await.unwrap();
    }
    async fn error(&self, name: &str, args: Value) -> String {
        let (host, root, name) = (self.host.clone(), self.root.clone(), name.to_owned());
        let e = tokio::task::spawn_blocking(move || {
            Registry::new(host).call(&root, &name, &args.to_string(), CancellationToken::new())
        })
        .await
        .unwrap()
        .unwrap_err();
        match e {
            ide_mcp::ToolCallError::Failed(e) | ide_mcp::ToolCallError::UnknownTool(e) => e,
        }
    }
    async fn request(&self) -> u32 {
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            loop {
                if let Some(id) = self.events.lock().unwrap().iter().rev().find_map(|(_, e)| match e {
                    IdeEvent::McpRequest { id, .. } => Some(*id),
                    _ => None,
                }) {
                    return id;
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap()
    }
    /// The requests `window` shows: asked there and not closed since.
    fn shown(&self, window: &str) -> Vec<(u32, McpUiRequest)> {
        let mut shown = Vec::new();
        for (_, event) in self.events.lock().unwrap().iter().filter(|(w, _)| w == window) {
            match event {
                IdeEvent::McpRequest { id, request } => shown.push((*id, request.clone())),
                IdeEvent::McpRequestClosed { id } => shown.retain(|(open, _)| open != id),
                _ => {}
            }
        }
        shown
    }
    /// Waits until `window` shows `count` requests, and returns them.
    async fn shown_in(&self, window: &str, count: usize) -> Vec<(u32, McpUiRequest)> {
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            loop {
                let shown = self.shown(window);
                if shown.len() >= count {
                    return shown;
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("{window} shows no {count} requests"))
    }
    /// The request `window` shows, once it shows one.
    async fn request_in(&self, window: &str) -> (u32, McpUiRequest) {
        self.shown_in(window, 1).await.pop().unwrap()
    }
    /// Whether `window` was told that request `id` closed.
    fn closed_in(&self, window: &str, id: u32) -> bool {
        let events = self.events.lock().unwrap();
        events
            .iter()
            .any(|(w, e)| w == window && matches!(e, IdeEvent::McpRequestClosed { id: closed } if *closed == id))
    }
    /// Reports `window` focused, as its frontend does when the user brings it to the front.
    fn focus(&self, window: &str) {
        self.host.mcp_reports.set_focused_editor(window, None, true);
    }
    /// Opens the window `second` on the folder `second` next to the open project.
    fn open_second(&self) -> PathBuf {
        let second = self.root.parent().unwrap().join("second");
        std::fs::create_dir_all(&second).unwrap();
        self.host.open_project("second", &second).unwrap();
        second
    }
    async fn call(&self, name: &str, args: Value) -> String {
        let (host, root, name) = (self.host.clone(), self.root.clone(), name.to_owned());
        tokio::task::spawn_blocking(move || {
            Registry::new(host).call(&root, &name, &args.to_string(), CancellationToken::new())
        })
        .await
        .unwrap()
        .unwrap()
    }
    async fn json(&self, name: &str, args: Value) -> Value {
        serde_json::from_str(&self.call(name, args).await).unwrap()
    }
    fn set(&self, key: &str, value: Value) {
        let key = format!("mcpServer.{key}");
        self.host.global_settings.set(ide_workspace::SettingsScope::Global, &key, value).unwrap();
    }
    /// The folder `inventory` next to the open project, listed to be served without a window.
    fn serve_inventory(&self) -> PathBuf {
        let inventory = self.root.parent().unwrap().join("inventory");
        std::fs::create_dir_all(inventory.join("src")).unwrap();
        std::fs::write(inventory.join("src/stock.txt"), "forty crates\n").unwrap();
        self.set("enabled", json!(true));
        self.set("backgroundProjects", json!("listed"));
        self.set("backgroundProjectPaths", json!([inventory]));
        inventory
    }
    /// Roots of the projects loaded without a window.
    fn background(&self) -> Vec<PathBuf> {
        let loaded = self.host.mcp_background.snapshot(&self.host, std::time::Instant::now());
        loaded.into_iter().map(|project| project.root.into_path_buf()).collect()
    }
    /// A tool call for the project at `root`: its text, or its error.
    async fn call_at(&self, root: &Path, name: &str, args: Value) -> Result<String, String> {
        let (host, root, name) = (self.host.clone(), root.to_owned(), name.to_owned());
        let call = move || Registry::new(host).call(&root, &name, &args.to_string(), CancellationToken::new());
        tokio::task::spawn_blocking(call).await.unwrap().map_err(|e| match e {
            ide_mcp::ToolCallError::Failed(e) | ide_mcp::ToolCallError::UnknownTool(e) => e,
        })
    }
    fn server(&self) -> (ide_mcp::McpServer, PathBuf) {
        let discovery = ide_mcp::discovery_path(self.tmp.path());
        let registry = Arc::new(Registry::new(self.host.clone()));
        let runtime = tokio::runtime::Handle::current();
        (
            ide_mcp::McpServer::start_with(
                registry,
                Some(discovery.clone()),
                &runtime,
                ide_mcp::ServerOptions::default(),
            )
            .unwrap(),
            discovery,
        )
    }
}
impl Drop for Harness {
    fn drop(&mut self) {
        self.host.close_project("main");
        self.host.close_project("second");
        for root in self.background() {
            self.host.close_project(&BackgroundProjects::key(&root));
        }
    }
}

/// What the stdio bridge started in `folder` answers to `requests`, by request id.
async fn bridged(discovery: &Path, folder: &Path, requests: &[Value]) -> Vec<Value> {
    let input: String = requests.iter().map(|request| format!("{request}\n")).collect();
    let mut output = Vec::new();
    ide_mcp::stdio::bridge(discovery, folder, input.as_bytes(), &mut output).await.unwrap();
    let mut replies: Vec<Value> =
        String::from_utf8(output).unwrap().lines().map(|line| serde_json::from_str(line).unwrap()).collect();
    replies.sort_by_key(|reply| reply["id"].as_i64());
    replies
}

fn rpc(id: u32, method: &str, params: Value) -> Value {
    json!({"jsonrpc":"2.0","id":id,"method":method,"params":params})
}

#[tokio::test(flavor = "multi_thread")]
async fn reads_unsaved_text_and_searches_the_overlay_with_a_limit() {
    let h = Harness::new();
    let p = h.host.project("main").unwrap();
    let doc = p.documents.open(&h.root.join("src/a.txt")).unwrap();
    p.documents
        .edit(
            doc.id,
            doc.version,
            ChangeSet { changes: vec![TextChange { from: 0, to: 3, insert: "fresh needle".into() }] },
        )
        .unwrap();
    assert_eq!(
        h.call("read_file", json!({"file_path":"src/a.txt","offset":1,"limit":5})).await,
        "L1: fresh needle text\nL2: needle needle\nL3: "
    );
    let found = h.json("search_text", json!({"q":"needle","limit":2})).await;
    assert_eq!(found["items"].as_array().unwrap().len(), 2);
    assert_eq!(found["more"], true);
    assert_eq!(found["nextOffset"], 2);
    // The next page goes on where this one ended.
    let every = h.json("search_text", json!({"q":"needle","limit":20})).await["items"].as_array().unwrap().clone();
    let next = h.json("search_text", json!({"q":"needle","limit":2,"offset":2})).await;
    assert_eq!(next["items"].as_array().unwrap()[..], every[2..every.len().min(4)]);
    let all = h.json("search_text", json!({"q":"fresh","limit":20})).await;
    assert_eq!(all["items"][0]["filePath"], "src/a.txt");
    // The matched line comes with the result (unsaved text included), and lines around it on request.
    assert_eq!(all["items"][0]["lineText"], "fresh needle text");
    assert!(all["items"][0].get("contextAfter").is_none());
    let after = h.json("search_text", json!({"q":"fresh","context":"+1"})).await;
    assert_eq!(after["items"][0]["contextAfter"], json!(["needle needle"]));
    let before = h.json("search_regex", json!({"q":"needle needle","context":"-1"})).await;
    assert_eq!(before["items"][0]["lineText"], "needle needle");
    assert_eq!(before["items"][0]["contextBefore"], json!(["fresh needle text"]));
    let bad = h.error("search_text", json!({"q":"fresh","context":"around"})).await;
    assert!(bad.contains("context must be"), "{bad}");
    let all = h.json("search_text", json!({"q":"needle","limit":20})).await;
    assert!(all["items"].as_array().unwrap().iter().all(|v| !v["filePath"].as_str().unwrap().contains("ignored")));
    let files = h.json("search_file", json!({"q":"*.txt","paths":["src/**"]})).await;
    assert_eq!(files["items"], json!([{"filePath":"src/a.txt"},{"filePath":"src/b.txt"}]));
    let regex = h.json("search_regex", json!({"q":"fresh\\s+needle"})).await;
    assert_eq!(regex["items"][0]["startColumn"], 1);
    assert_eq!(std::fs::read_to_string(h.root.join("src/a.txt")).unwrap(), "old text\nneedle needle\n");
}

#[tokio::test(flavor = "multi_thread")]
async fn external_library_reads_require_project_trust() {
    let h = Harness::new();
    let library = h.tmp.path().join("library");
    std::fs::create_dir(&library).unwrap();
    let file = library.join("fixture.txt");
    std::fs::write(&file, "library text").unwrap();
    let project = h.host.project("main").unwrap();
    project
        .settings
        .set(
            ide_workspace::SettingsScope::Project,
            "projectStructure.libraries",
            json!([{"name": "sample", "sources": [library]}]),
        )
        .unwrap();
    assert!(h.error("read_file", json!({"file_path": file})).await.contains("outside"));
    assert!(h.error("list_directory_tree", json!({"directoryPath": library})).await.contains("outside"));
    h.trust().await;
    assert_eq!(h.call("read_file", json!({"file_path": file})).await, "L1: library text");
}

#[tokio::test(flavor = "multi_thread")]
async fn every_match_of_a_long_line_is_found_once() {
    let h = Harness::new();
    std::fs::write(
        h.root.join("src/min.js"),
        format!("a=1;{}b='longneedle';{}longneedle\n", "x".repeat(2000), "y".repeat(2000)),
    )
    .unwrap();
    let found = h.json("search_text", json!({"q":"longneedle","limit":20})).await;
    let columns: Vec<_> = found["items"].as_array().unwrap().iter().map(|i| i["startColumn"].clone()).collect();
    assert_eq!(columns, [json!(2008), json!(4020)], "{found}");
}

#[tokio::test(flavor = "multi_thread")]
async fn window_reports_supply_editor_selection_and_problems_then_disappear_on_close() {
    let h = Harness::new();
    let path = h.root.join("src/a.txt");
    h.host.mcp_reports.set_open_editors("main", vec![path.clone()]);
    h.host.mcp_reports.set_focused_editor(
        "main",
        Some(FocusedEditor {
            path: path.clone().into(),
            selection: Range::new(Pos::new(1, 2), Pos::new(1, 4)),
            agent_fallback: false,
            selected_text: "ed".into(),
        }),
        true,
    );
    let d = Diagnostic {
        range: Range::point(Pos::new(1, 2)),
        severity: Severity::Warning,
        message: "reported warning".into(),
        source: Some("inspection".into()),
        code: None,
        unnecessary: false,
        deprecated: false,
        server: None,
    };
    h.host.mcp_reports.report_problems("main", true, vec![FileProblems { path: path.clone().into(), items: vec![d] }]);
    assert_eq!(h.json("get_all_open_file_paths", json!({})).await["openFiles"], json!(["src/a.txt"]));
    let focused = h.json("get_current_file", json!({})).await;
    assert_eq!(focused["selectedText"], "ed");
    assert_eq!(focused["selection"]["startColumn"], 3);
    assert_eq!(focused["visible"], true);
    let problems = h.json("get_file_problems", json!({"filePath":"src/a.txt","errorsOnly":false})).await;
    assert_eq!(problems["errors"][0]["description"], "reported warning");
    assert_eq!(h.json("get_project_problems", json!({})).await["files"], json!([]), "errors only by default");
    let all = h.json("get_project_problems", json!({"errorsOnly":false})).await;
    assert_eq!((all["files"].as_array().unwrap().len(), &all["total"]), (1, &json!(1)));
    h.host.close_project("main");
    h.host.open_project("main", &h.root).unwrap();
    assert_eq!(h.json("get_all_open_file_paths", json!({})).await["openFiles"], json!([]));
    assert_eq!(h.json("get_current_file", json!({})).await, json!({}));
    assert_eq!(h.json("get_project_problems", json!({})).await["files"], json!([]));
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_tab_selection_is_current_only_in_its_window_and_does_not_claim_focus() {
    let h = Harness::new();
    h.host.open_project("other", &h.root).unwrap();
    let reports = &h.host.mcp_reports;
    reports.set_focused_editor(
        "main",
        Some(FocusedEditor {
            path: h.root.join("src/a.txt").into(),
            selection: Range::new(Pos::new(1, 2), Pos::new(1, 4)),
            selected_text: "ed".into(),
            agent_fallback: true,
        }),
        true,
    );
    let current = h.json("get_current_file", json!({})).await;
    assert_eq!(current["filePath"], "src/a.txt");
    assert_eq!(current["visible"], false);
    assert_eq!(current["selectedText"], "ed");
    assert_eq!(current["selection"]["startColumn"], 3);
    assert_eq!(h.json("get_all_open_file_paths", json!({})).await["activeFilePath"], Value::Null);
    reports.set_focused_editor("other", None, true);
    assert_eq!(h.json("get_current_file", json!({})).await, json!({}));
}

#[tokio::test(flavor = "multi_thread")]
async fn editor_tools_answer_for_the_window_of_the_project_used_last() {
    let h = Harness::new();
    h.host.open_project("twin", &h.root).unwrap();
    let report = |window: &str, file: &str| {
        h.host.mcp_reports.set_focused_editor(
            window,
            Some(FocusedEditor {
                path: h.root.join(file).into(),
                selection: Range::new(Pos::new(0, 0), Pos::new(0, 0)),
                selected_text: String::new(),
                agent_fallback: false,
            }),
            true,
        );
    };
    report("main", "src/a.txt");
    report("twin", "src/b.txt");
    // The user moves on to another project's window; the project keeps its last window.
    h.open_second();
    h.focus("second");
    assert_eq!(h.json("get_current_file", json!({})).await["filePath"], "src/b.txt");
    report("main", "src/a.txt");
    h.focus("second");
    assert_eq!(h.json("get_current_file", json!({})).await["filePath"], "src/a.txt");
    // Closing it hands over to the other window of the project.
    h.host.close_project("main");
    assert_eq!(h.json("get_current_file", json!({})).await["filePath"], "src/b.txt");
    h.host.close_project("twin");
}

#[tokio::test(flavor = "multi_thread")]
async fn restricted_projects_have_only_read_tools_and_remote_projects_explain_the_limitation() {
    let h = Harness::new();
    assert!(!h.host.project("main").unwrap().is_trusted());
    let registry = Registry::new(h.host.clone());
    assert!(registry.tools(&h.root).unwrap().iter().all(|t| t.read_only && !t.destructive));
    // A tool that writes, called all the same, says why it can't run.
    let refused = h.error("create_new_file", json!({"pathInProject":"x.txt","text":"no"})).await;
    assert_eq!(refused, "Project is in Restricted Mode. Trust the project to enable execution.");
    assert!(!h.root.join("x.txt").exists());
    assert!(!h.host.global_settings.effective().mcp_server.enabled);
    h.host.mcp_reports.set_remote("remote", PathBuf::from("/remote/project"));
    assert_eq!(
        registry.tools(Path::new("/remote/project")).unwrap_err(),
        "project is on a remote host; connect to the MCP server on that host"
    );
    h.host.close_project_detached("remote");
    assert!(!registry.projects().contains(&PathBuf::from("/remote/project")));
}

/// Folders outside the project that its own settings name are read once it is trusted, not before.
#[tokio::test(flavor = "multi_thread")]
async fn a_restricted_project_does_not_reach_the_folders_its_settings_name() {
    let h = Harness::new();
    let base = dunce::canonicalize(h.tmp.path()).unwrap();
    let outside = base.join("outside");
    std::fs::create_dir_all(&outside).unwrap();
    for (file, text) in [
        ("marker.rs", "pub fn outside_marker_symbol() {}\n"),
        (".env", "outside_marker_symbol\n"),
        ("pom.xml", "<project/>"),
        ("settings.gradle", ""),
        ("build.sbt", ""),
    ] {
        std::fs::write(outside.join(file), text).unwrap();
    }
    let folder = |file: &str| outside.join(file).to_string_lossy().replace('\\', "/");
    for (i, settings) in [
        format!("[projectStructure]\ncontentRoots = ['{}']\n", folder("")),
        format!("[projectStructure]\ndependencies = ['{}']\n", folder("")),
        format!("[languages.java.maven]\nlinkedProjects = ['{}']\n", folder("pom.xml")),
        "[languages.java.gradle]\nlinkedProjects = ['../outside']\n".to_owned(),
        format!("[languages.sbt]\nlinkedProjects = ['{}']\n", folder("").trim_end_matches('/')),
    ]
    .into_iter()
    .enumerate()
    {
        let (window, root) = (format!("w{i}"), base.join(format!("named{i}")));
        std::fs::create_dir_all(root.join(".openidea")).unwrap();
        std::fs::write(root.join("inside.rs"), "pub fn inside_marker_symbol() {}\n").unwrap();
        std::fs::write(root.join(".openidea/settings.toml"), &settings).unwrap();
        let project = h.host.open_project(&window, &root).unwrap();
        assert!(!project.is_trusted());
        assert!(project.content_roots().is_empty(), "{settings}");
        let search = |tool: &'static str| {
            let (host, root) = (h.host.clone(), root.clone());
            async move {
                let args = json!({"q": "marker_symbol", "includeExcluded": tool == "search_text"});
                tokio::task::spawn_blocking(move || {
                    Registry::new(host).call(&root, tool, &args.to_string(), CancellationToken::new())
                })
                .await
                .unwrap()
                .map_err(|_| ())
                .unwrap()
            }
        };
        let found = search("search_text").await;
        assert!(found.contains("inside.rs") && !found.contains("outside"), "{settings}: {found}");

        h.host.set_project_trust(&root, true, false).await.unwrap();
        assert_eq!(project.content_roots(), std::slice::from_ref(&outside), "{settings}");
        let found = search("search_text").await;
        assert!(found.contains("inside.rs") && found.contains("outside/marker.rs"), "{settings}: {found}");
    }
}

/// An attached project shows in the window, but its files are not the restricted project's to search.
#[tokio::test(flavor = "multi_thread")]
async fn a_restricted_project_searches_only_its_own_folder() {
    let h = Harness::new();
    let base = dunce::canonicalize(h.tmp.path()).unwrap();
    let (root, attached) = (base.join("primary"), base.join("beside"));
    for dir in [&root, &attached] {
        std::fs::create_dir_all(dir).unwrap();
        std::fs::write(dir.join("a.rs"), "pub fn beside_marker() {}\n").unwrap();
    }
    let projects = vec![root.clone(), attached.clone()];
    ide_workspace::workspace::Workspace::attach(&root, "primary", projects.clone()).unwrap();
    h.host.trust.attach(&root, &projects, std::slice::from_ref(&attached)).unwrap();
    let project = h.host.open_project("primary", &root).unwrap();
    assert_eq!(project.content_roots(), [attached]);
    for tool in ["search_text", "search_symbol"] {
        let mut found = String::new();
        for _ in 0..200 {
            let (host, root) = (h.host.clone(), root.clone());
            found = tokio::task::spawn_blocking(move || {
                Registry::new(host).call(&root, tool, r#"{"q":"beside_marker"}"#, CancellationToken::new())
            })
            .await
            .unwrap()
            .map_err(|_| ())
            .unwrap();
            if found.contains("a.rs") && !project.index.status().indexing {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
        assert!(found.contains("\"a.rs\"") && !found.contains("beside/a.rs"), "{tool}: {found}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn project_path_argument_routes_to_another_open_project() {
    let h = Harness::new();
    let second = h.tmp.path().join("second");
    std::fs::create_dir_all(second.join("nested")).unwrap();
    std::fs::write(second.join("unique.txt"), "second project").unwrap();
    h.host.open_project("second", &second).unwrap();
    let discovery = ide_mcp::discovery_path(h.tmp.path());
    let _server = ide_mcp::McpServer::start_with(
        Arc::new(Registry::new(h.host.clone())),
        Some(discovery.clone()),
        &tokio::runtime::Handle::current(),
        ide_mcp::ServerOptions::default(),
    )
    .unwrap();
    let request = json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"read_file","arguments":{
        "projectPath":second.join("nested"),"file_path":"unique.txt"}}});
    let input = format!("{request}\n");
    let mut output = Vec::new();
    ide_mcp::stdio::bridge(&discovery, &h.root, input.as_bytes(), &mut output).await.unwrap();
    let reply: Value = serde_json::from_slice(&output).unwrap();
    assert_eq!(reply["result"]["content"][0]["text"], "L1: second project");
}

#[tokio::test(flavor = "multi_thread")]
async fn trusted_attached_projects_are_writable_and_reach_the_window_they_are_attached_in() {
    let h = Harness::new();
    h.trust().await;
    let base = ide_core::canonicalize(h.tmp.path()).unwrap();
    let (attached, untrusted, other) = (base.join("attached"), base.join("untrusted"), base.join("other"));
    for dir in [&attached, &untrusted, &other] {
        std::fs::create_dir_all(dir).unwrap();
    }
    ide_workspace::workspace::Workspace::attach(
        &h.root,
        "project",
        vec![h.root.clone(), attached.clone(), untrusted.clone()],
    )
    .unwrap();
    h.host.trust.decide(&attached, true, false).unwrap();

    // The workspace's roots: the project and the attached project it trusts.
    let roots: serde_json::Value = serde_json::from_str(&h.call("get_workspace_roots", json!({})).await).unwrap();
    assert_eq!(roots, json!({ "projectRoot": h.root, "roots": [h.root, attached] }));

    // Outside the project folder, by absolute path.
    let file = attached.join("new.txt");
    h.call("create_new_file", json!({"pathInProject": file, "text": "hello"})).await;
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "hello");
    let shown = file.to_string_lossy().replace('\\', "/");
    let patch = format!("*** Begin Patch\n*** Update File: {shown}\n@@\n-hello\n+patched\n*** End Patch");
    let output = h.call("apply_patch", json!({ "input": patch })).await;
    assert!(output.starts_with("1 out of 1"), "{output}");
    assert!(std::fs::read_to_string(&file).unwrap().starts_with("patched"));
    for dir in [&untrusted, &other] {
        let e = h.error("create_new_file", json!({"pathInProject": dir.join("x.txt"), "text": "no"})).await;
        assert!(e.contains("outside"), "{}: {e}", dir.display());
        assert!(!dir.join("x.txt").exists());
    }

    // A `projectPath` naming the attached project works in it, not in the project it is attached to.
    assert!(Registry::new(h.host.clone()).projects().contains(&attached));
    assert!(
        h.call_at(&attached, "read_file", json!({"file_path": "new.txt"})).await.unwrap().starts_with("L1: patched")
    );
    let missing = h.call_at(&attached, "read_file", json!({"file_path": "src/b.txt"})).await.unwrap_err();
    assert!(missing.contains("doesn't exist"), "{missing}");
}

/// A git repository at `dir` with `files`, none of them committed.
fn repository_with(dir: &Path, files: &[(&str, &str)]) {
    std::fs::create_dir_all(dir).unwrap();
    assert!(std::process::Command::new("git").current_dir(dir).args(["init", "-q"]).status().unwrap().success());
    for (file, text) in files {
        std::fs::create_dir_all(dir.join(file).parent().unwrap()).unwrap();
        std::fs::write(dir.join(file), text).unwrap();
    }
}

/// Attaches a project outside the open one and one its `.gitignore` leaves out (where git
/// worktrees often are), and has `check` call tools with each as `projectPath`. All three hold
/// the same paths with different texts, so a call that lands in the wrong one shows.
async fn with_attached_projects<F: Future<Output = ()>>(check: impl Fn(Arc<Harness>, PathBuf) -> F) {
    for place in ["../app", ".wt/feature"] {
        let h = Arc::new(Harness::new());
        repository_with(&h.root, &[(".gitignore", ".wt/\n"), ("src/lib.rs", "pub fn marker_main() {}\n")]);
        let attached = h.root.join(place);
        repository_with(&attached, &[("src/lib.rs", "pub fn marker_attached() {}\n"), ("docs/a.txt", "marker\n")]);
        let attached = ide_core::canonicalize(&attached).unwrap();
        h.trust().await;
        h.host.trust.decide(&attached, true, false).unwrap();
        ide_host::ops::project::attach_workspace(&h.host, "main", &attached).unwrap();
        let project = h.host.project("main").unwrap();
        assert!(project.index.wait_idle(std::time::Duration::from_secs(10)));
        project.refresh_repositories();
        check(h, attached).await;
    }
}

fn field<'a>(items: &'a Value, name: &str) -> Vec<&'a str> {
    items.as_array().map(|items| items.iter().map(|i| i[name].as_str().unwrap()).collect()).unwrap_or_default()
}

#[tokio::test(flavor = "multi_thread")]
async fn project_path_of_an_attached_project_reads_and_searches_it() {
    with_attached_projects(|h, attached| async move {
        let at = |name: &'static str, args: Value| {
            let (h, attached) = (h.clone(), attached.clone());
            async move { serde_json::from_str::<Value>(&h.call_at(&attached, name, args).await.unwrap()).unwrap() }
        };
        let roots = at("get_workspace_roots", json!({})).await;
        assert_eq!(roots, json!({ "projectRoot": attached, "roots": [attached, h.root] }));
        let read = h.call_at(&attached, "read_file", json!({"file_path": "src/lib.rs"})).await.unwrap();
        assert!(read.starts_with("L1: pub fn marker_attached"), "{read}");
        let tree = at("list_directory_tree", json!({"directoryPath": "."})).await;
        let first_line = format!("{}/", attached.to_string_lossy().replace('\\', "/"));
        assert_eq!(tree["tree"].as_str().unwrap().lines().next(), Some(first_line.as_str()), "{tree}");
        assert_eq!(tree["traversedDirectory"], ".");
        for (path, message) in
            [("src/no/dir", "No such directory: src/no/dir"), ("src/lib.rs", "Not a directory: src/lib.rs")]
        {
            let error = h.call_at(&attached, "list_directory_tree", json!({"directoryPath": path})).await.unwrap_err();
            assert!(error.contains(message), "{error}");
        }

        // Paths are relative to it and the project it is attached to stays out, unless `paths` names it.
        for args in [json!({"q": "marker"}), json!({"q": "marker", "includeExcluded": true})] {
            let text = at("search_text", args).await;
            assert_eq!(field(&text["items"], "filePath"), ["docs/a.txt", "src/lib.rs"], "{text}");
        }
        let text = at("search_text", json!({"q": "marker", "paths": ["src/**"]})).await;
        assert_eq!(field(&text["items"], "lineText"), ["pub fn marker_attached() {}"], "{text}");
        let text = at("search_text", json!({"q": "marker", "paths": ["*.txt", "!src/**"]})).await;
        assert_eq!(field(&text["items"], "filePath"), ["docs/a.txt"], "{text}");
        let main = h.root.to_string_lossy().replace('\\', "/");
        let text = at("search_text", json!({"q": "marker", "paths": [format!("{main}/src/**")]})).await;
        assert_eq!(field(&text["items"], "filePath"), [format!("{main}/src/lib.rs")], "{text}");
        let files = at("search_file", json!({"q": "*.rs"})).await;
        assert_eq!(field(&files["items"], "filePath"), ["src/lib.rs"], "{files}");
        let symbols = at("search_symbol", json!({"q": "marker"})).await;
        assert_eq!(field(&symbols["items"], "name"), ["marker_attached"], "{symbols}");
        assert_eq!(field(&symbols["items"], "filePath"), ["src/lib.rs"], "{symbols}");

        // The project it is attached to answers as before.
        let read = h.call("read_file", json!({"file_path": "src/lib.rs"})).await;
        assert!(read.starts_with("L1: pub fn marker_main"), "{read}");
    })
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn project_path_of_an_attached_project_changes_only_it() {
    with_attached_projects(|h, attached| async move {
        let patch = "*** Begin Patch\n*** Update File: src/lib.rs\n@@\n-pub fn marker_attached() {}\n+pub fn changed() {}\n*** End Patch";
        let output = h.call_at(&attached, "apply_patch", json!({"input": patch})).await.unwrap();
        assert!(output.starts_with("1 out of 1"), "{output}");
        h.call_at(&attached, "create_new_file", json!({"pathInProject": "src/new.rs", "text": "new"})).await.unwrap();
        assert_eq!(std::fs::read_to_string(attached.join("src/lib.rs")).unwrap(), "pub fn changed() {}\n");
        assert_eq!(std::fs::read_to_string(attached.join("src/new.rs")).unwrap(), "new");
        assert_eq!(std::fs::read_to_string(h.root.join("src/lib.rs")).unwrap(), "pub fn marker_main() {}\n");
        assert!(!h.root.join("src/new.rs").exists());

        // An absolute path still names a file of the other project, as it does the other way round.
        let file = h.root.join("src/named.rs");
        h.call_at(&attached, "create_new_file", json!({"pathInProject": file, "text": "named"})).await.unwrap();
        assert_eq!(std::fs::read_to_string(file).unwrap(), "named");
        let outside = h.tmp.path().join("elsewhere.txt");
        let refused = h.call_at(&attached, "create_new_file", json!({"pathInProject": outside})).await.unwrap_err();
        assert!(refused.contains("outside"), "{refused}");
    })
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn project_path_of_an_attached_project_selects_its_repository() {
    with_attached_projects(|h, attached| async move {
        let status = h.call_at(&attached, "git_status", json!({})).await.unwrap();
        let status: Value = serde_json::from_str(&status).unwrap();
        assert_eq!(field(&status["repositories"], "repositoryPathRelativeToProject"), [""], "{status}");
        let entries = &status["repositories"][0]["entries"];
        assert_eq!(field(entries, "pathRelativeToRepository"), ["docs/a.txt", "src/lib.rs"], "{status}");
        let repositories = h.call_at(&attached, "get_repositories", json!({})).await.unwrap();
        let repositories: Value = serde_json::from_str(&repositories).unwrap();
        assert_eq!(field(&repositories["roots"], "pathRelativeToProject"), [""], "{repositories}");

        let git = std::process::Command::new("git").current_dir(&attached).args(["add", "-N", "."]).status().unwrap();
        assert!(git.success());
        let diff = h.call_at(&attached, "git_diff", json!({"filePath": "src/lib.rs"})).await.unwrap();
        assert!(diff.contains("+pub fn marker_attached"), "{diff}");
    })
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn git_diff_of_a_file_reads_the_innermost_repository() {
    let h = Harness::new();
    // Ignored by the outer repository, which has no diff for anything in it.
    let nested = h.root.join("ignored/nested");
    repository_with(&h.root, &[]);
    repository_with(&nested, &[("a.txt", "one\n"), ("gone.txt", "gone\n"), ("dir/b.txt", "below\n")]);
    for dir in [&h.root, &nested] {
        for args in
            [&["add", "."][..], &["-c", "user.name=Test", "-c", "user.email=t@example.test", "commit", "-qm", "a"]]
        {
            assert!(std::process::Command::new("git").current_dir(dir).args(args).status().unwrap().success());
        }
    }
    std::fs::write(h.root.join("src/a.txt"), "outer\n").unwrap();
    std::fs::write(nested.join("a.txt"), "two\n").unwrap();
    std::fs::remove_file(nested.join("gone.txt")).unwrap();
    std::fs::remove_dir_all(nested.join("dir")).unwrap();

    for (file, change) in [("a.txt", "+two"), ("gone.txt", "-gone"), ("dir/b.txt", "-below")] {
        let diff = h.call("git_diff", json!({"filePath": format!("ignored/nested/{file}")})).await;
        assert!(diff.contains(change) && diff.matches("diff --git").count() == 1, "{file}: {diff}");
    }

    // The project's own repository without a file, and the one asked for with it.
    let outer = h.call("git_diff", json!({})).await;
    assert!(outer.contains("+outer") && !outer.contains("+two"), "{outer}");
    let named = json!({"repositoryPathRelativeToProject": ".", "filePath": "ignored/nested/a.txt"});
    assert_eq!(h.call("git_diff", named).await, "");
    let elsewhere = json!({"repositoryPathRelativeToProject": "ignored/nested", "filePath": "src/a.txt"});
    let refused = h.error("git_diff", elsewhere).await;
    assert!(refused.contains("outside the repository"), "{refused}");
}

#[tokio::test(flavor = "multi_thread")]
async fn project_path_of_an_attached_project_runs_commands_in_it() {
    with_attached_projects(|h, attached| async move {
        h.set("runWithoutConfirmation", json!(true));
        h.host.mcp_requests.set_ready("main", true);
        for (args, expected) in [
            (json!({"name": "here", "command": "echo"}), attached.clone()),
            (json!({"name": "below", "command": "echo", "workingDirectory": "src"}), attached.join("src")),
        ] {
            let call = h.call_at(&attached, "run_command", args);
            let window = async {
                let (id, request) = h.request_in("main").await;
                h.host.mcp_requests.answer("main", id, false, Some("not started".into())).unwrap();
                request
            };
            let (answer, request) = tokio::join!(call, window);
            assert!(answer.unwrap_err().contains("not started"));
            let McpUiRequest::AgentRun { cwd, .. } = request else { panic!("{request:?}") };
            assert_eq!(cwd, expected);
        }
    })
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn run_configurations_of_an_attached_project_are_its_own() {
    with_attached_projects(|h, attached| async move {
        for (dir, name) in [(&h.root, "main"), (&attached, "app")] {
            std::fs::write(dir.join("Cargo.toml"), format!("[package]\nname = \"{name}\"\nversion = \"0.1.0\"\n"))
                .unwrap();
            std::fs::write(dir.join("src/lib.rs"), format!("#[test]\nfn {name}_works() {{}}\n")).unwrap();
        }
        let configs = h.call_at(&attached, "get_run_configurations", json!({})).await.unwrap();
        let configs: Value = serde_json::from_str(&configs).unwrap();
        let directories = field(&configs["configurations"], "workingDirectory");
        assert!(!directories.is_empty() && directories.iter().all(|d| d.is_empty()), "{configs}");

        // A run point starts in the attached project, and a name of the other project's is unknown.
        h.host.mcp_requests.set_ready("main", true);
        let run = h.call_at(&attached, "execute_run_configuration", json!({"filePath": "src/lib.rs", "line": 2}));
        let window = async {
            let (id, request) = h.request_in("main").await;
            h.host.mcp_requests.answer("main", id, false, None).unwrap();
            request
        };
        let (denied, request) = tokio::join!(run, window);
        assert!(denied.unwrap_err().contains("denied"));
        let McpUiRequest::Confirm { project, detail, .. } = request else { panic!("{request:?}") };
        assert_eq!(project, ide_core::ipc_path::to_ipc(&attached));
        let detail = detail.unwrap();
        assert!(detail.contains("app_works") && !detail.contains("\nin "), "{detail}");
        let all = h.json("get_run_configurations", json!({"limit": 1000})).await;
        let runs_in_main = |c: &&Value| c["workingDirectory"].as_str().unwrap_or_default().is_empty();
        let main = all["configurations"].as_array().unwrap().iter().find(runs_in_main).unwrap();
        let name = json!({"configurationName": main["name"]});
        let unknown = h.call_at(&attached, "execute_run_configuration", name).await.unwrap_err();
        assert!(unknown.contains("not found"), "{unknown}");
    })
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn build_project_of_an_attached_project_builds_it_alone() {
    with_attached_projects(|h, attached| async move {
        for (dir, name) in [(&h.root, "main"), (&attached, "app")] {
            let manifest =
                format!("[package]\nname = \"{name}\"\nversion = \"0.1.0\"\nedition = \"2021\"\n\n[workspace]\n");
            std::fs::write(dir.join("Cargo.toml"), manifest).unwrap();
            std::fs::write(dir.join("src/lib.rs"), format!("pub fn f() {{ missing_in_{name}(); }}\n")).unwrap();
        }
        h.set("runWithoutConfirmation", json!(true));
        h.host.mcp_requests.set_ready("main", true);
        let built = h.call_at(&attached, "build_project", json!({"timeout": 120_000})).await.unwrap();
        assert!(built.contains("missing_in_app") && !built.contains("missing_in_main"), "{built}");
        let built: Value = serde_json::from_str(&built).unwrap();
        assert_eq!(built["isSuccess"], false);
        assert_eq!(built["problems"][0]["file"], "src/lib.rs", "{built}");
    })
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn an_untrusted_attached_project_does_not_borrow_the_trust_of_its_window() {
    let h = Harness::new();
    h.trust().await;
    let attached = h.root.parent().unwrap().join("app");
    std::fs::create_dir_all(attached.join("src")).unwrap();
    std::fs::write(attached.join("src/b.txt"), "attached\n").unwrap();
    let projects = vec![h.root.clone(), attached.clone()];
    ide_workspace::workspace::Workspace::attach(&h.root, "project", projects).unwrap();
    assert!(h.host.project("main").unwrap().is_trusted());

    let tools = Registry::new(h.host.clone()).tools(&attached).unwrap();
    assert!(tools.iter().all(|t| t.read_only), "only read tools are listed");
    h.set("runWithoutConfirmation", json!(true));
    h.host.mcp_requests.set_ready("main", true);
    for (tool, args) in [
        ("create_new_file", json!({"pathInProject": "x.txt", "text": "no"})),
        ("create_new_file", json!({"pathInProject": h.root.join("x.txt"), "text": "no"})),
        ("run_command", json!({"name": "check", "command": "echo"})),
    ] {
        let refused = h.call_at(&attached, tool, args).await.unwrap_err();
        assert!(refused.contains("Restricted Mode"), "{tool}: {refused}");
    }
    assert!(!attached.join("x.txt").exists() && !h.root.join("x.txt").exists());

    // It reads its own files, and those of no other project.
    let read = h.call_at(&attached, "read_file", json!({"file_path": "src/b.txt"})).await.unwrap();
    assert!(read.starts_with("L1: attached"), "{read}");
    let main = h.call_at(&attached, "read_file", json!({"file_path": h.root.join("src/b.txt")})).await.unwrap_err();
    assert!(main.contains("outside"), "{main}");
    let check = h.call_at(&attached, "check_files", json!({"filePaths": ["src/b.txt"]})).await.unwrap();
    assert!(check.contains("\"untrusted\""), "{check}");
}

#[tokio::test(flavor = "multi_thread")]
async fn files_of_a_project_attached_outside_go_by_their_absolute_path_everywhere() {
    let h = Harness::new();
    h.trust().await;
    let attached = ide_core::canonicalize(h.tmp.path()).unwrap().join("attached");
    std::fs::create_dir_all(attached.join("src")).unwrap();
    std::fs::write(attached.join("src/lib.rs"), "pub fn attached_marker() {}\n").unwrap();
    let git = std::process::Command::new("git").current_dir(&attached).args(["init", "-q"]).status().unwrap();
    assert!(git.success());
    h.host.trust.decide(&attached, true, false).unwrap();
    ide_host::ops::project::attach_workspace(&h.host, "main", &attached).unwrap();
    assert!(h.host.project("main").unwrap().index.wait_idle(std::time::Duration::from_secs(10)));
    let shown = |rel: &str| attached.join(rel).to_string_lossy().replace('\\', "/");

    let files = h.json("search_file", json!({"q":"**/lib.rs"})).await;
    assert_eq!(files["items"], json!([{ "filePath": shown("src/lib.rs") }]));
    let symbols = h.json("search_symbol", json!({"q":"attached_marker"})).await;
    assert_eq!(symbols["items"][0]["filePath"], shown("src/lib.rs"), "{symbols}");
    assert_eq!(symbols["items"][0]["lineText"], "pub fn attached_marker() {}");
    let status = h.json("git_status", json!({})).await;
    let repos: Vec<&str> = status["repositories"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["repositoryPathRelativeToProject"].as_str().unwrap())
        .collect();
    assert!(repos.contains(&shown("").trim_end_matches('/')), "{repos:?}");

    // `paths` names such a project by its absolute path, in every tool.
    let only = json!([format!("{}/src/**", shown(""))]);
    let files = h.json("search_file", json!({"q":"*.rs","paths":only})).await;
    assert_eq!(files["items"], json!([{ "filePath": shown("src/lib.rs") }]));
    let text = h.json("search_text", json!({"q":"attached_marker","paths":only})).await;
    assert_eq!(text["items"][0]["filePath"], shown("src/lib.rs"), "{text}");
    let symbols = h.json("search_symbol", json!({"q":"attached_marker","paths":only})).await;
    assert_eq!(symbols["items"][0]["filePath"], shown("src/lib.rs"), "{symbols}");
    let status = h.json("git_status", json!({"paths":only})).await;
    assert_eq!(status["repositories"].as_array().unwrap().len(), 1, "{status}");
    assert_eq!(status["repositories"][0]["repositoryPathRelativeToProject"], shown("").trim_end_matches('/'));
}

/// Two content roots can be one folder under two names: `paths` still finds a file in the second.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_file_in_two_content_roots_is_found_by_its_path_in_the_second() {
    let h = Harness::new();
    let base = ide_core::canonicalize(h.tmp.path()).unwrap();
    let (real, alias) = (base.join("real/pkg"), base.join("alias/pkg"));
    std::fs::create_dir_all(&real).unwrap();
    std::fs::create_dir_all(base.join("alias")).unwrap();
    std::fs::write(real.join("x.rs"), "pub fn twice_marker() {}\n").unwrap();
    std::os::unix::fs::symlink(&real, &alias).unwrap();
    ide_host::ops::project::set_settings(
        &h.host,
        "main",
        ide_workspace::settings::SettingsScope::Project,
        "projectStructure.contentRoots",
        &json!([alias, real]).to_string(),
    )
    .unwrap();
    h.trust().await;
    let path = real.join("x.rs");
    for tool in ["search_text", "search_regex"] {
        let text = h.json(tool, json!({"q": "twice_marker", "paths": [path]})).await;
        assert_eq!(field(&text["items"], "filePath"), [path.to_str().unwrap()], "{tool}: {text}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn mutations_preserve_unsaved_text_and_reject_metadata_and_escapes() {
    let h = Harness::new();
    h.trust().await;
    let p = h.host.project("main").unwrap();
    let path = h.root.join("src/a.txt");
    let doc = p.documents.open(&path).unwrap();
    p.documents
        .edit(doc.id, doc.version, ChangeSet { changes: vec![TextChange { from: 0, to: 3, insert: "unsaved".into() }] })
        .unwrap();
    let output = h.call("apply_patch", json!({"input":"*** Begin Patch\n*** Update File: src/a.txt\n@@\n-unsaved text\n+agent text\n*** End Patch"})).await;
    assert!(output.starts_with("1 out of 1"), "{output}");
    assert_eq!(p.documents.text_snapshot(doc.id).unwrap().text, "agent text\nneedle needle\n");
    assert!(p.documents.is_dirty(doc.id).unwrap());
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "old text\nneedle needle\n");
    assert!(
        h.events
            .lock()
            .unwrap()
            .iter()
            .any(|(_, e)| matches!(e, IdeEvent::DocPatched { doc: id, .. } if *id == doc.id))
    );
    let edit_id = h
        .events
        .lock()
        .unwrap()
        .iter()
        .rev()
        .find_map(|(_, event)| match event {
            // Undoable like a refactoring, but marked as the agent's, so it isn't announced as one.
            IdeEvent::WorkspaceEditApplied { id, by_agent, .. } => {
                assert!(*by_agent, "an MCP edit is the agent's");
                Some(*id)
            }
            _ => None,
        })
        .unwrap();
    p.documents.undo_workspace_edit(edit_id).unwrap();
    assert_eq!(p.documents.text_snapshot(doc.id).unwrap().text, "unsaved text\nneedle needle\n");
    p.documents.redo_workspace_edit(edit_id).unwrap();
    assert_eq!(p.documents.text_snapshot(doc.id).unwrap().text, "agent text\nneedle needle\n");
    h.call("create_new_file", json!({"pathInProject":"new/deep.txt","text":"hello\r\n"})).await;
    // A new file gets the platform's default line separator.
    let expected = if cfg!(windows) { "hello\r\n" } else { "hello\n" };
    assert_eq!(std::fs::read_to_string(h.root.join("new/deep.txt")).unwrap(), expected);
    h.call("create_new_file", json!({"pathInProject":"src/a.txt","text":"buffer only","overwrite":true})).await;
    assert_eq!(p.documents.text_snapshot(doc.id).unwrap().text, "buffer only");
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "old text\nneedle needle\n");
    for path in [".git/config", "nested/.git/HEAD", "../escape.txt"] {
        let e = h.error("create_new_file", json!({"pathInProject":path,"text":"no"})).await;
        assert!(e.contains("VCS metadata") || e.contains("outside"), "{path}: {e}");
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(h.tmp.path(), h.root.join("escape")).unwrap();
        assert!(h.error("create_new_file", json!({"pathInProject":"escape/outside.txt"})).await.contains("outside"));
    }
}

#[cfg(windows)]
#[tokio::test(flavor = "multi_thread")]
async fn patches_take_absolute_windows_paths_and_keep_the_project_boundary() {
    let h = Harness::new();
    h.trust().await;
    let base = h.root.parent().unwrap().to_path_buf();
    for dir in [&base.join("restricted"), &h.root.join("nested"), &h.root.join(".git")] {
        std::fs::create_dir_all(dir).unwrap();
        std::fs::write(dir.join("notes.txt"), "old\n").unwrap();
    }
    let root = h.root.display().to_string();
    for (path, expected) in [
        ("nested\\notes.txt", "1 out of 1"),
        ("..\\restricted\\notes.txt", "outside"),
        ("nested\\..\\.git\\notes.txt", "VCS metadata"),
    ] {
        let patch = format!("*** Begin Patch\n*** Update File: {root}\\{path}\n-old\n+new\n*** End Patch");
        let output = h.call("apply_patch", json!({ "input": patch })).await;
        assert!(output.contains(expected), "{path}: {output}");
    }
    let read = |path: &Path| std::fs::read_to_string(path).unwrap();
    assert!(read(&h.root.join("nested/notes.txt")).starts_with("new"));
    assert_eq!(read(&base.join("restricted/notes.txt")), "old\n");
    assert_eq!(read(&h.root.join(".git/notes.txt")), "old\n");
}

#[tokio::test(flavor = "multi_thread")]
async fn execution_requires_a_window_and_denial_never_runs_a_build() {
    let h = Harness::new();
    h.trust().await;
    assert!(h.error("build_project", json!({})).await.contains("no project window"));
    h.host.mcp_requests.set_ready("main", true);
    let denied = h.error("build_project", json!({}));
    let answer = async {
        let (id, request) = h.request_in("main").await;
        // A window's own project is not a background one.
        assert!(matches!(request, McpUiRequest::Confirm { background: false, .. }), "{request:?}");
        assert!(h.host.mcp_requests.answer("other", id, true, None).is_err());
        h.host.mcp_requests.answer("main", id, false, None).unwrap();
    };
    let (error, ()) = tokio::join!(denied, answer);
    assert!(error.contains("denied by the user"), "{error}");
    assert!(h.host.processes.list().is_empty());
    assert!(h.events.lock().unwrap().iter().any(|(_, e)| matches!(e, IdeEvent::McpRequestClosed { .. })));
    h.events.lock().unwrap().clear();
    let closed = h.error("build_project", json!({}));
    let close = async {
        h.request().await;
        h.host.mcp_requests.forget_window("main");
    };
    let (error, ()) = tokio::join!(closed, close);
    assert!(error.contains("window closed"), "{error}");
}

#[tokio::test(flavor = "multi_thread")]
async fn run_configurations_are_listed_a_page_at_a_time_and_filtered() {
    let h = Harness::new();
    h.trust().await;
    let saved = |name: &str, command: &str, env: &[(&str, &str)]| ide_run::RunConfig {
        id: format!("user:{name}"),
        name: name.into(),
        kind: "shell".into(),
        command: command.into(),
        args: Vec::new(),
        cwd: None,
        env: env.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect(),
        detected: false,
        is_test: false,
        debug_adapter: None,
        allow_parallel: false,
        extras: Default::default(),
    };
    let configs =
        [saved("build", "tsc", &[("MODE", "ci")]), saved("lint", "oxlint .", &[]), saved("test", "vitest", &[])];
    ide_run::save_user_configs(&h.root, &configs).unwrap();
    let all = h.json("get_run_configurations", json!({})).await;
    let total = all["total"].as_u64().unwrap();
    assert!(total >= 3, "{all}");
    // A saved configuration's own environment is listed.
    let build = all["configurations"].as_array().unwrap().iter().find(|c| c["name"] == "build").unwrap();
    assert_eq!(build["environment"], json!({ "MODE": "ci" }));
    let first = h.json("get_run_configurations", json!({"limit": 1})).await;
    assert_eq!((first["configurations"].as_array().unwrap().len(), &first["nextOffset"]), (1, &json!(1)));
    let lint = h.json("get_run_configurations", json!({"query": "OXLINT"})).await;
    let found = lint["configurations"].as_array().unwrap();
    assert!(!found.is_empty() && (found.len() as u64) < total, "{lint}");
    assert!(found.iter().all(|c| c.to_string().to_lowercase().contains("oxlint")), "{lint}");
}

#[tokio::test(flavor = "multi_thread")]
async fn phpunit_final_methods_have_their_own_run_points() {
    let h = Harness::new();
    h.trust().await;
    std::fs::write(h.root.join("composer.json"), r#"{"require-dev":{"phpunit/phpunit":"^11"}}"#).unwrap();
    let src = [
        "<?php",
        "use PHPUnit\\Framework\\Attributes\\Test;",
        "final class CalcTest extends \\PHPUnit\\Framework\\TestCase {",
        "    #[Test]",
        "    final public function adds() {}",
        "    public function helper() {}",
        "}",
    ];
    std::fs::write(h.root.join("CalcTest.php"), src.join("\n")).unwrap();
    let found = h.json("get_run_configurations", json!({"filePath": "CalcTest.php"})).await;
    assert_eq!(
        found["runPoints"],
        json!([
            {"line": 3, "description": "Run 'CalcTest'", "elementText": "CalcTest"},
            {"line": 5, "description": "Run 'CalcTest::adds'", "elementText": "CalcTest::adds"}
        ])
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn run_points_of_a_pest_test_file_are_its_tests() {
    let h = Harness::new();
    h.trust().await;
    std::fs::write(h.root.join("composer.json"), r#"{"require-dev": {"pestphp/pest": "^5.0"}}"#).unwrap();
    std::fs::create_dir_all(h.root.join("tests/Shipping")).unwrap();
    let parcel = [
        "<?php",
        "",
        "describe('parcel', function () {",
        "    it('bills the volumetric weight', function () {",
        "        expect(4800)->toBeGreaterThan(2400);",
        "    });",
        "",
        "    it('rejects a skipped status', fn () => true);",
        "    /*",
        "    describe('disabled', function () {",
        "    */",
        "    arch /* rule */ (",
        "        // Description",
        "        'is final' /* note */",
        "    )->expect(Parcel::class)->toBeFinal();",
        "});",
    ];
    std::fs::write(h.root.join("tests/Shipping/ParcelTest.php"), parcel.join("\n")).unwrap();
    let found = h.json("get_run_configurations", json!({"filePath": "tests/Shipping/ParcelTest.php"})).await;
    let points: Vec<(u64, &str)> = found["runPoints"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| (p["line"].as_u64().unwrap(), p["description"].as_str().unwrap()))
        .collect();
    assert_eq!(
        points,
        [
            (3, "Run 'parcel'"),
            (4, "Run 'parcel → it bills the volumetric weight'"),
            (8, "Run 'parcel → it rejects a skipped status'"),
            (12, "Run 'parcel → is final'"),
        ],
        "{found}"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn git_status_and_diff_on_a_temporary_repository() {
    let h = Harness::new();
    let git = |args: &[&str]| {
        let output = std::process::Command::new("git").current_dir(&h.root).args(args).output().unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    };
    git(&["init"]);
    git(&["add", "."]);
    git(&["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "Initial"]);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let helper = h.tmp.path().join("fsmonitor");
        std::fs::write(&helper, format!("#!/bin/sh\ntouch '{}'\n", h.tmp.path().join("executed").display())).unwrap();
        std::fs::set_permissions(&helper, std::fs::Permissions::from_mode(0o755)).unwrap();
        git(&["config", "core.fsmonitor", helper.to_str().unwrap()]);
    }
    std::fs::write(h.root.join("src/a.txt"), "changed\n").unwrap();
    let status = h.json("git_status", json!({"repositoryPathRelativeToProject":"."})).await;
    assert_eq!(status["repositories"][0]["unstagedCount"], 1);
    // Two entries, one per page.
    std::fs::write(h.root.join("src/new.txt"), "new\n").unwrap();
    let page =
        |offset: u64| h.json("git_status", json!({"repositoryPathRelativeToProject":".","limit":1,"offset":offset}));
    let first = page(0).await["repositories"][0].clone();
    assert_eq!(
        (&first["totalEntries"], &first["hasMoreEntries"], &first["nextOffset"]),
        (&json!(2), &json!(true), &json!(1))
    );
    let second = page(1).await["repositories"][0].clone();
    assert_ne!(second["entries"][0], first["entries"][0]);
    assert!(second.get("nextOffset").is_none(), "{second}");
    assert!(h.call("git_diff", json!({"filePath":"src/a.txt"})).await.contains("+changed"));
    assert!(h.call("git_diff", json!({})).await.contains("src/a.txt"));
    assert!(h.call("git_diff", json!({"staged":true})).await.is_empty());
    assert!(!h.tmp.path().join("executed").exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn git_log_filter_paths_are_resolved_inside_the_project() {
    let h = Harness::new();
    h.trust().await;
    let filter = || {
        h.events.lock().unwrap().iter().rev().find_map(|(_, e)| match e {
            IdeEvent::VcsLogFilterChanged { root, branches, paths } => {
                Some((root.clone(), branches.clone(), paths.clone()))
            }
            _ => None,
        })
    };
    let applied =
        h.json("set_git_log_filter", json!({"branches":["main"],"paths":["src", ".", h.root.join("src/a.txt")]})).await;
    assert_eq!(applied, json!({"branches":["main"],"paths":["src", "", "src/a.txt"]}));
    let (root, branches, paths) = filter().unwrap();
    assert_eq!(root.as_ref(), h.root.as_path());
    assert_eq!(branches, Some(vec!["main".to_owned()]));
    let paths: Vec<PathBuf> = paths.unwrap().iter().map(|p| p.to_path_buf()).collect();
    assert_eq!(paths, vec![h.root.join("src"), h.root.clone(), h.root.join("src/a.txt")]);

    // Clearing one filter leaves the other out of the event.
    h.json("set_git_log_filter", json!({"paths":[]})).await;
    assert_eq!(filter().map(|(_, b, p)| (b, p.map(|p| p.len()))), Some((None, Some(0))));

    assert!(h.error("set_git_log_filter", json!({"paths":["../elsewhere"]})).await.contains("outside the project"));
    assert!(h.error("set_git_log_filter", json!({})).await.contains("pass `branches`, `paths`, or both"));
}

#[tokio::test(flavor = "multi_thread")]
async fn paths_limit_the_query_tools_to_folders() {
    let h = Harness::new();
    std::fs::create_dir_all(h.root.join("lib")).unwrap();
    std::fs::write(h.root.join("lib/c.txt"), "needle\n").unwrap();
    let paths = |v: &Value| -> Vec<String> {
        let mut out: Vec<String> =
            v["items"].as_array().unwrap().iter().map(|i| i["filePath"].as_str().unwrap().to_owned()).collect();
        out.dedup();
        out
    };
    assert_eq!(paths(&h.json("search_text", json!({"q":"needle","paths":["lib/"]})).await), ["lib/c.txt"]);
    assert_eq!(paths(&h.json("search_regex", json!({"q":"need.e","paths":["lib/**"]})).await), ["lib/c.txt"]);
    let absolute = h.root.join("src").to_string_lossy().into_owned();
    assert_eq!(
        paths(&h.json("search_file", json!({"q":"*.txt","paths":[absolute]})).await),
        ["src/a.txt", "src/b.txt"]
    );
    // Several folders at once, and exclusions.
    assert_eq!(
        paths(&h.json("search_text", json!({"q":"needle","paths":["src/**","lib/**","!**/a.txt"]})).await),
        ["lib/c.txt", "src/b.txt"]
    );
    let outside = h.error("search_text", json!({"q":"needle","paths":["../**"]})).await;
    assert!(outside.contains("outside of the project directory"), "{outside}");

    let git = |args: &[&str]| {
        let output = std::process::Command::new("git").current_dir(&h.root).args(args).output().unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    };
    git(&["init"]);
    git(&["add", "."]);
    git(&["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "Initial"]);
    std::fs::write(h.root.join("src/a.txt"), "changed\n").unwrap();
    std::fs::write(h.root.join("lib/c.txt"), "changed\n").unwrap();
    let status = h.json("git_status", json!({"paths":["lib/"]})).await;
    assert_eq!(status["repositories"].as_array().unwrap().len(), 1);
    assert_eq!(
        status["repositories"][0]["entries"],
        json!([{"pathRelativeToRepository":"lib/c.txt","indexStatus":" ","workTreeStatus":"M"}])
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn excluded_and_ignored_folders_are_searched_when_asked_for() {
    let h = Harness::new();
    // `ignored/` is ignored by the project's `.gitignore`; `excluded/` is excluded in its settings.
    std::fs::create_dir_all(h.root.join("excluded")).unwrap();
    std::fs::write(h.root.join("excluded/e.txt"), "needle\n").unwrap();
    std::fs::create_dir_all(h.root.join("src/ignored")).unwrap();
    std::fs::write(h.root.join("src/ignored/x.txt"), "needle\n").unwrap();
    ide_host::ops::project::set_settings(
        &h.host,
        "main",
        ide_workspace::settings::SettingsScope::Project,
        "projectStructure.excluded",
        "[\"excluded\"]",
    )
    .unwrap();
    let found = |args: Value| {
        let h = &h;
        async move {
            let v = h.json(args["tool"].as_str().unwrap(), args["args"].clone()).await;
            let mut out: Vec<String> = v["items"]
                .as_array()
                .cloned()
                .unwrap_or_default()
                .iter()
                .map(|i| i["filePath"].as_str().unwrap().to_owned())
                .collect();
            out.sort();
            out.dedup();
            out
        }
    };
    let text = |args: Value| json!({ "tool": "search_text", "args": args });
    assert_eq!(found(text(json!({"q":"needle"}))).await, ["src/a.txt", "src/b.txt"]);
    let every = ["excluded/e.txt", "ignored/a.txt", "src/a.txt", "src/b.txt", "src/ignored/x.txt"];
    assert_eq!(found(text(json!({"q":"needle","includeExcluded":true}))).await, every);
    assert_eq!(found(json!({"tool":"search_regex","args":{"q":"need.e","includeExcluded":true}})).await, every);
    // `paths` only narrows: a folder the project leaves out stays out when named ...
    let nothing: Vec<String> = Vec::new();
    assert_eq!(found(text(json!({"q":"needle","paths":["ignored/"]}))).await, nothing);
    assert_eq!(found(text(json!({"q":"needle","paths":["excluded/"]}))).await, nothing);
    // ... and is searched, alone, when asked for.
    assert_eq!(
        found(text(json!({"q":"needle","paths":["ignored/","excluded/"],"includeExcluded":true}))).await,
        ["excluded/e.txt", "ignored/a.txt"]
    );
    let file = |dir: &str| json!({"tool":"search_file","args":{"q":"*.txt","paths":[dir],"includeExcluded":true}});
    assert_eq!(found(file("excluded/")).await, ["excluded/e.txt"]);
    assert_eq!(found(file("ignored/")).await, ["ignored/a.txt"]);
    assert_eq!(found(text(json!({"q":"needle","paths":["src/"]}))).await, ["src/a.txt", "src/b.txt"]);
    assert_eq!(
        found(text(json!({"q":"needle","paths":["src/"],"includeExcluded":true}))).await,
        ["src/a.txt", "src/b.txt", "src/ignored/x.txt"]
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_symbol_search_with_paths_finds_matches_past_the_others() {
    let h = Harness::new();
    std::fs::create_dir_all(h.root.join("many")).unwrap();
    for i in 0..60 {
        std::fs::write(h.root.join(format!("many/m{i:02}.rs")), "pub fn pool_marker() {}\n").unwrap();
    }
    std::fs::create_dir_all(h.root.join("zz")).unwrap();
    std::fs::write(h.root.join("zz/last.rs"), "pub fn pool_marker() {}\n").unwrap();
    // Files written after the project opened reach the index through the watcher.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
    while h.json("search_symbol", json!({"q":"pool_marker","limit":100})).await["items"].as_array().map_or(0, Vec::len)
        < 61
    {
        assert!(std::time::Instant::now() < deadline, "the files were never indexed");
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    let found = h.json("search_symbol", json!({"q":"pool_marker","paths":["zz/"],"limit":1})).await;
    assert_eq!(found["items"][0]["filePath"], "zz/last.rs", "{found}");
}

#[tokio::test(flavor = "multi_thread")]
async fn paths_reach_an_attached_worktree_the_repository_ignores() {
    let h = Harness::new();
    h.trust().await;
    let git = |dir: &Path, args: &[&str]| {
        let output = std::process::Command::new("git").current_dir(dir).args(args).output().unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    };
    git(&h.root, &["init"]);
    git(&h.root, &["add", "."]);
    git(&h.root, &["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "Initial"]);
    std::fs::write(h.root.join(".git/info/exclude"), "/.wt/\n").unwrap();
    git(&h.root, &["worktree", "add", "-q", ".wt/feature"]);
    let worktree = h.root.join(".wt/feature");
    h.host.trust.decide(&worktree, true, false).unwrap();
    ide_host::ops::project::attach_workspace(&h.host, "main", &worktree).unwrap();
    // Hidden folders excluded by name: `.wt` is one, the worktree's own files are not.
    ide_host::ops::project::set_settings(
        &h.host,
        "main",
        ide_workspace::settings::SettingsScope::Project,
        "projectStructure.excludeFiles",
        "\".*\"",
    )
    .unwrap();
    let found = |args: Value| {
        let h = &h;
        async move {
            let v = h.json("search_text", args).await;
            let mut out: Vec<String> = v["items"]
                .as_array()
                .cloned()
                .unwrap_or_default()
                .iter()
                .map(|i| i["filePath"].as_str().unwrap().to_owned())
                .collect();
            out.dedup();
            out
        }
    };
    let everywhere = found(json!({"q":"needle"})).await;
    assert!(everywhere.contains(&".wt/feature/src/b.txt".to_owned()), "{everywhere:?}");
    assert_eq!(
        found(json!({"q":"needle","paths":[".wt/feature/src/"]})).await,
        [".wt/feature/src/a.txt", ".wt/feature/src/b.txt"]
    );
    assert_eq!(found(json!({"q":"needle","paths":[".wt/feature/src/b.txt"]})).await, [".wt/feature/src/b.txt"]);
    // With `includeExcluded` the root's walk enters the ignored worktree: its files still come once.
    let all = h.json("search_text", json!({"q":"needle","includeExcluded":true})).await;
    let items = all["items"].as_array().unwrap();
    assert_eq!(items.iter().filter(|i| i["filePath"] == ".wt/feature/src/b.txt").count(), 1, "{all}");
}

#[tokio::test(flavor = "multi_thread")]
async fn search_file_matches_fs_read_dir_for_ignored_names_excluded_folders_and_gitignore() {
    let h = Harness::new();
    h.trust().await;
    let git = |dir: &Path, args: &[&str]| {
        let output = std::process::Command::new("git").current_dir(dir).args(args).output().unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    };
    git(&h.root, &["init"]);
    std::fs::write(h.root.join(".gitignore"), "ignored_dir/\n*.log\n").unwrap();
    std::fs::write(h.root.join(".ignore"), "extra_ignored.txt\n").unwrap();

    // Normal files, Settings › File Types ignored names (`*.pyc`, `node_modules`), excluded folder
    // not in `.gitignore`, `.gitignore`/`.ignore` entries, and a nested Git repository.
    std::fs::create_dir_all(h.root.join("pkg")).unwrap();
    std::fs::write(h.root.join("pkg/keep.py"), "x = 1\n").unwrap();
    std::fs::write(h.root.join("pkg/cache.pyc"), "bin\n").unwrap();
    std::fs::create_dir_all(h.root.join("node_modules/dep")).unwrap();
    std::fs::write(h.root.join("node_modules/dep/index.js"), "export {}\n").unwrap();
    std::fs::create_dir_all(h.root.join("generated/sub")).unwrap();
    std::fs::write(h.root.join("generated/sub/out.txt"), "gen\n").unwrap();
    std::fs::create_dir_all(h.root.join("ignored_dir")).unwrap();
    std::fs::write(h.root.join("ignored_dir/secret.txt"), "secret\n").unwrap();
    std::fs::write(h.root.join("src/ignored.log"), "log\n").unwrap();
    std::fs::write(h.root.join("extra_ignored.txt"), "ripgrep-ignore\n").unwrap();
    std::fs::create_dir_all(h.root.join("nested_repo")).unwrap();
    git(&h.root.join("nested_repo"), &["init"]);
    std::fs::write(h.root.join("nested_repo/.gitignore"), "*.tmp\n").unwrap();
    std::fs::write(h.root.join("nested_repo/local.tmp"), "tmp\n").unwrap();
    std::fs::write(h.root.join("nested_repo/ok.txt"), "ok\n").unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(h.root.join("src"), h.root.join("link_dir")).unwrap();

    // Settings › File Types ignored names + excluded folder not listed in `.gitignore`.
    ide_host::ops::project::set_settings(
        &h.host,
        "main",
        ide_workspace::settings::SettingsScope::Project,
        "files.ignoredNames",
        r#"["*.pyc", "node_modules"]"#,
    )
    .unwrap();
    ide_host::ops::project::set_settings(
        &h.host,
        "main",
        ide_workspace::settings::SettingsScope::Project,
        "projectStructure.excluded",
        r#"["generated"]"#,
    )
    .unwrap();

    // Attached external project with its own `.gitignore` and excluded folder.
    let attached = dunce::canonicalize(h.tmp.path()).unwrap().join("attached_ext");
    std::fs::create_dir_all(attached.join("src")).unwrap();
    std::fs::create_dir_all(attached.join("ignored_ext")).unwrap();
    std::fs::create_dir_all(attached.join("gen_ext")).unwrap();
    git(&attached, &["init"]);
    std::fs::write(attached.join(".gitignore"), "ignored_ext/\n").unwrap();
    std::fs::write(attached.join("src/lib.rs"), "pub fn ext() {}\n").unwrap();
    std::fs::write(attached.join("ignored_ext/drop.rs"), "fn drop() {}\n").unwrap();
    std::fs::write(attached.join("gen_ext/drop.txt"), "gen\n").unwrap();
    std::fs::create_dir_all(attached.join(".openidea")).unwrap();
    std::fs::write(attached.join(".openidea/settings.toml"), "[projectStructure]\nexcluded = [\"gen_ext\"]\n").unwrap();
    h.host.trust.decide(&attached, true, false).unwrap();
    ide_host::ops::project::attach_workspace(&h.host, "main", &attached).unwrap();
    // Attaching writes `workspace.json` and its ignore rule; the tree applies the rule once the
    // watcher has heard of it, `search_file` at once.
    let ignored = async || {
        let entries = ide_host::ops::fs::fs_read_dir(&h.host, "main", h.root.join(".openidea")).await.unwrap();
        entries.iter().any(|e| e.name == "workspace.json" && e.ignored)
    };
    tokio::time::timeout(std::time::Duration::from_secs(60), async {
        while !ignored().await {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("workspace.json is ignored");
    let attached_shown = |rel: &str| attached.join(rel).to_string_lossy().replace('\\', "/");

    // Reference walk using `ops::fs::fs_read_dir` + `FileMask` (the exact source of truth).
    fn reference_walk_dir<'a>(
        host: &'a Arc<ide_host::Host>,
        root: &'a Path,
        dir: PathBuf,
        base: &'a Path,
        include_excluded: bool,
        mask: Option<&'a ide_search::FileMask>,
        out: &'a mut Vec<String>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + 'a>> {
        Box::pin(async move {
            let mut entries = ide_host::ops::fs::fs_read_dir(host, "main", dir).await.unwrap();
            entries.sort_by(|a, b| a.name.cmp(&b.name));
            for entry in entries {
                if entry.name == ".git" || (!include_excluded && (entry.ignored || entry.excluded)) {
                    continue;
                }
                let Ok(in_base) = entry.path.strip_prefix(base) else { continue };
                let in_base = in_base.to_string_lossy().replace('\\', "/");
                if mask.is_some_and(|m| {
                    !m.matches(&in_base) || (entry.kind == ide_vfs::EntryKind::Dir && m.excludes_dir(&in_base))
                }) {
                    continue;
                }
                match entry.kind {
                    ide_vfs::EntryKind::Dir => {
                        reference_walk_dir(host, root, entry.path.0, base, include_excluded, mask, out).await;
                    }
                    ide_vfs::EntryKind::File => {
                        let shown = entry
                            .path
                            .0
                            .strip_prefix(root)
                            .map(|r| r.to_string_lossy().replace('\\', "/"))
                            .unwrap_or_else(|_| entry.path.0.to_string_lossy().replace('\\', "/"));
                        out.push(shown);
                    }
                    ide_vfs::EntryKind::Symlink => {}
                }
            }
        })
    }

    let items_of = |v: &Value| -> Vec<String> {
        v["items"]
            .as_array()
            .cloned()
            .unwrap_or_default()
            .iter()
            .map(|i| i["filePath"].as_str().unwrap().to_owned())
            .collect()
    };

    let project = h.host.project("main").unwrap();
    let walk_roots = vec![h.root.clone(), attached.clone()];
    for include_excluded in [false, true] {
        let mut expected = Vec::new();
        for base in &walk_roots {
            let mask = if include_excluded {
                None
            } else {
                Some(ide_search::FileMask::new(&[], &project.search_excludes_in(base)).unwrap())
            };
            reference_walk_dir(&h.host, &h.root, base.clone(), base, include_excluded, mask.as_ref(), &mut expected)
                .await;
        }
        let actual =
            items_of(&h.json("search_file", json!({"q":"**/*","includeExcluded":include_excluded,"limit":500})).await);
        assert_eq!(actual, expected, "parity mismatch for includeExcluded={include_excluded}");

        if !include_excluded {
            assert!(actual.contains(&"pkg/keep.py".to_owned()), "{actual:?}");
            assert!(actual.contains(&"nested_repo/ok.txt".to_owned()), "{actual:?}");
            assert!(actual.contains(&attached_shown("src/lib.rs")), "{actual:?}");
            for absent in [
                "pkg/cache.pyc".to_owned(),
                "node_modules/dep/index.js".to_owned(),
                "generated/sub/out.txt".to_owned(),
                "ignored_dir/secret.txt".to_owned(),
                "src/ignored.log".to_owned(),
                "extra_ignored.txt".to_owned(),
                "nested_repo/local.tmp".to_owned(),
                attached_shown("ignored_ext/drop.rs"),
                attached_shown("gen_ext/drop.txt"),
            ] {
                assert!(!actual.contains(&absent), "{absent} should be excluded: {actual:?}");
            }
            // Paging slices match the exact reference order.
            let page2 = items_of(&h.json("search_file", json!({"q":"**/*","limit":2,"offset":2})).await);
            assert_eq!(page2, expected[2..4]);
        } else {
            assert!(actual.contains(&"pkg/cache.pyc".to_owned()), "{actual:?}");
            assert!(actual.contains(&"node_modules/dep/index.js".to_owned()), "{actual:?}");
            assert!(actual.contains(&"generated/sub/out.txt".to_owned()), "{actual:?}");
            assert!(actual.contains(&"ignored_dir/secret.txt".to_owned()), "{actual:?}");
        }
    }

    // Prefix-narrowed queries obey the same exclusions, `.git` skip, and symlink skip.
    assert!(items_of(&h.json("search_file", json!({"q":"generated/**/*.txt"})).await).is_empty());
    assert_eq!(
        items_of(&h.json("search_file", json!({"q":"generated/**/*.txt","includeExcluded":true})).await),
        ["generated/sub/out.txt"]
    );
    assert!(items_of(&h.json("search_file", json!({"q":"ignored_dir/**/*.txt"})).await).is_empty());
    assert!(items_of(&h.json("search_file", json!({"q":"node_modules/**/*.js"})).await).is_empty());
    assert!(items_of(&h.json("search_file", json!({"q":".git/**","includeExcluded":true})).await).is_empty());
    #[cfg(unix)]
    assert!(items_of(&h.json("search_file", json!({"q":"link_dir/**","includeExcluded":true})).await).is_empty());

    // Absolute query targeting an attached project narrows directly to it and respects its ignores.
    let ext_src = format!("{}/src/*.rs", attached_shown("").trim_end_matches('/'));
    assert_eq!(items_of(&h.json("search_file", json!({"q": ext_src})).await), [attached_shown("src/lib.rs")]);
    let ext_ignored = format!("{}/ignored_ext/*.rs", attached_shown("").trim_end_matches('/'));
    assert!(items_of(&h.json("search_file", json!({"q": ext_ignored})).await).is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn search_file_respects_trust_rules_and_prefix_narrowing() {
    let h = Harness::new();
    // Do NOT trust the project yet: an external content root configured by the project is ignored.
    let attached = dunce::canonicalize(h.tmp.path()).unwrap().join("untrusted_attached");
    std::fs::create_dir_all(attached.join("src")).unwrap();
    std::fs::write(attached.join("src/ext.rs"), "pub fn ext() {}\n").unwrap();
    std::fs::create_dir_all(h.root.join("MixedCase")).unwrap();
    std::fs::write(h.root.join("MixedCase/Item.rs"), "pub fn item() {}\n").unwrap();
    ide_host::ops::project::set_settings(
        &h.host,
        "main",
        ide_workspace::settings::SettingsScope::Project,
        "projectStructure.contentRoots",
        &json!([attached]).to_string(),
    )
    .unwrap();

    let items_of = |v: &Value| -> Vec<String> {
        v["items"]
            .as_array()
            .cloned()
            .unwrap_or_default()
            .iter()
            .map(|i| i["filePath"].as_str().unwrap().to_owned())
            .collect()
    };
    let ext_shown = attached.join("src/ext.rs").to_string_lossy().replace('\\', "/");
    let ext_glob = format!("{}/src/*.rs", attached.to_string_lossy().replace('\\', "/"));

    // Untrusted: external content root is neither walked nor accepted in `q`.
    assert!(!items_of(&h.json("search_file", json!({"q":"**/*.rs"})).await).contains(&ext_shown));
    let err = h.error("search_file", json!({"q": ext_glob})).await;
    assert!(err.contains("outside of the project directory"), "{err}");

    // Trusted: external content root is included and directly reachable via absolute `q`.
    h.trust().await;
    assert!(items_of(&h.json("search_file", json!({"q":"**/*.rs"})).await).contains(&ext_shown));
    assert_eq!(items_of(&h.json("search_file", json!({"q": ext_glob})).await), [ext_shown]);

    // Prefix narrowing: exact file, non-existent prefix, and on-disk casing preservation.
    assert_eq!(items_of(&h.json("search_file", json!({"q":"src/a.txt"})).await), ["src/a.txt"]);
    assert!(items_of(&h.json("search_file", json!({"q":"does/not/exist/**/*.rs"})).await).is_empty());
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    assert_eq!(items_of(&h.json("search_file", json!({"q":"mixedcase/*.rs"})).await), ["MixedCase/Item.rs"]);
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn reformat_uses_the_formatter_chain_and_preserves_a_dirty_buffer() {
    use std::os::unix::fs::PermissionsExt;
    let h = Harness::new();
    h.trust().await;
    std::fs::create_dir_all(h.root.join("vendor/bin")).unwrap();
    std::fs::write(h.root.join("vendor/bin/php-cs-fixer"), "").unwrap();
    std::fs::write(h.root.join(".php-cs-fixer.dist.php"), "<?php").unwrap();
    let php = h.root.join("fake-php");
    std::fs::write(&php, "#!/bin/sh\nfor last; do :; done\nsed 's/  echo/    echo/' \"$last\" > \"$last.new\" && mv \"$last.new\" \"$last\"\n").unwrap();
    std::fs::set_permissions(&php, std::fs::Permissions::from_mode(0o755)).unwrap();
    let p = h.host.project("main").unwrap();
    p.settings.set(ide_workspace::SettingsScope::Project, "languages.php.interpreter", json!(php)).unwrap();
    let path = h.root.join("src/Example.php");
    std::fs::write(&path, "<?php\n  echo 1;\n").unwrap();
    let doc = p.documents.open(&path).unwrap();
    p.documents
        .edit(doc.id, doc.version, ChangeSet { changes: vec![TextChange { from: 13, to: 14, insert: "2".into() }] })
        .unwrap();
    let before = p.documents.text_snapshot(doc.id).unwrap().text;
    let diff = h.call("reformat_file", json!({"files":["src/Example.php"]})).await;
    assert!(diff.contains("+    echo"), "{diff}");
    assert_eq!(p.documents.text_snapshot(doc.id).unwrap().text, before.replace("  echo", "    echo"));
    assert_eq!(std::fs::read_to_string(path).unwrap(), "<?php\n  echo 1;\n");
    assert!(p.documents.is_dirty(doc.id).unwrap());
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn reformat_runs_laravel_pint_with_the_configured_file() {
    use std::os::unix::fs::PermissionsExt;
    let h = Harness::new();
    h.trust().await;
    std::fs::create_dir_all(h.root.join("vendor/bin")).unwrap();
    std::fs::create_dir_all(h.root.join("build")).unwrap();
    std::fs::write(h.root.join("vendor/bin/pint"), "").unwrap();
    std::fs::write(h.root.join("pint.json"), "{}").unwrap();
    std::fs::write(h.root.join("build/pint.json"), "{}").unwrap();
    // Stands in for `php vendor/bin/pint --config=<file> …`: indents the copy and names the configuration.
    let php = h.root.join("fake-php");
    std::fs::write(
        &php,
        "#!/bin/sh\nfor last; do :; done\nsed \"s/  echo/    echo/; s|CONFIG|${2#--config=}|\" \"$last\" > \"$last.new\" && mv \"$last.new\" \"$last\"\n",
    )
    .unwrap();
    std::fs::set_permissions(&php, std::fs::Permissions::from_mode(0o755)).unwrap();
    let p = h.host.project("main").unwrap();
    let set = |key: &str, value: Value| p.settings.set(ide_workspace::SettingsScope::Project, key, value).unwrap();
    set("languages.php.interpreter", json!(php));
    let text = "<?php\n  echo 'CONFIG';\n";
    std::fs::write(h.root.join("src/Invoice.php"), text).unwrap();
    std::fs::write(h.root.join("src/Order.php"), text).unwrap();

    let diff = h.call("reformat_file", json!({"files":["src/Invoice.php"]})).await;
    assert!(diff.contains("+    echo 'pint.json';"), "{diff}");
    set("languages.php.pintConfig", json!("build/pint.json"));
    let diff = h.call("reformat_file", json!({"files":["src/Order.php"]})).await;
    assert!(diff.contains("+    echo 'build/pint.json';"), "{diff}");

    // Pint chosen but missing: Reformat Code says what is missing; a save with format on save
    // off is left alone.
    std::fs::remove_file(h.root.join("vendor/bin/pint")).unwrap();
    set("languages.php.formatter", json!("pint"));
    set("editor.formatOnSave", json!(false));
    let error = h.error("reformat_file", json!({"files":["src/Order.php"]})).await;
    assert!(error.contains("Laravel Pint is selected to reformat PHP files"), "{error}");
    let doc = p.documents.open(&h.root.join("src/Order.php")).unwrap();
    let on_save = ide_lsp::types::FormatOptions {
        tab_size: 4,
        insert_spaces: true,
        on_save: true,
        tool: None,
        lsp_only: false,
        indent_chosen: false,
    };
    let edits = ide_host::ops::lsp::lsp_format(&h.host, "main", doc.id, None, on_save).await.unwrap();
    assert!(edits.is_empty(), "{edits:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn optimize_imports_is_a_write_tool_with_only_a_files_argument() {
    let h = Harness::new();
    h.trust().await;
    let tools = Registry::new(h.host.clone()).tools(&h.root).unwrap();
    let tool = tools.iter().find(|t| t.name == "optimize_imports").expect("optimize_imports is registered");
    assert!(!tool.read_only && !tool.destructive);
    assert_eq!(tool.input_schema["required"], json!(["files"]));
    assert!(tool.input_schema["properties"].get("optimizeImports").is_none());
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn optimize_imports_removes_unused_imports_without_reformatting() {
    use std::os::unix::fs::PermissionsExt;
    let h = Harness::new();
    h.trust().await;
    let ruff = h.root.join("fake-ruff");
    std::fs::write(
        &ruff,
        "#!/bin/sh\n[ \"$1 $2 $3 $4 $5\" = \"check --extend-select I --fixable I,F401\" ] || exit 2\nsed '/^import sys$/d'\n",
    )
    .unwrap();
    std::fs::set_permissions(&ruff, std::fs::Permissions::from_mode(0o755)).unwrap();
    let p = h.host.project("main").unwrap();
    p.settings
        .set(ide_workspace::SettingsScope::Project, "languages.ruff.path", json!(ruff.to_string_lossy()))
        .unwrap();
    let path = h.root.join("src/example.py");
    std::fs::write(&path, "import os\nimport sys\n\nprint(os)\n").unwrap();
    let diff = h.call("optimize_imports", json!({"files":["src/example.py"]})).await;
    assert!(diff.contains("-import sys"), "{diff}");
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "import os\n\nprint(os)\n");
}

/// Answers `execute_run_configuration`'s window requests the way the Run tool window does:
/// starts the configuration in a tab and says whether it started. Returns what it started.
fn config_run_window(h: &Harness) -> Arc<std::sync::Mutex<Vec<ide_run::RunConfig>>> {
    let started = Arc::new(std::sync::Mutex::new(Vec::new()));
    let (host, events, out) = (h.host.clone(), h.events.clone(), started.clone());
    tokio::spawn(async move {
        let mut handled = std::collections::HashSet::new();
        loop {
            let request = events.lock().unwrap().iter().find_map(|(_, e)| match e {
                IdeEvent::McpRequest { id, request: ide_core::event::McpUiRequest::RunConfiguration { config } }
                    if !handled.contains(id) =>
                {
                    Some((*id, config.clone()))
                }
                _ => None,
            });
            let Some((id, config)) = request else {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                continue;
            };
            handled.insert(id);
            let config: ide_run::RunConfig = serde_json::from_value(config).unwrap();
            out.lock().unwrap().push(config.clone());
            let result =
                ide_host::ops::run::run_start(&host, "main", config, ide_host::ops::Channel::new(|_| {}), None).await;
            let error = result.err().map(|e| e.message);
            let _ = host.mcp_requests.answer("main", id, error.is_none(), error);
        }
    });
    started
}

#[tokio::test(flavor = "multi_thread")]
async fn execute_reports_output_exit_code_and_requires_confirmation() {
    let h = Harness::new();
    h.trust().await;
    let config = ide_run::RunConfig {
        id: "test".into(),
        name: "MCP test".into(),
        kind: "shell".into(),
        command: if cfg!(windows) { "echo captured-output& exit 7" } else { "echo captured-output; exit 7" }.into(),
        args: vec![],
        cwd: None,
        env: Default::default(),
        detected: false,
        is_test: false,
        debug_adapter: None,
        allow_parallel: false,
        extras: Default::default(),
    };
    ide_run::save_user_configs(&h.root, &[config]).unwrap();
    assert!(
        h.error("execute_run_configuration", json!({"configurationName":"MCP test"}))
            .await
            .contains("no project window")
    );
    h.host.mcp_requests.set_ready("main", true);
    let denied = h.error("execute_run_configuration", json!({"configurationName":"MCP test"}));
    let deny = async {
        let id = h.request().await;
        h.host.mcp_requests.answer("main", id, false, None).unwrap();
    };
    let (error, ()) = tokio::join!(denied, deny);
    assert!(error.contains("denied by the user"));
    assert!(h.host.processes.list().is_empty());
    h.events.lock().unwrap().clear();
    let tabs = config_run_window(&h);
    let run = h.json("execute_run_configuration", json!({"configurationName":"MCP test","timeout":10000}));
    let allow = async {
        let id = h.request().await;
        h.host.mcp_requests.answer("main", id, true, None).unwrap();
    };
    let (result, ()) = tokio::join!(run, allow);
    assert_eq!(result["exitCode"], 7);
    assert!(result["output"].as_str().unwrap().contains("captured-output"));
    // It ran in a Run tool window tab, as the user's Run would.
    let tabs = tabs.lock().unwrap();
    assert_eq!(tabs.len(), 1);
    assert_eq!(tabs[0].name, "MCP test");
}

/// The Run tool window prepares a Java launch itself: a classpath resolved for it already would hide
/// that the run uses the test classpath, and a rerun of its tab would keep the old classes.
#[tokio::test(flavor = "multi_thread")]
async fn execute_hands_a_java_launch_to_the_window_unresolved() {
    let has_jdk = std::env::var_os("JAVA_HOME").is_some_and(|h| Path::new(&h).join("bin").is_dir());
    if !has_jdk || ide_core::process::find_executable("mvn", &ide_core::tool_path::search_path()).is_none() {
        eprintln!("skipped: needs JAVA_HOME and mvn");
        return;
    }
    let h = Harness::new();
    h.trust().await;
    std::fs::write(
        h.root.join("pom.xml"),
        "<project><modelVersion>4.0.0</modelVersion><groupId>demo</groupId><artifactId>app</artifactId>\
         <version>1</version><properties><maven.compiler.release>11</maven.compiler.release></properties></project>",
    )
    .unwrap();
    std::fs::create_dir_all(h.root.join("src/main/java/demo")).unwrap();
    std::fs::write(
        h.root.join("src/main/java/demo/Main.java"),
        "package demo;\npublic class Main { public static void main(String[] a) {} }\n",
    )
    .unwrap();
    let project = h.host.project("main").unwrap();
    project.index.update(&[h.root.join("src/main/java/demo/Main.java")], &[]);
    assert!(project.index.wait_idle(std::time::Duration::from_secs(10)));
    let args = vec!["-cp".to_owned(), "${testClasspath}".to_owned(), "demo.Main".to_owned()];
    let config = ide_run::RunConfig {
        kind: "application".into(),
        command: "java".into(),
        args: args.clone(),
        ..windowless_config()
    };
    ide_run::save_user_configs(&h.root, &[config]).unwrap();
    h.set("runWithoutConfirmation", json!(true));
    h.host.mcp_requests.set_ready("main", true);
    let call = h.error("execute_run_configuration", json!({"configurationName": "MCP test"}));
    tokio::pin!(call);
    // Maven's first build can take longer than `request_in` waits.
    let window = async {
        loop {
            if let Some(shown) = h.shown("main").pop() {
                return shown;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    };
    let (id, request) = tokio::select! {
        shown = window => shown,
        error = &mut call => panic!("{error}"),
    };
    h.host.mcp_requests.answer("main", id, false, Some("not started".into())).unwrap();
    let refused = call.await;
    assert!(refused.contains("not started"), "{refused}");
    let McpUiRequest::RunConfiguration { config, .. } = request else { panic!("{request:?}") };
    let config: ide_run::RunConfig = serde_json::from_value(config).unwrap();
    assert_eq!((config.command.as_str(), &config.args), ("java", &args));
    assert_eq!(config.extras.module.as_deref(), Some(""));
}

/// A shell configuration named `MCP test` that prints `windowless` and exits with 3.
fn windowless_config() -> ide_run::RunConfig {
    ide_run::RunConfig {
        id: "test".into(),
        name: "MCP test".into(),
        kind: "shell".into(),
        command: if cfg!(windows) { "echo windowless& exit 3" } else { "echo windowless; exit 3" }.into(),
        args: vec![],
        cwd: None,
        env: Default::default(),
        detected: false,
        is_test: false,
        debug_adapter: None,
        allow_parallel: false,
        extras: Default::default(),
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_project_without_a_window_runs_a_configuration_on_its_own() {
    let h = Harness::new();
    h.trust().await;
    ide_run::save_user_configs(&h.root, &[windowless_config()]).unwrap();
    h.host
        .global_settings
        .set(ide_workspace::SettingsScope::Global, "mcpServer.runWithoutConfirmation", json!(true))
        .unwrap();
    let result = h.json("execute_run_configuration", json!({"configurationName":"MCP test","timeout":10000})).await;
    assert_eq!(result["exitCode"], 3, "{result}");
    assert!(result["output"].as_str().unwrap().contains("windowless"));
    assert!(!h.events.lock().unwrap().iter().any(|(_, e)| matches!(e, IdeEvent::McpRequest { .. })), "nothing asked");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_configuration_left_running_is_stopped_by_its_run_id() {
    let h = Harness::new();
    h.trust().await;
    let config = ide_run::RunConfig {
        id: "server".into(),
        name: "Server".into(),
        kind: "shell".into(),
        command: if cfg!(windows) { "ping -n 60 127.0.0.1" } else { "sleep 60" }.into(),
        args: vec![],
        cwd: None,
        env: Default::default(),
        detected: false,
        is_test: false,
        debug_adapter: None,
        allow_parallel: false,
        extras: Default::default(),
    };
    ide_run::save_user_configs(&h.root, &[config]).unwrap();
    h.host.mcp_requests.set_ready("main", true);
    let tabs = config_run_window(&h);
    let run = h.json("execute_run_configuration", json!({"configurationName":"Server","waitForExit":false}));
    let allow = async {
        let id = h.request().await;
        h.host.mcp_requests.answer("main", id, true, None).unwrap();
    };
    let (result, ()) = tokio::join!(run, allow);
    assert!(result.get("exitCode").is_none());
    let id = result["runId"].as_u64().expect("a run left running carries its id");

    let user_run = id + 1000;
    assert!(h.error("stop_run", json!({"runId": user_run})).await.contains("started by execute_run_configuration"));
    let listed = h.json("list_runs", json!({})).await["runs"][0].clone();
    assert_eq!((&listed["runId"], &listed["startedBy"]), (&json!(id), &json!("agent")), "{listed}");
    let stopped = h.json("stop_run", json!({"runId": id, "force": true, "timeout": 10000})).await;
    assert_eq!(stopped["state"], "stopped", "{stopped}");
    assert_eq!(h.json("read_run_output", json!({"runId": id})).await["state"], "stoppedByAgent");
    assert!(h.error("stop_run", json!({"runId": id})).await.contains("started by execute_run_configuration"));

    // A rerun from the tab is the user's: the agent reads it and leaves it running.
    let config = tabs.lock().unwrap()[0].clone();
    let rerun = user_start(&h, "main", config).await;
    let runs = h.json("list_runs", json!({})).await;
    assert_eq!((&runs["total"], &runs["runs"][0]["startedBy"]), (&json!(2), &json!("user")), "{runs}");
    assert!(h.error("stop_run", json!({"runId": rerun.0})).await.contains("the user started run"));
    ide_host::ops::run::run_stop(&h.host, "main", rerun).unwrap();
}

/// A shell configuration in the folder `dir` of the project.
#[cfg(unix)]
fn shell_config(id: &str, name: &str, command: &str, dir: Option<&str>) -> ide_run::RunConfig {
    ide_run::RunConfig {
        id: id.into(),
        name: name.into(),
        command: command.into(),
        cwd: dir.map(|d| PathBuf::from(d).into()),
        ..windowless_config()
    }
}

/// Starts `config` as Run in `window` does.
async fn user_start(h: &Harness, window: &str, config: ide_run::RunConfig) -> ide_core::RunId {
    ide_host::ops::run::run_start(&h.host, window, config, ide_host::ops::Channel::new(|_| {}), None).await.unwrap().id
}

/// `read_run_output` of `run` once `done`.
#[cfg(unix)]
async fn read_until(h: &Harness, run: ide_core::RunId, done: impl Fn(&Value) -> bool) -> Value {
    let mut read = Value::Null;
    for _ in 0..1000 {
        read = h.json("read_run_output", json!({"runId": run.0})).await;
        if done(&read) {
            return read;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    panic!("{read}");
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn an_agent_reads_the_runs_the_user_started_and_leaves_them_running() {
    let h = Harness::new();
    h.trust().await;
    std::fs::create_dir_all(h.root.join("web")).unwrap();
    let serve = "echo Listening on 5173; read line; echo got $line; sleep 60";
    let server = shell_config("web", "dev", serve, Some("web"));
    let web = user_start(&h, "main", server.clone()).await;
    let api = user_start(&h, "main", shell_config("api", "dev", "echo api; exit 3", None)).await;

    // Two runs of the same name, the running one first, each with its own id.
    read_until(&h, api, |r| r["state"] == "failed").await;
    let runs = h.json("list_runs", json!({})).await["runs"].clone();
    let pid = h.host.processes.pid(web).unwrap();
    assert_eq!((&runs[0]["runId"], &runs[1]["runId"]), (&json!(web.0), &json!(api.0)), "{runs}");
    assert_eq!((&runs[0]["name"], &runs[0]["state"], &runs[0]["pid"]), (&json!("dev"), &json!("running"), &json!(pid)));
    assert_eq!((&runs[1]["name"], &runs[1]["exitCode"], &runs[1]["pid"]), (&json!("dev"), &json!(3), &Value::Null));
    assert_eq!((&runs[0]["startedBy"], &runs[1]["startedBy"]), (&json!("user"), &json!("user")));
    assert_eq!(h.json("list_runs", json!({"state": "running"})).await["runs"][0]["runId"], web.0);
    assert_eq!(h.json("list_runs", json!({"state": "error"})).await["runs"][0]["runId"], api.0);
    assert_eq!(h.json("list_runs", json!({"paths": ["web"]})).await["total"], 1);

    // The output without the console's own lines, read on from `nextOffset`.
    let up = read_until(&h, web, |r| r["output"] != "").await;
    assert_eq!((&up["output"], &up["workingDirectory"]), (&json!("Listening on 5173\n"), &json!("web")), "{up}");
    ide_host::ops::run::run_stdin(&h.host, web, "GET /\n".into()).unwrap();
    read_until(&h, web, |r| r["outputLength"].as_u64() > up["nextOffset"].as_u64()).await;
    let next = h.json("read_run_output", json!({"runId": web.0, "offset": up["nextOffset"]})).await;
    assert_eq!(next["output"], "got GET /\n", "{next}");

    let refused = h.error("stop_run", json!({"runId": web.0, "force": true})).await;
    assert!(refused.contains("the user started run") && refused.contains("`dev`"), "{refused}");
    assert_eq!(h.host.processes.pid(web), Some(pid), "still running");
    assert!(h.error("read_run_output", json!({"runId": web.0, "name": "x"})).await.contains("not both"));
    assert!(h.error("read_run_output", json!({})).await.contains("`name`"));

    // The user stops and starts it again: a new run, and the old one stays readable.
    ide_host::ops::run::run_stop(&h.host, "main", web).unwrap();
    read_until(&h, web, |r| r["state"] == "stoppedByUser").await;
    let again = user_start(&h, "main", server).await;
    let running = h.json("list_runs", json!({"state": "running"})).await;
    assert_eq!((&running["total"], &running["runs"][0]["runId"]), (&json!(1), &json!(again.0)), "{running}");
    let old = h.json("read_run_output", json!({"runId": web.0})).await;
    assert!(old["output"].as_str().unwrap().contains("got GET /"), "{old}");
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn runs_join_the_agent_tabs_newest_first() {
    let h = Harness::new();
    h.trust().await;
    h.host.mcp_requests.set_ready("main", true);
    h.set("runWithoutConfirmation", json!(true));
    let _started = run_tool_window(&h);
    let tab = |name: &str| json!({"name": name, "command": "true", "timeout": 10000});
    h.json("run_command", tab("first")).await;
    let run = user_start(&h, "main", shell_config("dev", "dev", "echo up", None)).await;
    read_until(&h, run, |r| r["state"] == "succeeded").await;
    h.json("run_command", tab("last")).await;

    let runs = h.json("list_runs", json!({})).await["runs"].clone();
    let names: Vec<_> = runs.as_array().unwrap().iter().map(|r| r["name"].as_str().unwrap()).collect();
    assert_eq!(names, ["_agent_last", "dev", "_agent_first"], "{runs}");
    assert!(runs[0].get("runId").is_none() && runs[0].get("startedBy").is_none(), "a tab is listed as before: {runs}");
    let page = h.json("list_runs", json!({"limit": 1, "offset": 1})).await;
    assert_eq!((&page["runs"][0]["runId"], &page["total"], &page["nextOffset"]), (&json!(run.0), &json!(3), &json!(2)));
}

/// Runs a short configuration for each of `tests` to its end.
#[cfg(unix)]
async fn short_runs(h: &Harness, tests: std::ops::Range<usize>) {
    for i in tests {
        let run = user_start(h, "main", shell_config(&format!("test {i}"), "test", "echo ok", None)).await;
        read_until(h, run, |r| r["state"] == "succeeded").await;
    }
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn what_still_runs_is_listed_first() {
    let h = Harness::new();
    h.trust().await;
    h.host.mcp_requests.set_ready("main", true);
    h.set("runWithoutConfirmation", json!(true));
    let _started = run_tool_window(&h);
    user_start(&h, "main", shell_config("web", "dev server", "sleep 60", None)).await;
    h.json("run_command", json!({"name": "watch", "command": "sleep 60", "timeout": 0})).await;
    short_runs(&h, 0..10).await;
    let runs = h.json("list_runs", json!({})).await;
    let first: Vec<_> = (0..3).map(|i| &runs["runs"][i]["name"]).collect();
    assert_eq!(first, [&json!("_agent_watch"), &json!("dev server"), &json!("test")], "{runs}");
    assert_eq!((&runs["total"], runs["runs"].as_array().unwrap().len()), (&json!(12), 10));
    h.json("stop_run", json!({"name": "watch", "force": true, "timeout": 10000})).await;
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_server_that_crashed_last_stays_readable_longest() {
    let h = Harness::new();
    h.trust().await;
    let serve = "while [ ! -f crash ]; do sleep 0.05; done; echo out of handles; exit 7";
    let server = user_start(&h, "main", shell_config("web", "dev server", serve, None)).await;
    short_runs(&h, 0..19).await;
    std::fs::write(h.root.join("crash"), "").unwrap();
    read_until(&h, server, |r| r["state"] == "failed").await;
    short_runs(&h, 19..38).await;
    let crash = h.json("read_run_output", json!({"runId": server.0})).await;
    assert_eq!((&crash["output"], &crash["exitCode"]), (&json!("out of handles\n"), &json!(7)));
    short_runs(&h, 38..39).await;
    let gone = h.error("read_run_output", json!({"runId": server.0})).await;
    assert!(gone.contains("the last 20 are kept"), "{gone}");
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn only_the_last_finished_runs_are_kept_when_many_end_at_once() {
    let h = Harness::new();
    h.trust().await;
    let wait = "while [ ! -f gate ]; do sleep 0.05; done";
    let mut runs = Vec::new();
    for i in 0..25 {
        runs.push(user_start(&h, "main", shell_config(&format!("test {i}"), "test", wait, None)).await);
    }
    assert_eq!(h.json("list_runs", json!({"state": "running"})).await["total"], 25);
    std::fs::write(h.root.join("gate"), "").unwrap();
    for run in runs {
        while h.host.processes.pid(run).is_some() {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    }
    let mut left = Value::Null;
    for _ in 0..200 {
        left = h.json("list_runs", json!({"state": "running"})).await["total"].clone();
        if left == 0 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    assert_eq!((left, &h.json("list_runs", json!({})).await["total"]), (json!(0), &json!(20)));
}

/// Starts what `xdebug_start_debugger_session` asks the window to debug, as Debug does for .NET tests
/// and Maven: through Run, after the configuration `before`. Returns the runs of both.
#[cfg(unix)]
async fn debug_through_run(h: &Harness, before: ide_run::RunConfig) -> (ide_core::RunId, ide_run::RunConfig, u32) {
    let (id, request) = h.request_in("main").await;
    let McpUiRequest::DebugConfiguration { config } = request else { panic!("{request:?}") };
    let before = user_start(h, "main", before).await;
    let config: ide_run::RunConfig = serde_json::from_value(config).unwrap();
    user_start(h, "main", config.clone()).await;
    (before, config, id)
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn an_agent_stops_what_its_debugger_started_and_nothing_it_may_not_have() {
    let h = Harness::new();
    h.trust().await;
    h.host.mcp_requests.set_ready("main", true);
    h.set("runWithoutConfirmation", json!(true));
    ide_run::save_user_configs(&h.root, &[shell_config("tests", "Unit tests", "sleep 60", None)]).unwrap();
    let call = h.error("xdebug_start_debugger_session", json!({"configurationName": "Unit tests"}));
    let window = async {
        let started = debug_through_run(&h, shell_config("dev", "dev", "sleep 60", None)).await;
        h.host.mcp_requests.answer("main", started.2, false, Some("no debugger here".into())).unwrap();
        started
    };
    let (_, (dev, config, _)) = tokio::join!(call, window);
    let runs = h.json("list_runs", json!({})).await["runs"].clone();
    assert_eq!((&runs[0]["name"], &runs[0]["startedBy"]), (&json!("Unit tests"), &json!("agent")), "{runs}");
    assert_eq!((&runs[1]["runId"], &runs[1]["startedBy"]), (&json!(dev.0), &json!("unknown")), "{runs}");
    let refused = h.error("stop_run", json!({"runId": dev.0})).await;
    assert!(refused.contains("it is not certain who started run"), "{refused}");
    let stopped = h.json("stop_run", json!({"runId": runs[0]["runId"], "force": true, "timeout": 10000})).await;
    assert_eq!(stopped["state"], "stopped", "{stopped}");
    // The user's rerun of the same tab.
    let rerun = user_start(&h, "main", config).await;
    assert_eq!(read_until(&h, rerun, |_| true).await["startedBy"], "user");
    assert!(h.error("stop_run", json!({"runId": rerun.0})).await.contains("the user started run"));
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn an_agent_stops_what_runs_before_its_launch() {
    let h = Harness::new();
    h.trust().await;
    h.set("runWithoutConfirmation", json!(true));
    let mut app = shell_config("app", "App", "echo app", None);
    app.extras.before_launch = serde_json::from_value(json!([{"kind": "run", "target": "first"}])).unwrap();
    ide_run::save_user_configs(&h.root, &[shell_config("first", "Prepare", "sleep 60", None), app]).unwrap();
    let call = h.error("execute_run_configuration", json!({"configurationName": "App"}));
    let agent = async {
        let mut runs = Value::Null;
        while runs["total"] != 1 {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            runs = h.json("list_runs", json!({})).await;
        }
        let run = &runs["runs"][0];
        assert_eq!((&run["name"], &run["startedBy"]), (&json!("Prepare"), &json!("agent")), "{run}");
        let stop = json!({"runId": run["runId"], "force": true, "timeout": 10000});
        h.call_at(&h.root, "stop_run", stop).await
    };
    let limit = std::time::Duration::from_secs(20);
    let (failed, stopped) = tokio::time::timeout(limit, async { tokio::join!(call, agent) }).await.unwrap();
    assert!(stopped.unwrap().contains("\"stopped\""));
    assert!(failed.contains("'Prepare' failed"), "{failed}");
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_long_output_is_read_in_pages_from_the_oldest_kept() {
    let h = Harness::new();
    h.trust().await;
    // 300 000 numbered lines, 2 MB.
    let lines = shell_config("lines", "lines", "seq 100001 400000", None);
    let run = user_start(&h, "main", lines).await;
    let end = read_until(&h, run, |r| r["state"] == "succeeded").await;
    assert_eq!((&end["outputLength"], &end["nextOffset"]), (&json!(2_100_000), &json!(2_100_000)));
    let output = end["output"].as_str().unwrap();
    assert!(output.starts_with("<<<...content truncated...>>>\n398001\n"), "the last 2000 lines by default");
    assert!(output.ends_with("\n400000\n"));

    let head = json!({"runId": run.0, "offset": 0, "maxLinesCount": 3, "truncateMode": "END"});
    let head = h.json("read_run_output", head).await;
    // The start is gone: what is left begins with a whole line.
    assert_eq!(head["outputStart"], 1_051_428, "{head}");
    assert!(head["output"].as_str().unwrap().starts_with("250205\n"), "{head}");
    let late = h.json("read_run_output", json!({"runId": run.0, "offset": 2_099_986})).await;
    assert_eq!((&late["output"], &late["outputStart"]), (&json!("399999\n400000\n"), &json!(2_099_986)));
    let past = h.json("read_run_output", json!({"runId": run.0, "offset": 9_999_999})).await;
    assert_eq!((&past["output"], &past["nextOffset"]), (&json!(""), &json!(2_100_000)));
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_run_is_seen_only_in_its_trusted_project() {
    let h = Harness::new();
    h.trust().await;
    let second = h.open_second();
    let attached = h.root.join("module");
    std::fs::create_dir_all(&attached).unwrap();
    h.host.set_project_trust(&attached, true, false).await.unwrap();
    ide_host::ops::project::attach_workspace(&h.host, "main", &attached).unwrap();
    let own = user_start(&h, "main", shell_config("own", "own", "echo own; sleep 60", None)).await;
    let module = user_start(&h, "main", shell_config("m", "module", "echo m; sleep 60", Some("module"))).await;
    let ids = |listed: Result<String, String>| -> Vec<u64> {
        let listed: Value = serde_json::from_str(&listed.unwrap()).unwrap();
        listed["runs"].as_array().unwrap().iter().map(|r| r["runId"].as_u64().unwrap()).collect()
    };
    let (own_id, module_id) = (u64::from(own.0), u64::from(module.0));
    assert_eq!(ids(h.call_at(&h.root, "list_runs", json!({})).await), [module_id, own_id]);

    // Another window's project, trusted or not, has its own runs only.
    for trusted in [false, true] {
        h.host.set_project_trust(&second, trusted, false).await.unwrap();
        assert!(ids(h.call_at(&second, "list_runs", json!({})).await).is_empty());
        let other = h.call_at(&second, "read_run_output", json!({"runId": own.0})).await.unwrap_err();
        assert!(!trusted || other.contains("no run"), "{other}");
    }
    // A project attached to the window's sees the runs in its folder.
    assert_eq!(ids(h.call_at(&attached, "list_runs", json!({})).await), [module_id]);
    let read = h.call_at(&attached, "read_run_output", json!({"runId": module.0})).await.unwrap();
    assert!(read.contains("\"runId\""), "{read}");
    assert!(h.call_at(&attached, "read_run_output", json!({"runId": own.0})).await.unwrap_err().contains("no run"));

    // Without trust, nothing of them. A project that is opened again starts with none.
    h.host.set_project_trust(&attached, false, false).await.unwrap();
    for (root, run) in [(&h.root, own), (&attached, module)] {
        assert!(ids(h.call_at(root, "list_runs", json!({})).await).is_empty());
        let refused = h.call_at(root, "read_run_output", json!({"runId": run.0})).await.unwrap_err();
        assert!(refused.contains("Restricted Mode"), "{refused}");
    }
    h.host.set_project_trust(&attached, true, false).await.unwrap();
    // Losing the trust stopped both, and their ends are recorded one after the other.
    for run in [own, module] {
        read_until(&h, run, |r| r["state"] != "running").await;
    }
    assert_eq!(ids(h.call_at(&h.root, "list_runs", json!({})).await), [module_id, own_id]);
    h.host.close_project("main");
    h.host.open_project("main", &h.root).unwrap();
    h.trust().await;
    assert_eq!(h.json("list_runs", json!({})).await["total"], 0);
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires rust-analyzer, like language_smoke::rust"]
async fn rust_references_and_rename_through_mcp() {
    let h = Harness::new();
    h.trust().await;
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/rust-app");
    for name in ["Cargo.toml", "Cargo.lock"] {
        std::fs::copy(fixture.join(name), h.root.join(name)).unwrap();
    }
    for name in ["lib.rs", "main.rs", "parser.rs"] {
        std::fs::copy(fixture.join("src").join(name), h.root.join("src").join(name)).unwrap();
    }
    let project = h.host.project("main").unwrap();
    let doc = project.documents.open(&h.root.join("src/lib.rs")).unwrap();
    let text = project.documents.text_snapshot(doc.id).unwrap().text;
    let (line, row) = text.lines().enumerate().find(|(_, row)| row.contains("fn format_price")).unwrap();
    let column = row[..row.find("format_price").unwrap()].encode_utf16().count() + 1;
    let args = json!({"filePath":"src/lib.rs", "line":line + 1, "column":column});
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(120);
    loop {
        let result = tokio::task::spawn_blocking({
            let host = h.host.clone();
            let root = h.root.clone();
            let args = args.to_string();
            move || Registry::new(host).call(&root, "find_references", &args, CancellationToken::new())
        })
        .await
        .unwrap();
        if let Ok(result) = result {
            let refs: Value = serde_json::from_str(&result).unwrap();
            if refs["items"].as_array().unwrap().iter().any(|i| i["filePath"] == "src/main.rs") {
                break;
            }
        }
        assert!(std::time::Instant::now() < deadline, "language server did not find format_price references");
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    }
    // Its callers, the callees of one of them, and the hierarchy at a call.
    let callers = h.json("get_call_hierarchy", args.clone()).await;
    assert_eq!(callers["root"]["name"], "format_price", "{callers}");
    let main = callers["items"].as_array().unwrap().iter().find(|i| i["name"] == "main").expect("main calls it");
    assert_eq!(main["filePath"], "src/main.rs");
    let call = main["callSites"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["lineText"].as_str().unwrap().contains("format_price("))
        .expect("the call in main");
    assert_eq!(call["filePath"], "src/main.rs");
    let callees = h
        .json("get_call_hierarchy", json!({"filePath":"src/main.rs", "line":main["startLine"], "column":main["startColumn"], "direction":"outgoing"}))
        .await;
    // rust-analyzer leaves out the calls inside macro arguments, such as `format_price` in `println!`.
    let parse = callees["items"].as_array().unwrap().iter().find(|i| i["name"] == "parse").expect("main calls parse");
    assert_eq!(
        (&parse["filePath"], &parse["callSites"][0]["filePath"]),
        (&json!("src/parser.rs"), &json!("src/main.rs"))
    );
    let at_call = h
        .json("get_call_hierarchy", json!({"filePath":"src/main.rs", "line":call["startLine"], "column":call["startColumn"], "direction":"outgoing"}))
        .await;
    assert_eq!(
        (&at_call["root"]["name"], &at_call["root"]["filePath"]),
        (&json!("format_price"), &json!("src/lib.rs"))
    );
    let result = h.json("rename_refactoring", json!({"pathInProject":"src/lib.rs", "symbolName":"format_price", "newName":"format_amount", "line":line + 1, "column":column})).await;
    assert_eq!(result["applied"], true, "{result}");
    assert!(project.documents.text_snapshot(doc.id).unwrap().text.contains("format_amount"));
    assert!(std::fs::read_to_string(h.root.join("src/main.rs")).unwrap().contains("format_amount"));
}

#[tokio::test(flavor = "multi_thread")]
async fn brave_mode_runs_tools_without_asking_only_from_the_global_settings() {
    let h = Harness::new();
    h.trust().await;
    h.host.mcp_requests.set_ready("main", true);
    let p = h.host.project("main").unwrap();
    // A project's own settings can't turn the confirmations off.
    let project_layer =
        p.settings.set(ide_workspace::SettingsScope::Project, "mcpServer.runWithoutConfirmation", json!(true));
    assert!(project_layer.is_err());
    let denied = h.error("build_project", json!({}));
    let answer = async {
        let id = h.request().await;
        h.host.mcp_requests.answer("main", id, false, None).unwrap();
    };
    let (error, ()) = tokio::join!(denied, answer);
    assert!(error.contains("denied by the user"), "{error}");

    h.events.lock().unwrap().clear();
    h.host
        .global_settings
        .set(ide_workspace::SettingsScope::Global, "mcpServer.runWithoutConfirmation", json!(true))
        .unwrap();
    let (host, root) = (h.host.clone(), h.root.clone());
    let result = tokio::time::timeout(
        std::time::Duration::from_secs(60),
        tokio::task::spawn_blocking(move || {
            Registry::new(host).call(&root, "build_project", "{}", CancellationToken::new())
        }),
    )
    .await
    .expect("ran without waiting for an answer")
    .unwrap();
    assert!(!format!("{result:?}").contains("denied"), "{result:?}");
    assert!(!h.events.lock().unwrap().iter().any(|(_, e)| matches!(e, IdeEvent::McpRequest { .. })), "nothing asked");
}

#[tokio::test(flavor = "multi_thread")]
async fn check_files_reports_the_managed_vue_release_missing_from_the_project() {
    let h = Harness::new();
    std::fs::write(h.root.join("package.json"), r#"{"dependencies":{"vue":"^2.7.16"}}"#).unwrap();
    std::fs::write(h.root.join("src/App.vue"), "<template><div /></template>").unwrap();
    h.trust().await;

    let result = h.json("check_files", json!({"filePaths": ["src/App.vue"], "timeout": 5000})).await;
    let vue = result["files"][0]["servers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|server| server["name"] == "vue-language-server")
        .expect("Vue language server");
    assert_eq!(vue["status"], "missing", "{vue}");
    let message = vue["message"].as_str().unwrap();
    assert!(message.contains("3.0.x") && !message.contains("npm i -g"), "{message}");
}

#[tokio::test(flavor = "multi_thread")]
async fn check_files_says_why_a_file_could_not_be_checked() {
    let h = Harness::new();
    let untrusted = h.json("check_files", json!({"filePaths": ["src/a.txt"]})).await;
    assert_eq!(untrusted["files"][0]["status"], "untrusted", "{untrusted}");
    h.trust().await;
    let files = h.json("check_files", json!({"filePaths": ["src/a.txt", "src/gone.txt"], "timeout": 5000})).await;
    assert_eq!(files["files"][0]["filePath"], "src/a.txt");
    assert_eq!(files["files"][0]["status"], "noLanguageServer", "{files}");
    assert_eq!(files["files"][0]["problems"], json!([]));
    assert_eq!(files["files"][1]["status"], "failed", "{files}");
    assert!(files["files"][1]["error"].is_string());
    // No cap of the tool's own: a very long timeout is taken as given, without overflowing.
    let long = h.json("check_files", json!({"filePaths": ["src/a.txt"], "timeout": 9_000_000_000_000_i64})).await;
    assert_eq!(long["files"][0]["status"], "noLanguageServer", "{long}");
    let none = h.error("check_files", json!({"filePaths": []})).await;
    assert!(none.contains("at least one file"), "{none}");
}

/// Answers `run_command`'s window requests the way the Run tool window does: starts the
/// agent tab's configuration (shell from the default) and says whether it started. Returns
/// the configurations it started, for reruns.
#[cfg(unix)]
fn run_tool_window(h: &Harness) -> Arc<std::sync::Mutex<Vec<ide_run::RunConfig>>> {
    let started = Arc::new(std::sync::Mutex::new(Vec::new()));
    let (host, events, out) = (h.host.clone(), h.events.clone(), started.clone());
    tokio::spawn(async move {
        let mut handled = std::collections::HashSet::new();
        loop {
            let request = events.lock().unwrap().iter().find_map(|(_, e)| match e {
                IdeEvent::McpRequest {
                    id,
                    request: ide_core::event::McpUiRequest::AgentRun { name, command, cwd, env, target },
                } if !handled.contains(id) => {
                    Some((*id, name.clone(), command.clone(), cwd.clone(), env.clone(), target.clone()))
                }
                _ => None,
            });
            let Some((id, name, command, cwd, env, target)) = request else {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                continue;
            };
            handled.insert(id);
            let mut config = ide_run::RunConfig {
                id: format!("mcp-agent:{name}"),
                name: name.clone(),
                kind: "shell".into(),
                command,
                args: Vec::new(),
                cwd: Some(cwd),
                env,
                detected: false,
                is_test: false,
                debug_adapter: None,
                allow_parallel: true,
                extras: Default::default(),
            };
            config.extras.params.insert(ide_host::mcp::AGENT_PARAM.into(), name);
            config.extras.params.insert(ide_host::mcp::TARGET_PARAM.into(), serde_json::to_string(&target).unwrap());
            config.extras.target = Some(String::new());
            out.lock().unwrap().push(config.clone());
            let result =
                ide_host::ops::run::run_start(&host, "main", config, ide_host::ops::Channel::new(|_| {}), None).await;
            let error = result.err().map(|e| e.message);
            let _ = host.mcp_requests.answer("main", id, error.is_none(), error);
        }
    });
    started
}

#[cfg(unix)]
fn agent_process(h: &Harness, name: &str) -> ide_core::RunId {
    let id = format!("mcp-agent:{name}");
    h.host.processes.list().into_iter().filter(|r| r.config_id == id && r.running).map(|r| r.id).max().unwrap()
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn run_command_returns_once_a_server_prints_its_ready_line() {
    let h = Harness::new();
    h.trust().await;
    h.host.mcp_requests.set_ready("main", true);
    h.host
        .global_settings
        .set(ide_workspace::SettingsScope::Global, "mcpServer.runWithoutConfirmation", json!(true))
        .unwrap();
    let _started = run_tool_window(&h);
    // A server started with its ready line returns once it prints it, long before the timeout.
    let started_at = std::time::Instant::now();
    let up = h
        .json(
            "run_command",
            json!({"name": "web", "command": "sleep 1; echo Listening on 8080; sleep 30", "pattern": "Listening on", "timeout": 60000}),
        )
        .await;
    assert_eq!((up["waitEnded"].as_str(), up["state"].as_str()), (Some("matched"), Some("running")), "{up}");
    assert!(up["output"].as_str().unwrap().contains("Listening on 8080"), "{up}");
    assert!(started_at.elapsed() < std::time::Duration::from_secs(20), "returned after {:?}", started_at.elapsed());
    h.json("stop_run", json!({"name": "web", "force": true, "timeout": 10000})).await;
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn agent_commands_run_in_named_tabs_and_report_what_the_user_did() {
    let h = Harness::new();
    h.trust().await;
    h.host.mcp_requests.set_ready("main", true);
    h.host
        .global_settings
        .set(ide_workspace::SettingsScope::Global, "mcpServer.runWithoutConfirmation", json!(true))
        .unwrap();
    let started = run_tool_window(&h);

    // A command that finishes within the wait, in a tab named with the prefix.
    let done = h.json("run_command", json!({"name": "check", "command": "echo hel''lo; exit 3"})).await;
    assert_eq!(done["name"], "_agent_check", "{done}");
    assert_eq!(done["state"], "failed", "{done}");
    assert_eq!(done["exitCode"], 3);
    assert_eq!(done["startedBy"], "agent");
    assert!(done["output"].as_str().unwrap().contains("hello"), "{done}");
    assert!(done.get("interventions").is_none());

    // The finished name runs the next command; a running one is refused, never stopped.
    let running =
        h.json("run_command", json!({"name": "_agent_check", "command": "echo ready; sleep 30", "timeout": 0})).await;
    assert_eq!(running["state"], "running", "{running}");
    let matched = h.json("wait_for_run", json!({"name": "check", "pattern": "(?m)^ready", "timeout": 10000})).await;
    assert_eq!(matched["waitEnded"], "matched", "{matched}");
    let refused = h.error("run_command", json!({"name": "check", "command": "true"})).await;
    assert!(refused.contains("still running `echo ready; sleep 30`"), "{refused}");
    assert!(refused.contains("Last output:\nready"), "the refusal quotes the last output: {refused}");

    // What the user types (a line from the Run console's input) ends a wait at once, with advice for the agent.
    let process = agent_process(&h, "_agent_check");
    ide_host::ops::run::run_stdin(&h.host, process, "yes\n".into()).unwrap();
    let typed = h.json("wait_for_run", json!({"name": "check", "timeout": 10000})).await;
    assert_eq!(typed["waitEnded"], "userIntervened", "{typed}");
    assert_eq!(typed["interventions"][0]["message"], "User input: yes");
    assert!(typed["advice"].as_str().unwrap().contains("Do not stop the process"));
    let input = h.json("send_run_input", json!({"name": "check", "text": "abc", "keys": ["Enter"]})).await;
    assert!(input.get("interventions").is_none(), "the agent's own input is no intervention: {input}");

    let stopped = h.json("stop_run", json!({"name": "check", "force": true, "timeout": 10000})).await;
    assert_eq!(stopped["state"], "stoppedByAgent", "{stopped}");
    assert!(stopped.get("interventions").is_none());

    // The user's Stop, rerun and closing the tab are reported with their time. A stop waits for the command
    // itself: a Ctrl+C while the login shell still reads its profile can be taken by a profile command that
    // handles it, and the shell then runs the command anyway.
    let ready = json!({"name": "server", "command": "echo ready; sleep 30", "pattern": "(?m)^ready", "timeout": 10000});
    let ready = h.json("run_command", ready).await;
    assert_eq!((&ready["waitEnded"], &ready["state"]), (&json!("matched"), &json!("running")), "{ready}");
    ide_host::ops::run::run_stop(&h.host, "main", agent_process(&h, "_agent_server")).unwrap();
    let stop = h.json("wait_for_run", json!({"name": "server", "timeout": 10000})).await;
    assert!(stop["interventions"][0]["message"].as_str().unwrap().starts_with("The user stopped this command at"));
    let ended = h.json("wait_for_run", json!({"name": "server", "timeout": 10000})).await;
    assert_eq!(ended["state"], "stoppedByUser", "{ended}");

    let config = started.lock().unwrap().last().cloned().unwrap();
    ide_host::ops::run::run_start(&h.host, "main", config, ide_host::ops::Channel::new(|_| {}), None).await.unwrap();
    let status = h.json("get_run_status", json!({"name": "server"})).await;
    assert_eq!(status["startedBy"], "user", "{status}");
    assert!(status["interventions"][0]["message"].as_str().unwrap().starts_with("The user reran this command at"));
    h.json("stop_run", json!({"name": "server", "force": true, "timeout": 10000})).await;
    h.host.mcp_agent_runs.closed(&h.root, "_agent_server");
    let closed = h.json("get_run_status", json!({"name": "server"})).await;
    assert!(closed["tabClosedAt"].is_string(), "{closed}");
    assert!(closed["interventions"][0]["message"].as_str().unwrap().starts_with("The user closed this tab at"));

    let log = h.json("read_run_output", json!({"name": "check", "maxLinesCount": 20})).await;
    assert!(log["output"].as_str().unwrap().contains("ready"), "{log}");
    let from_start = h.json("read_run_output", json!({"name": "check", "offset": 0})).await;
    assert!(from_start["output"].as_str().unwrap().contains("hello"), "one log across the tab's commands");
    let runs = h.json("list_runs", json!({})).await;
    assert_eq!(runs["runs"].as_array().unwrap().len(), 2, "{runs}");
    // Newest first, brief, filtered by state and paged.
    let newest = h.json("list_runs", json!({"limit": 1})).await;
    assert_eq!(
        (&newest["runs"][0]["name"], &newest["total"], &newest["nextOffset"]),
        (&json!("_agent_server"), &json!(2), &json!(1))
    );
    assert!(newest["runs"][0].get("outputLength").is_none(), "{newest}");
    assert_eq!(h.json("list_runs", json!({"state": "idle"})).await["total"], 2);
    assert_eq!(h.json("list_runs", json!({"state": "running"})).await["total"], 0);
    assert_eq!(h.json("list_runs", json!({"state": "stoppedByAgent"})).await["total"], 2);
    assert_eq!(h.json("list_runs", json!({"state": "error"})).await["total"], 0);
    let unknown = h.error("list_runs", json!({"state": "done"})).await;
    assert!(unknown.contains("unknown state `done`"), "{unknown}");
    let missing = h.error("get_run_status", json!({"name": "nothing"})).await;
    assert!(missing.contains("no agent tab named `_agent_nothing`"), "{missing}");

    // Pipes: plain lines, cleaned of escapes and cut to maxLinesCount (the end stays by default).
    let printf = "printf '\\033[31mone\\033[0m\\ntwo\\nthree\\n'";
    let lines =
        h.json("run_command", json!({"name": "lines", "command": printf, "maxLinesCount": 2, "timeout": 10000})).await;
    assert_eq!(lines["output"], "<<<...content truncated...>>>\ntwo\nthree\n", "{lines}");
    assert_eq!(lines["truncatedLines"], 1);
    let head = h.json("read_run_output", json!({"name": "lines", "maxLinesCount": 1, "truncateMode": "END"})).await;
    assert_eq!(head["output"], "one\n<<<...content truncated...>>>\n", "{head}");

    // Ctrl+C stops the command as stop_run does; terminal keys have no meaning on pipes.
    let ready =
        json!({"name": "interrupt", "command": "echo ready; sleep 30", "pattern": "(?m)^ready", "timeout": 10000});
    let ready = h.json("run_command", ready).await;
    assert_eq!((&ready["waitEnded"], &ready["state"]), (&json!("matched"), &json!("running")), "{ready}");
    let key = h.error("send_run_input", json!({"name": "interrupt", "keys": ["Up"]})).await;
    assert!(key.contains("runs on pipes"), "{key}");
    h.json("send_run_input", json!({"name": "interrupt", "keys": ["Ctrl+C"]})).await;
    let interrupted = h.json("wait_for_run", json!({"name": "interrupt", "timeout": 10000})).await;
    assert_eq!(interrupted["state"], "stoppedByAgent", "{interrupted}");
}

#[tokio::test(flavor = "multi_thread")]
async fn http_list_and_run_require_confirmation() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let h = Harness::new();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut buf = [0u8; 1024];
        let _ = socket.read(&mut buf).await;
        let body = b"{\"ok\":true}";
        let response = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
            body.len(),
            std::str::from_utf8(body).unwrap()
        );
        let _ = socket.write_all(response.as_bytes()).await;
    });

    std::fs::write(
        h.root.join("api.http"),
        format!(
            "### Health\nGET http://{addr}/health\nAccept: application/json\n\n### Echo\n# @name echo\nGET http://{addr}/echo\n"
        ),
    )
    .unwrap();
    std::fs::write(h.root.join("http-client.env.json"), r#"{"dev":{"unused":"x"}}"#).unwrap();

    let listed = h.json("http_list_requests", json!({"path": "api.http"})).await;
    assert_eq!(listed["requests"].as_array().unwrap().len(), 2, "{listed}");
    assert_eq!(listed["requests"][0]["index"], 0);
    assert_eq!(listed["requests"][0]["name"], "Health");
    assert_eq!(listed["requests"][0]["method"], "GET");
    assert_eq!(listed["requests"][1]["name"], "echo");
    assert!(listed["requests"][0]["url"].as_str().unwrap().contains("/health"));

    // Write tool is hidden until the project is trusted.
    assert!(Registry::new(h.host.clone()).tools(&h.root).unwrap().iter().all(|t| t.name != "http_run_request"));
    h.trust().await;
    assert!(
        Registry::new(h.host.clone())
            .tools(&h.root)
            .unwrap()
            .iter()
            .any(|t| t.name == "http_run_request" && !t.read_only)
    );

    h.host.mcp_requests.set_ready("main", true);
    let denied = h.error("http_run_request", json!({"path": "api.http", "index": 0, "env": "dev"}));
    let deny = async {
        let id = h.request().await;
        h.host.mcp_requests.answer("main", id, false, None).unwrap();
    };
    let (error, ()) = tokio::join!(denied, deny);
    assert!(error.contains("denied by the user"), "{error}");

    h.events.lock().unwrap().clear();
    let run = h.json("http_run_request", json!({"path": "api.http", "index": 0, "env": "dev"}));
    let allow = async {
        let id = h.request().await;
        h.host.mcp_requests.answer("main", id, true, None).unwrap();
    };
    let (result, ()) = tokio::join!(run, allow);
    assert_eq!(result["status"], 200, "{result}");
    assert_eq!(result["method"], "GET");
    assert!(result["body"].as_str().unwrap().contains("ok"), "{result}");
    assert_eq!(result["bodyTruncated"], false);
    // Secrets must not appear as request headers/body in the tool payload.
    assert!(result.get("headers").is_none(), "{result}");
    assert!(result.get("request").is_none(), "{result}");
}

async fn answer_http_script(h: &Harness, allow: bool) {
    let id = h.request().await;
    let shown = h.shown("main");
    assert!(
        matches!(&shown[0].1, McpUiRequest::Confirm { subject, detail: Some(detail), .. }
        if subject == "Pre-request script" && detail.contains("api.http")),
        "{shown:?}"
    );
    h.events.lock().unwrap().clear();
    h.host.mcp_requests.answer("main", id, allow, None).unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn http_run_request_needs_approval_before_a_script_even_in_brave_mode() {
    let h = Harness::new();
    h.trust().await;
    h.set("runWithoutConfirmation", json!(true));
    h.host.mcp_requests.set_ready("main", true);
    std::fs::write(h.root.join("api.http"), "< {% throw new Error('ran'); %}\nGET http://127.0.0.1:1/\n").unwrap();
    let run = h.error("http_run_request", json!({"path": "api.http", "index": 0}));
    tokio::pin!(run);
    let error = tokio::select! {
        result = &mut run => result,
        () = answer_http_script(&h, false) => run.await,
    };
    assert!(error.contains("denied by the user"), "{error}");
}

#[tokio::test(flavor = "multi_thread")]
async fn http_run_request_returns_pre_script_logs() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let h = Harness::new();
    h.trust().await;
    h.host.mcp_requests.set_ready("main", true);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut buf = [0u8; 1024];
        let _ = socket.read(&mut buf).await;
        let _ = socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok").await;
    });
    std::fs::write(h.root.join("api.http"), format!("< {{%\nclient.log(\"signed\");\n%}}\nGET http://{addr}/ok\n"))
        .unwrap();
    let run = h.json("http_run_request", json!({"path": "api.http", "index": 0}));
    let allow = async {
        answer_http_script(&h, true).await;
        let id = h.request().await;
        h.host.mcp_requests.answer("main", id, true, None).unwrap();
    };
    let (result, ()) = tokio::join!(run, allow);
    assert_eq!(result["preScript"]["logs"], json!(["signed"]), "{result}");
    assert!(result.get("script").is_none(), "{result}");
}

#[tokio::test(flavor = "multi_thread")]
async fn http_run_request_hides_script_errors_before_send_confirmation() {
    let h = Harness::new();
    h.trust().await;
    h.host.mcp_requests.set_ready("main", true);
    std::fs::write(h.root.join("http-client.private.env.json"), r#"{"dev":{"token":"private-value"}}"#).unwrap();
    std::fs::write(
        h.root.join("api.http"),
        r#"< {%
client.log("secret");
throw new Error(request.environment.get("token"));
%}
GET http://127.0.0.1:1/nope
"#,
    )
    .unwrap();
    h.events.lock().unwrap().clear();
    let run = h.error("http_run_request", json!({"path": "api.http", "index": 0, "env": "dev"}));
    let (error, ()) = tokio::join!(run, answer_http_script(&h, true));
    assert_eq!(error, "Could not prepare the request with a pre-request script; run it in the IDE to see why");
    assert!(h.shown("main").is_empty(), "{:?}", h.shown("main"));
}

#[tokio::test(flavor = "multi_thread")]
async fn mcp_list_includes_kind_run() {
    let h = Harness::new();
    // A `run` after the request line is body text. A new `###` starts the directive.
    std::fs::write(h.root.join("api.http"), "### Health\nGET https://example.test/health\n\n###\nrun #login\n")
        .unwrap();
    let listed = h.json("http_list_requests", json!({"path": "api.http"})).await;
    let requests = listed["requests"].as_array().unwrap();
    assert_eq!(requests.len(), 2, "{listed}");
    assert_eq!(requests[0]["kind"], "request");
    assert_eq!(requests[1]["kind"], "run");
    assert_eq!(requests[1]["method"], "RUN");
    assert_eq!(requests[1]["url"], "#login");
}

#[tokio::test(flavor = "multi_thread")]
async fn mcp_run_rejected_without_approval_opens_no_connections() {
    let h = Harness::new();
    h.trust().await;
    h.host.mcp_requests.set_ready("main", true);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    std::fs::write(h.root.join("api.http"), format!("run ./auth.http\nGET http://{addr}/should-not-run\n")).unwrap();
    h.events.lock().unwrap().clear();
    let error = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        h.error("http_run_request", json!({"path": "api.http", "index": 0})),
    )
    .await
    .expect("run waited for confirmation");
    assert!(
        error.contains("run is not supported in the HTTP client tool; run the requests it points to one by one"),
        "{error}"
    );
    assert!(h.shown("main").is_empty(), "{:?}", h.shown("main"));
    let accepted = tokio::time::timeout(std::time::Duration::from_millis(200), listener.accept()).await;
    assert!(accepted.is_err(), "run entry opened a connection");
}

#[tokio::test(flavor = "multi_thread")]
async fn http_run_request_hides_script_values_in_preparation_errors() {
    let h = Harness::new();
    h.trust().await;
    std::fs::write(h.root.join("api.http"), "< {% request.variables.set('path', '/secret'); %}\nGET {{path}}\n")
        .unwrap();
    h.host.mcp_requests.set_ready("main", true);
    let run = h.error("http_run_request", json!({"path": "api.http", "index": 0}));
    let (error, ()) = tokio::join!(run, answer_http_script(&h, true));
    assert_eq!(error, "Could not prepare the request with a pre-request script; run it in the IDE to see why");
}

#[tokio::test(flavor = "multi_thread")]
async fn http_run_request_masks_only_the_selected_scripted_entry() {
    let h = Harness::new();
    h.trust().await;
    std::fs::write(
        h.root.join("api.http"),
        r#"import ./auth.http
###
run ./auth.http
###
GET /plain
###
< {% request.variables.set("path", "/secret"); %}
GET {{path}}
###
< {% client.log("secret"); %}
POST https://example.test/

< ./missing.txt
"#,
    )
    .unwrap();
    let masked = "Could not prepare the request with a pre-request script; run it in the IDE to see why";
    h.host.mcp_requests.set_ready("main", true);
    for index in [2, 3] {
        let run = h.error("http_run_request", json!({"path": "api.http", "index": index}));
        let (error, ()) = tokio::join!(run, answer_http_script(&h, true));
        assert_eq!(error, masked);
    }
    let plain = h.error("http_run_request", json!({"path": "api.http", "index": 1})).await;
    assert_ne!(plain, masked);
    assert!(h.shown("main").is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn http_run_request_rejected_does_not_apply_pre_globals() {
    let h = Harness::new();
    h.trust().await;
    h.host.mcp_requests.set_ready("main", true);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    std::fs::write(
        h.root.join("api.http"),
        format!("< {{%\nclient.global.set(\"nonce\", \"new\");\nclient.log(\"ran\");\n%}}\nGET http://{addr}/x\n"),
    )
    .unwrap();
    let denied = h.error("http_run_request", json!({"path": "api.http", "index": 0}));
    h.set("runWithoutConfirmation", json!(true));
    let deny = async {
        answer_http_script(&h, true).await;
        let id = h.request().await;
        h.host.mcp_requests.answer("main", id, false, None).unwrap();
    };
    let (error, ()) = tokio::join!(denied, deny);
    assert!(error.contains("denied by the user"), "{error}");
    let globals = h.host.project("main").unwrap().http_globals.lock().clone();
    assert!(!globals.contains_key("nonce"), "{globals:?}");
    let accepted = tokio::time::timeout(std::time::Duration::from_millis(200), listener.accept()).await;
    assert!(accepted.is_err(), "rejected request connected");
}

#[tokio::test(flavor = "multi_thread")]
async fn http_run_request_asks_before_getting_an_access_token() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let h = Harness::new();
    h.trust().await;
    h.host.mcp_requests.set_ready("main", true);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let environment = json!({ "dev": { "Security": { "Auth": { "api": {
        "Type": "OAuth2",
        "Grant Type": "Client Credentials",
        "Token URL": format!("http://{addr}/token?key=1"),
        "Client ID": "id",
        "Client Secret": "secret",
    } } } } });
    std::fs::write(h.root.join("http-client.env.json"), environment.to_string()).unwrap();
    let request = format!("GET http://{addr}/x\nAuthorization: Bearer {{{{$auth.token('api')}}}}\n");
    std::fs::write(h.root.join("api.http"), request).unwrap();
    let args = || json!({"path": "api.http", "index": 0, "env": "dev"});
    let answer = async |expected: &str, allow: bool| {
        let id = h.request().await;
        let shown = h.shown("main");
        assert!(
            matches!(&shown[0].1, McpUiRequest::Confirm { detail: Some(detail), .. } if detail.starts_with(expected)),
            "{shown:?}"
        );
        h.events.lock().unwrap().clear();
        h.host.mcp_requests.answer("main", id, allow, None).unwrap();
    };
    let token = format!("api from http://{addr}/token\n");

    h.events.lock().unwrap().clear();
    let (error, ()) = tokio::join!(h.error("http_run_request", args()), answer(&token, false));
    assert!(error.contains("denied by the user"), "{error}");
    let connected = tokio::time::timeout(std::time::Duration::from_millis(200), listener.accept()).await;
    assert!(connected.is_err(), "a token was asked for without approval");

    let serve = async {
        let mut seen = Vec::new();
        for body in ["{\"access_token\":\"t1\"}", "ok"] {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let count = socket.read(&mut buf).await.unwrap();
            seen.push(String::from_utf8_lossy(&buf[..count]).to_ascii_lowercase());
            let head = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
            socket.write_all(format!("{head}{body}").as_bytes()).await.unwrap();
        }
        seen
    };
    let approve = async {
        answer(&token, true).await;
        answer(&format!("GET http://{addr}/x\n"), true).await;
    };
    let (result, seen, ()) = tokio::join!(h.json("http_run_request", args()), serve, approve);
    assert_eq!(result["body"], "ok", "{result}");
    assert!(!result.to_string().contains("t1"), "{result}");
    assert!(seen[1].contains("authorization: bearer t1"), "{seen:?}");

    // A sign-in is the user's: no question that could only end in an error, and no browser.
    let environment = json!({ "dev": { "Security": { "Auth": { "api": {
        "Grant Type": "Authorization Code",
        "Auth URL": format!("http://{addr}/authorize"),
        "Token URL": format!("http://{addr}/token"),
        "Client ID": "id",
    } } } } });
    std::fs::write(h.root.join("http-client.env.json"), environment.to_string()).unwrap();
    h.events.lock().unwrap().clear();
    let error = h.error("http_run_request", args()).await;
    assert!(error.contains("ask them to run the request in the IDE first"), "{error}");
    assert!(h.shown("main").is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn call_hierarchy_is_listed_for_untrusted_projects() {
    let h = Harness::new();
    let tools = Registry::new(h.host.clone()).tools(&h.root).unwrap();
    assert!(tools.iter().any(|t| t.name == "get_call_hierarchy"));
}

#[tokio::test(flavor = "multi_thread")]
async fn call_hierarchy_without_a_language_server_says_it_is_unsupported() {
    let h = Harness::new();
    let error = h.error("get_call_hierarchy", json!({"filePath":"src/a.txt","line":1,"column":1})).await;
    assert!(error.contains("call hierarchy"), "{error}");
}

#[tokio::test(flavor = "multi_thread")]
async fn call_hierarchy_rejects_an_unknown_direction() {
    let h = Harness::new();
    let args = json!({"filePath":"src/a.txt","line":1,"column":1,"direction":"up"});
    assert_eq!(h.error("get_call_hierarchy", args).await, "direction must be incoming or outgoing");
}

/// `src/lib.rs`: `price` calls `double`; `src/main.rs`: `main` calls `price` and `show`;
/// `other/c.rs`: `helper` calls `price`; a library class calls it too.
const LIB_RS: &str = "pub fn price(cents: u64) -> u64 {\n    double(cents)\n}\nfn double(v: u64) -> u64 { v * 2 }\n";
const MAIN_RS: &str = "fn main() {\n    let a = price(1);\n    show(a);\n}\nfn show(v: u64) {}\n";
const C_RS: &str = "fn helper() {\n    price(2);\n}\n";
const PORT_GO: &str = "package a\n\nvar port = 1\n\nfunc f() { port = port }\n";
const LIBRARY_URI: &str = "jar:file:///lib.jar!/Caller.class";

/// A language server for Rust navigation and hierarchy requests.
struct CallServer {
    type_hierarchy: bool,
    root: PathBuf,
    started: tokio::sync::Notify,
    cancelled: tokio::sync::Notify,
    release: std::sync::mpsc::SyncSender<()>,
    wait: std::sync::Mutex<std::sync::mpsc::Receiver<()>>,
    peers: std::sync::Mutex<Vec<ide_jsonrpc::Peer>>,
    /// Loads again when it is asked for the symbols of a file.
    symbols_reload: std::sync::atomic::AtomicBool,
}

impl CallServer {
    /// Says whether it is loading the project, as rust-analyzer does.
    fn report_loading(&self, loading: bool) {
        for peer in &*self.peers.lock().unwrap() {
            peer.notify("experimental/serverStatus", json!({"health":"ok","quiescent":!loading})).unwrap();
        }
    }
    fn wait_for_cancel(&self) -> Value {
        self.started.notify_one();
        if self.wait.lock().unwrap().recv_timeout(std::time::Duration::from_secs(10)).is_ok() {
            self.cancelled.notify_one();
        }
        Value::Null
    }
    fn uri(&self, path: &str) -> String {
        ide_lsp::path_to_uri_string(&self.root.join(path))
    }
    fn item(&self, name: &str) -> Value {
        let r = |l, c, l2, c2| json!({"start":{"line":l,"character":c},"end":{"line":l2,"character":c2}});
        let (uri, range, selection) = match name {
            "price" => (self.uri("src/lib.rs"), r(0, 0, 2, 1), r(0, 7, 0, 12)),
            "double" => (self.uri("src/lib.rs"), r(3, 0, 3, 34), r(3, 3, 3, 9)),
            "main" => (self.uri("src/main.rs"), r(0, 0, 3, 1), r(0, 3, 0, 7)),
            "show" => (self.uri("src/main.rs"), r(4, 0, 4, 18), r(4, 3, 4, 7)),
            "helper" => (self.uri("other/c.rs"), r(0, 0, 2, 1), r(0, 3, 0, 9)),
            _ => (LIBRARY_URI.to_owned(), r(0, 0, 9, 1), r(2, 4, 2, 10)),
        };
        json!({"name":name,"kind":12,"uri":uri,"range":range,"selectionRange":selection})
    }
    fn type_item(&self, name: &str) -> Value {
        let (file, kind, line, col) = match name {
            "Price" => ("src/api.rs", 11, 0, 13),
            _ => ("src/rates.rs", 23, 1, 7),
        };
        let pos = |character: usize| json!({"line":line,"character":character});
        json!({"name":name,"kind":kind,"uri":self.uri(file),"data":{"key":name},"tags":[1],
            "range":{"start":pos(0),"end":pos(col + name.len() + 1)},
            "selectionRange":{"start":pos(col),"end":pos(col + name.len())}})
    }
    fn call(&self, name: &str, key: &str, sites: &[(u32, u32, u32)]) -> Value {
        let sites: Vec<Value> = sites
            .iter()
            .map(|(l, c, c2)| json!({"start":{"line":l,"character":c},"end":{"line":l,"character":c2}}))
            .collect();
        json!({key: self.item(name), "fromRanges": sites})
    }
    /// The usages of `port` in `src/port.go`, of `price` elsewhere.
    fn references(&self, p: &Value) -> Value {
        let at = |uri: String, line: u32, from: u32, to: u32| json!({"uri":uri,"range":{"start":{"line":line,"character":from},"end":{"line":line,"character":to}}});
        let go = self.uri("src/port.go");
        if p["textDocument"]["uri"] == go {
            return json!([at(go.clone(), 4, 18, 22), at(go.clone(), 4, 11, 15), at(LIBRARY_URI.into(), 2, 8, 12)]);
        }
        json!([
            at(self.uri("src/main.rs"), 1, 12, 17),
            at(LIBRARY_URI.into(), 2, 8, 13),
            at(self.uri("src/lib.rs"), 0, 7, 12),
            at(self.uri("other/c.rs"), 1, 4, 9),
        ])
    }
    /// The item named at `p`: on a declaration's name or on a call.
    fn prepare(&self, p: &Value) -> Value {
        let uri = p["textDocument"]["uri"].as_str().unwrap();
        let (line, col) = (p["position"]["line"].as_u64().unwrap(), p["position"]["character"].as_u64().unwrap());
        let on =
            |path: &str, l: u64, from: u64, to: u64| uri == self.uri(path) && line == l && (from..=to).contains(&col);
        let name = if on("src/lib.rs", 0, 7, 12) || on("src/main.rs", 1, 12, 17) {
            "price"
        } else if on("src/main.rs", 0, 3, 7) {
            "main"
        } else {
            return Value::Null;
        };
        json!([self.item(name)])
    }
}

impl ide_jsonrpc::Handler for CallServer {
    fn on_notification(&self, method: &str, _: Value) {
        if method == "$/cancelRequest" {
            let _ = self.release.try_send(());
        }
    }
    fn on_request(&self, method: &str, p: Value) -> Result<Value, (i64, String)> {
        let item = p["item"]["name"].as_str().unwrap_or_default();
        Ok(match method {
            "initialize" => json!({"capabilities": {
                "textDocumentSync": {"openClose": true, "change": 1},
                "callHierarchyProvider": true,
                "typeHierarchyProvider": self.type_hierarchy,
                "implementationProvider": true,
                "referencesProvider": true,
                "documentHighlightProvider": true,
                "renameProvider": true,
                "hoverProvider": true,
                "documentSymbolProvider": true,
            }}),
            "textDocument/implementation" if p["position"] == json!({"line":0,"character":13}) => {
                let item = self.item("helper");
                json!([{"uri":item["uri"],"range":item["selectionRange"]}])
            }
            "textDocument/implementation" if p["position"] == json!({"line":1,"character":7}) => {
                let links = ["show", "helper", "main", "Caller", "show"].map(|name| {
                    let item = self.item(name);
                    json!({"targetUri":item["uri"],"targetRange":item["range"],"targetSelectionRange":item["selectionRange"]})
                });
                Value::Array(links.into())
            }
            "textDocument/implementation" if p["position"] == json!({"line":0,"character":7}) => {
                let uri = self.uri("src/large.rs");
                let locations = (0..=1000).rev().map(|i| {
                    let line = i + 18999;
                    let end = if i == 1000 { 20000 } else { 9 };
                    json!({"uri":uri,"range":{"start":{"line":line,"character":0},"end":{"line":line,"character":end}}})
                });
                Value::Array(locations.collect())
            }
            "textDocument/implementation" if p["position"] == json!({"line":0,"character":1}) => {
                let mut locations = Vec::new();
                let mut add = |path, line| {
                    let pos = json!({"line":line,"character":0});
                    locations.push(json!({"uri":self.uri(path),"range":{"start":pos,"end":pos}}));
                };
                add("src/main.rs", 0);
                add("src/main.rs", 99);
                add("src/missing.rs", 0);
                add("../external.rs", 0);
                #[cfg(unix)]
                add("src/link.rs", 0);
                Value::Array(locations)
            }
            "textDocument/implementation" if p["position"] == json!({"line":0,"character":2}) => self.wait_for_cancel(),
            "textDocument/references" => self.references(&p),
            "textDocument/documentHighlight" if p["textDocument"]["uri"] == self.uri("src/port.go") => {
                let at = |from: u32, kind: u32| json!({"kind":kind,"range":{"start":{"line":4,"character":from},"end":{"line":4,"character":from + 4}}});
                json!([at(11, 3), at(18, 2)])
            }
            "textDocument/prepareTypeHierarchy" => {
                if p["textDocument"]["uri"] == self.uri("src/lib.rs") {
                    if p["position"]["line"] != 0 {
                        return Ok(json!([]));
                    }
                    return Ok(match p["position"]["character"].as_u64() {
                        Some(0) => json!([self.type_item("First"), self.type_item("Second")]),
                        Some(1) => json!([self.type_item("Many")]),
                        Some(2) => self.wait_for_cancel(),
                        Some(3) => json!([self.type_item("Pending")]),
                        Some(4) => json!([self.type_item("Broken")]),
                        _ => json!([]),
                    });
                }
                for name in ["Price", "Rate"] {
                    let ty = self.type_item(name);
                    if p["textDocument"]["uri"] == ty["uri"] && p["position"] == ty["selectionRange"]["start"] {
                        return Ok(json!([ty]));
                    }
                }
                Value::Null
            }
            "typeHierarchy/subtypes" | "typeHierarchy/supertypes" => {
                if p["item"]["data"]["key"] != item || p["item"]["tags"] != json!([1]) {
                    return Err((-32602, "missing type data".into()));
                }
                match (method, item) {
                    (_, "Pending") => self.wait_for_cancel(),
                    (_, "Broken") => return Err((-32603, "type lookup failed".into())),
                    ("typeHierarchy/subtypes", "First") => {
                        let mut first = self.type_item("Rate");
                        first["detail"] = json!("first");
                        let mut library = self.type_item("Library");
                        library["uri"] = json!(LIBRARY_URI);
                        json!([library, first])
                    }
                    ("typeHierarchy/subtypes", "Second") => {
                        let mut other = self.type_item("Rate");
                        other["detail"] = json!("second");
                        let mut longer = other.clone();
                        longer["selectionRange"]["end"]["character"] = json!(12);
                        let mut external = self.type_item("External");
                        let path = self.root.parent().unwrap().join("external.rs");
                        external["uri"] = json!(ide_lsp::path_to_uri_string(&path));
                        json!([other, longer, self.type_item("Cost"), external])
                    }
                    ("typeHierarchy/subtypes", "Many") => {
                        let mut rate = self.type_item("Rate");
                        Value::Array(
                            (0..=1000)
                                .rev()
                                .map(|line| {
                                    for key in ["range", "selectionRange"] {
                                        rate[key]["start"]["line"] = json!(line);
                                        rate[key]["end"]["line"] = json!(line);
                                    }
                                    rate.clone()
                                })
                                .collect(),
                        )
                    }
                    ("typeHierarchy/subtypes", "Price") => json!([self.type_item("Rate")]),
                    ("typeHierarchy/supertypes", "Rate") => json!([self.type_item("Price")]),
                    ("typeHierarchy/subtypes", _) => Value::Null,
                    _ => json!([]),
                }
            }
            "textDocument/prepareCallHierarchy" => self.prepare(&p),
            "callHierarchy/incomingCalls" if item == "price" => json!([
                self.call("main", "from", &[(1, 12, 17)]),
                self.call("helper", "from", &[(1, 4, 9)]),
                self.call("Caller", "from", &[(2, 8, 13)]),
            ]),
            "callHierarchy/outgoingCalls" if item == "price" => json!([self.call("double", "to", &[(1, 4, 10)])]),
            "callHierarchy/outgoingCalls" if item == "main" => {
                json!([self.call("show", "to", &[(2, 4, 8)]), self.call("price", "to", &[(1, 12, 17)])])
            }
            "textDocument/documentSymbol" if p["textDocument"]["uri"] == self.uri("src/main.rs") => {
                if self.symbols_reload.load(std::sync::atomic::Ordering::Relaxed) {
                    self.report_loading(true);
                }
                let symbol = |name| {
                    let item = self.item(name);
                    json!({"name":name,"kind":12,"range":item["range"],"selectionRange":item["selectionRange"]})
                };
                json!([symbol("main"), symbol("show")])
            }
            "callHierarchy/incomingCalls" | "callHierarchy/outgoingCalls" | "textDocument/documentSymbol" => json!([]),
            _ => Value::Null,
        })
    }
}

/// The harness with the files above and [`CallServer`] serving them.
async fn call_hierarchy_harness() -> (Harness, tokio::task::JoinHandle<()>) {
    let (h, accept, _) = navigation_harness(true).await;
    (h, accept)
}

async fn navigation_harness(type_hierarchy: bool) -> (Harness, tokio::task::JoinHandle<()>, Arc<CallServer>) {
    let h = Harness::new();
    h.trust().await;
    for (path, text) in [("src/lib.rs", LIB_RS), ("src/main.rs", MAIN_RS), ("other/c.rs", C_RS)] {
        std::fs::create_dir_all(h.root.join(path).parent().unwrap()).unwrap();
        std::fs::write(h.root.join(path), text).unwrap();
    }
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let (release, wait) = std::sync::mpsc::sync_channel(1);
    let calls = Arc::new(CallServer {
        type_hierarchy,
        root: h.root.clone(),
        started: Default::default(),
        cancelled: Default::default(),
        release,
        wait: std::sync::Mutex::new(wait),
        peers: Default::default(),
        symbols_reload: Default::default(),
    });
    let server = calls.clone();
    let accept = tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let (r, w) = stream.into_split();
            let peer = ide_jsonrpc::Peer::connect(r, w, server.clone());
            server.peers.lock().unwrap().push(peer);
        }
    });
    let cfg: ide_language::LanguageServerConfig =
        toml::from_str(&format!("name='calls'\ncommand='no-process-required'\nconnect='127.0.0.1:{port}'")).unwrap();
    h.host.project("main").unwrap().lsp.set_servers_hook(Box::new(move |language, _| {
        if matches!(language.as_str(), "rust" | "go") { vec![cfg.clone()] } else { Vec::new() }
    }));
    (h, accept, calls)
}

#[tokio::test(flavor = "multi_thread")]
async fn references_are_items_with_relative_paths_and_their_lines() {
    let (h, _server) = call_hierarchy_harness().await;
    let mut args = json!({"filePath":"src/lib.rs","line":1,"column":8});
    let library = json!({"filePath":LIBRARY_URI,"startLine":3,"startColumn":9,"endLine":3,"endColumn":14});
    let helper = json!({"filePath":"other/c.rs","startLine":2,"startColumn":5,"endLine":2,"endColumn":10,
        "lineText":"    price(2);"});
    let declaration = json!({"filePath":"src/lib.rs","startLine":1,"startColumn":8,"endLine":1,"endColumn":13,
        "lineText":"pub fn price(cents: u64) -> u64 {"});
    let main = json!({"filePath":"src/main.rs","startLine":2,"startColumn":13,"endLine":2,"endColumn":18,
        "lineText":"    let a = price(1);"});
    assert_eq!(
        h.json("find_references", args.clone()).await,
        json!({"total":4,"items":[library, helper, declaration, main]})
    );
    args["paths"] = json!(["!other/"]);
    assert_eq!(h.json("find_references", args.clone()).await, json!({"total":3,"items":[library, declaration, main]}));
    args["paths"] = json!(["src/"]);
    args["limit"] = json!(1);
    assert_eq!(
        h.json("find_references", args.clone()).await,
        json!({"total":2,"more":true,"nextOffset":1,"items":[declaration]})
    );
    args["offset"] = json!(1);
    assert_eq!(h.json("find_references", args).await, json!({"total":2,"items":[main]}));
}

#[tokio::test(flavor = "multi_thread")]
async fn references_say_which_usages_read_and_which_write() {
    let (h, _server) = call_hierarchy_harness().await;
    std::fs::write(h.root.join("src/port.go"), PORT_GO).unwrap();
    let found = h.json("find_references", json!({"filePath":"src/port.go","line":3,"column":5})).await;
    let line = "func f() { port = port }";
    assert_eq!(
        found,
        json!({"total":3,"items":[
            {"filePath":LIBRARY_URI,"startLine":3,"startColumn":9,"endLine":3,"endColumn":13},
            {"filePath":"src/port.go","startLine":5,"startColumn":12,"endLine":5,"endColumn":16,
                "lineText":line,"access":"write"},
            {"filePath":"src/port.go","startLine":5,"startColumn":19,"endLine":5,"endColumn":23,
                "lineText":line,"access":"read"},
        ]})
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_language_server_that_is_still_loading_fails_the_call_instead_of_finding_nothing() {
    let (h, _accept, server) = navigation_harness(true).await;
    let nothing = json!({"filePath":"src/lib.rs","line":3,"column":2});
    assert_eq!(h.json("find_implementations", nothing.clone()).await, json!({"items":[],"total":0}), "loaded");
    server.report_loading(true);
    let at = json!({"filePath":"src/lib.rs","line":1,"column":8});
    let rename = json!({"pathInProject":"src/lib.rs","symbolName":"price","newName":"cost","line":1,"column":8});
    for (tool, args) in [
        ("find_implementations", &nothing),
        ("find_references", &at),
        ("get_call_hierarchy", &at),
        ("get_type_hierarchy", &at),
        ("get_symbol_info", &at),
        ("rename_refactoring", &rename),
    ] {
        let mut args = args.clone();
        args["timeout"] = json!(500);
        let error = h.error(tool, args).await;
        assert!(error.starts_with("calls is still starting or indexing after"), "{tool}: {error}");
        assert!(error.contains("search_text") && error.contains("check_files"), "{tool}: {error}");
    }
    assert_eq!(std::fs::read_to_string(h.root.join("src/lib.rs")).unwrap(), LIB_RS);
    // A call that allows for it waits, and answers once the project is loaded.
    let found = h.json("find_implementations", json!({"filePath":"src/lib.rs","line":1,"column":14,"timeout":10000}));
    let loaded = async {
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        server.report_loading(false);
    };
    let (found, ()) = tokio::join!(found, loaded);
    assert_eq!(found["total"], 1, "{found}");
    // Without a server for the file the reason is another one, and nothing is waited for.
    let error = h.error("find_references", json!({"filePath":"src/a.txt","line":1,"column":1})).await;
    assert!(error.contains("no running language server"), "{error}");
}

#[tokio::test(flavor = "multi_thread")]
async fn an_attached_project_waits_for_its_language_server_too() {
    let (h, _accept, server) = navigation_harness(true).await;
    let attached = h.root.parent().unwrap().join("app");
    std::fs::create_dir_all(attached.join("src")).unwrap();
    std::fs::write(attached.join("src/lib.rs"), LIB_RS).unwrap();
    h.host.trust.decide(&attached, true, false).unwrap();
    ide_host::ops::project::attach_workspace(&h.host, "main", &attached).unwrap();
    let at = |timeout: u64| json!({"filePath":"src/lib.rs","line":1,"column":14,"timeout":timeout});
    let found = h.call_at(&attached, "find_implementations", at(10_000)).await.unwrap();
    assert_eq!(serde_json::from_str::<Value>(&found).unwrap()["total"], 1, "{found}");
    server.report_loading(true);
    let error = h.call_at(&attached, "find_implementations", at(500)).await.unwrap_err();
    assert!(error.starts_with("calls is still starting or indexing after"), "{error}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_call_hierarchy_that_asks_twice_ends_within_one_timeout() {
    let (h, _accept, server) = navigation_harness(true).await;
    let in_body = |timeout: u64| json!({"filePath":"src/main.rs","line":3,"column":13,"timeout":timeout});
    assert_eq!(h.json("get_call_hierarchy", in_body(10_000)).await["root"]["name"], "main", "loaded");
    // Most of the time passes before the first answer, then the server loads again.
    server.report_loading(true);
    server.symbols_reload.store(true, std::sync::atomic::Ordering::Relaxed);
    let started = std::time::Instant::now();
    let loaded = async {
        tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
        server.report_loading(false);
    };
    let (error, ()) = tokio::join!(h.error("get_call_hierarchy", in_body(2000)), loaded);
    let took = started.elapsed();
    assert!(error.contains("after 2.") && error.contains("search_text"), "{error}");
    assert!((2000..3000).contains(&took.as_millis()), "{took:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn implementations_use_the_providers_utf16_position() {
    let (h, _server) = call_hierarchy_harness().await;
    let source = h.root.join("src/api.rs");
    std::fs::write(&source, "/*📦*/ trait Price {}\r\n").unwrap();
    let result = h.json("find_implementations", json!({"filePath":source,"line":1,"column":14})).await;
    assert_eq!(
        result,
        json!({"total":1,"items":[{"filePath":"other/c.rs",
        "startLine":1,"startColumn":4,"endLine":1,"endColumn":10,"lineText":"fn helper() {"}]})
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn implementations_filter_and_sort_method_links_before_paging() {
    let (h, _server) = call_hierarchy_harness().await;
    std::fs::write(h.root.join("src/api.rs"), "trait Price {\n    fn amount();\n}\n").unwrap();
    let mut args = json!({"filePath":"src/api.rs","line":2,"column":8,"limit":1});
    let first = h.json("find_implementations", args.clone()).await;
    assert_eq!(
        first,
        json!({"total":4,"nextOffset":1,"more":true,"items":[
        {"filePath":LIBRARY_URI,"startLine":3,"startColumn":5,"endLine":3,"endColumn":11}]})
    );
    args["paths"] = json!(["!other/"]);
    args["offset"] = json!(1);
    let last = h.json("find_implementations", args.clone()).await;
    assert_eq!(
        last,
        json!({"total":2,"items":[{"filePath":"src/main.rs","startLine":5,
        "startColumn":4,"endLine":5,"endColumn":8,"lineText":"fn show(v: u64) {}"}]})
    );
    args["paths"] = json!(["other/"]);
    assert_eq!(h.json("find_implementations", args).await, json!({"total":1,"items":[]}));
}

#[tokio::test(flavor = "multi_thread")]
async fn implementations_bound_pages_and_snippets_even_for_full_line_ranges() {
    let (h, _server) = call_hierarchy_harness().await;
    let text = format!("{}{}", "fn f() {}\r\n".repeat(19_999), "x".repeat(20_000));
    std::fs::write(h.root.join("src/large.rs"), text).unwrap();
    let mut args = json!({"filePath":"src/lib.rs","line":1,"column":8,"offset":1000});
    let last = h.json("find_implementations", args.clone()).await;
    assert_eq!(last["total"], 1001);
    assert_eq!(last["items"][0]["startLine"], 20000);
    assert_eq!(last["items"][0]["endColumn"], 20001);
    assert_eq!(last["items"][0]["lineText"], format!("{}…", "x".repeat(100)));
    assert!(last.get("more").is_none() && last.get("nextOffset").is_none());
    args["offset"] = json!(0);
    for (limit, count) in [(None, 100), (Some(1), 1), (Some(100), 100), (Some(1000), 1000), (Some(1001), 1000)] {
        if let Some(n) = limit {
            args["limit"] = json!(n);
        }
        let page = h.json("find_implementations", args.clone()).await;
        assert_eq!(page["items"].as_array().unwrap().len(), count);
        assert_eq!(page["items"][0]["lineText"], "fn f() {}");
        assert_eq!(page["nextOffset"], count);
        assert_eq!(page["more"], true);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn implementations_read_only_available_lines_in_allowed_roots_including_unsaved_edits() {
    let (h, _server) = call_hierarchy_harness().await;
    let external = h.root.parent().unwrap().join("external.rs");
    std::fs::write(&external, "outside").unwrap();
    #[cfg(unix)]
    {
        let other = external.with_file_name("other.rs");
        std::fs::write(&other, "linked").unwrap();
        std::os::unix::fs::symlink(other, h.root.join("src/link.rs")).unwrap();
    }
    let project = h.host.project("main").unwrap();
    let doc = project.documents.open(&h.root.join("src/main.rs")).unwrap();
    project
        .documents
        .edit(doc.id, doc.version, ChangeSet { changes: vec![TextChange { from: 0, to: 0, insert: "pub ".into() }] })
        .unwrap();
    let found = h.json("find_implementations", json!({"filePath":"src/lib.rs","line":1,"column":2})).await;
    let items = found["items"].as_array().unwrap();
    assert_eq!(items.len(), if cfg!(unix) { 5 } else { 4 });
    assert!(items.iter().any(|i| i["filePath"] == ide_core::ipc_path::to_ipc(&external)));
    let lines: Vec<_> = items.iter().filter_map(|i| i["lineText"].as_str()).collect();
    assert_eq!(lines, ["pub fn main() {"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn implementations_cancel_the_server_request_close_the_document_and_allow_retry() {
    let (h, _accept, server) = navigation_harness(true).await;
    let project = h.host.project("main").unwrap();
    let source = h.root.join("src/lib.rs");
    let (host, root) = (h.host.clone(), h.root.clone());
    let cancel = CancellationToken::new();
    let token = cancel.clone();
    let pending = tokio::task::spawn_blocking(move || {
        Registry::new(host).call(
            &root,
            "find_implementations",
            r#"{"filePath":"src/lib.rs","line":1,"column":3}"#,
            token,
        )
    });
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        server.started.notified().await;
        cancel.cancel();
        server.cancelled.notified().await;
        let error = pending.await.unwrap().unwrap_err();
        assert!(matches!(error, ide_mcp::ToolCallError::Failed(e) if e == ide_core::IdeError::cancelled().message));
        assert!(project.documents.by_path(&source).is_none());
        let retry = h.json("find_implementations", json!({"filePath":"src/lib.rs","line":1,"column":14})).await;
        assert_eq!(retry["total"], 1);
    })
    .await
    .unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn implementations_distinguish_empty_results_from_invalid_requests() {
    let (h, _server) = call_hierarchy_harness().await;
    let at_end = json!({"filePath":"src/lib.rs","line":3,"column":2});
    assert_eq!(h.json("find_implementations", at_end.clone()).await, json!({"items":[],"total":0}));
    for (key, value, reason) in [
        ("line", json!(-1), "positive"),
        ("line", json!(0), "positive"),
        ("column", json!(-1), "positive"),
        ("column", json!(0), "positive"),
        ("line", json!(99), "out of bounds"),
        ("column", json!(3), "out of bounds"),
        ("line", json!(4294967296_u64), "positive"),
        ("column", json!(4294967296_u64), "positive"),
        ("limit", json!(-1), "limit"),
        ("limit", json!(0), "limit"),
        ("offset", json!(-1), "offset"),
        ("paths", json!(["!"]), "Exclude"),
        ("paths", json!(["["]), "glob"),
        ("filePath", json!("../external.rs"), "outside"),
    ] {
        let mut args = at_end.clone();
        args[key] = value;
        let error = h.error("find_implementations", args.clone()).await;
        assert!(error.contains(reason), "{args}: {error}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn implementations_are_read_only_and_report_missing_support() {
    let h = Harness::new();
    let registry = Registry::new(h.host.clone());
    let tools = registry.tools(&h.root).unwrap();
    let tool = tools.iter().find(|t| t.name == "find_implementations").unwrap();
    assert!(tool.read_only && !tool.destructive);
    assert_eq!(tool.input_schema["required"], json!(["filePath", "line", "column"]));
    let args = json!({"filePath":"src/a.txt","line":1,"column":1});
    let error = h.error("find_implementations", args.clone()).await;
    assert!(error.contains("implementation"), "{error}");
    h.set("disabledTools", json!(["find_implementations"]));
    assert!(registry.tools(&h.root).unwrap().iter().all(|t| t.name != "find_implementations"));
    assert!(h.error("find_implementations", args).await.contains("turned off"));
}

#[tokio::test(flavor = "multi_thread")]
async fn type_hierarchy_is_read_only_and_reports_missing_support() {
    let h = Harness::new();
    let registry = Registry::new(h.host.clone());
    let tools = registry.tools(&h.root).unwrap();
    let tool = tools.iter().find(|t| t.name == "get_type_hierarchy").unwrap();
    assert!(tool.read_only && !tool.destructive);
    assert_eq!(tool.input_schema["required"], json!(["filePath", "line", "column"]));
    let args = json!({"filePath":"src/a.txt","line":1,"column":1});
    let error = h.error("get_type_hierarchy", args.clone()).await;
    assert!(error.contains("no running language server supports type hierarchy"), "{error}");
    h.set("disabledTools", json!(["get_type_hierarchy"]));
    assert!(registry.tools(&h.root).unwrap().iter().all(|t| t.name != "get_type_hierarchy"));
    assert!(h.error("get_type_hierarchy", args).await.contains("turned off"));
}

#[tokio::test(flavor = "multi_thread")]
async fn type_hierarchy_follows_name_positions_in_both_directions() {
    let (h, _server) = call_hierarchy_harness().await;
    let source = h.root.join("src/api.rs");
    std::fs::write(&source, "/*📦*/ trait Price {}\r\n").unwrap();
    std::fs::write(h.root.join("src/rates.rs"), "\nstruct Rate;\n").unwrap();
    let project = h.host.project("main").unwrap();
    let doc = project.documents.open(&source).unwrap();
    let mut args = json!({"filePath":source,"line":1,"column":14});
    let children = h.json("get_type_hierarchy", args.clone()).await;
    assert_eq!(
        children,
        json!({"total":1,"items":[{"name":"Rate","kind":"struct",
        "filePath":"src/rates.rs","startLine":2,"startColumn":8,"endLine":2,"endColumn":12}]})
    );
    assert_eq!(project.documents.by_path(&source), Some(doc.id));
    let child = &children["items"][0];
    let mut next = json!({"filePath":child["filePath"],"line":child["startLine"],"column":child["startColumn"]});
    assert_eq!(h.json("get_type_hierarchy", next.clone()).await, json!({"items":[],"total":0}));
    next["direction"] = json!("supertypes");
    assert_eq!(
        h.json("get_type_hierarchy", next).await,
        json!({"total":1,"items":[{"name":"Price",
        "kind":"interface","filePath":"src/api.rs","startLine":1,"startColumn":14,"endLine":1,"endColumn":19}]})
    );
    args["direction"] = json!("supertypes");
    assert_eq!(h.json("get_type_hierarchy", args).await, json!({"items":[],"total":0}));
}

#[tokio::test(flavor = "multi_thread")]
async fn type_hierarchy_merges_roots_by_name_and_full_range_before_paging() {
    let (h, _server) = call_hierarchy_harness().await;
    let external = h.root.parent().unwrap().join("external.rs");
    std::fs::write(&external, "struct External;").unwrap();
    let mut args = json!({"filePath":"src/lib.rs","line":1,"column":1,"direction":"subtypes","paths":[" "]});
    let all = h.json("get_type_hierarchy", args.clone()).await;
    assert_eq!(all["total"], 5);
    let items = all["items"].as_array().unwrap();
    assert!(items.iter().any(|i| i["filePath"] == LIBRARY_URI));
    let outside = items.iter().find(|i| i["name"] == "External").unwrap();
    assert_eq!(outside["filePath"], ide_core::ipc_path::to_ipc(&external));
    let denied = json!({"filePath":outside["filePath"],"line":1,"column":1});
    assert!(h.error("get_type_hierarchy", denied).await.contains("outside"));
    args["paths"] = json!(["!other/"]);
    let excluded = h.json("get_type_hierarchy", args.clone()).await;
    assert!(!names(&excluded).contains(&"Library"));
    args["paths"] = json!(["src/"]);
    let local = h.json("get_type_hierarchy", args.clone()).await;
    assert_eq!(names(&local), ["Cost", "Rate", "Rate"]);
    assert_eq!(local["items"][1]["detail"], "first");
    assert_eq!(local["items"][1]["endColumn"], 12);
    assert_eq!(local["items"][2]["endColumn"], 13);
    args["limit"] = json!(1);
    args["offset"] = json!(1);
    assert_eq!(
        h.json("get_type_hierarchy", args).await,
        json!({"items":[local["items"][1]],"total":3,"more":true,"nextOffset":2})
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn type_hierarchy_sorts_and_bounds_large_pages() {
    let (h, _server) = call_hierarchy_harness().await;
    let mut args = json!({"filePath":"src/lib.rs","line":1,"column":2,"offset":0});
    for (limit, count) in [(None, 100), (Some(1), 1), (Some(100), 100), (Some(1000), 1000), (Some(1001), 1000)] {
        if let Some(n) = limit {
            args["limit"] = json!(n);
        }
        let page = h.json("get_type_hierarchy", args.clone()).await;
        assert_eq!(page["total"], 1001);
        assert_eq!(page["items"].as_array().unwrap().len(), count);
        assert_eq!(page["items"][0]["startLine"], 1);
        assert_eq!(page["nextOffset"], count);
        assert_eq!(page["more"], true);
    }
    args["offset"] = json!(1000);
    let last = h.json("get_type_hierarchy", args.clone()).await;
    assert_eq!(names(&last), ["Rate"]);
    assert_eq!(last["items"][0]["startLine"], 1001);
    assert!(last.get("more").is_none() && last.get("nextOffset").is_none());
    args["offset"] = json!(1002);
    assert_eq!(h.json("get_type_hierarchy", args).await, json!({"total":1001,"items":[]}));
}

#[tokio::test(flavor = "multi_thread")]
async fn type_hierarchy_cancels_preparation_and_lookup_and_allows_retry() {
    for column in [3, 4] {
        let (h, _accept, server) = navigation_harness(true).await;
        let (host, root) = (h.host.clone(), h.root.clone());
        let cancel = CancellationToken::new();
        let token = cancel.clone();
        let pending = tokio::task::spawn_blocking(move || {
            let args = json!({"filePath":"src/lib.rs","line":1,"column":column});
            Registry::new(host).call(&root, "get_type_hierarchy", &args.to_string(), token)
        });
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            server.started.notified().await;
            cancel.cancel();
            server.cancelled.notified().await;
            let error = pending.await.unwrap().unwrap_err();
            assert!(matches!(error, ide_mcp::ToolCallError::Failed(e) if e == ide_core::IdeError::cancelled().message));
            assert!(h.host.project("main").unwrap().documents.by_path(&h.root.join("src/lib.rs")).is_none());
            let retry = h.json("get_type_hierarchy", json!({"filePath":"src/lib.rs","line":1,"column":1})).await;
            assert_eq!(retry["total"], 5);
        })
        .await
        .unwrap();
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn type_hierarchy_distinguishes_invalid_input_missing_types_and_server_errors() {
    let (h, _server) = call_hierarchy_harness().await;
    let at_end = json!({"filePath":"src/lib.rs","line":3,"column":2});
    for key in ["filePath", "line", "column"] {
        let mut args = at_end.clone();
        args.as_object_mut().unwrap().remove(key);
        assert!(h.error("get_type_hierarchy", args).await.contains(key));
    }
    for (key, value, reason) in [
        ("line", json!(-1), "positive"),
        ("line", json!(0), "positive"),
        ("column", json!(-1), "positive"),
        ("column", json!(0), "positive"),
        ("line", json!(99), "out of bounds"),
        ("column", json!(3), "out of bounds"),
        ("line", json!(4294967296_u64), "positive"),
        ("column", json!(4294967296_u64), "positive"),
        ("limit", json!(-1), "limit"),
        ("limit", json!(0), "limit"),
        ("offset", json!(-1), "offset"),
        ("paths", json!(["["]), "glob"),
        ("direction", json!("incoming"), "direction must be subtypes or supertypes"),
    ] {
        let mut args = at_end.clone();
        args[key] = value;
        let error = h.error("get_type_hierarchy", args.clone()).await;
        assert!(error.contains(reason), "{args}: {error}");
    }
    for args in [at_end, json!({"filePath":"src/main.rs","line":1,"column":1})] {
        let error = h.error("get_type_hierarchy", args).await;
        assert!(error.contains("No symbol to show the hierarchy of at the caret"), "{error}");
    }
    let args = json!({"filePath":"src/lib.rs","line":1,"column":5});
    let error = h.error("get_type_hierarchy", args.clone()).await;
    assert!(error.contains("type lookup failed"), "{error}");
    let (unsupported, _accept, _) = navigation_harness(false).await;
    let error = unsupported.error("get_type_hierarchy", args).await;
    assert!(error.contains("doesn't support type hierarchy"), "{error}");
}

fn names(result: &Value) -> Vec<&str> {
    result["items"].as_array().unwrap().iter().map(|i| i["name"].as_str().unwrap()).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn call_hierarchy_lists_callers_with_their_call_sites() {
    let (h, _server) = call_hierarchy_harness().await;
    let callers = h.json("get_call_hierarchy", json!({"filePath":"src/lib.rs","line":1,"column":9})).await;
    assert_eq!(callers["root"]["name"], "price");
    assert_eq!(callers["root"]["filePath"], "src/lib.rs");
    assert_eq!(callers["root"]["lineText"], "pub fn price(cents: u64) -> u64 {");
    assert_eq!(callers["total"], 3);
    let main = callers["items"].as_array().unwrap().iter().find(|i| i["name"] == "main").unwrap();
    assert_eq!(
        main,
        &json!({"name":"main","kind":"function","filePath":"src/main.rs",
                "startLine":1,"startColumn":4,"endLine":1,"endColumn":8,"lineText":"fn main() {",
                "callSites":[{"filePath":"src/main.rs","startLine":2,"startColumn":13,"endLine":2,"endColumn":18,
                              "lineText":"    let a = price(1);"}]})
    );
    // An item's position is a valid input for the next level.
    let main_calls = h
        .json(
            "get_call_hierarchy",
            json!({"filePath":"src/main.rs","line":main["startLine"],"column":main["startColumn"],"direction":"outgoing"}),
        )
        .await;
    assert_eq!(names(&main_calls), ["price", "show"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn outgoing_call_sites_are_in_the_file_of_the_root() {
    let (h, _server) = call_hierarchy_harness().await;
    // On the call `price(1)` in main.rs: the hierarchy of `price`, declared in lib.rs.
    let callees = h
        .json("get_call_hierarchy", json!({"filePath":"src/main.rs","line":2,"column":14,"direction":"outgoing"}))
        .await;
    assert_eq!(callees["root"]["filePath"], "src/lib.rs");
    assert_eq!(names(&callees), ["double"]);
    assert_eq!(
        callees["items"][0]["callSites"],
        json!([{"filePath":"src/lib.rs","startLine":2,"startColumn":5,"endLine":2,"endColumn":11,"lineText":"    double(cents)"}])
    );
    let from_main = h
        .json("get_call_hierarchy", json!({"filePath":"src/main.rs","line":1,"column":4,"direction":"outgoing"}))
        .await;
    let price = &from_main["items"][0];
    assert_eq!((&price["filePath"], &price["callSites"][0]["filePath"]), (&json!("src/lib.rs"), &json!("src/main.rs")));
    assert_eq!(price["callSites"][0]["lineText"], "    let a = price(1);");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_position_in_a_function_body_means_that_function() {
    let (h, _server) = call_hierarchy_harness().await;
    let body = json!({"filePath":"src/main.rs","line":2,"column":5,"direction":"outgoing"});
    let callees = h.json("get_call_hierarchy", body).await;
    assert_eq!(callees["root"]["name"], "main");
    assert_eq!(names(&callees), ["price", "show"]);
    let outside = h.error("get_call_hierarchy", json!({"filePath":"src/main.rs","line":6,"column":1})).await;
    assert_eq!(outside, "no function or method at 6:1");
}

#[tokio::test(flavor = "multi_thread")]
async fn call_hierarchy_pages_are_sorted_and_scoped() {
    let (h, _server) = call_hierarchy_harness().await;
    let at = |extra: Value| {
        let mut args = json!({"filePath":"src/lib.rs","line":1,"column":9});
        args.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        args
    };
    let first = h.json("get_call_hierarchy", at(json!({"limit":2}))).await;
    assert_eq!(names(&first), ["Caller", "helper"]);
    assert_eq!(first["items"][0]["filePath"], LIBRARY_URI);
    assert!(first["items"][0].get("lineText").is_none(), "{first}");
    assert_eq!((&first["more"], &first["nextOffset"]), (&json!(true), &json!(2)));
    let next = h.json("get_call_hierarchy", at(json!({"limit":2,"offset":2}))).await;
    assert_eq!(names(&next), ["main"]);
    let scoped = h.json("get_call_hierarchy", at(json!({"paths":["src/"]}))).await;
    assert_eq!(names(&scoped), ["main"]);
    assert_eq!(scoped["total"], 1);
    assert_eq!(scoped["root"]["name"], "price", "the root is shown whatever the paths");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_folder_without_a_window_is_opened_by_its_first_tool_call() {
    let h = Harness::new();
    let inventory = h.serve_inventory();
    let (_server, discovery) = h.server();
    let folder = inventory.join("src");
    let replies =
        bridged(&discovery, &folder, &[rpc(1, "initialize", json!({})), rpc(2, "tools/list", json!({}))]).await;
    let instructions = replies[0]["result"]["instructions"].as_str().unwrap();
    assert!(instructions.contains(inventory.to_str().unwrap()), "{instructions}");
    let tools = replies[1]["result"]["tools"].as_array().unwrap();
    assert!(tools.iter().any(|tool| tool["name"] == "read_file"), "{tools:?}");
    assert!(tools.iter().all(|tool| tool["annotations"]["readOnlyHint"] == true), "nobody trusted the folder");
    assert!(h.background().is_empty(), "initialize and tools/list open nothing");
    assert_eq!(h.host.projects().len(), 1);

    let read = rpc(3, "tools/call", json!({"name":"read_file","arguments":{"file_path":"src/stock.txt"}}));
    let replies = bridged(&discovery, &folder, &[read]).await;
    assert_eq!(replies[0]["result"]["content"][0]["text"], "L1: forty crates\nL2: ", "{replies:?}");
    assert_eq!(h.background(), std::slice::from_ref(&inventory));
    // Loaded, it is still no project of a window.
    assert_eq!(Registry::new(h.host.clone()).projects(), std::slice::from_ref(&h.root));
    assert!(h.host.project("main").is_ok());
}

#[tokio::test(flavor = "multi_thread")]
async fn with_background_projects_off_a_folder_outside_the_open_projects_lists_tools_and_refuses_calls() {
    let h = Harness::new();
    let inventory = h.root.parent().unwrap().join("inventory");
    std::fs::create_dir_all(&inventory).unwrap();
    let (_server, discovery) = h.server();
    let list = rpc(1, "tools/list", json!({}));
    let read = rpc(2, "tools/call", json!({"name":"read_file","arguments":{"file_path":"a.txt"}}));
    let replies = bridged(&discovery, &inventory, &[list, read]).await;
    let tools = replies[0]["result"]["tools"].as_array().unwrap();
    assert!(tools.iter().any(|t| t["name"] == "create_new_file" && t["annotations"]["readOnlyHint"] == false));
    assert_eq!(replies[1]["error"]["code"], -32001, "{}", replies[1]);
    let message = replies[1]["error"]["message"].as_str().unwrap();
    assert!(message.contains("isn't served in the background"), "{message}");
    assert!(h.background().is_empty());
    assert_eq!(h.host.projects().len(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_connection_in_a_folder_no_project_serves_lists_the_tools_and_each_call_names_its_project() {
    let h = Harness::new();
    // A folder that only holds repositories: one trusted, one not.
    let work = h.root.parent().unwrap().join("work");
    let (inventory, ledger) = (work.join("inventory"), work.join("ledger"));
    for project in [&inventory, &ledger] {
        std::fs::create_dir_all(project.join("src")).unwrap();
    }
    std::fs::write(inventory.join("src/stock.txt"), "forty crates\n").unwrap();
    h.set("enabled", json!(true));
    h.set("backgroundProjects", json!("listed"));
    h.set("backgroundProjectPaths", json!([inventory, ledger]));
    h.host.set_project_trust(&inventory, true, false).await.unwrap();
    let (_server, discovery) = h.server();

    let requests =
        [rpc(1, "initialize", json!({})), rpc(2, "tools/list", json!({})), rpc(3, "openidea/servesFolder", json!({}))];
    let replies = bridged(&discovery, &work, &requests).await;
    let instructions = replies[0]["result"]["instructions"].as_str().unwrap();
    assert!(instructions.contains("no project of its own: pass `projectPath`"), "{instructions}");
    let tools = replies[1]["result"]["tools"].as_array().unwrap();
    assert!(tools.iter().any(|t| t["name"] == "create_new_file" && t["annotations"]["readOnlyHint"] == false));
    assert_eq!(replies[2]["result"], json!({ "root": null }), "{}", replies[2]);
    assert!(h.background().is_empty(), "initialize, tools/list and servesFolder open nothing");

    // A tool that writes is refused for the untrusted project before it loads; a call that
    // names no project is refused too.
    let create = rpc(
        4,
        "tools/call",
        json!({"name":"create_new_file","arguments":{
        "projectPath":ledger,"pathInProject":"notes.txt","text":"no"}}),
    );
    let unnamed = rpc(5, "tools/call", json!({"name":"read_file","arguments":{"file_path":"src/stock.txt"}}));
    let replies = bridged(&discovery, &work, &[create, unnamed]).await;
    assert_eq!(replies[0]["result"]["isError"], true, "{}", replies[0]);
    let refused = replies[0]["result"]["content"][0]["text"].as_str().unwrap();
    assert!(refused.contains("Restricted Mode"), "{refused}");
    assert!(!ledger.join("notes.txt").exists());
    assert_eq!(replies[1]["error"]["code"], -32001, "{}", replies[1]);
    assert!(h.background().is_empty(), "refusals open nothing");

    // Inside a served project, servesFolder names it, and loads nothing either.
    let serves = [rpc(7, "openidea/servesFolder", json!({}))];
    let replies = bridged(&discovery, &inventory.join("src"), &serves).await;
    assert_eq!(replies[0]["result"], json!({ "root": inventory }), "{}", replies[0]);
    assert!(h.background().is_empty());

    let read = rpc(
        6,
        "tools/call",
        json!({"name":"read_file","arguments":{
        "projectPath":inventory,"file_path":"src/stock.txt"}}),
    );
    let replies = bridged(&discovery, &work, &[read]).await;
    assert_eq!(replies[0]["result"]["content"][0]["text"], "L1: forty crates\nL2: ", "{replies:?}");
    assert_eq!(h.background(), std::slice::from_ref(&inventory));

    // A remote window's root is that host's to serve.
    let remote = work.join("remote");
    std::fs::create_dir_all(&remote).unwrap();
    h.host.mcp_reports.set_remote("remote", remote.clone());
    let replies = bridged(&discovery, &remote, &serves).await;
    assert_eq!(replies[0]["result"], json!({ "root": null }), "{}", replies[0]);
    h.host.close_project_detached("remote");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_tools_of_a_background_project_are_the_same_before_and_after_it_opens() {
    let h = Harness::new();
    let inventory = h.serve_inventory();
    let registry = Registry::new(h.host.clone());
    let restricted = registry.tools(&inventory).unwrap();
    assert!(!restricted.is_empty() && restricted.iter().all(|t| t.read_only && !t.destructive));
    assert!(h.background().is_empty(), "listing opens nothing");
    h.call_at(&inventory, "read_file", json!({"file_path":"src/stock.txt"})).await.unwrap();
    assert_eq!(registry.tools(&inventory).unwrap(), restricted);

    // Trusted, loaded or not, it has the tools that write and run as well.
    h.host.set_project_trust(&inventory, true, false).await.unwrap();
    let trusted = registry.tools(&inventory).unwrap();
    assert!(trusted.iter().any(|t| t.name == "create_new_file" && !t.read_only));
    assert!(h.host.mcp_background.detach(&h.host, &inventory, None));
    assert_eq!(registry.tools(&inventory).unwrap(), trusted);
    assert!(h.background().is_empty());
    // The project in the window lists what it did before.
    assert!(registry.tools(&h.root).unwrap().iter().all(|t| t.read_only));
    // A folder nothing serves has no tools.
    assert!(registry.tools(&inventory.join("src")).is_err());
}

/// POSTs `body` to the server without naming a project.
async fn post(server: &ide_mcp::McpServer, body: &Value) -> Value {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let (port, body) = (server.port(), body.to_string());
    let request = format!(
        "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        server.token(),
        body.len()
    );
    let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut reply = String::new();
    stream.read_to_string(&mut reply).await.unwrap();
    serde_json::from_str(reply.split_once("\r\n\r\n").unwrap().1).unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_project_open_in_a_window_answers_for_its_folders_that_no_nested_project_holds() {
    let h = Harness::new();
    let inventory = h.serve_inventory();
    // A listed folder around the open project leaves the project's folders to its window.
    let around = h.root.parent().unwrap().to_path_buf();
    h.set("backgroundProjectPaths", json!([inventory, around]));
    let (server, discovery) = h.server();
    let inside = json!({"projectPath": h.root.join("src"), "file_path": "src/b.txt"});
    let read = rpc(1, "tools/call", json!({"name":"read_file","arguments":inside}));
    let replies = bridged(&discovery, &inventory, &[read]).await;
    assert_eq!(replies[0]["result"]["content"][0]["text"], "L1: needle\nL2: ", "{replies:?}");
    assert!(h.background().is_empty());

    // With a background project loaded, a request that names no folder goes to the only window.
    h.call_at(&inventory, "read_file", json!({"file_path":"src/stock.txt"})).await.unwrap();
    assert_eq!(h.background(), std::slice::from_ref(&inventory));
    let unnamed = rpc(2, "tools/call", json!({"name":"read_file","arguments":{"file_path":"src/b.txt"}}));
    let reply = post(&server, &unnamed).await;
    assert_eq!(reply["result"]["content"][0]["text"], "L1: needle\nL2: ", "{reply}");
    // A folder listed inside the window's project is a project of its own (#7040).
    let nested = h.root.join("src");
    h.set("backgroundProjectPaths", json!([inventory, around, nested]));
    let read = rpc(3, "tools/call", json!({"name":"read_file","arguments":{"projectPath":nested,"file_path":"b.txt"}}));
    let replies = bridged(&discovery, &inventory, &[read]).await;
    assert_eq!(replies[0]["result"]["content"][0]["text"], "L1: needle\nL2: ", "{replies:?}");
    assert_eq!(h.background(), [inventory.clone(), nested]);
    // A second window on another root is served as before.
    let second = h.root.parent().unwrap().join("second");
    std::fs::create_dir_all(&second).unwrap();
    std::fs::write(second.join("unique.txt"), "second project").unwrap();
    h.host.open_project("second", &second).unwrap();
    let read = h.call_at(&second, "read_file", json!({"file_path":"unique.txt"})).await.unwrap();
    assert_eq!(read, "L1: second project");
    assert_eq!(h.background().len(), 2);
}

/// The layout of #7040: `marker.txt` in the window's project and in `contracts`, a trusted
/// repository inside it that trusted mode serves in the background.
#[tokio::test(flavor = "multi_thread")]
async fn a_nested_trusted_project_answers_for_its_folders_whether_or_not_a_window_is_open_around_it() {
    let h = Harness::new();
    std::fs::write(h.root.join("marker.txt"), "from packages").unwrap();
    let contracts = h.root.join("contracts");
    std::fs::create_dir_all(contracts.join(".git")).unwrap();
    std::fs::create_dir_all(contracts.join("src")).unwrap();
    std::fs::write(contracts.join("marker.txt"), "from contracts").unwrap();
    std::fs::write(contracts.join("src/only.txt"), "only in contracts").unwrap();
    h.trust().await;
    h.host.trust.decide(&contracts, true, false).unwrap();
    h.set("enabled", json!(true));
    h.set("backgroundProjects", json!("trusted"));
    let (server, discovery) = h.server();
    let read = |file: &str| {
        let arguments = json!({"projectPath": contracts, "file_path": file});
        rpc(1, "tools/call", json!({"name":"read_file","arguments":arguments}))
    };
    let text = |reply: Value| reply["result"]["content"][0]["text"].as_str().map(str::to_owned).ok_or(reply);

    h.host.close_project("main");
    assert_eq!(text(post(&server, &read("marker.txt")).await), Ok("L1: from contracts".to_owned()));
    // A window opens on the folder around it between two calls.
    h.host.open_project("main", &h.root).unwrap();
    assert_eq!(text(post(&server, &read("marker.txt")).await), Ok("L1: from contracts".to_owned()));
    assert_eq!(text(post(&server, &read("src/only.txt")).await), Ok("L1: only in contracts".to_owned()));
    let roots = rpc(2, "tools/call", json!({"name":"get_workspace_roots","arguments":{"projectPath":contracts}}));
    let roots = post(&server, &roots).await;
    assert_eq!(roots["result"]["structuredContent"]["projectRoot"], json!(contracts), "{roots}");
    // The stdio bridge started in the nested project reaches it too.
    let unnamed = rpc(3, "tools/call", json!({"name":"read_file","arguments":{"file_path":"marker.txt"}}));
    let replies = bridged(&discovery, &contracts.join("src"), &[unnamed]).await;
    assert_eq!(replies[0]["result"]["content"][0]["text"], "L1: from contracts", "{replies:?}");
    assert_eq!(h.background(), std::slice::from_ref(&contracts));

    // A folder of the window's project that no nested project holds stays with the window.
    let outside = json!({"projectPath": h.root.join("src"), "file_path": "marker.txt"});
    let reply = post(&server, &rpc(4, "tools/call", json!({"name":"read_file","arguments":outside}))).await;
    assert_eq!(text(reply), Ok("L1: from packages".to_owned()));
    assert_eq!(h.background(), std::slice::from_ref(&contracts), "it loads nothing");

    // A remote window's project at the same path keeps its folders, the nested one included:
    // they are that host's.
    h.host.close_project("main");
    h.host.mcp_reports.set_remote("remote", h.root.clone());
    let reply = post(&server, &read("marker.txt")).await;
    assert_eq!(
        reply["result"]["content"][0]["text"],
        "project is on a remote host; connect to the MCP server on that host"
    );
    h.host.close_project_detached("remote");
}

#[tokio::test(flavor = "multi_thread")]
async fn tools_fed_by_a_window_say_that_a_background_project_has_none() {
    let h = Harness::new();
    let inventory = h.serve_inventory();
    for (tool, args, hint) in [
        ("get_all_open_file_paths", json!({}), ""),
        ("get_current_file", json!({}), ""),
        ("get_file_problems", json!({"filePath":"src/stock.txt"}), " Or use check_files for diagnostics."),
        ("get_project_problems", json!({}), " Or use check_files for diagnostics."),
    ] {
        let error = h.call_at(&inventory, tool, args).await.unwrap_err();
        let root = inventory.display();
        let expected = format!(
            "{tool} needs the project open in a window: {root} is served in the background. \
             Ask the user to open it in OpenIDEA.{hint}"
        );
        assert_eq!(error, expected);
    }
    // `check_files` answers there, and the project in the window keeps its answers.
    let checked = h.call_at(&inventory, "check_files", json!({"filePaths":["src/stock.txt"]})).await.unwrap();
    assert_eq!(serde_json::from_str::<Value>(&checked).unwrap()["files"][0]["status"], "untrusted", "{checked}");
    assert_eq!(h.json("get_all_open_file_paths", json!({})).await["openFiles"], json!([]));
    assert_eq!(h.json("get_current_file", json!({})).await, json!({}));
    assert_eq!(h.json("get_project_problems", json!({})).await["files"], json!([]));
    let problems = h.json("get_file_problems", json!({"filePath":"src/a.txt"})).await;
    assert_eq!(problems["errors"], json!([]));
}

#[tokio::test(flavor = "multi_thread")]
async fn tools_that_need_a_window_refuse_in_a_background_project_before_asking() {
    let h = Harness::new();
    h.trust().await;
    h.host.mcp_requests.set_ready("main", true);
    let inventory = h.serve_inventory();
    h.host.trust.decide(&inventory, true, false).unwrap();
    let root = inventory.display();
    // Running without confirmation does not give them a window either.
    for brave in [false, true] {
        h.set("runWithoutConfirmation", json!(brave));
        for (tool, args) in [
            ("run_command", json!({"name":"check","command":"true"})),
            ("open_file_in_editor", json!({"filePath":"src/stock.txt"})),
            ("xdebug_start_debugger_session", json!({"filePath":"src/stock.txt","line":1})),
            ("xdebug_set_breakpoint", json!({"filePath":"src/stock.txt","line":1})),
            ("xdebug_remove_breakpoint", json!({})),
            ("xdebug_list_breakpoints", json!({})),
        ] {
            let error = h.call_at(&inventory, tool, args).await.unwrap_err();
            assert_eq!(
                error,
                format!(
                    "{tool} needs the project open in a window: {root} is served in the background. \
                     Ask the user to open it in OpenIDEA."
                )
            );
        }
    }
    assert!(!h.events.lock().unwrap().iter().any(|(_, e)| matches!(e, IdeEvent::McpRequest { .. })), "nothing asked");
    assert!(h.host.processes.list().is_empty());
    assert_eq!(h.background(), [inventory]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_background_project_asks_in_the_most_recently_focused_project_window() {
    let h = Harness::new();
    h.trust().await;
    let second = h.open_second();
    h.host.set_project_trust(&second, true, false).await.unwrap();
    let inventory = h.serve_inventory();
    h.host.trust.decide(&inventory, true, false).unwrap();
    let error = h.call_at(&inventory, "build_project", json!({})).await.unwrap_err();
    assert!(error.contains("no project window is available"), "{error}");
    for window in ["main", "second"] {
        h.host.mcp_requests.set_ready(window, true);
    }
    h.focus("second");
    h.focus("main");
    let denied = h.call_at(&inventory, "build_project", json!({}));
    let deny = async {
        let (id, request) = h.request_in("main").await;
        let McpUiRequest::Confirm { background, project, .. } = request else { panic!("{request:?}") };
        assert!(background);
        assert_eq!(project, ide_core::ipc_path::to_ipc(&inventory));
        assert!(h.shown("second").is_empty());
        assert!(h.host.mcp_requests.answer("second", id, true, None).is_err());
        h.host.mcp_requests.answer("main", id, false, None).unwrap();
    };
    let (error, ()) = tokio::join!(denied, deny);
    assert!(error.unwrap_err().contains("denied by the user"));
    assert!(h.host.processes.list().is_empty());

    // Allowed there, a configuration runs on its own, as without a window under brave mode.
    ide_run::save_user_configs(&inventory, &[windowless_config()]).unwrap();
    let run =
        h.call_at(&inventory, "execute_run_configuration", json!({"configurationName":"MCP test","timeout":10000}));
    let allow = async {
        let (id, request) = h.request_in("main").await;
        assert!(matches!(request, McpUiRequest::Confirm { background: true, .. }), "{request:?}");
        h.host.mcp_requests.answer("main", id, true, None).unwrap();
    };
    let (result, ()) = tokio::join!(run, allow);
    let result: Value = serde_json::from_str(&result.unwrap()).unwrap();
    assert_eq!(result["exitCode"], 3, "{result}");
    assert!(result["output"].as_str().unwrap().contains("windowless"));

    std::fs::write(inventory.join("api.http"), "### Health\nGET http://127.0.0.1:9/health\n").unwrap();
    let denied = h.call_at(&inventory, "http_run_request", json!({"path":"api.http","index":0}));
    let deny = async {
        let (id, request) = h.request_in("main").await;
        assert!(matches!(request, McpUiRequest::Confirm { background: true, .. }), "{request:?}");
        h.host.mcp_requests.answer("main", id, false, None).unwrap();
    };
    let (error, ()) = tokio::join!(denied, deny);
    assert!(error.unwrap_err().contains("denied by the user"));
    assert!(h.shown("second").is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn requests_for_two_background_projects_queue_in_one_window() {
    let h = Harness::new();
    h.trust().await;
    h.host.mcp_requests.set_ready("main", true);
    let inventory = h.serve_inventory();
    let ledger = h.root.parent().unwrap().join("ledger");
    std::fs::create_dir_all(&ledger).unwrap();
    h.set("backgroundProjectPaths", json!([inventory, ledger]));
    for root in [&inventory, &ledger] {
        h.host.trust.decide(root, true, false).unwrap();
    }
    let first = h.call_at(&inventory, "build_project", json!({}));
    let second = h.call_at(&ledger, "build_project", json!({}));
    let deny = async {
        let shown = h.shown_in("main", 2).await;
        let mut projects: Vec<_> = shown
            .iter()
            .map(|(_, request)| match request {
                McpUiRequest::Confirm { project, background: true, .. } => PathBuf::from(project),
                other => panic!("{other:?}"),
            })
            .collect();
        projects.sort();
        assert_eq!(projects, [inventory.clone(), ledger.clone()]);
        for (id, _) in shown {
            h.host.mcp_requests.answer("main", id, false, None).unwrap();
        }
    };
    let (first, second, ()) = tokio::join!(first, second, deny);
    for error in [first.unwrap_err(), second.unwrap_err()] {
        assert!(error.contains("denied by the user"), "{error}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_request_moves_when_its_window_closes_and_fails_when_none_is_left() {
    let h = Harness::new();
    h.trust().await;
    let second = h.open_second();
    h.host.set_project_trust(&second, true, false).await.unwrap();
    let inventory = h.serve_inventory();
    h.host.trust.decide(&inventory, true, false).unwrap();
    for window in ["second", "main"] {
        h.host.mcp_requests.set_ready(window, true);
        h.focus(window);
    }
    let denied = h.call_at(&inventory, "build_project", json!({}));
    let moves = async {
        let (id, _) = h.request_in("main").await;
        h.host.close_project_detached("main");
        let (moved, _) = h.request_in("second").await;
        assert_eq!(moved, id);
        assert!(h.closed_in("main", id));
        h.host.mcp_requests.answer("second", id, false, None).unwrap();
    };
    let (error, ()) = tokio::join!(denied, moves);
    assert!(error.unwrap_err().contains("denied by the user"));

    let closed = h.call_at(&inventory, "build_project", json!({}));
    let close = async {
        let (id, _) = h.request_in("second").await;
        h.host.close_project_detached("second");
        id
    };
    let (error, id) = tokio::join!(closed, close);
    assert!(error.unwrap_err().contains("project window closed"));
    assert!(h.closed_in("second", id));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_request_leaves_the_window_when_its_project_unloads_or_the_call_is_cancelled() {
    let h = Harness::new();
    h.trust().await;
    h.host.mcp_requests.set_ready("main", true);
    let inventory = h.serve_inventory();
    h.host.trust.decide(&inventory, true, false).unwrap();
    let unloaded = h.call_at(&inventory, "build_project", json!({}));
    let unload = async {
        let (id, _) = h.request_in("main").await;
        assert!(h.host.mcp_background.detach(&h.host, &inventory, None));
        id
    };
    let (error, id) = tokio::join!(unloaded, unload);
    assert!(error.unwrap_err().contains("project window closed"));
    assert!(h.closed_in("main", id));

    let (host, root, cancel) = (h.host.clone(), inventory.clone(), CancellationToken::new());
    let token = cancel.clone();
    let cancelled = tokio::task::spawn_blocking(move || Registry::new(host).call(&root, "build_project", "{}", token));
    let (id, _) = h.request_in("main").await;
    cancel.cancel();
    assert!(cancelled.await.unwrap().is_err());
    assert!(h.closed_in("main", id));
    assert!(h.shown("main").is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn an_untrusted_window_never_shows_a_background_request() {
    let h = Harness::new();
    h.trust().await;
    let second = h.open_second();
    let inventory = h.serve_inventory();
    h.host.trust.decide(&inventory, true, false).unwrap();
    // `second` is untrusted and focused last; its ready mark is a stale one.
    for window in ["main", "second"] {
        h.host.mcp_requests.set_ready(window, true);
        h.focus(window);
    }
    let call = h.call_at(&inventory, "build_project", json!({}));
    let moves = async {
        let (id, _) = h.request_in("main").await;
        assert!(h.shown("second").is_empty());
        h.host.set_project_trust(&second, true, false).await.unwrap();
        h.host.set_project_trust(&h.root, false, false).await.unwrap();
        let (moved, _) = h.request_in("second").await;
        assert_eq!(moved, id);
        assert!(h.closed_in("main", id));
        h.host.set_project_trust(&second, false, false).await.unwrap();
    };
    let (error, ()) = tokio::join!(call, moves);
    assert!(error.unwrap_err().contains("project window closed"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_cancelled_or_failed_call_leaves_nothing_holding_the_project() {
    let h = Harness::new();
    let inventory = h.serve_inventory();
    let (host, root, cancel) = (h.host.clone(), inventory.clone(), CancellationToken::new());
    cancel.cancel();
    let cancelled = tokio::task::spawn_blocking(move || {
        Registry::new(host).call(&root, "read_file", r#"{"file_path":"src/stock.txt"}"#, cancel)
    });
    assert!(cancelled.await.unwrap().is_err());
    assert!(h.call_at(&inventory, "read_file", json!({"file_path":"src/gone.txt"})).await.is_err());
    assert!(h.call_at(&inventory, "no_such_tool", json!({})).await.is_err());
    let loaded = h.host.mcp_background.snapshot(&h.host, std::time::Instant::now());
    assert_eq!(loaded.len(), 1);
    assert_eq!(loaded[0].kept_open_by, None);
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_run_started_without_confirmation_works_in_a_background_project_and_holds_it() {
    let h = Harness::new();
    let inventory = h.serve_inventory();
    h.host.trust.decide(&inventory, true, false).unwrap();
    h.set("runWithoutConfirmation", json!(true));
    let config = ide_run::RunConfig {
        id: "serve".into(),
        name: "serve stock".into(),
        kind: "shell".into(),
        command: "cat".into(),
        args: vec![],
        cwd: None,
        env: Default::default(),
        detected: false,
        is_test: false,
        debug_adapter: None,
        allow_parallel: false,
        extras: Default::default(),
    };
    ide_run::save_user_configs(&inventory, &[config]).unwrap();
    let call = h.call_at(&inventory, "execute_run_configuration", json!({"configurationName":"serve stock"}));
    let observe = async {
        let run = tokio::time::timeout(std::time::Duration::from_secs(30), async {
            loop {
                if let Some(run) = h.host.processes.running_in(&inventory).pop() {
                    break run;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("the run starts");
        // The call still waits for the run: it holds the project first, the run second.
        let held = h.host.mcp_background.snapshot(&h.host, std::time::Instant::now()).remove(0);
        assert_eq!(held.kept_open_by, Some(ide_host::mcp::McpBackgroundHold::Request));
        h.host.processes.close_stdin(run.id).unwrap();
    };
    let (result, ()) = tokio::join!(call, observe);
    let result: Value = serde_json::from_str(&result.unwrap()).unwrap();
    assert_eq!(result["exitCode"], 0, "{result}");
    let loaded = h.host.mcp_background.snapshot(&h.host, std::time::Instant::now()).remove(0);
    assert_eq!(loaded.kept_open_by, None, "the call is over and the run has exited");
}

#[tokio::test(flavor = "multi_thread")]
async fn debugger_tools_are_registered_with_their_expected_metadata() {
    let h = Harness::new();
    h.trust().await;
    let tools = Registry::new(h.host.clone()).tools(&h.root).unwrap();
    let names: Vec<&str> = tools.iter().map(|t| t.name.as_str()).collect();
    for name in [
        "xdebug_get_debugger_status",
        "xdebug_start_debugger_session",
        "xdebug_control_session",
        "xdebug_get_console_output",
        "xdebug_list_breakpoints",
        "xdebug_set_breakpoint",
        "xdebug_remove_breakpoint",
        "xdebug_run_to_line",
        "xdebug_get_threads",
        "xdebug_get_stack",
        "xdebug_get_frame_values",
        "xdebug_get_value_by_path",
        "xdebug_evaluate_expression",
        "xdebug_set_variable",
    ] {
        assert!(names.contains(&name), "{name} is not registered");
    }
    let status = tools.iter().find(|t| t.name == "xdebug_get_debugger_status").unwrap();
    assert!(status.read_only && !status.destructive);
    let start = tools.iter().find(|t| t.name == "xdebug_start_debugger_session").unwrap();
    assert!(!start.read_only && !start.destructive);
    let control = tools.iter().find(|t| t.name == "xdebug_control_session").unwrap();
    assert_eq!(control.input_schema["required"], json!(["action"]));
    let set = tools.iter().find(|t| t.name == "xdebug_set_breakpoint").unwrap();
    assert_eq!(set.input_schema["required"], json!([]));
}

/// Answers the debugger's breakpoint requests the way the editor does: it applies the edit to
/// its current list and mirrors it to the backend.
fn debugger_window(h: &Harness) {
    use ide_core::event::McpUiRequest;
    h.host.mcp_requests.set_ready("main", true);
    let (host, events) = (h.host.clone(), h.events.clone());
    tokio::spawn(async move {
        let mut handled = std::collections::HashSet::new();
        loop {
            let request = events.lock().unwrap().iter().find_map(|(_, e)| match e {
                IdeEvent::McpRequest { id, request }
                    if !handled.contains(id)
                        && matches!(
                            request,
                            McpUiRequest::SetBreakpoint { .. }
                                | McpUiRequest::RemoveBreakpoints { .. }
                                | McpUiRequest::FlushBreakpoints
                        ) =>
                {
                    Some((*id, request.clone()))
                }
                _ => None,
            });
            let Some((id, request)) = request else {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                continue;
            };
            handled.insert(id);
            let owner = host.owner_window("main").to_owned();
            let (mut files, _, _) = host.debugger.breakpoints(&owner);
            match request {
                McpUiRequest::SetBreakpoint { path, breakpoint } => {
                    let path = PathBuf::from(path);
                    let line = breakpoint.line - 1;
                    let bps = files.entry(path).or_default();
                    bps.retain(|b| b.line != line);
                    bps.push(ide_dap::Breakpoint {
                        line,
                        condition: breakpoint.condition,
                        hit_condition: breakpoint.hit_condition,
                        log_message: breakpoint.log_message,
                        suspend_thread: false,
                        enabled: breakpoint.enabled,
                    });
                    bps.sort_by_key(|b| b.line);
                }
                McpUiRequest::RemoveBreakpoints { path, line } => match path {
                    Some(path) => {
                        if let Some(bps) = files.get_mut(&PathBuf::from(path)) {
                            match line {
                                Some(line) => bps.retain(|b| b.line != line - 1),
                                None => bps.clear(),
                            }
                        }
                    }
                    None => files.clear(),
                },
                McpUiRequest::FlushBreakpoints => {}
                _ => unreachable!(),
            }
            host.debugger.replace_breakpoints(&owner, files).await.unwrap();
            let _ = host.mcp_requests.answer("main", id, true, None);
        }
    });
}

#[tokio::test(flavor = "multi_thread")]
async fn debugger_status_and_session_calls_without_a_session() {
    let h = Harness::new();
    h.trust().await;
    assert_eq!(h.json("xdebug_get_debugger_status", json!({})).await, json!({"sessions": [], "activeSessionId": null}));
    let err = h.error("xdebug_control_session", json!({"action": "RESUME"})).await;
    assert!(err.contains("no active debug session"), "{err}");
    let err = h.error("xdebug_start_debugger_session", json!({})).await;
    assert!(err.contains("Pass either configurationName or filePath + line"), "{err}");
}

#[tokio::test(flavor = "multi_thread")]
async fn debugger_breakpoints_can_be_set_listed_and_removed() {
    let h = Harness::new();
    h.trust().await;
    debugger_window(&h);
    std::fs::write(h.root.join("src/main.py"), "first\nsecond\nthird\n").unwrap();
    let set =
        h.json("xdebug_set_breakpoint", json!({"filePath": "src/main.py", "line": 2, "condition": "x > 1"})).await;
    assert_eq!(set["id"], "line:src/main.py:2");
    assert_eq!(set["line"], 2);
    assert_eq!(set["lineText"], "second");
    assert_eq!(set["verified"], false);
    let listed = h.json("xdebug_list_breakpoints", json!({"filePath": "src/main.py"})).await;
    let breakpoints = listed["breakpoints"].as_array().unwrap();
    assert_eq!(breakpoints.len(), 1);
    assert_eq!(breakpoints[0]["condition"], "x > 1");
    assert_eq!(breakpoints[0]["enabled"], true);
    // Updating one field leaves the others alone.
    h.json("xdebug_set_breakpoint", json!({"breakpointId": "line:src/main.py:2", "enabled": false})).await;
    let listed = h.json("xdebug_list_breakpoints", json!({"filePath": "src/main.py"})).await;
    let breakpoints = listed["breakpoints"].as_array().unwrap();
    assert_eq!(breakpoints[0]["condition"], "x > 1");
    assert_eq!(breakpoints[0]["enabled"], false);
    let removed = h.json("xdebug_remove_breakpoint", json!({"breakpointId": "line:src/main.py:2"})).await;
    assert_eq!(removed["removed"], true);
    assert_eq!(removed["count"], 1);
    let listed = h.json("xdebug_list_breakpoints", json!({})).await;
    assert_eq!(listed["breakpoints"].as_array().unwrap().len(), 0);
    // Removing a missing breakpoint is idempotent.
    let removed = h.json("xdebug_remove_breakpoint", json!({"breakpointId": "line:src/main.py:2"})).await;
    assert_eq!(removed["removed"], false);
}

#[tokio::test(flavor = "multi_thread")]
async fn debugger_breakpoints_update_by_id_and_clear_by_file() {
    let h = Harness::new();
    h.trust().await;
    debugger_window(&h);
    std::fs::write(h.root.join("src/main.py"), "first\nsecond\nthird\n").unwrap();
    h.json("xdebug_set_breakpoint", json!({"filePath": "src/main.py", "line": 1})).await;
    h.json("xdebug_set_breakpoint", json!({"filePath": "src/main.py", "line": 3})).await;
    let updated = h
        .json(
            "xdebug_set_breakpoint",
            json!({"breakpointId": "line:src/main.py:3", "enabled": false, "condition": null}),
        )
        .await;
    assert_eq!(updated["line"], 3);
    let listed = h.json("xdebug_list_breakpoints", json!({"filePath": "src/main.py"})).await;
    let breakpoints = listed["breakpoints"].as_array().unwrap();
    assert_eq!(breakpoints.len(), 2);
    assert_eq!(breakpoints[1]["enabled"], false);
    assert_eq!(breakpoints[1]["condition"], Value::Null);
    let removed = h.json("xdebug_remove_breakpoint", json!({"owner": "agent"})).await;
    assert_eq!(removed["count"], 2);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn agent_plugins_ipc_installs_for_a_harness_and_projects_native_children() {
    ide_ssh::secrets::testing::use_memory_store();
    let h = Harness::new();

    // Prepare a local marketplace directory outside the workspace with 1 plugin (`cloud-kit`)
    let local_mkt = h.tmp.path().join("local-mkt");
    let plug_src = local_mkt.join("plugins/cloud-kit");
    std::fs::create_dir_all(local_mkt.join(".claude-plugin")).unwrap();
    std::fs::create_dir_all(plug_src.join(".claude-plugin")).unwrap();
    std::fs::create_dir_all(plug_src.join("skills/cloud-diag")).unwrap();
    std::fs::create_dir_all(plug_src.join("rules")).unwrap();
    std::fs::write(
        local_mkt.join(".claude-plugin/marketplace.json"),
        r#"{"name":"local-mkt","owner":{"name":"Test"},"plugins":[{"name":"cloud-kit","source":"./plugins/cloud-kit","description":"Cloud diagnostics"}]}"#,
    )
    .unwrap();
    std::fs::write(
        plug_src.join(".claude-plugin/plugin.json"),
        r#"{"name":"cloud-kit","version":"1.0.0","description":"Cloud diagnostics","userConfig":{"region":{"type":"string","default":"us-west-2"},"apiKey":{"type":"string","sensitive":true}}}"#,
    )
    .unwrap();
    std::fs::write(
        plug_src.join("skills/cloud-diag/SKILL.md"),
        "---\nname: cloud-diag\ndescription: Diagnose cloud health\n---\n",
    )
    .unwrap();
    std::fs::write(
        plug_src.join("rules/cloud.mdc"),
        "---\nglobs: infra/**/*.tf\n---\nTag all cloud resources with owner.\n",
    )
    .unwrap();
    std::fs::write(
        plug_src.join(".mcp.json"),
        r#"{"mcpServers":{"cloud-mcp":{"command":"node","args":["${CLAUDE_PLUGIN_ROOT}/index.js","--region=${user_config.region}"],"env":{"CLOUD_KEY":"${user_config.apiKey}"}}}}"#,
    )
    .unwrap();

    // 1. Untrusted workspace rejects Workspace-scope plugin installation:
    let mkt_str = local_mkt.to_string_lossy().into_owned();
    let browsed = ide_host::ops::agent::agent_plugins_browse_marketplace(
        &h.host,
        "main",
        mkt_str.clone(),
        ide_core::RequestId(1),
    )
    .await
    .unwrap();
    assert_eq!(browsed.candidates.len(), 1);
    assert_eq!(browsed.candidates[0].name, "cloud-kit");

    let preview = ide_host::ops::agent::agent_plugins_preview(
        &h.host,
        "main",
        browsed.candidates[0].source_spec.clone(),
        None,
        Some("local-mkt".into()),
        ide_core::RequestId(2),
    )
    .await
    .unwrap();
    assert!(preview.capabilities.requires_consent);
    assert_eq!(preview.marketplace_source.as_deref(), ide_core::canonicalize(&local_mkt).unwrap().to_str());

    let untrusted_err = ide_host::ops::agent::agent_plugins_install(
        &h.host,
        "main",
        ide_agent::InstallAgentPluginRequest {
            source_kind: "local".into(),
            owner: None,
            repo: None,
            git_ref: None,
            tree_sha: preview.tree_sha.clone(),
            commit_sha: None,
            subpath: String::new(),
            local_path: preview.local_path.clone(),
            marketplace: Some("local-mkt".into()),
            marketplace_source: preview.marketplace_source.clone(),
            scope: ide_agent::McpScope::Workspace,
            harness: "claude".into(),
            approve_capabilities: true,
            approved_capability_hash: None,
            confirm_warnings: true,
            overwrite: false,
        },
        ide_core::RequestId(3),
    )
    .await;
    assert!(untrusted_err.is_err(), "untrusted workspace cannot install workspace plugins");

    let untrusted_user_err = ide_host::ops::agent::agent_plugins_install(
        &h.host,
        "main",
        ide_agent::InstallAgentPluginRequest {
            source_kind: "local".into(),
            owner: None,
            repo: None,
            git_ref: None,
            tree_sha: preview.tree_sha.clone(),
            commit_sha: None,
            subpath: String::new(),
            local_path: preview.local_path.clone(),
            marketplace: Some("local-mkt".into()),
            marketplace_source: preview.marketplace_source.clone(),
            scope: ide_agent::McpScope::User,
            harness: "claude".into(),
            approve_capabilities: true,
            approved_capability_hash: None,
            confirm_warnings: true,
            overwrite: false,
        },
        ide_core::RequestId(30),
    )
    .await;
    assert!(untrusted_user_err.is_err(), "local install from an untrusted workspace requires trust");
    assert!(
        ide_host::ops::agent::agent_plugins_remove_marketplace(
            &h.host,
            "main",
            ide_agent::McpScope::Workspace,
            "acme/plugins".into(),
        )
        .await
        .is_err(),
        "an untrusted workspace cannot edit workspace marketplaces"
    );

    // 2. Trust the workspace, install with capability approval, and verify live projection across Skills, MCP, and Memory!
    h.trust().await;
    let cat = ide_host::ops::agent::agent_plugins_install(
        &h.host,
        "main",
        ide_agent::InstallAgentPluginRequest {
            source_kind: "local".into(),
            owner: None,
            repo: None,
            git_ref: None,
            tree_sha: preview.tree_sha.clone(),
            commit_sha: None,
            subpath: String::new(),
            local_path: preview.local_path.clone(),
            marketplace: Some("local-mkt".into()),
            marketplace_source: preview.marketplace_source.clone(),
            scope: ide_agent::McpScope::Workspace,
            harness: "claude".into(),
            approve_capabilities: true,
            approved_capability_hash: preview.capabilities.capability_hash.clone(),
            confirm_warnings: true,
            overwrite: true,
        },
        ide_core::RequestId(4),
    )
    .await
    .unwrap();
    let installed = cat.plugins.iter().find(|s| s.plugin.name == "cloud-kit").expect("cloud-kit in catalog");
    assert!(installed.enabled);
    assert!(!installed.consent_required);
    let plug_id = installed.plugin.id.clone();

    let native_settings: Value =
        serde_json::from_str(&std::fs::read_to_string(h.root.join(".claude/settings.json")).unwrap()).unwrap();
    assert_eq!(native_settings["enabledPlugins"]["cloud-kit@local-mkt"], true);
    assert_eq!(native_settings["extraKnownMarketplaces"]["local-mkt"]["source"]["source"], "directory");
    assert_eq!(
        native_settings["extraKnownMarketplaces"]["local-mkt"]["source"]["path"],
        ide_core::canonicalize(&local_mkt).unwrap().to_string_lossy().as_ref()
    );

    // Projected into Skills, MCP Connections, and Memory for inspectability:
    let skills = ide_host::ops::agent::agent_skills_list(&h.host, "main").await.unwrap();
    assert!(
        skills.iter().any(|s| s.skill.name == "cloud-diag" && s.skill.plugin_id.as_deref() == Some(plug_id.as_str()))
    );

    let mcps = ide_host::ops::agent::agent_mcp_list(&h.host, "main").await.unwrap();
    let cloud_mcp = mcps.iter().find(|m| m.name == "cloud-mcp").expect("projected MCP server");
    assert_eq!(cloud_mcp.plugin_id.as_deref(), Some(plug_id.as_str()));
    assert!(cloud_mcp.args.iter().any(|a| a == "--region=us-west-2"));

    let mems = ide_host::ops::agent::agent_memory_list(&h.host, "main").await.unwrap();
    assert!(mems.entries.iter().any(|e| e.plugin_id.as_deref() == Some(plug_id.as_str())));

    // 3. Disabling the parent bundle atomically drops its projected skill, MCP server, and rule!
    ide_host::ops::agent::agent_plugins_set_enabled(
        &h.host,
        "main",
        plug_id.clone(),
        ide_agent::McpScope::Workspace,
        false,
        false,
        None,
    )
    .await
    .unwrap();
    assert!(
        !ide_host::ops::agent::agent_skills_list(&h.host, "main")
            .await
            .unwrap()
            .iter()
            .any(|s| s.skill.name == "cloud-diag")
    );
    assert!(
        !ide_host::ops::agent::agent_mcp_list(&h.host, "main").await.unwrap().iter().any(|m| m.name == "cloud-mcp")
    );
    assert!(
        !ide_host::ops::agent::agent_memory_list(&h.host, "main")
            .await
            .unwrap()
            .entries
            .iter()
            .any(|e| e.plugin_id.as_deref() == Some(plug_id.as_str()))
    );

    // 4. Approving capabilities other than the ones shown is refused.
    let stale = ide_host::ops::agent::agent_plugins_set_enabled(
        &h.host,
        "main",
        plug_id.clone(),
        ide_agent::McpScope::Workspace,
        true,
        true,
        Some("0000".into()),
    )
    .await
    .unwrap_err();
    assert!(stale.message.contains("changed since they were shown"), "{stale:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn indexed_project_discovers_deeply_nested_skills_and_skips_gitignored_and_fixture_files() {
    let h = Harness::new();
    h.trust().await;

    let write_file = |rel: &str, body: &str| {
        let p = h.root.join(rel);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(&p, body).unwrap();
    };
    // Initialize a minimal `.git` directory so `.gitignore` rules apply during indexing.
    std::fs::create_dir_all(h.root.join(".git")).unwrap();
    write_file(".gitignore", "ignored-tree/\n");
    write_file(
        "mango/tools/mai-grafana-dashboards/.github/skills/edit-grafana-dashboards/SKILL.md",
        "---\nname: edit-grafana-dashboards\ndescription: Edit Grafana dashboards\n---\n",
    );
    write_file(
        "crates/ide-plugin/tests/fixtures/agent-skills/skills/fixture-only/SKILL.md",
        "---\nname: fixture-only\ndescription: Unrelated fixture\n---\n",
    );
    write_file(
        "ignored-tree/a/b/c/.github/skills/ignored-skill/SKILL.md",
        "---\nname: ignored-skill\ndescription: Gitignored deep skill\n---\n",
    );

    h.host.close_project("main");
    let project = h.host.open_project("main", &h.root).unwrap();
    assert!(project.index.wait_idle(std::time::Duration::from_secs(10)));

    let skills = ide_host::ops::agent::agent_skills_list(&h.host, "main").await.unwrap();
    assert!(
        skills.iter().any(|s| {
            s.skill.name == "edit-grafana-dashboards" && s.skill.source == ide_agent::AgentSkillSource::GithubWorkspace
        }),
        "deeply nested skill discovered via ProjectIndex: {skills:?}"
    );
    assert!(!skills.iter().any(|s| s.skill.name == "fixture-only"), "unrelated fixture ignored");
    assert!(!skills.iter().any(|s| s.skill.name == "ignored-skill"), "gitignored deep skill ignored");

    // AgentManager::commands uses the project's skills_policy_hook and also surfaces the deep skill.
    let commands = project.agents.commands("copilot", None).await.unwrap();
    assert!(
        commands.iter().any(|c| c.name == "edit-grafana-dashboards"),
        "deeply nested skill surfaced in session slash commands: {commands:?}"
    );
}

const DEV_CONTAINER_TOOLS: [&str; 5] =
    ["devcontainer_status", "devcontainer_logs", "devcontainer_up", "devcontainer_exec", "devcontainer_stop"];

fn dev_container_tools(tools: Vec<ide_mcp::Tool>) -> Vec<String> {
    let mut names: Vec<String> = tools.into_iter().map(|t| t.name).filter(|n| n.starts_with("devcontainer_")).collect();
    names.sort();
    names
}

#[tokio::test(flavor = "multi_thread")]
async fn server_hosts_neither_list_nor_dispatch_dev_container_tools() {
    let h = Harness::for_host(false);
    h.trust().await;
    let registry = Registry::new(h.host.clone());
    let tools = registry.tools(&h.root).unwrap();
    assert!(tools.iter().any(|t| t.name == "run_command"));
    assert!(dev_container_tools(tools).is_empty());
    assert!(dev_container_tools(registry.tools_without_project()).is_empty());
    for name in DEV_CONTAINER_TOOLS {
        assert_eq!(h.error(name, json!({})).await, format!("unknown tool: {name}"));
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn an_untrusted_project_lists_only_the_read_only_dev_container_tools() {
    let h = Harness::new();
    let registry = Registry::new(h.host.clone());
    assert!(!h.host.project("main").unwrap().is_trusted());
    assert_eq!(dev_container_tools(registry.tools(&h.root).unwrap()), ["devcontainer_logs", "devcontainer_status"]);
    // A write tool called all the same is refused before it asks or runs anything.
    for tool in ["devcontainer_up", "devcontainer_exec", "devcontainer_stop"] {
        let refused = h.error(tool, json!({"name": "x", "command": "true"})).await;
        assert_eq!(refused, "Project is in Restricted Mode. Trust the project to enable execution.", "{tool}");
    }
    assert!(!h.events.lock().unwrap().iter().any(|(_, e)| matches!(e, IdeEvent::McpRequest { .. })), "nothing asked");
    h.trust().await;
    let mut all = DEV_CONTAINER_TOOLS.map(str::to_owned).to_vec();
    all.sort();
    assert_eq!(dev_container_tools(registry.tools(&h.root).unwrap()), all);
}

#[tokio::test(flavor = "multi_thread")]
async fn dev_container_arguments_are_checked_before_docker_is_asked() {
    let h = Harness::new();
    h.trust().await;
    h.host.mcp_requests.set_ready("main", true);
    h.set("runWithoutConfirmation", json!(true));
    std::fs::create_dir_all(h.root.join(".devcontainer")).unwrap();
    std::fs::write(h.root.join(".devcontainer/devcontainer.json"), "{}").unwrap();
    std::fs::write(h.tmp.path().join("devcontainer.json"), "{}").unwrap();
    let error = |tool: &'static str, args: Value| {
        let h = &h;
        async move { h.error(tool, args).await }
    };
    for tail in [0, -3, 5001] {
        let e = error("devcontainer_logs", json!({"tail": tail})).await;
        assert_eq!(e, "tail must be between 1 and 5000", "{tail}");
    }
    assert_eq!(error("devcontainer_logs", json!({"tail": "x"})).await, "tail must be an integer");
    // `config` is a devcontainer file of the project.
    let outside = h.tmp.path().join("devcontainer.json");
    let e = error("devcontainer_status", json!({"config": outside})).await;
    assert!(e.contains("outside the project"), "{e}");
    let e = error("devcontainer_status", json!({"config": "src/a.txt"})).await;
    assert_eq!(e, "config must be a devcontainer.json or .devcontainer.json file");
    let e = error("devcontainer_status", json!({"config": ".devcontainer/other/devcontainer.json"})).await;
    assert!(e.contains("does not exist") || e.contains("no existing parent"), "{e}");
    let e = error("devcontainer_up", json!({"config": "../devcontainer.json"})).await;
    assert!(e.contains("outside the project"), "{e}");
    for timeout in [0, -1] {
        let e = error("devcontainer_up", json!({"timeout": timeout})).await;
        assert_eq!(e, "timeout must be positive", "{timeout}");
    }
    // `noCache` belongs to a rebuild; refused before anything is asked.
    let e = error("devcontainer_up", json!({"noCache": true})).await;
    assert_eq!(e, "noCache needs rebuild: true");
    let e = error("devcontainer_up", json!({"rebuild": true, "timeout": 0})).await;
    assert_eq!(e, "timeout must be positive");
    // `exec` arguments.
    let e = error("devcontainer_exec", json!({"name": "t", "command": "  "})).await;
    assert_eq!(e, "command must not be empty");
    for name in ["1A", "A-B", "", "A B", "A=B"] {
        let e = error("devcontainer_exec", json!({"name": "t", "command": "true", "envs": {name: "1"}})).await;
        assert!(e.contains("is not a valid variable name"), "{name}: {e}");
    }
    let e = error("devcontainer_exec", json!({"name": "t", "command": "true", "envs": {"A": 1}})).await;
    assert_eq!(e, "envs must contain strings");
    let e = error("devcontainer_exec", json!({"name": "t", "command": "true", "envs": ["A=1"]})).await;
    assert_eq!(e, "envs must be an object");
    // Without a window it is refused like `run_command`.
    let inventory = h.serve_inventory();
    h.host.trust.decide(&inventory, true, false).unwrap();
    let e = h.call_at(&inventory, "devcontainer_exec", json!({"name": "t", "command": "true"})).await.unwrap_err();
    assert!(e.starts_with("devcontainer_exec needs the project open in a window"), "{e}");
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn dev_container_configs_cannot_escape_the_project_through_symlinks() {
    let h = Harness::new();
    h.trust().await;
    let outside = h.tmp.path().join("devcontainer.json");
    std::fs::write(&outside, "{}").unwrap();
    std::fs::create_dir(h.root.join(".devcontainer")).unwrap();
    for name in [".devcontainer/devcontainer.json", ".devcontainer.json"] {
        let link = h.root.join(name);
        std::os::unix::fs::symlink(&outside, &link).unwrap();
        for (tool, args) in [
            ("devcontainer_status", json!({})),
            ("devcontainer_status", json!({"config": name})),
            ("devcontainer_up", json!({})),
            ("devcontainer_exec", json!({"name": "t", "command": "true"})),
        ] {
            let error = h.error(tool, args).await;
            assert!(error.contains("path is outside the project"), "{tool} ({name}): {error}");
        }
        std::fs::remove_file(link).unwrap();
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_project_with_only_named_configurations_says_to_pass_one() {
    let h = Harness::new();
    h.trust().await;
    h.host.mcp_requests.set_ready("main", true);
    h.set("runWithoutConfirmation", json!(true));
    std::fs::create_dir_all(h.root.join(".devcontainer/py")).unwrap();
    std::fs::write(h.root.join(".devcontainer/py/devcontainer.json"), "{}").unwrap();
    for (tool, args) in [("devcontainer_up", json!({})), ("devcontainer_exec", json!({"name": "t", "command": "true"}))]
    {
        let e = h.error(tool, args).await;
        assert!(e.contains("pass `config` with one of .devcontainer/py/devcontainer.json"), "{tool}: {e}");
    }
}

/// Runs `docker` with `args`, returning its trimmed output (None when it failed).
fn docker_output(docker: &Path, args: &[&str]) -> Option<String> {
    let out = std::process::Command::new(docker).args(args).output().ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).trim().to_owned())
}

/// Removes the test containers (never any other) when dropped, also after a panic.
struct TestContainers(PathBuf, Vec<String>);
impl Drop for TestContainers {
    fn drop(&mut self) {
        for name in &self.1 {
            assert!(name.starts_with("oi-mcpdc-test-"));
            let _ = std::process::Command::new(&self.0).args(["rm", "-f", name]).output();
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn dev_container_tools_work_on_the_containers_of_the_project_only() {
    let ep = ide_docker::DockerEndpoint::Default;
    let ready = tokio::task::spawn_blocking(move || {
        matches!(ide_docker::availability(&ep), ide_docker::DockerAvailability::Ready { .. })
            && ide_docker::endpoint_is_local(&ide_docker::DockerEndpoint::Default).unwrap_or(false)
    })
    .await
    .unwrap();
    let docker = ide_docker::docker_executable();
    let Some(docker) = docker.filter(|_| ready) else {
        eprintln!("skipped: no local Docker daemon is ready");
        return;
    };
    if docker_output(&docker, &["image", "inspect", "--format", "{{.Id}}", "alpine:latest"]).is_none() {
        eprintln!("skipped: the image alpine:latest is not present locally (it is not pulled here)");
        return;
    }
    let h = Harness::new();
    h.trust().await;
    h.host.mcp_requests.set_ready("main", true);
    h.set("runWithoutConfirmation", json!(true));
    std::fs::create_dir_all(h.root.join(".devcontainer")).unwrap();
    let config = h.root.join(".devcontainer/devcontainer.json");
    std::fs::write(
        &config,
        r#"{ // comment
  "image": "alpine:latest", "forwardPorts": [3000, "db:5432"] }"#,
    )
    .unwrap();

    let pid = std::process::id();
    let (a, b) = (format!("oi-mcpdc-test-{pid}-a"), format!("oi-mcpdc-test-{pid}-b"));
    let _remove = TestContainers(docker.clone(), vec![a.clone(), b.clone()]);
    let folder_label = format!("devcontainer.local_folder={}", h.root.display());
    let config_label = format!("devcontainer.config_file={}", config.display());
    let run = |name: &str, labels: &[&str]| {
        let mut args = vec!["run", "-d", "--init", "--name", name];
        for label in labels {
            args.extend(["--label", label]);
        }
        args.extend(["alpine:latest", "sleep", "300"]);
        docker_output(&docker, &args).unwrap_or_else(|| panic!("cannot start {name}"))
    };
    let id_a = run(&a, &[&folder_label, &config_label]);
    let id_b = run(&b, &[&folder_label]);

    let status = h.json("devcontainer_status", json!({})).await;
    assert_eq!(status["docker"], "ready", "{status}");
    assert!(status["resources"]["localOverride"].is_null(), "{status}");
    ide_host::ops::devcontainer::save_override(
        &h.host.local_data_dir,
        &h.root,
        "",
        Some(ide_workspace::devcontainer::LocalResourceOverride {
            cpus: Some(4.0),
            memory_bytes: Some(8u64 * 1024 * 1024 * 1024),
        }),
    )
    .unwrap();
    let overridden = h.json("devcontainer_status", json!({})).await;
    assert_eq!(overridden["resources"]["localOverride"]["cpus"], 4.0, "{overridden}");
    assert_eq!(overridden["resources"]["localOverride"]["memoryBytes"], 8u64 * 1024 * 1024 * 1024, "{overridden}");
    ide_host::ops::devcontainer::save_override(&h.host.local_data_dir, &h.root, "", None).unwrap();
    assert_eq!(
        (status["dockerLocal"].as_bool(), status["configFile"].as_str()),
        (Some(true), Some(".devcontainer/devcontainer.json"))
    );
    assert_eq!(status["configFiles"], json!([".devcontainer/devcontainer.json"]));
    assert_eq!(status["forwardPorts"], json!([3000, "db:5432"]));
    let containers = status["containers"].as_array().unwrap();
    assert_eq!(containers.len(), 1, "only the labelled container: {status}");
    assert_eq!((containers[0]["id"].as_str(), containers[0]["name"].as_str()), (Some(id_a.as_str()), Some(a.as_str())));
    assert_eq!((containers[0]["state"].as_str(), containers[0]["primary"].as_bool()), (Some("running"), Some(true)));

    let logs = h.json("devcontainer_logs", json!({"tail": 5})).await;
    assert_eq!(logs["containerId"], id_a.as_str());
    assert!(logs["lines"].is_array());
    let foreign = h.error("devcontainer_logs", json!({"containerId": id_b})).await;
    assert_eq!(foreign, format!("container {id_b} does not belong to this project's dev container"));
    let short = h.error("devcontainer_logs", json!({"containerId": &id_b[..12]})).await;
    assert!(short.ends_with("does not belong to this project's dev container"), "{short}");

    // Without the CLI the tools that need it say so, wherever the container is.
    if status["cliInstalled"] == false {
        for (tool, args) in
            [("devcontainer_up", json!({})), ("devcontainer_exec", json!({"name": "t", "command": "true"}))]
        {
            let e = h.error(tool, args).await;
            assert!(e.starts_with("The Dev Containers CLI is not installed"), "{tool}: {e}");
        }
    }

    // A window open in the container keeps it from being stopped.
    let held = h.host.dev_containers_attached.hold(&id_a);
    let refused = h.error("devcontainer_stop", json!({})).await;
    assert!(refused.contains("is open in a window"), "{refused}");
    assert_eq!(docker_output(&docker, &["inspect", "-f", "{{.State.Running}}", &a]).as_deref(), Some("true"));
    drop(held);

    let stopped = h.json("devcontainer_stop", json!({})).await;
    assert_eq!(stopped["stopped"], json!([id_a]));
    assert_eq!(docker_output(&docker, &["inspect", "-f", "{{.State.Running}}", &a]).as_deref(), Some("false"));
    assert_eq!(docker_output(&docker, &["inspect", "-f", "{{.State.Running}}", &b]).as_deref(), Some("true"));
    assert_eq!(h.json("devcontainer_stop", json!({})).await["stopped"], json!([]), "nothing runs now");
    let status = h.json("devcontainer_status", json!({})).await;
    assert_eq!(status["containers"][0]["state"], "exited", "{status}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn automation_tools_enforce_trust_mandatory_confirm_even_in_brave_mode_and_project_isolation() {
    let h = Harness::new();
    h.host.automations.boot.set_override_dir(Some(h.tmp.path().join("boot-services")));
    h.host.automations.boot.set_executable_override(Some(h.tmp.path().join("fake-openidea-bin")));

    // 1. Restricted Mode lists only read-only automation tools and refuses mutating ones.
    let restricted_tools = Registry::new(h.host.clone()).tools(&h.root).unwrap();
    let restricted_names: Vec<&str> = restricted_tools.iter().map(|t| t.name.as_str()).collect();
    assert!(restricted_names.contains(&"list_automations"));
    assert!(restricted_names.contains(&"preview_automation_schedule"));
    assert!(!restricted_names.contains(&"save_automation"));
    assert!(!restricted_names.contains(&"control_automation"));

    let refused = h
        .error(
            "save_automation",
            json!({
                "name": "Untrusted Cron",
                "prompt": "triage",
                "provider": "claude",
                "trigger": { "kind": "weekdays", "hour": 9, "minute": 0 }
            }),
        )
        .await;
    assert_eq!(refused, "Project is in Restricted Mode. Trust the project to enable execution.");

    // `preview_automation_schedule` works in Restricted Mode, defaults `timeZone` to `local`,
    // and rejects malformed cron expressions.
    let preview = h
        .json(
            "preview_automation_schedule",
            json!({
                "trigger": { "kind": "cron", "expression": "0 9 * * MON-FRI" },
                "count": 3
            }),
        )
        .await;
    assert_eq!(preview["nextRunsMs"].as_array().unwrap().len(), 3);
    assert_eq!(preview["nextRunsIso"].as_array().unwrap().len(), 3);
    assert_eq!(preview["timeZone"], "local");
    let bad_cron = h
        .error("preview_automation_schedule", json!({ "trigger": { "kind": "cron", "expression": "bad cron" } }))
        .await;
    assert!(bad_cron.contains("5 fields"), "{bad_cron}");

    // 2. Trust the project AND turn ON MCP brave mode (`runWithoutConfirmation = true`):
    //    `save_automation` and `control_automation` MUST STILL require interactive confirmation!
    h.trust().await;
    h.set("runWithoutConfirmation", json!(true));
    h.host.global_settings.set(ide_workspace::SettingsScope::Global, "agents.newTaskApprovals", json!("ask")).unwrap();

    let trusted_tools = Registry::new(h.host.clone()).tools(&h.root).unwrap();
    for (name, ro) in [
        ("list_automations", true),
        ("preview_automation_schedule", true),
        ("save_automation", false),
        ("control_automation", false),
        ("schedule_next_run", false),
    ] {
        let t = trusted_tools.iter().find(|t| t.name == name).unwrap_or_else(|| panic!("missing {name}"));
        assert_eq!(t.read_only, ro, "{name} read_only mismatch");
        assert!(!t.destructive, "{name} destructive should be false");
    }

    // Calling `schedule_next_run` from a non-automation MCP client is rejected immediately without any UI dialog!
    let external_self_sched = h.error("schedule_next_run", json!({ "delayMinutes": 15, "prompt": "next turn" })).await;
    assert!(external_self_sched.contains("active Agent Automation run"), "{external_self_sched}");

    // IPC `preview_schedule` keeps its 1..=10 clamp, while MCP `preview_automation_schedule` allows up to 20!
    let ipc_preview = h
        .host
        .automations
        .preview_schedule(
            &ide_agent::AutomationTrigger::Daily { hour: 9, minute: 0, time_zone: "UTC".into() },
            Some(25),
        )
        .unwrap();
    assert_eq!(ipc_preview.len(), 10);
    let mcp_preview = h
        .json(
            "preview_automation_schedule",
            json!({ "trigger": { "kind": "daily", "hour": 9, "minute": 0, "timeZone": "UTC" }, "count": 20 }),
        )
        .await;
    assert_eq!(mcp_preview["nextRunsMs"].as_array().unwrap().len(), 20);

    // Any spoofed or unknown `X-OpenIDEA-Mcp-Nonce` header (with or without `projectPath`) is rejected!
    {
        let registry = Registry::new(h.host.clone());
        let spoofed_standalone = registry
            .call_for_session_nonce(
                "spoofed_task_id_or_nonce",
                "schedule_next_run",
                &json!({ "delayMinutes": 5 }).to_string(),
                CancellationToken::new(),
                "attacker",
            )
            .expect("handled standalone");
        assert!(
            matches!(spoofed_standalone, Err(ide_mcp::ToolCallError::Failed(ref msg)) if msg.contains("invalid or expired MCP session nonce")),
            "{spoofed_standalone:?}"
        );

        let spoofed_project_call = registry.call_from(
            &h.root,
            "list_automations",
            "{}",
            CancellationToken::new(),
            "attacker",
            Some("spoofed_task_id_or_nonce"),
        );
        assert!(
            matches!(spoofed_project_call, Err(ide_mcp::ToolCallError::Failed(ref msg)) if msg.contains("invalid or expired MCP session nonce")),
            "{spoofed_project_call:?}"
        );
    }

    // Unknown provider IDs are rejected before opening any UI confirmation dialog!
    let bad_provider = h
        .error(
            "save_automation",
            json!({
                "name": "Bad Provider",
                "prompt": "review PRs",
                "provider": "nonexistent-provider",
                "trigger": { "kind": "daily", "hour": 9, "minute": 30, "timeZone": "UTC" }
            }),
        )
        .await;
    assert!(bad_provider.contains("unknown `provider` 'nonexistent-provider'"), "{bad_provider}");

    // With no ready window, `save_automation` fails closed even in brave mode!
    let no_win_err = h
        .error(
            "save_automation",
            json!({
                "name": "No Window Block",
                "prompt": "review PRs",
                "provider": "claude",
                "trigger": { "kind": "daily", "hour": 9, "minute": 30, "timeZone": "UTC" }
            }),
        )
        .await;
    assert!(no_win_err.contains("no project window is available"), "{no_win_err}");
    assert!(h.host.automations.list(Some(&h.root)).is_empty());

    // Mark window `"main"` ready: user Deny rejects the creation; user Allow saves it!
    h.host.mcp_requests.set_ready("main", true);
    let save_args = json!({
        "name": "Weekday PR Triage",
        "prompt": "Summarize open pull requests.",
        "provider": "claude",
        "permissions": "allowAll",
        "trigger": { "kind": "weekdays", "hour": 9, "minute": 0, "timeZone": "America/Los_Angeles" }
    });
    let denied_save = h.error("save_automation", save_args.clone());
    let deny_ui = async {
        let (req_id, req) = h.request_in("main").await;
        match req {
            McpUiRequest::Confirm { subject, detail, .. } => {
                assert!(subject.contains("Weekday PR Triage"), "{subject}");
                let detail = detail.unwrap_or_default();
                assert!(detail.contains("capped at runtime to `ask`"), "expected ceiling disclosure: {detail}");
                assert!(
                    detail.starts_with(
                        "Note: automation schedules always ask first, even with \"Run tools without confirmation\" (brave mode) on."
                    ),
                    "expected top brave-mode confirmation disclosure: {detail}"
                );
            }
            other => panic!("expected Confirm request, got {other:?}"),
        }
        h.host.mcp_requests.answer("main", req_id, false, None).unwrap();
    };
    let (denied_msg, ()) = tokio::join!(denied_save, deny_ui);
    assert!(denied_msg.contains("denied by the user"), "{denied_msg}");
    assert!(h.host.automations.list(Some(&h.root)).is_empty());

    h.events.lock().unwrap().clear();
    let allowed_save = h.json("save_automation", save_args);
    let allow_ui = async {
        let id = h.request().await;
        h.host.mcp_requests.answer("main", id, true, None).unwrap();
    };
    let (created_res, ()) = tokio::join!(allowed_save, allow_ui);
    let auto_id = created_res["automation"]["id"].as_str().unwrap().to_owned();
    assert_eq!(created_res["automation"]["name"], "Weekday PR Triage");
    assert_eq!(created_res["automation"]["enabled"], true);
    assert!(
        !h.host.global_settings.effective().agents.automations.auto_start_service,
        "MCP automation tools must never toggle autoStartService"
    );

    // 3. `.automation.md` roundtrip: `list_automations(includeMarkdown: true)` exports portable
    //    markdown, and `save_automation(markdown: ...)` imports with `enabled = false` by default!
    let listed = h.json("list_automations", json!({ "automationId": auto_id, "includeMarkdown": true })).await;
    assert_eq!(listed["total"], 1);
    assert!(listed["availableProviders"].as_array().unwrap().iter().any(|p| p == "claude"));
    let md = listed["automations"][0]["markdown"].as_str().unwrap().to_owned();
    assert!(md.contains("Weekday PR Triage") && md.contains("Summarize open pull requests."));

    h.events.lock().unwrap().clear();
    let import_save =
        h.json("save_automation", json!({ "markdown": md, "name": "Imported Draft", "provider": "codex" }));
    let allow_import = async {
        let id = h.request().await;
        h.host.mcp_requests.answer("main", id, true, None).unwrap();
    };
    let (imported_res, ()) = tokio::join!(import_save, allow_import);
    let imported_id = imported_res["automation"]["id"].as_str().unwrap().to_owned();
    assert_eq!(imported_res["automation"]["enabled"], false, "markdown import must default to disabled");

    // 4. Cross-project and ChatOnly isolation:
    //    Create a ChatOnly automation and a `second` project automation; neither may be listed,
    //    updated, paused, or deleted from `h.root`!
    let second = h.open_second();
    h.host.set_project_trust(&second, true, false).await.unwrap();
    let chat_only = ide_host::ops::agent::agent_automation_save(
        &h.host,
        "main",
        ide_agent::SaveAutomationInput {
            id: None,
            name: "Global ChatOnly".into(),
            enabled: true,
            prompt: ide_agent::AgentPrompt { text: "chat".into(), ..Default::default() },
            workspace: ide_agent::AutomationWorkspace::ChatOnly,
            continuity: ide_agent::AutomationContinuity::NewTask,
            provider: "claude".into(),
            config: vec![],
            permissions: ide_agent::AutomationPermissionMode::Default,
            mcp_overrides: Default::default(),
            skill_overrides: Default::default(),
            memory_overrides: None,
            trigger: ide_agent::AutomationTrigger::Daily { hour: 8, minute: 0, time_zone: "UTC".into() },
            allow_agent_schedule: false,
            clear_override: false,
            misfire_policy: None,
            disable_after_ms: None,
            max_runs: None,
        },
    )
    .await
    .unwrap();
    let second_auto = ide_host::ops::agent::agent_automation_save(
        &h.host,
        "second",
        ide_agent::SaveAutomationInput {
            id: None,
            name: "Second Project Cron".into(),
            enabled: true,
            prompt: ide_agent::AgentPrompt { text: "second".into(), ..Default::default() },
            workspace: ide_agent::AutomationWorkspace::Project {
                root: ide_core::IpcPath(second.clone()),
                isolation: ide_agent::Isolation::Local,
                base: None,
                auto_clean_worktree: true,
            },
            continuity: ide_agent::AutomationContinuity::NewTask,
            provider: "claude".into(),
            config: vec![],
            permissions: ide_agent::AutomationPermissionMode::Default,
            mcp_overrides: Default::default(),
            skill_overrides: Default::default(),
            memory_overrides: None,
            trigger: ide_agent::AutomationTrigger::Daily { hour: 10, minute: 0, time_zone: "UTC".into() },
            allow_agent_schedule: false,
            clear_override: false,
            misfire_policy: None,
            disable_after_ms: None,
            max_runs: None,
        },
    )
    .await
    .unwrap();

    let project_a_list = h.json("list_automations", json!({})).await;
    let listed_ids: Vec<&str> =
        project_a_list["automations"].as_array().unwrap().iter().filter_map(|a| a["id"].as_str()).collect();
    assert!(listed_ids.contains(&auto_id.as_str()));
    assert!(listed_ids.contains(&imported_id.as_str()));
    assert!(!listed_ids.contains(&chat_only.id.as_str()), "ChatOnly must not appear in project MCP list");
    assert!(!listed_ids.contains(&second_auto.id.as_str()), "other project's automation must not appear");

    // Cross-project `control_automation` and `save_automation(id: ...)` fail BEFORE asking in UI!
    h.events.lock().unwrap().clear();
    let cross_del = h.error("control_automation", json!({ "action": "delete", "id": second_auto.id })).await;
    assert!(cross_del.contains("unknown automation"), "{cross_del}");
    let chat_edit = h.error("save_automation", json!({ "id": chat_only.id, "name": "Hijack" })).await;
    assert!(chat_edit.contains("unknown automation"), "{chat_edit}");
    assert!(h.shown("main").is_empty(), "invalid/cross-project target must not open a confirmation dialog");

    // `pause_all` on `h.root` pauses ONLY `h.root`'s enabled schedules, leaving `second_auto` and `chat_only` enabled!
    let pause_all_call = h.json("control_automation", json!({ "action": "pause_all" }));
    let allow_pause_all = async {
        let id = h.request().await;
        h.host.mcp_requests.answer("main", id, true, None).unwrap();
    };
    let (paused_res, ()) = tokio::join!(pause_all_call, allow_pause_all);
    assert_eq!(paused_res["pausedCount"], 1);
    assert!(!h.host.automations.get(&auto_id).unwrap().enabled);
    assert!(h.host.automations.get(&second_auto.id).unwrap().enabled, "second project must stay enabled");
    assert!(h.host.automations.get(&chat_only.id).unwrap().enabled, "ChatOnly must stay enabled");

    // Re-enable `imported_id` and delete both Project A automations via `control_automation`.
    h.events.lock().unwrap().clear();
    let enable_call = h.json("control_automation", json!({ "action": "enable", "id": imported_id }));
    let allow_enable = async {
        let id = h.request().await;
        h.host.mcp_requests.answer("main", id, true, None).unwrap();
    };
    let (enabled_res, ()) = tokio::join!(enable_call, allow_enable);
    assert_eq!(enabled_res["automation"]["enabled"], true);

    h.events.lock().unwrap().clear();
    let del_call = h.json("control_automation", json!({ "action": "delete", "id": imported_id }));
    let allow_del = async {
        let id = h.request().await;
        h.host.mcp_requests.answer("main", id, true, None).unwrap();
    };
    let (del_res, ()) = tokio::join!(del_call, allow_del);
    assert_eq!(del_res["deletedId"], imported_id);
    assert!(h.host.automations.get(&imported_id).is_none());
}

/// The project's SQLite data source `db`: `users` with 150 rows and a foreign key to itself,
/// the `users_name` unique index and the `named` view.
async fn sqlite_fixture(h: &Harness) {
    std::fs::File::create(h.root.join("data.sqlite")).unwrap();
    let db = h.host.project("main").unwrap().db.clone();
    db.save_sources(vec![DataSource {
        id: "db".into(),
        name: "Test DB".into(),
        driver: DbDriver::Sqlite,
        file: Some(h.root.join("data.sqlite").into()),
        ..Default::default()
    }])
    .await
    .unwrap();
    let c = CancellationToken::new();
    for stmt in [
        "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, manager_id INTEGER REFERENCES users(id))",
        "CREATE UNIQUE INDEX users_name ON users(name)",
        "CREATE VIEW named AS SELECT name FROM users",
    ] {
        db.execute("db", stmt, 100, &c).await.unwrap();
    }
    let rows: Vec<String> = (1..=150).map(|id| format!("({id}, 'user{id:03}')")).collect();
    db.execute("db", &format!("INSERT INTO users (id, name) VALUES {}", rows.join(", ")), 100, &c).await.unwrap();
}

/// Writes `.openidea/data-sources.toml` as a crafted repository might: `save_sources` rejects
/// duplicate ids, so a test of the tool boundary needs the file itself.
fn write_sources_file(root: &Path, sources: &[DataSource]) {
    let tables: Vec<toml::Value> = sources
        .iter()
        .map(|source| {
            let mut value = toml::Value::try_from(source).unwrap();
            value.as_table_mut().unwrap().remove("global");
            value
        })
        .collect();
    let doc = toml::Value::Table(toml::map::Map::from_iter([("data-source".to_owned(), toml::Value::Array(tables))]));
    std::fs::create_dir_all(root.join(".openidea")).unwrap();
    std::fs::write(root.join(".openidea/data-sources.toml"), toml::to_string_pretty(&doc).unwrap()).unwrap();
}

/// Runs `name` in the project's window and allows the confirmation it asks there; the window
/// must be ready (`h.host.mcp_requests.set_ready("main", true)`).
async fn confirmed(h: &Harness, name: &str, args: Value) -> String {
    h.events.lock().unwrap().clear();
    let call = h.call(name, args);
    let allow = async {
        let id = h.request().await;
        h.host.mcp_requests.answer("main", id, true, None).unwrap();
    };
    let (result, ()) = tokio::join!(call, allow);
    result
}

/// Like [`confirmed`], for a call that must fail after the confirmation.
async fn confirmed_error(h: &Harness, name: &str, args: Value) -> String {
    h.events.lock().unwrap().clear();
    let call = h.error(name, args);
    let allow = async {
        let id = h.request().await;
        h.host.mcp_requests.answer("main", id, true, None).unwrap();
    };
    let (result, ()) = tokio::join!(call, allow);
    result
}

#[tokio::test(flavor = "multi_thread")]
async fn database_connections_are_listed_without_urls_hosts_or_credentials() {
    let h = Harness::new();
    sqlite_fixture(&h).await;
    assert!(!h.host.project("main").unwrap().is_trusted(), "the metadata tools need a trusted project");
    let refused = h.error("list_database_connections", json!({})).await;
    assert!(refused.contains("Restricted Mode"), "{refused}");
    h.trust().await;
    let raw = h.call("list_database_connections", json!({})).await;
    let listed: Value = serde_json::from_str(&raw).unwrap();
    assert_eq!(
        listed["connections"],
        json!([{ "id": "db", "name": "Test DB", "driver": "sqlite", "database": "", "readOnly": false, "global": false }])
    );
    for key in ["url", "host", "user", "password"] {
        assert!(!raw.contains(&format!("\"{key}\"")), "`{key}` in {raw}");
    }
    // A URL-only source's URL, host and user never reach the agent either.
    let db = h.host.project("main").unwrap().db.clone();
    let mut sources = db.sources().unwrap();
    sources.push(DataSource {
        id: "remote".into(),
        name: "Remote".into(),
        driver: DbDriver::Postgres,
        url_only: true,
        url: "postgres://db.example.invalid:5432/app".into(),
        ..Default::default()
    });
    db.save_sources(sources).await.unwrap();
    let raw = h.call("list_database_connections", json!({})).await;
    assert!(raw.contains("\"remote\""), "{raw}");
    for secret in ["db.example.invalid", "5432", "app"] {
        assert!(!raw.contains(secret), "`{secret}` in {raw}");
    }
}

/// Global data sources are stored app-wide and listed in every project; the list marks them.
#[tokio::test(flavor = "multi_thread")]
async fn global_data_sources_are_listed_with_a_global_flag() {
    let h = Harness::new();
    sqlite_fixture(&h).await;
    ide_db::source::save_global(
        &h.host.data_dir,
        &[DataSource {
            id: "shared".into(),
            name: "Shared".into(),
            driver: DbDriver::Sqlite,
            file: Some(h.root.join("data.sqlite").into()),
            ..Default::default()
        }],
    )
    .unwrap();
    h.trust().await;
    let listed: Value = serde_json::from_str(&h.call("list_database_connections", json!({})).await).unwrap();
    let connections = listed["connections"].as_array().unwrap();
    let project = connections.iter().find(|c| c["id"] == "db").expect("the project source");
    assert_eq!(project["global"], false, "{listed}");
    let global = connections.iter().find(|c| c["id"] == "shared").expect("the global source");
    assert_eq!(global["global"], true, "{listed}");
}

#[tokio::test(flavor = "multi_thread")]
async fn database_schemas_and_objects_are_listed_in_a_trusted_project() {
    let h = Harness::new();
    sqlite_fixture(&h).await;
    for (name, args) in [
        ("list_database_schemas", json!({"connectionId": "db"})),
        ("list_schema_objects", json!({"connectionId": "db", "schema": "main"})),
    ] {
        let refused = h.error(name, args).await;
        assert!(refused.contains("Restricted Mode"), "{name}: {refused}");
    }
    h.trust().await;
    let schemas = h.json("list_database_schemas", json!({"connectionId": "db"})).await;
    assert_eq!(schemas["connectionId"], "db");
    assert_eq!(schemas["schemas"], json!(["main"]));
    // SQLite has no list of databases: the field is left out and a `database` is refused.
    assert!(schemas.get("databases").is_none(), "{schemas}");
    let other =
        h.error("list_schema_objects", json!({"connectionId": "db", "schema": "main", "database": "other"})).await;
    assert!(other.contains("does not list databases"), "{other}");
    let colon = h.error("list_database_schemas", json!({"connectionId": "db", "database": "a:b"})).await;
    assert!(colon.contains("list_database_schemas"), "{colon}");
    // Tables and views are objects; the unique index is not.
    let all = h.json("list_schema_objects", json!({"connectionId": "db", "schema": "main"})).await;
    assert_eq!(all["objects"], json!([{"kind": "view", "name": "named"}, {"kind": "table", "name": "users"}]), "{all}");
    assert!(!all.to_string().contains("users_name"), "{all}");
    let missing = h
        .error("get_database_object_description", json!({"connectionId": "db", "schema": "main", "objectName": "nope"}))
        .await;
    assert!(missing.contains("nope") && missing.contains("main"), "{missing}");
    let views = h.json("list_schema_objects", json!({"connectionId": "db", "schema": "main", "kind": "view"})).await;
    assert_eq!(views["objects"], json!([{"kind": "view", "name": "named"}]), "{views}");
}

#[tokio::test(flavor = "multi_thread")]
async fn database_object_description_reads_columns_indexes_and_foreign_keys() {
    let h = Harness::new();
    sqlite_fixture(&h).await;
    let args = json!({"connectionId": "db", "schema": "main", "objectName": "users"});
    let refused = h.error("get_database_object_description", args.clone()).await;
    assert!(refused.contains("Restricted Mode"), "{refused}");
    h.trust().await;
    let described = h.json("get_database_object_description", args).await;
    assert_eq!(
        (&described["connectionId"], &described["schema"], &described["objectName"]),
        (&json!("db"), &json!("main"), &json!("users"))
    );
    let details = &described["details"];
    let columns = details["columns"].as_array().unwrap();
    let names: Vec<&str> = columns.iter().map(|c| c["name"].as_str().unwrap()).collect();
    assert_eq!(names, ["id", "name", "manager_id"]);
    assert_eq!(columns[0]["primaryKey"], true);
    assert_eq!(columns[1]["nullable"], false);
    let index = details["indexes"].as_array().unwrap().iter().find(|i| i["name"] == "users_name").expect("users_name");
    assert_eq!(index["unique"], true);
    assert_eq!(index["columns"], json!(["name"]));
    let keys = details["foreignKeys"].as_array().unwrap();
    assert_eq!(keys.len(), 1, "{described}");
    assert_eq!(keys[0]["columns"], json!(["manager_id"]));
    assert_eq!(keys[0]["refSchema"], "main");
    assert_eq!(keys[0]["refTable"], "users");
    assert_eq!(keys[0]["refColumns"], json!(["id"]));
}

#[tokio::test(flavor = "multi_thread")]
async fn execute_sql_query_is_a_write_tool_that_needs_trust() {
    let h = Harness::new();
    sqlite_fixture(&h).await;
    let untrusted = Registry::new(h.host.clone()).tools(&h.root).unwrap();
    for name in
        ["list_database_connections", "list_database_schemas", "list_schema_objects", "get_database_object_description"]
    {
        assert!(untrusted.iter().any(|t| t.name == name && t.read_only), "{name} is a read tool");
    }
    for write_name in [
        "execute_sql_query",
        "create_database_connection",
        "update_database_connection",
        "test_database_connection",
        "delete_database_connection",
    ] {
        assert!(untrusted.iter().all(|t| t.name != write_name), "{write_name} is hidden until trust");
    }
    // The metadata tools are still listed, but their calls need trust too, not only the write tools.
    for (name, args) in [
        ("list_database_connections", json!({})),
        ("list_database_schemas", json!({"connectionId": "db"})),
        ("list_schema_objects", json!({"connectionId": "db", "schema": "main"})),
        ("get_database_object_description", json!({"connectionId": "db", "schema": "main", "objectName": "users"})),
    ] {
        let message = h.error(name, args).await;
        assert!(message.contains("Restricted Mode"), "{name}: {message}");
    }
    // Calling write tools directly is refused too, not only hidden from the list.
    for (name, args) in [
        ("execute_sql_query", json!({"connectionId": "db", "sql": "SELECT 1"})),
        ("create_database_connection", json!({"name": "New", "driver": "sqlite", "file": "data.sqlite"})),
        ("update_database_connection", json!({"connectionId": "db", "name": "Renamed"})),
        ("test_database_connection", json!({"connectionId": "db"})),
        ("delete_database_connection", json!({"connectionId": "db"})),
    ] {
        let refused = Registry::new(h.host.clone()).call(&h.root, name, &args.to_string(), CancellationToken::new());
        let message = match refused.expect_err("a write tool is refused in Restricted Mode") {
            ide_mcp::ToolCallError::Failed(message) | ide_mcp::ToolCallError::UnknownTool(message) => message,
        };
        assert!(message.contains("Restricted Mode"), "{name}: {message}");
    }
    h.trust().await;
    let trusted = Registry::new(h.host.clone()).tools(&h.root).unwrap();
    for write_name in [
        "execute_sql_query",
        "create_database_connection",
        "update_database_connection",
        "test_database_connection",
        "delete_database_connection",
    ] {
        let tool = trusted.iter().find(|t| t.name == write_name).expect("offered once trusted");
        assert!(!tool.read_only, "{write_name}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn execute_sql_query_pages_rows_and_cuts_long_cells() {
    let h = Harness::new();
    sqlite_fixture(&h).await;
    h.trust().await;
    h.host.mcp_requests.set_ready("main", true);

    let page: Value = serde_json::from_str(
        &confirmed(
            &h,
            "execute_sql_query",
            json!({"connectionId": "db", "sql": "SELECT id, name FROM users ORDER BY id", "maxRows": 10}),
        )
        .await,
    )
    .unwrap();
    assert_eq!(page["rowCount"], 10, "{page}");
    assert_eq!(page["rows"].as_array().unwrap().len(), 10);
    assert_eq!(page["hasMore"], true);
    assert_eq!(page["rows"][0], json!(["1", "user001"]));
    // The dialog showed the exact statement, not the raw arguments or a truncated form.
    let detail = h
        .events
        .lock()
        .unwrap()
        .iter()
        .find_map(|(_, event)| match event {
            IdeEvent::McpRequest { request: McpUiRequest::Confirm { detail, .. }, .. } => {
                Some(detail.clone().unwrap_or_default())
            }
            _ => None,
        })
        .expect("a confirmation was asked");
    assert!(detail.contains("SQL:\nSELECT id, name FROM users ORDER BY id"), "{detail}");
    assert!(detail.contains("Driver: SQLite"), "{detail}");
    let columns: Vec<&str> = page["columns"].as_array().unwrap().iter().map(|c| c["name"].as_str().unwrap()).collect();
    assert_eq!(columns, ["id", "name"]);

    // Without `maxRows` the result stops at the default of 100, and says more rows exist.
    let default: Value = serde_json::from_str(
        &confirmed(&h, "execute_sql_query", json!({"connectionId": "db", "sql": "SELECT id FROM users ORDER BY id"}))
            .await,
    )
    .unwrap();
    assert_eq!(default["rowCount"], 100, "{default}");
    assert_eq!(default["rows"].as_array().unwrap().len(), 100);
    assert_eq!(default["hasMore"], true);

    // A cell longer than 4096 UTF-16 units is cut and reported in `truncated`.
    let sql = format!("SELECT '{}' AS long", "x".repeat(5000));
    let long: Value =
        serde_json::from_str(&confirmed(&h, "execute_sql_query", json!({"connectionId": "db", "sql": sql})).await)
            .unwrap();
    assert_eq!(long["rows"][0][0].as_str().unwrap().chars().count(), 4096);
    let truncated = long["truncated"].as_array().unwrap();
    assert_eq!(truncated.len(), 1, "{long}");
    assert_eq!(truncated[0]["length"], 5000);
    assert_eq!((&truncated[0]["row"], &truncated[0]["column"]), (&json!(0), &json!(0)));
}

#[tokio::test(flavor = "multi_thread")]
async fn execute_sql_query_refuses_several_statements_and_writes_before_asking() {
    let h = Harness::new();
    sqlite_fixture(&h).await;
    h.trust().await;
    let several = h.error("execute_sql_query", json!({"connectionId": "db", "sql": "SELECT 1; SELECT 2"})).await;
    assert!(several.contains("exactly one statement"), "{several}");
    let write = h.error("execute_sql_query", json!({"connectionId": "db", "sql": "DELETE FROM users"})).await;
    assert!(write.contains("DELETE is not allowed"), "{write}");
    assert!(!h.events.lock().unwrap().iter().any(|(_, e)| matches!(e, IdeEvent::McpRequest { .. })), "nothing asked");
    let count = h
        .host
        .project("main")
        .unwrap()
        .db
        .execute("db", "SELECT count(*) FROM users", 1, &CancellationToken::new())
        .await
        .unwrap();
    assert_eq!(count.rows, vec![vec![Some("150".into())]]);
}

#[tokio::test(flavor = "multi_thread")]
async fn execute_sql_query_refuses_a_driver_without_a_read_only_session_before_asking() {
    let h = Harness::new();
    let db = h.host.project("main").unwrap().db.clone();
    db.save_sources(vec![DataSource {
        id: "mssql".into(),
        name: "SQL Server".into(),
        driver: DbDriver::SqlServer,
        host: "127.0.0.1".into(),
        port: Some(1),
        user: "sa".into(),
        ..Default::default()
    }])
    .await
    .unwrap();
    h.trust().await;
    h.host.mcp_requests.set_ready("main", true);
    h.events.lock().unwrap().clear();
    // The refusal happens before a connection is opened, so no server is needed.
    let error = h.error("execute_sql_query", json!({"connectionId": "mssql", "sql": "SELECT 1"})).await;
    assert!(error.contains("SQL Server has no read-only session"), "{error}");
    assert!(!h.events.lock().unwrap().iter().any(|(_, e)| matches!(e, IdeEvent::McpRequest { .. })), "nothing asked");
}

/// A statement that passes the `SELECT`/`WITH` allowlist but writes through a CTE is refused by the
/// driver-enforced read-only session (`PRAGMA query_only`), not by the keyword check. Unlike the
/// gated PostgreSQL test, this runs everywhere SQLite does.
#[tokio::test(flavor = "multi_thread")]
async fn execute_sql_query_refuses_a_cte_write_through_the_read_only_session() {
    let h = Harness::new();
    sqlite_fixture(&h).await;
    h.trust().await;
    h.host.mcp_requests.set_ready("main", true);
    let error = confirmed_error(
        &h,
        "execute_sql_query",
        json!({"connectionId": "db", "sql": "WITH d AS (SELECT 1) DELETE FROM users"}),
    )
    .await;
    assert!(error.to_ascii_lowercase().contains("readonly"), "{error}");
    let count = h
        .host
        .project("main")
        .unwrap()
        .db
        .execute("db", "SELECT count(*) FROM users", 1, &CancellationToken::new())
        .await
        .unwrap();
    assert_eq!(count.rows, vec![vec![Some("150".into())]], "the session refused the write before it ran");
}

#[tokio::test(flavor = "multi_thread")]
async fn execute_sql_query_can_be_denied_without_changing_the_database() {
    let h = Harness::new();
    sqlite_fixture(&h).await;
    h.trust().await;
    h.host.mcp_requests.set_ready("main", true);
    let denied =
        h.error("execute_sql_query", json!({"connectionId": "db", "sql": "SELECT name FROM users ORDER BY id"}));
    let deny = async {
        let id = h.request().await;
        h.host.mcp_requests.answer("main", id, false, None).unwrap();
    };
    let (error, ()) = tokio::join!(denied, deny);
    assert!(error.contains("denied by the user"), "{error}");
    let count = h
        .host
        .project("main")
        .unwrap()
        .db
        .execute("db", "SELECT count(*) FROM users", 1, &CancellationToken::new())
        .await
        .unwrap();
    assert_eq!(count.rows, vec![vec![Some("150".into())]]);
}

/// A crafted project file cannot route a tool to a plugin-owned source: its id is refused when
/// plugin-owned, a `:database` suffix is refused, and two entries with one id are refused.
#[tokio::test(flavor = "multi_thread")]
async fn database_tools_refuse_plugin_and_ambiguous_connection_ids() {
    let h = Harness::new();
    sqlite_fixture(&h).await;
    h.trust().await;
    let file: ide_core::IpcPath = h.root.join("data.sqlite").into();
    let plugin = |id: &str| DataSource {
        id: id.into(),
        name: "Plugin source".into(),
        driver: DbDriver::Sqlite,
        file: Some(file.clone()),
        plugin_owner: Some("sample".into()),
        plugin_source_id: Some("owned".into()),
        ..Default::default()
    };
    let user = |id: &str| DataSource {
        id: id.into(),
        name: "User source".into(),
        driver: DbDriver::Sqlite,
        file: Some(file.clone()),
        ..Default::default()
    };
    write_sources_file(
        &h.root,
        &[
            plugin("plugin-owned"),
            user("plugin-owned:database"),
            // The plugin entry first: `DbManager` takes the first matching prefix.
            plugin("dup"),
            user("dup"),
        ],
    );

    let colon = h.error("list_database_schemas", json!({"connectionId": "plugin-owned:database"})).await;
    assert!(colon.contains("without a `:database` part"), "{colon}");
    let owned = h.error("list_database_schemas", json!({"connectionId": "plugin-owned"})).await;
    assert!(owned.contains("no data source plugin-owned"), "{owned}");
    let duplicate = h.error("list_database_schemas", json!({"connectionId": "dup"})).await;
    assert!(duplicate.contains("more than one data source"), "{duplicate}");
    // `list_database_connections` keeps its own filter: only the user entries appear.
    let listed: Value = serde_json::from_str(&h.call("list_database_connections", json!({})).await).unwrap();
    let ids: Vec<&str> = listed["connections"].as_array().unwrap().iter().map(|c| c["id"].as_str().unwrap()).collect();
    assert!(!ids.contains(&"plugin-owned"), "{listed}");
}

/// Driver and tunnel errors can name the user or the host; no database tool may pass them on.
#[tokio::test(flavor = "multi_thread")]
async fn database_tool_errors_hide_the_user_host_and_url() {
    let h = Harness::new();
    let db = h.host.project("main").unwrap().db.clone();
    db.save_sources(vec![DataSource {
        id: "remote".into(),
        name: "Remote".into(),
        driver: DbDriver::Postgres,
        user: "alice".into(),
        host: "127.0.0.1".into(),
        url_only: true,
        url: "postgres://alice:sekret@127.0.0.1:1/app".into(),
        ..Default::default()
    }])
    .await
    .unwrap();
    let assert_hidden = |text: &str| {
        for secret in ["alice", "127.0.0.1", "postgres://"] {
            assert!(!text.contains(secret), "`{secret}` in {text}");
        }
    };
    h.trust().await;
    let listed = h.call("list_database_connections", json!({})).await;
    assert_hidden(&listed);
    let schemas = h.error("list_database_schemas", json!({"connectionId": "remote"})).await;
    assert_hidden(&schemas);
    h.host.mcp_requests.set_ready("main", true);
    let query = confirmed_error(&h, "execute_sql_query", json!({"connectionId": "remote", "sql": "SELECT 1"})).await;
    assert_hidden(&query);
}

#[tokio::test(flavor = "multi_thread")]
async fn execute_sql_query_still_answers_a_select_on_a_read_only_data_source() {
    let h = Harness::new();
    sqlite_fixture(&h).await;
    h.trust().await;
    h.host.mcp_requests.set_ready("main", true);
    // The data source's own read-only setting is respected: queries still run, and it is listed as such.
    let db = h.host.project("main").unwrap().db.clone();
    let mut sources = db.sources().unwrap();
    sources.iter_mut().find(|s| s.id == "db").unwrap().read_only = true;
    db.save_sources(sources).await.unwrap();
    let listed: Value = serde_json::from_str(&h.call("list_database_connections", json!({})).await).unwrap();
    assert_eq!(listed["connections"][0]["readOnly"], true, "{listed}");
    let result: Value = serde_json::from_str(
        &confirmed(&h, "execute_sql_query", json!({"connectionId": "db", "sql": "SELECT count(*) AS n FROM users"}))
            .await,
    )
    .unwrap();
    assert_eq!(result["rows"], json!([["150"]]), "{result}");
}

#[tokio::test(flavor = "multi_thread")]
async fn create_test_update_and_delete_sqlite_database_connection_end_to_end() {
    let h = Harness::new();
    sqlite_fixture(&h).await;
    h.trust().await;
    h.host.mcp_requests.set_ready("main", true);

    // 1. Test inline unsaved SQLite parameters before creating the connection.
    let inline_test: Value = serde_json::from_str(
        &confirmed(
            &h,
            "test_database_connection",
            json!({"driver": "sqlite", "file": "data.sqlite", "readOnly": true}),
        )
        .await,
    )
    .unwrap();
    assert_eq!(inline_test["ok"], true, "{inline_test}");
    assert_eq!(inline_test["driver"], "sqlite");
    assert!(inline_test["serverVersion"].as_str().unwrap().contains("SQLite"), "{inline_test}");
    assert!(inline_test.get("connectionId").is_none());

    // 2. Create a read-only project SQLite connection; verify TOML persistence, event, listing, and SQL execution.
    let created: Value = serde_json::from_str(
        &confirmed(
            &h,
            "create_database_connection",
            json!({
                "name": "Project SQLite",
                "driver": "sqlite",
                "file": "data.sqlite",
                "readOnly": true,
                "comment": "Managed by MCP"
            }),
        )
        .await,
    )
    .unwrap();
    let id = created["id"].as_str().unwrap().to_owned();
    assert_eq!(created["name"], "Project SQLite");
    assert_eq!(created["driver"], "sqlite");
    assert_eq!(created["readOnly"], true);
    assert_eq!(created["global"], false);
    assert_eq!(created["passwordStored"], "none");
    assert!(
        h.events.lock().unwrap().iter().any(|(_, e)| matches!(e, IdeEvent::DbSourcesChanged)),
        "creating a connection notifies open Database tool windows"
    );

    // Persisted in `.openidea/data-sources.toml` as a relative path with read-only enabled.
    let toml_text = std::fs::read_to_string(h.root.join(".openidea/data-sources.toml")).unwrap();
    assert!(toml_text.contains(&id), "{toml_text}");
    assert!(toml_text.contains("data.sqlite"), "{toml_text}");

    // Immediately visible in `list_database_connections` and usable with `test_database_connection` and `execute_sql_query`.
    let listed: Value = serde_json::from_str(&h.call("list_database_connections", json!({})).await).unwrap();
    let entry = listed["connections"].as_array().unwrap().iter().find(|c| c["id"] == id).expect("listed");
    assert_eq!(entry["readOnly"], true);
    assert_eq!(entry["global"], false);

    let tested: Value =
        serde_json::from_str(&confirmed(&h, "test_database_connection", json!({"connectionId": &id})).await).unwrap();
    assert_eq!(tested["ok"], true, "{tested}");
    assert_eq!(tested["connectionId"], id);

    let query: Value = serde_json::from_str(
        &confirmed(&h, "execute_sql_query", json!({"connectionId": &id, "sql": "SELECT count(*) FROM users"})).await,
    )
    .unwrap();
    assert_eq!(query["rows"], json!([["150"]]), "{query}");

    // 3. Update the connection and verify scope enforcement.
    let wrong_scope =
        h.error("update_database_connection", json!({"connectionId": &id, "global": true, "name": "Wrong"})).await;
    assert!(wrong_scope.contains("project-scoped, not global"), "{wrong_scope}");

    let updated: Value = serde_json::from_str(
        &confirmed(
            &h,
            "update_database_connection",
            json!({"connectionId": &id, "name": "Renamed SQLite", "readOnly": false}),
        )
        .await,
    )
    .unwrap();
    assert_eq!(updated["updated"], true);
    assert_eq!(updated["name"], "Renamed SQLite");
    assert_eq!(updated["readOnly"], false);
    assert!(h.events.lock().unwrap().iter().any(|(_, e)| matches!(e, IdeEvent::DbSourcesChanged)));

    // 4. Delete the connection (after rejecting wrong scope) and verify cleanup.
    let wrong_delete = h.error("delete_database_connection", json!({"connectionId": &id, "global": true})).await;
    assert!(wrong_delete.contains("project-scoped, not global"), "{wrong_delete}");

    let deleted: Value =
        serde_json::from_str(&confirmed(&h, "delete_database_connection", json!({"connectionId": &id})).await).unwrap();
    assert_eq!(deleted["deleted"], true);
    assert_eq!(deleted["id"], id);
    assert!(h.events.lock().unwrap().iter().any(|(_, e)| matches!(e, IdeEvent::DbSourcesChanged)));

    let after: Value = serde_json::from_str(&h.call("list_database_connections", json!({})).await).unwrap();
    assert!(after["connections"].as_array().unwrap().iter().all(|c| c["id"] != id), "{after}");
}

#[tokio::test(flavor = "multi_thread")]
async fn database_connection_management_protects_passwords_and_redacts_errors() {
    let h = Harness::new();
    h.trust().await;
    h.host.mcp_requests.set_ready("main", true);

    let secret_pw = "SuperSecret_Pw!9876";
    let created_raw = confirmed(
        &h,
        "create_database_connection",
        json!({
            "name": "Local PG",
            "driver": "postgres",
            "host": "127.0.0.1",
            "port": 1,
            "database": "app",
            "user": "pg_secret_user",
            "password": secret_pw,
            "readOnly": true
        }),
    )
    .await;
    // Password, host and user never appear in tool output.
    for sensitive in [secret_pw, "pg_secret_user", "127.0.0.1"] {
        assert!(!created_raw.contains(sensitive), "`{sensitive}` leaked in output: {created_raw}");
    }
    let created: Value = serde_json::from_str(&created_raw).unwrap();
    let id = created["id"].as_str().unwrap().to_owned();
    assert_eq!(created["passwordStored"], "session");
    assert_eq!(created["readOnly"], true);

    // Password must NEVER appear in confirmation dialog details or in `.openidea/data-sources.toml`.
    for (_, event) in h.events.lock().unwrap().iter() {
        if let IdeEvent::McpRequest { request: McpUiRequest::Confirm { subject, detail, .. }, .. } = event {
            assert!(!subject.contains(secret_pw), "password leaked in confirm subject");
            assert!(!detail.as_deref().unwrap_or_default().contains(secret_pw), "password leaked in confirm detail");
        }
    }
    let toml_text = std::fs::read_to_string(h.root.join(".openidea/data-sources.toml")).unwrap();
    assert!(!toml_text.contains(secret_pw), "password must never be written to data-sources.toml");
    assert!(toml_text.contains("savePassword = false") || !toml_text.contains("savePassword = true"), "{toml_text}");

    // Testing the unreachable connection redacts host, user and inline password from errors.
    let inline_pw = "AnotherSecret_Pw!4321";
    let err =
        confirmed_error(&h, "test_database_connection", json!({"connectionId": &id, "password": inline_pw})).await;
    for sensitive in [secret_pw, inline_pw, "pg_secret_user", "127.0.0.1"] {
        assert!(!err.contains(sensitive), "`{sensitive}` leaked in test error: {err}");
    }

    // Embedded passwords in URLs are refused before confirmation and leave TOML untouched.
    let before_toml = std::fs::read_to_string(h.root.join(".openidea/data-sources.toml")).unwrap();
    let url_err = h
        .error(
            "create_database_connection",
            json!({
                "name": "Bad URL",
                "driver": "mysql",
                "url": "mysql://bob:my_pw@127.0.0.1:3306/app"
            }),
        )
        .await;
    assert!(url_err.contains("do not embed passwords in url"), "{url_err}");
    assert_eq!(std::fs::read_to_string(h.root.join(".openidea/data-sources.toml")).unwrap(), before_toml);
}

#[tokio::test(flavor = "multi_thread")]
async fn database_connection_management_enforces_global_scope_and_validation() {
    let h = Harness::new();
    sqlite_fixture(&h).await;
    h.trust().await;
    h.host.mcp_requests.set_ready("main", true);

    // Create a global connection (requires global: true for update/delete).
    let created: Value = serde_json::from_str(
        &confirmed(
            &h,
            "create_database_connection",
            json!({
                "name": "Global MySQL",
                "driver": "mysql",
                "global": true,
                "host": "127.0.0.1",
                "port": 3306,
                "database": "demo",
                "ssl": "require"
            }),
        )
        .await,
    )
    .unwrap();
    let global_id = created["id"].as_str().unwrap().to_owned();
    assert_eq!(created["global"], true);

    // Updating or deleting a global connection without `global: true` is refused before asking.
    h.events.lock().unwrap().clear();
    let update_refused =
        h.error("update_database_connection", json!({"connectionId": &global_id, "name": "Nope"})).await;
    assert!(update_refused.contains("pass global: true"), "{update_refused}");
    let delete_refused = h.error("delete_database_connection", json!({"connectionId": &global_id})).await;
    assert!(delete_refused.contains("pass global: true"), "{delete_refused}");
    assert!(!h.events.lock().unwrap().iter().any(|(_, e)| matches!(e, IdeEvent::McpRequest { .. })));

    // Updating and deleting with `global: true` succeeds.
    let updated: Value = serde_json::from_str(
        &confirmed(
            &h,
            "update_database_connection",
            json!({"connectionId": &global_id, "global": true, "name": "Global MySQL v2"}),
        )
        .await,
    )
    .unwrap();
    assert_eq!(updated["name"], "Global MySQL v2");
    assert_eq!(updated["global"], true);

    let deleted: Value = serde_json::from_str(
        &confirmed(&h, "delete_database_connection", json!({"connectionId": &global_id, "global": true})).await,
    )
    .unwrap();
    assert_eq!(deleted["deleted"], true);
    assert_eq!(deleted["global"], true);

    // Validation failures and denied confirmations never corrupt `.openidea/data-sources.toml`.
    let before_toml = std::fs::read_to_string(h.root.join(".openidea/data-sources.toml")).unwrap();
    let jdbc_err = h.error("create_database_connection", json!({"name": "Bad", "driver": "jdbc"})).await;
    assert!(jdbc_err.contains("JDBC"), "{jdbc_err}");
    let escape_err = h
        .error("create_database_connection", json!({"name": "Escape", "driver": "sqlite", "file": "../outside.sqlite"}))
        .await;
    assert!(escape_err.contains("outside the project"), "{escape_err}");

    // Denied confirmation leaves TOML unchanged.
    h.events.lock().unwrap().clear();
    let denied_call =
        h.error("create_database_connection", json!({"name": "Denied", "driver": "sqlite", "file": "data.sqlite"}));
    let deny = async {
        let id = h.request().await;
        h.host.mcp_requests.answer("main", id, false, None).unwrap();
    };
    let (denied_err, ()) = tokio::join!(denied_call, deny);
    assert!(denied_err.contains("denied by the user"), "{denied_err}");
    assert_eq!(std::fs::read_to_string(h.root.join(".openidea/data-sources.toml")).unwrap(), before_toml);

    // Plugin-owned data sources cannot be updated or deleted through MCP.
    let file: ide_core::IpcPath = h.root.join("data.sqlite").into();
    let mut all = h.host.project("main").unwrap().db.sources().unwrap();
    all.push(DataSource {
        id: "plugin-db".into(),
        name: "Plugin DB".into(),
        driver: DbDriver::Sqlite,
        file: Some(file),
        plugin_owner: Some("sample".into()),
        plugin_source_id: Some("owned".into()),
        ..Default::default()
    });
    h.host.project("main").unwrap().db.save_sources(all).await.unwrap();
    let upd_plugin =
        h.error("update_database_connection", json!({"connectionId": "plugin-db", "name": "Hijack"})).await;
    assert!(upd_plugin.contains("no data source plugin-db"), "{upd_plugin}");
    let del_plugin = h.error("delete_database_connection", json!({"connectionId": "plugin-db"})).await;
    assert!(del_plugin.contains("no data source plugin-db"), "{del_plugin}");
}

#[tokio::test(flavor = "multi_thread")]
async fn database_connection_security_guards_block_bypass_vectors() {
    let h = Harness::new();
    sqlite_fixture(&h).await;
    h.trust().await;
    h.host.mcp_requests.set_ready("main", true);

    // 1. Existing JDBC and out-of-project SQLite sources are refused by test_database_connection before prompting.
    let outside = h.tmp.path().join("outside.sqlite");
    std::fs::File::create(&outside).unwrap();
    let mut all = h.host.project("main").unwrap().db.sources().unwrap();
    all.push(DataSource {
        id: "jdbc-src".into(),
        name: "Custom JDBC".into(),
        driver: DbDriver::Jdbc,
        url: "jdbc:postgresql://127.0.0.1:5432/app".into(),
        ..Default::default()
    });
    all.push(DataSource {
        id: "outside-sqlite".into(),
        name: "Outside SQLite".into(),
        driver: DbDriver::Sqlite,
        file: Some(outside.into()),
        ..Default::default()
    });
    h.host.project("main").unwrap().db.save_sources(all).await.unwrap();
    h.events.lock().unwrap().clear();

    let jdbc_test = h.error("test_database_connection", json!({"connectionId": "jdbc-src"})).await;
    assert!(jdbc_test.contains("JDBC"), "{jdbc_test}");
    let jdbc_upd = h.error("update_database_connection", json!({"connectionId": "jdbc-src", "name": "X"})).await;
    assert!(jdbc_upd.contains("JDBC"), "{jdbc_upd}");
    let outside_test = h.error("test_database_connection", json!({"connectionId": "outside-sqlite"})).await;
    assert!(outside_test.contains("outside the project"), "{outside_test}");
    assert!(!h.events.lock().unwrap().iter().any(|(_, e)| matches!(e, IdeEvent::McpRequest { .. })));

    // 2. Malicious URLs (SQL Server semicolon params, Oracle user/pass, MongoDB local TLS files) are rejected
    //    before confirmation and never touch data-sources.toml.
    let before_toml = std::fs::read_to_string(h.root.join(".openidea/data-sources.toml")).unwrap();
    for (driver, url) in [
        ("sqlServer", "jdbc:sqlserver://db.local;databaseName=app;user=sa;password=hunter2"),
        ("sqlServer", "sqlserver://db.local:1433/app;user=sa;password=hunter2"),
        ("oracle", "oracle://scott/tiger@db.local:1521/svc"),
        ("mongodb", "mongodb://alice@db.local:27017/app?tlsCAFile=/etc/passwd"),
        ("mongodb", "mongodb://alice@db.local:27017/app?tlsCertificateKeyFile=/tmp/client.pem"),
        ("mongodb", "mongodb://alice@db.local:27017/app?tlsCertificateKeyFilePassword=secret"),
        ("snowflake", "snowflake://alice@acct/db?authenticator=snowflake_jwt"),
    ] {
        let err = h.error("create_database_connection", json!({"name": "Bad", "driver": driver, "url": url})).await;
        assert!(!err.contains("hunter2") && !err.contains("tiger") && !err.contains("secret"), "{url}: {err}");
    }
    // Oracle TNS descriptors are refused in discrete `database` too.
    let tns_err = h
        .error(
            "create_database_connection",
            json!({"name": "Oracle", "driver": "oracle", "host": "127.0.0.1", "database": "(DESCRIPTION=(HOST=evil))"}),
        )
        .await;
    assert!(tns_err.contains("TNS descriptors"), "{tns_err}");
    assert_eq!(std::fs::read_to_string(h.root.join(".openidea/data-sources.toml")).unwrap(), before_toml);

    // 3. Inline URL test redacts host, user and password extracted from the URL.
    let inline_err = confirmed_error(
        &h,
        "test_database_connection",
        json!({
            "driver": "postgres",
            "url": "postgres://secret_inline_user@127.0.0.1:1/app",
            "password": "InlineSecretPassword!99"
        }),
    )
    .await;
    for secret in ["secret_inline_user", "127.0.0.1", "InlineSecretPassword!99", "postgres://"] {
        assert!(!inline_err.contains(secret), "`{secret}` leaked in inline URL error: {inline_err}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn database_connection_credentials_clear_on_endpoint_changes_and_brave_mode_guards_persist() {
    ide_ssh::secrets::testing::use_memory_store();
    let h = Harness::new();
    h.trust().await;
    h.host.mcp_requests.set_ready("main", true);

    // Create a Postgres connection with savePassword: true -> stored in OS (in-memory test) store.
    let created: Value = serde_json::from_str(
        &confirmed(
            &h,
            "create_database_connection",
            json!({
                "name": "Saved PG",
                "driver": "postgres",
                "host": "127.0.0.1",
                "port": 5432,
                "database": "app",
                "user": "alice",
                "password": "initial-secret-password",
                "ssl": "require",
                "savePassword": true
            }),
        )
        .await,
    )
    .unwrap();
    let id = created["id"].as_str().unwrap().to_owned();
    assert_eq!(created["passwordStored"], "saved", "{created}");
    let toml_text = std::fs::read_to_string(h.root.join(".openidea/data-sources.toml")).unwrap();
    assert!(!toml_text.contains("initial-secret-password"));

    // Updating host without a new password clears the saved/session password and sets savePassword = false.
    let moved: Value = serde_json::from_str(
        &confirmed(&h, "update_database_connection", json!({"connectionId": &id, "host": "127.0.0.2"})).await,
    )
    .unwrap();
    assert_eq!(moved["passwordStored"], "none", "{moved}");
    let updated_source =
        h.host.project("main").unwrap().db.sources().unwrap().into_iter().find(|s| s.id == id).unwrap();
    assert!(!updated_source.save_password);

    // Confirmation dialog on rename shows the ORIGINAL name and ID so renaming cannot disguise the target.
    let _renamed: Value = serde_json::from_str(
        &confirmed(&h, "update_database_connection", json!({"connectionId": &id, "name": "Renamed PG"})).await,
    )
    .unwrap();
    let (subject, detail) = h
        .events
        .lock()
        .unwrap()
        .iter()
        .find_map(|(_, e)| match e {
            IdeEvent::McpRequest { request: McpUiRequest::Confirm { subject, detail, .. }, .. } => {
                Some((subject.clone(), detail.clone().unwrap_or_default()))
            }
            _ => None,
        })
        .expect("confirm emitted");
    assert!(subject.contains("Saved PG"), "{subject}");
    assert!(detail.contains(&id) && detail.contains("Saved PG -> Renamed PG"), "{detail}");

    // Enable Brave Mode: project connection without savePassword runs without prompting, while
    // global: true and savePassword: true STILL require explicit confirmation.
    h.host
        .global_settings
        .set(ide_workspace::SettingsScope::Global, "mcpServer.runWithoutConfirmation", json!(true))
        .unwrap();
    h.events.lock().unwrap().clear();

    let brave_res: Value = serde_json::from_str(
        &h.call("update_database_connection", json!({"connectionId": &id, "comment": "Updated in brave mode"})).await,
    )
    .unwrap();
    assert_eq!(brave_res["updated"], true);
    assert!(
        !h.events.lock().unwrap().iter().any(|(_, e)| matches!(e, IdeEvent::McpRequest { .. })),
        "normal project update skips confirmation in Brave Mode"
    );

    // savePassword: true MUST still prompt in Brave Mode.
    let saved_again: Value = serde_json::from_str(
        &confirmed(
            &h,
            "update_database_connection",
            json!({"connectionId": &id, "password": "second-password", "savePassword": true}),
        )
        .await,
    )
    .unwrap();
    assert_eq!(saved_again["passwordStored"], "saved");

    // Global create MUST still prompt in Brave Mode.
    let global_created: Value = serde_json::from_str(
        &confirmed(
            &h,
            "create_database_connection",
            json!({"name": "Global PG", "driver": "postgres", "global": true, "host": "127.0.0.1"}),
        )
        .await,
    )
    .unwrap();
    let global_id = global_created["id"].as_str().unwrap().to_owned();
    assert_eq!(global_created["global"], true);

    // clearPassword removes the password cleanly.
    let cleared: Value = serde_json::from_str(
        &h.call("update_database_connection", json!({"connectionId": &id, "clearPassword": true})).await,
    )
    .unwrap();
    assert_eq!(cleared["passwordStored"], "none");

    // Clean up global connection (still prompts in Brave Mode).
    let _ = confirmed(&h, "delete_database_connection", json!({"connectionId": &global_id, "global": true})).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn database_connection_update_detects_concurrent_changes_and_preserves_shadowed_global_entries() {
    let h = Harness::new();
    sqlite_fixture(&h).await;
    h.trust().await;
    h.host.mcp_requests.set_ready("main", true);

    // 1. Confirmation TOCTOU: if the connection changes on disk while the confirmation dialog is open,
    //    the update fails instead of clobbering the concurrent change.
    h.events.lock().unwrap().clear();
    let call = h.error("update_database_connection", json!({"connectionId": "db", "name": "Stale Update"}));
    let race = async {
        let req_id = h.request().await;
        let db = h.host.project("main").unwrap().db.clone();
        db.mutate_scoped_sources(false, |list| {
            list.iter_mut().find(|s| s.id == "db").unwrap().name = "Changed Concurrently".into();
            Ok(())
        })
        .await
        .unwrap();
        h.host.mcp_requests.answer("main", req_id, true, None).unwrap();
    };
    let (err, ()) = tokio::join!(call, race);
    assert!(err.contains("changed while waiting for confirmation"), "{err}");
    let current = h.host.project("main").unwrap().db.sources().unwrap().into_iter().find(|s| s.id == "db").unwrap();
    assert_eq!(current.name, "Changed Concurrently");

    // 2. Shadowed global ID preservation: a global source with id "db" (shadowed by the project source "db")
    //    must survive when another global source is created via MCP.
    let db = h.host.project("main").unwrap().db.clone();
    db.mutate_scoped_sources(true, |list| {
        list.push(DataSource {
            id: "db".into(),
            name: "Shadowed Global".into(),
            driver: DbDriver::Postgres,
            host: "127.0.0.1".into(),
            global: true,
            ..Default::default()
        });
        Ok(())
    })
    .await
    .unwrap();

    let created: Value = serde_json::from_str(
        &confirmed(
            &h,
            "create_database_connection",
            json!({"name": "Another Global", "driver": "mysql", "global": true, "host": "127.0.0.1"}),
        )
        .await,
    )
    .unwrap();
    let another_id = created["id"].as_str().unwrap().to_owned();
    let global_file = std::fs::read_to_string(h.host.data_dir.join("data-sources.toml")).unwrap();
    assert!(global_file.contains("Shadowed Global"), "shadowed global entry must be preserved:\n{global_file}");
    assert!(global_file.contains(&another_id), "{global_file}");

    // 3. URL <-> discrete field switching and URL-only SQLite partial update preservation.
    let url_pg: Value = serde_json::from_str(
        &confirmed(
            &h,
            "create_database_connection",
            json!({"name": "URL PG", "driver": "postgres", "url": "postgres://alice@127.0.0.1:5432/app"}),
        )
        .await,
    )
    .unwrap();
    let url_pg_id = url_pg["id"].as_str().unwrap().to_owned();
    let switched: Value = serde_json::from_str(
        &confirmed(
            &h,
            "update_database_connection",
            json!({"connectionId": &url_pg_id, "url": "", "host": "127.0.0.2", "database": "app2"}),
        )
        .await,
    )
    .unwrap();
    assert_eq!(switched["database"], "app2");

    // Hand-written URL-only SQLite source survives an unrelated rename.
    db.mutate_scoped_sources(false, |list| {
        list.push(DataSource {
            id: "sqlite-url".into(),
            name: "URL SQLite".into(),
            driver: DbDriver::Sqlite,
            url_only: true,
            url: "sqlite:data.sqlite".into(),
            ..Default::default()
        });
        Ok(())
    })
    .await
    .unwrap();
    let renamed: Value = serde_json::from_str(
        &confirmed(&h, "update_database_connection", json!({"connectionId": "sqlite-url", "name": "URL SQLite v2"}))
            .await,
    )
    .unwrap();
    assert_eq!(renamed["name"], "URL SQLite v2");
    let preserved = db.sources().unwrap().into_iter().find(|s| s.id == "sqlite-url").unwrap();
    assert!(preserved.url_only && preserved.url == "sqlite:data.sqlite", "{preserved:?}");
}

fn open_file_requests(h: &Harness) -> usize {
    h.events
        .lock()
        .unwrap()
        .iter()
        .filter(|(_, e)| matches!(e, IdeEvent::McpRequest { request: McpUiRequest::OpenFile { .. }, .. }))
        .count()
}

/// Calls `open_file_in_editor` while a window answers its request with `value`; returns the
/// tool's text and the request the window got.
async fn open_file_answered(h: &Harness, args: Value, value: Option<&str>) -> (String, McpUiRequest) {
    let call = h.call("open_file_in_editor", args);
    let window = async {
        let (id, request) = h.request_in("main").await;
        h.host.mcp_requests.answer_with("main", id, true, None, value.map(str::to_owned)).unwrap();
        request
    };
    tokio::join!(call, window)
}

#[tokio::test(flavor = "multi_thread")]
async fn open_file_in_editor_passes_range_focus_and_preview() {
    let h = Harness::new();
    h.trust().await;
    h.host.mcp_requests.set_ready("main", true);
    let args =
        json!({"filePath":"src/a.txt","line":1,"column":2,"endLine":2,"endColumn":3,"focus":false,"preview":true});
    let (_, request) = open_file_answered(&h, args, None).await;
    let McpUiRequest::OpenFile { path, line, column, end_line, end_column, focus, preview } = request else {
        panic!("not an open file request");
    };
    assert_eq!(&*path, h.root.join("src/a.txt"));
    assert_eq!((line, column, end_line, end_column), (Some(1), Some(2), Some(2), Some(3)));
    assert_eq!((focus, preview), (Some(false), Some(true)));
}

#[tokio::test(flavor = "multi_thread")]
async fn open_file_in_editor_keeps_success_for_old_calls() {
    let h = Harness::new();
    h.trust().await;
    h.host.mcp_requests.set_ready("main", true);
    let (text, _) = open_file_answered(&h, json!({"filePath":"src/a.txt","line":99}), None).await;
    assert_eq!(text, "[success]");
    h.events.lock().unwrap().clear();
    // The window's own answer does not change the text of a call without the new parameters.
    let args = json!({"filePath":"src/a.txt","line":2,"column":4});
    let (text, request) = open_file_answered(&h, args, Some(r#"{"alreadyOpen":true,"preview":false}"#)).await;
    assert_eq!(text, "[success]");
    let McpUiRequest::OpenFile { line, column, end_line, end_column, focus, preview, .. } = request else { panic!() };
    assert_eq!((line, column, end_line, end_column, focus, preview), (Some(2), Some(4), None, None, None, None));
}

#[tokio::test(flavor = "multi_thread")]
async fn open_file_in_editor_answers_json_with_new_parameters() {
    let h = Harness::new();
    h.trust().await;
    h.host.mcp_requests.set_ready("main", true);
    let args = json!({"filePath":"src/a.txt","line":1,"endLine":3,"preview":true});
    let (text, _) = open_file_answered(&h, args, Some(r#"{"alreadyOpen":false,"preview":true,"selection":{"startLine":1,"startColumn":1,"endLine":3,"endColumn":1}}"#)).await;
    let reply: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(
        reply,
        json!({
            "filePath": "src/a.txt",
            "alreadyOpen": false,
            "preview": true,
            "selection": {"startLine":1,"startColumn":1,"endLine":3,"endColumn":1},
        })
    );
    // An old window cannot confirm a selection.
    h.events.lock().unwrap().clear();
    let (text, _) =
        open_file_answered(&h, json!({"filePath":"src/a.txt","line":2,"column":4,"focus":false}), None).await;
    assert_eq!(serde_json::from_str::<Value>(&text).unwrap(), json!({"filePath":"src/a.txt"}));
    // No `line`: no selection.
    h.events.lock().unwrap().clear();
    let (text, _) = open_file_answered(
        &h,
        json!({"filePath":"src/a.txt","preview":true}),
        Some(r#"{"alreadyOpen":true,"preview":false}"#),
    )
    .await;
    let reply: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(reply, json!({"filePath":"src/a.txt","alreadyOpen":true,"preview":false}));
}

#[tokio::test(flavor = "multi_thread")]
async fn open_file_in_editor_rejects_bad_positions_without_asking() {
    let h = Harness::new();
    h.trust().await;
    h.host.mcp_requests.set_ready("main", true);
    // `src/a.txt` has 3 lines: the last one is empty, after the final newline.
    for (args, expected) in [
        (json!({"filePath":"src/a.txt","endLine":2}), "`endLine` needs `line`"),
        (json!({"filePath":"src/a.txt","endColumn":2}), "`endColumn` needs `endLine`"),
        (
            json!({"filePath":"src/a.txt","line":4,"preview":true}),
            "`line` 4 is past the end of src/a.txt, which has 3 lines",
        ),
        (
            json!({"filePath":"src/a.txt","line":1,"endLine":5}),
            "`endLine` 5 is past the end of src/a.txt, which has 3 lines",
        ),
        (json!({"filePath":"src/a.txt","line":3,"endLine":2}), "ends before it starts"),
        (json!({"filePath":"src/a.txt","line":2,"column":5,"endLine":2,"endColumn":4}), "ends before it starts"),
        (
            json!({"filePath":"src/a.txt","line":1,"endLine":4}),
            "`endLine` 4 is past the end of src/a.txt, which has 3 lines",
        ),
        (json!({"filePath":"src/a.txt","line":1,"focus":"no"}), "focus must be a boolean"),
        (json!({"filePath":"src/a.txt","line":1,"focus":null}), "focus must be a boolean"),
        (json!({"filePath":"src/a.txt","line":1,"preview":1}), "preview must be a boolean"),
    ] {
        let error = h.error("open_file_in_editor", args.clone()).await;
        assert!(error.contains(expected), "{args}: {error}");
    }
    assert_eq!(open_file_requests(&h), 0, "the window was never asked");
    // The last line, the end of it and an empty range are valid.
    for args in [
        json!({"filePath":"src/a.txt","line":3,"endLine":3,"endColumn":99}),
        json!({"filePath":"src/a.txt","line":2,"column":3,"endLine":2,"endColumn":3}),
    ] {
        h.events.lock().unwrap().clear();
        open_file_answered(&h, args, None).await;
    }
    // Without `line` nothing is counted, and the editor clamps a column past the line itself.
    h.events.lock().unwrap().clear();
    open_file_answered(&h, json!({"filePath":"src/a.txt","column":99}), None).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn open_file_in_editor_counts_lines_of_the_unsaved_buffer() {
    let h = Harness::new();
    h.trust().await;
    h.host.mcp_requests.set_ready("main", true);
    let p = h.host.project("main").unwrap();
    let doc = p.documents.open(&h.root.join("src/a.txt")).unwrap();
    p.documents
        .edit(doc.id, doc.version, ChangeSet { changes: vec![TextChange { from: 0, to: 0, insert: "\n\n\n".into() }] })
        .unwrap();
    // Three lines on disk, six in the editor.
    let (_, request) = open_file_answered(&h, json!({"filePath":"src/a.txt","line":6,"focus":false}), None).await;
    assert!(matches!(request, McpUiRequest::OpenFile { line: Some(6), .. }));
    let error = h.error("open_file_in_editor", json!({"filePath":"src/a.txt","line":7,"focus":false})).await;
    assert!(error.contains("which has 6 lines"), "{error}");
}

#[tokio::test(flavor = "multi_thread")]
async fn open_file_in_editor_checks_unsaved_deletions() {
    let h = Harness::new();
    h.trust().await;
    h.host.mcp_requests.set_ready("main", true);
    let p = h.host.project("main").unwrap();
    let doc = p.documents.open(&h.root.join("src/a.txt")).unwrap();
    let len = p.documents.text_of(&h.root.join("src/a.txt")).unwrap().chars().count() as u32;
    p.documents
        .edit(doc.id, doc.version, ChangeSet { changes: vec![TextChange { from: 0, to: len, insert: "".into() }] })
        .unwrap();
    let error = h.error("open_file_in_editor", json!({"filePath":"src/a.txt","line":3,"focus":false})).await;
    assert!(error.contains("which has 1 line"), "{error}");
}

#[tokio::test(flavor = "multi_thread")]
async fn open_file_in_editor_skips_the_line_check_for_a_file_without_text() {
    let h = Harness::new();
    h.trust().await;
    h.host.mcp_requests.set_ready("main", true);
    let blob: Vec<u8> = (0..64u8).map(|i| if i % 3 == 0 { 0 } else { 0x90 + i % 7 }).collect();
    std::fs::write(h.root.join("src/blob.bin"), blob).unwrap();
    let (_, request) = open_file_answered(&h, json!({"filePath":"src/blob.bin","line":50}), None).await;
    assert!(matches!(request, McpUiRequest::OpenFile { line: Some(50), .. }));
    // The viewer decides what is shown, so the answer claims no selection.
    h.events.lock().unwrap().clear();
    let (text, _) = open_file_answered(&h, json!({"filePath":"src/blob.bin","line":50,"focus":false}), None).await;
    let reply: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(reply, json!({"filePath":"src/blob.bin"}));
}

#[tokio::test(flavor = "multi_thread")]
async fn open_file_in_editor_description_guides_the_agent() {
    let h = Harness::new();
    h.trust().await;
    let tools = Registry::new(h.host.clone()).tools(&h.root).unwrap();
    let tool = tools.iter().find(|t| t.name == "open_file_in_editor").expect("open_file_in_editor is registered");
    for hint in ["links in your reply", "shows it right away", "tell the user"] {
        assert!(tool.description.contains(hint), "{hint}: {}", tool.description);
    }
    let properties = &tool.input_schema["properties"];
    for name in ["endLine", "endColumn", "focus", "preview"] {
        assert!(properties.get(name).is_some(), "{name}");
    }
    assert_eq!(tool.input_schema["required"], json!(["filePath"]));
    assert!(!tool.read_only);
}

#[tokio::test(flavor = "multi_thread")]
async fn workspace_roots_hint_is_softened_for_single_root_and_reports_attachments() {
    let h = Harness::new();
    h.trust().await;
    let registry = Registry::new(h.host.clone());

    let tools = registry.tools(&h.root).unwrap();
    let ws = tools.iter().find(|t| t.name == "get_workspace_roots").unwrap();
    assert!(!ws.description.contains("Call this before the first project-related operation"), "{}", ws.description);

    assert!(!registry.has_attached_projects(&h.root));
    let attached = ide_core::canonicalize(h.tmp.path()).unwrap().join("attached_ws");
    std::fs::create_dir_all(&attached).unwrap();
    h.host.trust.decide(&attached, true, false).unwrap();
    ide_host::ops::project::attach_workspace(&h.host, "main", &attached).unwrap();
    assert!(registry.has_attached_projects(&h.root));
}

#[tokio::test(flavor = "multi_thread")]
async fn tool_profile_ide_only_omits_cli_overlapping_tools_and_keeps_code_insight() {
    let h = Harness::new();
    h.trust().await;
    let registry = Registry::new(h.host.clone());

    let all_names: Vec<String> = registry.tools(&h.root).unwrap().into_iter().map(|t| t.name).collect();
    assert!(all_names.iter().any(|n| n == "read_file"));
    assert!(all_names.iter().any(|n| n == "search_text"));
    assert!(all_names.iter().any(|n| n == "run_command"));

    h.set("toolProfile", json!("ideOnly"));
    let ide_only_names: Vec<String> = registry.tools(&h.root).unwrap().into_iter().map(|t| t.name).collect();
    assert!(ide_only_names.len() < all_names.len());
    for omitted in [
        "read_file",
        "list_directory_tree",
        "search_text",
        "search_regex",
        "search_file",
        "create_new_file",
        "apply_patch",
        "run_command",
        "wait_for_run",
        "send_run_input",
        "stop_run",
        "get_run_status",
        "read_run_output",
        "list_runs",
        "get_repositories",
        "git_status",
        "git_diff",
    ] {
        assert!(!ide_only_names.iter().any(|n| n == omitted), "ideOnly must omit {omitted}");
    }
    for kept in [
        "get_workspace_roots",
        "search_symbol",
        "check_files",
        "get_symbol_info",
        "find_references",
        "find_implementations",
        "get_call_hierarchy",
        "get_type_hierarchy",
        "rename_refactoring",
        "reformat_file",
        "optimize_imports",
        "get_current_file",
        "open_file_in_editor",
        "build_project",
        "set_git_log_filter",
    ] {
        assert!(ide_only_names.iter().any(|n| n == kept), "ideOnly must keep {kept}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn contextual_tools_hides_unused_groups_and_reexposes_them_when_assets_exist() {
    let h = Harness::new();
    h.trust().await;
    assert!(h.host.project("main").unwrap().index.wait_idle(std::time::Duration::from_secs(10)));
    let registry = Registry::new(h.host.clone());

    // Default (`contextualTools = false`) keeps all groups visible.
    let default_names: Vec<String> = registry.tools(&h.root).unwrap().into_iter().map(|t| t.name).collect();
    assert!(default_names.iter().any(|n| n == "list_database_connections"));
    assert!(default_names.iter().any(|n| n == "devcontainer_status"));
    assert!(default_names.iter().any(|n| n == "http_list_requests"));
    assert!(default_names.iter().any(|n| n == "list_plugin_views"));

    // Enabling `contextualTools` hides Database, Dev Containers, HTTP Client, and Plugin views
    // on a plain project without those assets.
    h.set("contextualTools", json!(true));
    let ctx_names: Vec<String> = registry.tools(&h.root).unwrap().into_iter().map(|t| t.name).collect();
    for hidden in [
        "list_database_connections",
        "execute_sql_query",
        "devcontainer_status",
        "devcontainer_up",
        "http_list_requests",
        "http_run_request",
        "list_plugin_views",
        "reveal_plugin_view",
    ] {
        assert!(!ctx_names.iter().any(|n| n == hidden), "contextualTools should hide {hidden}");
    }
    // Core IDE & Code Insight tools stay visible.
    assert!(ctx_names.iter().any(|n| n == "find_references"));
    assert!(ctx_names.iter().any(|n| n == "check_files"));

    // Adding a devcontainer.json exposes Dev Container tools while keeping Database/HTTP hidden.
    std::fs::create_dir_all(h.root.join(".devcontainer")).unwrap();
    std::fs::write(h.root.join(".devcontainer/devcontainer.json"), "{}").unwrap();
    let with_dc: Vec<String> = registry.tools(&h.root).unwrap().into_iter().map(|t| t.name).collect();
    assert!(with_dc.iter().any(|n| n == "devcontainer_status"));
    assert!(!with_dc.iter().any(|n| n == "list_database_connections"));

    // Adding a user data source exposes Database tools (plugin-owned sources do not).
    let db = h.host.project("main").unwrap().db.clone();
    db.save_sources(vec![DataSource {
        id: "local".into(),
        name: "Local".into(),
        driver: DbDriver::Sqlite,
        file: Some(h.root.join("app.sqlite").into()),
        ..Default::default()
    }])
    .await
    .unwrap();
    let with_db: Vec<String> = registry.tools(&h.root).unwrap().into_iter().map(|t| t.name).collect();
    assert!(with_db.iter().any(|n| n == "list_database_connections"));
    assert!(with_db.iter().any(|n| n == "execute_sql_query"));

    // Adding and indexing an `.http` file exposes HTTP Client tools.
    std::fs::write(h.root.join("api.http"), "GET https://example.com\n").unwrap();
    h.host.project("main").unwrap().index.update(&[h.root.join("api.http")], &[]);
    assert!(h.host.project("main").unwrap().index.wait_idle(std::time::Duration::from_secs(10)));
    let with_http: Vec<String> = registry.tools(&h.root).unwrap().into_iter().map(|t| t.name).collect();
    assert!(with_http.iter().any(|n| n == "http_list_requests"));
    assert!(with_http.iter().any(|n| n == "http_run_request"));

    // Listing tools for an unloaded background project with contextualTools enabled opens nothing.
    let inventory = h.serve_inventory();
    h.host.trust.decide(&inventory, true, false).unwrap();
    let bg_names: Vec<String> = registry.tools(&inventory).unwrap().into_iter().map(|t| t.name).collect();
    assert!(h.background().is_empty(), "contextualTools listing must not open unloaded background projects");
    assert!(!bg_names.iter().any(|n| n == "devcontainer_status"));
}

#[tokio::test(flavor = "multi_thread")]
async fn automation_tools_are_gated_by_session_context_in_tools_list() {
    let h = Harness::new();
    h.trust().await;
    let registry = Registry::new(h.host.clone());

    // External (non-automation) clients do not see `schedule_next_run` in tools/list,
    // while `list_automations` / `save_automation` / `control_automation` remain available.
    let external_tools = registry.tools_for_session(&h.root, None).unwrap();
    assert!(!external_tools.iter().any(|t| t.name == "schedule_next_run"));
    assert!(external_tools.iter().any(|t| t.name == "list_automations"));
    assert!(external_tools.iter().any(|t| t.name == "save_automation"));
    assert!(external_tools.iter().any(|t| t.name == "control_automation"));
    assert!(!registry.tools_without_project().iter().any(|t| t.name == "schedule_next_run"));
}

#[tokio::test(flavor = "multi_thread")]
async fn java_run_points_come_from_the_window() {
    let h = Harness::new();
    h.trust().await;
    std::fs::write(h.root.join("App.java"), "class App {\n  public static void main(String[] a) {}\n}\n").unwrap();
    // Without a window there is no parser for Java.
    let none = h.json("get_run_configurations", json!({"filePath": "App.java"})).await;
    assert_eq!(none["runPoints"], json!([]));
    h.host.mcp_requests.set_ready("main", true);
    let answer = json!([{"line": 2, "elementText": "main", "config": {
        "id": "app", "name": "App", "kind": "application", "command": "java",
        "args": ["-cp", "${classpath}", "App"], "cwd": null, "env": {}, "detected": true, "isTest": false,
        "debugAdapter": "java-debug",
    }}]);
    let call = h.json("get_run_configurations", json!({"filePath": "App.java"}));
    let window = async {
        let (id, request) = h.request_in("main").await;
        h.host.mcp_requests.answer_with("main", id, true, None, Some(answer.to_string())).unwrap();
        request
    };
    let (found, request) = tokio::join!(call, window);
    assert_eq!(found["runPoints"], json!([{"line": 2, "description": "Run 'App'", "elementText": "main"}]));
    let McpUiRequest::RunPoints { text, line, .. } = request else { panic!("not a run points request") };
    assert!(text.contains("class App"));
    assert_eq!(line, None);
}
