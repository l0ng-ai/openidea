//! Starting server processes: binary resolution and the [`Launcher`] seam.

use ide_core::CancellationToken;
use ide_core::tool_path::search_path_in;
use ide_jsonrpc::{Handler, Peer};
use ide_language::LanguageServerConfig;
use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[derive(Debug)]
pub enum LaunchError {
    /// The server binary is not installed / not on `PATH`.
    Missing,
    /// The configuration can't be launched (`LanguageServerConfig::launch_error`).
    Config(String),
    Failed(String),
}

/// Starts a language server and returns a connected peer. The default
/// [`ProcessLauncher`] spawns the configured command; tests substitute
/// in-memory servers.
pub trait Launcher: Send + Sync + 'static {
    fn launch(
        &self,
        config: &LanguageServerConfig,
        root: &Path,
        handler: Arc<dyn Handler>,
        on_stderr: Box<dyn Fn(String) + Send + Sync>,
    ) -> Result<Peer, LaunchError>;

    /// [`Launcher::launch`] that gives up once `cancel` fires (the server was stopped
    /// while still starting). Launchers that return at once need not override it.
    fn launch_cancellable(
        &self,
        config: &LanguageServerConfig,
        root: &Path,
        handler: Arc<dyn Handler>,
        on_stderr: Box<dyn Fn(String) + Send + Sync>,
        cancel: &CancellationToken,
    ) -> Result<Peer, LaunchError> {
        let _ = cancel;
        self.launch(config, root, handler, on_stderr)
    }

    /// Starts a server and reports its executable when the launcher runs a local process.
    fn launch_resolved(
        &self,
        config: &LanguageServerConfig,
        root: &Path,
        handler: Arc<dyn Handler>,
        on_stderr: Box<dyn Fn(String) + Send + Sync>,
        cancel: &CancellationToken,
    ) -> Result<(Peer, Option<PathBuf>), LaunchError> {
        self.launch_cancellable(config, root, handler, on_stderr, cancel).map(|peer| (peer, None))
    }

    /// Whether `config` could start without a `Missing` error.
    fn available(&self, _config: &LanguageServerConfig, _root: &Path) -> bool {
        true
    }
}

/// Resolves `command` on an augmented `PATH` and spawns it with stdio transport,
/// or for a `connect` server reaches it over TCP (see [`crate::tcp`]).
pub struct ProcessLauncher;

impl Launcher for ProcessLauncher {
    fn launch(
        &self,
        config: &LanguageServerConfig,
        root: &Path,
        handler: Arc<dyn Handler>,
        on_stderr: Box<dyn Fn(String) + Send + Sync>,
    ) -> Result<Peer, LaunchError> {
        self.launch_cancellable(config, root, handler, on_stderr, &CancellationToken::new())
    }

    fn launch_cancellable(
        &self,
        config: &LanguageServerConfig,
        root: &Path,
        handler: Arc<dyn Handler>,
        on_stderr: Box<dyn Fn(String) + Send + Sync>,
        cancel: &CancellationToken,
    ) -> Result<Peer, LaunchError> {
        self.launch_resolved(config, root, handler, on_stderr, cancel).map(|(peer, _)| peer)
    }

    fn launch_resolved(
        &self,
        config: &LanguageServerConfig,
        root: &Path,
        handler: Arc<dyn Handler>,
        on_stderr: Box<dyn Fn(String) + Send + Sync>,
        cancel: &CancellationToken,
    ) -> Result<(Peer, Option<PathBuf>), LaunchError> {
        if !required_env_set(config, root) {
            return Err(LaunchError::Missing);
        }
        let search = server_search_path(config, root);
        let binary = match &config.pinned {
            // A plugin's server: the approved program, unchanged since.
            Some(pin) => Some(pin.verify().map_err(LaunchError::Failed)?.to_path_buf()),
            None => ide_core::tool_path::find_command(&config.command, &search, root)
                .and_then(|b| resolve_rustup_proxy(&config.command, b, root)),
        };
        let mut env: Vec<(String, String)> = vec![("PATH".into(), search.to_string_lossy().into_owned())];
        env.extend(config.env.iter().filter(|(k, _)| !is_path_var(k)).map(|(k, v)| (k.clone(), v.clone())));
        let binary = if config.pinned.is_none() {
            binary.and_then(|binary| {
                #[cfg(windows)]
                if let Some(resolved) = resolve_mise_shim(&binary, &search, root, &mut env, cancel) {
                    return Some(resolved);
                }
                if cancel.is_cancelled() {
                    return None;
                }
                match reject_dead_shim(binary, &search, root) {
                    // mise can delegate to rustup, which tries the same shim again.
                    None if config.command == "rust-analyzer" => installed_rustup_tool(&config.command),
                    other => other,
                }
            })
        } else {
            binary
        };
        if cancel.is_cancelled() {
            return Err(LaunchError::Failed("language server launch cancelled".into()));
        }
        if let Some(addr) = &config.connect {
            return crate::tcp::connect_or_start(
                config,
                addr,
                binary.as_deref(),
                &env,
                root,
                handler,
                on_stderr,
                cancel,
            )
            .map(|peer| (peer, None));
        }
        let binary = binary.ok_or(LaunchError::Missing)?;
        Peer::spawn(&binary.to_string_lossy(), &config.args, root, &env, handler, on_stderr)
            .map(|peer| (peer, Some(binary.clone())))
            .map_err(|e| LaunchError::Failed(format!("failed to start {}: {e}", binary.display())))
    }

    fn available(&self, config: &LanguageServerConfig, root: &Path) -> bool {
        if !required_env_set(config, root) {
            return false;
        }
        if let Some(pin) = &config.pinned {
            return pin.path.is_file();
        }
        ide_core::tool_path::find_command(&config.command, &server_search_path(config, root), root).is_some()
    }
}

fn required_env_set(config: &LanguageServerConfig, root: &Path) -> bool {
    config.requires_env.iter().all(|key| match config.env.get(key) {
        Some(value) => !value.is_empty(),
        None => ide_core::process::host_var_os_in(root, key).is_some_and(|v| !v.is_empty()),
    })
}

fn is_path_var(key: &str) -> bool {
    if cfg!(windows) { key.eq_ignore_ascii_case("PATH") } else { key == "PATH" }
}

#[cfg(windows)]
fn resolve_mise_shim(
    binary: &Path,
    search: &OsStr,
    root: &Path,
    env: &mut Vec<(String, String)>,
    cancel: &CancellationToken,
) -> Option<PathBuf> {
    use ide_core::cli_process::{CliTool, Decoding};
    use ide_core::version_managers::{MISE, managers_with};

    let parent = binary.parent()?;
    if !parent.file_name()?.eq_ignore_ascii_case("shims") {
        return None;
    }
    let var = |key: &str| {
        env.iter()
            .find(|(name, _)| name.eq_ignore_ascii_case(key))
            .map(|(_, value)| OsString::from(value))
            .or_else(|| ide_core::process::host_var_os_in(root, key))
    };
    let home = var("HOME").or_else(|| var("USERPROFILE")).map(PathBuf::from);
    let manager = managers_with(&var, home.as_deref()).into_iter().find(|m| m.name == MISE)?;
    let shims = dunce::canonicalize(manager.shims()).ok()?;
    if dunce::canonicalize(parent).ok()? != shims {
        return None;
    }
    let mise = ide_core::process::find_executable("mise.exe", search)?;
    let query = |args: &[&str]| {
        let mut cmd = std::process::Command::new(&mise);
        cmd.current_dir(root).envs(env.iter().map(|(k, v)| (k, v))).args(args);
        let result =
            CliTool::new("mise", Decoding::Utf8Lossy).run(cmd, std::time::Duration::from_secs(2), Some(cancel)).ok()?;
        result.success.then_some(result.stdout)
    };
    let (program, expanded) = mise_launch_target(binary, &shims, query)?;
    for (key, value) in expanded {
        env.retain(|(name, _)| !name.eq_ignore_ascii_case(&key));
        env.push((key, value));
    }
    Some(program)
}

/// Resolve and apply the shim's project environment before the executable reaches the
/// normal launcher. Only do this when mise itself would hand down an oversized PATH.
#[cfg(any(windows, test))]
fn mise_launch_target(
    binary: &Path,
    shims: &Path,
    query: impl Fn(&[&str]) -> Option<String>,
) -> Option<(PathBuf, std::collections::BTreeMap<String, String>)> {
    let expanded: std::collections::BTreeMap<String, String> =
        serde_json::from_str(&query(&["env", "--json"])?).ok()?;
    let (_, path) = expanded.iter().find(|(key, _)| is_path_var(key))?;
    if !ide_core::process::exceeds_windows_cmd_limit(OsStr::new(path)) {
        return None;
    }
    let name = binary.file_stem()?.to_str()?;
    let output = query(&["which", "--", name])?;
    let target = PathBuf::from(output.trim());
    if !target.is_absolute() || !target.is_file() || dunce::canonicalize(&target).ok()?.starts_with(shims) {
        return None;
    }
    Some((target, expanded))
}

/// A configured `PATH` (e.g. a selected toolchain prepended) also resolves the binary; else
/// the project's (a Nix devshell's language servers), then the IDE's.
pub(crate) fn server_search_path(config: &LanguageServerConfig, root: &Path) -> OsString {
    config
        .env
        .get("PATH")
        .or_else(|| config.env.iter().find(|(key, _)| is_path_var(key)).map(|(_, value)| value))
        .map(OsString::from)
        .unwrap_or_else(|| search_path_in(root))
}

/// What a version manager's shim says when the active version has no such tool.
const DEAD_SHIM_MESSAGES: &[&str] = &[
    "no version is set for",
    "no preset version",
    "command not found",
    "exists in these",
    "is not installed",
    "shim fallback recursion detected",
    "infinite recursion detected",
];

/// `~/.local/share/mise/shims/ruby-lsp` exists for every version of the runtime that ever
/// had the tool, but exits with an error when the version active in `root` lacks it. A
/// server that dies like that on every start is missing (an install hint), not crashing.
/// Anything but a clear "not installed" answer from the shim counts as working.
fn reject_dead_shim(binary: PathBuf, search: &OsStr, root: &Path) -> Option<PathBuf> {
    if binary.parent().and_then(Path::file_name) != Some(OsStr::new("shims")) {
        return Some(binary);
    }
    let mut cmd = std::process::Command::new(&binary);
    cmd.current_dir(root).env("PATH", search);
    let Ok(mut child) = ide_core::process::prepare(&mut cmd)
        .arg("--version")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .spawn()
    else {
        return Some(binary);
    };
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if std::time::Instant::now() < deadline => {
                std::thread::sleep(std::time::Duration::from_millis(20))
            }
            // Slow or unwaitable: let the real start decide.
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Some(binary);
            }
        }
    };
    if status.success() {
        return Some(binary);
    }
    let mut stderr = String::new();
    if let Some(mut pipe) = child.stderr.take() {
        let _ = std::io::Read::read_to_string(&mut pipe, &mut stderr);
    }
    let stderr = stderr.to_lowercase();
    if DEAD_SHIM_MESSAGES.iter().any(|m| stderr.contains(m)) {
        tracing::info!("{} is a version-manager shim without the tool: {}", binary.display(), stderr.trim());
        None
    } else {
        Some(binary)
    }
}

/// `~/.cargo/bin/<tool>` (Homebrew rustup: its `opt/rustup/bin`) is usually a rustup proxy that fails when the active
/// toolchain lacks the component (common for rust-analyzer). In that case use
/// the newest installed toolchain that ships the binary; with none, the tool is
/// missing (an install hint, not a server that crashes on every restart).
/// The probe runs in the project's root, where a `rust-toolchain.toml` picks the toolchain.
fn resolve_rustup_proxy(command: &str, binary: PathBuf, root: &Path) -> Option<PathBuf> {
    let is_proxy = binary.parent().is_some_and(|d| {
        d.ends_with(".cargo/bin") || ide_core::tool_path::RUSTUP_PROXY_DIRS.iter().any(|p| d == Path::new(p))
    });
    if !is_proxy || command.contains('/') {
        return Some(binary);
    }
    if proxy_works(&binary, root) {
        return Some(binary);
    }
    installed_rustup_tool(command)
}

fn installed_rustup_tool(command: &str) -> Option<PathBuf> {
    let mut candidates = rustup_home().map(|h| toolchain_binaries(&h.join("toolchains"), command)).unwrap_or_default();
    // Prefer stable-looking toolchains, then the most recently installed.
    candidates.sort_by_key(|(mtime, p)| (!p.to_string_lossy().contains("nightly"), *mtime));
    let (_, path) = candidates.pop()?;
    tracing::info!("using {} instead of the unavailable {command} proxy", path.display());
    Some(path)
}

/// Whether the proxy runs for the toolchain active in `root`. A probe that hangs or can't
/// be waited for counts as working: the real start decides.
fn proxy_works(binary: &Path, root: &Path) -> bool {
    let Ok(mut child) = ide_core::process::prepare(std::process::Command::new(binary).current_dir(root))
        .arg("--version")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
    else {
        return true;
    };
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return status.success(),
            Ok(None) if std::time::Instant::now() < deadline => {
                std::thread::sleep(std::time::Duration::from_millis(20))
            }
            _ => {
                let _ = child.kill();
                return true;
            }
        }
    }
}

/// Where rustup keeps its toolchains: `RUSTUP_HOME`, else `.rustup` in the user's home
/// (`HOME`, which a GUI app on Windows doesn't have, or `USERPROFILE`).
fn rustup_home() -> Option<PathBuf> {
    std::env::var_os("RUSTUP_HOME").map(PathBuf::from).or_else(|| {
        let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"))?;
        Some(PathBuf::from(home).join(".rustup"))
    })
}

/// The `command` binary (with the platform's executable suffix) of every toolchain in
/// `toolchains`, with its modification time.
fn toolchain_binaries(toolchains: &Path, command: &str) -> Vec<(std::time::SystemTime, PathBuf)> {
    let file = format!("{command}{}", std::env::consts::EXE_SUFFIX);
    std::fs::read_dir(toolchains)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path().join("bin").join(&file))
        .filter(|p| p.is_file())
        .filter_map(|p| Some((p.metadata().ok()?.modified().ok()?, p)))
        .collect()
}

/// Workspace root for `file`: the outermost ancestor within `project_root`
/// containing a root marker (so a Cargo/npm workspace gets one server, not one
/// per member), else `project_root`. `None` when `file` is outside the project.
pub fn find_root(project_root: &Path, file: &Path, markers: &[String]) -> Option<PathBuf> {
    if !file.starts_with(project_root) {
        return None;
    }
    Some(marked_root(project_root, file, markers).unwrap_or_else(|| project_root.to_path_buf()))
}

/// The outermost ancestor of `file` within `project_root` containing a root
/// marker (the same lookup as `framework-ui-modes`).
pub fn marked_root(project_root: &Path, file: &Path, markers: &[String]) -> Option<PathBuf> {
    ide_language::marked_root(Some(project_root), file, markers)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn oversized_mise_path_is_applied_at_the_real_batch_launch() {
        use ide_core::process::exceeds_windows_cmd_limit;
        let tmp = tempfile::tempdir().unwrap();
        let shims = tmp.path().join("shims");
        std::fs::create_dir(&shims).unwrap();
        let target = tmp.path().join("json-server.cmd");
        std::fs::write(&target, "@echo off\r\nset PATH\r\n").unwrap();
        let path = [r"C:\tool", "C:/tool/", r"C:\other"].repeat(400).join(";");
        assert!(exceeds_windows_cmd_limit(OsStr::new(&path)));

        let shim = shims.join("json-server.exe");
        assert!(
            mise_launch_target(&shim, &shims, |args| {
                assert_eq!(args, ["env", "--json"]);
                Some(serde_json::json!({"PATH": r"C:\tool"}).to_string())
            })
            .is_none()
        );
        let (resolved, env) = mise_launch_target(&shim, &shims, |args| match args {
            ["env", "--json"] => Some(serde_json::json!({"PATH": path, "CUSTOM": "project"}).to_string()),
            ["which", "--", "json-server"] => Some(format!("{}\n", target.display())),
            _ => panic!("unexpected mise arguments"),
        })
        .unwrap();
        assert_eq!(resolved, target);
        assert_eq!(env["PATH"], path);
        assert_eq!(env["CUSTOM"], "project");

        #[cfg(windows)]
        {
            let mut command = std::process::Command::new(resolved);
            let output = ide_core::process::prepare(command.envs(env)).output().unwrap();
            assert!(output.status.success());
            let stdout = String::from_utf8_lossy(&output.stdout).to_ascii_lowercase();
            assert!(stdout.lines().any(|line| line == r"path=c:\tool;c:\other"), "{stdout}");
        }
    }

    #[test]
    fn root_detection() {
        let tmp = std::env::temp_dir().join(format!("openidea-lsp-root-{}", std::process::id()));
        let member = tmp.join("crates/a/src");
        std::fs::create_dir_all(&member).unwrap();
        std::fs::write(tmp.join("crates/a/Cargo.toml"), "").unwrap();
        let markers = vec!["Cargo.toml".to_string()];
        let file = member.join("lib.rs");
        assert_eq!(find_root(&tmp, &file, &markers), Some(tmp.join("crates/a")));
        std::fs::write(tmp.join("Cargo.toml"), "").unwrap();
        assert_eq!(find_root(&tmp, &file, &markers), Some(tmp.clone()));
        assert_eq!(find_root(&tmp.join("crates"), &file, &["*.toml".into()]), Some(tmp.join("crates/a")));
        assert_eq!(find_root(&tmp, Path::new("/elsewhere/x.rs"), &markers), None);
        assert_eq!(find_root(&tmp.join("crates"), &tmp.join("crates/b.rs"), &markers), Some(tmp.join("crates")));
        std::fs::remove_dir_all(&tmp).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn shims_without_the_tool_are_missing() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let shims = tmp.path().join("mise/shims");
        std::fs::create_dir_all(&shims).unwrap();
        let script = |name: &str, body: &str| {
            let p = shims.join(name);
            std::fs::write(&p, format!("#!/bin/sh\n{body}\n")).unwrap();
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
            p
        };
        let search = OsString::from("/usr/bin:/bin");
        let dead = script("ruby-lsp", "echo 'mise ERROR No version is set for shim: ruby-lsp' >&2; exit 1");
        assert_eq!(reject_dead_shim(dead, &search, tmp.path()), None);
        let recursive =
            script("rust-analyzer", "echo 'mise ERROR shim fallback recursion detected for rust-analyzer' >&2; exit 1");
        assert_eq!(reject_dead_shim(recursive, &search, tmp.path()), None);
        let recursive = script("rust-analyzer", "echo 'error: infinite recursion detected' >&2; exit 1");
        assert_eq!(reject_dead_shim(recursive, &search, tmp.path()), None);
        let works = script("rust-analyzer", "echo 1.0");
        assert_eq!(reject_dead_shim(works.clone(), &search, tmp.path()), Some(works));
        // A tool with no `--version` that fails for its own reasons still starts.
        let odd = script("odd", "echo 'usage: odd' >&2; exit 2");
        assert_eq!(reject_dead_shim(odd.clone(), &search, tmp.path()), Some(odd));
        // Only shims are probed.
        let plain = tmp.path().join("ruby-lsp");
        std::fs::write(&plain, "#!/bin/sh\necho 'No version is set for' >&2; exit 1\n").unwrap();
        std::fs::set_permissions(&plain, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(reject_dead_shim(plain.clone(), &search, tmp.path()), Some(plain));
    }

    #[cfg(unix)]
    #[test]
    fn servers_from_the_project_environment_are_found() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("project");
        let devshell = tmp.path().join("nix-store-devshell/bin");
        std::fs::create_dir_all(&devshell).unwrap();
        std::fs::create_dir_all(&root).unwrap();
        let server = devshell.join("openidea-test-nil");
        std::fs::write(&server, "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(&server, std::fs::Permissions::from_mode(0o755)).unwrap();
        let mut config: LanguageServerConfig =
            toml::from_str("name = \"nil\"\ncommand = \"openidea-test-nil\"").unwrap();
        config.requires_env = vec!["OPENIDEA_TEST_IN_DEVSHELL".into()];
        assert!(!ProcessLauncher.available(&config, &root));
        ide_core::project_env::set(
            &root,
            vec![
                ("PATH".into(), Some(devshell.clone().into_os_string())),
                ("OPENIDEA_TEST_IN_DEVSHELL".into(), Some("1".into())),
            ],
        );
        assert!(ProcessLauncher.available(&config, &root));
        assert_eq!(std::env::split_paths(&server_search_path(&config, &root)).next(), Some(devshell));
        ide_core::project_env::remove(&root);
        assert!(!ProcessLauncher.available(&config, &root));
    }

    #[test]
    fn kotlin_lsp_is_rooted_at_a_workspace_json_above_a_nested_build_file() {
        let languages = ide_language::LanguageRegistry::load(None).unwrap();
        let kotlin = languages.get(&ide_core::LanguageId::new("kotlin")).unwrap();
        let markers = &kotlin.language_servers.iter().find(|s| s.name == "kotlin-lsp").unwrap().root_markers;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let module = root.join("plugins/a");
        let file = module.join("src/main/kotlin/A.kt");
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(module.join("pom.xml"), "<project/>").unwrap();
        // Maven or Gradle files only: rooted at the build file, as before.
        assert_eq!(find_root(root, &file, markers), Some(module.clone()));
        // A root `workspace.json` (kotlin-lsp's JSON import) is the outermost marker.
        std::fs::write(root.join("workspace.json"), "{}").unwrap();
        assert_eq!(find_root(root, &file, markers), Some(root.to_path_buf()));
    }

    #[test]
    fn marked_root_needs_a_marker() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let file = root.join("apps/web/src/app.ts");
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        let markers = vec!["angular.json".to_string(), "node_modules/@angular/core".to_string()];
        assert_eq!(marked_root(root, &file, &markers), None);
        std::fs::create_dir_all(root.join("apps/web/node_modules/@angular/core")).unwrap();
        assert_eq!(marked_root(root, &file, &markers), Some(root.join("apps/web")));
        assert_eq!(marked_root(root, &root.join("apps/api/main.ts"), &markers), None);
    }

    #[test]
    fn a_server_needing_an_unset_variable_is_missing() {
        let exe = std::env::current_exe().unwrap();
        let mut config: LanguageServerConfig =
            toml::from_str(&format!("name = \"x\"\ncommand = {:?}", exe.to_string_lossy())).unwrap();
        let root = exe.parent().unwrap();
        assert!(ProcessLauncher.available(&config, root));
        config.requires_env = vec!["OPENIDEA_TEST_NEVER_SET".into()];
        assert!(!ProcessLauncher.available(&config, root));
        let handler: Arc<dyn Handler> = Arc::new(ide_jsonrpc::NoopHandler);
        let launched = ProcessLauncher.launch(&config, root, handler, Box::new(|_| {}));
        assert!(matches!(launched, Err(LaunchError::Missing)));
        config.env.insert("OPENIDEA_TEST_NEVER_SET".into(), String::new());
        assert!(!ProcessLauncher.available(&config, root));
        config.env.insert("OPENIDEA_TEST_NEVER_SET".into(), "/bundle".into());
        assert!(ProcessLauncher.available(&config, root));
    }

    #[test]
    fn search_path_contains_env_path() {
        let p = ide_core::tool_path::search_path();
        let dirs: Vec<PathBuf> = std::env::split_paths(&p).collect();
        // The process's own `PATH` starts the search, then per-user and system dirs.
        let first_env = std::env::split_paths(&std::env::var_os("PATH").unwrap()).find(|d| d.is_absolute()).unwrap();
        assert_eq!(dirs.first(), Some(&first_env), "{dirs:?}");
    }
}

#[cfg(test)]
mod proxy_tests {
    use super::*;

    #[test]
    fn non_proxy_binaries_are_kept() {
        let p = PathBuf::from("/usr/bin/true");
        assert_eq!(resolve_rustup_proxy("true", p.clone(), Path::new(".")), Some(p));
    }

    /// The binary is `rust-analyzer.exe` on Windows: a lookup of the bare name found nothing there.
    #[test]
    fn toolchain_binaries_carry_the_platform_executable_suffix() {
        let tmp = tempfile::tempdir().unwrap();
        let file = format!("rust-analyzer{}", std::env::consts::EXE_SUFFIX);
        for toolchain in ["stable-x86_64", "nightly-x86_64"] {
            std::fs::create_dir_all(tmp.path().join(toolchain).join("bin")).unwrap();
        }
        std::fs::write(tmp.path().join("stable-x86_64/bin").join(&file), "").unwrap();
        // Another tool, and a bare name without the suffix where one is required.
        std::fs::write(tmp.path().join("nightly-x86_64/bin").join("rustfmt"), "").unwrap();
        let found = toolchain_binaries(tmp.path(), "rust-analyzer");
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].1, tmp.path().join("stable-x86_64/bin").join(&file));
        assert!(toolchain_binaries(&tmp.path().join("missing"), "rust-analyzer").is_empty());
    }

    /// Exercises the real machine setup when a broken rustup proxy is present.
    #[test]
    #[ignore]
    fn broken_rustup_proxy_falls_back_to_a_toolchain() {
        let home = PathBuf::from(std::env::var_os("HOME").unwrap());
        let proxy = home.join(".cargo/bin/rust-analyzer");
        let resolved = resolve_rustup_proxy("rust-analyzer", proxy.clone(), Path::new(".")).unwrap();
        eprintln!("resolved: {}", resolved.display());
        assert_ne!(resolved, proxy);
    }
}
