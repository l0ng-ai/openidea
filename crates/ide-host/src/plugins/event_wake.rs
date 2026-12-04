//! Lets the event pump sleep until something needs it, instead of for a fixed period.
use parking_lot::{Condvar, Mutex};
use std::time::{Duration, Instant};

/// A flag the event pump waits on between [`flush_events`](super::PluginHost::flush_events)
/// calls: waking it early costs one notification, an idle pump still wakes only on its
/// timeout. A notification made while the pump is busy is kept for its next wait.
#[derive(Default)]
pub struct EventWake {
    signalled: Mutex<bool>,
    changed: Condvar,
}

impl EventWake {
    /// Makes the current or next [`wait`](Self::wait) return at once.
    pub fn notify(&self) {
        *self.signalled.lock() = true;
        self.changed.notify_one();
    }

    /// Blocks until [`notify`](Self::notify) or `timeout`; true when it was notified.
    pub fn wait(&self, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        let mut signalled = self.signalled.lock();
        while !*signalled {
            if self.changed.wait_until(&mut signalled, deadline).timed_out() {
                break;
            }
        }
        std::mem::take(&mut *signalled)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[test]
    fn a_notification_ends_the_wait_and_is_consumed() {
        let wake = EventWake::default();
        assert!(!wake.wait(Duration::from_millis(10)), "times out when idle");
        wake.notify();
        assert!(wake.wait(Duration::from_secs(5)), "kept for the next wait");
        assert!(!wake.wait(Duration::ZERO), "consumed");
    }

    #[test]
    fn a_waiting_pump_wakes_early() {
        let wake = Arc::new(EventWake::default());
        let start = Instant::now();
        let waiter = {
            let wake = wake.clone();
            std::thread::spawn(move || wake.wait(Duration::from_secs(30)))
        };
        std::thread::sleep(Duration::from_millis(20));
        wake.notify();
        assert!(waiter.join().unwrap());
        assert!(start.elapsed() < Duration::from_secs(10));
    }
}
