//! Batching of a build sync's progress on its way to the UI.
//!
//! Every message a window receives costs its renderer a script to compile, and a sync can print
//! tens of thousands of lines.

use crate::ops::Channel;
use ide_build::SyncProgress;
use parking_lot::Mutex;
use std::sync::Arc;
use std::time::Duration;
use tokio::runtime::Handle;

const WINDOW: Duration = Duration::from_millis(50);
const MAX_BYTES: usize = 32 * 1024;

#[derive(Default)]
struct Pending {
    /// Output lines, joined with `\n`: the sync log splits them again.
    lines: Option<SyncProgress>,
    /// The latest step. An earlier one it replaced would have been shown for less than a frame or two.
    step: Option<SyncProgress>,
    scheduled: bool,
}

struct Inner {
    channel: Channel<SyncProgress>,
    pending: Mutex<Pending>,
}

impl Inner {
    /// Sends what waits; the lock is held so that a later message cannot overtake it.
    fn flush(&self, pending: &mut Pending) {
        for progress in [pending.lines.take(), pending.step.take()].into_iter().flatten() {
            let _ = self.channel.send(progress);
        }
    }
}

/// Sends a sync's progress to `channel`, output lines and steps at most every 50 ms and a
/// build's events at once. Dropping it sends the rest.
pub(crate) struct SyncOutput {
    inner: Arc<Inner>,
    runtime: Handle,
}

impl SyncOutput {
    pub(crate) fn new(channel: Channel<SyncProgress>, runtime: Handle) -> Self {
        Self { inner: Arc::new(Inner { channel, pending: Mutex::default() }), runtime }
    }

    pub(crate) fn send(&self, progress: SyncProgress) {
        let mut pending = self.inner.pending.lock();
        if progress.event.is_some() {
            self.inner.flush(&mut pending);
            let _ = self.inner.channel.send(progress);
            return;
        }
        if [&pending.lines, &pending.step].into_iter().flatten().any(|waiting| waiting.build != progress.build) {
            self.inner.flush(&mut pending);
        }
        let Some(line) = &progress.line else {
            pending.step = Some(progress);
            return self.schedule(&mut pending);
        };
        match pending.lines.as_mut().and_then(|waiting| waiting.line.as_mut()) {
            Some(lines) => {
                lines.push('\n');
                lines.push_str(line);
            }
            None => pending.lines = Some(progress),
        }
        let waiting = pending.lines.as_ref().and_then(|p| p.line.as_ref()).map_or(0, String::len);
        if waiting >= MAX_BYTES {
            self.inner.flush(&mut pending);
        } else {
            self.schedule(&mut pending);
        }
    }

    fn schedule(&self, pending: &mut Pending) {
        if std::mem::replace(&mut pending.scheduled, true) {
            return;
        }
        let inner = self.inner.clone();
        self.runtime.spawn(async move {
            tokio::time::sleep(WINDOW).await;
            let mut pending = inner.pending.lock();
            pending.scheduled = false;
            inner.flush(&mut pending);
        });
    }
}

impl Drop for SyncOutput {
    fn drop(&mut self) {
        self.inner.flush(&mut self.inner.pending.lock());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_build::BuildSyncEvent;

    fn output() -> (SyncOutput, Arc<Mutex<Vec<SyncProgress>>>) {
        let sent: Arc<Mutex<Vec<SyncProgress>>> = Arc::default();
        let log = sent.clone();
        (SyncOutput::new(Channel::new(move |p| log.lock().push(p)), Handle::current()), sent)
    }

    fn lines(sent: &Mutex<Vec<SyncProgress>>) -> Vec<String> {
        sent.lock().iter().filter_map(|p| p.line.clone()).collect()
    }

    #[tokio::test(start_paused = true)]
    async fn a_burst_arrives_as_one_message_without_waiting_for_the_next_line() {
        let (output, sent) = output();
        for n in 0..1000 {
            output.send(SyncProgress::line(format!("line {n}")));
            output.send(SyncProgress::step(format!("Downloading {n}"), None));
        }
        assert!(sent.lock().is_empty());
        tokio::time::sleep(WINDOW * 2).await;
        let expected: Vec<String> = (0..1000).map(|n| format!("line {n}")).collect();
        assert_eq!(lines(&sent), [expected.join("\n")]);
        assert_eq!(sent.lock().len(), 2);
        assert_eq!(sent.lock()[1].message, "Downloading 999");
        output.send(SyncProgress::line("later"));
        tokio::time::sleep(WINDOW * 2).await;
        assert_eq!(lines(&sent).last().unwrap(), "later");
    }

    #[tokio::test(start_paused = true)]
    async fn an_event_follows_the_lines_before_it_at_once() {
        let (output, sent) = output();
        output.send(SyncProgress::line("before"));
        output.send(SyncProgress::event(BuildSyncEvent::Step { title: "Loading tasks".into() }));
        assert_eq!(lines(&sent), ["before"]);
        assert!(sent.lock()[1].event.is_some());
    }

    #[tokio::test(start_paused = true)]
    async fn builds_are_kept_apart() {
        let (output, sent) = output();
        for (build, line) in [("a", "1"), ("a", "2"), ("b", "3")] {
            output.send(SyncProgress { build: Some(build.into()), ..SyncProgress::line(line) });
        }
        drop(output);
        let sent: Vec<_> = sent.lock().iter().map(|p| (p.build.clone().unwrap(), p.line.clone().unwrap())).collect();
        assert_eq!(sent, [("a".to_owned(), "1\n2".to_owned()), ("b".to_owned(), "3".to_owned())]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_long_batch_is_sent_early_and_the_rest_when_the_sync_ends() {
        let (output, sent) = output();
        output.send(SyncProgress::line("x".repeat(MAX_BYTES)));
        assert_eq!(sent.lock().len(), 1);
        output.send(SyncProgress::line("tail"));
        drop(output);
        assert_eq!(lines(&sent).last().unwrap(), "tail");
    }
}
