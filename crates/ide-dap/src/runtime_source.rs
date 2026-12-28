//! Scripts a debuggee received or created at runtime without a local file: `blob:` scripts,
//! `eval` code, inline scripts of a fetched page. The adapter serves them by `sourceReference`;
//! they are opened from a temporary copy, and breakpoints in that copy go back by reference.

use crate::session::Session;
use crate::{DebugManager, DebugSessionId, REQUEST_TIMEOUT};
use ide_core::{IdeError, IdeResult};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use specta::Type;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

const DIR_NAME: &str = "js-debug-runtime-sources";

/// A script the debugger reported as loaded. `sourceReference > 0` sources have no local file
/// (and `url` names the URL or pseudo-path the debugger gave them); a local source has `path`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct LoadedSource {
    /// Session that owns the reference; set by the manager.
    pub session: DebugSessionId,
    pub source_reference: i64,
    pub name: String,
    pub url: Option<String>,
    pub path: Option<String>,
}

/// One opened runtime source: what the adapter's `sourceReference` and `setBreakpoints` need.
#[derive(Clone, Debug)]
pub(crate) struct RuntimeSource {
    pub reference: i64,
    pub name: String,
}

/// The runtime sources one session has opened, by temporary path and by reference.
#[derive(Default)]
pub(crate) struct RuntimeSources {
    by_path: Mutex<HashMap<PathBuf, RuntimeSource>>,
    by_reference: Mutex<HashMap<i64, PathBuf>>,
}

impl RuntimeSources {
    pub fn register(&self, path: PathBuf, source: RuntimeSource) {
        self.by_reference.lock().insert(source.reference, path.clone());
        self.by_path.lock().insert(path, source);
    }

    pub fn source(&self, path: &Path) -> Option<RuntimeSource> {
        self.by_path.lock().get(path).cloned()
    }

    pub fn path(&self, reference: i64) -> Option<PathBuf> {
        self.by_reference.lock().get(&reference).cloned()
    }

    pub fn contains(&self, path: &Path) -> bool {
        self.by_path.lock().contains_key(path)
    }
}

impl Session {
    pub(crate) fn runtime_source(&self, path: &Path) -> Option<RuntimeSource> {
        self.runtime_sources.source(path)
    }

    pub(crate) fn runtime_source_path(&self, reference: i64) -> Option<PathBuf> {
        self.runtime_sources.path(reference)
    }
}

/// Directory holding the temporary copies. `None` when the temporary directory is unavailable.
fn root() -> Option<PathBuf> {
    static ROOT: OnceLock<Option<PathBuf>> = OnceLock::new();
    ROOT.get_or_init(|| ide_core::private_temp::dir(DIR_NAME).ok()).clone()
}

/// Whether `path` is in the runtime-source directory (and so belongs to a session that opened it).
pub(crate) fn is_runtime_path(path: &Path) -> bool {
    root().is_some_and(|root| path.starts_with(root))
}

/// The loaded sources of a `loadedSources` answer. Sources with a reference are runtime scripts;
/// those with a local path are listed too and opened from that path.
pub(crate) fn loaded_sources(session: DebugSessionId, body: &Value) -> Vec<LoadedSource> {
    let mut out = Vec::new();
    for source in body.get("sources").and_then(Value::as_array).into_iter().flatten() {
        let reference = source.get("sourceReference").and_then(Value::as_i64).unwrap_or(0);
        let path = source.get("path").and_then(Value::as_str).filter(|p| !p.is_empty()).map(str::to_owned);
        let name = source
            .get("name")
            .and_then(Value::as_str)
            .filter(|n| !n.is_empty())
            .map(str::to_owned)
            .or_else(|| path.clone())
            .unwrap_or_else(|| "script".to_owned());
        if reference > 0 {
            out.push(LoadedSource { session, source_reference: reference, name, url: path, path: None });
        } else if let Some(path) = path {
            out.push(LoadedSource { session, source_reference: 0, name, url: None, path: Some(path) });
        }
    }
    out.sort_by(|a, b| {
        a.name.to_lowercase().cmp(&b.name.to_lowercase()).then_with(|| a.source_reference.cmp(&b.source_reference))
    });
    out.dedup_by(|a, b| a.source_reference == b.source_reference && a.name == b.name && a.path == b.path);
    out
}

/// A short, safe file name for a runtime source, with `.js` so the editor treats the copy as code.
fn file_name(reference: i64, name: &str) -> String {
    let raw = name.rsplit(['/', '\\']).next().filter(|s| !s.is_empty() && *s != "." && *s != "..").unwrap_or("script");
    let stem = raw.rsplit_once('.').map(|(stem, _)| stem).unwrap_or(raw);
    let stem: String = stem
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.') { c } else { '_' })
        .take(80)
        .collect();
    let stem: String = if stem.is_empty() { "script".to_owned() } else { stem };
    format!("{reference}-{stem}.js")
}

fn write_source(session: DebugSessionId, reference: i64, name: &str, content: &str) -> std::io::Result<PathBuf> {
    let root = root().ok_or_else(|| std::io::Error::new(std::io::ErrorKind::NotFound, "no temporary directory"))?;
    let dir = root.join(format!("session-{}", session.0));
    std::fs::create_dir_all(&dir)?;
    let path = dir.join(file_name(reference, name));
    std::fs::write(&path, content)?;
    Ok(path)
}

impl DebugManager {
    /// The scripts the session's debuggee has loaded (DAP `loadedSources`).
    pub async fn loaded_sources(&self, s: DebugSessionId) -> IdeResult<Vec<LoadedSource>> {
        let session = self.session(s)?;
        if !session.supports("supportsLoadedSourcesRequest") {
            return Err(IdeError::unavailable("this debugger does not list loaded scripts"));
        }
        let body = session
            .conn
            .request_timeout("loadedSources", json!({}), REQUEST_TIMEOUT)
            .await
            .map_err(|e| IdeError::unavailable(format!("the debugger could not list loaded scripts: {e}")))?;
        Ok(loaded_sources(s, &body))
    }

    /// Copies a runtime source from the adapter into the temporary directory and returns its
    /// path. Breakpoints set in that copy are sent by `sourceReference`.
    pub async fn open_loaded_source(&self, s: DebugSessionId, reference: i64, name: String) -> IdeResult<PathBuf> {
        let session = self.session(s)?;
        if let Some(path) = session.runtime_source_path(reference) {
            return Ok(path);
        }
        let name = if name.trim().is_empty() { format!("script-{reference}.js") } else { name };
        let body = session
            .conn
            .request_timeout(
                "source",
                json!({"source": {"sourceReference": reference, "name": name}, "sourceReference": reference}),
                REQUEST_TIMEOUT,
            )
            .await
            .map_err(|e| IdeError::unavailable(format!("the debugger could not read the script: {e}")))?;
        let Some(content) = body.get("content").and_then(Value::as_str) else {
            return Err(IdeError::unavailable("the debugger returned no script content"));
        };
        let content = content.to_owned();
        let file_name = name.clone();
        let path = tokio::task::spawn_blocking(move || write_source(s, reference, &file_name, &content))
            .await
            .map_err(|e| IdeError::internal(e.to_string()))?
            .map_err(|e| IdeError::unavailable(format!("the script could not be saved: {e}")))?;
        session.runtime_sources.register(path.clone(), RuntimeSource { reference, name });
        Ok(path)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_stay_in_the_runtime_directory() {
        assert_eq!(file_name(5, "../evil.js"), "5-evil.js");
        assert_eq!(file_name(5, r"C:\x\app.js"), "5-app.js");
        assert_eq!(file_name(5, "blob:http://host/id"), "5-id.js");
        assert_eq!(file_name(5, ".."), "5-script.js");
    }

    #[test]
    fn loaded_sources_split_runtime_and_local_scripts() {
        let body = json!({"sources": [
            {"name": "app.js", "path": "/project/app.js", "sourceReference": 0},
            {"name": "runtime.js", "path": "http://example.test/app/runtime.html", "sourceReference": 7},
            {"name": "orphan", "sourceReference": 0},
        ]});
        let list = loaded_sources(DebugSessionId(1), &body);
        assert_eq!(list.len(), 2);
        let runtime = list.iter().find(|s| s.source_reference == 7).unwrap();
        assert_eq!(runtime.path, None);
        assert_eq!(runtime.url.as_deref(), Some("http://example.test/app/runtime.html"));
        assert_eq!(runtime.session, DebugSessionId(1));
        assert_eq!(list.iter().find(|s| s.source_reference == 0).unwrap().path.as_deref(), Some("/project/app.js"));
    }
}
