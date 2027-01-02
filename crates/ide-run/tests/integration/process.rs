use ide_core::{IdeEvent, RunId, SharedSink};
#[cfg(unix)]
use ide_run::CondaEnvironment;
use ide_run::junit::ReportSnapshot;
use ide_run::{OutputChunk, ProcessManager, RunClient, RunConfig, RunInfo, StartOptions};
use parking_lot::Mutex;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver};
use std::time::{Duration, Instant};

struct Harness {
    pm: ProcessManager,
    sink: SharedSink,
    events: Receiver<IdeEvent>,
    root: tempfile::TempDir,
}

fn channel_sink() -> (SharedSink, Receiver<IdeEvent>) {
    let (tx, events) = mpsc::channel();
    let tx = Mutex::new(tx);
    let sink: SharedSink = Arc::new(move |e: IdeEvent| {
        let _ = tx.lock().send(e);
    });
    (sink, events)
}

fn harness() -> Harness {
    let (sink, events) = channel_sink();
    Harness { pm: ProcessManager::new(), sink, events, root: tempfile::tempdir().unwrap() }
}

fn cfg(id: &str, command: &str, args: &[&str]) -> RunConfig {
    RunConfig {
        id: id.into(),
        name: id.into(),
        kind: "shell".into(),
        command: command.into(),
        args: args.iter().map(|s| (*s).to_owned()).collect(),
        cwd: None,
        env: BTreeMap::new(),
        detected: false,
        is_test: false,
        debug_adapter: None,
        allow_parallel: false,
        extras: Default::default(),
    }
}

type Chunks = Arc<Mutex<Vec<OutputChunk>>>;

fn start(h: &Harness, config: &RunConfig) -> (RunId, Chunks) {
    let (info, chunks) = launch(h, config);
    assert!(info.running);
    (info.id, chunks)
}

/// Starts `config` without expecting it to be running yet: `true` may have exited already.
fn start_short(h: &Harness, config: &RunConfig) -> (RunId, Chunks) {
    let (info, chunks) = launch(h, config);
    (info.id, chunks)
}

fn launch(h: &Harness, config: &RunConfig) -> (RunInfo, Chunks) {
    let chunks: Chunks = Arc::default();
    let sink = chunks.clone();
    let info = h
        .pm
        .start(h.root.path(), config, &StartOptions::default(), h.sink.clone(), Box::new(move |c| sink.lock().push(c)))
        .expect("start");
    assert_eq!(info.config_id, config.id);
    (info, chunks)
}

fn wait_exit(h: &Harness, id: RunId, timeout: Duration) -> Option<i32> {
    let deadline = Instant::now() + timeout;
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        match h.events.recv_timeout(left).expect("RunExited event") {
            IdeEvent::RunExited { run, code } if run == id => return code,
            _ => {}
        }
    }
}

fn text(chunks: &Chunks, pick: fn(&OutputChunk) -> Option<&str>) -> String {
    chunks.lock().iter().filter_map(pick).collect()
}

fn stdout(c: &OutputChunk) -> Option<&str> {
    if let OutputChunk::Stdout { text } = c { Some(text) } else { None }
}
fn stderr(c: &OutputChunk) -> Option<&str> {
    if let OutputChunk::Stderr { text } = c { Some(text) } else { None }
}
fn system(c: &OutputChunk) -> Option<&str> {
    if let OutputChunk::System { text } = c { Some(text) } else { None }
}

fn wait_for(chunks: &Chunks, needle: &str) -> String {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let out = text(chunks, stdout);
        if out.contains(needle) {
            return out;
        }
        assert!(Instant::now() < deadline, "timed out waiting for {needle:?}; got {out:?}");
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[test]
fn descendant_output_after_exit_does_not_hold_run_open() {
    let h = harness();
    let config = cfg("t:yes-bg", "/bin/sh", &["-c", "(yes) & exit 0"]);
    let (id, _chunks) = start_short(&h, &config);
    let deadline = Instant::now() + Duration::from_secs(2);
    let code = wait_exit(&h, id, deadline.saturating_duration_since(Instant::now()));
    assert_eq!(code, Some(0));
    assert!(Instant::now() < deadline, "RunExited arrived only after the drain deadline window");
}

#[test]
fn output_streams_and_exit_code() {
    let h = harness();
    let config = cfg("t:out", "/bin/sh", &["-c", "printf 'out \\344\\270\\255'; printf 'err' >&2; exit 7"]);
    let (id, chunks) = start(&h, &config);
    assert_eq!(wait_exit(&h, id, Duration::from_secs(10)), Some(7));

    let all = chunks.lock().clone();
    match &all[0] {
        OutputChunk::System { text } => assert!(text.starts_with("/bin/sh -c 'printf"), "{text}"),
        other => panic!("first chunk must echo the command, got {other:?}"),
    }
    assert!(
        matches!(all.last(), Some(OutputChunk::System { text }) if text.contains("Process finished with exit code 7"))
    );
    assert_eq!(text(&chunks, stdout), "out 中");
    assert_eq!(text(&chunks, stderr), "err");

    let info = h.pm.list().into_iter().find(|r| r.id == id).unwrap();
    assert!(!info.running);
    assert!(h.pm.write_stdin(id, "x").is_err());
}

#[test]
fn dotnet_executable_profile_runs_a_host_with_spaces_from_path() {
    use std::os::unix::fs::PermissionsExt;

    let h = harness();
    let root = h.root.path();
    for dir in ["Properties", "tool bin", "work"] {
        std::fs::create_dir(root.join(dir)).unwrap();
    }
    std::fs::write(root.join("Game.csproj"), r#"<Project Sdk="Microsoft.NET.Sdk"/>"#).unwrap();
    std::fs::write(
        root.join("Properties/launchSettings.json"),
        r#"{"profiles":{"Editor":{"commandName":"Executable","executablePath":"Host App","workingDirectory":"work","environmentVariables":{"PATH":"../tool bin","MODE":"editor"}}}}"#,
    )
    .unwrap();
    let host = root.join("tool bin/Host App");
    std::fs::write(&host, "#!/bin/sh\nprintf '%s\\n' \"$MODE\" \"$#\"\npwd\n").unwrap();
    std::fs::set_permissions(&host, std::fs::Permissions::from_mode(0o700)).unwrap();
    let mut config = ide_run::detect(root).into_iter().find(|c| c.name == "Game: Editor").unwrap();
    config.extras.include_system_env = false;
    let mut launch = ide_run::dotnet::resolve(root, config).unwrap();
    launch.command = launch.extras.params["profileExecutable"].clone();
    launch.args.clear();

    let (id, chunks) = start(&h, &launch);
    assert_eq!(wait_exit(&h, id, Duration::from_secs(10)), Some(0), "{}", text(&chunks, stderr));
    let work = ide_core::canonicalize(root.join("work")).unwrap();
    assert_eq!(text(&chunks, stdout), format!("editor\n0\n{}\n", work.display()));
}

#[test]
fn a_display_override_is_the_echoed_command_line() {
    let h = harness();
    let mut config = cfg("t:display", "/bin/sh", &["-c", "set -e\necho built\necho launched", "xcode-run"]);
    config.extras.display = Some("xcodebuild -scheme App build → install & launch com.example.App on iPhone".into());
    let (id, chunks) = start(&h, &config);
    assert_eq!(wait_exit(&h, id, Duration::from_secs(10)), Some(0));
    assert_eq!(
        chunks.lock().first(),
        Some(&OutputChunk::System {
            text: "xcodebuild -scheme App build → install & launch com.example.App on iPhone\n".into()
        })
    );
    assert_eq!(text(&chunks, stdout), "built\nlaunched\n");
}

#[test]
fn test_reports_belong_to_the_completed_run_and_project() {
    let h = harness();
    let dir = h.root.path().join("module/target/surefire-reports");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("TEST-old.xml"), r#"<testcase classname="Old" name="old"/>"#).unwrap();
    let mut config = cfg(
        "t:reports",
        "/bin/sh",
        &["-c", r#"printf '%s' '<testcase classname="New" name="fresh"/>' > target/surefire-reports/TEST-fresh.xml"#],
    );
    config.cwd = Some(PathBuf::from("module").into());
    let options = || StartOptions {
        junit_report_snapshot: Some(Arc::new(ReportSnapshot::capture(&h.root.path().join("module"), &[]))),
        ..Default::default()
    };
    let id = h.pm.start(h.root.path(), &config, &options(), h.sink.clone(), Box::new(|_| {})).unwrap().id;
    assert_eq!(wait_exit(&h, id, Duration::from_secs(10)), Some(0));
    let since = std::time::SystemTime::UNIX_EPOCH;
    let reports = h.pm.test_reports(id, h.root.path(), since);
    assert_eq!(reports.into_iter().map(|r| r.name).collect::<Vec<_>>(), ["fresh"]);
    assert!(h.pm.test_reports(id, &h.root.path().join("another-project"), since).is_empty());

    let rerun = h.pm.start(h.root.path(), &config, &options(), h.sink.clone(), Box::new(|_| {})).unwrap().id;
    assert_ne!(id, rerun);
    assert_eq!(wait_exit(&h, rerun, Duration::from_secs(10)), Some(0));
    assert!(h.pm.test_reports(id, h.root.path(), since).is_empty(), "a replaced run can't read the new run's reports");
}

#[test]
fn test_reports_include_modules_of_the_completed_build() {
    let h = harness();
    let module = h.root.path().join("module");
    let nested = module.join("nested");
    let unrelated = h.root.path().join("unrelated");
    for dir in [&module, &nested, &unrelated] {
        std::fs::create_dir_all(dir.join("target/surefire-reports")).unwrap();
        std::fs::write(dir.join("target/surefire-reports/TEST-old.xml"), r#"<testcase classname="Old" name="old"/>"#)
            .unwrap();
    }
    let script = r#"
        printf '%s' '<testcase classname="A" name="maven"/>' > module/target/surefire-reports/TEST-new.xml
        mkdir -p module/nested/build/test-results/test
        printf '%s' '<testcase classname="B" name="gradle"/>' > module/nested/build/test-results/test/TEST-new.xml
        printf '%s' '<testcase classname="Other" name="unrelated"/>' > unrelated/target/surefire-reports/TEST-new.xml
    "#;
    let config = cfg("t:module-reports", "/bin/sh", &["-ec", script]);
    let options = StartOptions {
        junit_report_snapshot: Some(Arc::new(ReportSnapshot::capture(
            h.root.path(),
            &[module.clone(), nested, module],
        ))),
        ..Default::default()
    };
    let id = h.pm.start(h.root.path(), &config, &options, h.sink.clone(), Box::new(|_| {})).unwrap().id;
    assert_eq!(wait_exit(&h, id, Duration::from_secs(10)), Some(0));
    let reports = h.pm.test_reports(id, h.root.path(), std::time::SystemTime::UNIX_EPOCH);
    assert_eq!(reports.into_iter().map(|r| r.name).collect::<Vec<_>>(), ["gradle", "maven"]);
}

#[test]
fn shell_command_string_and_env_and_cwd() {
    let h = harness();
    std::fs::create_dir(h.root.path().join("sub")).unwrap();
    let mut config = cfg("t:shell", "echo \"$OPENIDEA_VAR\" && pwd | tr -d '\\n'", &[]);
    config.env.insert("OPENIDEA_VAR".into(), "hello".into());
    config.cwd = Some(PathBuf::from("sub").into());
    let (id, chunks) = start(&h, &config);
    assert_eq!(wait_exit(&h, id, Duration::from_secs(10)), Some(0));
    let out = text(&chunks, stdout);
    let mut lines = out.lines();
    assert_eq!(lines.next(), Some("hello"));
    let cwd = Path::new(lines.next().unwrap()).canonicalize().unwrap();
    assert_eq!(cwd, h.root.path().join("sub").canonicalize().unwrap());
    assert!(text(&chunks, system).starts_with("echo \"$OPENIDEA_VAR\""));
}

#[test]
fn stdin_echo_with_cat() {
    let h = harness();
    let (id, chunks) = start(&h, &cfg("t:cat", "cat", &[]));
    h.pm.write_stdin(id, "ping é\n").unwrap();
    wait_for(&chunks, "ping é\n");
    h.pm.write_stdin(id, "pong\n").unwrap();
    wait_for(&chunks, "pong\n");
    h.pm.close_stdin(id).unwrap();
    assert_eq!(wait_exit(&h, id, Duration::from_secs(10)), Some(0));
}

#[test]
fn full_stdin_does_not_block_input_or_stop_for_pipes_and_ptys() {
    for pty in [false, true] {
        let h = harness();
        let mut config =
            cfg("t:blocked-input", "/bin/sh", &["-c", "stty raw -echo 2>/dev/null; printf READY; exec sleep 60"]);
        config.extras.emulate_terminal = pty;
        let (id, chunks) = start(&h, &config);
        wait_for(&chunks, "READY");
        let started = Instant::now();
        h.pm.write_stdin(id, &"x".repeat(512 * 1024)).unwrap();
        assert!(started.elapsed() < Duration::from_millis(250));
        h.pm.stop(id).unwrap();
        h.pm.stop(id).unwrap();
        wait_exit(&h, id, Duration::from_secs(10));
    }
}

#[test]
fn missing_command_and_cwd_are_errors() {
    let h = harness();
    let err =
        h.pm.start(
            h.root.path(),
            &cfg("t:nope", "openidea-no-such-binary-xyz", &[]),
            &StartOptions::default(),
            h.sink.clone(),
            Box::new(|_| {}),
        )
        .unwrap_err();
    assert_eq!(err.kind, ide_core::error::ErrorKind::Unavailable);
    let mut config = cfg("t:cwd", "true", &[]);
    config.cwd = Some("missing-dir".into());
    assert!(h.pm.start(h.root.path(), &config, &StartOptions::default(), h.sink.clone(), Box::new(|_| {})).is_err());
    assert!(
        h.pm.start(
            h.root.path(),
            &cfg("t:empty", "  ", &[]),
            &StartOptions::default(),
            h.sink.clone(),
            Box::new(|_| {})
        )
        .is_err()
    );
}

#[test]
fn stop_interrupts_process() {
    let h = harness();
    let (id, chunks) = start(&h, &cfg("t:sleep", "sleep", &["30"]));
    let started = Instant::now();
    h.pm.stop(id).unwrap();
    assert_eq!(wait_exit(&h, id, Duration::from_secs(10)), Some(130));
    assert!(started.elapsed() < Duration::from_secs(2));
    assert!(text(&chunks, system).contains("Process finished with exit code 130 (interrupted by signal 2:SIGINT)"));
    // Stopping a finished run is a no-op.
    h.pm.stop(id).unwrap();
}

fn alive(pid: i32) -> bool {
    unsafe { libc::kill(pid, 0) == 0 }
}

#[test]
fn stop_kills_whole_process_group() {
    let h = harness();
    // Background jobs of a non-interactive shell ignore SIGINT, so this needs the SIGKILL escalation.
    let (id, chunks) = start(&h, &cfg("t:group", "/bin/sh", &["-c", "sleep 30 & echo $!; wait"]));
    let out = wait_for(&chunks, "\n");
    let grandchild: i32 = out.trim().parse().expect("pid");
    assert!(alive(grandchild));

    // The first Stop only asks the group to exit (and waits); the second one kills it.
    h.pm.stop(id).unwrap();
    std::thread::sleep(Duration::from_millis(200));
    h.pm.stop(id).unwrap();
    wait_exit(&h, id, Duration::from_secs(10));
    let deadline = Instant::now() + Duration::from_secs(8);
    while alive(grandchild) {
        assert!(Instant::now() < deadline, "grandchild {grandchild} survived stop");
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[test]
fn running_in_lists_the_live_runs_of_one_project_root() {
    let h = harness();
    let (done, _) = start_short(&h, &cfg("t:done", "true", &[]));
    wait_exit(&h, done, Duration::from_secs(5));
    let (id, _) = start(&h, &cfg("t:serve", "sleep", &["30"]));
    let running: Vec<_> = h.pm.running_in(h.root.path()).into_iter().map(|r| (r.id, r.name)).collect();
    assert_eq!(running, [(id, "t:serve".to_owned())], "the finished run is left out");
    // Another project's root, even one that contains this root, has none.
    assert!(h.pm.running_in(h.root.path().parent().unwrap()).is_empty());
    assert!(h.pm.running_in(&h.root.path().join("nested")).is_empty());
    h.pm.stop(id).unwrap();
    wait_exit(&h, id, Duration::from_secs(5));
    assert!(h.pm.running_in(h.root.path()).is_empty());
}

#[test]
fn list_prunes_finished_runs_of_same_config() {
    let h = harness();
    let config = cfg("t:list", "true", &[]);
    let (first, _) = start_short(&h, &config);
    wait_exit(&h, first, Duration::from_secs(10));
    assert!(h.pm.list().iter().any(|r| r.id == first && !r.running));

    let (second, _) = start(&h, &cfg("t:list", "sleep", &["5"]));
    let list = h.pm.list();
    assert!(list.iter().all(|r| r.id != first));
    assert!(list.iter().any(|r| r.id == second && r.running && r.pid.is_some()));
    h.pm.stop(second).unwrap();
    wait_exit(&h, second, Duration::from_secs(10));
}

#[test]
fn large_output_is_complete_and_batched() {
    let h = harness();
    let script = "i=0; while [ $i -lt 3000 ]; do printf '%05d-\\342\\224\\200\\n' $i; i=$((i+1)); done";
    let (id, chunks) = start(&h, &cfg("t:big", "/bin/sh", &["-c", script]));
    assert_eq!(wait_exit(&h, id, Duration::from_secs(20)), Some(0));
    let out = text(&chunks, stdout);
    assert_eq!(out.lines().count(), 3000);
    assert!(!out.contains('\u{FFFD}'));
    assert!(chunks.lock().len() < 3000);
}

#[test]
fn a_console_slower_than_the_process_still_gets_all_output_in_order_and_the_exit() {
    const LINES: usize = 1_000_000;
    let h = harness();
    let chunks: Chunks = Arc::default();
    let sink = chunks.clone();
    let info =
        h.pm.start(
            h.root.path(),
            &cfg("t:slow-console", "awk", &[&format!("BEGIN{{for(i=1;i<={LINES};i++)print i}}")]),
            &StartOptions::default(),
            h.sink.clone(),
            Box::new(move |c| {
                sink.lock().push(c);
                std::thread::sleep(Duration::from_millis(1));
            }),
        )
        .expect("start");
    assert_eq!(wait_exit(&h, info.id, Duration::from_secs(120)), Some(0));
    let expected: String = (1..=LINES).map(|n| format!("{n}\n")).collect();
    assert!(text(&chunks, stdout) == expected, "the output arrived incomplete or out of order");
    // The exit is reported after the output, never before the last of it.
    let all = chunks.lock();
    assert!(matches!(all.last(), Some(OutputChunk::System { text }) if text.contains("exit code 0")));
}

#[test]
fn stop_ends_a_flooding_run_whose_console_stalled() {
    let h = harness();
    let chunks: Chunks = Arc::default();
    let sink = chunks.clone();
    let (stalled_tx, stalled) = mpsc::channel();
    let (resume_tx, resume) = mpsc::channel::<()>();
    // The first output blocks the console until `resume_tx` is dropped.
    let resume = Mutex::new(Some(resume));
    let info =
        h.pm.start(
            h.root.path(),
            &cfg("t:stalled-console", "yes", &[]),
            &StartOptions::default(),
            h.sink.clone(),
            Box::new(move |c| {
                let output = matches!(c, OutputChunk::Stdout { .. });
                sink.lock().push(c);
                if output && let Some(resume) = resume.lock().take() {
                    let _ = stalled_tx.send(());
                    let _ = resume.recv();
                }
            }),
        )
        .expect("start");
    stalled.recv_timeout(Duration::from_secs(10)).expect("no output reached the console");
    // The pipe and the queue behind the stalled console fill up and `yes` waits on its pipe.
    std::thread::sleep(Duration::from_millis(300));
    h.pm.stop(info.id).unwrap();
    let pid = i32::try_from(info.pid.expect("pid")).unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    while alive(pid) {
        assert!(Instant::now() < deadline, "the stalled run survived Stop");
        std::thread::sleep(Duration::from_millis(20));
    }
    drop(resume_tx);
    assert_eq!(wait_exit(&h, info.id, Duration::from_secs(30)), Some(130));
    let out = text(&chunks, stdout);
    assert!(!out.is_empty() && out.lines().all(|l| l == "y"), "the output was damaged");
}

#[test]
fn relative_program_resolves_against_cwd() {
    let h = harness();
    let script = h.root.path().join("tool.sh");
    std::fs::write(&script, "#!/bin/sh\necho tool-ran\n").unwrap();
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    let (id, chunks) = start(&h, &cfg("t:rel", "./tool.sh", &[]));
    assert_eq!(wait_exit(&h, id, Duration::from_secs(10)), Some(0));
    assert_eq!(text(&chunks, stdout), "tool-ran\n");
}

#[test]
fn exit_event_goes_to_the_starters_sink_only() {
    let h = harness();
    let (other_sink, other_events) = channel_sink();
    let (mine, _) = start_short(&h, &cfg("t:mine", "true", &[]));
    let info =
        h.pm.start(h.root.path(), &cfg("t:other", "true", &[]), &StartOptions::default(), other_sink, Box::new(|_| {}))
            .unwrap();
    match h.events.recv_timeout(Duration::from_secs(10)).expect("RunExited for the starter") {
        IdeEvent::RunExited { run, code } => assert_eq!((run, code), (mine, Some(0))),
        e => panic!("unexpected {e:?}"),
    }
    match other_events.recv_timeout(Duration::from_secs(10)).expect("RunExited for the other sink") {
        IdeEvent::RunExited { run, code } => assert_eq!((run, code), (info.id, Some(0))),
        e => panic!("unexpected {e:?}"),
    }
    // Neither sink sees the other's run.
    std::thread::sleep(Duration::from_millis(100));
    assert!(other_events.try_recv().is_err());
    assert!(h.events.try_recv().is_err());
}

#[test]
fn env_files_system_env_and_redirects() {
    let h = harness();
    let root = h.root.path();
    std::fs::write(root.join(".env"), "FROM_FILE=file\nOVERRIDDEN=file\n").unwrap();
    std::fs::write(root.join("input.txt"), "from file\n").unwrap();
    let mut config = cfg(
        "t:extras",
        "/bin/sh",
        &["-c", "printf '%s|%s|%s|' \"$FROM_FILE\" \"$OVERRIDDEN\" \"${HOME:-unset}\"; cat"],
    );
    config.env.insert("OVERRIDDEN".into(), "config".into());
    config.extras.env_files = vec![".env".into()];
    config.extras.include_system_env = false;
    config.extras.stdin_file = Some("input.txt".into());
    config.extras.output_file = Some("logs/out.log".into());
    let prepared = ide_run::resolved_env(root, &config).unwrap();
    assert_eq!(prepared.get("FROM_FILE").map(String::as_str), Some("file"));
    assert_eq!(prepared.get("OVERRIDDEN").map(String::as_str), Some("config"));
    assert!(!prepared.contains_key("HOME"));
    let (id, chunks) = start(&h, &config);
    // stdin comes from the file: writing to it is refused.
    assert!(h.pm.write_stdin(id, "x").is_err());
    assert_eq!(wait_exit(&h, id, Duration::from_secs(10)), Some(0));
    assert_eq!(text(&chunks, stdout), "file|config|unset|from file\n");
    let saved = std::fs::read_to_string(root.join("logs/out.log")).unwrap();
    assert!(saved.contains("file|config|unset|from file\n"), "{saved}");
    assert!(saved.contains("Process finished with exit code 0"), "{saved}");

    // With the system environment, HOME is inherited.
    config.extras.include_system_env = true;
    assert!(ide_run::resolved_env(root, &config).unwrap().contains_key("HOME"));
    config.extras.stdin_file = None;
    config.extras.output_file = None;
    config.args = vec!["-c".into(), "printf '%s' \"${HOME:+set}\"".into()];
    let (id, chunks) = start(&h, &config);
    assert_eq!(wait_exit(&h, id, Duration::from_secs(10)), Some(0));
    assert_eq!(text(&chunks, stdout), "set");

    config.extras.env_files = vec!["missing.env".into()];
    assert!(h.pm.start(root, &config, &StartOptions::default(), h.sink.clone(), Box::new(|_| {})).is_err());
}

#[test]
fn runs_get_the_project_environment_and_its_programs() {
    use std::os::unix::fs::PermissionsExt;
    let h = harness();
    let root = h.root.path();
    // A Nix devshell's tool, on the project's `PATH` only.
    let devshell = tempfile::tempdir().unwrap();
    let tool = devshell.path().join("openidea-devshell-tool");
    std::fs::write(&tool, "#!/bin/sh\nprintf 'tool:%s' \"$OPENIDEA_TEST_DEVSHELL\"\n").unwrap();
    std::fs::set_permissions(&tool, std::fs::Permissions::from_mode(0o755)).unwrap();
    let path = std::env::join_paths(
        std::iter::once(devshell.path().to_path_buf()).chain(std::env::split_paths(&std::env::var_os("PATH").unwrap())),
    )
    .unwrap();
    ide_core::project_env::set(
        root,
        vec![("PATH".into(), Some(path)), ("OPENIDEA_TEST_DEVSHELL".into(), Some("loaded".into()))],
    );
    let mut config = cfg("t:devshell", "openidea-devshell-tool", &[]);
    config.extras.include_system_env = true;
    assert_eq!(ide_run::resolved_env(root, &config).unwrap().get("OPENIDEA_TEST_DEVSHELL").unwrap(), "loaded");
    for pty in [false, true] {
        config.extras.emulate_terminal = pty;
        let (id, chunks) = start(&h, &config);
        assert_eq!(wait_exit(&h, id, Duration::from_secs(10)), Some(0), "pty: {pty}");
        assert!(wait_for(&chunks, "tool:loaded").contains("tool:loaded"), "pty: {pty}");
    }
    ide_core::project_env::remove(root);
}

#[test]
fn emulated_terminal_is_a_tty_with_input_resize_and_exit_code() {
    let h = harness();
    let script = "[ -t 1 ] && echo tty-yes; echo \"term=$TERM\"; read line; echo \"got:$line\"; stty size; exit 3";
    let mut config = cfg("t:pty", "/bin/sh", &["-c", script]);
    config.extras.emulate_terminal = true;
    let (id, chunks) = start(&h, &config);
    assert!(h.pm.list().iter().any(|r| r.id == id && r.pty));
    wait_for(&chunks, "term=xterm-256color");
    h.pm.resize(id, 100, 40).unwrap();
    h.pm.write_stdin(id, "hello\r").unwrap();
    let out = wait_for(&chunks, "40 100");
    assert!(out.contains("tty-yes"), "{out:?}");
    assert!(out.contains("got:hello"), "{out:?}");
    assert_eq!(wait_exit(&h, id, Duration::from_secs(10)), Some(3));
    assert!(text(&chunks, system).contains("Process finished with exit code 3"));
    // Stdout and stderr share the terminal.
    assert_eq!(text(&chunks, stderr), "");
}

#[test]
fn emulated_terminal_stop_reports_the_signal() {
    let h = harness();
    let mut config = cfg("t:pty-stop", "/bin/sh", &["-c", "echo ready; sleep 30"]);
    config.extras.emulate_terminal = true;
    let (id, chunks) = start(&h, &config);
    wait_for(&chunks, "ready");
    h.pm.stop(id).unwrap();
    let code = wait_exit(&h, id, Duration::from_secs(10));
    assert_eq!(code, Some(130), "{:?}", text(&chunks, system));
    assert!(text(&chunks, system).contains("SIGINT"));
}

#[test]
fn emulated_terminal_refuses_input_redirection() {
    let h = harness();
    let mut config = cfg("t:pty-stdin", "/bin/cat", &[]);
    config.extras.emulate_terminal = true;
    config.extras.stdin_file = Some("input.txt".into());
    assert!(h.pm.start(h.root.path(), &config, &StartOptions::default(), h.sink.clone(), Box::new(|_| {})).is_err());
}

#[test]
fn pipe_runs_cannot_be_resized() {
    let h = harness();
    let (id, _chunks) = start(&h, &cfg("t:pipes", "/bin/sh", &["-c", "sleep 5"]));
    assert!(!h.pm.list().iter().find(|r| r.id == id).unwrap().pty);
    assert!(h.pm.resize(id, 80, 24).is_err());
    h.pm.stop(id).unwrap();
    wait_exit(&h, id, Duration::from_secs(10));
}

#[cfg(unix)]
#[test]
fn exit_waits_for_the_stop_command_after_the_main_process_ends() {
    let h = harness();
    let mut config = cfg("t:stop-tail", "/bin/sh", &["-c", "echo ready; while test ! -f stop; do sleep 0.02; done"]);
    config.extras.stop_command = Some("touch stop; sleep 1; touch finished".into());
    let (id, chunks) = start(&h, &config);
    wait_for(&chunks, "ready");
    h.pm.stop(id).unwrap();
    wait_exit(&h, id, Duration::from_secs(10));
    assert!(h.root.path().join("finished").exists(), "RunExited preceded stop completion");
}

#[test]
fn stop_command_runs_first_with_the_run_environment() {
    let h = harness();
    let mut config = cfg("t:stop-cmd", "/bin/sh", &["-c", "echo ready; sleep 30"]);
    config.env.insert("OPENIDEA_MARKER".into(), "stopped".into());
    config.extras.stop_command = Some("touch \"$OPENIDEA_MARKER\"".into());
    let (id, chunks) = start(&h, &config);
    wait_for(&chunks, "ready");
    h.pm.stop_with_grace(id, Duration::from_millis(200)).unwrap();
    // `sleep` ignores nothing: the signals that follow the stop command end it.
    assert_eq!(wait_exit(&h, id, Duration::from_secs(10)), Some(130));
    assert!(h.root.path().join("stopped").exists(), "stop command did not run");
    assert!(text(&chunks, system).contains("touch \"$OPENIDEA_MARKER\""));
}

/// A `java` command line past the platform limit starts through a pathing jar
/// (JDK 8) or an `@argfile` (JDK 9+), which is deleted once the JVM exits.
#[test]
fn long_java_classpath_is_shortened() {
    let Some(home) = std::env::var_os("JAVA_HOME").map(PathBuf::from) else { return };
    let (java, javac) = (home.join("bin/java"), home.join("bin/javac"));
    if !javac.is_file() {
        return;
    }
    let h = harness();
    let classes = h.root.path().join("out classes");
    std::fs::create_dir_all(classes.join("p")).unwrap();
    let src = h.root.path().join("Main.java");
    std::fs::write(&src, "package p; public class Main { public static void main(String[] a) { System.out.println(\"hello \" + a[0]); } }").unwrap();
    let ok = std::process::Command::new(&javac).arg("-d").arg(&classes).arg(&src).status().unwrap().success();
    assert!(ok, "javac failed");
    let mut cp: Vec<String> = (0..3_000).map(|i| format!("/no/such/repository/lib-{i}/1.0/lib-{i}-1.0.jar")).collect();
    cp.push(classes.to_string_lossy().into_owned());
    let cp = cp.join(":");
    assert!(cp.len() > ide_run::java_cmdline::UNIX_LIMIT);
    let config = cfg("t:java", &java.to_string_lossy(), &["-cp", &cp, "p.Main", "world"]);
    let (id, chunks) = start(&h, &config);
    assert_eq!(wait_exit(&h, id, Duration::from_secs(30)), Some(0), "{}", text(&chunks, stderr));
    assert_eq!(text(&chunks, stdout).trim(), "hello world");
    let echo = text(&chunks, system);
    let first = echo.lines().next().unwrap();
    assert!(first.len() < 1_000, "{first}");
    let file = first
        .split(' ')
        .map(|a| a.trim_matches('\'').trim_start_matches('@'))
        .find(|a| a.contains("/classpath/classpath-"))
        .unwrap_or_else(|| panic!("no pathing jar / argfile in {first}"));
    assert!(!Path::new(file).exists(), "{file} not deleted");
}

/// A build tool (here a fake `mvn` that forks like `spring-boot:run`) gets the console
/// encoding in `JAVA_TOOL_OPTIONS`, and the notice its JVMs print about it is hidden.
#[test]
fn build_tools_get_the_console_encoding_for_every_jvm() {
    use std::os::unix::fs::PermissionsExt;
    let h = harness();
    let mvn = h.root.path().join("mvn");
    let script = "#!/bin/sh\nnotice() { echo \"Picked up JAVA_TOOL_OPTIONS: $JAVA_TOOL_OPTIONS\" >&2; }\n\
                  notice; echo \"maven $JAVA_TOOL_OPTIONS\"; notice 2>&1; printf 'Consume Time\\243\\272 1 ms\\n' >&2\n";
    std::fs::write(&mvn, script).unwrap();
    std::fs::set_permissions(&mvn, std::fs::Permissions::from_mode(0o755)).unwrap();
    let chunks: Chunks = Arc::default();
    let sink = chunks.clone();
    let options = StartOptions { encoding: Some("GBK".into()), ..Default::default() };
    let config = cfg("t:mvn", mvn.to_str().unwrap(), &["spring-boot:run"]);
    let info =
        h.pm.start(h.root.path(), &config, &options, h.sink.clone(), Box::new(move |c| sink.lock().push(c))).unwrap();
    wait_exit(&h, info.id, Duration::from_secs(10));
    assert_eq!(
        text(&chunks, stdout),
        "maven -Dstdout.encoding=GBK -Dstderr.encoding=GBK -Dsun.stdout.encoding=GBK -Dsun.stderr.encoding=GBK\n"
    );
    assert_eq!(text(&chunks, stderr), "Consume Time： 1 ms\n");
}

#[test]
fn python_scripts_import_sibling_packages_and_preserve_env_file_paths() {
    for (kind, source_dir) in [("python", ""), ("pytest", "src"), ("django-test", "")] {
        let h = harness();
        let root = h.root.path();
        let source = root.join(source_dir);
        for dir in [root.join("app"), source.join("helpers"), root.join("vendor")] {
            std::fs::create_dir_all(dir).unwrap();
        }
        std::fs::write(source.join("helpers/__init__.py"), "def hello(): return 'import OK'\n").unwrap();
        std::fs::write(root.join("vendor/custom.py"), "VALUE = 'vendor OK'\n").unwrap();
        std::fs::write(
            root.join("app/main.py"),
            "from helpers import hello\nfrom custom import VALUE\nprint(hello(), VALUE)\n",
        )
        .unwrap();
        std::fs::write(root.join(".env"), format!("PYTHONPATH={}\n", root.join("vendor").display())).unwrap();
        let mut config = cfg("python-imports", "python3", &["app/main.py"]);
        config.kind = kind.into();
        config.extras.env_files = vec![".env".into()];
        // Unbuffered, so output printed by a test stays next to its result line.
        assert_eq!(
            ide_run::resolved_env(root, &config).unwrap().get("PYTHONUNBUFFERED").map(String::as_str),
            Some("1")
        );
        // loguru, colorama and others colour a piped console by it.
        let hosted = |config: &RunConfig| ide_run::resolved_env(root, config).unwrap().remove("PYCHARM_HOSTED");
        assert_eq!(hosted(&config).as_deref(), Some("1"));
        let mut own = config.clone();
        own.env.insert("PYCHARM_HOSTED".into(), String::new());
        assert_eq!(hosted(&own).as_deref(), Some(""), "the configuration's own value stays");
        let options = StartOptions { python_paths: vec![root.to_owned(), source], ..Default::default() };
        let chunks: Chunks = Arc::default();
        let sink = chunks.clone();
        let info = h.pm.start(root, &config, &options, h.sink.clone(), Box::new(move |c| sink.lock().push(c))).unwrap();
        assert_eq!(wait_exit(&h, info.id, Duration::from_secs(10)), Some(0), "{}", text(&chunks, stderr));
        assert_eq!(text(&chunks, stdout), "import OK vendor OK\n");
    }
}

#[test]
fn ruby_test_runs_load_the_reporter_and_other_runs_do_not() {
    let reporter = std::env::temp_dir().join("ruby reporter");
    let run = |kind: &str, is_test: bool| {
        let h = harness();
        let mut config =
            cfg("ruby-env", "/bin/sh", &["-c", r#"echo "lib=$RUBYLIB opt=$RUBYOPT report=$OPENIDEA_TEST_REPORT""#]);
        config.kind = kind.into();
        config.is_test = is_test;
        let options = StartOptions { ruby_reporter: Some(reporter.clone()), ..Default::default() };
        let chunks: Chunks = Arc::default();
        let sink = chunks.clone();
        let info =
            h.pm.start(h.root.path(), &config, &options, h.sink.clone(), Box::new(move |c| sink.lock().push(c)))
                .unwrap();
        assert_eq!(wait_exit(&h, info.id, Duration::from_secs(10)), Some(0));
        text(&chunks, stdout)
    };
    for kind in ["ruby", "rake", "rspec"] {
        let out = run(kind, true);
        // The directory has a space: it is on RUBYLIB and only the bare feature name is in RUBYOPT.
        assert!(out.contains(&format!("lib={}", reporter.display())), "{out}");
        assert!(out.contains("-ropenidea_test_hook") && !out.contains(&format!("-r{}", reporter.display())), "{out}");
        assert!(out.contains("report=1"), "{out}");
    }
    for (kind, is_test) in [("ruby", false), ("rspec", false), ("pytest", true)] {
        assert!(run(kind, is_test).contains("report=\n"), "{kind} {is_test}");
    }
}

#[test]
fn an_output_file_keeps_no_reporter_records() {
    let h = harness();
    let mut config = cfg(
        "ruby-file",
        "/bin/sh",
        &["-c", r#"printf 'a\n.@@OPENIDEA@@{"t":"printed"}\nF\n'; sleep 0.1; printf 'end@'"#],
    );
    config.kind = "rspec".into();
    config.is_test = true;
    config.extras.output_file = Some("out.log".into());
    let (id, chunks) = start(&h, &config);
    assert_eq!(wait_exit(&h, id, Duration::from_secs(10)), Some(0));
    let kept = std::fs::read_to_string(h.root.path().join("out.log")).unwrap();
    // The command line above the output has the record's text too.
    assert!(kept.contains("\na\n.F\nend@"), "{kept}");
    assert!(text(&chunks, stdout).contains("@@OPENIDEA@@"));
}

#[test]
fn revoking_one_project_stops_only_its_runs() {
    let h = harness();
    let other = tempfile::tempdir().unwrap();
    let (mine, _) = start(&h, &cfg("mine", "/bin/sh", &["-c", "sleep 30"]));
    let theirs =
        h.pm.start(
            other.path(),
            &cfg("theirs", "/bin/sh", &["-c", "sleep 30"]),
            &StartOptions::default(),
            h.sink.clone(),
            Box::new(|_| {}),
        )
        .unwrap();
    h.pm.kill_project(h.root.path());
    wait_exit(&h, mine, Duration::from_secs(5));
    assert!(h.pm.list().iter().any(|run| run.id == theirs.id && run.running));
    h.pm.stop(theirs.id).unwrap();
}

/// Quitting the app kills what every project's runs started, forked children included (#1691).
#[test]
fn kill_all_stops_every_projects_process_trees() {
    let h = harness();
    let other = tempfile::tempdir().unwrap();
    let (mine, chunks) = start(&h, &cfg("mine", "/bin/sh", &["-c", "sleep 30 & echo $!; wait"]));
    let grandchild: i32 = wait_for(&chunks, "\n").trim().parse().expect("pid");
    let theirs =
        h.pm.start(
            other.path(),
            &cfg("theirs", "/bin/sh", &["-c", "sleep 30"]),
            &StartOptions::default(),
            h.sink.clone(),
            Box::new(|_| {}),
        )
        .unwrap();
    h.pm.kill_all();
    let deadline = Instant::now() + Duration::from_secs(8);
    while alive(grandchild) || h.pm.list().iter().any(|r| (r.id == mine || r.id == theirs.id) && r.running) {
        assert!(Instant::now() < deadline, "a run survived kill_all");
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[test]
#[ignore = "requires CMake, CTest and a C++ compiler"]
fn cmake_configure_discovers_builds_and_runs_a_multifile_target() {
    let h = harness();
    std::fs::write(h.root.path().join("CMakeLists.txt"), "cmake_minimum_required(VERSION 3.20)\nproject(smoke LANGUAGES CXX)\nadd_executable(smoke main.cpp math.cpp)\nenable_testing()\nadd_test(NAME smoke COMMAND smoke)\n").unwrap();
    std::fs::write(h.root.path().join("main.cpp"), "int add(int,int); int main() { return add(2,3)==5 ? 0 : 1; }\n")
        .unwrap();
    std::fs::write(h.root.path().join("math.cpp"), "int add(int a,int b) { return a+b; }\n").unwrap();
    let initial = ide_run::detect(h.root.path());
    assert!(!h.root.path().join("build").exists(), "detection must not modify the project");
    let configure = initial.iter().find(|c| c.id.ends_with(":configure")).unwrap();
    let (id, output) = start(&h, configure);
    assert_eq!(wait_exit(&h, id, Duration::from_secs(60)), Some(0), "{}", text(&output, stderr));
    assert!(h.root.path().join("build/.cmake/api/v1/query/client-openidea/codemodel-v2").exists());
    let root = h.root.path().canonicalize().unwrap();
    let configs = ide_run::detect(&root);
    let target = configs.iter().find(|c| c.kind == "cmake-application").expect("File API executable");
    assert_eq!(target.debug_adapter.as_deref(), Some("lldb-dap"));
    let sources = &target.extras.params["cmakeSources"];
    assert!(sources.lines().any(|s| s.ends_with("/main.cpp")));
    assert!(sources.lines().any(|s| s.ends_with("/math.cpp")));
    assert!(sources.lines().any(|s| s == root.join("main.cpp").to_string_lossy()));
    assert_eq!(target.extras.params["cmakeCanonicalSourceRoot"], root.to_string_lossy());
    let build = configs.iter().find(|c| c.id == target.extras.before_launch[0].target).unwrap();
    let (id, output) = start(&h, build);
    assert_eq!(wait_exit(&h, id, Duration::from_secs(60)), Some(0), "{}", text(&output, stderr));
    let (id, _) = start(&h, target);
    assert_eq!(wait_exit(&h, id, Duration::from_secs(10)), Some(0));
    let ctest = configs.iter().find(|c| c.command == "ctest").unwrap();
    let (id, output) = start(&h, ctest);
    assert_eq!(wait_exit(&h, id, Duration::from_secs(10)), Some(0), "{}", text(&output, stdout));
}

#[test]
fn go_build_runs_with_separate_arguments_environment_and_working_directory() {
    let h = harness();
    let Some(go) = ide_core::process::find_executable("go", &std::env::var_os("PATH").unwrap_or_default()) else {
        eprintln!("skipped: no Go toolchain");
        return;
    };
    let module = h.root.path().join("module");
    std::fs::create_dir_all(&module).unwrap();
    std::fs::write(module.join("go.mod"), "module example.com/demo\ngo 1.22\n").unwrap();
    std::fs::write(module.join("main.go"), "//go:build demo\n\npackage main\nimport (\"fmt\"; \"os\")\nfunc main(){cwd,_:=os.Getwd();fmt.Printf(\"%q %s %s\\n\",os.Args[1:],os.Getenv(\"GO_RUN_VALUE\"),cwd)}\n").unwrap();
    let mut c = cfg("go-config", &go.to_string_lossy(), &["build", "-tags", "demo", "."]);
    c.kind = "go".into();
    c.env.insert("GO_RUN_VALUE".into(), "configured".into());
    c.extras.params = BTreeMap::from([
        ("goKind".into(), "build".into()),
        ("scope".into(), "package".into()),
        ("target".into(), ".".into()),
        ("module".into(), "module".into()),
        ("outputDir".into(), "bin with spaces".into()),
        ("runAfterBuild".into(), "true".into()),
        ("programArgv".into(), r#"["-tags","two words"]"#.into()),
    ]);
    let (id, out) = start(&h, &c);
    assert_eq!(wait_exit(&h, id, Duration::from_secs(60)), Some(0), "{}", text(&out, stderr));
    let output = text(&out, stdout);
    assert!(output.contains(r#"["-tags" "two words"] configured"#), "{output}");
    assert!(output.contains(&h.root.path().display().to_string()), "{output}");
    assert!(std::fs::read_dir(h.root.path().join("bin with spaces")).unwrap().next().is_some());

    c.extras.params.insert("runAfterBuild".into(), "false".into());
    let (id, out) = start(&h, &c);
    assert_eq!(wait_exit(&h, id, Duration::from_secs(60)), Some(0));
    assert!(text(&out, stdout).is_empty());

    c.extras.params.insert("runAfterBuild".into(), "true".into());
    c.args = vec!["build".into(), "missing.go".into()];
    let (id, out) = start(&h, &c);
    assert_ne!(wait_exit(&h, id, Duration::from_secs(60)), Some(0));
    assert!(text(&out, stdout).is_empty(), "a failed build must never run an older binary");
}

#[test]
fn go_build_only_supports_multiple_packages_and_explicit_output() {
    let h = harness();
    let Some(go) = ide_core::process::find_executable("go", &std::env::var_os("PATH").unwrap_or_default()) else {
        return;
    };
    std::fs::write(h.root.path().join("go.mod"), "module example.com/buildall\ngo 1.22\n").unwrap();
    for name in ["one", "two"] {
        let dir = h.root.path().join("cmd").join(name);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("main.go"), "package main\nfunc main() {}\n").unwrap();
    }
    let mut config = cfg("go-build-only", &go.to_string_lossy(), &["build", "./..."]);
    config.kind = "go".into();
    config.extras.params = BTreeMap::from([
        ("goKind".into(), "build".into()),
        ("scope".into(), "package".into()),
        ("target".into(), "./...".into()),
        ("runAfterBuild".into(), "false".into()),
        ("outputDir".into(), "compiled output".into()),
    ]);
    let (id, output) = start(&h, &config);
    assert_eq!(wait_exit(&h, id, Duration::from_secs(60)), Some(0), "{}", text(&output, stderr));
    for name in ["one", "two"] {
        assert!(
            h.root.path().join("compiled output").join(format!("{name}{}", std::env::consts::EXE_SUFFIX)).is_file()
        );
    }
    std::fs::create_dir_all(h.root.path().join("explicit output")).unwrap();
    config.args = vec!["build".into(), "-o=explicit output/".into(), "./...".into()];
    let plan = ide_run::go::plan(h.root.path(), &config).unwrap().unwrap();
    assert_eq!(plan.build.args, config.args);
    assert!(plan.run.is_none());
    let (id, output) = start(&h, &config);
    assert_eq!(wait_exit(&h, id, Duration::from_secs(60)), Some(0), "{}", text(&output, stderr));
    for name in ["one", "two"] {
        assert!(
            h.root.path().join("explicit output").join(format!("{name}{}", std::env::consts::EXE_SUFFIX)).is_file()
        );
    }
    config.args = vec!["build".into(), "-o".into(), "one-binary".into(), "./cmd/one".into()];
    assert_eq!(ide_run::go::plan(h.root.path(), &config).unwrap().unwrap().build.args, config.args);
}

#[test]
fn go_directory_target_leaves_equal_flag_values_and_program_arguments_alone() {
    let h = harness();
    let mut config = cfg("go-directory", "go", &[]);
    config.kind = "go".into();
    for (kind, target, args, expected) in [
        (
            "test",
            "integration",
            vec!["test", "-tags", "integration", "integration"],
            vec!["test", "-tags", "integration", "."],
        ),
        (
            "test",
            "integration",
            vec!["test", "-tags", "integration", "integration", "-args", "integration"],
            vec!["test", "-tags", "integration", ".", "-args", "integration"],
        ),
        // Fuzzing puts its patterns behind the target.
        (
            "test",
            "integration",
            vec!["test", "-tags", "integration", "integration", "-run", "^FuzzA$", "-fuzz", "^FuzzA$"],
            vec!["test", "-tags", "integration", ".", "-run", "^FuzzA$", "-fuzz", "^FuzzA$"],
        ),
        ("test", "test", vec!["test", "test"], vec!["test", "."]),
        // Flags may follow the package too, with one dash or two.
        (
            "test",
            "integration",
            vec!["test", "-v", "integration", "--run", "integration"],
            vec!["test", "-v", ".", "--run", "integration"],
        ),
        (
            "test",
            "integration",
            vec!["test", "--tags", "integration", "-test.run", "integration", "integration"],
            vec!["test", "--tags", "integration", "-test.run", "integration", "."],
        ),
        (
            "test",
            "integration",
            vec!["test", "-tags=integration", "integration", "--", "integration"],
            vec!["test", "-tags=integration", ".", "--", "integration"],
        ),
        // Not on the command line: the subcommand and the program's arguments are no target.
        ("test", "test", vec!["test", "./other", "--args", "test"], vec!["test", "./other", "--args", "test"]),
        ("test", "test", vec!["test", "./other", "--", "test"], vec!["test", "./other", "--", "test"]),
        (
            "build",
            "server",
            vec!["build", "-o", "out/", "-tags", "server", "server"],
            vec!["build", "-o", "out/", "-tags", "server", "."],
        ),
    ] {
        config.args = args.iter().map(|a| a.to_string()).collect();
        config.extras.params = BTreeMap::from([
            ("goKind".into(), kind.into()),
            ("scope".into(), "directory".into()),
            ("target".into(), target.into()),
        ]);
        let plan = ide_run::go::plan(h.root.path(), &config).unwrap().unwrap();
        assert_eq!(plan.build.args, expected, "{args:?}");
        assert_eq!(plan.build.cwd.unwrap().0, h.root.path().join(target));
    }
}

#[test]
fn go_tagged_directory_tests_run_when_the_directory_is_named_like_the_tag() {
    let h = harness();
    let Some(go) = ide_core::process::find_executable("go", &std::env::var_os("PATH").unwrap_or_default()) else {
        eprintln!("skipped: no Go toolchain");
        return;
    };
    let dir = h.root.path().join("integration");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(h.root.path().join("go.mod"), "module example.com/tagged\ngo 1.22\n").unwrap();
    std::fs::write(
        dir.join("db_test.go"),
        "//go:build integration\n\npackage integration\nimport \"testing\"\nfunc TestTagged(t *testing.T) {}\n",
    )
    .unwrap();
    let mut config = cfg("go-tagged", &go.to_string_lossy(), &["test", "-v", "-tags", "integration", "integration"]);
    config.kind = "go".into();
    config.extras.params = BTreeMap::from([
        ("goKind".into(), "test".into()),
        ("scope".into(), "directory".into()),
        ("target".into(), "integration".into()),
    ]);
    let (id, out) = start(&h, &config);
    assert_eq!(wait_exit(&h, id, Duration::from_secs(60)), Some(0), "{} {}", text(&out, stderr), text(&out, stdout));
    assert!(text(&out, stdout).contains("PASS: TestTagged"), "{}", text(&out, stdout));
}

#[test]
fn go_file_tests_use_build_selected_sources_and_only_the_selected_test_file() {
    let h = harness();
    let Some(go) = ide_core::process::find_executable("go", &std::env::var_os("PATH").unwrap_or_default()) else {
        eprintln!("skipped: no Go toolchain");
        return;
    };
    std::fs::write(h.root.path().join("go.mod"), "module example.com/filetests\ngo 1.22\n").unwrap();
    std::fs::write(h.root.path().join("main.go"), "package filetests\nfunc value() int { return 2 }\n").unwrap();
    std::fs::write(h.root.path().join("generate.go"), "//go:build ignore\n\npackage main\nfunc main() {}\n").unwrap();
    std::fs::write(
        h.root.path().join("demo_test.go"),
        "package filetests\nimport \"testing\"\nfunc TestChosen(t *testing.T) { if helper()!=2 { t.Fatal(\"bad\") } }\n",
    )
    .unwrap();
    std::fs::write(
        h.root.path().join("other_test.go"),
        "package filetests\nimport (\"testing\"; \"os\")\nvar initialized int\nfunc TestMain(m *testing.M) { initialized=value(); os.Exit(m.Run()) }\nfunc helper() int { return initialized }\nfunc TestOther(t *testing.T) { t.Fatal(\"must not run\") }\n",
    )
    .unwrap();
    let mut c = cfg("go-file", &go.to_string_lossy(), &["test", "-json", "demo_test.go"]);
    c.kind = "go".into();
    c.extras.params = BTreeMap::from([
        ("goKind".into(), "test".into()),
        ("scope".into(), "file".into()),
        ("target".into(), "demo_test.go".into()),
    ]);
    ide_run::go::prepare_test_file(h.root.path(), &mut c).unwrap();
    assert!(!c.args.iter().any(|a| a.ends_with("generate.go") || a.ends_with("other_test.go")));
    let (id, out) = start(&h, &c);
    assert_eq!(
        wait_exit(&h, id, Duration::from_secs(60)),
        Some(0),
        "{} {} {:?}",
        text(&out, stderr),
        text(&out, stdout),
        c.args
    );
    assert!(text(&out, stdout).contains("TestChosen"));
    assert!(!text(&out, stdout).contains("TestOther"));
    std::fs::write(
        h.root.path().join("external_test.go"),
        "package filetests_test\nimport t \"testing\"\nfunc TestExternal(\n t *t.T,\n) { if externalHelper()!=3 {t.Fail()} }\n",
    ).unwrap();
    std::fs::write(
        h.root.path().join("external_helpers_test.go"),
        "package filetests_test\nimport \"testing\"\nfunc externalHelper() int {return 3}\nfunc TestOutside(t *testing.T) {t.Fatal(\"must not run\")}\n",
    ).unwrap();
    c.args = vec!["test".into(), "-json".into(), "external_test.go".into()];
    c.extras.params.insert("target".into(), "external_test.go".into());
    ide_run::go::prepare_test_file(h.root.path(), &mut c).unwrap();
    let (id, out) = start(&h, &c);
    assert_eq!(wait_exit(&h, id, Duration::from_secs(60)), Some(0), "{} {}", text(&out, stderr), text(&out, stdout));
    assert!(text(&out, stdout).contains("TestExternal"));
    assert!(!text(&out, stdout).contains("TestChosen"));
    assert!(!text(&out, stdout).contains("TestOutside"));
    // A flag's value may spell the same as the file.
    c.args = ["test", "-o", "demo_test.go", "demo_test.go", "-args", "demo_test.go"].map(str::to_owned).to_vec();
    c.extras.params.insert("target".into(), "demo_test.go".into());
    ide_run::go::prepare_test_file(h.root.path(), &mut c).unwrap();
    let dir = ide_core::canonicalize(h.root.path()).unwrap().to_string_lossy().into_owned();
    assert_eq!(c.args[..4], ["test", "-o", "demo_test.go", &dir]);
    assert_eq!(c.args.last().unwrap(), "demo_test.go");
}

#[cfg(unix)]
fn fake_python(dir: &Path, marker: &str) -> PathBuf {
    use std::os::unix::fs::PermissionsExt;
    std::fs::create_dir_all(dir).unwrap();
    let path = dir.join("python");
    std::fs::write(&path, format!("#!/bin/sh\nprintf '{marker}\\n'\n")).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    path
}

#[cfg(unix)]
fn python_config(id: &str, path: &Path) -> RunConfig {
    let mut config = cfg(id, "python", &["-m", "pytest"]);
    config.kind = "pytest".into();
    config.env.insert("PATH".into(), path.to_string_lossy().into_owned());
    config
}

#[cfg(unix)]
fn run_python(h: &Harness, config: &RunConfig, conda: Option<CondaEnvironment>) -> (Option<i32>, String) {
    let chunks: Chunks = Arc::default();
    let out = chunks.clone();
    let options = StartOptions { conda, ..Default::default() };
    let info =
        h.pm.start(h.root.path(), config, &options, h.sink.clone(), Box::new(move |c| out.lock().push(c)))
            .expect("start");
    let code = wait_exit(h, info.id, Duration::from_secs(10));
    (code, text(&chunks, stdout))
}

#[test]
#[cfg(unix)]
fn a_conda_env_interpreter_replaces_a_base_python_from_path() {
    let h = harness();
    let base = h.root.path().join("base-bin");
    fake_python(&base, "base-python");
    let prefix = h.root.path().join("miniforge3").join("envs").join("langchain");
    std::fs::create_dir_all(prefix.join("conda-meta")).unwrap();
    let interpreter = fake_python(&prefix.join("bin"), "conda-python");
    let conda = CondaEnvironment { interpreter, prefix };
    for kind in ["python", "pytest"] {
        let mut config = python_config("t:conda-python", &base);
        config.kind = kind.into();
        if kind == "python" {
            config.args = vec!["main.py".into()];
        }
        let (code, out) = run_python(&h, &config, Some(conda.clone()));
        assert_eq!(code, Some(0));
        assert_eq!(out, "conda-python\n", "{kind} must start the selected conda interpreter");
    }
}

#[test]
#[cfg(unix)]
fn without_a_conda_env_the_path_interpreter_is_unchanged() {
    let h = harness();
    let base = h.root.path().join("base-bin");
    fake_python(&base, "base-python");
    let config = python_config("t:plain-python", &base);
    let (code, out) = run_python(&h, &config, None);
    assert_eq!(code, Some(0));
    assert_eq!(out, "base-python\n");
}

#[test]
#[cfg(unix)]
fn generic_conda_launchers_use_the_selected_interpreter() {
    let h = harness();
    let root = h.root.path();
    let base = root.join("base-bin");
    let prefix = root.join("envs").join("chosen");
    for command in ["python3", "pytest", "py.test", "uv"] {
        let fake = fake_python(&base, command);
        std::fs::rename(fake, base.join(command)).unwrap();
    }
    let bin = prefix.join("bin");
    let python = fake_python(&bin, "other-conda-python");
    let selected = bin.join("python3.12");
    std::fs::copy(python, &selected).unwrap();
    std::fs::write(&selected, "#!/bin/sh\nprintf '%s|%s\\n' \"$CONDA_DEFAULT_ENV\" \"$*\"\n").unwrap();
    let explicit = fake_python(&root.join("explicit"), "explicit-python");
    let conda = CondaEnvironment { prefix, interpreter: selected };
    for (command, args, expected) in [
        ("pytest", &["tests"][..], "chosen|-m pytest tests\n"),
        ("py.test", &["tests"], "chosen|-m pytest tests\n"),
        ("python3", &["-m", "pytest", "tests"], "chosen|-m pytest tests\n"),
        (explicit.to_str().unwrap(), &["-m", "pytest"], "explicit-python\n"),
        ("uv", &["run", "pytest"], "uv\n"),
    ] {
        let mut config = python_config("t:conda-launchers", &base);
        config.command = command.into();
        config.args = args.iter().map(|s| (*s).to_owned()).collect();
        let (code, out) = run_python(&h, &config, Some(conda.clone()));
        assert_eq!(code, Some(0), "{command}");
        assert_eq!(out, expected, "{command}");
    }
}

fn wait_file_contains(path: &Path, needle: &str) -> String {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if let Ok(saved) = std::fs::read_to_string(path)
            && saved.contains(needle)
        {
            return saved;
        }
        assert!(Instant::now() < deadline, "timed out waiting for {needle:?} in {}", path.display());
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn wait_exit_code(h: &Harness, id: RunId, timeout: Duration) -> Option<i32> {
    let deadline = Instant::now() + timeout;
    loop {
        match h.pm.exit_code(id) {
            Ok(Some(code)) => return code,
            Ok(None) => {}
            Err(e) => panic!("exit_code: {e}"),
        }
        assert!(Instant::now() < deadline, "timed out waiting for run {id} to exit");
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn two_line_output_file_config(id: &str) -> RunConfig {
    let mut config = cfg(id, "/bin/sh", &["-c", "printf 'first\\n'; sleep 1; printf 'second\\n'"]);
    config.extras.output_file = Some("logs/out.log".into());
    config
}

fn assert_output_file_kept_both_lines(root: &Path) {
    let saved = std::fs::read_to_string(root.join("logs/out.log")).unwrap();
    assert!(saved.contains("first\n"), "{saved}");
    assert!(saved.contains("second\n"), "{saved}");
    assert_eq!(saved.matches("first\n").count(), 1, "reconnect must not rewrite the file: {saved}");
}

#[test]
fn reattach_keeps_saving_console_output_to_file() {
    let h = harness();
    let config = two_line_output_file_config("t:reattach-file");
    let (id, _) = start(&h, &config);
    wait_file_contains(&h.root.path().join("logs/out.log"), "first\n");
    let attached: Chunks = Arc::default();
    let sink = attached.clone();
    let (reattach_sink, _) = channel_sink();
    h.pm.reattach(id, reattach_sink, Box::new(move |c| sink.lock().push(c))).expect("reattach");
    assert_eq!(wait_exit_code(&h, id, Duration::from_secs(10)), Some(0));
    wait_for(&attached, "second");
    assert_output_file_kept_both_lines(h.root.path());
}

#[test]
fn detach_output_keeps_saving_console_output_to_file() {
    let h = harness();
    let config = two_line_output_file_config("t:detach-file");
    let (id, _) = start(&h, &config);
    wait_file_contains(&h.root.path().join("logs/out.log"), "first\n");
    h.pm.detach_output();
    assert_eq!(wait_exit(&h, id, Duration::from_secs(10)), Some(0));
    assert_output_file_kept_both_lines(h.root.path());
}

#[test]
fn reattach_keeps_the_start_time_sink_wrapper() {
    let h = harness();
    let seen_exit = Arc::new(AtomicBool::new(false));
    let flag = seen_exit.clone();
    let chunks: Chunks = Arc::default();
    let output = chunks.clone();
    let client = RunClient::new(h.sink.clone(), move |c| output.lock().push(c));
    let inner = client.shared_sink();
    let wrapped: SharedSink = Arc::new(move |event: IdeEvent| {
        if matches!(event, IdeEvent::RunExited { .. }) {
            flag.store(true, Ordering::SeqCst);
        }
        inner.emit(event);
    });
    let tap = client.clone();
    let config = cfg("t:reattach-sink", "/bin/sh", &["-c", "printf 'first\\n'; sleep 1; printf 'second\\n'"]);
    let info =
        h.pm.start_tapped(
            h.root.path(),
            &config,
            &StartOptions::default(),
            client,
            wrapped,
            Box::new(move |c| tap.emit_output(c)),
        )
        .expect("start");
    wait_for(&chunks, "first");
    let (reattach_sink, reattach_events) = channel_sink();
    h.pm.reattach(info.id, reattach_sink, Box::new(|_| {})).expect("reattach");
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        match reattach_events.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
            Ok(IdeEvent::RunExited { run, code }) if run == info.id => {
                assert_eq!(code, Some(0));
                break;
            }
            Ok(_) => {}
            Err(e) => panic!("RunExited did not reach the reattached sink: {e}"),
        }
    }
    assert!(seen_exit.load(Ordering::SeqCst), "start-time sink wrapper missed RunExited");
}
