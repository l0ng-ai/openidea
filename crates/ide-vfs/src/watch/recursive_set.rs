//! External language server roots share one native watcher and debounce thread.

use super::{
    EventFilter, FsBatch, OnChange, POLL_INTERVAL, PendingEvents, QueuedChanges, is_change_event, is_dir_touch,
    queue_changes,
};
use notify::event::{ModifyKind, RenameMode};
use notify::{Config, Event, EventKind, PollWatcher, RecommendedWatcher, RecursiveMode, Watcher};
use parking_lot::{Condvar, Mutex};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Weak};
use std::thread::JoinHandle;
use std::time::Instant;

/// A project's recursive watches outside its own tree, reconciled as LSP registrations change.
/// An empty set has no worker and holds no watches.
#[derive(Default)]
pub struct RecursiveWatchSet(Option<Running>);

impl RecursiveWatchSet {
    pub fn replace(&mut self, roots: Vec<PathBuf>, on_change: impl Fn(&FsBatch) + Send + Sync + 'static) {
        let roots: BTreeSet<_> = roots
            .into_iter()
            .filter_map(|root| {
                if self.0.as_ref().is_some_and(|running| running.registrations.contains_key(&root)) {
                    return Some(root);
                }
                let root = ide_core::canonicalize(root).ok()?;
                root.is_dir().then_some(root)
            })
            .collect();
        if roots.is_empty() {
            self.0 = None;
            return;
        }
        if self.0.is_none() {
            match Running::start(Box::new(on_change)) {
                Ok(running) => self.0 = Some(running),
                Err(e) => {
                    tracing::warn!(%e, "cannot start external file watch worker");
                    return;
                }
            }
        }
        let Some(running) = self.0.as_mut() else { return };
        running.replace(&roots);
        if running.registrations.is_empty() {
            self.0 = None;
        }
    }

    #[cfg(test)]
    fn watch_count(&self) -> usize {
        self.0.as_ref().map_or(0, |running| running.registrations.len())
    }

    #[cfg(test)]
    fn worker_count(&self) -> usize {
        usize::from(
            self.0.as_ref().and_then(|running| running.worker.as_ref()).is_some_and(|worker| !worker.is_finished()),
        )
    }
}

#[derive(Clone, Copy)]
enum Backend {
    Native,
    Poll,
}

struct Running {
    native: Option<RecommendedWatcher>,
    poller: Option<PollWatcher>,
    registrations: BTreeMap<PathBuf, Backend>,
    queues: Arc<Queues>,
    worker: Option<JoinHandle<()>>,
}

impl Running {
    fn start(on_change: OnChange) -> std::io::Result<Self> {
        let queues = Arc::new(Queues::default());
        let worker = std::thread::Builder::new().name("openidea-fs-watch".into()).spawn({
            let queues = queues.clone();
            move || queues.run(on_change)
        })?;
        Ok(Self { native: None, poller: None, registrations: BTreeMap::new(), queues, worker: Some(worker) })
    }

    fn replace(&mut self, wanted: &BTreeSet<PathBuf>) {
        // A recursive parent covers its requested children too.
        let roots = wanted.iter().filter(|root| !root.ancestors().skip(1).any(|parent| wanted.contains(parent)));
        let roots: BTreeSet<_> = roots.collect();
        let removed: Vec<_> = self.registrations.keys().filter(|root| !roots.contains(root)).cloned().collect();
        for root in removed {
            self.queues.state.lock().roots.remove(&root);
            let Some(backend) = self.registrations.remove(&root) else { continue };
            match backend {
                Backend::Native => {
                    if let Some(watcher) = &mut self.native {
                        let _ = watcher.unwatch(&root);
                    }
                }
                Backend::Poll => {
                    if let Some(watcher) = &mut self.poller {
                        let _ = watcher.unwatch(&root);
                    }
                }
            }
        }
        for root in roots {
            if self.registrations.contains_key(root) {
                continue;
            }
            let pending =
                RootEvents { filter: Arc::new(EventFilter::new(root.clone(), &[])), events: PendingEvents::default() };
            // notify may start delivering as soon as watch succeeds. Register the queue first and
            // release its lock before waiting for the OS registration.
            self.queues.state.lock().roots.insert(root.clone(), pending);
            match self.watch(root) {
                Ok(backend) => {
                    self.registrations.insert(root.clone(), backend);
                }
                Err(e) => {
                    self.queues.state.lock().roots.remove(root);
                    tracing::warn!(root = %root.display(), %e, "cannot watch external files");
                }
            }
        }
        if !self.registrations.values().any(|b| matches!(b, Backend::Native)) {
            self.native = None;
        }
        if !self.registrations.values().any(|b| matches!(b, Backend::Poll)) {
            self.poller = None;
        }
        self.queues.wake.notify_one();
        tracing::debug!(roots = self.registrations.len(), "updated external language server file watches");
    }

    fn watch(&mut self, root: &Path) -> notify::Result<Backend> {
        let native = watch_root(&mut self.native, root, || {
            RecommendedWatcher::new(handler(Arc::downgrade(&self.queues), false), Config::default())
        });
        match native {
            Ok(()) => return Ok(Backend::Native),
            Err(e) => tracing::warn!(root = %root.display(), %e, "polling external files instead"),
        }
        watch_root(&mut self.poller, root, || {
            PollWatcher::new(
                handler(Arc::downgrade(&self.queues), true),
                Config::default().with_poll_interval(POLL_INTERVAL),
            )
        })?;
        Ok(Backend::Poll)
    }
}

fn watch_root<W: Watcher>(
    slot: &mut Option<W>,
    root: &Path,
    start: impl FnOnce() -> notify::Result<W>,
) -> notify::Result<()> {
    let watcher = match slot {
        Some(watcher) => watcher,
        None => slot.insert(start()?),
    };
    watcher.watch(root, RecursiveMode::Recursive)
}

impl Drop for Running {
    fn drop(&mut self) {
        self.queues.state.lock().stopped = true;
        self.queues.wake.notify_one();
        drop(self.native.take());
        drop(self.poller.take());
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

fn handler(queues: Weak<Queues>, polled: bool) -> impl FnMut(notify::Result<Event>) {
    move |result| match result {
        Ok(event) if is_change_event(&event) && !(polled && is_dir_touch(&event)) => {
            if let Some(queues) = queues.upgrade() {
                queues.enqueue(event);
            }
        }
        Ok(_) => {}
        Err(e) => tracing::warn!(%e, "external file watcher"),
    }
}

struct RootEvents {
    filter: Arc<EventFilter>,
    events: PendingEvents,
}

#[derive(Default)]
struct QueueState {
    roots: BTreeMap<PathBuf, RootEvents>,
    stopped: bool,
}

#[derive(Default)]
struct Queues {
    state: Mutex<QueueState>,
    wake: Condvar,
}

impl Queues {
    fn enqueue(&self, event: Event) {
        let mut state = self.state.lock();
        if state.stopped {
            return;
        }
        let rename = event.kind == EventKind::Modify(ModifyKind::Name(RenameMode::Both)) && event.paths.len() == 2;
        let now = Instant::now();
        for (index, path) in event.paths.into_iter().enumerate() {
            let Some(root) = path.ancestors().find(|dir| state.roots.contains_key(*dir)) else { continue };
            let Some(root) = state.roots.get_mut(root) else { continue };
            // A move can cross watched roots. Preserve each endpoint's original change kind.
            let kind = if rename {
                EventKind::Modify(ModifyKind::Name(if index == 0 { RenameMode::From } else { RenameMode::To }))
            } else {
                event.kind
            };
            let mut changes = QueuedChanges::default();
            queue_changes(&root.filter, &Event::new(kind).add_path(path), &mut changes);
            if !changes.paths.is_empty() {
                root.events.add(changes, now);
            }
        }
        self.wake.notify_one();
    }

    fn run(&self, on_change: OnChange) {
        while let Some((filter, events)) = self.next_batch() {
            let (batch, ..) = filter.batch_with_folders(&events.into_events());
            if batch.is_empty() {
                continue;
            }
            // Replacing the set discards pending events of removed roots, including a batch that
            // was being classified when its root was removed and subsequently added back.
            let current =
                self.state.lock().roots.get(&filter.root).is_some_and(|root| Arc::ptr_eq(&root.filter, &filter));
            if current {
                on_change(&batch);
            }
        }
    }

    fn next_batch(&self) -> Option<(Arc<EventFilter>, PendingEvents)> {
        let mut state = self.state.lock();
        while !state.stopped {
            let next = state
                .roots
                .values_mut()
                .filter_map(|root| Some((root.events.deadline()?, root)))
                .min_by_key(|(deadline, _)| *deadline);
            if let Some((deadline, root)) = next {
                let now = Instant::now();
                if now >= deadline {
                    return Some((root.filter.clone(), std::mem::take(&mut root.events)));
                }
                self.wake.wait_for(&mut state, deadline - now);
            } else {
                self.wake.wait(&mut state);
            }
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::Duration;

    #[test]
    fn a_projects_external_roots_share_a_worker_across_reload_and_close() {
        let tmp = tempfile::tempdir().unwrap();
        let roots: Vec<_> = (0..16)
            .map(|index| {
                let root = tmp.path().join(format!("external-{index}"));
                std::fs::create_dir(&root).unwrap();
                root
            })
            .collect();
        let nested = roots[0].join("nested");
        std::fs::create_dir(&nested).unwrap();
        let mut watches = RecursiveWatchSet::default();
        for _ in 0..2 {
            watches.replace(roots.clone(), |_| {});
            assert_eq!(watches.watch_count(), roots.len());
            assert_eq!(watches.worker_count(), 1);
            let running = watches.0.as_ref().unwrap();
            assert!(running.native.is_some() && running.poller.is_none());
            let queues = Arc::downgrade(&running.queues);

            watches.replace([roots[0].clone(), roots[0].clone(), nested.clone()].into(), |_| {});
            assert_eq!(watches.watch_count(), 1);
            assert_eq!(watches.worker_count(), 1);
            assert!(queues.ptr_eq(&Arc::downgrade(&watches.0.as_ref().unwrap().queues)));

            watches.replace(Vec::new(), |_| {});
            assert_eq!(watches.watch_count(), 0);
            assert_eq!(watches.worker_count(), 0);
            assert!(queues.upgrade().is_none());
        }
    }

    #[test]
    fn a_shared_watcher_delivers_from_each_root() {
        let tmp = tempfile::tempdir().unwrap();
        let parent = ide_core::canonicalize(tmp.path()).unwrap();
        let roots = [parent.join("left"), parent.join("right")];
        for root in &roots {
            std::fs::create_dir(root).unwrap();
        }
        let (tx, rx) = mpsc::channel();
        let mut watches = RecursiveWatchSet::default();
        watches.replace(roots.to_vec(), move |batch| {
            let changed = batch.created.iter().chain(&batch.modified).cloned().collect::<Vec<_>>();
            let _ = tx.send(changed);
        });
        let mut expected = BTreeSet::new();
        for root in roots {
            let path = root.join("new.cs");
            std::fs::write(&path, "class C {}").unwrap();
            expected.insert(path);
        }
        let deadline = Instant::now() + Duration::from_secs(5);
        while !expected.is_empty() {
            for path in rx.recv_timeout(deadline.saturating_duration_since(Instant::now())).unwrap() {
                expected.remove(&path);
            }
        }
    }

    #[test]
    fn a_move_between_registered_roots_keeps_the_direction_of_both_endpoints() {
        let tmp = tempfile::tempdir().unwrap();
        let left = tmp.path().join("left");
        let right = tmp.path().join("right");
        let from = left.join("old.cs");
        let to = right.join("new.cs");
        let queues = Queues::default();
        std::fs::create_dir(&left).unwrap();
        std::fs::create_dir(&right).unwrap();
        std::fs::write(&to, "class C {}").unwrap();
        for root in [left, right] {
            queues.state.lock().roots.insert(
                root.clone(),
                RootEvents { filter: Arc::new(EventFilter::new(root, &[])), events: PendingEvents::default() },
            );
        }
        queues.enqueue(
            Event::new(EventKind::Modify(ModifyKind::Name(RenameMode::Both)))
                .add_path(from.clone())
                .add_path(to.clone()),
        );
        let (left, removed) = queues.next_batch().unwrap();
        let (right, created) = queues.next_batch().unwrap();
        assert_eq!(left.batch(&removed.into_events()).removed, [from]);
        assert_eq!(right.batch(&created.into_events()).created, [to]);
    }
}
