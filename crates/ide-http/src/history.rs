//! Response history: every exchange is saved under the project's data folder
//! (IDEA keeps them in `.idea/httpRequests`), newest first, capped.

use crate::exec::{HttpResponse, PreparedRequest};
use crate::script::{HttpPreScriptResult, HttpScriptResult};
use ide_core::{IdeError, IdeResult, IpcPath};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::path::{Path, PathBuf};

pub const MAX_ENTRIES: usize = 100;
/// Raw response bodies (`<id>.bin`) kept per project; the oldest go first.
const MAX_RAW_TOTAL: u64 = 1024 * 1024 * 1024;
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
    /// The status name a gRPC call ended with (`OK`, `NOT_FOUND`); `None` for HTTP requests.
    #[serde(default)]
    pub grpc_status: Option<String>,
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

    /// Directory holding history metadata (`<id>.json`) and raw response body files (`<id>.bin`).
    pub fn dir(&self) -> &Path {
        &self.dir
    }

    fn read_index(&self) -> Vec<HistoryEntry> {
        std::fs::read_to_string(self.dir.join(INDEX))
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default()
    }

    fn validate_id(id: &str) -> IdeResult<()> {
        if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
            return Err(IdeError::invalid("invalid history id"));
        }
        Ok(())
    }

    fn file(&self, id: &str) -> IdeResult<PathBuf> {
        Self::validate_id(id)?;
        Ok(self.dir.join(format!("{id}.json")))
    }

    /// Path of the optional raw response body file saved alongside history entry `id`.
    pub fn raw_body_file(&self, id: &str) -> IdeResult<PathBuf> {
        Self::validate_id(id)?;
        Ok(self.dir.join(format!("{id}.bin")))
    }

    /// Copies the saved raw response bytes (or decoded text body) of history entry `id` to
    /// `target`, returning the number of bytes written.
    pub fn save_response(&self, id: &str, target: &Path) -> IdeResult<u64> {
        let raw_file = self.raw_body_file(id)?;
        let copy_to = |source: &Path| -> IdeResult<u64> {
            if let Some(parent) = target.parent().filter(|p| !p.as_os_str().is_empty()) {
                std::fs::create_dir_all(parent)?;
            }
            Ok(std::fs::copy(source, target)?)
        };
        if raw_file.is_file() {
            return copy_to(&raw_file);
        }
        let exchange = self.get(id)?;
        let Some(response) = exchange.response else {
            return Err(IdeError::not_found("Response body is no longer available"));
        };
        if let Some(saved_to) = response.saved_to.as_ref()
            && saved_to.0.is_file()
        {
            return copy_to(&saved_to.0);
        }
        // The raw body was dropped for space: the text in the entry is only its beginning.
        if response.raw_body_saved && response.truncated {
            return Err(IdeError::not_found("Response body is no longer available"));
        }
        if let Some(body) = response.body {
            if let Some(parent) = target.parent().filter(|p| !p.as_os_str().is_empty()) {
                std::fs::create_dir_all(parent)?;
            }
            std::fs::write(target, body.as_bytes())?;
            return Ok(body.len() as u64);
        }
        Err(IdeError::not_found("Response body is no longer available"))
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
        self.add_within(exchange, MAX_RAW_TOTAL)
    }

    fn add_within(&self, exchange: &HttpExchange, max_raw_total: u64) -> IdeResult<()> {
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
            if let Ok(p) = self.raw_body_file(&old.id) {
                let _ = std::fs::remove_file(p);
            }
        }
        self.trim_raw_bodies(&index, max_raw_total);
        self.write_index(&index)
    }

    /// Drops the raw bodies of the oldest entries once they take more than `max_total` bytes
    /// together. The entries stay; the newest body always does too.
    fn trim_raw_bodies(&self, index: &[HistoryEntry], max_total: u64) {
        let mut total = 0u64;
        for (i, entry) in index.iter().enumerate() {
            let Ok(path) = self.raw_body_file(&entry.id) else { continue };
            let Ok(meta) = std::fs::metadata(&path) else { continue };
            total = total.saturating_add(meta.len());
            if i > 0 && total > max_total {
                let _ = std::fs::remove_file(path);
            }
        }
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
            if let Ok(p) = self.raw_body_file(&e.id) {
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
                grpc_status: None,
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
    fn saves_raw_and_text_responses_and_cleans_up_raw_files() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("h");
        let h = History::new(dir.clone());
        std::fs::create_dir_all(&dir).unwrap();

        let raw_bytes = [0x89, 0x50, 0x4e, 0x47, 0x00, 0xff];
        std::fs::write(h.raw_body_file("bin1").unwrap(), raw_bytes).unwrap();
        let mut bin_ex = exchange("bin1");
        bin_ex.response = Some(HttpResponse {
            status: 200,
            status_text: "OK".into(),
            version: "HTTP/1.1".into(),
            headers: vec![("content-type".into(), "image/png".into())],
            content_type: Some("image/png".into()),
            redirects: vec![],
            body: None,
            size: raw_bytes.len() as f64,
            size_at_least: false,
            truncated: false,
            saved_to: None,
            raw_body_saved: true,
            stopped: false,
            ttfb_ms: 1.0,
            total_ms: 2.0,
            grpc: None,
        });
        h.add(&bin_ex).unwrap();

        let dest = tmp.path().join("out/pic.png");
        assert_eq!(h.save_response("bin1", &dest).unwrap(), raw_bytes.len() as u64);
        assert_eq!(std::fs::read(&dest).unwrap(), raw_bytes);

        let mut text_ex = exchange("txt1");
        text_ex.response = Some(HttpResponse {
            status: 200,
            status_text: "OK".into(),
            version: "HTTP/1.1".into(),
            headers: vec![],
            content_type: Some("application/json".into()),
            redirects: vec![],
            body: Some("{\"ok\":true}".into()),
            size: 11.0,
            size_at_least: false,
            truncated: false,
            saved_to: None,
            raw_body_saved: false,
            stopped: false,
            ttfb_ms: 1.0,
            total_ms: 2.0,
            grpc: None,
        });
        h.add(&text_ex).unwrap();
        let txt_dest = tmp.path().join("out/data.json");
        assert_eq!(h.save_response("txt1", &txt_dest).unwrap(), 11);
        assert_eq!(std::fs::read_to_string(&txt_dest).unwrap(), "{\"ok\":true}");

        h.clear().unwrap();
        assert!(!h.raw_body_file("bin1").unwrap().exists());
    }

    #[test]
    fn oldest_raw_bodies_are_dropped_beyond_the_total_size() {
        let tmp = tempfile::tempdir().unwrap();
        let h = History::new(tmp.path().join("h"));
        std::fs::create_dir_all(h.dir()).unwrap();
        for id in ["a", "b", "c"] {
            std::fs::write(h.raw_body_file(id).unwrap(), [0u8; 10]).unwrap();
            h.add_within(&exchange(id), 20).unwrap();
        }
        let kept: Vec<bool> = ["a", "b", "c"].iter().map(|id| h.raw_body_file(id).unwrap().exists()).collect();
        assert_eq!(kept, [false, true, true]);
        assert_eq!(h.list().len(), 3);

        std::fs::write(h.raw_body_file("d").unwrap(), [0u8; 30]).unwrap();
        h.add_within(&exchange("d"), 20).unwrap();
        assert!(h.raw_body_file("d").unwrap().exists());
        assert!(!h.raw_body_file("c").unwrap().exists());
    }

    #[test]
    fn a_cut_text_whose_raw_body_is_gone_is_not_saved_as_the_whole_response() {
        let tmp = tempfile::tempdir().unwrap();
        let h = History::new(tmp.path().join("h"));
        let mut ex = exchange("cut");
        ex.response = Some(HttpResponse {
            status: 200,
            status_text: "OK".into(),
            version: "HTTP/1.1".into(),
            headers: vec![],
            content_type: Some("text/plain".into()),
            redirects: vec![],
            body: Some("start".into()),
            size: 100.0,
            size_at_least: false,
            truncated: true,
            saved_to: None,
            raw_body_saved: true,
            stopped: false,
            ttfb_ms: 1.0,
            total_ms: 2.0,
            grpc: None,
        });
        h.add(&ex).unwrap();
        let dest = tmp.path().join("out.txt");
        assert!(h.save_response("cut", &dest).is_err());
        assert!(!dest.exists());
    }

    #[test]
    fn legacy_history_response_without_download_fields_deserializes() {
        let json = r#"{"entry":{"id":"e1","timeMs":1.0,"name":null,"method":"GET","url":"http://x","status":200,"totalMs":3.0,"file":null,"error":null},"request":{"name":null,"method":"GET","url":"http://x","headers":[],"body":null},"response":{"status":200,"statusText":"OK","version":"HTTP/1.1","headers":[],"contentType":"application/octet-stream","redirects":[],"body":null,"size":4.0,"truncated":false,"ttfbMs":1.0,"totalMs":3.0},"script":null}"#;
        let ex: HttpExchange = serde_json::from_str(json).unwrap();
        let r = ex.response.unwrap();
        assert!(r.saved_to.is_none());
        assert!(!r.raw_body_saved);
        assert!(!r.size_at_least);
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
