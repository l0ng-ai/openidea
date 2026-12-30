//! A stopped run reports its exit only once the whole process group is gone, so the next
//! start cannot meet a port the previous process still holds.

use ide_core::{IdeEvent, RunId, SharedSink};
use ide_run::{ProcessManager, RunConfig, RunInfo, StartOptions};
use parking_lot::Mutex;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::{Child, Command};
use std::sync::Arc;
use std::sync::mpsc::{self, Receiver};
use std::time::{Duration, Instant};

fn channel_sink() -> (SharedSink, Receiver<IdeEvent>) {
    let (tx, events) = mpsc::channel();
    let tx = Mutex::new(tx);
    let sink: SharedSink = Arc::new(move |e: IdeEvent| {
        let _ = tx.lock().send(e);
    });
    (sink, events)
}

fn wait_exit(events: &Receiver<IdeEvent>, id: RunId, timeout: Duration) -> Option<i32> {
    let deadline = Instant::now() + timeout;
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        match events.recv_timeout(left).expect("RunExited event") {
            IdeEvent::RunExited { run, code } if run == id => return code,
            _ => {}
        }
    }
}

fn wait_for(what: &str, mut ready: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !ready() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(20));
    }
}

fn assert_still_running(events: &Receiver<IdeEvent>, timeout: Duration) {
    let event = events.recv_timeout(timeout);
    assert!(
        matches!(event, Err(mpsc::RecvTimeoutError::Timeout)),
        "run exited before shutdown was released: {event:?}"
    );
}

#[test]
fn a_stopped_run_keeps_its_port_until_the_group_is_gone() {
    stopped_launcher_with_descendant(false);
}

#[test]
fn a_second_stop_reaches_descendants_after_the_launcher_exits() {
    stopped_launcher_with_descendant(true);
}

fn stopped_launcher_with_descendant(force: bool) {
    let tmp = tempfile::tempdir().unwrap();
    let (sink, events) = channel_sink();
    let pm = Arc::new(ProcessManager::new());
    // The `mvn`-starts-a-JVM shape: the direct child dies on SIGINT while the process it
    // started ignores it and keeps its socket open until the test releases it.
    let script = tmp.path().join("hold.py");
    std::fs::write(
        &script,
        "import pathlib, signal, socket, sys, time\n\
         signal.signal(signal.SIGINT, signal.SIG_IGN)\n\
         s = socket.socket(); s.bind(('127.0.0.1', 0)); s.listen()\n\
         open(sys.argv[1], 'w').write(str(s.getsockname()[1]))\n\
         while not pathlib.Path(sys.argv[2]).exists(): time.sleep(0.01)\n",
    )
    .unwrap();
    let port_file = tmp.path().join("port");
    let release_file = tmp.path().join("release");
    let config = RunConfig {
        id: "boot".into(),
        name: "boot".into(),
        kind: "shell".into(),
        command: "/bin/sh".into(),
        args: vec![
            "-c".into(),
            "python3 \"$1\" \"$2\" \"$3\" & sleep 60".into(),
            "sh".into(),
            script.display().to_string(),
            port_file.display().to_string(),
            release_file.display().to_string(),
        ],
        cwd: None,
        env: BTreeMap::new(),
        detected: false,
        is_test: false,
        debug_adapter: None,
        allow_parallel: false,
        extras: Default::default(),
    };
    let info = pm.start(tmp.path(), &config, &StartOptions::default(), sink, Box::new(|_| {})).expect("start");
    wait_for("the listening port", || {
        std::fs::read_to_string(&port_file).ok().is_some_and(|text| text.trim().parse::<u16>().is_ok())
    });
    let port: u16 = std::fs::read_to_string(&port_file).expect("port").trim().parse().unwrap();

    pm.stop(info.id).unwrap();
    let pid = info.pid.expect("child pid") as libc::pid_t;
    wait_for("the direct child to exit", || unsafe { libc::kill(pid, 0) != 0 });
    let exit = events.recv_timeout(Duration::from_secs(1));
    let port_held = std::net::TcpStream::connect(("127.0.0.1", port)).is_ok();
    if force {
        let (tx, rx) = mpsc::channel();
        let pm = pm.clone();
        std::thread::spawn(move || {
            let _ = tx.send(pm.stop(info.id));
        });
        let result = rx.recv_timeout(Duration::from_secs(1));
        if result.is_err() {
            std::fs::write(&release_file, "").unwrap();
        }
        result.expect("second Stop blocked waiting for the run's pid lock").unwrap();
    } else {
        std::fs::write(&release_file, "").unwrap();
    }
    assert!(
        matches!(exit, Err(mpsc::RecvTimeoutError::Timeout)),
        "run exited while its descendant held the port: {exit:?}"
    );
    assert!(port_held, "the descendant still holds its port");
    let code = wait_exit(&events, info.id, Duration::from_secs(20));
    assert!(code.is_some(), "the run reports its exit");
    assert!(
        std::net::TcpStream::connect(("127.0.0.1", port)).is_err(),
        "the port is still bound when the run reports finished"
    );
}

#[test]
fn a_first_stop_does_not_kill_a_program_that_is_still_shutting_down() {
    let tmp = tempfile::tempdir().unwrap();
    let (sink, events) = channel_sink();
    let pm = ProcessManager::new();
    // Ignores SIGINT until stdin releases the shutdown, like a slow Spring Boot shutdown.
    // A first Stop must wait even past the grace period instead of killing it (exit code 137).
    let script = tmp.path().join("slow.py");
    let ready_file = tmp.path().join("ready");
    std::fs::write(
        &script,
        "import pathlib, signal, sys\n\
         signal.signal(signal.SIGINT, signal.SIG_IGN)\n\
         pathlib.Path(sys.argv[1]).touch()\n\
         sys.stdin.readline()\n",
    )
    .unwrap();
    let config = RunConfig {
        id: "slow".into(),
        name: "slow".into(),
        kind: "shell".into(),
        command: "python3".into(),
        args: vec![script.display().to_string(), ready_file.display().to_string()],
        cwd: None,
        env: BTreeMap::new(),
        detected: false,
        is_test: false,
        debug_adapter: None,
        allow_parallel: false,
        extras: Default::default(),
    };
    let info = pm.start(tmp.path(), &config, &StartOptions::default(), sink, Box::new(|_| {})).expect("start");
    wait_for("the SIGINT handler", || ready_file.exists());
    pm.stop_with_grace(info.id, Duration::from_millis(100)).unwrap();
    assert_still_running(&events, Duration::from_secs(1));
    pm.write_stdin(info.id, "finish shutdown\n").unwrap();
    let code = wait_exit(&events, info.id, Duration::from_secs(10));
    assert_eq!(code, Some(0), "the program exited by itself, not by SIGKILL");
}

#[test]
fn a_second_stop_kills_a_program_that_ignores_the_first() {
    let tmp = tempfile::tempdir().unwrap();
    let (sink, events) = channel_sink();
    let pm = ProcessManager::new();
    let script = tmp.path().join("stuck.py");
    let ready_file = tmp.path().join("ready");
    std::fs::write(
        &script,
        "import pathlib, signal, sys\n\
         signal.signal(signal.SIGINT, signal.SIG_IGN)\n\
         pathlib.Path(sys.argv[1]).touch()\n\
         sys.stdin.readline()\n",
    )
    .unwrap();
    let config = RunConfig {
        id: "stuck".into(),
        name: "stuck".into(),
        kind: "shell".into(),
        command: "python3".into(),
        args: vec![script.display().to_string(), ready_file.display().to_string()],
        cwd: None,
        env: BTreeMap::new(),
        detected: false,
        is_test: false,
        debug_adapter: None,
        allow_parallel: false,
        extras: Default::default(),
    };
    let info = pm.start(tmp.path(), &config, &StartOptions::default(), sink, Box::new(|_| {})).expect("start");
    wait_for("the SIGINT handler", || ready_file.exists());
    pm.stop(info.id).unwrap();
    assert_still_running(&events, Duration::from_millis(200));
    pm.stop(info.id).unwrap();
    let code = wait_exit(&events, info.id, Duration::from_secs(10));
    assert_eq!(code, Some(137), "the second Stop SIGKILLs");
}

/// The shape of a run delegated to Gradle: the run's process is only the client, and the
/// application is a JVM the daemon started outside the run's process group.
struct DelegatedRun {
    tmp: tempfile::TempDir,
    java: PathBuf,
    /// Unique to the test: those running beside it have applications too.
    token: String,
    stop_command: Option<String>,
    apps: Vec<Child>,
}

impl DelegatedRun {
    fn new() -> Self {
        let tmp = tempfile::tempdir().unwrap();
        // A process counts as a JVM by its executable's name; bash can outlive its client on request.
        let java = tmp.path().join("jdk/bin/java");
        std::fs::create_dir_all(java.parent().unwrap()).unwrap();
        // Not `fs::copy`: a test forking meanwhile would inherit the open file, and starting it would fail.
        assert!(Command::new("cp").arg("/bin/bash").arg(&java).status().unwrap().success());
        // macOS kills a copy of a system program that still has Apple's signature.
        #[cfg(target_os = "macos")]
        assert!(Command::new("codesign").args(["-f", "-s", "-"]).arg(&java).output().unwrap().status.success());
        let token = format!("-Dopenidea.run.token={}", tmp.path().display());
        Self { tmp, java, token, stop_command: None, apps: Vec::new() }
    }

    fn start(&self, pm: &ProcessManager, sink: SharedSink) -> RunInfo {
        let mut config = RunConfig {
            id: "gradle".into(),
            name: "gradle".into(),
            kind: "gradle".into(),
            command: self.java.display().to_string(),
            args: ["-c", "sleep 60; :", "-Dorg.gradle.appname=gradlew", "-jar", "gradle-wrapper.jar", &self.token]
                .map(Into::into)
                .to_vec(),
            cwd: None,
            env: BTreeMap::new(),
            detected: false,
            is_test: false,
            debug_adapter: None,
            allow_parallel: true,
            extras: Default::default(),
        };
        config.extras.stop_command = self.stop_command.clone();
        pm.start(self.tmp.path(), &config, &StartOptions::default(), sink, Box::new(|_| {})).expect("start")
    }

    /// Starts an application that exits once `release` exists, and waits until it runs: before that
    /// the process table does not show it as a JVM (a new executable takes macOS a moment to start).
    fn fork_app(&mut self) -> usize {
        use std::os::unix::process::CommandExt;
        let release = self.release_file(self.apps.len());
        let started = self.tmp.path().join(format!("started-{}", self.apps.len()));
        let app = Command::new(&self.java)
            .args(["-c", ": > \"$3\"; while [ ! -e \"$2\" ]; do sleep 0.05; done", "java", &self.token])
            .arg(release)
            .arg(&started)
            // As when the build script hands Gradle's system properties on to the application.
            .arg("-Dorg.gradle.appname=gradlew")
            .process_group(0)
            .spawn()
            .expect("start the application");
        self.apps.push(app);
        wait_for("the application to start", || started.exists());
        self.apps.len() - 1
    }

    fn release_file(&self, app: usize) -> PathBuf {
        self.tmp.path().join(format!("release-{app}"))
    }

    fn exited(&mut self, app: usize) -> bool {
        self.apps[app].try_wait().unwrap().is_some()
    }
}

impl Drop for DelegatedRun {
    fn drop(&mut self) {
        for app in &mut self.apps {
            let _ = app.kill();
            let _ = app.wait();
        }
    }
}

#[test]
fn a_stopped_gradle_run_ends_with_the_application_its_daemon_started() {
    let mut run = DelegatedRun::new();
    let (sink, events) = channel_sink();
    let pm = ProcessManager::new();
    let info = run.start(&pm, sink);
    let app = run.fork_app();

    pm.stop(info.id).unwrap();
    assert_still_running(&events, Duration::from_millis(1500));
    assert!(pm.list().iter().any(|r| r.id == info.id && r.running));
    assert_eq!(pm.pid(info.id), None, "the client's pid is free for another process");
    assert!(!run.exited(app), "a first Stop leaves the application to shut down");

    std::fs::write(run.release_file(app), "").unwrap();
    wait_for("the application to exit", || run.exited(app));
    wait_exit(&events, info.id, Duration::from_secs(5));
}

#[test]
fn a_second_stop_ends_a_gradle_run_without_its_application() {
    let mut run = DelegatedRun::new();
    let (sink, events) = channel_sink();
    let pm = ProcessManager::new();
    let info = run.start(&pm, sink);
    let app = run.fork_app();

    pm.stop(info.id).unwrap();
    assert_still_running(&events, Duration::from_millis(1500));
    pm.stop(info.id).unwrap();
    wait_exit(&events, info.id, Duration::from_secs(5));
    assert!(!run.exited(app), "the application is the daemon's to end");
}

#[test]
fn killing_a_projects_runs_ends_a_stopped_gradle_run_without_its_application() {
    let kills: [fn(&ProcessManager, &Path); 2] = [|pm, root| pm.kill_project(root), |pm, _| pm.kill_all()];
    for kill in kills {
        let mut run = DelegatedRun::new();
        let (sink, events) = channel_sink();
        let pm = ProcessManager::new();
        let info = run.start(&pm, sink);
        run.fork_app();
        pm.stop(info.id).unwrap();
        // The client is gone and the run waits for the application.
        let deadline = Instant::now() + Duration::from_secs(5);
        while pm.list().iter().any(|r| r.pid.is_some()) {
            assert!(Instant::now() < deadline, "the client did not end");
            std::thread::sleep(Duration::from_millis(20));
        }

        kill(&pm, run.tmp.path());
        wait_exit(&events, info.id, Duration::from_secs(5));
    }
}

#[test]
fn a_gradle_run_with_a_stop_command_does_not_wait_for_its_application() {
    let mut run = DelegatedRun::new();
    run.stop_command = Some("true".into());
    let (sink, events) = channel_sink();
    let pm = ProcessManager::new();
    let info = run.start(&pm, sink);
    run.fork_app();

    pm.stop_with_grace(info.id, Duration::from_millis(100)).unwrap();
    wait_exit(&events, info.id, Duration::from_secs(5));
}

#[test]
fn a_gradle_run_does_not_wait_for_applications_it_cannot_tell_apart() {
    let mut run = DelegatedRun::new();
    let (sink, events) = channel_sink();
    let pm = ProcessManager::new();
    // One application is older than the run; then two could be the run's own.
    run.fork_app();
    std::thread::sleep(Duration::from_millis(1100));
    let first = run.start(&pm, sink.clone());
    pm.stop(first.id).unwrap();
    wait_exit(&events, first.id, Duration::from_secs(5));
    let second = run.start(&pm, sink);
    run.fork_app();
    run.fork_app();
    pm.stop(second.id).unwrap();
    wait_exit(&events, second.id, Duration::from_secs(5));
}

#[test]
fn a_gradle_run_does_not_wait_when_its_configuration_runs_twice() {
    // Whichever stops first: its application may still be shutting down when the other stops.
    for order in [[0, 1], [1, 0]] {
        let mut run = DelegatedRun::new();
        let (sink, events) = channel_sink();
        let pm = ProcessManager::new();
        let runs = [run.start(&pm, sink.clone()), run.start(&pm, sink)];
        run.fork_app();
        for i in order {
            pm.stop(runs[i].id).unwrap();
            wait_exit(&events, runs[i].id, Duration::from_secs(5));
        }
    }
}

#[test]
fn a_gradle_run_does_not_wait_for_the_client_of_another_ide() {
    let run = DelegatedRun::new();
    let (sink, events) = channel_sink();
    let pm = ProcessManager::new();
    let other_ide = ProcessManager::new();
    let info = run.start(&pm, sink);
    let (other_sink, _other_events) = channel_sink();
    run.start(&other_ide, other_sink);

    pm.stop(info.id).unwrap();
    wait_exit(&events, info.id, Duration::from_secs(5));
}
