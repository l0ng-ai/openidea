//! The settings hook on a checkout of Go's own source tree, with the server root the LSP
//! manager picks and a stand-in for gopls that records what it is started with.

#![cfg(unix)]

mod common;

use ide_core::IdeEvent;
use ide_host::{Host, HostConfig, ops};
use ide_workspace::settings::SettingsScope;
use serde_json::{Value, json};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const WINDOW: &str = "main";

/// Asks for its configuration as gopls does and writes one file per start.
const FAKE_GOPLS: &str = r#"#!/usr/bin/env python3
import json, os, sys

def read():
    length = 0
    while True:
        line = sys.stdin.buffer.readline()
        if not line:
            sys.exit(0)
        if line == b"\r\n":
            return json.loads(sys.stdin.buffer.read(length))
        if line.lower().startswith(b"content-length:"):
            length = int(line.split(b":")[1])

def send(message):
    body = json.dumps(dict(message, jsonrpc="2.0")).encode()
    sys.stdout.buffer.write(b"Content-Length: %d\r\n\r\n" % len(body) + body)
    sys.stdout.buffer.flush()

root = None
while True:
    message = read()
    method = message.get("method")
    if method == "initialize":
        root = message["params"]["rootUri"]
        send({"id": message["id"], "result": {"capabilities": {}}})
    elif method == "initialized":
        send({"id": "conf", "method": "workspace/configuration", "params": {"items": [{"section": "gopls"}]}})
    elif method == "exit":
        sys.exit(0)
    elif method and "id" in message:
        send({"id": message["id"], "result": None})
    elif message.get("id") == "conf":
        out = os.path.join(os.environ["FAKE_GOPLS_OUT"], str(os.getpid()))
        with open(out + ".tmp", "w") as f:
            json.dump({"root": root, "goroot": os.environ.get("GOROOT"), "config": message["result"][0]}, f)
        os.rename(out + ".tmp", out + ".json")
"#;

fn write(path: &Path, text: &str) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
}

fn executable(path: &Path, text: &str) {
    write(path, text);
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
}

fn source_tree(dir: &Path) {
    write(&dir.join("src/go.mod"), "module std\n\ngo 1.26\n");
    write(&dir.join("src/fmt/print.go"), "package fmt\n");
    write(&dir.join("src/cmd/go.mod"), "module cmd\n\ngo 1.26\n");
    write(&dir.join("src/internal/goversion/goversion.go"), "package goversion\n");
}

fn sdk(dir: &Path, version: &str) {
    write(&dir.join("VERSION"), &format!("go{version}\n"));
    for file in ["bin/go", "pkg/tool/x/compile", "pkg/tool/x/asm", "pkg/tool/x/cgo", "pkg/tool/x/link"] {
        executable(&dir.join(file), "");
    }
}

struct Fixture {
    _tmp: tempfile::TempDir,
    base: PathBuf,
    host: Arc<Host>,
    warnings: Arc<Mutex<Vec<String>>>,
}

impl Fixture {
    fn new() -> Self {
        ide_sdk::go_source_tree::set_toolexec_helper(env!("CARGO_BIN_EXE_openidea-server").into());
        let tmp = tempfile::tempdir().unwrap();
        let base = dunce::canonicalize(tmp.path()).unwrap();
        sdk(&base.join("sdk"), "1.26.8");
        executable(&base.join("gopls"), FAKE_GOPLS);
        std::fs::create_dir_all(base.join("out")).unwrap();
        let warnings: Arc<Mutex<Vec<String>>> = Arc::default();
        let host = Arc::new(Host::new(HostConfig {
            sink_for: Box::new({
                let warnings = warnings.clone();
                move |_| {
                    let warnings = warnings.clone();
                    Arc::new(move |event: IdeEvent| {
                        if let IdeEvent::Notify { title, body, .. } = event
                            && title == "Go source tree analysis unavailable"
                        {
                            warnings.lock().unwrap().extend(body);
                        }
                    })
                }
            }),
            ..common::host_config(&base.join("app"))
        }));
        let fixture = Self { _tmp: tmp, base, host, warnings };
        fixture.set("languages.go.goroot", json!(fixture.base.join("sdk")));
        fixture.set("languageServers.gopls.command", json!(fixture.base.join("gopls")));
        fixture.set("languageServers.gopls.env", json!({ "FAKE_GOPLS_OUT": fixture.base.join("out") }));
        fixture
    }

    fn set(&self, key: &str, value: Value) {
        self.host.global_settings.set(SettingsScope::Global, key, value).unwrap();
    }

    fn open(&self, project: &Path) {
        // A workspace is trusted folder by folder.
        for folder in
            std::iter::once(project.to_path_buf()).chain([project.join("go")].into_iter().filter(|p| p.is_dir()))
        {
            self.host.trust.decide(&folder, true, false).unwrap();
        }
        self.host.open_project(WINDOW, project).unwrap();
    }

    /// Opens `file` and returns what the server started for it was given.
    async fn start(&self, file: &Path) -> Value {
        ops::doc::doc_open(&self.host, WINDOW, file.to_path_buf()).await.unwrap();
        let started = Instant::now();
        loop {
            let found = std::fs::read_dir(self.base.join("out"))
                .unwrap()
                .flatten()
                .find(|e| e.path().extension().is_some_and(|x| x == "json"));
            if let Some(found) = found {
                return serde_json::from_slice(&std::fs::read(found.path()).unwrap()).unwrap();
            }
            assert!(
                started.elapsed() < Duration::from_secs(60),
                "gopls was not started: {:?}",
                self.host.project(WINDOW).unwrap().lsp.servers()
            );
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }
}

fn uri(path: &Path) -> String {
    format!("file://{}", path.display())
}

/// The root is the one the LSP manager finds from `go.work` / `go.mod`.
async fn check(project: &str, file: &str, server_root: &str, tree: Option<&str>, setup: fn(&Path)) {
    let f = Fixture::new();
    setup(&f.base);
    f.open(&f.base.join(project));
    let got = f.start(&f.base.join(file)).await;
    assert_eq!(got["root"].as_str().unwrap().trim_end_matches('/'), uri(&f.base.join(server_root)));
    let flags = got["config"]["buildFlags"].to_string();
    match tree {
        Some(tree) => {
            assert_eq!(got["goroot"], json!(f.base.join(tree)), "{got}");
            assert!(flags.contains("--openidea-go-toolexec"), "{got}");
        }
        None => {
            assert_eq!(got["goroot"], json!(f.base.join("sdk")), "{got}");
            assert!(!flags.contains("toolexec"), "{got}");
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn go_source_tree_opened_as_the_project() {
    check("go", "go/src/fmt/print.go", "go/src", Some("go"), |base| source_tree(&base.join("go"))).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn go_source_tree_inside_another_go_workspace_is_a_plain_project() {
    check("p", "p/go/src/fmt/print.go", "p", None, |base| {
        source_tree(&base.join("p/go"));
        write(&base.join("p/go.work"), "go 1.26\n\nuse (\n\t./go/src\n\t./app\n)\n");
        write(&base.join("p/app/go.mod"), "module app\n");
    })
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn go_source_tree_src_alone_is_a_plain_project() {
    check("go/src", "go/src/fmt/print.go", "go/src", None, |base| source_tree(&base.join("go"))).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn go_source_tree_as_a_workspace_member() {
    check("p", "p/go/src/fmt/print.go", "p/go/src", Some("p/go"), |base| {
        source_tree(&base.join("p/go"));
        let projects = json!({ "version": 1, "name": "p", "projects": [base.join("p"), base.join("p/go")] });
        write(&base.join("p/.openidea/workspace.json"), &projects.to_string());
    })
    .await;
}

/// The flag survives the user's `buildFlags` in every shape of the gopls block.
#[tokio::test(flavor = "multi_thread")]
async fn go_source_tree_flag_reaches_the_configuration_answer() {
    let flags = json!(["-tags=integration"]);
    for settings in [
        json!({ "buildFlags": flags }),
        json!({ "gopls": { "buildFlags": flags } }),
        json!({ "settings": { "gopls": { "buildFlags": flags } } }),
    ] {
        let f = Fixture::new();
        source_tree(&f.base.join("go"));
        f.set("languageServers.gopls.settings", settings.clone());
        f.open(&f.base.join("go"));
        let got = f.start(&f.base.join("go/src/fmt/print.go")).await;
        let sent = got["config"]["buildFlags"].as_array().unwrap_or_else(|| panic!("{settings}: {got}"));
        assert_eq!(sent[0], "-tags=integration", "{settings}");
        assert!(sent[1].as_str().unwrap().starts_with("-toolexec="), "{settings}: {got}");
    }
}

/// Inspect Code asks the hook about every file: no process runs and one warning is shown.
#[tokio::test(flavor = "multi_thread")]
async fn go_source_tree_filtering_files_never_runs_a_shim() {
    let f = Fixture::new();
    source_tree(&f.base.join("go"));
    let count = f.base.join("count");
    executable(&f.base.join("shims/go"), &format!("#!/bin/sh\necho ran >> '{}'\n", count.display()));
    f.set("languages.go.goroot", json!(""));
    f.set("languageServers.gopls.env", json!({ "PATH": format!("{}:/usr/bin:/bin", f.base.join("shims").display()) }));
    f.open(&f.base.join("go"));
    let project = f.host.project(WINDOW).unwrap();
    for i in 0..100 {
        let file = f.base.join(format!("go/src/fmt/file{i}.go"));
        write(&file, "package fmt\n");
        assert!(project.lsp.serves_path(&file));
    }
    let warnings = f.warnings.lock().unwrap();
    assert_eq!(warnings.len(), 1, "{warnings:?}");
    assert!(warnings[0].contains("is not part of one"), "{warnings:?}");
    assert!(!count.exists());
}
