//! What children get while Auto mode has a forwarder (a macOS PAC), and that they get exactly
//! the Manual and None modes' environment otherwise. In a binary of its own: it changes this
//! process's environment and registers the process-wide forwarder.
#![cfg(unix)]

use ide_core::process::{
    NO_AUTO_PROXY, auto_proxy_vars_in, host_env_with, host_var_os, host_var_os_in, host_vars_in, launch_vars_in,
    manual_proxy_twins, prepare, prepare_with, set_auto_proxy, set_env_overlay, set_shell_env,
};
use ide_core::proxy_settings::{PROXY_ENV, ProxyMode, ProxySettings, proxy, set_proxy};
use std::collections::BTreeMap;
use std::ffi::OsString;
use std::path::Path;
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};

const FORWARDER: &str = "http://127.0.0.1:43210";
const LOOPBACK: &str = "localhost,127.0.0.1,::1";

type Vars = BTreeMap<String, String>;

fn vars(pairs: &[(&str, &str)]) -> Vars {
    pairs.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect()
}

fn os(pairs: &[(&str, &str)]) -> Vec<(OsString, OsString)> {
    pairs.iter().map(|(k, v)| (k.into(), v.into())).collect()
}

fn changes(pairs: &[(&str, &str)]) -> Vec<(OsString, Option<OsString>)> {
    pairs.iter().map(|(k, v)| (k.into(), Some(v.into()))).collect()
}

fn forwarded(no_proxy: &[(&str, &str)]) -> Vars {
    let mut all = vars(no_proxy);
    for name in ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy"] {
        all.insert(name.into(), FORWARDER.into());
    }
    all
}

fn is_proxy_var(name: &str) -> bool {
    PROXY_ENV.contains(&name) || name.eq_ignore_ascii_case("NO_PROXY")
}

/// The proxy variables of a real child of `cmd`.
fn child(cmd: &mut Command) -> Vars {
    let out = cmd.output().unwrap();
    let text = String::from_utf8(out.stdout).unwrap();
    text.lines()
        .filter_map(|line| line.split_once('='))
        .filter(|(k, _)| is_proxy_var(k))
        .map(|(k, v)| (k.to_owned(), v.to_owned()))
        .collect()
}

fn env_of(dir: &Path, explicit: &[(&str, &str)]) -> Vars {
    child(prepare(Command::new("/usr/bin/env").current_dir(dir).envs(explicit.iter().copied())))
}

/// The same for what builds a child's environment itself (a PTY).
fn launch_vars_of(dir: &Path, later: &[&str]) -> Vars {
    launch_vars_in(dir, later)
        .filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)))
        .filter(|(k, _)| is_proxy_var(k))
        .collect()
}

fn set_var(name: &str, value: Option<&str>) {
    // SAFETY: the only test of this binary, and it runs no other thread.
    match value {
        Some(value) => unsafe { std::env::set_var(name, value) },
        None => unsafe { std::env::remove_var(name) },
    }
}

#[test]
fn children_get_the_forwarder_only_when_nothing_names_a_proxy() {
    for name in PROXY_ENV.iter().chain(&["NO_PROXY", "no_proxy"]) {
        set_var(name, None);
    }
    let tmp = tempfile::tempdir().unwrap();
    let root = &ide_core::canonicalize(tmp.path()).unwrap();
    assert_eq!(env_of(root, &[]), vars(&[]), "nothing without a forwarder");
    // As `ide_http::child_proxy_url`: only in Auto mode. The login shell read may end meanwhile.
    static READ_ENDS: AtomicBool = AtomicBool::new(false);
    set_auto_proxy(|| {
        if READ_ENDS.load(Ordering::Relaxed) {
            set_shell_env(os(&[("HTTPS_PROXY", "http://from-rc:1")]));
        }
        (proxy().mode == ProxyMode::Auto).then(|| FORWARDER.to_owned())
    });

    let with_loopback = forwarded(&[("NO_PROXY", LOOPBACK), ("no_proxy", LOOPBACK)]);
    assert_eq!(env_of(root, &[]), with_loopback);
    assert_eq!(launch_vars_of(root, &[]), with_loopback);
    READ_ENDS.store(true, Ordering::Relaxed);
    assert_eq!(env_of(root, &[]), with_loopback, "never the two mixed");
    READ_ENDS.store(false, Ordering::Relaxed);
    set_shell_env(Vec::new());

    // A proxy in either case, from wherever the child gets its environment, is left alone.
    for name in PROXY_ENV {
        for value in ["http://mine:8080", ""] {
            let own = [(name, value)];
            assert_eq!(env_of(root, &own), vars(&own), "on the command");

            set_var(name, Some(value));
            assert_eq!(env_of(root, &[]), vars(&own), "inherited");
            assert_eq!(launch_vars_of(root, &[]), vars(&own), "inherited");
            set_var(name, None);

            set_env_overlay(changes(&own));
            assert_eq!(env_of(root, &[]), vars(&own), "overlay");
            assert_eq!(launch_vars_of(root, &[]), vars(&own), "overlay");
            set_env_overlay(Vec::new());

            ide_core::project_env::set(root, changes(&own));
            assert_eq!(env_of(root, &[]), vars(&own), "project");
            assert_eq!(launch_vars_of(root, &[]), vars(&own), "project");
            ide_core::project_env::remove(root);

            set_shell_env(os(&own));
            assert_eq!(env_of(root, &[]), vars(&own), "login shell");
            // A terminal's login shell sets its own.
            assert_eq!(launch_vars_of(root, &[]), vars(&[]), "login shell");
            set_shell_env(Vec::new());
        }
    }

    // One a reload or the project removed is no proxy.
    set_var("ALL_PROXY", Some("http://gone:1"));
    set_env_overlay(vec![("ALL_PROXY".into(), None)]);
    assert_eq!(env_of(root, &[]), with_loopback);
    set_env_overlay(Vec::new());
    set_var("ALL_PROXY", None);

    // An existing bypass list is never edited, nor joined by one in the other case.
    for own in [[("NO_PROXY", "corp.local")], [("no_proxy", "corp.local,*")]] {
        assert_eq!(env_of(root, &own), forwarded(&own));
        set_var(own[0].0, Some(own[0].1));
        assert_eq!(env_of(root, &[]), forwarded(&own));
        assert_eq!(launch_vars_of(root, &[]), forwarded(&own));
        set_var(own[0].0, None);
        ide_core::project_env::set(root, changes(&own));
        assert_eq!(env_of(root, &[]), forwarded(&own));
        ide_core::project_env::remove(root);
    }

    // Variables set after `prepare` count, by name.
    let later = |names: &[&str]| {
        let mut cmd = Command::new("/usr/bin/env");
        let got = child(prepare_with(cmd.current_dir(root), names));
        assert_eq!(launch_vars_of(root, names), got);
        assert_eq!(auto_proxy_vars_in(root, names).into_iter().collect::<Vars>(), got);
        got
    };
    assert_eq!(later(&["PATH", "MY_PROXY"]), with_loopback);
    for name in PROXY_ENV {
        assert_eq!(later(&[name]), vars(&[]));
    }
    for name in ["NO_PROXY", "no_proxy"] {
        assert_eq!(later(&[name]), forwarded(&[]));
    }

    // Only a child started here gets it: not one that hands its environment to a container, nor
    // what the IDE reads, which may be saved.
    for name in ["docker", "podman", "podman.exe"] {
        let bin = root.join(name);
        std::os::unix::fs::symlink("/usr/bin/env", &bin).unwrap();
        assert_eq!(child(prepare(&mut Command::new(&bin))), vars(&[]));
    }
    set_var("OPENIDEA_DOCKER", Some("/usr/bin/env"));
    assert_eq!(env_of(root, &[]), vars(&[]));
    set_var("OPENIDEA_DOCKER", None);
    assert_eq!(host_var_os("HTTPS_PROXY"), None);
    assert_eq!(host_var_os_in(root, "NO_PROXY"), None);
    assert!(!host_vars_in(root).any(|(k, _)| is_proxy_var(&k.to_string_lossy())));
    assert_eq!(child(host_env_with(&mut Command::new("/usr/bin/env"), [NO_AUTO_PROXY])), vars(&[]));

    // None and Manual, spelled out as they were before there was a forwarder.
    set_proxy(ProxySettings { mode: ProxyMode::None, ..Default::default() });
    assert_eq!(env_of(root, &[]), vars(&[]));
    assert_eq!(env_of(root, &[("HTTPS_PROXY", "http://mine:8080")]), vars(&[("HTTPS_PROXY", "http://mine:8080")]));
    assert_eq!(auto_proxy_vars_in(root, [""; 0]), []);
    for (bypass, no_proxy) in [
        ("", "localhost,127.0.0.1,::1"),
        ("*", "localhost,127.0.0.1,::1,"),
        ("*.corp, 10.*", "localhost,127.0.0.1,::1,.corp,10.*"),
    ] {
        set_proxy(ProxySettings {
            mode: ProxyMode::Manual,
            host: "manual".into(),
            port: 3128,
            no_proxy: bypass.into(),
            ..Default::default()
        });
        let mut manual: Vars = PROXY_ENV.iter().map(|k| ((*k).to_owned(), "http://manual:3128".to_owned())).collect();
        manual.extend(vars(&[("NO_PROXY", no_proxy), ("no_proxy", no_proxy)]));
        assert_eq!(env_of(root, &[]), manual);
        assert_eq!(launch_vars_of(root, &[]), manual);
        assert_eq!(child(host_env_with(&mut Command::new("/usr/bin/env"), [NO_AUTO_PROXY])), manual);
        assert_eq!(auto_proxy_vars_in(root, [""; 0]), []);
        // A variable set for the child replaces ours in both cases, whichever case it has: tools
        // read either, so ours would win over it. The others stay.
        let without = |name: &str| {
            let mut rest = manual.clone();
            rest.retain(|k, _| !k.eq_ignore_ascii_case(name));
            rest
        };
        for name in PROXY_ENV.into_iter().chain(["NO_PROXY", "no_proxy"]) {
            let mut mine = without(name);
            assert_eq!(launch_vars_of(root, &[name]), mine, "set later");
            assert_eq!(child(prepare_with(Command::new("/usr/bin/env").current_dir(root), [name])), mine);
            mine.insert(name.into(), "mine".into());
            assert_eq!(env_of(root, &[(name, "mine")]), mine, "on the command");
            // Nor does the proxy that the manual one hid come back.
            let other = if name.starts_with(char::is_lowercase) { name.to_uppercase() } else { name.to_lowercase() };
            set_var(&other, Some("hidden"));
            assert_eq!(env_of(root, &[(name, "mine")]), mine, "inherited in the other case");
            set_var(&other, None);
            ide_core::project_env::set(root, changes(&[(name, "mine")]));
            assert_eq!(env_of(root, &[]), mine, "project");
            assert_eq!(launch_vars_of(root, &[]), mine, "project");
            ide_core::project_env::set(root, vec![(name.into(), None)]);
            assert_eq!(env_of(root, &[]), without(name), "unset by the project");
            ide_core::project_env::remove(root);
        }
        assert_eq!(
            manual_proxy_twins([("PORT", "1"), ("HTTPS_PROXY", "mine")]),
            [("https_proxy".into(), "mine".into())]
        );
        // What the login shell exports is no choice made for this child: per name, as before.
        let rc = [("HTTPS_PROXY", "http://from-rc:1")];
        set_shell_env(os(&rc));
        let mut mixed = manual.clone();
        mixed.extend(vars(&rc));
        assert_eq!(env_of(root, &[]), mixed);
        assert_eq!(env_of(root, &rc), mixed, "added by the caller");
        set_shell_env(Vec::new());
    }
}
