//! Background requests with `net.start` (API 1.25): `start` returns at once and the
//! instance keeps answering commands; the completion timer collects the outcome.
use openidea_plugin::host::{self, PendingResponse};
use openidea_plugin::{Error, Event, HttpRequest, HttpResponse, Invocation, Plugin, register_plugin};
use std::collections::BTreeMap;

const DONE: &str = "net-start-done";

#[derive(Default)]
struct NetStart {
    pending: BTreeMap<u64, PendingResponse>,
    finished: Vec<String>,
}

fn describe(outcome: Result<HttpResponse, Error>) -> String {
    match outcome {
        Ok(r) => format!("{}|{}", r.status, String::from_utf8_lossy(&r.body)),
        Err(e) => format!("error|{e:?}"),
    }
}

impl NetStart {
    fn request(&self, arg: Option<&str>) -> Result<&PendingResponse, Error> {
        let id: u64 = arg.and_then(|a| a.parse().ok()).ok_or(Error::Invalid("<id>".into()))?;
        self.pending.get(&id).ok_or(Error::NotFound(id.to_string()))
    }
}

impl Plugin for NetStart {
    fn run_command(&mut self, id: &str, _: &Invocation, arg: Option<&str>) -> Result<Option<String>, Error> {
        match id {
            "start" => {
                let arg = arg.unwrap_or_default();
                let request = match arg.strip_prefix("secret ") {
                    Some(url) => HttpRequest::get(url).header("Authorization", "Bearer {{secret:token}}"),
                    None => HttpRequest::get(arg),
                };
                let pending = host::start_fetch(&request, Some(DONE))?;
                let id = pending.id();
                self.pending.insert(id, pending);
                Ok(Some(id.to_string()))
            }
            "ping" => Ok(Some("pong".into())),
            "poll" => Ok(Some(self.request(arg)?.poll().map_or_else(|| "pending".into(), describe))),
            "cancel" => {
                self.request(arg)?.cancel();
                Ok(None)
            }
            "finished" => Ok(Some(self.finished.join("\n"))),
            _ => Err(Error::NotFound(id.into())),
        }
    }

    fn handle_events(&mut self, events: &[Event], _: &Invocation) {
        if !events.iter().any(|e| matches!(e, Event::Timer(id) if id == DONE)) {
            return;
        }
        let mut done = Vec::new();
        for (id, pending) in &self.pending {
            if let Some(outcome) = pending.poll() {
                self.finished.push(describe(outcome));
                done.push(*id);
            }
        }
        for id in done {
            self.pending.remove(&id);
        }
    }
}

register_plugin!(NetStart);
