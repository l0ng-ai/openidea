//! API 1.28 run metrics from a live Cargo run through the Rust plugin SDK.
use crate::common;
use ide_core::{IdeResult, error::ErrorKind};
use ide_host::plugins::{Consent, HostWorkspace, PluginHost};
use ide_host::{Host, ops};
use ide_plugin::{Invocation, Limits, RunMetricsEvent};
use ide_run::{OutputChunk, RunConfig};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};

const ID: &str = "test.run-metrics";

struct Project {
    host: Arc<Host>,
    root: PathBuf,
}

impl Project {
    fn open(base: &Path, trusted: bool) -> Self {
        let root = ide_core::canonicalize(base).unwrap().join("project");
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("Cargo.toml"), "[package]\nname = 'metrics'\nversion = '0.1.0'\nedition = '2021'\n")
            .unwrap();
        fs::write(
            root.join("src/main.rs"),
            r#"fn main() {
    let ready = std::sync::Arc::new(std::sync::Barrier::new(5));
    for _ in 0..4 {
        let ready = ready.clone();
        std::thread::spawn(move || {
            ready.wait();
            std::thread::park();
        });
    }
    ready.wait();
    println!("ready");
    std::io::stdin().read_line(&mut String::new()).unwrap();
}"#,
        )
        .unwrap();
        let host = Host::new(common::host_config(base)).shared();
        host.trust.decide(&root, trusted, false).unwrap();
        host.open_project("main", &root).unwrap();
        Self { host, root }
    }

    fn install(&self, dir: PathBuf, consent: &Consent) -> Arc<PluginHost> {
        let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/run-metrics");
        let limits = Limits { timeout: Duration::from_secs(5), ..Default::default() };
        let plugins = Arc::new(PluginHost::new(dir, Arc::new(|_: Option<&str>, _| {}), limits).unwrap());
        plugins.set_workspace(Some(Arc::new(HostWorkspace(Arc::downgrade(&self.host)))));
        self.host.set_plugin_host(&plugins);
        plugins.install_from_dir(&fixture, consent).unwrap();
        plugins
    }

    fn command(&self, plugins: &PluginHost, command: &str) -> IdeResult<Option<String>> {
        let inv =
            Invocation { client: Some("main".into()), workspace_root: Some(self.root.clone()), ..Default::default() };
        tokio::task::block_in_place(|| plugins.run_command(ID, command, None, inv))
    }

    fn config(&self) -> RunConfig {
        RunConfig {
            id: "metrics".into(),
            name: "Metrics".into(),
            kind: "cargo".into(),
            command: "cargo".into(),
            args: vec!["run".into(), "--quiet".into()],
            cwd: None,
            env: Default::default(),
            detected: false,
            is_test: false,
            debug_adapter: None,
            allow_parallel: false,
            extras: Default::default(),
        }
    }

    fn tick(&self, plugins: &PluginHost, now: &mut Instant) -> Vec<RunMetricsEvent> {
        *now = (*now).max(Instant::now()) + Duration::from_secs(1);
        plugins.flush_events_at(*now);
        assert!(plugins.wait_events(Duration::from_secs(5)));
        let json = self.command(plugins, "drain").unwrap().unwrap();
        serde_json::from_str(&json).unwrap()
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn run_metrics_follow_a_cargo_run_and_stop_with_it() {
    let tmp = tempfile::tempdir().unwrap();
    let project = Project::open(tmp.path(), true);
    let denied = project.install(tmp.path().join("denied"), &Consent { optional: vec![], signer_change: true });
    assert_eq!(project.command(&denied, "subscribe").unwrap_err().kind, ErrorKind::PermissionDenied);

    let plugins = project.install(tmp.path().join("granted"), &Consent::all());
    let (output, mut lines) = tokio::sync::mpsc::unbounded_channel();
    let channel = ops::Channel::new(move |chunk| {
        let _ = output.send(chunk);
    });
    let run = ops::run::run_start(&project.host, "main", project.config(), channel, None).await.unwrap();
    let id = format!("run-{}", run.id.0);
    let mut now = Instant::now();
    assert!(project.tick(&plugins, &mut now).is_empty());
    project.command(&plugins, "subscribe").unwrap();

    let name = if cfg!(windows) { "metrics.exe" } else { "metrics" };
    let mut log = String::new();
    let received = tokio::time::timeout(Duration::from_secs(120), async {
        while !log.lines().any(|line| line == "ready") {
            match lines.recv().await.expect("cargo exited before the program was ready") {
                OutputChunk::Stdout { text } => log.push_str(&text),
                OutputChunk::Stderr { text } | OutputChunk::System { text } => eprint!("{text}"),
            }
        }
        let mut events = Vec::new();
        loop {
            events.extend(project.tick(&plugins, &mut now));
            if events.iter().any(|e| {
                matches!(e, RunMetricsEvent::Sample { processes, .. }
                if processes.iter().any(|p| p.name.as_deref() == Some(name)))
            }) {
                break events;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await;
    ops::run::run_stop(&project.host, "main", run.id).unwrap();
    let events = received.unwrap_or_else(|_| panic!("no sample, output {log}"));
    let [RunMetricsEvent::Started { id: started, kind, .. }, samples @ ..] = events.as_slice() else {
        panic!("{events:?}")
    };
    assert_eq!(started, &id);
    assert_eq!(kind, "run");
    let mut found = false;
    for event in samples {
        let RunMetricsEvent::Sample { id: sample, processes, .. } = event else { panic!("{event:?}") };
        assert_eq!(sample, &id);
        if let Some(row) = processes.iter().find(|p| p.name.as_deref() == Some(name)) {
            assert_eq!(Some(processes[0].pid), run.pid);
            assert!(row.threads.is_some_and(|n| n >= 5));
            assert!(row.resident_bytes.is_some());
            found = true;
        }
    }
    assert!(found, "{events:?}");

    let mut after_stop = Vec::new();
    tokio::time::timeout(Duration::from_secs(15), async {
        while !matches!(after_stop.last(), Some(RunMetricsEvent::Ended { .. })) {
            tokio::time::sleep(Duration::from_millis(100)).await;
            after_stop.extend(project.tick(&plugins, &mut now));
        }
    })
    .await
    .unwrap();
    assert!(matches!(after_stop.last(), Some(RunMetricsEvent::Ended { id: ended, .. }) if ended == &id));
    assert_eq!(after_stop.iter().filter(|e| matches!(e, RunMetricsEvent::Ended { .. })).count(), 1);
    assert!(project.tick(&plugins, &mut now).is_empty());
    project.command(&plugins, "unsubscribe").unwrap();
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn samples_are_empty_after_stop_until_the_last_descendant_exits() {
    use ide_core::process::process_alive;

    let tmp = tempfile::tempdir().unwrap();
    let project = Project::open(tmp.path(), true);
    let plugins = project.install(tmp.path().join("granted"), &Consent::all());
    project.command(&plugins, "subscribe").unwrap();
    let script = r#"
        /bin/sh -c '
            trap "" INT
            echo $$ > holder.pid
            while [ -f holder.pid ] && [ ! -f release ]; do sleep 0.1; done
        ' &
        sleep 60
    "#;
    let config = RunConfig {
        kind: "shell".into(),
        command: "/bin/sh".into(),
        args: vec!["-c".into(), script.into()],
        ..project.config()
    };
    let channel = ops::Channel::new(|_| {});
    let run = ops::run::run_start(&project.host, "main", config, channel, None).await.unwrap();
    let root = run.pid.unwrap();
    let id = format!("run-{}", run.id.0);
    let mut now = Instant::now();
    let holder = tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            if let Some(pid) =
                fs::read_to_string(project.root.join("holder.pid")).ok().and_then(|s| s.trim().parse::<u32>().ok())
                && project.tick(&plugins, &mut now).iter().any(|event| {
                    matches!(event, RunMetricsEvent::Sample { id: sample, processes, .. }
                        if sample == &id && processes.iter().any(|row| row.pid == pid))
                })
            {
                break pid;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .expect("no sample listed the holder");

    ops::run::run_stop(&project.host, "main", run.id).unwrap();
    tokio::time::timeout(Duration::from_secs(15), async {
        while process_alive(root) {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .expect("the launcher did not exit");
    let assert_empty_sample = |events: &[RunMetricsEvent]| {
        assert!(
            matches!(events, [RunMetricsEvent::Sample { id: sample, processes, .. }]
            if sample == &id && processes.is_empty()),
            "{events:?}"
        );
    };
    for _ in 0..2 {
        assert_empty_sample(&project.tick(&plugins, &mut now));
        assert!(process_alive(holder));
    }

    fs::write(project.root.join("release"), "").unwrap();
    tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            let events = project.tick(&plugins, &mut now);
            if matches!(events.as_slice(), [RunMetricsEvent::Ended { id: ended, .. }] if ended == &id) {
                break;
            }
            if !events.is_empty() {
                assert_empty_sample(&events);
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .expect("the series did not end");
    assert!(!process_alive(holder));
    assert!(project.tick(&plugins, &mut now).is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_run_on_an_untrusted_project_is_not_sampled() {
    let tmp = tempfile::tempdir().unwrap();
    let project = Project::open(tmp.path(), false);
    let plugins = project.install(tmp.path().join("granted"), &Consent::all());
    project.command(&plugins, "subscribe").unwrap();
    let channel = ops::Channel::new(|_| {});
    let error = ops::run::run_start(&project.host, "main", project.config(), channel, None).await.unwrap_err();
    assert_eq!(error.kind, ErrorKind::Unavailable);
    assert!(project.tick(&plugins, &mut Instant::now()).is_empty());
}
