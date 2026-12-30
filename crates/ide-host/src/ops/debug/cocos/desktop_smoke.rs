//! Opt-in host-to-adapter tests for the two disposable Creator fixtures.
//! Run one ignored test at a time. The browser/editor must already be running
//! with its own profile under OPENIDEA_COCOS_SMOKE_WORK (packages/.work).
//! OPENIDEA_COCOS_SMOKE_NODE names the Node executable for the local js-debug.

use super::*;
use crate::{HostConfig, ops::debug};
use futures::FutureExt;
use ide_core::{DebugSessionId, IdeEvent, event::DebugEvent};
use ide_dap::{Breakpoint, LaunchConfig, StackFrame, StepKind};
use serde_json::json;
use std::{env, fs, panic::AssertUnwindSafe, path::PathBuf};
use tokio::{sync::mpsc, time::timeout};

const WINDOW: &str = "creator-smoke";
type Stop = (DebugSessionId, i64, String);

#[derive(Clone, Copy, PartialEq)]
enum Mode {
    GameView,
    Browser,
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires a running isolated EditorViewTest Game View"]
async fn live_desktop_game_view() {
    run(Mode::GameView).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires OPENIDEA_COCOS_PREVIEW_PID and OPENIDEA_COCOS_CDP for an isolated preview"]
async fn live_desktop_browser() {
    run(Mode::Browser).await;
}

fn path(name: &str) -> PathBuf {
    let value = PathBuf::from(env::var_os(name).unwrap_or_else(|| panic!("Set {name}")));
    assert!(value.is_absolute());
    ide_core::canonicalize(value).unwrap()
}

fn fixture(work: &Path, mode: Mode) -> (PathBuf, bool) {
    let editor = work.join("game-view-check/EditorViewTest");
    let browser = work.join("CreatorFixture");
    let root = match mode {
        Mode::GameView => editor.clone(),
        Mode::Browser if env::var_os("OPENIDEA_COCOS_FIXTURE").is_some() => path("OPENIDEA_COCOS_FIXTURE"),
        Mode::Browser => browser.clone(),
    };
    let root = ide_core::canonicalize(root).unwrap();
    assert!(root == editor || root == browser, "Only the two isolated projects are allowed");
    let uuid = env::var("OPENIDEA_COCOS_SMOKE_UUID").expect("Provide the expected fixture project UUID");
    assert!(!uuid.is_empty());
    let package = local_file(&root, Path::new("package.json")).unwrap();
    let marker: Value = serde_json::from_slice(&fs::read(package).unwrap()).unwrap();
    assert_eq!(marker["uuid"], uuid);
    assert!(ide_workspace::cocos::is_project(&root));
    let periodic = root == editor;
    (root, periodic)
}

fn desktop(work: &Path, base: &Path) -> (Host, mpsc::UnboundedReceiver<Stop>) {
    let node = path("OPENIDEA_COCOS_SMOKE_NODE");
    let server = local_file(work, Path::new("js-debug/src/dapDebugServer.js")).unwrap();
    assert!(node.is_file());
    let mut cfg = HostConfig::for_test(base);
    // Keep the real TCP launcher, port allocation, child adapter and shutdown.
    // Override only the command in this host's in-memory language registry.
    let mut languages = cfg.languages.all();
    let mut found = false;
    for debugger in languages.iter_mut().filter_map(|language| language.debugger.as_mut()) {
        if debugger.adapter == config().debug_adapter {
            debugger.command = to_ipc(&node);
            debugger.args.insert(0, to_ipc(&server));
            found = true;
        }
    }
    assert!(found, "No built-in JavaScript debugger configuration");
    cfg.languages = Arc::new(ide_language::LanguageRegistry::from_configs(languages));
    let (tx, rx) = mpsc::unbounded_channel();
    cfg.sink_for = Box::new(move |_| {
        let tx = tx.clone();
        Arc::new(move |event: IdeEvent| {
            let IdeEvent::Debug { session, event } = event else { return };
            match event {
                DebugEvent::Stopped { thread_id, reason, .. } => {
                    let _ = tx.send((session, thread_id, reason));
                }
                DebugEvent::Output { category, output } if category == "stderr" => {
                    eprintln!("js-debug: {}", output.chars().take(500).collect::<String>());
                }
                _ => {}
            }
        })
    });
    (Host::new(cfg).with_local_desktop(), rx)
}

async fn browser(work: &Path, root: &Path) -> CocosProcess {
    let pid: u32 = env::var("OPENIDEA_COCOS_PREVIEW_PID").unwrap().parse().unwrap();
    let port: u16 = env::var("OPENIDEA_COCOS_CDP").unwrap().parse().unwrap();
    let http = env::var("OPENIDEA_COCOS_HTTP").ok().map(|v| v.parse::<u16>().unwrap());
    // Restrict discovery to the explicitly selected disposable browser.
    let process = ide_dap::attach::list_processes().unwrap().into_iter().find(|p| p.pid == pid).unwrap();
    let profile = format!("{}{}/", config().user_data_dir_argument, to_ipc(work));
    let args = process.args.replace('\\', "/").replace('"', "").to_ascii_lowercase();
    assert!(args.contains(&profile.to_ascii_lowercase()), "Expected an isolated browser profile");
    let candidate = cocos_attach::browser_candidate(&process).expect("Expected a local Chromium process");
    assert_eq!(candidate.port, port);
    let client = client().unwrap();
    let browsers = browsers(&client, Vec::new(), vec![candidate]).await;
    // Require the project script in the import map even with an explicit HTTP port.
    let mut previews = preview::discover(&client, root, &browsers, None).await;
    if let Some(port) = http {
        previews.retain(|url| url.port_or_known_default() == Some(port));
    }
    let mut targets = rows(root, &previews, &browsers);
    assert_eq!(targets.len(), 1, "Expected one verified preview for this fixture");
    resolve_sockets(&client, &mut targets).await;
    let target = targets.pop().unwrap();
    assert_eq!((target.process.pid, target.process.port), (pid, Some(port)));
    target
}

async fn select(host: &Host, work: &Path, root: &Path, mode: Mode) -> CocosProcess {
    if mode == Mode::Browser {
        return browser(work, root).await;
    }
    let game = &config().game_view;
    timeout(Duration::from_millis(game.startup_timeout_ms), async {
        loop {
            let view = debug::debug_cocos_game_view(host, WINDOW).await.unwrap();
            if view.state == "ready" {
                return view.target.unwrap();
            }
            assert!(matches!(view.state.as_str(), "waiting" | "unavailable"), "{view:?}");
            tokio::time::sleep(Duration::from_millis(game.poll_interval_ms)).await;
        }
    })
    .await
    .expect("Game View did not become available")
}

fn launch(row: &CocosProcess, mode: Mode) -> LaunchConfig {
    let cfg = config();
    let target = &row.cocos;
    let socket = target.web_socket_debugger_url.as_deref().unwrap();
    let port = row.process.port.unwrap();
    assert_eq!(row.process.kind, AttachKind::Cocos);
    assert_eq!(row.process.adapter, cfg.debug_adapter);
    assert_eq!(target.url_filter, target.url);
    let extra = if mode == Mode::GameView {
        assert_eq!(target.r#type, cfg.game_view.adapter_type);
        json!({
            "type": target.r#type, "websocketAddress": socket, "sourceMaps": cfg.source_maps,
            "outFiles": [format!("{}/{}/**/*.js", target.web_root, cfg.game_view.editor_output)],
            "autoAttachChildProcesses": false, "attachExistingChildren": false,
            "restart": false, "continueOnAttach": true,
            "__cocosGameView": {"pid": row.process.pid, "port": port, "url": target.url}
        })
    } else {
        assert!(cocos_attach::valid_browser_socket(socket, port));
        let ui: Value =
            serde_json::from_str(include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../ide-dap/src/cocos_debug.json")))
                .unwrap();
        json!({
            "type": target.r#type, "address": row.process.host, "port": port,
            "url": target.url, "urlFilter": target.url_filter, "webRoot": target.web_root,
            "sourceMaps": target.source_maps, "skipFiles": target.skip_files, "timeout": target.timeout,
            "resolveSourceMapLocations": ui["resolveSourceMapLocations"], "enableDWARF": ui["enableDWARF"],
            "inspectUri": socket, "webSocketDebuggerUrl": socket
        })
    };
    LaunchConfig {
        name: format!("{} ({})", row.process.name, row.process.pid),
        adapter: row.process.adapter.clone(),
        request: "attach".into(),
        program: None,
        args: Vec::new(),
        cwd: Some(target.web_root.clone().into()),
        env: BTreeMap::new(),
        elevated: false,
        extra_json: Some(extra.to_string()),
    }
}

// Only CreatorFixture runs once. Reload that isolated document after js-debug has
// configured its child. EditorViewTest calls sample() periodically in both modes.
async fn reload_once(host: &Host, parent: DebugSessionId, url: &str) {
    let guard =
        format!("typeof window === 'object' && location.href === {} && document.readyState === 'complete'", json!(url));
    loop {
        for child in debug::debug_sessions(host, WINDOW).unwrap().into_iter().filter(|s| s.parent == Some(parent)) {
            let ready =
                debug::debug_evaluate_in(host, child.id, None, format!("({guard}) ? 1 : 0"), Some("repl".into()));
            if ready.await.is_ok_and(|v| v.value == "1") {
                let expression = format!("({guard}) && window.requestAnimationFrame(() => location.reload())");
                debug::debug_evaluate_in(host, child.id, None, expression, Some("repl".into())).await.unwrap();
                return;
            }
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

async fn inspect(host: &Host, page: DebugSessionId, frame: &StackFrame, expected: &str) {
    let scopes = debug::debug_scopes(host, page, frame.id).await.unwrap();
    let locals = scopes.iter().find(|s| s.name.to_ascii_lowercase().starts_with("local")).expect("No local scope");
    let vars = debug::debug_variables(host, page, locals.variables_reference).await.unwrap();
    let receiver = if let Some(this) = vars.iter().find(|v| v.name == "this") {
        this.variables_reference
    } else {
        debug::debug_evaluate_in(host, page, Some(frame.id), "this".into(), Some("watch".into()))
            .await
            .unwrap()
            .variables_reference
    };
    assert!(receiver > 0);
    let fields = debug::debug_variables(host, page, receiver).await.unwrap();
    let field = fields.iter().find(|v| v.name == "count").expect("Missing count in Variables");
    let watch =
        debug::debug_evaluate_in(host, page, Some(frame.id), "this.count".into(), Some("watch".into())).await.unwrap();
    assert_eq!(field.value, expected);
    assert_eq!(watch.value, field.value);
    let console =
        debug::debug_evaluate_in(host, page, Some(frame.id), "this.count".into(), Some("repl".into())).await.unwrap();
    assert_eq!(console.value, field.value);
    eprintln!("{}:{} Variables, Watch and console agree on this.count = {expected}", frame.name, frame.line + 1);
}

async fn run(mode: Mode) {
    let work = path("OPENIDEA_COCOS_SMOKE_WORK");
    assert!(work.ends_with("packages/.work"));
    let (root, periodic) = fixture(&work, mode);
    let temp = tempfile::tempdir_in(&work).unwrap();
    let (host, mut stops) = desktop(&work, temp.path());
    host.open_project(WINDOW, &root).unwrap();
    host.set_project_trust(&root, true, false).await.unwrap();
    let source = local_file(&root, Path::new("assets/FixtureComponent.ts")).unwrap();
    let (method, statement) = if periodic { ("sample", "this.count += 1;") } else { ("onLoad", "this.count++;") };
    let script = fs::read_to_string(&source).unwrap();
    let line = script.lines().position(|s| s.trim() == statement).expect("Fixture changed") as u32;
    let breakpoint = Breakpoint {
        line,
        enabled: true,
        condition: None,
        hit_condition: None,
        log_message: None,
        suspend_thread: false,
    };
    debug::debug_set_breakpoints(&host, WINDOW, source.clone(), vec![breakpoint]).await.unwrap();
    let mut row = select(&host, &work, &root, mode).await;
    assert_eq!(row.cocos.web_root, to_ipc(&root));
    let attempts = if periodic { 2 } else { 1 };
    for attempt in 1..=attempts {
        let parent = debug::debug_start(&host, WINDOW, launch(&row, mode)).await.unwrap();
        eprintln!("Host attached {} with PID {} (pass {attempt})", row.process.name, row.process.pid);
        let mut paused = None;
        let check = async {
            if !periodic {
                reload_once(&host, parent, &row.process.command_line).await;
            }
            for (ordinal, expected) in ["breakpoint", "step"].into_iter().enumerate() {
                let (page, thread, reason) = stops.recv().await.expect("Host stopped delivering debug events");
                let previous = paused.replace((page, thread));
                assert_eq!(reason, expected);
                let sessions = debug::debug_sessions(&host, WINDOW).unwrap();
                assert!(sessions.iter().any(|s| s.parent == Some(parent) && s.id == page));
                assert_eq!(debug::debug_capabilities(&host, page).unwrap().js_page, mode == Mode::Browser);
                if let Some(last) = previous {
                    assert_eq!(last, (page, thread));
                }
                let frames = debug::debug_stack_trace(&host, page, thread).await.unwrap();
                let frame = frames.first().expect("The paused thread has no stack");
                let mapped = frame.path.as_deref().is_some_and(|p| to_ipc(p).eq_ignore_ascii_case(&to_ipc(&source)));
                eprintln!("{reason}: child {page:?}, thread {thread}, {}:{}", frame.name, frame.line + 1);
                if ordinal == 0 {
                    assert!(mapped && frame.name.contains(method), "Wrong source frame: {frame:?}");
                    assert_eq!(frame.line, line);
                    let states = debug::debug_breakpoint_states(&host, source.clone()).unwrap();
                    assert!(states.iter().any(|bp| bp.line == line && bp.verified), "Unverified: {states:?}");
                    assert!(
                        states.iter().all(|bp| bp.message.as_deref() != Some("breakpoint.provisionalBreakpoint")),
                        "A provisional hint survived verification: {states:?}"
                    );
                    inspect(&host, page, frame, "1").await;
                    debug::debug_step(&host, page, thread, StepKind::Over).await.unwrap();
                } else if mapped && frame.name.contains(method) {
                    assert_eq!(frame.line, line + 1);
                    inspect(&host, page, frame, "2").await;
                } else {
                    // onLoad's only statement can step directly back into the browser fixture.
                    assert!(!periodic && !frame.name.contains(method), "Wrong step target: {frame:?}");
                }
            }
        };
        // Always detach, including on assertion failures and timeouts. Thread zero is valid.
        let result = AssertUnwindSafe(timeout(Duration::from_secs(60), check)).catch_unwind().await;
        let resumed = if let Some((page, thread)) = paused
            && debug::debug_session_suspended(&host, page) == Some(true)
        {
            debug::debug_resume(&host, page, thread).await
        } else {
            Ok(())
        };
        let detached = debug::debug_stop(&host, parent).await;
        result
            .unwrap_or_else(|panic| std::panic::resume_unwind(panic))
            .expect("Timed out waiting for script execution");
        resumed.unwrap();
        detached.unwrap();
        assert!(debug::debug_sessions(&host, WINDOW).unwrap().is_empty());
        let current = select(&host, &work, &root, mode).await;
        assert_eq!(current, row, "The original target did not survive detach");
        row = current;
        eprintln!("Detached both sessions and verified the same live target");
    }
    host.close_project(WINDOW);
}
