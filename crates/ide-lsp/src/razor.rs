//! Razor (`.cshtml`, `.razor`) through Roslyn's cohosting, the way the VS Code C# extension
//! hosts it. Roslyn serves Razor documents in the same instance as the project's C#. For the
//! HTML of a document it sends the client the HTML it generated (`razor/updateHtml`) and asks
//! the client the HTML half of a request (`textDocument/completion`, `hover`, `formatting`…,
//! with params `{ textDocument, checksum, request }`). Those are answered by
//! vscode-html-language-server on a virtual `…/Index.cshtml__virtual.html?razor` document
//! holding that HTML (the document's *projection*; the query keeps it apart from any real file).
//! When a Razor document closes, Roslyn is told (`razor/documentClosed`) and the virtual
//! document is closed too.
//!
//! Requests from a server are handled concurrently, so a forwarded request can arrive before
//! the update it was made with, and two requests can need different projections at once. A
//! request waits for its update, and each change of a virtual document goes out together with
//! the request that needs it, as do its open and close ([`State::dispatch`]): the HTML server
//! answers every request on the HTML the request was made for, or the request gets its empty
//! answer and Roslyn asks again. Updates handled before Roslyn has acknowledged the close of a
//! document belong to the open before, and are turned down ([`State::closing`]).
//!
//! Roslyn registers its Razor features dynamically, for Razor documents only (`documentSelector:
//! [{ language: "aspnetcorerazor", pattern: "**/*.{razor,cshtml}" }]`): its completion triggers,
//! the semantic token legend with Razor's token types, document colors. So Roslyn is told the
//! client registers those features dynamically ([`configure_client_capabilities`]), and the
//! registrations apply to the documents they select ([`crate::caps::ServerCaps::for_document`]).

use crate::LspManager;
use crate::server::{Running, Server};
use crate::text::{DocText, Encoding};
use crate::uri::{path_to_uri_string, uri_to_path};
use ide_core::{LanguageId, ServerId};
use serde_json::{Value, json};
use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll, Waker};
use std::time::Duration;

/// The Roslyn language server, which hosts Razor.
pub(crate) const ROSLYN: &str = "roslyn-language-server";
/// The server that answers the HTML of Razor documents (`html.toml`).
const HTML_SERVER: &str = "vscode-html-language-server";
/// Appended to a Razor document's URI for its HTML, as the Razor tooling names it, with a query
/// no URI of a real file has (`path_to_uri` never writes one; a `?` in a name is escaped).
const VIRTUAL_SUFFIX: &str = "__virtual.html?razor";
/// All a forwarded request may take, waits included: Roslyn answers the request it forwards
/// for within the client's deadline for it (completion's is 5 s), with its C# part on top.
const FORWARD_BUDGET: Duration = Duration::from_secs(4);
/// Older checksums of a document remembered, to tell a request made for HTML that has since
/// changed (answered empty at once) from one whose update hasn't been handled yet (waited for).
const SUPERSEDED: usize = 64;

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

/// A Razor document open in the IDE, and the HTML Roslyn generated for it.
struct Projection {
    html: parking_lot::Mutex<Html>,
    /// Bumped when the HTML changes or the document closes; forwarded requests wait on it.
    changed: tokio::sync::watch::Sender<u64>,
}

#[derive(Default)]
struct Html {
    /// Editors and transient opens holding the document; it is forgotten at 0.
    opens: usize,
    /// The Roslyn instance (server, generation) that generated `text`.
    roslyn: Option<(ServerId, u64)>,
    checksum: String,
    text: String,
    /// Earlier checksums from the same instance, newest last.
    superseded: VecDeque<String>,
    /// The virtual document as the HTML server has it.
    sent: Option<Sent>,
}

struct Sent {
    host: Arc<Server>,
    generation: u64,
    version: i32,
    /// The HTML it has: from this Roslyn instance, with this checksum.
    roslyn: (ServerId, u64),
    checksum: String,
}

/// Where a forwarded request stands against a document's HTML.
enum Wait {
    Ready(String),
    Pending,
    Gone,
}

impl Projection {
    fn new() -> Self {
        Self { html: parking_lot::Mutex::new(Html::default()), changed: tokio::sync::watch::channel(0).0 }
    }

    fn check(&self, roslyn: (ServerId, u64), checksum: &str) -> Wait {
        let html = self.html.lock();
        if html.opens == 0 {
            Wait::Gone
        } else if html.roslyn == Some(roslyn) && html.checksum == checksum {
            Wait::Ready(html.text.clone())
        } else if html.roslyn.is_some_and(|(server, generation)| server == roslyn.0 && generation > roslyn.1)
            || html.roslyn == Some(roslyn) && html.superseded.iter().any(|c| c == checksum)
        {
            // From an instance since replaced, or for HTML that has changed since.
            Wait::Gone
        } else {
            Wait::Pending
        }
    }

    /// The HTML with `checksum` from Roslyn instance `roslyn`, once its update is in; `None`
    /// when the document closed or the HTML is no longer current.
    async fn text(&self, roslyn: (ServerId, u64), checksum: &str) -> Option<String> {
        let mut changed = self.changed.subscribe();
        loop {
            match self.check(roslyn, checksum) {
                Wait::Ready(text) => return Some(text),
                Wait::Gone => return None,
                Wait::Pending => changed.changed().await.ok()?,
            }
        }
    }
}

#[derive(Default)]
pub(crate) struct State {
    /// By the path of the Razor document.
    docs: parking_lot::Mutex<HashMap<PathBuf, Arc<Projection>>>,
    /// Held while a virtual document is opened, changed or closed on the HTML server, and a
    /// forwarded request is written right behind the change it needs: nothing comes between
    /// them, and a request for a document being closed is written before its close or not at all.
    /// A close also writes `razor/documentClosed` under it, and an open takes it first, so a
    /// reopen's `didOpen` reaches Roslyn after the close before.
    dispatch: parking_lot::Mutex<()>,
    /// Razor documents whose close Roslyn hasn't acknowledged yet (`razor/documentClosed`), by
    /// path. Roslyn handles the close before a reopen, so its updates until then are for the
    /// open before.
    closing: parking_lot::Mutex<HashMap<PathBuf, usize>>,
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

/// Whether `uri` names the HTML of a Razor document ([`VIRTUAL_SUFFIX`]), open or closed since:
/// no real file has such a URI, so what a server says about it isn't about the user's files.
pub(crate) fn is_projection_uri(uri: &str) -> bool {
    uri.strip_suffix(VIRTUAL_SUFFIX).and_then(uri_to_path).is_some()
}

/// Params of an HTML request Roslyn forwards for a Razor document.
pub(crate) fn is_forwarded(params: &Value) -> bool {
    params.get("checksum").is_some_and(Value::is_string)
        && params.pointer("/textDocument/uri").is_some_and(Value::is_string)
        && params.get("request").is_some()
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

/// Every LSP position (`{ line, character }`) in `value`, a request or an answer about `text`,
/// from encoding `from` to `to`; opaque `data` is left as it is.
fn convert_positions(value: &mut Value, text: &DocText, from: Encoding, to: Encoding) {
    match value {
        Value::Array(items) => items.iter_mut().for_each(|v| convert_positions(v, text, from, to)),
        Value::Object(fields) => {
            let line = fields.get("line").and_then(Value::as_u64);
            let character = fields.get("character").and_then(Value::as_u64);
            if fields.len() == 2
                && let (Some(line), Some(character)) = (line, character)
            {
                let pos = lsp_types::Position::new(line as u32, character as u32);
                let converted = text.ide_to_lsp(to, text.lsp_to_ide(from, pos));
                fields.insert("character".into(), json!(converted.character));
                return;
            }
            for (key, v) in fields.iter_mut() {
                if key != "data" {
                    convert_positions(v, text, from, to);
                }
            }
        }
        _ => {}
    }
}

impl LspManager {
    /// A Razor document opened, in an editor or transiently (`start_html: false`), before its
    /// `didOpen` reaches Roslyn: Roslyn's HTML for it is kept from now on.
    pub(crate) fn open_razor_document(&self, uri: &str, start_html: bool) {
        let Some(path) = uri_to_path(uri) else { return };
        {
            // After an earlier close has been written to Roslyn.
            let _dispatch = self.razor.dispatch.lock();
            let mut docs = self.razor.docs.lock();
            docs.entry(path.clone()).or_insert_with(|| Arc::new(Projection::new())).html.lock().opens += 1;
        }
        if start_html {
            // Started now, so it is ready by the first request Roslyn forwards.
            self.razor_html_server(&path);
        }
    }

    /// `razor/updateHtml` from Roslyn instance `generation` of `roslyn`: new HTML for a Razor
    /// document. False when it is for an open of the document that has closed since, which the
    /// caller turns down: Roslyn then publishes the HTML again after the close.
    pub(crate) fn update_razor_html(&self, roslyn: &Server, generation: u64, params: &Value) -> bool {
        let Some(path) = params.pointer("/textDocument/uri").and_then(Value::as_str).and_then(uri_to_path) else {
            return true;
        };
        let text = |key: &str| params.get(key).and_then(Value::as_str).unwrap_or_default().to_owned();
        let docs = self.razor.docs.lock();
        if self.razor.closing.lock().get(&path).is_some_and(|n| *n > 0) {
            return false;
        }
        // Not for a document that isn't open: that would bring it back.
        let Some(projection) = docs.get(&path).cloned() else { return true };
        {
            let mut html = projection.html.lock();
            if html.roslyn.is_some_and(|(server, g)| server == roslyn.id && g > generation) {
                return true;
            }
            let checksum = text("checksum");
            if html.roslyn == Some((roslyn.id, generation)) {
                if html.checksum != checksum {
                    let previous = std::mem::take(&mut html.checksum);
                    html.superseded.retain(|c| *c != checksum && *c != previous);
                    html.superseded.push_back(previous);
                    if html.superseded.len() > SUPERSEDED {
                        html.superseded.pop_front();
                    }
                }
            } else {
                html.superseded.clear();
            }
            html.roslyn = Some((roslyn.id, generation));
            html.checksum = checksum;
            html.text = text("text");
        }
        drop(docs);
        projection.changed.send_modify(|n| *n += 1);
        true
    }

    /// The HTML server's answer to a request Roslyn instance `generation` of `roslyn` forwards
    /// for a Razor document (`params`: `{ textDocument, checksum, request }`), or the method's
    /// empty answer. Server requests are handled on blocking threads, so this waits right here.
    pub(crate) fn forward_razor_html(&self, roslyn: &Server, generation: u64, method: &str, params: &Value) -> Value {
        let empty = empty_answer(method);
        if !FORWARDED.contains(&method) {
            return empty;
        }
        let Some(uri) = params.pointer("/textDocument/uri").and_then(Value::as_str) else { return empty };
        let checksum = params.get("checksum").and_then(Value::as_str).unwrap_or_default();
        let request = params.get("request").cloned().unwrap_or(Value::Null);
        let Some(encoding) = roslyn.initialized_gen(generation).map(|run| run.caps.read().encoding) else {
            return empty;
        };
        let instance = (roslyn.id, generation);
        let forward = self.razor_html_request(instance, encoding, uri, checksum, method, request);
        match self.runtime.block_on(async { tokio::time::timeout(FORWARD_BUDGET, forward).await }) {
            Ok(Some(answer)) => answer,
            Ok(None) => empty,
            Err(_) => {
                tracing::debug!("{HTML_SERVER}: {method} for {uri} took longer than {FORWARD_BUDGET:?}");
                empty
            }
        }
    }

    async fn razor_html_request(
        &self,
        roslyn: (ServerId, u64),
        encoding: Encoding,
        uri: &str,
        checksum: &str,
        method: &str,
        mut request: Value,
    ) -> Option<Value> {
        let path = uri_to_path(uri)?;
        let projection = self.razor.docs.lock().get(&path).cloned()?;
        let text = projection.text(roslyn, checksum).await?;
        let host = self.razor_html_server(&path)?;
        let run = host.wait_ready(FORWARD_BUDGET).await?;
        let virtual_uri = virtual_uri(&path);
        let html_encoding = run.caps.read().encoding;
        let text = DocText::new(&text);
        if let Some(document) = request.get_mut("textDocument").filter(|d| d.is_object()) {
            document["uri"] = json!(virtual_uri);
        }
        if encoding != html_encoding {
            convert_positions(&mut request, &text, encoding, html_encoding);
        }
        let mut sent = std::pin::pin!(run.peer.request::<_, Value>(method, request, None));
        let first = {
            let _dispatch = self.razor.dispatch.lock();
            // Checked again: the HTML may have changed, or the document closed, meanwhile.
            self.send_razor_html(&projection, &host, &run, &virtual_uri, roslyn, checksum)?;
            // The first poll writes the request, right behind the update it needs; the answer
            // is awaited below, which polls it again.
            sent.as_mut().poll(&mut Context::from_waker(Waker::noop()))
        };
        let answer = match first {
            Poll::Ready(answer) => answer,
            Poll::Pending => sent.await,
        };
        let mut answer = match answer {
            Ok(answer) => answer,
            Err(e) => {
                tracing::debug!("{HTML_SERVER}: {method} for {}: {e}", path.display());
                return None;
            }
        };
        if encoding != html_encoding {
            convert_positions(&mut answer, &text, html_encoding, encoding);
        }
        rename_uri(&mut answer, &virtual_uri, uri);
        Some(answer)
    }

    /// The HTML server for the Razor document at `path`, started if it isn't running.
    fn razor_html_server(&self, path: &Path) -> Option<Arc<Server>> {
        if !self.may_serve(path) {
            return None;
        }
        let html = LanguageId::new("html");
        let cfg = self.language_servers(&html).into_iter().find(|c| c.name == HTML_SERVER)?;
        let server = self.server_for(&cfg, &html, path);
        self.ensure_started(&server);
        Some(server)
    }

    /// Opens the HTML with `checksum` of `projection` on `host`'s instance `run`, or brings the
    /// virtual document up to date there; `None` when that HTML is no longer the document's.
    fn send_razor_html(
        &self,
        projection: &Projection,
        host: &Arc<Server>,
        run: &Running,
        virtual_uri: &str,
        roslyn: (ServerId, u64),
        checksum: &str,
    ) -> Option<()> {
        let mut html = projection.html.lock();
        if html.opens == 0 || html.roslyn != Some(roslyn) || html.checksum != checksum {
            return None;
        }
        let html = &mut *html;
        let current = html.sent.as_ref().filter(|s| s.host.id == host.id && s.generation == run.generation);
        match current.map(|sent| sent.roslyn == roslyn && sent.checksum == checksum) {
            None => {
                let params = json!({
                    "textDocument": { "uri": virtual_uri, "languageId": "html", "version": 1, "text": html.text }
                });
                run.peer.notify("textDocument/didOpen", params).ok()?;
                html.sent = Some(Sent {
                    host: host.clone(),
                    generation: run.generation,
                    version: 1,
                    roslyn,
                    checksum: checksum.to_owned(),
                });
            }
            Some(false) => {
                let sent = html.sent.as_mut()?;
                sent.version += 1;
                sent.roslyn = roslyn;
                sent.checksum = checksum.to_owned();
                let params = json!({
                    "textDocument": { "uri": virtual_uri, "version": sent.version },
                    "contentChanges": [{ "text": html.text }]
                });
                run.peer.notify("textDocument/didChange", params).ok()?;
            }
            Some(true) => {}
        }
        Some(())
    }

    /// A Razor document closed (one of its opens): once nothing holds it, Roslyn forgets its
    /// HTML, and the HTML server its virtual document.
    pub(crate) fn close_razor_document(&self, uri: &str, servers: &[Arc<Server>]) {
        let Some(path) = uri_to_path(uri) else { return };
        let roslyns: Vec<_> = servers.iter().filter(|s| s.name == ROSLYN).filter_map(|s| s.running()).collect();
        let fenced = !roslyns.is_empty();
        let mut closes: Vec<Pin<Box<dyn Future<Output = ()> + Send>>> = Vec::new();
        {
            // After any request already written for it, and before a reopen's `didOpen`.
            let _dispatch = self.razor.dispatch.lock();
            let sent = {
                let mut docs = self.razor.docs.lock();
                let Some(projection) = docs.get(&path).cloned() else { return };
                let mut html = projection.html.lock();
                html.opens = html.opens.saturating_sub(1);
                if html.opens > 0 {
                    return;
                }
                docs.remove(&path);
                if fenced {
                    *self.razor.closing.lock().entry(path.clone()).or_default() += 1;
                }
                let sent = html.sent.take();
                drop(html);
                // Requests waiting for this document's HTML give up.
                projection.changed.send_modify(|n| *n += 1);
                sent
            };
            if let Some(sent) = sent
                && let Some(run) = sent.host.running_gen(sent.generation)
                && let Err(e) =
                    run.peer.notify("textDocument/didClose", json!({ "textDocument": { "uri": virtual_uri(&path) } }))
            {
                tracing::debug!("{HTML_SERVER}: didClose: {e}");
            }
            // Requests, as Razor's cohosting has no document notifications, written here: before a
            // reopen's `didOpen` (see `open_razor_document`). Their answers are awaited below.
            for run in roslyns {
                let uri = uri.to_owned();
                let mut close: Pin<Box<dyn Future<Output = ()> + Send>> = Box::pin(async move {
                    let params = json!({ "uri": uri });
                    if let Err(e) = run.peer.request::<_, Value>("razor/documentClosed", params, None).await {
                        tracing::debug!("{ROSLYN}: razor/documentClosed: {e}");
                    }
                });
                if close.as_mut().poll(&mut Context::from_waker(Waker::noop())).is_pending() {
                    closes.push(close);
                }
            }
        }
        if !fenced {
            return;
        }
        let mgr = self.me.clone();
        // Once Roslyn has answered, its updates for the document are for a later open.
        self.runtime.spawn(async move {
            for close in closes {
                close.await;
            }
            if let Some(mgr) = mgr.upgrade() {
                let mut closing = mgr.razor.closing.lock();
                if let Some(n) = closing.get_mut(&path) {
                    *n -= 1;
                    if *n == 0 {
                        closing.remove(&path);
                    }
                }
            }
        });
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
    fn converts_positions_between_encodings_but_not_opaque_data() {
        let text = DocText::new("<p>😀<b>x</b></p>\n<i>é</i>");
        let mut request = json!({
            "position": { "line": 0, "character": 5 },
            "data": { "line": 0, "character": 5 }
        });
        convert_positions(&mut request, &text, Encoding::Utf16, Encoding::Utf8);
        assert_eq!(request["position"], json!({ "line": 0, "character": 7 }));
        assert_eq!(request["data"], json!({ "line": 0, "character": 5 }));
        let mut answer =
            json!([{ "range": { "start": { "line": 1, "character": 3 }, "end": { "line": 1, "character": 5 } } }]);
        convert_positions(&mut answer, &text, Encoding::Utf8, Encoding::Utf16);
        assert_eq!(answer[0]["range"]["start"], json!({ "line": 1, "character": 3 }));
        assert_eq!(answer[0]["range"]["end"], json!({ "line": 1, "character": 4 }));
    }

    #[test]
    fn requests_wait_for_their_html_and_give_up_on_html_that_changed() {
        let projection = Projection::new();
        let roslyn = (ServerId::next(), 1);
        let state = |checksum: &str| match projection.check(roslyn, checksum) {
            Wait::Ready(text) => text,
            Wait::Pending => "pending".into(),
            Wait::Gone => "gone".into(),
        };
        // Not open: nothing to wait for.
        assert_eq!(state("a"), "gone");
        projection.html.lock().opens = 1;
        assert_eq!(state("a"), "pending");
        {
            let mut html = projection.html.lock();
            html.roslyn = Some(roslyn);
            html.checksum = "b".into();
            html.text = "<b>".into();
            html.superseded = VecDeque::from(["a".to_owned()]);
        }
        assert_eq!(state("b"), "<b>");
        assert_eq!(state("a"), "gone");
        // A checksum not seen yet: its update is still on its way.
        assert_eq!(state("c"), "pending");
        // A newer instance replaced the one that asks.
        projection.html.lock().roslyn = Some((roslyn.0, 2));
        assert_eq!(state("b"), "gone");
    }

    #[test]
    fn virtual_documents_sit_next_to_their_razor_document() {
        let path = if cfg!(windows) {
            PathBuf::from(r"C:\p\Views\Index.cshtml")
        } else {
            PathBuf::from("/p/Views/Index.cshtml")
        };
        let uri = virtual_uri(&path);
        assert!(uri.starts_with("file:///") && uri.ends_with("Index.cshtml__virtual.html?razor"));
        // Not the URI of a real file of that name, nor of one with the query in its name.
        let real = path.with_file_name("Index.cshtml__virtual.html");
        assert_ne!(uri, path_to_uri_string(&real));
        assert_ne!(uri, path_to_uri_string(&path.with_file_name("Index.cshtml__virtual.html?razor")));
        // Reserved, open or not; a real file of that name isn't.
        assert!(is_projection_uri(&uri));
        assert!(!is_projection_uri(&path_to_uri_string(&real)));
        assert!(!is_projection_uri(&path_to_uri_string(&path.with_file_name("Index.cshtml__virtual.html?razor"))));
    }
}
