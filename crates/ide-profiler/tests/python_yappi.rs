//! Profiling Python under yappi with real interpreters: threads, thread pools, asyncio, exit
//! codes, Stop, virtualenvs and `uv`. Tests that need yappi use `YAPPI_PYTHON` (an interpreter
//! that imports it) or `python3` when that can; without one they return early. CI installs yappi.

use ide_profiler::{Profile, ProfileMode, ProfilePrepared, ProfileSpec, collect, prepare};
use ide_run::RunConfig;
use std::collections::BTreeMap;
use std::io::{BufRead, BufReader};
use std::path::Path;
use std::process::{Command, Stdio};

fn runs(python: &str, code: &str) -> bool {
    Command::new(python).args(["-c", code]).output().is_ok_and(|o| o.status.success())
}

/// An interpreter that imports yappi.
fn yappi_python() -> Option<String> {
    let name =
        std::env::var("YAPPI_PYTHON").unwrap_or_else(|_| (if cfg!(windows) { "python" } else { "python3" }).into());
    runs(&name, "import yappi").then_some(name)
}

fn config(python: &str, cwd: &Path, args: &[&str]) -> RunConfig {
    RunConfig {
        id: "y".into(),
        name: "yappi_run".into(),
        kind: "python".into(),
        command: python.into(),
        args: args.iter().map(|a| a.to_string()).collect(),
        cwd: Some(cwd.to_path_buf().into()),
        env: BTreeMap::new(),
        detected: false,
        is_test: false,
        debug_adapter: None,
        allow_parallel: false,
        extras: Default::default(),
    }
}

fn prepared(c: &RunConfig, cwd: &Path, out: &Path, setting: &str) -> ProfilePrepared {
    prepare(cwd, c, out, ProfileMode::Cpu, setting)
}

/// The yappi launch for `args` and where its profile goes.
fn plan(python: &str, cwd: &Path, args: &[&str], out: &Path) -> (Command, ProfileSpec) {
    let ProfilePrepared::Ready { profiler, launch, spec } = prepared(&config(python, cwd, args), cwd, out, "auto")
    else {
        panic!("not ready");
    };
    assert_eq!(profiler, "yappi");
    let mut cmd = Command::new(&launch.command);
    cmd.args(&launch.args).current_dir(cwd).stdout(Stdio::piped());
    (cmd, spec)
}

fn thread_spec(spec: &ProfileSpec, id: u32) -> ProfileSpec {
    let ProfileSpec::PythonRun { profiler, dir, root, .. } = spec else { panic!("not a Python run") };
    ProfileSpec::PythonRun { profiler: profiler.clone(), dir: dir.clone(), root: root.clone(), thread: Some(id) }
}

fn method<'a>(p: &'a Profile, name: &str) -> Option<&'a ide_profiler::MethodStat> {
    p.methods.iter().find(|m| p.frames[m.frame as usize].name.contains(name))
}

fn finish(mut child: std::process::Child) -> std::process::ExitStatus {
    for _ in 0..600 {
        if let Some(status) = child.try_wait().unwrap() {
            return status;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    child.kill().unwrap();
    panic!("the profiled run did not end");
}

fn write(dir: &Path, name: &str, text: &str) {
    std::fs::write(dir.join(name), text).unwrap();
}

const THREADS: &str = "import threading, time\nfrom concurrent.futures import ThreadPoolExecutor\n\ndef in_thread():\n    time.sleep(0.05)\n\ndef in_pool(i):\n    time.sleep(0.02)\n\ndef main_work():\n    sum(range(1000))\n\nt = threading.Thread(target=in_thread, name='worker')\nt.start()\nwith ThreadPoolExecutor(2) as pool:\n    list(pool.map(in_pool, range(4)))\nt.join()\nmain_work()\n";

#[test]
fn threads_and_thread_pools_are_listed_and_selectable() {
    let Some(python) = yappi_python() else { return };
    let project = tempfile::tempdir().unwrap();
    write(project.path(), "threads.py", THREADS);
    let out = tempfile::tempdir().unwrap();
    let (mut cmd, spec) = plan(&python, project.path(), &["threads.py"], out.path());
    assert!(finish(cmd.spawn().unwrap()).success());
    let all = collect(&spec).unwrap();
    assert_eq!(all.profiler, "yappi");
    let names: Vec<&str> = all.threads.iter().map(|t| t.name.as_str()).collect();
    for expected in ["MainThread", "worker", "ThreadPoolExecutor-0_0"] {
        assert!(names.contains(&expected), "{names:?}");
    }
    // Merged: every thread's functions, with call counts.
    assert_eq!(method(&all, "in_pool").unwrap().calls, Some(4.0));
    assert!(method(&all, "in_thread").is_some() && method(&all, "main_work").is_some());
    // Busiest first.
    assert!(all.threads.windows(2).all(|w| w[0].total >= w[1].total));
    // One thread shows only its own functions.
    let worker = all.threads.iter().find(|t| t.name == "worker").unwrap();
    let w = collect(&thread_spec(&spec, worker.id)).unwrap();
    assert!(method(&w, "in_thread").is_some());
    assert!(method(&w, "in_pool").is_none() && method(&w, "main_work").is_none());
    assert_eq!(w.threads, all.threads, "the selector lists every thread whichever is shown");
    let main = all.threads.iter().find(|t| t.name == "MainThread").unwrap();
    let m = collect(&thread_spec(&spec, main.id)).unwrap();
    assert!(method(&m, "main_work").is_some() && method(&m, "in_thread").is_none());
}

#[test]
fn a_coroutines_time_includes_its_awaits() {
    let Some(python) = yappi_python() else { return };
    let project = tempfile::tempdir().unwrap();
    write(
        project.path(),
        "aio.py",
        "import asyncio\n\nasync def nap():\n    await asyncio.sleep(0.1)\n\nasync def main():\n    await asyncio.gather(nap(), nap())\n\nasyncio.run(main())\n",
    );
    let out = tempfile::tempdir().unwrap();
    let (mut cmd, spec) = plan(&python, project.path(), &["aio.py"], out.path());
    assert!(finish(cmd.spawn().unwrap()).success());
    let p = collect(&spec).unwrap();
    let nap = method(&p, "nap").unwrap();
    assert_eq!(nap.calls, Some(2.0));
    // Two naps of 0.1 s, unit ms: cProfile would charge only the time between awaits.
    assert!(nap.total >= 180.0, "{}", nap.total);
}

#[test]
fn exit_codes_c_code_and_modules_are_kept() {
    let Some(python) = yappi_python() else { return };
    let project = tempfile::tempdir().unwrap();
    let out = tempfile::tempdir().unwrap();
    let (mut cmd, spec) = plan(
        &python,
        project.path(),
        &["-c", "import sys\ndef work(): return sum(range(9))\nwork()\nsys.exit(3)"],
        out.path(),
    );
    assert_eq!(finish(cmd.spawn().unwrap()).code(), Some(3));
    assert_eq!(method(&collect(&spec).unwrap(), "work (<string>:2)").unwrap().calls, Some(1.0));

    write(project.path(), "app.py", "import sys\nprint(__name__, sys.argv[1:])\nsys.exit(4)\n");
    let out = tempfile::tempdir().unwrap();
    let (mut cmd, spec) = plan(&python, project.path(), &["-m", "app", "x", "--y"], out.path());
    let mut child = cmd.spawn().unwrap();
    let mut printed = String::new();
    std::io::Read::read_to_string(&mut child.stdout.take().unwrap(), &mut printed).unwrap();
    assert_eq!(printed.trim(), "__main__ ['x', '--y']");
    assert_eq!(finish(child).code(), Some(4));
    collect(&spec).unwrap();
}

#[test]
fn an_uncaught_exception_still_leaves_a_profile() {
    let Some(python) = yappi_python() else { return };
    let project = tempfile::tempdir().unwrap();
    let out = tempfile::tempdir().unwrap();
    let (mut cmd, spec) =
        plan(&python, project.path(), &["-c", "def boom():\n    raise ValueError\nboom()"], out.path());
    cmd.stderr(Stdio::null());
    assert_eq!(finish(cmd.spawn().unwrap()).code(), Some(1));
    assert!(method(&collect(&spec).unwrap(), "boom").is_some());
}

#[test]
fn paths_with_spaces_work() {
    let Some(python) = yappi_python() else { return };
    let root = tempfile::tempdir().unwrap();
    let project = root.path().join("my project");
    let out = root.path().join("out dir");
    std::fs::create_dir_all(&project).unwrap();
    std::fs::create_dir_all(&out).unwrap();
    write(&project, "spaced script.py", "def spaced_fn():\n    return 1\nspaced_fn()\n");
    let (mut cmd, spec) = plan(&python, &project, &["spaced script.py"], &out);
    assert!(finish(cmd.spawn().unwrap()).success());
    let p = collect(&spec).unwrap();
    let f = method(&p, "spaced_fn").unwrap();
    assert_eq!(p.frames[f.frame as usize].file.as_deref(), Some(project.join("spaced script.py").as_path()));
}

/// The first Stop (SIGINT) writes the snapshot, threads included.
#[cfg(unix)]
#[test]
fn a_stopped_run_still_writes_its_profile_and_threads() {
    let Some(python) = yappi_python() else { return };
    let project = tempfile::tempdir().unwrap();
    write(
        project.path(),
        "loop.py",
        "import threading, time\ndef spin():\n    while True:\n        sum(range(1000))\nthreading.Thread(target=spin, daemon=True, name='spinner').start()\nprint('started', flush=True)\nwhile True:\n    time.sleep(0.05)\n",
    );
    let out = tempfile::tempdir().unwrap();
    let (mut cmd, spec) = plan(&python, project.path(), &["loop.py"], out.path());
    let mut child = cmd.spawn().unwrap();
    let mut line = String::new();
    BufReader::new(child.stdout.take().unwrap()).read_line(&mut line).unwrap();
    assert_eq!(line.trim(), "started");
    std::thread::sleep(std::time::Duration::from_millis(300));
    assert!(Command::new("kill").args(["-INT", &child.id().to_string()]).status().unwrap().success());
    finish(child);
    let p = collect(&spec).unwrap();
    let spinner = p.threads.iter().find(|t| t.name == "spinner").unwrap_or_else(|| panic!("{:?}", p.threads));
    // `spin` itself never returned; what it called did.
    assert!(method(&collect(&thread_spec(&spec, spinner.id)).unwrap(), "sum").is_some());
}

/// What Stop does on Windows: the stop command opens the pipe (a FIFO elsewhere).
#[test]
fn the_stop_pipe_ends_the_run_and_keeps_its_profile() {
    let Some(python) = yappi_python() else { return };
    let project = tempfile::tempdir().unwrap();
    let out = tempfile::tempdir().unwrap();
    let code = "print('started', flush=True)\nwhile True:\n    sum(range(1000))";
    let ProfilePrepared::Ready { mut launch, spec, .. } =
        prepared(&config(&python, project.path(), &["-c", code]), project.path(), out.path(), "yappi")
    else {
        panic!("not ready");
    };
    let fifo = out.path().join("stop");
    if launch.extras.stop_command.is_none() {
        let at = launch.args.iter().position(|a| a == "-c").unwrap();
        launch.args.splice(at..at, ["--stop".to_owned(), fifo.to_string_lossy().into_owned()]);
    }
    let mut cmd = Command::new(&launch.command);
    cmd.args(&launch.args).current_dir(project.path()).stdout(Stdio::piped());
    let mut child = cmd.spawn().unwrap();
    let mut line = String::new();
    BufReader::new(child.stdout.take().unwrap()).read_line(&mut line).unwrap();
    assert_eq!(line.trim(), "started");
    std::thread::sleep(std::time::Duration::from_millis(300));
    match &launch.extras.stop_command {
        #[cfg(windows)]
        Some(stop) => {
            use std::os::windows::process::CommandExt;
            assert!(Command::new("cmd").arg("/C").raw_arg(stop).status().unwrap().success());
        }
        _ => drop(std::fs::OpenOptions::new().write(true).open(&fifo).unwrap()),
    }
    assert!(!finish(child).success());
    let p = collect(&spec).unwrap();
    assert!(method(&p, "sum").is_some());
    // The watcher that waited for Stop stays out of the profile.
    assert!(method(&p, "watch").is_none() && method(&p, "stop_waiter").is_none());
}

fn venv(base: &str, dir: &Path) -> String {
    assert!(Command::new(base).args(["-m", "venv"]).arg(dir).status().unwrap().success());
    let bin = dir.join(if cfg!(windows) { "Scripts" } else { "bin" });
    bin.join(if cfg!(windows) { "python.exe" } else { "python" }).to_string_lossy().into_owned()
}

/// Automatic follows what the run's own interpreter imports; the setting overrides it.
#[test]
fn a_virtualenv_with_yappi_is_profiled_with_it_and_one_without_falls_back() {
    let Some(base) = yappi_python() else { return };
    let root = tempfile::tempdir().unwrap();
    let project = root.path().join("p");
    std::fs::create_dir_all(&project).unwrap();
    let out = tempfile::tempdir().unwrap();
    let plain = venv(&base, &root.path().join("plain"));
    let profiler_of =
        |py: &str, setting: &str| match prepared(&config(py, &project, &["app.py"]), &project, out.path(), setting) {
            ProfilePrepared::Ready { profiler, .. } => profiler,
            ProfilePrepared::MissingTool { tool, install, .. } => {
                format!("missing {tool}: {}", install.map(|i| i.args.join(" ")).unwrap_or_default())
            }
            other => panic!("{other:?}"),
        };
    // A fresh virtualenv does not see the base interpreter's yappi.
    assert_eq!(profiler_of(&plain, "auto"), "cProfile");
    assert_eq!(profiler_of(&plain, "yappi"), "missing yappi: -m pip install yappi");
    assert!(Command::new(&plain).args(["-m", "pip", "install", "-q", "yappi"]).status().unwrap().success());
    assert_eq!(profiler_of(&plain, "auto"), "yappi");
    assert_eq!(profiler_of(&plain, "cprofile"), "cProfile");
    assert!(profiler_of(&plain, "py-spy").starts_with("missing py-spy"));
}

#[test]
fn uv_runs_are_probed_through_uv() {
    if !Command::new("uv").arg("--version").output().is_ok_and(|o| o.status.success()) {
        return;
    }
    let project = tempfile::tempdir().unwrap();
    write(project.path(), "app.py", "def uv_fn():\n    return 1\nuv_fn()\n");
    let out = tempfile::tempdir().unwrap();
    let c = config("uv", project.path(), &["run", "--no-project", "--with", "yappi", "python", "app.py"]);
    let ProfilePrepared::Ready { profiler, launch, spec } = prepared(&c, project.path(), out.path(), "auto") else {
        panic!("not ready");
    };
    assert_eq!(profiler, "yappi");
    let mut cmd = Command::new(&launch.command);
    assert!(cmd.args(&launch.args).current_dir(project.path()).status().unwrap().success());
    assert!(method(&collect(&spec).unwrap(), "uv_fn").is_some());
}
