//! Toolchain wiring and Buildx readiness probing for Dockerfile language servers.
//!
//! `docker-language-server` delegates Dockerfile diagnostics to
//! `docker buildx build --call=check,format=json`. When `docker-language-server`
//! is missing/disabled or Buildx/daemon cannot be reached, `dockerfile-language-server`
//! retains the `diagnostics` feature as an offline fallback.

use crate::apply::setting_path;
use crate::exec::query_in;
use ide_core::settings::Settings;
use ide_core::tool_path::{find_command, search_path};
use ide_language::LanguageServerConfig;
use std::collections::{BTreeMap, HashMap};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex, MutexGuard};
use std::time::{Duration, Instant};

pub const MODERN_SERVER: &str = "docker-language-server";
pub const LEGACY_SERVER: &str = "dockerfile-language-server";

const CLI_VERSION_TIMEOUT: Duration = Duration::from_millis(2500);
const DAEMON_PING_TIMEOUT: Duration = Duration::from_millis(2500);
const CLI_CACHE_TTL: Duration = Duration::from_secs(300);
const ONLINE_CACHE_TTL: Duration = Duration::from_secs(30);
const OFFLINE_CACHE_TTL: Duration = Duration::from_secs(10);
const MAX_CACHE_ENTRIES: usize = 64;
const TRANSIENT_FAILURES_BEFORE_OFFLINE: u8 = 2;

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct ProbeKey {
    docker: PathBuf,
    cwd: PathBuf,
    env: BTreeMap<String, String>,
}

#[derive(Clone, Debug)]
struct CliEntry {
    ok: bool,
    at: Instant,
}

#[derive(Clone, Debug)]
struct DaemonEntry {
    /// Effective readiness reported to callers; kept `true` across a single
    /// transient daemon failure when this key was already online.
    ready: bool,
    consecutive_daemon_failures: u8,
    at: Instant,
}

#[derive(Default)]
struct ProbeCache {
    cli: HashMap<ProbeKey, CliEntry>,
    daemon: HashMap<ProbeKey, DaemonEntry>,
    last_active: HashMap<PathBuf, bool>,
}

static PROBE_CACHE: LazyLock<Mutex<ProbeCache>> = LazyLock::new(|| Mutex::new(ProbeCache::default()));
static PROBE_GATE: Mutex<()> = Mutex::new(());

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn insert_bounded<K: Eq + std::hash::Hash, V>(map: &mut HashMap<K, V>, key: K, value: V) {
    if !map.contains_key(&key) && map.len() >= MAX_CACHE_ENTRIES {
        map.clear();
    }
    map.insert(key, value);
}

/// Clears cached probe results and hysteresis state (called on manual Language Server restart).
pub fn invalidate_probe_cache() {
    let mut cache = lock(&PROBE_CACHE);
    cache.cli.clear();
    cache.daemon.clear();
    cache.last_active.clear();
}

/// Default configuration hook (without host-level `ide-docker` endpoint discovery).
pub fn configure(cfg: &mut LanguageServerConfig, root: &Path, server_root: &Path, s: &Settings) {
    configure_with_host(cfg, root, server_root, s, None, &BTreeMap::new());
}

/// Applies `docker` CLI `PATH` and `ide-docker` endpoint environment (`DOCKER_HOST`,
/// `DOCKER_CONTEXT`, …) to `docker-language-server`, and dynamically restores
/// `"diagnostics"` on `dockerfile-language-server` when BuildKit diagnostics are unavailable.
///
/// Must be called from a blocking worker (`LspManager` `config_hook`), before
/// `server_protocol_overrides` so explicit user `Settings` always win.
pub fn configure_with_host(
    cfg: &mut LanguageServerConfig,
    root: &Path,
    server_root: &Path,
    s: &Settings,
    docker_bin: Option<&Path>,
    docker_env: &BTreeMap<String, String>,
) {
    if cfg.name == MODERN_SERVER {
        inject_docker_env(cfg, docker_env);
        return;
    }
    if cfg.name != LEGACY_SERVER {
        return;
    }
    let effective_env = effective_docker_env(s, docker_env);
    let active = modern_diagnostics_active(root, server_root, s, docker_bin, &effective_env);
    insert_bounded(&mut lock(&PROBE_CACHE).last_active, server_root.to_path_buf(), active);
    if !cfg.features.is_empty() {
        if active {
            cfg.features.retain(|f| f != "diagnostics");
        } else if !cfg.features.iter().any(|f| f == "diagnostics") {
            cfg.features.push("diagnostics".into());
        }
    }
}

/// Re-probes Buildx availability when the TTL cache has expired (e.g. on Dockerfile save)
/// and returns `true` only when the active/fallback state flipped.
pub fn probe_state_changed(
    root: &Path,
    server_root: &Path,
    s: &Settings,
    docker_bin: Option<&Path>,
    docker_env: &BTreeMap<String, String>,
) -> bool {
    let Some(docker) = resolve_docker_for_modern(root, server_root, s, docker_bin) else {
        let mut cache = lock(&PROBE_CACHE);
        let flipped = cache.last_active.get(server_root).copied().is_some_and(|was| was);
        insert_bounded(&mut cache.last_active, server_root.to_path_buf(), false);
        return flipped;
    };
    let effective_env = effective_docker_env(s, docker_env);
    let key = probe_key(&docker, server_root, &effective_env);
    let now = Instant::now();
    {
        let mut cache = lock(&PROBE_CACHE);
        if let Some(entry) = cache.daemon.get(&key) {
            let ttl = if entry.ready { ONLINE_CACHE_TTL } else { OFFLINE_CACHE_TTL };
            if now.duration_since(entry.at) < ttl {
                let ready = entry.ready;
                let flipped = cache.last_active.get(server_root).copied().is_some_and(|was| was != ready);
                if flipped {
                    insert_bounded(&mut cache.last_active, server_root.to_path_buf(), ready);
                }
                return flipped;
            }
        }
    }
    let next = buildx_ready(&docker, server_root, &effective_env);
    let mut cache = lock(&PROBE_CACHE);
    let flipped = cache.last_active.get(server_root).copied().is_some_and(|was| was != next);
    insert_bounded(&mut cache.last_active, server_root.to_path_buf(), next);
    flipped
}

fn inject_docker_env(cfg: &mut LanguageServerConfig, docker_env: &BTreeMap<String, String>) {
    for (k, v) in docker_env {
        if k == "PATH" {
            if !cfg.env.contains_key("PATH") {
                cfg.env.insert(k.clone(), v.clone());
            }
        } else {
            cfg.env.entry(k.clone()).or_insert_with(|| v.clone());
        }
    }
}

/// Merges `ide-docker` endpoint variables with any explicit environment overrides
/// configured on `docker-language-server` in user settings (settings win).
fn effective_docker_env(s: &Settings, docker_env: &BTreeMap<String, String>) -> BTreeMap<String, String> {
    let mut effective = docker_env.clone();
    if let Some(modern_ls) = s.language_servers.get(MODERN_SERVER) {
        for (k, v) in &modern_ls.env {
            effective.insert(k.clone(), v.clone());
        }
    }
    effective
}

fn resolve_docker_for_modern(
    root: &Path,
    server_root: &Path,
    s: &Settings,
    docker_bin: Option<&Path>,
) -> Option<PathBuf> {
    let modern_ls = s.language_servers.get(MODERN_SERVER);
    if modern_ls.is_some_and(|ls| !ls.enabled) {
        return None;
    }
    if let Some(features) = modern_ls.and_then(|ls| ls.features.as_ref())
        && !features.is_empty()
        && !features.iter().any(|f| f == "diagnostics")
    {
        return None;
    }
    // 0.05ms fast path: if `docker-language-server` is not installed, skip all subprocess probes.
    let cmd =
        modern_ls.and_then(|ls| (!ls.command.trim().is_empty()).then_some(ls.command.trim())).unwrap_or(MODERN_SERVER);
    let custom = s.tool_path(cmd).and_then(|p| setting_path(root, p));
    let search = modern_ls.and_then(|ls| ls.env.get("PATH")).map_or_else(search_path, OsString::from);
    let installed = custom.is_some_and(|p| p.is_file()) || find_command(cmd, &search, server_root).is_some();
    if !installed {
        return None;
    }
    docker_bin.map(Path::to_path_buf).or_else(|| find_command("docker", &search, server_root))
}

fn modern_diagnostics_active(
    root: &Path,
    server_root: &Path,
    s: &Settings,
    docker_bin: Option<&Path>,
    docker_env: &BTreeMap<String, String>,
) -> bool {
    let Some(docker) = resolve_docker_for_modern(root, server_root, s, docker_bin) else {
        return false;
    };
    buildx_ready(&docker, server_root, docker_env)
}

fn normalized_probe_env_key(key: &str) -> Option<String> {
    #[cfg(windows)]
    {
        let upper = key.to_ascii_uppercase();
        (upper.starts_with("DOCKER_") || upper.starts_with("BUILDX_")).then_some(upper)
    }
    #[cfg(not(windows))]
    {
        (key.starts_with("DOCKER_") || key.starts_with("BUILDX_")).then(|| key.to_owned())
    }
}

/// Builds a deterministic cache key covering the resolved docker binary,
/// server working directory, and every effective `DOCKER_*` / `BUILDX_*`
/// environment variable (inherited process env overlaid by explicit overrides).
fn probe_key(docker: &Path, cwd: &Path, docker_env: &BTreeMap<String, String>) -> ProbeKey {
    let mut env = BTreeMap::new();
    for (k, v) in std::env::vars() {
        if let Some(norm) = normalized_probe_env_key(&k) {
            env.insert(norm, v);
        }
    }
    for (k, v) in docker_env {
        if let Some(norm) = normalized_probe_env_key(k) {
            env.insert(norm, v.clone());
        }
    }
    ProbeKey { docker: docker.to_path_buf(), cwd: cwd.to_path_buf(), env }
}

fn buildx_ready(docker: &Path, cwd: &Path, docker_env: &BTreeMap<String, String>) -> bool {
    let _single_flight = lock(&PROBE_GATE);
    let key = probe_key(docker, cwd, docker_env);
    let now = Instant::now();
    let prev = {
        let cache = lock(&PROBE_CACHE);
        cache.daemon.get(&key).cloned()
    };
    if let Some(ref entry) = prev {
        let ttl = if entry.ready { ONLINE_CACHE_TTL } else { OFFLINE_CACHE_TTL };
        if now.duration_since(entry.at) < ttl {
            return entry.ready;
        }
    }
    let env_pairs: Vec<(&str, &str)> = docker_env.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    // Stage 1: `docker buildx version` >= 0.15.0 (cached 5 min).
    let cli_ok = {
        let cache = lock(&PROBE_CACHE);
        cache.cli.get(&key).filter(|entry| now.duration_since(entry.at) < CLI_CACHE_TTL).map(|entry| entry.ok)
    }
    .unwrap_or_else(|| {
        let ok = query_in(docker, &["buildx", "version"], Some(cwd), &env_pairs, CLI_VERSION_TIMEOUT)
            .is_some_and(|out| supports_buildx_check(&out));
        insert_bounded(&mut lock(&PROBE_CACHE).cli, key.clone(), CliEntry { ok, at: Instant::now() });
        ok
    });
    if !cli_ok {
        insert_bounded(
            &mut lock(&PROBE_CACHE).daemon,
            key,
            DaemonEntry { ready: false, consecutive_daemon_failures: 0, at: Instant::now() },
        );
        return false;
    }
    // Stage 2: daemon reachability (~25ms fail when stopped, ~200ms when up).
    let daemon_ok =
        query_in(docker, &["version", "--format", "{{.Server.Version}}"], Some(cwd), &env_pairs, DAEMON_PING_TIMEOUT)
            .is_some_and(|v| !v.trim().is_empty());
    let entry = if daemon_ok {
        DaemonEntry { ready: true, consecutive_daemon_failures: 0, at: Instant::now() }
    } else if let Some(prev_entry) = prev.filter(|e| e.ready) {
        // Hysteresis: when a key was already online, absorb a single transient daemon
        // failure (e.g. slow response / brief hiccup) so diagnostics do not flip-flop.
        let failures = prev_entry.consecutive_daemon_failures.saturating_add(1);
        DaemonEntry {
            ready: failures < TRANSIENT_FAILURES_BEFORE_OFFLINE,
            consecutive_daemon_failures: failures,
            at: Instant::now(),
        }
    } else {
        // Cold start or already offline: fall back immediately without extra delay.
        DaemonEntry { ready: false, consecutive_daemon_failures: 0, at: Instant::now() }
    };
    let ready = entry.ready;
    insert_bounded(&mut lock(&PROBE_CACHE).daemon, key, entry);
    ready
}

/// `--call=check` landed in Docker Buildx v0.15.0.
pub(crate) fn supports_buildx_check(version_output: &str) -> bool {
    version_output.split_whitespace().find_map(parse_semver_major_minor).is_some_and(|(maj, min)| (maj, min) >= (0, 15))
}

fn parse_semver_major_minor(token: &str) -> Option<(u32, u32)> {
    let t = token.trim_start_matches('v');
    let mut parts = t.split(['.', '-', '+']);
    let major: u32 = parts.next()?.parse().ok()?;
    let minor: u32 = parts.next()?.parse().ok()?;
    Some((major, minor))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use crate::apply::server_protocol_overrides;
    #[cfg(unix)]
    use ide_core::settings::{LanguageServerSettings, ToolSettings};

    #[cfg(unix)]
    static TEST_LOCK: Mutex<()> = Mutex::new(());

    #[cfg(unix)]
    fn expire_daemon_cache_for_test() {
        let mut cache = lock(&PROBE_CACHE);
        for entry in cache.daemon.values_mut() {
            entry.at = Instant::now() - ONLINE_CACHE_TTL - Duration::from_secs(1);
        }
    }

    #[cfg(unix)]
    fn legacy_cfg() -> LanguageServerConfig {
        let mut cfg = crate::tests::server(LEGACY_SERVER);
        cfg.command = "docker-langserver".into();
        cfg.args = vec!["--stdio".into()];
        cfg.features = vec!["completion".into(), "hover".into(), "code-action".into()];
        cfg
    }

    #[cfg(unix)]
    fn modern_cfg() -> LanguageServerConfig {
        let mut cfg = crate::tests::server(MODERN_SERVER);
        cfg.command = MODERN_SERVER.into();
        cfg.args = vec!["start".into(), "--stdio".into()];
        cfg.features = vec!["diagnostics".into(), "code-action".into(), "inlay-hint".into(), "hover".into()];
        cfg
    }

    #[cfg(unix)]
    fn write_exec(path: &Path, body: &str) {
        use std::os::unix::fs::PermissionsExt;
        std::fs::write(path, body).unwrap();
        let mut perms = std::fs::metadata(path).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(path, perms).unwrap();
    }

    #[test]
    fn buildx_version_gate_and_fallback_respect_user_overrides() {
        assert!(supports_buildx_check("github.com/docker/buildx v0.15.0 1234567"));
        assert!(supports_buildx_check("github.com/docker/buildx v0.15.1-desktop.1 abcdef"));
        assert!(supports_buildx_check("github.com/docker/buildx v0.23.0 9999999"));
        assert!(supports_buildx_check("github.com/docker/buildx v1.0.0"));
        assert!(!supports_buildx_check("github.com/docker/buildx v0.14.1 1234567"));
        assert!(!supports_buildx_check("github.com/docker/buildx v0.14.99"));
        assert!(!supports_buildx_check("unknown output"));

        #[cfg(unix)]
        {
            let _test_guard = lock(&TEST_LOCK);
            invalidate_probe_cache();
            let tmp = tempfile::tempdir().unwrap();
            let log = tmp.path().join("docker.log");
            let fake_docker = tmp.path().join("docker");
            let online_flag = tmp.path().join("online");
            write_exec(
                &fake_docker,
                &format!(
                    "#!/bin/sh\necho \"$@\" >> \"{}\"\nif [ \"$1\" = \"buildx\" ]; then\n  echo 'github.com/docker/buildx v0.15.1 abc'\n  exit 0\nfi\nif [ -f \"{}\" ]; then\n  echo '27.3.1'\n  exit 0\nfi\nexit 1\n",
                    log.display(),
                    online_flag.display(),
                ),
            );

            // 1. When docker-language-server is NOT installed, skip docker subprocesses and restore diagnostics.
            let mut settings_no_bin = Settings::default();
            settings_no_bin.language_servers.insert(
                MODERN_SERVER.into(),
                LanguageServerSettings {
                    command: tmp.path().join("missing-docker-ls").to_string_lossy().into_owned(),
                    ..Default::default()
                },
            );
            let mut env = BTreeMap::new();
            env.insert("DOCKER_HOST".into(), "unix:///tmp/test.sock".into());
            env.insert("PATH".into(), tmp.path().to_string_lossy().into_owned());

            let mut legacy = legacy_cfg();
            configure_with_host(&mut legacy, tmp.path(), tmp.path(), &settings_no_bin, Some(&fake_docker), &env);
            assert!(
                legacy.features.iter().any(|f| f == "diagnostics"),
                "missing modern server must restore diagnostics"
            );
            assert!(!log.exists(), "must not spawn docker when docker-language-server is not installed");

            // Install fake docker-language-server binary.
            let fake_modern = tmp.path().join("docker-language-server");
            write_exec(&fake_modern, "#!/bin/sh\nexit 0\n");
            let mut settings = Settings::default();
            settings
                .tools
                .insert(MODERN_SERVER.into(), ToolSettings { path: fake_modern.to_string_lossy().into_owned() });
            settings.language_servers.insert(
                MODERN_SERVER.into(),
                LanguageServerSettings { command: fake_modern.to_string_lossy().into_owned(), ..Default::default() },
            );

            // 2. Inject docker_env into docker-language-server.
            let mut modern = modern_cfg();
            configure_with_host(&mut modern, tmp.path(), tmp.path(), &settings, Some(&fake_docker), &env);
            assert_eq!(modern.env.get("DOCKER_HOST").map(String::as_str), Some("unix:///tmp/test.sock"));
            assert_eq!(modern.env.get("PATH").map(String::as_str), Some(tmp.path().to_str().unwrap()));

            // 3. Online daemon: diagnostics stay stripped on dockerfile-language-server.
            invalidate_probe_cache();
            std::fs::write(&online_flag, "1").unwrap();
            let mut legacy_online = legacy_cfg();
            configure_with_host(&mut legacy_online, tmp.path(), tmp.path(), &settings, Some(&fake_docker), &env);
            assert!(
                !legacy_online.features.iter().any(|f| f == "diagnostics"),
                "online buildx must keep diagnostics off legacy server"
            );

            // 4. Stale TTL flip detection: fresh cache returns false; 1st transient failure is absorbed,
            //    2nd consecutive failure flips online->offline, and steady offline reports no flip.
            assert!(
                !probe_state_changed(tmp.path(), tmp.path(), &settings, Some(&fake_docker), &env),
                "fresh cache should not re-probe"
            );
            std::fs::remove_file(&online_flag).unwrap();
            expire_daemon_cache_for_test();
            assert!(
                !probe_state_changed(tmp.path(), tmp.path(), &settings, Some(&fake_docker), &env),
                "first transient daemon failure should not flip immediately"
            );
            expire_daemon_cache_for_test();
            assert!(
                probe_state_changed(tmp.path(), tmp.path(), &settings, Some(&fake_docker), &env),
                "second consecutive failure must report online -> offline flip"
            );
            // Repeating while still offline reports no flip.
            expire_daemon_cache_for_test();
            assert!(
                !probe_state_changed(tmp.path(), tmp.path(), &settings, Some(&fake_docker), &env),
                "steady offline state must not report a flip"
            );

            // 5. Offline daemon: diagnostics are restored on dockerfile-language-server.
            invalidate_probe_cache();
            let mut legacy_offline = legacy_cfg();
            configure_with_host(&mut legacy_offline, tmp.path(), tmp.path(), &settings, Some(&fake_docker), &env);
            assert!(
                legacy_offline.features.iter().any(|f| f == "diagnostics"),
                "offline daemon must restore diagnostics on legacy server"
            );

            // 6. Explicit user Settings.features always wins after server_protocol_overrides.
            let mut override_settings = settings.clone();
            override_settings.language_servers.insert(
                LEGACY_SERVER.into(),
                LanguageServerSettings { features: Some(vec!["hover".into()]), ..Default::default() },
            );
            let mut legacy_user = legacy_cfg();
            configure_with_host(&mut legacy_user, tmp.path(), tmp.path(), &override_settings, Some(&fake_docker), &env);
            server_protocol_overrides(&mut legacy_user, &override_settings);
            assert_eq!(legacy_user.features, vec!["hover".to_owned()]);
        }
    }

    #[cfg(unix)]
    #[test]
    fn cache_key_separates_docker_env_variations_and_working_directory() {
        let _test_guard = lock(&TEST_LOCK);
        invalidate_probe_cache();

        let tmp = tempfile::tempdir().unwrap();
        let cwd_a = tmp.path().join("workspace-a");
        let cwd_b = tmp.path().join("workspace-b");
        std::fs::create_dir_all(&cwd_a).unwrap();
        std::fs::create_dir_all(&cwd_b).unwrap();
        let cwd_a_canon = std::fs::canonicalize(&cwd_a).unwrap();

        let fake_modern = tmp.path().join("docker-language-server");
        write_exec(&fake_modern, "#!/bin/sh\nexit 0\n");
        let mut settings = Settings::default();
        settings.tools.insert(MODERN_SERVER.into(), ToolSettings { path: fake_modern.to_string_lossy().into_owned() });
        settings.language_servers.insert(
            MODERN_SERVER.into(),
            LanguageServerSettings { command: fake_modern.to_string_lossy().into_owned(), ..Default::default() },
        );

        let fake_docker = tmp.path().join("docker");
        write_exec(
            &fake_docker,
            &format!(
                r#"#!/bin/sh
if [ "$1" = "buildx" ]; then
  echo 'github.com/docker/buildx v0.15.1 abc'
  exit 0
fi
if [ "$(pwd -P)" = "{cwd_a}" ] \
  && [ "$DOCKER_HOST" = "tcp://127.0.0.1:2376" ] \
  && [ "$DOCKER_CERT_PATH" = "/certs/good" ] \
  && [ "$DOCKER_TLS_VERIFY" = "1" ] \
  && [ "$DOCKER_API_VERSION" = "1.45" ] \
  && [ "$DOCKER_CONFIG" = "/cfg/good" ] \
  && [ "$BUILDX_BUILDER" = "good-builder" ] \
  && [ "$BUILDX_CONFIG" = "/buildx/good" ]; then
  echo '27.3.1'
  exit 0
fi
exit 1
"#,
                cwd_a = cwd_a_canon.display(),
            ),
        );

        let mut base_env = BTreeMap::new();
        base_env.insert("PATH".into(), tmp.path().to_string_lossy().into_owned());
        base_env.insert("DOCKER_HOST".into(), "tcp://127.0.0.1:2376".into());
        base_env.insert("DOCKER_CONTEXT".into(), String::new());
        base_env.insert("DOCKER_CERT_PATH".into(), "/certs/good".into());
        base_env.insert("DOCKER_TLS_VERIFY".into(), "1".into());
        base_env.insert("DOCKER_API_VERSION".into(), "1.45".into());
        base_env.insert("DOCKER_CONFIG".into(), "/cfg/good".into());
        base_env.insert("BUILDX_BUILDER".into(), "good-builder".into());
        base_env.insert("BUILDX_CONFIG".into(), "/buildx/good".into());

        // Baseline: matching env + cwd_a is online (diagnostics stripped from legacy).
        let mut legacy = legacy_cfg();
        configure_with_host(&mut legacy, &cwd_a, &cwd_a, &settings, Some(&fake_docker), &base_env);
        assert!(!legacy.features.iter().any(|f| f == "diagnostics"), "baseline endpoint should be online");

        // Changing any Docker/Buildx env var within the fresh TTL must miss the cache and re-probe.
        for (var, bad_val) in [
            ("DOCKER_CERT_PATH", "/certs/bad"),
            ("DOCKER_TLS_VERIFY", ""),
            ("DOCKER_API_VERSION", "1.99"),
            ("DOCKER_CONFIG", "/cfg/bad"),
            ("BUILDX_BUILDER", "bad-builder"),
            ("BUILDX_CONFIG", "/buildx/bad"),
        ] {
            let mut varied = base_env.clone();
            varied.insert(var.into(), bad_val.into());
            let mut cfg = legacy_cfg();
            configure_with_host(&mut cfg, &cwd_a, &cwd_a, &settings, Some(&fake_docker), &varied);
            assert!(
                cfg.features.iter().any(|f| f == "diagnostics"),
                "changing {var} must not reuse stale online cache"
            );
        }

        // Switching to a different endpoint within fresh TTL must also report a flip via `probe_state_changed`.
        let mut restored_online = legacy_cfg();
        configure_with_host(&mut restored_online, &cwd_a, &cwd_a, &settings, Some(&fake_docker), &base_env);
        assert!(!restored_online.features.iter().any(|f| f == "diagnostics"));
        let mut switched_env = base_env.clone();
        switched_env.insert("DOCKER_CERT_PATH".into(), "/certs/bad".into());
        assert!(
            probe_state_changed(&cwd_a, &cwd_a, &settings, Some(&fake_docker), &switched_env),
            "switching endpoint env within TTL must trigger a state flip immediately"
        );

        // Keeping exact env but changing server working directory within TTL must also miss the cache.
        let mut cfg_other_cwd = legacy_cfg();
        configure_with_host(&mut cfg_other_cwd, &cwd_b, &cwd_b, &settings, Some(&fake_docker), &base_env);
        assert!(
            cfg_other_cwd.features.iter().any(|f| f == "diagnostics"),
            "changing server working directory must not reuse stale online cache"
        );
    }

    #[cfg(unix)]
    #[test]
    fn transient_daemon_failure_hysteresis_avoids_flip_flop() {
        let _test_guard = lock(&TEST_LOCK);
        invalidate_probe_cache();

        let tmp = tempfile::tempdir().unwrap();
        let online_flag = tmp.path().join("online");
        let fake_modern = tmp.path().join("docker-language-server");
        write_exec(&fake_modern, "#!/bin/sh\nexit 0\n");
        let mut settings = Settings::default();
        settings.tools.insert(MODERN_SERVER.into(), ToolSettings { path: fake_modern.to_string_lossy().into_owned() });
        settings.language_servers.insert(
            MODERN_SERVER.into(),
            LanguageServerSettings { command: fake_modern.to_string_lossy().into_owned(), ..Default::default() },
        );

        let fake_docker = tmp.path().join("docker");
        write_exec(
            &fake_docker,
            &format!(
                "#!/bin/sh\nif [ \"$1\" = \"buildx\" ]; then\n  echo 'github.com/docker/buildx v0.15.1 abc'\n  exit 0\nfi\nif [ -f \"{}\" ]; then\n  echo '27.3.1'\n  exit 0\nfi\nexit 1\n",
                online_flag.display(),
            ),
        );

        let mut env = BTreeMap::new();
        env.insert("PATH".into(), tmp.path().to_string_lossy().into_owned());
        env.insert("DOCKER_HOST".into(), "unix:///tmp/hysteresis-test.sock".into());

        // 1. Cold start offline: immediately falls back without waiting for a second failure.
        let mut cold_offline = legacy_cfg();
        configure_with_host(&mut cold_offline, tmp.path(), tmp.path(), &settings, Some(&fake_docker), &env);
        assert!(
            cold_offline.features.iter().any(|f| f == "diagnostics"),
            "cold-start offline probe must immediately fall back to legacy diagnostics"
        );

        // 2. Establish online state.
        invalidate_probe_cache();
        std::fs::write(&online_flag, "1").unwrap();
        let mut online = legacy_cfg();
        configure_with_host(&mut online, tmp.path(), tmp.path(), &settings, Some(&fake_docker), &env);
        assert!(!online.features.iter().any(|f| f == "diagnostics"), "online daemon must strip legacy diagnostics");

        // 3. Single transient failure after TTL expires: keep online (no flip-flop).
        std::fs::remove_file(&online_flag).unwrap();
        expire_daemon_cache_for_test();
        assert!(
            !probe_state_changed(tmp.path(), tmp.path(), &settings, Some(&fake_docker), &env),
            "first transient daemon failure while online must not flip diagnostics"
        );
        let mut still_online = legacy_cfg();
        configure_with_host(&mut still_online, tmp.path(), tmp.path(), &settings, Some(&fake_docker), &env);
        assert!(
            !still_online.features.iter().any(|f| f == "diagnostics"),
            "single transient failure should keep legacy diagnostics stripped"
        );

        // 4. Recovery resets the consecutive failure counter.
        std::fs::write(&online_flag, "1").unwrap();
        expire_daemon_cache_for_test();
        assert!(
            !probe_state_changed(tmp.path(), tmp.path(), &settings, Some(&fake_docker), &env),
            "recovering while still online must not report a flip"
        );

        // 5. After recovery, a fresh 1st transient failure is absorbed again.
        std::fs::remove_file(&online_flag).unwrap();
        expire_daemon_cache_for_test();
        assert!(
            !probe_state_changed(tmp.path(), tmp.path(), &settings, Some(&fake_docker), &env),
            "first failure after recovery must be absorbed again"
        );

        // 6. Second consecutive failure confirms persistent outage and flips cleanly to offline.
        expire_daemon_cache_for_test();
        assert!(
            probe_state_changed(tmp.path(), tmp.path(), &settings, Some(&fake_docker), &env),
            "second consecutive daemon failure must flip to offline fallback"
        );
        let mut fell_back = legacy_cfg();
        configure_with_host(&mut fell_back, tmp.path(), tmp.path(), &settings, Some(&fake_docker), &env);
        assert!(
            fell_back.features.iter().any(|f| f == "diagnostics"),
            "persistent offline daemon must restore legacy diagnostics"
        );

        // 7. Explicit cache invalidation (manual server restart) clears hysteresis state immediately.
        std::fs::write(&online_flag, "1").unwrap();
        invalidate_probe_cache();
        let mut online_again = legacy_cfg();
        configure_with_host(&mut online_again, tmp.path(), tmp.path(), &settings, Some(&fake_docker), &env);
        assert!(!online_again.features.iter().any(|f| f == "diagnostics"));

        std::fs::remove_file(&online_flag).unwrap();
        invalidate_probe_cache();
        let mut restarted_offline = legacy_cfg();
        configure_with_host(&mut restarted_offline, tmp.path(), tmp.path(), &settings, Some(&fake_docker), &env);
        assert!(
            restarted_offline.features.iter().any(|f| f == "diagnostics"),
            "explicit invalidate_probe_cache must clear hysteresis and reflect live offline state"
        );
    }
}
