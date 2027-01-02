//! Files edited without a project are trusted one by one. The fake tools next to them are Node
//! scripts that record being started and what they receive.

use crate::common;

use ide_core::error::ErrorKind;
use ide_core::{ChangeSet, DocId, IdeEvent, IdeResult, TextChange, TextEdit};
use ide_host::{Host, HostConfig, catalogue::TrustClass, ops, trust::TrustStore};
use ide_lsp::types::FormatOptions;
use ide_workspace::SettingsScope;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const SERVER: &str = "vscode-html-language-server";
/// Answers requests and appends every message it receives to `<itself>.log`.
const FAKE_SERVER: &str = r#"#!/usr/bin/env node
const fs = require("fs");
const log = (s) => fs.appendFileSync(__filename + ".log", s + "\n");
log("started");
let buf = Buffer.alloc(0);
process.stdin.on("data", (d) => {
  buf = Buffer.concat([buf, d]);
  for (;;) {
    const end = buf.indexOf("\r\n\r\n");
    if (end < 0) return;
    const n = Number(/Content-Length: (\d+)/i.exec(buf.subarray(0, end).toString())[1]);
    if (buf.length < end + 4 + n) return;
    const text = buf.subarray(end + 4, end + 4 + n).toString();
    buf = buf.subarray(end + 4 + n);
    log(text);
    const m = JSON.parse(text);
    if (m.method === "exit") process.exit(0);
    if (m.id === undefined || !m.method) continue;
    const result = m.method === "initialize"
      ? { capabilities: { textDocumentSync: 1, hoverProvider: true } }
      : m.method === "textDocument/hover" ? { contents: "fake hover" } : null;
    const out = JSON.stringify({ jsonrpc: "2.0", id: m.id, result });
    process.stdout.write(`Content-Length: ${Buffer.byteLength(out)}\r\n\r\n${out}`);
  }
});
"#;
const FAKE_PRETTIER: &str = r#"const fs = require("fs"), path = require("path");
fs.writeFileSync(path.join(__dirname, "ran"), "");
const config = path.join(__dirname, "../../.prettierrc.js");
if (fs.existsSync(config)) require(config);
process.stdin.resume();
process.stdin.on("end", () => process.stdout.write("formatted\n"));
"#;

struct Fixture {
    _tmp: tempfile::TempDir,
    base: PathBuf,
    dir: PathBuf,
    host: Arc<Host>,
    events: Arc<Mutex<Vec<IdeEvent>>>,
}

fn write(path: &Path, text: &str) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
}

/// `dir` with `page.html`, `other.html` and the fake tools a project would bring.
fn tools_beside(dir: &Path) {
    write(&dir.join("page.html"), "<p>page</p>\n");
    write(&dir.join("other.html"), "<p>secret</p>\n");
    let server = dir.join("node_modules/.bin").join(SERVER);
    write(&server, FAKE_SERVER);
    std::fs::set_permissions(&server, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    write(&dir.join("node_modules/prettier/package.json"), r#"{"name":"prettier","bin":"cli.js"}"#);
    write(&dir.join("node_modules/prettier/cli.js"), FAKE_PRETTIER);
    write(&dir.join(".prettierrc.js"), "require('fs').writeFileSync(__filename + '.ran', '');module.exports = {};\n");
}

fn load_host(base: &Path) -> (Arc<Host>, Arc<Mutex<Vec<IdeEvent>>>) {
    let events: Arc<Mutex<Vec<IdeEvent>>> = Arc::default();
    let sink = events.clone();
    let host = Arc::new(Host::new(HostConfig {
        sink_for: Box::new(move |_| {
            let sink = sink.clone();
            Arc::new(move |event| sink.lock().unwrap().push(event))
        }),
        ..common::host_config(&base.join("app"))
    }));
    (host, events)
}

impl Fixture {
    fn new() -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let base = dunce::canonicalize(tmp.path()).unwrap();
        let dir = base.join("loose");
        tools_beside(&dir);
        let (host, events) = load_host(&base);
        let set = |key: &str, value| host.global_settings.set(SettingsScope::Global, key, value).unwrap();
        set(&format!("languageServers.{SERVER}.command"), serde_json::json!(format!("node_modules/.bin/{SERVER}")));
        Self { _tmp: tmp, base, dir, host, events }
    }

    fn file(&self, name: &str) -> PathBuf {
        self.dir.join(name)
    }

    async fn open(&self, path: &Path) -> DocId {
        self.host.open_light("main", path).unwrap();
        ops::doc::doc_open(&self.host, "main", path.to_path_buf()).await.unwrap().id
    }

    async fn trust(&self, path: &Path, trusted: bool, folder: bool) {
        ops::project::file_trust_set(&self.host, path.to_path_buf(), trusted, folder).await.unwrap();
    }

    fn trusted(&self, path: &Path) -> bool {
        ops::project::file_trust_status(&self.host, path.to_path_buf())
    }

    async fn format(&self, doc: DocId) -> IdeResult<Vec<TextEdit>> {
        let options = FormatOptions {
            tab_size: 2,
            insert_spaces: true,
            on_save: false,
            tool: None,
            lsp_only: false,
            indent_chosen: false,
        };
        ops::lsp::lsp_format(&self.host, "main", doc, None, options).await
    }

    /// Whether the window may call a command of class `trusted_file` for `doc`, as the IPC gates ask.
    fn allowed(&self, doc: DocId) -> bool {
        self.host.authorize_call("main", TrustClass::TrustedFile, &serde_json::json!({ "doc": doc })).is_ok()
    }

    /// Everything the fake language server of `dir` received, empty when it never ran.
    fn server_log(&self, dir: &Path) -> String {
        std::fs::read_to_string(dir.join("node_modules/.bin").join(format!("{SERVER}.log"))).unwrap_or_default()
    }

    async fn server_received(&self, dir: &Path, text: &str) {
        let deadline = Instant::now() + Duration::from_secs(30);
        while !self.server_log(dir).contains(text) {
            assert!(Instant::now() < deadline, "no {text:?} in {}", self.server_log(dir));
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    /// Nothing from `dir` has run.
    async fn nothing_ran(&self, dir: &Path) {
        // A process started by mistake gets the time to leave its mark.
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert_eq!(self.server_log(dir), "", "the language server ran");
        assert!(!dir.join("node_modules/prettier/ran").exists(), "Prettier ran");
        assert!(!dir.join(".prettierrc.js.ran").exists(), "the Prettier configuration ran");
        assert!(self.host.project("main").unwrap().lsp.servers().is_empty(), "a language server is listed");
    }

    async fn refused(&self, doc: DocId) {
        assert!(!self.allowed(doc));
        let error = self.format(doc).await.unwrap_err();
        assert_eq!(error.kind, ErrorKind::Unavailable);
        assert!(error.message.contains("Restricted Mode"), "{}", error.message);
        assert_eq!(self.host.project("main").unwrap().lsp.document_servers(doc), []);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_untrusted_file_runs_no_server_formatter_or_configuration() {
    let f = Fixture::new();
    let doc = f.open(&f.file("page.html")).await;
    assert!(!f.trusted(&f.file("page.html")));
    f.refused(doc).await;
    let lsp = &f.host.project("main").unwrap().lsp;
    assert!(lsp.hover(doc, Default::default(), Default::default()).await.is_err());
    // Not through settings that prefer a formatter or name it either.
    f.host.global_settings.set(SettingsScope::Global, "languages.prettier.prefer", serde_json::json!(true)).unwrap();
    f.refused(doc).await;
    f.nothing_ran(&f.dir).await;
    f.host.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn trusting_an_open_file_starts_its_server_and_formatter_without_reopening() {
    let f = Fixture::new();
    let (page, other) = (f.open(&f.file("page.html")).await, f.open(&f.file("other.html")).await);
    f.trust(&f.file("page.html"), true, false).await;
    assert!(f.events.lock().unwrap().iter().any(|e| matches!(e, IdeEvent::FileTrustChanged)));

    f.server_received(&f.dir, "<p>page</p>").await;
    let hover = ops::lsp::lsp_hover(&f.host, "main", ide_core::RequestId(1), page, Default::default()).await.unwrap();
    assert!(serde_json::to_string(&hover).unwrap().contains("fake hover"));
    let edits = f.format(page).await.unwrap();
    assert!(edits.iter().any(|e| e.new_text.contains("formatted")), "{edits:?}");
    assert!(f.dir.join(".prettierrc.js.ran").exists(), "the fakes run once trusted, so their silence above counts");

    // The server works on the file, not on the folder as a project.
    let log = f.server_log(&f.dir);
    let initialize = log.lines().find(|l| l.contains(r#""method":"initialize""#)).unwrap();
    let initialize: serde_json::Value = serde_json::from_str(initialize).unwrap();
    assert!(initialize["params"]["rootUri"].is_null() && initialize["params"]["workspaceFolders"].is_null());

    // Neither the folder nor the sibling open in the same window gained anything.
    assert!(!f.host.trust.trusted(&f.dir).unwrap());
    assert!(!f.host.project("main").unwrap().is_trusted());
    assert!(!f.trusted(&f.file("other.html")));
    f.refused(other).await;
    let edit = ChangeSet { changes: vec![TextChange { from: 0, to: 0, insert: "more ".into() }] };
    let version = f.host.project("main").unwrap().documents.version(other).unwrap();
    ops::doc::doc_edit(&f.host, "main", other, version, edit).await.unwrap();
    ops::doc::doc_save(&f.host, "main", other).await.unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!f.server_log(&f.dir).contains("secret"), "the untrusted file reached the server");
    f.host.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_trusted_file_of_another_folder_uses_the_tools_of_its_own_folder() {
    let f = Fixture::new();
    let second = f.base.join("second");
    tools_beside(&second);
    f.open(&f.file("page.html")).await;
    let doc = f.open(&second.join("page.html")).await;
    f.trust(&second.join("page.html"), true, false).await;
    f.server_received(&second, "<p>page</p>").await;
    f.format(doc).await.unwrap();
    assert!(second.join("node_modules/prettier/ran").exists());
    assert_eq!(f.server_log(&f.dir), "");
    assert!(!f.dir.join("node_modules/prettier/ran").exists());
    f.host.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn removing_the_trust_takes_the_server_off_the_open_file() {
    let f = Fixture::new();
    let (page, other) = (f.open(&f.file("page.html")).await, f.open(&f.file("other.html")).await);
    f.trust(&f.file("page.html"), true, false).await;
    f.trust(&f.file("other.html"), true, false).await;
    f.server_received(&f.dir, "secret").await;

    f.trust(&f.file("other.html"), false, false).await;
    f.refused(other).await;
    f.server_received(&f.dir, r#""method":"textDocument/didClose""#).await;
    assert!(f.allowed(page), "the other file keeps its server");
    assert_eq!(f.host.project("main").unwrap().lsp.servers().len(), 1);

    f.trust(&f.file("page.html"), false, false).await;
    f.refused(page).await;
    assert!(f.host.project("main").unwrap().lsp.servers().is_empty(), "the last file's server stops");
    f.host.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn trusting_the_folder_covers_its_files_until_the_location_is_removed() {
    let f = Fixture::new();
    let (page, other) = (f.open(&f.file("page.html")).await, f.open(&f.file("other.html")).await);
    f.trust(&f.file("page.html"), true, true).await;
    let decisions = f.host.trust.decisions().unwrap();
    assert_eq!((decisions.locations, decisions.files), (vec![f.dir.clone()], vec![]));
    f.server_received(&f.dir, "secret").await;
    assert!(f.allowed(page) && f.allowed(other));
    assert!(!f.host.project("main").unwrap().is_trusted(), "the window itself stays restricted");

    ops::project::project_trust_remove_location(&f.host, f.dir.clone()).await.unwrap();
    f.refused(page).await;
    f.refused(other).await;
    f.host.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_nearest_project_decision_applies_to_the_files_in_it() {
    let f = Fixture::new();
    let page = f.open(&f.file("page.html")).await;
    f.host.set_project_trust(&f.dir, true, false).await.unwrap();
    assert!(f.allowed(page), "a file of a trusted project");
    assert!(f.host.authorize("main", TrustClass::Trusted).is_err(), "still no project in this window");

    // Restricted inside a trusted location: the restriction is nearer.
    f.host.set_project_trust(&f.dir, true, true).await.unwrap();
    f.host.set_project_trust(&f.dir, false, false).await.unwrap();
    f.refused(page).await;
    f.trust(&f.file("page.html"), true, false).await;
    assert!(f.allowed(page), "the decision about the file itself wins");
    f.trust(&f.file("page.html"), false, false).await;
    // Trusting the folder from the file's dialog replaces the restriction.
    f.trust(&f.file("page.html"), true, true).await;
    assert!(f.trusted(&f.file("other.html")));
    f.host.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn trust_survives_a_restart_and_older_data_loads() {
    let f = Fixture::new();
    f.trust(&f.file("page.html"), true, false).await;
    let (host, _) = load_host(&f.base);
    assert!(host.trust.file_trusted(&f.file("page.html")));
    assert!(!host.trust.file_trusted(&f.file("other.html")));
    host.open_light("main", &f.file("page.html")).unwrap();
    ops::doc::doc_open(&host, "main", f.file("page.html")).await.unwrap();
    f.server_received(&f.dir, "<p>page</p>").await;

    let older = f.base.join("older");
    write(
        &older.join("project-trust.json"),
        &serde_json::json!({ "projects": [f.base.join("p")], "locations": [], "restricted": [] }).to_string(),
    );
    let store = TrustStore::load(&older, &older);
    assert_eq!(store.decisions().unwrap().projects, [f.base.join("p")]);
    assert!(!store.file_trusted(&f.file("page.html")));
    store.decide_file(&f.file("page.html"), true, false).unwrap();
    let decisions = TrustStore::load(&older, &older).decisions().unwrap();
    assert_eq!((decisions.projects.len(), decisions.files), (1, vec![f.file("page.html")]));
    host.shutdown().await;
    f.host.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_symlink_is_trusted_with_its_target() {
    let f = Fixture::new();
    let trusted = f.base.join("trusted/page.html");
    write(&trusted, "<p>real</p>\n");
    f.trust(&trusted, true, false).await;
    // A link beside someone else's tools doesn't borrow the target's trust: tools look next to the link.
    let link = f.file("link.html");
    std::os::unix::fs::symlink(&trusted, &link).unwrap();
    let doc = f.open(&link).await;
    f.refused(doc).await;
    f.nothing_ran(&f.dir).await;

    f.trust(&link, true, false).await;
    assert!(f.trusted(&link));
    // Pointed at another file, the link is a different file.
    std::fs::remove_file(&link).unwrap();
    std::os::unix::fs::symlink(f.file("other.html"), &link).unwrap();
    assert!(!f.trusted(&link));
    std::fs::remove_file(&link).unwrap();
    assert!(!f.trusted(&link), "a file that is gone");
    f.host.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_linked_folder_does_not_lend_its_trust_to_the_tools_around_the_link() {
    let f = Fixture::new();
    let docs = f.base.join("trusted/docs");
    write(&docs.join("page.html"), "<p>real</p>\n");
    f.trust(&docs.join("page.html"), true, true).await;
    // `loose/` brings its own tools and links to the trusted folder.
    let alias = f.dir.join("docs");
    std::os::unix::fs::symlink(&docs, &alias).unwrap();
    let doc = f.open(&alias.join("page.html")).await;
    f.refused(doc).await;
    let untitled = ops::doc::doc_open_untitled(&f.host, "main", None).await.unwrap();
    ops::doc::doc_save_as(&f.host, "main", untitled.id, alias.join("new.html")).await.unwrap();
    f.refused(untitled.id).await;
    // Nor does a detour through the trusted folder.
    assert!(!f.trusted(&docs.join("../../loose/docs/page.html")));
    f.nothing_ran(&f.dir).await;

    // Trusting the folder as it is open covers the files in it, and nothing next to the link.
    f.trust(&alias.join("page.html"), true, true).await;
    assert!(f.allowed(doc) && f.allowed(untitled.id));
    assert!(!f.trusted(&f.file("page.html")));
    ops::project::project_trust_remove_location(&f.host, alias.clone()).await.unwrap();
    f.refused(doc).await;
    assert!(f.trusted(&docs.join("page.html")), "the folder itself keeps its trust");
    f.host.shutdown().await;
}

/// macOS's `/tmp` and `/var` are links: a file opened through them needs no second decision.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn links_in_the_root_folder_are_the_systems() {
    let f = Fixture::new();
    let page = f.file("page.html");
    f.trust(&page, true, false).await;
    for link in std::fs::read_dir("/").unwrap().flatten().map(|e| e.path()) {
        if let Ok(real) = dunce::canonicalize(&link)
            && link.is_symlink()
            && real.parent().is_some()
            && let Ok(rest) = page.strip_prefix(&real)
        {
            assert!(f.trusted(&link.join(rest)), "{}", link.join(rest).display());
        }
    }
    f.host.shutdown().await;
}

/// The launch arguments and the first configuration each fake jdtls got, by its folder.
const FAKE_JDTLS: &str = r#"#!/usr/bin/env node
const fs = require("fs");
fs.appendFileSync(__filename + ".log", JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2) }) + "\n");
process.stdin.on("data", (d) => fs.appendFileSync(__filename + ".log", String(d).replace(/\r?\n/g, " ") + "\n"));
"#;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_loose_java_file_shares_no_workspace_or_build_settings_with_other_folders() {
    let f = Fixture::new();
    let (first, second) = (f.base.join("first"), f.base.join("second"));
    for dir in [&first, &second] {
        write(&dir.join("Main.java"), "class Main {}\n");
    }
    let jdtls = f.base.join("bin/jdtls");
    write(&jdtls, FAKE_JDTLS);
    std::fs::set_permissions(&jdtls, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    let set = |key: &str, value| f.host.global_settings.set(SettingsScope::Global, key, value).unwrap();
    set("languageServers.jdtls.command", serde_json::json!(jdtls));
    for server in ["java-analyzer", "kmp-lsp"] {
        set(&format!("languageServers.{server}.enabled"), serde_json::json!(false));
    }
    // The first file's folder has its own Maven settings: offline.
    let light = f.host.open_light("main", &first.join("Main.java")).unwrap();
    ide_build::save_maven_offline(&light.build_cache_dir(), true).unwrap();
    for dir in [&first, &second] {
        f.open(&dir.join("Main.java")).await;
        f.trust(&dir.join("Main.java"), true, false).await;
    }
    f.host.set_project_trust(&second, true, false).await.unwrap();
    f.host.open_project("project", &second).unwrap();
    ops::doc::doc_open(&f.host, "project", second.join("Main.java")).await.unwrap();

    let log = || std::fs::read_to_string(f.base.join("bin/jdtls.log")).unwrap_or_default();
    let launches = || -> Vec<(PathBuf, String)> {
        log()
            .lines()
            .filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok())
            .filter_map(|l| {
                let args = l["args"].as_array()?;
                let data = args.iter().position(|a| a == "-data")?;
                Some((l["cwd"].as_str()?.into(), args[data + 1].as_str()?.to_owned()))
            })
            .collect()
    };
    let deadline = Instant::now() + Duration::from_secs(30);
    while launches().len() < 3 || log().matches("\"initialize\"").count() < 3 {
        assert!(Instant::now() < deadline, "{}", log());
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let of_second: Vec<String> = launches().into_iter().filter(|(cwd, _)| *cwd == second).map(|(_, d)| d).collect();
    assert_eq!(of_second.len(), 2);
    assert_ne!(of_second[0], of_second[1], "two jdtls would lock one Eclipse workspace");
    // Only the first folder's server is told to stay offline.
    assert_eq!(log().matches(r#""offline":{"enabled":true}"#).count(), 1);
    assert_eq!(log().matches(r#""offline":{"enabled":false}"#).count(), 2);
    f.host.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn plugins_take_the_folder_of_the_trusted_file_for_its_project() {
    let _providers = common::editor_providers_guard();
    let f = Fixture::new();
    let second = f.base.join("second/a.txt");
    write(&second, "value\nnext\nend");
    let plugins = Arc::new(
        ide_host::plugins::PluginHost::new(
            f.base.join("plugins"),
            Arc::new(|_: Option<&str>, _| {}),
            ide_plugin::Limits {
                edit_soft: Duration::from_secs(3),
                edit_hard: Duration::from_secs(5),
                ..Default::default()
            },
        )
        .unwrap(),
    );
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/language-features");
    plugins.install_from_dir(&fixture, &ide_host::plugins::Consent::all()).unwrap();
    ide_host::plugins::set_editor_providers(Some(&plugins));
    f.open(&f.file("page.html")).await;
    let doc = f.open(&second).await;
    f.trust(&second, true, false).await;
    let links = ops::lsp::lsp_document_links(&f.host, "main", doc).await;
    ide_host::plugins::set_editor_providers(None);
    assert_eq!(links.unwrap()[0].path.as_ref().unwrap().0, f.base.join("second/next.txt"));
    f.host.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_untitled_buffer_a_saved_one_and_a_renamed_file_start_untrusted() {
    let f = Fixture::new();
    let page = f.open(&f.file("page.html")).await;
    f.trust(&f.file("page.html"), true, false).await;
    f.server_received(&f.dir, "<p>page</p>").await;
    let untitled = ops::doc::doc_open_untitled(&f.host, "main", None).await.unwrap();
    assert!(!f.trusted(&untitled.path));
    f.refused(untitled.id).await;
    ops::doc::doc_save_as(&f.host, "main", untitled.id, f.file("new.html")).await.unwrap();
    f.refused(untitled.id).await;

    ops::fs::fs_rename(&f.host, "main", f.file("page.html"), f.file("renamed.html")).await.unwrap();
    assert!(!f.allowed(page), "the trusted path is gone");
    ops::doc::doc_close(&f.host, "main", page).await.unwrap();
    let page = f.open(&f.file("renamed.html")).await;
    f.refused(page).await;
    let edit = ChangeSet { changes: vec![TextChange { from: 0, to: 0, insert: "after the rename ".into() }] };
    let version = f.host.project("main").unwrap().documents.version(page).unwrap();
    ops::doc::doc_edit(&f.host, "main", page, version, edit).await.unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!f.server_log(&f.dir).contains("after the rename"));
    f.trust(&f.file("renamed.html"), true, false).await;
    f.server_received(&f.dir, "after the rename").await;
    f.host.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn renaming_in_a_trusted_file_leaves_the_notebooks_around_it_alone() {
    let f = Fixture::new();
    let cell = serde_json::json!({
        "cell_type": "code", "execution_count": null, "id": "a", "metadata": {}, "outputs": [],
        "source": ["from model import db_url\n"],
    });
    let notebook = serde_json::json!({ "cells": [cell], "metadata": {}, "nbformat": 4, "nbformat_minor": 5 });
    write(&f.file("other.ipynb"), &notebook.to_string());
    write(&f.file("model.py"), "db_url = 1\n");
    f.open(&f.file("model.py")).await;
    f.trust(&f.file("model.py"), true, false).await;
    let range = ide_core::Range::new(ide_core::Pos::new(0, 0), ide_core::Pos::new(0, 6));
    let edit = ide_core::WorkspaceEdit {
        files: vec![ide_core::FileEdit::Edit {
            path: f.file("model.py").into(),
            edits: vec![TextEdit { range, new_text: "url".into() }],
            version: None,
        }],
        ..Default::default()
    };
    let rename = |window: &'static str, id| {
        let (host, edit) = (f.host.clone(), edit.clone());
        async move {
            let (old, new) = ("db_url".to_owned(), "url".to_owned());
            ops::refactor::refactor_python_notebook_rename(&host, window, id, old, new, edit).await.unwrap().files.len()
        }
    };
    assert_eq!(rename("main", ide_core::RequestId(1)).await, 1);
    f.host.open_project("project", &f.dir).unwrap();
    assert_eq!(rename("project", ide_core::RequestId(2)).await, 2, "a project's notebooks are renamed");
    f.host.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_trusted_file_opens_nothing_beyond_its_language_features() {
    let f = Fixture::new();
    let doc = f.open(&f.file("page.html")).await;
    f.trust(&f.file("page.html"), true, false).await;
    let args = serde_json::json!({ "doc": doc });
    // Terminals, run configurations, debugging, SDK detection and kernels are of these classes.
    for class in [TrustClass::OutsideRestricted, TrustClass::Trusted] {
        assert!(f.host.authorize_call("main", class, &args).is_err(), "{class:?}");
    }
    // The class needs the document: no document, an unknown one, or none of the window's files.
    for args in [serde_json::json!({}), serde_json::json!({ "doc": 999_999 }), serde_json::json!({ "doc": "x" })] {
        assert!(f.host.authorize_call("main", TrustClass::TrustedFile, &args).is_err(), "{args}");
    }
    assert!(ops::sdk::sdk_detect(&f.host, "main", ide_sdk::SdkKind::Python).await.is_err());
    assert!(ops::sdk::sdk_python_effective(&f.host, "main", None).await.is_err());
    // Language servers are installed for the IDE, as from the Welcome screen.
    assert!(f.host.authorize("main", TrustClass::OutsideProject).is_ok());
    assert!(ops::tools::tools_list(&f.host, "main", None).await.is_ok());
    assert!(ops::tools::tools_catalog(&f.host, "main").is_ok());

    for path in [PathBuf::from("page.html"), f.dir.clone(), f.file("missing.html")] {
        assert!(f.host.trust.decide_file(&path, true, false).is_err(), "{}", path.display());
    }
    // A trusted file that was deleted can still be taken off the list.
    std::fs::remove_file(f.file("page.html")).unwrap();
    f.trust(&f.file("page.html"), false, false).await;
    assert!(f.host.trust.decisions().unwrap().files.is_empty());
    f.host.shutdown().await;
}

/// Every command of class `trusted_file` names the document that decides; without `doc` the gate
/// would refuse it in every window editing loose files.
#[test]
fn commands_of_the_class_take_a_document() {
    let bindings =
        std::fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../src/bindings.ts")).unwrap();
    let dispatcher = ide_host::rpc::Dispatcher::standard();
    let commands: Vec<_> =
        dispatcher.commands().into_iter().filter(|c| dispatcher.trust(c) == Some(TrustClass::TrustedFile)).collect();
    assert!(commands.contains(&"lsp_format") && commands.contains(&"lsp_completion"));
    for command in commands {
        let call = bindings.lines().find(|l| l.contains(&format!("(\"{command}\","))).unwrap_or_default();
        assert!(call.contains("doc"), "{command}: {call}");
    }
}
