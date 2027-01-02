//! The run-metrics thread reads every tracked run and debug session once per pass.
//! Only subscribed series share the snapshot and get samples. Each plugin gets its
//! own start and end.

use super::execution::{plugin_debug_id, plugin_run_id};
use super::{EventKind, EventWake, PluginHost, WorkbenchEvent};
use ide_core::process::{Ownership, OwnershipState};
use ide_core::{DebugSessionId, RunId};
use ide_plugin::{ProcessSample, RunMetricsEvent};
use ide_workspace::memory::{self, CpuSampler, ProcessCounters, ProcessTable};
use parking_lot::Mutex;
use std::cell::OnceCell;
use std::collections::{BTreeSet, HashMap};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

const MAX_SERIES: usize = 32;
const MAX_ROWS_PER_SAMPLE: usize = 64;
const SAMPLE_INTERVAL: Duration = Duration::from_secs(1);
const IDLE_WAIT: Duration = Duration::from_secs(60);

fn process_name(exe: Option<PathBuf>, listing: Option<&str>) -> Option<String> {
    let file = exe.as_ref().and_then(|path| path.file_name()).and_then(|name| name.to_str());
    file.map(|name| name.strip_suffix(" (deleted)").unwrap_or(name))
        .or(listing)
        .filter(|name| !name.is_empty())
        .map(str::to_owned)
}

trait ProcessProbe {
    fn snapshot(&self) -> ProcessTable;
    fn exe_path(&self, pid: u32) -> Option<PathBuf>;
    fn counters(&self, pid: u32, table: Option<&ProcessTable>) -> ProcessCounters;
    fn cpu_time(&self, pid: u32) -> Option<Duration>;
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

    fn cpu_time(&self, pid: u32) -> Option<Duration> {
        memory::cpu_time(pid)
    }
}

#[derive(Default)]
pub(super) struct RunMetricsHub {
    series: Mutex<HashMap<String, Series>>,
    last_tick: Mutex<Option<Instant>>,
    wake: Arc<EventWake>,
    stopped: AtomicBool,
    worker: Mutex<Option<JoinHandle<()>>>,
}

pub(super) fn spawn_run_metrics_worker(host: &Arc<PluginHost>) -> std::io::Result<()> {
    let wake = host.shared.run_metrics.wake.clone();
    let weak = Arc::downgrade(host);
    let worker = std::thread::Builder::new().name("run-metrics".into()).spawn(move || {
        loop {
            let Some(host) = weak.upgrade() else { return };
            let hub = &host.shared.run_metrics;
            if hub.stopped.load(Ordering::Acquire) {
                return;
            }
            let wait = if hub.series.lock().is_empty() {
                IDLE_WAIT
            } else {
                host.sample_run_metrics_at(Instant::now());
                hub.last_tick.lock().map_or(SAMPLE_INTERVAL, |last| SAMPLE_INTERVAL.saturating_sub(last.elapsed()))
            };
            drop(host);
            wake.wait(wait);
        }
    })?;
    *host.shared.run_metrics.worker.lock() = Some(worker);
    Ok(())
}

struct Series {
    client: String,
    kind: &'static str,
    read: Option<Arc<dyn Fn() -> OwnershipState + Send + Sync>>,
    started: BTreeSet<String>,
    cpu: CpuSampler,
}

fn sample_processes(
    owner: &Ownership,
    table: &ProcessTable,
    probe: &impl ProcessProbe,
    cpu: &mut CpuSampler,
    now: Instant,
) -> (Vec<ProcessSample>, bool) {
    let mut pids = table.owned_tree(owner);
    let truncated = pids.len() > MAX_ROWS_PER_SAMPLE
        || matches!(owner, Ownership::Job { partial: true, .. } | Ownership::JobSubtree { partial: true, .. });
    pids.truncate(MAX_ROWS_PER_SAMPLE);
    cpu.retain_pids(&pids);
    let rows = pids
        .into_iter()
        .filter_map(|pid| {
            let entry = table.get(pid)?;
            let counters = probe.counters(pid, Some(table));
            Some(ProcessSample {
                pid,
                parent_pid: (entry.ppid != 0).then_some(entry.ppid),
                name: process_name(probe.exe_path(pid), Some(&entry.name)),
                resident_bytes: counters.resident_bytes,
                cpu_percent: probe.cpu_time(pid).and_then(|time| cpu.record(pid, time, now)),
                threads: counters.threads,
            })
        })
        .collect();
    (rows, truncated)
}

impl RunMetricsHub {
    fn end_debug(&self, id: DebugSessionId) {
        if let Some(series) = self.series.lock().get_mut(&plugin_debug_id(id)) {
            series.read = None;
        }
    }

    fn track(
        &self,
        client: &str,
        id: String,
        kind: &'static str,
        read: impl Fn() -> OwnershipState + Send + Sync + 'static,
    ) {
        let mut series = self.series.lock();
        if series.values().filter(|s| s.client == client).count() >= MAX_SERIES {
            tracing::debug!(%id, %client, "run metrics series limit reached");
            return;
        }
        series.insert(
            id,
            Series {
                client: client.into(),
                kind,
                read: Some(Arc::new(read)),
                started: BTreeSet::new(),
                cpu: CpuSampler::default(),
            },
        );
        self.wake.notify();
    }

    pub(super) fn stop(&self) {
        self.stopped.store(true, Ordering::Release);
        self.wake.notify();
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
                (id.clone(), series.client.clone(), series.kind, series.read.clone(), std::mem::take(&mut series.cpu))
            })
            .collect();
        if work.is_empty() {
            return;
        }
        *last = Some(now);
        let at_ms = crate::now_ms();
        let mut audiences = HashMap::new();
        let table = OnceCell::new();
        for (id, client, kind, read, mut cpu) in work {
            let wanted = audiences.entry(client.clone()).or_insert_with(|| subscribers(&client));
            let sample = match read.map_or(OwnershipState::Ended, |read| read()) {
                OwnershipState::Ended => {
                    let mut series = self.series.lock();
                    if let Some(ended) = series.remove(&id) {
                        for plugin in ended.started.intersection(wanted) {
                            emit(plugin, &client, RunMetricsEvent::Ended { id: id.clone(), kind: kind.into(), at_ms });
                        }
                    }
                    continue;
                }
                OwnershipState::Live(owner) if !wanted.is_empty() => {
                    let table = table.get_or_init(|| probe.snapshot());
                    let (processes, truncated) = sample_processes(&owner, table, probe, &mut cpu, now);
                    Some(RunMetricsEvent::Sample { id: id.clone(), kind: kind.into(), at_ms, processes, truncated })
                }
                OwnershipState::Pending | OwnershipState::Live(_) => None,
            };
            let mut series = self.series.lock();
            let Some(current) = series.get_mut(&id) else { continue };
            current.started.retain(|plugin| wanted.contains(plugin));
            if current.read.is_some()
                && let Some(sample) = sample
            {
                for plugin in wanted.iter() {
                    if current.started.insert(plugin.clone()) {
                        emit(plugin, &client, RunMetricsEvent::Started { id: id.clone(), kind: kind.into(), at_ms });
                    }
                    emit(plugin, &client, sample.clone());
                }
                current.cpu = cpu;
            }
        }
    }
}

impl PluginHost {
    #[doc(hidden)]
    pub fn track_run_metrics(
        &self,
        client: &str,
        id: RunId,
        read: impl Fn() -> OwnershipState + Send + Sync + 'static,
    ) {
        self.shared.run_metrics.track(client, plugin_run_id(id), "run", read);
    }

    pub(crate) fn wrap_debug_metrics_sink(
        self: &Arc<Self>,
        client: &str,
        read: impl Fn(DebugSessionId) -> OwnershipState + Send + Sync + 'static,
        previous: ide_core::SharedSink,
    ) -> ide_core::SharedSink {
        use ide_core::event::DebugEvent;
        let weak = Arc::downgrade(self);
        let client = client.to_owned();
        let read = Arc::new(read);
        Arc::new(move |event: ide_core::IdeEvent| {
            if let ide_core::IdeEvent::Debug { session, event } = &event
                && let Some(host) = weak.upgrade()
            {
                let session = *session;
                let hub = &host.shared.run_metrics;
                match event {
                    DebugEvent::Started { .. } => {
                        let read = read.clone();
                        hub.track(&client, plugin_debug_id(session), "debug", move || read(session));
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
    use super::super::{Consent, PluginFailureKind};
    use super::*;
    use crate::ops::debug::weak_debug_source;
    use ide_core::process::OwnershipState::{Ended, Live, Pending};
    use ide_plugin::ProcessSample;
    use ide_workspace::memory::ProcEntry;
    use std::cell::{Cell, RefCell};
    use std::path::Path;
    use std::sync::atomic::{AtomicU32, AtomicUsize};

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

        fn cpu_time(&self, _: u32) -> Option<Duration> {
            Some(Duration::from_millis(self.snapshots.get() as u64 * 250))
        }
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

        fn track(&self, id: u32) -> Arc<AtomicU32> {
            let pid = Arc::new(AtomicU32::new(1));
            let current = pid.clone();
            self.hub.track("main", plugin_run_id(RunId(id)), "run", move || match current.load(Ordering::Relaxed) {
                0 => Ended,
                root => Live(Ownership::Tree { root }),
            });
            pid
        }

        fn sample(&mut self) -> (Vec<ProcessSample>, bool) {
            let (_, event) = self.tick(&["a"]).pop().unwrap();
            let RunMetricsEvent::Sample { processes, truncated, .. } = event else { panic!("{event:?}") };
            (processes, truncated)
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
    fn a_run_starts_on_its_first_wanted_tick() {
        let mut h = Harness::new();
        h.track(1);
        let events = h.tick(&["a"]);
        assert!(matches!(&events[0].1, RunMetricsEvent::Started { id, kind, .. } if id == "run-1" && kind == "run"));
        assert!(matches!(&events[1].1, RunMetricsEvent::Sample { .. }));
        assert_eq!(h.phases(&["a"]), [("a".into(), "sample")]);
    }

    #[test]
    fn a_live_series_is_read_once_per_tick() {
        let mut h = Harness::new();
        let reads = Arc::new(AtomicUsize::new(0));
        let count = reads.clone();
        h.hub.track("main", plugin_run_id(RunId(1)), "run", move || {
            count.fetch_add(1, Ordering::Relaxed);
            Live(Ownership::Tree { root: 1 })
        });
        h.tick(&["a"]);
        assert_eq!(reads.load(Ordering::Relaxed), 1);
    }

    #[test]
    fn a_pending_series_takes_no_snapshot() {
        let mut h = Harness::new();
        h.hub.track("main", plugin_run_id(RunId(1)), "run", || Pending);
        assert!(h.tick(&["a"]).is_empty());
        assert_eq!(h.probe.snapshots.get(), 0);
    }

    #[test]
    fn a_sample_lists_every_process_of_the_run() {
        let mut h = Harness::new();
        h.track(1);
        h.probe.rows.extend([(4, 2, "worker"), (3, 1, "b"), (2, 1, "a"), (5, 0, "other")]);
        let (rows, truncated) = h.sample();
        assert!(!truncated);
        assert_eq!(
            rows.iter().map(|r| (r.pid, r.parent_pid, r.name.as_deref())).collect::<Vec<_>>(),
            [(1, None, Some("app")), (2, Some(1), Some("a")), (3, Some(1), Some("b")), (4, Some(2), Some("worker"))]
        );
        assert_eq!(*h.probe.measured.borrow(), [1, 2, 3, 4]);
    }

    #[test]
    fn rows_past_the_cap_are_truncated() {
        let mut h = Harness::new();
        h.track(1);
        h.probe.rows.extend((2..=70).map(|pid| (pid, 1, "worker")));
        let (rows, truncated) = h.sample();
        assert!(truncated);
        assert_eq!(rows.iter().map(|r| r.pid).collect::<Vec<_>>(), (1..=64).collect::<Vec<_>>());
        assert_eq!(h.probe.measured.borrow().len(), 64);
        h.probe.rows.truncate(64);
        assert!(!h.sample().1);
    }

    #[test]
    fn a_partial_job_list_is_truncated() {
        let mut h = Harness::new();
        h.hub.track("main", plugin_run_id(RunId(1)), "run", || {
            Live(Ownership::Job { root: 1, members: vec![1], partial: true })
        });
        let (rows, truncated) = h.sample();
        assert_eq!(rows.len(), 1);
        assert!(truncated);
    }

    #[test]
    fn a_new_process_has_null_cpu_first() {
        let mut h = Harness::new();
        h.track(1);
        h.sample();
        h.probe.rows.push((2, 1, "child"));
        let (rows, _) = h.sample();
        assert_eq!(rows[0].cpu_percent, Some(25.0));
        assert_eq!(rows[1].cpu_percent, None);
        assert_eq!(h.sample().0[1].cpu_percent, Some(25.0));
    }

    #[test]
    fn cpu_of_a_gone_process_is_forgotten() {
        let mut h = Harness::new();
        h.track(1);
        h.probe.rows.push((2, 1, "child"));
        h.sample();
        h.probe.rows[1].1 = 99;
        assert_eq!(h.sample().0.len(), 1);
        h.probe.rows[1].1 = 1;
        assert_eq!(h.sample().0[1].cpu_percent, None);
    }

    #[test]
    fn a_row_falls_back_to_the_listing_name() {
        assert_eq!(process_name(None, Some("app.exe")).as_deref(), Some("app.exe"));
        assert_eq!(process_name(None, Some("/bin/app")).as_deref(), Some("/bin/app"));
    }

    #[test]
    fn a_replaced_binary_drops_the_deleted_suffix() {
        assert_eq!(process_name(Some("/bin/app (deleted)".into()), Some("other")).as_deref(), Some("app"));
    }

    #[test]
    fn a_row_with_no_name_is_null() {
        assert_eq!(process_name(None, None), None);
        assert_eq!(process_name(None, Some("")), None);
    }

    #[test]
    fn a_root_missing_from_the_snapshot_sends_no_rows() {
        let mut h = Harness::new();
        h.track(1);
        h.probe.rows = vec![(2, 1, "orphan")];
        assert_eq!(h.sample(), (vec![], false));
        h.probe.rows.push((1, 0, "app"));
        assert_eq!(h.phases(&["a"]), [("a".into(), "sample")]);
    }

    #[test]
    fn samples_carry_null_for_unavailable_metrics() {
        let mut h = Harness::new();
        h.track(1);
        let events = h.tick(&["a"]);
        let sample = serde_json::to_value(&events[1].1).unwrap();
        let sample = &sample["processes"][0];
        assert_eq!(sample["residentBytes"], 0);
        assert!(sample["cpuPercent"].is_null());
        assert!(sample["threads"].is_null());
    }

    #[test]
    fn runs_are_registered_without_subscribers() {
        let mut h = Harness::new();
        h.track(1);
        h.tick(&[]);
        assert_eq!(h.phases(&["a"]), [("a".into(), "started"), ("a".into(), "sample")]);
    }

    #[test]
    fn no_process_is_sampled_without_a_subscriber() {
        let mut h = Harness::new();
        h.track(1);
        assert!(h.tick(&[]).is_empty());
        assert_eq!(h.probe.snapshots.get(), 0);
        assert!(h.probe.measured.borrow().is_empty());
    }

    #[test]
    fn a_late_subscriber_gets_started_first() {
        let mut h = Harness::new();
        h.track(1);
        h.tick(&["a"]);
        assert_eq!(h.phases(&["a", "b"]), [("a".into(), "sample"), ("b".into(), "started"), ("b".into(), "sample")]);
    }

    #[test]
    fn a_second_plugin_does_not_get_a_second_started() {
        let mut h = Harness::new();
        h.track(1);
        h.tick(&["a", "b"]);
        assert_eq!(h.phases(&["a", "b"]), [("a".into(), "sample"), ("b".into(), "sample")]);
    }

    #[test]
    fn only_the_restarted_plugin_gets_started_again() {
        let mut h = Harness::new();
        h.track(1);
        assert_eq!(h.phases(&["a"]), [("a".into(), "started"), ("a".into(), "sample")]);
        h.tick(&["a", "b"]);
        h.hub.forget_plugin("a");
        assert_eq!(h.phases(&["a", "b"]), [("a".into(), "started"), ("a".into(), "sample"), ("b".into(), "sample")]);
    }

    #[test]
    fn a_restart_during_a_tick_is_not_undone_when_the_sample_arrives() {
        let mut h = Harness::new();
        h.track(1);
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
        let pid = h.track(1);
        h.tick(&["a", "b"]);
        assert_eq!(h.phases(&["b"]), [("b".into(), "sample")]);
        pid.store(0, Ordering::Relaxed);
        assert_eq!(h.phases(&["b"]), [("b".into(), "ended")]);
    }

    #[test]
    fn the_series_ends_when_the_run_exits() {
        let mut h = Harness::new();
        let pid = h.track(1);
        h.tick(&["a", "b"]);
        pid.store(0, Ordering::Relaxed);
        assert_eq!(h.phases(&["a", "b"]), [("a".into(), "ended"), ("b".into(), "ended")]);
        assert!(h.tick(&["a", "b"]).is_empty());
    }

    #[test]
    fn a_restart_is_a_new_series() {
        let mut h = Harness::new();
        let pid = h.track(1);
        h.tick(&["a"]);
        pid.store(0, Ordering::Relaxed);
        h.tick(&["a"]);
        h.track(2);
        assert!(matches!(&h.tick(&["a"])[0].1, RunMetricsEvent::Started { id, .. } if id == "run-2"));
    }

    #[test]
    fn concurrent_runs_have_their_own_ids() {
        let mut h = Harness::new();
        h.track(1);
        h.track(2);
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
        h.track(1);
        h.tick(&["a"]);
        h.now -= Duration::from_millis(1);
        assert!(h.tick(&["a"]).is_empty());
        assert_eq!(h.probe.measured.borrow().len(), 1);
    }

    #[test]
    fn series_past_the_limit_are_not_tracked() {
        let mut h = Harness::new();
        for id in 1..=33 {
            h.track(id);
        }
        let events = h.tick(&["a"]);
        assert_eq!(h.probe.measured.borrow().len(), 32);
        assert!(!events.iter().any(|(_, e)| matches!(e, RunMetricsEvent::Started { id, .. } if id == "run-33")));
    }

    #[test]
    fn a_full_window_does_not_block_another_window() {
        let h = Harness::new();
        for id in 1..=32 {
            h.track(id);
        }
        h.hub.track("other", plugin_debug_id(DebugSessionId(1)), "debug", || Live(Ownership::Root { root: 2 }));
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
            h.track(id as u32).store(0, Ordering::Relaxed);
        }
        h.tick(&[]);
        h.track(100);
        assert!(matches!(&h.tick(&["a"])[0].1, RunMetricsEvent::Started { id, .. } if id == "run-100"));
    }

    #[test]
    fn an_unwanted_run_is_reaped_without_a_snapshot() {
        let mut h = Harness::new();
        h.hub.track("main", plugin_run_id(RunId(1)), "run", || Ended);
        h.tick(&[]);
        assert_eq!(h.probe.snapshots.get(), 0);
        assert!(h.hub.series.lock().is_empty());
    }

    #[test]
    fn one_snapshot_per_tick_for_all_series() {
        let mut h = Harness::new();
        h.track(1);
        h.track(2);
        h.tick(&["a"]);
        h.tick(&["a"]);
        assert_eq!(h.probe.snapshots.get(), 2);
    }

    #[test]
    fn a_go_build_then_run_follows_the_new_root() {
        let mut h = Harness::new();
        let pid = h.track(1);
        h.tick(&["a"]);
        h.probe.rows.push((2, 0, "/bin/other"));
        pid.store(2, Ordering::Relaxed);
        assert_eq!(h.phases(&["a"]), [("a".into(), "sample")]);
        assert_eq!(*h.probe.measured.borrow(), [1, 2]);
    }

    #[test]
    fn cpu_after_a_pause_is_null() {
        let mut h = Harness::new();
        h.track(1);
        h.tick(&["a"]);
        assert_eq!(h.sample().0[0].cpu_percent, Some(25.0));
        h.tick(&[]);
        assert_eq!(h.sample().0[0].cpu_percent, None);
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
        h.hub.track("main", plugin_debug_id(DebugSessionId(5)), "debug", move || Live(Ownership::Tree { root: pid }));
        let events = h.tick(&["a"]);
        let adapter_pid = adapter.id();
        assert!(adapter.wait().unwrap().success());
        assert!(debuggee.wait().unwrap().success());
        assert_eq!(*h.probe.measured.borrow(), [pid]);
        assert_ne!(pid, adapter_pid);
        assert_eq!(h.probe.snapshots.get(), 1);
        assert!(
            matches!(&events[0].1, RunMetricsEvent::Started { id, kind, .. } if id == "debug-5" && kind == "debug")
        );
        let RunMetricsEvent::Sample { processes, .. } = &events[1].1 else { panic!("no sample") };
        let counters = h.probe.actual.get().unwrap();
        assert!(counters.threads.is_some_and(|n| n > 0));
        assert!(counters.resident_bytes.is_some_and(|n| n > 0));
        assert_eq!(processes[0].threads, counters.threads);
        assert_eq!(processes[0].resident_bytes, counters.resident_bytes);
    }

    #[test]
    fn a_debug_series_waits_for_the_process_event() {
        let mut h = Harness::new();
        h.probe.rows.push((12, 0, "debuggee"));
        let pid = Arc::new(AtomicU32::new(0));
        let current = pid.clone();
        h.hub.track("main", plugin_debug_id(DebugSessionId(2)), "debug", move || {
            match current.load(Ordering::Relaxed) {
                0 => Pending,
                root => Live(Ownership::Tree { root }),
            }
        });
        assert!(h.tick(&["a"]).is_empty());
        assert_eq!(h.probe.snapshots.get(), 0);
        pid.store(12, Ordering::Relaxed);
        assert_eq!(h.phases(&["a"]), [("a".into(), "started"), ("a".into(), "sample")]);
        pid.store(0, Ordering::Relaxed);
        assert!(h.tick(&["a"]).is_empty());
        assert_eq!(*h.probe.measured.borrow(), [12]);
    }

    #[test]
    fn a_remote_debuggee_is_never_sampled() {
        let mut h = Harness::new();
        h.hub.track("main", plugin_debug_id(DebugSessionId(1)), "debug", || Pending);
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
                    Live(Ownership::Tree { root: 42 })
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
            weak_debug_source(&manager, |_, _| Live(Ownership::Tree { root: 42 })),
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
        h.hub.track("main", plugin_debug_id(DebugSessionId(1)), "debug", move || {
            if calls.fetch_add(1, Ordering::Relaxed) == 0 { Live(Ownership::Tree { root: 12 }) } else { Ended }
        });
        assert_eq!(h.tick(&["a"]).len(), 2);
        assert_eq!(h.phases(&["a"]), [("a".into(), "ended")]);
        assert!(h.tick(&["a"]).is_empty());
    }

    #[test]
    fn a_blocked_metrics_read_does_not_hold_back_the_flush() {
        use std::sync::mpsc;

        let dir = tempfile::tempdir().unwrap();
        let host =
            PluginHost::new(dir.path().join("plugins"), Arc::new(|_: Option<&str>, _| {}), Default::default()).unwrap();
        let (entered, reading) = mpsc::channel();
        let (release, wait) = mpsc::channel::<()>();
        let wait = Mutex::new(wait);
        host.track_run_metrics("main", RunId(1), move || {
            entered.send(()).unwrap();
            let _ = wait.lock().recv();
            Pending
        });
        let (done, flushed) = mpsc::channel();
        std::thread::scope(|scope| {
            let _release_on_drop = release;
            scope.spawn(|| {
                host.flush_events_at(Instant::now());
                let _ = done.send(());
            });
            if flushed.recv_timeout(Duration::from_secs(2)).is_err() {
                reading.try_recv().expect("flush stalled before the metrics read");
                panic!("flush waited on a metrics read");
            }
        });
    }

    fn desktop_host(dir: &Path) -> Arc<PluginHost> {
        use super::super::{PluginHostConfig, PluginHostTiming, construct};

        let host = construct(PluginHostConfig {
            timing: PluginHostTiming {
                startup_delay: Duration::ZERO,
                event_flush: Duration::from_secs(60),
                ..Default::default()
            },
            ..PluginHostConfig::with_defaults(dir.join("plugins"), Arc::new(|_: Option<&str>, _| {}))
        })
        .unwrap();
        assert!(host.wait_initial_load(Duration::from_secs(5)));
        host
    }

    #[test]
    fn the_worker_samples_without_a_flush() {
        let dir = tempfile::tempdir().unwrap();
        let host = desktop_host(dir.path());
        let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/run-metrics");
        host.install_from_dir(&fixture, &Consent::all()).unwrap();
        host.run_command("test.run-metrics", "subscribe", None, Default::default()).unwrap();
        host.track_run_metrics("main", RunId(7), || Live(Ownership::Root { root: std::process::id() }));
        let key = ("test.run-metrics".into(), Some("main".into()));
        let deadline = Instant::now() + Duration::from_secs(5);
        while !host.queues.lock().get(&key).is_some_and(|queue| {
            queue
                .events
                .iter()
                .any(|e| matches!(e, WorkbenchEvent::RunMetrics(RunMetricsEvent::Sample { id, .. }) if id == "run-7"))
        }) {
            assert!(Instant::now() < deadline, "no sample queued without a flush");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn shutdown_ends_the_metrics_worker() {
        let dir = tempfile::tempdir().unwrap();
        let host = desktop_host(dir.path());
        host.track_run_metrics("main", RunId(7), || Live(Ownership::Root { root: std::process::id() }));
        host.shutdown();
        let worker = host.shared.run_metrics.worker.lock();
        let worker = worker.as_ref().unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        while !worker.is_finished() {
            assert!(Instant::now() < deadline, "metrics worker did not stop");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    fn host_with_run(dir: &Path) -> PluginHost {
        let host =
            PluginHost::new(dir.join("plugins"), Arc::new(|_: Option<&str>, _| {}), ide_plugin::Limits::default())
                .unwrap();
        host.track_run_metrics("main", RunId(7), || Live(Ownership::Root { root: std::process::id() }));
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
        h.track(run.0);
        h.hub.track("main", plugin_debug_id(session), "debug", || Live(Ownership::Root { root: 2 }));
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
            host.sample_run_metrics_at(now);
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
            host.sample_run_metrics_at(next);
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

        host.crashed_with_kind(&plugin, PluginFailureKind::Crash, "crash", None);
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
        host.track_run_metrics("main", RunId(8), || Live(Ownership::Root { root: std::process::id() }));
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
