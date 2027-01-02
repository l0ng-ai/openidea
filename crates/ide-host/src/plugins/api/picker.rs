//! A single pending lookup per dialog. The plugin actor sleeps between lookups;
//! IPC replies travel back over the requesting window's own one-shot channel.
use super::{PluginApi, PromptEntry, Shared, Waiter};
use crate::plugins::{PickerAction, PluginEvent, PluginHost};
use ide_core::{CancellationToken, IdeError, IdeResult};
use ide_plugin::{HostError, MAX_PICK_ITEMS, PickItem, PickerPage, PickerSession, PickerStep, Prompt};
use parking_lot::{Condvar, Mutex};
use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::oneshot;

type Reply = IdeResult<Option<PickerPage>>;

struct Lookup {
    text: String,
    cursor: Option<String>,
    reply: oneshot::Sender<Reply>,
}

#[derive(Default)]
struct State {
    keys: HashSet<String>,
    latest: u32,
    pending: Option<Lookup>,
    active: Option<CancellationToken>,
    finished: Option<Option<Vec<String>>>,
}

struct Inbox {
    multiple: bool,
    cancel: CancellationToken,
    state: Mutex<State>,
    wake: Condvar,
}

pub(in crate::plugins) struct Handle(Arc<Inbox>);

impl Drop for Handle {
    fn drop(&mut self) {
        // The window detached or the plugin was disabled.
        self.0.cancel.cancel();
        self.0.wake.notify_one();
    }
}

struct Session {
    id: u64,
    client: String,
    shared: Arc<Shared>,
    inbox: Arc<Inbox>,
    replying: Option<oneshot::Sender<Reply>>,
}

pub(super) fn open(
    api: &PluginApi,
    client: &str,
    title: String,
    items: Vec<PickItem>,
    multiple: bool,
    cancel: CancellationToken,
) -> Result<Box<dyn PickerSession>, HostError> {
    let state = State { keys: items.iter().map(|item| item.key.clone()).collect(), ..State::default() };
    let inbox =
        Arc::new(Inbox { multiple, cancel: cancel.child_token(), state: Mutex::new(state), wake: Condvar::new() });
    let prompt = Prompt::SearchPick { title, items, multiple };
    let id = api.register_prompt(client, prompt, Waiter::Picker(Handle(inbox.clone())))?;
    Ok(Box::new(Session { id, client: client.into(), shared: api.shared.clone(), inbox, replying: None }))
}

impl PluginHost {
    pub async fn picker_action(&self, window: &str, prompt_id: &str, action: PickerAction) -> Reply {
        let id = prompt_id.parse::<u64>().map_err(|_| IdeError::invalid("invalid picker id"))?;
        let response = {
            let prompts = self.shared.prompts.lock();
            let Some(PromptEntry { client, answer: Waiter::Picker(handle), .. }) = prompts.get(&id) else {
                return Err(IdeError::cancelled());
            };
            if client != window {
                return Err(IdeError::cancelled());
            }
            handle.send(action)?
        };
        match response {
            Some(rx) => rx.await.map_err(|_| IdeError::cancelled())?,
            None => Ok(None),
        }
    }
}

impl Handle {
    fn send(&self, action: PickerAction) -> IdeResult<Option<oneshot::Receiver<Reply>>> {
        let mut state = self.0.state.lock();
        if state.finished.is_some() || self.0.cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let mut response = None;
        match action {
            PickerAction::Search { request, text, cursor } => {
                if request <= state.latest {
                    return Err(IdeError::cancelled());
                }
                if text.len() > 4096 || cursor.as_ref().is_some_and(|c| c.len() > 4096) {
                    return Err(IdeError::invalid("picker query or cursor exceeds 4096 bytes"));
                }
                state.latest = request;
                let (reply, rx) = oneshot::channel();
                state.pending = Some(Lookup { text, cursor, reply });
                response = Some(rx);
            }
            PickerAction::Cancel { request } => {
                if request < state.latest {
                    return Ok(None);
                }
                state.latest = request;
                state.pending = None;
            }
            PickerAction::Finish { keys } => {
                if let Some(keys) = &keys {
                    let mut seen = HashSet::new();
                    if (!self.0.multiple && keys.len() != 1)
                        || keys.iter().any(|key| !state.keys.contains(key) || !seen.insert(key))
                    {
                        return Err(IdeError::invalid("invalid picker selection"));
                    }
                }
                state.finished = Some(keys);
                state.pending = None;
            }
        }
        if let Some(active) = state.active.take() {
            active.cancel();
        }
        self.0.wake.notify_one();
        Ok(response)
    }
}

impl PickerSession for Session {
    fn next(&mut self, reply: Option<Result<PickerPage, String>>) -> Result<PickerStep, HostError> {
        let mut state = self.inbox.state.lock();
        if let (Some(tx), Some(page)) = (self.replying.take(), reply)
            && state.active.take().is_some_and(|t| !t.is_cancelled())
        {
            let result = page.map_err(IdeError::invalid).and_then(|page| {
                let added: HashSet<_> =
                    page.items.iter().map(|i| &i.key).filter(|k| !state.keys.contains(*k)).collect();
                if state.keys.len() + added.len() > MAX_PICK_ITEMS {
                    return Err(IdeError::invalid(format!("more than {MAX_PICK_ITEMS} picker items")));
                }
                state.keys.extend(added.into_iter().cloned());
                Ok(Some(page))
            });
            let _ = tx.send(result);
        }
        loop {
            if self.inbox.cancel.is_cancelled() {
                return Err(HostError::Cancelled);
            }
            if let Some(keys) = state.finished.as_ref() {
                return Ok(PickerStep::Finished(keys.clone()));
            }
            if let Some(lookup) = state.pending.take() {
                let cancel = self.inbox.cancel.child_token();
                state.active = Some(cancel.clone());
                self.replying = Some(lookup.reply);
                return Ok(PickerStep::Search { text: lookup.text, cursor: lookup.cursor, cancel });
            }
            self.inbox.wake.wait_for(&mut state, Duration::from_millis(100));
        }
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        let removed = self.shared.prompts.lock().remove(&self.id);
        if removed.is_some() && self.inbox.state.lock().finished.is_none() {
            self.shared.sink.emit(Some(&self.client), PluginEvent::PromptClosed { prompt_id: self.id.to_string() });
        }
    }
}
