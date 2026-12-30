//! GUI apps launched from Finder/Dock get a minimal PATH. Language servers,
//! git, package managers and run configurations need the user's real one, so
//! on macOS/Linux we take PATH from the login shell at startup.
//!
//! Spawning an interactive login shell costs ~1 s with typical rc files, so the
//! desktop app caches the value: a warm start uses the cached PATH immediately
//! and refreshes the cache in the background for the next launch.
//!
//! The rest of the shell's environment (API keys, provider switches, SDK homes)
//! goes to child processes through `ide_core::process::shell_env`. It stays in
//! memory, never in the cache: it may hold secrets.
//!
//! The remote server reads the whole environment afresh on every start
//! ([`inherit_login_shell_env`]), and Reload Environment reads it again while
//! running ([`read_login_env_now`], applied by [`crate::environment`]).

#[cfg(unix)]
use std::ffi::{OsStr, OsString};

#[cfg(unix)]
/// Returns a refresh to run once the environment is final (it spawns a
/// thread, and `set_var` must not race with other threads).
pub fn inherit_login_shell_path(identifier: &str) -> Option<impl FnOnce() + use<>> {
    use std::time::Duration;

    if std::env::var_os("OPENIDEA_SKIP_SHELL_ENV").is_some() {
        return None;
    }
    record_startup_env();
    let cache = path_cache(identifier);
    let cached = cache.as_ref().and_then(|c| std::fs::read_to_string(c).ok()).filter(|p| !p.trim().is_empty());
    let refresh = cached.is_some();
    let path = match cached {
        Some(path) => path,
        None => {
            // Slow shell rc files must not delay the first start indefinitely.
            let env = read_login_env(&login_shell(), Duration::from_secs(3))?;
            let fresh = login_path(&env)?;
            ide_core::process::set_shell_env(env);
            if let Some(cache) = &cache {
                write_cache(cache, &fresh);
            }
            fresh
        }
    };
    // SAFETY: called at startup before any other thread reads the environment.
    unsafe { std::env::set_var("PATH", path.trim()) };
    let cache = cache.filter(|_| refresh)?;
    Some(move || {
        std::thread::spawn(move || {
            let Some(env) = read_login_env(&login_shell(), Duration::from_secs(10)) else { return };
            if let Some(fresh) = login_path(&env) {
                write_cache(&cache, &fresh);
            }
            ide_core::process::set_shell_env(env);
        });
    })
}

/// This process's environment before it took anything from the login shell: what a
/// shell read later starts from.
#[cfg(unix)]
static STARTUP_ENV: std::sync::OnceLock<Vec<(OsString, OsString)>> = std::sync::OnceLock::new();

#[cfg(unix)]
fn record_startup_env() {
    let _ = STARTUP_ENV.set(std::env::vars_os().collect());
}

/// How long the server waits for the login shell before it falls back to the cached PATH.
#[cfg(unix)]
const SERVER_READ_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// The remote server's start: this process takes the login shell's whole environment,
/// read now (an SSH exec channel gets a minimal one and no rc files), so every child
/// inherits it and a changed rc file applies on the next start. Falls back to the PATH
/// cached by the last start when the shell can't be read in time.
///
/// Call at startup before any other thread reads the environment.
#[cfg(unix)]
pub fn inherit_login_shell_env(identifier: &str) {
    if std::env::var_os("OPENIDEA_SKIP_SHELL_ENV").is_some() {
        return;
    }
    record_startup_env();
    let cache = path_cache(identifier);
    match read_login_env(&login_shell(), SERVER_READ_TIMEOUT) {
        Some(env) => {
            for (k, v) in &env {
                // SAFETY: documented to run at startup before any other thread reads the environment.
                unsafe { std::env::set_var(k, v) };
            }
            if let (Some(cache), Some(path)) = (&cache, login_path(&env)) {
                write_cache(cache, &path);
            }
            ide_core::process::set_shell_env(env);
        }
        None => {
            let cached = cache.and_then(|c| std::fs::read_to_string(c).ok()).filter(|p| !p.trim().is_empty());
            if let Some(path) = cached {
                // SAFETY: as above.
                unsafe { std::env::set_var("PATH", path.trim()) };
            }
        }
    }
}

/// The login shell's environment, read now (Reload Environment). `Ok(None)` where the
/// IDE doesn't read it (Windows, `OPENIDEA_SKIP_SHELL_ENV`).
#[cfg(unix)]
pub fn read_login_env_now() -> Result<Option<Vec<(OsString, OsString)>>, String> {
    if std::env::var_os("OPENIDEA_SKIP_SHELL_ENV").is_some() {
        return Ok(None);
    }
    let shell = login_shell();
    read_login_env(&shell, SERVER_READ_TIMEOUT)
        .map(Some)
        .ok_or_else(|| format!("could not read the environment of the login shell ({shell})"))
}

#[cfg(not(unix))]
pub fn read_login_env_now() -> Result<Option<Vec<(std::ffi::OsString, std::ffi::OsString)>>, String> {
    Ok(None)
}

#[cfg(unix)]
fn login_shell() -> String {
    std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into())
}

#[cfg(unix)]
fn path_cache(identifier: &str) -> Option<std::path::PathBuf> {
    dirs::cache_dir().map(|d| d.join(identifier).join("login-path"))
}

#[cfg(unix)]
fn write_cache(cache: &std::path::Path, path: &str) {
    if let Some(dir) = cache.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let _ = std::fs::write(cache, path);
}

#[cfg(unix)]
fn login_path(env: &[(OsString, OsString)]) -> Option<String> {
    env.iter().find(|(k, _)| k == "PATH").and_then(|(_, v)| v.to_str()).filter(|p| !p.is_empty()).map(str::to_owned)
}

/// Variables the shell sets for itself rather than the user's configuration.
#[cfg(unix)]
const SHELL_OWN: &[&str] = &["PWD", "OLDPWD", "SHLVL", "_"];

/// The environment of `shell` started as an interactive login shell; PATH included, the
/// shell's own bookkeeping left out.
#[cfg(unix)]
pub(crate) fn read_login_env(shell: &str, timeout: std::time::Duration) -> Option<Vec<(OsString, OsString)>> {
    use ide_core::proxy_settings::PROXY_ENV;
    use std::io::Read;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::process::CommandExt;
    use std::process::{Command, Stdio};
    use std::time::Instant;

    const MARK: &str = "__OPENIDEA_ENV__";
    let mut cmd = Command::new(shell);
    // As at startup: what this process took from the shell (and what a reload added) must
    // not go in again, or rc files that append to PATH would append twice and a variable
    // they no longer export would come back.
    if let Some(startup) = STARTUP_ENV.get() {
        let now: Vec<OsString> = std::env::vars_os().map(|(k, _)| k).collect();
        let overlay = ide_core::process::env_overlay();
        for k in now.iter().chain(overlay.iter().map(|(k, _)| k)) {
            let before = startup.iter().find(|(n, _)| n == k).map(|(_, v)| v);
            if overlay.iter().any(|(o, _)| o == k) || std::env::var_os(k).as_ref() != before {
                match before {
                    Some(v) => cmd.env(k, v),
                    None => cmd.env_remove(k),
                };
            }
        }
    }
    // Nor what the last read found that this process lacks: children get it, the shell must not.
    for (k, _) in ide_core::process::shell_env() {
        cmd.env_remove(k);
    }
    // What it prints is kept as the user's own environment, so it gets the proxies this process
    // started with, not the IDE's: neither the manual one nor the PAC forwarder.
    for name in PROXY_ENV.iter().chain(&["NO_PROXY", "no_proxy"]) {
        if !cmd.get_envs().any(|(k, _)| k == *name) {
            match std::env::var_os(name) {
                Some(value) => cmd.env(name, value),
                None => cmd.env_remove(name),
            };
        }
    }
    ide_core::process::host_env(&mut cmd);
    // An interactive shell takes job control from its inherited terminal. A new session leaves it
    // without a controlling terminal, so it cannot stop its parent's process group with SIGTTIN.
    unsafe {
        cmd.pre_exec(|| rustix::process::setsid().map(|_| ()).map_err(Into::into));
    }
    let mut child = cmd
        .args(["-ilc", &format!("printf '{MARK}'; /usr/bin/env -0; printf '{MARK}'")])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    // Read while waiting: a large environment would fill the pipe and stall the shell.
    let mut stdout = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut out = Vec::new();
        stdout.read_to_end(&mut out).map(|_| out)
    });
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(std::time::Duration::from_millis(20)),
            _ => {
                let _ = child.kill();
                tracing::warn!("timed out reading the environment from {shell}");
                return None;
            }
        }
    }
    let out = reader.join().ok()?.ok()?;
    let mark = MARK.as_bytes();
    let start = out.windows(mark.len()).position(|w| w == mark)? + mark.len();
    let len = out[start..].windows(mark.len()).position(|w| w == mark)?;
    let vars = out[start..start + len]
        .split(|&b| b == 0)
        .filter_map(|entry| {
            let eq = entry.iter().position(|&b| b == b'=')?;
            let (k, v) = (OsStr::from_bytes(&entry[..eq]), OsStr::from_bytes(&entry[eq + 1..]));
            (!k.is_empty() && !SHELL_OWN.iter().any(|s| k == *s)).then(|| (k.to_owned(), v.to_owned()))
        })
        .collect();
    Some(vars)
}

/// Windows has no login shell to read: new children follow the registry environment's
/// changes from here on instead (a program installed while the IDE runs).
#[cfg(not(unix))]
pub fn inherit_login_shell_path(_identifier: &str) -> Option<fn()> {
    ide_core::process::record_startup_registry_env();
    None
}

#[cfg(not(unix))]
pub fn inherit_login_shell_env(_identifier: &str) {
    ide_core::process::record_startup_registry_env();
}

#[cfg(all(test, unix))]
pub(crate) mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::time::Duration;

    /// Held by tests that depend on the process-wide proxy settings.
    pub(crate) static PROXY: parking_lot::Mutex<()> = parking_lot::Mutex::new(());

    /// Gives the children this thread starts Auto mode's proxy; other tests keep their environment.
    pub(crate) fn use_forwarder() {
        thread_local! {
            static FORWARDER: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
        }
        ide_core::process::set_auto_proxy(|| FORWARDER.get().then(|| "http://127.0.0.1:43210".to_owned()));
        FORWARDER.set(true);
    }

    /// A stand-in login shell: runs the IDE's `-ilc` script after exporting what `rc` holds.
    fn fake_shell(dir: &std::path::Path) -> (String, std::path::PathBuf) {
        let rc = dir.join("rc");
        let shell = dir.join("shell");
        std::fs::write(&shell, format!("#!/bin/sh\n. {}\nshift\nexec /bin/sh -c \"$1\"\n", rc.display())).unwrap();
        std::fs::set_permissions(&shell, std::fs::Permissions::from_mode(0o755)).unwrap();
        (shell.to_string_lossy().into_owned(), rc)
    }

    #[test]
    fn every_read_sees_the_current_rc_file() {
        let tmp = tempfile::tempdir().unwrap();
        let (shell, rc) = fake_shell(tmp.path());
        let get = |env: &[(OsString, OsString)], k: &str| {
            env.iter().find(|(n, _)| n == k).map(|(_, v)| v.to_string_lossy().into_owned())
        };
        std::fs::write(&rc, "export OPENIDEA_TEST_RC=one\nexport PATH=/one/bin:$PATH\n").unwrap();
        let first = read_login_env(&shell, Duration::from_secs(10)).unwrap();
        assert_eq!(get(&first, "OPENIDEA_TEST_RC").as_deref(), Some("one"));
        assert!(get(&first, "PATH").unwrap().starts_with("/one/bin:"));
        assert!(get(&first, "PWD").is_none() && get(&first, "SHLVL").is_none());

        std::fs::write(&rc, "export OPENIDEA_TEST_RC='two words'\n").unwrap();
        let second = read_login_env(&shell, Duration::from_secs(10)).unwrap();
        assert_eq!(get(&second, "OPENIDEA_TEST_RC").as_deref(), Some("two words"));

        // What a read found goes to children, not into the next read: an rc file that no
        // longer exports a variable drops it.
        ide_core::process::set_shell_env(second);
        std::fs::write(&rc, "export OPENIDEA_TEST_SEEN=\"${OPENIDEA_TEST_RC:-unset}\"\n").unwrap();
        let third = read_login_env(&shell, Duration::from_secs(10)).unwrap();
        assert_eq!(get(&third, "OPENIDEA_TEST_RC"), None);
        assert_eq!(get(&third, "OPENIDEA_TEST_SEEN").as_deref(), Some("unset"));
    }

    /// The read is kept as the user's environment and applied over the mode chosen later.
    #[test]
    fn a_read_leaves_the_pac_forwarder_out() {
        use_forwarder();
        let tmp = tempfile::tempdir().unwrap();
        let (shell, rc) = fake_shell(tmp.path());
        std::fs::write(&rc, "export HTTPS_PROXY=http://from-rc:1\n").unwrap();
        let env = read_login_env(&shell, Duration::from_secs(10)).unwrap();
        assert!(env.contains(&("HTTPS_PROXY".into(), "http://from-rc:1".into())));
        assert!(!env.iter().any(|(_, v)| v == "http://127.0.0.1:43210"), "{env:?}");
    }

    #[test]
    fn login_shell_gets_a_new_session() {
        let tmp = tempfile::tempdir().unwrap();
        let (shell, rc) = fake_shell(tmp.path());
        // macOS `ps` has no session id column; a session leader also leads its own process group.
        let column = if cfg!(target_os = "linux") { "sid" } else { "pgid" };
        std::fs::write(
            &rc,
            format!("export OPENIDEA_TEST_PID=$$\nexport OPENIDEA_TEST_SID=$(ps -o {column}= -p $$)\n"),
        )
        .unwrap();
        let env = read_login_env(&shell, Duration::from_secs(10)).unwrap();
        let get = |k: &str| {
            env.iter()
                .find(|(name, _)| name == k)
                .map(|(_, value)| value.to_string_lossy().trim().parse::<i32>().unwrap())
                .unwrap()
        };
        let shell_pid = get("OPENIDEA_TEST_PID");
        let shell_sid = get("OPENIDEA_TEST_SID");
        let test_sid = if cfg!(target_os = "linux") {
            rustix::process::getsid(None).unwrap().as_raw_nonzero().get()
        } else {
            rustix::process::getpgrp().as_raw_nonzero().get()
        };

        assert_eq!(shell_sid, shell_pid);
        assert_ne!(shell_sid, test_sid);
    }

    #[test]
    fn a_shell_that_hangs_times_out() {
        let tmp = tempfile::tempdir().unwrap();
        let (shell, rc) = fake_shell(tmp.path());
        std::fs::write(&rc, "sleep 5\n").unwrap();
        assert!(read_login_env(&shell, Duration::from_millis(200)).is_none());
    }
}
