//! `openidea-server --web` offers its project windows to Claude Code in a terminal.

use futures::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio_tungstenite::tungstenite::Message;

type Socket = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

const LIMIT: Duration = Duration::from_secs(30);

async fn invoke(socket: &mut Socket, cmd: &str, args: Value) -> Value {
    let call = json!({ "type": "invoke", "id": 1, "cmd": cmd, "args": args });
    socket.send(Message::text(call.to_string())).await.unwrap();
    let answer = async {
        loop {
            let message = socket.next().await.unwrap().unwrap();
            let message: Value = serde_json::from_str(message.to_text().unwrap()).unwrap();
            if message["type"] == "response" {
                return message;
            }
        }
    };
    let answer = tokio::time::timeout(LIMIT, answer).await.unwrap_or_else(|_| panic!("timed out calling {cmd}"));
    assert_eq!(answer["ok"], true, "{cmd}: {answer}");
    answer["data"].clone()
}

fn lock_files(claude: &Path) -> Vec<PathBuf> {
    std::fs::read_dir(claude.join("ide")).map_or_else(|_| vec![], |dir| dir.flatten().map(|e| e.path()).collect())
}

#[tokio::test]
async fn claude_code_can_connect_to_a_web_window() {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let [web, project, claude] = ["dist", "project", "claude"].map(|name| base.join(name));
    for dir in [&web, &project, &claude] {
        std::fs::create_dir_all(dir).unwrap();
    }
    std::fs::write(web.join("index.html"), "<html><head></head></html>").unwrap();
    let mut server = tokio::process::Command::new(env!("CARGO_BIN_EXE_openidea-server"))
        .args(["--web", "--host", "127.0.0.1", "--port", "0", "--no-auth", "--web-dir"])
        .arg(&web)
        .arg("--home")
        .arg(base.join("home"))
        .arg(&project)
        .env("HOME", &base)
        .env("CLAUDE_CONFIG_DIR", &claude)
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut lines = BufReader::new(server.stderr.take().unwrap()).lines();
    let port = async {
        loop {
            let line = lines.next_line().await.unwrap().expect("the server ended before it listened");
            if let Some((_, port)) = line.split_once("Web IDE listening on http://127.0.0.1:") {
                return port.trim_end_matches('/').to_owned();
            }
        }
    };
    let port = tokio::time::timeout(LIMIT, port).await.unwrap();
    tokio::spawn(async move { while let Ok(Some(_)) = lines.next_line().await {} });

    let (mut page, _) = tokio_tungstenite::connect_async(format!("ws://127.0.0.1:{port}/api/ws")).await.unwrap();
    page.send(Message::text(json!({ "type": "hello", "window": "main" }).to_string())).await.unwrap();
    invoke(&mut page, "open_project", json!({ "path": project })).await;
    invoke(&mut page, "mcp_ui_ready", json!({ "ready": true })).await;

    let [lock_file] = &lock_files(&claude)[..] else { panic!("the window is not announced") };
    let lock: Value = serde_json::from_slice(&std::fs::read(lock_file).unwrap()).unwrap();
    assert_eq!(lock["workspaceFolders"], json!([project]));

    let pid = rustix::process::Pid::from_raw(server.id().unwrap() as i32).unwrap();
    rustix::process::kill_process(pid, rustix::process::Signal::TERM).unwrap();
    tokio::time::timeout(LIMIT, server.wait()).await.unwrap().unwrap();
    assert_eq!(lock_files(&claude), [] as [PathBuf; 0], "the announcement ends with the server");
}
