//! Sources of stopped frames that the adapter didn't give a file path.

use crate::{DebugSessionId, StackFrame, adapter, session::Session};
use ide_core::{IdeError, IdeResult};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

/// Starts the `source_url` of a library caller, before its session and DAP `sourceReference`.
const URL: &str = "dap-source:";

#[derive(Default)]
pub(crate) struct Sources {
    hits: Mutex<HashMap<i64, Hit>>,
    references: Mutex<HashMap<i64, (PathBuf, Option<tempfile::TempDir>)>>,
    callers: Mutex<HashMap<i64, Arc<Caller>>>,
}

/// The adapter's `source` of library callers, read when the first of them is opened.
struct Caller {
    source: Value,
    read: tokio::sync::OnceCell<()>,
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
        if hit.declaring_type.is_some() && hit.declaring_type.as_deref() != ty {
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
            // The adapter can resolve a fully qualified name shared by several modules
            // to a different module's file (same FQCN declared in two Maven modules).
            // The file that owns the hit breakpoint is the one being debugged, so it
            // wins over the adapter's source, even when the adapter supplied a path.
            frame.path = Some(path.into());
            frame.adapter_source = false;
            return;
        }
        // An adapter's pseudo-path (e.g. LLDB disassembly) is intentionally skipped by frame_from.
        if frame.path.is_some() || source["path"].as_str().is_some() {
            return;
        }
        let Some(id) = reference else { return };
        let Ok((path, adapter_source)) = self.read(session, id, source, Duration::from_secs(3)).await else { return };
        frame.path = Some(path.into());
        frame.adapter_source = adapter_source;
    }

    /// The file of reference `id`, asked of the adapter the first time, and whether the adapter supplied it.
    async fn read(&self, session: &Session, id: i64, source: &Value, timeout: Duration) -> IdeResult<(PathBuf, bool)> {
        if let Some((path, file)) = self.references.lock().get(&id) {
            return Ok((path.clone(), file.is_some()));
        }
        let args = json!({"source": source, "sourceReference": id});
        let mut body = session.conn.request_timeout("source", args, timeout).await?;
        let Some(Value::String(content)) = body.get_mut("content").map(Value::take) else {
            return Err(IdeError::unavailable("the debug adapter returned no source"));
        };
        let name = source["name"].as_str().unwrap_or_default().to_owned();
        let (dir, file) = tokio::task::spawn_blocking(move || materialize(&name, &content))
            .await
            .map_err(|e| IdeError::internal(e.to_string()))??;
        let mut sources = self.references.lock();
        let (path, file) = sources.entry(id).or_insert((file, Some(dir)));
        Ok((path.clone(), file.is_some()))
    }

    /// java-analyzer gives library callers by reference too. They only get a `source_url` ([`Self::open`]):
    /// the stack doesn't wait for their sources, and has no path to a file that may not exist.
    pub fn callers(&self, session: &Session, frames: &mut [StackFrame], raw: &[Value]) {
        if session.adapter != adapter::JAVA_ANALYZER {
            return;
        }
        let mut callers = self.callers.lock();
        for (frame, source) in frames.iter_mut().zip(raw.iter().map(|f| &f["source"])).skip(1) {
            if let Some(id) = source["sourceReference"].as_i64().filter(|id| *id > 0)
                && source["path"].as_str().is_none()
            {
                callers
                    .entry(id)
                    .or_insert_with(|| Arc::new(Caller { source: source.clone(), read: Default::default() }));
                frame.source_url = Some(format!("{URL}{}/{id}", session.id.0));
            }
        }
    }

    /// The file of a library caller's reference. Callers opened at once share one read.
    pub async fn open(&self, session: &Session, id: i64) -> IdeResult<PathBuf> {
        let caller = self.callers.lock().get(&id).cloned();
        let Some(caller) = caller else {
            return Err(IdeError::not_found(format!("no source {id} in this debug session")));
        };
        let read = || self.read(session, id, &caller.source, crate::REQUEST_TIMEOUT);
        caller.read.get_or_try_init(|| async { read().await.map(drop) }).await?;
        read().await.map(|(path, _)| path)
    }
}

/// The session and reference of a library caller's `source_url`.
pub(crate) fn parse_url(url: &str) -> Option<(DebugSessionId, i64)> {
    let (session, id) = url.strip_prefix(URL)?.split_once('/')?;
    Some((DebugSessionId(session.parse().ok()?), id.parse().ok()?))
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

    #[test]
    fn breakpoint_hits_override_the_adapter_s_same_name_source() {
        let sources = Sources::default();
        let hit_path = PathBuf::from("/proj/app/src/main/java/com/example/DemoMain.java");
        sources.hits.lock().insert(1, Hit { stop: 7, path: hit_path.clone(), declaring_type: None });
        let frame = |path: &str| StackFrame {
            id: 0,
            name: "com.example.DemoMain.main".into(),
            path: Some(PathBuf::from(path).into()),
            line: 3,
            column: 0,
            presentation_hint: None,
            instruction_pointer_reference: None,
            source_url: None,
            missing_source: None,
            module: None,
            adapter_source: true,
            decompiled: false,
        };
        let resolved = sources.hit(1, Some(7), &frame("/proj/_docs/test/src/main/java/com/example/DemoMain.java"));
        assert_eq!(resolved.as_deref(), Some(hit_path.as_path()));
    }

    #[test]
    fn a_hit_is_dropped_when_the_frame_declares_another_type() {
        let sources = Sources::default();
        sources.hits.lock().insert(
            1,
            Hit {
                stop: 7,
                path: PathBuf::from("/proj/app/src/main/java/com/example/DemoMain.java"),
                declaring_type: Some("com.example.DemoMain".into()),
            },
        );
        let frame = StackFrame {
            id: 0,
            name: "com.example.Other.run".into(),
            path: None,
            line: 3,
            column: 0,
            presentation_hint: None,
            instruction_pointer_reference: None,
            source_url: None,
            missing_source: None,
            module: None,
            adapter_source: false,
            decompiled: false,
        };
        assert_eq!(sources.hit(1, Some(7), &frame), None);
    }
}
