use super::*;
use serde_json::json;
use std::{fs, net::Ipv4Addr, path::PathBuf};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

fn url(port: u16) -> String {
    config().preview_url_template.replace("{port}", &port.to_string())
}

/// Opt in with a dedicated Chromium PID serving one Creator preview tab.
/// Restrict discovery to that browser, then check the manual launch path too.
#[tokio::test]
async fn live_creator_browser_is_recognized_by_process_and_preview() {
    let Some(pid) = std::env::var("OPENIDEA_COCOS_PREVIEW_PID").ok() else { return };
    let pid = pid.parse::<u32>().unwrap();
    let cdp = std::env::var("OPENIDEA_COCOS_CDP").unwrap().parse::<u16>().unwrap();
    let root = ide_core::canonicalize(PathBuf::from(std::env::var_os("OPENIDEA_COCOS_FIXTURE").unwrap())).unwrap();
    assert!(ide_workspace::cocos::is_project(&root));
    let process = ide_dap::attach::list_processes().unwrap().into_iter().find(|p| p.pid == pid).unwrap();
    let candidate = cocos_attach::browser_candidate(&process).expect("Expected a dedicated Chromium debug profile");
    assert_eq!(candidate.port, cdp);
    let browser_type = candidate.browser_type.clone();
    let client = client().unwrap();
    let browsers = browsers(&client, Vec::new(), vec![candidate]).await;
    let verified = preview::discover(&client, &root, &browsers, None).await;
    let mut targets = rows(&root, &verified, &browsers);
    resolve_sockets(&client, &mut targets).await;
    assert_eq!(targets.len(), 1);
    let row = &targets[0];
    assert_eq!((row.process.kind, row.process.pid, row.process.port), (AttachKind::Cocos, pid, Some(cdp)));
    let target = &row.cocos;
    assert_eq!(target.web_root, to_ipc(&root));
    assert_eq!(target.r#type, browser_type);
    assert_eq!(target.url_filter, target.url);
    assert!(target.web_socket_debugger_url.is_some());
    let port = verified[0].port().unwrap();
    let manual = preview::discover(&client, &root, &[], Some(port)).await;
    let launch = rows(&root, &manual, &[]);
    assert_eq!(launch.len(), 1);
    assert_eq!(launch[0].process.port, None);
    assert_eq!(launch[0].process.command_line, url(port));
    eprintln!("Verified Creator page on preview port {port}, {browser_type} PID {pid}, CDP {cdp}");
}

#[test]
fn project_relative_browser_profiles_cannot_escape_the_current_root() {
    let dir = tempfile::tempdir_in(env!("CARGO_MANIFEST_DIR")).unwrap();
    let cfg = config();
    let file = dir.path().join(&cfg.dev_tools_active_port_file);
    fs::write(&file, format!("9345\n{}browser-1\n", cfg.cdp_browser_path)).unwrap();
    assert_eq!(project_port(dir.path(), &cfg.dev_tools_active_port_file), Some(9345));
    assert_eq!(project_port(dir.path(), file.to_str().unwrap()), None);
    assert_eq!(project_port(dir.path(), "../DevToolsActivePort"), None);
    assert!(endpoint("http://example.invalid:{port}/json/list", 9345).is_none());
    assert!(endpoint("http://user@127.0.0.1:{port}/json/list", 9345).is_none());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn only_trusted_local_creator_windows_are_eligible() {
    let dir = tempfile::tempdir_in(env!("CARGO_MANIFEST_DIR")).unwrap();
    let base = ide_core::canonicalize(dir.path()).unwrap();
    let host = Host::new(crate::HostConfig::for_test(&base));
    for name in ["current", "restricted", "unity", "unreal", "web"] {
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
    }
    assert!(eligible(&host.project("current").unwrap()));
    assert!(super::super::debug_cocos_processes(&host, "current", Some(0)).await.is_err());
    for name in ["restricted", "unity", "unreal", "web"] {
        assert!(super::super::debug_cocos_processes(&host, name, None).await.is_err(), "{name}");
        assert!(super::super::debug_cocos_processes(&host, name, Some(7456)).await.is_err(), "{name}");
    }
}

#[tokio::test]
async fn loopback_metadata_yields_only_a_verified_browser_socket() {
    let cfg = config();
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let root = std::env::temp_dir().join("Creator");
    let (preview_port, map_server) = serve_map(import_map(&[&root])).await;
    let preview_url = url(preview_port);
    let socket = format!("ws://127.0.0.1:{port}{}browser-1", cfg.cdp_browser_path);
    let server_socket = socket.clone();
    let server = tokio::spawn(async move {
        let replies = [
            (
                endpoint(&cfg.cdp_list_url_template, port).unwrap().path().to_owned(),
                json!([
                    {"type":"page", "url":"https://example.invalid/"},
                    {"type":"page", "url":preview_url, "webSocketDebuggerUrl":format!("ws://127.0.0.1:{port}{}tab",cfg.cdp_page_path)}
                ]),
            ),
            (
                endpoint(&cfg.cdp_version_url_template, port).unwrap().path().to_owned(),
                json!({"webSocketDebuggerUrl":server_socket}),
            ),
        ];
        for (path, reply) in replies {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            while !request.ends_with(b"\r\n\r\n") {
                assert!(request.len() < 8192);
                request.push(stream.read_u8().await.unwrap());
            }
            assert!(request.starts_with(format!("GET {path} HTTP/1.1\r\n").as_bytes()));
            let body = reply.to_string();
            let response = format!(
                "HTTP/1.1 200 OK\r\nConnection: close\r\nTransfer-Encoding: chunked\r\n\r\n{:x}\r\n{body}\r\n0\r\n\r\n",
                body.len()
            );
            stream.write_all(response.as_bytes()).await.unwrap();
        }
    });
    let http = client().unwrap();
    let targets = browsers(&http, vec![port], Vec::new()).await;
    let verified = preview::discover(&http, &root, &targets, None).await;
    let mut attached = rows(&root, &verified, &targets);
    resolve_sockets(&http, &mut attached).await;
    assert_eq!(attached.len(), 1);
    assert_eq!(attached[0].process.kind, AttachKind::Cocos);
    assert_eq!(attached[0].process.port, Some(port));
    let target = &attached[0].cocos;
    assert_eq!(target.web_socket_debugger_url.as_deref(), Some(socket.as_str()));
    assert_eq!(target.url_filter, url(preview_port));
    assert_eq!(target.web_root, to_ipc(&root));
    assert_eq!(target.source_maps, cfg.source_maps);
    assert_eq!(target.skip_files, cfg.skip_files);
    assert_eq!(target.timeout, cfg.attach_timeout_ms);
    tokio::time::timeout(Duration::from_secs(2), map_server).await.unwrap().unwrap();
    tokio::time::timeout(Duration::from_secs(2), server).await.unwrap().unwrap();
}

fn import_map(roots: &[&Path]) -> Value {
    let cfg = config();
    let mut map = json!({ "imports": {} });
    for key in &cfg.preview_import_keys {
        map["imports"][key] = json!("./chunks/engine.js");
    }
    for root in roots {
        let file = root.join(&ide_workspace::cocos::config().asset_root).join("Game.ts");
        let source = Url::from_file_path(file).unwrap();
        map["imports"][source.as_str()] = json!("./chunks/game.js");
    }
    map
}

async fn serve_map(map: Value) -> (u16, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut request = Vec::new();
        while !request.ends_with(b"\r\n\r\n") {
            assert!(request.len() < 8192);
            request.push(stream.read_u8().await.unwrap());
        }
        let path = &config().preview_import_map_path;
        assert!(request.starts_with(format!("GET {path} HTTP/1.1\r\n").as_bytes()));
        let body = map.to_string();
        let reply = format!("HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}", body.len());
        stream.write_all(reply.as_bytes()).await.unwrap();
    });
    (port, server)
}

#[tokio::test]
async fn tabs_belong_to_the_exact_current_project_and_keep_distinct_scene_urls() {
    let root = std::env::temp_dir().join("Open Creator Game");
    let other = root.with_file_name("Open Creator Game 2");
    let (port, server) = serve_map(import_map(&[&root])).await;
    let (foreign, other_server) = serve_map(import_map(&[&other])).await;
    let cdp = (9444..).find(|value| *value != port && *value != foreign).unwrap();
    let candidate = BrowserCandidate { pid: 42, port: cdp, browser_type: config().browser_edge.clone() };
    let browser = Browser::from_pages(
        cdp,
        Some(candidate),
        &[
            json!({"type":"page", "url":format!("{}?scene=first#debug",url(port))}),
            json!({"type":"page", "url":format!("{}?scene=next",url(port))}),
            json!({"type":"page", "url":format!("{}?scene=next",url(port))}),
            json!({"type":"page", "url":url(foreign)}),
        ],
    );
    let browsers = [browser];
    let matched = preview::discover(&client().unwrap(), &root, &browsers, None).await;
    let targets = rows(&root, &matched, &browsers);
    assert_eq!(targets.len(), 2);
    assert_eq!(targets[0].process.command_line, format!("{}?scene=first#debug", url(port)));
    assert_eq!(targets[1].process.command_line, format!("{}?scene=next", url(port)));
    assert_eq!(targets[0].process.port, Some(cdp));
    let target = &targets[0].cocos;
    assert_eq!(target.web_root, to_ipc(&root));
    assert_eq!(target.r#type, config().browser_edge);
    tokio::time::timeout(Duration::from_secs(2), server).await.unwrap().unwrap();
    tokio::time::timeout(Duration::from_secs(2), other_server).await.unwrap().unwrap();
}

#[tokio::test]
async fn manual_port_requires_current_project_scripts_and_rejects_foreign_assets() {
    let root = std::env::temp_dir().join("Game");
    let foreign = root.with_file_name("GameOther");
    let http = client().unwrap();
    for (map, accepted) in [
        (json!({"imports":{"react":"./react.js"}}), false),
        (import_map(&[&foreign]), false),
        (import_map(&[&root, &foreign]), false),
        (import_map(&[&root]), true),
        (import_map(&[]), false),
    ] {
        let (port, server) = serve_map(map).await;
        let matched = preview::discover(&http, &root, &[], Some(port)).await;
        let found = rows(&root, &matched, &[]);
        assert_eq!(!found.is_empty(), accepted);
        if accepted {
            assert_eq!(found[0].process.command_line, url(port));
            assert_eq!(found[0].process.port, None);
            assert_eq!(found[0].cocos.web_root, to_ipc(&root));
        }
        tokio::time::timeout(Duration::from_secs(2), server).await.unwrap().unwrap();
    }
}

#[test]
fn a_verified_map_cannot_claim_another_loopback_origin_on_the_same_port() {
    let allowed = url(7456);
    let browser = Browser::from_pages(
        9444,
        None,
        &[json!({"type":"page", "url":"http://[::1]:7456/"}), json!({"type":"page", "url":allowed})],
    );
    let previews = [Url::parse(&allowed).unwrap()];
    let targets = rows(Path::new("current"), &previews, &[browser]);
    assert_eq!(targets.len(), 1);
    assert_eq!(targets[0].process.command_line, allowed);
    assert_eq!(targets[0].process.port, Some(9444));
}

#[tokio::test]
async fn automatic_discovery_never_guesses_from_a_title_or_engine_only_map() {
    let root = std::env::temp_dir().join("Creator");
    let http = client().unwrap();
    assert!(preview::discover(&http, &root, &[], None).await.is_empty());
    for map in [import_map(&[]), import_map(&[&root.with_file_name("Other")]), json!({"imports": {}})] {
        let (port, server) = serve_map(map).await;
        let cdp = if port == 9444 { 9445 } else { 9444 };
        let browser =
            Browser::from_pages(cdp, None, &[json!({"type":"page", "title":"Cocos Creator", "url":url(port)})]);
        let matched = preview::discover(&http, &root, &[browser], None).await;
        assert!(matched.is_empty());
        tokio::time::timeout(Duration::from_secs(2), server).await.unwrap().unwrap();
    }
}
