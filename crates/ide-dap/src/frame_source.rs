//! Sources of stopped frames that the adapter didn't give a file path.

use crate::{StackFrame, adapter, session::Session};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::PathBuf;
use std::time::Duration;

#[derive(Default)]
pub(crate) struct Sources {
    hits: Mutex<HashMap<i64, Hit>>,
    references: Mutex<HashMap<i64, (PathBuf, Option<tempfile::TempDir>)>>,
}

struct Hit {
    stop: u64,
    path: PathBuf,
    declaring_type: Option<String>,
}

impl Sources {
    pub fn stopped(&self, session: &Session, body: &Value) {
        let Some(thread) = body["threadId"].as_i64() else { return };
        let stop = session.suspended.ticket();
        let mut hits = self.hits.lock();
        let previous = hits.remove(&thread);
        if body["allThreadsStopped"] == true {
            hits.clear();
        }
        // java-analyzer reports only Type.method for some library frames. A Step in
        // that type can still follow the source established by the preceding hit.
        if session.adapter == adapter::JAVA_ANALYZER && body["reason"] == "step" {
            if let Some(hit) = previous.filter(|h| h.declaring_type.is_some()) {
                hits.insert(thread, Hit { stop, ..hit });
            }
            return;
        }
        if body["reason"] != "breakpoint" {
            return;
        }
        let Some(ids) = body["hitBreakpointIds"].as_array() else { return };
        let lines = session.breakpoint_ids.lock();
        let mut paths = ids.iter().filter_map(|id| lines.get(&id.as_i64()?).map(|(path, _)| path));
        if let Some(path) = paths.next()
            && paths.all(|p| p == path)
        {
            hits.insert(thread, Hit { stop, path: path.clone(), declaring_type: None });
        }
    }

    fn hit(&self, thread: i64, stop: Option<u64>, frame: &StackFrame) -> Option<PathBuf> {
        let mut hits = self.hits.lock();
        let hit = hits.get_mut(&thread).filter(|h| Some(h.stop) == stop)?;
        let ty = frame.name.rsplit_once('.').map(|(ty, _)| ty);
        if frame.path.is_some() || (hit.declaring_type.is_some() && hit.declaring_type.as_deref() != ty) {
            hits.remove(&thread);
            return None;
        }
        hit.declaring_type = ty.map(str::to_owned);
        Some(hit.path.clone())
    }

    pub async fn resolve(
        &self,
        session: &Session,
        thread: i64,
        stop: Option<u64>,
        frame: &mut StackFrame,
        source: &Value,
    ) {
        let reference = source["sourceReference"].as_i64().filter(|id| *id > 0);
        if let Some(path) = self.hit(thread, stop, frame) {
            if let Some(id) = reference {
                self.references.lock().insert(id, (path.clone(), None));
            }
            frame.path = Some(path.into());
            return;
        }
        // An adapter's pseudo-path (e.g. LLDB disassembly) is intentionally skipped by frame_from.
        if frame.path.is_some() || source["path"].as_str().is_some() {
            return;
        }
        let Some(id) = reference else { return };
        if let Some((path, file)) = self.references.lock().get(&id) {
            frame.path = Some(path.clone().into());
            frame.adapter_source = file.is_some();
            return;
        }
        let args = json!({"source": source, "sourceReference": id});
        let Ok(mut body) = session.conn.request_timeout("source", args, Duration::from_secs(3)).await else { return };
        let Some(Value::String(content)) = body.get_mut("content").map(Value::take) else { return };
        let name = source["name"].as_str().unwrap_or_default().to_owned();
        let Ok(Ok((dir, file))) = tokio::task::spawn_blocking(move || materialize(&name, &content)).await else {
            return;
        };
        let mut sources = self.references.lock();
        let (path, file) = sources.entry(id).or_insert((file, Some(dir)));
        frame.path = Some(path.clone().into());
        frame.adapter_source = file.is_some();
    }
}

fn materialize(name: &str, content: &str) -> std::io::Result<(tempfile::TempDir, PathBuf)> {
    let dir = tempfile::tempdir()?;
    let name = name
        .rsplit(['/', '\\'])
        .next()
        .filter(|s| !matches!(*s, "" | "." | "..") && !s.contains([':', '\0']))
        .unwrap_or("source");
    let file = dir.path().join(name);
    std::fs::write(&file, content)?;
    Ok((dir, file))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn adapter_source_names_cannot_choose_the_destination_folder() {
        for name in ["../Test.java", r"C:\test\Test.java", "/abs/Test.java", "..", "a:b"] {
            let (dir, file) = materialize(name, "text").unwrap();
            assert_eq!(file.parent(), Some(dir.path()));
            assert_eq!(std::fs::read_to_string(file).unwrap(), "text");
        }
    }
}
