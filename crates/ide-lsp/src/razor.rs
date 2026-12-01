//! Razor (`.cshtml`, `.razor`) through Roslyn's cohosting, the way the VS Code C# extension
//! hosts it. Roslyn serves Razor documents in the same instance as the project's C#. For the
//! HTML of a document it sends the client the HTML it generated (`razor/updateHtml`) and asks
//! the client the HTML half of a request (`textDocument/completion`, `hover`, `formatting`…,
//! with params `{ textDocument, checksum, request }`). Those are answered by
//! vscode-html-language-server on a virtual `…/Index.cshtml__virtual.html` document holding
//! that HTML. When a Razor document closes, Roslyn is told (`razor/documentClosed`) and the
//! virtual document is closed too.
//!
//! Roslyn registers its Razor features dynamically, for Razor documents only (`documentSelector:
//! [{ language: "aspnetcorerazor", pattern: "**/*.{razor,cshtml}" }]`): its completion triggers,
//! the semantic token legend with Razor's token types, document colors. So Roslyn is told the
//! client registers those features dynamically ([`configure_client_capabilities`]), and the
//! registrations apply to the documents they select ([`crate::caps::ServerCaps::for_document`]).

use crate::LspManager;
use crate::server::{Running, Server};
use crate::uri::{path_to_uri_string, uri_to_path};
use ide_core::{LanguageId, ServerId};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

/// The Roslyn language server, which hosts Razor.
pub(crate) const ROSLYN: &str = "roslyn-language-server";
/// The server that answers the HTML of Razor documents (`html.toml`).
const HTML_SERVER: &str = "vscode-html-language-server";
/// Appended to a Razor document's URI for its HTML, as the Razor tooling names it.
const VIRTUAL_SUFFIX: &str = "__virtual.html";
const HTML_START_WAIT: Duration = Duration::from_secs(20);
const HTML_REQUEST_TIMEOUT: Duration = Duration::from_secs(10);

/// The HTML requests Roslyn forwards that the HTML server answers; the others get their empty answer.
const FORWARDED: &[&str] = &[
    "textDocument/completion",
    "completionItem/resolve",
    "textDocument/hover",
    "textDocument/signatureHelp",
    "textDocument/definition",
    "textDocument/implementation",
    "textDocument/references",
    "textDocument/documentHighlight",
    "textDocument/documentColor",
    "textDocument/colorPresentation",
    "textDocument/foldingRange",
    "textDocument/formatting",
    "textDocument/rangeFormatting",
    "textDocument/onTypeFormatting",
    "textDocument/prepareRename",
    "textDocument/rename",
    "textDocument/linkedEditingRange",
];

/// `textDocument` client capabilities whose registrations Roslyn scopes to Razor documents. Not
/// `diagnostic`: with it, Roslyn also moves its C# diagnostics to dynamic registrations.
const DYNAMIC_FEATURES: &[&str] = &[
    "completion",
    "hover",
    "signatureHelp",
    "definition",
    "implementation",
    "references",
    "documentHighlight",
    "documentSymbol",
    "codeAction",
    "codeLens",
    "colorProvider",
    "formatting",
    "rangeFormatting",
    "onTypeFormatting",
    "rename",
    "semanticTokens",
    "inlayHint",
    "callHierarchy",
    "typeHierarchy",
];

/// The HTML Roslyn generated for one Razor document.
struct Html {
    checksum: String,
    text: String,
    /// Where it was last sent.
    sent: Option<Sent>,
}

/// The virtual document as an HTML server instance has it.
struct Sent {
    server: ServerId,
    generation: u64,
    version: i32,
    checksum: String,
}

#[derive(Default)]
pub(crate) struct State {
    /// By the path of the Razor document.
    html: parking_lot::Mutex<HashMap<PathBuf, Html>>,
}

/// Lets Roslyn register its Razor features for Razor documents ([`DYNAMIC_FEATURES`]).
pub(crate) fn configure_client_capabilities(capabilities: &mut Value) {
    for feature in DYNAMIC_FEATURES {
        if let Some(cap) = capabilities.pointer_mut(&format!("/textDocument/{feature}")).and_then(Value::as_object_mut)
        {
            cap.insert("dynamicRegistration".into(), Value::Bool(true));
        }
    }
}

/// Params of an HTML request Roslyn forwards for a Razor document.
pub(crate) fn is_forwarded(params: &Value) -> bool {
    params.get("checksum").is_some_and(Value::is_string)
        && params.pointer("/textDocument/uri").is_some_and(Value::is_string)
        && params.get("request").is_some()
}

/// A URI of a virtual HTML document, whose diagnostics are not the user's.
pub(crate) fn is_virtual(uri: &str) -> bool {
    uri.ends_with(VIRTUAL_SUFFIX)
}

fn virtual_uri(path: &Path) -> String {
    format!("{}{VIRTUAL_SUFFIX}", path_to_uri_string(path))
}

/// What the HTML server can't answer: no colors, else nothing.
fn empty_answer(method: &str) -> Value {
    match method {
        "textDocument/documentColor" | "textDocument/colorPresentation" => json!([]),
        _ => Value::Null,
    }
}

/// `value` with `from`, where it names a document (a location's `uri`, a `changes` key), as `to`.
fn rename_uri(value: &mut Value, from: &str, to: &str) {
    match value {
        Value::String(s) if s == from => *s = to.to_owned(),
        Value::Array(items) => items.iter_mut().for_each(|v| rename_uri(v, from, to)),
        Value::Object(fields) => {
            if let Some(edits) = fields.remove(from) {
                fields.insert(to.to_owned(), edits);
            }
            fields.values_mut().for_each(|v| rename_uri(v, from, to));
        }
        _ => {}
    }
}

impl LspManager {
    /// `razor/updateHtml`: Roslyn generated new HTML for a Razor document.
    pub(crate) fn update_razor_html(&self, params: &Value) {
        let Some(path) = params.pointer("/textDocument/uri").and_then(Value::as_str).and_then(uri_to_path) else {
            return;
        };
        let text = |key: &str| params.get(key).and_then(Value::as_str).unwrap_or_default().to_owned();
        let mut html = self.razor.html.lock();
        let entry =
            html.entry(path).or_insert_with(|| Html { checksum: String::new(), text: String::new(), sent: None });
        entry.checksum = text("checksum");
        entry.text = text("text");
    }

    /// The HTML server's answer to a request Roslyn forwards for a Razor document (`params`:
    /// `{ textDocument, checksum, request }`), or the method's empty answer. Server requests are
    /// handled on blocking threads, so this waits for the HTML server right here.
    pub(crate) fn forward_razor_html(&self, method: &str, params: &Value) -> Value {
        let empty = empty_answer(method);
        if !FORWARDED.contains(&method) {
            return empty;
        }
        let Some(uri) = params.pointer("/textDocument/uri").and_then(Value::as_str) else { return empty };
        let Some(path) = uri_to_path(uri) else { return empty };
        let checksum = params.get("checksum").and_then(Value::as_str).unwrap_or_default();
        let request = params.get("request").cloned().unwrap_or(Value::Null);
        self.runtime.block_on(self.razor_html_request(&path, uri, checksum, method, request)).unwrap_or(empty)
    }

    async fn razor_html_request(
        &self,
        path: &Path,
        uri: &str,
        checksum: &str,
        method: &str,
        mut request: Value,
    ) -> Option<Value> {
        // Only for the HTML the request was made with: Roslyn asks again for newer text.
        if self.razor.html.lock().get(path)?.checksum != checksum {
            return None;
        }
        let host = self.razor_html_server(path)?;
        let run = host.wait_ready(HTML_START_WAIT).await?;
        let virtual_uri = virtual_uri(path);
        self.send_razor_html(&host, &run, path, &virtual_uri, checksum)?;
        if let Some(document) = request.get_mut("textDocument").filter(|d| d.is_object()) {
            document["uri"] = json!(virtual_uri);
        }
        let mut answer =
            match tokio::time::timeout(HTML_REQUEST_TIMEOUT, run.peer.request::<_, Value>(method, request, None)).await
            {
                Ok(Ok(answer)) => answer,
                Ok(Err(e)) => {
                    tracing::debug!("{HTML_SERVER}: {method} for {}: {e}", path.display());
                    return None;
                }
                Err(_) => return None,
            };
        rename_uri(&mut answer, &virtual_uri, uri);
        Some(answer)
    }

    /// The HTML server for the Razor document at `path`, started if it isn't running.
    fn razor_html_server(&self, path: &Path) -> Option<Arc<Server>> {
        let html = LanguageId::new("html");
        let cfg = self.language_servers(&html).into_iter().find(|c| c.name == HTML_SERVER)?;
        let server = self.server_for(&cfg, &html, path);
        self.ensure_started(&server);
        Some(server)
    }

    /// Opens the HTML of the Razor document at `path` on `host`'s instance `run`, or brings it
    /// up to date there.
    fn send_razor_html(
        &self,
        host: &Server,
        run: &Running,
        path: &Path,
        virtual_uri: &str,
        checksum: &str,
    ) -> Option<()> {
        let mut html = self.razor.html.lock();
        let doc = html.get_mut(path).filter(|doc| doc.checksum == checksum)?;
        let opened = doc.sent.as_ref().is_some_and(|s| s.server == host.id && s.generation == run.generation);
        if !opened {
            let params = json!({
                "textDocument": { "uri": virtual_uri, "languageId": "html", "version": 1, "text": doc.text }
            });
            run.peer.notify("textDocument/didOpen", params).ok()?;
            doc.sent =
                Some(Sent { server: host.id, generation: run.generation, version: 1, checksum: doc.checksum.clone() });
        } else if let Some(sent) = doc.sent.as_mut().filter(|sent| sent.checksum != doc.checksum) {
            sent.version += 1;
            sent.checksum = doc.checksum.clone();
            let params = json!({
                "textDocument": { "uri": virtual_uri, "version": sent.version },
                "contentChanges": [{ "text": doc.text }]
            });
            run.peer.notify("textDocument/didChange", params).ok()?;
        }
        Some(())
    }

    /// A Razor document closed: Roslyn forgets its HTML, and the HTML server its virtual document.
    pub(crate) fn close_razor_document(&self, path: &Path, uri: &str, servers: &[Arc<Server>]) {
        let removed = self.razor.html.lock().remove(path);
        if let Some(sent) = removed.and_then(|html| html.sent) {
            let host = self.servers.lock().iter().find(|s| s.id == sent.server).cloned();
            if let Some(run) = host.and_then(|host| host.running_gen(sent.generation))
                && let Err(e) =
                    run.peer.notify("textDocument/didClose", json!({ "textDocument": { "uri": virtual_uri(path) } }))
            {
                tracing::debug!("{HTML_SERVER}: didClose: {e}");
            }
        }
        for server in servers.iter().filter(|s| s.name == ROSLYN) {
            let Some(run) = server.running() else { continue };
            let uri = uri.to_owned();
            // A request: Razor's cohosting has no document notifications.
            self.runtime.spawn(async move {
                if let Err(e) = run.peer.request::<_, Value>("razor/documentClosed", json!({ "uri": uri }), None).await
                {
                    tracing::debug!("{ROSLYN}: razor/documentClosed: {e}");
                }
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roslyn_registers_razor_features_dynamically_but_not_diagnostics() {
        let mut caps = crate::caps::client_capabilities();
        configure_client_capabilities(&mut caps);
        for feature in ["completion", "semanticTokens", "colorProvider", "hover", "codeAction"] {
            assert_eq!(caps["textDocument"][feature]["dynamicRegistration"], json!(true), "{feature}");
        }
        assert_eq!(caps["textDocument"]["diagnostic"]["dynamicRegistration"], json!(false));
        assert_eq!(caps["textDocument"]["synchronization"]["dynamicRegistration"], json!(false));
        // Only features the client has: no capability is made up.
        assert!(caps["textDocument"].get("linkedEditingRange").is_none());
    }

    #[test]
    fn tells_forwarded_requests_apart() {
        let forwarded = json!({
            "textDocument": { "uri": "file:///p/Views/Home/Index.cshtml" },
            "checksum": "AbC=",
            "request": { "textDocument": { "uri": "file:///p/Views/Home/Index.cshtml" }, "position": { "line": 1, "character": 2 } }
        });
        assert!(is_forwarded(&forwarded));
        assert!(!is_forwarded(
            &json!({ "textDocument": { "uri": "file:///p/a.cshtml" }, "checksum": "x", "text": "" })
        ));
        assert!(!is_forwarded(&json!({ "items": [{ "section": "razor.format.code_block_brace_on_next_line" }] })));
        assert_eq!(empty_answer("textDocument/documentColor"), json!([]));
        assert_eq!(empty_answer("textDocument/hover"), Value::Null);
    }

    #[test]
    fn names_the_razor_document_in_html_answers() {
        let virtual_uri = "file:///p/Index.cshtml__virtual.html";
        let uri = "file:///p/Index.cshtml";
        assert!(is_virtual(virtual_uri) && !is_virtual(uri));
        let mut locations = json!([{ "uri": virtual_uri, "range": {} }, { "targetUri": "file:///p/site.css" }]);
        rename_uri(&mut locations, virtual_uri, uri);
        assert_eq!(locations[0]["uri"], json!(uri));
        assert_eq!(locations[1]["targetUri"], json!("file:///p/site.css"));
        let mut edit = json!({ "changes": {} });
        edit["changes"][virtual_uri] = json!([{ "newText": "span" }]);
        rename_uri(&mut edit, virtual_uri, uri);
        assert_eq!(edit["changes"][uri][0]["newText"], json!("span"));
        assert!(edit["changes"].get(virtual_uri).is_none());
    }

    #[test]
    fn virtual_documents_sit_next_to_their_razor_document() {
        let path = if cfg!(windows) {
            PathBuf::from(r"C:\p\Views\Index.cshtml")
        } else {
            PathBuf::from("/p/Views/Index.cshtml")
        };
        let uri = virtual_uri(&path);
        assert!(uri.starts_with("file:///") && uri.ends_with("Index.cshtml__virtual.html"));
    }
}
