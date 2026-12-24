//! Sample only local programs with subscribers, once per second, up to 32 series per window.
//! Each plugin gets its own start and end. An unavailable counter is null. Resident
//! memory is in bytes, CPU is a percentage of one core and threads count OS threads.
//! One process snapshot serves all pending launches and child checks, plus Windows
//! thread counts. An unsubscribed run needs only its manager's exit state.

use super::execution::{plugin_debug_id, plugin_run_id};
use super::{EventKind, PluginHost, WorkbenchEvent};
use ide_core::{DebugSessionId, IdeResult, RunId};
use ide_plugin::RunMetricsEvent;
use ide_run::launchers::{LaunchedTarget, ProcessView, RunLaunch, WalkState, launched_target};
use ide_workspace::memory::{self, CpuSampler, ProcessCounters, ProcessTable};
use parking_lot::Mutex;
use std::cell::OnceCell;
use std::collections::{BTreeSet, HashMap};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const MAX_SERIES: usize = 32;
const SAMPLE_INTERVAL: Duration = Duration::from_secs(1);

type RunSource = Arc<dyn Fn() -> Option<(u32, Arc<RunLaunch>)> + Send + Sync>;
type DebugSource = Arc<dyn Fn() -> IdeResult<Option<u32>> + Send + Sync>;

#[derive(Clone)]
enum Source {
    Run(RunSource),
    Debug(DebugSource),
    DebugEnded,
}

enum Program {
    Launch(u32, Arc<RunLaunch>),
    Debuggee(Option<u32>),
}

impl Source {
    fn kind(&self) -> &'static str {
        match self {
            Self::Run(_) => "run",
            Self::Debug(_) | Self::DebugEnded => "debug",
        }
    }

    fn program(&self) -> Option<Program> {
        match self {
            Self::Run(read) => read().map(|(root, launch)| Program::Launch(root, launch)),
            Self::Debug(read) => read().ok().map(Program::Debuggee),
            Self::DebugEnded => None,
        }
    }
}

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
    source: Source,
    started: BTreeSet<String>,
    state: State,
}

#[derive(Default)]
struct State {
    target: Option<(u32, u32)>,
    walk: WalkState,
    cpu: CpuSampler,
}

impl State {
    fn read_counters(
        &mut self,
        root: u32,
        pid: u32,
        probe: &impl ProcessProbe,
        table: &OnceCell<ProcessTable>,
    ) -> (ProcessCounters, Option<f32>) {
        let changed = self.target != Some((root, pid));
        if changed {
            self.cpu = CpuSampler::default();
            self.target = Some((root, pid));
        }
        if cfg!(windows) {
            table.get_or_init(|| probe.snapshot());
        }
        let counters = probe.counters(pid, table.get());
        let cpu = probe.cpu_percent(pid, &mut self.cpu);
        (counters, if changed { None } else { cpu })
    }
}

impl RunMetricsHub {
    fn track_run(&self, client: &str, id: RunId, source: RunSource) {
        self.track(client, plugin_run_id(id), Source::Run(source));
    }

    fn track_debug(&self, client: &str, id: DebugSessionId, source: DebugSource) {
        self.track(client, plugin_debug_id(id), Source::Debug(source));
    }

    fn end_debug(&self, id: DebugSessionId) {
        if let Some(series) = self.series.lock().get_mut(&plugin_debug_id(id)) {
            series.source = Source::DebugEnded;
        }
    }

    fn track(&self, client: &str, id: String, source: Source) {
        let mut series = self.series.lock();
        if series.values().filter(|s| s.client == client).count() >= MAX_SERIES {
            tracing::debug!(%id, %client, "run metrics series limit reached");
            return;
        }
        series.insert(id, Series { client: client.into(), source, started: BTreeSet::new(), state: State::default() });
    }

    pub(super) fn forget_plugin(&self, plugin: &str) {
        self.forget_plugin_with(plugin, || {});
    }

    fn forget_plugin_with(&self, plugin: &str, on_forgotten: impl FnOnce()) {
        let mut series = self.series.lock();
        for run in series.values_mut() {
            run.started.remove(plugin);
        }
        // Keep a tick from queuing a fresh started until the old events are gone.
        on_forgotten();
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
            let kind = source.kind();
            let Some(program) = source.program() else {
                let mut series = self.series.lock();
                if let Some(ended) = series.remove(&id) {
                    for plugin in ended.started.intersection(wanted) {
                        emit(plugin, &client, RunMetricsEvent::Ended { id: id.clone(), kind: kind.into(), at_ms });
                    }
                }
                continue;
            };
            if wanted.is_empty() {
                if let Some(current) = self.series.lock().get_mut(&id) {
                    current.started.clear();
                }
                continue;
            }
            let (root, target) = match program {
                Program::Debuggee(Some(pid)) => (pid, LaunchedTarget::Process(pid)),
                Program::Debuggee(None) => (0, LaunchedTarget::Pending),
                Program::Launch(root, _) if state.target == Some((root, root)) => (root, LaunchedTarget::Process(root)),
                Program::Launch(root, launch) => {
                    let view = view.get_or_init(|| ProcessView::new(table.get_or_init(|| probe.snapshot()), &exe));
                    let target = match state.target {
                        Some((previous, pid)) if previous == root && view.contains(root, pid) => {
                            LaunchedTarget::Process(pid)
                        }
                        _ => launched_target(view, root, &launch, &mut state.walk),
                    };
                    (root, target)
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
                    let (counters, cpu_percent) = state.read_counters(root, pid, probe, &table);
                    Some(RunMetricsEvent::Sample {
                        id: id.clone(),
                        kind: kind.into(),
                        at_ms,
                        resident_bytes: counters.resident_bytes,
                        cpu_percent,
                        threads: counters.threads,
                    })
                }
            };
            let mut series = self.series.lock();
            let Some(current) = series.get_mut(&id) else { continue };
            current.started.retain(|plugin| wanted.contains(plugin));
            if !matches!(current.source, Source::DebugEnded)
                && let Some(sample) = sample
            {
                for plugin in wanted.iter() {
                    if current.started.insert(plugin.clone()) {
                        emit(plugin, &client, RunMetricsEvent::Started { id: id.clone(), kind: kind.into(), at_ms });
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

    pub(crate) fn wrap_debug_metrics_sink(
        self: &Arc<Self>,
        client: &str,
        pid: impl Fn(DebugSessionId) -> IdeResult<Option<u32>> + Send + Sync + 'static,
        previous: ide_core::SharedSink,
    ) -> ide_core::SharedSink {
        use ide_core::event::DebugEvent;
        let weak = Arc::downgrade(self);
        let client = client.to_owned();
        let pid = Arc::new(pid);
        Arc::new(move |event: ide_core::IdeEvent| {
            if let ide_core::IdeEvent::Debug { session, event } = &event
                && let Some(host) = weak.upgrade()
            {
                let session = *session;
                let hub = &host.shared.run_metrics;
                match event {
                    DebugEvent::Started { .. } => {
                        let pid = pid.clone();
                        hub.track_debug(&client, session, Arc::new(move || pid(session)));
                    }
                    DebugEvent::Terminated | DebugEvent::Exited { .. } => hub.end_debug(session),
                    _ => {}
                }
            }
            previous.emit(event);
        })
    }

    pub(super) fn end_run_metrics(&self, plugin: &str) {
        self.shared.run_metrics.forget_plugin_with(plugin, || {
            self.queues.lock().retain(|(id, _), queue| {
                if id != plugin {
                    return true;
                }
                queue.events.retain(|event| !matches!(event, WorkbenchEvent::RunMetrics(_)));
                !queue.events.is_empty()
            });
        });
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
            |plugin, client, event| self.post_owned_event_at(plugin, client, WorkbenchEvent::RunMetrics(event), now),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::super::Consent;
    use super::*;
    use crate::ops::debug::weak_debug_source;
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
        real: bool,
        actual: Cell<Option<ProcessCounters>>,
    }

    impl ProcessProbe for Probe {
        fn snapshot(&self) -> ProcessTable {
            self.snapshots.set(self.snapshots.get() + 1);
            if self.real {
                return ProcessTable::snapshot();
            }
            ProcessTable::from_entries(self.rows.iter().map(|&(pid, ppid, _)| ProcEntry {
                pid,
                ppid,
                name: String::new(),
            }))
        }

        fn exe_path(&self, pid: u32) -> Option<PathBuf> {
            self.rows.iter().find(|r| r.0 == pid).map(|r| r.2.into())
        }

        fn counters(&self, pid: u32, table: Option<&ProcessTable>) -> ProcessCounters {
            self.measured.borrow_mut().push(pid);
            if self.real {
                let counters = memory::process_counters(pid, table);
                self.actual.set(Some(counters));
                return counters;
            }
            ProcessCounters { resident_bytes: Some(0), threads: None }
        }

        fn cpu_percent(&self, _: u32, _: &mut CpuSampler) -> Option<f32> {
            Some(25.0)
        }
    }

    fn launch(command: &str) -> Arc<RunLaunch> {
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
            extras: ide_run::RunExtras { include_system_env: false, ..Default::default() },
        };
        Arc::new(RunLaunch::for_config(&config, Path::new("/work")))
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
    fn npm_needs_two_subscribed_ticks_for_a_direct_child() {
        let mut h = Harness::new();
        h.track(1, "npm");
        h.probe.rows = vec![(1, 0, "node"), (2, 1, "node")];
        assert!(h.tick(&["a"]).is_empty());
        assert!(h.tick(&[]).is_empty());
        assert!(h.tick(&["a"]).is_empty());
        assert_eq!(h.phases(&["a"]), [("a".into(), "started"), ("a".into(), "sample")]);
        assert_eq!(*h.probe.measured.borrow(), [2]);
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
    fn only_the_restarted_plugin_gets_started_again() {
        let mut h = Harness::new();
        h.track(1, "app");
        assert_eq!(h.phases(&["a"]), [("a".into(), "started"), ("a".into(), "sample")]);
        h.tick(&["a", "b"]);
        h.hub.forget_plugin("a");
        assert_eq!(h.phases(&["a", "b"]), [("a".into(), "started"), ("a".into(), "sample"), ("b".into(), "sample")]);
    }

    #[test]
    fn a_restart_during_a_tick_is_not_undone_when_the_sample_arrives() {
        let mut h = Harness::new();
        h.track(1, "app");
        h.tick(&["a"]);
        let mut events = Vec::new();
        h.hub.tick(
            h.now,
            &h.probe,
            |_| {
                h.hub.forget_plugin_with("a", || {
                    assert!(h.hub.series.try_lock().is_none(), "a tick could publish started during queue cleanup");
                });
                BTreeSet::from(["a".into()])
            },
            |_, _, event| events.push(event),
        );
        assert!(matches!(events.as_slice(), [RunMetricsEvent::Started { .. }, RunMetricsEvent::Sample { .. }]));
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
        for id in 1..=33 {
            h.track(id, "app");
        }
        let events = h.tick(&["a"]);
        assert_eq!(h.probe.measured.borrow().len(), 32);
        assert!(!events.iter().any(|(_, e)| matches!(e, RunMetricsEvent::Started { id, .. } if id == "run-33")));
    }

    #[test]
    fn a_full_window_does_not_block_another_window() {
        let h = Harness::new();
        for id in 1..=32 {
            h.track(id, "app");
        }
        h.hub.track_debug("other", DebugSessionId(1), Arc::new(|| Ok(Some(2))));
        let mut events = Vec::new();
        h.hub.tick(
            h.now,
            &h.probe,
            |client| if client == "other" { BTreeSet::from(["a".into()]) } else { BTreeSet::new() },
            |_, client, event| {
                assert_eq!(client, "other");
                events.push(event);
            },
        );
        assert!(matches!(
            events.as_slice(),
            [RunMetricsEvent::Started { .. }, RunMetricsEvent::Sample { id, .. }] if id == "debug-1"
        ));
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

    #[test]
    fn a_debug_series_measures_the_debuggee_not_the_adapter() {
        use std::io::{BufRead, BufReader};
        use std::process::{Command, Stdio};

        if std::env::var_os("OPENIDEA_METRICS_CHILD").is_some() {
            println!("ready");
            std::io::stdin().read_line(&mut String::new()).unwrap();
            return;
        }
        let spawn = || {
            let mut child = Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "plugins::run_metrics::tests::a_debug_series_measures_the_debuggee_not_the_adapter",
                    "--nocapture",
                ])
                .env("OPENIDEA_METRICS_CHILD", "1")
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .spawn()
                .unwrap();
            let stdout = BufReader::new(child.stdout.as_mut().unwrap());
            assert!(stdout.lines().any(|line| line.unwrap().ends_with("ready")));
            child
        };
        let mut adapter = spawn();
        let mut debuggee = spawn();
        let pid = debuggee.id();
        let mut h = Harness::new();
        h.probe.real = true;
        h.hub.track_debug("main", DebugSessionId(5), Arc::new(move || Ok(Some(pid))));
        let events = h.tick(&["a"]);
        let adapter_pid = adapter.id();
        assert!(adapter.wait().unwrap().success());
        assert!(debuggee.wait().unwrap().success());
        assert_eq!(*h.probe.measured.borrow(), [pid]);
        assert_ne!(pid, adapter_pid);
        assert_eq!(h.probe.snapshots.get(), usize::from(cfg!(windows)));
        assert!(
            matches!(&events[0].1, RunMetricsEvent::Started { id, kind, .. } if id == "debug-5" && kind == "debug")
        );
        let RunMetricsEvent::Sample { resident_bytes, threads, .. } = events[1].1 else { panic!("no sample") };
        let counters = h.probe.actual.get().unwrap();
        assert!(counters.threads.is_some_and(|n| n > 0));
        assert!(counters.resident_bytes.is_some_and(|n| n > 0));
        assert_eq!(threads, counters.threads);
        assert_eq!(resident_bytes, counters.resident_bytes);
    }

    #[test]
    fn a_debug_series_waits_for_the_process_event() {
        let mut h = Harness::new();
        let pid = Arc::new(AtomicU32::new(0));
        let current = pid.clone();
        h.hub.track_debug(
            "main",
            DebugSessionId(2),
            Arc::new(move || {
                let pid = current.load(Ordering::Relaxed);
                Ok((pid > 0).then_some(pid))
            }),
        );
        assert!(h.tick(&["a"]).is_empty());
        pid.store(12, Ordering::Relaxed);
        assert_eq!(h.phases(&["a"]), [("a".into(), "started"), ("a".into(), "sample")]);
        pid.store(0, Ordering::Relaxed);
        assert!(h.tick(&["a"]).is_empty());
        assert_eq!(*h.probe.measured.borrow(), [12]);
    }

    #[test]
    fn a_remote_debuggee_is_never_sampled() {
        let mut h = Harness::new();
        h.hub.track_debug("main", DebugSessionId(1), Arc::new(|| Ok(None)));
        assert!(h.tick(&["a"]).is_empty());
        assert!(h.tick(&["a"]).is_empty());
        assert_eq!(h.probe.snapshots.get(), 0);
        assert!(h.probe.measured.borrow().is_empty());
    }

    fn debug_ticks(host: &PluginHost) -> impl FnMut() -> Vec<RunMetricsEvent> + '_ {
        let mut now = Instant::now();
        move || {
            let mut events = Vec::new();
            host.shared.run_metrics.tick(
                now,
                &Probe::default(),
                |_| BTreeSet::from(["a".into()]),
                |_, _, e| events.push(e),
            );
            now += SAMPLE_INTERVAL;
            events
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn debug_start_samples_only_local_launches() {
        use crate::{Host, HostConfig, ops, tests::MinimalDebugLauncher};

        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir(&root).unwrap();
        let mut host = Host::new(HostConfig::for_test(&base));
        let pid = i32::MAX as u32;
        host.debugger =
            ide_dap::DebugManager::with_launcher(host.languages.clone(), Arc::new(MinimalDebugLauncher(Some(pid))));
        let host = host.shared();
        host.open_project("main", &root).unwrap();
        host.set_project_trust(&root, true, false).await.unwrap();
        let plugins = Arc::new(
            PluginHost::new(base.join("plugins"), Arc::new(|_: Option<&str>, _| {}), Default::default()).unwrap(),
        );
        host.set_plugin_host(&plugins);
        let mut tick = debug_ticks(&plugins);
        let launch = |extra_json| ide_dap::LaunchConfig {
            name: "app".into(),
            adapter: "codelldb".into(),
            request: "launch".into(),
            program: Some("/bin/true".into()),
            args: vec![],
            cwd: Some(root.clone().into()),
            env: Default::default(),
            extra_json,
            elevated: false,
        };
        let remote = Some(serde_json::json!({"debugServer": "10.0.0.5:4711"}).to_string());
        for extra in [remote, None] {
            let local = extra.is_none();
            let session = ops::debug::debug_start(&host, "main", launch(extra)).await.unwrap();
            tokio::time::timeout(Duration::from_secs(5), async {
                while host.debugger.debuggee_pid(session).unwrap() != Some(pid) {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
            let events = tick();
            if local {
                let expected = plugin_debug_id(session);
                assert!(
                    matches!(
                        events.as_slice(),
                        [RunMetricsEvent::Started { id, .. }, RunMetricsEvent::Sample { id: sample, .. }]
                        if id == &expected && sample == &expected
                    ),
                    "{events:?}"
                );
            } else {
                assert!(events.is_empty(), "{events:?}");
            }
        }
    }

    #[test]
    fn debug_terminated_ends_the_series() {
        use ide_core::IdeEvent;
        use ide_core::event::DebugEvent;
        for end in [DebugEvent::Terminated, DebugEvent::Exited { code: 0, signal: None }] {
            let dir = tempfile::tempdir().unwrap();
            let host = Arc::new(
                PluginHost::new(dir.path().join("plugins"), Arc::new(|_: Option<&str>, _| {}), Default::default())
                    .unwrap(),
            );
            let session = DebugSessionId(4);
            let forwarded = Arc::new(AtomicU32::new(0));
            let seen = forwarded.clone();
            let sink = host.wrap_debug_metrics_sink(
                "main",
                move |s| {
                    assert_eq!(s, session);
                    Ok(Some(42))
                },
                Arc::new(move |_: IdeEvent| {
                    seen.fetch_add(1, Ordering::Relaxed);
                }),
            );
            let mut tick = debug_ticks(&host);
            sink.emit(IdeEvent::Debug {
                session,
                event: DebugEvent::Started {
                    name: "child".into(),
                    adapter: "test".into(),
                    parent: Some(DebugSessionId(3)),
                },
            });
            assert!(matches!(tick().as_slice(), [RunMetricsEvent::Started { .. }, RunMetricsEvent::Sample { .. }]));
            sink.emit(IdeEvent::Debug { session, event: end });
            assert!(
                matches!(tick().as_slice(), [RunMetricsEvent::Ended { id, kind, .. }] if id == "debug-4" && kind == "debug")
            );
            sink.emit(IdeEvent::Debug { session, event: DebugEvent::Terminated });
            assert!(tick().is_empty());
            assert_eq!(forwarded.load(Ordering::Relaxed), 3);
        }
    }

    #[test]
    fn dropping_the_debug_manager_releases_the_sink_and_ends_the_series() {
        use ide_core::IdeEvent;
        use ide_core::event::DebugEvent;
        let dir = tempfile::tempdir().unwrap();
        let host = Arc::new(
            PluginHost::new(dir.path().join("plugins"), Arc::new(|_: Option<&str>, _| {}), Default::default()).unwrap(),
        );
        let manager = Arc::new(Mutex::new(None::<ide_core::SharedSink>));
        let sink = host.wrap_debug_metrics_sink(
            "main",
            weak_debug_source(&manager, |_, _| Ok(Some(42))),
            Arc::new(|_: IdeEvent| {}),
        );
        sink.emit(IdeEvent::Debug {
            session: DebugSessionId(2),
            event: DebugEvent::Started { name: "app".into(), adapter: "test".into(), parent: None },
        });
        let weak = Arc::downgrade(&sink);
        *manager.lock() = Some(sink);
        let mut tick = debug_ticks(&host);
        assert_eq!(tick().len(), 2);
        drop(manager);
        assert!(weak.upgrade().is_none());
        assert!(matches!(tick().as_slice(), [RunMetricsEvent::Ended { .. }]));
        assert!(tick().is_empty());
    }

    #[test]
    fn a_gone_session_ends_the_series() {
        let mut h = Harness::new();
        let calls = AtomicU32::new(0);
        h.hub.track_debug(
            "main",
            DebugSessionId(1),
            Arc::new(move || {
                if calls.fetch_add(1, Ordering::Relaxed) == 0 {
                    Ok(Some(12))
                } else {
                    Err(ide_core::IdeError::not_found("no session"))
                }
            }),
        );
        assert_eq!(h.tick(&["a"]).len(), 2);
        assert_eq!(h.phases(&["a"]), [("a".into(), "ended")]);
        assert!(h.tick(&["a"]).is_empty());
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
    fn metrics_and_output_share_run_and_debug_ids() {
        use ide_core::{IdeEvent, event::DebugEvent};
        use ide_run::{OutputChunk, RunInfo};

        let tmp = tempfile::tempdir().unwrap();
        let host = Arc::new(
            PluginHost::new(tmp.path().join("plugins"), Arc::new(|_: Option<&str>, _| {}), Default::default()).unwrap(),
        );
        let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/run-output");
        host.install_from_dir(&fixture, &Consent::all()).unwrap();
        host.run_command("test.run-output", "subscribe", None, Default::default()).unwrap();

        let run = RunId(7);
        let session = DebugSessionId(7);
        let (output, handle) = host.wrap_run_output("main", "app", Arc::new(|_| {}));
        output(OutputChunk::Stdout { text: "run".into() });
        handle.unwrap().started(&Ok(RunInfo {
            id: run,
            config_id: "app".into(),
            name: "app".into(),
            pid: Some(1),
            running: true,
            pty: false,
        }));
        let debug = host.wrap_debug_output_sink("main", None, Arc::new(|_: IdeEvent| {}));
        debug.emit(IdeEvent::Debug {
            session,
            event: DebugEvent::Output { category: "stdout".into(), output: "debug".into() },
        });

        let mut h = Harness::new();
        h.track(run.0, "app");
        h.hub.track_debug("main", session, Arc::new(|| Ok(Some(2))));
        let metrics = h.tick(&["test.run-output"]);
        let queues = host.queues.lock();
        let events = &queues[&("test.run-output".into(), Some("main".into()))].events;
        let [WorkbenchEvent::RunOutput(run), WorkbenchEvent::RunOutput(debug)] = events.as_slice() else {
            panic!("expected run and debug output, got {events:?}");
        };
        assert_ne!(run.run_id, debug.run_id);
        for (expected, output) in [("run", run), ("debug", debug)] {
            let started = metrics.iter().find_map(|(_, event)| match event {
                RunMetricsEvent::Started { id, kind, at_ms } if kind == expected => Some((id, at_ms)),
                _ => None,
            });
            let (id, at_ms) = started.expect("missing metrics start");
            assert_eq!(id, &output.run_id);
            assert!(*at_ms > 0);
            assert!(metrics.iter().any(|(_, event)| matches!(event,
                RunMetricsEvent::Sample { id: sample, at_ms: time, .. } if sample == id && time == at_ms
            )));
        }
    }

    enum InstanceEnd {
        Crash,
        SoftCancel,
        Reclaim,
    }

    fn check_restart(end: InstanceEnd) {
        use ide_plugin::{ActorError, CANCELLED, CallError, Invocation};

        let tmp = tempfile::tempdir().unwrap();
        let mut host = host_with_run(tmp.path());
        host.limits.restart_backoff = Duration::ZERO;
        let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/run-metrics");
        host.install_from_dir(&fixture, &Consent::all()).unwrap();
        let plugin = host.get("test.run-metrics").unwrap();
        let command = |id| host.run_command(plugin.id(), id, None, Invocation::default()).unwrap();
        command("subscribe");
        let (actor, _) = host.ensure_active(&plugin, None).unwrap();
        let check = |now| {
            host.flush_events_at(now);
            assert!(host.wait_events(Duration::from_secs(5)));
            let json = command("drain").unwrap();
            let events: Vec<RunMetricsEvent> = serde_json::from_str(&json).unwrap();
            assert!(
                matches!(events.as_slice(), [RunMetricsEvent::Started { .. }, RunMetricsEvent::Sample { .. }]),
                "{json}"
            );
        };
        let now = Instant::now() + Duration::from_secs(60);
        check(now);
        let next = now + SAMPLE_INTERVAL;
        let trap = |error| {
            let result = actor.call(None, move |_| Err::<(), _>(CallError::Trap(error)));
            assert!(matches!(result, Err(ActorError::Call(CallError::Trap(_)))));
            assert!(!actor.is_alive());
            host.flush_events_at(next);
        };
        match end {
            InstanceEnd::Crash => trap("crash".into()),
            InstanceEnd::SoftCancel => trap(format!("{CANCELLED} interrupted")),
            InstanceEnd::Reclaim => {
                host.sample_run_metrics_at(next);
                let deadline = Instant::now() + Duration::from_secs(5);
                while !host.reclaim(&plugin, &actor) {
                    assert!(Instant::now() < deadline, "reclaim kept refusing an idle instance for 5 s");
                    std::thread::sleep(Duration::from_millis(5));
                }
            }
        }
        assert!(plugin.runtime.lock().is_none());
        let (_, activated) = host.ensure_active(&plugin, None).unwrap();
        assert!(activated);
        check(next + SAMPLE_INTERVAL);
    }

    #[test]
    fn a_plugin_gets_started_again_after_a_crash() {
        check_restart(InstanceEnd::Crash);
    }

    #[test]
    fn a_plugin_gets_started_again_after_soft_cancel() {
        check_restart(InstanceEnd::SoftCancel);
    }

    #[test]
    fn a_plugin_gets_started_again_after_idle_reclaim() {
        check_restart(InstanceEnd::Reclaim);
    }

    #[test]
    fn a_crash_discards_only_that_plugins_metrics_across_windows() {
        let tmp = tempfile::tempdir().unwrap();
        let host = host_with_run(tmp.path());
        let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/run-metrics");
        host.install_from_dir(&fixture, &Consent::all()).unwrap();
        let plugin = host.get("test.run-metrics").unwrap();
        let now = Instant::now();
        let event =
            WorkbenchEvent::RunMetrics(RunMetricsEvent::Started { id: "run-7".into(), kind: "run".into(), at_ms: 12 });
        host.post_owned_event_at(plugin.id(), "main", WorkbenchEvent::ProblemsChanged, now);
        host.post_owned_event_at(plugin.id(), "main", event.clone(), now);
        host.post_owned_event_at(plugin.id(), "second", event.clone(), now);
        host.post_owned_event_at("other", "main", event, now);

        host.crashed(&plugin, "crash", None);
        let queues = host.queues.lock();
        assert_eq!(queues.len(), 2);
        assert!(matches!(
            queues[&(plugin.id().into(), Some("main".into()))].events.as_slice(),
            [WorkbenchEvent::ProblemsChanged]
        ));
        assert!(matches!(
            queues[&("other".into(), Some("main".into()))].events.as_slice(),
            [WorkbenchEvent::RunMetrics(_)]
        ));
        drop(queues);

        host.stop(&plugin);
        let queues = host.queues.lock();
        assert_eq!(queues.len(), 1);
        assert!(queues.contains_key(&("other".into(), Some("main".into()))));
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
engines.openidea = "^1.28"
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

        host.forget_client("main");
        let launch = launch("app");
        host.track_run_metrics("main", RunId(8), Arc::new(move || Some((std::process::id(), launch.clone()))));
        host.sample_run_metrics_at(Instant::now() + SAMPLE_INTERVAL);
        assert!(host.queues.lock().is_empty(), "a late run cannot queue events for a closed window");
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
