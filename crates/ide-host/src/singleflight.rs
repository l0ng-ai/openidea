//! Per-project singleflight coalescing for expensive background scans (`run_configs`,
//! `vcs_status`, `sdk_project_libraries`).
//!
//! At most one scan per project runs at a time. Concurrent callers observing the same
//! state key share the active scan's result; if state is invalidated mid-flight, waiting
//! callers wait for the running scan to finish and coalesce into a single fresh rerun.

use crate::ops::Channel;
use ide_core::{CancellationToken, IdeError, IdeResult};
use parking_lot::{Condvar, Mutex};
use std::future::Future;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Notify;

const CANCEL_POLL: Duration = Duration::from_millis(50);

/// Blocking singleflight coalescer with epoch-based invalidation and panic safety.
pub(crate) struct Singleflight<K, V> {
    state: Mutex<State<K, V>>,
    done: Condvar,
}

struct State<K, V> {
    epoch: u64,
    running: Option<Arc<Flight<K, V>>>,
}

struct Flight<K, V> {
    key: K,
    result: Mutex<Option<V>>,
}

impl<K, V> Default for Singleflight<K, V> {
    fn default() -> Self {
        Self { state: Mutex::new(State { epoch: 0, running: None }), done: Condvar::new() }
    }
}

impl<K: Eq, V: Clone> Singleflight<K, V> {
    pub(crate) fn invalidate(&self) {
        let mut state = self.state.lock();
        state.epoch = state.epoch.wrapping_add(1);
    }

    pub(crate) fn epoch(&self) -> u64 {
        self.state.lock().epoch
    }

    /// Runs `f` or joins an active flight with the same key computed from `key_fn(epoch)`.
    ///
    /// `key_fn` runs outside the internal mutex so filesystem stamps never block invalidation.
    /// At most one `f` executes concurrently; if `invalidate()` fires mid-flight, subsequent
    /// callers wait for the active run to finish before coalescing into a single fresh rerun.
    pub(crate) fn run<F>(&self, key_fn: impl Fn(u64) -> K, f: F) -> V
    where
        F: FnOnce() -> V,
    {
        let mut f = Some(f);
        loop {
            let observed_epoch = self.epoch();
            let key = key_fn(observed_epoch);
            let mut state = self.state.lock();
            if state.epoch != observed_epoch {
                drop(state);
                continue;
            }
            if let Some(flight) = state.running.clone() {
                let matching = flight.key == key;
                while state.running.as_ref().is_some_and(|r| Arc::ptr_eq(r, &flight)) {
                    self.done.wait(&mut state);
                }
                drop(state);
                if matching && let Some(value) = flight.result.lock().clone() {
                    return value;
                }
                continue;
            }
            let flight = Arc::new(Flight { key, result: Mutex::new(None) });
            state.running = Some(flight.clone());
            drop(state);

            let guard = LeaderGuard { sf: self, flight: &flight };
            let value = f.take().expect("leader runs at most once")();
            *flight.result.lock() = Some(value.clone());
            drop(guard);
            return value;
        }
    }
}

struct LeaderGuard<'a, K, V> {
    sf: &'a Singleflight<K, V>,
    flight: &'a Arc<Flight<K, V>>,
}

impl<K, V> Drop for LeaderGuard<'_, K, V> {
    fn drop(&mut self) {
        let mut state = self.sf.state.lock();
        if state.running.as_ref().is_some_and(|r| Arc::ptr_eq(r, self.flight)) {
            state.running = None;
        }
        self.sf.done.notify_all();
    }
}

/// Async singleflight coalescer for cancellable streaming commands (`sdk_project_libraries`).
///
/// Shares one active runner per project across concurrent callers with the same key,
/// replays and forwards streamed batches in order to joined callers, allows each caller to
/// cancel independently, and cancels the underlying runner once all callers detach.
pub(crate) struct StreamSingleflight<K, B, V> {
    state: Mutex<StreamState<K, B, V>>,
}

struct StreamState<K, B, V> {
    epoch: u64,
    next_caller_id: u64,
    running: Option<Arc<StreamFlight<K, B, V>>>,
    active_callers: usize,
}

struct StreamFlight<K, B, V> {
    key: K,
    leader_cancel: CancellationToken,
    stream: Mutex<StreamFanout<B>>,
    result: Mutex<Option<IdeResult<V>>>,
    done: Notify,
}

struct StreamFanout<B> {
    sent: Vec<B>,
    channels: Vec<(u64, Channel<B>)>,
}

impl<K, B, V> Default for StreamSingleflight<K, B, V> {
    fn default() -> Self {
        Self { state: Mutex::new(StreamState { epoch: 0, next_caller_id: 1, running: None, active_callers: 0 }) }
    }
}

impl<K, B, V> StreamSingleflight<K, B, V>
where
    K: Eq + Send + Sync + 'static,
    B: Clone + Send + Sync + 'static,
    V: Clone + Send + Sync + 'static,
{
    pub(crate) fn invalidate(&self) {
        let mut state = self.state.lock();
        state.epoch = state.epoch.wrapping_add(1);
    }

    pub(crate) async fn run<F, Fut>(
        self: &Arc<Self>,
        key_fn: impl Fn(u64) -> K,
        caller_cancel: &CancellationToken,
        on_batch: Channel<B>,
        spawn_leader: F,
    ) -> IdeResult<V>
    where
        F: Fn(CancellationToken, Channel<B>) -> Fut,
        Fut: Future<Output = IdeResult<V>> + Send + 'static,
    {
        loop {
            if caller_cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            enum Action<K, B, V> {
                WaitOld(Arc<StreamFlight<K, B, V>>),
                Joined { flight: Arc<StreamFlight<K, B, V>>, caller_id: u64, replay: bool },
            }

            let action = {
                let mut state = self.state.lock();
                let key = key_fn(state.epoch);
                if let Some(existing) = state.running.clone() {
                    if existing.key == key && state.active_callers > 0 && !existing.leader_cancel.is_cancelled() {
                        let caller_id = state.next_caller_id;
                        state.next_caller_id = state.next_caller_id.wrapping_add(1);
                        state.active_callers += 1;
                        Action::Joined { flight: existing, caller_id, replay: true }
                    } else {
                        Action::WaitOld(existing)
                    }
                } else {
                    let caller_id = state.next_caller_id;
                    state.next_caller_id = state.next_caller_id.wrapping_add(1);
                    let flight = Arc::new(StreamFlight {
                        key,
                        leader_cancel: CancellationToken::new(),
                        stream: Mutex::new(StreamFanout {
                            sent: Vec::new(),
                            channels: vec![(caller_id, on_batch.clone())],
                        }),
                        result: Mutex::new(None),
                        done: Notify::new(),
                    });
                    state.running = Some(flight.clone());
                    state.active_callers = 1;
                    let runner_flight = flight.clone();
                    let sf = self.clone();
                    let fanout_flight = flight.clone();
                    let fanout = Channel::new(move |batch: B| {
                        let mut stream = fanout_flight.stream.lock();
                        stream.sent.push(batch.clone());
                        for (_, ch) in &stream.channels {
                            let _ = ch.send(batch.clone());
                        }
                    });
                    let fut = spawn_leader(flight.leader_cancel.clone(), fanout);
                    tokio::spawn(async move {
                        let _guard = StreamLeaderGuard { sf, flight: runner_flight.clone() };
                        let outcome = fut.await;
                        *runner_flight.result.lock() = Some(outcome);
                    });
                    Action::Joined { flight, caller_id, replay: false }
                }
            };

            let (flight, caller_id, replay) = match action {
                Action::WaitOld(flight) => {
                    loop {
                        if caller_cancel.is_cancelled() {
                            return Err(IdeError::cancelled());
                        }
                        let notified = flight.done.notified();
                        tokio::pin!(notified);
                        notified.as_mut().enable();
                        if self.state.lock().running.as_ref().is_none_or(|r| !Arc::ptr_eq(r, &flight)) {
                            break;
                        }
                        let _ = tokio::time::timeout(CANCEL_POLL, notified).await;
                    }
                    continue;
                }
                Action::Joined { flight, caller_id, replay } => (flight, caller_id, replay),
            };

            let _caller = StreamCallerGuard { sf: self.clone(), flight: flight.clone(), caller_id };
            if replay {
                // Replay prior batches and subscribe under `stream` lock (never nesting `state`)
                // so batches are delivered strictly in order with no gaps or duplicates.
                let mut stream = flight.stream.lock();
                for batch in &stream.sent {
                    let _ = on_batch.send(batch.clone());
                }
                stream.channels.push((caller_id, on_batch.clone()));
            }

            let outcome = loop {
                if caller_cancel.is_cancelled() {
                    return Err(IdeError::cancelled());
                }
                let notified = flight.done.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                if let Some(res) = flight.result.lock().clone() {
                    break Some(res);
                }
                if self.state.lock().running.as_ref().is_none_or(|r| !Arc::ptr_eq(r, &flight)) {
                    break flight.result.lock().clone();
                }
                let _ = tokio::time::timeout(CANCEL_POLL, notified).await;
            };
            drop(_caller);

            match outcome {
                Some(Err(e)) if e.kind == ide_core::error::ErrorKind::Cancelled => {
                    if caller_cancel.is_cancelled() {
                        return Err(IdeError::cancelled());
                    }
                    continue;
                }
                Some(res) => return res,
                None => continue, // Leader panicked; retry cleanly.
            }
        }
    }
}

struct StreamCallerGuard<K, B, V> {
    sf: Arc<StreamSingleflight<K, B, V>>,
    flight: Arc<StreamFlight<K, B, V>>,
    caller_id: u64,
}

impl<K, B, V> Drop for StreamCallerGuard<K, B, V> {
    fn drop(&mut self) {
        self.flight.stream.lock().channels.retain(|(id, _)| *id != self.caller_id);
        let mut state = self.sf.state.lock();
        if state.running.as_ref().is_some_and(|r| Arc::ptr_eq(r, &self.flight)) {
            state.active_callers = state.active_callers.saturating_sub(1);
            if state.active_callers == 0 {
                self.flight.leader_cancel.cancel();
            }
        }
    }
}

struct StreamLeaderGuard<K, B, V> {
    sf: Arc<StreamSingleflight<K, B, V>>,
    flight: Arc<StreamFlight<K, B, V>>,
}

impl<K, B, V> Drop for StreamLeaderGuard<K, B, V> {
    fn drop(&mut self) {
        let mut state = self.sf.state.lock();
        if state.running.as_ref().is_some_and(|r| Arc::ptr_eq(r, &self.flight)) {
            state.running = None;
            state.active_callers = 0;
        }
        drop(state);
        self.flight.done.notify_waiters();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Barrier;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn coalesces_concurrent_callers_with_same_key() {
        let sf: Singleflight<u64, usize> = Singleflight::default();
        let calls = AtomicUsize::new(0);
        let active = AtomicUsize::new(0);
        let max_active = AtomicUsize::new(0);
        let entered = Barrier::new(2);

        std::thread::scope(|s| {
            let leader = s.spawn(|| {
                sf.run(
                    |epoch| epoch,
                    || {
                        let now = active.fetch_add(1, Ordering::SeqCst) + 1;
                        max_active.fetch_max(now, Ordering::SeqCst);
                        entered.wait();
                        std::thread::sleep(Duration::from_millis(30));
                        active.fetch_sub(1, Ordering::SeqCst);
                        calls.fetch_add(1, Ordering::SeqCst) + 1
                    },
                )
            });
            entered.wait();
            let waiters: Vec<_> = (0..6).map(|_| s.spawn(|| sf.run(|epoch| epoch, || 999))).collect();
            assert_eq!(leader.join().unwrap(), 1);
            for w in waiters {
                assert_eq!(w.join().unwrap(), 1);
            }
        });
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(max_active.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn invalidation_serializes_into_one_trailing_rerun() {
        let sf: Singleflight<u64, usize> = Singleflight::default();
        let calls = AtomicUsize::new(0);
        let active = AtomicUsize::new(0);
        let max_active = AtomicUsize::new(0);
        let started = Barrier::new(2);
        let release = Barrier::new(2);

        std::thread::scope(|s| {
            let first = s.spawn(|| {
                sf.run(
                    |epoch| epoch,
                    || {
                        let now = active.fetch_add(1, Ordering::SeqCst) + 1;
                        max_active.fetch_max(now, Ordering::SeqCst);
                        started.wait();
                        release.wait();
                        let n = calls.fetch_add(1, Ordering::SeqCst) + 1;
                        active.fetch_sub(1, Ordering::SeqCst);
                        n
                    },
                )
            });
            started.wait();
            sf.invalidate();
            let trailing: Vec<_> = (0..4)
                .map(|_| {
                    s.spawn(|| {
                        sf.run(
                            |epoch| epoch,
                            || {
                                let now = active.fetch_add(1, Ordering::SeqCst) + 1;
                                max_active.fetch_max(now, Ordering::SeqCst);
                                std::thread::sleep(Duration::from_millis(20));
                                let n = calls.fetch_add(1, Ordering::SeqCst) + 1;
                                active.fetch_sub(1, Ordering::SeqCst);
                                n
                            },
                        )
                    })
                })
                .collect();
            std::thread::sleep(Duration::from_millis(15));
            release.wait();
            assert_eq!(first.join().unwrap(), 1);
            for w in trailing {
                assert_eq!(w.join().unwrap(), 2);
            }
        });
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        assert_eq!(max_active.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn leader_panic_wakes_waiters_and_recovers() {
        let sf: Singleflight<u64, usize> = Singleflight::default();
        let started = Barrier::new(2);
        let release = Barrier::new(2);

        std::thread::scope(|s| {
            let panicking = s.spawn(|| {
                std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    sf.run(
                        |epoch| epoch,
                        || {
                            started.wait();
                            release.wait();
                            panic!("boom");
                        },
                    )
                }))
            });
            started.wait();
            let waiter = s.spawn(|| sf.run(|epoch| epoch, || 42));
            std::thread::sleep(Duration::from_millis(10));
            release.wait();
            assert!(panicking.join().unwrap().is_err());
            assert_eq!(waiter.join().unwrap(), 42);
        });
    }

    #[tokio::test]
    async fn stream_singleflight_replays_batches_and_handles_independent_cancellation() {
        let sf: Arc<StreamSingleflight<u64, usize, Vec<usize>>> = Arc::new(StreamSingleflight::default());
        let calls = Arc::new(AtomicUsize::new(0));
        let gate = Arc::new(Notify::new());

        let (c1, c2) = (CancellationToken::new(), CancellationToken::new());
        let b1 = Arc::new(Mutex::new(Vec::new()));
        let b2 = Arc::new(Mutex::new(Vec::new()));
        let (b1_c, b2_c) = (b1.clone(), b2.clone());
        let ch1 = Channel::new(move |x: usize| b1_c.lock().push(x));
        let ch2 = Channel::new(move |x: usize| b2_c.lock().push(x));

        let (sf1, calls1, gate1) = (sf.clone(), calls.clone(), gate.clone());
        let h1 = tokio::spawn(async move {
            sf1.run(
                |epoch| epoch,
                &c1,
                ch1,
                move |_cancel, ch| {
                    let calls = calls1.clone();
                    let gate = gate1.clone();
                    async move {
                        calls.fetch_add(1, Ordering::SeqCst);
                        let _ = ch.send(1);
                        gate.notified().await;
                        let _ = ch.send(2);
                        Ok(vec![1, 2])
                    }
                },
            )
            .await
        });

        // Let leader emit batch 1, then join with follower 2.
        tokio::time::sleep(Duration::from_millis(20)).await;
        let (sf2, calls2) = (sf.clone(), calls.clone());
        let h2 = tokio::spawn(async move {
            sf2.run(
                |epoch| epoch,
                &c2,
                ch2,
                move |_cancel, _ch| {
                    let calls = calls2.clone();
                    async move {
                        calls.fetch_add(1, Ordering::SeqCst);
                        Ok(vec![99])
                    }
                },
            )
            .await
        });

        tokio::time::sleep(Duration::from_millis(20)).await;
        gate.notify_waiters();

        assert_eq!(h1.await.unwrap().unwrap(), vec![1, 2]);
        assert_eq!(h2.await.unwrap().unwrap(), vec![1, 2]);
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(*b1.lock(), vec![1, 2]);
        assert_eq!(*b2.lock(), vec![1, 2]);

        // Cancelling one of two callers keeps the leader running for the remaining caller.
        let gate_two = Arc::new(Notify::new());
        let c_drop = CancellationToken::new();
        let c_keep = CancellationToken::new();
        let (sf_a, gate_a, c_drop_w) = (sf.clone(), gate_two.clone(), c_drop.clone());
        let h_drop = tokio::spawn(async move {
            sf_a.run(
                |epoch| epoch,
                &c_drop_w,
                Channel::new(|_| {}),
                move |cancel, ch| {
                    let gate = gate_a.clone();
                    async move {
                        let _ = ch.send(10);
                        gate.notified().await;
                        if cancel.is_cancelled() {
                            return Err(IdeError::cancelled());
                        }
                        Ok(vec![10])
                    }
                },
            )
            .await
        });
        tokio::time::sleep(Duration::from_millis(20)).await;
        let (sf_b, c_keep_w) = (sf.clone(), c_keep.clone());
        let h_keep = tokio::spawn(async move {
            sf_b.run(|epoch| epoch, &c_keep_w, Channel::new(|_| {}), |_, _| async { Ok(vec![99]) }).await
        });
        tokio::time::sleep(Duration::from_millis(20)).await;
        c_drop.cancel();
        assert_eq!(h_drop.await.unwrap().unwrap_err().kind, ide_core::error::ErrorKind::Cancelled);
        gate_two.notify_waiters();
        assert_eq!(h_keep.await.unwrap().unwrap(), vec![10]);

        // Cancelling the sole caller cancels the underlying leader token.
        let leader_cancelled = Arc::new(tokio::sync::Notify::new());
        let lc = leader_cancelled.clone();
        let c3 = CancellationToken::new();
        let c3_wait = c3.clone();
        let sf3 = sf.clone();
        let h3 = tokio::spawn(async move {
            sf3.run(
                |epoch| epoch,
                &c3_wait,
                Channel::new(|_| {}),
                move |cancel, _ch| {
                    let lc = lc.clone();
                    async move {
                        while !cancel.is_cancelled() {
                            tokio::time::sleep(Duration::from_millis(10)).await;
                        }
                        lc.notify_one();
                        Err(IdeError::cancelled())
                    }
                },
            )
            .await
        });
        tokio::time::sleep(Duration::from_millis(20)).await;
        c3.cancel();
        assert_eq!(h3.await.unwrap().unwrap_err().kind, ide_core::error::ErrorKind::Cancelled);
        tokio::time::timeout(Duration::from_secs(2), leader_cancelled.notified())
            .await
            .expect("leader token should cancel when sole caller cancels");
    }
}
