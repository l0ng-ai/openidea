//! Window-bound requests; missing windows, cancellation and timeout all fail closed. A
//! confirmation for a project served in the background shows in another project's window
//! and moves to the next one when that window stops answering.
use super::tool::Call;
use crate::Host;
use ide_core::{IdeError, IdeEvent, IdeResult, event::McpUiRequest};
use parking_lot::{Mutex, MutexGuard};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use tokio::sync::{Notify, oneshot};

#[derive(Default)]
pub struct Requests(Mutex<State>);
#[derive(Default)]
struct State {
    ready: HashSet<String>,
    pending: HashMap<u32, Pending>,
}
struct Pending {
    /// The window key of the call that asked.
    owner: String,
    /// The window that shows the request and may answer it.
    shown_in: String,
    /// Signalled when `shown_in` stops answering while `owner` still waits.
    moved: Arc<Notify>,
    answer: oneshot::Sender<Result<bool, String>>,
    value: oneshot::Sender<Option<String>>,
}
/// The user's decision on a [`McpUiRequest::ReviewEdit`] and the like.
pub(super) enum Answer {
    Allowed(Option<String>),
    Denied,
}
impl State {
    /// `window` answers no more requests: the ones it shows for another window move on.
    fn stop_showing(&mut self, window: &str) {
        self.ready.remove(window);
        for pending in self.pending.values().filter(|p| p.shown_in == window && p.owner != window) {
            pending.moved.notify_one();
        }
    }
}
impl Requests {
    pub fn set_ready(&self, window: &str, ready: bool) {
        if ready {
            self.0.lock().ready.insert(window.into());
        } else {
            self.forget_window(window);
        }
    }
    /// `window` closed: its own requests fail, and the ones it shows for a project served in
    /// the background move to another window.
    pub fn forget_window(&self, window: &str) {
        let mut state = self.0.lock();
        state.pending.retain(|_, p| p.owner != window);
        state.stop_showing(window);
    }
    /// `window` lost its project's trust: the requests it shows for a project served in the
    /// background move to another window; its own stay there and fail the trust check after
    /// the answer.
    pub(crate) fn withdraw(&self, window: &str) {
        self.0.lock().stop_showing(window);
    }
    pub fn answer(&self, window: &str, id: u32, allow: bool, error: Option<String>) -> IdeResult<()> {
        self.answer_with(window, id, allow, error, None)
    }
    /// A request can also answer with a value, e.g. the id of the debug session it started.
    pub fn answer_with(
        &self,
        window: &str,
        id: u32,
        allow: bool,
        error: Option<String>,
        value: Option<String>,
    ) -> IdeResult<()> {
        let mut state = self.0.lock();
        if !state.pending.get(&id).is_some_and(|p| p.shown_in == window) {
            return Err(IdeError::invalid("MCP request expired or belongs to another window"));
        }
        let pending = state.pending.remove(&id).expect("the request was just found");
        let _ = pending.value.send(value);
        let _ = pending.answer.send(error.map_or(Ok(allow), Err));
        Ok(())
    }
    /// Whether `window` answers requests (a project loaded for MCP alone has no window).
    pub(super) fn window_ready(&self, window: &str) -> bool {
        self.0.lock().ready.contains(window)
    }

    pub(super) async fn ask(&self, call: &Call, request: McpUiRequest) -> IdeResult<()> {
        self.ask_value(call, request).await.map(|_| ())
    }

    /// Asks for a decision the user may take any time over.
    pub(super) async fn review(&self, call: &Call, request: McpUiRequest) -> IdeResult<Answer> {
        self.ask_inner(call, request, None).await
    }

    pub(super) async fn ask_value(&self, call: &Call, request: McpUiRequest) -> IdeResult<Option<String>> {
        match self.ask_inner(call, request, Some(std::time::Duration::from_secs(180))).await? {
            Answer::Allowed(value) => Ok(value),
            Answer::Denied => Err(IdeError::invalid("MCP request denied by the user")),
        }
    }

    /// The window to show a background project's request in: the most recently focused ready
    /// window whose project is trusted. Returns it with the state locked while it is still
    /// ready, or `None` when there is none.
    fn pick(&self, host: &Host) -> Option<(MutexGuard<'_, State>, String)> {
        loop {
            // Projects and focus are read without the lock, which is never held with theirs.
            let mut windows: Vec<String> = self.0.lock().ready.iter().cloned().collect();
            windows.retain(|w| host.project(w).is_ok_and(|p| p.is_trusted()));
            host.mcp_reports.most_recently_focused_first(&mut windows);
            let target = windows.into_iter().next()?;
            let state = self.0.lock();
            if state.ready.contains(&target) {
                return Some((state, target));
            }
        }
    }

    async fn ask_inner(
        &self,
        call: &Call,
        request: McpUiRequest,
        timeout: Option<std::time::Duration>,
    ) -> IdeResult<Answer> {
        let id = super::tool::request_id().0;
        let (tx, mut rx) = oneshot::channel();
        let (value_tx, value_rx) = oneshot::channel();
        let moved = Arc::new(Notify::new());
        let background = matches!(request, McpUiRequest::Confirm { background: true, .. });
        let shown_in = {
            let own = self.0.lock();
            let (mut state, shown_in) = if own.ready.contains(call.window()) {
                (own, call.window.clone())
            } else {
                drop(own);
                background
                    .then(|| self.pick(&call.host))
                    .flatten()
                    .ok_or_else(|| IdeError::unavailable("MCP request denied: no project window is available"))?
            };
            let pending = Pending {
                owner: call.window.clone(),
                shown_in: shown_in.clone(),
                moved: moved.clone(),
                answer: tx,
                value: value_tx,
            };
            state.pending.insert(id, pending);
            shown_in
        };
        let is_confirm = matches!(request, McpUiRequest::Confirm { .. });
        struct Close<'a> {
            requests: &'a Requests,
            call: &'a Call,
            id: u32,
            shown_in: String,
            confirm_started: Option<std::time::Instant>,
        }
        impl Drop for Close<'_> {
            fn drop(&mut self) {
                if let Some(started) = self.confirm_started {
                    self.call.record_confirm_wait(started.elapsed());
                }
                self.requests.0.lock().pending.remove(&self.id);
                self.call.host.window_sink(&self.shown_in).emit(IdeEvent::McpRequestClosed { id: self.id });
            }
        }
        let mut close =
            Close { requests: self, call, id, shown_in, confirm_started: is_confirm.then(std::time::Instant::now) };
        call.host.window_sink(&close.shown_in).emit(IdeEvent::McpRequest { id, request: request.clone() });
        // One deadline however often the request moves.
        let deadline = timeout.map(|timeout| tokio::time::Instant::now() + timeout);
        let timed_out = async || match deadline {
            Some(deadline) => tokio::time::sleep_until(deadline).await,
            None => std::future::pending().await,
        };
        let result = loop {
            // An answer that arrives together with a move or a close still counts.
            tokio::select! {
                biased;
                result = &mut rx => break result.map_err(|_| IdeError::unavailable("MCP request denied: project window closed"))?,
                _ = call.cancel.cancelled() => return Err(IdeError::cancelled()),
                // A project unloading after its window was forgotten must not reach another window.
                _ = call.project.closed.cancelled() => return Err(IdeError::unavailable("MCP request denied: project closed")),
                _ = timed_out() => return Err(IdeError::unavailable("MCP request denied: confirmation timed out")),
                _ = moved.notified() => {
                    if self.window_ready(&close.shown_in) {
                        // The window answers again after a reload, whose new page has not seen the
                        // request: show it there again (the page drops a repeated id).
                        call.host.window_sink(&close.shown_in).emit(IdeEvent::McpRequest { id, request: request.clone() });
                        continue;
                    }
                    let target = {
                        let (mut state, target) = self
                            .pick(&call.host)
                            .ok_or_else(|| IdeError::unavailable("MCP request denied: project window closed"))?;
                        // Answered or dropped meanwhile: `rx` says which.
                        let Some(pending) = state.pending.get_mut(&id) else { continue };
                        pending.shown_in = target.clone();
                        target
                    };
                    let left = std::mem::replace(&mut close.shown_in, target);
                    call.host.window_sink(&left).emit(IdeEvent::McpRequestClosed { id });
                    call.host.window_sink(&close.shown_in).emit(IdeEvent::McpRequest { id, request: request.clone() });
                }
            }
        };
        match result {
            Ok(true) => Ok(Answer::Allowed(value_rx.await.unwrap_or(None))),
            Ok(false) => Ok(Answer::Denied),
            Err(message) => Err(IdeError::unavailable(message)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{HostConfig, mcp::BackgroundProjects};
    use futures::FutureExt;
    use ide_core::{CancellationToken, IdeEvent};
    use std::path::PathBuf;

    type Events = Arc<Mutex<Vec<(String, IdeEvent)>>>;

    /// A trusted project open in the ready window `main`, and the folder `inventory` loaded in the
    /// background next to it.
    struct Fixture {
        host: Arc<Host>,
        inventory: PathBuf,
        events: Events,
        _temp: tempfile::TempDir,
    }

    impl Fixture {
        async fn new() -> Self {
            let temp = tempfile::tempdir().unwrap();
            let base = ide_core::canonicalize(temp.path()).unwrap();
            let (root, inventory) = (base.join("project"), base.join("inventory"));
            for dir in [&root, &inventory] {
                std::fs::create_dir_all(dir).unwrap();
            }
            let events = Events::default();
            let sink = events.clone();
            let host = Arc::new(Host::new(HostConfig {
                local_data_dir: base.join("local"),
                sink_for: Box::new(move |window| {
                    let (window, events) = (window.to_owned(), sink.clone());
                    Arc::new(move |e| events.lock().push((window.clone(), e)))
                }),
                ..HostConfig::for_test(&base)
            }));
            host.open_project("main", &root).unwrap();
            host.set_project_trust(&root, true, false).await.unwrap();
            host.mcp_requests.set_ready("main", true);
            Self { host, inventory, events, _temp: temp }
        }

        /// A call from the background project at `inventory`.
        fn background_call(&self) -> Call {
            let window = BackgroundProjects::key(&self.inventory);
            let project = self.host.open_project(&window, &self.inventory).unwrap();
            Call {
                client: "test-client".into(),
                caller_session: None,
                tool: "build_project".into(),
                host: self.host.clone(),
                root: project.root.clone(),
                project,
                window,
                args: serde_json::Value::Null,
                cancel: CancellationToken::new(),
                confirm_wait_ms: Arc::new(std::sync::atomic::AtomicU64::new(0)),
            }
        }

        fn confirm(&self) -> McpUiRequest {
            McpUiRequest::Confirm {
                client: "test-client".into(),
                tool: "build_project".into(),
                subject: "build".into(),
                project: self.inventory.to_string_lossy().into_owned(),
                detail: None,
                background: true,
            }
        }

        /// The ids of the requests `main` was asked to show, in order.
        fn shown_in_main(&self) -> Vec<u32> {
            let events = self.events.lock();
            let asked = events.iter().filter(|(window, _)| window == "main");
            asked.filter_map(|(_, e)| if let IdeEvent::McpRequest { id, .. } = e { Some(*id) } else { None }).collect()
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn confirm_request_accumulates_wait_time_on_allow_and_deny() {
        let f = Fixture::new().await;
        for allow in [true, false] {
            f.events.lock().clear();
            let call = f.background_call();
            let wait = call.confirm_wait_ms.clone();
            let ask = f.host.mcp_requests.ask(&call, f.confirm());
            let answer = async {
                let id = loop {
                    if let Some(id) = f.events.lock().iter().find_map(|(_, e)| match e {
                        IdeEvent::McpRequest { id, .. } => Some(*id),
                        _ => None,
                    }) {
                        break id;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(5)).await;
                };
                tokio::time::sleep(std::time::Duration::from_millis(30)).await;
                f.host.mcp_requests.answer("main", id, allow, None).unwrap();
            };
            let (res, ()) = tokio::join!(ask, answer);
            assert_eq!(res.is_ok(), allow);
            let recorded = wait.load(std::sync::atomic::Ordering::Relaxed);
            assert!(recorded >= 20, "expected confirm_wait_ms >= 20ms (allow={allow}), got {recorded}");
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_request_of_a_project_that_closed_fails_instead_of_moving() {
        let f = Fixture::new().await;
        let call = f.background_call();
        // Unloading forgets the project's key before it cancels `closed`; a request registered in
        // between belongs to nobody that will answer it.
        call.project.closed.cancel();
        let error = f.host.mcp_requests.ask(&call, f.confirm()).now_or_never().expect("fails at once").unwrap_err();
        assert_eq!(error.message, "MCP request denied: project closed");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_reloaded_window_shows_the_request_again() {
        let f = Fixture::new().await;
        let call = f.background_call();
        let ask = f.host.mcp_requests.ask(&call, f.confirm());
        tokio::pin!(ask);
        assert!((&mut ask).now_or_never().is_none());
        let [id] = f.shown_in_main()[..] else { panic!("{:?}", f.shown_in_main()) };
        // A reload: the old page stops answering and drops the request, the new one is ready.
        f.host.mcp_requests.set_ready("main", false);
        f.host.mcp_requests.set_ready("main", true);
        assert!((&mut ask).now_or_never().is_none());
        assert_eq!(f.shown_in_main(), [id, id]);
        f.host.mcp_requests.answer("main", id, false, None).unwrap();
        let error = ask.await.unwrap_err();
        assert_eq!(error.message, "MCP request denied by the user");
    }
}
