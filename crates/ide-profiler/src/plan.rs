//! Which profiler samples a configuration, and how its command line changes.

use crate::{ProfileMode, ProfilePrepared, ProfileSpec, ProfilerInstall};
use ide_run::RunConfig;
use ide_run::wrap::{self, program_name};
use std::path::{Path, PathBuf};
use std::process::Command;

const ASYNC_PROFILER_HOME: &str = "https://github.com/async-profiler/async-profiler/releases";
const YAPPI_HOME: &str = "https://github.com/sumerc/yappi";
const MEMRAY_HOME: &str = "https://github.com/bloomberg/memray";
const PY_SPY_HOME: &str = "https://github.com/benfred/py-spy";
/// Starts `-c` code that imports memray without the working directory on `sys.path`: a project's
/// own `memray.py` or `csv.py` must not stand in for the installed modules.
pub(crate) const WITHOUT_CWD: &str =
    "import os, sys; sys.path[:] = [p for p in sys.path if p not in ('', os.getcwd())]; ";
const PYTHON_LAUNCHER: &str = include_str!("python_profile.py");

fn s(v: &str) -> String {
    v.to_owned()
}

fn path(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

fn unsupported(reason: impl Into<String>) -> ProfilePrepared {
    ProfilePrepared::Unsupported { reason: reason.into() }
}

fn ready(profiler: &str, launch: RunConfig, spec: ProfileSpec) -> ProfilePrepared {
    ProfilePrepared::Ready { profiler: profiler.to_owned(), launch: Box::new(launch), spec }
}

/// What `key` holds for `config`: its own environment first, then the IDE's.
fn env_base(config: &RunConfig, key: &str) -> String {
    config.env.get(key).cloned().or_else(|| std::env::var(key).ok()).unwrap_or_default()
}

/// Appends `value` to the space-separated option variable `key` of `config`'s environment.
fn append_env(config: &mut RunConfig, key: &str, value: &str) {
    let base = env_base(config, key);
    let joined = if base.trim().is_empty() { value.to_owned() } else { format!("{base} {value}") };
    config.env.insert(key.to_owned(), joined);
}

/// How to run `config` under a profiler. `out` is an existing empty directory for the
/// profile; `python_profiler` is the `languages.python.profiler` setting. Probes tools:
/// call from a blocking thread. Allocations: JVM and Python programs; live objects: JVM only.
pub fn prepare(
    root: &Path,
    config: &RunConfig,
    out: &Path,
    mode: ProfileMode,
    python_profiler: &str,
) -> ProfilePrepared {
    let dir = wrap::run_dir(root, config);
    let program = program_name(&config.command);
    if config.kind == "gradle" || matches!(program.as_str(), "gradle" | "gradlew") {
        return gradle(root, config, out, mode);
    }
    if mode != ProfileMode::Cpu && program != "java" {
        let py = wrap::python_command(config).filter(|_| mode == ProfileMode::Allocations && config.kind != "native");
        return match py {
            Some(py) => memray(config, &dir, out, py),
            None => unsupported("Allocation profiling is available for JVM and Python programs."),
        };
    }
    if config.kind == "dotnet" {
        return dotnet(config, out);
    }
    match program.as_str() {
        "node" | "npx" | "tsx" | "ts-node" | "npm" | "pnpm" | "yarn" => node(root, config, out),
        "java" => jvm(root, config, &dir, out, mode),
        "cargo" => cargo(config, &dir, out),
        "bun" | "deno" => unsupported(format!("Profiling {program} programs is not supported.")),
        _ if config.kind == "native" => native(config, &dir, out),
        _ => match wrap::python_command(config) {
            Some(py) => python(root, config, &dir, out, py, python_profiler),
            None => unsupported(format!("No profiler is known for '{}'.", config.name)),
        },
    }
}

/// Runs a .NET project's built program under `dotnet-trace collect`, which writes a speedscope
/// file when the program exits or is stopped. The caller resolves the configuration
/// (`ide_run::dotnet::resolve`) and puts the program into `targetPath` and dotnet-trace into
/// `dotnetTrace`: `dotnet run` would leave the traced process the SDK, not the program.
/// The first dotnet-trace with the `dotnet-common` and `dotnet-sampled-thread-time` profiles.
pub const DOTNET_TRACE_MIN: &str = "9.0.661903";

/// Whether a `dotnet-trace --version` (`10.0.750501+<commit>`) is at least [`DOTNET_TRACE_MIN`].
pub fn dotnet_trace_supported(version: &str) -> bool {
    let parts = |v: &str| -> Vec<u64> {
        v.split(['+', '-']).next().unwrap_or("").split('.').map(|n| n.parse().unwrap_or(0)).collect()
    };
    parts(version) >= parts(DOTNET_TRACE_MIN)
}

fn dotnet(config: &RunConfig, out: &Path) -> ProfilePrepared {
    let params = &config.extras.params;
    let (Some(target), Some(trace)) = (params.get("targetPath"), params.get("dotnetTrace")) else {
        return unsupported("The .NET program to profile was not resolved.");
    };
    let program_args = params.get("programArgs").filter(|a| !a.trim().is_empty()).or(params.get("profileArgs"));
    let mut args = vec![
        s("collect"),
        s("--format"),
        s("Speedscope"),
        s("--profile"),
        s("dotnet-common,dotnet-sampled-thread-time"),
        // Method loads at the verbose level name the methods as they are compiled. Without them
        // the names come from the rundown at the end, which a program ended by Stop never sends.
        s("--providers"),
        s("Microsoft-Windows-DotNETRuntime:0x100003801D:5"),
        s("-o"),
        path(&out.join("trace.nettrace")),
        s("--show-child-io"),
        s("--"),
        config.command.clone(),
        target.clone(),
    ];
    args.extend(program_args.map(|a| ide_run::import::split_args(a)).unwrap_or_default());
    // `shell`: the `.NET Project` type would rebuild these arguments into `dotnet run`.
    let launch = RunConfig { command: trace.clone(), args, kind: s("shell"), ..config.clone() };
    let spec = ProfileSpec::Speedscope { file: out.join("trace.speedscope.json").into(), tracer: Some(trace.clone()) };
    ready("dotnet-trace", launch, spec)
}

fn node(root: &Path, config: &RunConfig, out: &Path) -> ProfilePrepared {
    let mut launch = config.clone();
    // Every Node.js process of the run writes a profile when it exits.
    append_env(&mut launch, "NODE_OPTIONS", &format!("--cpu-prof --cpu-prof-dir={}", quote_opt(&path(out))));
    ready(
        "node --cpu-prof",
        launch,
        ProfileSpec::CpuProfiles { dir: out.to_path_buf().into(), root: root.to_path_buf().into() },
    )
}

/// `NODE_OPTIONS` / `JAVA_TOOL_OPTIONS` values are split on spaces; quote paths that have them.
fn quote_opt(v: &str) -> String {
    if v.contains(' ') { format!("\"{v}\"") } else { v.to_owned() }
}

fn python(
    root: &Path,
    config: &RunConfig,
    dir: &Path,
    out: &Path,
    py: wrap::PythonCommand,
    profiler: &str,
) -> ProfilePrepared {
    if py.target.is_empty() {
        return unsupported("Profiling needs a Python script or module to run.");
    }
    // py-spy installed into the interpreter's environment lives next to it.
    let beside =
        Path::new(&py.interpreter[0]).parent().map(|d| d.join(if cfg!(windows) { "py-spy.exe" } else { "py-spy" }));
    let found = beside.filter(|p| p.is_file()).or_else(|| wrap::find_tool("py-spy", config, dir, root));
    // yappi imported by the interpreter itself: it profiles every thread and coroutine.
    let yappi = match profiler {
        "cprofile" | "py-spy" => false,
        _ => has_yappi(config, dir, &py),
    };
    if yappi {
        return python_launcher(config, dir, out, py, "yappi", "yappi");
    }
    if profiler == "yappi" {
        return missing_python_tool("yappi", YAPPI_HOME, dir, &py);
    }
    let py_spy = match (profiler, found) {
        ("cprofile", _) => return cprofile(config, dir, out, py),
        ("py-spy", Some(found)) => found,
        // On macOS py-spy samples only as root, which a run from the IDE isn't.
        (_, Some(found)) if !cfg!(target_os = "macos") => found,
        ("py-spy", None) => return missing_python_tool("py-spy", PY_SPY_HOME, dir, &py),
        _ => return cprofile(config, dir, out, py),
    };
    let mut args = vec![
        s("record"),
        s("--format"),
        s("raw"),
        s("--function"),
        s("--subprocesses"),
        s("-o"),
        path(&out.join("profile.txt")),
        s("--"),
    ];
    args.extend(py.interpreter.iter().cloned());
    args.extend(py.target.iter().cloned());
    let launch = RunConfig { command: path(&py_spy), args, ..config.clone() };
    let spec = ProfileSpec::Folded {
        profiler: s("py-spy"),
        dir: out.to_path_buf().into(),
        ext: s("txt"),
        base: dir.to_path_buf().into(),
        jvm_root: None,
        mode: ProfileMode::Cpu,
    };
    ready("py-spy", launch, spec)
}

/// Whether the run's interpreter (`uv run python`, a virtualenv's) can import yappi. A probe
/// that takes longer than `PROBE_SECS` (a project manager syncing its environment) counts as no.
fn has_yappi(config: &RunConfig, dir: &Path, py: &wrap::PythonCommand) -> bool {
    const PROBE_SECS: u64 = 20;
    let Some((command, args)) = py.interpreter.split_first() else { return false };
    let Ok(mut child) = ide_core::process::prepare_tool(Command::new(command).current_dir(dir).envs(&config.env), None)
        .args(args)
        .args(["-c", "import yappi"])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
    else {
        return false;
    };
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(PROBE_SECS);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return status.success(),
            Ok(None) if std::time::Instant::now() < deadline => {
                std::thread::sleep(std::time::Duration::from_millis(20))
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return false;
            }
        }
    }
}

/// Profiling needs `tool`, which `pip install` puts into the interpreter's environment;
/// where a project manager (uv, poetry) owns the environment the user adds it there.
fn missing_python_tool(tool: &str, homepage: &str, dir: &Path, py: &wrap::PythonCommand) -> ProfilePrepared {
    let install = py.manager.is_none().then(|| {
        let mut argv = py.interpreter.clone();
        argv.extend([s("-m"), s("pip"), s("install"), s(tool)]);
        let (command, args) = argv.split_first().map(|(c, a)| (c.clone(), a.to_vec())).unwrap_or_default();
        ProfilerInstall { command, args, cwd: Some(dir.to_path_buf().into()) }
    });
    ProfilePrepared::MissingTool {
        tool: s(tool),
        message: format!("Profiling Python with {tool} needs {tool}."),
        install,
        homepage: Some(homepage.into()),
    }
}

/// Runs the program with memray tracking its allocations, through the same launcher as cProfile.
fn memray(config: &RunConfig, dir: &Path, out: &Path, py: wrap::PythonCommand) -> ProfilePrepared {
    if cfg!(windows) {
        return unsupported("Python allocation profiling needs memray, which does not run on Windows.");
    }
    if py.target.is_empty() {
        return unsupported("Profiling needs a Python script or module to run.");
    }
    if config.extras.target.is_some() {
        return unsupported("Python allocation profiling runs on this machine only, not on a run target.");
    }
    // memray allows one tracker per process, and pytest-memray would start a second one.
    if py.target.iter().any(|a| a == "--memray") {
        return unsupported("Remove --memray from the pytest arguments to profile allocations.");
    }
    let with =
        |extra: &[&str]| -> Vec<String> { py.interpreter.iter().cloned().chain(extra.iter().map(|e| s(e))).collect() };
    if !wrap::probe(&with(&["-E", "-c", &format!("{WITHOUT_CWD}import memray")]), dir, config) {
        let mut argv = match py.manager.as_deref() {
            Some("uv") => vec![s("uv"), s("add"), s("--dev"), s("memray")],
            Some("poetry") => vec![s("poetry"), s("add"), s("--group"), s("dev"), s("memray")],
            Some("pdm") => vec![s("pdm"), s("add"), s("-d"), s("memray")],
            _ => with(&["-m", "pip", "install", "memray"]),
        };
        let command = argv.remove(0);
        return ProfilePrepared::MissingTool {
            tool: s("memray"),
            message: s("Profiling Python allocations needs memray in the project's interpreter."),
            install: Some(ProfilerInstall { command, args: argv, cwd: Some(dir.to_path_buf().into()) }),
            homepage: Some(MEMRAY_HOME.into()),
        };
    }
    // The report is read later by this process, whose PATH may lack `uv` or the interpreter.
    let search = wrap::search_path_in(config, dir);
    let mut interpreter = py.interpreter.clone();
    if let Some(program) = interpreter.first_mut()
        && Path::new(program.as_str()).components().count() == 1
        && let Some(found) = ide_core::process::find_executable(program, &search)
    {
        *program = path(&found);
    }
    let mut env = config.env.clone();
    env.entry(s("PATH")).or_insert_with(|| search.to_string_lossy().into_owned());
    let spec =
        ProfileSpec::Memray { python: interpreter, dir: out.to_path_buf().into(), root: dir.to_path_buf().into(), env };
    match python_launcher(config, dir, out, py, "memray", "memray") {
        ProfilePrepared::Ready { profiler, launch, .. } => ProfilePrepared::Ready { profiler, launch, spec },
        other => other,
    }
}

/// Runs the script, module or `-c` code under cProfile with the configuration's own interpreter
/// (`uv run python`, a virtualenv's) through `python_profile.py`, written to `out`.
/// `python -m cProfile` would end every run with exit code 0, take no `-c` and not run a
/// module as `__main__`. The profile is written when the program ends, also when Stop
/// interrupts it.
fn cprofile(config: &RunConfig, dir: &Path, out: &Path, py: wrap::PythonCommand) -> ProfilePrepared {
    python_launcher(config, dir, out, py, "cprofile", "cProfile")
}

fn python_launcher(
    config: &RunConfig,
    dir: &Path,
    out: &Path,
    py: wrap::PythonCommand,
    mode: &str,
    profiler: &str,
) -> ProfilePrepared {
    let launcher = out.join("python_profile.py");
    if let Err(e) = std::fs::write(&launcher, PYTHON_LAUNCHER) {
        return unsupported(format!("Cannot write {}: {e}", launcher.display()));
    }
    let mut argv = py.interpreter;
    argv.extend([path(&launcher), s(mode), path(out)]);
    let mut launch = config.clone();
    // Stop on Windows ends the process tree at once; the configuration's stop command
    // runs first, and the launcher saves the profile when the command opens its pipe.
    if cfg!(windows) && launch.extras.stop_command.is_none() {
        let pipe = stop_pipe(out);
        launch.extras.stop_command = Some(format!("type nul > \"{pipe}\""));
        argv.extend([s("--stop"), pipe]);
    }
    argv.extend(py.target);
    (launch.command, launch.args) = argv.split_first().map(|(c, a)| (c.clone(), a.to_vec())).unwrap_or_default();
    let spec = ProfileSpec::PythonRun {
        profiler: s(profiler),
        dir: out.to_path_buf().into(),
        root: dir.to_path_buf().into(),
        thread: None,
    };
    ready(profiler, launch, spec)
}

/// The named pipe a Windows Profile run waits on for Stop, one per profile directory.
fn stop_pipe(out: &Path) -> String {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    out.hash(&mut hasher);
    format!(r"\\.\pipe\openidea-profile-{:016x}", hasher.finish())
}

/// `libasyncProfiler.{so,dylib}` from `ASYNC_PROFILER_HOME` or next to `asprof` on the search path.
fn async_profiler_lib(config: &RunConfig) -> Option<PathBuf> {
    let lib = if cfg!(target_os = "macos") { "libasyncProfiler.dylib" } else { "libasyncProfiler.so" };
    let mut homes: Vec<PathBuf> = Vec::new();
    if let Some(h) =
        config.env.get("ASYNC_PROFILER_HOME").cloned().or_else(|| std::env::var("ASYNC_PROFILER_HOME").ok())
    {
        homes.push(h.into());
    }
    if let Some(asprof) = ide_core::process::find_executable("asprof", &wrap::search_path(config)) {
        let real = std::fs::canonicalize(&asprof).unwrap_or(asprof);
        if let Some(home) = real.parent().and_then(Path::parent) {
            homes.push(home.to_path_buf());
        }
    }
    homes.into_iter().map(|h| h.join("lib").join(lib)).find(|p| p.is_file())
}

/// async-profiler's `live` option needs JDK 11+. An unreadable version does not stop the run.
/// Only an absolute launcher is checked: a bare `java` is resolved to the project's JDK at
/// launch, which need not be the first `java` on the search path.
fn live_objects_jdk_too_old(config: &RunConfig) -> Option<ProfilePrepared> {
    let command = Path::new(&config.command);
    if !command.is_absolute() {
        return None;
    }
    let version = ide_run::java_cmdline::java_feature_version(command)?;
    (version < 11).then(|| {
        unsupported(format!("Profiling live objects needs JDK 11 or newer; '{}' runs JDK {version}.", config.name))
    })
}

/// JVM programs: async-profiler where it is installed (macOS, Linux), else Java Flight Recorder,
/// which every JDK since 8u262 has. Live objects need async-profiler.
fn jvm(root: &Path, config: &RunConfig, dir: &Path, out: &Path, mode: ProfileMode) -> ProfilePrepared {
    if mode == ProfileMode::LiveObjects {
        if cfg!(windows) {
            return unsupported("Profiling live objects needs async-profiler, which does not run on Windows.");
        }
        if let Some(refusal) = live_objects_jdk_too_old(config) {
            return refusal;
        }
    }
    let lib = if cfg!(windows) { None } else { async_profiler_lib(config) };
    match lib {
        Some(lib) => async_profiler(root, config, dir, out, mode, &lib),
        None if mode != ProfileMode::LiveObjects => jfr(root, config, out, mode),
        None => ProfilePrepared::MissingTool {
            tool: s("async-profiler"),
            message: s(
                "Profiling live objects needs async-profiler: unpack a release and put its bin/asprof on the PATH (or set ASYNC_PROFILER_HOME).",
            ),
            install: None,
            homepage: Some(ASYNC_PROFILER_HOME.into()),
        },
    }
}

/// Starts a flight recording with the JDK's `profile` settings (CPU samples every 10 ms, allocation
/// samples) that the JVM writes into `out` when it exits. The option goes on the command line, not
/// into `JAVA_TOOL_OPTIONS`, so JVMs the program starts don't write over the recording.
fn jfr(root: &Path, config: &RunConfig, out: &Path, mode: ProfileMode) -> ProfilePrepared {
    let file = out.join("recording.jfr");
    let file_name = path(&file);
    // The option is split at commas.
    if file_name.contains(',') {
        return unsupported(format!("Java Flight Recorder cannot write to a path with a comma: {file_name}"));
    }
    let mut launch = config.clone();
    let options = [
        format!(
            "-XX:StartFlightRecording=name={},settings=profile,dumponexit=true,filename={file_name}",
            crate::jfr_dump::RECORDING_NAME
        ),
        // The default 64 frames cut deep stacks short, and a cut stack has no root.
        s("-XX:FlightRecorderOptions=stackdepth=512"),
    ];
    ide_run::java_agent::add_to_args(&mut launch.args, &options);
    let spec = ProfileSpec::Jfr { dir: out.to_path_buf().into(), root: root.to_path_buf().into(), mode };
    ready("JFR", launch, spec)
}

/// Gradle builds: the JVMs of the `JavaExec` tasks the build runs (`run`, `bootRun`, Loom's
/// `runClient`) record with Java Flight Recorder through an init script, each into
/// `<task path>.jfr` beside the others; the profile merges them. Gradle's own JVMs (the daemon,
/// the wrapper) and `Test` tasks are not recorded.
fn gradle(root: &Path, config: &RunConfig, out: &Path, mode: ProfileMode) -> ProfilePrepared {
    if mode == ProfileMode::LiveObjects {
        return unsupported("Profiling live objects of a Gradle build is not supported.");
    }
    let dir = path(out);
    // The recording option is split at commas.
    if dir.contains(',') {
        return unsupported(format!("Java Flight Recorder cannot write to a path with a comma: {dir}"));
    }
    let script = out.join("jfr.init.gradle");
    if let Err(e) = std::fs::create_dir_all(out).and_then(|()| std::fs::write(&script, gradle_jfr_script(out))) {
        return unsupported(format!("Cannot write the Gradle init script for Java Flight Recorder: {e}"));
    }
    let mut launch = config.clone();
    launch.args.splice(0..0, [s("--init-script"), path(&script)]);
    let spec = ProfileSpec::Jfr { dir: out.to_path_buf().into(), root: root.to_path_buf().into(), mode };
    ready("JFR", launch, spec)
}

/// The init script adding the recording to every `JavaExec` task: the file is named by the
/// task's path (`:app:run` → `app_run.jfr`), so tasks of one build don't write over each other.
fn gradle_jfr_script(out: &Path) -> String {
    use ide_run::gradle_jvm::{groovy_string, java_exec_script};
    let recording = format!(
        "-XX:StartFlightRecording=name={},settings=profile,dumponexit=true,filename={}",
        crate::jfr_dump::RECORDING_NAME,
        path(&out.join("")),
    );
    let action = format!(
        "t.jvmArgs([{} + t.path.substring(1).replace(':', '_') + '.jfr', {}])",
        groovy_string(&recording),
        groovy_string("-XX:FlightRecorderOptions=stackdepth=512"),
    );
    java_exec_script("Java Flight Recorder for the profiled run.", &action)
}

fn async_profiler(
    root: &Path,
    config: &RunConfig,
    dir: &Path,
    out: &Path,
    mode: ProfileMode,
    lib: &Path,
) -> ProfilePrepared {
    let mut launch = config.clone();
    let file = out.join("profile-%p.collapsed");
    // One event per run: async-profiler cannot combine `cpu` with `alloc` in collapsed output.
    let event = match mode {
        ProfileMode::Cpu => "cpu",
        ProfileMode::Allocations => "alloc,total",
        ProfileMode::LiveObjects => "alloc,live",
    };
    let agent = format!("-agentpath:{}=start,event={event},collapsed,file={}", path(lib), path(&file));
    if mode == ProfileMode::LiveObjects {
        // The IDE reaches the running JVM through its attach listener, never by SIGQUIT.
        let jvm_args = format!("{} {}", env_base(config, "JAVA_TOOL_OPTIONS"), config.args.join(" "));
        if ide_jvm_attach::wants_listener_flag(&jvm_args) {
            append_env(&mut launch, "JAVA_TOOL_OPTIONS", ide_jvm_attach::START_LISTENER_FLAG);
        }
    }
    append_env(&mut launch, "JAVA_TOOL_OPTIONS", &quote_opt(&agent));
    let spec = ProfileSpec::Folded {
        profiler: s("async-profiler"),
        dir: out.to_path_buf().into(),
        ext: s("collapsed"),
        base: dir.to_path_buf().into(),
        jvm_root: Some(root.to_path_buf().into()),
        mode,
    };
    ready("async-profiler", launch, spec)
}

fn perf(config: &RunConfig) -> Result<PathBuf, Box<ProfilePrepared>> {
    if !cfg!(target_os = "linux") {
        return Err(Box::new(unsupported(
            "Native programs are profiled with Linux perf; on this system there is no sampling profiler OpenIDEA can drive without root.",
        )));
    }
    ide_core::process::find_executable("perf", &wrap::search_path(config)).ok_or_else(|| {
        Box::new(ProfilePrepared::MissingTool {
            tool: s("perf"),
            message: s("Profiling native programs needs perf (linux-tools / linux-perf package)."),
            install: None,
            homepage: Some(s("https://perfwiki.github.io/main/")),
        })
    })
}

fn record_args(data: &Path) -> Vec<String> {
    vec![s("record"), s("-F"), s("999"), s("-g"), s("-o"), path(data)]
}

fn perf_spec(perf: &Path, data: PathBuf, dir: &Path, config: &RunConfig) -> ProfileSpec {
    ProfileSpec::Perf { perf: path(perf), data: data.into(), cwd: dir.to_path_buf().into(), env: config.env.clone() }
}

fn native(config: &RunConfig, dir: &Path, out: &Path) -> ProfilePrepared {
    let perf = match perf(config) {
        Ok(p) => p,
        Err(e) => return *e,
    };
    let data = out.join("perf.data");
    let mut args = record_args(&data);
    args.push(s("--"));
    args.push(config.command.clone());
    args.extend(config.args.iter().cloned());
    let launch = RunConfig { command: path(&perf), args, ..config.clone() };
    ready("perf", launch, perf_spec(&perf, data, dir, config))
}

fn cargo(config: &RunConfig, dir: &Path, out: &Path) -> ProfilePrepared {
    let toolchain = config.args.iter().take_while(|a| a.starts_with('+')).count();
    if config.args.get(toolchain).map(String::as_str) != Some("run") {
        return unsupported("Profiling runs `cargo run` configurations.");
    }
    let perf = match perf(config) {
        Ok(p) => p,
        Err(e) => return *e,
    };
    let data = out.join("perf.data");
    // Only the program runs under perf (not the build): perf becomes cargo's target runner.
    let runner: Vec<String> =
        std::iter::once(path(&perf)).chain(record_args(&data)).chain(std::iter::once(s("--"))).collect();
    let toml = runner.iter().map(|a| format!("'{}'", a.replace('\'', ""))).collect::<Vec<_>>().join(",");
    let mut args: Vec<String> = config.args[..toolchain].to_vec();
    args.push(s("--config"));
    args.push(format!("target.'cfg(all())'.runner=[{toml}]"));
    args.extend(config.args[toolchain..].iter().cloned());
    let launch = RunConfig { args, ..config.clone() };
    ready("perf", launch, perf_spec(&perf, data, dir, config))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    #[test]
    fn dotnet_trace_needs_the_profiles_of_9_0_661903() {
        for (version, ok) in [
            ("10.0.750501+ad724c4b85e7ae775e42f393c6e95a7557a57954", true),
            ("9.0.661903", true),
            ("9.0.652701", false),
            ("8.0.547301+abc", false),
            ("10.0.0-preview.1", true),
        ] {
            assert_eq!(dotnet_trace_supported(version), ok, "{version}");
        }
    }

    fn cfg(kind: &str, command: &str, args: &[&str]) -> RunConfig {
        RunConfig {
            id: "t".into(),
            name: "t".into(),
            kind: kind.into(),
            command: command.into(),
            args: args.iter().map(|s| s.to_string()).collect(),
            cwd: None,
            env: BTreeMap::new(),
            detected: true,
            is_test: false,
            debug_adapter: None,
            allow_parallel: false,
            extras: Default::default(),
        }
    }

    #[test]
    fn node_runs_with_cpu_prof() {
        let dir = tempfile::tempdir().unwrap();
        let mut c = cfg("node", "node", &["index.js"]);
        c.env.insert("NODE_OPTIONS".into(), "--max-old-space-size=4096".into());
        match prepare(dir.path(), &c, dir.path(), ProfileMode::Cpu, "auto") {
            ProfilePrepared::Ready { launch, spec, .. } => {
                let opts = &launch.env["NODE_OPTIONS"];
                assert!(opts.starts_with("--max-old-space-size=4096 --cpu-prof --cpu-prof-dir="));
                assert_eq!(launch.args, ["index.js"]);
                assert!(matches!(spec, ProfileSpec::CpuProfiles { .. }));
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn python_uses_py_spy_or_asks_for_it() {
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join("venv/bin");
        std::fs::create_dir_all(&bin).unwrap();
        let python = bin.join("python");
        std::fs::write(&python, "").unwrap();
        let mut c = cfg("python", &python.to_string_lossy(), &["main.py"]);
        c.env.insert("PATH".into(), dir.path().join("nothing").to_string_lossy().into_owned());
        match prepare(dir.path(), &c, dir.path(), ProfileMode::Cpu, "py-spy") {
            ProfilePrepared::MissingTool { tool, install: Some(i), .. } => {
                assert_eq!(tool, "py-spy");
                assert_eq!(i.args, ["-m", "pip", "install", "py-spy"]);
            }
            other => panic!("{other:?}"),
        }
        let spy = bin.join(if cfg!(windows) { "py-spy.exe" } else { "py-spy" });
        std::fs::write(&spy, "").unwrap();
        match prepare(dir.path(), &c, dir.path(), ProfileMode::Cpu, "py-spy") {
            ProfilePrepared::Ready { launch, .. } => {
                assert_eq!(launch.command, spy.to_string_lossy());
                assert_eq!(&launch.args[..4], ["record", "--format", "raw", "--function"]);
                let dash = launch.args.iter().position(|a| a == "--").unwrap();
                assert_eq!(&launch.args[dash + 1..], [python.to_string_lossy().as_ref(), "main.py"]);
            }
            other => panic!("{other:?}"),
        }
    }

    /// The profiler `setting` picks for `c`, and the launch.
    fn python_plan(c: &RunConfig, dir: &Path, setting: &str) -> (String, RunConfig, ProfileSpec) {
        match prepare(dir, c, dir, ProfileMode::Cpu, setting) {
            ProfilePrepared::Ready { profiler, launch, spec } => (profiler, *launch, spec),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn python_runs_under_cprofile_unless_py_spy_can_sample() {
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join("venv/bin");
        std::fs::create_dir_all(&bin).unwrap();
        let python = bin.join("python").to_string_lossy().into_owned();
        std::fs::write(&python, "").unwrap();
        let mut c = cfg("python", &python, &["-X", "utf8", "main.py", "--fast"]);
        c.env.insert("PATH".into(), dir.path().join("nothing").to_string_lossy().into_owned());
        // Nothing installed: cProfile, whatever the platform.
        let (profiler, launch, spec) = python_plan(&c, dir.path(), "auto");
        assert_eq!(profiler, "cProfile");
        assert_eq!(launch.command, python);
        assert_eq!(
            launch.args,
            [v(&["-X", "utf8"]), launcher_args(dir.path(), "cprofile"), v(&["main.py", "--fast"])].concat()
        );
        assert_eq!(std::fs::read_to_string(dir.path().join("python_profile.py")).unwrap(), PYTHON_LAUNCHER);
        let (out, root) = (dir.path().to_path_buf().into(), dir.path().to_path_buf().into());
        assert_eq!(spec, ProfileSpec::PythonRun { profiler: "cProfile".into(), dir: out, root, thread: None });
        assert_eq!(launch.extras.stop_command.is_some(), cfg!(windows));

        // py-spy installed: Automatic takes it except on macOS, where it would need root.
        std::fs::write(bin.join(if cfg!(windows) { "py-spy.exe" } else { "py-spy" }), "").unwrap();
        let auto = if cfg!(target_os = "macos") { "cProfile" } else { "py-spy" };
        assert_eq!(python_plan(&c, dir.path(), "auto").0, auto);
        assert_eq!(python_plan(&c, dir.path(), "cprofile").0, "cProfile");
        assert_eq!(python_plan(&c, dir.path(), "py-spy").0, "py-spy");
    }

    #[test]
    fn choosing_yappi_without_it_offers_to_install_it() {
        let dir = tempfile::tempdir().unwrap();
        let python = dir.path().join("python").to_string_lossy().into_owned();
        std::fs::write(&python, "").unwrap();
        let c = cfg("python", &python, &["main.py"]);
        match prepare(dir.path(), &c, dir.path(), ProfileMode::Cpu, "yappi") {
            ProfilePrepared::MissingTool { tool, install: Some(i), .. } => {
                assert_eq!(tool, "yappi");
                assert_eq!((i.command, i.args), (python, v(&["-m", "pip", "install", "yappi"])));
            }
            other => panic!("{other:?}"),
        }
        // Under uv the project's manager owns the environment: no pip command.
        let uv = cfg("python", "uv", &["run", "python", "main.py"]);
        assert!(matches!(
            prepare(dir.path(), &uv, dir.path(), ProfileMode::Cpu, "yappi"),
            ProfilePrepared::MissingTool { install: None, .. }
        ));
    }

    #[test]
    fn cprofile_keeps_the_configurations_interpreter() {
        let dir = tempfile::tempdir().unwrap();
        let launch = |c: RunConfig| python_plan(&c, dir.path(), "cprofile").1;
        let profiled = launcher_args(dir.path(), "cprofile");

        let uv = launch(cfg("python", "uv", &["run", "--frozen", "python", "-m", "app.cli", "serve"]));
        assert_eq!(uv.command, "uv");
        assert_eq!(
            uv.args,
            [v(&["run", "--frozen", "python"]), profiled.clone(), v(&["-m", "app.cli", "serve"])].concat()
        );

        let bin = dir.path().join(".venv/bin");
        std::fs::create_dir_all(&bin).unwrap();
        let pytest = launch(cfg("pytest", &bin.join("pytest").to_string_lossy(), &["tests", "-k", "slow"]));
        assert!(Path::new(&pytest.command).starts_with(&bin), "{}", pytest.command);
        assert_eq!(pytest.args, [profiled.clone(), v(&["-m", "pytest", "tests", "-k", "slow"])].concat());

        // `-c` code is what runs, not an interpreter option.
        let code = launch(cfg("python", "python3", &["-u", "-c", "print(1)", "x"]));
        assert_eq!(code.args, [v(&["-u"]), profiled, v(&["-c", "print(1)", "x"])].concat());
    }

    #[test]
    fn python_allocations_use_memray() {
        let dir = tempfile::tempdir().unwrap();
        let plan = |c: &RunConfig, mode| prepare(dir.path(), c, dir.path(), mode, "auto");
        let missing = dir.path().join("venv/bin/python").to_string_lossy().into_owned();
        let c = cfg("python", &missing, &["main.py"]);
        assert!(matches!(plan(&c, ProfileMode::LiveObjects), ProfilePrepared::Unsupported { .. }));
        assert!(matches!(
            plan(&cfg("node", "node", &["a.js"]), ProfileMode::Allocations),
            ProfilePrepared::Unsupported { .. }
        ));
        match plan(&c, ProfileMode::Allocations) {
            ProfilePrepared::Unsupported { reason } if cfg!(windows) => assert!(reason.contains("Windows"), "{reason}"),
            // No such interpreter: it cannot import memray, so the notice offers pip.
            ProfilePrepared::MissingTool { tool, install: Some(i), .. } => {
                assert_eq!((tool.as_str(), i.command.as_str()), ("memray", missing.as_str()));
                assert_eq!(i.args, ["-m", "pip", "install", "memray"]);
            }
            other => panic!("{other:?}"),
        }
        if cfg!(windows) {
            return;
        }
        // A run target, or pytest-memray already tracking: refused before anything is probed.
        let mut remote = c.clone();
        remote.extras.target = Some("ssh:prod".into());
        assert!(matches!(plan(&remote, ProfileMode::Allocations), ProfilePrepared::Unsupported { .. }));
        let tracked = cfg("pytest", "pytest", &["--memray", "tests"]);
        assert!(matches!(plan(&tracked, ProfileMode::Allocations), ProfilePrepared::Unsupported { .. }));
        // No script to run.
        assert!(matches!(
            plan(&cfg("python", "python3", &[]), ProfileMode::Allocations),
            ProfilePrepared::Unsupported { .. }
        ));
    }

    fn v(args: &[&str]) -> Vec<String> {
        args.iter().map(|a| s(a)).collect()
    }

    /// `python_profile.py <mode> <out> [--stop <pipe>]`, as the launch passes them.
    fn launcher_args(out: &Path, mode: &str) -> Vec<String> {
        let mut args = vec![path(&out.join("python_profile.py")), s(mode), path(out)];
        if cfg!(windows) {
            args.extend([s("--stop"), stop_pipe(out)]);
        }
        args
    }

    #[test]
    fn jvm_without_async_profiler_records_with_jfr() {
        let dir = tempfile::tempdir().unwrap();
        let mut c = cfg("application", "java", &["-Xmx1g", "-cp", "${classpath}", "com.x.App", "-v"]);
        c.env.insert("PATH".into(), dir.path().to_string_lossy().into_owned());
        c.env.insert("ASYNC_PROFILER_HOME".into(), dir.path().join("none").to_string_lossy().into_owned());
        for mode in [ProfileMode::Cpu, ProfileMode::Allocations] {
            match prepare(dir.path(), &c, dir.path(), mode, "auto") {
                ProfilePrepared::Ready { profiler, launch, spec } => {
                    assert_eq!(profiler, "JFR");
                    let file = dir.path().join("recording.jfr");
                    let recording = format!(
                        "-XX:StartFlightRecording=name=openidea,settings=profile,dumponexit=true,filename={}",
                        file.display()
                    );
                    // VM options, then the program's own: the recording goes before the main class.
                    assert_eq!(
                        launch.args,
                        v(&[
                            "-Xmx1g",
                            "-cp",
                            "${classpath}",
                            &recording,
                            "-XX:FlightRecorderOptions=stackdepth=512",
                            "com.x.App",
                            "-v"
                        ])
                    );
                    assert!(!launch.env.contains_key("JAVA_TOOL_OPTIONS"));
                    assert_eq!(
                        spec,
                        ProfileSpec::Jfr {
                            dir: dir.path().to_path_buf().into(),
                            root: dir.path().to_path_buf().into(),
                            mode
                        }
                    );
                }
                other => panic!("{other:?}"),
            }
        }
        let live = prepare(dir.path(), &c, dir.path(), ProfileMode::LiveObjects, "auto");
        if cfg!(windows) {
            assert!(matches!(live, ProfilePrepared::Unsupported { .. }), "{live:?}");
        } else {
            assert!(matches!(live, ProfilePrepared::MissingTool { install: None, .. }), "{live:?}");
        }
    }

    #[test]
    fn gradle_records_the_java_exec_tasks_with_jfr() {
        let dir = tempfile::tempdir().unwrap();
        let out = dir.path().join("profiles").join("1");
        let c = cfg("gradle", "/p/gradlew", &[":runClient", "--offline"]);
        for mode in [ProfileMode::Cpu, ProfileMode::Allocations] {
            let ProfilePrepared::Ready { profiler, launch, spec } = prepare(dir.path(), &c, &out, mode, "auto") else {
                panic!("not ready");
            };
            let script = out.join("jfr.init.gradle");
            assert_eq!(profiler, "JFR");
            assert_eq!(launch.args, v(&["--init-script", &script.to_string_lossy(), ":runClient", "--offline"]));
            assert!(!launch.env.contains_key("JAVA_TOOL_OPTIONS"));
            assert_eq!(spec, ProfileSpec::Jfr { dir: out.clone().into(), root: dir.path().to_path_buf().into(), mode });
            let text = std::fs::read_to_string(&script).unwrap();
            assert!(text.contains("each(p.tasks.withType(JavaExec))"), "{text}");
            assert!(!text.contains("withType(Test)"), "{text}");
            assert!(text.contains("t.path.substring(1).replace(':', '_') + '.jfr'"), "{text}");
            assert!(text.contains("'-XX:FlightRecorderOptions=stackdepth=512'"), "{text}");
        }
        // A Gradle command of another kind of configuration (`gradle build` typed as a shell command).
        let typed = cfg("shell", "gradle.bat", &["run"]);
        assert!(matches!(prepare(dir.path(), &typed, &out, ProfileMode::Cpu, "auto"), ProfilePrepared::Ready { .. }));
        let live = prepare(dir.path(), &c, &out, ProfileMode::LiveObjects, "auto");
        assert!(matches!(live, ProfilePrepared::Unsupported { .. }), "{live:?}");
        let comma = prepare(dir.path(), &c, &dir.path().join("a,b"), ProfileMode::Cpu, "auto");
        assert!(matches!(comma, ProfilePrepared::Unsupported { ref reason } if reason.contains("comma")), "{comma:?}");
    }

    #[test]
    fn gradle_jfr_script_names_each_recording_after_its_task() {
        let out = Path::new(r"C:\Users\me\it's\profiles\1");
        let text = gradle_jfr_script(out);
        let file_prefix = r"filename=C:\\Users\\me\\it\'s\\profiles\\1\\' + t.path";
        let file_prefix = if cfg!(windows) { file_prefix.to_owned() } else { file_prefix.replace(r"1\\'", r"1/'") };
        assert!(text.contains(&file_prefix), "{text}");
        assert!(text.contains("-XX:StartFlightRecording=name=openidea,settings=profile,dumponexit=true,"), "{text}");
    }

    #[test]
    fn jfr_refuses_a_recording_path_with_a_comma() {
        let dir = tempfile::tempdir().unwrap();
        let out = dir.path().join("a,b");
        let mut c = cfg("application", "java", &["com.x.App"]);
        c.env.insert("PATH".into(), dir.path().to_string_lossy().into_owned());
        c.env.insert("ASYNC_PROFILER_HOME".into(), dir.path().join("none").to_string_lossy().into_owned());
        let prepared = prepare(dir.path(), &c, &out, ProfileMode::Cpu, "auto");
        assert!(
            matches!(prepared, ProfilePrepared::Unsupported { ref reason } if reason.contains("comma")),
            "{prepared:?}"
        );
    }

    #[test]
    fn jvm_with_async_profiler_keeps_using_it() {
        if cfg!(windows) {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let mut c = cfg("application", "java", &["-cp", "${classpath}", "com.x.App"]);
        c.env.insert("PATH".into(), dir.path().to_string_lossy().into_owned());
        let home = fake_async_profiler(dir.path());
        c.env.insert("ASYNC_PROFILER_HOME".into(), home.to_string_lossy().into_owned());
        match prepare(dir.path(), &c, dir.path(), ProfileMode::Cpu, "auto") {
            ProfilePrepared::Ready { launch, spec, .. } => {
                let opts = &launch.env["JAVA_TOOL_OPTIONS"];
                assert!(opts.contains("=start,event=cpu,collapsed,file="));
                assert!(!opts.contains("StartAttachListener"));
                assert!(matches!(spec, ProfileSpec::Folded { mode: ProfileMode::Cpu, .. }));
            }
            other => panic!("{other:?}"),
        }
    }

    /// A JVM configuration whose async-profiler and `PATH` are both under `dir`.
    fn jvm_cfg(dir: &Path, command: &str, args: &[&str]) -> RunConfig {
        let mut c = cfg("application", command, args);
        c.env.insert("PATH".into(), dir.join("nothing").to_string_lossy().into_owned());
        c.env.insert("ASYNC_PROFILER_HOME".into(), fake_async_profiler(dir).to_string_lossy().into_owned());
        c.env.insert("JAVA_TOOL_OPTIONS".into(), "-Xmx2g".into());
        c
    }

    /// Creates `<dir>/ap/lib/libasyncProfiler.*` and returns the home directory.
    fn fake_async_profiler(dir: &Path) -> PathBuf {
        let home = dir.join("ap");
        let lib_dir = home.join("lib");
        std::fs::create_dir_all(&lib_dir).unwrap();
        let lib =
            lib_dir.join(if cfg!(target_os = "macos") { "libasyncProfiler.dylib" } else { "libasyncProfiler.so" });
        std::fs::write(lib, "").unwrap();
        home
    }

    fn ready_jvm(c: &RunConfig, dir: &Path, mode: ProfileMode) -> (RunConfig, ProfileSpec) {
        match prepare(dir, c, dir, mode, "auto") {
            ProfilePrepared::Ready { launch, spec, .. } => (*launch, spec),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn jvm_allocations_records_bytes() {
        if cfg!(windows) {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let c = jvm_cfg(dir.path(), "java", &["-cp", "${classpath}", "com.x.App"]);
        let (launch, spec) = ready_jvm(&c, dir.path(), ProfileMode::Allocations);
        let opts = &launch.env["JAVA_TOOL_OPTIONS"];
        assert!(opts.contains("=start,event=alloc,total,collapsed,file="), "{opts}");
        assert!(!opts.contains("StartAttachListener"), "{opts}");
        assert!(!opts.contains("alloc="), "{opts}");
        assert!(
            matches!(spec, ProfileSpec::Folded { mode: ProfileMode::Allocations, ref ext, .. } if ext == "collapsed")
        );
    }

    #[test]
    fn jvm_live_objects_starts_the_attach_listener() {
        if cfg!(windows) {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let c = jvm_cfg(dir.path(), "java", &["-cp", "${classpath}", "com.x.App"]);
        let (launch, spec) = ready_jvm(&c, dir.path(), ProfileMode::LiveObjects);
        let opts = &launch.env["JAVA_TOOL_OPTIONS"];
        assert!(opts.starts_with("-Xmx2g -XX:+StartAttachListener -agentpath:"), "{opts}");
        assert!(opts.contains("event=alloc,live,collapsed"), "{opts}");
        assert!(!opts.contains("total"), "{opts}");
        assert!(
            matches!(spec, ProfileSpec::Folded { mode: ProfileMode::LiveObjects, ref ext, .. } if ext == "collapsed")
        );
    }

    #[test]
    fn live_objects_keeps_user_attach_opt_out() {
        if cfg!(windows) {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let c = jvm_cfg(dir.path(), "java", &["-XX:+DisableAttachMechanism", "com.x.App"]);
        let (launch, _) = ready_jvm(&c, dir.path(), ProfileMode::LiveObjects);
        assert!(!launch.env["JAVA_TOOL_OPTIONS"].contains("StartAttachListener"));

        let mut c = jvm_cfg(dir.path(), "java", &["com.x.App"]);
        c.env.insert("JAVA_TOOL_OPTIONS".into(), "-XX:-StartAttachListener".into());
        let (launch, _) = ready_jvm(&c, dir.path(), ProfileMode::LiveObjects);
        let opts = &launch.env["JAVA_TOOL_OPTIONS"];
        assert!(opts.starts_with("-XX:-StartAttachListener -agentpath:"), "{opts}");
        assert!(!opts.contains("+StartAttachListener"), "{opts}");
    }

    #[test]
    fn live_objects_refuses_jdk8() {
        if cfg!(windows) {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let java = dir.path().join("jdk8/bin/java");
        std::fs::create_dir_all(java.parent().unwrap()).unwrap();
        std::fs::write(&java, "").unwrap();
        std::fs::write(dir.path().join("jdk8/release"), "JAVA_VERSION=\"1.8.0_512\"\n").unwrap();
        // No async-profiler is installed: the refusal does not depend on it.
        let mut c = cfg("application", &java.to_string_lossy(), &["com.x.App"]);
        c.env.insert("PATH".into(), dir.path().join("nothing").to_string_lossy().into_owned());
        c.env.insert("ASYNC_PROFILER_HOME".into(), dir.path().join("none").to_string_lossy().into_owned());
        match prepare(dir.path(), &c, dir.path(), ProfileMode::LiveObjects, "auto") {
            ProfilePrepared::Unsupported { reason } => assert!(reason.contains("JDK 11"), "{reason}"),
            other => panic!("{other:?}"),
        }
        // Allocations do not need the attach listener, so JDK 8 is fine.
        assert!(matches!(
            prepare(dir.path(), &c, dir.path(), ProfileMode::Allocations, "auto"),
            ProfilePrepared::Ready { .. }
        ));

        std::fs::write(dir.path().join("jdk8/release"), "JAVA_VERSION=\"11.0.29\"\n").unwrap();
        c.env.insert("ASYNC_PROFILER_HOME".into(), fake_async_profiler(dir.path()).to_string_lossy().into_owned());
        assert!(matches!(
            prepare(dir.path(), &c, dir.path(), ProfileMode::LiveObjects, "auto"),
            ProfilePrepared::Ready { .. }
        ));
    }

    #[test]
    fn live_objects_runs_a_bare_java_command_whatever_jdk_is_on_the_path() {
        if cfg!(windows) {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join("jdk8/bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::write(bin.join("java"), "").unwrap();
        std::fs::write(dir.path().join("jdk8/release"), "JAVA_VERSION=\"1.8.0_512\"\n").unwrap();
        // The launcher picks the project's JDK, not the first `java` on the search path.
        let mut c = cfg("application", "java", &["com.x.App"]);
        c.env.insert("PATH".into(), bin.to_string_lossy().into_owned());
        c.env.insert("ASYNC_PROFILER_HOME".into(), fake_async_profiler(dir.path()).to_string_lossy().into_owned());
        let prepared = prepare(dir.path(), &c, dir.path(), ProfileMode::LiveObjects, "auto");
        assert!(matches!(prepared, ProfilePrepared::Ready { .. }), "{prepared:?}");
    }

    #[test]
    fn allocation_modes_need_a_jvm() {
        let dir = tempfile::tempdir().unwrap();
        let c = cfg("node", "node", &["index.js"]);
        for mode in [ProfileMode::Allocations, ProfileMode::LiveObjects] {
            match prepare(dir.path(), &c, dir.path(), mode, "auto") {
                ProfilePrepared::Unsupported { reason } => assert!(reason.contains("JVM"), "{reason}"),
                other => panic!("{other:?}"),
            }
        }
        assert!(matches!(prepare(dir.path(), &c, dir.path(), ProfileMode::Cpu, "auto"), ProfilePrepared::Ready { .. }));
    }

    #[test]
    fn cargo_and_unknown() {
        let dir = tempfile::tempdir().unwrap();
        assert!(matches!(
            prepare(dir.path(), &cfg("cargo", "cargo", &["test"]), dir.path(), ProfileMode::Cpu, "auto"),
            ProfilePrepared::Unsupported { .. }
        ));
        assert!(matches!(
            prepare(dir.path(), &cfg("make", "make", &[]), dir.path(), ProfileMode::Cpu, "auto"),
            ProfilePrepared::Unsupported { .. }
        ));
        if !cfg!(target_os = "linux") {
            assert!(matches!(
                prepare(dir.path(), &cfg("cargo", "cargo", &["run"]), dir.path(), ProfileMode::Cpu, "auto"),
                ProfilePrepared::Unsupported { .. }
            ));
        }
    }
}
