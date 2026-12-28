//! A Run configuration's own proxy against the Auto mode's forwarder. In a binary of its own: it
//! registers the process-wide forwarder.
#![cfg(unix)]

use ide_core::IdeEvent;
use ide_core::proxy_settings::PROXY_ENV;
use ide_run::{OutputChunk, ProcessManager, RunConfig, StartOptions};
use parking_lot::Mutex;
use std::sync::{Arc, mpsc};
use std::time::Duration;

const FORWARDER: &str = "http://127.0.0.1:43210";
const LOOPBACK: &str = "localhost,127.0.0.1,::1";

const PRINT: &str = "env | grep -iE '^(https?|all|no)_proxy=' | sort; echo end";

/// The proxy variables the program of a run with `env` sees, sorted.
fn run(env: &[(&str, &str)], pty: bool) -> Vec<String> {
    run_command("/bin/sh", &["-c", PRINT], env, pty)
}

fn run_command(command: &str, args: &[&str], env: &[(&str, &str)], pty: bool) -> Vec<String> {
    let root = tempfile::tempdir().unwrap();
    let (events, exited) = mpsc::channel();
    let events = Mutex::new(events);
    let sink: ide_core::SharedSink = Arc::new(move |e: IdeEvent| {
        if matches!(e, IdeEvent::RunExited { .. }) {
            let _ = events.lock().send(());
        }
    });
    let (output, chunks) = mpsc::channel();
    let output = Mutex::new(output);
    let mut config: RunConfig = serde_json::from_value(serde_json::json!({
        "id": "t", "name": "t", "kind": "shell", "command": command, "args": args,
        "cwd": null, "env": {}, "detected": false, "isTest": false, "debugAdapter": null, "allowParallel": false
    }))
    .unwrap();
    config.env = env.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect();
    config.extras.include_system_env = true;
    config.extras.emulate_terminal = pty;
    let resolved = ide_run::resolved_env(root.path(), &config).unwrap();
    let manager = ProcessManager::new();
    let on_output = Box::new(move |chunk| {
        let _ = output.lock().send(chunk);
    });
    manager.start(root.path(), &config, &StartOptions::default(), sink, on_output).unwrap();
    exited.recv_timeout(Duration::from_secs(20)).unwrap();
    let mut text = String::new();
    while !text.contains("end") {
        if let OutputChunk::Stdout { text: more } = chunks.recv_timeout(Duration::from_secs(5)).unwrap() {
            text.push_str(&more);
        }
    }
    let seen: Vec<String> = text.lines().map(|l| l.trim_end().to_owned()).filter(|l| l.contains('=')).collect();
    let mut expected: Vec<String> = resolved
        .iter()
        .filter(|(k, _)| PROXY_ENV.contains(&k.as_str()) || k.eq_ignore_ascii_case("NO_PROXY"))
        .map(|(k, v)| format!("{k}={v}"))
        .collect();
    let mut sorted = seen.clone();
    sorted.sort();
    expected.sort();
    assert_eq!(sorted, expected, "`resolved_env` says what the run gets");
    sorted
}

#[test]
fn a_run_configurations_proxy_replaces_the_forwarder() {
    for name in PROXY_ENV.iter().chain(&["NO_PROXY", "no_proxy"]) {
        // SAFETY: the only test of this binary, before any thread starts.
        unsafe { std::env::remove_var(name) };
    }
    ide_core::process::set_auto_proxy(|| Some(FORWARDER.to_owned()));
    let with = |bypass: &[&str]| {
        let mut all: Vec<String> = ["HTTPS_PROXY", "HTTP_PROXY", "http_proxy", "https_proxy"]
            .iter()
            .map(|name| format!("{name}={FORWARDER}"))
            .chain(bypass.iter().map(|b| (*b).to_owned()))
            .collect();
        all.sort();
        all
    };
    let both = [format!("NO_PROXY={LOOPBACK}"), format!("no_proxy={LOOPBACK}")];
    for pty in [false, true] {
        assert_eq!(run(&[], pty), with(&[&both[0], &both[1]]), "pty: {pty}");
        // Tools prefer the lowercase name, so ours must not stay next to the user's.
        assert_eq!(run(&[("HTTPS_PROXY", "http://mine:1")], pty), ["HTTPS_PROXY=http://mine:1"], "pty: {pty}");
        assert_eq!(run(&[("https_proxy", "http://mine:1")], pty), ["https_proxy=http://mine:1"], "pty: {pty}");
        assert_eq!(run(&[("ALL_PROXY", "http://mine:1")], pty), ["ALL_PROXY=http://mine:1"], "pty: {pty}");
        assert_eq!(run(&[("HTTPS_PROXY", "")], pty), ["HTTPS_PROXY="], "pty: {pty}");
        let own = [("HTTPS_PROXY", "http://mine:1"), ("NO_PROXY", LOOPBACK)];
        assert_eq!(run(&own, pty), ["HTTPS_PROXY=http://mine:1".to_owned(), both[0].clone()], "pty: {pty}");
        assert_eq!(run(&[("NO_PROXY", "corp.local")], pty), with(&["NO_PROXY=corp.local"]), "pty: {pty}");
        assert_eq!(run(&[("no_proxy", "corp.local")], pty), with(&["no_proxy=corp.local"]), "pty: {pty}");
    }

    // Containers can't reach it, and Compose fills `${HTTPS_PROXY}` in from its own environment.
    use std::os::unix::fs::PermissionsExt;
    let bin = tempfile::tempdir().unwrap();
    std::fs::write(bin.path().join("docker"), format!("#!/bin/sh\n{PRINT}\n")).unwrap();
    std::fs::set_permissions(bin.path().join("docker"), std::fs::Permissions::from_mode(0o755)).unwrap();
    let path = format!("{}:/usr/bin:/bin", bin.path().display());
    for pty in [false, true] {
        let none: [String; 0] = [];
        assert_eq!(run_command("docker compose up && true", &[], &[("PATH", &path)], pty), none, "pty: {pty}");
        let own = [("PATH", path.as_str()), ("HTTPS_PROXY", "http://mine:1")];
        assert_eq!(run_command("docker compose up", &[], &own, pty), ["HTTPS_PROXY=http://mine:1"], "pty: {pty}");
    }

    // A stop command is judged by its own program.
    let root = tempfile::tempdir().unwrap();
    let mut config: RunConfig = serde_json::from_value(serde_json::json!({
        "id": "t", "name": "t", "kind": "shell", "command": "/bin/sh", "args": ["-c", "echo ready; sleep 30"],
        "cwd": null, "env": { "PATH": path }, "detected": false, "isTest": false, "debugAdapter": null,
        "allowParallel": false
    }))
    .unwrap();
    config.extras.include_system_env = true;
    config.extras.stop_command = Some("docker compose down > stopped".into());
    let manager = ProcessManager::new();
    let (output, chunks) = mpsc::channel();
    let output = Mutex::new(output);
    let on_output = Box::new(move |chunk| {
        let _ = output.lock().send(chunk);
    });
    let run = manager.start(root.path(), &config, &StartOptions::default(), Arc::new(|_| {}), on_output).unwrap();
    while !matches!(chunks.recv_timeout(Duration::from_secs(5)).unwrap(), OutputChunk::Stdout { text } if text.contains("ready"))
    {
    }
    manager.stop_with_grace(run.id, Duration::from_millis(200)).unwrap();
    let stopped = || std::fs::read_to_string(root.path().join("stopped")).unwrap_or_default();
    for _ in 0..200 {
        if stopped().contains("end") {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    assert_eq!(stopped(), "end\n");

    // The forwarder's address changes with every start: what an import saves must not have it.
    let root = tempfile::tempdir().unwrap();
    std::fs::create_dir(root.path().join(".vscode")).unwrap();
    std::fs::write(
        root.path().join(".vscode/launch.json"),
        r#"{"configurations": [{"name": "app", "type": "node", "request": "launch", "program": "a.js",
            "env": {"http_proxy": "${env:HTTP_PROXY}"}}]}"#,
    )
    .unwrap();
    let imported = ide_run::import_configs(root.path(), ide_run::import::RunImportSource::Vscode, &[]).unwrap();
    assert_eq!(imported.imported[0].config.env["http_proxy"], "");
    assert!(!ide_run::system_env().values().any(|v| v == FORWARDER));

    // Nor what a .NET launch profile's text expands to.
    std::fs::create_dir(root.path().join("Properties")).unwrap();
    std::fs::write(root.path().join("Game.csproj"), r#"<Project Sdk="Microsoft.NET.Sdk"/>"#).unwrap();
    std::fs::write(
        root.path().join("Properties/launchSettings.json"),
        r#"{"profiles": {"Editor": {"commandName": "Executable", "executablePath": "/bin/sh",
            "commandLineArgs": "--proxy %HTTPS_PROXY%"}}}"#,
    )
    .unwrap();
    let config = ide_run::detect(root.path()).into_iter().find(|c| c.kind == "dotnet").unwrap();
    let resolved = ide_run::dotnet::resolve(root.path(), config).unwrap();
    assert_eq!(resolved.extras.params["profileArgs"], "--proxy %HTTPS_PROXY%");
}
