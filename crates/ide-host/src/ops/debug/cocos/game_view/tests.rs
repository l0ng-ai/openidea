use super::*;
use crate::ops::debug::{debug_cocos_game_view, debug_start_cocos_game_view};
use std::fs;

/// Opt in with a disposable Creator project. The test never closes an editor.
/// The launcher also requires a separate test profile when starting an instance.
#[cfg(windows)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn live_creator_game_view() {
    let Some(path) = std::env::var_os("OPENIDEA_COCOS_GAME_FIXTURE").filter(|v| !v.is_empty()) else {
        return;
    };
    let root = ide_core::canonicalize(path).unwrap();
    assert!(ide_workspace::cocos::is_project(&root));
    let base = tempfile::tempdir_in(env!("CARGO_MANIFEST_DIR")).unwrap();
    let host = Host::new(crate::HostConfig::for_test(base.path())).with_local_desktop();
    host.open_project("game", &root).unwrap();
    host.set_project_trust(&root, true, false).await.unwrap();
    let mut view = if let Ok(editor) = std::env::var("OPENIDEA_COCOS_TEST_EDITOR")
        && !editor.trim().is_empty()
    {
        let profile = std::env::var_os("OPENIDEA_COCOS_TEST_PROFILE").expect("Use a disposable Creator profile");
        assert!(Path::new(&profile).is_dir(), "Create the isolated profile directory before launch");
        debug_start_cocos_game_view(&host, "game", editor).await.unwrap()
    } else {
        debug_cocos_game_view(&host, "game").await.unwrap()
    };
    let game = &config().game_view;
    let deadline = Instant::now() + Duration::from_millis(game.startup_timeout_ms);
    let mut last = String::new();
    loop {
        if view.state != last {
            eprintln!("Game View state: {}", view.state);
            last.clone_from(&view.state);
        }
        if view.state == "ready" {
            break;
        }
        assert!(matches!(view.state.as_str(), "waiting" | "notRunning"), "{view:?}");
        assert!(Instant::now() < deadline, "Timed out waiting for Game View: {view:?}");
        tokio::time::sleep(Duration::from_millis(game.poll_interval_ms)).await;
        view = debug_cocos_game_view(&host, "game").await.unwrap();
    }
    let row = view.target.expect("Expected a verified Game View target");
    let target = &row.cocos;
    assert_eq!(row.process.kind, AttachKind::Cocos);
    assert_eq!(row.process.adapter, config().debug_adapter);
    assert!(row.process.pid > 0 && row.process.port.is_some());
    assert_eq!(row.process.host.as_deref(), Some(game.debug_host.as_str()));
    assert_eq!(target.r#type, game.adapter_type);
    assert_eq!(target.url, target.url_filter);
    assert_eq!(target.web_root, to_ipc(&root));
    let socket = target.web_socket_debugger_url.as_deref().unwrap();
    // Exercise the same preflight as debug_start with the picker fields, then
    // release the guard so the external DAP check can use the verified socket.
    let project = host.project("game").unwrap();
    let mut launch = ide_dap::LaunchConfig {
        name: row.process.name.clone(),
        adapter: row.process.adapter.clone(),
        request: "attach".into(),
        program: None,
        args: Vec::new(),
        cwd: Some(target.web_root.clone().into()),
        env: BTreeMap::new(),
        elevated: false,
        extra_json: Some(
            serde_json::json!({
                "type":target.r#type,
                "websocketAddress":socket,
                "sourceMaps":target.source_maps,
                "outFiles":[format!("{}/{}/**/*.js", target.web_root, game.editor_output)],
                "autoAttachChildProcesses":false,
                "attachExistingChildren":false,
                "restart":false,
                "continueOnAttach":true,
                "__cocosGameView":{"pid":row.process.pid, "port":row.process.port, "url":target.url},
            })
            .to_string(),
        ),
    };
    let guard = attach::begin(&host, "game", &project, &mut launch)
        .await
        .unwrap()
        .expect("The host must recognize the Game View selection");
    let forwarded: Value = serde_json::from_str(launch.extra_json.as_deref().unwrap()).unwrap();
    assert!(forwarded.get("__cocosGameView").is_none());
    assert_eq!(forwarded["websocketAddress"], socket);
    assert_eq!(forwarded["type"], game.adapter_type);
    assert_eq!(forwarded["__workspaceFolder"], "");
    assert!(target_lock(socket).try_lock_owned().is_err());
    drop(guard);
    assert!(target_lock(socket).try_lock_owned().is_ok());
    eprintln!("GAME_VIEW_TARGET={}", serde_json::to_string(&row).unwrap());
}

#[cfg(not(windows))]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn game_view_is_unsupported_even_for_a_trusted_local_creator_project() {
    let dir = tempfile::tempdir_in(env!("CARGO_MANIFEST_DIR")).unwrap();
    let base = ide_core::canonicalize(dir.path()).unwrap();
    let root = base.join("game");
    fs::create_dir_all(root.join("assets")).unwrap();
    fs::write(root.join("package.json"), r#"{"creator":{"version":"3.8.8"}}"#).unwrap();
    let host = Host::new(crate::HostConfig::for_test(&base)).with_local_desktop();
    host.open_project("game", &root).unwrap();
    host.set_project_trust(&root, true, false).await.unwrap();
    for view in [
        debug_cocos_game_view(&host, "game").await.unwrap(),
        debug_start_cocos_game_view(&host, "game", String::new()).await.unwrap(),
    ] {
        assert_eq!(view.state, "unsupported");
        assert!(view.target.is_none() && view.editor_path.is_none());
    }
}

#[test]
fn reservation_covers_concurrent_start_and_the_process_visibility_gap() {
    let key = "isolated-start-test";
    let job = Starting::reserve(key).unwrap();
    assert!(Starting::reserve(key).is_none());
    Starting::observed(key);
    assert!(Starting::pending(key));
    drop(job);
    let job = Starting::reserve(key).unwrap();
    job.spawned();
    assert!(Starting::pending(key));
    assert!(Starting::reserve(key).is_none());
    Starting::observed(key);
    assert!(!Starting::pending(key));
    assert!(Starting::reserve(key).is_some());
}

#[tokio::test]
async fn pending_attach_prevents_probing_the_same_socket_only() {
    let socket = "ws://127.0.0.1:9301/devtools/page/a";
    let guard = target_lock(socket).lock_owned().await;
    assert!(target_lock(socket).try_lock_owned().is_err());
    assert!(target_lock("ws://127.0.0.1:9301/devtools/page/b").try_lock_owned().is_ok());
    drop(guard);
    assert!(target_lock(socket).try_lock_owned().is_ok());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn game_view_ipc_rejects_restricted_headless_and_non_creator_projects() {
    let dir = tempfile::tempdir_in(env!("CARGO_MANIFEST_DIR")).unwrap();
    let base = ide_core::canonicalize(dir.path()).unwrap();
    let host = Host::new(crate::HostConfig::for_test(&base)).with_local_desktop();
    for name in ["restricted", "unity", "unreal", "web"] {
        let root = base.join(name);
        fs::create_dir_all(root.join("assets")).unwrap();
        let package = if name == "web" { "{}" } else { r#"{"creator":{"version":"3.8.8"}}"# };
        fs::write(root.join("package.json"), package).unwrap();
        if name == "unreal" {
            fs::write(root.join("Game.uproject"), "{}").unwrap();
        }
        if name == "unity" {
            fs::create_dir_all(root.join("ProjectSettings")).unwrap();
            fs::write(root.join("ProjectSettings/ProjectVersion.txt"), "m_EditorVersion: 6000.0.0f1").unwrap();
        }
        host.open_project(name, &root).unwrap();
        host.set_project_trust(&root, name != "restricted", false).await.unwrap();
        assert!(debug_cocos_game_view(&host, name).await.is_err(), "{name}");
        assert!(debug_start_cocos_game_view(&host, name, String::new()).await.is_err(), "{name}");
    }
    let headless = Host::new(crate::HostConfig::for_test(&base));
    let root = base.join("restricted");
    headless.open_project("server", &root).unwrap();
    headless.set_project_trust(&root, true, false).await.unwrap();
    assert!(debug_cocos_game_view(&headless, "server").await.is_err());
    assert!(debug_start_cocos_game_view(&headless, "server", String::new()).await.is_err());
}
