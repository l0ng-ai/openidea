//! Profiling `fixtures/dotnet-profile` under the real `dotnet-trace` and `dotnet`, to the end and
//! when Stop interrupts it. `dotnet-trace` is the one in `DOTNET_TRACE`, else on `PATH` or in
//! `~/.dotnet/tools`; without it the tests return early, except on CI, which installs it.

use ide_profiler::{Profile, ProfileMode, ProfilePrepared, ProfileSpec, collect, prepare};
use ide_run::RunConfig;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Command;

fn dotnet_trace() -> Option<PathBuf> {
    let exe = if cfg!(windows) { "dotnet-trace.exe" } else { "dotnet-trace" };
    let candidates = std::env::var_os("DOTNET_TRACE")
        .map(PathBuf::from)
        .into_iter()
        .chain(std::env::var_os("HOME").map(|h| Path::new(&h).join(".dotnet/tools").join(exe)));
    candidates.into_iter().find(|p| p.is_file()).or_else(|| {
        Command::new("dotnet-trace").arg("--version").output().ok().filter(|o| o.status.success()).map(|_| exe.into())
    })
}

/// The fixture copied to a temporary folder and built; its program's path.
fn build(dir: &Path) -> Option<PathBuf> {
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/dotnet-profile");
    for f in ["Primes.csproj", "Program.cs"] {
        std::fs::copy(fixture.join(f), dir.join(f)).unwrap();
    }
    let built = Command::new("dotnet").args(["build", "-nologo", "-v", "q"]).current_dir(dir).output().ok()?;
    assert!(built.status.success(), "{}", String::from_utf8_lossy(&built.stdout));
    let target = dir.join("bin/Debug/net10.0/Primes.dll");
    assert!(target.is_file());
    Some(target)
}

/// What `profiler_prepare` hands `prepare` for the `.NET Project` configuration of the fixture.
fn plan(dir: &Path, out: &Path, program_args: &str) -> Option<(Command, ProfileSpec)> {
    let trace = dotnet_trace();
    assert!(trace.is_some() || std::env::var_os("CI").is_none(), "CI installs dotnet-trace (DOTNET_TRACE)");
    let trace = trace?;
    let target = build(dir)?;
    let config = RunConfig {
        id: "dotnet:Primes.csproj:run:".into(),
        name: "Primes (.NET Project)".into(),
        kind: "dotnet".into(),
        command: "dotnet".into(),
        args: vec!["run".into(), "--project".into(), "Primes.csproj".into()],
        cwd: Some(dir.to_path_buf().into()),
        env: BTreeMap::new(),
        detected: true,
        is_test: false,
        debug_adapter: Some("netcoredbg".into()),
        allow_parallel: false,
        extras: ide_run::RunExtras {
            params: BTreeMap::from([
                ("targetPath".into(), target.to_string_lossy().into_owned()),
                ("dotnetTrace".into(), trace.to_string_lossy().into_owned()),
                ("programArgs".into(), program_args.into()),
            ]),
            ..Default::default()
        },
    };
    let ProfilePrepared::Ready { profiler, launch, spec } = prepare(dir, &config, out, ProfileMode::Cpu, "") else {
        panic!("not ready");
    };
    assert_eq!((profiler.as_str(), launch.kind.as_str()), ("dotnet-trace", "shell"));
    let mut cmd = Command::new(&launch.command);
    cmd.args(&launch.args).current_dir(dir);
    Some((cmd, spec))
}

fn self_ms(p: &Profile, suffix: &str) -> f64 {
    p.methods.iter().filter(|m| p.frames[m.frame as usize].name.contains(suffix)).map(|m| m.self_weight).sum()
}

#[test]
fn a_finished_run_shows_where_the_cpu_went() {
    let (dir, out) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let Some((mut cmd, spec)) = plan(dir.path(), out.path(), "3000000") else { return };
    let run = cmd.output().unwrap();
    assert!(run.status.success(), "{}", String::from_utf8_lossy(&run.stderr));
    // --show-child-io: the program's own output reaches the Run tool window.
    assert!(String::from_utf8_lossy(&run.stdout).contains("216816 primes below 3000000"));
    let p = collect(&spec).unwrap();
    assert_eq!((p.profiler.as_str(), p.unit.as_str(), p.mode), ("dotnet-trace", "ms", ProfileMode::Cpu));
    let hot = self_ms(&p, "Primes.Program.IsPrime(");
    assert!(hot > p.total / 2.0, "IsPrime {hot} of {}", p.total);
    // Frames are methods: no synthetic process / thread roots and no CPU_TIME leaves.
    assert!(p.frames.iter().all(|f| !f.name.starts_with("Thread (") && f.name != "CPU_TIME"));
    let root = &p.nodes[0];
    let main = &p.frames[p.nodes[root.children[0] as usize].frame as usize].name;
    assert!(!main.starts_with("Process"), "{main}");
}

/// Runs the program for 4 s, ends it with `stop` and returns the profile. `watch` takes the
/// just-started tracer (as a run does, for a Windows job); a run still alive a minute later is
/// killed before the test fails.
fn stopped_with<W>(
    watch: impl FnOnce(&std::process::Child) -> W,
    stop: impl FnOnce(W) -> bool,
    kill: impl Fn(u32) -> bool,
) -> Option<Profile> {
    let (dir, out) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let (mut cmd, spec) = plan(dir.path(), out.path(), "2000000000")?;
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut cmd, 0);
    let mut child = cmd.spawn().unwrap();
    let watched = watch(&child);
    std::thread::sleep(std::time::Duration::from_secs(4));
    assert!(stop(watched));
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
    while child.try_wait().unwrap().is_none() {
        if std::time::Instant::now() > deadline {
            kill(child.id());
            child.wait().unwrap();
            panic!("dotnet-trace did not stop");
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    Some(collect(&spec).unwrap())
}

/// `kill <signal>` to the process group led by `pid`.
#[cfg(unix)]
fn signal(signal: &'static str) -> impl Fn(u32) -> bool {
    move |pid| Command::new("kill").args([signal, "--", &format!("-{pid}")]).status().unwrap().success()
}

#[cfg(windows)]
fn taskkill(pid: u32) -> bool {
    Command::new("taskkill").args(["/T", "/F", "/PID", &pid.to_string()]).status().unwrap().success()
}

fn assert_prime_time(p: &Profile) {
    let top: Vec<_> = p.methods.iter().take(4).map(|m| (&p.frames[m.frame as usize].name, m.self_weight)).collect();
    assert!(self_ms(p, "Primes.Program.IsPrime(") > 500.0, "{top:?}");
}

/// Stop interrupts the run: dotnet-trace ends the program and still writes what it sampled.
#[cfg(unix)]
#[test]
fn a_stopped_run_keeps_its_samples() {
    if let Some(p) = stopped_with(|c| c.id(), signal("-INT"), signal("-KILL")) {
        assert_prime_time(&p);
    }
}

/// A tracer killed before it converts its trace: the profile is converted from the `.nettrace` it left.
#[cfg(unix)]
#[test]
fn a_killed_tracer_is_converted_from_its_trace() {
    if let Some(p) = stopped_with(|c| c.id(), signal("-KILL"), signal("-KILL")) {
        assert_prime_time(&p);
    }
}

/// Stop on Windows terminates the run's job (`ide_run::process::kill_tree`): the tracer and the
/// program end at once, before dotnet-trace converts its trace.
#[cfg(windows)]
#[test]
fn a_stopped_run_keeps_its_samples() {
    let job = |c: &std::process::Child| ide_core::process::Job::for_child(c).expect("a job for the run");
    if let Some(p) = stopped_with(job, |job| job.terminate(), taskkill) {
        assert_prime_time(&p);
    }
}
