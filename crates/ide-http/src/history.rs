//! Response history: every exchange is saved under the project's data folder
//! (IDEA keeps them in `.idea/httpRequests`), newest first, capped.

use crate::exec::{HttpResponse, PreparedRequest};
use crate::script::{HttpPreScriptResult, HttpScriptResult};
use ide_core::{IdeError, IdeResult, IpcPath};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::path::PathBuf;

pub const MAX_ENTRIES: usize = 100;
const INDEX: &str = "index.json";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
#[serde(rename = "HttpHistoryEntry")]
pub struct HistoryEntry {
    pub id: String,
    /// Unix epoch, ms.
    pub time_ms: f64,
    pub name: Option<String>,
    pub method: String,
    pub url: String,
    /// `None` when the request failed.
    pub status: Option<u16>,
    pub total_ms: Option<f64>,
    /// The `.http` file the request came from.
    pub file: Option<IpcPath>,
    pub error: Option<String>,
}

/// One request with its outcome.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct HttpExchange {
    pub entry: HistoryEntry,
    pub request: PreparedRequest,
    pub response: Option<HttpResponse>,
    /// Response-handler script outcome; absent when the request had no handlers
    /// or when reading history written before scripts existed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub script: Option<HttpScriptResult>,
    /// Pre-request script logs. Absent when the request had no pre-request script,
    /// or when reading history written before the field existed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pre_script: Option<HttpPreScriptResult>,
}

pub struct History {
    dir: PathBuf,
    lock: Mutex<()>,
}

impl History {
    pub fn new(dir: PathBuf) -> Self {
        Self { dir, lock: Mutex::new(()) }
    }

    fn read_index(&self) -> Vec<HistoryEntry> {
        std::fs::read_to_string(self.dir.join(INDEX))
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default()
    }

    fn file(&self, id: &str) -> IdeResult<PathBuf> {
        if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
            return Err(IdeError::invalid("invalid history id"));
        }
        Ok(self.dir.join(format!("{id}.json")))
    }

    pub fn list(&self) -> Vec<HistoryEntry> {
        let _g = self.lock.lock();
        self.read_index()
    }

    pub fn get(&self, id: &str) -> IdeResult<HttpExchange> {
        let text = std::fs::read_to_string(self.file(id)?)?;
        serde_json::from_str(&text).map_err(|e| IdeError::internal(format!("corrupt history entry: {e}")))
    }

    /// Saves `exchange`, dropping the oldest entries beyond [`MAX_ENTRIES`].
    pub fn add(&self, exchange: &HttpExchange) -> IdeResult<()> {
        let _g = self.lock.lock();
        create_private_dir(&self.dir)?;
        let json = serde_json::to_string(exchange).map_err(|e| IdeError::internal(e.to_string()))?;
        write_private(&self.file(&exchange.entry.id)?, json.as_bytes())?;
        let mut index = self.read_index();
        index.insert(0, exchange.entry.clone());
        for old in index.drain(MAX_ENTRIES.min(index.len())..) {
            if let Ok(p) = self.file(&old.id) {
                let _ = std::fs::remove_file(p);
            }
        }
        self.write_index(&index)
    }

    fn write_index(&self, index: &[HistoryEntry]) -> IdeResult<()> {
        let json = serde_json::to_string_pretty(index).map_err(|e| IdeError::internal(e.to_string()))?;
        write_private(&self.dir.join(INDEX), json.as_bytes())?;
        Ok(())
    }

    pub fn clear(&self) -> IdeResult<()> {
        let _g = self.lock.lock();
        for e in self.read_index() {
            if let Ok(p) = self.file(&e.id) {
                let _ = std::fs::remove_file(p);
            }
        }
        if self.dir.exists() {
            self.write_index(&[])?;
        }
        Ok(())
    }
}

/// History holds resolved `Authorization` headers and bodies: keep it owner-only.
pub(crate) fn create_private_dir(dir: &std::path::Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        std::fs::DirBuilder::new().recursive(true).mode(0o700).create(dir)
    }
    #[cfg(not(unix))]
    {
        std::fs::create_dir_all(dir)
    }
}

use ide_core::private_temp::write_private;

#[cfg(test)]
mod tests {
    use super::*;

    fn exchange(id: &str) -> HttpExchange {
        HttpExchange {
            entry: HistoryEntry {
                id: id.into(),
                time_ms: 1.0,
                name: None,
                method: "GET".into(),
                url: "http://x".into(),
                status: Some(200),
                total_ms: Some(3.0),
                file: None,
                error: None,
            },
            request: PreparedRequest {
                name: None,
                method: "GET".into(),
                url: "http://x".into(),
                headers: vec![],
                body: None,
            },
            response: None,
            script: None,
            pre_script: None,
        }
    }

    #[cfg(unix)]
    #[test]
    fn history_is_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("h");
        History::new(dir.clone()).add(&exchange("a")).unwrap();
        let mode = |p: &std::path::Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&dir), 0o700);
        assert_eq!(mode(&dir.join("a.json")), 0o600);
        assert_eq!(mode(&dir.join(INDEX)), 0o600);
    }

    #[test]
    fn stores_newest_first_and_caps() {
        let tmp = tempfile::tempdir().unwrap();
        let h = History::new(tmp.path().join("h"));
        for i in 0..MAX_ENTRIES + 3 {
            h.add(&exchange(&format!("e{i}"))).unwrap();
        }
        let list = h.list();
        assert_eq!(list.len(), MAX_ENTRIES);
        assert_eq!(list[0].id, format!("e{}", MAX_ENTRIES + 2));
        assert!(h.get("e0").is_err());
        assert_eq!(h.get("e5").unwrap().entry.id, "e5");
        assert!(h.get("../x").is_err());
        h.clear().unwrap();
        assert!(h.list().is_empty());
    }

    #[test]
    fn history_without_pre_script_reads_as_none() {
        let json = r#"{"entry":{"id":"e1","timeMs":1.0,"name":null,"method":"GET","url":"http://x","status":200,"totalMs":3.0,"file":null,"error":null},"request":{"name":null,"method":"GET","url":"http://x","headers":[],"body":null},"response":null,"script":null}"#;
        let exchange: HttpExchange = serde_json::from_str(json).unwrap();
        assert!(exchange.pre_script.is_none());
        assert!(!serde_json::to_string(&exchange).unwrap().contains("preScript"));
    }

    #[test]
    fn pre_request_logs_round_trip_through_history() {
        let tmp = tempfile::tempdir().unwrap();
        let h = History::new(tmp.path().join("h"));
        let mut saved = exchange("p1");
        saved.pre_script = Some(HttpPreScriptResult { logs: vec!["signed".into(), "again".into()] });
        h.add(&saved).unwrap();
        let loaded = h.get("p1").unwrap();
        assert_eq!(loaded.pre_script.unwrap().logs, vec!["signed".to_owned(), "again".to_owned()]);
    }

    #[test]
    fn legacy_history_response_without_stopped_reads_as_false_and_stopped_round_trips() {
        let json = r#"{"entry":{"id":"e1","timeMs":1.0,"name":null,"method":"GET","url":"http://x","status":200,"totalMs":3.0,"file":null,"error":null},"request":{"name":null,"method":"GET","url":"http://x","headers":[],"body":null},"response":{"status":200,"statusText":"OK","version":"HTTP/1.1","headers":[],"contentType":"text/event-stream","redirects":[],"body":"data: 1\n\n","size":9.0,"truncated":false,"ttfbMs":1.0,"totalMs":3.0},"script":null}"#;
        let mut ex: HttpExchange = serde_json::from_str(json).unwrap();
        assert!(!ex.response.as_ref().unwrap().stopped);
        assert!(!serde_json::to_string(&ex).unwrap().contains("\"stopped\""));

        ex.response.as_mut().unwrap().stopped = true;
        let round_trip: HttpExchange = serde_json::from_str(&serde_json::to_string(&ex).unwrap()).unwrap();
        assert!(round_trip.response.as_ref().unwrap().stopped);
    }
}
