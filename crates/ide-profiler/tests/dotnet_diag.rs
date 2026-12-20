//! .NET Counters and heap snapshots of `fixtures/dotnet-memory` under the real `dotnet-counters`
//! and `dotnet-gcdump`: the ones in `DOTNET_COUNTERS` / `DOTNET_GCDUMP`, else in `~/.dotnet/tools`
//! or on `PATH`. Without them the tests return early, except on CI, which installs them.

use ide_core::CancellationToken;
use ide_core::error::ErrorKind;
use ide_profiler::dotnet_diag::{DotnetCounters, find_process, gcdump, monitor};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

fn tool(name: &str, var: &str) -> Option<PathBuf> {
    let exe = if cfg!(windows) { format!("{name}.exe") } else { name.to_owned() };
    let found = std::env::var_os(var)
        .map(PathBuf::from)
        .into_iter()
        .chain(std::env::var_os("HOME").map(|h| Path::new(&h).join(".dotnet/tools").join(&exe)))
        .find(|p| p.is_file())
        .or_else(|| {
            let ok = Command::new(name).arg("--version").output().ok().is_some_and(|o| o.status.success());
            ok.then(|| exe.into())
        });
    assert!(found.is_some() || std::env::var_os("CI").is_none(), "CI installs {name} ({var})");
    found
}

fn tools() -> Option<(PathBuf, PathBuf)> {
    Some((tool("dotnet-counters", "DOTNET_COUNTERS")?, tool("dotnet-gcdump", "DOTNET_GCDUMP")?))
}

/// The fixture, built once into a temporary folder that lives as long as the test binary.
fn program() -> &'static Path {
    static BUILT: OnceLock<(tempfile::TempDir, PathBuf)> = OnceLock::new();
    &BUILT
        .get_or_init(|| {
            let dir = tempfile::tempdir().unwrap();
            let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/dotnet-memory");
            for f in ["Shop.csproj", "Program.cs"] {
                std::fs::copy(fixture.join(f), dir.path().join(f)).unwrap();
            }
            let built = Command::new("dotnet").args(["build", "-nologo", "-v", "q"]).current_dir(dir.path()).output();
            let built = built.expect("dotnet");
            assert!(built.status.success(), "{}", String::from_utf8_lossy(&built.stdout));
            let dll = dir.path().join("bin/Debug/net8.0/Shop.dll");
            (dir, dll)
        })
        .1
}

/// The fixture running for `seconds`, once it printed that it is ready.
fn start(seconds: u32) -> Child {
    let mut child =
        Command::new("dotnet").arg(program()).arg(seconds.to_string()).stdout(Stdio::piped()).spawn().unwrap();
    let mut line = String::new();
    BufReader::new(child.stdout.as_mut().unwrap()).read_line(&mut line).unwrap();
    assert_eq!(line.trim(), "ready");
    child
}

#[test]
fn finds_the_dotnet_program_and_not_other_processes() {
    let Some((counters, _)) = tools() else { return };
    let mut app = start(30);
    assert_eq!(find_process(&counters, app.id(), false, &CancellationToken::new()).unwrap(), app.id());
    app.kill().unwrap();
    app.wait().unwrap();
    let err = find_process(&counters, app.id(), false, &CancellationToken::new()).unwrap_err();
    assert_eq!(err.message, "The process has exited.");

    // Not a .NET process.
    let mut native = if cfg!(windows) {
        Command::new("ping").args(["-n", "30", "127.0.0.1"]).stdout(Stdio::null()).spawn().unwrap()
    } else {
        Command::new("sleep").arg("30").spawn().unwrap()
    };
    let err = find_process(&counters, native.id(), false, &CancellationToken::new()).unwrap_err();
    assert_eq!(
        (err.kind, err.message.as_str()),
        (ErrorKind::InvalidInput, "No .NET process with diagnostics enabled runs in this session.")
    );
    native.kill().unwrap();
    native.wait().unwrap();
}

#[test]
fn counters_stream_until_stopped() {
    let Some((counters, _)) = tools() else { return };
    let mut app = start(60);
    let out = tempfile::tempdir().unwrap();
    let cancel = CancellationToken::new();
    let stop = cancel.clone();
    let mut last = DotnetCounters::default();
    let mut updates = 0;
    let started = Instant::now();
    let watchdog = {
        let cancel = cancel.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(30));
            cancel.cancel();
        })
    };
    let stopped = monitor(&counters, app.id(), out.path(), &cancel, |c| {
        updates += 1;
        last = c.clone();
        if c.exceptions.is_some_and(|n| n > 0.0) && c.gen0_gcs.is_some() && c.working_set_mb.is_some() {
            stop.cancel();
        }
    });
    // Stopped, not ended with the program: the tab tells the two apart.
    assert_eq!(stopped.unwrap_err().kind, ErrorKind::Cancelled);
    assert!(started.elapsed() < Duration::from_secs(30), "no exceptions counted in 30 s: {last:?}");
    drop(watchdog);
    assert!(updates > 0);
    assert_eq!(last.pid, app.id());
    assert!(last.cpu.is_some() && last.gc_heap_mb.is_some_and(|mb| mb > 0.0), "{last:?}");
    assert!(last.thread_pool_queue.is_some(), "{last:?}");
    // The program goes on after the tab stopped watching it.
    assert!(app.try_wait().unwrap().is_none());
    app.kill().unwrap();
    app.wait().unwrap();
}

#[test]
fn counters_end_when_the_program_does() {
    let Some((counters, _)) = tools() else { return };
    let mut app = start(4);
    let out = tempfile::tempdir().unwrap();
    let mut updates = 0;
    let started = Instant::now();
    monitor(&counters, app.id(), out.path(), &CancellationToken::new(), |_| updates += 1).unwrap();
    assert!(started.elapsed() < Duration::from_secs(20));
    assert!(app.wait().unwrap().success());
    assert!(updates > 0);
}

#[test]
fn a_heap_snapshot_counts_the_live_orders() {
    let Some((_, dump)) = tools() else { return };
    let mut app = start(60);
    std::thread::sleep(Duration::from_secs(1));
    let out = tempfile::tempdir().unwrap();
    let heap = gcdump(&dump, app.id(), out.path(), &CancellationToken::new()).unwrap();
    app.kill().unwrap();
    app.wait().unwrap();
    assert!(heap.file.is_file());
    assert_eq!(heap.pid, app.id());
    assert!(heap.bytes > 0 && heap.objects > 0, "{} bytes, {} objects", heap.bytes, heap.objects);
    let order = heap.types.iter().find(|t| t.name == "Shop.Order").expect("Shop.Order");
    assert_eq!(order.module, "Shop.dll");
    assert!(order.count >= 2_000, "{} orders", order.count);
    // A record of an int and a string reference: 32 bytes on 64-bit.
    assert_eq!((order.size, order.total), (32, 32 * order.count));
    assert!(heap.types.windows(2).all(|w| w[0].total >= w[1].total));
}

#[test]
fn a_heap_snapshot_can_be_cancelled_and_fails_for_an_exited_program() {
    let Some((_, dump)) = tools() else { return };
    let mut app = start(60);
    let out = tempfile::tempdir().unwrap();
    let cancel = CancellationToken::new();
    cancel.cancel();
    let err = gcdump(&dump, app.id(), out.path(), &cancel).unwrap_err();
    assert_eq!(err.kind, ErrorKind::Cancelled);
    app.kill().unwrap();
    app.wait().unwrap();
    let err = gcdump(&dump, app.id(), out.path(), &CancellationToken::new()).unwrap_err();
    assert_eq!(err.message, "The process has exited.");
}
