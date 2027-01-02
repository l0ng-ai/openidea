//! Resolving and starting debug adapters.
//!
//! Adapters come from `languages/*.toml` `[debugger]` tables, with built-in
//! fallbacks for the common ones. `${port}` in the arguments of a `tcp`
//! adapter is replaced by a free local port; the client then connects to it.
//! Adapters that run inside another process (java-debug inside jdtls) are
//! reached through a `debugServer` port in the launch arguments instead.

use ide_core::process::executable_names;
use ide_core::{IdeError, IdeResult};
use ide_language::{DebuggerConfig, LanguageRegistry, ProgramPin};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};
use std::future::Future;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::Stdio;
use std::sync::{Arc, LazyLock};
use std::task::{Context, Poll};
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::process::{Child, Command};

pub const PORT_PLACEHOLDER: &str = "${port}";
/// Replaced by the session's working directory (the project) in adapter arguments.
pub const ROOT_PLACEHOLDER: &str = "${root}";
/// java-analyzer's debug adapter (`java-analyzer dap`), a separate process over stdio.
pub const JAVA_ANALYZER: &str = "java-analyzer";

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Transport {
    Stdio,
    Tcp,
}

/// A fully resolved adapter command line.
#[derive(Clone, Debug)]
pub struct AdapterSpec {
    pub adapter: String,
    pub command: String,
    pub args: Vec<String>,
    pub transport: Transport,
    pub install_hint: Option<String>,
    pub cwd: PathBuf,
    /// Extra environment of the adapter process (debugpy's private copy on `PYTHONPATH`).
    pub env: Vec<(String, String)>,
    /// Names the launch request's `env` sets for the program, which most adapters start with
    /// their own environment underneath.
    pub launch_env: Vec<String>,
    /// Host of an adapter that is already running (`debugServer`); `None` is the loopback interface.
    pub server_host: Option<String>,
    /// What a connection to that running adapter sends before its first message (java-debug
    /// 0.60.1+ authenticates each connection with a session token).
    pub server_preamble: Option<String>,
    /// `host:port` of an adapter inside another program (the Godot editor): connected to
    /// when it accepts, else `command` is started.
    pub connect: Option<String>,
    /// A plugin language's adapter: start exactly this approved program.
    pub pinned: Option<ProgramPin>,
    /// See [`DebuggerConfig::resolve_lazy_variables`].
    pub resolve_lazy_variables: bool,
    /// Connect to the one lldb-dap server every such session shares ([`crate::lldb_server`]).
    pub shared: bool,
    /// Start the adapter (and everything it launches) as administrator.
    pub elevated: bool,
    /// One-shot remote sudo password for an elevated adapter.
    pub elevation_password: Option<ide_core::elevated::ElevationPassword>,
}

/// Built-in adapters used when no language definition names `adapter`.
fn builtin(adapter: &str) -> Option<DebuggerConfig> {
    let cfg = |command: &str, args: &[&str], transport: &str, hint: &str| DebuggerConfig {
        adapter: adapter.to_owned(),
        command: command.to_owned(),
        args: args.iter().map(|a| (*a).to_owned()).collect(),
        transport: transport.to_owned(),
        connect: None,
        install_hint: Some(hint.to_owned()),
        resolve_lazy_variables: false,
        pinned: None,
    };
    Some(match adapter {
        "codelldb" => cfg(
            "codelldb",
            &["--port", PORT_PLACEHOLDER],
            "tcp",
            "Install CodeLLDB in Settings › Languages & Frameworks › Language Servers",
        ),
        "kotlin-debug-adapter" => cfg(
            "kotlin-debug-adapter",
            &[],
            "stdio",
            "Install Kotlin Debug Adapter in Settings › Languages & Frameworks › Language Servers",
        ),
        // Inside the language server: reached through `debugServer`, never started.
        "kotlin-lsp" => cfg(
            "kotlin-lsp",
            &[],
            "tcp",
            "Install JetBrains Kotlin LSP in Settings › Languages & Frameworks › Language Servers",
        ),
        // Windows installs `python.exe`; `python3.exe` there is at most a Store alias.
        "debugpy" => cfg(
            if cfg!(windows) { "python" } else { "python3" },
            &["-m", "debugpy.adapter"],
            "stdio",
            "pip install debugpy",
        ),
        "js-debug" => cfg(
            "js-debug-adapter",
            // Without a host it listens on `localhost`, which may resolve to ::1 only.
            &[PORT_PLACEHOLDER, "127.0.0.1"],
            "tcp",
            "Install JavaScript Debugger (vscode-js-debug) in Settings › Languages & Frameworks › Language Servers",
        ),
        "delve" => cfg(
            "dlv",
            &["dap", "--listen", "127.0.0.1:${port}"],
            "tcp",
            "go install github.com/go-delve/delve/cmd/dlv@latest",
        ),
        "netcoredbg" => cfg(
            "netcoredbg",
            &["--interpreter=vscode"],
            "stdio",
            "Install netcoredbg (.NET debugger) in Settings › Languages & Frameworks › Language Servers",
        ),
        "lldb-dap" => cfg(
            "lldb-dap",
            &[],
            "stdio",
            "Install LLVM's lldb-dap (brew install llvm), or on macOS use the one found by xcrun -f lldb-dap",
        ),
        // GDB's own DAP interpreter, stdio transport. The DAP support it needs shipped in GDB 14
        // (`prepare_gdb` refuses older ones with the required version in the message).
        "gdb" => cfg(
            "gdb",
            &["-i", "dap"],
            "stdio",
            "Install GDB 14 or newer (apt install gdb, dnf install gdb, brew install gdb)",
        ),
        "unity" => cfg(
            "unity-debug",
            &[],
            "stdio",
            "Install Unity Debugger in Settings > Language Servers, or configure the unity-debug tool path",
        ),
        "rdbg" => cfg("rdbg", &["-O", "--port", PORT_PLACEHOLDER, "-c"], "tcp", "gem install debug"),
        // A jdtls bundle: the session is started through jdtls and reached via `debugServer`.
        "java-debug" => DebuggerConfig {
            resolve_lazy_variables: true,
            ..cfg(
                "com.microsoft.java.debug.plugin.jar",
                &[],
                "tcp",
                "Install Microsoft java-debug (Settings › Languages & Frameworks › Language Servers)",
            )
        },
        // The Java language server's own debugger, for modules jdtls doesn't serve; the host
        // runs the executable of the java-analyzer serving the module.
        JAVA_ANALYZER => cfg(
            "java-analyzer",
            &["dap"],
            "stdio",
            "Configure java-analyzer as a Java language server (Settings › Languages & Frameworks › Language Servers)",
        ),
        "bun-dap" => cfg(
            "bun-dap",
            &["${port}", "127.0.0.1"],
            "tcp",
            "To install bun-dap: git clone https://github.com/morf-bls/bun-dap, run bun install && bun run build, then place dist/bun-dap in your PATH",
        ),
        _ => return None,
    })
}

/// The adapter definition for `adapter`: a language's `[debugger]` first, then built-ins.
pub fn find_config(languages: &LanguageRegistry, adapter: &str) -> Option<DebuggerConfig> {
    languages.all().into_iter().filter_map(|l| l.debugger).find(|d| d.adapter == adapter).or_else(|| builtin(adapter))
}

/// Default DAP `type` attribute per adapter (some adapters dispatch on it).
pub fn default_type(adapter: &str) -> Option<&'static str> {
    Some(match adapter {
        "codelldb" => "lldb",
        "debugpy" => "debugpy",
        "js-debug" => "pwa-node",
        "delve" => "go",
        "netcoredbg" => "coreclr",
        "lldb-dap" => "lldb-dap",
        "gdb" => "gdb",
        "java-debug" => "java",
        _ => return None,
    })
}

pub fn resolve(config: &DebuggerConfig, cwd: PathBuf) -> AdapterSpec {
    AdapterSpec {
        adapter: config.adapter.clone(),
        command: config.command.clone(),
        args: config.args.clone(),
        transport: if config.transport.eq_ignore_ascii_case("tcp") { Transport::Tcp } else { Transport::Stdio },
        install_hint: config.install_hint.clone(),
        cwd,
        env: Vec::new(),
        launch_env: Vec::new(),
        server_host: None,
        server_preamble: None,
        connect: config.connect.clone(),
        pinned: config.pinned.clone(),
        resolve_lazy_variables: config.resolve_lazy_variables,
        shared: false,
        elevated: false,
        elevation_password: None,
    }
}

/// Replaces every `${port}` occurrence (also inside larger arguments like `127.0.0.1:${port}`).
pub fn substitute_port(args: &[String], port: u16) -> Vec<String> {
    args.iter().map(|a| a.replace(PORT_PLACEHOLDER, &port.to_string())).collect()
}

/// Replaces every `${root}` occurrence with `root`.
pub fn substitute_root(args: &[String], root: &Path) -> Vec<String> {
    let root = root.to_string_lossy();
    args.iter().map(|a| a.replace(ROOT_PLACEHOLDER, &root)).collect()
}

/// Splits `host:port` (`[v6]:port`).
pub fn parse_address(addr: &str) -> Option<(String, u16)> {
    let (host, port) = addr.trim().rsplit_once(':')?;
    let host = host.trim_start_matches('[').trim_end_matches(']');
    Some((host.to_owned(), port.parse().ok().filter(|p| *p != 0)?))
}

/// A port that was free a moment ago on the loopback interface.
///
/// Inherently racy: another process can bind the port between the listener being
/// dropped here and the adapter binding it. Callers that hand the port to a child
/// retry on a bind conflict (see [`ProcessLauncher`]), or — better — let the child
/// pick `:0` and report the actual port back (as the Kotlin JDWP debuggee does).
pub fn free_port() -> std::io::Result<u16> {
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0))?;
    Ok(listener.local_addr()?.port())
}

static TOOLS_ROOT: parking_lot::RwLock<Option<PathBuf>> = parking_lot::RwLock::new(None);

/// The IDE's managed tools directory (ide-tools); adapters installed there win over `PATH`.
pub fn set_tools_root(root: PathBuf) {
    *TOOLS_ROOT.write() = Some(root);
}

pub fn tools_root() -> Option<PathBuf> {
    TOOLS_ROOT.read().clone()
}

/// The browser js-debug launches for `ty`, or `None` when the launch starts no browser.
fn launched_browser(ty: &str) -> Option<&'static str> {
    match ty {
        "pwa-chrome" | "chrome" => Some("chrome"),
        "pwa-msedge" | "msedge" => Some("msedge"),
        _ => None,
    }
}

/// Gives a browser launch that names no `userDataDir` a profile of `project`'s own in the
/// IDE's local data (`cache/browser-profiles`), so sign-ins and site data are still there in
/// the next session. js-debug's own default is one temporary profile for every project.
pub(crate) fn set_browser_profile(arguments: &mut Value, project: &Path) {
    if let Some(local_data) = tools_root().and_then(|tools| tools.parent().map(Path::to_owned)) {
        set_browser_profile_in(arguments, project, &local_data);
    }
}

fn set_browser_profile_in(arguments: &mut Value, project: &Path, local_data: &Path) {
    let Some(obj) = arguments.as_object_mut() else { return };
    let browser = obj.get("type").and_then(Value::as_str).and_then(launched_browser);
    let launch = obj.get("request").and_then(Value::as_str) == Some("launch");
    let (Some(browser), true, false) = (browser, launch, obj.contains_key("userDataDir")) else { return };
    let dir = local_data.join("cache").join("browser-profiles").join(profile_name(project)).join(browser);
    obj.insert("userDataDir".into(), dir.to_string_lossy().into_owned().into());
}

/// `<folder name>-<hash of the path>`: readable, and distinct for projects whose folders share a name.
fn profile_name(project: &Path) -> String {
    // FNV-1a: the name has to stay the same across toolchains, which `DefaultHasher` doesn't promise.
    let hash = project
        .to_string_lossy()
        .bytes()
        .fold(0xcbf2_9ce4_8422_2325_u64, |h, b| (h ^ u64::from(b)).wrapping_mul(0x0000_0100_0000_01b3));
    let name: String = project
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.' { c } else { '_' })
        .collect();
    format!("{name}-{hash:016x}")
}

/// Executable directories of managed installs, read at lookup time so tools installed
/// after startup are found without a restart: `<tool>/bin`, `<tool>/venv/bin`, npm's `.bin`.
fn managed_dirs(root: &Path) -> Vec<PathBuf> {
    let mut dirs = vec![root.join("node_modules").join(".bin")];
    if let Ok(entries) = std::fs::read_dir(root) {
        let mut tools: Vec<PathBuf> = entries.flatten().map(|e| e.path()).filter(|p| p.is_dir()).collect();
        tools.sort();
        for t in tools {
            dirs.push(t.join("bin"));
            dirs.push(t.join("venv").join(if cfg!(windows) { "Scripts" } else { "bin" }));
        }
    }
    dirs
}

/// The `PATH` an adapter runs with, unless its launch sets one: the search path language servers
/// get, so what it starts in turn (js-debug's wrapper runs `node`, Delve runs `go build`) is
/// found like Run finds it, even when the login shell's `PATH` didn't reach the app.
pub(crate) fn adapter_path(env: &[(String, String)], cwd: &Path) -> Option<std::ffi::OsString> {
    let own = env.iter().any(|(k, _)| if cfg!(windows) { k.eq_ignore_ascii_case("PATH") } else { k == "PATH" });
    (!own).then(|| ide_core::tool_path::search_path_in(cwd))
}

/// Directories searched for adapter binaries: managed tools first, then `PATH` (the project's
/// holding `cwd` first) and the usual install spots.
fn search_dirs(cwd: &Path) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = tools_root().map(|r| managed_dirs(&r)).unwrap_or_default();
    dirs.extend(std::env::split_paths(&ide_core::tool_path::search_path_in(cwd)));
    if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
        for rel in [".cargo/bin", ".local/bin", "go/bin", ".dotnet/tools", ".bun/bin", ".npm-global/bin", ".volta/bin"]
        {
            dirs.push(home.join(rel));
        }
    }
    for d in ["/opt/homebrew/bin", "/opt/homebrew/opt/llvm/bin", "/usr/local/bin", "/usr/bin", "/bin"] {
        dirs.push(PathBuf::from(d));
    }
    dirs
}

fn is_executable(path: &Path, windows: bool) -> bool {
    #[cfg(unix)]
    if !windows {
        use std::os::unix::fs::PermissionsExt;
        return path.metadata().map(|m| m.is_file() && m.permissions().mode() & 0o111 != 0).unwrap_or(false);
    }
    #[cfg(not(unix))]
    let _ = windows;
    path.is_file()
}

/// Resolves `command` to an executable: paths are taken as-is (relative to `cwd`), bare names are looked up on PATH.
/// On Windows only `PATHEXT` files count (`foo` → `foo.exe` / `foo.cmd`), so a `.jar` or an
/// extensionless script next to a shim is never started as a program.
pub fn find_binary(command: &str, cwd: &Path) -> Option<PathBuf> {
    let pathext = std::env::var("PATHEXT").ok();
    find_binary_in(command, cwd, &search_dirs(cwd), cfg!(windows), pathext.as_deref())
}

fn find_binary_in(
    command: &str,
    cwd: &Path,
    dirs: &[PathBuf],
    windows: bool,
    pathext: Option<&str>,
) -> Option<PathBuf> {
    let p = Path::new(command);
    if p.components().count() > 1 || p.is_absolute() {
        let full = if p.is_absolute() { p.to_path_buf() } else { cwd.join(p) };
        let (dir, name) = (full.parent()?, full.file_name()?.to_str()?);
        return executable_names(name, windows, pathext)
            .into_iter()
            .map(|n| dir.join(n))
            .find(|c| is_executable(c, windows));
    }
    let names = executable_names(command, windows, pathext);
    dirs.iter().flat_map(|d| names.iter().map(move |n| d.join(n))).find(|c| is_executable(c, windows))
}

/// [`find_binary`], plus Xcode's toolchain on macOS (`xcrun -f lldb-dap`): Xcode ships
/// lldb-dap without putting it on `PATH`. Elsewhere lldb-dap may carry its LLVM version.
pub fn resolve_binary(command: &str, cwd: &Path) -> Option<PathBuf> {
    find_binary(command, cwd).or_else(|| xcrun_tool(command, cwd)).or_else(|| {
        (command == "lldb-dap" && !cfg!(windows))
            .then(|| versioned_lldb_dap(&search_dirs(cwd), Path::new("/usr/lib")))
            .flatten()
    })
}

/// Debian and Ubuntu install LLVM's lldb-dap as `lldb-dap-18` (`lldb-vscode-14` before
/// LLVM 18 renamed it; same protocol) on `PATH`, or only as `/usr/lib/llvm-18/bin/lldb-dap`.
/// The newest LLVM wins.
fn versioned_lldb_dap(dirs: &[PathBuf], lib: &Path) -> Option<PathBuf> {
    let version = |name: &str| -> Option<u32> {
        let v = name.strip_prefix("lldb-dap-").or_else(|| name.strip_prefix("lldb-vscode-"))?;
        v.parse().ok()
    };
    let mut found: Vec<(u32, PathBuf)> = Vec::new();
    for dir in dirs {
        for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
            let path = entry.path();
            if let Some(v) = path.file_name().and_then(|n| n.to_str()).and_then(version)
                && is_executable(&path, false)
            {
                found.push((v, path));
            }
        }
    }
    for entry in std::fs::read_dir(lib).into_iter().flatten().flatten() {
        let Some(v) = entry.file_name().to_str().and_then(|n| n.strip_prefix("llvm-")?.parse::<u32>().ok()) else {
            continue;
        };
        for name in ["lldb-dap", "lldb-vscode"] {
            let path = entry.path().join("bin").join(name);
            if is_executable(&path, false) {
                found.push((v, path));
            }
        }
    }
    found.into_iter().max_by_key(|(v, _)| *v).map(|(_, p)| p)
}

/// `cwd`, inside a project, picks the project's Xcode (`DEVELOPER_DIR`).
#[cfg(target_os = "macos")]
fn xcrun_tool(command: &str, cwd: &Path) -> Option<PathBuf> {
    if command != "lldb-dap" {
        return None;
    }
    let mut cmd = std::process::Command::new("/usr/bin/xcrun");
    cmd.current_dir(cwd);
    let out = ide_core::process::prepare(&mut cmd).args(["-f", command]).stderr(Stdio::null()).output().ok()?;
    let path = PathBuf::from(String::from_utf8_lossy(&out.stdout).trim());
    (out.status.success() && is_executable(&path, false)).then_some(path)
}

#[cfg(not(target_os = "macos"))]
fn xcrun_tool(_command: &str, _cwd: &Path) -> Option<PathBuf> {
    None
}

/// Name of the managed debugpy install (ide-tools `PipTarget`, unpacked into `<tools>/debugpy/lib`).
pub const DEBUGPY_TOOL: &str = "debugpy";

/// Message prefix of the "debugpy missing" error; the UI offers the one-click install on it.
pub const DEBUGPY_MISSING: &str = "debugpy is not installed";

/// How long a successful `import debugpy.adapter` probe is trusted, so a debugpy removed from
/// the interpreter (or a changed one at the same path) is re-probed without restarting the IDE.
const DEBUGPY_PROBE_TTL: Duration = Duration::from_secs(60);
/// Most interpreters remembered before the cache is cleared; projects with many venvs can
/// otherwise grow it without bound over a long IDE session.
const DEBUGPY_PROBE_LIMIT: usize = 32;

/// Recent successful `import debugpy.adapter` probes by interpreter path. A failure is never
/// kept: installing debugpy must work on the very next session, not after a timeout.
#[derive(Default)]
struct DebugpyProbeCache {
    /// Interpreter path -> when its import probe succeeded.
    fresh: HashMap<PathBuf, Instant>,
}

impl DebugpyProbeCache {
    /// Whether `python` succeeded within [`DEBUGPY_PROBE_TTL`] of `now`, so the probe can be
    /// skipped.
    fn is_fresh(&self, python: &Path, now: Instant) -> bool {
        self.fresh.get(python).is_some_and(|at| now.saturating_duration_since(*at) < DEBUGPY_PROBE_TTL)
    }

    /// Records the outcome of probing `python` at `now`. Failures are dropped (including any
    /// stale success), so the next session probes again and a just-installed debugpy is found.
    fn record(&mut self, python: PathBuf, now: Instant, ok: bool) {
        if !ok {
            self.fresh.remove(&python);
            return;
        }
        if self.fresh.len() >= DEBUGPY_PROBE_LIMIT && !self.fresh.contains_key(&python) {
            self.fresh.retain(|_, at| now.saturating_duration_since(*at) < DEBUGPY_PROBE_TTL);
            if self.fresh.len() >= DEBUGPY_PROBE_LIMIT {
                self.fresh.clear();
            }
        }
        self.fresh.insert(python, now);
    }

    /// [`is_fresh`](Self::is_fresh) and [`record`](Self::record) around a synchronous probe,
    /// for tests that count calls without spawning an interpreter.
    #[cfg(test)]
    fn probe_cached(&mut self, python: &Path, now: Instant, probe: impl FnOnce() -> bool) -> bool {
        if self.is_fresh(python, now) {
            return true;
        }
        let ok = probe();
        self.record(python.to_path_buf(), now, ok);
        ok
    }
}

static DEBUGPY_PROBES: LazyLock<parking_lot::Mutex<DebugpyProbeCache>> = LazyLock::new(Default::default);

/// The cache key of an interpreter: its directory canonicalized when it resolves, with the
/// file name kept as is. The interpreter itself is not canonicalized: a venv's `bin/python` is
/// usually a symlink to the base interpreter, yet imports from the venv's site-packages.
fn debugpy_probe_key(python: &Path) -> PathBuf {
    let Some(name) = python.file_name() else { return python.to_path_buf() };
    python
        .parent()
        .and_then(|dir| std::fs::canonicalize(dir).ok())
        .map_or_else(|| python.to_path_buf(), |dir| dir.join(name))
}

/// Whether `python` can `import debugpy.adapter` in `cwd` (the probe times out as a failure).
async fn debugpy_importable(python: &Path, cwd: &Path) -> IdeResult<bool> {
    let mut probe = std::process::Command::new(python);
    probe.current_dir(cwd);
    let mut probe = Command::from(ide_core::process::prepare_tool_async(probe, None).await?);
    let probe = probe
        .args(["-c", "import debugpy.adapter"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .status();
    Ok(tokio::time::timeout(Duration::from_secs(15), probe).await.is_ok_and(|s| s.is_ok_and(|s| s.success())))
}

/// Makes `spec` (`<python> -m debugpy.adapter`) runnable like PyCharm's bundled debugger:
/// the interpreter's own debugpy when it has one (venvs), else OpenIDEA's private copy on
/// `PYTHONPATH`. Neither: an `unavailable` error naming the interpreter.
pub async fn prepare_debugpy(spec: &mut AdapterSpec) -> IdeResult<()> {
    let (command, cwd) = (spec.command.clone(), spec.cwd.clone());
    let Some(python) = tokio::task::spawn_blocking(move || debugpy_python(&command, &cwd)).await.ok().flatten() else {
        return Ok(()); // Reported as a missing adapter when it is started.
    };
    spec.command = python.to_string_lossy().into_owned();
    let key = debugpy_probe_key(&python);
    let cached = DEBUGPY_PROBES.lock().is_fresh(&key, Instant::now());
    let importable = if cached {
        true
    } else {
        let ok = debugpy_importable(&python, &spec.cwd).await?;
        DEBUGPY_PROBES.lock().record(key, Instant::now(), ok);
        ok
    };
    if importable {
        return Ok(());
    }
    let lib = tools_root().map(|r| r.join(DEBUGPY_TOOL).join("lib"));
    if let Some(lib) = lib.filter(|l| l.join("debugpy").join("__init__.py").is_file()) {
        let mut paths = vec![lib];
        paths.extend(
            std::env::var_os("PYTHONPATH").map(|p| std::env::split_paths(&p).collect::<Vec<_>>()).unwrap_or_default(),
        );
        let joined = std::env::join_paths(paths).map_err(|e| IdeError::internal(e.to_string()))?;
        spec.env.push(("PYTHONPATH".into(), joined.to_string_lossy().into_owned()));
        return Ok(());
    }
    Err(IdeError::unavailable(format!(
        "{DEBUGPY_MISSING} for {}. Install OpenIDEA's copy (works with every interpreter) or run `{} -m pip install debugpy`",
        python.display(),
        python.display()
    )))
}

/// The interpreter `<python> -m debugpy.adapter` runs with. On Windows a bare `python3` (the
/// built-in `python.toml`'s) or `python` may name an App Execution Alias in `WindowsApps`,
/// which only opens the Store unless the Store's Python is installed: every match on `PATH`
/// of the command, then `python`, then the `py` launcher, the first that is no alias or runs.
fn debugpy_python(command: &str, cwd: &Path) -> Option<PathBuf> {
    let found = resolve_binary(command, cwd);
    if !cfg!(windows) || !matches!(command, "python3" | "python") {
        return found;
    }
    let pathext = std::env::var("PATHEXT").ok();
    let dirs = search_dirs(cwd);
    let mut candidates: Vec<PathBuf> = Vec::new();
    for name in [command, "python", "py"] {
        for dir in &dirs {
            if let Some(p) = find_binary_in(name, cwd, std::slice::from_ref(dir), true, pathext.as_deref())
                && !candidates.contains(&p)
            {
                candidates.push(p);
            }
        }
    }
    let runs = |p: &Path| {
        let mut c = std::process::Command::new(p);
        ide_core::process::prepare(&mut c);
        c.arg("--version").stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        c.status().is_ok_and(|s| s.success())
    };
    pick_python(candidates, runs).or(found)
}

/// The first candidate that is no App Execution Alias, or is one that `runs`.
fn pick_python(candidates: Vec<PathBuf>, runs: impl Fn(&Path) -> bool) -> Option<PathBuf> {
    candidates.into_iter().find(|p| !is_app_execution_alias(p) || runs(p))
}

/// A Windows App Execution Alias (`%LOCALAPPDATA%\Microsoft\WindowsApps\python3.exe`).
fn is_app_execution_alias(path: &Path) -> bool {
    path.parent().and_then(Path::file_name).is_some_and(|d| d.eq_ignore_ascii_case("WindowsApps"))
}

/// GDB's DAP interpreter (`-i dap`) shipped in GDB 14; older ones exit with
/// "Interpreter `dap' unrecognized".
pub(crate) const GDB_MIN_MAJOR: u32 = 14;

/// `(major, minor)` of the first version number in the output of `gdb --version`
/// (`GNU gdb (GDB) 14.2`, `GNU gdb (Ubuntu 12.1-0ubuntu1~22.04.2) 12.1`, `GNU gdb
/// (GDB) 15.0.50.20240403-0ubuntu1`). `None` when no standalone version number is there.
pub fn parse_gdb_version(output: &str) -> Option<(u32, u32)> {
    let line = output.lines().next()?;
    // Distribution names can contain versions, e.g. `(GDB; SUSE Linux Enterprise 15) 14.2`.
    let line = line.rsplit_once(')').map_or(line, |(_, version)| version);
    let b = line.as_bytes();
    let mut i = 0;
    while i < b.len() {
        if !b[i].is_ascii_digit() {
            i += 1;
            continue;
        }
        let start = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        let major: u32 = line[start..i].parse().ok()?;
        let mut minor = 0;
        if i + 1 < b.len() && b[i] == b'.' && b[i + 1].is_ascii_digit() {
            i += 1;
            let ms = i;
            while i < b.len() && b[i].is_ascii_digit() {
                i += 1;
            }
            minor = line[ms..i].parse().unwrap_or(0);
        }
        // A version stands alone: `mingw32-gdb13.exe`'s embedded digits are part of a word.
        if start > 0 && (b[start - 1].is_ascii_alphabetic() || b[start - 1] == b'_') {
            continue;
        }
        return Some((major, minor));
    }
    None
}

/// Probe the already resolved and verified executable with its launch environment.
async fn gdb_version(binary: &Path, spec: &AdapterSpec) -> IdeResult<Option<(u32, u32)>> {
    Ok(probe_gdb_version(binary, &spec.cwd, &spec.env).await)
}

/// `(major, minor)` of `binary --version`, run in `cwd` with `env`; `None` when it doesn't say.
pub(crate) async fn probe_gdb_version(binary: &Path, cwd: &Path, env: &[(String, String)]) -> Option<(u32, u32)> {
    let mut probe = Command::new(binary);
    if let Some(path) = adapter_path(env, cwd) {
        probe.env("PATH", path);
    }
    probe.current_dir(cwd).envs(env.iter().cloned());
    ide_core::process::prepare(probe.as_std_mut());
    let probe = probe
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .output();
    let Ok(Ok(out)) = tokio::time::timeout(Duration::from_secs(15), probe).await else {
        return None;
    };
    parse_gdb_version(&String::from_utf8_lossy(&out.stdout))
}

/// Refuse old GDB versions and report whether launch must follow configurationDone.
/// GDB 15 starts the inferior in launch; 14 and 16+ start it at configurationDone.
async fn prepare_gdb(spec: &AdapterSpec, binary: &Path) -> IdeResult<bool> {
    let Some((major, minor)) = gdb_version(binary, spec).await? else {
        return Ok(false);
    };
    if major >= GDB_MIN_MAJOR {
        return Ok(major == 15);
    }
    let mut msg = format!(
        "debugging with GDB needs GDB {GDB_MIN_MAJOR} or newer (found {major}.{minor} at {}): \
         this one has no DAP interpreter (`gdb -i dap`)",
        binary.display(),
    );
    if let Some(hint) = &spec.install_hint {
        msg.push_str(". ");
        msg.push_str(hint);
    }
    Err(IdeError::unavailable(msg))
}

/// An adapter that is a plugin of another program (java-debug, a jdtls bundle) rather
/// than a program: it has no process of its own and is reached through `debugServer`.
pub fn is_plugin_bundle(command: &str) -> bool {
    Path::new(command).extension().is_some_and(|e| e.eq_ignore_ascii_case("jar"))
}

/// A launch of a plugin adapter without the `debugServer` of its host program.
pub fn not_standalone(spec: &AdapterSpec) -> IdeError {
    IdeError::unavailable(format!(
        "debug adapter `{}` runs inside the Java language server and can't be started on its own. \
         Debug an Application, Spring Boot, JUnit, Maven or Gradle configuration, or start the JVM \
         with a JDWP agent and attach with a Remote JVM Debug configuration",
        spec.adapter
    ))
}

pub fn missing(spec: &AdapterSpec) -> IdeError {
    let no_prebuilt = ide_core::tool_path::netcoredbg_no_prebuilt(
        cfg!(all(target_os = "macos", target_arch = "x86_64")),
        cfg!(all(windows, target_arch = "aarch64")),
    )
    .filter(|_| spec.adapter == "netcoredbg");
    missing_with(spec, no_prebuilt.as_deref().or(spec.install_hint.as_deref()))
}

fn missing_with(spec: &AdapterSpec, hint: Option<&str>) -> IdeError {
    let mut msg = format!(
        "debug adapter `{}` not found (`{}` is neither installed by OpenIDEA nor on PATH)",
        spec.adapter, spec.command
    );
    if let Some(hint) = hint {
        msg.push_str(". ");
        msg.push_str(hint);
    }
    IdeError::unavailable(msg)
}

pub type BoxReader = Box<dyn AsyncRead + Unpin + Send>;
pub type BoxWriter = Box<dyn AsyncWrite + Unpin + Send>;

/// A connected adapter: byte streams plus the process (if we spawned one).
pub struct AdapterIo {
    /// GDB 15 starts running inside `launch`; configure breakpoints before sending it.
    pub launch_after_configuration: bool,
    pub reader: BoxReader,
    pub writer: BoxWriter,
    pub child: Option<Child>,
    /// TCP port of a server-mode adapter; child sessions (`startDebugging`) connect to it again.
    pub port: Option<u16>,
    /// Recent stderr lines of the adapter process, for error messages.
    pub stderr: Arc<parking_lot::Mutex<Vec<String>>>,
    /// (category, line) printed by the debuggee when it shares the adapter's stdio.
    pub program_output: Option<ProgramOutput>,
    /// The administrator helper running this adapter (elevated sessions only).
    pub elevated: Option<Arc<ide_core::elevated::ElevatedProcess>>,
}

pub type ProgramOutput = tokio::sync::mpsc::UnboundedReceiver<(&'static str, String)>;
type ProgramSink = tokio::sync::mpsc::UnboundedSender<(&'static str, String)>;

/// These debuggees inherit adapter stdio; no DAP event carries their output.
const SHARES_STDIO: &[&str] = &["delve", "rdbg"];
const DELVE_BANNER: &str = "DAP server listening at:";

pub type LaunchFuture = Pin<Box<dyn Future<Output = IdeResult<AdapterIo>> + Send>>;

/// Starts adapters. Tests substitute in-memory adapters.
pub trait AdapterLauncher: Send + Sync + 'static {
    /// Starts `spec`, or, when `reuse_port` is set, opens another connection to
    /// an already running server-mode adapter.
    fn launch(&self, spec: AdapterSpec, reuse_port: Option<u16>) -> LaunchFuture;
}

pub struct ProcessLauncher;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
/// How long an adapter inside another program (a headless Godot editor) may take to listen.
const EMBEDDED_START_TIMEOUT: Duration = Duration::from_secs(120);
/// Probe of a `connect` address before starting the command.
const PROBE_TIMEOUT: Duration = Duration::from_millis(500);
/// Attempts at a fresh port for a TCP adapter: the one `free_port` hands out can be
/// claimed by another process before the adapter binds it, so a new one usually wins.
const PORT_ATTEMPTS: u32 = 3;

impl AdapterLauncher for ProcessLauncher {
    fn launch(&self, mut spec: AdapterSpec, reuse_port: Option<u16>) -> LaunchFuture {
        Box::pin(async move {
            let stderr = Arc::new(parking_lot::Mutex::new(Vec::new()));
            let windows_server = ide_core::elevated::is_windows_server();
            let server_elevated = ide_core::elevated::should_de_elevate_children();
            if spec.elevated && windows_server && !server_elevated {
                return Err(IdeError::new(
                    ide_core::error::ErrorKind::PermissionDenied,
                    "elevated launches on Windows Remote Dev require an administrator SSH login",
                ));
            }
            let inherited_high = spec.elevated && windows_server && server_elevated;
            let helper_elevated = spec.elevated && !inherited_high;
            if let Some(port) = reuse_port {
                // A remote adapter (`dlv --headless` on another machine) may answer slowly.
                let (host, timeout) = match spec.server_host.as_deref() {
                    Some(host) => (host, CONNECT_TIMEOUT),
                    None => (LOOPBACK, Duration::from_secs(5)),
                };
                let mut stream = connect_with_retries(host, port, None, None, timeout).await?;
                if let Some(preamble) = &spec.server_preamble {
                    use tokio::io::AsyncWriteExt;
                    stream.write_all(preamble.as_bytes()).await.map_err(|e| {
                        IdeError::unavailable(format!("could not connect to debug adapter at {host}:{port}: {e}"))
                    })?;
                }
                let (r, w) = stream.into_split();
                return Ok(AdapterIo {
                    launch_after_configuration: false,
                    reader: Box::new(r),
                    writer: Box::new(w),
                    child: None,
                    port: Some(port),
                    stderr,
                    program_output: None,
                    elevated: None,
                });
            }
            if helper_elevated && spec.connect.is_some() {
                return Err(IdeError::invalid(
                    "running with elevated privileges is not available for a debug adapter embedded in another program",
                ));
            }
            let embedded = match spec.connect.as_deref().filter(|_| spec.transport == Transport::Tcp) {
                Some(addr) => Some(
                    parse_address(addr)
                        .ok_or_else(|| IdeError::invalid(format!("invalid debug adapter address `{addr}`")))?,
                ),
                None => None,
            };
            // An adapter inside a program the user runs (the Godot editor): use it, never stop it.
            if let Some((host, port)) = &embedded
                && let Ok(Ok(stream)) =
                    tokio::time::timeout(PROBE_TIMEOUT, tokio::net::TcpStream::connect((host.as_str(), *port))).await
            {
                if helper_elevated {
                    return Err(IdeError::invalid(
                        "running with elevated privileges is not available for a debug adapter embedded in another program",
                    ));
                }
                let _ = stream.set_nodelay(true);
                let (r, w) = stream.into_split();
                return Ok(AdapterIo {
                    launch_after_configuration: false,
                    reader: Box::new(r),
                    writer: Box::new(w),
                    child: None,
                    port: Some(*port),
                    stderr,
                    program_output: None,
                    elevated: None,
                });
            }
            if spec.adapter == DEBUGPY_TOOL {
                prepare_debugpy(&mut spec).await?;
            }
            if is_plugin_bundle(&spec.command) {
                if helper_elevated {
                    return Err(IdeError::invalid(
                        "running with elevated privileges is not supported for plugin debug adapters",
                    ));
                }
                return Err(not_standalone(&spec));
            }
            let binary = match spec.pinned.clone() {
                Some(pin) => tokio::task::spawn_blocking(move || pin.verify().map(Path::to_path_buf))
                    .await
                    .map_err(|e| IdeError::internal(e.to_string()))?
                    .map_err(|e| IdeError::new(ide_core::error::ErrorKind::PermissionDenied, e))?,
                None => {
                    let (command, cwd) = (spec.command.clone(), spec.cwd.clone());
                    tokio::task::spawn_blocking(move || resolve_binary(&command, &cwd))
                        .await
                        .ok()
                        .flatten()
                        .ok_or_else(|| missing(&spec))?
                }
            };
            #[cfg(windows)]
            let binary = if spec.pinned.is_none() {
                let mut cmd = std::process::Command::new(&binary);
                if let Some(path) = adapter_path(&spec.env, &spec.cwd) {
                    cmd.env("PATH", path);
                }
                cmd.current_dir(&spec.cwd).envs(spec.env.iter().cloned());
                let resolved = tokio::task::spawn_blocking(move || ide_core::process::resolve_mise_shim(&cmd, None))
                    .await
                    .map_err(|e| IdeError::internal(e.to_string()))?;
                if let Some((program, expanded)) = resolved {
                    spec.env.extend(expanded);
                    program.prepend_to(&mut spec.args)
                } else {
                    binary
                }
            } else {
                binary
            };
            #[cfg(target_os = "macos")]
            if spec.shared
                && !helper_elevated
                && spec.transport == Transport::Stdio
                && spec.connect.is_none()
                && spec.args.is_empty()
            {
                match crate::lldb_server::connect(&spec, &binary).await {
                    Ok(Some(io)) => return Ok(io),
                    Ok(None) => {}
                    Err(e) => tracing::warn!(
                        target: "ide_dap::adapter",
                        "no shared lldb-dap server ({}); starting one for this session",
                        e.message
                    ),
                }
            }
            let launch_after_configuration =
                if spec.adapter == "gdb" { prepare_gdb(&spec, &binary).await? } else { false };
            let base_args = substitute_root(&spec.args, &spec.cwd);
            match spec.transport {
                Transport::Stdio => {
                    let mut io = spawn_adapter(&spec, &binary, &base_args, None, CONNECT_TIMEOUT).await?;
                    io.launch_after_configuration = launch_after_configuration;
                    Ok(io)
                }
                Transport::Tcp => {
                    // An embedded adapter started without `${port}` listens on its usual
                    // address; every other TCP adapter gets a port chosen here so it can be
                    // retried if another process takes it before the adapter binds.
                    let fixed = match &embedded {
                        Some((_, port)) if !spec.args.iter().any(|a| a.contains(PORT_PLACEHOLDER)) => Some(*port),
                        _ => None,
                    };
                    let start_timeout = if embedded.is_some() { EMBEDDED_START_TIMEOUT } else { CONNECT_TIMEOUT };
                    for attempt in 1..=PORT_ATTEMPTS {
                        let port = match fixed {
                            Some(port) => port,
                            None => free_port()?,
                        };
                        let args = substitute_port(&base_args, port);
                        match spawn_adapter(&spec, &binary, &args, Some(port), start_timeout).await {
                            Ok(mut io) => {
                                io.launch_after_configuration = launch_after_configuration;
                                return Ok(io);
                            }
                            Err(e) => {
                                if fixed.is_none() && attempt < PORT_ATTEMPTS && is_port_race(&e) {
                                    tracing::warn!(
                                        target: "ide_dap::adapter",
                                        "debug adapter failed to start on port {port}: {}; retrying",
                                        e.message
                                    );
                                    continue;
                                }
                                return Err(e);
                            }
                        }
                    }
                    unreachable!("the retry loop returns on its last attempt")
                }
            }
        })
    }
}

impl AdapterSpec {
    /// Names of the variables the program gets on top of the inherited ones.
    pub(crate) fn program_env(&self) -> impl Iterator<Item = &str> {
        self.env.iter().map(|(name, _)| name).chain(&self.launch_env).map(String::as_str)
    }
}

/// Gives `cmd` the working directory (it picks the project's environment) and the variables of
/// an adapter, whose own environment most adapters hand to the program they start.
pub(crate) fn prepare_adapter(cmd: &mut std::process::Command, spec: &AdapterSpec) {
    cmd.current_dir(&spec.cwd).envs(spec.env.iter().map(|(k, v)| (k, v)));
    // Like elevated adapters, keep the runtime reachable through cmd.exe shims such as js-debug's.
    #[cfg(windows)]
    ide_core::process::prepare_windows_run_path(cmd, false);
    ide_core::process::prepare_with(cmd, spec.program_env());
}

/// Starts `binary` with `args`, then connects to it when `port` is set (a TCP adapter)
/// or hands back its stdio when it is not. The child is stopped if it never accepts.
async fn spawn_adapter(
    spec: &AdapterSpec,
    binary: &Path,
    args: &[String],
    port: Option<u16>,
    start_timeout: Duration,
) -> IdeResult<AdapterIo> {
    let stderr = Arc::new(parking_lot::Mutex::new(Vec::new()));
    let windows_server = ide_core::elevated::is_windows_server();
    let server_elevated = ide_core::elevated::should_de_elevate_children();
    if spec.elevated && windows_server && !server_elevated {
        return Err(IdeError::new(
            ide_core::error::ErrorKind::PermissionDenied,
            "elevated launches on Windows Remote Dev require an administrator SSH login",
        ));
    }
    let inherited_high = spec.elevated && windows_server && server_elevated;
    let helper_elevated = spec.elevated && !inherited_high;
    let de_elevated = !spec.elevated && server_elevated;
    if helper_elevated || de_elevated {
        return spawn_elevated_adapter(spec, binary, args, port, start_timeout, stderr, de_elevated).await;
    }
    let mut cmd = Command::new(binary);
    if let Some(path) = adapter_path(&spec.env, &spec.cwd) {
        cmd.env("PATH", path);
    }
    prepare_adapter(cmd.as_std_mut(), spec);
    // Every adapter leads its own process group: the program an adapter launches itself
    // (java-debug's JVM) joins the group, so a forced stop reaches the whole tree with
    // one `kill(-pgid)`. On Windows the same coverage comes from the session's job object.
    ide_core::process::own_group(cmd.as_std_mut());
    cmd.args(args)
        .stdin(if port.is_some() { Stdio::null() } else { Stdio::piped() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child =
        cmd.spawn().map_err(|e| IdeError::unavailable(format!("failed to start {}: {e}", binary.display())))?;
    let (program_sink, program_output) = if SHARES_STDIO.contains(&spec.adapter.as_str()) {
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        (Some(tx), Some(rx))
    } else {
        (None, None)
    };
    if let Some(err) = child.stderr.take() {
        pump_lines(err, spec.adapter.clone(), stderr.clone(), program_sink.clone().map(|tx| (tx, "stderr")));
    }
    match port {
        None => {
            let stdin = child.stdin.take().ok_or_else(|| IdeError::internal("adapter stdin unavailable"))?;
            let stdout = child.stdout.take().ok_or_else(|| IdeError::internal("adapter stdout unavailable"))?;
            Ok(AdapterIo {
                launch_after_configuration: false,
                reader: Box::new(stdout),
                writer: Box::new(stdin),
                child: Some(child),
                port: None,
                stderr,
                program_output,
                elevated: None,
            })
        }
        Some(port) => {
            if let Some(out) = child.stdout.take() {
                pump_lines(out, spec.adapter.clone(), stderr.clone(), program_sink.map(|tx| (tx, "stdout")));
            }
            let stream = match connect_with_retries(LOOPBACK, port, Some(&mut child), None, start_timeout).await {
                Ok(s) => s,
                Err(e) => {
                    if spec.adapter == "rdbg"
                        && let Some(pid) = child.id()
                    {
                        ide_core::process::kill_tree_of(pid);
                    }
                    let _ = child.start_kill();
                    let tail = stderr.lock().join("\n");
                    return Err(if tail.is_empty() {
                        e
                    } else {
                        IdeError::unavailable(format!("{}\n{tail}", e.message))
                    });
                }
            };
            let (r, w) = stream.into_split();
            Ok(AdapterIo {
                launch_after_configuration: false,
                reader: Box::new(r),
                writer: Box::new(w),
                child: Some(child),
                port: Some(port),
                stderr,
                program_output,
                elevated: None,
            })
        }
    }
}

fn same_env_key(a: &str, b: &str) -> bool {
    if cfg!(windows) { a.eq_ignore_ascii_case(b) } else { a == b }
}

fn set_env_var(vars: &mut BTreeMap<String, String>, key: String, value: String) {
    if cfg!(windows) {
        vars.retain(|k, _| !k.eq_ignore_ascii_case(&key));
    }
    vars.insert(key, value);
}

/// The complete environment of an elevated adapter: inherited variables plus the
/// adapter's own, because the helper clears its inherited environment.
fn elevated_adapter_env(spec: &AdapterSpec) -> Vec<(String, String)> {
    let mut vars = BTreeMap::new();
    let shell: Vec<_> = ide_core::process::shell_env_in(&spec.cwd).collect();
    for (key, value) in ide_core::process::launch_vars_in(&spec.cwd, spec.program_env()) {
        if ide_core::process::is_spawnable_env_pair(&key, &value)
            && let (Ok(key), Ok(value)) = (key.into_string(), value.into_string())
        {
            set_env_var(&mut vars, key, value);
        }
    }
    for (key, value) in shell {
        if ide_core::process::is_spawnable_env_pair(&key, &value)
            && let (Ok(key), Ok(value)) = (key.into_string(), value.into_string())
            && !vars.keys().any(|k| same_env_key(k, &key))
        {
            vars.insert(key, value);
        }
    }
    if let Some(path) = adapter_path(&spec.env, &spec.cwd) {
        let path = path.to_string_lossy().into_owned();
        set_env_var(&mut vars, "PATH".into(), path);
    }
    for (key, value) in &spec.env {
        set_env_var(&mut vars, key.clone(), value.clone());
    }
    #[cfg(windows)]
    if let Some(key) = vars.keys().find(|k| same_env_key(k, "PATH")).cloned()
        && let Some(path) = vars.get(&key).and_then(|p| ide_core::process::windows_run_path(std::ffi::OsStr::new(p)))
        && let Some(path) = path.to_str()
    {
        set_env_var(&mut vars, key, path.to_owned());
    }
    vars.into_iter().collect()
}

/// Reads a blocking relay stream on a worker thread and hands chunks to Tokio.
struct RelayReader {
    rx: tokio::sync::mpsc::Receiver<Vec<u8>>,
    pending: Vec<u8>,
    pos: usize,
}

impl AsyncRead for RelayReader {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<std::io::Result<()>> {
        if buf.remaining() == 0 {
            return Poll::Ready(Ok(()));
        }
        while self.pos >= self.pending.len() {
            match self.rx.poll_recv(cx) {
                Poll::Ready(Some(chunk)) => {
                    self.pending = chunk;
                    self.pos = 0;
                }
                Poll::Ready(None) => return Poll::Ready(Ok(())),
                Poll::Pending => return Poll::Pending,
            }
        }
        let n = buf.remaining().min(self.pending.len() - self.pos);
        buf.put_slice(&self.pending[self.pos..self.pos + n]);
        self.pos += n;
        Poll::Ready(Ok(()))
    }
}

fn relay_reader(mut reader: Box<dyn Read + Send>) -> BoxReader {
    let (tx, rx) = tokio::sync::mpsc::channel::<Vec<u8>>(32);
    let _ = std::thread::Builder::new().name("openidea-adapter-relay-read".into()).spawn(move || {
        let mut buf = [0u8; 8192];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if tx.blocking_send(buf[..n].to_vec()).is_err() {
                        break;
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
    });
    Box::new(RelayReader { rx, pending: Vec::new(), pos: 0 })
}

/// Writes a relay stream through a worker thread that owns the blocking writer.
struct RelayWriter {
    tx: Option<tokio::sync::mpsc::UnboundedSender<Vec<u8>>>,
}

impl AsyncWrite for RelayWriter {
    fn poll_write(self: Pin<&mut Self>, _cx: &mut Context<'_>, buf: &[u8]) -> Poll<std::io::Result<usize>> {
        if buf.is_empty() {
            return Poll::Ready(Ok(0));
        }
        match self.tx.as_ref() {
            Some(tx) if tx.send(buf.to_vec()).is_ok() => Poll::Ready(Ok(buf.len())),
            _ => Poll::Ready(Err(std::io::Error::new(std::io::ErrorKind::BrokenPipe, "adapter helper closed"))),
        }
    }

    fn poll_flush(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Poll::Ready(Ok(()))
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        self.tx.take();
        Poll::Ready(Ok(()))
    }
}

fn relay_writer<W, F>(mut writer: W, finish: F) -> BoxWriter
where
    W: Write + Send + 'static,
    F: FnOnce(&mut W) + Send + 'static,
{
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Vec<u8>>();
    let _ = std::thread::Builder::new().name("openidea-adapter-relay-write".into()).spawn(move || {
        while let Some(chunk) = rx.blocking_recv() {
            if writer.write_all(&chunk).is_err() {
                break;
            }
        }
        finish(&mut writer);
    });
    Box::new(RelayWriter { tx: Some(tx) })
}

async fn elevated_adapter_process(
    spec: &AdapterSpec,
    binary: &Path,
    args: &[String],
    tcp_target: Option<u16>,
    de_elevated: bool,
) -> IdeResult<Arc<ide_core::elevated::ElevatedProcess>> {
    let exe = std::env::current_exe()
        .map_err(|e| IdeError::internal(format!("cannot locate the elevation helper executable: {e}")))?;
    let elevation_password = spec.elevation_password.clone();
    let request = ide_core::elevated::LaunchRequest {
        program: binary.to_string_lossy().into_owned(),
        args: args.to_vec(),
        cwd: Some(spec.cwd.to_string_lossy().into_owned()),
        env: elevated_adapter_env(spec),
        clear_env: true,
        raw_args: false,
        stdin_file: None,
        tcp_target,
    };
    tokio::task::spawn_blocking(move || {
        if de_elevated {
            ide_core::elevated::ElevatedProcess::spawn_de_elevated(&exe, request)
        } else {
            ide_core::elevated::ElevatedProcess::spawn_with_password(&exe, request, elevation_password.as_ref())
        }
    })
    .await
    .map_err(|e| IdeError::internal(format!("elevation helper task failed: {e}")))?
    .map(Arc::new)
}

async fn spawn_elevated_adapter(
    spec: &AdapterSpec,
    binary: &Path,
    args: &[String],
    port: Option<u16>,
    start_timeout: Duration,
    stderr: Arc<parking_lot::Mutex<Vec<String>>>,
    de_elevated: bool,
) -> IdeResult<AdapterIo> {
    #[cfg(unix)]
    let tcp_target = port;
    #[cfg(not(unix))]
    let tcp_target: Option<u16> = None;
    let helper = elevated_adapter_process(spec, binary, args, tcp_target, de_elevated).await?;
    let (program_sink, program_output) = if SHARES_STDIO.contains(&spec.adapter.as_str()) {
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        (Some(tx), Some(rx))
    } else {
        (None, None)
    };
    if let Some(err) = helper.stderr() {
        pump_lines(
            relay_reader(err),
            spec.adapter.clone(),
            stderr.clone(),
            program_sink.clone().map(|tx| (tx, "stderr")),
        );
    }
    match port {
        None => {
            let stdin = helper.stdin();
            let stdout = helper.stdout().ok_or_else(|| IdeError::internal("adapter stdout unavailable"))?;
            Ok(AdapterIo {
                launch_after_configuration: false,
                reader: relay_reader(stdout),
                writer: relay_writer(stdin, |writer| writer.close()),
                child: None,
                port: None,
                stderr,
                program_output,
                elevated: Some(helper),
            })
        }
        Some(port) => {
            helper.stdin().close();
            if let Some(out) = helper.stdout() {
                pump_lines(
                    relay_reader(out),
                    spec.adapter.clone(),
                    stderr.clone(),
                    program_sink.map(|tx| (tx, "stdout")),
                );
            }
            #[cfg(unix)]
            if tcp_target.is_some() {
                // Delve's DAP server only accepts loopback clients with the same UNIX uid.
                // The elevated helper owns the connection as the child's user and relays it.
                let reader = helper.tcp_reader().ok_or_else(|| IdeError::internal("adapter tcp stream unavailable"))?;
                let writer = helper.tcp_writer();
                return Ok(AdapterIo {
                    launch_after_configuration: false,
                    reader: relay_reader(reader),
                    writer: relay_writer(writer, |_| {}),
                    child: None,
                    port: Some(port),
                    stderr,
                    program_output,
                    elevated: Some(helper),
                });
            }
            let stream = match connect_with_retries(LOOPBACK, port, None, Some(&helper), start_timeout).await {
                Ok(s) => s,
                Err(e) => {
                    helper.kill();
                    let tail = stderr.lock().join("\n");
                    return Err(if tail.is_empty() {
                        e
                    } else {
                        IdeError::unavailable(format!("{}\n{tail}", e.message))
                    });
                }
            };
            let (r, w) = stream.into_split();
            Ok(AdapterIo {
                launch_after_configuration: false,
                reader: Box::new(r),
                writer: Box::new(w),
                child: None,
                port: Some(port),
                stderr,
                program_output,
                elevated: Some(helper),
            })
        }
    }
}

/// A failed adapter start that another process grabbing the free port can explain
/// (POSIX and Windows "address already in use" texts, or the adapter exiting because
/// it could not bind). Anything else is a real start failure and is not retried.
fn is_port_race(err: &IdeError) -> bool {
    let message = err.message.to_ascii_lowercase();
    message.contains("address already in use")
        || message.contains("addrinuse")
        || message.contains("only one usage of each socket address")
        || message.contains("exited before accepting connections")
}

pub(crate) fn pump_lines<R: AsyncRead + Unpin + Send + 'static>(
    stream: R,
    name: String,
    sink: Arc<parking_lot::Mutex<Vec<String>>>,
    program: Option<(ProgramSink, &'static str)>,
) {
    tokio::spawn(ide_jsonrpc::output::read_lines(stream, move |line| {
        tracing::debug!(target: "ide_dap::adapter", "[{name}] {line}");
        if let Some((tx, category)) = &program
            && !line.starts_with(DELVE_BANNER)
        {
            let _ = tx.send((category, format!("{line}\n")));
        }
        push_line(&sink, line);
    }));
}

/// Appends to the recent-output buffer of an adapter (the last 40 lines).
pub(crate) fn push_line(sink: &parking_lot::Mutex<Vec<String>>, line: String) {
    let mut buf = sink.lock();
    if buf.len() >= 40 {
        buf.remove(0);
    }
    buf.push(line);
}

const LOOPBACK: &str = "127.0.0.1";

async fn connect_with_retries(
    host: &str,
    port: u16,
    mut child: Option<&mut Child>,
    elevated: Option<&ide_core::elevated::ElevatedProcess>,
    timeout: Duration,
) -> IdeResult<tokio::net::TcpStream> {
    let deadline = Instant::now() + timeout;
    loop {
        match tokio::net::TcpStream::connect((host, port)).await {
            Ok(s) => {
                let _ = s.set_nodelay(true);
                return Ok(s);
            }
            Err(e) => {
                if let Some(child) = child.as_deref_mut()
                    && let Ok(Some(status)) = child.try_wait()
                {
                    return Err(IdeError::unavailable(format!(
                        "debug adapter exited before accepting connections ({status})"
                    )));
                }
                if let Some(code) = elevated.and_then(|p| p.try_exit_code()) {
                    return Err(IdeError::unavailable(format!(
                        "debug adapter exited before accepting connections (exit code {code})"
                    )));
                }
                if Instant::now() >= deadline {
                    return Err(IdeError::unavailable(format!(
                        "could not connect to debug adapter at {host}:{port}: {e}"
                    )));
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Windows: a Store alias on `PATH` before the real interpreter is skipped unless it runs
    /// (the Store's Python is installed), so the Python Debug Server starts the real one.
    #[test]
    fn debugpy_skips_store_aliases_that_do_not_run() {
        let alias = PathBuf::from("C:/Users/me/AppData/Local/Microsoft/WindowsApps/python3.exe");
        let real = PathBuf::from("C:/Program Files/Python313/python.exe");
        assert!(is_app_execution_alias(&alias) && !is_app_execution_alias(&real));
        let both = vec![alias.clone(), real.clone()];
        assert_eq!(pick_python(both.clone(), |_| false), Some(real.clone()));
        assert_eq!(pick_python(both, |_| true), Some(alias.clone()));
        assert_eq!(pick_python(vec![alias], |_| false), None);
    }

    /// A fresh success skips the interpreter probe until it expires.
    #[test]
    fn debugpy_probe_cache_reuses_a_fresh_success() {
        let mut cache = DebugpyProbeCache::default();
        let python = Path::new("python-with-debugpy");
        let t0 = Instant::now();
        let calls = std::cell::Cell::new(0);
        let probe = || {
            calls.set(calls.get() + 1);
            true
        };
        assert!(cache.probe_cached(python, t0, probe));
        assert!(cache.probe_cached(python, t0 + DEBUGPY_PROBE_TTL / 2, probe));
        assert_eq!(calls.get(), 1);
        // At the TTL boundary the entry is stale and the probe runs again.
        assert!(cache.probe_cached(python, t0 + DEBUGPY_PROBE_TTL, probe));
        assert_eq!(calls.get(), 2);
    }

    /// Interpreters are cached independently: another venv is probed on its own.
    #[test]
    fn debugpy_probe_cache_keys_by_interpreter() {
        let mut cache = DebugpyProbeCache::default();
        let t0 = Instant::now();
        let calls = std::cell::Cell::new(0);
        let probe = || {
            calls.set(calls.get() + 1);
            true
        };
        assert!(cache.probe_cached(Path::new("python-a"), t0, probe));
        assert!(cache.probe_cached(Path::new("python-b"), t0, probe));
        assert!(cache.probe_cached(Path::new("python-a"), t0, probe));
        assert_eq!(calls.get(), 2);
    }

    /// A failed probe is not remembered, so a debugpy installed afterwards is found at once.
    #[test]
    fn debugpy_probe_cache_does_not_keep_failures() {
        let mut cache = DebugpyProbeCache::default();
        let python = Path::new("python-without-debugpy");
        let t0 = Instant::now();
        let calls = std::cell::Cell::new(0);
        let probe = || {
            calls.set(calls.get() + 1);
            false
        };
        assert!(!cache.probe_cached(python, t0, probe));
        assert!(!cache.probe_cached(python, t0, probe));
        assert_eq!(calls.get(), 2);
        assert!(cache.fresh.is_empty());
    }

    /// A stale success also stops being trusted when its re-probe fails.
    #[test]
    fn debugpy_probe_cache_drops_a_stale_success_on_failure() {
        let mut cache = DebugpyProbeCache::default();
        let python = Path::new("python-changed");
        let t0 = Instant::now();
        let calls = std::cell::Cell::new(0);
        let probe = || {
            calls.set(calls.get() + 1);
            true
        };
        assert!(cache.probe_cached(python, t0, probe));
        let later = t0 + DEBUGPY_PROBE_TTL;
        let failed = || {
            calls.set(calls.get() + 1);
            false
        };
        assert!(!cache.probe_cached(python, later, failed));
        assert!(!cache.probe_cached(python, later, failed));
        assert_eq!(calls.get(), 3);
        assert!(cache.fresh.is_empty());
    }

    /// Many interpreters over a long session cannot grow the cache without bound.
    #[test]
    fn debugpy_probe_cache_is_bounded() {
        let mut cache = DebugpyProbeCache::default();
        let now = Instant::now();
        for i in 0..DEBUGPY_PROBE_LIMIT * 2 {
            cache.record(PathBuf::from(format!("python-{i}")), now, true);
            assert!(cache.fresh.len() <= DEBUGPY_PROBE_LIMIT);
        }
        let last = PathBuf::from(format!("python-{}", DEBUGPY_PROBE_LIMIT * 2 - 1));
        assert!(cache.is_fresh(&last, now));
    }

    /// The key resolves the interpreter's directory but keeps its file name: a venv's
    /// `bin/python` often symlinks the base interpreter while importing from the venv.
    #[test]
    fn debugpy_probe_key_keeps_a_symlinked_interpreter_distinct() {
        let dir = tempfile::tempdir().unwrap();
        let (base, venv) = (dir.path().join("base"), dir.path().join("venv"));
        std::fs::create_dir_all(&base).unwrap();
        std::fs::create_dir_all(&venv).unwrap();
        let python = base.join("python");
        std::fs::write(&python, "").unwrap();
        let linked = venv.join("python");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&python, &linked).unwrap();
        #[cfg(windows)]
        std::fs::copy(&python, &linked).unwrap();
        let key = debugpy_probe_key(&linked);
        assert_eq!(key, std::fs::canonicalize(&venv).unwrap().join("python"));
        assert_ne!(key, debugpy_probe_key(&python));
        let missing = Path::new("no-such-dir/python");
        assert_eq!(debugpy_probe_key(missing), missing.to_path_buf());
    }

    /// A user's `languages/python.toml` `[debugger]` is the one debugpy runs with: no other
    /// language (a template one) declares debugpy before Python.
    #[test]
    fn debugpy_comes_from_the_python_language() {
        let dir = tempfile::tempdir().unwrap();
        let python = include_str!("../../../languages/python.toml").replace(
            "args = [\"-m\", \"debugpy.adapter\"]",
            "args = [\"-X\", \"frozen_modules=off\", \"-m\", \"debugpy.adapter\"]",
        );
        assert!(python.contains("frozen_modules"));
        std::fs::write(dir.path().join("python.toml"), python).unwrap();
        let languages = LanguageRegistry::load(Some(dir.path())).unwrap();
        assert_eq!(find_config(&languages, "debugpy").unwrap().args[0], "-X");
    }

    #[test]
    fn adapters_run_on_the_tool_search_path() {
        let search = ide_core::tool_path::search_path();
        let cwd = Path::new("/openidea-test-no-project");
        assert_eq!(adapter_path(&[], cwd), Some(search.clone()));
        assert_eq!(adapter_path(&[("GOFLAGS".into(), "-mod=mod".into())], cwd), Some(search));
        // A launch that sets its own (a selected Go SDK's bin first) keeps it.
        assert_eq!(adapter_path(&[("PATH".into(), "/sdk/go/bin:/usr/bin".into())], cwd), None);
        // The search path reaches the usual install spots even when this process's `PATH` doesn't.
        #[cfg(unix)]
        {
            let dirs: Vec<PathBuf> = std::env::split_paths(&ide_core::tool_path::search_path()).collect();
            assert!(dirs.contains(&PathBuf::from("/usr/local/bin")), "{dirs:?}");
        }
    }

    #[cfg(windows)]
    #[test]
    fn batch_adapter_finds_runtime_when_missing_tool_dirs_overflow_path() {
        let root = tempfile::tempdir().unwrap();
        let runtime = root.path().join("Node Runtime");
        std::fs::create_dir(&runtime).unwrap();
        std::fs::write(runtime.join("test-runtime.cmd"), "@echo runtime found\r\n").unwrap();
        let adapter = root.path().join("js-debug-adapter.cmd");
        std::fs::write(&adapter, "@echo off\r\ncall test-runtime.cmd\r\n").unwrap();
        let missing = (0..100).map(|i| root.path().join(format!("{}-{i}", "uninstalled".repeat(8))));
        let path = std::env::join_paths(missing.chain([runtime])).unwrap();
        assert!(ide_core::process::exceeds_windows_cmd_limit(&path));
        let mut spec = resolve(&builtin("js-debug").unwrap(), root.path().to_owned());
        spec.env.push(("Path".into(), path.into_string().unwrap()));
        let mut cmd = std::process::Command::new(adapter);
        prepare_adapter(&mut cmd, &spec);
        let output = cmd.output().unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        assert_eq!(String::from_utf8_lossy(&output.stdout).trim(), "runtime found");
    }

    #[tokio::test]
    async fn program_output_is_forwarded_without_the_adapter_banner() {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let sink = Arc::default();
        let text: &[u8] = b"DAP server listening at: 127.0.0.1:1\n[hello two words]\nno newline";
        pump_lines(text, "delve".into(), Arc::clone(&sink), Some((tx, "stdout")));
        assert_eq!(rx.recv().await, Some(("stdout", "[hello two words]\n".into())));
        assert_eq!(rx.recv().await, Some(("stdout", "no newline\n".into())));
        assert_eq!(rx.recv().await, None);
        assert_eq!(sink.lock().len(), 3);
    }

    /// Managed tools win over `PATH`, and debugpy falls back to the private copy.
    #[cfg(unix)]
    #[tokio::test]
    async fn managed_tools_and_private_debugpy() {
        use std::os::unix::fs::PermissionsExt;
        let root = std::env::temp_dir().join(format!("openidea-dap-tools-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let exe = |p: &Path, body: &str| {
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, body).unwrap();
            std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o755)).unwrap();
        };
        let adapter = root.join("js-debug").join("bin").join("openidea-test-js-debug-adapter");
        exe(&adapter, "#!/bin/sh\n");
        // An interpreter without debugpy.
        let python = root.join("fake-python");
        exe(&python, "#!/bin/sh\nexit 1\n");
        set_tools_root(root.clone());
        assert_eq!(find_binary("openidea-test-js-debug-adapter", &root), Some(adapter));

        let mut spec = resolve(&builtin("debugpy").unwrap(), root.clone());
        spec.command = python.to_string_lossy().into_owned();
        let err = prepare_debugpy(&mut spec).await.unwrap_err();
        assert!(err.message.starts_with(DEBUGPY_MISSING), "{}", err.message);

        let lib = root.join(DEBUGPY_TOOL).join("lib");
        std::fs::create_dir_all(lib.join("debugpy")).unwrap();
        std::fs::write(lib.join("debugpy").join("__init__.py"), "").unwrap();
        prepare_debugpy(&mut spec).await.unwrap();
        let (k, v) = &spec.env[0];
        assert_eq!(k, "PYTHONPATH");
        assert!(v.starts_with(&*lib.to_string_lossy()), "{v}");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn substitutes_port_everywhere() {
        let args: Vec<String> = ["dap", "--listen", "127.0.0.1:${port}", "${port}"].map(String::from).into();
        assert_eq!(substitute_port(&args, 4711), ["dap", "--listen", "127.0.0.1:4711", "4711"]);
        assert_eq!(substitute_port(&["--x".into()], 1), ["--x"]);
    }

    #[test]
    fn builtins_cover_common_adapters() {
        for name in ["codelldb", "debugpy", "js-debug", "delve", "netcoredbg", "java-debug", "gdb"] {
            let cfg = builtin(name).unwrap();
            assert!(cfg.install_hint.is_some());
        }
        let delve = resolve(&builtin("delve").unwrap(), PathBuf::from("/"));
        assert_eq!(delve.transport, Transport::Tcp);
        // java-analyzer debugs over stdio with its `dap` subcommand.
        let java_analyzer = resolve(&builtin(JAVA_ANALYZER).unwrap(), PathBuf::from("/"));
        assert_eq!(
            (java_analyzer.command.as_str(), java_analyzer.args.as_slice()),
            ("java-analyzer", &["dap".to_owned()][..])
        );
        assert_eq!(java_analyzer.transport, Transport::Stdio);
        // GDB's own DAP interpreter over stdio, with the required version in its hint.
        let gdb = builtin("gdb").unwrap();
        assert_eq!(gdb.command, "gdb");
        assert_eq!(gdb.args, ["-i", "dap"]);
        assert_eq!(gdb.transport, "stdio");
        assert!(gdb.install_hint.as_deref().is_some_and(|h| h.contains("14")), "{gdb:?}");
        assert_eq!(default_type("gdb"), Some("gdb"));
        assert!(builtin("nope").is_none());
    }

    /// java-debug 0.60.1+ reads a `JavaDebug-Auth` line before the first DAP message.
    #[tokio::test]
    async fn a_running_adapter_gets_the_preamble_before_any_message() {
        use tokio::io::AsyncReadExt;
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let mut spec = resolve(&builtin("java-debug").unwrap(), PathBuf::new());
        spec.server_preamble = Some("JavaDebug-Auth: abc123\r\n\r\n".into());
        let (io, accepted) = tokio::join!(ProcessLauncher.launch(spec, Some(port)), listener.accept());
        let mut io = io.unwrap();
        tokio::io::AsyncWriteExt::write_all(&mut io.writer, b"Content-Length: 2\r\n\r\n{}").await.unwrap();
        let (mut server, _) = accepted.unwrap();
        let expected = b"JavaDebug-Auth: abc123\r\n\r\nContent-Length: 2\r\n\r\n{}";
        let mut received = vec![0; expected.len()];
        server.read_exact(&mut received).await.unwrap();
        assert_eq!(received, expected);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn gdb_version_check_probes_the_adapter_command() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let binary = dir.path().join("custom gdb");
        std::fs::write(&binary, "#!/bin/sh\n[ \"$1\" = --version ] && echo 'GNU gdb (GDB) 13.2'\n").unwrap();
        std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o755)).unwrap();
        let mut spec = resolve(&builtin("gdb").unwrap(), dir.path().to_path_buf());
        spec.command = binary.to_str().unwrap().to_owned();

        let Err(error) = ProcessLauncher.launch(spec, None).await else {
            panic!("GDB 13 was started as a DAP adapter");
        };
        assert_eq!(error.kind, ide_core::error::ErrorKind::Unavailable);
        assert!(error.message.contains("needs GDB 14 or newer (found 13.2 at "), "{}", error.message);
        assert!(error.message.contains(binary.to_str().unwrap()), "{}", error.message);
    }

    /// Debian/Ubuntu's versioned lldb-dap (and lldb-vscode before LLVM 18): the newest LLVM wins.
    #[cfg(unix)]
    #[test]
    fn finds_versioned_lldb_dap() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let exe = |p: &Path| {
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, "").unwrap();
            std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o755)).unwrap();
        };
        let (bin, lib) = (tmp.path().join("bin"), tmp.path().join("lib"));
        exe(&bin.join("lldb-vscode-14"));
        std::fs::write(bin.join("lldb-dap-99"), "").unwrap(); // not executable
        assert_eq!(versioned_lldb_dap(std::slice::from_ref(&bin), &lib), Some(bin.join("lldb-vscode-14")));
        exe(&lib.join("llvm-18/bin/lldb-dap"));
        assert_eq!(versioned_lldb_dap(std::slice::from_ref(&bin), &lib), Some(lib.join("llvm-18/bin/lldb-dap")));
        exe(&bin.join("lldb-dap-19"));
        assert_eq!(versioned_lldb_dap(std::slice::from_ref(&bin), &lib), Some(bin.join("lldb-dap-19")));
        assert_eq!(versioned_lldb_dap(&[], &tmp.path().join("none")), None);
    }

    /// The first version number of `gdb --version`'s first line, however the distro decorates it.
    #[test]
    fn parses_gdb_versions() {
        for (out, want) in [
            ("GNU gdb (GDB) 14.2\nCopyright (C) 2023 Free Software Foundation", Some((14, 2))),
            ("GNU gdb (GDB) 15.0.50.20240403-0ubuntu1\n", Some((15, 0))),
            ("GNU gdb (Ubuntu 12.1-0ubuntu1~22.04.2) 12.1", Some((12, 1))),
            ("GNU gdb (Debian 13.1-3) 13.1", Some((13, 1))),
            ("GNU gdb (GDB) Fedora Linux 16.3-1.fc41", Some((16, 3))),
            ("GNU gdb (GDB; SUSE Linux Enterprise 15) 14.2", Some((14, 2))),
            ("GNU gdb (GDB; SUSE Linux Enterprise 15) 11.1", Some((11, 1))),
            ("mingw32-gdb13.exe (GDB) 13.2", Some((13, 2))),
            ("GNU gdb 14", Some((14, 0))),
            ("no version here", None),
            ("", None),
        ] {
            assert_eq!(parse_gdb_version(out), want, "{out}");
        }
    }

    #[tokio::test]
    async fn gdb_probe_never_executes_a_changed_pinned_program() {
        let dir = tempfile::tempdir().unwrap();
        let fake = dir.path().join(if cfg!(windows) { "gdb.cmd" } else { "gdb" });
        std::fs::write(&fake, "approved").unwrap();
        let pin = ProgramPin::approve(&fake).unwrap();
        #[cfg(windows)]
        std::fs::write(&fake, "@echo off\r\necho ran>probe-ran\r\necho GNU gdb (GDB) 15.1\r\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::write(&fake, "#!/bin/sh\ntouch probe-ran\necho 'GNU gdb (GDB) 15.1'\n").unwrap();
            std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let mut spec = resolve(&builtin("gdb").unwrap(), dir.path().to_owned());
        spec.command = fake.to_string_lossy().into_owned();
        spec.pinned = Some(pin);
        let error = ProcessLauncher.launch(spec, None).await.err().expect("changed program is refused");
        assert_eq!(error.kind, ide_core::error::ErrorKind::PermissionDenied);
        assert!(!dir.path().join("probe-ran").exists(), "the version probe executed an unapproved program");
    }

    #[tokio::test]
    async fn gdb_probe_uses_the_verified_program_and_launch_environment_once() {
        use tokio::io::AsyncReadExt;
        let dir = tempfile::tempdir().unwrap();
        let fake = dir.path().join(if cfg!(windows) { "gdb.cmd" } else { "gdb" });
        #[cfg(windows)]
        std::fs::write(&fake, "@echo off\r\nif \"%~1\"==\"--version\" (\r\n echo probe>>probes\r\n echo GNU gdb ^(GDB^) %GDB_TEST_VERSION%\r\n) else (\r\n echo adapter\r\n)\r\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::write(&fake, "#!/bin/sh\nif [ \"$1\" = --version ]; then\n echo probe >> probes\n echo \"GNU gdb (GDB) $GDB_TEST_VERSION\"\nelse\n echo adapter\nfi\n").unwrap();
            std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let pin = ProgramPin::approve(&fake).unwrap();
        for (version, deferred) in [("12.1", false), ("14.2", false), ("15.1", true), ("16.3", false)] {
            let mut spec = resolve(&builtin("gdb").unwrap(), dir.path().to_owned());
            // Only the approved path is executable; the symbolic command must never be probed.
            spec.command = "definitely-not-a-real-binary-openidea".into();
            spec.pinned = Some(pin.clone());
            spec.env.push(("GDB_TEST_VERSION".into(), version.into()));
            let result = ProcessLauncher.launch(spec, None).await;
            if version == "12.1" {
                let error = result.err().expect("GDB 12 has no DAP interpreter");
                assert_eq!(error.kind, ide_core::error::ErrorKind::Unavailable);
                assert!(error.message.contains("GDB 14 or newer"), "{}", error.message);
                assert!(error.message.contains("12.1"), "{}", error.message);
            } else {
                let mut io = result.unwrap();
                assert_eq!(io.launch_after_configuration, deferred, "{version}");
                let mut output = String::new();
                io.reader.read_to_string(&mut output).await.unwrap();
                assert_eq!(output.trim(), "adapter");
                io.child.as_mut().unwrap().wait().await.unwrap();
            }
        }
        assert_eq!(std::fs::read_to_string(dir.path().join("probes")).unwrap().lines().count(), 4);
    }

    #[test]
    fn free_port_is_nonzero() {
        assert_ne!(free_port().unwrap(), 0);
    }

    #[test]
    fn missing_binary_reports_hint() {
        let spec = resolve(&builtin("netcoredbg").unwrap(), std::env::temp_dir());
        assert!(find_binary("definitely-not-a-real-binary-openidea", &spec.cwd).is_none());
        let err = missing(&spec);
        assert_eq!(err.kind, ide_core::error::ErrorKind::Unavailable);
        assert!(err.message.contains("Settings › Languages & Frameworks › Language Servers"));
    }

    #[test]
    fn missing_netcoredbg_without_a_build_says_how_to_get_one() {
        let spec = resolve(&builtin("netcoredbg").unwrap(), std::env::temp_dir());
        let hint = ide_core::tool_path::netcoredbg_no_prebuilt(true, false).unwrap();
        let message = missing_with(&spec, Some(&hint)).message;
        assert!(message.starts_with("debug adapter `netcoredbg` not found"), "{message}");
        assert!(message.contains("no prebuilt netcoredbg for Intel Macs"), "{message}");
        assert!(message.contains("on PATH"), "{message}");
        assert_eq!(ide_core::tool_path::netcoredbg_no_prebuilt(false, false), None);
    }

    #[tokio::test]
    async fn process_launcher_reports_missing_binary() {
        let mut spec = resolve(&builtin("netcoredbg").unwrap(), std::env::temp_dir());
        spec.command = "definitely-not-a-real-binary-openidea".into();
        let err = ProcessLauncher.launch(spec, None).await.err().unwrap();
        assert_eq!(err.kind, ide_core::error::ErrorKind::Unavailable);
    }

    /// The managed tools layout (`<tools>/<tool>/bin`) as Windows sees it: only `PATHEXT`
    /// files run, so the java-debug bundle jar and POSIX shims are never adapter programs.
    #[test]
    fn windows_resolution_only_takes_pathext_files() {
        let dir = std::env::temp_dir().join(format!("openidea-dap-win-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let java_debug = dir.join("java-debug").join("bin");
        let js_debug = dir.join("js-debug").join("bin");
        let codelldb = dir.join("codelldb").join("bin");
        for d in [&java_debug, &js_debug, &codelldb] {
            std::fs::create_dir_all(d).unwrap();
        }
        let jar = "com.microsoft.java.debug.plugin.jar";
        std::fs::write(java_debug.join(jar), "PK").unwrap();
        std::fs::write(js_debug.join("js-debug-adapter"), "#!/bin/sh\n").unwrap();
        std::fs::write(js_debug.join("js-debug-adapter.cmd"), "@echo off\r\n").unwrap();
        std::fs::write(codelldb.join("codelldb.exe"), "MZ").unwrap();
        let dirs = [java_debug.clone(), js_debug.clone(), codelldb.clone()];
        let cwd = dir.clone();
        let win = |cmd: &str| find_binary_in(cmd, &cwd, &dirs, true, Some(".COM;.EXE;.BAT;.CMD"));
        assert_eq!(win(jar), None);
        assert_eq!(win(&java_debug.join(jar).to_string_lossy()), None);
        assert_eq!(win("js-debug-adapter"), Some(js_debug.join("js-debug-adapter.cmd")));
        assert_eq!(win("codelldb"), Some(codelldb.join("codelldb.exe")));
        assert_eq!(win(&codelldb.join("codelldb").to_string_lossy()), Some(codelldb.join("codelldb.exe")));
        assert_eq!(win(&codelldb.join("codelldb.exe").to_string_lossy()), Some(codelldb.join("codelldb.exe")));
        assert_eq!(win("netcoredbg"), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Unix needs the executable bit: a plain file (the bundle jar) is not a program.
    #[cfg(unix)]
    #[test]
    fn unix_resolution_needs_the_executable_bit() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("openidea-dap-unix-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("plugin.jar"), "PK").unwrap();
        std::fs::write(dir.join("adapter"), "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(dir.join("adapter"), std::fs::Permissions::from_mode(0o755)).unwrap();
        let dirs = [dir.clone()];
        assert_eq!(find_binary_in("plugin.jar", &dir, &dirs, false, None), None);
        assert_eq!(find_binary_in("adapter", &dir, &dirs, false, None), Some(dir.join("adapter")));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// java-debug (from `languages/java.toml` or the built-in) is only reachable through
    /// jdtls: a launch without `debugServer` is refused instead of starting the jar.
    #[tokio::test]
    async fn plugin_adapters_are_never_started_as_processes() {
        assert!(is_plugin_bundle("com.microsoft.java.debug.plugin.jar"));
        assert!(is_plugin_bundle("C:\\tools\\java-debug\\bin\\Plugin.JAR"));
        for cmd in ["codelldb", "python3", "js-debug-adapter", "dlv", "netcoredbg.exe", "lldb-dap"] {
            assert!(!is_plugin_bundle(cmd), "{cmd}");
        }
        let spec = resolve(&builtin("java-debug").unwrap(), std::env::temp_dir());
        let err = ProcessLauncher.launch(spec, None).await.err().unwrap();
        assert_eq!(err.kind, ide_core::error::ErrorKind::Unavailable);
        assert!(err.message.contains("runs inside the Java language server"), "{}", err.message);
    }

    #[test]
    fn a_browser_launch_gets_a_profile_of_its_project() {
        let local = Path::new("/data/local");
        let profile = |args: serde_json::Value, project: &str| {
            let mut args = args;
            set_browser_profile_in(&mut args, Path::new(project), local);
            args.get("userDataDir").cloned()
        };
        let chrome = serde_json::json!({ "type": "pwa-chrome", "request": "launch" });
        let dir = profile(chrome.clone(), "/work/shop").unwrap();
        let dir = Path::new(dir.as_str().unwrap());
        assert!(dir.starts_with("/data/local/cache/browser-profiles"), "{dir:?}");
        assert!(dir.ends_with("chrome"), "{dir:?}");
        let name = dir.parent().unwrap().file_name().unwrap().to_string_lossy().into_owned();
        assert!(name.starts_with("shop-") && name.len() == "shop-".len() + 16, "{name}");
        // The same project again: the same profile. Another folder of that name, or Edge: another one.
        assert_eq!(profile(chrome.clone(), "/work/shop").unwrap(), dir.to_string_lossy().as_ref());
        assert_ne!(profile(chrome.clone(), "/other/shop").unwrap(), dir.to_string_lossy().as_ref());
        let edge = profile(serde_json::json!({ "type": "pwa-msedge", "request": "launch" }), "/work/shop").unwrap();
        assert!(Path::new(edge.as_str().unwrap()).ends_with("msedge"), "{edge}");
        // A chosen profile (or the default one, `false`) is kept; Node and attach requests get none.
        let own = serde_json::json!({ "type": "pwa-chrome", "request": "launch", "userDataDir": false });
        assert_eq!(profile(own, "/work/shop"), Some(false.into()));
        assert_eq!(profile(serde_json::json!({ "type": "pwa-node", "request": "launch" }), "/work/shop"), None);
        assert_eq!(profile(serde_json::json!({ "type": "pwa-chrome", "request": "attach" }), "/work/shop"), None);
    }

    #[test]
    fn port_conflicts_are_recognised_for_retry() {
        let in_use = IdeError::unavailable(
            "debug adapter exited before accepting connections (exit status: 1)\nbind: address already in use",
        );
        assert!(is_port_race(&in_use));
        assert!(is_port_race(&IdeError::unavailable(
            "Only one usage of each socket address (protocol/network address/port) is normally permitted."
        )));
        assert!(!is_port_race(&IdeError::unavailable("failed to start codelldb: file not found")));
    }
}
