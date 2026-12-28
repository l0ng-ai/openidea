//! rust-analyzer's `workspace/didChangeWatchedFiles` waits while a VCS command rewrites the working
//! tree: it reloads on a Cargo.lock the command put aside and checks the workspace, which writes the
//! lock again, and the command then fails on the file (#11730). It ignores the changes of documents
//! open in the editor, so what it is sent late is what it would have been sent at once.

use parking_lot::Mutex;
use std::collections::VecDeque;

type Deferred<T> = Box<dyn FnOnce(&T) + Send>;

pub(crate) struct Held<T> {
    state: Mutex<State<T>>,
}

struct State<T> {
    holds: usize,
    flushing: bool,
    queued: VecDeque<Deferred<T>>,
}

impl<T> Default for Held<T> {
    fn default() -> Self {
        Self { state: Mutex::new(State { holds: 0, flushing: false, queued: VecDeque::new() }) }
    }
}

impl<T> Held<T> {
    pub(crate) fn hold(&self) {
        self.state.lock().holds += 1;
    }

    /// Runs `f` now, or in order once the last hold ends.
    pub(crate) fn run(&self, target: &T, f: Deferred<T>) {
        {
            let mut state = self.state.lock();
            if state.holds > 0 || state.flushing {
                state.queued.push_back(f);
                return;
            }
        }
        f(target);
    }

    /// Ends a hold. The last one runs what was queued, and what arrives meanwhile, before
    /// anything runs directly again.
    pub(crate) fn release(&self, target: &T) {
        {
            let mut state = self.state.lock();
            state.holds -= 1;
            if state.holds > 0 || state.flushing {
                return;
            }
            state.flushing = true;
        }
        let _unwind = Unwind(self);
        loop {
            let next = {
                let mut state = self.state.lock();
                match state.queued.pop_front() {
                    Some(f) if state.holds == 0 => f,
                    f => {
                        // A new hold started: what is left waits for it, in order.
                        if let Some(f) = f {
                            state.queued.push_front(f);
                        }
                        state.flushing = false;
                        return;
                    }
                }
            };
            next(target);
        }
    }
}

/// A queued call that panics leaves later ones to run directly, not queued forever.
struct Unwind<'a, T>(&'a Held<T>);

impl<T> Drop for Unwind<'_, T> {
    fn drop(&mut self) {
        if std::thread::panicking() {
            self.0.state.lock().flushing = false;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    type Log = Mutex<Vec<u32>>;

    fn push(held: &Held<Log>, log: &Log, n: u32) {
        held.run(log, Box::new(move |log: &Log| log.lock().push(n)));
    }

    #[test]
    fn calls_wait_for_the_last_hold_and_keep_their_order() {
        let (held, log) = (Held::default(), Log::default());
        push(&held, &log, 1);
        held.hold();
        held.hold();
        push(&held, &log, 2);
        held.release(&log);
        push(&held, &log, 3);
        assert_eq!(*log.lock(), [1]);
        held.release(&log);
        push(&held, &log, 4);
        assert_eq!(*log.lock(), [1, 2, 3, 4]);
    }

    #[test]
    fn calls_queued_while_flushing_run_after_the_earlier_ones() {
        let held = Arc::new(Held::<Log>::default());
        let log = Log::default();
        held.hold();
        let inner = held.clone();
        held.run(
            &log,
            Box::new(move |log: &Log| {
                log.lock().push(1);
                // A watcher batch arriving while the queue drains.
                inner.run(log, Box::new(|log: &Log| log.lock().push(3)));
            }),
        );
        push(&held, &log, 2);
        held.release(&log);
        assert_eq!(*log.lock(), [1, 2, 3]);
    }

    #[test]
    fn a_hold_started_while_flushing_keeps_the_rest_waiting() {
        let held = Arc::new(Held::<Log>::default());
        let log = Log::default();
        held.hold();
        let inner = held.clone();
        held.run(
            &log,
            Box::new(move |log: &Log| {
                log.lock().push(1);
                inner.hold();
            }),
        );
        push(&held, &log, 2);
        held.release(&log);
        assert_eq!(*log.lock(), [1]);
        held.release(&log);
        assert_eq!(*log.lock(), [1, 2]);
    }

    #[test]
    fn a_panicking_call_does_not_keep_later_ones_queued() {
        let (held, log) = (Held::default(), Log::default());
        held.hold();
        held.run(&log, Box::new(|_: &Log| panic!("server gone")));
        let flushed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| held.release(&log)));
        assert!(flushed.is_err());
        push(&held, &log, 1);
        assert_eq!(*log.lock(), [1]);
    }
}
