use crate::common;

use ide_core::{Diagnostic, DocId, IdeEvent, Pos, Range, RequestId, Severity};
use ide_host::ops::scoped_fix::{ScopedFixOutcome, ScopedFixProgress, ScopedFixScope};
use ide_host::ops::{Channel, doc, lsp, scoped_fix};
use ide_host::{Host, HostConfig};
use ide_workspace::SettingsScope;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

const SERVER: &str = "vscode-html-language-server";

const FAKE_SERVER: &str = r#"#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
let buf = Buffer.alloc(0);
const docs = new Map();
let workspaceRoot = null;

function send(msg) {
  const s = JSON.stringify(msg);
  process.stdout.write(`Content-Length: ${Buffer.byteLength(s)}\r\n\r\n${s}`);
}
function reply(id, result) { send({ jsonrpc: "2.0", id, result }); }
function uriToPath(uri) { return decodeURIComponent(new URL(uri).pathname); }
function pathToUri(p) { return "file://" + p.split(path.sep).join("/"); }
function posAt(text, offset) {
  const before = text.slice(0, offset);
  const lines = before.split("\n");
  return { line: lines.length - 1, character: lines[lines.length - 1].length };
}
function findToken(text, token) {
  const out = [];
  let at = 0;
  for (;;) {
    const i = text.indexOf(token, at);
    if (i < 0) return out;
    out.push({ start: i, end: i + token.length });
    at = i + token.length;
  }
}
function rangeOf(text, hit) { return { start: posAt(text, hit.start), end: posAt(text, hit.end) }; }
function textFor(uri) {
  if (docs.has(uri)) return docs.get(uri);
  const file = uriToPath(uri);
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
}
function diagsFor(uri) {
  const file = uriToPath(uri);
  const text = textFor(uri);
  const items = [];
  if (file.endsWith("One.html")) {
    for (const hit of findToken(text, "m_old")) {
      items.push({ range: rangeOf(text, hit), severity: 2, source: "mock", code: "naming.rule", message: "Naming rule violation: m_old" });
    }
  } else if (file.endsWith("ambiguous.html")) {
    for (const hit of findToken(text, "AMBIG")) {
      items.push({ range: rangeOf(text, hit), severity: 2, source: "mock", code: "rule.ambig", message: "Replace AMBIG" });
    }
  } else {
    for (const hit of findToken(text, "BAD")) {
      items.push({ range: rangeOf(text, hit), severity: 2, source: "mock", code: "rule.bad", message: "Replace BAD" });
    }
  }
  return items;
}
function cmp(a, b) { return a.line - b.line || a.character - b.character; }
function overlaps(a, b) { return cmp(a.start, b.end) <= 0 && cmp(b.start, a.end) <= 0; }
function actionsFor(uri, diag) {
  const base = { kind: "quickfix", diagnostics: [diag] };
  if (diag.code === "rule.ambig") {
    return [
      { ...base, title: "Replace AMBIG", isPreferred: true, data: { uri, range: diag.range, newText: "A" } },
      { ...base, title: "Replace AMBIG", isPreferred: false, data: { uri, range: diag.range, newText: "B" } },
    ];
  }
  const title = diag.code === "naming.rule" ? "Fix name violation: m_old" : "Replace BAD";
  const newText = diag.code === "naming.rule" ? "m_new" : "GOOD";
  return [{ ...base, title, isPreferred: true, data: { uri, range: diag.range, newText, forceVersion: uriToPath(uri).endsWith("fail.html") } }];
}
function wordAt(text, pos) {
  let offset = 0;
  const lines = text.split("\n");
  for (let i = 0; i < pos.line && i < lines.length; i++) offset += lines[i].length + 1;
  offset += pos.character;
  const isWord = (c) => /[A-Za-z0-9_]/.test(c);
  let start = offset, end = offset;
  while (start > 0 && isWord(text[start - 1])) start--;
  while (end < text.length && isWord(text[end])) end++;
  return { start, end, word: text.slice(start, end) };
}
function walkHtml(dir, out) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name === ".git") continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkHtml(p, out);
    else if (e.name.endsWith(".html")) out.push(p);
  }
}
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const end = buf.indexOf("\r\n\r\n");
    if (end < 0) return;
    const n = Number(/Content-Length: (\d+)/i.exec(buf.subarray(0, end).toString())[1]);
    if (buf.length < end + 4 + n) return;
    const text = buf.subarray(end + 4, end + 4 + n).toString();
    buf = buf.subarray(end + 4 + n);
    const m = JSON.parse(text);
    if (m.method === "exit") process.exit(0);
    if (m.id === undefined || !m.method) {
      if (m.method === "textDocument/didOpen") docs.set(m.params.textDocument.uri, m.params.textDocument.text);
      if (m.method === "textDocument/didChange") {
        const changes = m.params.contentChanges;
        docs.set(m.params.textDocument.uri, changes[changes.length - 1].text);
      }
      if (m.method === "textDocument/didClose") docs.delete(m.params.textDocument.uri);
      continue;
    }
    if (m.method === "initialize") {
      const rootUri = m.params.rootUri || (m.params.workspaceFolders && m.params.workspaceFolders[0] && m.params.workspaceFolders[0].uri);
      if (rootUri) workspaceRoot = uriToPath(rootUri);
      reply(m.id, { capabilities: {
        textDocumentSync: 1,
        diagnosticProvider: { interFileDependencies: false, workspaceDiagnostics: false },
        codeActionProvider: { codeActionKinds: ["quickfix"], resolveProvider: true },
        renameProvider: { prepareProvider: true },
      } });
    } else if (m.method === "shutdown") {
      reply(m.id, null);
    } else if (m.method === "textDocument/diagnostic") {
      reply(m.id, { kind: "full", items: diagsFor(m.params.textDocument.uri) });
    } else if (m.method === "textDocument/codeAction") {
      const uri = m.params.textDocument.uri;
      const range = m.params.range;
      const actions = [];
      for (const diag of diagsFor(uri)) if (overlaps(diag.range, range)) actions.push(...actionsFor(uri, diag));
      reply(m.id, actions);
    } else if (m.method === "codeAction/resolve") {
      const action = m.params;
      const data = action.data;
      const edit = data.forceVersion
        ? { documentChanges: [{ textDocument: { uri: data.uri, version: 999 }, edits: [{ range: data.range, newText: data.newText }] }] }
        : { changes: { [data.uri]: [{ range: data.range, newText: data.newText }] } };
      reply(m.id, { ...action, edit });
    } else if (m.method === "textDocument/prepareRename") {
      const text = textFor(m.params.textDocument.uri);
      const at = wordAt(text, m.params.position);
      if (!at.word) reply(m.id, null);
      else reply(m.id, { range: rangeOf(text, at), placeholder: at.word });
    } else if (m.method === "textDocument/rename") {
      const uri = m.params.textDocument.uri;
      const text = textFor(uri);
      const at = wordAt(text, m.params.position);
      const oldName = at.word;
      if (!oldName) { reply(m.id, null); continue; }
      const root = workspaceRoot || path.dirname(uriToPath(uri));
      const files = [];
      walkHtml(root, files);
      const re = new RegExp("\\b" + oldName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\b", "g");
      const changes = {};
      for (const file of files) {
        const source = fs.readFileSync(file, "utf8");
        const edits = [];
        for (const hit of findToken(source, oldName)) {
          edits.push({ range: rangeOf(source, hit), newText: m.params.newName });
        }
        if (edits.length) changes[pathToUri(file)] = edits;
      }
      reply(m.id, { changes });
    } else {
      reply(m.id, null);
    }
  }
});
"#;

struct Fixture {
    _tmp: tempfile::TempDir,
    root: PathBuf,
    host: Arc<Host>,
    events: Arc<Mutex<Vec<IdeEvent>>>,
}

fn write(path: &Path, text: &str) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
}

impl Fixture {
    async fn new() -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let root = base.join("app");
        let server = root.join("node_modules/.bin").join(SERVER);
        write(&server, FAKE_SERVER);
        std::fs::set_permissions(&server, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        let events: Arc<Mutex<Vec<IdeEvent>>> = Arc::default();
        let sink = events.clone();
        let host = Arc::new(Host::new(HostConfig {
            sink_for: Box::new(move |_| {
                let sink = sink.clone();
                Arc::new(move |event| sink.lock().unwrap().push(event))
            }),
            ..common::host_config(&base.join("host"))
        }));
        host.global_settings
            .set(
                SettingsScope::Global,
                &format!("languageServers.{SERVER}.command"),
                serde_json::json!(format!("node_modules/.bin/{SERVER}")),
            )
            .unwrap();
        host.set_project_trust(&root, true, false).await.unwrap();
        host.open_project("main", &root).unwrap();
        Self { _tmp: tmp, root, host, events }
    }

    fn file(&self, name: &str) -> PathBuf {
        self.root.join(name)
    }

    async fn open(&self, name: &str) -> DocId {
        doc::doc_open(&self.host, "main", self.file(name)).await.unwrap().id
    }

    fn applied_ids(&self) -> Vec<u32> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .filter_map(|event| match event {
                IdeEvent::WorkspaceEditApplied { id, .. } => Some(*id),
                _ => None,
            })
            .collect()
    }
}

fn token_range(text: &str, token: &str) -> Range {
    let at = text.find(token).unwrap();
    let before = &text[..at];
    let line = before.matches('\n').count() as u32;
    let col = before.rsplit('\n').next().unwrap().encode_utf16().count() as u32;
    Range::new(Pos::new(line, col), Pos::new(line, col + token.encode_utf16().count() as u32))
}

fn trigger_diag(code: &str, message: &str, range: Range) -> Diagnostic {
    Diagnostic {
        range,
        severity: Severity::Warning,
        message: message.into(),
        source: Some("mock".into()),
        code: Some(code.into()),
        unnecessary: false,
        deprecated: false,
        server: Some(SERVER.into()),
    }
}

async fn trigger_action(f: &Fixture, doc: DocId, range: Range, title: &str) -> ide_lsp::types::CodeAction {
    let actions = lsp::lsp_code_actions(&f.host, "main", doc, range, vec![]).await.unwrap();
    let found = actions.iter().find(|a| a.title == title).cloned();
    found.unwrap_or_else(|| panic!("No action '{title}' in {actions:?}"))
}

fn progress_channel() -> (Arc<Mutex<Vec<ScopedFixProgress>>>, Channel<ScopedFixProgress>) {
    let progress = Arc::new(Mutex::new(Vec::new()));
    let seen = progress.clone();
    (progress, Channel::new(move |item| seen.lock().unwrap().push(item)))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn scoped_fix_applies_all_matches_in_one_file_and_undoes_once() {
    let f = Fixture::new().await;
    let path = f.file("a.html");
    write(&path, "BAD one\nBAD two\n");
    let doc = f.open("a.html").await;
    let range = token_range("BAD one\nBAD two\n", "BAD");
    let action = trigger_action(&f, doc, range, "Replace BAD").await;
    let diag = trigger_diag("rule.bad", "Replace BAD", range);
    let (_, progress) = progress_channel();
    let outcome = scoped_fix::lsp_scoped_fix(
        &f.host,
        "main",
        RequestId(1),
        doc,
        diag,
        action,
        ScopedFixScope::File { path: path.clone().into() },
        progress,
    )
    .await
    .unwrap();
    assert!(matches!(outcome, ScopedFixOutcome::Applied { fixed: 2, skipped: 0, files_changed: 1 }));
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "GOOD one\nGOOD two\n");
    let ids = f.applied_ids();
    assert_eq!(ids.len(), 1);
    lsp::undo_workspace_edit(&f.host, "main", ids[0]).await.unwrap();
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "BAD one\nBAD two\n");
    f.host.clear_workspace_edit_history_on_exit();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn project_scope_fixes_multiple_files_and_undo_restores_all() {
    let f = Fixture::new().await;
    write(&f.file("a.html"), "BAD a\n");
    write(&f.file("sub/b.html"), "BAD b\n");
    let doc = f.open("a.html").await;
    let range = token_range("BAD a\n", "BAD");
    let action = trigger_action(&f, doc, range, "Replace BAD").await;
    let diag = trigger_diag("rule.bad", "Replace BAD", range);
    let (_, progress) = progress_channel();
    let outcome =
        scoped_fix::lsp_scoped_fix(&f.host, "main", RequestId(1), doc, diag, action, ScopedFixScope::Project, progress)
            .await
            .unwrap();
    assert!(matches!(outcome, ScopedFixOutcome::Applied { fixed: 2, skipped: 0, files_changed: 2 }));
    assert_eq!(std::fs::read_to_string(f.file("a.html")).unwrap(), "GOOD a\n");
    assert_eq!(std::fs::read_to_string(f.file("sub/b.html")).unwrap(), "GOOD b\n");
    let ids = f.applied_ids();
    assert_eq!(ids.len(), 1);
    lsp::undo_workspace_edit(&f.host, "main", ids[0]).await.unwrap();
    assert_eq!(std::fs::read_to_string(f.file("a.html")).unwrap(), "BAD a\n");
    assert_eq!(std::fs::read_to_string(f.file("sub/b.html")).unwrap(), "BAD b\n");
    f.host.clear_workspace_edit_history_on_exit();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn failed_edit_rolls_back_the_whole_scope() {
    let f = Fixture::new().await;
    write(&f.file("a.html"), "BAD a\n");
    write(&f.file("fail.html"), "BAD fail\n");
    let doc = f.open("a.html").await;
    let range = token_range("BAD a\n", "BAD");
    let action = trigger_action(&f, doc, range, "Replace BAD").await;
    let diag = trigger_diag("rule.bad", "Replace BAD", range);
    let (_, progress) = progress_channel();
    let result =
        scoped_fix::lsp_scoped_fix(&f.host, "main", RequestId(1), doc, diag, action, ScopedFixScope::Project, progress)
            .await;
    assert!(result.is_err());
    assert_eq!(std::fs::read_to_string(f.file("a.html")).unwrap(), "BAD a\n");
    assert_eq!(std::fs::read_to_string(f.file("fail.html")).unwrap(), "BAD fail\n");
    assert!(f.applied_ids().is_empty());
    f.host.clear_workspace_edit_history_on_exit();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ambiguous_actions_are_skipped_not_guessed() {
    let f = Fixture::new().await;
    let path = f.file("ambiguous.html");
    write(&path, "AMBIG\n");
    let doc = f.open("ambiguous.html").await;
    let range = token_range("AMBIG\n", "AMBIG");
    let action = trigger_action(&f, doc, range, "Replace AMBIG").await;
    let diag = trigger_diag("rule.ambig", "Replace AMBIG", range);
    let (_, progress) = progress_channel();
    let outcome = scoped_fix::lsp_scoped_fix(
        &f.host,
        "main",
        RequestId(1),
        doc,
        diag,
        action,
        ScopedFixScope::File { path: path.clone().into() },
        progress,
    )
    .await
    .unwrap();
    assert!(matches!(outcome, ScopedFixOutcome::Applied { fixed: 0, skipped: 1, files_changed: 0 }));
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "AMBIG\n");
    assert!(f.applied_ids().is_empty());
    f.host.clear_workspace_edit_history_on_exit();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn naming_fix_returns_rename_candidates_then_renames_references_in_one_undo() {
    let f = Fixture::new().await;
    write(&f.file("One.html"), "m_old\n");
    write(&f.file("Two.html"), "m_old\n");
    let doc = f.open("One.html").await;
    let range = token_range("m_old\n", "m_old");
    let action = trigger_action(&f, doc, range, "Fix name violation: m_old").await;
    let diag = trigger_diag("naming.rule", "Naming rule violation: m_old", range);
    let (_, progress) = progress_channel();
    let outcome =
        scoped_fix::lsp_scoped_fix(&f.host, "main", RequestId(1), doc, diag, action, ScopedFixScope::Project, progress)
            .await
            .unwrap();
    let candidates = match outcome {
        ScopedFixOutcome::Rename { mut candidates, .. } => {
            assert_eq!(candidates.len(), 1);
            candidates.pop().unwrap()
        }
        other => panic!("expected rename candidates, got {other:?}"),
    };
    assert_eq!(candidates.old_name, "m_old");
    assert_eq!(candidates.new_name, "m_new");
    assert_eq!(std::fs::read_to_string(f.file("One.html")).unwrap(), "m_old\n");
    assert_eq!(std::fs::read_to_string(f.file("Two.html")).unwrap(), "m_old\n");

    let (_, progress) = progress_channel();
    let outcome =
        scoped_fix::lsp_scoped_fix_renames(&f.host, "main", RequestId(2), vec![candidates], progress).await.unwrap();
    assert!(matches!(outcome, ScopedFixOutcome::Applied { fixed: 1, skipped: 0, files_changed: 2 }), "{outcome:?}");
    assert_eq!(std::fs::read_to_string(f.file("One.html")).unwrap(), "m_new\n");
    assert_eq!(std::fs::read_to_string(f.file("Two.html")).unwrap(), "m_new\n");
    let ids = f.applied_ids();
    assert_eq!(ids.len(), 1);
    lsp::undo_workspace_edit(&f.host, "main", ids[0]).await.unwrap();
    assert_eq!(std::fs::read_to_string(f.file("One.html")).unwrap(), "m_old\n");
    assert_eq!(std::fs::read_to_string(f.file("Two.html")).unwrap(), "m_old\n");
    f.host.clear_workspace_edit_history_on_exit();
}
