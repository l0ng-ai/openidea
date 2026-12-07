//! Host-owned background clone / checkout tasks.
//!
//! `svn_checkout` and `vcs_clone` run here rather than inside a single window's
//! invoke future so closing the dialog or its parent window lets the operation
//! keep running and stream `IdeEvent::Task` progress to every open window.

use crate::requests::Requests;
use ide_core::error::ErrorKind;
use ide_core::{CancellationToken, IdeError, IdeEvent, IdeResult, RequestId, SharedSink, TaskId};
use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

const PROGRESS_THROTTLE: Duration = Duration::from_millis(80);

/// Snapshot of a running host-level background task for newly opened windows.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ActiveTask {
    pub id: TaskId,
    pub title: String,
    pub message: Option<String>,
    pub fraction: Option<f32>,
    pub cancellable: bool,
}

pub(crate) struct CloneTasks {
    sink: RwLock<SharedSink>,
    active: Mutex<HashMap<TaskId, ActiveTask>>,
    foreground: Mutex<HashMap<RequestId, tokio::sync::oneshot::Sender<()>>>,
}

impl CloneTasks {
    pub(crate) fn new(sink: SharedSink) -> Self {
        Self { sink: RwLock::new(sink), active: Mutex::default(), foreground: Mutex::default() }
    }

    pub(crate) fn set_sink(&self, sink: SharedSink) {
        *self.sink.write() = sink;
    }

    pub(crate) fn emit(&self, event: IdeEvent) {
        self.sink.read().emit(event);
    }

    pub(crate) fn emit_task(
        &self,
        id: TaskId,
        title: &str,
        message: Option<String>,
        fraction: Option<f32>,
        done: bool,
        cancellable: bool,
    ) {
        {
            let mut active = self.active.lock();
            if done {
                active.remove(&id);
            } else {
                active.insert(
                    id,
                    ActiveTask { id, title: title.to_owned(), message: message.clone(), fraction, cancellable },
                );
            }
        }
        self.emit(IdeEvent::Task { id, title: title.to_owned(), message, fraction, done, cancellable });
    }

    pub(crate) fn active_tasks(&self) -> Vec<ActiveTask> {
        let mut tasks: Vec<ActiveTask> = self.active.lock().values().cloned().collect();
        tasks.sort_by_key(|t| t.id.0);
        tasks
    }

    pub(crate) fn background(&self, request: RequestId) {
        if let Some(tx) = self.foreground.lock().remove(&request) {
            let _ = tx.send(());
        }
    }

    fn take_foreground(&self, request: RequestId) -> bool {
        self.foreground.lock().remove(&request).is_some()
    }
}

/// Parses a `N%` progress token from git/tool output into `0.0..=1.0`.
fn parse_progress_fraction(line: &str) -> Option<f32> {
    let pct = line.find('%')?;
    let digits = line[..pct].trim_end().rsplit(|c: char| !c.is_ascii_digit()).next()?;
    let n: u32 = digits.parse().ok()?;
    (n <= 100).then_some(n as f32 / 100.0)
}

fn dest_label(dest: &std::path::Path) -> String {
    dest.file_name()
        .and_then(|n| n.to_str())
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| dest.display().to_string())
}

/// Runs a clone or checkout detached on `runtime`, reporting progress to `clone_tasks`
/// and returning either when the work completes or when moved to background.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn run_clone_task(
    tasks: Arc<CloneTasks>,
    requests: Arc<Requests>,
    runtime: tokio::runtime::Handle,
    request: RequestId,
    title: &str,
    vcs: &str,
    dest: PathBuf,
    on_output: crate::ops::Channel<String>,
    work: impl FnOnce(CancellationToken, &(dyn Fn(String) + Send + Sync)) -> IdeResult<()> + Send + 'static,
) -> IdeResult<()> {
    let task_id = TaskId::next();
    let cancel = requests.begin(request);
    let cancel_for_task = cancel.clone();
    let cancel_handle = ide_core::task::on_cancel(task_id, move || cancel_for_task.cancel());

    let (bg_tx, bg_rx) = tokio::sync::oneshot::channel::<()>();
    tasks.foreground.lock().insert(request, bg_tx);

    let name = dest_label(&dest);
    let title_owned = title.to_owned();
    let vcs_owned = vcs.to_owned();
    tasks.emit_task(task_id, &title_owned, Some(name.clone()), None, false, true);

    let (done_tx, done_rx) = tokio::sync::oneshot::channel::<IdeResult<()>>();
    let channel_closed = Arc::new(AtomicBool::new(false));
    let channel_closed_inner = channel_closed.clone();
    let tasks_inner = tasks.clone();
    let title_inner = title_owned.clone();
    let name_inner = name.clone();
    let dest_for_work = dest.clone();

    runtime.clone().spawn(async move {
        let last_emit = Mutex::new(None::<(Instant, Option<f32>)>);
        let blocking = runtime.spawn_blocking(move || {
            let report = |line: String| {
                if on_output.send(line.clone()).is_err() {
                    channel_closed_inner.store(true, Ordering::Relaxed);
                }
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    return;
                }
                let fraction = parse_progress_fraction(trimmed);
                let should_emit = {
                    let mut guard = last_emit.lock();
                    let now = Instant::now();
                    match *guard {
                        Some((at, prev)) if prev == fraction && now.duration_since(at) < PROGRESS_THROTTLE => false,
                        _ => {
                            *guard = Some((now, fraction));
                            true
                        }
                    }
                };
                if should_emit {
                    tasks_inner.emit_task(
                        task_id,
                        &title_inner,
                        Some(format!("{name_inner}: {trimmed}")),
                        fraction,
                        false,
                        true,
                    );
                }
            };
            work(cancel, &report)
        });

        let result = match blocking.await {
            Ok(res) => res,
            Err(e) => Err(IdeError::internal(e.to_string())),
        };
        drop(cancel_handle);
        requests.end(request);

        let foreground = tasks.take_foreground(request) && !channel_closed.load(Ordering::Relaxed);
        let done_fraction = if result.is_ok() { Some(1.0) } else { None };
        tasks.emit_task(task_id, &title_owned, None, done_fraction, true, false);

        if foreground {
            let _ = done_tx.send(result);
        } else {
            let _ = done_tx.send(Ok(()));
            let (error, cancelled) = match result {
                Ok(()) => (None, false),
                Err(e) if e.kind == ErrorKind::Cancelled => (None, true),
                Err(e) => (Some(e.message), false),
            };
            tasks.emit(IdeEvent::CloneFinished {
                request,
                dest: dest_for_work.into(),
                vcs: vcs_owned,
                error,
                cancelled,
            });
        }
    });

    let backgrounded =
        async move { if bg_rx.await.is_ok() { Ok(()) } else { std::future::pending::<IdeResult<()>>().await } };

    tokio::select! {
        res = done_rx => res.unwrap_or_else(|e| Err(IdeError::internal(e.to_string()))),
        res = backgrounded => res,
    }
}
