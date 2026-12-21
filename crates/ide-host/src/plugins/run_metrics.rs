//! Sample only local programs with subscribers, once per second, up to 32 series.
//! Each plugin gets its own start and end. An unavailable counter is null. Resident
//! memory is in bytes, CPU is a percentage of one core and threads count OS threads.
//! One process snapshot serves all pending launches and child checks, plus Windows
//! thread counts. An unsubscribed run needs only its manager's exit state.

use super::{EventKind, EventQueue, PluginHost, WorkbenchEvent};
use ide_core::RunId;
use ide_plugin::RunMetricsEvent;
use ide_run::launchers::{Launch, LaunchedTarget, ProcessView, launched_target};
use ide_workspace::memory::{self, CpuSampler, ProcessCounters, ProcessTable};
use parking_lot::Mutex;
use std::cell::OnceCell;
use std::collections::{BTreeSet, HashMap};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const MAX_SERIES: usize = 32;
const SAMPLE_INTERVAL: Duration = Duration::from_secs(1);

type RunSource = Arc<dyn Fn() -> Option<(u32, Arc<Launch>)> + Send + Sync>;

trait ProcessProbe {
    fn snapshot(&self) -> ProcessTable;
    fn exe_path(&self, pid: u32) -> Option<PathBuf>;
    fn counters(&self, pid: u32, table: Option<&ProcessTable>) -> ProcessCounters;
    fn cpu_percent(&self, pid: u32, cpu: &mut CpuSampler) -> Option<f32>;
}

struct SystemProbe;

impl ProcessProbe for SystemProbe {
    fn snapshot(&self) -> ProcessTable {
        ProcessTable::snapshot()
    }

    fn exe_path(&self, pid: u32) -> Option<PathBuf> {
        memory::exe_path(pid)
    }

    fn counters(&self, pid: u32, table: Option<&ProcessTable>) -> ProcessCounters {
        memory::process_counters(pid, table)
    }

    fn cpu_percent(&self, pid: u32, cpu: &mut CpuSampler) -> Option<f32> {
        cpu.percent(pid)
    }
}

#[derive(Default)]
pub(super) struct RunMetricsHub {
    series: Mutex<HashMap<String, Series>>,
    last_tick: Mutex<Option<Instant>>,
}

struct Series {
    client: String,
    source: RunSource,
    state: State,
}

#[derive(Default)]
struct State {
    started: BTreeSet<String>,
    target: Option<(u32, u32)>,
    cpu: CpuSampler,
}

impl RunMetricsHub {
    fn track_run(&self, client: &str, id: RunId, source: RunSource) {
        let mut series = self.series.lock();
        if series.len() >= MAX_SERIES {
            tracing::debug!(%id, "run metrics series limit reached");
            return;
        }
        series.insert(format!("run-{}", id.0), Series { client: client.into(), source, state: State::default() });
    }

    pub(super) fn forget_client(&self, client: &str) {
        self.series.lock().retain(|_, series| series.client != client);
    }

    fn tick(
        &self,
        now: Instant,
        probe: &impl ProcessProbe,
        subscribers: impl Fn(&str) -> BTreeSet<String>,
        mut emit: impl FnMut(&str, &str, RunMetricsEvent),
    ) {
        let Some(mut last) = self.last_tick.try_lock() else { return };
        if last.is_some_and(|then| now.saturating_duration_since(then) < SAMPLE_INTERVAL) {
            return;
        }
        let work: Vec<_> = self
            .series
            .lock()
            .iter_mut()
            .map(|(id, series)| {
                (id.clone(), series.client.clone(), series.source.clone(), std::mem::take(&mut series.state))
            })
            .collect();
        if work.is_empty() {
            return;
        }
        *last = Some(now);
        let at_ms = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64;
        let mut audiences = HashMap::new();
        let table = OnceCell::new();
        let exe = |pid| probe.exe_path(pid);
        let view = OnceCell::new();
        for (id, client, source, mut state) in work {
            let wanted = audiences.entry(client.clone()).or_insert_with(|| subscribers(&client));
            state.started.retain(|plugin| wanted.contains(plugin));
            let Some((root, launch)) = source() else {
                let mut series = self.series.lock();
                if series.remove(&id).is_some() {
                    for plugin in &state.started {
                        emit(plugin, &client, RunMetricsEvent::Ended { id: id.clone(), kind: "run".into(), at_ms });
                    }
                }
                continue;
            };
            if wanted.is_empty() {
                continue;
            }
            let target = if state.target == Some((root, root)) {
                LaunchedTarget::Process(root)
            } else {
                let view = view.get_or_init(|| ProcessView::new(table.get_or_init(|| probe.snapshot()), &exe));
                match state.target {
                    Some((previous, pid)) if previous == root && view.contains(root, pid) => {
                        LaunchedTarget::Process(pid)
                    }
                    _ => launched_target(view, root, &launch),
                }
            };
            let sample = match target {
                LaunchedTarget::Unsupported => {
                    self.series.lock().remove(&id);
                    continue;
                }
                LaunchedTarget::Pending | LaunchedTarget::Gone => {
                    state.target = None;
                    state.cpu = CpuSampler::default();
                    None
                }
                LaunchedTarget::Process(pid) => {
                    let changed = state.target != Some((root, pid));
                    if changed {
                        state.cpu = CpuSampler::default();
                        state.target = Some((root, pid));
                    }
                    if cfg!(windows) {
                        table.get_or_init(|| probe.snapshot());
                    }
                    let counters = probe.counters(pid, table.get());
                    let cpu = probe.cpu_percent(pid, &mut state.cpu);
                    Some(RunMetricsEvent::Sample {
                        id: id.clone(),
                        kind: "run".into(),
                        at_ms,
                        resident_bytes: counters.resident_bytes,
                        cpu_percent: if changed { None } else { cpu },
                        threads: counters.threads,
                    })
                }
            };
            let mut series = self.series.lock();
            let Some(current) = series.get_mut(&id) else { continue };
            if let Some(sample) = sample {
                for plugin in wanted.iter() {
                    if state.started.insert(plugin.clone()) {
                        emit(plugin, &client, RunMetricsEvent::Started { id: id.clone(), kind: "run".into(), at_ms });
                    }
                    emit(plugin, &client, sample.clone());
                }
            }
            current.state = state;
        }
    }
}

impl PluginHost {
    #[doc(hidden)]
    pub fn track_run_metrics(&self, client: &str, id: RunId, source: RunSource) {
        self.shared.run_metrics.track_run(client, id, source);
    }

    fn metrics_subscribers(&self, client: &str) -> BTreeSet<String> {
        let project = self.shared.project_of(client);
        let plugins: Vec<_> = self.plugins.read().values().cloned().collect();
        let subs = self.shared.subscriptions.lock().clone();
        plugins
            .into_iter()
            .filter(|p| self.enabled_for_project(p, project.as_deref()))
            .filter(|p| Self::wants(p, EventKind::RunMetrics, subs.kinds.get(p.id())))
            .map(|p| p.id().to_owned())
            .collect()
    }

    #[doc(hidden)]
    pub fn sample_run_metrics_at(&self, now: Instant) {
        self.shared.run_metrics.tick(
            now,
            &SystemProbe,
            |client| self.metrics_subscribers(client),
            |plugin, client, event| {
                let mut queues = self.queues.lock();
                let queue = queues.entry((plugin.into(), Some(client.into()))).or_insert_with(|| EventQueue {
                    since: now,
                    last_event: now,
                    events: Vec::new(),
                    files_source: None,
                });
                queue.last_event = now;
                queue.events.push(WorkbenchEvent::RunMetrics(event));
                queue.limit();
            },
        );
    }
}

#[cfg(test)]
mod tests {
    use super::super::Consent;
    use super::*;
    use ide_run::RunConfig;
    use ide_workspace::memory::ProcEntry;
    use std::cell::{Cell, RefCell};
    use std::path::Path;
    use std::sync::atomic::{AtomicU32, Ordering};

    #[derive(Default)]
    struct Probe {
        rows: Vec<(u32, u32, &'static str)>,
        snapshots: Cell<usize>,
        measured: RefCell<Vec<u32>>,
    }

    impl ProcessProbe for Probe {
        fn snapshot(&self) -> ProcessTable {
            self.snapshots.set(self.snapshots.get() + 1);
            ProcessTable::from_entries(self.rows.iter().map(|&(pid, ppid, _)| ProcEntry {
                pid,
                ppid,
                name: String::new(),
            }))
        }

        fn exe_path(&self, pid: u32) -> Option<PathBuf> {
            self.rows.iter().find(|r| r.0 == pid).map(|r| r.2.into())
        }

        fn counters(&self, pid: u32, _: Option<&ProcessTable>) -> ProcessCounters {
            self.measured.borrow_mut().push(pid);
            ProcessCounters { resident_bytes: Some(0), threads: None }
        }

        fn cpu_percent(&self, _: u32, _: &mut CpuSampler) -> Option<f32> {
            Some(25.0)
        }
    }

    fn launch(command: &str) -> Arc<Launch> {
        let config = RunConfig {
            id: "test".into(),
            name: "test".into(),
            kind: "shell".into(),
            command: command.into(),
            args: vec![],
            env: Default::default(),
            cwd: None,
            detected: false,
            is_test: false,
            debug_adapter: None,
            allow_parallel: false,
            extras: Default::default(),
        };
        Arc::new(Launch::for_config(&config, Path::new("/work")))
    }

    struct Harness {
        hub: RunMetricsHub,
        probe: Probe,
        now: Instant,
    }

    impl Harness {
        fn new() -> Self {
            let mut probe = Probe::default();
            probe.rows.push((1, 0, "/bin/app"));
            Self { hub: RunMetricsHub::default(), probe, now: Instant::now() }
        }

        fn track(&self, id: u32, command: &str) -> Arc<AtomicU32> {
            let pid = Arc::new(AtomicU32::new(1));
            let current = pid.clone();
            let launch = launch(command);
            self.hub.track_run(
                "main",
                RunId(id),
                Arc::new(move || {
                    let p = current.load(Ordering::Relaxed);
                    (p != 0).then(|| (p, launch.clone()))
                }),
            );
            pid
        }

        fn tick(&mut self, plugins: &[&str]) -> Vec<(String, RunMetricsEvent)> {
            let mut events = Vec::new();
            self.hub.tick(
                self.now,
                &self.probe,
                |client| {
                    assert_eq!(client, "main");
                    plugins.iter().map(|id| id.to_string()).collect()
                },
                |plugin, client, event| {
                    assert_eq!(client, "main");
                    events.push((plugin.to_owned(), event));
                },
            );
            self.now += SAMPLE_INTERVAL;
            events
        }

        fn phases(&mut self, plugins: &[&str]) -> Vec<(String, &'static str)> {
            self.tick(plugins)
                .into_iter()
                .map(|(id, event)| {
                    (
                        id,
                        match event {
                            RunMetricsEvent::Started { .. } => "started",
                            RunMetricsEvent::Sample { .. } => "sample",
                            RunMetricsEvent::Ended { .. } => "ended",
                        },
                    )
                })
                .collect()
        }
    }

    #[test]
    fn a_run_series_starts_when_its_program_is_found() {
        let mut h = Harness::new();
        h.track(1, "cargo");
        assert!(h.tick(&["a"]).is_empty());
        h.probe.rows.push((2, 1, "/work/target/debug/app"));
        let events = h.tick(&["a"]);
        assert!(matches!(&events[0].1, RunMetricsEvent::Started { id, kind, .. } if id == "run-1" && kind == "run"));
        assert_eq!(h.phases(&["a"]), [("a".into(), "sample")]);
        assert!(h.probe.measured.borrow().iter().all(|&pid| pid == 2));
    }

    #[test]
    fn samples_carry_null_for_unavailable_metrics() {
        let mut h = Harness::new();
        h.track(1, "app");
        let events = h.tick(&["a"]);
        let sample = serde_json::to_value(&events[1].1).unwrap();
        assert_eq!(sample["residentBytes"], 0);
        assert!(sample["cpuPercent"].is_null());
        assert!(sample["threads"].is_null());
    }

    #[test]
    fn runs_are_registered_without_subscribers() {
        let mut h = Harness::new();
        h.track(1, "app");
        h.tick(&[]);
        assert_eq!(h.phases(&["a"]), [("a".into(), "started"), ("a".into(), "sample")]);
    }

    #[test]
    fn no_process_is_read_without_a_subscriber() {
        let mut h = Harness::new();
        h.track(1, "cargo");
        assert!(h.tick(&[]).is_empty());
        assert_eq!(h.probe.snapshots.get(), 0);
        assert!(h.probe.measured.borrow().is_empty());
    }

    #[test]
    fn a_late_subscriber_gets_started_first() {
        let mut h = Harness::new();
        h.track(1, "app");
        h.tick(&["a"]);
        assert_eq!(h.phases(&["a", "b"]), [("a".into(), "sample"), ("b".into(), "started"), ("b".into(), "sample")]);
    }

    #[test]
    fn a_second_plugin_does_not_get_a_second_started() {
        let mut h = Harness::new();
        h.track(1, "app");
        h.tick(&["a", "b"]);
        assert_eq!(h.phases(&["a", "b"]), [("a".into(), "sample"), ("b".into(), "sample")]);
    }

    #[test]
    fn a_revoked_grant_stops_events_to_that_plugin_only() {
        let mut h = Harness::new();
        let pid = h.track(1, "app");
        h.tick(&["a", "b"]);
        assert_eq!(h.phases(&["b"]), [("b".into(), "sample")]);
        pid.store(0, Ordering::Relaxed);
        assert_eq!(h.phases(&["b"]), [("b".into(), "ended")]);
    }

    #[test]
    fn the_series_ends_when_the_run_exits() {
        let mut h = Harness::new();
        let pid = h.track(1, "app");
        h.tick(&["a", "b"]);
        pid.store(0, Ordering::Relaxed);
        assert_eq!(h.phases(&["a", "b"]), [("a".into(), "ended"), ("b".into(), "ended")]);
        assert!(h.tick(&["a", "b"]).is_empty());
    }

    #[test]
    fn a_restart_is_a_new_series() {
        let mut h = Harness::new();
        let pid = h.track(1, "app");
        h.tick(&["a"]);
        pid.store(0, Ordering::Relaxed);
        h.tick(&["a"]);
        h.track(2, "app");
        assert!(matches!(&h.tick(&["a"])[0].1, RunMetricsEvent::Started { id, .. } if id == "run-2"));
    }

    #[test]
    fn concurrent_runs_have_their_own_ids() {
        let mut h = Harness::new();
        h.track(1, "app");
        h.track(2, "app");
        let ids: BTreeSet<_> = h
            .tick(&["a"])
            .into_iter()
            .filter_map(|(_, event)| match event {
                RunMetricsEvent::Started { id, .. } => Some(id),
                _ => None,
            })
            .collect();
        assert_eq!(ids, BTreeSet::from(["run-1".to_owned(), "run-2".to_owned()]));
    }

    #[test]
    fn ticks_closer_than_the_interval_do_nothing() {
        let mut h = Harness::new();
        h.track(1, "app");
        h.tick(&["a"]);
        h.now -= Duration::from_millis(1);
        assert!(h.tick(&["a"]).is_empty());
        assert_eq!(h.probe.measured.borrow().len(), 1);
    }

    #[test]
    fn series_past_the_limit_are_not_tracked() {
        let mut h = Harness::new();
        for id in 0..=MAX_SERIES {
            h.track(id as u32, "app");
        }
        h.tick(&["a"]);
        assert_eq!(h.probe.measured.borrow().len(), MAX_SERIES);
    }

    #[test]
    fn finished_runs_cannot_fill_the_limit_without_subscribers() {
        let mut h = Harness::new();
        for id in 0..MAX_SERIES {
            h.track(id as u32, "app").store(0, Ordering::Relaxed);
        }
        h.tick(&[]);
        h.track(100, "app");
        assert!(matches!(&h.tick(&["a"])[0].1, RunMetricsEvent::Started { id, .. } if id == "run-100"));
    }

    #[test]
    fn an_unsupported_launch_is_dropped() {
        let mut h = Harness::new();
        h.track(1, "gradle");
        assert!(h.tick(&["a"]).is_empty());
        assert!(h.tick(&["a"]).is_empty());
        assert_eq!(h.probe.snapshots.get(), 1);
    }

    #[test]
    #[cfg(not(windows))]
    fn a_resolved_root_target_takes_no_snapshot() {
        let mut h = Harness::new();
        h.track(1, "app");
        h.tick(&["a"]);
        let before = h.probe.snapshots.get();
        h.tick(&["a"]);
        assert_eq!(h.probe.snapshots.get(), before);
    }

    #[test]
    fn a_pending_series_takes_one_snapshot_per_tick_for_all_series() {
        let mut h = Harness::new();
        h.track(1, "cargo");
        h.track(2, "cargo");
        h.tick(&["a"]);
        h.tick(&["a"]);
        assert_eq!(h.probe.snapshots.get(), 2);
    }

    #[test]
    fn a_go_build_then_run_follows_the_new_pid() {
        let mut h = Harness::new();
        let pid = h.track(1, "app");
        h.tick(&["a"]);
        h.probe.rows.push((2, 0, "/bin/other"));
        pid.store(2, Ordering::Relaxed);
        assert_eq!(h.phases(&["a"]), [("a".into(), "sample")]);
        assert_eq!(*h.probe.measured.borrow(), [1, 2]);
    }

    #[test]
    fn cpu_after_a_pause_is_null() {
        let mut h = Harness::new();
        h.track(1, "app");
        h.tick(&["a"]);
        assert!(matches!(h.tick(&["a"])[0].1, RunMetricsEvent::Sample { cpu_percent: Some(_), .. }));
        h.tick(&[]);
        let resumed = h.tick(&["a"]);
        assert!(matches!(resumed[1].1, RunMetricsEvent::Sample { cpu_percent: None, .. }));
    }

    #[test]
    fn a_target_that_exits_while_its_root_runs_goes_back_to_pending() {
        let mut h = Harness::new();
        h.track(1, "cargo");
        h.probe.rows.push((2, 1, "/work/target/debug/a"));
        h.tick(&["a"]);
        h.probe.rows[1].1 = 99;
        assert!(h.tick(&["a"]).is_empty());
        h.probe.rows.push((3, 1, "/work/target/debug/b"));
        assert_eq!(h.phases(&["a"]), [("a".into(), "sample")]);
        assert_eq!(*h.probe.measured.borrow(), [2, 3]);
    }

    fn host_with_run(dir: &Path) -> PluginHost {
        let host =
            PluginHost::new(dir.join("plugins"), Arc::new(|_: Option<&str>, _| {}), ide_plugin::Limits::default())
                .unwrap();
        let launch = launch("app");
        host.track_run_metrics("main", RunId(7), Arc::new(move || Some((std::process::id(), launch.clone()))));
        assert_eq!(host.shared.run_metrics.series.lock().len(), 1);
        host
    }

    #[test]
    fn run_metrics_can_only_come_from_the_host() {
        let tmp = tempfile::tempdir().unwrap();
        let host = host_with_run(tmp.path());
        let wasm =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/run-output/dist/plugin.wasm");
        for id in ["first", "second"] {
            let dir = tmp.path().join(id);
            std::fs::create_dir(&dir).unwrap();
            std::fs::copy(&wasm, dir.join("plugin.wasm")).unwrap();
            std::fs::write(
                dir.join("plugin.toml"),
                format!(
                    r#"id = "{id}"
name = "{id}"
version = "0.1.0"
engines.openidea = "^1.26"
wasm = "plugin.wasm"
activation = ["on-event:run-metrics"]
[capabilities]
optional = ["run.metrics"]
"#
                ),
            )
            .unwrap();
            host.install_from_dir(&dir, &Consent::all()).unwrap();
        }
        let event =
            WorkbenchEvent::RunMetrics(RunMetricsEvent::Started { id: "run-1".into(), kind: "run".into(), at_ms: 12 });
        host.post_window_events("main", vec![event], None);
        assert!(host.queues.lock().is_empty());
        host.sample_run_metrics_at(Instant::now());
        let queues = host.queues.lock();
        for id in ["first", "second"] {
            assert!(matches!(
                queues[&(id.into(), Some("main".into()))].events.as_slice(),
                [
                    WorkbenchEvent::RunMetrics(RunMetricsEvent::Started { .. }),
                    WorkbenchEvent::RunMetrics(RunMetricsEvent::Sample { .. })
                ]
            ));
        }
        let events = queues[&("first".into(), Some("main".into()))].events.clone();
        drop(queues);
        let plugin = host.get("first").unwrap();
        plugin.meta.lock().granted.clear();
        let subs = host.shared.subscriptions.lock().clone();
        assert!(PluginHost::filter_delivery_events(&host.shared, &plugin, Some("main"), &events, &subs).is_empty());
        let kinds = BTreeSet::from([EventKind::RunMetrics]);
        assert!(!PluginHost::should_soft_cancel(Some(&kinds), &kinds));
    }

    #[test]
    fn project_closed_forgets_its_run_series() {
        let dir = tempfile::tempdir().unwrap();
        let host = host_with_run(dir.path());
        host.project_closed(dir.path(), "main");
        assert!(host.shared.run_metrics.series.lock().is_empty());
    }

    #[test]
    fn forget_client_forgets_its_run_series() {
        let dir = tempfile::tempdir().unwrap();
        let host = host_with_run(dir.path());
        host.forget_client("main");
        assert!(host.shared.run_metrics.series.lock().is_empty());
    }
}
