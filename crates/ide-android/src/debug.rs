//! Debugging an app on a device over ART's JDWP (Android Studio's Debug button): start the app
//! waiting for a debugger (`am start -D`), wait for its process in `adb jdwp`, forward a local
//! port to it (`adb forward tcp:0 jdwp:<pid>`); the JDWP debug adapter then attaches to that port.
//! [`attach_with`] does the same for a process that already runs (Attach Debugger to Android
//! Process), picked from [`processes_with`]'s list.
//! [`stop_with`] removes the forward and, when the IDE started the app, force-stops it.

use crate::process;
use ide_core::cli_process::{Poll, Stream};
use ide_core::{CancellationToken, IdeError, IdeResult};
use std::collections::{HashMap, HashSet};
use std::io::{ErrorKind as Io, Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpStream};
use std::path::Path;
use std::process::Command;
use std::time::{Duration, Instant};

/// A bounded adb call (`dumpsys`, `am start`, `ps`, `forward`).
const CALL: Duration = Duration::from_secs(15);
/// How long a started app gets to show up in `adb jdwp`; a cold start on a slow device takes a while.
pub const WAIT: Duration = Duration::from_secs(30);
/// How often the process table is read while waiting.
const POLL: Duration = Duration::from_millis(300);
/// How long `adb jdwp` gets to print its list (an empty list prints nothing).
const SNAPSHOT: Duration = Duration::from_millis(1500);
/// The pause that ends the list once its first line is in.
const LIST_PAUSE: Duration = Duration::from_millis(200);
/// How long a running VM gets to answer the JDWP handshake; it answers at once unless it is frozen.
const HANDSHAKE_WAIT: Duration = Duration::from_secs(5);
const HANDSHAKE: &[u8] = b"JDWP-Handshake";

/// What the debug session is attached to.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct AndroidDebugTarget {
    pub pid: u32,
    /// Local port forwarded to the app's JDWP (`127.0.0.1:<port>`).
    pub port: u16,
    /// Whether the IDE started the app (Stop then force-stops it).
    pub launched: bool,
}

/// A process on a device that accepts a debugger.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct AndroidProcess {
    pub pid: u32,
    /// `com.example.app`, `com.example.app:remote`, or any name the manifest's `android:process` sets.
    pub name: String,
    /// applicationId of the app it belongs to.
    pub package: String,
}

fn adb(exe: &Path, serial: &str, args: &[&str]) -> Command {
    let mut cmd = Command::new(exe);
    cmd.args(["-s", serial]).args(args);
    cmd
}

/// Runs a bounded adb call; a failed one becomes an error with what adb printed.
fn call(exe: &Path, serial: &str, args: &[&str], cancel: &CancellationToken) -> IdeResult<String> {
    let out = process::run(adb(exe, serial, args), CALL, Some(cancel))?;
    if out.success {
        return Ok(out.stdout);
    }
    let said = [out.stderr.trim(), out.stdout.trim()].into_iter().find(|s| !s.is_empty()).unwrap_or("no output");
    Err(IdeError::unavailable(format!("adb {} failed on {serial}: {said}", args.join(" "))))
}

/// Whether `dumpsys package` shows the package, and whether its flags include `DEBUGGABLE`.
fn package_state(dumpsys: &str, app: &str) -> (bool, bool) {
    let header = format!("Package [{app}]");
    let installed = dumpsys
        .lines()
        .map(str::trim)
        .any(|l| l.strip_prefix(&header).is_some_and(|rest| rest.is_empty() || rest.starts_with(' ')));
    // `dumpsys package <app>` prints only that package, so its flags are the app's.
    let debuggable = installed
        && dumpsys
            .lines()
            .map(str::trim)
            .filter(|l| l.starts_with("flags=[") || l.starts_with("pkgFlags=["))
            .any(|l| l.split_whitespace().any(|w| w == "DEBUGGABLE"));
    (installed, debuggable)
}

/// Fails unless `app` is installed on the device and debuggable (a release build isn't).
fn check_debuggable(exe: &Path, serial: &str, app: &str, cancel: &CancellationToken) -> IdeResult<()> {
    let dumpsys = call(exe, serial, &["shell", "dumpsys", "package", app], cancel)?;
    match package_state(&dumpsys, app) {
        (false, _) => {
            Err(IdeError::not_found(format!("{app} is not installed on {serial}: build and install it first")))
        }
        (true, false) => Err(IdeError::invalid(format!(
            "{app} is not debuggable: debug a variant whose build type is debuggable (debug), \
             or set isDebuggable = true in its build type"
        ))),
        (true, true) => Ok(()),
    }
}

/// Prints the process table: toybox `ps`, or the older one of Android 7 and before, which has no `-A`.
const PS: &str = "ps -A -o PID,UID,NAME 2>/dev/null || ps";

struct PsRow<'a> {
    pid: u32,
    /// The older `ps` prints user names only.
    uid: Option<u32>,
    name: &'a str,
}

/// Rows of [`PS`]'s output: the header names the columns, the process name is the last one.
fn ps_rows(ps: &str) -> impl Iterator<Item = PsRow<'_>> {
    let mut lines = ps.lines();
    let header: Vec<&str> = lines.next().unwrap_or_default().split_whitespace().collect();
    let pid = header.iter().position(|c| *c == "PID");
    let uid = header.iter().position(|c| *c == "UID");
    lines.filter_map(move |l| {
        let cols: Vec<&str> = l.split_whitespace().collect();
        Some(PsRow {
            pid: cols.get(pid?)?.parse().ok()?,
            uid: uid.and_then(|i| cols.get(i)?.parse().ok()),
            name: cols.last()?,
        })
    })
}

/// The pid of the process named `app` in `ps` output.
fn pid_of(ps: &str, app: &str) -> Option<u32> {
    ps_rows(ps).find(|r| r.name == app).map(|r| r.pid)
}

/// Uids are per user (a work profile's are 1000000 up); the rest of one names the app.
fn app_id(uid: u32) -> u32 {
    uid % 100_000
}

/// Packages by app id, from `pm list packages -U` (`package:com.example.app uid:10123`).
fn packages_by_app_id(list: &str) -> HashMap<u32, Vec<&str>> {
    let mut packages: HashMap<u32, Vec<&str>> = HashMap::new();
    for line in list.lines() {
        let Some((package, uids)) = line.trim().strip_prefix("package:").and_then(|l| l.split_once(" uid:")) else {
            continue;
        };
        if let Some(uid) = uids.split(',').next().and_then(|u| u.trim().parse().ok()) {
            packages.entry(app_id(uid)).or_default().push(package);
        }
    }
    packages
}

/// The app a process belongs to: the part of its name before `:`, unless its user runs exactly one
/// other package (`android:process` can name a process anything).
fn package_of(row: &PsRow, packages: &HashMap<u32, Vec<&str>>) -> String {
    let base = row.name.split(':').next().unwrap_or(row.name);
    match row.uid.and_then(|uid| packages.get(&app_id(uid))).map(Vec::as_slice) {
        Some([only]) => (*only).to_owned(),
        _ => base.to_owned(),
    }
}

/// The processes on `serial` a debugger can attach to, by package and name.
pub fn processes_with(exe: &Path, serial: &str, cancel: &CancellationToken) -> IdeResult<Vec<AndroidProcess>> {
    let vms = jdwp_snapshot(exe, serial, cancel)?;
    if vms.is_empty() {
        return Ok(Vec::new());
    }
    let ps = call(exe, serial, &["shell", PS], cancel)?;
    // Only refines the package names (`-U` needs Android 8).
    let list = call(exe, serial, &["shell", "pm list packages -U"], cancel).unwrap_or_default();
    let packages = packages_by_app_id(&list);
    let mut processes: Vec<AndroidProcess> = ps_rows(&ps)
        // `<pre-initialized>` is a forked VM no app runs in yet.
        .filter(|r| vms.contains(&r.pid) && !r.name.starts_with('<'))
        .map(|r| AndroidProcess { pid: r.pid, name: r.name.to_owned(), package: package_of(&r, &packages) })
        .collect();
    processes.sort_by(|a, b| (&a.package, &a.name, a.pid).cmp(&(&b.package, &b.name, b.pid)));
    Ok(processes)
}

/// `am start` reports most failures on stdout with exit status 0.
fn start_error(output: &str) -> Option<String> {
    output
        .lines()
        .map(str::trim)
        .find(|l| {
            l.starts_with("Error")
                || l.starts_with("Exception")
                || l.contains("does not exist")
                // Not restarted: the running instance never waits for a debugger.
                || l.starts_with("Warning: Activity not started")
        })
        .map(str::to_owned)
}

/// The VMs `adb jdwp` lists right now. It keeps running and is meant to print each new VM, but
/// piped (not a terminal) it does not print the later ones, so each call starts it afresh, reads
/// the list it prints at once and stops it.
fn jdwp_snapshot(exe: &Path, serial: &str, cancel: &CancellationToken) -> IdeResult<HashSet<u32>> {
    let stream_cancel = cancel.child_token();
    let mut jdwp = process::lines(adb(exe, serial, &["jdwp"]), &stream_cancel)?;
    let mut vms = HashSet::new();
    let mut stderr = Vec::new();
    let deadline = Instant::now() + SNAPSHOT;
    let result = loop {
        // Lines of the list arrive together: a pause after the first one ends it.
        let wait = if vms.is_empty() { deadline.saturating_duration_since(Instant::now()) } else { LIST_PAUSE };
        match jdwp.poll(&stream_cancel, wait) {
            Ok(Poll::Line(Stream::Stdout, line)) => vms.extend(line.trim().parse::<u32>().ok()),
            Ok(Poll::Line(Stream::Stderr, line)) if !line.trim().is_empty() => stderr.push(line),
            Ok(Poll::Timeout) => break Ok(vms),
            Ok(Poll::Finished) => {
                // adb ends `jdwp` at once when the device is gone.
                let said = stderr.join("\n");
                break Err(IdeError::unavailable(if said.is_empty() {
                    format!("adb jdwp on {serial} stopped: is the device still connected?")
                } else {
                    format!("adb jdwp on {serial} stopped: {said}")
                }));
            }
            Ok(_) => {}
            Err(e) => break Err(e),
        }
        if Instant::now() >= deadline {
            break Ok(vms);
        }
    };
    stream_cancel.cancel();
    let _ = jdwp.poll(&stream_cancel, Duration::ZERO);
    result
}

/// Waits until `app`'s process is in `adb jdwp`: its VM accepts a debugger.
fn wait_for_jdwp(exe: &Path, serial: &str, app: &str, wait: Duration, cancel: &CancellationToken) -> IdeResult<u32> {
    let deadline = Instant::now() + wait;
    loop {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let found = pid_of(&call(exe, serial, &["shell", PS], cancel)?, app);
        if let Some(p) = found
            && jdwp_snapshot(exe, serial, cancel)?.contains(&p)
        {
            return Ok(p);
        }
        if Instant::now() >= deadline {
            return Err(IdeError::new(
                ide_core::error::ErrorKind::TimedOut,
                match found {
                    None => {
                        format!("{app} did not start on {serial} within {} s: check Logcat for a crash", wait.as_secs())
                    }
                    Some(p) => format!(
                        "{app} (process {p}) did not show up in adb jdwp within {} s: is it debuggable?",
                        wait.as_secs()
                    ),
                },
            ));
        }
        std::thread::sleep(POLL);
    }
}

/// `adb forward tcp:0 jdwp:<pid>`, which prints the port adb picked. A bind failure (the port adb
/// picked was taken in between) is retried.
fn forward(exe: &Path, serial: &str, pid: u32, cancel: &CancellationToken) -> IdeResult<u16> {
    let target = format!("jdwp:{pid}");
    let mut last = None;
    for _ in 0..3 {
        match call(exe, serial, &["forward", "tcp:0", &target], cancel) {
            Ok(out) => {
                return out
                    .trim()
                    .parse()
                    .map_err(|_| IdeError::unavailable(format!("adb forward printed no port: {}", out.trim())));
            }
            Err(e) if e.message.contains("bind") || e.message.contains("in use") => last = Some(e),
            Err(e) => return Err(e),
        }
    }
    Err(last.unwrap_or_else(|| IdeError::unavailable("adb forward failed")))
}

/// What [`start_with`] set up and [`stop_with`] may undo: by serial and app, the port forwarded and
/// whether to force-stop the app. The frontend names a session by its port; nothing else is undone.
static STARTED: std::sync::Mutex<Vec<(String, String, AndroidDebugTarget)>> = std::sync::Mutex::new(Vec::new());

fn started() -> std::sync::MutexGuard<'static, Vec<(String, String, AndroidDebugTarget)>> {
    STARTED.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn record(serial: &str, app: &str, target: &AndroidDebugTarget) {
    started().push((serial.to_owned(), app.to_owned(), target.clone()));
}

/// Fails unless `process` still runs under its pid, which another process may have by now.
fn check_running(exe: &Path, serial: &str, process: &AndroidProcess, cancel: &CancellationToken) -> IdeResult<()> {
    let ps = call(exe, serial, &["shell", PS], cancel)?;
    if ps_rows(&ps).any(|r| r.pid == process.pid && r.name == process.name) {
        return Ok(());
    }
    let AndroidProcess { pid, name, .. } = process;
    Err(IdeError::not_found(match pid_of(&ps, name) {
        Some(now) => {
            format!("{name} was restarted: process {pid} has exited, it is process {now} now. Attach to it again")
        }
        None => format!("{name} (process {pid}) is no longer running on {serial}"),
    }))
}

/// Why the VM behind local `port` takes no debugger now. ART accepts one debugger at a time and
/// closes the connection of a second one without answering. A handshake alone doesn't count as a
/// debugger for the app (`Debug.waitForDebugger`), and the VM takes the next connection after it.
fn refused(port: u16, cancel: &CancellationToken) -> IdeResult<Option<Io>> {
    let mut answer = [0u8; HANDSHAKE.len()];
    let mut read = 0;
    let deadline = Instant::now() + HANDSHAKE_WAIT;
    let mut handshake = || -> std::io::Result<Option<Io>> {
        let mut vm = TcpStream::connect_timeout(&SocketAddr::from((Ipv4Addr::LOCALHOST, port)), HANDSHAKE_WAIT)?;
        vm.set_read_timeout(Some(POLL))?;
        vm.write_all(HANDSHAKE)?;
        while read < answer.len() {
            match vm.read(&mut answer[read..]) {
                Ok(0) => return Ok(Some(Io::UnexpectedEof)),
                Ok(n) => read += n,
                Err(e) if matches!(e.kind(), Io::WouldBlock | Io::TimedOut | Io::Interrupted) => {
                    if cancel.is_cancelled() || Instant::now() >= deadline {
                        return Ok(Some(Io::TimedOut));
                    }
                }
                Err(e) => return Err(e),
            }
        }
        Ok(None)
    };
    let refused = handshake().unwrap_or_else(|e| Some(e.kind()));
    if cancel.is_cancelled() { Err(IdeError::cancelled()) } else { Ok(refused) }
}

/// Whether Android froze the process in the background: adb then closes connections to its VM as ART
/// does for a second debugger. Older Androids can't tell.
fn is_frozen(exe: &Path, serial: &str, name: &str, cancel: &CancellationToken) -> bool {
    call(exe, serial, &["shell", "am", "isfrozen", name], cancel).is_ok_and(|out| out.trim() == "true")
}

/// Forwards a local port to `process`, which already runs, for a debugger. Neither this nor
/// [`stop_with`] starts or stops the app.
pub fn attach_with(
    exe: &Path,
    serial: &str,
    process: &AndroidProcess,
    cancel: &CancellationToken,
) -> IdeResult<AndroidDebugTarget> {
    let AndroidProcess { pid, name, package } = process;
    check_running(exe, serial, process, cancel)?;
    if !jdwp_snapshot(exe, serial, cancel)?.contains(pid) {
        return Err(IdeError::unavailable(format!(
            "{name} (process {pid}) is not in adb jdwp on {serial}: is the app debuggable and still running?"
        )));
    }
    let port = forward(exe, serial, *pid, cancel)?;
    let free = refused(port, cancel).and_then(|refused| {
        let Some(why) = refused else { return Ok(()) };
        // A process that just exited closes the connection as well.
        check_running(exe, serial, process, cancel)?;
        Err(if why == Io::TimedOut || is_frozen(exe, serial, name, cancel) {
            IdeError::unavailable(format!(
                "{name} (process {pid}) does not answer the debugger: Android froze it in the background. \
                 Bring the app to the foreground and attach again"
            ))
        } else {
            IdeError::unavailable(format!(
                "Another debugger is attached to {name} (process {pid}). \
                 Stop debugging it there (or close Android Studio, which connects to every debuggable app) and attach again"
            ))
        })
    });
    let target = AndroidDebugTarget { pid: *pid, port, launched: false };
    record(serial, package, &target);
    if let Err(e) = free {
        stop_with(exe, serial, package, port);
        return Err(e);
    }
    Ok(target)
}

/// With `activity`, starts `app` waiting for a debugger; else the app already runs. Then waits for its VM in `adb jdwp` and forwards a local port to it.
/// An app it started is force-stopped again when this fails or is cancelled. `stop_app`: the session's
/// end force-stops the app though this didn't start it (a run started it for debugging).
pub fn start_with(
    exe: &Path,
    serial: &str,
    app: &str,
    activity: Option<&str>,
    stop_app: bool,
    wait: Duration,
    cancel: &CancellationToken,
) -> IdeResult<AndroidDebugTarget> {
    check_debuggable(exe, serial, app, cancel)?;
    if let Some(activity) = activity {
        let component = format!("{app}/{activity}");
        // -S stops a running instance first, so the process found next is the one waiting for us.
        let out = call(exe, serial, &["shell", "am", "start", "-D", "-S", "-n", &component], cancel)?;
        if let Some(e) = start_error(&out) {
            return Err(IdeError::unavailable(format!("am start {component} failed: {e}")));
        }
    }
    let attached = wait_for_jdwp(exe, serial, app, wait, cancel).and_then(|pid| {
        let port = forward(exe, serial, pid, cancel)?;
        Ok(AndroidDebugTarget { pid, port, launched: activity.is_some() || stop_app })
    });
    match &attached {
        Ok(target) => record(serial, app, target),
        Err(_) if activity.is_some() => {
            // Left alone it would wait for a debugger forever.
            let _ = call(exe, serial, &["shell", "am", "force-stop", app], &CancellationToken::new());
        }
        Err(_) => {}
    }
    attached
}

/// Undoes what [`start_with`] set up for `app` on `serial` at `port`: removes the forward and,
/// when it started the app, force-stops it. Anything it didn't set up is left alone. A device that
/// is gone took its forwards with it, so failures are ignored.
pub fn stop_with(exe: &Path, serial: &str, app: &str, port: u16) {
    let target = {
        let mut started = started();
        let Some(i) = started.iter().position(|(s, a, t)| s == serial && a == app && t.port == port) else {
            return;
        };
        started.remove(i).2
    };
    let cancel = CancellationToken::new();
    let port = format!("tcp:{}", target.port);
    let _ = call(exe, serial, &["forward", "--remove", &port], &cancel);
    if target.launched {
        let _ = call(exe, serial, &["shell", "am", "force-stop", app], &cancel);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn package_state_reads_dumpsys() {
        let debug = "Packages:\n  Package [com.example.notes.free.debug] (5d1c2e1):\n    userId=10321\n    \
                     flags=[ DEBUGGABLE HAS_CODE ALLOW_CLEAR_USER_DATA ]\n";
        assert_eq!(package_state(debug, "com.example.notes.free.debug"), (true, true));
        assert_eq!(package_state(debug, "com.example.notes"), (false, false), "another package's section");
        let release = "  Package [com.example.notes] (1):\n    pkgFlags=[ HAS_CODE ALLOW_CLEAR_USER_DATA ]\n";
        assert_eq!(package_state(release, "com.example.notes"), (true, false));
        assert_eq!(package_state("Unable to find package: x\n", "x"), (false, false));
    }

    #[test]
    fn pid_of_matches_the_whole_process_name() {
        let modern = "  PID NAME\n 4711 com.example.notes.free.debug:remote\n 4712 com.example.notes.free.debug\n";
        assert_eq!(pid_of(modern, "com.example.notes.free.debug"), Some(4712));
        assert_eq!(pid_of(modern, "com.example.notes"), None);
        let old = "USER     PID   PPID  VSIZE  RSS     WCHAN    PC         NAME\n\
                   u0_a71    2389  190   1234   5678  ffffffff 00000000 S com.example.notes\n";
        assert_eq!(pid_of(old, "com.example.notes"), Some(2389));
        assert_eq!(pid_of("", "x"), None);
    }

    #[test]
    fn am_start_errors_on_stdout_are_noticed() {
        assert_eq!(start_error("Stopping: com.x\nStarting: Intent { cmp=com.x/.Main }\n"), None);
        let missing = "Starting: Intent { cmp=com.x/.Nope }\nError type 3\nError: Activity class {com.x/com.x.Nope} does not exist.\n";
        assert_eq!(start_error(missing).as_deref(), Some("Error type 3"));
    }

    /// The chain against a scripted adb: each call is logged, `$SCENARIO` picks the device's answers.
    #[cfg(unix)]
    mod fake_adb {
        use super::super::*;
        use std::os::unix::fs::PermissionsExt;
        use std::path::PathBuf;

        const APP: &str = "com.example.notes.free.debug";
        const SERIAL: &str = "R5GL72BXTLY";

        struct Fake {
            dir: tempfile::TempDir,
            exe: PathBuf,
            /// The started sessions are process-wide: one fake at a time.
            _serial: std::sync::MutexGuard<'static, ()>,
        }

        static ONE_AT_A_TIME: std::sync::Mutex<()> = std::sync::Mutex::new(());

        /// `scenario` is shell code run for every call with `$cmd` = the args after `-s <serial>`.
        fn fake(scenario: &str) -> Fake {
            let guard = ONE_AT_A_TIME.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            started().clear();
            let dir = tempfile::tempdir().unwrap();
            let exe = dir.path().join("adb");
            let log = dir.path().join("log");
            let state = dir.path().join("state");
            std::fs::write(
                &exe,
                format!(
                    "#!/bin/sh\necho \"$*\" >> '{log}'\nSTATE='{state}'\n[ \"$1\" = -s ] || {{ echo 'no -s' >&2; exit 9; }}\n\
                     serial=$2; shift 2; cmd=\"$*\"\n{scenario}\n",
                    log = log.display(),
                    state = state.display()
                ),
            )
            .unwrap();
            std::fs::set_permissions(&exe, std::fs::Permissions::from_mode(0o755)).unwrap();
            Fake { dir, exe, _serial: guard }
        }

        impl Fake {
            fn calls(&self) -> Vec<String> {
                std::fs::read_to_string(self.dir.path().join("log"))
                    .unwrap_or_default()
                    .lines()
                    .map(str::to_owned)
                    .collect()
            }
            fn start(&self, activity: Option<&str>, cancel: &CancellationToken) -> IdeResult<AndroidDebugTarget> {
                start_with(&self.exe, SERIAL, APP, activity, false, Duration::from_secs(3), cancel)
            }
        }

        /// A debuggable app that starts as pid 4242 after `am start`. Like the real one, `adb jdwp` prints
        /// the VMs running when it starts and nothing later.
        const HAPPY: &str = r#"
case "$cmd" in
  "shell dumpsys package "*) printf '  Package [%s] (1):\n    flags=[ DEBUGGABLE HAS_CODE ]\n' "$4";;
  "shell am start"*) touch "$STATE.started"; echo "Starting: Intent { cmp=$7 }";;
  "shell ps"*) echo "  PID NAME"; [ -f "$STATE.started" ] && echo " 4242 com.example.notes.free.debug";;
  jdwp) echo 1000; [ -f "$STATE.started" ] && echo 4242; sleep 30;;
  "forward tcp:0 jdwp:4242") echo 38211;;
  "forward --remove"*|"shell am force-stop"*) ;;
  *) echo "unexpected $cmd" >&2; exit 3;;
esac"#;

        #[test]
        fn launch_waits_for_the_app_and_forwards_a_port() {
            let f = fake(HAPPY);
            let t = f.start(Some("com.example.notes.MainActivity"), &CancellationToken::new()).unwrap();
            assert_eq!(t, AndroidDebugTarget { pid: 4242, port: 38211, launched: true });
            let calls = f.calls();
            assert!(
                calls.iter().all(|c| c.starts_with(&format!("-s {SERIAL} "))),
                "every call names the device: {calls:?}"
            );
            assert!(
                calls.contains(&format!("-s {SERIAL} shell am start -D -S -n {APP}/com.example.notes.MainActivity"))
            );
            assert!(calls.contains(&format!("-s {SERIAL} forward tcp:0 jdwp:4242")));
            assert!(!calls.iter().any(|c| c.contains("force-stop")), "nothing to undo: {calls:?}");

            stop_with(&f.exe, SERIAL, APP, t.port);
            let calls = f.calls();
            assert!(calls.contains(&format!("-s {SERIAL} forward --remove tcp:38211")));
            assert!(calls.contains(&format!("-s {SERIAL} shell am force-stop {APP}")));
        }

        #[test]
        fn an_app_that_never_shows_up_times_out_and_is_stopped() {
            let f = fake(&HAPPY.replace(
                "jdwp) echo 1000; [ -f \"$STATE.started\" ] && echo 4242; sleep 30;;",
                "jdwp) echo 1000; sleep 30;;",
            ));
            let started = Instant::now();
            let e = f.start(Some(".MainActivity"), &CancellationToken::new()).unwrap_err();
            assert_eq!(e.kind, ide_core::error::ErrorKind::TimedOut, "{e:?}");
            assert!(e.message.contains("did not show up in adb jdwp within 3 s"), "{}", e.message);
            assert!(started.elapsed() < Duration::from_secs(8), "the jdwp stream is stopped, not waited for");
            assert!(f.calls().contains(&format!("-s {SERIAL} shell am force-stop {APP}")));
        }

        #[test]
        fn an_app_that_crashes_at_start_times_out_with_a_logcat_hint() {
            let f = fake(
                &HAPPY.replace("[ -f \"$STATE.started\" ] && echo \" 4242 com.example.notes.free.debug\"", "true"),
            );
            let e = f.start(Some(".MainActivity"), &CancellationToken::new()).unwrap_err();
            assert!(e.message.contains("did not start on R5GL72BXTLY within 3 s: check Logcat"), "{}", e.message);
        }

        #[test]
        fn a_release_build_is_refused_before_anything_starts() {
            let f = fake(&HAPPY.replace("DEBUGGABLE ", ""));
            let e = f.start(Some(".MainActivity"), &CancellationToken::new()).unwrap_err();
            assert_eq!(e.kind, ide_core::error::ErrorKind::InvalidInput);
            assert!(e.message.contains("is not debuggable"), "{}", e.message);
            assert_eq!(f.calls().len(), 1, "only dumpsys: {:?}", f.calls());
        }

        #[test]
        fn an_app_that_is_not_installed_says_so() {
            let f = fake(&HAPPY.replace(
                r#"printf '  Package [%s] (1):\n    flags=[ DEBUGGABLE HAS_CODE ]\n' "$4""#,
                "echo 'Unable to find package'",
            ));
            let e = f.start(Some(".MainActivity"), &CancellationToken::new()).unwrap_err();
            assert!(e.message.contains("is not installed on R5GL72BXTLY"), "{}", e.message);
        }

        #[test]
        fn a_missing_activity_fails_with_what_am_start_said() {
            let f = fake(&HAPPY.replace(
                r#"echo "Starting: Intent { cmp=$7 }""#,
                r#"echo "Error: Activity class {x} does not exist.""#,
            ));
            let e = f.start(Some(".Nope"), &CancellationToken::new()).unwrap_err();
            assert!(
                e.message.contains("am start com.example.notes.free.debug/.Nope failed: Error: Activity class"),
                "{}",
                e.message
            );
        }

        #[test]
        fn a_taken_port_is_retried() {
            let f = fake(&HAPPY.replace(
                r#""forward tcp:0 jdwp:4242") echo 38211;;"#,
                r#""forward tcp:0 jdwp:4242") if [ -f "$STATE.bound" ]; then echo 38212; else touch "$STATE.bound"; echo "adb: error: failed to bind tcp:0" >&2; exit 1; fi;;"#,
            ));
            let t = f.start(Some(".MainActivity"), &CancellationToken::new()).unwrap();
            assert_eq!(t.port, 38212);
        }

        #[test]
        fn an_unplugged_device_ends_the_wait_and_teardown_still_succeeds() {
            let gone = r#"echo "adb: device '$serial' not found" >&2; exit 1"#;
            let f = fake(&HAPPY.replace(
                "jdwp) echo 1000; [ -f \"$STATE.started\" ] && echo 4242; sleep 30;;",
                &format!("jdwp) {gone};;"),
            ));
            let e = f.start(Some(".MainActivity"), &CancellationToken::new()).unwrap_err();
            assert!(
                e.message.contains("adb jdwp on R5GL72BXTLY stopped: adb: device 'R5GL72BXTLY' not found"),
                "{}",
                e.message
            );

            drop(f);
            // Mid-session: the device goes away after the start; stopping must still work.
            let f = fake(&format!("[ -f \"$STATE.gone\" ] && {{ {gone}; }}\n{HAPPY}"));
            let t = f.start(Some(".MainActivity"), &CancellationToken::new()).unwrap();
            std::fs::write(f.dir.path().join("state.gone"), "").unwrap();
            let before = f.calls().len();
            stop_with(&f.exe, SERIAL, APP, t.port);
            assert_eq!(f.calls().len() - before, 2, "forward --remove and force-stop were tried: {:?}", f.calls());
        }

        #[test]
        fn stop_while_waiting_cancels_and_stops_the_app() {
            let f = fake(
                &HAPPY
                    .replace("jdwp) echo 1000; [ -f \"$STATE.started\" ] && echo 4242; sleep 30;;", "jdwp) sleep 30;;"),
            );
            let cancel = CancellationToken::new();
            let c = cancel.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(500));
                c.cancel();
            });
            let started = Instant::now();
            let e = f.start(Some(".MainActivity"), &cancel).unwrap_err();
            assert_eq!(e.kind, ide_core::error::ErrorKind::Cancelled);
            assert!(started.elapsed() < Duration::from_secs(10), "not the 30 s of adb jdwp: {:?}", started.elapsed());
            assert!(f.calls().contains(&format!("-s {SERIAL} shell am force-stop {APP}")));
        }

        #[test]
        fn stop_undoes_only_what_start_recorded() {
            let f = fake(HAPPY);
            stop_with(&f.exe, SERIAL, APP, 38211);
            assert!(f.calls().is_empty(), "nothing was started: {:?}", f.calls());
            let t = f.start(Some(".MainActivity"), &CancellationToken::new()).unwrap();
            stop_with(&f.exe, SERIAL, "com.other.app", t.port);
            stop_with(&f.exe, SERIAL, APP, t.port + 1);
            assert!(!f.calls().iter().any(|c| c.contains("--remove") || c.contains("force-stop")), "{:?}", f.calls());
            stop_with(&f.exe, SERIAL, APP, t.port);
            stop_with(&f.exe, SERIAL, APP, t.port);
            let removes = f.calls().iter().filter(|c| c.contains("--remove")).count();
            assert_eq!(removes, 1, "a second stop finds nothing: {:?}", f.calls());
        }

        #[test]
        fn a_run_started_app_is_stopped_with_the_session() {
            let f = fake(&HAPPY.replace("[ -f \"$STATE.started\" ] && ", ""));
            let t =
                start_with(&f.exe, SERIAL, APP, None, true, Duration::from_secs(3), &CancellationToken::new()).unwrap();
            assert!(t.launched);
            stop_with(&f.exe, SERIAL, APP, t.port);
            assert!(f.calls().contains(&format!("-s {SERIAL} shell am force-stop {APP}")));
        }

        #[test]
        fn an_intent_delivered_to_a_running_instance_is_an_error() {
            let f = fake(&HAPPY.replace(
                r#"echo "Starting: Intent { cmp=$7 }""#,
                r#"echo "Warning: Activity not started, intent has been delivered to currently running top-most instance.""#,
            ));
            let e = f.start(Some(".MainActivity"), &CancellationToken::new()).unwrap_err();
            assert!(e.message.contains("Warning: Activity not started"), "{}", e.message);
        }

        #[test]
        fn two_devices_only_the_chosen_one_is_used() {
            // The fake answers only for the chosen serial, like adb with two devices attached.
            let f = fake(&format!("[ \"$serial\" = {SERIAL} ] || {{ echo wrong device >&2; exit 1; }}\n{HAPPY}"));
            f.start(Some(".MainActivity"), &CancellationToken::new()).unwrap();
            let e = start_with(
                &f.exe,
                "emulator-5554",
                APP,
                Some(".MainActivity"),
                false,
                Duration::from_secs(1),
                &CancellationToken::new(),
            )
            .unwrap_err();
            assert!(e.message.contains("failed on emulator-5554: wrong device"), "{}", e.message);
        }

        // --- Attach Debugger to Android Process ---

        /// A device with one app in two processes, a process under a name of its own, and a VM no app runs in.
        const RUNNING: &str = r#"
case "$cmd" in
  jdwp) printf '4242\n4243\n4244\n77\n'; sleep 30;;
  "shell ps"*) printf '  PID   UID NAME\n    1     0 init\n   77     0 <pre-initialized>\n 4243 10321 com.example.notes.free.debug:remote\n 4242 10321 com.example.notes.free.debug\n 4244 1010400 sync.worker\n';;
  "shell pm list packages -U") printf 'package:com.example.notes.free.debug uid:10321\npackage:com.example.sync uid:10400,1010400\npackage:android uid:1000\n';;
  "forward tcp:0 jdwp:"*) echo PORT;;
  "forward --remove"*) ;;
  *) echo "unexpected $cmd" >&2; exit 3;;
esac"#;

        fn process(pid: u32, name: &str) -> AndroidProcess {
            AndroidProcess { pid, name: name.into(), package: name.split(':').next().unwrap().into() }
        }

        /// The app's end of the forward: does `answer` with each connection. Returns its port.
        fn vm(answer: impl Fn(TcpStream) + Send + 'static) -> u16 {
            let listener = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
            let port = listener.local_addr().unwrap().port();
            std::thread::spawn(move || listener.incoming().flatten().for_each(answer));
            port
        }

        fn accepts_a_debugger(mut c: TcpStream) {
            let mut hello = [0u8; 14];
            c.read_exact(&mut hello).unwrap();
            assert_eq!(hello, HANDSHAKE);
            c.write_all(&hello).unwrap();
        }

        fn running(port: u16) -> Fake {
            fake(&RUNNING.replace("PORT", &port.to_string()))
        }

        fn list(f: &Fake) -> IdeResult<Vec<AndroidProcess>> {
            processes_with(&f.exe, SERIAL, &CancellationToken::new())
        }

        #[test]
        fn lists_every_process_of_a_package_with_its_package() {
            let f = running(1);
            assert_eq!(
                list(&f).unwrap(),
                [
                    process(4242, APP),
                    process(4243, &format!("{APP}:remote")),
                    // Named by `android:process`, in a work profile: the uid tells its package.
                    AndroidProcess { pid: 4244, name: "sync.worker".into(), package: "com.example.sync".into() },
                ]
            );
            assert!(f.calls().iter().all(|c| c.starts_with(&format!("-s {SERIAL} "))), "{:?}", f.calls());
        }

        #[test]
        fn lists_by_process_name_where_pm_cannot_tell_uids() {
            let f = fake(
                &RUNNING
                    .replace(
                        r#""shell pm list packages -U") "#,
                        r#""shell pm list packages -U") echo 'Error: unknown option: -U' >&2; exit 1; "#,
                    )
                    .replace("  PID   UID NAME", "USER PID NAME")
                    .replace(" 10321 ", " ")
                    .replace("\\n 4242 ", "\\nu0_a321 4242 ")
                    .replace("\\n 4243 ", "\\nu0_a321 4243 "),
            );
            let names: Vec<_> = list(&f).unwrap().into_iter().map(|p| (p.pid, p.package)).collect();
            assert!(names.contains(&(4242, APP.into())) && names.contains(&(4243, APP.into())), "{names:?}");
        }

        #[test]
        fn a_device_without_debuggable_processes_lists_none() {
            let f = fake(&RUNNING.replace(r"printf '4242\n4243\n4244\n77\n'; ", ""));
            assert_eq!(list(&f).unwrap(), []);
            assert_eq!(f.calls().len(), 1, "nothing to look up: {:?}", f.calls());
        }

        #[test]
        fn listing_a_disconnected_device_says_so() {
            let f = fake(r#"echo "adb: device '$serial' not found" >&2; exit 1"#);
            let e = list(&f).unwrap_err();
            assert!(e.message.contains("device 'R5GL72BXTLY' not found"), "{}", e.message);
        }

        #[test]
        fn a_running_process_is_attached_to_without_starting_or_stopping_the_app() {
            let port = vm(accepts_a_debugger);
            let f = running(port);
            let remote = process(4243, &format!("{APP}:remote"));
            let t = attach_with(&f.exe, SERIAL, &remote, &CancellationToken::new()).unwrap();
            assert_eq!(t, AndroidDebugTarget { pid: 4243, port, launched: false });
            assert!(f.calls().contains(&format!("-s {SERIAL} forward tcp:0 jdwp:4243")));
            stop_with(&f.exe, SERIAL, APP, t.port);
            let calls = f.calls();
            assert_eq!(calls.last().unwrap(), &format!("-s {SERIAL} forward --remove tcp:{port}"));
            assert!(!calls.iter().any(|c| c.contains("shell am")), "the app is left alone: {calls:?}");
        }

        #[test]
        fn a_process_that_exited_is_reported_at_once() {
            let f = running(1);
            let e =
                attach_with(&f.exe, SERIAL, &process(9999, "com.example.gone"), &CancellationToken::new()).unwrap_err();
            assert_eq!(e.kind, ide_core::error::ErrorKind::NotFound);
            assert_eq!(e.message, "com.example.gone (process 9999) is no longer running on R5GL72BXTLY");
            assert!(!f.calls().iter().any(|c| c.contains("forward")), "{:?}", f.calls());
        }

        #[test]
        fn a_restarted_process_names_its_new_pid() {
            let f = running(1);
            let e = attach_with(&f.exe, SERIAL, &process(4100, APP), &CancellationToken::new()).unwrap_err();
            assert!(e.message.contains("process 4100 has exited, it is process 4242 now"), "{}", e.message);
        }

        #[test]
        fn a_pid_taken_over_by_another_process_is_not_attached_to() {
            let f = running(1);
            let e =
                attach_with(&f.exe, SERIAL, &process(4242, "com.example.gone"), &CancellationToken::new()).unwrap_err();
            assert!(e.message.contains("is no longer running"), "{}", e.message);
            assert!(!f.calls().iter().any(|c| c.contains("forward")), "{:?}", f.calls());
        }

        #[test]
        fn a_process_held_by_another_debugger_says_so_and_drops_the_forward() {
            // ART accepts a second debugger's connection and closes it.
            let port = vm(drop);
            let f = running(port);
            let e = attach_with(&f.exe, SERIAL, &process(4242, APP), &CancellationToken::new()).unwrap_err();
            assert!(
                e.message.starts_with("Another debugger is attached to com.example.notes.free.debug"),
                "{}",
                e.message
            );
            let calls = f.calls();
            assert_eq!(calls.last().unwrap(), &format!("-s {SERIAL} forward --remove tcp:{port}"));
            assert!(started().is_empty());
        }

        #[test]
        fn a_frozen_process_is_not_called_occupied() {
            let port = vm(drop);
            let frozen = format!("[ \"$cmd\" = 'shell am isfrozen {APP}' ] && {{ echo true; exit 0; }}\n{RUNNING}");
            let f = fake(&frozen.replace("PORT", &port.to_string()));
            let e = attach_with(&f.exe, SERIAL, &process(4242, APP), &CancellationToken::new()).unwrap_err();
            assert!(e.message.contains("Android froze it in the background"), "{}", e.message);
            assert!(f.calls().contains(&format!("-s {SERIAL} forward --remove tcp:{port}")));
        }

        #[test]
        fn a_process_that_dies_during_the_handshake_is_not_called_occupied() {
            let port = vm(drop);
            let f = fake(
                &RUNNING
                    .replace(
                        "\"forward tcp:0 jdwp:\"*) echo PORT;;",
                        &format!("\"forward tcp:0 jdwp:\"*) touch \"$STATE.dead\"; echo {port};;"),
                    )
                    .replace(
                        "\"shell ps\"*) ",
                        "\"shell ps\"*) [ -f \"$STATE.dead\" ] && { echo '  PID   UID NAME'; exit 0; }; ",
                    ),
            );
            let e = attach_with(&f.exe, SERIAL, &process(4242, APP), &CancellationToken::new()).unwrap_err();
            assert!(e.message.contains("is no longer running"), "{}", e.message);
            assert!(f.calls().contains(&format!("-s {SERIAL} forward --remove tcp:{port}")));
        }

        #[test]
        fn stop_while_a_frozen_process_does_not_answer_cancels_and_drops_the_forward() {
            let held = std::sync::Mutex::new(Vec::new());
            let port = vm(move |c| held.lock().unwrap().push(c));
            let f = running(port);
            let cancel = CancellationToken::new();
            let c = cancel.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(1500));
                c.cancel();
            });
            let e = attach_with(&f.exe, SERIAL, &process(4242, APP), &cancel).unwrap_err();
            assert_eq!(e.kind, ide_core::error::ErrorKind::Cancelled);
            assert!(f.calls().contains(&format!("-s {SERIAL} forward --remove tcp:{port}")));

            let e = attach_with(&f.exe, SERIAL, &process(4242, APP), &CancellationToken::new()).unwrap_err();
            assert!(e.message.contains("does not answer the debugger"), "{}", e.message);
        }

        #[test]
        fn only_the_process_s_own_device_is_used() {
            let port = vm(accepts_a_debugger);
            let f = fake(&format!(
                "[ \"$serial\" = {SERIAL} ] || {{ echo \"device '$serial' not found\" >&2; exit 1; }}\n{}",
                RUNNING.replace("PORT", &port.to_string())
            ));
            let e = attach_with(&f.exe, "emulator-5554", &process(4242, APP), &CancellationToken::new()).unwrap_err();
            assert!(e.message.contains("device 'emulator-5554' not found"), "{}", e.message);
            attach_with(&f.exe, SERIAL, &process(4242, APP), &CancellationToken::new()).unwrap();
        }
    }
}
