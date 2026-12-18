//! svelte-language-server reads the project's TypeScript and JavaScript files from disk, as
//! it serves Svelte files only. Like VS Code's Svelte extension, the editor tells it about
//! their unsaved text (`$/onDidChangeTsOrJsFile`), so a component importing one sees its
//! types as edited rather than as last saved.

use crate::LspManager;
use crate::server::Running;
use ide_core::LanguageId;
use serde_json::{Value, json};
use std::path::Path;

pub(crate) const SERVER: &str = "svelte-language-server";
const TS_OR_JS_CHANGED: &str = "$/onDidChangeTsOrJsFile";

/// The languages whose documents VS Code's Svelte extension reports.
pub(crate) fn is_ts_or_js(language: &LanguageId) -> bool {
    matches!(language.as_str(), "typescript" | "javascript")
}

/// The notification for a file's new `text`, or, without it, to read the file again
/// (its unsaved text was discarded).
fn notification(uri: &str, text: Option<&str>) -> Value {
    match text {
        Some(text) => json!({ "uri": uri, "changes": [{ "text": text }] }),
        None => json!({ "uri": uri }),
    }
}

impl LspManager {
    /// Sends a TypeScript or JavaScript file's text (`None`: read it from disk) to the running
    /// Svelte servers whose workspace holds it. They know the file by its real path (`canonical`),
    /// as TypeScript resolved it from a component's import.
    pub(crate) fn notify_svelte_ts_or_js(&self, language: &LanguageId, canonical: &Path, text: Option<&str>) {
        if !is_ts_or_js(language) {
            return;
        }
        let servers: Vec<_> = self
            .servers
            .lock()
            .iter()
            .filter(|s| s.name == SERVER && canonical.starts_with(&s.root))
            .cloned()
            .collect();
        let running: Vec<Running> = servers.iter().filter_map(|s| s.running()).collect();
        if running.is_empty() {
            return;
        }
        let params = notification(&crate::uri::path_to_uri_string(canonical), text);
        for run in running {
            if let Err(e) = run.peer.notify(TS_OR_JS_CHANGED, &params) {
                tracing::debug!("{SERVER}: {TS_OR_JS_CHANGED}: {e}");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reports_typescript_and_javascript_only() {
        assert!(is_ts_or_js(&LanguageId::new("typescript")));
        assert!(is_ts_or_js(&LanguageId::new("javascript")));
        assert!(!is_ts_or_js(&LanguageId::new("svelte")));
        assert!(!is_ts_or_js(&LanguageId::new("typescriptreact")));
    }

    #[test]
    fn sends_the_whole_text_or_asks_to_read_the_file() {
        assert_eq!(
            notification("file:///a/util.ts", Some("export {};\n")),
            json!({ "uri": "file:///a/util.ts", "changes": [{ "text": "export {};\n" }] })
        );
        assert_eq!(notification("file:///a/util.ts", None), json!({ "uri": "file:///a/util.ts" }));
    }
}
