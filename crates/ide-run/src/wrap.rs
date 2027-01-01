//! Helpers for running a configuration under another tool (coverage, profilers):
//! resolving its directory and tools, and taking its command line apart.

use crate::RunConfig;
use std::collections::{BTreeMap, HashMap};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

/// The configuration's working directory (relative ones against `root`).
pub fn run_dir(root: &Path, config: &RunConfig) -> PathBuf {
    match config.cwd.as_deref() {
        Some(c) if c.is_absolute() => c.to_path_buf(),
        Some(c) if !c.as_os_str().is_empty() => root.join(c),
        _ => root.to_path_buf(),
    }
}

/// File name of `command` without a Windows executable extension: `/usr/bin/python3` → `python3`.
pub fn program_name(command: &str) -> String {
    let name = command.rsplit(['/', '\\']).next().unwrap_or(command);
    let lower = name.to_ascii_lowercase();
    for ext in [".exe", ".cmd", ".bat"] {
        if lower.ends_with(ext) {
            return name[..name.len() - ext.len()].to_owned();
        }
    }
    name.to_owned()
}

/// `python`, `python3`, `python3.12`, `py`.
pub fn is_python(command: &str) -> bool {
    let n = program_name(command);
    n == "py" || n.strip_prefix("python").is_some_and(|v| v.chars().all(|c| c.is_ascii_digit() || c == '.'))
}

/// The search path the configuration runs with (its `PATH` override, else the IDE's:
/// the login shell's and the version managers', so `mvn` / `gradle` installed by mise,
/// asdf or Homebrew resolve when the app's own `PATH` is minimal).
pub fn search_path(config: &RunConfig) -> OsString {
    config
        .env
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("PATH"))
        .map(|(_, v)| OsString::from(v))
        .unwrap_or_else(ide_core::tool_path::search_path)
}

/// [`search_path`] for a program started in `dir`: the `PATH` of the project holding it
/// (its direnv `.envrc`) comes first.
pub fn search_path_in(config: &RunConfig, dir: &Path) -> OsString {
    config
        .env
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("PATH"))
        .map(|(_, v)| OsString::from(v))
        .unwrap_or_else(|| ide_core::tool_path::search_path_in(dir))
}

/// `node_modules/.bin/<name>` in `dir` or an ancestor up to (and including) `root`.
pub fn node_bin(name: &str, dir: &Path, root: &Path) -> Option<PathBuf> {
    let names = ide_core::process::executable_names(name, cfg!(windows), std::env::var("PATHEXT").ok().as_deref());
    for d in dir.ancestors() {
        let bin = d.join("node_modules").join(".bin");
        if let Some(found) = names.iter().map(|n| bin.join(n)).find(|p| p.is_file()) {
            return Some(found);
        }
        if d == root {
            break;
        }
    }
    None
}

/// `node_modules/<package>` in `dir` or an ancestor up to `root`.
pub fn node_package(package: &str, dir: &Path, root: &Path) -> bool {
    node_package_json(package, dir, root).is_some()
}

/// The installed version of `node_modules/<package>` (see [`node_package`]).
pub fn node_package_version(package: &str, dir: &Path, root: &Path) -> Option<String> {
    let text = std::fs::read_to_string(node_package_json(package, dir, root)?).ok()?;
    let json: serde_json::Value = serde_json::from_str(&text).ok()?;
    json.get("version")?.as_str().map(str::to_owned)
}

fn node_package_json(package: &str, dir: &Path, root: &Path) -> Option<PathBuf> {
    for d in dir.ancestors() {
        let manifest = d.join("node_modules").join(package).join("package.json");
        if manifest.is_file() {
            return Some(manifest);
        }
        if d == root {
            break;
        }
    }
    None
}

/// A tool from the project (`node_modules/.bin`) or the search path.
pub fn find_tool(name: &str, config: &RunConfig, dir: &Path, root: &Path) -> Option<PathBuf> {
    node_bin(name, dir, root).or_else(|| ide_core::process::find_executable(name, &search_path_in(config, dir)))
}

/// How long a successful [`probe`] is trusted before its tool is probed again.
const PROBE_TTL: Duration = Duration::from_secs(60);

/// What decides a probe's outcome: the resolved program, its arguments, the working directory
/// and the environment (a `PATH` override, a project manager's variables).
#[derive(Eq, Hash, PartialEq)]
struct ProbeKey {
    program: PathBuf,
    args: Vec<String>,
    dir: PathBuf,
    env: BTreeMap<String, String>,
}

/// Successful probes by [`ProbeKey`] and when they succeeded. Failures are never cached, so a
/// tool installed after a failed probe is found at once.
static PROBE_CACHE: LazyLock<Mutex<HashMap<ProbeKey, Instant>>> = LazyLock::new(Default::default);

/// Whether `argv` runs and exits successfully (version probes); output is discarded. A successful
/// probe is remembered for `PROBE_TTL` so repeated runs skip spawning the interpreter and its
/// project manager resolving the environment again; a failure is not remembered.
pub fn probe(argv: &[String], dir: &Path, config: &RunConfig) -> bool {
    probe_at(argv, dir, config, None, Instant::now())
}

/// [`probe`] that counts a command still running after `timeout` as failed (a project manager
/// syncing its environment can take seconds). Cached like [`probe`].
pub fn probe_within(argv: &[String], dir: &Path, config: &RunConfig, timeout: Duration) -> bool {
    probe_at(argv, dir, config, Some(timeout), Instant::now())
}

/// [`probe`] as of `now`, which tests control to check expiry without sleeping.
fn probe_at(argv: &[String], dir: &Path, config: &RunConfig, timeout: Option<Duration>, now: Instant) -> bool {
    let Some((program, args)) = argv.split_first() else { return false };
    let key = ProbeKey {
        program: resolve(program, config, dir),
        args: args.to_vec(),
        dir: dir.to_path_buf(),
        env: config.env.clone(),
    };
    let cached = {
        let cache = PROBE_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        cache.get(&key).is_some_and(|at| now.saturating_duration_since(*at) < PROBE_TTL)
    };
    if cached {
        return true;
    }
    let ok = run_probe(&key.program, args, dir, config, timeout);
    if ok {
        let fresh = Instant::now();
        let mut cache = PROBE_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        cache.retain(|_, at| fresh.saturating_duration_since(*at) < PROBE_TTL);
        cache.insert(key, now);
    }
    ok
}

/// Runs a resolved `program` with `args` in `dir`, failing when it takes longer than `timeout`
/// (if given).
fn run_probe(program: &Path, args: &[String], dir: &Path, config: &RunConfig, timeout: Option<Duration>) -> bool {
    let mut command = Command::new(program);
    command.current_dir(dir).envs(&config.env);
    let command = ide_core::process::prepare_tool(&mut command, None)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    match timeout {
        None => command.status().is_ok_and(|s| s.success()),
        Some(timeout) => {
            let Ok(mut child) = command.spawn() else { return false };
            let deadline = Instant::now() + timeout;
            loop {
                match child.try_wait() {
                    Ok(Some(status)) => return status.success(),
                    Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(20)),
                    _ => {
                        let _ = child.kill();
                        let _ = child.wait();
                        return false;
                    }
                }
            }
        }
    }
}

/// Like [`probe`], returning what a successful command printed.
pub fn capture(argv: &[String], dir: &Path, config: &RunConfig) -> Option<String> {
    let (program, args) = argv.split_first()?;
    let program = resolve(program, config, dir);
    let out = ide_core::process::prepare_tool(Command::new(program).current_dir(dir).envs(&config.env), None)
        .args(args)
        .stdin(Stdio::null())
        .output()
        .ok()?;
    out.status.success().then(|| ide_core::output_encoding::decode_tool_output(&out.stdout).to_string())
}

/// `program` as spawnable: bare names through the configuration's search path.
pub fn resolve(program: &str, config: &RunConfig, dir: &Path) -> PathBuf {
    let p = Path::new(program);
    if p.components().count() == 1
        && let Some(found) = ide_core::process::find_executable(program, &search_path_in(config, dir))
    {
        return found;
    }
    p.to_path_buf()
}

/// A Python command line split into the interpreter part and what it runs.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PythonCommand {
    /// Everything up to and including the interpreter (`uv run python`, `.venv/bin/python -X utf8`).
    pub interpreter: Vec<String>,
    /// `-m pytest …`, `script.py …`.
    pub target: Vec<String>,
    /// `uv` / `poetry` / `pipenv` when the interpreter runs through a project manager.
    pub manager: Option<String>,
}

/// Splits `python … script.py`, `python -m pytest …`, `.venv/bin/pytest …` and
/// `uv run pytest …` style command lines. `None` when no Python is involved.
pub fn python_command(config: &RunConfig) -> Option<PythonCommand> {
    let tokens: Vec<String> = std::iter::once(config.command.clone()).chain(config.args.iter().cloned()).collect();
    let manager = ["uv", "poetry", "pipenv", "pdm", "hatch", "rye"]
        .into_iter()
        .find(|m| program_name(&tokens[0]) == *m)
        .map(str::to_owned);
    for (k, t) in tokens.iter().enumerate() {
        if is_python(t) {
            let mut interpreter = tokens[..=k].to_vec();
            let mut rest = &tokens[k + 1..];
            // Interpreter options stay with the interpreter (`-u`, `-X utf8`); `-m` and `-c`
            // start the target.
            while let Some(first) = rest.first() {
                if first == "-m" || first == "-c" || !first.starts_with('-') {
                    break;
                }
                let takes_value = matches!(first.as_str(), "-X" | "-W");
                let n = if takes_value { 2 } else { 1 }.min(rest.len());
                interpreter.extend(rest[..n].iter().cloned());
                rest = &rest[n..];
            }
            return Some(PythonCommand { interpreter, target: rest.to_vec(), manager });
        }
        let name = program_name(t);
        if name == "pytest" || name == "py.test" {
            let target = std::iter::once("-m".to_owned())
                .chain(std::iter::once("pytest".to_owned()))
                .chain(tokens[k + 1..].iter().cloned())
                .collect();
            let interpreter = if k > 0 {
                tokens[..k].iter().cloned().chain(std::iter::once("python".to_owned())).collect()
            } else if t.contains(['/', '\\']) {
                vec![sibling_python(Path::new(t))]
            } else {
                vec![if cfg!(windows) { "python" } else { "python3" }.to_owned()]
            };
            return Some(PythonCommand { interpreter, target, manager });
        }
    }
    manager_run_script(&tokens, manager)
}

/// `uv run [options] script.py …` / `uv run [options] -m module …` (#5874): the runner starts
/// Python without naming it, so the interpreter part is the runner's command plus `python`.
fn manager_run_script(tokens: &[String], manager: Option<String>) -> Option<PythonCommand> {
    if manager.is_none() || tokens.get(1).map(String::as_str) != Some("run") {
        return None;
    }
    let k = (2..tokens.len()).find(|&k| {
        let t = tokens[k].as_str();
        let value = tokens[k - 1].starts_with("--") && !tokens[k - 1].contains('=') && takes_value(&tokens[k - 1]);
        !value && (t == "-m" || t == "--module" || (!t.starts_with('-') && t.ends_with(".py")))
    })?;
    let mut target = tokens[k..].to_vec();
    if target[0] == "--module" {
        target[0] = "-m".into();
    }
    let interpreter = tokens[..k].iter().cloned().chain(std::iter::once("python".to_owned())).collect();
    Some(PythonCommand { interpreter, target, manager })
}

/// `uv run` / `poetry run` / `pdm run` options that take a separate value.
fn takes_value(option: &str) -> bool {
    matches!(
        option,
        "--with"
            | "--with-editable"
            | "--with-requirements"
            | "--project"
            | "--directory"
            | "--python"
            | "--package"
            | "--extra"
            | "--group"
            | "--env-file"
            | "--index"
            | "--index-url"
            | "--extra-index-url"
    )
}

/// The interpreter next to a virtualenv's `bin/pytest`.
fn sibling_python(tool: &Path) -> String {
    let dir = tool.parent().unwrap_or(Path::new(""));
    let candidates: &[&str] = if cfg!(windows) { &["python.exe"] } else { &["python", "python3"] };
    candidates
        .iter()
        .map(|n| dir.join(n))
        .find(|p| p.exists())
        .unwrap_or_else(|| dir.join(candidates[0]))
        .to_string_lossy()
        .into_owned()
}

/// The `package.json` script a `npm|pnpm|yarn|bun run <script>` configuration runs.
pub fn npm_script(config: &RunConfig, dir: &Path) -> Option<(String, String)> {
    let pm = program_name(&config.command);
    if !matches!(pm.as_str(), "npm" | "pnpm" | "yarn" | "bun") {
        return None;
    }
    let mut args = config.args.iter();
    let first = args.next()?;
    let name = if first == "run" || first == "run-script" { args.next()? } else { first };
    let text = std::fs::read_to_string(dir.join("package.json")).ok()?;
    let json: serde_json::Value = serde_json::from_str(&text).ok()?;
    let script = json.get("scripts")?.get(name)?.as_str()?.to_owned();
    Some((name.clone(), script))
}

/// Arguments the user passes through to a script: everything after `--`.
pub fn passthrough_args(config: &RunConfig) -> Vec<String> {
    config.args.iter().skip_while(|a| *a != "--").skip(1).cloned().collect()
}

/// `go.mod` of `dir` or an ancestor: (module path, module directory).
pub fn go_module(dir: &Path) -> Option<(String, PathBuf)> {
    for d in dir.ancestors() {
        if let Ok(text) = std::fs::read_to_string(d.join("go.mod")) {
            let module = text
                .lines()
                .find_map(|l| l.trim().strip_prefix("module"))
                .map(|m| m.trim().trim_matches('"').to_owned())
                .unwrap_or_default();
            return Some((module, d.to_path_buf()));
        }
    }
    None
}

/// A new empty directory below `parent` for one run's output; all but the newest
/// `keep` earlier ones are removed.
pub fn new_output_dir(parent: &Path, keep: usize) -> std::io::Result<PathBuf> {
    std::fs::create_dir_all(parent)?;
    let mut old: Vec<(std::time::SystemTime, PathBuf)> = std::fs::read_dir(parent)?
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
        .map(|e| (e.metadata().and_then(|m| m.modified()).unwrap_or(std::time::UNIX_EPOCH), e.path()))
        .collect();
    old.sort();
    let excess = old.len().saturating_sub(keep);
    for (_, dir) in old.into_iter().take(excess) {
        let _ = std::fs::remove_dir_all(dir);
    }
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis();
    for n in 0.. {
        let dir = parent.join(format!("{stamp}-{n}"));
        match std::fs::create_dir(&dir) {
            Ok(()) => return Ok(dir),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        }
    }
    unreachable!()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    fn cfg(command: &str, args: &[&str]) -> RunConfig {
        RunConfig {
            id: "t".into(),
            name: "t".into(),
            kind: "shell".into(),
            command: command.into(),
            args: args.iter().map(|s| s.to_string()).collect(),
            cwd: None,
            env: BTreeMap::new(),
            detected: false,
            is_test: false,
            debug_adapter: None,
            allow_parallel: false,
            extras: Default::default(),
        }
    }

    #[test]
    fn names_and_pythons() {
        assert_eq!(program_name("/usr/bin/python3"), "python3");
        assert_eq!(program_name(r"C:\Py\python.exe"), "python");
        assert!(is_python("python3.12") && is_python("py") && !is_python("pytest") && !is_python("pythonista"));
    }

    #[test]
    fn splits_python_command_lines() {
        let p = python_command(&cfg("/v/bin/python", &["-u", "-X", "utf8", "-m", "pytest", "t.py"])).unwrap();
        assert_eq!(p.interpreter, ["/v/bin/python", "-u", "-X", "utf8"]);
        assert_eq!(p.target, ["-m", "pytest", "t.py"]);
        assert_eq!(p.manager, None);

        let p = python_command(&cfg("uv", &["run", "pytest", "-k", "x"])).unwrap();
        assert_eq!(p.interpreter, ["uv", "run", "python"]);
        assert_eq!(p.target, ["-m", "pytest", "-k", "x"]);
        assert_eq!(p.manager.as_deref(), Some("uv"));

        // uv options stay with the runner; debugpy goes after the `python` it implies (#5874).
        let p = python_command(&cfg("uv", &["run", "--with", "rich", "--no-sync", "main.py", "a"])).unwrap();
        assert_eq!(p.interpreter, ["uv", "run", "--with", "rich", "--no-sync", "python"]);
        assert_eq!(p.target, ["main.py", "a"]);
        let p = python_command(&cfg("uv", &["run", "--project", "member", "--module", "app"])).unwrap();
        assert_eq!(p.interpreter, ["uv", "run", "--project", "member", "python"]);
        assert_eq!(p.target, ["-m", "app"]);
        let p = python_command(&cfg("uv", &["run", "--env-file", "x.py", "app.py"])).unwrap();
        assert_eq!(p.target, ["app.py"], "an option's value is not the script");
        assert_eq!(python_command(&cfg("uv", &["run", "ruff", "check"])), None);
        assert_eq!(python_command(&cfg("cargo", &["run", "main.py"])), None);

        let p = python_command(&cfg("python3", &["main.py", "a"])).unwrap();
        assert_eq!(p.target, ["main.py", "a"]);
        let p = python_command(&cfg("python3", &["-u", "-c", "print(1)", "a"])).unwrap();
        assert_eq!(
            (p.interpreter, p.target),
            (vec!["python3".to_owned(), "-u".into()], vec!["-c".into(), "print(1)".into(), "a".into()])
        );

        if cfg!(unix) {
            let p = python_command(&cfg("/v/bin/pytest", &[])).unwrap();
            assert!(p.interpreter[0].starts_with("/v/bin/python"));
        }
        assert!(python_command(&cfg("cargo", &["test"])).is_none());
    }

    #[test]
    fn reads_scripts_and_modules() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("package.json"), r#"{"scripts":{"test":"vitest run"}}"#).unwrap();
        let c = cfg("pnpm", &["run", "test", "--", "a.test.ts"]);
        assert_eq!(npm_script(&c, dir.path()), Some(("test".into(), "vitest run".into())));
        assert_eq!(passthrough_args(&c), ["a.test.ts"]);
        std::fs::write(dir.path().join("go.mod"), "module example.com/m\n\ngo 1.22\n").unwrap();
        let sub = dir.path().join("pkg");
        std::fs::create_dir_all(&sub).unwrap();
        assert_eq!(go_module(&sub), Some(("example.com/m".into(), dir.path().to_path_buf())));
    }

    fn path(p: &Path) -> String {
        p.to_string_lossy().into_owned()
    }

    fn with_program(program: &str, args: &[&str]) -> Vec<String> {
        std::iter::once(program.to_owned()).chain(args.iter().map(|a| a.to_string())).collect()
    }

    /// Writes `script` to `file`, executable on Unix.
    fn write_script(file: &Path, script: &str) -> String {
        std::fs::write(file, script).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(file, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        path(file)
    }

    /// A fake tool at `dir/name` that appends a line to `counter` on each run and exits 0 when
    /// `ok`, else 1.
    fn fake_tool(dir: &Path, name: &str, counter: &Path, ok: bool) -> String {
        let file = dir.join(if cfg!(windows) { format!("{name}.cmd") } else { name.to_owned() });
        let script = if cfg!(windows) {
            format!("@echo off\r\necho run>>\"{}\"\r\nexit /b {}\r\n", path(counter), u8::from(!ok))
        } else {
            format!("#!/bin/sh\necho run >> '{}'\nexit {}\n", path(counter), u8::from(!ok))
        };
        write_script(&file, &script)
    }

    fn run_count(counter: &Path) -> usize {
        std::fs::read_to_string(counter).map_or(0, |text| text.lines().count())
    }

    #[test]
    fn successful_probes_are_cached_and_failures_are_retried() {
        let dir = tempfile::tempdir().unwrap();
        let counter = dir.path().join("runs");
        let tool = fake_tool(dir.path(), "tool", &counter, true);
        let config = cfg("t", &[]);
        let argv = with_program(&tool, &["arg"]);
        assert!(probe(&argv, dir.path(), &config));
        assert!(probe(&argv, dir.path(), &config));
        assert_eq!(run_count(&counter), 1, "the second probe comes from the cache");

        // Another argument, environment or working directory is another probe.
        assert!(probe(&with_program(&tool, &["other"]), dir.path(), &config));
        assert_eq!(run_count(&counter), 2);
        let mut other_env = config.clone();
        other_env.env.insert("EXTRA".into(), "1".into());
        assert!(probe(&argv, dir.path(), &other_env));
        assert_eq!(run_count(&counter), 3);
        let other_dir = tempfile::tempdir().unwrap();
        assert!(probe(&argv, other_dir.path(), &config));
        assert_eq!(run_count(&counter), 4);

        // A missing tool is not cached either: once the script exists, the next probe runs it.
        let late_counter = dir.path().join("late-runs");
        let late = path(&dir.path().join(if cfg!(windows) { "late.cmd" } else { "late" }));
        let late_argv = with_program(&late, &["arg"]);
        assert!(!probe(&late_argv, dir.path(), &config));
        assert_eq!(fake_tool(dir.path(), "late", &late_counter, true), late);
        assert!(probe(&late_argv, dir.path(), &config));
        assert_eq!(run_count(&late_counter), 1);

        // A failure is not cached: once the tool succeeds, the next probe runs it and caches that.
        let failing_counter = dir.path().join("failing-runs");
        let failing = fake_tool(dir.path(), "failing", &failing_counter, false);
        let failing_argv = with_program(&failing, &["arg"]);
        assert!(!probe(&failing_argv, dir.path(), &config));
        assert!(!probe(&failing_argv, dir.path(), &config));
        assert_eq!(run_count(&failing_counter), 2, "a failed probe is tried again");
        fake_tool(dir.path(), "failing", &failing_counter, true);
        assert!(probe(&failing_argv, dir.path(), &config));
        assert!(probe(&failing_argv, dir.path(), &config));
        assert_eq!(run_count(&failing_counter), 3, "the success is cached");
    }

    #[test]
    fn cached_probes_expire_after_the_ttl() {
        let dir = tempfile::tempdir().unwrap();
        let counter = dir.path().join("runs");
        let tool = fake_tool(dir.path(), "tool", &counter, true);
        let config = cfg("t", &[]);
        let argv = with_program(&tool, &["arg"]);
        let start = Instant::now();
        assert!(probe_at(&argv, dir.path(), &config, None, start));
        assert!(probe_at(&argv, dir.path(), &config, None, start + Duration::from_secs(1)));
        assert_eq!(run_count(&counter), 1);
        let expired = start + PROBE_TTL + Duration::from_secs(1);
        assert!(probe_at(&argv, dir.path(), &config, None, expired));
        assert_eq!(run_count(&counter), 2, "the tool is probed again once the entry expires");
        assert!(probe_at(&argv, dir.path(), &config, None, expired + Duration::from_secs(1)));
        assert_eq!(run_count(&counter), 2, "the refreshed success is cached");
    }

    #[test]
    fn probe_within_limits_how_long_a_probe_may_take() {
        let dir = tempfile::tempdir().unwrap();
        let counter = dir.path().join("runs");
        let tool = fake_tool(dir.path(), "tool", &counter, true);
        let config = cfg("t", &[]);
        let argv = with_program(&tool, &["arg"]);
        assert!(probe_within(&argv, dir.path(), &config, Duration::from_secs(10)));
        assert!(probe_within(&argv, dir.path(), &config, Duration::from_secs(10)));
        assert_eq!(run_count(&counter), 1, "probe_within caches successes like probe");

        let slow = dir.path().join(if cfg!(windows) { "slow.cmd" } else { "slow" });
        let script = if cfg!(windows) { "@echo off\r\nping -n 6 127.0.0.1 >nul\r\n" } else { "#!/bin/sh\nsleep 5\n" };
        let slow = write_script(&slow, script);
        assert!(!probe_within(&with_program(&slow, &[]), dir.path(), &config, Duration::from_millis(100)));
    }
}
