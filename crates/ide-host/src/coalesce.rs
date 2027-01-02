//! Coalescing of diagnostics on their way to a window.
//!
//! `Diagnostics` replace all that a producer said of a file, so only the latest per
//! `(path, source)` matters and it can wait: for the frame to end, and for a server's client to
//! have room in its outbound queue, which disconnects a client it overflows. Every other event
//! is a step of a sequence and goes at once.

use ide_core::{IdeEvent, IpcPath, SharedSink};
use parking_lot::Mutex;
use std::collections::hash_map::Entry;
use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Weak};
use std::time::Duration;
use tokio::runtime::Handle;

const COALESCE_WINDOW: Duration = Duration::from_millis(16);
const MAX_PENDING_DIAGNOSTICS: usize = 4096;

/// Whether the receiver has room for diagnostics.
pub(crate) type Room = Box<dyn Fn() -> bool + Send + Sync>;

/// Makes the receiver of a window, by the window's name.
type Receiver = Box<dyn Fn(&str) -> (SharedSink, Room) + Send + Sync>;

#[derive(Clone, PartialEq, Eq, Hash)]
struct DiagnosticKey {
    path: IpcPath,
    source: String,
}

#[derive(Default)]
struct Pending {
    order: VecDeque<DiagnosticKey>,
    events: HashMap<DiagnosticKey, IdeEvent>,
    scheduled: bool,
}

fn diagnostic_key(event: &IdeEvent) -> Option<DiagnosticKey> {
    let IdeEvent::Diagnostics { path, source, .. } = event else {
        return None;
    };
    Some(DiagnosticKey { path: path.clone(), source: source.clone() })
}

struct Coalescer {
    inner: SharedSink,
    room: Room,
    runtime: Handle,
    max_pending: usize,
    pending: Mutex<Pending>,
    /// Held while events go to `inner`, which is what keeps them in order.
    dispatch: Mutex<()>,
}

impl Coalescer {
    fn new(inner: SharedSink, room: Room, runtime: Handle, max_pending: usize) -> Arc<Self> {
        let (pending, dispatch) = Default::default();
        Arc::new(Self { inner, room, runtime, max_pending, pending, dispatch })
    }

    fn emit(self: &Arc<Self>, event: IdeEvent) {
        let Some(key) = diagnostic_key(&event) else {
            let _dispatch = self.dispatch.lock();
            self.drain();
            self.inner.emit(event);
            return;
        };
        let mut state = loop {
            let state = self.pending.lock();
            if state.events.len() < self.max_pending || state.events.contains_key(&key) {
                break state;
            }
            drop(state);
            let _dispatch = self.dispatch.lock();
            self.drain();
        };
        let pending = &mut *state;
        match pending.events.entry(key) {
            Entry::Occupied(mut entry) => {
                entry.insert(event);
            }
            Entry::Vacant(entry) => {
                pending.order.push_back(entry.key().clone());
                entry.insert(event);
            }
        }
        if !std::mem::replace(&mut pending.scheduled, true) {
            let coalescer = self.clone();
            // The task owns the coalescer: what waits is delivered even after the sink is gone.
            self.runtime.spawn(async move {
                loop {
                    tokio::time::sleep(COALESCE_WINDOW).await;
                    if !coalescer.flush_window() {
                        return;
                    }
                }
            });
        }
    }

    /// Delivers what the room allows. Whether something still waits for another window.
    fn flush_window(&self) -> bool {
        let _dispatch = self.dispatch.lock();
        self.drain();
        // One lock for both: diagnostics arriving in between would be left without a task.
        let mut state = self.pending.lock();
        state.scheduled = !state.order.is_empty();
        state.scheduled
    }

    /// The caller holds `dispatch`.
    fn drain(&self) {
        // Only what waits now: a producer that keeps publishing must not hold up the other
        // events, which wait for `dispatch`.
        let waiting = self.pending.lock().order.len();
        for _ in 0..waiting {
            if !(self.room)() {
                break;
            }
            let event = {
                let mut state = self.pending.lock();
                let Some(key) = state.order.pop_front() else { break };
                state.events.remove(&key)
            };
            if let Some(event) = event {
                self.inner.emit(event);
            }
        }
    }
}

fn sink_of(coalescer: Arc<Coalescer>) -> SharedSink {
    Arc::new(move |event| coalescer.emit(event))
}

/// Collapses repeated full-replacement diagnostics for one `(path, source)` into the
/// latest event in a frame-sized window, for a window that reads in this process. Any other
/// event flushes the pending diagnostics first so lifecycle and ordered events cannot
/// overtake them.
pub fn coalescing_sink(inner: SharedSink, runtime: Handle) -> SharedSink {
    sink_of(Coalescer::new(inner, Box::new(|| true), runtime, MAX_PENDING_DIAGNOSTICS))
}

/// The window sinks of one server: diagnostics wait while the client has no room, and other
/// events do not.
///
/// One window name has one queue while something waits in it: a host asks for a window's sink
/// again (a project reopened, a one-off event), and a second queue could deliver older
/// diagnostics after newer ones.
pub struct WindowSinks {
    receiver: Receiver,
    runtime: Handle,
    live: Mutex<HashMap<String, Weak<Coalescer>>>,
}

impl WindowSinks {
    pub(crate) fn new(runtime: Handle, receiver: impl Fn(&str) -> (SharedSink, Room) + Send + Sync + 'static) -> Self {
        Self { receiver: Box::new(receiver), runtime, live: Mutex::default() }
    }

    pub fn sink(&self, window: &str) -> SharedSink {
        let mut live = self.live.lock();
        live.retain(|_, coalescer| coalescer.strong_count() > 0);
        let coalescer = live.get(window).and_then(Weak::upgrade).unwrap_or_else(|| {
            let (inner, room) = (self.receiver)(window);
            // No cap: a flush forced by one would not fit the client's queue.
            let coalescer = Coalescer::new(inner, room, self.runtime.clone(), usize::MAX);
            live.insert(window.to_owned(), Arc::downgrade(&coalescer));
            coalescer
        });
        sink_of(coalescer)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_core::{Diagnostic, Pos, Range, Severity, TaskId};
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::time::Instant;

    type Events = Arc<Mutex<Vec<IdeEvent>>>;

    fn diagnostics(path: &str, source: &str, message: &str) -> IdeEvent {
        IdeEvent::Diagnostics {
            path: IpcPath::from(path),
            source: source.into(),
            items: vec![Diagnostic {
                range: Range::point(Pos::new(0, 0)),
                severity: Severity::Error,
                message: message.into(),
                source: None,
                code: None,
                unnecessary: false,
                deprecated: false,
                server: None,
            }],
        }
    }

    fn task(message: &str, done: bool) -> IdeEvent {
        IdeEvent::Task {
            id: TaskId(1),
            title: "Indexing".into(),
            message: Some(message.into()),
            fraction: Some(if done { 1.0 } else { 0.5 }),
            done,
            cancellable: !done,
        }
    }

    fn window_sinks_of(inner: SharedSink, room: impl Fn() -> bool + Send + Sync + 'static) -> WindowSinks {
        let room = Arc::new(room);
        WindowSinks::new(Handle::current(), move |_| {
            let room = room.clone();
            (inner.clone(), Box::new(move || room()) as Room)
        })
    }

    fn recording() -> (SharedSink, Events) {
        let events = Events::default();
        let saved = events.clone();
        (Arc::new(move |event| saved.lock().push(event)), events)
    }

    /// A server window whose client has room while the flag is set.
    fn gated() -> (WindowSinks, Arc<AtomicBool>, Events) {
        let (inner, events) = recording();
        let room = Arc::new(AtomicBool::new(false));
        let has_room = room.clone();
        (window_sinks_of(inner, move || has_room.load(Ordering::Relaxed)), room, events)
    }

    async fn wait_until(done: impl Fn() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while !done() {
            assert!(Instant::now() < deadline, "diagnostics did not arrive");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }

    /// Several coalescing windows: time enough for what must not happen to happen.
    async fn settle() {
        tokio::time::sleep(COALESCE_WINDOW * 5).await;
    }

    fn messages(events: &Events) -> Vec<String> {
        events
            .lock()
            .iter()
            .map(|event| match event {
                IdeEvent::Diagnostics { items, .. } => items.first().map_or(String::new(), |d| d.message.clone()),
                _ => "other".into(),
            })
            .collect()
    }

    fn empty(path: &str) -> IdeEvent {
        IdeEvent::Diagnostics { path: IpcPath::from(path), source: "rust-analyzer".into(), items: Vec::new() }
    }

    #[tokio::test]
    async fn without_room_a_newer_diagnostic_replaces_the_waiting_one() {
        let (sinks, room, events) = gated();
        let sink = sinks.sink("main");
        sink.emit(diagnostics("/p/a.rs", "rust-analyzer", "old"));
        sink.emit(diagnostics("/p/a.rs", "rust-analyzer", "new"));
        settle().await;
        assert!(events.lock().is_empty());

        room.store(true, Ordering::Relaxed);
        wait_until(|| !events.lock().is_empty()).await;
        settle().await;
        assert_eq!(messages(&events), ["new"]);
    }

    #[tokio::test]
    async fn a_last_empty_diagnostic_arrives() {
        let (sinks, room, events) = gated();
        let sink = sinks.sink("main");
        for round in 0..9 {
            sink.emit(diagnostics("/p/a.rs", "rust-analyzer", &format!("round {round}")));
        }
        sink.emit(empty("/p/a.rs"));
        room.store(true, Ordering::Relaxed);
        wait_until(|| !events.lock().is_empty()).await;
        settle().await;
        assert!(matches!(&events.lock()[..], [IdeEvent::Diagnostics { items, .. }] if items.is_empty()));
    }

    #[tokio::test]
    async fn another_event_does_not_wait_for_room() {
        let (sinks, room, events) = gated();
        let sink = sinks.sink("main");
        sink.emit(diagnostics("/p/a.rs", "rust-analyzer", "waits"));
        sink.emit(task("done", true));
        assert_eq!(messages(&events), ["other"]);

        room.store(true, Ordering::Relaxed);
        wait_until(|| events.lock().len() == 2).await;
        assert_eq!(messages(&events), ["other", "waits"]);
    }

    #[tokio::test]
    async fn room_running_out_leaves_the_rest_for_later() {
        let (inner, events) = recording();
        let free = Arc::new(AtomicUsize::new(2));
        let budget = free.clone();
        let inner: SharedSink = Arc::new(move |event| {
            budget.fetch_sub(1, Ordering::Relaxed);
            inner.emit(event);
        });
        let left = free.clone();
        let sinks = window_sinks_of(inner, move || left.load(Ordering::Relaxed) > 0);
        let sink = sinks.sink("main");
        for index in 0..5 {
            sink.emit(diagnostics(&format!("/p/{index}.rs"), "rust-analyzer", &index.to_string()));
        }
        wait_until(|| events.lock().len() == 2).await;
        settle().await;
        assert_eq!(messages(&events), ["0", "1"]);

        free.store(10, Ordering::Relaxed);
        wait_until(|| events.lock().len() >= 5).await;
        settle().await;
        assert_eq!(messages(&events), ["0", "1", "2", "3", "4"]);
    }

    #[tokio::test]
    async fn two_sinks_of_a_window_never_deliver_older_diagnostics_last() {
        let (sinks, room, events) = gated();
        let first = sinks.sink("main");
        first.emit(diagnostics("/p/a.rs", "rust-analyzer", "old"));
        let second = sinks.sink("main");
        second.emit(diagnostics("/p/a.rs", "rust-analyzer", "new"));
        room.store(true, Ordering::Relaxed);
        first.emit(task("done", true));
        settle().await;
        assert_eq!(messages(&events), ["new", "other"]);
    }

    #[tokio::test]
    async fn waiting_diagnostics_outlive_their_sink() {
        let (sinks, room, events) = gated();
        sinks.sink("main").emit(diagnostics("/p/a.rs", "rust-analyzer", "kept"));
        settle().await;
        room.store(true, Ordering::Relaxed);
        drop(sinks);
        wait_until(|| !events.lock().is_empty()).await;
        assert_eq!(messages(&events), ["kept"]);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn concurrent_producers_end_with_the_latest_of_every_file() {
        const THREADS: usize = 4;
        const KEYS: usize = 50;
        const PUBLICATIONS: usize = 1_000;
        let (inner, events) = recording();
        let asked = AtomicUsize::new(0);
        let sinks = Arc::new(window_sinks_of(inner, move || asked.fetch_add(1, Ordering::Relaxed) % 7 != 6));
        std::thread::scope(|scope| {
            for thread in 0..THREADS {
                let sink = sinks.sink("main");
                scope.spawn(move || {
                    for number in 0..PUBLICATIONS {
                        let path = format!("/p/{thread}-{}.rs", number % KEYS);
                        sink.emit(diagnostics(&path, "rust-analyzer", &number.to_string()));
                        if number % 13 == 0 {
                            sink.emit(task("indexing", false));
                        }
                    }
                });
            }
        });

        let latest = || {
            let mut latest = HashMap::<IpcPath, usize>::new();
            for event in events.lock().iter() {
                if let IdeEvent::Diagnostics { path, items, .. } = event {
                    let number = items[0].message.parse().unwrap();
                    let previous = latest.insert(path.clone(), number);
                    assert!(previous.is_none_or(|p| p <= number), "{path:?} went back from {previous:?}");
                }
            }
            latest
        };
        wait_until(|| {
            let latest = latest();
            latest.len() == THREADS * KEYS && latest.values().all(|n| *n >= PUBLICATIONS - KEYS)
        })
        .await;
    }

    #[tokio::test]
    async fn coalesces_diagnostics_by_path_and_source() {
        let (inner, events) = recording();
        let sink = coalescing_sink(inner, Handle::current());
        for index in 0..100 {
            sink.emit(diagnostics("/p/a.rs", "rust-analyzer", &format!("old {index}")));
        }
        sink.emit(diagnostics("/p/a.rs", "eslint", "lint"));
        sink.emit(diagnostics("/p/b.rs", "rust-analyzer", "other"));

        assert!(events.lock().is_empty());
        wait_until(|| events.lock().len() >= 3).await;

        {
            let saved_events = events.lock();
            assert_eq!(saved_events.len(), 3);
            assert!(matches!(
                &saved_events[0],
                IdeEvent::Diagnostics { path, source, items }
                    if path == &IpcPath::from("/p/a.rs")
                        && source == "rust-analyzer"
                        && items[0].message == "old 99"
            ));
            assert!(matches!(
                &saved_events[1],
                IdeEvent::Diagnostics { path, source, .. }
                    if path == &IpcPath::from("/p/a.rs") && source == "eslint"
            ));
            assert!(matches!(
                &saved_events[2],
                IdeEvent::Diagnostics { path, source, .. }
                    if path == &IpcPath::from("/p/b.rs") && source == "rust-analyzer"
            ));
        }

        tokio::time::sleep(Duration::from_millis(30)).await;
        assert_eq!(events.lock().len(), 3);
    }

    #[tokio::test]
    async fn immediate_events_flush_pending_events_first() {
        let (inner, events) = recording();
        let sink = coalescing_sink(inner, Handle::current());
        sink.emit(diagnostics("/p/a.rs", "rust-analyzer", "before"));
        sink.emit(diagnostics("/p/b.rs", "rust-analyzer", "other"));
        sink.emit(IdeEvent::SettingsChanged { key: "editor.fontSize".into() });

        let events = events.lock();
        assert_eq!(events.len(), 3);
        assert!(matches!(&events[0], IdeEvent::Diagnostics { .. }));
        assert!(matches!(&events[1], IdeEvent::Diagnostics { .. }));
        assert!(matches!(&events[2], IdeEvent::SettingsChanged { .. }));
    }

    #[tokio::test]
    async fn lifecycle_events_remain_immediate() {
        let (inner, events) = recording();
        let sink = coalescing_sink(inner, Handle::current());
        sink.emit(task("complete", true));
        let events = events.lock();
        assert_eq!(events.len(), 1);
        assert!(matches!(
            &events[0],
            IdeEvent::Task { message, done, .. }
                if message.as_deref() == Some("complete") && *done
        ));
    }

    #[tokio::test]
    async fn diagnostic_buffer_cap_flushes_without_dropping() {
        let (inner, events) = recording();
        let sink = coalescing_sink(inner, Handle::current());
        for index in 0..=MAX_PENDING_DIAGNOSTICS {
            sink.emit(diagnostics(&format!("/p/{index}.rs"), "rust-analyzer", "diagnostic"));
        }
        assert_eq!(events.lock().len(), MAX_PENDING_DIAGNOSTICS);

        wait_until(|| events.lock().len() > MAX_PENDING_DIAGNOSTICS).await;
        assert_eq!(events.lock().len(), MAX_PENDING_DIAGNOSTICS + 1);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    #[ignore = "run for before/after diagnostics transport measurements"]
    async fn diagnostics_coalescing_benchmark() {
        const FILES: usize = 2_000;
        const ROUNDS: usize = 10;
        let burst: Vec<IdeEvent> = (0..ROUNDS)
            .flat_map(|round| {
                (0..FILES).map(move |file| {
                    diagnostics(&format!("/workspace/src/File{file}.rs"), "rust-analyzer", &format!("round-{round}"))
                })
            })
            .collect();

        let raw_events = Arc::new(AtomicUsize::new(0));
        let raw_count = raw_events.clone();
        let raw: SharedSink = Arc::new(move |event| {
            let encoded = serde_json::to_vec(&event).unwrap();
            raw_count.fetch_add(1, Ordering::Relaxed);
            std::hint::black_box(encoded.len());
        });
        let raw_started = Instant::now();
        for event in &burst {
            raw.emit(event.clone());
        }
        let raw_elapsed = raw_started.elapsed();
        assert_eq!(raw_events.load(Ordering::Relaxed), FILES * ROUNDS);

        let coalesced_events = Arc::new(AtomicUsize::new(0));
        let delivered_state = Arc::new(Mutex::new(HashMap::<IpcPath, String>::new()));
        let coalesced_count = coalesced_events.clone();
        let delivered = delivered_state.clone();
        let target: SharedSink = Arc::new(move |event| {
            let encoded = serde_json::to_vec(&event).unwrap();
            coalesced_count.fetch_add(1, Ordering::Relaxed);
            if let IdeEvent::Diagnostics { path, items, .. } = event {
                delivered.lock().insert(path, items[0].message.clone());
            }
            std::hint::black_box(encoded.len());
        });
        let coalesced = coalescing_sink(target, tokio::runtime::Handle::current());
        let coalesced_started = Instant::now();
        for event in &burst {
            coalesced.emit(event.clone());
        }

        let expected_last_round = format!("round-{}", ROUNDS - 1);
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            let complete = {
                let delivered_state = delivered_state.lock();
                delivered_state.len() == FILES
                    && delivered_state.values().all(|message| message == &expected_last_round)
            };
            if complete {
                break;
            }
            assert!(Instant::now() < deadline, "diagnostics did not settle before benchmark timeout");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let coalesced_elapsed = coalesced_started.elapsed();

        let coalesced_count = coalesced_events.load(Ordering::Relaxed);
        assert!(coalesced_count >= FILES);
        assert!(coalesced_count < FILES * ROUNDS);
        assert_eq!(delivered_state.lock().len(), FILES);
        assert!(delivered_state.lock().values().all(|message| message == &expected_last_round));
        println!(
            "diagnostics transport burst: raw_events={} raw_ms={:.2} coalesced_events={} \
             coalesced_total_ms={:.2} reduction_pct={:.1}",
            FILES * ROUNDS,
            raw_elapsed.as_secs_f64() * 1_000.0,
            coalesced_count,
            coalesced_elapsed.as_secs_f64() * 1_000.0,
            (1.0 - coalesced_count as f64 / (FILES * ROUNDS) as f64) * 100.0,
        );
    }
}
