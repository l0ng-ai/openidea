use super::*;
use std::fs;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

fn url() -> String {
    let cfg = &config().game_view;
    format!(
        "{}?{}=F%3A%5CCreator%20Editor%5Cresources%5Capp.asar{}",
        cfg.template_url,
        cfg.preload_parameter,
        cfg.preview_script_suffix.replace('/', "%5C")
    )
}

fn page(port: u16) -> Value {
    let cfg = config();
    json!({
        "id":"GAME-1", "type":cfg.game_view.target_type, "url":url(),
        "webSocketDebuggerUrl":format!("ws://127.0.0.1:{port}{}GAME-1", cfg.cdp_page_path)
    })
}

#[test]
fn only_the_exact_embedded_preview_is_selected() {
    let cfg = &config().game_view;
    let encoded = url();
    let valid = format!("{}?url=D:/Program Files/Creator/app.asar{}", cfg.template_url, cfg.preview_script_suffix);
    assert!(is_preview(&encoded));
    assert!(is_preview(&valid));
    assert!(is_preview(&valid.replace("D:/", "file:///D:/")));
    assert!(is_preview(
        &valid
            .replace('/', "\\")
            .replace("packages:\\\\scene\\static\\template\\", "packages://scene/static/template/")
    ));
    for invalid in [
        valid.replace("/web/preview.js", ".js"),
        valid.replace("3d-webview.html", "3d-other.html"),
        valid.replace("packages://scene", "packages://other"),
        valid.replace("url=", "other="),
        valid.replace("url=", "%75rl="),
        valid.replace("D:/", "D:/%oops/"),
        valid.replace("D:/", "../"),
        valid.replace("D:/", "file://other/D:/"),
        valid.replace("D:/", "https://localhost/"),
        valid.replace("D:/", "D:/../"),
        valid.replace("D:/", "D:/%00"),
        encoded.replace("%5C", "%255C"),
        format!("{encoded}#test"),
        format!("{encoded}&url=whatever"),
        format!("{encoded}&extra=true"),
        format!("{encoded}.bak"),
    ] {
        assert!(!is_preview(&invalid), "{invalid}");
    }
}

#[test]
fn page_socket_must_match_the_verified_instance_port_and_target() {
    let valid = page(9302);
    let mut scene = valid.clone();
    scene["url"] = json!("packages://scene/static/template/3d-webview.html?url=D:/preload.js");
    assert_eq!(unique_page(&[scene.clone()], 9302), Err("waiting"));
    assert_eq!(unique_page(&[scene, valid.clone()], 9302).unwrap().id, "GAME-1");
    assert_eq!(unique_page(&[valid.clone(), valid.clone()], 9302), Err("ambiguous"));
    for (key, value) in [
        ("type", json!("page")),
        ("id", json!("OTHER")),
        ("attached", json!(true)),
        ("webSocketDebuggerUrl", json!("ws://127.0.0.1:9303/devtools/page/GAME-1")),
        ("webSocketDebuggerUrl", json!("ws://localhost:9302/devtools/page/GAME-1")),
        ("webSocketDebuggerUrl", json!("ws://127.0.0.1:9302/devtools/browser/GAME-1")),
        ("webSocketDebuggerUrl", json!("ws://127.0.0.1:9302/devtools/page/GAME-1?extra=1")),
        ("webSocketDebuggerUrl", json!("ws://192.0.2.1:9302/devtools/page/GAME-1")),
    ] {
        let mut invalid = valid.clone();
        invalid[key] = value;
        assert!(unique_page(&[invalid], 9302).is_err(), "{key}");
    }
    let page = unique_page(&[valid], 9302).unwrap();
    let root = std::env::temp_dir();
    let row = super::super::row(&root, 100, 9302, page);
    assert_eq!(row.process.pid, 100);
    assert_eq!(row.process.kind, AttachKind::Cocos);
    assert_eq!(row.process.adapter, config().debug_adapter);
    assert_eq!(row.process.port, Some(9302));
    let wire = serde_json::to_value(&row).unwrap();
    assert_eq!(wire["pid"], 100);
    assert_eq!(wire["kind"], "cocos");
    assert_eq!(wire["cocos"]["type"], "pwa-node");
    assert!(wire.get("process").is_none());
    let target = row.cocos;
    assert_eq!(target.r#type, "pwa-node");
    assert_eq!(target.url, url());
    assert_eq!(target.url, target.url_filter);
    assert_eq!(target.web_root, to_ipc(&root));
    assert_eq!(target.web_socket_debugger_url.as_deref(), Some("ws://127.0.0.1:9302/devtools/page/GAME-1"));
}

fn chunk(root: &Path) -> PathBuf {
    let game = &config().game_view;
    root.join(&game.editor_output).join(&game.module_dir).join("7b/7b49.js")
}

#[test]
fn only_real_local_editor_chunks_count_as_ownership() {
    let directory = tempfile::tempdir().unwrap();
    let root = directory.path().join("Creator with spaces");
    let own = chunk(&root);
    let other = chunk(&directory.path().join("Creator with spaces 2"));
    let file_url = Url::from_file_path(&own).unwrap();
    assert_eq!(script(&root, file_url.as_str()).unwrap(), Some(own.clone()));
    assert_eq!(script(&root, "https://localhost/assets/sample.js").unwrap(), None);
    assert_eq!(script(&root, &file_url.as_str().replace("/editor/", "/preview/")).unwrap(), None);
    assert!(script(&root, Url::from_file_path(&other).unwrap().as_str()).is_err());
    assert!(!local_chunk(&root, &own));
    fs::create_dir_all(own.parent().unwrap()).unwrap();
    fs::write(&own, "/* compiled */").unwrap();
    assert!(local_chunk(&root, &own));
    assert!(!local_chunk(&root, &other));
}

#[cfg(unix)]
#[test]
fn project_links_are_not_followed_for_script_ownership() {
    let directory = tempfile::tempdir().unwrap();
    let own = chunk(directory.path());
    let other = directory.path().join("outside.js");
    fs::create_dir_all(own.parent().unwrap()).unwrap();
    fs::write(&other, "/* different project */").unwrap();
    std::os::unix::fs::symlink(other, &own).unwrap();
    assert!(!local_chunk(directory.path(), &own));
}

async fn json_reply(listener: &TcpListener, path: &str, body: Value) {
    let (mut tcp, _) = listener.accept().await.unwrap();
    let mut request = Vec::new();
    while !request.ends_with(b"\r\n\r\n") {
        assert!(request.len() < 8192);
        request.push(tcp.read_u8().await.unwrap());
    }
    assert!(request.starts_with(format!("GET {path} HTTP/1.1\r\n").as_bytes()));
    let text = body.to_string();
    let reply = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{text}", text.len());
    tcp.write_all(reply.as_bytes()).await.unwrap();
}

async fn command(ws: &mut WebSocketStream<TcpStream>) -> Value {
    let message = ws.next().await.unwrap().unwrap();
    serde_json::from_str(message.to_text().unwrap()).unwrap()
}

// The mock accepts only metadata lookups and script events. In particular, no
// Runtime.evaluate, pause, resume or breakpoint changes may reach a live target.
async fn probe_fixture(root: &Path, attached: bool, urls: Vec<Url>) -> Probe<PathBuf> {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        let cfg = config();
        let version = json!({"webSocketDebuggerUrl":format!("ws://127.0.0.1:{port}{}engine", cfg.cdp_browser_path)});
        let list = endpoint(&cfg.cdp_list_url_template, port).unwrap();
        json_reply(&listener, list.path(), json!([page(port)])).await;
        let metadata = endpoint(&cfg.cdp_version_url_template, port).unwrap();
        json_reply(&listener, metadata.path(), version).await;
        let (tcp, _) = listener.accept().await.unwrap();
        let mut browser = tokio_tungstenite::accept_async(tcp).await.unwrap();
        assert_eq!(
            command(&mut browser).await,
            json!({
                "id":1, "method":"Target.getTargetInfo", "params":{"targetId":"GAME-1"}
            })
        );
        let info = json!({"id":1, "result":{"targetInfo":{
            "targetId":"GAME-1", "url":url(), "attached":attached, "type":"webview"
        }}});
        browser.send(Message::text(info.to_string())).await.unwrap();
        if attached {
            return;
        }
        let (tcp, _) = listener.accept().await.unwrap();
        let mut ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
        assert_eq!(command(&mut ws).await, json!({"id":1, "method":"Debugger.enable"}));
        for value in urls {
            let parsed = json!({"method":"Debugger.scriptParsed","params":{"url":value.as_str()}});
            ws.send(Message::text(parsed.to_string())).await.unwrap();
        }
        let _ = ws.send(Message::text(r#"{"id":1,"result":{"debuggerId":"test"}}"#)).await;
        assert_eq!(command(&mut ws).await, json!({"id":2, "method":"Debugger.disable"}));
    });
    tokio::time::timeout(Duration::from_secs(5), async {
        let http = client().unwrap();
        let selected = select(&http, port).await.unwrap();
        let status = observe(&http, port, &selected, root).await;
        server.await.unwrap();
        status
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn script_snapshot_rejects_mixed_projects_and_leaves_attached_targets_alone() {
    let directory = tempfile::tempdir().unwrap();
    let root = directory.path().join("Game");
    let own = Url::from_file_path(chunk(&root)).unwrap();
    let other = Url::from_file_path(chunk(&directory.path().join("Other"))).unwrap();
    assert_eq!(probe_fixture(&root, true, vec![]).await, Err("unavailable"));
    assert_eq!(probe_fixture(&root, false, vec![]).await, Err("waiting"));
    assert_eq!(probe_fixture(&root, false, vec![own.clone()]).await, Ok(chunk(&root)));
    assert_eq!(probe_fixture(&root, false, vec![own, other]).await, Err("unavailable"));
}
