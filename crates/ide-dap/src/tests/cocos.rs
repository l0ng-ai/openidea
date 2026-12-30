use super::*;

#[cfg(windows)]
#[tokio::test]
async fn cocos_detach_releases_the_adapter_started_by_the_windows_wrapper() {
    use tokio::io::AsyncBufReadExt;

    // Match the managed js-debug command. Its Node child is already listening
    // by the time the session receives the wrapper process from the launcher.
    struct Wrapper(FakeLauncher, Mutex<Option<tokio::process::Child>>);
    impl AdapterLauncher for Wrapper {
        fn launch(&self, spec: AdapterSpec, reuse: Option<u16>) -> LaunchFuture {
            let io = self.0.launch(spec, reuse);
            let child = self.1.lock().take();
            Box::pin(async move { Ok(AdapterIo { child, ..io.await? }) })
        }
    }
    struct Cleanup(ide_core::process::ProcessTree);
    impl Drop for Cleanup {
        fn drop(&mut self) {
            self.0.terminate();
        }
    }
    let mut command = tokio::process::Command::new(std::env::current_exe().unwrap());
    ide_core::process::prepare(command.as_std_mut());
    let mut child = command
        .args(["--exact", "tests::windows_debuggee_process", "--ignored", "--nocapture"])
        .env("OPENIDEA_TEST_DEBUGGEE", "wrapper")
        .stdout(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let port: u16 = loop {
        let line = lines.next_line().await.unwrap().unwrap();
        if let Some(port) = line.split("LISTENING ").nth(1) {
            break port.parse().unwrap();
        }
    };
    let cleanup = Cleanup(ide_core::process::ProcessTree::capture(child.id().unwrap()));
    let log: Log = Arc::default();
    let launcher = Wrapper(FakeLauncher { log: log.clone(), script: Script::default() }, Mutex::new(Some(child)));
    let manager = DebugManager::with_launcher(Arc::new(LanguageRegistry::from_configs(Vec::new())), Arc::new(launcher));
    let (owner, _) = recording_owner("main");
    let config = LaunchConfig { request: "attach".into(), ..js_config(&cocos_attach::config().browser_edge) };
    let session = manager.start(config, owner).await.unwrap();
    assert!(std::net::TcpListener::bind(("127.0.0.1", port)).is_err());
    manager.stop(session).await.unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        while cleanup.0.is_running() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the js-debug server outlived its wrapper");
    let _listener = std::net::TcpListener::bind(("127.0.0.1", port)).unwrap();
    let messages = log.lock();
    let detach = messages.iter().find(|m| m["command"] == "disconnect").unwrap();
    assert_eq!(detach["arguments"]["terminateDebuggee"], false);
}

#[tokio::test]
async fn cocos_attach_preserves_the_browser_type_and_uses_the_page_session_for_typescript() {
    let cfg = cocos_attach::config();
    for ty in [&cfg.browser_chrome, &cfg.browser_edge] {
        let h = harness(Script { start_debugging: true, ..Script::default() });
        let url = cfg.preview_url_template.replace("{port}", "7456");
        let target = json!({
            "type": ty, "port": 9333, "address": "127.0.0.1", "url": url,
            "urlFilter": url, "webRoot": "/p", "sourceMaps": cfg.source_maps, "skipFiles": cfg.skip_files,
        });
        let config = LaunchConfig { request: "attach".into(), extra_json: Some(target.to_string()), ..js_config(ty) };
        let browser = h.start(config).await.unwrap();
        let page = child_of(&h, browser).await;
        assert!(h.manager.capabilities(page).unwrap().js_page);
        assert!(!h.manager.capabilities(browser).unwrap().js_page);
        let attach = &requests(&h, "attach")[0];
        for (key, value) in target.as_object().unwrap() {
            assert_eq!(&attach[key], value);
        }
        assert!(attach.get("userDataDir").is_none());
        h.manager.set_breakpoints(&h.owner.key, PathBuf::from("/p/assets/Hero.ts"), vec![bp(4)]).await.unwrap();
        assert!(requests(&h, "setBreakpoints").iter().any(|args| {
            args["source"]["path"].as_str().is_some_and(|path| path.ends_with("Hero.ts"))
                && args["breakpoints"][0]["line"] == 5
        }));
        h.manager.stop(browser).await.unwrap();
    }
}

#[tokio::test]
async fn cocos_game_view_attaches_to_the_page_and_disconnects_without_terminating_creator() {
    let cfg = cocos_attach::config();
    let game = &cfg.game_view;
    let h = harness(Script {
        start_debugging: true,
        child_request: Some(json!({
            "request": "attach",
            "configuration": {
                "isChild": true, "name": game.display_name, "type": game.adapter_type, "__pendingTargetId": "page"
            }
        })),
        continue_reply: Some(json!({"allThreadsContinued": true})),
        ..Script::default()
    });
    let target = json!({
        "type": game.adapter_type,
        "websocketAddress": format!("ws://{}:9333{}ABC", game.debug_host, cfg.cdp_page_path),
        "outFiles": [format!("/p/{}/**/*.js", game.editor_output)],
        "sourceMaps": cfg.source_maps, "autoAttachChildProcesses": false, "attachExistingChildren": false,
        "restart": false, "continueOnAttach": true,
    });
    let config = LaunchConfig {
        request: "attach".into(),
        env: BTreeMap::new(),
        extra_json: Some(target.to_string()),
        ..js_config(&game.adapter_type)
    };
    let root = h.start(config).await.unwrap();
    let page = child_of(&h, root).await;
    tokio::time::timeout(Duration::from_secs(2), async {
        while h.manager.session_suspended(page) != Some(true) {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the Game View child did not stop");
    let attaches = requests(&h, "attach");
    assert_eq!(attaches.len(), 2);
    for (key, value) in target.as_object().unwrap() {
        assert_eq!(&attaches[0][key], value);
    }
    assert_eq!(attaches[0]["cwd"], "/p");
    for key in ["address", "port", "processId", "userDataDir", "url"] {
        assert!(attaches[0].get(key).is_none(), "unexpected {key}");
    }
    assert_eq!(attaches[1]["__pendingTargetId"], "page");
    assert!(h.manager.capabilities(page).unwrap().live_evaluate);
    // The embedded webview reports thread zero for its script execution context.
    h.manager.stack_trace(page, 0).await.unwrap();
    h.manager.resume(page, 0).await.unwrap();
    assert_eq!(h.request("stackTrace")["arguments"]["threadId"], 0);
    assert_eq!(h.request("continue")["arguments"]["threadId"], 0);
    h.manager.stop(root).await.unwrap();
    assert_eq!(requests(&h, "disconnect"), vec![json!({"terminateDebuggee": false, "restart": false}); 2]);
    assert!(requests(&h, "terminate").is_empty());
}

#[tokio::test]
async fn js_debug_verification_clears_only_the_resolved_provisional_hint() {
    let h = harness(Script::default());
    let path = PathBuf::from("/project/assets/Component.ts");
    h.manager.set_breakpoints(&h.owner.key, path.clone(), vec![bp(3), bp(6)]).await.unwrap();
    let hint = "breakpoint.provisionalBreakpoint";
    for index in 0..2 {
        let pending = json!({"id": index + 1, "verified": false, "message": hint});
        assert!(h.manager.update_breakpoint_state(&path, index, &pending));
    }
    assert!(h.manager.update_breakpoint_state(&path, 0, &json!({"id": 1, "verified": true, "line": 4})));
    let states = h.manager.breakpoint_states(&path);
    assert_eq!(states[0], BreakpointState { line: 3, verified: true, message: None });
    assert!(!states[1].verified);
    assert_eq!(states[1].message.as_deref(), Some(hint));
}
