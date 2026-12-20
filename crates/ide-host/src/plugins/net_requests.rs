//! Requests a plugin started with `net.start` (API 1.25): they run on the plugin
//! network runtime while the plugin's instance serves other calls, keep their
//! outcome until the plugin polls it, and are cancelled when their handle is
//! dropped or the plugin stops.
use super::api::net_runtime;
use super::event_wake::EventWake;
use ide_core::CancellationToken;
use ide_plugin::{HostError, HttpResponse};
use parking_lot::Mutex;
use std::collections::HashMap;
use std::future::Future;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};

/// Most requests one plugin has pending at once, finished ones not yet polled included.
const MAX_PENDING: usize = 8;

type Outcome = Result<HttpResponse, HostError>;

struct Entry {
    cancel: CancellationToken,
    outcome: Option<Outcome>,
}

#[derive(Default)]
pub(super) struct NetRequests {
    next: AtomicU64,
    entries: Arc<Mutex<HashMap<(String, u64), Entry>>>,
    /// The event pump, woken when a request with a completion timer finishes.
    wake: OnceLock<Arc<EventWake>>,
}

fn too_many() -> HostError {
    HostError::Invalid("at most eight started requests may be pending per plugin: poll or cancel one first".into())
}

impl NetRequests {
    pub fn set_wake(&self, wake: Arc<EventWake>) {
        let _ = self.wake.set(wake);
    }

    /// Fails when `plugin` already has the most requests pending.
    pub fn check(&self, plugin: &str) -> Result<(), HostError> {
        if self.entries.lock().keys().filter(|(p, _)| p == plugin).count() >= MAX_PENDING {
            Err(too_many())
        } else {
            Ok(())
        }
    }

    /// Runs `request` for `plugin` in the background and returns its id. `finished`
    /// runs once the outcome is stored (not when the request was cancelled first),
    /// and the event pump is woken when it returns true.
    pub fn start(
        &self,
        plugin: &str,
        request: impl Future<Output = Outcome> + Send + 'static,
        finished: impl FnOnce() -> bool + Send + 'static,
    ) -> Result<u64, HostError> {
        let cancel = CancellationToken::new();
        let key = {
            let mut entries = self.entries.lock();
            if entries.keys().filter(|(p, _)| p == plugin).count() >= MAX_PENDING {
                return Err(too_many());
            }
            let key = (plugin.to_owned(), self.next.fetch_add(1, Ordering::Relaxed) + 1);
            entries.insert(key.clone(), Entry { cancel: cancel.clone(), outcome: None });
            key
        };
        let id = key.1;
        let entries = Arc::downgrade(&self.entries);
        let wake = self.wake.get().cloned();
        net_runtime().spawn(async move {
            let outcome = tokio::select! {
                biased;
                () = cancel.cancelled() => return,
                outcome = request => outcome,
            };
            {
                let Some(entries) = entries.upgrade() else { return };
                let mut entries = entries.lock();
                let Some(entry) = entries.get_mut(&key) else { return };
                entry.outcome = Some(outcome);
            }
            if finished()
                && let Some(wake) = wake
            {
                wake.notify();
            }
        });
        Ok(id)
    }

    /// `None` while the request is in flight; its outcome once, which frees it.
    pub fn poll(&self, plugin: &str, id: u64) -> Result<Option<Outcome>, HostError> {
        let key = (plugin.to_owned(), id);
        let mut entries = self.entries.lock();
        match entries.get(&key) {
            None => Err(HostError::Invalid("no such started request".into())),
            Some(entry) if entry.outcome.is_none() => Ok(None),
            Some(_) => Ok(entries.remove(&key).and_then(|entry| entry.outcome)),
        }
    }

    pub fn cancel(&self, plugin: &str, id: u64) {
        if let Some(entry) = self.entries.lock().remove(&(plugin.to_owned(), id)) {
            entry.cancel.cancel();
        }
    }

    pub fn clear(&self, plugin: &str) {
        self.entries.lock().retain(|(p, _), entry| {
            if p != plugin {
                return true;
            }
            entry.cancel.cancel();
            false
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn ok(body: &str) -> Outcome {
        Ok(HttpResponse { status: 200, headers: Vec::new(), body: body.as_bytes().to_vec() })
    }

    fn wait_for(requests: &NetRequests, plugin: &str, id: u64) -> Outcome {
        let until = std::time::Instant::now() + Duration::from_secs(10);
        loop {
            if let Some(outcome) = requests.poll(plugin, id).unwrap() {
                return outcome;
            }
            assert!(std::time::Instant::now() < until, "the request never finished");
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    #[test]
    fn the_outcome_is_polled_once_and_frees_its_slot() {
        let requests = NetRequests::default();
        let wake = Arc::new(EventWake::default());
        requests.set_wake(wake.clone());
        let id = requests.start("p", async { ok("body") }, || true).unwrap();
        assert_eq!(wait_for(&requests, "p", id).unwrap().body, b"body");
        assert!(wake.wait(Duration::from_secs(5)), "a finished request wakes the pump");
        assert!(requests.poll("p", id).is_err(), "taken");
        assert!(requests.poll("other", id).is_err(), "another plugin's id is unknown");
    }

    #[test]
    fn at_most_eight_pending_per_plugin_and_cancel_frees_one() {
        let requests = NetRequests::default();
        let ids: Vec<u64> =
            (0..MAX_PENDING).map(|_| requests.start("p", std::future::pending(), || false).unwrap()).collect();
        assert!(requests.check("p").is_err());
        assert!(requests.start("p", std::future::pending(), || false).is_err());
        requests.start("q", std::future::pending(), || false).unwrap();
        assert_eq!(requests.poll("p", ids[0]).unwrap().map(|_| ()), None, "in flight");
        requests.cancel("p", ids[0]);
        assert!(requests.poll("p", ids[0]).is_err());
        requests.start("p", std::future::pending(), || false).unwrap();
        requests.clear("p");
        requests.check("p").unwrap();
        assert!(requests.check("q").is_ok());
    }

    #[test]
    fn a_cancelled_request_does_not_report_finishing() {
        let requests = NetRequests::default();
        let (tx, rx) = std::sync::mpsc::channel::<()>();
        let finished = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let flag = finished.clone();
        let id = requests
            .start(
                "p",
                async move {
                    let _ = tokio::task::spawn_blocking(move || rx.recv()).await;
                    ok("late")
                },
                move || {
                    flag.store(true, Ordering::SeqCst);
                    true
                },
            )
            .unwrap();
        requests.cancel("p", id);
        let _ = tx.send(());
        std::thread::sleep(Duration::from_millis(100));
        assert!(!finished.load(Ordering::SeqCst));
    }
}
