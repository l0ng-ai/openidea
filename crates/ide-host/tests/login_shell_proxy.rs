//! Reload Environment while a manual proxy is set. In a binary of its own: it changes this process's
//! environment and the process-wide proxy.
#![cfg(unix)]

mod common;

use ide_core::process::{host_env_with, shell_env};
use ide_core::proxy_settings::{PROXY_ENV, ProxyMode, ProxySettings, set_proxy};
use std::os::unix::fs::PermissionsExt;
use std::process::Command;

fn manual(host: &str) -> ProxySettings {
    ProxySettings { mode: ProxyMode::Manual, host: host.into(), port: 3128, ..Default::default() }
}

/// The proxies, in the order of [`PROXY_ENV`], that a Run configuration's program with `own` gets.
fn child(own: &[(&str, &str)]) -> [String; 6] {
    let vars = env(own);
    let get = |name: &str| vars.lines().find_map(|line| line.strip_prefix(name)?.strip_prefix('='));
    PROXY_ENV.map(|name| get(name).unwrap_or("-").to_owned())
}

fn env(own: &[(&str, &str)]) -> String {
    let mut cmd = Command::new("/usr/bin/env");
    let shell: Vec<_> = shell_env().collect();
    host_env_with(&mut cmd, own.iter().map(|(name, _)| name));
    let out = cmd.envs(shell).envs(own.iter().copied()).output().unwrap().stdout;
    String::from_utf8(out).unwrap()
}

/// The shell printed the manual proxy it was given, and that was kept as the user's own: children
/// got it over the next proxy, or none.
#[test]
fn a_reload_does_not_keep_the_manual_proxy() {
    let tmp = tempfile::tempdir().unwrap();
    let (shell, rc) = (tmp.path().join("shell"), tmp.path().join("rc"));
    std::fs::write(&shell, format!("#!/bin/sh\n. {}\nshift\nexec /bin/sh -c \"$1\"\n", rc.display())).unwrap();
    std::fs::set_permissions(&shell, std::fs::Permissions::from_mode(0o755)).unwrap();
    // SAFETY: the only test of this binary, before any thread starts.
    unsafe {
        std::env::set_var("SHELL", &shell);
        std::env::remove_var("OPENIDEA_SKIP_SHELL_ENV");
        for name in PROXY_ENV.iter().chain(&["NO_PROXY", "no_proxy"]) {
            std::env::remove_var(name);
        }
        // Also keeps the Auto mode's forwarder out on a Mac with a PAC script.
        std::env::set_var("HTTP_PROXY", "http://started:1");
    }
    let runtime = tokio::runtime::Runtime::new().unwrap();
    let host = {
        let _guard = runtime.enter();
        std::sync::Arc::new(ide_host::Host::new(common::host_config(&tmp.path().join("ide"))))
    };
    let reload = |exported: &str| {
        std::fs::write(&rc, exported).unwrap();
        assert!(runtime.block_on(ide_host::ops::env::env_reload(&host, "main")).unwrap().shell_read);
    };
    let (old, new, started) = ("http://old:3128", "http://new:3128", "http://started:1");

    set_proxy(manual("old"));
    reload("export SEEN=\"$HTTP_PROXY|$https_proxy|$NO_PROXY|$no_proxy\"\n");
    let seen = env(&[]).lines().find(|line| line.starts_with("SEEN=")).map(str::to_owned);
    assert_eq!(seen.as_deref(), Some("SEEN=http://started:1|||"));
    // HTTPS_PROXY, https_proxy, HTTP_PROXY, http_proxy, ALL_PROXY, all_proxy
    assert_eq!(child(&[("HTTPS_PROXY", "mine")]), ["mine", "-", old, old, old, old]);
    set_proxy(manual("new"));
    assert_eq!(child(&[]), [new; 6]);
    for mode in [ProxyMode::None, ProxyMode::Auto] {
        set_proxy(ProxySettings { mode, ..Default::default() });
        assert_eq!(child(&[]), ["-", "-", started, "-", "-", "-"], "{mode:?}");
    }

    // One the user's rc file exports stays.
    set_proxy(manual("old"));
    reload("export HTTPS_PROXY=http://rc:1\n");
    set_proxy(ProxySettings { mode: ProxyMode::None, ..Default::default() });
    assert_eq!(child(&[]), ["http://rc:1", "-", started, "-", "-", "-"]);
}
