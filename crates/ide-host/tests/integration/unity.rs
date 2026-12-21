use crate::common;

use ide_core::RequestId;
use ide_host::{Host, ops};
use std::{sync::Arc, time::Duration};

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn opens_unity_without_generated_solutions_and_excludes_caches_from_the_index() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("Game");
    for name in ["Assets/Scripts", "Packages", "ProjectSettings", "Library/PackageCache", "Temp", "Logs"] {
        std::fs::create_dir_all(root.join(name)).unwrap();
    }
    std::fs::write(root.join("ProjectSettings/ProjectVersion.txt"), "m_EditorVersion: 6000.0.62f1\n").unwrap();
    std::fs::write(root.join("Assets/Scripts/Player.cs"), "class Player {}\n").unwrap();
    std::fs::write(root.join("Packages/manifest.json"), "{}\n").unwrap();
    std::fs::write(root.join("Library/PackageCache/Cached.cs"), "class Cached {}\n").unwrap();
    std::fs::write(root.join("Temp/Temporary.cs"), "class Temporary {}\n").unwrap();
    std::fs::write(root.join("Logs/Editor.log"), "log\n").unwrap();
    let host = Host::new(common::host_config(&base));
    let project = host.open_project("main", &root).unwrap();
    let info = ops::project::info(&project);
    assert_eq!(info.name, "Game");
    let unity = info.unity.unwrap();
    assert_eq!(unity.editor_version.as_deref(), Some("6000.0.62f1"));
    assert!(unity.projects.is_empty() && unity.solutions.is_empty());
    assert!(project.index.wait_idle(Duration::from_secs(20)));
    assert_eq!(project.index.find_files("Player.cs", 100).len(), 1);
    let listed = project.index.files_matching(&project.root, |rel| rel.ends_with("Player.cs"), 10).unwrap();
    assert_eq!(listed.len(), 1);
    for name in ["Cached.cs", "Temporary.cs", "Editor.log"] {
        assert!(project.index.find_files(name, 100).is_empty(), "indexed generated file {name}");
    }
    let hits = Arc::new(std::sync::Mutex::new(Vec::new()));
    let out = hits.clone();
    let query = serde_json::from_value(serde_json::json!({
        "pattern": "class", "isRegex": false, "caseSensitive": false, "wholeWord": false,
        "include": [], "exclude": [], "scope": { "kind": "project" }, "maxMatches": 100,
    }))
    .unwrap();
    ops::search::search_start(
        &host,
        "main",
        RequestId::next(),
        query,
        ops::Channel::new(move |event| {
            if let ops::search::SearchEvent::File { file } = event {
                out.lock().unwrap().push(file.rel_path);
            }
        }),
    )
    .await
    .unwrap();
    assert_eq!(*hits.lock().unwrap(), ["Assets/Scripts/Player.cs"]);
    let listing = ops::fs::fs_read_dir(&host, "main", root.clone()).await.unwrap();
    assert!(listing.iter().any(|e| e.name == "Library" && e.excluded));
    assert!(project.exclude_globs().contains(&"/Obj".to_owned()));

    // Project metadata refreshes without reopening when Unity generates its solution.
    std::fs::write(root.join("Game.sln"), "").unwrap();
    std::fs::write(root.join("Assembly-CSharp.csproj"), "").unwrap();
    let unity = ops::project::info(&project).unity.unwrap();
    assert_eq!(unity.solutions, ["Game.sln"]);
    assert_eq!(unity.projects, ["Assembly-CSharp.csproj"]);

    // Desktop commands and remote RPC share these host operations.
    let original = root.join("Assets/Scripts/Player.cs");
    let renamed = root.join("Assets/Scripts/Hero.cs");
    let copied = root.join("Assets/Scripts/HeroCopy.cs");
    let meta = |path: &std::path::Path| -> std::path::PathBuf {
        let mut name = path.as_os_str().to_os_string();
        name.push(".meta");
        name.into()
    };
    let original_metadata = "fileFormatVersion: 2\nguid: 11111111111111111111111111111111\n";
    std::fs::write(meta(&original), original_metadata).unwrap();
    ops::fs::fs_rename(&host, "main", original.clone(), renamed.clone()).await.unwrap();
    assert!(!original.exists() && !meta(&original).exists());
    assert_eq!(std::fs::read_to_string(meta(&renamed)).unwrap(), original_metadata);
    ops::fs::fs_copy(&host, "main", renamed.clone(), copied.clone()).await.unwrap();
    assert!(copied.exists());
    assert_ne!(std::fs::read_to_string(meta(&copied)).unwrap(), original_metadata);
    assert_eq!(std::fs::read_to_string(meta(&renamed)).unwrap(), original_metadata);
    host.close_project("main");

    let ordinary = base.join("ConsoleApp");
    std::fs::create_dir(&ordinary).unwrap();
    std::fs::write(ordinary.join("App.csproj"), "").unwrap();
    let project = host.open_project("main", &ordinary).unwrap();
    assert!(ops::project::info(&project).unity.is_none());
    assert!(!project.exclude_globs().contains(&"/Library".to_owned()));
    host.close_project("main");
}

/// A Unity Editor of `project` in the place of the returned process: it records the messages that
/// aren't questions. The process id gives the port, which another program may hold or Windows may
/// reserve: tries processes until the port is free.
fn fake_editor(project: String) -> (std::process::Child, std::sync::mpsc::Receiver<(i32, String)>) {
    use std::process::{Command, Stdio};
    let mut busy = Vec::new();
    let (process, socket) = loop {
        assert!(busy.len() < 100, "no free port for a fake Unity Editor");
        // Waits for its input to end.
        let mut command = Command::new(if cfg!(windows) { "cmd" } else { "cat" });
        let process = command.stdin(Stdio::piped()).stdout(Stdio::null()).spawn().unwrap();
        let port = 56000 + process.id() % 1000 + 2;
        match std::net::UdpSocket::bind(("127.0.0.1", port as u16)) {
            Ok(socket) => break (process, socket),
            Err(_) => busy.push(process),
        }
    };
    for mut process in busy {
        _ = process.wait();
    }
    let (sender, received) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut buffer = [0; 1024];
        while let Ok((length, client)) = socket.recv_from(&mut buffer) {
            let kind = i32::from_le_bytes(buffer[..4].try_into().unwrap());
            let value = String::from_utf8_lossy(&buffer[8..length]).into_owned();
            let answer = match kind {
                15 => project.as_str(),
                1001 => "playing",
                _ if sender.send((kind, value)).is_err() => return,
                _ => continue,
            };
            let mut reply = kind.to_le_bytes().to_vec();
            reply.extend((answer.len() as i32).to_le_bytes());
            reply.extend(answer.as_bytes());
            socket.send_to(&reply, client).unwrap();
        }
    });
    (process, received)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn controls_the_running_editor_and_refreshes_it_after_a_save() {
    use ide_core::event::UnityEditorState;
    use ide_workspace::{settings::SettingsScope, unity::editor::UnityCommand};

    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("Game");
    for name in ["Assets", "ProjectSettings", "Library"] {
        std::fs::create_dir_all(root.join(name)).unwrap();
    }
    std::fs::write(root.join("ProjectSettings/ProjectVersion.txt"), "m_EditorVersion: 6000.7.0f1\n").unwrap();
    let (mut unity, received) = fake_editor(root.to_string_lossy().into_owned());
    let instance = format!("{{\"process_id\": {}}}", unity.id());
    std::fs::write(root.join("Library/EditorInstance.json"), instance).unwrap();
    let script = root.join("Assets/Player.cs");
    std::fs::write(&script, "class Player {}\n").unwrap();

    let host = Host::new(common::host_config(&base));
    let project = host.open_project("main", &root).unwrap();
    host.set_project_trust(&root, true, false).await.unwrap();
    let playing = UnityEditorState::Connected { playing: true, paused: false, compiling: false, compile_errors: false };
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    while ops::unity::unity_editor_state(&host, "main").await.unwrap() != playing {
        assert!(std::time::Instant::now() < deadline, "not connected");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    ops::unity::unity_editor_command(&host, "main", UnityCommand::Pause).await.unwrap();
    assert_eq!(received.recv_timeout(Duration::from_secs(5)).unwrap().0, 5);

    let doc = ops::doc::doc_open(&host, "main", script.clone()).await.unwrap();
    let mut version = doc.version;
    for (refresh_on_save, expected) in [(None, true), (Some(false), false)] {
        if let Some(on) = refresh_on_save {
            project
                .settings
                .set(SettingsScope::Project, "languages.unity.refreshOnSave", serde_json::json!(on))
                .unwrap();
        }
        let changes =
            serde_json::from_value(serde_json::json!({ "changes": [{ "from": 0, "to": 0, "insert": "\n" }] })).unwrap();
        version = ops::doc::doc_edit(&host, "main", doc.id, version, changes).await.unwrap();
        ops::doc::doc_save(&host, "main", doc.id).await.unwrap();
        let refresh = received.recv_timeout(Duration::from_secs(4)).ok();
        assert_eq!(refresh, expected.then(|| (8, String::new())));
    }
    host.set_project_trust(&root, false, false).await.unwrap();
    assert_eq!(ops::unity::unity_editor_state(&host, "main").await.unwrap(), UnityEditorState::NotRunning);
    assert!(ops::unity::unity_editor_command(&host, "main", UnityCommand::Stop).await.is_err());
    assert!(received.try_recv().is_err());
    host.close_project("main");
    unity.wait().unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn adds_the_package_to_the_manifest_and_undoes_it() {
    use ide_core::IdeEvent;
    use ide_workspace::unity::package::UnityPackage;

    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("Game");
    for name in ["Assets", "ProjectSettings", "Packages"] {
        std::fs::create_dir_all(root.join(name)).unwrap();
    }
    std::fs::write(root.join("ProjectSettings/ProjectVersion.txt"), "m_EditorVersion: 6000.7.0f1\n").unwrap();
    let manifest = root.join("Packages/manifest.json");
    let read = || std::fs::read_to_string(&manifest).unwrap();

    let applied = Arc::new(std::sync::Mutex::new(None));
    let sink: ide_core::SharedSink = {
        let applied = applied.clone();
        Arc::new(move |event| {
            if let IdeEvent::WorkspaceEditApplied { id, .. } = event {
                *applied.lock().unwrap() = Some(id);
            }
        })
    };
    let host =
        Host::new(ide_host::HostConfig { sink_for: Box::new(move |_| sink.clone()), ..common::host_config(&base) });
    let project = host.open_project("main", &root).unwrap();
    host.set_project_trust(&root, true, false).await.unwrap();
    let package = || ops::project::info(&project).unity.unwrap().package;

    let error = ops::unity::unity_add_package(&host, "main").await.unwrap_err();
    assert_eq!(error.message, "The project has no Packages/manifest.json");
    assert!(!manifest.exists());
    std::fs::write(&manifest, "{ \"dependencies\": ").unwrap();
    assert_eq!(package(), UnityPackage::Unreadable);
    assert!(ops::unity::unity_add_package(&host, "main").await.is_err());
    assert_eq!(read(), "{ \"dependencies\": ");

    let before = "{\r\n  \"dependencies\": {\r\n    \"com.unity.ugui\": \"2.0.0\"\r\n  }\r\n}\r\n";
    let url = "https://github.com/l0ng-ai/openidea-unity.git#stable";
    std::fs::write(&manifest, before).unwrap();
    assert_eq!(package(), UnityPackage::Missing);
    host.set_project_trust(&root, false, false).await.unwrap();
    assert!(ops::unity::unity_add_package(&host, "main").await.is_err());
    assert_eq!(read(), before);
    host.set_project_trust(&root, true, false).await.unwrap();

    // A package can be embedded between the pane reading metadata and the click.
    let embedded = root.join("Packages/clone");
    std::fs::create_dir(&embedded).unwrap();
    std::fs::write(embedded.join("package.json"), r#"{"name":"com.openidea.ide"}"#).unwrap();
    assert_eq!(ops::unity::unity_add_package(&host, "main").await.unwrap(), UnityPackage::Installed);
    assert_eq!(read(), before);
    assert_eq!(*applied.lock().unwrap(), None);
    std::fs::remove_file(embedded.join("package.json")).unwrap();

    std::fs::remove_file(root.join("ProjectSettings/ProjectVersion.txt")).unwrap();
    assert!(ops::unity::unity_add_package(&host, "main").await.is_err());
    assert_eq!(read(), before);
    std::fs::write(root.join("ProjectSettings/ProjectVersion.txt"), "m_EditorVersion: 6000.7.0f1\n").unwrap();
    assert_eq!(ops::unity::unity_add_package(&host, "main").await.unwrap(), UnityPackage::Missing);
    let added = before.replace("    \"com.unity", &format!("    \"com.openidea.ide\": \"{url}\",\r\n    \"com.unity"));
    assert_eq!(read(), added);
    assert_eq!(package(), UnityPackage::Installed);

    let id = applied.lock().unwrap().take().unwrap();
    assert_eq!(ops::unity::unity_add_package(&host, "main").await.unwrap(), UnityPackage::Installed);
    assert_eq!(read(), added);
    assert_eq!(*applied.lock().unwrap(), None);
    ops::lsp::undo_workspace_edit(&host, "main", id).await.unwrap();
    assert_eq!(read(), before);

    let older = added.replace("#stable", "#v1.0.0");
    std::fs::write(&manifest, &older).unwrap();
    assert_eq!(ops::unity::unity_add_package(&host, "main").await.unwrap(), UnityPackage::Outdated);
    assert_eq!(read(), added);
    let id = applied.lock().unwrap().take().unwrap();
    ops::lsp::undo_workspace_edit(&host, "main", id).await.unwrap();
    assert_eq!(read(), older);
    host.close_project("main");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn adds_the_package_only_after_saving_the_manifest() {
    use ide_workspace::unity::package::UnityPackage;

    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("Game");
    for name in ["Assets", "ProjectSettings", "Packages"] {
        std::fs::create_dir_all(root.join(name)).unwrap();
    }
    std::fs::write(root.join("ProjectSettings/ProjectVersion.txt"), "m_EditorVersion: 6000.7.0f1\n").unwrap();
    let manifest = root.join("Packages/manifest.json");
    let saved = r#"{"dependencies":{"com.unity.ugui":"1.0.0"}}"#;
    let draft = saved.replace("1.0.0", "2.0.0");
    std::fs::write(&manifest, saved).unwrap();
    let host = Host::new(common::host_config(&base));
    let project = host.open_project("main", &root).unwrap();
    host.set_project_trust(&root, true, false).await.unwrap();
    let docs = &project.documents;
    let doc = docs.open(&manifest).unwrap().id;
    docs.replace_all(doc, &draft).unwrap();

    let result = ops::unity::unity_add_package(&host, "main").await;
    assert_eq!(std::fs::read_to_string(&manifest).unwrap(), saved);
    assert_eq!(docs.text_of(&manifest).as_deref(), Some(draft.as_str()));
    assert!(docs.is_dirty(doc).unwrap());
    assert_eq!(result.unwrap_err().message, "Save Packages/manifest.json first, then try again.");

    docs.save(doc).unwrap();
    assert_eq!(ops::unity::unity_add_package(&host, "main").await.unwrap(), UnityPackage::Missing);
    let after = std::fs::read_to_string(&manifest).unwrap();
    assert_eq!(docs.text_of(&manifest).as_deref(), Some(after.as_str()));
    assert!(!docs.is_dirty(doc).unwrap());
    let json: serde_json::Value = serde_json::from_str(&after).unwrap();
    assert_eq!(json["dependencies"]["com.unity.ugui"], "2.0.0");
    assert_eq!(json["dependencies"]["com.openidea.ide"], "https://github.com/l0ng-ai/openidea-unity.git#stable");
    docs.close(doc);
    host.close_project("main");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn exposes_the_project_model_and_assembly_graph() {
    use ide_workspace::unity::model::{UnityDiagnostic, UnityPackageSource, UnityReferenceKind};

    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("Game");
    for name in ["Assets/Core", "Assets/UI", "Packages", "ProjectSettings"] {
        std::fs::create_dir_all(root.join(name)).unwrap();
    }
    std::fs::write(root.join("ProjectSettings/ProjectVersion.txt"), "m_EditorVersion: 6000.0.62f1\n").unwrap();
    std::fs::write(
        root.join("Packages/packages-lock.json"),
        r#"{"dependencies":{"com.unity.ugui":{"version":"2.0.0","depth":0,"source":"builtin"}}}"#,
    )
    .unwrap();
    let ui_guid = "22222222222222222222222222222222";
    std::fs::write(
        root.join("Assets/Core/Game.asmdef"),
        r#"{"name":"Game","rootNamespace":"Game.Core","references":["GUID:22222222222222222222222222222222","Missing"],"includePlatforms":["Editor"],"autoReferenced":false}"#,
    )
    .unwrap();
    std::fs::write(
        root.join("Assets/Core/Game.asmdef.meta"),
        "fileFormatVersion: 2\nguid: 11111111111111111111111111111111\n",
    )
    .unwrap();
    std::fs::write(root.join("Assets/UI/UI.asmdef"), r#"{"name":"UI"}"#).unwrap();
    std::fs::write(root.join("Assets/UI/UI.asmdef.meta"), format!("fileFormatVersion: 2\nguid: {ui_guid}\n")).unwrap();
    std::fs::write(root.join("Assets/UI/Shared.asmref"), r#"{"reference":"UI"}"#).unwrap();
    std::fs::write(
        root.join("Assets/UI/Shared.asmref.meta"),
        "fileFormatVersion: 2\nguid: 33333333333333333333333333333333\n",
    )
    .unwrap();
    std::fs::write(root.join("Assets/UI/NoMeta.asmdef"), r#"{"name":"NoMeta"}"#).unwrap();

    let host = Host::new(common::host_config(&base));
    host.open_project("main", &root).unwrap();
    let cancelled = ide_core::RequestId(2);
    host.cancel_request(cancelled);
    let error = ops::unity::unity_project_model(&host, "main", cancelled).await.unwrap_err();
    assert_eq!(error.kind, ide_core::IdeError::cancelled().kind);
    let model = ops::unity::unity_project_model(&host, "main", ide_core::RequestId(1)).await.unwrap();
    assert_eq!(model.editor_version.as_deref(), Some("6000.0.62f1"));
    assert_eq!(model.package_source, Some(UnityPackageSource::Lockfile));
    assert_eq!(model.packages.len(), 1);
    assert_eq!(model.packages[0].name, "com.unity.ugui");
    assert_eq!(model.packages[0].version, "2.0.0");

    let game = model.assemblies.iter().find(|a| a.name == "Game").unwrap();
    assert_eq!(game.root_namespace.as_deref(), Some("Game.Core"));
    assert_eq!(game.include_platforms, ["Editor"]);
    assert!(!game.auto_referenced);
    assert_eq!(game.references[0].kind, UnityReferenceKind::Guid);
    assert!(game.references[0].resolved);
    assert_eq!(game.references[0].path.as_deref(), Some("Assets/UI/UI.asmdef"));
    assert_eq!(game.references[0].guid.as_deref(), Some(ui_guid));
    assert_eq!(game.references[0].assembly.as_deref(), Some("UI"));
    assert!(!game.references[1].resolved);
    assert_eq!(model.asmrefs.len(), 1);
    assert_eq!(model.asmrefs[0].reference.assembly.as_deref(), Some("UI"));
    assert!(model.diagnostics.contains(&UnityDiagnostic::MissingMeta { path: "Assets/UI/NoMeta.asmdef".into() }));
    assert!(model.diagnostics.contains(&UnityDiagnostic::UnresolvedReference {
        path: "Assets/Core/Game.asmdef".into(),
        reference: "Missing".into(),
    }));

    // The existing Unity identity still reports the same project.
    let project = host.project("main").unwrap();
    let info = ops::project::info(&project);
    assert_eq!(info.unity.unwrap().editor_version.as_deref(), Some("6000.0.62f1"));
    host.close_project("main");

    let ordinary = base.join("ConsoleApp");
    std::fs::create_dir_all(ordinary.join("Assets")).unwrap();
    host.open_project("main", &ordinary).unwrap();
    assert!(ops::unity::unity_project_model(&host, "main", ide_core::RequestId(1)).await.is_err());
    host.close_project("main");
}
const TINY_PNG: &str =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

/// A minimal com.unity.pipeline server for the project at `root`.
struct FakePipeline {
    port: u16,
    token: String,
    stop: Arc<std::sync::atomic::AtomicBool>,
    console: Arc<std::sync::Mutex<serde_json::Value>>,
    commands: Arc<std::sync::Mutex<Vec<String>>>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl FakePipeline {
    fn start(root: &std::path::Path) -> Self {
        use std::net::{Ipv4Addr, TcpListener};
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        listener.set_nonblocking(true).unwrap();
        let token = "integration-token".to_owned();
        let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let root_text = root.to_string_lossy().into_owned();
        let console = Arc::new(std::sync::Mutex::new(serde_json::json!({
            "entries": [],
            "cursor": 0,
            "session": "integration-session",
            "returned": 0,
            "dropped": false,
            "reset": false,
            "counts": {"error": 0, "warn": 0, "log": 0},
            "groundTruth": null,
        })));
        let commands = Arc::new(std::sync::Mutex::new(Vec::new()));
        let (state, auth, console_state, seen_commands) =
            (stop.clone(), token.clone(), console.clone(), commands.clone());
        let thread = std::thread::spawn(move || {
            use std::io::{Read, Write};
            while !state.load(std::sync::atomic::Ordering::Acquire) {
                let Ok((mut stream, _)) = listener.accept() else {
                    std::thread::sleep(Duration::from_millis(5));
                    continue;
                };
                let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                let mut buffer = Vec::new();
                let mut chunk = [0u8; 4096];
                let header_end = loop {
                    if let Some(pos) = buffer.windows(4).position(|w| w == b"\r\n\r\n") {
                        break pos;
                    }
                    match stream.read(&mut chunk) {
                        Ok(0) | Err(_) => break buffer.len(),
                        Ok(read) => buffer.extend_from_slice(&chunk[..read]),
                    }
                    if buffer.len() > 1024 * 1024 {
                        break buffer.len();
                    }
                };
                if buffer.len() < header_end + 4 {
                    continue;
                }
                let head = String::from_utf8_lossy(&buffer[..header_end]).into_owned();
                let request_line = head.lines().next().unwrap_or_default();
                let path = request_line.split_whitespace().nth(1).unwrap_or_default();
                let authorization = head
                    .lines()
                    .find_map(|line| {
                        line.split_once(':')
                            .filter(|(name, _)| name.trim().eq_ignore_ascii_case("authorization"))
                            .map(|(_, value)| value.trim().to_owned())
                    })
                    .unwrap_or_default();
                let mut body = buffer[header_end + 4..].to_vec();
                let content_length = head
                    .lines()
                    .find_map(|line| {
                        line.split_once(':')
                            .filter(|(name, _)| name.trim().eq_ignore_ascii_case("content-length"))
                            .and_then(|(_, value)| value.trim().parse::<usize>().ok())
                    })
                    .unwrap_or(0);
                while body.len() < content_length {
                    match stream.read(&mut chunk) {
                        Ok(0) | Err(_) => break,
                        Ok(read) => body.extend_from_slice(&chunk[..read]),
                    }
                }
                let (status, body) = if authorization != format!("Bearer {auth}") {
                    (401, "{\"error\":\"Unauthorized\"}".to_owned())
                } else if path == "/api/editor_status" {
                    (
                        200,
                        serde_json::json!({
                            "status": "ready",
                            "compiling": false,
                            "domainReloadInProgress": false,
                            "playMode": "playing",
                            "projectPath": root_text,
                        })
                        .to_string(),
                    )
                } else if path == "/api/exec" {
                    let request: serde_json::Value = serde_json::from_slice(&body).unwrap_or_default();
                    let command = request.get("command").and_then(|v| v.as_str()).unwrap_or_default();
                    seen_commands.lock().unwrap().push(command.to_owned());
                    let response = match command {
                        "script recompile" => serde_json::json!({
                            "success": true,
                            "result": {"status": "compiling"},
                        }),
                        "script recompile_status" => serde_json::json!({
                            "success": true,
                            "result": {
                                "status": "completed",
                                "failed": true,
                                "errors": [format!("{root_text}/Assets/Player.cs(4,2): error CS1002: ; expected")],
                                "compilationFailed": true,
                            },
                        }),
                        "script run_tests" | "run_tests" => serde_json::json!({
                            "success": true,
                            "result": "running",
                            "statusPath": "Temp/pipeline_test_status.json",
                        }),
                        "script test_status" | "test_status" => serde_json::json!({
                            "success": true,
                            "result": {
                                "status": "completed",
                                "duration": 0.75,
                                "summary": {"total": 2, "passed": 1, "failed": 1, "skipped": 0, "inconclusive": 0},
                                "results": [
                                    {"fullName": "Game.Tests.PlayerTests.PlayerMoves", "status": "Passed", "duration": 0.25},
                                    {
                                        "fullName": "Game.Tests.PlayerTests.PlayerDies",
                                        "status": "Failed",
                                        "duration": 0.5,
                                        "message": "Expected true",
                                        "stackTrace": "Game.Tests.PlayerTests.PlayerDies () (at Assets/Tests/PlayerTests.cs:42)",
                                    },
                                ],
                            },
                        }),
                        "console get" => serde_json::json!({
                            "success": true,
                            "result": console_state.lock().unwrap().clone(),
                        }),
                        "capture game_view" => serde_json::json!({
                            "success": true,
                            "result": {
                                "width": 1280,
                                "height": 720,
                                "encoding": "png",
                                "base64": TINY_PNG,
                                "bytes": 68,
                                "source": "screen",
                            },
                        }),
                        "capture scene_view" => serde_json::json!({
                            "success": true,
                            "result": {
                                "width": 800,
                                "height": 600,
                                "encoding": "png",
                                "base64": TINY_PNG,
                                "bytes": 68,
                                "source": "sceneView",
                            },
                        }),
                        other => serde_json::json!({"success": false, "error": format!("Command not found: {other}")}),
                    };
                    (200, response.to_string())
                } else {
                    (404, "{\"error\":\"Not Found\"}".to_owned())
                };
                let response = format!(
                    "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(response.as_bytes());
                let _ = stream.flush();
            }
        });
        Self { port, token, stop, console, commands, thread: Some(thread) }
    }

    fn open(&self, root: &std::path::Path) {
        std::fs::create_dir_all(root.join("Library/Pipeline")).unwrap();
        let descriptor = serde_json::json!({
            "pid": std::process::id(),
            "port": self.port,
            "projectPath": root.to_string_lossy(),
            "evalToken": self.token,
            "mode": "editor",
        });
        std::fs::write(root.join("Library/Pipeline/.unity-pipeline-port"), descriptor.to_string()).unwrap();
    }
}

impl Drop for FakePipeline {
    fn drop(&mut self) {
        self.stop.store(true, std::sync::atomic::Ordering::Release);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn pipeline_status_and_recompile_publish_problems() {
    use ide_core::event::{UnityPipelineState, UnityPlayMode, UnityRecompileResult};
    use ide_core::{IdeEvent, Severity};

    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("Game");
    for name in ["Assets", "ProjectSettings", "Library"] {
        std::fs::create_dir_all(root.join(name)).unwrap();
    }
    std::fs::write(root.join("ProjectSettings/ProjectVersion.txt"), "m_EditorVersion: 6000.7.0f1\n").unwrap();
    std::fs::write(root.join("Assets/Player.cs"), "class Player {}\n").unwrap();
    let pipeline = FakePipeline::start(&root);
    pipeline.open(&root);

    let states = Arc::new(std::sync::Mutex::new(Vec::new()));
    let diagnostics = Arc::new(std::sync::Mutex::new(Vec::new()));
    let (seen_states, seen_diagnostics) = (states.clone(), diagnostics.clone());
    let sink: ide_core::SharedSink = Arc::new(move |event| match event {
        IdeEvent::UnityPipeline { state } => seen_states.lock().unwrap().push(state),
        IdeEvent::Diagnostics { path, source, items } if source == "unity" => {
            seen_diagnostics.lock().unwrap().push((path, items));
        }
        _ => {}
    });
    let host =
        Host::new(ide_host::HostConfig { sink_for: Box::new(move |_| sink.clone()), ..common::host_config(&base) });
    host.open_project("main", &root).unwrap();
    host.set_project_trust(&root, true, false).await.unwrap();

    let playing =
        UnityPipelineState::Connected { play_mode: UnityPlayMode::Playing, compiling: false, domain_reload: false };
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    while ops::unity::unity_pipeline_state(&host, "main").await.unwrap() != playing {
        assert!(std::time::Instant::now() < deadline, "pipeline did not connect");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(states.lock().unwrap().contains(&playing));

    assert_eq!(
        ops::unity::unity_recompile_scripts(&host, "main", ide_core::RequestId(2)).await.unwrap(),
        UnityRecompileResult::Failed { errors: 1 }
    );
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    loop {
        let found =
            diagnostics.lock().unwrap().iter().find(|(path, _)| path.0 == root.join("Assets/Player.cs")).cloned();
        if let Some((_, items)) = found {
            assert_eq!(items.len(), 1);
            assert_eq!(items[0].severity, Severity::Error);
            assert_eq!(items[0].code.as_deref(), Some("CS1002"));
            break;
        }
        assert!(std::time::Instant::now() < deadline, "compiler diagnostics not published");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    host.close_project("main");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn pipeline_test_run_emits_progress_and_publishes_failures() {
    use ide_core::event::{UnityTestMode, UnityTestOutcome, UnityTestRunStatus};
    use ide_core::{IdeEvent, Severity};

    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("Game");
    for name in ["Assets/Tests", "ProjectSettings", "Library"] {
        std::fs::create_dir_all(root.join(name)).unwrap();
    }
    std::fs::write(root.join("ProjectSettings/ProjectVersion.txt"), "m_EditorVersion: 6000.7.0f1\n").unwrap();
    std::fs::write(root.join("Assets/Tests/PlayerTests.cs"), "class PlayerTests {}\n").unwrap();
    let pipeline = FakePipeline::start(&root);
    pipeline.open(&root);

    let tests = Arc::new(std::sync::Mutex::new(Vec::new()));
    let diagnostics = Arc::new(std::sync::Mutex::new(Vec::new()));
    let (seen_tests, seen_diagnostics) = (tests.clone(), diagnostics.clone());
    let sink: ide_core::SharedSink = Arc::new(move |event| match event {
        IdeEvent::UnityTests { run } => seen_tests.lock().unwrap().push(run),
        IdeEvent::Diagnostics { path, source, items } if source == "unity-tests" => {
            seen_diagnostics.lock().unwrap().push((path, items));
        }
        _ => {}
    });
    let host =
        Host::new(ide_host::HostConfig { sink_for: Box::new(move |_| sink.clone()), ..common::host_config(&base) });
    host.open_project("main", &root).unwrap();
    host.set_project_trust(&root, true, false).await.unwrap();

    let run = ops::unity::unity_run_tests(
        &host,
        "main",
        UnityTestMode::EditMode,
        Some("Player".into()),
        ide_core::RequestId(3),
    )
    .await
    .unwrap();
    assert_eq!(run.mode, UnityTestMode::EditMode);
    assert_eq!(run.filter.as_deref(), Some("Player"));
    assert_eq!(run.status, UnityTestRunStatus::Completed);
    assert_eq!(run.summary.total, 2);
    assert_eq!(run.summary.failed, 1);
    assert_eq!(run.results[1].status, UnityTestOutcome::Failed);
    assert_eq!(run.results[1].location.as_ref().unwrap().line, 42);
    {
        let emitted = tests.lock().unwrap();
        assert_eq!(emitted.first().unwrap().status, UnityTestRunStatus::Running);
        assert_eq!(emitted.iter().filter(|run| run.status == UnityTestRunStatus::Completed).count(), 1);
    }

    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    loop {
        let found = diagnostics
            .lock()
            .unwrap()
            .iter()
            .find(|(path, _)| path.0 == root.join("Assets/Tests/PlayerTests.cs"))
            .cloned();
        if let Some((_, items)) = found {
            assert_eq!(items.len(), 1);
            assert_eq!(items[0].severity, Severity::Error);
            assert!(items[0].message.contains("Game.Tests.PlayerTests.PlayerDies"));
            break;
        }
        assert!(std::time::Instant::now() < deadline, "failed test diagnostics not published");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    // Cancelling the request stops the run and reports the Cancelled status instead of a failure.
    let cancelled = ide_core::RequestId(4);
    host.cancel_request(cancelled);
    let run = ops::unity::unity_run_tests(&host, "main", UnityTestMode::PlayMode, None, cancelled).await.unwrap();
    assert_eq!(run.status, UnityTestRunStatus::Cancelled);
    assert_eq!(run.mode, UnityTestMode::PlayMode);
    assert_eq!(tests.lock().unwrap().last().unwrap().status, UnityTestRunStatus::Cancelled);
    host.close_project("main");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn pipeline_console_publishes_and_clears_console_diagnostics() {
    use ide_core::event::UnityConsoleLevel;
    use ide_core::{IdeEvent, Pos, Range, Severity};

    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("Game");
    for name in ["Assets/Scripts", "Packages/com.game.runtime", "ProjectSettings", "Library"] {
        std::fs::create_dir_all(root.join(name)).unwrap();
    }
    std::fs::write(root.join("ProjectSettings/ProjectVersion.txt"), "m_EditorVersion: 6000.7.0f1\n").unwrap();
    std::fs::write(root.join("Assets/Scripts/Player.cs"), "class Player {}\n").unwrap();
    std::fs::write(root.join("Packages/com.game.runtime/Player.cs"), "class RuntimePlayer {}\n").unwrap();
    let pipeline = FakePipeline::start(&root);
    *pipeline.console.lock().unwrap() = serde_json::json!({
        "entries": [{
            "seq": 7,
            "timestampUtc": "2026-01-02T03:04:05Z",
            "level": "warn",
            "logType": "Warning",
            "message": "Player health is low",
            "stackTrace": "Player.Update () (at Packages/com.game.runtime/Player.cs:9)",
            "seeded": false,
        }],
        "cursor": 7,
        "session": "session-7",
        "returned": 1,
        "dropped": false,
        "reset": false,
        "counts": {"error": 0, "warn": 1, "log": 0},
        "groundTruth": null,
    });
    pipeline.open(&root);

    let console_entries = Arc::new(std::sync::Mutex::new(Vec::new()));
    let diagnostics = Arc::new(std::sync::Mutex::new(Vec::new()));
    let (seen_console, seen_diagnostics) = (console_entries.clone(), diagnostics.clone());
    let sink: ide_core::SharedSink = Arc::new(move |event| match event {
        IdeEvent::UnityConsole { entries } => seen_console.lock().unwrap().extend(entries),
        IdeEvent::Diagnostics { path, source, items } if source == "unity-console" => {
            seen_diagnostics.lock().unwrap().push((path, items));
        }
        _ => {}
    });
    let host =
        Host::new(ide_host::HostConfig { sink_for: Box::new(move |_| sink.clone()), ..common::host_config(&base) });
    host.open_project("main", &root).unwrap();
    host.set_project_trust(&root, true, false).await.unwrap();
    let _ = ops::unity::unity_pipeline_state(&host, "main").await.unwrap();

    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    loop {
        let found =
            console_entries.lock().unwrap().iter().find(|entry| entry.message == "Player health is low").cloned();
        if let Some(entry) = found {
            assert_eq!(entry.level, UnityConsoleLevel::Warning);
            let location = entry.location.as_ref().unwrap();
            assert_eq!(location.file, root.join("Packages/com.game.runtime/Player.cs").to_string_lossy());
            assert_eq!((location.line, location.column), (9, 1));
            break;
        }
        assert!(std::time::Instant::now() < deadline, "console entries not published");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    let package = root.join("Packages/com.game.runtime/Player.cs");
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    loop {
        let found = diagnostics.lock().unwrap().iter().find(|(path, _)| path.0 == package).cloned();
        if let Some((_, items)) = found {
            assert_eq!(items.len(), 1);
            assert_eq!(items[0].severity, Severity::Warning);
            assert_eq!(items[0].range, Range::new(Pos::new(8, 0), Pos::new(8, 1)));
            assert_eq!(items[0].message, "Player health is low");
            assert_eq!(items[0].source.as_deref(), Some("unity-console"));
            break;
        }
        assert!(std::time::Instant::now() < deadline, "console diagnostics not published");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    *pipeline.console.lock().unwrap() = serde_json::json!({
        "entries": [],
        "cursor": 7,
        "session": "session-7",
        "returned": 0,
        "dropped": false,
        "reset": false,
        "counts": {"error": 0, "warn": 0, "log": 0},
        "groundTruth": null,
    });
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    loop {
        let cleared = diagnostics.lock().unwrap().iter().any(|(path, items)| path.0 == package && items.is_empty());
        if cleared {
            break;
        }
        assert!(std::time::Instant::now() < deadline, "stale console diagnostics not cleared");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    host.close_project("main");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn pipeline_capture_screenshot_writes_the_png_to_ide_temp_outside_the_project() {
    use ide_core::event::UnityScreenshotView;

    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("Game");
    for name in ["Assets", "ProjectSettings", "Library"] {
        std::fs::create_dir_all(root.join(name)).unwrap();
    }
    std::fs::write(root.join("ProjectSettings/ProjectVersion.txt"), "m_EditorVersion: 6000.7.0f1\n").unwrap();
    let pipeline = FakePipeline::start(&root);

    let host = Host::new(common::host_config(&base));
    host.open_project("main", &root).unwrap();
    host.set_project_trust(&root, true, false).await.unwrap();

    let missing =
        ops::unity::unity_capture_screenshot(&host, "main", UnityScreenshotView::Game, ide_core::RequestId(10))
            .await
            .unwrap_err();
    assert_eq!(missing.kind, ide_core::error::ErrorKind::Unavailable);
    assert_eq!(missing.message, "No Unity Editor Pipeline service has this project open");
    pipeline.open(&root);

    let cancelled = ide_core::RequestId(11);
    host.cancel_request(cancelled);
    let error =
        ops::unity::unity_capture_screenshot(&host, "main", UnityScreenshotView::Game, cancelled).await.unwrap_err();
    assert_eq!(error.kind, ide_core::error::ErrorKind::Cancelled);

    let game = ops::unity::unity_capture_screenshot(&host, "main", UnityScreenshotView::Game, ide_core::RequestId(12))
        .await
        .unwrap();
    assert_eq!(game.view, UnityScreenshotView::Game);
    assert_eq!((game.width, game.height), (1280, 720));
    let game_path = game.path.into_path_buf();
    let temp_dir = std::env::temp_dir();
    assert!(game_path.starts_with(&temp_dir), "{}", game_path.display());
    assert!(!game_path.starts_with(&root), "{}", game_path.display());
    assert!(!root.join("Temp").exists(), "captures never write into the project");
    assert!(std::fs::read(&game_path).unwrap().starts_with(b"\x89PNG\r\n\x1a\n"));

    let scene =
        ops::unity::unity_capture_screenshot(&host, "main", UnityScreenshotView::Scene, ide_core::RequestId(13))
            .await
            .unwrap();
    assert_eq!(scene.view, UnityScreenshotView::Scene);
    assert_eq!((scene.width, scene.height), (800, 600));
    let scene_path = scene.path.into_path_buf();
    assert!(scene_path.starts_with(&temp_dir));
    assert!(!scene_path.starts_with(&root));
    assert_ne!(game_path, scene_path);
    assert!(std::fs::read(&scene_path).unwrap().starts_with(b"\x89PNG\r\n\x1a\n"));
    assert_eq!(*pipeline.commands.lock().unwrap(), ["capture game_view".to_owned(), "capture scene_view".to_owned()]);
    let _ = std::fs::remove_file(game_path);
    let _ = std::fs::remove_file(scene_path);
    host.close_project("main");
}
