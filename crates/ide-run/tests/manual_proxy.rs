//! A Run configuration's own proxy against the manual one of the settings. In a binary of its own:
//! it sets the process-wide proxy.

use ide_core::IdeEvent;
use ide_core::proxy_settings::{PROXY_ENV, ProxyMode, ProxySettings, set_proxy};
use ide_run::{ProcessManager, RunConfig, StartOptions};
use parking_lot::Mutex;
use std::collections::BTreeMap;
use std::sync::{Arc, mpsc};
use std::time::Duration;

const MANUAL: &str = "http://manual:3128";
const MINE: &str = "http://mine:1";

fn is_proxy_var(name: &str) -> bool {
    PROXY_ENV.iter().chain(&["NO_PROXY"]).any(|n| n.eq_ignore_ascii_case(name))
}

/// The proxy variables the program of a run with `env` sees.
fn run(env: &[(&str, &str)], pty: bool) -> BTreeMap<String, String> {
    let root = tempfile::tempdir().unwrap();
    let (command, args) =
        if cfg!(windows) { ("cmd.exe", ["/d", "/c", "set>seen"]) } else { ("/bin/sh", ["-e", "-c", "env >seen"]) };
    let mut config: RunConfig = serde_json::from_value(serde_json::json!({
        "id": "t", "name": "t", "kind": "shell", "command": command, "args": args,
        "cwd": null, "env": {}, "detected": false, "isTest": false, "debugAdapter": null, "allowParallel": false
    }))
    .unwrap();
    config.env = env.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect();
    config.extras.include_system_env = true;
    config.extras.emulate_terminal = pty;
    let (events, exited) = mpsc::channel();
    let events = Mutex::new(events);
    let sink: ide_core::SharedSink = Arc::new(move |e: IdeEvent| {
        if matches!(e, IdeEvent::RunExited { .. }) {
            let _ = events.lock().send(());
        }
    });
    let manager = ProcessManager::new();
    manager.start(root.path(), &config, &StartOptions::default(), sink, Box::new(|_| {})).unwrap();
    exited.recv_timeout(Duration::from_secs(20)).unwrap();
    let text = std::fs::read_to_string(root.path().join("seen")).unwrap();
    let seen: BTreeMap<String, String> = text
        .lines()
        .filter_map(|l| l.trim_end().split_once('='))
        .filter(|(k, _)| is_proxy_var(k))
        .map(|(k, v)| (k.to_owned(), v.to_owned()))
        .collect();
    let mut resolved = ide_run::resolved_env(root.path(), &config).unwrap();
    resolved.retain(|k, _| is_proxy_var(k));
    if !cfg!(windows) {
        assert_eq!(seen, resolved, "`resolved_env` says what the run gets");
    }
    seen
}

#[test]
fn a_run_configurations_proxy_replaces_the_manual_one_in_both_cases() {
    for name in PROXY_ENV.iter().chain(&["NO_PROXY", "no_proxy"]) {
        // SAFETY: the only test of this binary, before any thread starts.
        unsafe { std::env::remove_var(name) };
    }
    set_proxy(ProxySettings { mode: ProxyMode::Manual, host: "manual".into(), port: 3128, ..Default::default() });
    for pty in [false, true] {
        let ours = run(&[], pty);
        // Windows has one variable for both cases.
        assert_eq!(ours.len(), if cfg!(windows) { 4 } else { 8 }, "{ours:?}");
        assert!(ours.iter().all(|(k, v)| k.eq_ignore_ascii_case("NO_PROXY") || v == MANUAL), "{ours:?}");
        for name in ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "NO_PROXY", "no_proxy"] {
            let seen = run(&[(name, MINE)], pty);
            let (named, rest): (BTreeMap<_, _>, BTreeMap<_, _>) =
                seen.into_iter().partition(|(k, _)| k.eq_ignore_ascii_case(name));
            assert_eq!(named.values().collect::<Vec<_>>(), [MINE], "pty: {pty}, {name}: {named:?}");
            assert!(rest.iter().all(|(k, v)| ours[k] == *v), "{rest:?}");
            assert_eq!(rest.len(), if cfg!(windows) { 3 } else { 6 }, "the others stay: {rest:?}");
        }
    }
}
