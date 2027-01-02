//! The browser supplies only a URL. Each window holds its own handler references while
//! the desktop asks one window for a choice. Only the chosen offer can resolve to a URL.
use super::CONFIRM_TIMEOUT;
use crate::events::IDE_EVENT;
use crate::state::{AppState, Project};
use crate::windows;
use ide_core::{IdeEvent, IpcPath};
use ide_web::file_api::UrlOutcome;
use parking_lot::Mutex;
use std::collections::HashMap;
use std::sync::{Arc, Weak};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager, Url};
use tokio::sync::oneshot;
use tokio::time::{Instant, timeout, timeout_at};

const RESULT_TIMEOUT: Duration = Duration::from_secs(5);
type Dispatch = (u32, String, u64);
struct Offer {
    handlers: Vec<String>,
    dispatch: oneshot::Sender<Dispatch>,
}

// Each phase has a single-use reply slot bound to both the request and the receiving window.
type Replies<T> = Mutex<HashMap<(u64, String), oneshot::Sender<T>>>;

#[derive(Clone, Default)]
pub(crate) struct Requests {
    // Invalidate in-flight offers even if the user immediately turns links back on.
    generation: Arc<Mutex<u64>>,
    probes: Arc<Replies<Offer>>,
    confirmations: Arc<Replies<Option<u32>>>,
    results: Arc<Replies<bool>>,
}

impl Requests {
    pub(crate) fn disable(&self) {
        let mut generation = self.generation.lock();
        *generation += 1;
        self.probes.lock().clear();
        self.confirmations.lock().clear();
        self.results.lock().clear();
    }

    pub(crate) fn forget_window(&self, label: &str) {
        self.probes.lock().retain(|(_, window), _| window != label);
        self.confirmations.lock().retain(|(_, window), _| window != label);
        self.results.lock().retain(|(_, window), _| window != label);
    }

    pub(crate) async fn respond(&self, id: u64, label: &str, handlers: Vec<String>) -> Option<Dispatch> {
        let reply = self.probes.lock().remove(&(id, label.to_owned()))?;
        let (dispatch, rx) = oneshot::channel();
        reply.send(Offer { handlers, dispatch }).ok()?;
        rx.await.ok()
    }

    pub(crate) fn confirm(&self, id: u64, label: &str, choice: Option<u32>) {
        if let Some(reply) = self.confirmations.lock().remove(&(id, label.to_owned())) {
            let _ = reply.send(choice);
        }
    }

    pub(crate) fn finish(&self, id: u64, label: &str, handled: bool) {
        if let Some(reply) = self.results.lock().remove(&(id, label.to_owned())) {
            let _ = reply.send(handled);
        }
    }
}

struct Target {
    label: String,
    project: Weak<Project>,
}

impl Target {
    fn current(&self, state: &AppState) -> bool {
        state.remote_dev.get(&self.label).is_none()
            && state.project(&self.label).is_ok_and(|p| p.is_trusted() && self.project.ptr_eq(&Arc::downgrade(&p)))
    }
}

struct Candidate {
    range: std::ops::Range<usize>,
    target: Target,
    dispatch: oneshot::Sender<Dispatch>,
}

fn select(offers: Vec<Candidate>, index: usize) -> Option<(Candidate, u32)> {
    let selected = offers.into_iter().find(|offer| offer.range.contains(&index))?;
    let local = (index - selected.range.start) as u32;
    Some((selected, local))
}

pub(super) async fn offer(app: AppHandle, id: u64, url: Url) -> UrlOutcome {
    let state = app.state::<AppState>();
    let requests = &state.built_in_server.urls;
    let generation = *requests.generation.lock();
    let enabled = || state.host.global_settings.read_effective(|s| s.debugger.allow_external_links);
    if !enabled() {
        return UrlOutcome::Disabled;
    }
    let preferred = windows::target_window(&app).map(|w| w.label().to_owned());
    let mut labels = windows::project_window_labels(&app);
    labels.sort_by_key(|label| Some(label) != preferred.as_ref());
    let mut probe = url.clone();
    probe.set_query(None);
    probe.set_fragment(None);
    let mut probes = Vec::new();
    for label in labels {
        let Ok(project) = state.project(&label) else { continue };
        if project.light || !project.is_trusted() || state.remote_dev.get(&label).is_some() {
            continue;
        }
        let root = IpcPath::from(&project.root);
        let (tx, rx) = oneshot::channel();
        let key = (id, label.clone());
        requests.probes.lock().insert(key.clone(), tx);
        let event = IdeEvent::UrlApiProbe { id, root: root.clone(), url: probe.to_string() };
        if app.emit_to(&label, IDE_EVENT, event).is_err() {
            requests.probes.lock().remove(&key);
            continue;
        }
        probes.push((Target { label, project: Arc::downgrade(&project) }, root, rx));
    }

    let deadline = Instant::now() + Duration::from_secs(2);
    let mut choices = Vec::new();
    let mut offers = Vec::new();
    for (target, root, rx) in probes {
        let Ok(Ok(offer)) = timeout_at(deadline, rx).await else {
            requests.probes.lock().remove(&(id, target.label));
            continue;
        };
        if !offer.handlers.is_empty() && target.current(&state) {
            let start = choices.len();
            choices.extend(offer.handlers.into_iter().map(|handler| (root.clone(), handler)));
            offers.push(Candidate { range: start..choices.len(), target, dispatch: offer.dispatch });
        }
    }
    let Some(Candidate { target: owner, .. }) = offers.first() else { return UrlOutcome::Unhandled };
    let key = (id, owner.label.clone());
    let (tx, rx) = oneshot::channel();
    {
        let current = requests.generation.lock();
        if *current != generation || !enabled() {
            return UrlOutcome::Disabled;
        }
        requests.confirmations.lock().insert(key.clone(), tx);
    }
    let prompt = IdeEvent::UrlApiConfirm { id, url: url.to_string(), choices };
    if app.emit_to(&owner.label, IDE_EVENT, prompt).is_err() {
        requests.confirmations.lock().remove(&key);
        return UrlOutcome::Unhandled;
    }
    windows::focus_window(&app, &owner.label);
    let answer = timeout(CONFIRM_TIMEOUT, rx).await;
    requests.confirmations.lock().remove(&key);
    let _ = app.emit_to(&owner.label, IDE_EVENT, IdeEvent::UrlApiConfirmDone { id });
    let index = match answer {
        Ok(Ok(Some(index))) if owner.current(&state) => index as usize,
        Err(_) => return UrlOutcome::TimedOut,
        _ => return UrlOutcome::Cancelled,
    };
    let Some((Candidate { target, dispatch, .. }, local)) = select(offers, index) else {
        return UrlOutcome::Cancelled;
    };
    if !target.current(&state) {
        return UrlOutcome::Unhandled;
    }
    let (tx, rx) = oneshot::channel();
    let key = (id, target.label.clone());
    // A suspended renderer must not resume a previously approved command after the HTTP timeout.
    let expires =
        (SystemTime::now() + RESULT_TIMEOUT).duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64;
    let sent = {
        let current = requests.generation.lock();
        if *current != generation || !enabled() {
            return UrlOutcome::Disabled;
        }
        requests.results.lock().insert(key.clone(), tx);
        dispatch.send((local, url.into(), expires)).is_ok()
    };
    let outcome = if !sent {
        UrlOutcome::Unhandled
    } else {
        windows::focus_window(&app, &target.label);
        match timeout(RESULT_TIMEOUT, rx).await {
            Ok(Ok(true)) => UrlOutcome::Opened,
            Ok(_) => UrlOutcome::Unhandled,
            Err(_) => UrlOutcome::TimedOut,
        }
    };
    requests.results.lock().remove(&key);
    outcome
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn only_the_chosen_window_gets_the_url_and_its_own_handler_index() {
        let requests = Requests::default();
        let mut offers = vec![];
        let mut replies = vec![];
        for (label, range) in [("main", 0..2), ("project-1", 2..4)] {
            let (tx, rx) = oneshot::channel();
            requests.probes.lock().insert((9, label.into()), tx);
            let r = requests.clone();
            replies.push(tokio::spawn(async move { r.respond(9, label, vec!["one".into(), "two".into()]).await }));
            let offer = rx.await.unwrap();
            assert_eq!(requests.respond(9, label, vec![]).await, None);
            offers.push(Candidate {
                range,
                target: Target { label: label.into(), project: Weak::new() },
                dispatch: offer.dispatch,
            });
        }
        let (choice, local) = select(offers, 3).unwrap();
        assert_eq!(choice.target.label, "project-1");
        let link = "https://example.org/path?query#fragment";
        choice.dispatch.send((local, link.into(), 100)).unwrap();
        let mut replies = replies.into_iter();
        assert_eq!(replies.next().unwrap().await.unwrap(), None);
        assert_eq!(replies.next().unwrap().await.unwrap(), Some((1, link.into(), 100)));
    }

    #[tokio::test]
    async fn disabling_links_cancels_pending_requests_but_not_future_prompts() {
        let requests = Requests::default();
        let generation = *requests.generation.lock();
        let (tx, rx) = oneshot::channel();
        requests.confirmations.lock().insert((1, "main".into()), tx);
        requests.disable();
        assert_ne!(*requests.generation.lock(), generation);
        requests.confirm(1, "main", Some(0));
        assert!(rx.await.is_err());

        let (tx, rx) = oneshot::channel();
        requests.confirmations.lock().insert((2, "main".into()), tx);
        requests.confirm(2, "main", Some(0));
        assert_eq!(rx.await.unwrap(), Some(0));
    }

    #[tokio::test]
    async fn confirmation_is_single_use_bound_to_the_prompt_and_cancelled_on_close() {
        let requests = Requests::default();
        let (tx, rx) = oneshot::channel();
        requests.confirmations.lock().insert((1, "main".into()), tx);
        requests.confirm(1, "project-1", Some(0));
        requests.confirm(2, "main", Some(0));
        requests.confirm(1, "main", None);
        requests.confirm(1, "main", Some(0));
        assert_eq!(rx.await.unwrap(), None);

        let (tx, rx) = oneshot::channel();
        requests.confirmations.lock().insert((3, "main".into()), tx);
        requests.forget_window("main");
        requests.confirm(3, "main", Some(0));
        assert!(rx.await.is_err());
    }
}
