//! Debugging an app on a device over ART's JDWP (Android Studio's Debug button): start the app
//! waiting for a debugger (`am start -D`), wait for its process in `adb jdwp`, forward a local
//! port to it (`adb forward tcp:0 jdwp:<pid>`); the JDWP debug adapter then attaches to that port.
//! [`stop`] removes the forward and, when the IDE started the app, force-stops it.

use crate::process;
use ide_core::cli_process::{Poll, Stream};
use ide_core::{CancellationToken, IdeError, IdeResult};
use std::collections::HashSet;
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

fn shell_arg(arg: &str) -> String {
    crate::run::shell_line(&[arg.to_owned()])
}

/// Fails unless `app` is installed on the device and debuggable (a release build isn't).
fn check_debuggable(exe: &Path, serial: &str, app: &str, cancel: &CancellationToken) -> IdeResult<()> {
    if app.is_empty() || app.starts_with('-') {
        return Err(IdeError::invalid(format!("'{app}' is not an Android application id")));
    }
    let quoted_app = shell_arg(app);
    let dumpsys = call(exe, serial, &["shell", "dumpsys", "package", &quoted_app], cancel)?;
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

/// The pid of the process named `app` in `ps` output: the header names the PID column,
/// the process name is the last one (`ps -A -o PID,NAME`, and the older `ps` of Android 7 and before).
fn pid_of(ps: &str, app: &str) -> Option<u32> {
    let mut lines = ps.lines();
    let pid_column = lines.next()?.split_whitespace().position(|c| c == "PID")?;
    lines.find_map(|l| {
        let cols: Vec<&str> = l.split_whitespace().collect();
        (cols.last() == Some(&app)).then(|| cols.get(pid_column)?.parse().ok()).flatten()
    })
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

/// The VMs `adb jdwp` lists right now. Most devices end it after the list; some keep it open, yet
/// print no later VM through a pipe. So each call starts it afresh, reads the list and stops it.
fn jdwp_snapshot(exe: &Path, serial: &str, cancel: &CancellationToken) -> IdeResult<HashSet<u32>> {
    let stream_cancel = cancel.child_token();
    let mut jdwp = process::lines(adb(exe, serial, &["jdwp"]), &stream_cancel)?;
    let mut vms = HashSet::new();
    let mut stderr = Vec::new();
    let deadline = Instant::now() + SNAPSHOT;
    // Whether adb ended by itself.
    let ended = loop {
        // Lines of the list arrive together: a pause after the first one ends it.
        let wait = if vms.is_empty() { deadline.saturating_duration_since(Instant::now()) } else { LIST_PAUSE };
        match jdwp.poll(&stream_cancel, wait) {
            Ok(Poll::Line(Stream::Stdout, line)) => vms.extend(line.trim().parse::<u32>().ok()),
            Ok(Poll::Line(Stream::Stderr, line)) if !line.trim().is_empty() => stderr.push(line),
            Ok(Poll::Timeout) => break Ok(false),
            Ok(Poll::Finished) => break Ok(true),
            Ok(_) => {}
            Err(e) => break Err(e),
        }
        if Instant::now() >= deadline {
            break Ok(false);
        }
    };
    if !matches!(ended, Ok(true)) {
        stream_cancel.cancel();
        let _ = jdwp.poll(&stream_cancel, Duration::ZERO);
        return ended.map(|_| vms);
    }
    if jdwp.finish(&stream_cancel)?.success() {
        return Ok(vms);
    }
    // adb fails at once when the device is gone.
    let said = stderr.join("\n");
    Err(IdeError::unavailable(if said.is_empty() {
        format!("adb jdwp on {serial} stopped: is the device still connected?")
    } else {
        format!("adb jdwp on {serial} stopped: {said}")
    }))
}

/// Waits until `app`'s process (or process `pid`, when given) is in `adb jdwp`: its VM accepts a debugger.
fn wait_for_jdwp(
    exe: &Path,
    serial: &str,
    app: &str,
    pid: Option<u32>,
    wait: Duration,
    cancel: &CancellationToken,
) -> IdeResult<u32> {
    let deadline = Instant::now() + wait;
    let mut found = pid;
    loop {
        if pid.is_none() {
            let ps = call(exe, serial, &["shell", "ps -A -o PID,NAME 2>/dev/null || ps"], cancel)?;
            found = pid_of(&ps, app);
        }
        if let Some(p) = found
            && jdwp_snapshot(exe, serial, cancel)?.contains(&p)
        {
            return Ok(p);
        }
        // Stop during the last list is a cancel, not a timeout.
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        if Instant::now() >= deadline {
            return Err(IdeError::new(
                ide_core::error::ErrorKind::TimedOut,
                match (pid, found) {
                    (Some(p), _) => {
                        format!("process {p} of {app} is not in adb jdwp: is the app debuggable and still running?")
                    }
                    (None, None) => {
                        format!("{app} did not start on {serial} within {} s: check Logcat for a crash", wait.as_secs())
                    }
                    (None, Some(p)) => format!(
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

/// With `activity`, starts `app` waiting for a debugger; else (`pid`, or the running process of
/// `app`) the app already runs. Then waits for its VM in `adb jdwp` and forwards a local port to it.
/// `stop_app`: the app was started for this session by someone else (a run). An app started for the
/// session is force-stopped when it ends, and when this fails or is cancelled.
#[allow(clippy::too_many_arguments)]
pub fn start_with(
    exe: &Path,
    serial: &str,
    app: &str,
    activity: Option<&str>,
    pid: Option<u32>,
    stop_app: bool,
    wait: Duration,
    cancel: &CancellationToken,
) -> IdeResult<AndroidDebugTarget> {
    let mut launched = stop_app;
    let attached = attach(exe, serial, app, activity, pid, wait, cancel, &mut launched);
    match attached {
        Ok((pid, port)) => {
            let target = AndroidDebugTarget { pid, port, launched };
            started().push((serial.to_owned(), app.to_owned(), target.clone()));
            Ok(target)
        }
        Err(e) => {
            if launched {
                // Left alone it would wait for a debugger forever.
                let _ = call(exe, serial, &["shell", "am", "force-stop", &shell_arg(app)], &CancellationToken::new());
            }
            Err(e)
        }
    }
}

/// The steps of [`start_with`]: the process and the port forwarded to it. Sets `launched` once it
/// may have started the app.
#[allow(clippy::too_many_arguments)]
fn attach(
    exe: &Path,
    serial: &str,
    app: &str,
    activity: Option<&str>,
    pid: Option<u32>,
    wait: Duration,
    cancel: &CancellationToken,
    launched: &mut bool,
) -> IdeResult<(u32, u16)> {
    check_debuggable(exe, serial, app, cancel)?;
    let quoted_app = shell_arg(app);
    if let Some(activity) = activity {
        if activity.is_empty() || activity.starts_with('-') {
            return Err(IdeError::invalid(format!("'{activity}' is not an Android activity name")));
        }
        let component = format!("{app}/{activity}");
        let quoted_component = shell_arg(&component);
        *launched = true;
        // -S stops a running instance first, so the process found next is the one waiting for us.
        let out = call(exe, serial, &["shell", "am", "start", "-D", "-S", "-n", &quoted_component], cancel)?;
        if let Some(e) = start_error(&out) {
            return Err(IdeError::unavailable(format!("am start {component} failed: {e}")));
        }
    }
    // A started app is a new process: a pid from before names the one -S stopped.
    let pid = if activity.is_some() { None } else { pid };
    let pid = wait_for_jdwp(exe, serial, app, pid, wait, cancel)?;
    Ok((pid, forward(exe, serial, pid, cancel)?))
}

/// Undoes what [`start_with`] set up for `app` on `serial` at `port`: removes the forward and,
/// when it started the app, force-stops it. Anything it didn't set up is left alone. A device that
/// is gone took its forwards with it, so failures are ignored; a failed removal is tried once more.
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
    let remove = || call(exe, serial, &["forward", "--remove", &port], &cancel);
    let removed = remove();
    if target.launched {
        let quoted_app = shell_arg(app);
        let _ = call(exe, serial, &["shell", "am", "force-stop", &quoted_app], &cancel);
    }
    if removed.is_err() {
        let _ = remove();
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
            fn start(
                &self,
                activity: Option<&str>,
                pid: Option<u32>,
                cancel: &CancellationToken,
            ) -> IdeResult<AndroidDebugTarget> {
                start_with(&self.exe, SERIAL, APP, activity, pid, false, Duration::from_secs(3), cancel)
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
            let t = f.start(Some("com.example.notes.MainActivity"), None, &CancellationToken::new()).unwrap();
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
        fn a_running_app_is_attached_to_without_starting_or_stopping_it() {
            let f = fake(&HAPPY.replace("[ -f \"$STATE.started\" ] && ", ""));
            let t = f.start(None, Some(4242), &CancellationToken::new()).unwrap();
            assert_eq!(t, AndroidDebugTarget { pid: 4242, port: 38211, launched: false });
            stop_with(&f.exe, SERIAL, APP, t.port);
            let calls = f.calls();
            assert!(
                !calls.iter().any(|c| c.contains("am start") || c.contains("force-stop") || c.contains(" ps")),
                "{calls:?}"
            );
            assert!(calls.contains(&format!("-s {SERIAL} forward --remove tcp:38211")));
        }

        #[test]
        fn an_app_that_never_shows_up_times_out_and_is_stopped() {
            let f = fake(&HAPPY.replace(
                "jdwp) echo 1000; [ -f \"$STATE.started\" ] && echo 4242; sleep 30;;",
                "jdwp) echo 1000; sleep 30;;",
            ));
            let started = Instant::now();
            let e = f.start(Some(".MainActivity"), None, &CancellationToken::new()).unwrap_err();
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
            let e = f.start(Some(".MainActivity"), None, &CancellationToken::new()).unwrap_err();
            assert!(e.message.contains("did not start on R5GL72BXTLY within 3 s: check Logcat"), "{}", e.message);
        }

        #[test]
        fn a_release_build_is_refused_before_anything_starts() {
            let f = fake(&HAPPY.replace("DEBUGGABLE ", ""));
            let e = f.start(Some(".MainActivity"), None, &CancellationToken::new()).unwrap_err();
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
            let e = f.start(Some(".MainActivity"), None, &CancellationToken::new()).unwrap_err();
            assert!(e.message.contains("is not installed on R5GL72BXTLY"), "{}", e.message);
        }

        #[test]
        fn a_missing_activity_fails_with_what_am_start_said() {
            let f = fake(&HAPPY.replace(
                r#"echo "Starting: Intent { cmp=$7 }""#,
                r#"echo "Error: Activity class {x} does not exist.""#,
            ));
            let e = f.start(Some(".Nope"), None, &CancellationToken::new()).unwrap_err();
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
            let t = f.start(Some(".MainActivity"), None, &CancellationToken::new()).unwrap();
            assert_eq!(t.port, 38212);
        }

        #[test]
        fn an_unplugged_device_ends_the_wait_and_teardown_still_succeeds() {
            let gone = r#"echo "adb: device '$serial' not found" >&2; exit 1"#;
            let f = fake(&HAPPY.replace(
                "jdwp) echo 1000; [ -f \"$STATE.started\" ] && echo 4242; sleep 30;;",
                &format!("jdwp) {gone};;"),
            ));
            let e = f.start(Some(".MainActivity"), None, &CancellationToken::new()).unwrap_err();
            assert!(
                e.message.contains("adb jdwp on R5GL72BXTLY stopped: adb: device 'R5GL72BXTLY' not found"),
                "{}",
                e.message
            );

            drop(f);
            // Mid-session: the device goes away after the start; stopping must still work.
            let f = fake(&format!("[ -f \"$STATE.gone\" ] && {{ {gone}; }}\n{HAPPY}"));
            let t = f.start(Some(".MainActivity"), None, &CancellationToken::new()).unwrap();
            std::fs::write(f.dir.path().join("state.gone"), "").unwrap();
            let before = f.calls().len();
            stop_with(&f.exe, SERIAL, APP, t.port);
            let calls = f.calls().split_off(before);
            assert_eq!(calls.iter().filter(|c| c.contains("--remove")).count(), 2, "tried once more: {calls:?}");
            assert_eq!(calls.iter().filter(|c| c.contains("force-stop")).count(), 1, "{calls:?}");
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
            let e = f.start(Some(".MainActivity"), None, &cancel).unwrap_err();
            assert_eq!(e.kind, ide_core::error::ErrorKind::Cancelled);
            assert!(started.elapsed() < Duration::from_secs(10), "not the 30 s of adb jdwp: {:?}", started.elapsed());
            assert!(f.calls().contains(&format!("-s {SERIAL} shell am force-stop {APP}")));
        }

        const JDWP: &str = "jdwp) echo 1000; [ -f \"$STATE.started\" ] && echo 4242; sleep 30;;";

        /// Waits for an app that runs already, with or without `stop_app`.
        fn wait_for_running(f: &Fake, stop_app: bool, cancel: &CancellationToken) -> IdeResult<AndroidDebugTarget> {
            start_with(&f.exe, SERIAL, APP, None, None, stop_app, Duration::from_secs(1), cancel)
        }

        /// `HAPPY` with the app running from the start and `jdwp` answering with `script`.
        fn running_with_jdwp(script: &str) -> String {
            HAPPY.replace(JDWP, &format!("jdwp) {script};;")).replace("[ -f \"$STATE.started\" ] && ", "")
        }

        #[test]
        fn a_jdwp_list_that_ends_normally_is_used() {
            let f = fake(&running_with_jdwp("echo 1000; echo 4242"));
            assert_eq!(wait_for_running(&f, false, &CancellationToken::new()).unwrap().pid, 4242);
            drop(f);
            // Empty at first: the app's VM is in the next list.
            let f =
                fake(&running_with_jdwp("if [ -f \"$STATE.asked\" ]; then echo 4242; else touch \"$STATE.asked\"; fi"));
            assert_eq!(f.start(None, None, &CancellationToken::new()).unwrap().pid, 4242);
        }

        #[test]
        fn a_jdwp_list_that_ends_with_a_failure_is_an_error() {
            let f = fake(&running_with_jdwp("echo 4242; echo 'adb: device offline' >&2; exit 1"));
            let e = wait_for_running(&f, false, &CancellationToken::new()).unwrap_err();
            assert!(e.message.contains("stopped: adb: device offline"), "{}", e.message);
        }

        #[test]
        fn a_run_started_app_is_stopped_when_attaching_fails_and_any_other_left_running() {
            let happy = running_with_jdwp("echo 4242");
            let scenarios = [
                ("timeout", running_with_jdwp("echo 1000")),
                ("forward", happy.replace("echo 38211", "echo 'cannot forward' >&2; exit 1")),
                ("not debuggable", happy.replace("DEBUGGABLE ", "")),
            ];
            for (name, scenario) in scenarios {
                for stop_app in [true, false] {
                    let f = fake(&scenario);
                    wait_for_running(&f, stop_app, &CancellationToken::new()).unwrap_err();
                    let stopped = f.calls().contains(&format!("-s {SERIAL} shell am force-stop {APP}"));
                    assert_eq!(stopped, stop_app, "{name}: {:?}", f.calls());
                }
            }
        }

        #[test]
        fn stop_while_waiting_stops_a_run_started_app_and_leaves_any_other_running() {
            for stop_app in [true, false] {
                let f = fake(&running_with_jdwp("sleep 30"));
                let cancel = CancellationToken::new();
                let c = cancel.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_millis(300));
                    c.cancel();
                });
                let e = wait_for_running(&f, stop_app, &cancel).unwrap_err();
                assert_eq!(e.kind, ide_core::error::ErrorKind::Cancelled);
                let stopped = f.calls().contains(&format!("-s {SERIAL} shell am force-stop {APP}"));
                assert_eq!(stopped, stop_app, "{:?}", f.calls());
            }
        }

        #[test]
        fn stop_undoes_only_what_start_recorded() {
            let f = fake(HAPPY);
            stop_with(&f.exe, SERIAL, APP, 38211);
            assert!(f.calls().is_empty(), "nothing was started: {:?}", f.calls());
            let t = f.start(Some(".MainActivity"), None, &CancellationToken::new()).unwrap();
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
                start_with(&f.exe, SERIAL, APP, None, None, true, Duration::from_secs(3), &CancellationToken::new())
                    .unwrap();
            assert!(t.launched);
            stop_with(&f.exe, SERIAL, APP, t.port);
            assert!(f.calls().contains(&format!("-s {SERIAL} shell am force-stop {APP}")));
        }

        #[test]
        fn a_start_looks_the_process_up_again_rather_than_trusting_a_pid() {
            let f = fake(HAPPY);
            let t = f.start(Some(".MainActivity"), Some(1000), &CancellationToken::new()).unwrap();
            assert_eq!(t.pid, 4242, "1000 is in adb jdwp, but -S stopped it");
        }

        #[test]
        fn an_intent_delivered_to_a_running_instance_is_an_error() {
            let f = fake(&HAPPY.replace(
                r#"echo "Starting: Intent { cmp=$7 }""#,
                r#"echo "Warning: Activity not started, intent has been delivered to currently running top-most instance.""#,
            ));
            let e = f.start(Some(".MainActivity"), None, &CancellationToken::new()).unwrap_err();
            assert!(e.message.contains("Warning: Activity not started"), "{}", e.message);
        }

        #[test]
        fn two_devices_only_the_chosen_one_is_used() {
            // The fake answers only for the chosen serial, like adb with two devices attached.
            let f = fake(&format!("[ \"$serial\" = {SERIAL} ] || {{ echo wrong device >&2; exit 1; }}\n{HAPPY}"));
            f.start(Some(".MainActivity"), None, &CancellationToken::new()).unwrap();
            let e = start_with(
                &f.exe,
                "emulator-5554",
                APP,
                Some(".MainActivity"),
                None,
                false,
                Duration::from_secs(1),
                &CancellationToken::new(),
            )
            .unwrap_err();
            assert!(e.message.contains("failed on emulator-5554: wrong device"), "{}", e.message);
        }

        #[test]
        fn shell_metacharacters_are_quoted_and_invalid_names_rejected() {
            let f = fake(HAPPY);
            let e = start_with(
                &f.exe,
                SERIAL,
                "-bad",
                Some(".MainActivity"),
                None,
                false,
                Duration::from_secs(1),
                &CancellationToken::new(),
            )
            .unwrap_err();
            assert_eq!(e.kind, ide_core::error::ErrorKind::InvalidInput);
            assert!(f.calls().is_empty());

            let e = f.start(Some("-bad"), None, &CancellationToken::new()).unwrap_err();
            assert_eq!(e.kind, ide_core::error::ErrorKind::InvalidInput);

            let _ = f.start(Some("com.example.Outer$Inner"), None, &CancellationToken::new()).unwrap();
            assert!(
                f.calls().contains(&format!("-s {SERIAL} shell am start -D -S -n '{APP}/com.example.Outer$Inner'")),
                "{:?}",
                f.calls()
            );
        }
    }
}
